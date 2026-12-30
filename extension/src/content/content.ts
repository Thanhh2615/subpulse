import {
  createLookaheadScheduler,
  type ActiveCueResult,
} from '../core/lookahead-scheduler';
import {
  extractPageContextFromDocument,
  pushBilingualContext,
} from '../core/prompt-builder';
import {
  DEFAULT_SETTINGS,
  isRecord,
  shouldInvalidateTranslationCache,
} from '../shared/settings';
import {
  isEditableEventTarget,
  matchShortcutCommand,
} from '../shared/shortcuts';
import type {
  BilingualContextPair,
  ContentSettingsSnapshot,
  RuntimeMessage,
  SubPulseSettings,
  TranslateBatchResponse,
  VodProcessWindowResponse,
} from '../shared/types';
import { createHudOverlay, type HudAction, type PublicHudSettings } from './hud-overlay';
import { createMediaObserver } from './media-observer';
import { createVodAudioLookahead } from './vod-audio-lookahead';

function stripKeys(settings: SubPulseSettings): PublicHudSettings {
  const { keys: _omitted, ...pub } = settings;
  return pub;
}

function formatTimeSec(sec: number): string {
  const total = Math.max(0, Math.floor(sec));
  const mins = Math.floor(total / 60);
  const rem = total % 60;
  return `${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

function isTranslateSuccessResponse(value: unknown): value is TranslateBatchResponse {
  return (
    typeof value === 'object' &&
    value !== null &&
    'ok' in value &&
    value.ok === true &&
    'translations' in value &&
    Array.isArray(value.translations)
  );
}

function isVodProcessResponse(value: unknown): value is VodProcessWindowResponse {
  return typeof value === 'object' && value !== null && 'ok' in value && typeof value.ok === 'boolean';
}

function isSettingsSnapshot(value: unknown): value is ContentSettingsSnapshot {
  return (
    typeof value === 'object' &&
    value !== null &&
    'settings' in value &&
    'configuredAudioKey' in value
  );
}

function isRuntimeMessage(value: unknown): value is RuntimeMessage {
  return typeof value === 'object' && value !== null && 'type' in value;
}

function isExtensionContextInvalidatedError(err: unknown): boolean {
  return err instanceof Error && /Extension context invalidated/i.test(err.message);
}

class SchedulerRetryError extends Error {
  readonly retryAfterMs?: number;

  constructor(message: string, retryAfterMs?: number) {
    super(message);
    this.name = 'SchedulerRetryError';
    if (retryAfterMs !== undefined) {
      this.retryAfterMs = retryAfterMs;
    }
  }
}

const NATIVE_CC_HIDE_STYLE_ID = 'subpulse-native-cc-hide';
const NATIVE_CC_HIDE_CSS =
  '.ytp-caption-window-container { opacity: 0 !important; pointer-events: none !important; }';
const VOD_LOOKAHEAD_MAX_CONCURRENCY = 2;

(() => {
  const CONTENT_FLAG = '__subpulseContentInstalled';
  if (Reflect.get(window, CONTENT_FLAG) === true) {
    return;
  }
  Reflect.set(window, CONTENT_FLAG, true);

  let publicSettings: PublicHudSettings = stripKeys(DEFAULT_SETTINGS);
  let vodTranscribeReady = false;
  let hasSubtitles = false;
  let hasFullTimedTextCues = false;
  let hasVodLookaheadCues = false;
  let hasActiveSoftCue = false;
  let lastRenderedSoftKey = '';
  let pendingClearTimer: ReturnType<typeof setTimeout> | null = null;
  let isFrameActive = false;
  let isAdPlaying = false;
  let disposed = false;

  function canRenderScheduledCues(): boolean {
    if (hasSubtitles) {
      return publicSettings.mode !== 'audio';
    }
    return (
      hasVodLookaheadCues &&
      publicSettings.experimentalVodLookahead &&
      publicSettings.mode !== 'subtitles'
    );
  }

  function cancelPendingClear(): void {
    if (pendingClearTimer) {
      clearTimeout(pendingClearTimer);
      pendingClearTimer = null;
    }
  }
  let liveCaptionSeq = 0;
  let translateReqSeq = 0;
  let liveCaptionHistory: BilingualContextPair[] = [];

  function isExtensionContextValid(): boolean {
    if (disposed || typeof chrome === 'undefined' || !chrome.runtime) {
      return false;
    }
    if ('id' in chrome.runtime && !chrome.runtime.id) {
      return false;
    }
    return typeof chrome.runtime.sendMessage === 'function';
  }

  const hud = createHudOverlay({
    settings: publicSettings,
    onAction(action: HudAction) {
      void handleHudAction(action);
    },
  });

  function syncHudActive(): void {
    hud.setActive(isFrameActive && !isAdPlaying);
    vodLookahead.setFrameActive(isFrameActive);
    vodLookahead.setAdPlaying(isAdPlaying);
  }

  function removeNativeCaptionHideStyle(): void {
    document.getElementById(NATIVE_CC_HIDE_STYLE_ID)?.remove();
  }

  function syncNativeCaptionVisibility(): void {
    const shouldHide =
      isFrameActive &&
      publicSettings.enabled &&
      publicSettings.hudVisible &&
      publicSettings.hideNativeCaptions &&
      hasSubtitles &&
      !isAdPlaying;
    const existingStyle = document.getElementById(NATIVE_CC_HIDE_STYLE_ID);
    if (!shouldHide) {
      existingStyle?.remove();
      return;
    }
    if (existingStyle) {
      if (existingStyle.textContent !== NATIVE_CC_HIDE_CSS) {
        existingStyle.textContent = NATIVE_CC_HIDE_CSS;
      }
      return;
    }
    const styleEl = document.createElement('style');
    styleEl.id = NATIVE_CC_HIDE_STYLE_ID;
    styleEl.textContent = NATIVE_CC_HIDE_CSS;
    const mountTarget = document.head ?? document.documentElement;
    mountTarget?.appendChild(styleEl);
  }

  async function requestBatchTranslation(
    items: readonly string[],
    contextLines: readonly string[],
    contextPairs?: readonly BilingualContextPair[],
    signal?: AbortSignal,
  ): Promise<string[]> {
    const pageContext = publicSettings.autoPageContext
      ? extractPageContextFromDocument(document)
      : null;
    const requestId = signal ? `tr-${++translateReqSeq}` : undefined;
    const onAbort =
      signal && requestId
        ? () => {
            if (isExtensionContextValid()) {
              void safeSendRuntimeMessage({ type: 'TRANSLATE_CANCEL', requestId });
            }
          }
        : null;
    if (signal && onAbort) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    const msg: RuntimeMessage = {
      type: 'TRANSLATE_BATCH',
      ...(requestId ? { requestId } : {}),
      items,
      contextLines,
      contextPairs,
      sourceLang: publicSettings.sourceLang,
      targetLang: publicSettings.targetLang,
      pageContext,
    };
    let response: unknown;
    try {
      response = await safeSendRuntimeMessage(msg);
    } finally {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    }
    if (disposed || signal?.aborted) {
      return items.map(() => '');
    }
    if (isTranslateSuccessResponse(response) && response.translations) {
      return [...response.translations];
    }
    const errText =
      isRecord(response) && typeof response.error === 'string' && response.error
        ? response.error
        : '[SubPulse:Content] Background translation request failed';
    const retryAfterMs =
      isRecord(response) &&
      typeof response.retryAfterMs === 'number' &&
      Number.isFinite(response.retryAfterMs) &&
      response.retryAfterMs > 0
        ? response.retryAfterMs
        : undefined;
    throw new SchedulerRetryError(errText, retryAfterMs);
  }

  const scheduler = createLookaheadScheduler({
    lookaheadSeconds: publicSettings.lookaheadSeconds,
    contextSize: publicSettings.contextWindowSize,
    async translateBatch(items, contextLines, signal, contextPairs) {
      if (signal.aborted || !publicSettings.enabled) {
        return items.map(() => '');
      }
      return requestBatchTranslation(items, contextLines, contextPairs, signal);
    },
    onCueReady(_idx, result) {
      if (
        !isFrameActive ||
        !publicSettings.enabled ||
        !canRenderScheduledCues() ||
        isAdPlaying
      ) {
        return;
      }
      renderSoftCue(
        result.originalText,
        result.translatedText,
        result.latencyMs,
        result.isTranslated,
        result.cueIndex,
      );
    },
    onError(err) {
      if (!isFrameActive) {
        return;
      }
      const message =
        err instanceof Error ? err.message : 'Lỗi dịch phụ đề mềm từ Background.';
      hud.showNotice(message);
    },
  });

  function syncSchedulerConfig(): void {
    scheduler.updateConfig({
      lookaheadSeconds: publicSettings.lookaheadSeconds,
      contextSize: publicSettings.contextWindowSize,
      maxConcurrency: hasVodLookaheadCues
        ? VOD_LOOKAHEAD_MAX_CONCURRENCY
        : null,
    });
  }

  function setVodLookaheadCuesActive(active: boolean): void {
    if (hasVodLookaheadCues === active) {
      return;
    }
    hasVodLookaheadCues = active;
    syncSchedulerConfig();
  }

  function renderSoftCue(
    originalText: string,
    translatedText: string,
    latencyMs: number | null,
    isTranslated: boolean,
    cueIndex = -1,
  ): void {
    cancelPendingClear();
    const resolvedText = translatedText || originalText;
    const renderKey = `${cueIndex}|${originalText}|${resolvedText}|${isTranslated}`;
    if (renderKey === lastRenderedSoftKey) {
      return;
    }
    lastRenderedSoftKey = renderKey;
    hasActiveSoftCue = true;
    if (isTranslated) {
      hud.clearNotice();
    }
    hud.renderSubtitle({
      stableText: resolvedText,
      unstableText: '',
      originalText,
      telemetryMode: 'SUB',
      latencyMs,
      timeLabel: formatTimeSec(observer.getCurrentTime()),
      isFinal: isTranslated && Boolean(translatedText),
    });
  }

  function renderSchedulerSnapshot(snap: ActiveCueResult | null): void {
    if (!snap) {
      return;
    }
    renderSoftCue(
      snap.originalText,
      snap.isTranslated ? snap.translatedText : snap.originalText,
      snap.latencyMs,
      snap.isTranslated,
      snap.cueIndex,
    );
  }

  function clearHudSubtitle(): void {
    cancelPendingClear();
    lastRenderedSoftKey = '';
    hasActiveSoftCue = false;
    hud.renderSubtitle({
      stableText: '',
      unstableText: '',
      originalText: '',
      telemetryMode: hasSubtitles && publicSettings.mode !== 'audio' ? 'SUB' : 'IDLE',
      latencyMs: null,
    });
  }

  const vodLookahead = createVodAudioLookahead({
    async processVodWindow(request) {
      const resp: unknown = await safeSendRuntimeMessage({
        type: 'VOD_PROCESS_WINDOW',
        request,
      });
      return isVodProcessResponse(resp) ? resp : null;
    },
    cancelVodTab(beforeEpoch) {
      if (isExtensionContextValid()) {
        void safeSendRuntimeMessage({
          type: 'VOD_CANCEL_TAB',
          ...(beforeEpoch !== undefined ? { beforeEpoch } : {}),
        });
      }
    },
    onVodCuesUpdated(cues) {
      if (hasSubtitles) {
        return;
      }
      if (cues.length === 0) {
        if (hasVodLookaheadCues) {
          setVodLookaheadCuesActive(false);
          scheduler.setCues([]);
          clearHudSubtitle();
        }
        return;
      }
      setVodLookaheadCuesActive(true);
      lastRenderedSoftKey = '';
      const nowSec = observer.getCurrentTime();
      scheduler.mergeCues(cues, nowSec);
      if (
        isFrameActive &&
        publicSettings.enabled &&
        canRenderScheduledCues() &&
        !isAdPlaying
      ) {
        renderSchedulerSnapshot(scheduler.updatePlaybackTime(nowSec));
      }
    },
  });

  function applyPublicSettingsUpdate(
    next: PublicHudSettings,
    nextVodReady?: boolean,
  ): void {
    const prev = publicSettings;
    publicSettings = next;
    if (typeof nextVodReady === 'boolean') {
      vodTranscribeReady = nextVodReady;
    }
    hud.updateSettings(publicSettings);
    if (prev.enabled && !publicSettings.enabled) {
      clearHudSubtitle();
    }
    const disableVodLookahead =
      prev.experimentalVodLookahead &&
      !publicSettings.experimentalVodLookahead &&
      !hasSubtitles;
    if (disableVodLookahead) {
      hasVodLookaheadCues = false;
    }
    syncSchedulerConfig();
    if (shouldInvalidateTranslationCache(prev, publicSettings)) {
      scheduler.clearTranslations();
    }
    if (disableVodLookahead) {
      scheduler.setCues([]);
      clearHudSubtitle();
    }
    vodLookahead.updateSettings(publicSettings, vodTranscribeReady);
    syncNativeCaptionVisibility();
  }

  async function patchPublicSettings(
    patch: Partial<PublicHudSettings>,
  ): Promise<void> {
    applyPublicSettingsUpdate({ ...publicSettings, ...patch });
    const msg: RuntimeMessage = {
      type: 'UPDATE_SETTINGS',
      patch,
    };
    await safeSendRuntimeMessage(msg);
  }

  async function handleHudAction(action: HudAction): Promise<void> {
    switch (action.type) {
      case 'toggle-enabled':
        await patchPublicSettings({ enabled: !publicSettings.enabled });
        if (!publicSettings.enabled) {
          clearHudSubtitle();
        }
        break;
      case 'toggle-bilingual':
        await patchPublicSettings({ bilingual: !publicSettings.bilingual });
        break;
      case 'toggle-lock':
        await patchPublicSettings({ hudLocked: !publicSettings.hudLocked });
        break;
      case 'toggle-hidden':
        await patchPublicSettings({ hudVisible: !publicSettings.hudVisible });
        break;
      case 'font-delta': {
        const nextSize = Math.min(42, Math.max(14, publicSettings.fontSizePx + action.delta));
        await patchPublicSettings({ fontSizePx: nextSize });
        break;
      }
      case 'cycle-backdrop':
        await patchPublicSettings({ hudBackdrop: action.next });
        break;
      case 'set-pos':
        await patchPublicSettings({
          hudPosXPercent: action.xPercent,
          hudPosYPercent: action.yPercent,
        });
        break;
      case 'open-options':
        await safeSendRuntimeMessage({ type: 'OPEN_OPTIONS' });
        break;
    }
  }

  const observer = createMediaObserver({
    onStateChange(report) {
      hasSubtitles = report.hasSubtitles;
      if (hasSubtitles) {
        setVodLookaheadCuesActive(false);
      }
      vodLookahead.onSoftSubtitlesChanged(hasSubtitles);
      syncNativeCaptionVisibility();
      const pageContext = publicSettings.autoPageContext
        ? extractPageContextFromDocument(document)
        : null;
      const msg: RuntimeMessage = {
        type: 'FRAME_REPORT',
        report,
        pageContext,
      };
      void safeSendRuntimeMessage(msg);
    },
    onCuesDiscovered(cues) {
      hasFullTimedTextCues = cues.length > 0;
      hasSubtitles = cues.length > 0;
      if (hasSubtitles) {
        setVodLookaheadCuesActive(false);
      }
      vodLookahead.onSoftSubtitlesChanged(hasSubtitles);
      syncNativeCaptionVisibility();
      lastRenderedSoftKey = '';
      const nowSec = observer.getCurrentTime();
      scheduler.setCues(cues, nowSec);
      if (
        isFrameActive &&
        publicSettings.enabled &&
        canRenderScheduledCues() &&
        !isAdPlaying
      ) {
        renderSchedulerSnapshot(scheduler.updatePlaybackTime(nowSec));
      }
    },
    onLiveCaptionText(text) {
      if (
        hasFullTimedTextCues ||
        !publicSettings.enabled ||
        publicSettings.mode === 'audio' ||
        isAdPlaying
      ) {
        return;
      }
      hasSubtitles = true;
      if (!isFrameActive) {
        isFrameActive = true;
        syncHudActive();
      }
      syncNativeCaptionVisibility();
      const seq = ++liveCaptionSeq;
      const t0 = performance.now();
      const contextLines = liveCaptionHistory.map((p) => p.original);
      void requestBatchTranslation([text], contextLines, liveCaptionHistory)
        .then((results) => {
          if (
            seq !== liveCaptionSeq ||
            hasFullTimedTextCues ||
            !publicSettings.enabled ||
            publicSettings.mode === 'audio' ||
            isAdPlaying
          ) {
            return;
          }
          const translated = (results[0] ?? text).trim() || text;
          const elapsed = Math.max(0, Math.round(performance.now() - t0));
          liveCaptionHistory = pushBilingualContext(
            liveCaptionHistory,
            { original: text, translated },
            publicSettings.contextWindowSize,
          );
          renderSoftCue(text, translated, elapsed, true);
        })
        .catch((err: unknown) => {
          if (seq === liveCaptionSeq && isFrameActive && !isAdPlaying) {
            hud.showNotice(
              err instanceof Error ? err.message : 'Lỗi dịch phụ đề DOM.',
            );
          }
        });
    },
    onNavigationReset() {
      hasFullTimedTextCues = false;
      hasSubtitles = false;
      setVodLookaheadCuesActive(false);
      isAdPlaying = false;
      liveCaptionSeq += 1;
      liveCaptionHistory = [];
      vodLookahead.onNavigationReset();
      scheduler.setCues([]);
      hud.clearNotice();
      clearHudSubtitle();
      syncHudActive();
      syncNativeCaptionVisibility();
    },
    onPrimaryMediaChange(media) {
      vodLookahead.attachMedia(media);
    },
    onPageHookVodMessage(data) {
      vodLookahead.handlePageHookMessage(data);
    },
    onTimeUpdate(sec) {
      vodLookahead.onTimeUpdate(sec);
      if (
        !isFrameActive ||
        !publicSettings.enabled ||
        !canRenderScheduledCues() ||
        isAdPlaying
      ) {
        return;
      }
      const snap = scheduler.updatePlaybackTime(sec);
      if (!snap) {
        if (hasActiveSoftCue && !pendingClearTimer) {
          pendingClearTimer = setTimeout(() => {
            pendingClearTimer = null;
            clearHudSubtitle();
          }, 350);
        }
        return;
      }
      renderSchedulerSnapshot(snap);
    },
    onSeeked(sec) {
      vodLookahead.onSeeked(sec);
      if (!canRenderScheduledCues() || isAdPlaying) {
        return;
      }
      const snap = scheduler.onSeek(sec);
      if (isFrameActive && snap) {
        renderSchedulerSnapshot(snap);
      } else if (isFrameActive) {
        clearHudSubtitle();
      }
    },
    onAdStateChange(nextIsAd) {
      isAdPlaying = nextIsAd;
      syncHudActive();
      syncNativeCaptionVisibility();
      if (nextIsAd) {
        clearHudSubtitle();
        return;
      }
      if (
        isFrameActive &&
        publicSettings.enabled &&
        canRenderScheduledCues()
      ) {
        renderSchedulerSnapshot(scheduler.updatePlaybackTime(observer.getCurrentTime()));
      }
    },
    onFullscreenChange(fsElement) {
      hud.mountForFullscreen(fsElement);
    },
  });

  const handleRuntimeMessage = (rawMessage: unknown): boolean => {
    if (disposed || !isRuntimeMessage(rawMessage)) {
      return false;
    }
    switch (rawMessage.type) {
      case 'HUD_SET_ACTIVE':
        isFrameActive = rawMessage.active;
        syncHudActive();
        syncNativeCaptionVisibility();
        if (rawMessage.reason) {
          hud.showNotice(rawMessage.reason);
        }
        break;
      case 'HUD_REVEAL':
        hud.reveal(rawMessage.toastText);
        break;
      case 'REQUEST_FRAME_REPORT': {
        const pageContext = publicSettings.autoPageContext
          ? extractPageContextFromDocument(document)
          : null;
        void safeSendRuntimeMessage({
          type: 'FRAME_REPORT',
          report: observer.getReport(),
          pageContext,
        });
        break;
      }
      case 'HUD_SUBTITLE_EVENT':
        if (!isFrameActive || !publicSettings.enabled || isAdPlaying) {
          break;
        }
        if (
          (hasSubtitles &&
            (publicSettings.mode === 'subtitles' ||
              (publicSettings.mode === 'auto' && hasActiveSoftCue))) ||
          (hasVodLookaheadCues && hasActiveSoftCue && canRenderScheduledCues())
        ) {
          break;
        }
        hud.renderSubtitle({
          ...rawMessage.payload,
          timeLabel:
            rawMessage.payload.timeLabel ?? formatTimeSec(observer.getCurrentTime()),
        });
        break;
      case 'HUD_SETTINGS_UPDATE': {
        const snapshot: ContentSettingsSnapshot = rawMessage.snapshot;
        applyPublicSettingsUpdate(snapshot.settings, snapshot.vodTranscribeReady);
        break;
      }
      case 'TRANSLATION_CACHE_CLEARED':
        liveCaptionHistory = [];
        lastRenderedSoftKey = '';
        scheduler.clearTranslations();
        break;
      case 'HUD_COMMAND':
        if (rawMessage.command === 'toggle-translation') {
          void handleHudAction({ type: 'toggle-enabled' });
        } else if (rawMessage.command === 'toggle-bilingual') {
          void handleHudAction({ type: 'toggle-bilingual' });
        } else if (rawMessage.command === 'toggle-hud') {
          void handleHudAction({ type: 'toggle-hidden' });
        } else if (rawMessage.command === 'toggle-lock') {
          void handleHudAction({ type: 'toggle-lock' });
        }
        break;
      default:
        break;
    }
    return false;
  };

  function handleShortcutKeyDown(ev: KeyboardEvent): void {
    if (disposed || ev.repeat || ev.isComposing || isEditableEventTarget(ev.target)) {
      return;
    }
    const command = matchShortcutCommand(ev, publicSettings.shortcuts);
    if (!command) {
      return;
    }
    ev.preventDefault();
    ev.stopPropagation();
    void safeSendRuntimeMessage({ type: 'SHORTCUT_TRIGGERED', command });
  }

  function handleVisibilityChange(): void {
    if (disposed) {
      return;
    }
    vodLookahead.onVisibilityChange();
  }

  function handleBeforeUnload(): void {
    if (isExtensionContextValid()) {
      void safeSendRuntimeMessage({ type: 'FRAME_REMOVED' });
    }
    teardownContentScript();
  }

  function teardownContentScript(): void {
    if (disposed) {
      return;
    }
    disposed = true;
    window.removeEventListener('keydown', handleShortcutKeyDown, true);
    window.removeEventListener('beforeunload', handleBeforeUnload);
    document.removeEventListener('visibilitychange', handleVisibilityChange);
    try {
      chrome.runtime?.onMessage?.removeListener?.(handleRuntimeMessage);
    } catch {
      // Ignore invalidated runtime when removing listener
    }
    Reflect.deleteProperty(window, CONTENT_FLAG);
    removeNativeCaptionHideStyle();
    cancelPendingClear();
    vodLookahead.dispose();
    scheduler.dispose();
    observer.dispose();
    hud.dispose();
  }

  function safeSendRuntimeMessage(msg: RuntimeMessage): Promise<unknown> {
    if (!isExtensionContextValid()) {
      teardownContentScript();
      return Promise.resolve(null);
    }
    try {
      return Promise.resolve(chrome.runtime.sendMessage(msg)).catch(
        (err: unknown) => {
          if (
            isExtensionContextInvalidatedError(err) ||
            !isExtensionContextValid()
          ) {
            teardownContentScript();
          }
          return null;
        },
      );
    } catch (err: unknown) {
      if (
        isExtensionContextInvalidatedError(err) ||
        !isExtensionContextValid()
      ) {
        teardownContentScript();
      }
      return Promise.resolve(null);
    }
  }

  if (isExtensionContextValid()) {
    try {
      chrome.runtime.onMessage.addListener(handleRuntimeMessage);
    } catch {
      teardownContentScript();
      return;
    }
  }

  observer.start();
  window.postMessage(
    { source: 'subpulse-content', type: 'REPLAY_SUBTITLES' },
    '*',
  );

  void safeSendRuntimeMessage({ type: 'GET_SETTINGS_SNAPSHOT' }).then(
    (resp: unknown) => {
      if (!disposed && isSettingsSnapshot(resp)) {
        applyPublicSettingsUpdate(resp.settings, resp.vodTranscribeReady);
      }
    },
  );

  window.addEventListener('keydown', handleShortcutKeyDown, true);
  window.addEventListener('beforeunload', handleBeforeUnload);
  document.addEventListener('visibilitychange', handleVisibilityChange);
})();
