import {
  looksLikeFragmentedAsr,
  mergeAsrCueFragments,
  normalizeAndSortCues,
  parseSubtitles,
  type SubtitleFormat,
} from '../core/subtitle-parser';
import type { FramePresenceReport, SubtitleCue } from '../shared/types';

export interface MediaObserverCallbacks {
  readonly onStateChange: (report: FramePresenceReport) => void;
  readonly onCuesDiscovered: (cues: readonly SubtitleCue[]) => void;
  readonly onTimeUpdate: (currentTimeSec: number) => void;
  readonly onSeeked: (currentTimeSec: number) => void;
  readonly onFullscreenChange?: (fullscreenElement: Element | null) => void;
  readonly onLiveCaptionText?: (text: string) => void;
  readonly onNavigationReset?: () => void;
  readonly onAdStateChange?: (isAdPlaying: boolean) => void;
  readonly onPrimaryMediaChange?: (media: HTMLMediaElement | null) => void;
  readonly onPageHookVodMessage?: (data: Record<string, unknown>) => void;
}

const CAPTION_DOM_SELECTORS: readonly string[] = [
  '.ytp-caption-window-container .ytp-caption-segment',
  '.player-timedtext-text-container',
  '.bpx-player-subtitle-panel-text',
  '.vjs-text-track-cue',
  '.jw-text-track-cue',
  '.plyr__captions',
  '.art-subtitle',
  '.dplayer-subtitle',
  '.shaka-text-container',
  '.vp-captions',
];

export interface MediaObserver {
  start(): void;
  getCurrentTime(): number;
  getReport(): FramePresenceReport;
  dispose(): void;
}

interface TimedTextTrackMeta {
  readonly videoId: string;
  readonly lang: string;
  readonly tlang: string;
  readonly kind: string;
  readonly vssId: string;
  readonly name: string;
  readonly trackKey: string;
}

function isYouTubeTimedTextHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === 'youtube.com' ||
    lower.endsWith('.youtube.com') ||
    lower === 'googlevideo.com' ||
    lower.endsWith('.googlevideo.com')
  );
}

function parseTimedTextTrackMeta(rawUrl: string): TimedTextTrackMeta | null {
  try {
    const parsedUrl = new URL(rawUrl, 'https://localhost');
    if (!parsedUrl.pathname.includes('timedtext')) {
      return null;
    }
    const videoId = parsedUrl.searchParams.get('v') ?? '';
    const lang = parsedUrl.searchParams.get('lang') ?? '';
    const tlang = parsedUrl.searchParams.get('tlang') ?? '';
    const kind = parsedUrl.searchParams.get('kind') ?? '';
    const vssId = parsedUrl.searchParams.get('vssId') ?? '';
    const name = parsedUrl.searchParams.get('name') ?? '';
    if (!isYouTubeTimedTextHost(parsedUrl.hostname) && !videoId && !lang) {
      return null;
    }
    return {
      videoId,
      lang,
      tlang,
      kind,
      vssId,
      name,
      trackKey: `${videoId}|${lang}|${tlang}|${kind}|${vssId}|${name}`,
    };
  } catch {
    return null;
  }
}

