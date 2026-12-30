import { describe, expect, it, vi } from 'vitest';
import type { PublicHudSettings } from '../src/content/hud-overlay';
import { createVodAudioLookahead } from '../src/content/vod-audio-lookahead';
import { DEFAULT_SETTINGS } from '../src/shared/settings';
import type {
  SubtitleCue,
  VodContentWindowRequest,
  VodProcessWindowResponse,
} from '../src/shared/types';

function createPublicSettings(
  overrides: Partial<PublicHudSettings> = {},
): PublicHudSettings {
  const { keys: _omitted, ...base } = DEFAULT_SETTINGS;
  return { ...base, ...overrides };
}

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function createFakeVideo(opts: {
  src?: string;
  duration?: number;
  currentTime?: number;
  hasMediaKeys?: boolean;
}): HTMLMediaElement {
  const video = document.createElement('video');
  Object.defineProperty(video, 'currentSrc', {
    value: opts.src ?? 'https://cdn.example/large-movie-2gb.mp4',
    configurable: true,
  });
  Object.defineProperty(video, 'duration', {
    value: opts.duration ?? 120,
    configurable: true,
  });
  Object.defineProperty(video, 'currentTime', {
    value: opts.currentTime ?? 0,
    writable: true,
    configurable: true,
  });
  Object.defineProperty(video, 'mediaKeys', {
    value: opts.hasMediaKeys ? {} : null,
    configurable: true,
  });
  return video;
}

