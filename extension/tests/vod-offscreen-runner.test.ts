import { describe, expect, it, vi } from 'vitest';
import {
  createVodOffscreenRunner,
  type VodWorkerLike,
} from '../src/offscreen/vod-offscreen-runner';
import type {
  VodDecodeWorkerRequest,
  VodDecodeWorkerResult,
} from '../src/offscreen/vod-decode-engine';
import { encodeUint8ArrayToBase64, VodTranscribeError } from '../src/providers/vod-transcriber';
import { DEFAULT_SETTINGS } from '../src/shared/settings';
import type { SubPulseSettings, VodProcessWindowRequest } from '../src/shared/types';

class FakeVodWorker implements VodWorkerLike {
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  readonly posted: VodDecodeWorkerRequest[] = [];
  terminated = false;
  throwOnPost = false;
  throwErrorOnNext = false;
  nextPostError: Error = new Error('Worker postMessage failed');

  postMessage(message: VodDecodeWorkerRequest): void {
    if (this.throwOnPost) {
      throw new Error('Worker postMessage failed');
    }
    if (this.throwErrorOnNext) {
      this.throwErrorOnNext = false;
      throw this.nextPostError;
    }
    this.posted.push(message);
  }

  emitResult(result: VodDecodeWorkerResult): void {
    this.onmessage?.({ data: result } as MessageEvent<unknown>);
  }

  decodeJobIdFor(windowStartSec: number): string {
    const msg = this.posted.find(
      (m): m is Extract<VodDecodeWorkerRequest, { readonly type: 'DECODE_WINDOW' }> =>
        m.type === 'DECODE_WINDOW' && m.windowStartSec === windowStartSec,
    );
    return msg?.jobId ?? '';
  }

  terminate(): void {
    this.terminated = true;
  }
}

function makeSettings(): SubPulseSettings {
  return {
    ...DEFAULT_SETTINGS,
    experimentalVodLookahead: true,
    keys: {
      ...DEFAULT_SETTINGS.keys,
      deepgramApiKey: 'dg-test-key',
    },
  };
}

