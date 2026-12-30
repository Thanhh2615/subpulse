import { describe, expect, it, vi } from 'vitest';
import {
  createVodDecodeEngine,
  createVodUrlFetchFn,
  hasBlockedHlsEncryption,
  isSameSiteUrl,
  vodUrlRetryDelay,
  type VodAudioSampleLike,
  type VodAudioTrackLike,
  type VodInputLike,
} from '../src/offscreen/vod-decode-engine';
import { encodeUint8ArrayToBase64 } from '../src/providers/vod-transcriber';
import type { VodSourceDescriptor } from '../src/shared/types';

function makeFakeSample(options: {
  timestamp: number;
  duration: number;
  sampleRate: number;
  channels: Float32Array[];
  throwOnCopy?: boolean;
}): {
  sample: VodAudioSampleLike;
  copyCalls: Array<{ planeIndex: number; format?: string }>;
  closeSpy: ReturnType<typeof vi.fn>;
} {
  const copyCalls: Array<{ planeIndex: number; format?: string }> = [];
  const closeSpy = vi.fn();
  const frameCount = options.channels[0]?.length ?? 0;

  const sample: VodAudioSampleLike = {
    timestamp: options.timestamp,
    duration: options.duration,
    sampleRate: options.sampleRate,
    numberOfChannels: options.channels.length,
    numberOfFrames: frameCount,
    copyTo(dest, copyOpts) {
      copyCalls.push({ planeIndex: copyOpts.planeIndex, format: copyOpts.format });
      if (options.throwOnCopy) {
        throw new Error('copyTo failed');
      }
      const plane = options.channels[copyOpts.planeIndex];
      if (plane && dest instanceof Float32Array) {
        dest.set(plane.subarray(0, dest.length));
      }
    },
    close: closeSpy,
  };

  return { sample, copyCalls, closeSpy };
}

function makeFakeInput(options: {
  isLive?: boolean;
  canDecode?: boolean;
  firstTimestamp?: number | null;
  hasTrack?: boolean;
  samples?: VodAudioSampleLike[];
  onDispose?: () => void;
  computeDurationSpy?: ReturnType<typeof vi.fn>;
}): {
  input: VodInputLike;
  disposeSpy: ReturnType<typeof vi.fn>;
  sinkSamplesSpy: ReturnType<typeof vi.fn>;
} {
  const disposeSpy = vi.fn(() => {
    options.onDispose?.();
  });
  const sinkSamplesSpy = vi.fn();

  const track: VodAudioTrackLike = {
    isLive: vi.fn(async () => options.isLive ?? false),
    canDecode: vi.fn(async () => options.canDecode ?? true),
    getFirstTimestampOrNull: vi.fn(async () =>
      options.firstTimestamp !== undefined ? options.firstTimestamp : 0,
    ),
  };

  const input: VodInputLike = {
    disposed: false,
    getPrimaryAudioTrack: vi.fn(async () => (options.hasTrack === false ? null : track)),
    computeDuration: options.computeDurationSpy ?? vi.fn(async () => 999),
    createAudioSampleIterator(startSec, endSec) {
      sinkSamplesSpy(startSec, endSec);
      const list = options.samples ?? [];
      async function* gen(): AsyncGenerator<VodAudioSampleLike, void, unknown> {
        for (const s of list) {
          yield s;
        }
      }
      return gen();
    },
    dispose() {
      input.disposed = true;
      disposeSpy();
    },
  };

  return { input, disposeSpy, sinkSamplesSpy };
}

