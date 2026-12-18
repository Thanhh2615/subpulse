import {
  decodeBase64ToUint8Array,
  transcribeVodAudioWindow,
  type VodTranscribeWindowInput,
  type VodTranscribeWindowResult,
} from '../providers/vod-transcriber';
import type {
  SubPulseSettings,
  VodDecodeErrorCode,
  VodProcessWindowRequest,
  VodProcessWindowResponse,
  VodSourceDescriptor,
} from '../shared/types';
import type {
  VodDecodeWorkerRequest,
  VodDecodeWorkerResult,
} from './vod-decode-engine';
import {
  MAX_MSE_INIT_BYTES,
  MAX_MSE_SEGMENT_BYTES,
  MAX_VOD_SLICE_SEC,
  VOD_TARGET_SAMPLE_RATE,
  downmixChannelsToMono,
  resampleMonoFloatToInt16,
} from './vod-pcm-resample';
import { encodePcm16ToWav } from './wav-encoder';

export interface VodWorkerLike {
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  postMessage(message: VodDecodeWorkerRequest): void;
  terminate(): void;
}

export interface OfflineAudioBufferLike {
  readonly sampleRate: number;
  readonly numberOfChannels: number;
  readonly length: number;
  getChannelData(channel: number): Float32Array;
}

export interface VodOffscreenRunnerDeps {
  readonly workerUrl: string;
  readonly createWorker?: () => VodWorkerLike;
  readonly transcribeWindow?: (input: VodTranscribeWindowInput) => Promise<VodTranscribeWindowResult>;
  readonly decodeWithOfflineContext?: (
    buffer: ArrayBuffer,
  ) => Promise<OfflineAudioBufferLike | null>;
  readonly rpcBudgetMs?: number;
  readonly nowMs?: () => number;
}

export interface VodOffscreenRunner {
  processWindow(
    request: VodProcessWindowRequest,
    settings: SubPulseSettings,
  ): Promise<VodProcessWindowResponse>;
  cancelTab(tabId: number): void;
  dispose(): void;
}

const DEFAULT_RPC_BUDGET_MS = 20_000;
const MIN_AUDIO_SAMPLES = Math.floor(VOD_TARGET_SAMPLE_RATE * 0.25);
const MIN_STT_BUDGET_MS = 500;

function roundSec(value: number): number {
  return Math.round(Math.max(0, value) * 1000) / 1000;
}

function isWorkerResult(value: unknown): value is VodDecodeWorkerResult {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const ok = Reflect.get(value, 'ok');
  const jobId = Reflect.get(value, 'jobId');
  return typeof ok === 'boolean' && typeof jobId === 'string';
}

async function defaultDecodeWithOfflineContext(
  buffer: ArrayBuffer,
): Promise<OfflineAudioBufferLike | null> {
  if (typeof OfflineAudioContext !== 'function') {
    return null;
  }
  try {
    const ctx = new OfflineAudioContext(1, 1, VOD_TARGET_SAMPLE_RATE);
    return await ctx.decodeAudioData(buffer.slice(0));
  } catch {
    return null;
  }
}

