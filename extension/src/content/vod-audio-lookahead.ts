import { normalizeAndSortCues } from '../core/subtitle-parser';
import { encodeUint8ArrayToBase64 } from '../providers/vod-transcriber';
import type {
  SubtitleCue,
  VodContentWindowRequest,
  VodHlsManifestMeta,
  VodProcessWindowResponse,
} from '../shared/types';
import type { PublicHudSettings } from './hud-overlay';

export interface VodAudioLookaheadDeps {
  readonly processVodWindow: (
    request: VodContentWindowRequest,
  ) => Promise<VodProcessWindowResponse | null>;
  readonly cancelVodTab?: () => void;
  readonly onVodCuesUpdated: (cues: readonly SubtitleCue[]) => void;
  readonly postPageHookMessage?: (msg: Record<string, unknown>) => void;
  readonly isDocumentVisible?: () => boolean;
  readonly getPageUrl?: () => string;
  readonly nowMs?: () => number;
}

export interface VodAudioLookahead {
  updateSettings(settings: PublicHudSettings, vodTranscribeReady: boolean): void;
  setFrameActive(active: boolean): void;
  setAdPlaying(isAd: boolean): void;
  onVisibilityChange(): void;
  attachMedia(media: HTMLMediaElement | null): void;
  onSoftSubtitlesChanged(hasSoftSubs: boolean): void;
  onTimeUpdate(currentTimeSec: number): void;
  onSeeked(targetSec: number): void;
  handlePageHookMessage(data: Record<string, unknown>): void;
  onNavigationReset(): void;
  hasVodCues(): boolean;
  dispose(): void;
}

interface PendingMseSegment {
  readonly key: string;
  readonly mimeType: string;
  readonly startSec: number;
  readonly endSec: number;
  readonly initBase64: string;
  readonly segmentBase64: string;
  readonly sliceOffsetSec: number;
  readonly sliceCount: number;
}

const FIRST_WINDOW_SEC = 8;
const SUBSEQUENT_WINDOW_SEC = 15;
const MIN_WINDOW_GAP_SEC = 0.25;
const MAX_MSE_INIT_BYTES = 262_144;
const MAX_MSE_SEGMENT_BYTES = 4_194_304;
const MAX_MSE_SLICES_PER_SEGMENT = 20;
const MAX_CONSECUTIVE_ERRORS = 3;
const BASE_BACKOFF_MS = 4000;

function roundSec(value: number): number {
  return Math.round(Math.max(0, value) * 1000) / 1000;
}

function isDirectHttpMediaUrl(url: string): boolean {
  const lower = url.trim().toLowerCase();
  return lower.startsWith('http://') || lower.startsWith('https://');
}