describe('vod-decode-engine helpers', () => {
  it('detects same-site vs cross-site URLs accurately including multi-part ccTLDs', () => {
    expect(isSameSiteUrl('https://cdn.example.com/v.mp4', 'https://www.example.com/watch')).toBe(
      true,
    );
    expect(isSameSiteUrl('https://cdn.other.com/v.mp4', 'https://www.example.com/watch')).toBe(
      false,
    );
    expect(isSameSiteUrl('https://a.co.uk/v.mp4', 'https://b.co.uk/watch')).toBe(false);
    expect(isSameSiteUrl('https://cdn.bbc.co.uk/v.mp4', 'https://www.bbc.co.uk/watch')).toBe(true);
    expect(isSameSiteUrl('https://cdn.example.com/v.mp4', undefined)).toBe(false);
  });

  it('detects #EXT-X-KEY (METHOD != NONE) and #EXT-X-SESSION-KEY as blocked encryption', () => {
    expect(
      hasBlockedHlsEncryption(
        '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="https://k.example/key"\n#EXTINF:6,\nseg.ts\n',
      ),
    ).toBe(true);
    expect(
      hasBlockedHlsEncryption(
        '#EXTM3U\n#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="skd://key"\n',
      ),
    ).toBe(true);
    expect(
      hasBlockedHlsEncryption('#EXTM3U\n#EXT-X-KEY:METHOD=NONE\n#EXTINF:6,\nseg.ts\n#EXT-X-ENDLIST'),
    ).toBe(false);
    expect(hasBlockedHlsEncryption('#EXTM3U\n#EXTINF:6,\nseg.ts\n#EXT-X-ENDLIST')).toBe(false);
  });

  it('disables UrlSource retries for permanent 4xx HTTP errors and allows retry for transient 408/425/429/5xx and AbortError', () => {
    expect(vodUrlRetryDelay(0, new Error('HTTP 403 Forbidden'))).toBeNull();
    expect(vodUrlRetryDelay(0, new Error('HTTP 404 Not Found'))).toBeNull();
    expect(vodUrlRetryDelay(0, new Error('HTTP 408 Request Timeout'))).toBe(0.4);
    expect(vodUrlRetryDelay(0, new Error('HTTP 425 Too Early'))).toBe(0.4);
    expect(vodUrlRetryDelay(0, new Error('HTTP 429 Too Many Requests'))).toBe(0.4);
    expect(vodUrlRetryDelay(0, new Error('HTTP 503 Service Unavailable'))).toBe(0.4);
    const abortErr = new Error('aborted');
    abortErr.name = 'AbortError';
    expect(vodUrlRetryDelay(0, abortErr)).toBeNull();
    expect(vodUrlRetryDelay(0, new Error('failed loading clip-404-audio.mp4'))).toBe(0.4);
  });

  it('custom fetchFn applies credentials policy, links job AbortSignal, blocks encrypted .m3u8, and caps 200 OK > 2 MiB', async () => {
    const receivedCalls: Array<{ url: string; init?: RequestInit }> = [];
    const baseFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      receivedCalls.push({ url, init });

      if (url.includes('encrypted-variant.m3u8')) {
        return new Response(
          '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.example.com/key"\n#EXTINF:6,\nseg0.ts\n#EXT-X-ENDLIST',
          { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } },
        );
      }
      if (url.includes('streamed-huge-200.mp4')) {
        const chunk = new Uint8Array(600 * 1024);
        let sent = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent >= 5) {
              controller.close();
              return;
            }
            sent += 1;
            controller.enqueue(chunk);
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'video/mp4' },
        });
      }
      if (url.includes('huge-200.mp4')) {
        return new Response(new Uint8Array(16), {
          status: 200,
          headers: {
            'content-type': 'video/mp4',
            'content-length': String(3 * 1024 * 1024),
          },
        });
      }
      if (url.includes('forbidden.mp4')) {
        return new Response('Forbidden', { status: 403 });
      }
      if (url.includes('transient-503.mp4')) {
        return new Response('Unavailable', { status: 503 });
      }
      if (url.includes('rate-limited-429.mp4')) {
        return new Response('Slow down', { status: 429 });
      }
      return new Response(new Uint8Array(64), {
        status: 206,
        headers: { 'content-type': 'video/mp4', 'content-range': 'bytes 0-63/1000' },
      });
    });

    const jobController = new AbortController();
    const fetchFn = createVodUrlFetchFn({
      sourceKind: 'hls',
      rootUrl: 'https://cdn.site.com/master.m3u8',
      pageUrl: 'https://www.site.com/watch?v=1',
      getActiveSignal: () => jobController.signal,
      baseFetch: baseFetch as typeof fetch,
    });

    // Same-site -> credentials: 'include'
    await fetchFn('https://cdn.site.com/seg.mp4', { headers: { Range: 'bytes=0-63' } });
    expect(receivedCalls[0]?.init?.credentials).toBe('include');

    // Cross-site -> credentials: 'omit'
    await fetchFn('https://cdn.external.net/seg.mp4', { headers: { Range: 'bytes=0-63' } });
    expect(receivedCalls[1]?.init?.credentials).toBe('omit');

    // Linked job signal aborts fetch signal even when caller passes another signal
    const internalCtrl = new AbortController();
    await fetchFn('https://cdn.external.net/check.mp4', { signal: internalCtrl.signal });
    const passedSignal = receivedCalls[2]?.init?.signal;
    expect(passedSignal).toBeDefined();
    expect(passedSignal?.aborted).toBe(false);
    jobController.abort();
    expect(passedSignal?.aborted).toBe(true);

    // Reset job signal for remaining checks
    const activeCtrl = new AbortController();
    const fetchFn2 = createVodUrlFetchFn({
      sourceKind: 'direct-url',
      rootUrl: 'https://cdn.external.net/huge-200.mp4',
      pageUrl: 'https://www.site.com/watch',
      getActiveSignal: () => activeCtrl.signal,
      baseFetch: baseFetch as typeof fetch,
    });

    // Encrypted .m3u8 throws DRM_BLOCKED before mediabunny decrypts
    await expect(
      fetchFn2('https://cdn.external.net/encrypted-variant.m3u8'),
    ).rejects.toMatchObject({ code: 'DRM_BLOCKED' });

    // 200 OK with Content-Length > 2 MiB throws FETCH_BLOCKED
    await expect(
      fetchFn2('https://cdn.external.net/huge-200.mp4', { headers: { Range: 'bytes=0-65535' } }),
    ).rejects.toMatchObject({ code: 'FETCH_BLOCKED' });

    // Streamed 200 OK without Content-Length exceeding 2 MiB fails when read
    const streamedRes = await fetchFn2('https://cdn.external.net/streamed-huge-200.mp4', {
      headers: { Range: 'bytes=0-65535' },
    });
    await expect(streamedRes.arrayBuffer()).rejects.toMatchObject({ code: 'FETCH_BLOCKED' });

    // 403 throws FETCH_BLOCKED immediately
    await expect(
      fetchFn2('https://cdn.external.net/forbidden.mp4'),
    ).rejects.toMatchObject({ code: 'FETCH_BLOCKED' });

    // Transient 503/429 throw plain Error so UrlSource can retry once before classifying transient
    const transient503 = fetchFn2('https://cdn.external.net/transient-503.mp4');
    await expect(transient503).rejects.toThrow('Media HTTP 503');
    await expect(transient503).rejects.not.toMatchObject({ code: 'FETCH_BLOCKED' });
    const rateLimited429 = fetchFn2('https://cdn.external.net/rate-limited-429.mp4');
    await expect(rateLimited429).rejects.toThrow('Media HTTP 429');
    await expect(rateLimited429).rejects.not.toMatchObject({ code: 'FETCH_BLOCKED' });
  });

  it('sniffs #EXTM3U AES-128 on opaque octet-stream URLs, passes HTTP 416 through, preserves redirected url, and allows >2 MiB 200 OK HLS segments', async () => {
    const baseFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/opaque-variant?id=7')) {
        return new Response(
          '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="https://k.example/k"\n#EXTINF:6,\nseg.ts\n',
          { status: 200, headers: { 'content-type': 'application/octet-stream' } },
        );
      }
      if (url.includes('/redirected-master')) {
        const resp = new Response('#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\nseg.ts\n#EXT-X-ENDLIST', {
          status: 200,
          headers: {
            'content-type': 'application/vnd.apple.mpegurl',
            'content-encoding': 'gzip',
            'content-length': '12',
          },
        });
        Object.defineProperty(resp, 'url', { value: 'https://edge-cdn.example/live/index.m3u8' });
        Object.defineProperty(resp, 'redirected', { value: true });
        return resp;
      }
      if (url.includes('/eof-range')) {
        return new Response('', { status: 416, headers: { 'content-range': 'bytes */1024' } });
      }
      if (url.includes('/big-hls-seg.ts')) {
        return new Response(new Uint8Array(64), {
          status: 200,
          headers: {
            'content-type': 'video/mp2t',
            'content-length': String(3 * 1024 * 1024),
          },
        });
      }
      return new Response(new Uint8Array(16), { status: 206 });
    });

    const ctrl = new AbortController();
    const hlsFetch = createVodUrlFetchFn({
      sourceKind: 'hls',
      rootUrl: 'https://origin.example/master.m3u8',
      pageUrl: 'https://watch.example/',
      getActiveSignal: () => ctrl.signal,
      baseFetch: baseFetch as typeof fetch,
    });

    // Opaque non-.m3u8 octet-stream encrypted variant MUST throw DRM_BLOCKED
    await expect(
      hlsFetch('https://origin.example/opaque-variant?id=7', { headers: { Range: 'bytes=0-65535' } }),
    ).rejects.toMatchObject({ code: 'DRM_BLOCKED' });

    // Redirected manifest preserves url & redirected and strips stale content-encoding/content-length
    const redirectedRes = await hlsFetch('https://origin.example/redirected-master');
    expect(redirectedRes.url).toBe('https://edge-cdn.example/live/index.m3u8');
    expect(redirectedRes.redirected).toBe(true);
    expect(redirectedRes.headers.get('content-encoding')).toBeNull();
    expect(redirectedRes.headers.get('content-length')).toBeNull();

    // HTTP 416 passes through untouched for mediabunny EOF/size discovery
    const res416 = await hlsFetch('https://origin.example/eof-range', {
      headers: { Range: 'bytes=1024-2048' },
    });
    expect(res416.status).toBe(416);

    // 3 MiB 200 OK HLS segment with Range header succeeds (under 16 MiB HLS cap, not 2 MiB direct cap)
    const segRes = await hlsFetch('https://origin.example/big-hls-seg.ts', {
      headers: { Range: 'bytes=0-65535' },
    });
    expect(segRes.status).toBe(200);
  });
});

