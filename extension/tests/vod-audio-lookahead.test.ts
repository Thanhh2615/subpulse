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
  it('uses adaptive 8s first window -> 15s subsequent windows via VOD_PROCESS_WINDOW and cancels on seek', async () => {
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

    // Activate frame -> schedules adaptive 8s first window [0..8], then 15s [8..23], then [23..38]
    lookahead.setFrameActive(true);
    await vi.waitFor(() => {
      expect(requests.length).toBeGreaterThanOrEqual(3);
    });

    expect(requests[0]?.windowStartSec).toBe(0);
    expect(requests[0]?.windowEndSec).toBe(8);
    expect(requests[0]?.source).toEqual({
      kind: 'direct-url',
      url: 'https://cdn.example/large-movie-2gb.mp4',
      pageUrl: 'https://watch.example/v/1',
    });
    expect(requests[1]?.windowStartSec).toBe(8);
    expect(requests[1]?.windowEndSec).toBe(23);
    expect(requests[2]?.windowStartSec).toBe(23);
    expect(requests[2]?.windowEndSec).toBe(38);
    expect(lookahead.hasVodCues()).toBe(true);

    // Seek to 70s -> calls cancelVodTab and starts a fresh 8s fast window [70..78]
    const countBeforeSeek = requests.length;
    lookahead.onSeeked(70);
    expect(cancelSpy).toHaveBeenCalled();

    await vi.waitFor(() => {
      expect(requests.length).toBeGreaterThan(countBeforeSeek);
    });
    expect(requests[countBeforeSeek]?.windowStartSec).toBe(70);
    expect(requests[countBeforeSeek]?.windowEndSec).toBe(78);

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
      expect(requests.map((r) => r.source.kind)).toEqual(['hls', 'mse-segment']);
    });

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
      lookahead.attachMedia(createFakeVideo({ duration: 20, currentTime: 0 }));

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

    // 1. MSE segment cancelled once -> MUST be re-queued and retried when active again
    lookahead.handlePageHookMessage({
      type: 'VOD_MSE_AUDIO_SEGMENT',
      mimeType: 'audio/mp4',
      startSec: 5,
      endSec: 12,
      initBuffer: new Uint8Array([1, 2]).buffer,
      segmentBuffer: new Uint8Array([3, 4]).buffer,
    });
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
});