function hasSignificantOverlap(
  existing: readonly SubtitleCue[],
  incoming: readonly SubtitleCue[],
): boolean {
  if (existing.length < 3 || incoming.length < 3) {
    return false;
  }
  const existingStart = existing[0]?.startSec ?? 0;
  const existingEnd = existing[existing.length - 1]?.endSec ?? 0;
  const span = existingEnd - existingStart;
  if (span <= 0) {
    return false;
  }
  const incomingStart = incoming[0]?.startSec ?? 0;
  const incomingEnd = incoming[incoming.length - 1]?.endSec ?? 0;
  const overlap = Math.min(existingEnd, incomingEnd) - Math.max(existingStart, incomingStart);
  return overlap / span > 0.5;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function inferFormatHint(
  url: string,
  contentType: string,
): SubtitleFormat | 'm3u8' | undefined {
  const combined = `${url} ${contentType}`.toLowerCase();
  if (combined.includes('.m3u8') || combined.includes('mpegurl')) {
    return 'm3u8';
  }
  if (combined.includes('json3')) {
    return 'json3';
  }
  if (combined.includes('.vtt') || combined.includes('text/vtt')) {
    return 'vtt';
  }
  if (combined.includes('.srt') || combined.includes('x-subrip')) {
    return 'srt';
  }
  if (combined.includes('.ttml') || combined.includes('.dfxp') || combined.includes('ttml')) {
    return 'ttml';
  }
  return undefined;
}

function shouldMergeAsrCues(
  cues: readonly SubtitleCue[],
  ytMeta: TimedTextTrackMeta | null,
  formatHint: SubtitleFormat | 'm3u8' | undefined,
): boolean {
  return (
    ytMeta?.kind === 'asr' ||
    (formatHint === 'json3' && looksLikeFragmentedAsr(cues))
  );
}

function isYouTubeAdPlaying(): boolean {
  return document.querySelector('.html5-video-player.ad-showing, .ad-interrupting') !== null;
}

function stripTrackCueHtml(text: string): string {
  return text.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}

function collectMediaElements(): HTMLMediaElement[] {
  const results: HTMLMediaElement[] = [];
  const visitRoot = (root: Document | ShadowRoot): void => {
    const found = root.querySelectorAll('video, audio');
    found.forEach((el) => {
      if (el instanceof HTMLMediaElement) {
        results.push(el);
      }
    });
    const all = root.querySelectorAll('*');
    all.forEach((el) => {
      if (el.shadowRoot) {
        visitRoot(el.shadowRoot);
      }
    });
  };
  visitRoot(document);
  return results;
}

function scoreMediaElement(el: HTMLMediaElement): number {
  const rect = el.getBoundingClientRect();
  const area = Math.max(0, rect.width) * Math.max(0, rect.height);
  const playingBoost = !el.paused && !el.ended ? 2_000_000 : 0;
  const videoBoost = el.tagName === 'VIDEO' ? 500_000 : 0;
  const fsBoost =
    document.fullscreenElement &&
    (document.fullscreenElement === el || document.fullscreenElement.contains(el))
      ? 5_000_000
      : 0;
  return fsBoost + playingBoost + videoBoost + area;
}

function extractVisibleDomCaption(): string {
  for (const selector of CAPTION_DOM_SELECTORS) {
    const nodes = document.querySelectorAll(selector);
    if (nodes.length === 0) {
      continue;
    }
    const parts: string[] = [];
    nodes.forEach((el) => {
      if (el.closest('#subpulse-hud-root')) {
        return;
      }
      const txt = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
      if (txt) {
        parts.push(txt);
      }
    });
    const combined = parts.join(' ').replace(/\s+/g, ' ').trim();
    if (combined) {
      return combined;
    }
  }
  return '';
}

function normalizeNavigationKey(rawHref: string): string {
  try {
    const parsed = new URL(rawHref);
    parsed.hash = '';
    if (parsed.searchParams.has('v')) {
      parsed.searchParams.delete('t');
    }
    return parsed.href;
  } catch {
    return rawHref;
  }
}

export function createMediaObserver(
  callbacks: MediaObserverCallbacks,
): MediaObserver {
  let primaryMedia: HTMLMediaElement | null = null;
  let allCues: SubtitleCue[] = [];
  let activeTrackKey: string | null = null;
  let activeTrackIsAutoTranslated = false;
  let lastNonYtUrl = '';
  let hasLiveDomCaption = false;
  let lastLiveDomCaption = '';
  let liveDomTimer: ReturnType<typeof setTimeout> | null = null;
  let lastNavKey =
    typeof window !== 'undefined' ? normalizeNavigationKey(window.location.href) : '';
  let mutationObserver: MutationObserver | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let mediaCleanup: (() => void) | null = null;
  let lastReportJson = '';
  let lastAdPlaying = false;
  let rescanQueued = false;
  let started = false;
  let disposed = false;

  function checkAdState(): void {
    if (disposed) {
      return;
    }
    const nextAdPlaying = isYouTubeAdPlaying();
    if (nextAdPlaying !== lastAdPlaying) {
      lastAdPlaying = nextAdPlaying;
      callbacks.onAdStateChange?.(nextAdPlaying);
    }
  }

  function getFullscreenElement(): Element | null {
    if (document.fullscreenElement) {
      return document.fullscreenElement;
    }
    const webkitEl = Reflect.get(document, 'webkitFullscreenElement');
    return webkitEl instanceof Element ? webkitEl : null;
  }

  function buildReport(): FramePresenceReport {
    const mediaList = collectMediaElements();
    const hasVideo = mediaList.length > 0;
    const isPlaying = primaryMedia
      ? !primaryMedia.paused && !primaryMedia.ended
      : mediaList.some((m) => !m.paused && !m.ended);
    const fsEl = getFullscreenElement();
    const isFullscreen = fsEl !== null && fsEl.tagName !== 'IFRAME';
    const hasSubtitles = allCues.length > 0 || hasLiveDomCaption;

    return {
      hasVideo,
      isPlaying,
      isFullscreen,
      hasSubtitles,
    };
  }

  function resetForNavigation(nextHref: string): void {
    const nextNavKey = normalizeNavigationKey(nextHref);
    if (nextNavKey && nextNavKey === lastNavKey) {
      return;
    }
    lastNavKey = nextNavKey;
    if (liveDomTimer) {
      clearTimeout(liveDomTimer);
      liveDomTimer = null;
    }
    const wasAdPlaying = lastAdPlaying;
    allCues = [];
    activeTrackKey = null;
    activeTrackIsAutoTranslated = false;
    lastNonYtUrl = '';
    hasLiveDomCaption = false;
    lastLiveDomCaption = '';
    lastAdPlaying = false;
    callbacks.onNavigationReset?.();
    if (wasAdPlaying) {
      callbacks.onAdStateChange?.(false);
    }
    emitStateIfChanged(true);
  }

  function scheduleLiveDomCaptionCheck(): void {
    if (disposed || allCues.length > 0) {
      return;
    }
    if (liveDomTimer) {
      clearTimeout(liveDomTimer);
    }
    liveDomTimer = setTimeout(() => {
      liveDomTimer = null;
      if (disposed || allCues.length > 0) {
        return;
      }
      const nextCaption = extractVisibleDomCaption();
      if (!nextCaption || nextCaption === lastLiveDomCaption) {
        return;
      }
      lastLiveDomCaption = nextCaption;
      if (!hasLiveDomCaption) {
        hasLiveDomCaption = true;
        emitStateIfChanged();
      }
      callbacks.onLiveCaptionText?.(nextCaption);
    }, 90);
  }

  function emitStateIfChanged(force = false): FramePresenceReport {
    const report = buildReport();
    const json = JSON.stringify(report);
    if (force || json !== lastReportJson) {
      lastReportJson = json;
      callbacks.onStateChange(report);
    }
    return report;
  }

  function replaceCues(incoming: readonly SubtitleCue[]): void {
    const normalized = normalizeAndSortCues(incoming);
    if (normalized.length === 0) {
      return;
    }
    allCues = normalized;
    if (liveDomTimer) {
      clearTimeout(liveDomTimer);
      liveDomTimer = null;
    }
    callbacks.onCuesDiscovered(allCues);
    emitStateIfChanged();
  }

  function mergeCues(incoming: readonly SubtitleCue[]): void {
    if (incoming.length === 0) {
      return;
    }
    const merged = normalizeAndSortCues([...allCues, ...incoming]);
    if (merged.length !== allCues.length) {
      allCues = merged;
      if (liveDomTimer) {
        clearTimeout(liveDomTimer);
        liveDomTimer = null;
      }
      callbacks.onCuesDiscovered(allCues);
      emitStateIfChanged();
    }
  }

  function harvestTextTracks(media: HTMLMediaElement): void {
    const tracks = media.textTracks;
    if (!tracks || tracks.length === 0) {
      return;
    }
    const subtitleTracks: TextTrack[] = [];
    for (let i = 0; i < tracks.length; i += 1) {
      const track = tracks[i];
      if (track && (track.kind === 'subtitles' || track.kind === 'captions')) {
        subtitleTracks.push(track);
      }
    }
    if (subtitleTracks.length === 0) {
      return;
    }

    const showingTrack = subtitleTracks.find((t) => t.mode === 'showing');
    const hiddenWithCues = subtitleTracks.find(
      (t) => t.mode === 'hidden' && t.cues && t.cues.length > 0,
    );
    const chosen = showingTrack ?? hiddenWithCues ?? subtitleTracks[0];
    if (!chosen) {
      return;
    }
    if (chosen.mode === 'disabled') {
      chosen.mode = 'hidden';
    }
    const cues = chosen.cues;
    if (!cues) {
      return;
    }
    const extracted: SubtitleCue[] = [];
    for (let j = 0; j < cues.length; j += 1) {
      const cue = cues[j];
      if (!cue) {
        continue;
      }
      const rawText = 'text' in cue && typeof cue.text === 'string' ? cue.text : '';
      const cleaned = stripTrackCueHtml(rawText);
      if (cleaned && cue.endTime > cue.startTime) {
        extracted.push({
          startSec: Math.round(cue.startTime * 1000) / 1000,
          endSec: Math.round(cue.endTime * 1000) / 1000,
          text: cleaned,
        });
      }
    }
    mergeCues(extracted);
  }

  function attachPrimaryMedia(next: HTMLMediaElement | null): void {
    if (next === primaryMedia) {
      if (primaryMedia) {
        harvestTextTracks(primaryMedia);
      }
      return;
    }
    mediaCleanup?.();
    mediaCleanup = null;
    primaryMedia = next;

    if (!next) {
      callbacks.onPrimaryMediaChange?.(null);
      emitStateIfChanged();
      return;
    }

    const handleTimeUpdate = () => callbacks.onTimeUpdate(next.currentTime || 0);
    const handleSeeked = () => callbacks.onSeeked(next.currentTime || 0);
    let videoFrameHandle: number | null = null;

    const stopVideoFrameLoop = (): void => {
      const handle = videoFrameHandle;
      videoFrameHandle = null;
      if (
        handle !== null &&
        next instanceof HTMLVideoElement &&
        typeof next.cancelVideoFrameCallback === 'function'
      ) {
        next.cancelVideoFrameCallback(handle);
      }
    };

    const scheduleVideoFrameLoop = (): void => {
      if (
        disposed ||
        primaryMedia !== next ||
        videoFrameHandle !== null ||
        next.paused ||
        next.ended ||
        !(next instanceof HTMLVideoElement) ||
        typeof next.requestVideoFrameCallback !== 'function' ||
        typeof next.cancelVideoFrameCallback !== 'function'
      ) {
        return;
      }
      videoFrameHandle = next.requestVideoFrameCallback((_now, metadata) => {
        videoFrameHandle = null;
        if (disposed || primaryMedia !== next || next.paused || next.ended) {
          return;
        }
        scheduleVideoFrameLoop();
        const mediaTime = metadata?.mediaTime;
        if (typeof mediaTime === 'number' && Number.isFinite(mediaTime)) {
          callbacks.onTimeUpdate(mediaTime);
        }
      });
    };

    const handlePlayPause = () => {
      if (next.paused || next.ended) {
        stopVideoFrameLoop();
      } else {
        scheduleVideoFrameLoop();
      }
      emitStateIfChanged();
    };
    const handleEnded = () => {
      stopVideoFrameLoop();
      emitStateIfChanged();
    };
    const handleTrackLoad = () => {
      harvestTextTracks(next);
      callbacks.onPrimaryMediaChange?.(next);
    };
    const handleDurationOrEmptied = (event: Event) => {
      if (event.type === 'emptied') {
        stopVideoFrameLoop();
      }
      callbacks.onPrimaryMediaChange?.(next);
      emitStateIfChanged();
    };

    next.addEventListener('timeupdate', handleTimeUpdate);
    next.addEventListener('seeked', handleSeeked);
    next.addEventListener('play', handlePlayPause);
    next.addEventListener('pause', handlePlayPause);
    next.addEventListener('ended', handleEnded);
    next.addEventListener('loadedmetadata', handleTrackLoad);
    next.addEventListener('durationchange', handleDurationOrEmptied);
    next.addEventListener('emptied', handleDurationOrEmptied);
    next.textTracks?.addEventListener?.('addtrack', handleTrackLoad);
    next.textTracks?.addEventListener?.('change', handleTrackLoad);

    harvestTextTracks(next);
    callbacks.onPrimaryMediaChange?.(next);
    scheduleVideoFrameLoop();

    mediaCleanup = () => {
      stopVideoFrameLoop();
      next.removeEventListener('timeupdate', handleTimeUpdate);
      next.removeEventListener('seeked', handleSeeked);
      next.removeEventListener('play', handlePlayPause);
      next.removeEventListener('pause', handlePlayPause);
      next.removeEventListener('ended', handleEnded);
      next.removeEventListener('loadedmetadata', handleTrackLoad);
      next.removeEventListener('durationchange', handleDurationOrEmptied);
      next.removeEventListener('emptied', handleDurationOrEmptied);
      next.textTracks?.removeEventListener?.('addtrack', handleTrackLoad);
      next.textTracks?.removeEventListener?.('change', handleTrackLoad);
    };

    emitStateIfChanged();
  }

  function rescanMedia(): void {
    if (disposed) {
      return;
    }
    if (
      typeof window !== 'undefined' &&
      normalizeNavigationKey(window.location.href) !== lastNavKey
    ) {
      resetForNavigation(window.location.href);
    }
    checkAdState();
    const candidates = collectMediaElements();
    if (candidates.length === 0) {
      attachPrimaryMedia(null);
      return;
    }
    candidates.sort((a, b) => scoreMediaElement(b) - scoreMediaElement(a));
    attachPrimaryMedia(candidates[0] ?? null);
    emitStateIfChanged();
    scheduleLiveDomCaptionCheck();
  }

  const handleWindowMessage = (event: MessageEvent): void => {
    if (event.source !== window || !isRecord(event.data)) {
      return;
    }
    if (event.data.source !== 'subpulse-page-hook') {
      return;
    }
    if (event.data.type === 'VIDEO_NAVIGATION') {
      const nextUrl =
        typeof event.data.url === 'string' && event.data.url
          ? event.data.url
          : window.location.href;
      resetForNavigation(nextUrl);
      return;
    }
    if (
      event.data.type === 'VOD_MSE_AUDIO_SEGMENT' ||
      event.data.type === 'VOD_HLS_MANIFEST' ||
      event.data.type === 'VOD_LOOKAHEAD_BLOCKED'
    ) {
      callbacks.onPageHookVodMessage?.(event.data);
      return;
    }
    if (event.data.type !== 'SUBTITLE_PAYLOAD') {
      return;
    }
    const body = typeof event.data.body === 'string' ? event.data.body : '';
    const url = typeof event.data.url === 'string' ? event.data.url : '';
    const contentType =
      typeof event.data.contentType === 'string' ? event.data.contentType : '';
    if (!body) {
      return;
    }
    const formatHint = inferFormatHint(url, contentType);
    if (formatHint === 'm3u8') {
      return;
    }
    const parsed = parseSubtitles(body, formatHint);
    if (parsed.length === 0) {
      return;
    }

    const ytMeta = parseTimedTextTrackMeta(url);
    if (ytMeta) {
      if (ytMeta.tlang && allCues.length > 0 && !activeTrackIsAutoTranslated) {
        return;
      }
      if (activeTrackKey !== null && ytMeta.trackKey === activeTrackKey && allCues.length > 0) {
        return;
      }
      const finalCues = shouldMergeAsrCues(parsed, ytMeta, formatHint)
        ? mergeAsrCueFragments(parsed)
        : parsed;
      if (
        !ytMeta.tlang &&
        (activeTrackIsAutoTranslated ||
          (activeTrackKey !== null && activeTrackKey !== ytMeta.trackKey))
      ) {
        activeTrackKey = ytMeta.trackKey;
        activeTrackIsAutoTranslated = false;
        replaceCues(finalCues);
        return;
      }
      activeTrackKey = ytMeta.trackKey;
      activeTrackIsAutoTranslated = Boolean(ytMeta.tlang);
      mergeCues(finalCues);
      return;
    }

    const finalCues = shouldMergeAsrCues(parsed, null, formatHint)
      ? mergeAsrCueFragments(parsed)
      : parsed;
    if (lastNonYtUrl && lastNonYtUrl !== url && hasSignificantOverlap(allCues, finalCues)) {
      lastNonYtUrl = url;
      replaceCues(finalCues);
      return;
    }
    lastNonYtUrl = url;
    mergeCues(finalCues);
  };

  const handleFullscreenEvent = (): void => {
    const fsEl = getFullscreenElement();
    callbacks.onFullscreenChange?.(fsEl);
    rescanMedia();
    emitStateIfChanged(true);
  };

  return {
    start(): void {
      if (started) {
        return;
      }
      started = true;
      disposed = false;
      rescanQueued = false;
      lastAdPlaying = false;
      window.addEventListener('message', handleWindowMessage);
      document.addEventListener('fullscreenchange', handleFullscreenEvent);
      document.addEventListener('webkitfullscreenchange', handleFullscreenEvent);

      mutationObserver = new MutationObserver(() => {
        checkAdState();
        if (!rescanQueued && !disposed) {
          rescanQueued = true;
          queueMicrotask(() => {
            rescanQueued = false;
            rescanMedia();
          });
        }
        scheduleLiveDomCaptionCheck();
      });
      if (document.documentElement) {
        mutationObserver.observe(document.documentElement, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['class'],
        });
      }

      pollTimer = setInterval(rescanMedia, 1500);
      rescanMedia();
      emitStateIfChanged(true);
    },

    getCurrentTime(): number {
      return primaryMedia?.currentTime ?? 0;
    },

    getReport(): FramePresenceReport {
      return buildReport();
    },

    dispose(): void {
      started = false;
      disposed = true;
      rescanQueued = false;
      lastAdPlaying = false;
      allCues = [];
      activeTrackKey = null;
      activeTrackIsAutoTranslated = false;
      lastNonYtUrl = '';
      hasLiveDomCaption = false;
      lastLiveDomCaption = '';
      lastReportJson = '';
      window.removeEventListener('message', handleWindowMessage);
      document.removeEventListener('fullscreenchange', handleFullscreenEvent);
      document.removeEventListener('webkitfullscreenchange', handleFullscreenEvent);
      mutationObserver?.disconnect();
      mutationObserver = null;
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (liveDomTimer) {
        clearTimeout(liveDomTimer);
        liveDomTimer = null;
      }
      mediaCleanup?.();
      mediaCleanup = null;
      primaryMedia = null;
    },
  };
}