describe('createVodDecodeEngine', () => {
  it('decodes direct-url with f32-planar, preserves 5.1 center channel, closes samples, and returns effectiveStartSec', async () => {
    const frames = 4800; // 0.1s at 48kHz -> 1600 samples at 16kHz
    const silence = new Float32Array(frames);
    const center = new Float32Array(frames).fill(0.6);
    const { sample, copyCalls, closeSpy } = makeFakeSample({
      timestamp: 8.125,
      duration: 0.1,
      sampleRate: 48000,
      channels: [silence, silence, center, silence, silence, silence],
    });
    const fake = makeFakeInput({ samples: [sample] });

    const engine = createVodDecodeEngine({
      createUrlInput: vi.fn(() => fake.input),
    });

    const source: VodSourceDescriptor = {
      kind: 'direct-url',
      url: 'https://cdn.example.com/movie.mp4',
      pageUrl: 'https://www.example.com/watch',
    };
    const res = await engine.decodeWindow({
      type: 'DECODE_WINDOW',
      jobId: 'job-1',
      windowStartSec: 8,
      windowEndSec: 23,
      source,
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.sampleRate).toBe(16000);
    expect(res.pcm16k.length).toBe(1600);
    // Center channel 0.6 / 6 channels = 0.1 -> ~3277
    expect(res.pcm16k[100]).toBeGreaterThan(2500);
    expect(res.effectiveStartSec).toBeCloseTo(8.125, 3);
    expect(res.effectiveEndSec).toBeCloseTo(8.225, 3);
    expect(copyCalls).toHaveLength(6);
    expect(copyCalls.every((c) => c.format === 'f32-planar')).toBe(true);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(fake.input.computeDuration).not.toHaveBeenCalled();
  });

  it('rejects live HLS via audioTrack.isLive() without calling computeDuration()', async () => {
    const computeDurationSpy = vi.fn(async () => 999);
    const fake = makeFakeInput({ isLive: true, computeDurationSpy });
    const engine = createVodDecodeEngine({
      createUrlInput: vi.fn(() => fake.input),
    });

    const res = await engine.decodeWindow({
      type: 'DECODE_WINDOW',
      jobId: 'job-live',
      windowStartSec: 0,
      windowEndSec: 8,
      source: { kind: 'hls', url: 'https://live.example.com/stream.m3u8' },
    });

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.errorCode).toBe('LIVE_STREAM');
    expect(computeDurationSpy).not.toHaveBeenCalled();
    expect(fake.disposeSpy).toHaveBeenCalledTimes(1);
  });

  it('closes AudioSample in finally even when copyTo throws or job is cancelled', async () => {
    const { sample: errSample, closeSpy: errCloseSpy } = makeFakeSample({
      timestamp: 0,
      duration: 0.1,
      sampleRate: 16000,
      channels: [new Float32Array(1600)],
      throwOnCopy: true,
    });
    const fakeErr = makeFakeInput({ samples: [errSample] });
    const engine = createVodDecodeEngine({
      createUrlInput: vi.fn(() => fakeErr.input),
    });

    const errRes = await engine.decodeWindow({
      type: 'DECODE_WINDOW',
      jobId: 'job-err',
      windowStartSec: 0,
      windowEndSec: 8,
      source: { kind: 'direct-url', url: 'https://cdn.example.com/bad.mp4' },
    });
    expect(errRes.ok).toBe(false);
    expect(errCloseSpy).toHaveBeenCalledTimes(1);

    // Mid-iteration cancel
    const close1 = vi.fn();
    const close2 = vi.fn();
    let releaseSecond!: () => void;
    const waitSecond = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const cancelDisposeSpy = vi.fn();
    const slowInput: VodInputLike = {
      disposed: false,
      getPrimaryAudioTrack: async () => ({
        isLive: async () => false,
        canDecode: async () => true,
        getFirstTimestampOrNull: async () => 0,
      }),
      createAudioSampleIterator() {
        async function* gen(): AsyncGenerator<VodAudioSampleLike, void, unknown> {
          yield {
            timestamp: 0,
            duration: 0.5,
            sampleRate: 16000,
            numberOfChannels: 1,
            numberOfFrames: 8000,
            copyTo(dest) {
              if (dest instanceof Float32Array) dest.fill(0.1);
            },
            close: close1,
          };
          await waitSecond;
          yield {
            timestamp: 0.5,
            duration: 0.5,
            sampleRate: 16000,
            numberOfChannels: 1,
            numberOfFrames: 8000,
            copyTo() {},
            close: close2,
          };
        }
        return gen();
      },
      dispose() {
        slowInput.disposed = true;
        cancelDisposeSpy();
      },
    };

    const engine2 = createVodDecodeEngine({
      createUrlInput: vi.fn(() => slowInput),
    });

    const pending = engine2.decodeWindow({
      type: 'DECODE_WINDOW',
      jobId: 'job-cancel',
      windowStartSec: 0,
      windowEndSec: 8,
      source: { kind: 'direct-url', url: 'https://cdn.example.com/slow.mp4' },
    });
    await Promise.resolve();
    await Promise.resolve();
    engine2.cancelJob('job-cancel');
    releaseSecond();
    const cancelRes = await pending;
    expect(cancelRes.ok).toBe(false);
    if (!cancelRes.ok) {
      expect(cancelRes.errorCode).toBe('CANCELLED');
    }
    expect(close1).toHaveBeenCalledTimes(1);
    expect(cancelDisposeSpy).toHaveBeenCalled();
  });

  it('caches up to 2 UrlSource Inputs and LRU-disposes the oldest', async () => {
    const fakes = [makeFakeInput({ samples: [] }), makeFakeInput({ samples: [] }), makeFakeInput({ samples: [] })];
    let idx = 0;
    const createUrlInput = vi.fn(() => fakes[idx++]!.input);
    const engine = createVodDecodeEngine({ createUrlInput });

    await engine.decodeWindow({
      type: 'DECODE_WINDOW',
      jobId: 'j1',
      windowStartSec: 0,
      windowEndSec: 8,
      source: { kind: 'direct-url', url: 'https://cdn.example.com/1.mp4' },
    });
    // Repeat URL 1 -> reuses cache
    await engine.decodeWindow({
      type: 'DECODE_WINDOW',
      jobId: 'j1b',
      windowStartSec: 8,
      windowEndSec: 16,
      source: { kind: 'direct-url', url: 'https://cdn.example.com/1.mp4' },
    });
    expect(createUrlInput).toHaveBeenCalledTimes(1);

    await engine.decodeWindow({
      type: 'DECODE_WINDOW',
      jobId: 'j2',
      windowStartSec: 0,
      windowEndSec: 8,
      source: { kind: 'direct-url', url: 'https://cdn.example.com/2.mp4' },
    });
    await engine.decodeWindow({
      type: 'DECODE_WINDOW',
      jobId: 'j3',
      windowStartSec: 0,
      windowEndSec: 8,
      source: { kind: 'direct-url', url: 'https://cdn.example.com/3.mp4' },
    });

    expect(createUrlInput).toHaveBeenCalledTimes(3);
    expect(fakes[0]!.disposeSpy).toHaveBeenCalledTimes(1);
    expect(fakes[1]!.disposeSpy).not.toHaveBeenCalled();
  });

  it('keys URL Input cache by pageUrl origin and does not evict or dispose an in-flight active Input', async () => {
    let releaseFirst!: () => void;
    const waitFirst = new Promise<void>((res) => {
      releaseFirst = res;
    });
    const dispose1 = vi.fn();
    const dispose2 = vi.fn();
    const dispose3 = vi.fn();
    const makeTrack = () => ({
      isLive: async () => false,
      canDecode: async () => true,
      getFirstTimestampOrNull: async () => 0,
    });
    const inputs: VodInputLike[] = [
      {
        disposed: false,
        getPrimaryAudioTrack: async () => makeTrack(),
        createAudioSampleIterator() {
          async function* gen() {
            await waitFirst;
          }
          return gen();
        },
        dispose() {
          this.disposed = true;
          dispose1();
        },
      },
      makeFakeInput({ samples: [], onDispose: dispose2 }).input,
      makeFakeInput({ samples: [], onDispose: dispose3 }).input,
    ];
    let idx = 0;
    const createUrlInput = vi.fn(() => inputs[idx++]!);
    const engine = createVodDecodeEngine({ createUrlInput });

    // Start in-flight job on same URL with pageA
    const p1 = engine.decodeWindow({
      type: 'DECODE_WINDOW',
      jobId: 'active-1',
      windowStartSec: 0,
      windowEndSec: 8,
      source: {
        kind: 'direct-url',
        url: 'https://shared.example/video.mp4',
        pageUrl: 'https://site-a.example/watch',
      },
    });
    await Promise.resolve();

    // Same media URL from different pageUrl origin must NOT reuse pageA's credentials Input
    await engine.decodeWindow({
      type: 'DECODE_WINDOW',
      jobId: 'other-origin',
      windowStartSec: 0,
      windowEndSec: 8,
      source: {
        kind: 'direct-url',
        url: 'https://shared.example/video.mp4',
        pageUrl: 'https://site-b.example/watch',
      },
    });
    expect(createUrlInput).toHaveBeenCalledTimes(2);

    // 3rd URL while active-1 is STILL running must NOT evict active-1's Input (evicts idle #2 instead)
    await engine.decodeWindow({
      type: 'DECODE_WINDOW',
      jobId: 'third',
      windowStartSec: 0,
      windowEndSec: 8,
      source: {
        kind: 'direct-url',
        url: 'https://third.example/v3.mp4',
        pageUrl: 'https://site-c.example/watch',
      },
    });
    expect(dispose1).not.toHaveBeenCalled();
    expect(dispose2).toHaveBeenCalledTimes(1);

    releaseFirst();
    const res1 = await p1;
    expect(res1.ok).toBe(true);
  });

  it('decodes MSE BufferSource (including empty initBase64), refines startSec only within 2s, and slices > 15s', async () => {
    // Case 1: Empty initBase64 + internal timestamp 0.0 while source.startSec = 40.0 (> 2s diff -> keep 40.0)
    const sampleZero = makeFakeSample({
      timestamp: 0,
      duration: 2,
      sampleRate: 16000,
      channels: [new Float32Array(32000).fill(0.2)],
    });
    const fakeMse1 = makeFakeInput({ firstTimestamp: 0, samples: [sampleZero.sample] });

    // Case 2: Aligned timestamp 40.3 while source.startSec = 40.0 (<= 2s diff -> refine to 40.3)
    const sampleAligned = makeFakeSample({
      timestamp: 40.3,
      duration: 2,
      sampleRate: 16000,
      channels: [new Float32Array(32000).fill(0.2)],
    });
    const fakeMse2 = makeFakeInput({ firstTimestamp: 40.3, samples: [sampleAligned.sample] });

    // Case 3: Long 20s MSE segment -> stops at 15s and returns nextSliceOffsetSec
    const longSamples: VodAudioSampleLike[] = [];
    for (let sec = 0; sec < 20; sec += 5) {
      longSamples.push(
        makeFakeSample({
          timestamp: sec,
          duration: 5,
          sampleRate: 16000,
          channels: [new Float32Array(16000 * 5).fill(0.1)],
        }).sample,
      );
    }
    const fakeMse3 = makeFakeInput({ firstTimestamp: 0, samples: longSamples });

    const inputs = [fakeMse1.input, fakeMse2.input, fakeMse3.input];
    let callIdx = 0;
    const capturedBuffers: Uint8Array[] = [];
    const engine = createVodDecodeEngine({
      createBufferInput: vi.fn((bytes) => {
        capturedBuffers.push(bytes);
        return inputs[callIdx++]!;
      }),
    });

    const segBase64 = encodeUint8ArrayToBase64(new Uint8Array([1, 2, 3, 4]));
    const initBase64 = encodeUint8ArrayToBase64(new Uint8Array([9, 8]));

    const res1 = await engine.decodeWindow({
      type: 'DECODE_WINDOW',
      jobId: 'mse-1',
      windowStartSec: 40,
      windowEndSec: 42,
      source: {
        kind: 'mse-segment',
        mimeType: 'audio/mp4',
        startSec: 40,
        endSec: 42,
        initBase64: '',
        segmentBase64: segBase64,
      },
    });
    expect(res1.ok).toBe(true);
    if (res1.ok) {
      expect(res1.effectiveStartSec).toBeCloseTo(40, 2);
      expect(res1.nextSliceOffsetSec).toBeUndefined();
    }
    expect(Array.from(capturedBuffers[0] ?? [])).toEqual([1, 2, 3, 4]);
    expect(fakeMse1.disposeSpy).toHaveBeenCalledTimes(1);

    const res2 = await engine.decodeWindow({
      type: 'DECODE_WINDOW',
      jobId: 'mse-2',
      windowStartSec: 40,
      windowEndSec: 42,
      source: {
        kind: 'mse-segment',
        mimeType: 'audio/mp4',
        startSec: 40,
        endSec: 42,
        initBase64,
        segmentBase64: segBase64,
      },
    });
    expect(res2.ok).toBe(true);
    if (res2.ok) {
      expect(res2.effectiveStartSec).toBeCloseTo(40.3, 2);
    }
    expect(Array.from(capturedBuffers[1] ?? [])).toEqual([9, 8, 1, 2, 3, 4]);

    const res3 = await engine.decodeWindow({
      type: 'DECODE_WINDOW',
      jobId: 'mse-3',
      windowStartSec: 100,
      windowEndSec: 120,
      source: {
        kind: 'mse-segment',
        mimeType: 'audio/mp4',
        startSec: 100,
        endSec: 120,
        initBase64,
        segmentBase64: segBase64,
        sliceOffsetSec: 0,
      },
    });
    expect(res3.ok).toBe(true);
    if (res3.ok) {
      expect(res3.effectiveStartSec).toBeCloseTo(100, 2);
      expect(res3.effectiveEndSec).toBeCloseTo(115, 2);
      expect(res3.nextSliceOffsetSec).toBeCloseTo(15, 2);
      expect(res3.pcm16k.length).toBe(16000 * 15);
    }
  });

  it('classifies transient HTTP 5xx/429/timeout errors as TRANSCRIBE_FAILED and permanent 4xx as FETCH_BLOCKED', async () => {
    const makeThrowingInput = (err: Error): VodInputLike => {
      const base = makeFakeInput({ samples: [] }).input;
      return {
        ...base,
        disposed: false,
        getPrimaryAudioTrack: async () => {
          throw err;
        },
        dispose() {
          this.disposed = true;
        },
      };
    };

    const engine503 = createVodDecodeEngine({
      createUrlInput: () => makeThrowingInput(new Error('Media HTTP 503')),
    });
    const res503 = await engine503.decodeWindow({
      type: 'DECODE_WINDOW',
      jobId: 'j-503',
      windowStartSec: 0,
      windowEndSec: 5,
      source: { kind: 'direct-url', url: 'https://cdn.example/503.mp4' },
    });
    expect(res503.ok).toBe(false);
    if (!res503.ok) {
      expect(res503.errorCode).toBe('TRANSCRIBE_FAILED');
    }

    const engine429 = createVodDecodeEngine({
      createUrlInput: () => makeThrowingInput(new Error('Media HTTP 429')),
    });
    const res429 = await engine429.decodeWindow({
      type: 'DECODE_WINDOW',
      jobId: 'j-429',
      windowStartSec: 0,
      windowEndSec: 5,
      source: { kind: 'direct-url', url: 'https://cdn.example/429.mp4' },
    });
    expect(res429.ok).toBe(false);
    if (!res429.ok) {
      expect(res429.errorCode).toBe('TRANSCRIBE_FAILED');
    }

    const engine403 = createVodDecodeEngine({
      createUrlInput: () => makeThrowingInput(new Error('Media HTTP 403')),
    });
    const res403 = await engine403.decodeWindow({
      type: 'DECODE_WINDOW',
      jobId: 'j-403',
      windowStartSec: 0,
      windowEndSec: 5,
      source: { kind: 'direct-url', url: 'https://cdn.example/403.mp4' },
    });
    expect(res403.ok).toBe(false);
    if (!res403.ok) {
      expect(res403.errorCode).toBe('FETCH_BLOCKED');
    }
  });

  it('caches decoded MSE full-segment PCM by segmentKey and slices subsequent offsets without re-decoding', async () => {
    const samples: VodAudioSampleLike[] = [];
    const chunkValues = [0.1, 0.2, 0.3, 0.4];
    for (let i = 0; i < 4; i += 1) {
      samples.push(
        makeFakeSample({
          timestamp: i * 5,
          duration: 5,
          sampleRate: 16000,
          channels: [new Float32Array(16000 * 5).fill(chunkValues[i] ?? 0.1)],
        }).sample,
      );
    }
    const fake = makeFakeInput({ firstTimestamp: 0, samples });
    const createBufferInput = vi.fn(() => fake.input);
    const engine = createVodDecodeEngine({ createBufferInput });
    const segBase64 = encodeUint8ArrayToBase64(new Uint8Array([1, 2, 3]));
    const sourceBase = {
      kind: 'mse-segment' as const,
      mimeType: 'audio/mp4',
      startSec: 100,
      endSec: 120,
      initBase64: '',
      segmentBase64: segBase64,
      segmentKey: '100:120',
    };

    const first = await engine.decodeWindow({
      type: 'DECODE_WINDOW',
      jobId: 'mse-cache-0',
      windowStartSec: 100,
      windowEndSec: 115,
      source: { ...sourceBase, sliceOffsetSec: 0 },
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.effectiveStartSec).toBeCloseTo(100, 2);
    expect(first.effectiveEndSec).toBeCloseTo(115, 2);
    expect(first.nextSliceOffsetSec).toBeCloseTo(15, 2);
    expect(first.pcm16k.length).toBe(16000 * 15);
    expect(createBufferInput).toHaveBeenCalledTimes(1);

    const second = await engine.decodeWindow({
      type: 'DECODE_WINDOW',
      jobId: 'mse-cache-1',
      windowStartSec: 115,
      windowEndSec: 120,
      source: { ...sourceBase, sliceOffsetSec: 15 },
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(createBufferInput).toHaveBeenCalledTimes(1);
    expect(second.pcm16k.length).toBe(16000 * 5);
    expect(second.effectiveStartSec).toBeCloseTo(115, 2);
    expect(second.effectiveEndSec).toBeCloseTo(120, 2);
    expect(second.nextSliceOffsetSec).toBeUndefined();
    expect(second.pcm16k[100]).toBeGreaterThan(10000);
  });

  it('caps full MSE cache decode at 60s and decodes continuation slices from original bytes', async () => {
    const samples: VodAudioSampleLike[] = [];
    for (let i = 0; i < 14; i += 1) {
      samples.push(
        makeFakeSample({
          timestamp: i * 5,
          duration: 5,
          sampleRate: 16000,
          channels: [new Float32Array(16000 * 5).fill(0.1 + i * 0.01)],
        }).sample,
      );
    }
    const fakeFull = makeFakeInput({ firstTimestamp: 0, samples });
    const contSample = makeFakeSample({
      timestamp: 65,
      duration: 5,
      sampleRate: 16000,
      channels: [new Float32Array(16000 * 5).fill(0.8)],
    }).sample;
    const fakeCont = makeFakeInput({ firstTimestamp: 0, samples: [contSample] });
    const queue = [fakeFull.input, fakeCont.input];
    const createBufferInput = vi.fn(() => queue.shift() ?? fakeFull.input);
    const engine = createVodDecodeEngine({ createBufferInput });
    const sourceBase = {
      kind: 'mse-segment' as const,
      mimeType: 'audio/mp4',
      startSec: 100,
      endSec: 170,
      initBase64: '',
      segmentBase64: encodeUint8ArrayToBase64(new Uint8Array([1, 2, 3])),
      segmentKey: '100:170',
    };
    const first = await engine.decodeWindow({
      type: 'DECODE_WINDOW',
      jobId: 'mse-long-0',
      windowStartSec: 100,
      windowEndSec: 115,
      source: { ...sourceBase, sliceOffsetSec: 0 },
    });
    expect(first.ok).toBe(true);
    if (first.ok) expect(first.nextSliceOffsetSec).toBeCloseTo(15, 2);
    expect(createBufferInput).toHaveBeenCalledTimes(1);
    const cont = await engine.decodeWindow({
      type: 'DECODE_WINDOW',
      jobId: 'mse-long-65',
      windowStartSec: 165,
      windowEndSec: 170,
      source: { ...sourceBase, sliceOffsetSec: 65 },
    });
    expect(cont.ok).toBe(true);
    if (cont.ok) {
      expect(cont.pcm16k.length).toBe(16000 * 5);
      expect(cont.effectiveStartSec).toBeCloseTo(165, 2);
      expect(cont.pcm16k[100]).toBeGreaterThan(10000);
    }
    expect(createBufferInput).toHaveBeenCalledTimes(2);
    engine.resetCache();
    const afterReset = await engine.decodeWindow({
      type: 'DECODE_WINDOW',
      jobId: 'mse-long-after-reset',
      windowStartSec: 100,
      windowEndSec: 115,
      source: { ...sourceBase, sliceOffsetSec: 0 },
    });
    expect(afterReset.ok).toBe(true);
    expect(createBufferInput).toHaveBeenCalledTimes(3);
  });

  it('does not cache MSE full PCM when segment fits within a single 15s slice', async () => {
    const makeShortFake = () =>
      makeFakeInput({
        firstTimestamp: 0,
        samples: [
          makeFakeSample({
            timestamp: 0,
            duration: 5,
            sampleRate: 16000,
            channels: [new Float32Array(16000 * 5).fill(0.3)],
          }).sample,
        ],
      });
    const createBufferInput = vi.fn(() => makeShortFake().input);
    const engine = createVodDecodeEngine({ createBufferInput });
    const source = {
      kind: 'mse-segment' as const,
      mimeType: 'audio/mp4',
      startSec: 0,
      endSec: 5,
      initBase64: '',
      segmentBase64: encodeUint8ArrayToBase64(new Uint8Array([1, 2, 3])),
      segmentKey: 'short-key',
    };
    const first = await engine.decodeWindow({ type: 'DECODE_WINDOW', jobId: 's1', windowStartSec: 0, windowEndSec: 5, source });
    expect(first.ok).toBe(true);
    const second = await engine.decodeWindow({ type: 'DECODE_WINDOW', jobId: 's2', windowStartSec: 0, windowEndSec: 5, source });
    expect(second.ok).toBe(true);
    expect(createBufferInput).toHaveBeenCalledTimes(2);
  });

  it('cancelling one of two concurrent URL jobs on the same Input keeps the shared Input alive for the sibling', async () => {
    let releaseAll!: () => void;
    const waitAll = new Promise<void>((resolve) => {
      releaseAll = resolve;
    });
    const disposeSpy = vi.fn();
    const track: VodAudioTrackLike = {
      isLive: async () => false,
      canDecode: async () => true,
      getFirstTimestampOrNull: async () => 0,
    };
    const input: VodInputLike = {
      disposed: false,
      getPrimaryAudioTrack: async () => track,
      createAudioSampleIterator() {
        async function* gen(): AsyncGenerator<VodAudioSampleLike, void, unknown> {
          await waitAll;
          yield makeFakeSample({
            timestamp: 0,
            duration: 0.5,
            sampleRate: 16000,
            channels: [new Float32Array(8000).fill(0.2)],
          }).sample;
        }
        return gen();
      },
      dispose() {
        this.disposed = true;
        disposeSpy();
      },
    };
    const engine = createVodDecodeEngine({
      createUrlInput: vi.fn(() => input),
    });
    const source = {
      kind: 'direct-url' as const,
      url: 'https://cdn.example/shared.mp4',
      pageUrl: 'https://site.example/watch',
    };

    const p1 = engine.decodeWindow({
      type: 'DECODE_WINDOW',
      jobId: 'conc-1',
      windowStartSec: 0,
      windowEndSec: 5,
      source,
    });
    const p2 = engine.decodeWindow({
      type: 'DECODE_WINDOW',
      jobId: 'conc-2',
      windowStartSec: 5,
      windowEndSec: 10,
      source,
    });
    await Promise.resolve();
    await Promise.resolve();

    engine.cancelJob('conc-1');
    expect(disposeSpy).not.toHaveBeenCalled();

    releaseAll();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.ok).toBe(false);
    if (!r1.ok) {
      expect(r1.errorCode).toBe('CANCELLED');
    }
    expect(r2.ok).toBe(true);
    expect(disposeSpy).not.toHaveBeenCalled();
  });
});
