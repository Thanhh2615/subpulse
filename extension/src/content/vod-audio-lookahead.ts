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
  readonly cancelVodTab?: (beforeEpoch?: number) => void;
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
  readonly segmentKey: string;
  readonly mimeType: string;
  readonly startSec: number;
  readonly endSec: number;
  readonly initBase64: string;
  readonly segmentBase64: string;
  readonly sliceOffsetSec: number;
  readonly sliceCount: number;
}

interface ActiveVodJob {
  readonly kind: 'hls' | 'direct-url' | 'mse-segment';
  readonly url: string | null;
  readonly mseSegment: PendingMseSegment | null;
}

const FIRST_WINDOW_SEC = 5;
const SUBSEQUENT_WINDOW_SEC = 15;
const MIN_WINDOW_GAP_SEC = 0.25;
const MAX_CONCURRENT_WINDOWS = 2;
const MAX_BACKFILL_SEC = 12;
const MAX_LOOKAHEAD_HORIZON_SEC = 120;
const MAX_PLAYBACK_RATE_SCALE = 3;
const MAX_MSE_INIT_BYTES = 262_144;
const MAX_MSE_SEGMENT_BYTES = 4_194_304;
const MAX_MSE_SLICES_PER_SEGMENT = 20;
const MAX_MSE_QUEUE_SIZE = 10;
const BASE_BACKOFF_MS = 4000;
const MAX_BACKOFF_MS = 30_000;
const MAX_RETRY_AFTER_MS = 60_000;

function roundSec(value: number): number {
  return Math.round(Math.max(0, value) * 1000) / 1000;
}

const MSE_HASH_SAMPLE_BYTES = 2048;