describe('createVodOffscreenRunner', () => {
  it('lazily creates the module worker, decodes 1 slice, transcribes in Offscreen, and forwards nextSliceOffsetSec', async () => {
    const worker = new FakeVodWorker();
    const createWorker = vi.fn(() => worker);
    const transcribeCalls: Array<{ readonly windowStartSec: number; readonly wavBytes: Uint8Array }> = [];
    const transcribeWindow = vi.fn(
      async (input: { readonly windowStartSec: number; readonly wavBytes: Uint8Array }) => {
        transcribeCalls.push(input);
        return {
          provider: 'deepgram' as const,
          cues: [{ startSec: 8.1, endSec: 10.5, text: 'Hello world' }],
        };
      },
    );

    const runner = createVodOffscreenRunner({
      workerUrl: 'chrome-extension://id/vod-decode-worker.js',
      createWorker,
      transcribeWindow,
    });

    // Lazy: not created until first processWindow call
    expect(createWorker).not.toHaveBeenCalled();

    const req: VodProcessWindowRequest = {
      tabId: 10,
      jobId: 'job-1',
      windowStartSec: 8,
      windowEndSec: 23,
      sourceLang: 'en',
      source: {
        kind: 'direct-url',
        url: 'https://cdn.example.com/movie.mp4',
        pageUrl: 'https://www.example.com/watch',
      },
    };

    const promise = runner.processWindow(req, makeSettings());
    expect(createWorker).toHaveBeenCalledTimes(1);
    expect(worker.posted).toHaveLength(1);
    expect(worker.posted[0]?.type).toBe('DECODE_WINDOW');

    worker.emitResult({
      ok: true,
      jobId: worker.decodeJobIdFor(8),
      pcm16k: new Int16Array(16000 * 4).fill(1000),
      sampleRate: 16000,
      effectiveStartSec: 8.1,
      effectiveEndSec: 12.1,
      nextSliceOffsetSec: 15,
    });

    const resp = await promise;
    expect(resp.ok).toBe(true);
    expect(resp.provider).toBe('deepgram');
    expect(resp.cues).toEqual([{ startSec: 8.1, endSec: 10.5, text: 'Hello world' }]);
    expect(resp.effectiveStartSec).toBe(8.1);
    expect(resp.effectiveEndSec).toBe(12.1);
    expect(resp.nextSliceOffsetSec).toBe(15);
    expect(transcribeWindow).toHaveBeenCalledTimes(1);
    expect(transcribeCalls[0]?.windowStartSec).toBe(8.1);
  });

  it('falls back to OfflineAudioContext 1-shot when MSE returns CODEC_UNSUPPORTED and slices > 15s', async () => {
    const worker = new FakeVodWorker();
    const decodeWithOfflineContext = vi.fn(async () => {
      // 20s of 16kHz 6-channel audio (center channel ch 2 has signal)
      const frames = 16000 * 20;
      const silence = new Float32Array(frames);
      const center = new Float32Array(frames).fill(0.5);
      return {
        sampleRate: 16000,
        numberOfChannels: 6,
        length: frames,
        getChannelData(ch: number) {
          return ch === 2 ? center : silence;
        },
      };
    });
    const transcribeCalls: Array<{ readonly wavBytes: Uint8Array }> = [];
    const transcribeWindow = vi.fn(async (input: { readonly wavBytes: Uint8Array }) => {
      transcribeCalls.push(input);
      return {
        provider: 'deepgram' as const,
        cues: [{ startSec: 20, endSec: 24, text: 'Fallback cue' }],
      };
    });

    const runner = createVodOffscreenRunner({
      workerUrl: 'chrome-extension://id/vod-decode-worker.js',
      createWorker: () => worker,
      decodeWithOfflineContext,
      transcribeWindow,
    });

    const req: VodProcessWindowRequest = {
      tabId: 12,
      jobId: 'job-mse-fb',
      windowStartSec: 20,
      windowEndSec: 40,
      sourceLang: 'en',
      source: {
        kind: 'mse-segment',
        mimeType: 'audio/mp4',
        startSec: 20,
        endSec: 40,
        initBase64: encodeUint8ArrayToBase64(new Uint8Array([1, 2])),
        segmentBase64: encodeUint8ArrayToBase64(new Uint8Array([3, 4, 5])),
        sliceOffsetSec: 0,
      },
    };

    const promise = runner.processWindow(req, makeSettings());
    worker.emitResult({
      ok: false,
      jobId: worker.decodeJobIdFor(20),
      errorCode: 'CODEC_UNSUPPORTED',
      error: 'WebCodecs unsupported',
    });

    const resp = await promise;
    expect(decodeWithOfflineContext).toHaveBeenCalledTimes(1);
    expect(resp.ok).toBe(true);
    expect(resp.cues).toHaveLength(1);
    expect(resp.effectiveStartSec).toBe(20);
    expect(resp.effectiveEndSec).toBe(35);
    expect(resp.nextSliceOffsetSec).toBe(15);
    // WAV header (44 bytes) + 15s * 16000 * 2 bytes = 480044 bytes
    const sentWav = transcribeCalls[0]?.wavBytes;
    expect(sentWav?.byteLength).toBe(44 + 15 * 16000 * 2);
  });

  it('cancels only the targeted tab without affecting another tab in flight', async () => {
    const worker = new FakeVodWorker();
    let abortedTabA = false;
    let releaseTabB!: () => void;
    const waitTabB = new Promise<void>((resolve) => {
      releaseTabB = resolve;
    });

    const transcribeWindow = vi.fn(
      async (input: { readonly windowStartSec: number; readonly signal?: AbortSignal }) => {
        if (input.windowStartSec === 0) {
          return new Promise<{ provider: 'deepgram'; cues: [] }>((_resolve, reject) => {
            input.signal?.addEventListener('abort', () => {
              abortedTabA = true;
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            });
          });
        }
        await waitTabB;
        return {
          provider: 'deepgram' as const,
          cues: [{ startSec: 10, endSec: 12, text: 'Tab B ok' }],
        };
      },
    );

    const runner = createVodOffscreenRunner({
      workerUrl: 'chrome-extension://id/vod-decode-worker.js',
      createWorker: () => worker,
      transcribeWindow,
    });

    const pA = runner.processWindow(
      {
        tabId: 1,
        jobId: 'job-a',
        windowStartSec: 0,
        windowEndSec: 8,
        sourceLang: 'en',
        source: { kind: 'direct-url', url: 'https://a.example/v.mp4' },
      },
      makeSettings(),
    );
    const pB = runner.processWindow(
      {
        tabId: 2,
        jobId: 'job-b',
        windowStartSec: 10,
        windowEndSec: 18,
        sourceLang: 'en',
        source: { kind: 'direct-url', url: 'https://b.example/v.mp4' },
      },
      makeSettings(),
    );

    worker.emitResult({
      ok: true,
      jobId: worker.decodeJobIdFor(0),
      pcm16k: new Int16Array(16000).fill(500),
      sampleRate: 16000,
      effectiveStartSec: 0,
      effectiveEndSec: 1,
    });
    worker.emitResult({
      ok: true,
      jobId: worker.decodeJobIdFor(10),
      pcm16k: new Int16Array(16000).fill(500),
      sampleRate: 16000,
      effectiveStartSec: 10,
      effectiveEndSec: 11,
    });

    await Promise.resolve();
    await Promise.resolve();

    runner.cancelTab(1);
    const resA = await pA;
    expect(abortedTabA).toBe(true);
    expect(resA.ok).toBe(false);
    expect(resA.errorCode).toBe('CANCELLED');
    expect(
      worker.posted.some(
        (m) => m.type === 'CANCEL_JOB' && m.jobId === worker.decodeJobIdFor(0),
      ),
    ).toBe(true);

    releaseTabB();
    const resB = await pB;
    expect(resB.ok).toBe(true);
    expect(resB.cues?.[0]?.text).toBe('Tab B ok');
  });

  it('enforces the <= 20s RPC budget when worker decode hangs', async () => {
    vi.useFakeTimers();
    try {
      const worker = new FakeVodWorker();
      const runner = createVodOffscreenRunner({
        workerUrl: 'chrome-extension://id/vod-decode-worker.js',
        createWorker: () => worker,
        rpcBudgetMs: 1500,
      });

      const pending = runner.processWindow(
        {
          tabId: 99,
          jobId: 'job-hang',
          windowStartSec: 0,
          windowEndSec: 8,
          sourceLang: 'en',
          source: { kind: 'direct-url', url: 'https://hang.example/v.mp4' },
        },
        makeSettings(),
      );

      await vi.advanceTimersByTimeAsync(2000);
      const res = await pending;
      expect(res.ok).toBe(false);
      expect(res.errorCode).toBe('DECODE_TIMEOUT');
      expect(
        worker.posted.some(
          (m) => m.type === 'CANCEL_JOB' && m.jobId === worker.decodeJobIdFor(0),
        ),
      ).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('runs multiple concurrent jobs on the same tab and cancelTab aborts all of them', async () => {
    const worker = new FakeVodWorker();
    const abortedJobs: string[] = [];
    const transcribeWindow = vi.fn(
      async (input: { readonly windowStartSec: number; readonly signal?: AbortSignal }) => {
        const jobLabel = input.windowStartSec === 0 ? 'job-a' : 'job-b';
        return new Promise<{ provider: 'deepgram'; cues: [] }>((_resolve, reject) => {
          input.signal?.addEventListener('abort', () => {
            abortedJobs.push(jobLabel);
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      },
    );

    const runner = createVodOffscreenRunner({
      workerUrl: 'chrome-extension://id/vod-decode-worker.js',
      createWorker: () => worker,
      transcribeWindow,
    });

    const pA = runner.processWindow(
      {
        tabId: 7,
        jobId: 'job-a',
        windowStartSec: 0,
        windowEndSec: 5,
        sourceLang: 'en',
        source: { kind: 'direct-url', url: 'https://a.example/v.mp4' },
      },
      makeSettings(),
    );
    const pB = runner.processWindow(
      {
        tabId: 7,
        jobId: 'job-b',
        windowStartSec: 5,
        windowEndSec: 20,
        sourceLang: 'en',
        source: { kind: 'direct-url', url: 'https://a.example/v.mp4' },
      },
      makeSettings(),
    );

    // Starting job B on the same tab must NOT cancel job A
    expect(worker.posted.filter((m) => m.type === 'DECODE_WINDOW')).toHaveLength(2);

    worker.emitResult({
      ok: true,
      jobId: worker.decodeJobIdFor(0),
      pcm16k: new Int16Array(16000).fill(500),
      sampleRate: 16000,
      effectiveStartSec: 0,
      effectiveEndSec: 1,
    });
    worker.emitResult({
      ok: true,
      jobId: worker.decodeJobIdFor(5),
      pcm16k: new Int16Array(16000).fill(500),
      sampleRate: 16000,
      effectiveStartSec: 5,
      effectiveEndSec: 6,
    });

    await vi.waitFor(() => {
      expect(transcribeWindow).toHaveBeenCalledTimes(2);
    });

    runner.cancelTab(7);
    const [resA, resB] = await Promise.all([pA, pB]);
    expect(abortedJobs.sort()).toEqual(['job-a', 'job-b']);
    expect(resA.ok).toBe(false);
    expect(resB.ok).toBe(false);
    if (!resA.ok) expect(resA.errorCode).toBe('CANCELLED');
    if (!resB.ok) expect(resB.errorCode).toBe('CANCELLED');
    expect(
      worker.posted.some(
        (m) => m.type === 'CANCEL_JOB' && m.jobId === worker.decodeJobIdFor(0),
      ),
    ).toBe(true);
    expect(
      worker.posted.some(
        (m) => m.type === 'CANCEL_JOB' && m.jobId === worker.decodeJobIdFor(5),
      ),
    ).toBe(true);
  });

  it('propagates retryAfterMs from VodTranscribeError in TRANSCRIBE_FAILED responses', async () => {
    const worker = new FakeVodWorker();
    const transcribeWindow = vi.fn(async () => {
      throw new VodTranscribeError('deepgram', 429, 'Rate limited', 7500);
    });
    const runner = createVodOffscreenRunner({
      workerUrl: 'chrome-extension://id/vod-decode-worker.js',
      createWorker: () => worker,
      transcribeWindow,
    });

    const pending = runner.processWindow(
      {
        tabId: 8,
        jobId: 'job-429',
        windowStartSec: 0,
        windowEndSec: 5,
        sourceLang: 'en',
        source: { kind: 'direct-url', url: 'https://a.example/v.mp4' },
      },
      makeSettings(),
    );
    worker.emitResult({
      ok: true,
      jobId: worker.decodeJobIdFor(0),
      pcm16k: new Int16Array(16000).fill(500),
      sampleRate: 16000,
      effectiveStartSec: 0,
      effectiveEndSec: 1,
    });

    const res = await pending;
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe('TRANSCRIBE_FAILED');
    expect(res.retryAfterMs).toBe(7500);
  });

  it('caches decoded OfflineAudioContext PCM per segmentKey across MSE fallback slices', async () => {
    const worker = new FakeVodWorker();
    const decodeWithOfflineContext = vi.fn(async () => {
      const frames = 16000 * 20;
      const mono = new Float32Array(frames).fill(0.4);
      return {
        sampleRate: 16000,
        numberOfChannels: 1,
        length: frames,
        getChannelData() {
          return mono;
        },
      };
    });
    const transcribeWindow = vi.fn(async () => ({
      provider: 'deepgram' as const,
      cues: [{ startSec: 0, endSec: 1, text: 'ok' }],
    }));

    const runner = createVodOffscreenRunner({
      workerUrl: 'chrome-extension://id/vod-decode-worker.js',
      createWorker: () => worker,
      decodeWithOfflineContext,
      transcribeWindow,
    });

    const sourceBase = {
      kind: 'mse-segment' as const,
      mimeType: 'audio/mp4',
      startSec: 20,
      endSec: 40,
      initBase64: '',
      segmentBase64: encodeUint8ArrayToBase64(new Uint8Array([1, 2, 3])),
      segmentKey: 'seg-20-40',
    };

    const p0 = runner.processWindow(
      {
        tabId: 9,
        jobId: 'mse-cache-0',
        windowStartSec: 20,
        windowEndSec: 35,
        sourceLang: 'en',
        source: { ...sourceBase, sliceOffsetSec: 0 },
      },
      makeSettings(),
    );
    worker.emitResult({
      ok: false,
      jobId: worker.decodeJobIdFor(20),
      errorCode: 'CODEC_UNSUPPORTED',
      error: 'WebCodecs unsupported',
    });
    const r0 = await p0;
    expect(r0.ok).toBe(true);
    expect(r0.effectiveStartSec).toBe(20);
    expect(r0.effectiveEndSec).toBe(35);
    expect(r0.nextSliceOffsetSec).toBe(15);

    const p1 = runner.processWindow(
      {
        tabId: 9,
        jobId: 'mse-cache-1',
        windowStartSec: 35,
        windowEndSec: 40,
        sourceLang: 'en',
        source: { ...sourceBase, sliceOffsetSec: 15 },
      },
      makeSettings(),
    );
    worker.emitResult({
      ok: false,
      jobId: worker.decodeJobIdFor(35),
      errorCode: 'CODEC_UNSUPPORTED',
      error: 'WebCodecs unsupported',
    });
    const r1 = await p1;
    expect(r1.ok).toBe(true);
    expect(r1.effectiveStartSec).toBe(35);
    expect(r1.effectiveEndSec).toBe(40);
    expect(r1.nextSliceOffsetSec).toBeUndefined();
    expect(decodeWithOfflineContext).toHaveBeenCalledTimes(1);
    expect(worker.posted.filter((m) => m.type === 'DECODE_WINDOW')).toHaveLength(1);
  });

  it('scopes worker jobIds by tabId so identical per-tab jobIds across tabs never collide', async () => {
    const worker = new FakeVodWorker();
    const transcribeWindow = vi.fn(async (input: { readonly windowStartSec: number }) => ({
      provider: 'deepgram' as const,
      cues: [{ startSec: input.windowStartSec, endSec: input.windowStartSec + 1, text: `ok-${input.windowStartSec}` }],
    }));
    const runner = createVodOffscreenRunner({
      workerUrl: 'chrome-extension://id/vod-decode-worker.js',
      createWorker: () => worker,
      transcribeWindow,
    });

    const pTab1 = runner.processWindow(
      {
        tabId: 101,
        jobId: 'vod-1',
        windowStartSec: 0,
        windowEndSec: 5,
        sourceLang: 'en',
        source: { kind: 'direct-url', url: 'https://a.example/v1.mp4' },
      },
      makeSettings(),
    );
    const pTab2 = runner.processWindow(
      {
        tabId: 102,
        jobId: 'vod-1',
        windowStartSec: 30,
        windowEndSec: 35,
        sourceLang: 'en',
        source: { kind: 'direct-url', url: 'https://b.example/v2.mp4' },
      },
      makeSettings(),
    );

    const decodeMessages = worker.posted.filter(
      (m): m is Extract<VodDecodeWorkerRequest, { readonly type: 'DECODE_WINDOW' }> =>
        m.type === 'DECODE_WINDOW',
    );
    expect(decodeMessages).toHaveLength(2);
    const idTab1 = decodeMessages.find((m) => m.windowStartSec === 0)?.jobId;
    const idTab2 = decodeMessages.find((m) => m.windowStartSec === 30)?.jobId;
    expect(idTab1).toBeTruthy();
    expect(idTab2).toBeTruthy();
    expect(idTab1).not.toBe(idTab2);

    // Resolving tab 102's worker decode must resolve only tab 102
    worker.emitResult({
      ok: true,
      jobId: idTab2 ?? '',
      pcm16k: new Int16Array(16000 * 2).fill(100),
      sampleRate: 16000,
      effectiveStartSec: 30,
      effectiveEndSec: 32,
    });
    const resTab2 = await pTab2;
    expect(resTab2.ok).toBe(true);
    expect(resTab2.effectiveStartSec).toBe(30);
    expect(resTab2.cues?.[0]?.text).toBe('ok-30');
    expect(transcribeWindow).toHaveBeenCalledTimes(1);

    // Tab 101 is still pending independently
    worker.emitResult({
      ok: true,
      jobId: idTab1 ?? '',
      pcm16k: new Int16Array(16000 * 2).fill(100),
      sampleRate: 16000,
      effectiveStartSec: 0,
      effectiveEndSec: 2,
    });
    const resTab1 = await pTab1;
    expect(resTab1.ok).toBe(true);
    expect(resTab1.effectiveStartSec).toBe(0);
    expect(resTab1.cues?.[0]?.text).toBe('ok-0');
    expect(transcribeWindow).toHaveBeenCalledTimes(2);
  });

  it('treats worker crash onerror as transient TRANSCRIBE_FAILED instead of CODEC_UNSUPPORTED and recreates worker', async () => {
    const workers: FakeVodWorker[] = [];
    const createWorker = vi.fn(() => {
      const w = new FakeVodWorker();
      workers.push(w);
      return w;
    });
    const decodeWithOfflineContext = vi.fn(async () => null);
    const transcribeWindow = vi.fn(async () => ({
      provider: 'deepgram' as const,
      cues: [{ startSec: 0, endSec: 1, text: 'Recovered after crash' }],
    }));
    const runner = createVodOffscreenRunner({
      workerUrl: 'chrome-extension://id/vod-decode-worker.js',
      createWorker,
      decodeWithOfflineContext,
      transcribeWindow,
    });

    const mseSourceBase = {
      kind: 'mse-segment' as const,
      mimeType: 'audio/mp4',
      startSec: 0,
      endSec: 5,
      initBase64: '',
      segmentBase64: encodeUint8ArrayToBase64(new Uint8Array([1, 2, 3])),
      sliceOffsetSec: 0,
      segmentKey: 'crash-seg-0-5',
    };

    const pCrash1 = runner.processWindow(
      {
        tabId: 31,
        jobId: 'crash-1',
        windowStartSec: 0,
        windowEndSec: 5,
        sourceLang: 'en',
        source: mseSourceBase,
      },
      makeSettings(),
    );
    const pCrash2 = runner.processWindow(
      {
        tabId: 32,
        jobId: 'crash-2',
        windowStartSec: 0,
        windowEndSec: 5,
        sourceLang: 'en',
        source: mseSourceBase,
      },
      makeSettings(),
    );

    const crashedWorker = workers[0];
    expect(crashedWorker).toBeDefined();
    crashedWorker?.onerror?.(new ErrorEvent('error', { message: 'Worker OOM' }));

    const [r1, r2] = await Promise.all([pCrash1, pCrash2]);
    expect(r1.ok).toBe(false);
    expect(r2.ok).toBe(false);
    if (!r1.ok) {
      expect(r1.errorCode).toBe('TRANSCRIBE_FAILED');
      expect(r1.error).toContain('Worker OOM');
    }
    if (!r2.ok) {
      expect(r2.errorCode).toBe('TRANSCRIBE_FAILED');
    }
    expect(crashedWorker?.terminated).toBe(true);
    expect(decodeWithOfflineContext).not.toHaveBeenCalled();

    const pRetry = runner.processWindow(
      {
        tabId: 31,
        jobId: 'crash-retry',
        windowStartSec: 0,
        windowEndSec: 5,
        sourceLang: 'en',
        source: mseSourceBase,
      },
      makeSettings(),
    );
    expect(createWorker).toHaveBeenCalledTimes(2);
    const healthyWorker = workers[1];
    expect(healthyWorker).toBeDefined();
    healthyWorker?.emitResult({
      ok: true,
      jobId: healthyWorker.decodeJobIdFor(0),
      pcm16k: new Int16Array(16000 * 2).fill(100),
      sampleRate: 16000,
      effectiveStartSec: 0,
      effectiveEndSec: 2,
    });
    const retryRes = await pRetry;
    expect(retryRes.ok).toBe(true);
    expect(retryRes.cues?.[0]?.text).toBe('Recovered after crash');
  });

  it('maps worker postMessage failure to transient TRANSCRIBE_FAILED and recreates worker', async () => {
    const workers: FakeVodWorker[] = [];
    const createWorker = vi.fn(() => {
      const w = new FakeVodWorker();
      if (workers.length === 0) {
        w.throwOnPost = true;
      }
      workers.push(w);
      return w;
    });
    const transcribeWindow = vi.fn(async () => ({
      provider: 'deepgram' as const,
      cues: [{ startSec: 0, endSec: 1, text: 'ok after post retry' }],
    }));
    const runner = createVodOffscreenRunner({
      workerUrl: 'chrome-extension://id/vod-decode-worker.js',
      createWorker,
      transcribeWindow,
    });

    const req = {
      tabId: 33,
      jobId: 'post-fail',
      windowStartSec: 0,
      windowEndSec: 5,
      sourceLang: 'en',
      source: { kind: 'direct-url' as const, url: 'https://a.example/v.mp4' },
    };
    const firstRes = await runner.processWindow(req, makeSettings());
    expect(firstRes.ok).toBe(false);
    if (!firstRes.ok) {
      expect(firstRes.errorCode).toBe('TRANSCRIBE_FAILED');
      expect(firstRes.error).toContain('Worker postMessage failed');
    }
    expect(workers[0]?.terminated).toBe(true);

    const retryPromise = runner.processWindow(req, makeSettings());
    expect(createWorker).toHaveBeenCalledTimes(2);
    const healthyWorker = workers[1];
    expect(healthyWorker).toBeDefined();
    healthyWorker?.emitResult({
      ok: true,
      jobId: healthyWorker.decodeJobIdFor(0),
      pcm16k: new Int16Array(16000 * 2).fill(100),
      sampleRate: 16000,
      effectiveStartSec: 0,
      effectiveEndSec: 2,
    });
    const retryRes = await retryPromise;
    expect(retryRes.ok).toBe(true);
    expect(retryRes.cues?.[0]?.text).toBe('ok after post retry');
  });

  it('propagates httpStatus from VodTranscribeError and keeps worker alive on DataCloneError', async () => {
    const worker = new FakeVodWorker();
    const transcribeWindow = vi.fn(async () => {
      throw new VodTranscribeError('deepgram', 401, 'Unauthorized');
    });
    const runner = createVodOffscreenRunner({
      workerUrl: 'chrome-extension://id/vod-decode-worker.js',
      createWorker: () => worker,
      transcribeWindow,
    });
    const pAuth = runner.processWindow(
      { tabId: 40, frameId: 0, jobId: 'auth-1', windowStartSec: 0, windowEndSec: 5, sourceLang: 'en', source: { kind: 'direct-url', url: 'https://a.example/v.mp4' } },
      makeSettings(),
    );
    worker.emitResult({ ok: true, jobId: worker.decodeJobIdFor(0), pcm16k: new Int16Array(16000).fill(500), sampleRate: 16000, effectiveStartSec: 0, effectiveEndSec: 1 });
    const authRes = await pAuth;
    expect(authRes.ok).toBe(false);
    if (!authRes.ok) {
      expect(authRes.httpStatus).toBe(401);
    }

    const okWorker = new FakeVodWorker();
    const okRunner = createVodOffscreenRunner({
      workerUrl: 'chrome-extension://id/vod-decode-worker.js',
      createWorker: () => okWorker,
      transcribeWindow: vi.fn(async () => ({ provider: 'deepgram' as const, cues: [] })),
    });
    const pGood = okRunner.processWindow(
      { tabId: 41, frameId: 0, jobId: 'good', windowStartSec: 0, windowEndSec: 5, sourceLang: 'en', source: { kind: 'direct-url', url: 'https://a.example/g.mp4' } },
      makeSettings(),
    );
    okWorker.throwErrorOnNext = true;
    const cloneErr = new Error('Could not clone source');
    cloneErr.name = 'DataCloneError';
    okWorker.nextPostError = cloneErr;
    const pBad = okRunner.processWindow(
      { tabId: 42, frameId: 0, jobId: 'bad-clone', windowStartSec: 0, windowEndSec: 5, sourceLang: 'en', source: { kind: 'direct-url', url: 'https://a.example/b.mp4' } },
      makeSettings(),
    );
    const badRes = await pBad;
    expect(badRes.ok).toBe(false);
    expect(okWorker.terminated).toBe(false);
    okWorker.emitResult({ ok: true, jobId: okWorker.decodeJobIdFor(0), pcm16k: new Int16Array(16000).fill(500), sampleRate: 16000, effectiveStartSec: 0, effectiveEndSec: 1 });
    const goodRes = await pGood;
    expect(goodRes.ok).toBe(true);
  });

  it('scopes worker jobIds and fallback segment cache by tabId and frameId', async () => {
    const worker = new FakeVodWorker();
    let offlineCalls = 0;
    const decodeWithOfflineContext = vi.fn(async () => {
      offlineCalls += 1;
      const mono = new Float32Array(16000 * 20).fill(0.4);
      return { sampleRate: 16000, numberOfChannels: 1, length: mono.length, getChannelData: () => mono };
    });
    const runner = createVodOffscreenRunner({
      workerUrl: 'chrome-extension://id/vod-decode-worker.js',
      createWorker: () => worker,
      decodeWithOfflineContext,
      transcribeWindow: vi.fn(async () => ({ provider: 'deepgram' as const, cues: [] })),
    });
    const makeMseReq = (tabId: number, frameId: number, jobId: string) => ({
      tabId,
      frameId,
      jobId,
      windowStartSec: 0,
      windowEndSec: 15,
      sourceLang: 'en',
      source: {
        kind: 'mse-segment' as const,
        mimeType: 'audio/mp4',
        startSec: 0,
        endSec: 20,
        initBase64: '',
        segmentBase64: encodeUint8ArrayToBase64(new Uint8Array([1, 2, 3])),
        sliceOffsetSec: 0,
        segmentKey: 'shared-key',
      },
    });
    const pFrame0 = runner.processWindow(makeMseReq(51, 0, 'vod-1'), makeSettings());
    const pFrame9 = runner.processWindow(makeMseReq(51, 9, 'vod-1'), makeSettings());
    const dup = await runner.processWindow(makeMseReq(51, 0, 'vod-1'), makeSettings());
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.errorCode).toBe('CANCELLED');
    const decodeMsgs = worker.posted.filter(
      (m): m is Extract<VodDecodeWorkerRequest, { readonly type: 'DECODE_WINDOW' }> => m.type === 'DECODE_WINDOW',
    );
    expect(decodeMsgs.map((m) => m.jobId)).toEqual(['51:0:vod-1', '51:9:vod-1']);
    expect(decodeMsgs[0]?.source.kind === 'mse-segment' ? decodeMsgs[0].source.segmentKey : '').toBe('51|shared-key');
    worker.emitResult({ ok: false, jobId: '51:0:vod-1', errorCode: 'CODEC_UNSUPPORTED', error: 'unsupported' });
    const r0 = await pFrame0;
    expect(r0.ok).toBe(true);
    worker.emitResult({ ok: false, jobId: '51:9:vod-1', errorCode: 'CODEC_UNSUPPORTED', error: 'unsupported' });
    const r9 = await pFrame9;
    expect(r9.ok).toBe(true);
    expect(offlineCalls).toBe(1);

    // Different tab with same segmentKey must NOT hit tab 51's fallback cache
    const pTab52 = runner.processWindow(makeMseReq(52, 0, 'vod-1'), makeSettings());
    const msgTab52 = worker.posted.filter((m): m is Extract<VodDecodeWorkerRequest, { readonly type: 'DECODE_WINDOW' }> => m.type === 'DECODE_WINDOW').at(-1);
    expect(msgTab52?.jobId).toBe('52:0:vod-1');
    expect(msgTab52?.source.kind === 'mse-segment' ? msgTab52.source.segmentKey : '').toBe('52|shared-key');
    worker.emitResult({ ok: false, jobId: '52:0:vod-1', errorCode: 'CODEC_UNSUPPORTED', error: 'unsupported' });
    const r52 = await pTab52;
    expect(r52.ok).toBe(true);
    expect(offlineCalls).toBe(2);
  });

  it('ignores late onerror from a replaced worker so the active worker stays healthy', async () => {
    const workers: FakeVodWorker[] = [];
    const createWorker = vi.fn(() => {
      const w = new FakeVodWorker();
      workers.push(w);
      return w;
    });
    const transcribeWindow = vi.fn(async () => ({
      provider: 'deepgram' as const,
      cues: [{ startSec: 0, endSec: 1, text: 'healthy worker result' }],
    }));
    const runner = createVodOffscreenRunner({
      workerUrl: 'chrome-extension://id/vod-decode-worker.js',
      createWorker,
      transcribeWindow,
    });

    const req = {
      tabId: 34,
      jobId: 'stale-worker-err',
      windowStartSec: 0,
      windowEndSec: 5,
      sourceLang: 'en',
      source: { kind: 'direct-url' as const, url: 'https://a.example/v.mp4' },
    };

    // Start a job on worker 0, then dispose to replace the worker
    void runner.processWindow(req, makeSettings());
    const oldWorker = workers[0];
    expect(oldWorker).toBeDefined();
    runner.dispose();

    // New job runs on a fresh worker 1
    const activePromise = runner.processWindow(req, makeSettings());
    expect(createWorker).toHaveBeenCalledTimes(2);
    const activeWorker = workers[1];
    expect(activeWorker).toBeDefined();

    // Late error from oldWorker must NOT terminate activeWorker or fail active pending decode
    oldWorker?.onerror?.(new ErrorEvent('error', { message: 'late stale worker error' }));
    expect(activeWorker?.terminated).toBe(false);

    activeWorker?.emitResult({
      ok: true,
      jobId: activeWorker.decodeJobIdFor(0),
      pcm16k: new Int16Array(16000 * 2).fill(100),
      sampleRate: 16000,
      effectiveStartSec: 0,
      effectiveEndSec: 2,
    });
    const activeRes = await activePromise;
    expect(activeRes.ok).toBe(true);
    expect(activeRes.cues?.[0]?.text).toBe('healthy worker result');
  });

  it('cancels only stale jobs strictly below beforeEpoch for the target frame', async () => {
    const worker = new FakeVodWorker();
    const runner = createVodOffscreenRunner({
      workerUrl: 'chrome-extension://id/vod-decode-worker.js',
      createWorker: () => worker,
      transcribeWindow: vi.fn(async () => ({
        provider: 'deepgram' as const,
        cues: [{ startSec: 0, endSec: 1, text: 'kept' }],
      })),
    });

    const baseSource = { kind: 'direct-url' as const, url: 'https://a.example/epoch.mp4' };
    const pOldFrame0 = runner.processWindow(
      { tabId: 60, frameId: 0, jobId: 'old-0', epoch: 0, windowStartSec: 0, windowEndSec: 5, sourceLang: 'en', source: baseSource },
      makeSettings(),
    );
    const pNewFrame0 = runner.processWindow(
      { tabId: 60, frameId: 0, jobId: 'new-0', epoch: 1, windowStartSec: 300, windowEndSec: 305, sourceLang: 'en', source: baseSource },
      makeSettings(),
    );
    const pOldFrame2 = runner.processWindow(
      { tabId: 60, frameId: 2, jobId: 'old-2', epoch: 0, windowStartSec: 10, windowEndSec: 15, sourceLang: 'en', source: baseSource },
      makeSettings(),
    );

    runner.cancelTab(60, { frameId: 0, beforeEpoch: 1 });

    const oldRes = await pOldFrame0;
    expect(oldRes.ok).toBe(false);
    if (!oldRes.ok) {
      expect(oldRes.errorCode).toBe('CANCELLED');
    }

    worker.emitResult({ ok: true, jobId: '60:0:new-0', pcm16k: new Int16Array(16000).fill(100), sampleRate: 16000, effectiveStartSec: 300, effectiveEndSec: 301 });
    worker.emitResult({ ok: true, jobId: '60:2:old-2', pcm16k: new Int16Array(16000).fill(100), sampleRate: 16000, effectiveStartSec: 10, effectiveEndSec: 11 });

    const [newRes, otherFrameRes] = await Promise.all([pNewFrame0, pOldFrame2]);
    expect(newRes.ok).toBe(true);
    expect(otherFrameRes.ok).toBe(true);
  });
});