interface PendingDecode {
  readonly tabId: number;
  readonly resolve: (result: VodDecodeWorkerResult) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface ActiveTabJob {
  readonly jobId: string;
  readonly sttController: AbortController;
  cancelled: boolean;
}

export function createVodOffscreenRunner(deps: VodOffscreenRunnerDeps): VodOffscreenRunner {
  const nowFn = deps.nowMs ?? (() => Date.now());
  const rpcBudgetMs = Math.max(1000, deps.rpcBudgetMs ?? DEFAULT_RPC_BUDGET_MS);
  const transcribeFn = deps.transcribeWindow ?? transcribeVodAudioWindow;
  const offlineDecodeFn = deps.decodeWithOfflineContext ?? defaultDecodeWithOfflineContext;
  const createWorkerFn =
    deps.createWorker ??
    (() => new Worker(deps.workerUrl, { type: 'module' }));

  let worker: VodWorkerLike | null = null;
  const pendingDecodes = new Map<string, PendingDecode>();
  const activeTabJobs = new Map<number, ActiveTabJob>();

  function failAllPendingDecodes(code: VodDecodeErrorCode, message: string): void {
    for (const [jobId, entry] of pendingDecodes.entries()) {
      clearTimeout(entry.timer);
      entry.resolve({ ok: false, jobId, errorCode: code, error: message });
    }
    pendingDecodes.clear();
  }

  function ensureWorker(): VodWorkerLike {
    if (worker) {
      return worker;
    }
    const created = createWorkerFn();
    created.onmessage = (event: MessageEvent<unknown>): void => {
      if (!isWorkerResult(event.data)) {
        return;
      }
      const pending = pendingDecodes.get(event.data.jobId);
      if (!pending) {
        return;
      }
      clearTimeout(pending.timer);
      pendingDecodes.delete(event.data.jobId);
      pending.resolve(event.data);
    };
    created.onerror = (event: ErrorEvent): void => {
      const msg = event.message || 'VOD decode worker crashed';
      worker = null;
      try {
        created.terminate();
      } catch {
        // Ignore terminate errors
      }
      failAllPendingDecodes('CODEC_UNSUPPORTED', msg);
    };
    worker = created;
    return created;
  }

  function runWorkerDecode(
    request: VodProcessWindowRequest,
    timeoutMs: number,
  ): Promise<VodDecodeWorkerResult> {
    const activeWorker = ensureWorker();
    return new Promise<VodDecodeWorkerResult>((resolve) => {
      const timer = setTimeout(() => {
        pendingDecodes.delete(request.jobId);
        try {
          activeWorker.postMessage({ type: 'CANCEL_JOB', jobId: request.jobId });
        } catch {
          // Ignore worker post errors
        }
        resolve({
          ok: false,
          jobId: request.jobId,
          errorCode: 'FETCH_BLOCKED',
          error: `VOD worker decode exceeded ${timeoutMs}ms budget`,
        });
      }, Math.max(250, timeoutMs));

      pendingDecodes.set(request.jobId, {
        tabId: request.tabId,
        resolve,
        timer,
      });

      const workerReq: VodDecodeWorkerRequest = {
        type: 'DECODE_WINDOW',
        jobId: request.jobId,
        windowStartSec: request.windowStartSec,
        windowEndSec: request.windowEndSec,
        source: request.source,
      };
      try {
        activeWorker.postMessage(workerReq);
      } catch (err: unknown) {
        clearTimeout(timer);
        pendingDecodes.delete(request.jobId);
        resolve({
          ok: false,
          jobId: request.jobId,
          errorCode: 'CODEC_UNSUPPORTED',
          error: err instanceof Error ? err.message : 'Failed to post decode request to worker',
        });
      }
    });
  }

  async function tryOfflineMseFallback(
    source: Extract<VodSourceDescriptor, { readonly kind: 'mse-segment' }>,
    jobId: string,
  ): Promise<VodDecodeWorkerResult | null> {
    const initBytes =
      source.initBase64.trim().length === 0
        ? new Uint8Array(0)
        : decodeBase64ToUint8Array(source.initBase64, MAX_MSE_INIT_BYTES);
    if (initBytes === null) {
      return null;
    }
    const segBytes = decodeBase64ToUint8Array(source.segmentBase64, MAX_MSE_SEGMENT_BYTES);
    if (segBytes === null || segBytes.byteLength === 0) {
      return null;
    }

    const merged = new Uint8Array(initBytes.byteLength + segBytes.byteLength);
    if (initBytes.byteLength > 0) {
      merged.set(initBytes, 0);
    }
    merged.set(segBytes, initBytes.byteLength);

    const audioBuf = await offlineDecodeFn(merged.buffer);
    if (!audioBuf || audioBuf.length <= 0 || audioBuf.numberOfChannels <= 0) {
      return null;
    }

    const channels: Float32Array[] = [];
    for (let ch = 0; ch < audioBuf.numberOfChannels; ch += 1) {
      channels.push(audioBuf.getChannelData(ch));
    }
    const mono = downmixChannelsToMono(channels, audioBuf.length);
    const fullPcm = resampleMonoFloatToInt16(mono, audioBuf.sampleRate, VOD_TARGET_SAMPLE_RATE);
    if (fullPcm.length === 0) {
      return null;
    }

    const sliceOffsetSec = Math.max(0, source.sliceOffsetSec ?? 0);
    const startSample = Math.floor(sliceOffsetSec * VOD_TARGET_SAMPLE_RATE);
    if (startSample >= fullPcm.length) {
      return {
        ok: true,
        jobId,
        pcm16k: new Int16Array(0),
        sampleRate: VOD_TARGET_SAMPLE_RATE,
        effectiveStartSec: roundSec(source.startSec + sliceOffsetSec),
        effectiveEndSec: roundSec(source.startSec + sliceOffsetSec),
      };
    }

    const maxSliceSamples = MAX_VOD_SLICE_SEC * VOD_TARGET_SAMPLE_RATE;
    const endSample = Math.min(fullPcm.length, startSample + maxSliceSamples);
    const slice = fullPcm.slice(startSample, endSample);
    const sliceDurSec = slice.length / VOD_TARGET_SAMPLE_RATE;
    const effectiveStartSec = roundSec(source.startSec + sliceOffsetSec);
    const effectiveEndSec = roundSec(effectiveStartSec + sliceDurSec);
    const nextSliceOffsetSec =
      endSample < fullPcm.length ? roundSec(endSample / VOD_TARGET_SAMPLE_RATE) : undefined;

    return {
      ok: true,
      jobId,
      pcm16k: slice,
      sampleRate: VOD_TARGET_SAMPLE_RATE,
      effectiveStartSec,
      effectiveEndSec,
      ...(nextSliceOffsetSec !== undefined ? { nextSliceOffsetSec } : {}),
    };
  }

  function cancelTab(tabId: number): void {
    const active = activeTabJobs.get(tabId);
    if (active) {
      active.cancelled = true;
      active.sttController.abort();
      activeTabJobs.delete(tabId);
      const pending = pendingDecodes.get(active.jobId);
      if (pending) {
        clearTimeout(pending.timer);
        pendingDecodes.delete(active.jobId);
        pending.resolve({
          ok: false,
          jobId: active.jobId,
          errorCode: 'CANCELLED',
          error: 'VOD tab job cancelled',
        });
      }
      if (worker) {
        try {
          worker.postMessage({ type: 'CANCEL_JOB', jobId: active.jobId });
        } catch {
          // Ignore worker post errors
        }
      }
    }
  }

  return {
    async processWindow(
      request: VodProcessWindowRequest,
      settings: SubPulseSettings,
    ): Promise<VodProcessWindowResponse> {
      cancelTab(request.tabId);

      const sttController = new AbortController();
      const job: ActiveTabJob = {
        jobId: request.jobId,
        sttController,
        cancelled: false,
      };
      activeTabJobs.set(request.tabId, job);

      const deadlineMs = nowFn() + rpcBudgetMs;
      let sttBudgetTimer: ReturnType<typeof setTimeout> | null = null;

      try {
        const decodeTimeoutMs = Math.max(500, Math.min(12_000, Math.floor(rpcBudgetMs * 0.7)));
        let decodeResult = await runWorkerDecode(request, decodeTimeoutMs);

        if (job.cancelled) {
          return {
            ok: false,
            errorCode: 'CANCELLED',
            error: 'VOD job cancelled',
          };
        }

        if (
          !decodeResult.ok &&
          decodeResult.errorCode === 'CODEC_UNSUPPORTED' &&
          request.source.kind === 'mse-segment'
        ) {
          const fallback = await tryOfflineMseFallback(request.source, request.jobId);
          if (job.cancelled) {
            return {
              ok: false,
              errorCode: 'CANCELLED',
              error: 'VOD job cancelled',
            };
          }
          if (fallback) {
            decodeResult = fallback;
          }
        }

        if (!decodeResult.ok) {
          return {
            ok: false,
            errorCode: decodeResult.errorCode,
            error: decodeResult.error,
          };
        }

        if (decodeResult.pcm16k.length < MIN_AUDIO_SAMPLES) {
          return {
            ok: true,
            cues: [],
            effectiveStartSec: decodeResult.effectiveStartSec,
            effectiveEndSec: decodeResult.effectiveEndSec,
            ...(decodeResult.nextSliceOffsetSec !== undefined
              ? { nextSliceOffsetSec: decodeResult.nextSliceOffsetSec }
              : {}),
          };
        }

        const remainingMs = deadlineMs - nowFn();
        if (remainingMs < MIN_STT_BUDGET_MS) {
          return {
            ok: false,
            errorCode: 'TRANSCRIBE_FAILED',
            error: 'VOD RPC budget exhausted before STT transcription',
          };
        }

        sttBudgetTimer = setTimeout(() => {
          sttController.abort();
        }, remainingMs);

        const wavBytes = encodePcm16ToWav(decodeResult.pcm16k, decodeResult.sampleRate);
        const sttResult = await transcribeFn({
          wavBytes,
          windowStartSec: decodeResult.effectiveStartSec,
          sourceLang: request.sourceLang,
          settings,
          signal: sttController.signal,
        });

        if (job.cancelled) {
          return {
            ok: false,
            errorCode: 'CANCELLED',
            error: 'VOD job cancelled',
          };
        }

        return {
          ok: true,
          provider: sttResult.provider,
          cues: sttResult.cues,
          effectiveStartSec: decodeResult.effectiveStartSec,
          effectiveEndSec: decodeResult.effectiveEndSec,
          ...(decodeResult.nextSliceOffsetSec !== undefined
            ? { nextSliceOffsetSec: decodeResult.nextSliceOffsetSec }
            : {}),
        };
      } catch (err: unknown) {
        if (job.cancelled) {
          return {
            ok: false,
            errorCode: 'CANCELLED',
            error: 'VOD job cancelled',
          };
        }
        const message = err instanceof Error ? err.message : 'VOD transcription failed';
        return {
          ok: false,
          errorCode: 'TRANSCRIBE_FAILED',
          error: message,
        };
      } finally {
        if (sttBudgetTimer !== null) {
          clearTimeout(sttBudgetTimer);
        }
        if (activeTabJobs.get(request.tabId) === job) {
          activeTabJobs.delete(request.tabId);
        }
      }
    },

    cancelTab,

    dispose(): void {
      for (const tabId of Array.from(activeTabJobs.keys())) {
        cancelTab(tabId);
      }
      failAllPendingDecodes('CANCELLED', 'VOD offscreen runner disposed');
      if (worker) {
        try {
          worker.terminate();
        } catch {
          // Ignore terminate errors
        }
        worker = null;
      }
    },
  };
}