function hashBytesFnv1a(bytes: Uint8Array, start = 0, end = bytes.length): string {
  let hash = 0x811c9dc5;
  for (let i = start; i < end; i += 1) {
    hash ^= bytes[i] ?? 0;
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function hashSegmentBytesSample(bytes: Uint8Array): string {
  const len = bytes.byteLength;
  if (len <= MSE_HASH_SAMPLE_BYTES * 3) {
    return hashBytesFnv1a(bytes);
  }
  const midStart = Math.floor((len - MSE_HASH_SAMPLE_BYTES) / 2);
  return [
    hashBytesFnv1a(bytes, 0, MSE_HASH_SAMPLE_BYTES),
    hashBytesFnv1a(bytes, midStart, midStart + MSE_HASH_SAMPLE_BYTES),
    hashBytesFnv1a(bytes, len - MSE_HASH_SAMPLE_BYTES, len),
  ].join('');
}

function hashStringFnv1a(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function getPageOriginHash(pageUrl: string): string {
  try {
    return hashStringFnv1a(new URL(pageUrl).origin);
  } catch {
    return '0';
  }
}

function isPermanentSttStatus(status: number | undefined): boolean {
  return (
    typeof status === 'number' &&
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    status !== 425 &&
    status !== 429
  );
}

function buildMseSegmentKey(
  startSec: number,
  endSec: number,
  initBytes: Uint8Array | null,
  segmentBytes: Uint8Array,
  pageOriginHash: string,
): string {
  const initLen = initBytes ? initBytes.byteLength : 0;
  const initHash = initBytes ? hashBytesFnv1a(initBytes) : '0';
  return `${Math.round(startSec * 2)}:${Math.round(endSec * 2)}:${initLen}:${initHash}:${segmentBytes.byteLength}:${hashSegmentBytesSample(segmentBytes)}:${pageOriginHash}`;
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

function mergeIntervalArrays(
  lists: readonly (readonly (readonly [number, number])[])[],
): Array<readonly [number, number]> {
  const all: Array<readonly [number, number]> = [];
  for (const list of lists) {
    for (const [s, e] of list) {
      if (Number.isFinite(s) && Number.isFinite(e) && e > s) {
        all.push([roundSec(s), roundSec(e)]);
      }
    }
  }
  all.sort((a, b) => a[0] - b[0]);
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

function mergeIntervalList(
  intervals: readonly (readonly [number, number])[],
  startSec: number,
  endSec: number,
): Array<readonly [number, number]> {
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) {
    return [...intervals];
  }
  return mergeIntervalArrays([intervals, [[roundSec(startSec), roundSec(endSec)]]]);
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
  let sttPermanentlyBlocked = false;
  let frameActive = false;
  let adPlaying = false;
  let lastPostedTapEnabled = false;
  let disposed = false;

  let mediaEl: HTMLMediaElement | null = null;
  let lastMediaSrc = '';
  let currentPlaybackSec = 0;
  let coverageOriginSec = 0;
  let generation = 0;
  let cancelEpoch = 0;
  let jobCounter = 0;

  let vodCues: SubtitleCue[] = [];
  let coveredIntervals: Array<readonly [number, number]> = [];
  let hasCompletedWindowSinceSeek = false;

  const hlsManifests = new Map<string, VodHlsManifestMeta>();
  const hlsFailedUrls = new Set<string>();
  const hlsWindowRetryCounts = new Map<string, number>();
  let hlsVerifiedUrl: string | null = null;
  const directFailedUrls = new Set<string>();

  const coveredMseKeys = new Set<string>();
  const mseQueue: PendingMseSegment[] = [];
  let mseQueueDirty = false;
  const inFlightMseKeys = new Set<string>();
  const inFlightJobs = new Map<string, ActiveVodJob>();
  const claimedIntervals = new Map<string, readonly [number, number]>();

  let consecutiveErrors = 0;
  let consecutiveMseDecodeFailures = 0;
  let retryNotBeforeMs = 0;
  let retryAfterUntilMs = 0;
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

  function isFeatureReady(): boolean {
    return (
      !disposed &&
      enabledBySetting &&
      globalEnabled &&
      mode !== 'subtitles' &&
      vodTranscribeReady &&
      !drmBlocked &&
      !sttPermanentlyBlocked
    );
  }

  function isFeatureEnabled(): boolean {
    return isFeatureReady() && !hasSoftSubtitles;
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

  function enqueueMseCandidateFront(seg: PendingMseSegment): void {
    if (coveredMseKeys.has(seg.key)) {
      return;
    }
    if (mseQueue.some((item) => item.key === seg.key)) {
      return;
    }
    mseQueue.unshift(seg);
    mseQueueDirty = true;
  }

  function clearInFlightJobs(requeueMse: boolean): boolean {
    const hadJobs = inFlightJobs.size > 0;
    clearBackoffTimer();
    if (requeueMse) {
      for (const job of inFlightJobs.values()) {
        if (job.mseSegment) {
          enqueueMseCandidateFront(job.mseSegment);
        }
      }
    }
    inFlightJobs.clear();
    claimedIntervals.clear();
    inFlightMseKeys.clear();
    return hadJobs;
  }

  function cancelInFlightJobs(options: { readonly requeueMse?: boolean } = {}): void {
    generation += 1;
    cancelEpoch += 1;
    const hadJobs = clearInFlightJobs(Boolean(options.requeueMse));
    if (hadJobs || isFeatureReady()) {
      deps.cancelVodTab?.(cancelEpoch);
    }
  }

  function resetVideoState(notifyClear = false, unscopedCancel = false): void {
    const hadCues = vodCues.length > 0;
    generation += 1;
    if (!unscopedCancel) {
      cancelEpoch += 1;
    }
    const hadJobs = clearInFlightJobs(false);
    if (hadJobs || isFeatureReady() || lastPostedTapEnabled) {
      if (unscopedCancel) {
        deps.cancelVodTab?.();
      } else {
        deps.cancelVodTab?.(cancelEpoch);
      }
    }
    vodCues = [];
    coveredIntervals = [];
    hasCompletedWindowSinceSeek = false;
    coverageOriginSec = currentPlaybackSec;
    hlsManifests.clear();
    hlsFailedUrls.clear();
    hlsWindowRetryCounts.clear();
    hlsVerifiedUrl = null;
    directFailedUrls.clear();
    coveredMseKeys.clear();
    mseQueue.length = 0;
    mseQueueDirty = false;
    sttPermanentlyBlocked = false;
    consecutiveErrors = 0;
    consecutiveMseDecodeFailures = 0;
    retryNotBeforeMs = 0;
    retryAfterUntilMs = 0;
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

  function getPlaybackRate(): number {
    const rate = mediaEl?.playbackRate;
    if (typeof rate !== 'number' || !Number.isFinite(rate)) {
      return 1;
    }
    return Math.min(MAX_PLAYBACK_RATE_SCALE, Math.max(1, rate));
  }

  function computeSearchStartSec(): number {
    const origin = Math.min(coverageOriginSec, currentPlaybackSec);
    return Math.max(0, Math.max(origin, currentPlaybackSec - MAX_BACKFILL_SEC));
  }

  function findNextUncoveredWindow(
    fromSec: number,
    horizonSec: number,
    durationSec: number,
  ): { readonly startSec: number; readonly endSec: number } | null {
    const limit = Math.min(durationSec, horizonSec);
    const occupied = mergeIntervalArrays([coveredIntervals, Array.from(claimedIntervals.values())]);
    let cursor = Math.max(0, fromSec);

    for (let guard = 0; guard < 32; guard += 1) {
      for (const [s, e] of occupied) {
        if (s <= cursor + 0.15 && e > cursor) {
          cursor = e;
        }
      }

      if (cursor >= limit - MIN_WINDOW_GAP_SEC) {
        return null;
      }

      const isFastStart = !hasCompletedWindowSinceSeek && claimedIntervals.size === 0;
      const isBackfilling = cursor < currentPlaybackSec - 0.5;
      const windowSize =
        isFastStart || isBackfilling ? FIRST_WINDOW_SEC : SUBSEQUENT_WINDOW_SEC;
      let end = Math.min(durationSec, cursor + windowSize);

      for (const [s] of occupied) {
        if (s > cursor + 0.15 && s < end) {
          end = s;
          break;
        }
      }

      const startRounded = roundSec(cursor);
      const endRounded = roundSec(end);
      if (endRounded - startRounded < MIN_WINDOW_GAP_SEC) {
        let nextCursor = endRounded + 0.01;
        for (const [s, e] of occupied) {
          if (s > cursor + 0.15 && s <= endRounded + 0.15) {
            nextCursor = Math.max(nextCursor, e);
          }
        }
        if (nextCursor <= cursor) {
          return null;
        }
        cursor = nextCursor;
        continue;
      }
      return { startSec: startRounded, endSec: endRounded };
    }
    return null;
  }

  function handleTransientError(retryAfterMs?: number): void {
    consecutiveErrors += 1;
    const expDelay =
      BASE_BACKOFF_MS * 2 ** Math.min(Math.max(0, consecutiveErrors - 1), 4);
    const cappedDelay = Math.min(MAX_BACKOFF_MS, expDelay);
    const honorRetryAfter =
      typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0
        ? Math.min(MAX_RETRY_AFTER_MS, retryAfterMs)
        : 0;
    const delayMs = Math.max(cappedDelay, honorRetryAfter);
    if (honorRetryAfter > 0) {
      retryAfterUntilMs = Math.max(retryAfterUntilMs, nowFn() + honorRetryAfter);
    }
    retryNotBeforeMs = nowFn() + delayMs;
    scheduleBackoffWakeup(delayMs);
  }

  function resetTransientCooldownOnSuccess(resetMseFailures: boolean): void {
    consecutiveErrors = 0;
    if (resetMseFailures) {
      consecutiveMseDecodeFailures = 0;
    }
    const now = nowFn();
    if (now < retryAfterUntilMs) {
      retryNotBeforeMs = retryAfterUntilMs;
      return;
    }
    retryAfterUntilMs = 0;
    if (now < retryNotBeforeMs) {
      return;
    }
    retryNotBeforeMs = 0;
    clearBackoffTimer();
  }

  function handleDrmBlockedFromWorker(): void {
    drmBlocked = true;
    resetVideoState(true);
    syncPageHookTap();
  }

  function startUrlWindow(
    kind: 'hls' | 'direct-url',
    url: string,
    win: { readonly startSec: number; readonly endSec: number },
    gen: number,
  ): void {
    const jobId = `vod-${++jobCounter}`;
    const claim = [win.startSec, win.endSec] as const;
    inFlightJobs.set(jobId, { kind, url, mseSegment: null });
    claimedIntervals.set(jobId, claim);
    void runUrlWindow(kind, url, win.startSec, win.endSec, gen, cancelEpoch, jobId);
  }

  async function runUrlWindow(
    kind: 'hls' | 'direct-url',
    url: string,
    windowStartSec: number,
    windowEndSec: number,
    gen: number,
    reqEpoch: number,
    jobId: string,
  ): Promise<void> {
    let suppressReschedule = false;
    let cancelledRetryPending = false;
    try {
      const resp = await deps.processVodWindow({
        jobId,
        windowStartSec,
        windowEndSec,
        sourceLang,
        epoch: reqEpoch,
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
        resetTransientCooldownOnSuccess(false);
        if (kind === 'hls') {
          hlsFailedUrls.delete(url);
          hlsWindowRetryCounts.delete(`${windowStartSec}|${windowEndSec}`);
          hlsVerifiedUrl = url;
          mseQueue.length = 0;
          mseQueueDirty = false;
          syncPageHookTap();
        }
        if (resp.cues && resp.cues.length > 0) {
          mergeAndEmitCues(resp.cues);
        }
        return;
      }

      const code = resp?.errorCode;
      if (code === 'CANCELLED') {
        suppressReschedule = true;
        cancelledRetryPending = true;
        return;
      }
      if (code === 'DRM_BLOCKED') {
        handleDrmBlockedFromWorker();
        return;
      }
      if (code === 'TRANSCRIBE_FAILED' && isPermanentSttStatus(resp?.httpStatus)) {
        sttPermanentlyBlocked = true;
        consecutiveErrors = 0;
        retryNotBeforeMs = 0;
        retryAfterUntilMs = 0;
        clearBackoffTimer();
        suppressReschedule = true;
        syncPageHookTap();
        return;
      }
      if (code === 'LIVE_STREAM' || code === 'FETCH_BLOCKED' || code === 'CODEC_UNSUPPORTED') {
        if (kind === 'hls') {
          if (code === 'LIVE_STREAM') {
            if (hlsVerifiedUrl === url) {
              hlsVerifiedUrl = null;
            }
            hlsFailedUrls.add(url);
            syncPageHookTap();
          } else if (hlsVerifiedUrl === url) {
            const retryKey = `${windowStartSec}|${windowEndSec}`;
            if (code === 'FETCH_BLOCKED' && (hlsWindowRetryCounts.get(retryKey) ?? 0) < 1) {
              hlsWindowRetryCounts.set(retryKey, 1);
              handleTransientError(resp?.retryAfterMs);
              return;
            }
            hlsWindowRetryCounts.delete(retryKey);
            coveredIntervals = mergeIntervalList(coveredIntervals, windowStartSec, windowEndSec);
          } else {
            let hasSiblingSameUrl = false;
            for (const [id, job] of inFlightJobs.entries()) {
              if (id !== jobId && job.kind === 'hls' && job.url === url) {
                hasSiblingSameUrl = true;
                break;
              }
            }
            if (hasSiblingSameUrl) {
              coveredIntervals = mergeIntervalList(coveredIntervals, windowStartSec, windowEndSec);
            } else {
              hlsFailedUrls.add(url);
            }
          }
        } else {
          directFailedUrls.add(url);
        }
        return;
      }
      handleTransientError(resp?.retryAfterMs);
    } catch {
      if (gen === generation) {
        handleTransientError();
      }
    } finally {
      if (gen === generation) {
        inFlightJobs.delete(jobId);
        claimedIntervals.delete(jobId);
        if (!suppressReschedule) {
          scheduleNextWork();
        } else if (
          cancelledRetryPending &&
          !disposed &&
          isActiveAndEligible() &&
          inFlightJobs.size === 0 &&
          !sttPermanentlyBlocked &&
          backoffTimer === null
        ) {
          scheduleBackoffWakeup(Math.max(1000, retryNotBeforeMs - nowFn()));
        }
      }
    }
  }

  function startMseSlice(seg: PendingMseSegment, gen: number): void {
    const jobId = `vod-mse-${++jobCounter}`;
    inFlightMseKeys.add(seg.key);
    inFlightJobs.set(jobId, { kind: 'mse-segment', url: null, mseSegment: seg });
    void runMseSegmentSlice(seg, gen, cancelEpoch, jobId);
  }

  async function runMseSegmentSlice(
    seg: PendingMseSegment,
    gen: number,
    reqEpoch: number,
    jobId: string,
  ): Promise<void> {
    const sliceStartSec = roundSec(seg.startSec + seg.sliceOffsetSec);
    const sliceEndSec = roundSec(Math.min(seg.endSec, sliceStartSec + SUBSEQUENT_WINDOW_SEC));
    let suppressReschedule = false;
    let cancelledRetryPending = false;
    try {
      const resp = await deps.processVodWindow({
        jobId,
        windowStartSec: sliceStartSec,
        windowEndSec: sliceEndSec,
        sourceLang,
        epoch: reqEpoch,
        source: {
          kind: 'mse-segment',
          mimeType: seg.mimeType,
          startSec: seg.startSec,
          endSec: seg.endSec,
          initBase64: seg.initBase64,
          segmentBase64: seg.segmentBase64,
          sliceOffsetSec: seg.sliceOffsetSec,
          segmentKey: seg.segmentKey,
        },
      });
      if (disposed || gen !== generation || !isActiveAndEligible()) {
        return;
      }
      if (resp && resp.ok) {
        resetTransientCooldownOnSuccess(true);
        coveredMseKeys.add(seg.key);
        if (hlsVerifiedUrl !== null) {
          return;
        }
        if (resp.cues && resp.cues.length > 0) {
          mergeAndEmitCues(resp.cues);
        }
        if (
          resp.nextSliceOffsetSec !== undefined &&
          resp.nextSliceOffsetSec > seg.sliceOffsetSec &&
          seg.sliceCount + 1 < MAX_MSE_SLICES_PER_SEGMENT
        ) {
          const nextKey = `${seg.segmentKey}#${resp.nextSliceOffsetSec}`;
          if (
            !coveredMseKeys.has(nextKey) &&
            !inFlightMseKeys.has(nextKey) &&
            !mseQueue.some((item) => item.key === nextKey)
          ) {
            mseQueue.unshift({
              ...seg,
              key: nextKey,
              sliceOffsetSec: resp.nextSliceOffsetSec,
              sliceCount: seg.sliceCount + 1,
            });
            mseQueueDirty = true;
          }
        }
        return;
      }

      const code = resp?.errorCode;
      if (code === 'CANCELLED') {
        enqueueMseCandidateFront(seg);
        suppressReschedule = true;
        cancelledRetryPending = true;
        return;
      }
      if (code === 'DRM_BLOCKED') {
        handleDrmBlockedFromWorker();
        return;
      }
      if (code === 'TRANSCRIBE_FAILED' && isPermanentSttStatus(resp?.httpStatus)) {
        sttPermanentlyBlocked = true;
        consecutiveErrors = 0;
        retryNotBeforeMs = 0;
        retryAfterUntilMs = 0;
        clearBackoffTimer();
        suppressReschedule = true;
        syncPageHookTap();
        return;
      }
      if (code === 'CODEC_UNSUPPORTED') {
        consecutiveMseDecodeFailures += 1;
        if (consecutiveMseDecodeFailures >= 2) {
          handleDrmBlockedFromWorker();
        }
        return;
      }
      enqueueMseCandidateFront(seg);
      handleTransientError(resp?.retryAfterMs);
    } catch {
      if (gen === generation) {
        enqueueMseCandidateFront(seg);
        handleTransientError();
      }
    } finally {
      if (gen === generation) {
        inFlightJobs.delete(jobId);
        inFlightMseKeys.delete(seg.key);
        if (!suppressReschedule) {
          scheduleNextWork();
        } else if (
          cancelledRetryPending &&
          !disposed &&
          isActiveAndEligible() &&
          inFlightJobs.size === 0 &&
          !sttPermanentlyBlocked &&
          backoffTimer === null
        ) {
          scheduleBackoffWakeup(Math.max(1000, retryNotBeforeMs - nowFn()));
        }
      }
    }
  }

  function scheduleNextWork(): void {
    if (
      disposed ||
      !isActiveAndEligible() ||
      !isFiniteNonDrmVod() ||
      inFlightJobs.size >= MAX_CONCURRENT_WINDOWS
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
    const horizonSec =
      currentPlaybackSec +
      Math.min(
        MAX_LOOKAHEAD_HORIZON_SEC,
        Math.max(15, lookaheadSec) * getPlaybackRate(),
      );
    const searchStartSec = computeSearchStartSec();

    if (
      inFlightJobs.size === 0 &&
      mseQueue.length === 0 &&
      claimedIntervals.size === 0 &&
      coveredIntervals.length === 1
    ) {
      const first = coveredIntervals[0];
      if (
        first &&
        first[0] <= searchStartSec + 0.15 &&
        first[1] >= Math.min(durationSec, horizonSec) - MIN_WINDOW_GAP_SEC
      ) {
        return;
      }
    }

    while (inFlightJobs.size < MAX_CONCURRENT_WINDOWS) {
      // Path 1: HLS manifest (.m3u8 VOD)
      const activeHlsUrl = pickActiveHlsUrl();
      if (activeHlsUrl) {
        let hasCompetingUnverifiedHls = false;
        for (const job of inFlightJobs.values()) {
          if (job.kind === 'hls' && job.url !== activeHlsUrl) {
            hasCompetingUnverifiedHls = true;
            break;
          }
        }
        if (hlsVerifiedUrl === null && hasCompetingUnverifiedHls) {
          return;
        }
        const nextWin = findNextUncoveredWindow(searchStartSec, horizonSec, durationSec);
        if (nextWin) {
          startUrlWindow('hls', activeHlsUrl, nextWin, gen);
          continue;
        }
        return;
      }

      // Path 2: Pending MSE audio segments (YouTube / DASH / fallback when HLS fails)
      if (mseQueue.length > 0 && hlsVerifiedUrl === null) {
        if (mseQueueDirty) {
          mseQueue.sort(
            (a, b) => a.startSec + a.sliceOffsetSec - (b.startSec + b.sliceOffsetSec),
          );
          mseQueueDirty = false;
        }
        let dispatchedMse = false;
        while (mseQueue.length > 0) {
          const candidate = mseQueue[0];
          if (!candidate) {
            break;
          }
          if (coveredMseKeys.has(candidate.key) || inFlightMseKeys.has(candidate.key)) {
            mseQueue.shift();
            continue;
          }
          if (candidate.endSec < currentPlaybackSec - 1) {
            mseQueue.shift();
            continue;
          }
          if (candidate.startSec + candidate.sliceOffsetSec > horizonSec + 15) {
            break;
          }
          mseQueue.shift();
          startMseSlice(candidate, gen);
          dispatchedMse = true;
          break;
        }
        if (dispatchedMse) {
          continue;
        }
        if (mseQueue.length > 0) {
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
        const nextWin = findNextUncoveredWindow(searchStartSec, horizonSec, durationSec);
        if (nextWin) {
          startUrlWindow('direct-url', mediaUrl, nextWin, gen);
          continue;
        }
      }
      return;
    }
  }

  function handleEligibilityGateChange(): void {
    if (!isActiveAndEligible()) {
      cancelInFlightJobs({ requeueMse: true });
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
      sttPermanentlyBlocked = false;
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
      coverageOriginSec = currentPlaybackSec;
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
      if (currentPlaybackSec < coverageOriginSec - 1) {
        coverageOriginSec = currentPlaybackSec;
        hasCompletedWindowSinceSeek = false;
        cancelInFlightJobs({ requeueMse: true });
      }
      scheduleNextWork();
    },

    onSeeked(targetSec: number): void {
      if (Number.isFinite(targetSec) && targetSec >= 0) {
        currentPlaybackSec = targetSec;
      }
      coverageOriginSec = currentPlaybackSec;
      hasCompletedWindowSinceSeek = false;
      consecutiveErrors = 0;
      if (nowFn() >= retryAfterUntilMs) {
        retryAfterUntilMs = 0;
        retryNotBeforeMs = 0;
      } else {
        retryNotBeforeMs = retryAfterUntilMs;
      }
      cancelInFlightJobs({ requeueMse: true });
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
      const initBytes = initBuffer.byteLength > 0 ? new Uint8Array(initBuffer) : null;
      const segmentBytes = new Uint8Array(segmentBuffer);
      const segmentKey = buildMseSegmentKey(
        startSec,
        endSec,
        initBytes,
        segmentBytes,
        getPageOriginHash(getPageUrlFn()),
      );
      if (
        coveredMseKeys.has(segmentKey) ||
        inFlightMseKeys.has(segmentKey) ||
        mseQueue.some((item) => item.key === segmentKey)
      ) {
        return;
      }
      const initBase64 = initBytes ? encodeUint8ArrayToBase64(initBytes) : '';
      const segmentBase64 = encodeUint8ArrayToBase64(segmentBytes);
      mseQueue.push({
        key: segmentKey,
        segmentKey,
        mimeType,
        startSec,
        endSec,
        initBase64,
        segmentBase64,
        sliceOffsetSec: 0,
        sliceCount: 0,
      });
      mseQueueDirty = true;
      if (mseQueue.length > MAX_MSE_QUEUE_SIZE) {
        mseQueue.sort(
          (a, b) => a.startSec + a.sliceOffsetSec - (b.startSec + b.sliceOffsetSec),
        );
        mseQueue.pop();
        mseQueueDirty = false;
      }
      scheduleNextWork();
    },

    onNavigationReset(): void {
      drmBlocked = false;
      currentPlaybackSec = 0;
      coverageOriginSec = 0;
      lastMediaSrc = '';
      resetVideoState(true);
      syncPageHookTap();
    },

    hasVodCues(): boolean {
      return vodCues.length > 0;
    },

    dispose(): void {
      disposed = true;
      resetVideoState(false, true);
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