describe('vod-audio-lookahead v2', () => {
  it('uses adaptive 5s first window -> 15s subsequent windows via VOD_PROCESS_WINDOW and cancels on seek', async () => {
    const requests: VodContentWindowRequest[] = [];
    const discovered: Array<readonly SubtitleCue[]> = [];
    const cancelSpy = vi.fn();

    const lookahead = createVodAudioLookahead({
      postPageHookMessage: () => {},
      getPageUrl: () => 'https://watch.example/v/1',
      cancelVodTab: cancelSpy,
      processVodWindow: vi.fn(async (req): Promise<VodProcessWindowResponse> => {
        requests.push(req);
        return {
          ok: true,
          provider: 'deepgram',
          effectiveStartSec: req.windowStartSec,
          effectiveEndSec: req.windowEndSec,
          cues: [
            {
              startSec: req.windowStartSec + 0.5,
              endSec: req.windowStartSec + 3.5,
              text: `Win ${req.windowStartSec}-${req.windowEndSec}`,
            },
          ],
        };
      }),
      onVodCuesUpdated: (cues) => discovered.push([...cues]),
    });

    lookahead.updateSettings(
      createPublicSettings({ experimentalVodLookahead: true, lookaheadSeconds: 30 }),
      true,
    );
    lookahead.attachMedia(createFakeVideo({ duration: 120, currentTime: 0 }));

    // Frame not active yet -> must NOT send any VOD requests
    await Promise.resolve();
    expect(requests).toHaveLength(0);

    // Activate frame -> schedules adaptive 5s first window [0..5], then 15s [5..20], then [20..35]
    lookahead.setFrameActive(true);
    await vi.waitFor(() => {
      expect(requests.length).toBeGreaterThanOrEqual(3);
    });

    expect(requests[0]?.windowStartSec).toBe(0);
    expect(requests[0]?.windowEndSec).toBe(5);
    expect(requests[0]?.source).toEqual({
      kind: 'direct-url',
      url: 'https://cdn.example/large-movie-2gb.mp4',
      pageUrl: 'https://watch.example/v/1',
    });
    expect(requests[1]?.windowStartSec).toBe(5);
    expect(requests[1]?.windowEndSec).toBe(20);
    expect(requests[2]?.windowStartSec).toBe(20);
    expect(requests[2]?.windowEndSec).toBe(35);
    expect(lookahead.hasVodCues()).toBe(true);

    // Seek to 70s -> calls cancelVodTab and starts a fresh 5s fast window [70..75]
    const countBeforeSeek = requests.length;
    lookahead.onSeeked(70);
    expect(cancelSpy).toHaveBeenCalled();

    await vi.waitFor(() => {
      expect(requests.length).toBeGreaterThan(countBeforeSeek);
    });
    expect(requests[countBeforeSeek]?.windowStartSec).toBe(70);
    expect(requests[countBeforeSeek]?.windowEndSec).toBe(75);

    lookahead.dispose();
  });

  it('routes HLS manifests, keeps MSE tap enabled until HLS succeeds, and falls back to MSE if HLS fails', async () => {
    const requests: VodContentWindowRequest[] = [];
    const postedHookMessages: Array<Record<string, unknown>> = [];

    const lookahead = createVodAudioLookahead({
      postPageHookMessage: (msg) => postedHookMessages.push(msg),
      getPageUrl: () => 'https://stream.example/watch',
      processVodWindow: vi.fn(async (req): Promise<VodProcessWindowResponse> => {
        requests.push(req);
        if (req.source.kind === 'hls') {
          return { ok: false, errorCode: 'FETCH_BLOCKED', error: 'HTTP 403' };
        }
        return {
          ok: true,
          provider: 'deepgram',
          effectiveStartSec: req.windowStartSec,
          effectiveEndSec: req.windowEndSec,
          cues: [{ startSec: 10.5, endSec: 13.5, text: 'MSE fallback ok' }],
        };
      }),
      onVodCuesUpdated: () => {},
    });

    lookahead.updateSettings(
      createPublicSettings({ experimentalVodLookahead: true, lookaheadSeconds: 20 }),
      true,
    );
    lookahead.setFrameActive(true);
    lookahead.attachMedia(
      createFakeVideo({ src: 'blob:https://stream.example/abc', duration: 120, currentTime: 0 }),
    );

    // Subtitle playlist & live playlist without ENDLIST are ignored
    lookahead.handlePageHookMessage({
      type: 'VOD_HLS_MANIFEST',
      manifest: {
        url: 'https://cdn.example/subs.m3u8',
        isMaster: false,
        hasEndList: true,
        hasEncryptionKey: false,
        isSubtitlePlaylist: true,
      },
    });
    lookahead.handlePageHookMessage({
      type: 'VOD_HLS_MANIFEST',
      manifest: {
        url: 'https://cdn.example/live.m3u8',
        isMaster: false,
        hasEndList: false,
        hasEncryptionKey: false,
        isSubtitlePlaylist: false,
      },
    });
    await Promise.resolve();
    expect(requests).toHaveLength(0);

    // VOD HLS manifest arrives -> tries HLS first while keeping MSE tap ON
    lookahead.handlePageHookMessage({
      type: 'VOD_HLS_MANIFEST',
      manifest: {
        url: 'https://cdn.example/vod.m3u8',
        isMaster: false,
        hasEndList: true,
        hasEncryptionKey: false,
        isSubtitlePlaylist: false,
      },
    });

    // Simultaneously an MSE audio segment arrives
    lookahead.handlePageHookMessage({
      type: 'VOD_MSE_AUDIO_SEGMENT',
      mimeType: 'audio/mp4',
      startSec: 10,
      endSec: 18,
      initBuffer: new Uint8Array([1, 2, 3, 4]).buffer,
      segmentBuffer: new Uint8Array([5, 6, 7, 8]).buffer,
    });

    await vi.waitFor(() => {
      expect(requests.map((r) => r.source.kind)).toEqual(['hls', 'hls', 'mse-segment']);
    });
    expect(
      requests
        .filter((r) => r.source.kind === 'hls')
        .map((r) => [
          r.windowStartSec,
          r.windowEndSec,
          r.source.kind === 'hls' ? r.source.url : '',
        ]),
    ).toEqual([
      [0, 5, 'https://cdn.example/vod.m3u8'],
      [5, 20, 'https://cdn.example/vod.m3u8'],
    ]);

    // MSE tap stayed enabled (never prematurely turned off before HLS succeeded)
    const tapToggles = postedHookMessages
      .filter((m) => m.type === 'SET_VOD_AUDIO_TAP')
      .map((m) => m.enabled);
    expect(tapToggles).toEqual([true]);

    lookahead.dispose();
  });

  it('re-enqueues remaining MSE slice when nextSliceOffsetSec is returned and gates on visibility/ad state', async () => {
    const requests: VodContentWindowRequest[] = [];
    let visible = false;
    const cancelSpy = vi.fn();

    const lookahead = createVodAudioLookahead({
      postPageHookMessage: () => {},
      isDocumentVisible: () => visible,
      cancelVodTab: cancelSpy,
      processVodWindow: vi.fn(async (req): Promise<VodProcessWindowResponse> => {
        requests.push(req);
        if (req.source.kind === 'mse-segment' && (req.source.sliceOffsetSec ?? 0) === 0) {
          return {
            ok: true,
            provider: 'deepgram',
            effectiveStartSec: 10,
            effectiveEndSec: 25,
            nextSliceOffsetSec: 15,
            cues: [{ startSec: 11, endSec: 14, text: 'Slice 1' }],
          };
        }
        return {
          ok: true,
          provider: 'deepgram',
          effectiveStartSec: 25,
          effectiveEndSec: 32,
          cues: [{ startSec: 26, endSec: 29, text: 'Slice 2' }],
        };
      }),
      onVodCuesUpdated: () => {},
    });

    lookahead.updateSettings(
      createPublicSettings({ experimentalVodLookahead: true, lookaheadSeconds: 45 }),
      true,
    );
    lookahead.setFrameActive(true);
    lookahead.attachMedia(
      createFakeVideo({ src: 'blob:https://www.youtube.com/long', duration: 180, currentTime: 0 }),
    );

    lookahead.handlePageHookMessage({
      type: 'VOD_MSE_AUDIO_SEGMENT',
      mimeType: 'audio/webm; codecs="opus"',
      startSec: 10,
      endSec: 32,
      initBuffer: new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]).buffer,
      segmentBuffer: new Uint8Array([1, 2, 3, 4]).buffer,
    });

    // Document hidden -> nothing processed yet
    await Promise.resolve();
    expect(requests).toHaveLength(0);

    // Document becomes visible -> processes slice 0, then automatically re-enqueues sliceOffsetSec=15
    visible = true;
    lookahead.onVisibilityChange();
    await vi.waitFor(() => {
      expect(requests).toHaveLength(2);
    });
    expect(requests[0]?.source.kind === 'mse-segment' && requests[0].source.sliceOffsetSec).toBe(0);
    expect(requests[1]?.source.kind === 'mse-segment' && requests[1].source.sliceOffsetSec).toBe(15);
    const firstSliceKey =
      requests[0]?.source.kind === 'mse-segment' ? requests[0].source.segmentKey : undefined;
    const secondSliceKey =
      requests[1]?.source.kind === 'mse-segment' ? requests[1].source.segmentKey : undefined;
    expect(firstSliceKey).toMatch(/^20:64:/);
    expect(secondSliceKey).toBe(firstSliceKey);

    // Ad starts -> cancels tab
    lookahead.setAdPlaying(true);
    expect(cancelSpy).toHaveBeenCalled();

    lookahead.dispose();
  });

  it('wakes up via internal backoff timer on a paused video after a transient error', async () => {
    vi.useFakeTimers();
    try {
      let attempt = 0;
      const processVodWindow = vi.fn(async (req: VodContentWindowRequest): Promise<VodProcessWindowResponse> => {
        attempt += 1;
        if (attempt === 1) {
          return { ok: false, errorCode: 'TRANSCRIBE_FAILED', error: 'Transient 503' };
        }
        return {
          ok: true,
          provider: 'deepgram',
          effectiveStartSec: req.windowStartSec,
          effectiveEndSec: req.windowEndSec,
          cues: [{ startSec: 1, endSec: 3, text: 'Recovered while paused' }],
        };
      });

      const lookahead = createVodAudioLookahead({
        postPageHookMessage: () => {},
        nowMs: () => Date.now(),
        processVodWindow,
        onVodCuesUpdated: () => {},
      });

      lookahead.updateSettings(
        createPublicSettings({ experimentalVodLookahead: true, lookaheadSeconds: 10 }),
        true,
      );
      lookahead.setFrameActive(true);
      lookahead.attachMedia(createFakeVideo({ duration: 5.2, currentTime: 0 }));

      await vi.advanceTimersByTimeAsync(10);
      expect(attempt).toBe(1);

      // Video is paused (no onTimeUpdate events!). Backoff timer (~4000ms) must wake up automatically.
      await vi.advanceTimersByTimeAsync(4500);
      expect(attempt).toBeGreaterThanOrEqual(2);
      expect(lookahead.hasVodCues()).toBe(true);

      lookahead.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails closed (DRM_BLOCKED) on encrypted HLS so MSE fallback cannot bypass it, resets on emptied src swap, keeps hlsVerifiedUrl pinned, and re-queues MSE on transient error', async () => {
    const requests: VodContentWindowRequest[] = [];
    const cancelSpy = vi.fn();
    let failFirstMse = true;

    const lookahead = createVodAudioLookahead({
      postPageHookMessage: () => {},
      cancelVodTab: cancelSpy,
      processVodWindow: vi.fn(async (req): Promise<VodProcessWindowResponse> => {
        requests.push(req);
        if (req.source.kind === 'mse-segment' && failFirstMse) {
          failFirstMse = false;
          return { ok: false, errorCode: 'CANCELLED', error: 'Brief tab hide' };
        }
        return {
          ok: true,
          provider: 'deepgram',
          effectiveStartSec: req.windowStartSec,
          effectiveEndSec: req.windowEndSec,
          cues: [{ startSec: req.windowStartSec + 1, endSec: req.windowStartSec + 3, text: 'Ok' }],
        };
      }),
      onVodCuesUpdated: () => {},
    });

    lookahead.updateSettings(
      createPublicSettings({ experimentalVodLookahead: true, lookaheadSeconds: 20 }),
      true,
    );
    lookahead.setFrameActive(true);
    const video = createFakeVideo({ src: 'blob:https://site.example/v1', duration: 60, currentTime: 0 });
    lookahead.attachMedia(video);

    // 1. MSE segment cancelled once -> MUST be re-queued without tight-looping, then retried on next tick
    lookahead.handlePageHookMessage({
      type: 'VOD_MSE_AUDIO_SEGMENT',
      mimeType: 'audio/mp4',
      startSec: 5,
      endSec: 12,
      initBuffer: new Uint8Array([1, 2]).buffer,
      segmentBuffer: new Uint8Array([3, 4]).buffer,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(requests.filter((r) => r.source.kind === 'mse-segment')).toHaveLength(1);
    lookahead.onTimeUpdate(0.1);
    await vi.waitFor(() => {
      expect(requests.filter((r) => r.source.kind === 'mse-segment')).toHaveLength(2);
    });

    // 2. Encrypted HLS manifest MUST trigger fail-closed DRM_BLOCKED (no MSE fallback allowed!)
    lookahead.handlePageHookMessage({
      type: 'VOD_HLS_MANIFEST',
      manifest: {
        url: 'https://cdn.example/enc.m3u8',
        isMaster: false,
        hasEndList: true,
        hasEncryptionKey: true,
        isSubtitlePlaylist: false,
      },
    });
    expect(lookahead.hasVodCues()).toBe(false);
    const countBeforeBlockedMse = requests.length;
    lookahead.handlePageHookMessage({
      type: 'VOD_MSE_AUDIO_SEGMENT',
      mimeType: 'audio/mp4',
      startSec: 15,
      endSec: 22,
      initBuffer: new Uint8Array([1, 2]).buffer,
      segmentBuffer: new Uint8Array([5, 6]).buffer,
    });
    await Promise.resolve();
    expect(requests.length).toBe(countBeforeBlockedMse);

    // 3. Video emptied (src -> '') then new src -> resets DRM state & cues cleanly
    Object.defineProperty(video, 'currentSrc', { value: '', configurable: true });
    lookahead.attachMedia(video);
    Object.defineProperty(video, 'currentSrc', {
      value: 'https://cdn.example/fresh.mp4',
      configurable: true,
    });
    lookahead.attachMedia(video);
    await vi.waitFor(() => {
      expect(requests.some((r) => r.source.kind === 'direct-url' && r.source.url.includes('fresh.mp4'))).toBe(true);
    });

    lookahead.dispose();
  });

  it('runs up to 2 VOD windows concurrently and fills the next window as soon as one completes', async () => {
    const requests: VodContentWindowRequest[] = [];
    const deferreds = new Map<string, ReturnType<typeof makeDeferred<VodProcessWindowResponse>>>();

    const lookahead = createVodAudioLookahead({
      postPageHookMessage: () => {},
      getPageUrl: () => 'https://watch.example/v/parallel',
      processVodWindow: vi.fn((req): Promise<VodProcessWindowResponse> => {
        requests.push(req);
        const d = makeDeferred<VodProcessWindowResponse>();
        deferreds.set(req.jobId, d);
        return d.promise;
      }),
      onVodCuesUpdated: () => {},
    });

    lookahead.updateSettings(
      createPublicSettings({ experimentalVodLookahead: true, lookaheadSeconds: 30 }),
      true,
    );
    lookahead.setFrameActive(true);
    lookahead.attachMedia(createFakeVideo({ duration: 120, currentTime: 0 }));

    // Two windows are in flight simultaneously: [0..5] and [5..20]
    expect(requests.map((r) => [r.windowStartSec, r.windowEndSec])).toEqual([
      [0, 5],
      [5, 20],
    ]);

    // Second window completes first (out of order) -> frees a slot and fills [20..35]
    deferreds.get(requests[1]?.jobId ?? '')?.resolve({
      ok: true,
      provider: 'deepgram',
      effectiveStartSec: 5,
      effectiveEndSec: 20,
      cues: [{ startSec: 6, endSec: 8, text: 'Second first' }],
    });
    await vi.waitFor(() => {
      expect(requests).toHaveLength(3);
    });
    expect([requests[2]?.windowStartSec, requests[2]?.windowEndSec]).toEqual([20, 35]);

    // Resolve remaining windows -> no extra window past the 30s horizon
    deferreds.get(requests[0]?.jobId ?? '')?.resolve({
      ok: true,
      provider: 'deepgram',
      effectiveStartSec: 0,
      effectiveEndSec: 5,
      cues: [{ startSec: 0.5, endSec: 3, text: 'First' }],
    });
    deferreds.get(requests[2]?.jobId ?? '')?.resolve({
      ok: true,
      provider: 'deepgram',
      effectiveStartSec: 20,
      effectiveEndSec: 35,
      cues: [{ startSec: 21, endSec: 23, text: 'Third' }],
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(requests).toHaveLength(3);

    lookahead.dispose();
  });

  it('backfills the gap behind playback with fast 5s catch-up windows after a transient failure', async () => {
    vi.useFakeTimers();
    try {
      const requests: VodContentWindowRequest[] = [];
      let calls = 0;
      const lookahead = createVodAudioLookahead({
        postPageHookMessage: () => {},
        nowMs: () => Date.now(),
        getPageUrl: () => 'https://watch.example/v/backfill',
        processVodWindow: vi.fn(async (req): Promise<VodProcessWindowResponse> => {
          requests.push(req);
          calls += 1;
          if (calls === 2) {
            return { ok: false, errorCode: 'TRANSCRIBE_FAILED', error: 'Transient 503' };
          }
          return {
            ok: true,
            provider: 'deepgram',
            effectiveStartSec: req.windowStartSec,
            effectiveEndSec: req.windowEndSec,
            cues: [],
          };
        }),
        onVodCuesUpdated: () => {},
      });

      lookahead.updateSettings(
        createPublicSettings({ experimentalVodLookahead: true, lookaheadSeconds: 20 }),
        true,
      );
      lookahead.setFrameActive(true);
      lookahead.attachMedia(createFakeVideo({ duration: 120, currentTime: 0 }));

      await vi.advanceTimersByTimeAsync(10);
      expect(requests.map((r) => [r.windowStartSec, r.windowEndSec])).toEqual([
        [0, 5],
        [5, 20],
      ]);

      // Playback advances past the failed [5..20] window
      lookahead.onTimeUpdate(12);
      await vi.advanceTimersByTimeAsync(4100);

      // Retry backfills [5..10] with a fast 5s catch-up window instead of redoing [5..20]
      expect(
        requests.some((r) => r.windowStartSec === 5 && r.windowEndSec === 10),
      ).toBe(true);

      lookahead.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('recovers past 3 consecutive transient errors with capped backoff and honors retryAfterMs', async () => {
    vi.useFakeTimers();
    try {
      let attempts = 0;
      const lookahead = createVodAudioLookahead({
        postPageHookMessage: () => {},
        nowMs: () => Date.now(),
        getPageUrl: () => 'https://watch.example/v/retry',
        processVodWindow: vi.fn(async (req): Promise<VodProcessWindowResponse> => {
          attempts += 1;
          if (attempts === 1) {
            return {
              ok: false,
              errorCode: 'TRANSCRIBE_FAILED',
              error: 'HTTP 429',
              retryAfterMs: 9000,
            };
          }
          if (attempts <= 5) {
            return { ok: false, errorCode: 'TRANSCRIBE_FAILED', error: 'HTTP 503' };
          }
          return {
            ok: true,
            provider: 'deepgram',
            effectiveStartSec: req.windowStartSec,
            effectiveEndSec: req.windowEndSec,
            cues: [{ startSec: 1, endSec: 3, text: 'Recovered after 5 failures' }],
          };
        }),
        onVodCuesUpdated: () => {},
      });

      lookahead.updateSettings(
        createPublicSettings({ experimentalVodLookahead: true, lookaheadSeconds: 10 }),
        true,
      );
      lookahead.setFrameActive(true);
      lookahead.attachMedia(createFakeVideo({ duration: 5.2, currentTime: 0 }));

      await vi.advanceTimersByTimeAsync(10);
      expect(attempts).toBe(1);

      // retryAfterMs 9000 overrides the 4000ms base backoff
      await vi.advanceTimersByTimeAsync(8000);
      expect(attempts).toBe(1);
      await vi.advanceTimersByTimeAsync(1100);
      expect(attempts).toBe(2);

      // 8s -> 16s -> 30s cap -> 30s (no permanent stop after 3 consecutive errors)
      await vi.advanceTimersByTimeAsync(8100);
      expect(attempts).toBe(3);
      await vi.advanceTimersByTimeAsync(16100);
      expect(attempts).toBe(4);
      await vi.advanceTimersByTimeAsync(30100);
      expect(attempts).toBe(5);
      await vi.advanceTimersByTimeAsync(30100);
      expect(attempts).toBe(6);
      expect(lookahead.hasVodCues()).toBe(true);

      lookahead.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('dispatches concurrent MSE segments, propagates stable segmentKey, and requeues in-flight segments after visibility hide', async () => {
    const requests: VodContentWindowRequest[] = [];
    const pending: Array<ReturnType<typeof makeDeferred<VodProcessWindowResponse>>> = [];
    let visible = true;

    const lookahead = createVodAudioLookahead({
      postPageHookMessage: () => {},
      isDocumentVisible: () => visible,
      processVodWindow: vi.fn((req): Promise<VodProcessWindowResponse> => {
        requests.push(req);
        if (pending.length < 2) {
          const d = makeDeferred<VodProcessWindowResponse>();
          pending.push(d);
          return d.promise;
        }
        return Promise.resolve({
          ok: true,
          provider: 'deepgram',
          effectiveStartSec: req.windowStartSec,
          effectiveEndSec: req.windowEndSec,
          cues: [],
        });
      }),
      onVodCuesUpdated: () => {},
    });

    lookahead.updateSettings(
      createPublicSettings({ experimentalVodLookahead: true, lookaheadSeconds: 45 }),
      true,
    );
    lookahead.setFrameActive(true);
    lookahead.attachMedia(
      createFakeVideo({ src: 'blob:https://www.youtube.com/long', duration: 180, currentTime: 0 }),
    );

    lookahead.handlePageHookMessage({
      type: 'VOD_MSE_AUDIO_SEGMENT',
      mimeType: 'audio/mp4',
      startSec: 10,
      endSec: 32,
      initBuffer: new Uint8Array([1, 2]).buffer,
      segmentBuffer: new Uint8Array([3, 4]).buffer,
    });
    lookahead.handlePageHookMessage({
      type: 'VOD_MSE_AUDIO_SEGMENT',
      mimeType: 'audio/mp4',
      startSec: 32,
      endSec: 40,
      initBuffer: new Uint8Array([1, 2]).buffer,
      segmentBuffer: new Uint8Array([5, 6]).buffer,
    });

    expect(requests).toHaveLength(2);
    const segmentKeyA =
      requests[0]?.source.kind === 'mse-segment' ? requests[0].source.segmentKey : undefined;
    const segmentKeyB =
      requests[1]?.source.kind === 'mse-segment' ? requests[1].source.segmentKey : undefined;
    expect(segmentKeyA).toMatch(/^20:64:/);
    expect(requests[0]?.windowStartSec).toBe(10);
    expect(requests[0]?.windowEndSec).toBe(25);
    expect(segmentKeyB).toMatch(/^64:80:/);

    // Hide mid-flight -> cancels tab and requeues in-flight MSE candidates
    visible = false;
    lookahead.onVisibilityChange();
    pending[0]?.resolve({ ok: false, errorCode: 'CANCELLED', error: 'hidden' });
    pending[1]?.resolve({ ok: false, errorCode: 'CANCELLED', error: 'hidden' });
    await Promise.resolve();
    await Promise.resolve();
    expect(requests).toHaveLength(2);

    // Visible again -> both candidates retried and complete
    visible = true;
    lookahead.onVisibilityChange();
    await vi.waitFor(() => {
      expect(requests).toHaveLength(4);
    });
    expect(
      requests.filter(
        (r) => r.source.kind === 'mse-segment' && r.source.segmentKey === segmentKeyA,
      ),
    ).toHaveLength(2);
    expect(
      requests.filter(
        (r) => r.source.kind === 'mse-segment' && r.source.segmentKey === segmentKeyB,
      ),
    ).toHaveLength(2);

    lookahead.dispose();
  });

  it('scales VOD lookahead horizon by playbackRate up to 3x', async () => {
    const requests: VodContentWindowRequest[] = [];
    const lookahead = createVodAudioLookahead({
      postPageHookMessage: () => {},
      getPageUrl: () => 'https://watch.example/v/rate',
      processVodWindow: vi.fn(async (req): Promise<VodProcessWindowResponse> => {
        requests.push(req);
        return {
          ok: true,
          provider: 'deepgram',
          effectiveStartSec: req.windowStartSec,
          effectiveEndSec: req.windowEndSec,
          cues: [],
        };
      }),
      onVodCuesUpdated: () => {},
    });

    lookahead.updateSettings(
      createPublicSettings({ experimentalVodLookahead: true, lookaheadSeconds: 30 }),
      true,
    );
    lookahead.setFrameActive(true);
    const video = createFakeVideo({ duration: 300, currentTime: 0 });
    Object.defineProperty(video, 'playbackRate', { value: 2, writable: true, configurable: true });
    lookahead.attachMedia(video);

    await vi.waitFor(() => {
      expect(requests).toHaveLength(5);
    });
    expect(requests.map((r) => [r.windowStartSec, r.windowEndSec])).toEqual([
      [0, 5],
      [5, 20],
      [20, 35],
      [35, 50],
      [50, 65],
    ]);

    lookahead.dispose();
  });

  it('derives distinct MSE segmentKeys when payload bytes differ despite identical time ranges', async () => {
    const runWithPayload = async (
      initBytes: number[],
      segmentBytes: number[],
    ): Promise<string | undefined> => {
      const requests: VodContentWindowRequest[] = [];
      const lookahead = createVodAudioLookahead({
        postPageHookMessage: () => {},
        getPageUrl: () => 'https://watch.example/v/shared',
        processVodWindow: vi.fn(async (req): Promise<VodProcessWindowResponse> => {
          requests.push(req);
          return {
            ok: true,
            provider: 'deepgram',
            effectiveStartSec: req.windowStartSec,
            effectiveEndSec: req.windowEndSec,
            cues: [],
          };
        }),
        onVodCuesUpdated: () => {},
      });
      lookahead.updateSettings(createPublicSettings({ experimentalVodLookahead: true }), true);
      lookahead.setFrameActive(true);
      const video = createFakeVideo({ duration: 120, currentTime: 0 });
      lookahead.attachMedia(video);
      lookahead.handlePageHookMessage({
        type: 'VOD_MSE_AUDIO_SEGMENT',
        mimeType: 'audio/mp4',
        startSec: 10,
        endSec: 22,
        initBuffer: new Uint8Array(initBytes).buffer,
        segmentBuffer: new Uint8Array(segmentBytes).buffer,
      });
      await vi.waitFor(() => {
        expect(requests.filter((r) => r.source.kind === 'mse-segment')).toHaveLength(1);
      });
      const src = requests.find((r) => r.source.kind === 'mse-segment')?.source;
      lookahead.dispose();
      return src?.kind === 'mse-segment' ? src.segmentKey : undefined;
    };

    const keyA = await runWithPayload([1, 2, 3, 4], [10, 11, 12]);
    const keyARepeat = await runWithPayload([1, 2, 3, 4], [10, 11, 12]);
    const keyB = await runWithPayload([1, 2, 3, 4], [20, 21, 22]);

    expect(keyA).toBeDefined();
    expect(keyA).toMatch(/^20:44:/);
    expect(keyA).toBe(keyARepeat);
    expect(keyB).toBeDefined();
    expect(keyB).toMatch(/^20:44:/);
    expect(keyB).not.toBe(keyA);
  });

  it('dispatches two concurrent windows on the same HLS URL during cold-start probe', async () => {
    const requests: VodContentWindowRequest[] = [];
    const deferreds = new Map<string, ReturnType<typeof makeDeferred<VodProcessWindowResponse>>>();
    const lookahead = createVodAudioLookahead({
      postPageHookMessage: () => {},
      getPageUrl: () => 'https://stream.example/watch',
      processVodWindow: vi.fn((req): Promise<VodProcessWindowResponse> => {
        requests.push(req);
        const d = makeDeferred<VodProcessWindowResponse>();
        deferreds.set(req.jobId, d);
        return d.promise;
      }),
      onVodCuesUpdated: () => {},
    });

    lookahead.updateSettings(
      createPublicSettings({ experimentalVodLookahead: true, lookaheadSeconds: 30 }),
      true,
    );
    lookahead.setFrameActive(true);
    lookahead.attachMedia(
      createFakeVideo({ src: 'blob:https://stream.example/abc', duration: 120, currentTime: 0 }),
    );

    lookahead.handlePageHookMessage({
      type: 'VOD_HLS_MANIFEST',
      manifest: {
        url: 'https://cdn.example/vod.m3u8',
        isMaster: false,
        hasEndList: true,
        hasEncryptionKey: false,
        isSubtitlePlaylist: false,
      },
    });

    expect(requests.map((r) => [r.source.kind, r.windowStartSec, r.windowEndSec])).toEqual([
      ['hls', 0, 5],
      ['hls', 5, 20],
    ]);
    expect(
      requests.every(
        (r) => r.source.kind === 'hls' && r.source.url === 'https://cdn.example/vod.m3u8',
      ),
    ).toBe(true);

    for (const req of requests) {
      deferreds.get(req.jobId)?.resolve({
        ok: true,
        provider: 'deepgram',
        effectiveStartSec: req.windowStartSec,
        effectiveEndSec: req.windowEndSec,
        cues: [],
      });
    }
    await Promise.resolve();
    lookahead.dispose();
  });

  it('blocks a competing unverified HLS manifest while another HLS URL is in flight', async () => {
    const requests: VodContentWindowRequest[] = [];
    const lookahead = createVodAudioLookahead({
      postPageHookMessage: () => {},
      getPageUrl: () => 'https://stream.example/watch',
      processVodWindow: vi.fn((req): Promise<VodProcessWindowResponse> => {
        requests.push(req);
        return new Promise<VodProcessWindowResponse>(() => {});
      }),
      onVodCuesUpdated: () => {},
    });

    lookahead.updateSettings(
      createPublicSettings({ experimentalVodLookahead: true, lookaheadSeconds: 15 }),
      true,
    );
    lookahead.setFrameActive(true);
    lookahead.attachMedia(
      createFakeVideo({ src: 'blob:https://stream.example/abc', duration: 5.2, currentTime: 0 }),
    );

    lookahead.handlePageHookMessage({
      type: 'VOD_HLS_MANIFEST',
      manifest: {
        url: 'https://cdn.example/master.m3u8',
        isMaster: true,
        hasEndList: false,
        hasEncryptionKey: false,
        isSubtitlePlaylist: false,
      },
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.source.kind === 'hls' && requests[0].source.url).toBe(
      'https://cdn.example/master.m3u8',
    );

    lookahead.handlePageHookMessage({
      type: 'VOD_HLS_MANIFEST',
      manifest: {
        url: 'https://cdn.example/variant.m3u8',
        isMaster: false,
        hasEndList: true,
        hasEncryptionKey: false,
        isSubtitlePlaylist: false,
      },
    });
    expect(requests).toHaveLength(1);
    lookahead.dispose();
  });

  it('keeps Retry-After cooldown active when a sibling in-flight window succeeds', async () => {
    vi.useFakeTimers();
    try {
      const requests: VodContentWindowRequest[] = [];
      const deferreds = new Map<string, ReturnType<typeof makeDeferred<VodProcessWindowResponse>>>();

      const lookahead = createVodAudioLookahead({
        postPageHookMessage: () => {},
        nowMs: () => Date.now(),
        getPageUrl: () => 'https://watch.example/v/cooldown',
        processVodWindow: vi.fn((req): Promise<VodProcessWindowResponse> => {
          requests.push(req);
          const d = makeDeferred<VodProcessWindowResponse>();
          deferreds.set(req.jobId, d);
          return d.promise;
        }),
        onVodCuesUpdated: () => {},
      });

      lookahead.updateSettings(
        createPublicSettings({ experimentalVodLookahead: true, lookaheadSeconds: 30 }),
        true,
      );
      lookahead.setFrameActive(true);
      lookahead.attachMedia(createFakeVideo({ duration: 120, currentTime: 0 }));

      expect(requests.map((r) => [r.windowStartSec, r.windowEndSec])).toEqual([
        [0, 5],
        [5, 20],
      ]);

      deferreds.get(requests[0]?.jobId ?? '')?.resolve({
        ok: false,
        errorCode: 'TRANSCRIBE_FAILED',
        error: 'HTTP 429',
        retryAfterMs: 9000,
      });
      await vi.advanceTimersByTimeAsync(1000);

      deferreds.get(requests[1]?.jobId ?? '')?.resolve({
        ok: true,
        provider: 'deepgram',
        effectiveStartSec: 5,
        effectiveEndSec: 20,
        cues: [{ startSec: 6, endSec: 8, text: 'Sibling ok' }],
      });
      await vi.advanceTimersByTimeAsync(50);
      expect(requests).toHaveLength(2);

      await vi.advanceTimersByTimeAsync(8000);
      expect(requests.length).toBeGreaterThanOrEqual(3);

      lookahead.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not tight-loop MSE dispatches when background keeps returning CANCELLED', async () => {
    const requests: VodContentWindowRequest[] = [];
    const lookahead = createVodAudioLookahead({
      postPageHookMessage: () => {},
      getPageUrl: () => 'https://watch.example/v/mse-cancel',
      processVodWindow: vi.fn(async (req): Promise<VodProcessWindowResponse> => {
        requests.push(req);
        return { ok: false, errorCode: 'CANCELLED', error: 'VOD cancel chain still draining' };
      }),
      onVodCuesUpdated: () => {},
    });

    try {
      lookahead.updateSettings(
        createPublicSettings({ experimentalVodLookahead: true, lookaheadSeconds: 30 }),
        true,
      );
      lookahead.setFrameActive(true);
      lookahead.attachMedia(
        createFakeVideo({
          src: 'blob:https://www.youtube.com/stream',
          duration: 60,
          currentTime: 0,
        }),
      );

      lookahead.handlePageHookMessage({
        type: 'VOD_MSE_AUDIO_SEGMENT',
        mimeType: 'audio/mp4',
        startSec: 0,
        endSec: 10,
        initBuffer: new Uint8Array([1, 2]).buffer,
        segmentBuffer: new Uint8Array([3, 4]).buffer,
      });

      for (let i = 0; i < 10; i += 1) {
        await Promise.resolve();
      }
      expect(requests).toHaveLength(1);

      lookahead.onTimeUpdate(0.1);
      for (let i = 0; i < 10; i += 1) {
        await Promise.resolve();
      }
      expect(requests).toHaveLength(2);
    } finally {
      lookahead.dispose();
    }
  });

  it('avoids HLS cold-start deadlock when one probe fails permanently and the sibling succeeds in either order', async () => {
    for (const failFirst of [true, false]) {
      const requests: VodContentWindowRequest[] = [];
      const posted: Array<Record<string, unknown>> = [];
      const deferreds = new Map<string, ReturnType<typeof makeDeferred<VodProcessWindowResponse>>>();
      const lookahead = createVodAudioLookahead({
        postPageHookMessage: (msg) => posted.push(msg),
        getPageUrl: () => 'https://stream.example/watch',
        processVodWindow: vi.fn((req): Promise<VodProcessWindowResponse> => {
          requests.push(req);
          const d = makeDeferred<VodProcessWindowResponse>();
          deferreds.set(req.jobId, d);
          return d.promise;
        }),
        onVodCuesUpdated: () => {},
      });
      lookahead.updateSettings(createPublicSettings({ experimentalVodLookahead: true, lookaheadSeconds: 30 }), true);
      lookahead.setFrameActive(true);
      lookahead.attachMedia(createFakeVideo({ src: 'blob:https://stream.example/abc', duration: 120, currentTime: 0 }));
      lookahead.handlePageHookMessage({
        type: 'VOD_HLS_MANIFEST',
        manifest: { url: 'https://cdn.example/vod.m3u8', isMaster: false, hasEndList: true, hasEncryptionKey: false, isSubtitlePlaylist: false },
      });
      expect(requests.map((r) => [r.windowStartSec, r.windowEndSec])).toEqual([[0, 5], [5, 20]]);
      const first = requests[0]?.jobId ?? '';
      const second = requests[1]?.jobId ?? '';
      const resolveFail = () => deferreds.get(failFirst ? first : second)?.resolve({ ok: false, errorCode: 'FETCH_BLOCKED', error: 'HTTP 403' });
      const resolveOk = () => deferreds.get(failFirst ? second : first)?.resolve({ ok: true, provider: 'deepgram', effectiveStartSec: 5, effectiveEndSec: 20, cues: [] });
      if (failFirst) {
        resolveFail();
        await Promise.resolve();
        resolveOk();
      } else {
        resolveOk();
        await Promise.resolve();
        if (requests[2]?.jobId) deferreds.set(requests[2].jobId, makeDeferred<VodProcessWindowResponse>());
        resolveFail();
      }
      await Promise.resolve();
      await Promise.resolve();
      expect(requests.some((r) => r.source.kind === 'hls' && r.windowStartSec >= 20)).toBe(true);
      expect(posted.some((m) => m.type === 'SET_VOD_AUDIO_TAP' && m.enabled === false)).toBe(true);
      for (const req of requests) {
        deferreds.get(req.jobId)?.resolve({ ok: true, provider: 'deepgram', cues: [] });
      }
      lookahead.dispose();
    }
  });

  it('isolates MSE segmentKey by page origin while keeping the prefix format', async () => {
    const runWithOrigin = async (pageUrl: string): Promise<string | undefined> => {
      const requests: VodContentWindowRequest[] = [];
      const lookahead = createVodAudioLookahead({
        postPageHookMessage: () => {},
        getPageUrl: () => pageUrl,
        processVodWindow: vi.fn(async (req): Promise<VodProcessWindowResponse> => {
          requests.push(req);
          return { ok: true, provider: 'deepgram', effectiveStartSec: req.windowStartSec, effectiveEndSec: req.windowEndSec, cues: [] };
        }),
        onVodCuesUpdated: () => {},
      });
      lookahead.updateSettings(createPublicSettings({ experimentalVodLookahead: true }), true);
      lookahead.setFrameActive(true);
      lookahead.attachMedia(createFakeVideo({ duration: 120, currentTime: 0 }));
      lookahead.handlePageHookMessage({
        type: 'VOD_MSE_AUDIO_SEGMENT',
        mimeType: 'audio/mp4',
        startSec: 10,
        endSec: 22,
        initBuffer: new Uint8Array([1, 2]).buffer,
        segmentBuffer: new Uint8Array([3, 4]).buffer,
      });
      await vi.waitFor(() => expect(requests.some((r) => r.source.kind === 'mse-segment')).toBe(true));
      const src = requests.find((r) => r.source.kind === 'mse-segment')?.source;
      lookahead.dispose();
      return src?.kind === 'mse-segment' ? src.segmentKey : undefined;
    };
    const keyA = await runWithOrigin('https://site-a.example/watch');
    const keyARepeat = await runWithOrigin('https://site-a.example/other');
    const keyB = await runWithOrigin('https://site-b.example/watch');
    expect(keyA).toMatch(/^20:44:/);
    expect(keyA).toBe(keyARepeat);
    expect(keyB).toBeDefined();
    expect(keyB).not.toBe(keyA);
  });

  it('stops retrying on permanent STT 4xx and resets after settings update', async () => {
    vi.useFakeTimers();
    try {
      let attempts = 0;
      const lookahead = createVodAudioLookahead({
        postPageHookMessage: () => {},
        nowMs: () => Date.now(),
        getPageUrl: () => 'https://watch.example/v/permanent',
        processVodWindow: vi.fn(async (): Promise<VodProcessWindowResponse> => {
          attempts += 1;
          return { ok: false, errorCode: 'TRANSCRIBE_FAILED', error: 'HTTP 401', httpStatus: 401 };
        }),
        onVodCuesUpdated: () => {},
      });
      lookahead.updateSettings(createPublicSettings({ experimentalVodLookahead: true }), true);
      lookahead.setFrameActive(true);
      lookahead.attachMedia(createFakeVideo({ duration: 120, currentTime: 0 }));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(attempts).toBe(2);
      lookahead.updateSettings(createPublicSettings({ experimentalVodLookahead: true }), true);
      await Promise.resolve();
      expect(attempts).toBeGreaterThan(2);
      lookahead.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves active Retry-After server cooldown across seek', async () => {
    vi.useFakeTimers();
    try {
      const requests: VodContentWindowRequest[] = [];
      const deferreds = new Map<string, ReturnType<typeof makeDeferred<VodProcessWindowResponse>>>();
      const lookahead = createVodAudioLookahead({
        postPageHookMessage: () => {},
        nowMs: () => Date.now(),
        getPageUrl: () => 'https://watch.example/v/seek-cooldown',
        processVodWindow: vi.fn((req): Promise<VodProcessWindowResponse> => {
          requests.push(req);
          const d = makeDeferred<VodProcessWindowResponse>();
          deferreds.set(req.jobId, d);
          return d.promise;
        }),
        onVodCuesUpdated: () => {},
      });
      lookahead.updateSettings(createPublicSettings({ experimentalVodLookahead: true, lookaheadSeconds: 30 }), true);
      lookahead.setFrameActive(true);
      lookahead.attachMedia(createFakeVideo({ duration: 120, currentTime: 0 }));
      deferreds.get(requests[0]?.jobId ?? '')?.resolve({ ok: false, errorCode: 'TRANSCRIBE_FAILED', error: 'HTTP 429', retryAfterMs: 9000 });
      await vi.advanceTimersByTimeAsync(1000);
      lookahead.onSeeked(0);
      await vi.advanceTimersByTimeAsync(2000);
      expect(requests).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(6500);
      expect(requests.length).toBeGreaterThan(2);
      lookahead.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips cancel IPC on backward scrub while lookahead is disabled', async () => {
    const cancelSpy = vi.fn();
    const lookahead = createVodAudioLookahead({
      postPageHookMessage: () => {},
      cancelVodTab: cancelSpy,
      getPageUrl: () => 'https://watch.example/v/off',
      processVodWindow: vi.fn(async () => null),
      onVodCuesUpdated: () => {},
    });
    lookahead.updateSettings(createPublicSettings({ experimentalVodLookahead: false }), false);
    lookahead.attachMedia(createFakeVideo({ duration: 120, currentTime: 30 }));
    lookahead.setFrameActive(true);
    lookahead.onTimeUpdate(0);
    expect(cancelSpy).not.toHaveBeenCalled();
    lookahead.dispose();
  });

  it('sends monotonic beforeEpoch matching subsequent post-seek request epoch', async () => {
    const requests: VodContentWindowRequest[] = [];
    const cancelSpy = vi.fn();
    const lookahead = createVodAudioLookahead({
      postPageHookMessage: () => {},
      getPageUrl: () => 'https://watch.example/v/epoch',
      cancelVodTab: cancelSpy,
      processVodWindow: vi.fn(async (req): Promise<VodProcessWindowResponse> => {
        requests.push(req);
        return {
          ok: true,
          provider: 'deepgram',
          effectiveStartSec: req.windowStartSec,
          effectiveEndSec: req.windowEndSec,
          cues: [],
        };
      }),
      onVodCuesUpdated: () => {},
    });

    lookahead.updateSettings(
      createPublicSettings({ experimentalVodLookahead: true, lookaheadSeconds: 30 }),
      true,
    );
    lookahead.setFrameActive(true);
    lookahead.attachMedia(createFakeVideo({ duration: 600, currentTime: 0 }));

    await vi.waitFor(() => {
      expect(requests.length).toBeGreaterThanOrEqual(1);
    });
    const preSeekEpoch = requests[0]?.epoch;
    expect(typeof preSeekEpoch).toBe('number');

    const countBeforeSeek = requests.length;
    cancelSpy.mockClear();
    lookahead.onSeeked(300);

    await vi.waitFor(() => {
      expect(requests.length).toBeGreaterThan(countBeforeSeek);
    });
    const postSeekEpoch = requests[countBeforeSeek]?.epoch;
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(cancelSpy).toHaveBeenCalledWith(postSeekEpoch);
    expect(postSeekEpoch).toBeGreaterThan(preSeekEpoch ?? -1);
    lookahead.dispose();
  });

  it('schedules a delayed non-tight-loop retry when CANCELLED arrives on a paused video with no in-flight jobs', async () => {
    vi.useFakeTimers();
    try {
      let attempts = 0;
      const lookahead = createVodAudioLookahead({
        postPageHookMessage: () => {},
        nowMs: () => Date.now(),
        getPageUrl: () => 'https://watch.example/v/paused-cancel',
        processVodWindow: vi.fn(async (): Promise<VodProcessWindowResponse> => {
          attempts += 1;
          if (attempts <= 2) {
            return { ok: false, errorCode: 'CANCELLED', error: 'still draining' };
          }
          return {
            ok: true,
            provider: 'deepgram',
            effectiveStartSec: 0,
            effectiveEndSec: 5,
            cues: [{ startSec: 0.5, endSec: 2, text: 'recovered' }],
          };
        }),
        onVodCuesUpdated: () => {},
      });

      lookahead.updateSettings(
        createPublicSettings({ experimentalVodLookahead: true, lookaheadSeconds: 30 }),
        true,
      );
      lookahead.setFrameActive(true);
      lookahead.attachMedia(createFakeVideo({ duration: 120, currentTime: 0 }));

      for (let i = 0; i < 10; i += 1) {
        await Promise.resolve();
      }
      expect(attempts).toBe(2);

      await vi.advanceTimersByTimeAsync(1100);
      expect(attempts).toBeGreaterThan(2);
      lookahead.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries a verified HLS window once on FETCH_BLOCKED before marking it covered', async () => {
    vi.useFakeTimers();
    try {
      const windowAttempts = new Map<string, number>();
      const requests: VodContentWindowRequest[] = [];
      const lookahead = createVodAudioLookahead({
        postPageHookMessage: () => {},
        nowMs: () => Date.now(),
        getPageUrl: () => 'https://stream.example/watch',
        processVodWindow: vi.fn(async (req): Promise<VodProcessWindowResponse> => {
          requests.push(req);
          const key = `${req.windowStartSec}-${req.windowEndSec}`;
          const attempt = (windowAttempts.get(key) ?? 0) + 1;
          windowAttempts.set(key, attempt);
          if (req.windowStartSec === 0) {
            return {
              ok: true,
              provider: 'deepgram',
              effectiveStartSec: req.windowStartSec,
              effectiveEndSec: req.windowEndSec,
              cues: [],
            };
          }
          if (key === '5-20' && attempt === 1) {
            return { ok: false, errorCode: 'FETCH_BLOCKED', error: 'Transient CDN 403' };
          }
          if (key === '20-35') {
            return { ok: false, errorCode: 'FETCH_BLOCKED', error: 'Broken segment' };
          }
          return {
            ok: true,
            provider: 'deepgram',
            effectiveStartSec: req.windowStartSec,
            effectiveEndSec: req.windowEndSec,
            cues: [{ startSec: req.windowStartSec + 1, endSec: req.windowStartSec + 3, text: `ok-${key}` }],
          };
        }),
        onVodCuesUpdated: () => {},
      });

      lookahead.updateSettings(
        createPublicSettings({ experimentalVodLookahead: true, lookaheadSeconds: 45 }),
        true,
      );
      lookahead.setFrameActive(true);
      lookahead.attachMedia(createFakeVideo({ src: 'blob:https://stream.example/hls', duration: 120, currentTime: 0 }));
      lookahead.handlePageHookMessage({
        type: 'VOD_HLS_MANIFEST',
        manifest: {
          url: 'https://cdn.example/master.m3u8',
          isMaster: false,
          hasEndList: true,
          hasEncryptionKey: false,
          isSubtitlePlaylist: false,
        },
      });

      await vi.advanceTimersByTimeAsync(45_000);
      expect(windowAttempts.get('5-20')).toBe(2);
      expect(windowAttempts.get('20-35')).toBe(2);
      expect(requests.some((r) => r.windowStartSec >= 35)).toBe(true);
      lookahead.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends unscoped cancelVodTab() on dispose so a reloaded subframe starting at epoch 0 is not poisoned', async () => {
    const cancelSpy = vi.fn();
    const lookahead = createVodAudioLookahead({
      postPageHookMessage: () => {},
      getPageUrl: () => 'https://watch.example/v/dispose-unscoped',
      cancelVodTab: cancelSpy,
      processVodWindow: vi.fn(
        async (): Promise<VodProcessWindowResponse> =>
          new Promise<VodProcessWindowResponse>(() => {}),
      ),
      onVodCuesUpdated: () => {},
    });

    lookahead.updateSettings(
      createPublicSettings({ experimentalVodLookahead: true, lookaheadSeconds: 30 }),
      true,
    );
    lookahead.setFrameActive(true);
    lookahead.attachMedia(createFakeVideo({ duration: 120, currentTime: 0 }));

    cancelSpy.mockClear();
    lookahead.dispose();
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(cancelSpy).toHaveBeenCalledWith();
  });
});