function isHlsUrl(url: string): boolean {
  return /\.m3u8(\b|[?#]|$)/i.test(url);
}

function hasDrmMediaKeys(media: HTMLMediaElement | null): boolean {
  if (!media) {
    return false;
  }
  try {
    return media.mediaKeys !== null && media.mediaKeys !== undefined;
  } catch {
    return false;
  }
}

function isValidHlsManifestMeta(value: unknown): value is VodHlsManifestMeta {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  return (
    typeof Reflect.get(value, 'url') === 'string' &&
    typeof Reflect.get(value, 'isMaster') === 'boolean' &&
    typeof Reflect.get(value, 'hasEndList') === 'boolean' &&
    typeof Reflect.get(value, 'hasEncryptionKey') === 'boolean' &&
    typeof Reflect.get(value, 'isSubtitlePlaylist') === 'boolean'
  );
}

function mergeIntervalList(
  intervals: readonly (readonly [number, number])[],
  startSec: number,
  endSec: number,
): Array<readonly [number, number]> {
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) {
    return [...intervals];
  }
  const all = [...intervals, [roundSec(startSec), roundSec(endSec)] as const].sort(
    (a, b) => a[0] - b[0],
  );
  const merged: Array<readonly [number, number]> = [];
  for (const [s, e] of all) {
    const prev = merged[merged.length - 1];
    if (!prev || s > prev[1] + 0.15) {
      merged.push([s, e]);
    } else if (e > prev[1]) {
      merged[merged.length - 1] = [prev[0], e];
    }
  }
  return merged;
}

export function createVodAudioLookahead(
  deps: VodAudioLookaheadDeps,
): VodAudioLookahead {
  const nowFn = deps.nowMs ?? (() => Date.now());
  const isVisibleFn =
    deps.isDocumentVisible ??
    (() => (typeof document === 'undefined' ? true : document.visibilityState === 'visible'));
  const getPageUrlFn =
    deps.getPageUrl ??
    (() => (typeof window === 'undefined' ? '' : window.location.href));
  const postHook =
    deps.postPageHookMessage ??
    ((msg: Record<string, unknown>) => {
      window.postMessage(msg, '*');
    });

  let enabledBySetting = false;
  let globalEnabled = false;
  let mode: PublicHudSettings['mode'] = 'auto';
  let sourceLang = 'auto';
  let lookaheadSec = 30;
  let vodTranscribeReady = false;
  let hasSoftSubtitles = false;
  let drmBlocked = false;
  let frameActive = false;
  let adPlaying = false;
  let lastPostedTapEnabled = false;
  let disposed = false;

  let mediaEl: HTMLMediaElement | null = null;
  let lastMediaSrc = '';
  let currentPlaybackSec = 0;
  let generation = 0;
  let jobCounter = 0;

  let vodCues: SubtitleCue[] = [];
  let coveredIntervals: Array<readonly [number, number]> = [];
  let hasCompletedWindowSinceSeek = false;

  const hlsManifests = new Map<string, VodHlsManifestMeta>();
  const hlsFailedUrls = new Set<string>();
  let hlsVerifiedUrl: string | null = null;
  const directFailedUrls = new Set<string>();

  const coveredMseKeys = new Set<string>();
  const mseQueue: PendingMseSegment[] = [];

  let inFlightJob = false;
  let consecutiveErrors = 0;
  let consecutiveMseDecodeFailures = 0;
  let retryNotBeforeMs = 0;
  let backoffTimer: ReturnType<typeof setTimeout> | null = null;

  function clearBackoffTimer(): void {
    if (backoffTimer !== null) {
      clearTimeout(backoffTimer);
      backoffTimer = null;
    }
  }

  function scheduleBackoffWakeup(delayMs: number): void {
    clearBackoffTimer();
    const waitMs = Math.max(50, delayMs);
    backoffTimer = setTimeout(() => {
      backoffTimer = null;
      scheduleNextWork();
    }, waitMs);
  }

  function isFiniteNonDrmVod(): boolean {
    if (!mediaEl || drmBlocked) {
      return false;
    }
    if (hasDrmMediaKeys(mediaEl)) {
      drmBlocked = true;
      resetVideoState(true);
      syncPageHookTap();
      return false;
    }
    const dur = mediaEl.duration;
    return typeof dur === 'number' && Number.isFinite(dur) && dur >= 5;
  }

  function isFeatureEnabled(): boolean {
    return (
      !disposed &&
      enabledBySetting &&
      globalEnabled &&
      mode !== 'subtitles' &&
      vodTranscribeReady &&
      !hasSoftSubtitles &&
      !drmBlocked
    );
  }

  function isActiveAndEligible(): boolean {
    return isFeatureEnabled() && frameActive && !adPlaying && isVisibleFn();
  }

  function syncPageHookTap(): void {
    const shouldTap = isActiveAndEligible() && hlsVerifiedUrl === null;
    if (shouldTap !== lastPostedTapEnabled) {
      lastPostedTapEnabled = shouldTap;
      postHook({
        source: 'subpulse-content',
        type: 'SET_VOD_AUDIO_TAP',
        enabled: shouldTap,
      });
    }
  }

  function cancelInFlightJob(): void {
    generation += 1;
    inFlightJob = false;
    clearBackoffTimer();
    deps.cancelVodTab?.();
  }

  function resetVideoState(notifyClear = false): void {
    const hadCues = vodCues.length > 0;
    generation += 1;
    clearBackoffTimer();
    deps.cancelVodTab?.();
    inFlightJob = false;
    vodCues = [];
    coveredIntervals = [];
    hasCompletedWindowSinceSeek = false;
    hlsManifests.clear();
    hlsFailedUrls.clear();
    hlsVerifiedUrl = null;
    directFailedUrls.clear();
    coveredMseKeys.clear();
    mseQueue.length = 0;
    consecutiveErrors = 0;
    consecutiveMseDecodeFailures = 0;
    retryNotBeforeMs = 0;
    if (notifyClear && hadCues && !disposed) {
      deps.onVodCuesUpdated([]);
    }
  }

  function mergeAndEmitCues(incoming: readonly SubtitleCue[]): void {
    if (incoming.length === 0 || !isActiveAndEligible()) {
      return;
    }
    const merged = normalizeAndSortCues([...vodCues, ...incoming]);
    if (merged.length > 0) {
      vodCues = merged;
      deps.onVodCuesUpdated(vodCues);
    }
  }

  function pickActiveHlsUrl(): string | null {
    if (hlsVerifiedUrl && !hlsFailedUrls.has(hlsVerifiedUrl)) {
      return hlsVerifiedUrl;
    }
    const mediaUrl = mediaEl?.currentSrc || mediaEl?.src || '';
    if (mediaUrl && isDirectHttpMediaUrl(mediaUrl) && isHlsUrl(mediaUrl) && !hlsFailedUrls.has(mediaUrl)) {
      return mediaUrl;
    }

    let masterCandidate: string | null = null;
    let vodVariantCandidate: string | null = null;
    for (const manifest of hlsManifests.values()) {
      if (
        manifest.isSubtitlePlaylist ||
        manifest.hasEncryptionKey ||
        hlsFailedUrls.has(manifest.url)
      ) {
        continue;
      }
      if (!manifest.isMaster && manifest.hasEndList) {
        vodVariantCandidate = manifest.url;
        break;
      }
      if (manifest.isMaster && masterCandidate === null) {
        masterCandidate = manifest.url;
      }
    }
    return vodVariantCandidate ?? masterCandidate;
  }

  function findNextUncoveredWindow(
    fromSec: number,
    horizonSec: number,
    durationSec: number,
  ): { readonly startSec: number; readonly endSec: number } | null {
    const limit = Math.min(durationSec, horizonSec);
    let cursor = Math.max(0, fromSec);

    for (let guard = 0; guard < 16; guard += 1) {
      for (const [s, e] of coveredIntervals) {
        if (s <= cursor + 0.15 && e > cursor) {
          cursor = e;
        }
      }

      if (cursor >= limit - MIN_WINDOW_GAP_SEC) {
        return null;
      }

      const windowSize = hasCompletedWindowSinceSeek ? SUBSEQUENT_WINDOW_SEC : FIRST_WINDOW_SEC;
      let end = Math.min(durationSec, cursor + windowSize);

      for (const [s] of coveredIntervals) {
        if (s > cursor + 0.15 && s < end) {
          end = s;
          break;
        }
      }

      const startRounded = roundSec(cursor);
      const endRounded = roundSec(end);
      if (endRounded - startRounded < MIN_WINDOW_GAP_SEC) {
        coveredIntervals = mergeIntervalList(coveredIntervals, startRounded, endRounded + 0.25);
        cursor = endRounded + 0.25;
        continue;
      }
      return { startSec: startRounded, endSec: endRounded };
    }
    return null;
  }

  function handleTransientError(): void {
    consecutiveErrors += 1;
    const delayMs = BASE_BACKOFF_MS * 2 ** (consecutiveErrors - 1);
    retryNotBeforeMs = nowFn() + delayMs;
    if (consecutiveErrors < MAX_CONSECUTIVE_ERRORS) {
      scheduleBackoffWakeup(delayMs);
    }
  }

  function handleDrmBlockedFromWorker(): void {
    drmBlocked = true;
    resetVideoState(true);
    syncPageHookTap();
  }

  async function runUrlWindow(
    kind: 'hls' | 'direct-url',
    url: string,
    windowStartSec: number,
    windowEndSec: number,
    gen: number,
  ): Promise<void> {
    inFlightJob = true;
    const jobId = `vod-${++jobCounter}`;
    try {
      const resp = await deps.processVodWindow({
        jobId,
        windowStartSec,
        windowEndSec,
        sourceLang,
        source: {
          kind,
          url,
          pageUrl: getPageUrlFn(),
        },
      });
      if (disposed || gen !== generation || !isActiveAndEligible()) {
        return;
      }
      if (resp && resp.ok) {
        const effStart = Math.min(windowStartSec, resp.effectiveStartSec ?? windowStartSec);
        const effEnd = Math.max(windowEndSec, resp.effectiveEndSec ?? windowEndSec);
        coveredIntervals = mergeIntervalList(coveredIntervals, effStart, effEnd);
        hasCompletedWindowSinceSeek = true;
        consecutiveErrors = 0;
        retryNotBeforeMs = 0;
        if (kind === 'hls') {
          hlsVerifiedUrl = url;
          mseQueue.length = 0;
          syncPageHookTap();
        }
        if (resp.cues && resp.cues.length > 0) {
          mergeAndEmitCues(resp.cues);
        }
        return;
      }

      const code = resp?.errorCode;
      if (code === 'CANCELLED') {
        return;
      }
      if (code === 'DRM_BLOCKED') {
        handleDrmBlockedFromWorker();
        return;
      }
      if (code === 'LIVE_STREAM' || code === 'FETCH_BLOCKED' || code === 'CODEC_UNSUPPORTED') {
        if (kind === 'hls') {
          hlsFailedUrls.add(url);
        } else {
          directFailedUrls.add(url);
        }
        return;
      }
      handleTransientError();
    } catch {
      if (gen === generation) {
        handleTransientError();
      }
    } finally {
      if (gen === generation) {
        inFlightJob = false;
        scheduleNextWork();
      }
    }
  }

  async function runMseSegmentSlice(seg: PendingMseSegment, gen: number): Promise<void> {
    inFlightJob = true;
    const jobId = `vod-mse-${++jobCounter}`;
    const sliceStartSec = roundSec(seg.startSec + seg.sliceOffsetSec);
    const sliceEndSec = roundSec(Math.min(seg.endSec, sliceStartSec + SUBSEQUENT_WINDOW_SEC));
    try {
      const resp = await deps.processVodWindow({
        jobId,
        windowStartSec: sliceStartSec,
        windowEndSec: sliceEndSec,
        sourceLang,
        source: {
          kind: 'mse-segment',
          mimeType: seg.mimeType,
          startSec: seg.startSec,
          endSec: seg.endSec,
          initBase64: seg.initBase64,
          segmentBase64: seg.segmentBase64,
          sliceOffsetSec: seg.sliceOffsetSec,
        },
      });
      if (disposed || gen !== generation || !isActiveAndEligible()) {
        return;
      }
      if (resp && resp.ok) {
        consecutiveErrors = 0;
        consecutiveMseDecodeFailures = 0;
        retryNotBeforeMs = 0;
        coveredMseKeys.add(seg.key);
        if (resp.cues && resp.cues.length > 0) {
          mergeAndEmitCues(resp.cues);
        }
        if (
          resp.nextSliceOffsetSec !== undefined &&
          resp.nextSliceOffsetSec > seg.sliceOffsetSec &&
          seg.sliceCount + 1 < MAX_MSE_SLICES_PER_SEGMENT
        ) {
          const nextKey = `${seg.key}#${resp.nextSliceOffsetSec}`;
          if (!coveredMseKeys.has(nextKey)) {
            mseQueue.unshift({
              ...seg,
              key: nextKey,
              sliceOffsetSec: resp.nextSliceOffsetSec,
              sliceCount: seg.sliceCount + 1,
            });
          }
        }
        return;
      }

      const code = resp?.errorCode;
      if (code === 'CANCELLED') {
        if (!coveredMseKeys.has(seg.key) && !mseQueue.some((item) => item.key === seg.key)) {
          mseQueue.unshift(seg);
        }
        return;
      }
      if (code === 'DRM_BLOCKED') {
        handleDrmBlockedFromWorker();
        return;
      }
      if (code === 'CODEC_UNSUPPORTED') {
        consecutiveMseDecodeFailures += 1;
        if (consecutiveMseDecodeFailures >= 2) {
          handleDrmBlockedFromWorker();
        }
        return;
      }
      if (!coveredMseKeys.has(seg.key) && !mseQueue.some((item) => item.key === seg.key)) {
        mseQueue.unshift(seg);
      }
      handleTransientError();
    } catch {
      if (gen === generation) {
        if (!coveredMseKeys.has(seg.key) && !mseQueue.some((item) => item.key === seg.key)) {
          mseQueue.unshift(seg);
        }
        handleTransientError();
      }
    } finally {
      if (gen === generation) {
        inFlightJob = false;
        scheduleNextWork();
      }
    }
  }

  function scheduleNextWork(): void {
    if (
      !isActiveAndEligible() ||
      !isFiniteNonDrmVod() ||
      inFlightJob ||
      consecutiveErrors >= MAX_CONSECUTIVE_ERRORS
    ) {
      return;
    }
    const now = nowFn();
    if (now < retryNotBeforeMs) {
      if (backoffTimer === null) {
        scheduleBackoffWakeup(retryNotBeforeMs - now);
      }
      return;
    }

    const gen = generation;
    const durationSec = mediaEl?.duration ?? 0;
    const horizonSec = currentPlaybackSec + Math.min(45, Math.max(15, lookaheadSec));

    // Path 1: HLS manifest (.m3u8 VOD)
    const activeHlsUrl = pickActiveHlsUrl();
    if (activeHlsUrl) {
      const nextWin = findNextUncoveredWindow(currentPlaybackSec, horizonSec, durationSec);
      if (nextWin) {
        void runUrlWindow('hls', activeHlsUrl, nextWin.startSec, nextWin.endSec, gen);
        return;
      }
    }

    // Path 2: Pending MSE audio segments (YouTube / DASH / fallback when HLS fails)
    if (mseQueue.length > 0 && hlsVerifiedUrl === null) {
      mseQueue.sort((a, b) => a.startSec + a.sliceOffsetSec - (b.startSec + b.sliceOffsetSec));
      while (mseQueue.length > 0) {
        const candidate = mseQueue.shift();
        if (!candidate || coveredMseKeys.has(candidate.key)) {
          continue;
        }
        if (candidate.endSec < currentPlaybackSec - 1) {
          continue;
        }
        if (candidate.startSec + candidate.sliceOffsetSec > horizonSec + 15) {
          mseQueue.unshift(candidate);
          break;
        }
        void runMseSegmentSlice(candidate, gen);
        return;
      }
    }

    // Path 3: Direct-URL HTML5 <video> via HTTP Range (unlimited file size)
    const mediaUrl = mediaEl?.currentSrc || mediaEl?.src || '';
    if (
      mediaUrl &&
      isDirectHttpMediaUrl(mediaUrl) &&
      !isHlsUrl(mediaUrl) &&
      !directFailedUrls.has(mediaUrl)
    ) {
      const nextWin = findNextUncoveredWindow(currentPlaybackSec, horizonSec, durationSec);
      if (nextWin) {
        void runUrlWindow('direct-url', mediaUrl, nextWin.startSec, nextWin.endSec, gen);
      }
    }
  }

  function handleEligibilityGateChange(): void {
    if (!isActiveAndEligible()) {
      cancelInFlightJob();
      syncPageHookTap();
      return;
    }
    syncPageHookTap();
    scheduleNextWork();
  }

  return {
    updateSettings(settings: PublicHudSettings, ready: boolean): void {
      const langChanged = settings.sourceLang !== sourceLang;
      enabledBySetting = settings.experimentalVodLookahead;
      globalEnabled = settings.enabled;
      mode = settings.mode;
      sourceLang = settings.sourceLang;
      lookaheadSec = settings.lookaheadSeconds;
      vodTranscribeReady = ready;

      if (!enabledBySetting || !globalEnabled || mode === 'subtitles' || !vodTranscribeReady) {
        resetVideoState(true);
        syncPageHookTap();
        return;
      }
      if (langChanged) {
        resetVideoState(true);
      }
      syncPageHookTap();
      scheduleNextWork();
    },

    setFrameActive(active: boolean): void {
      if (frameActive === active) {
        return;
      }
      frameActive = active;
      handleEligibilityGateChange();
    },

    setAdPlaying(isAd: boolean): void {
      if (adPlaying === isAd) {
        return;
      }
      adPlaying = isAd;
      handleEligibilityGateChange();
    },

    onVisibilityChange(): void {
      handleEligibilityGateChange();
    },

    attachMedia(media: HTMLMediaElement | null): void {
      const nextSrc = media?.currentSrc || media?.src || '';
      if (media === mediaEl && nextSrc === lastMediaSrc) {
        scheduleNextWork();
        return;
      }
      if (media !== mediaEl || (lastMediaSrc && nextSrc !== lastMediaSrc)) {
        drmBlocked = false;
        resetVideoState(true);
      }
      mediaEl = media;
      lastMediaSrc = nextSrc;
      currentPlaybackSec =
        media && Number.isFinite(media.currentTime) ? Math.max(0, media.currentTime) : 0;
      if (hasDrmMediaKeys(media)) {
        drmBlocked = true;
      }
      syncPageHookTap();
      scheduleNextWork();
    },

    onSoftSubtitlesChanged(nextHasSoftSubs: boolean): void {
      hasSoftSubtitles = nextHasSoftSubs;
      if (hasSoftSubtitles) {
        resetVideoState(false);
      }
      syncPageHookTap();
      if (!hasSoftSubtitles) {
        scheduleNextWork();
      }
    },

    onTimeUpdate(sec: number): void {
      if (Number.isFinite(sec) && sec >= 0) {
        currentPlaybackSec = sec;
      }
      scheduleNextWork();
    },

    onSeeked(targetSec: number): void {
      if (Number.isFinite(targetSec) && targetSec >= 0) {
        currentPlaybackSec = targetSec;
      }
      hasCompletedWindowSinceSeek = false;
      consecutiveErrors = 0;
      retryNotBeforeMs = 0;
      cancelInFlightJob();
      scheduleNextWork();
    },

    handlePageHookMessage(data: Record<string, unknown>): void {
      if (data.type === 'VOD_LOOKAHEAD_BLOCKED') {
        handleDrmBlockedFromWorker();
        return;
      }
      if (data.type === 'VOD_HLS_MANIFEST') {
        const manifest = data.manifest;
        if (!isValidHlsManifestMeta(manifest) || !isDirectHttpMediaUrl(manifest.url)) {
          return;
        }
        if (manifest.hasEncryptionKey) {
          hlsFailedUrls.add(manifest.url);
          if (!manifest.isSubtitlePlaylist) {
            handleDrmBlockedFromWorker();
          }
          return;
        }
        hlsManifests.set(manifest.url, manifest);
        scheduleNextWork();
        return;
      }
      if (data.type !== 'VOD_MSE_AUDIO_SEGMENT' || !isFeatureEnabled()) {
        return;
      }
      if (hlsVerifiedUrl !== null) {
        return;
      }
      const startSec =
        typeof data.startSec === 'number' && Number.isFinite(data.startSec)
          ? data.startSec
          : -1;
      const endSec =
        typeof data.endSec === 'number' && Number.isFinite(data.endSec)
          ? data.endSec
          : -1;
      const mimeType = typeof data.mimeType === 'string' ? data.mimeType : 'audio/mp4';
      const initBuffer = data.initBuffer;
      const segmentBuffer = data.segmentBuffer;
      if (
        startSec < 0 ||
        endSec <= startSec ||
        !(initBuffer instanceof ArrayBuffer) ||
        !(segmentBuffer instanceof ArrayBuffer) ||
        initBuffer.byteLength > MAX_MSE_INIT_BYTES ||
        segmentBuffer.byteLength === 0 ||
        segmentBuffer.byteLength > MAX_MSE_SEGMENT_BYTES
      ) {
        return;
      }
      const key = `${Math.round(startSec * 2)}:${Math.round(endSec * 2)}`;
      if (coveredMseKeys.has(key) || mseQueue.some((item) => item.key === key)) {
        return;
      }
      const initBase64 =
        initBuffer.byteLength > 0 ? encodeUint8ArrayToBase64(new Uint8Array(initBuffer)) : '';
      const segmentBase64 = encodeUint8ArrayToBase64(new Uint8Array(segmentBuffer));
      mseQueue.push({
        key,
        mimeType,
        startSec,
        endSec,
        initBase64,
        segmentBase64,
        sliceOffsetSec: 0,
        sliceCount: 0,
      });
      if (mseQueue.length > 10) {
        mseQueue.sort((a, b) => a.startSec + a.sliceOffsetSec - (b.startSec + b.sliceOffsetSec));
        mseQueue.pop();
      }
      scheduleNextWork();
    },

    onNavigationReset(): void {
      drmBlocked = false;
      currentPlaybackSec = 0;
      lastMediaSrc = '';
      resetVideoState(true);
      deps.cancelVodTab?.();
      syncPageHookTap();
    },

    hasVodCues(): boolean {
      return vodCues.length > 0;
    },

    dispose(): void {
      disposed = true;
      resetVideoState();
      deps.cancelVodTab?.();
      if (lastPostedTapEnabled === true) {
        lastPostedTapEnabled = false;
        postHook({
          source: 'subpulse-content',
          type: 'SET_VOD_AUDIO_TAP',
          enabled: false,
        });
      }
      mediaEl = null;
    },
  };
}
