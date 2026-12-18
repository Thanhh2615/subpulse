import { describe, expect, it, vi } from 'vitest';
import {
  createVodOffscreenRunner,
  type VodWorkerLike,
} from '../src/offscreen/vod-offscreen-runner';
import type {
  VodDecodeWorkerRequest,
  VodDecodeWorkerResult,
} from '../src/offscreen/vod-decode-engine';
import { encodeUint8ArrayToBase64 } from '../src/providers/vod-transcriber';
import { DEFAULT_SETTINGS } from '../src/shared/settings';
import type { SubPulseSettings, VodProcessWindowRequest } from '../src/shared/types';

class FakeVodWorker implements VodWorkerLike {
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  readonly posted: VodDecodeWorkerRequest[] = [];
  terminated = false;

  postMessage(message: VodDecodeWorkerRequest): void {
    this.posted.push(message);
  }

  emitResult(result: VodDecodeWorkerResult): void {
    this.onmessage?.({ data: result } as MessageEvent<unknown>);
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
      jobId: 'job-1',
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
      jobId: 'job-mse-fb',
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
      jobId: 'job-a',
      pcm16k: new Int16Array(16000).fill(500),
      sampleRate: 16000,
      effectiveStartSec: 0,
      effectiveEndSec: 1,
    });
    worker.emitResult({
      ok: true,
      jobId: 'job-b',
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
    expect(worker.posted.some((m) => m.type === 'CANCEL_JOB' && m.jobId === 'job-a')).toBe(true);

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
      expect(res.errorCode).toBe('FETCH_BLOCKED');
      expect(worker.posted.some((m) => m.type === 'CANCEL_JOB' && m.jobId === 'job-hang')).toBe(
        true,
      );
    } finally {
      vi.useRealTimers();
    }
  });
});
