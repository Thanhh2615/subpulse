import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const engineMocks = vi.hoisted(() => ({
  decodeWindow: vi.fn(),
  cancelJob: vi.fn(),
  resetCache: vi.fn(),
}));

vi.mock('../src/offscreen/vod-decode-engine', () => ({
  createVodDecodeEngine: () => engineMocks,
}));

type WorkerMessageHandler = (event: MessageEvent<unknown>) => void;

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
}

describe('vod-decode-worker runtime', () => {
  const postMessageSpy = vi.fn();
  const originalPostMessage = Object.getOwnPropertyDescriptor(globalThis, 'postMessage');
  const originalOnMessage = Object.getOwnPropertyDescriptor(globalThis, 'onmessage');

  beforeEach(() => {
    engineMocks.decodeWindow.mockReset();
    engineMocks.cancelJob.mockReset();
    engineMocks.resetCache.mockReset();
    postMessageSpy.mockReset();
    Object.defineProperty(globalThis, 'postMessage', {
      value: postMessageSpy,
      configurable: true,
      writable: true,
    });
    vi.resetModules();
  });

  afterEach(() => {
    if (originalPostMessage) {
      Object.defineProperty(globalThis, 'postMessage', originalPostMessage);
    } else {
      Reflect.deleteProperty(globalThis, 'postMessage');
    }
    if (originalOnMessage) {
      Object.defineProperty(globalThis, 'onmessage', originalOnMessage);
    } else {
      Reflect.deleteProperty(globalThis, 'onmessage');
    }
  });

  async function loadWorkerHandler(): Promise<WorkerMessageHandler> {
    await import('../src/offscreen/vod-decode-worker');
    const handler: unknown = Reflect.get(globalThis, 'onmessage');
    expect(typeof handler).toBe('function');
    return handler as WorkerMessageHandler;
  }

  it('ignores malformed or unknown worker messages without touching the engine', async () => {
    const handler = await loadWorkerHandler();

    handler({ data: null } as MessageEvent<unknown>);
    handler({ data: {} } as MessageEvent<unknown>);
    handler({ data: { type: 'UNKNOWN_COMMAND' } } as MessageEvent<unknown>);
    handler({ data: 'not-an-object' } as MessageEvent<unknown>);

    expect(engineMocks.decodeWindow).not.toHaveBeenCalled();
    expect(engineMocks.cancelJob).not.toHaveBeenCalled();
    expect(engineMocks.resetCache).not.toHaveBeenCalled();
    expect(postMessageSpy).not.toHaveBeenCalled();
  });

  it('routes CANCEL_JOB and RESET_CACHE commands synchronously without posting responses', async () => {
    const handler = await loadWorkerHandler();

    handler({ data: { type: 'CANCEL_JOB', jobId: 'job-9' } } as MessageEvent<unknown>);
    handler({ data: { type: 'RESET_CACHE' } } as MessageEvent<unknown>);

    expect(engineMocks.cancelJob).toHaveBeenCalledWith('job-9');
    expect(engineMocks.resetCache).toHaveBeenCalledTimes(1);
    expect(postMessageSpy).not.toHaveBeenCalled();
  });

  it('transfers non-empty PCM buffers back to the main thread after DECODE_WINDOW', async () => {
    const pcm = new Int16Array([10, -20, 30]);
    const result = {
      ok: true,
      jobId: 'job-1',
      pcm16k: pcm,
      sampleRate: 16000,
      effectiveStartSec: 0,
      effectiveEndSec: 1,
      nextSliceOffsetSec: 1,
    };
    engineMocks.decodeWindow.mockResolvedValue(result);
    const handler = await loadWorkerHandler();

    handler({
      data: {
        type: 'DECODE_WINDOW',
        jobId: 'job-1',
        source: { kind: 'direct-url', url: 'https://cdn.example.com/a.mp4' },
        windowStartSec: 0,
        windowEndSec: 1,
      },
    } as MessageEvent<unknown>);
    await flushMicrotasks();

    expect(engineMocks.decodeWindow).toHaveBeenCalledTimes(1);
    expect(postMessageSpy).toHaveBeenCalledTimes(1);
    expect(postMessageSpy.mock.calls[0]?.[0]).toBe(result);
    expect(postMessageSpy.mock.calls[0]?.[1]).toEqual([pcm.buffer]);
  });

  it('does not pass a transfer list for empty PCM or error results', async () => {
    const emptyPcmResult = {
      ok: true,
      jobId: 'job-empty',
      pcm16k: new Int16Array(0),
      sampleRate: 16000,
      effectiveStartSec: 0,
      effectiveEndSec: 0,
      nextSliceOffsetSec: 0,
    };
    const errorResult = {
      ok: false,
      jobId: 'job-err',
      errorCode: 'CODEC_UNSUPPORTED',
      error: 'no decodable audio',
    };
    engineMocks.decodeWindow
      .mockResolvedValueOnce(emptyPcmResult)
      .mockResolvedValueOnce(errorResult);
    const handler = await loadWorkerHandler();

    handler({
      data: { type: 'DECODE_WINDOW', jobId: 'job-empty', source: {}, windowStartSec: 0, windowEndSec: 1 },
    } as MessageEvent<unknown>);
    handler({
      data: { type: 'DECODE_WINDOW', jobId: 'job-err', source: {}, windowStartSec: 1, windowEndSec: 2 },
    } as MessageEvent<unknown>);
    await flushMicrotasks();

    expect(postMessageSpy.mock.calls[0]?.length).toBe(1);
    expect(postMessageSpy.mock.calls[0]?.[0]).toBe(emptyPcmResult);
    expect(postMessageSpy.mock.calls[1]?.length).toBe(1);
    expect(postMessageSpy.mock.calls[1]?.[0]).toBe(errorResult);
  });

  it('maps unexpected decode rejections to CODEC_UNSUPPORTED with Error message or fallback text', async () => {
    engineMocks.decodeWindow
      .mockRejectedValueOnce(new Error('decoder exploded'))
      .mockRejectedValueOnce('non-error rejection');
    const handler = await loadWorkerHandler();

    handler({
      data: { type: 'DECODE_WINDOW', jobId: 'job-a', source: {}, windowStartSec: 0, windowEndSec: 1 },
    } as MessageEvent<unknown>);
    handler({
      data: { type: 'DECODE_WINDOW', jobId: 'job-b', source: {}, windowStartSec: 1, windowEndSec: 2 },
    } as MessageEvent<unknown>);
    await flushMicrotasks();

    expect(postMessageSpy).toHaveBeenNthCalledWith(1, {
      ok: false,
      jobId: 'job-a',
      errorCode: 'CODEC_UNSUPPORTED',
      error: 'decoder exploded',
    });
    expect(postMessageSpy).toHaveBeenNthCalledWith(2, {
      ok: false,
      jobId: 'job-b',
      errorCode: 'CODEC_UNSUPPORTED',
      error: 'Unexpected VOD worker error',
    });
  });
});
