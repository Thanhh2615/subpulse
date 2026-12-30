import { createFrameArbiter } from '../core/frame-arbiter';
import { sanitizePageContext } from '../core/prompt-builder';
import { TranslatorHttpError } from '../providers/text-translator';
import type { ShortcutCommandName } from '../shared/shortcuts';
import {
  DEFAULT_SETTINGS,
  hasConfiguredAudioKey,
  sanitizeSettings,
  toContentSettingsSnapshot,
} from '../shared/settings';
import type {
  BilingualContextPair,
  FramePresenceReport,
  HudSubtitlePayload,
  HudTelemetryMode,
  OffscreenCaptureState,
  PageContextInfo,
  RuntimeMessage,
  SetHudVisibilityResponse,
  SubPulseSettings,
  TabStatusResponse,
  TranslateBatchResponse,
  VodContentWindowRequest,
  VodProcessWindowRequest,
  VodProcessWindowResponse,
} from '../shared/types';
import {
  buildPrevContextSignature,
  buildTranslationCacheKey,
  type TranslationCache,
  type TranslationCacheEntry,
} from './translation-cache';
import { normalizeVideoNavigationKey } from '../shared/navigation-key';
import type { VodCancelScope } from '../offscreen/vod-offscreen-runner';
import type { VodHeaderRuleService } from './vod-header-rules';

export interface StartOffscreenResult {
  readonly ok: boolean;
  readonly code?: 'AUTH_REQUIRED' | 'CONNECTION_ERROR' | 'CAPTURE_ERROR';
  readonly error?: string;
}

export interface BackgroundDeps {
  readonly loadSettings: () => Promise<SubPulseSettings>;
  readonly saveSettings: (
    patch: Partial<SubPulseSettings>,
  ) => Promise<SubPulseSettings>;
  readonly sendToFrame: (
    tabId: number,
    frameId: number,
    message: RuntimeMessage,
  ) => Promise<void>;
  readonly sendToTabAll: (
    tabId: number,
    message: RuntimeMessage,
  ) => Promise<void>;
  readonly ensureTabInjected?: (
    tabId: number,
  ) => Promise<{ readonly ok: boolean; readonly error?: string }>;
  readonly getMediaStreamId: (tabId: number) => Promise<string>;
  readonly getTabPageContext?: (tabId: number) => Promise<PageContextInfo | null>;
  readonly ensureOffscreenDocument: () => Promise<void>;
  readonly getOffscreenState?: () => Promise<OffscreenCaptureState | null>;
  readonly startOffscreenCapture: (
    streamId: string,
    tabId: number,
    settings: SubPulseSettings,
    pageContext?: PageContextInfo | null,
  ) => Promise<StartOffscreenResult>;
  readonly stopOffscreenCapture: () => Promise<void>;
  readonly updateOffscreenSettings: (
    settings: SubPulseSettings,
    pageContext?: PageContextInfo | null,
  ) => Promise<StartOffscreenResult | void>;
  readonly setBadge: (tabId: number, text: string) => Promise<void>;
  readonly translateBatch: (
    items: readonly string[],
    contextLines: readonly string[],
    sourceLang: string,
    targetLang: string,
    settings: SubPulseSettings,
    contextPairs?: readonly BilingualContextPair[],
    pageContext?: PageContextInfo | null,
    signal?: AbortSignal,
  ) => Promise<readonly string[]>;
  readonly vodHeaderRules?: VodHeaderRuleService;
  readonly isTabActive?: (tabId: number) => Promise<boolean>;
  readonly processOffscreenVodWindow?: (
    request: VodProcessWindowRequest,
    settings: SubPulseSettings,
  ) => Promise<VodProcessWindowResponse>;
  readonly cancelOffscreenVodTab?: (
    tabId: number,
    scope?: VodCancelScope,
  ) => Promise<void>;
  readonly translationCache?: TranslationCache;
}

interface TabState {
  telemetryMode: HudTelemetryMode;
  latencyMs: number | null;
  hasSubtitles: boolean;
  hasVideo: boolean;
  lastError: string | null;
  pageContext: PageContextInfo | null;
}

export interface BackgroundController {
  handleFrameReport(
    tabId: number,
    frameId: number,
    report: FramePresenceReport,
    framePageContext?: PageContextInfo | null,
    tabPageContext?: PageContextInfo | null,
  ): Promise<void>;
  handleFrameRemoved(tabId: number, frameId: number): Promise<void>;
  handleTabRemoved(tabId: number): Promise<void>;
  handleTabNavigated(tabId: number, url?: string): Promise<void>;
  handleTabLoadComplete(tabId: number, url?: string): Promise<void>;
  handleTabUrlChanged(tabId: number, url?: string): Promise<void>;
  handleTranslateBatch(
    msg: Extract<RuntimeMessage, { readonly type: 'TRANSLATE_BATCH' }>,
    senderTabId?: number,
    tabPageContext?: PageContextInfo | null,
    senderFrameId?: number,
  ): Promise<TranslateBatchResponse>;
  handleTranslateCancel(requestId: string, senderTabId?: number, senderFrameId?: number): void;
  handleVodProcessWindow(
    tabId: number,
    frameId: number,
    request: VodContentWindowRequest,
    senderTabActive?: boolean,
    senderTabUrl?: string,
  ): Promise<VodProcessWindowResponse>;
  handleVodCancelTab(
    tabId: number,
    frameId?: number,
    beforeEpoch?: number,
  ): Promise<void>;
  handleStartCapture(tabId: number): Promise<TabStatusResponse>;
  handleStopCapture(tabId?: number): Promise<TabStatusResponse>;
  handleOffscreenEvent(tabId: number, payload: HudSubtitlePayload): Promise<void>;
  handleOffscreenError(
    tabId: number,
    code: 'AUTH_REQUIRED' | 'CONNECTION_ERROR' | 'CAPTURE_ERROR',
    message: string,
  ): Promise<void>;
  handleUpdateSettings(
    patch: Partial<Omit<SubPulseSettings, 'keys'>>,
    senderTabId?: number,
  ): Promise<SubPulseSettings>;
  handleExternalSettingsUpdate(next: SubPulseSettings): Promise<void>;
  handleCommand(tabId: number, command: ShortcutCommandName): Promise<void>;
  handleSetHudVisibility(
    tabId: number,
    visible: boolean,
    reveal?: boolean,
  ): Promise<SetHudVisibilityResponse>;
  handleClearTranslationCache(): Promise<{ readonly ok: boolean }>;
  hasReportedFrames(tabId: number): boolean;
  getTabStatus(tabId: number): TabStatusResponse;
  getTabStatusAsync(tabId: number): Promise<TabStatusResponse>;
}

function isInjectableWebUrl(url?: string): boolean {
  return Boolean(url && (url.startsWith('http://') || url.startsWith('https://')));
}

const MAX_MSE_INIT_BYTES = 262_144;
const MAX_MSE_SEGMENT_BYTES = 4_194_304;

function estimateBase64ByteLength(raw: string): number {
  const cleaned = raw.trim();
  if (!cleaned) {
    return 0;
  }
  const pad = cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((cleaned.length * 3) / 4) - pad);
}

const normalizeVodNavKey = normalizeVideoNavigationKey;

function isVadSegmentProvider(provider: SubPulseSettings['audioProvider']): boolean {
  return (
    provider === 'gemini-audio-vad' ||
    provider === 'groq-whisper' ||
    provider === 'openai-whisper'
  );
}

function hasAudioPipelineRelevantChange(
  prev: SubPulseSettings | null,
  next: SubPulseSettings,
  prevCtx: PageContextInfo | null,
  nextCtx: PageContextInfo | null,
): boolean {
  if (!prev) {
    return true;
  }
  const usesVadSegments = isVadSegmentProvider(next.audioProvider);
  const usesVadPause =
    usesVadSegments ||
    next.audioProvider === 'gemini-live' ||
    next.audioProvider === 'deepgram-live' ||
    next.audioProvider === 'local-companion';
  const usesVadMax =
    usesVadSegments ||
    next.audioProvider === 'gemini-live' ||
    next.audioProvider === 'local-companion';
  return (
    prev.audioProvider !== next.audioProvider ||
    prev.textTranslator !== next.textTranslator ||
    prev.sourceLang !== next.sourceLang ||
    prev.targetLang !== next.targetLang ||
    prev.muteTabAudio !== next.muteTabAudio ||
    (usesVadPause && prev.vadPauseMs !== next.vadPauseMs) ||
    (usesVadMax && prev.vadMaxSegmentMs !== next.vadMaxSegmentMs) ||
    (usesVadSegments && prev.backpressureMax !== next.backpressureMax) ||
    prev.localHost !== next.localHost ||
    prev.localPort !== next.localPort ||
    prev.geminiLiveModel !== next.geminiLiveModel ||
    prev.geminiFlashModel !== next.geminiFlashModel ||
    prev.groqWhisperModel !== next.groqWhisperModel ||
    prev.openaiWhisperModel !== next.openaiWhisperModel ||
    prev.localWhisperModel !== next.localWhisperModel ||
    prev.promptPreset !== next.promptPreset ||
    prev.customSystemPrompt !== next.customSystemPrompt ||
    prev.glossaryText !== next.glossaryText ||
    prev.autoPageContext !== next.autoPageContext ||
    prev.contextWindowSize !== next.contextWindowSize ||
    JSON.stringify(prev.keys) !== JSON.stringify(next.keys) ||
    JSON.stringify(prevCtx ?? null) !== JSON.stringify(nextCtx ?? null)
  );
}

function resolveTranslatorMeta(settings: SubPulseSettings): {
  readonly provider: string;
  readonly model: string;
} {
  switch (settings.textTranslator) {
    case 'gemini-flash':
      return {
        provider: 'gemini-flash',
        model: settings.geminiFlashModel || DEFAULT_SETTINGS.geminiFlashModel,
      };
    case 'openai-compatible':
      return {
        provider: 'openai-compatible',
        model: settings.keys.openaiCompatibleModel || 'llama-3.1-8b-instant',
      };
    case 'google-free':
      return {
        provider: 'google-free',
        model: 'google-free',
      };
  }
}

/**
 * Rebuild the bilingual context for a batch whose cached items were removed from the LLM call:
 * leading/interior cache hits are appended as reference-only pairs so pronouns stay consistent.
 */
function buildMissedBatchContext(
  items: readonly string[],
  resolved: readonly string[],
  missedIndices: readonly number[],
  baseLines: readonly string[],
  basePairs: readonly BilingualContextPair[] | undefined,
  windowSize: number,
): { readonly lines: readonly string[]; readonly pairs: readonly BilingualContextPair[] } {
  if (windowSize <= 0) {
    return { lines: [], pairs: [] };
  }
  const firstMiss = missedIndices[0] ?? 0;
  const missedSet = new Set(missedIndices);
  const lines = [...baseLines];
  const pairs: BilingualContextPair[] = [...(basePairs ?? [])];
  for (let i = 0; i < items.length; i += 1) {
    const translated = resolved[i];
    if (missedSet.has(i) || !translated) {
      continue;
    }
    const original = items[i] ?? '';
    if (!original) {
      continue;
    }
    const lastMiss = missedIndices[missedIndices.length - 1] ?? 0;
    if (i < firstMiss || i < lastMiss) {
      lines.push(original);
      pairs.push({ original, translated });
    }
  }
  return { lines: lines.slice(-windowSize), pairs: pairs.slice(-windowSize) };
}

export function createBackgroundController(
  deps: BackgroundDeps,
): BackgroundController {
  const arbiter = createFrameArbiter();
  const tabStates = new Map<number, TabState>();
  let capturingTabId: number | null = null;
  let fallbackAudioFrameTabId: number | null = null;
  let lastOffscreenSettings: SubPulseSettings | null = null;
  let lastOffscreenPageContext: PageContextInfo | null = null;
  let settingsSwapGeneration = 0;
  let captureLifecycleChain: Promise<void> = Promise.resolve();
  const removedTabIds = new Set<number>();
  const activeTranslateControllers = new Map<
    string,
    { readonly tabId: number; readonly controller: AbortController }
  >();

  function abortTabTranslations(tabId: number): void {
    for (const [key, entry] of Array.from(activeTranslateControllers.entries())) {
      if (entry.tabId === tabId) {
        entry.controller.abort();
        activeTranslateControllers.delete(key);
      }
    }
  }

  interface VodInFlightJobInfo {
    readonly frameId: number;
    readonly epoch: number;
  }
  interface VodTabJobState {
    generation: number;
    lastFrameId: number;
    inFlightJobs: Map<string, VodInFlightJobInfo>;
    minValidEpochByFrame: Map<number, number>;
    lastNavKey: string;
  }
  const vodTabJobs = new Map<number, VodTabJobState>();
  const vodCancelChains = new Map<number, Promise<void>>();
  let globalVodCancelBarrier: Promise<void> | null = null;
  let lastVodSourceLang: string | null = null;

  function ensureVodTabJob(tabId: number): VodTabJobState {
    let entry = vodTabJobs.get(tabId);
    if (!entry) {
      entry = {
        generation: 0,
        lastFrameId: 0,
        inFlightJobs: new Map<string, VodInFlightJobInfo>(),
        minValidEpochByFrame: new Map<number, number>(),
        lastNavKey: '',
      };
      vodTabJobs.set(tabId, entry);
    }
    return entry;
  }

  function enqueueVodCancelChain(tabId: number, fn: () => Promise<void>): Promise<void> {
    const previous = vodCancelChains.get(tabId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(fn);
    vodCancelChains.set(tabId, next);
    void next.then(
      () => {
        if (vodCancelChains.get(tabId) === next) {
          vodCancelChains.delete(tabId);
        }
      },
      () => {
        if (vodCancelChains.get(tabId) === next) {
          vodCancelChains.delete(tabId);
        }
      },
    );
    return next;
  }

  async function cancelVodForTab(
    tabId: number,
    expectedFrameId?: number,
    beforeEpoch?: number,
  ): Promise<void> {
    const hasValidEpoch =
      typeof beforeEpoch === 'number' && Number.isFinite(beforeEpoch);
    if (hasValidEpoch) {
      const targetFrameId = expectedFrameId ?? 0;
      const entry = ensureVodTabJob(tabId);
      const prevMin = entry.minValidEpochByFrame.get(targetFrameId) ?? 0;
      entry.minValidEpochByFrame.set(targetFrameId, Math.max(prevMin, beforeEpoch));
      for (const [key, info] of Array.from(entry.inFlightJobs.entries())) {
        if (info.frameId === targetFrameId && info.epoch < beforeEpoch) {
          entry.inFlightJobs.delete(key);
        }
      }
      await enqueueVodCancelChain(tabId, async () => {
        await deps
          .cancelOffscreenVodTab?.(tabId, { frameId: targetFrameId, beforeEpoch })
          .catch(() => {});
        const latest = vodTabJobs.get(tabId);
        if (!latest || latest.inFlightJobs.size === 0) {
          await deps.vodHeaderRules?.clearRuleForTab(tabId).catch(() => {});
        }
      });
      return;
    }

    const entry = vodTabJobs.get(tabId);
    if (expectedFrameId !== undefined) {
      if (!entry) {
        return;
      }
      entry.minValidEpochByFrame.delete(expectedFrameId);
      const hasFrameInFlight = Array.from(entry.inFlightJobs.values()).some(
        (info) => info.frameId === expectedFrameId,
      );
      if (!hasFrameInFlight && (entry.inFlightJobs.size > 0 || entry.lastFrameId !== expectedFrameId)) {
        return;
      }
    }
    if (entry) {
      entry.generation += 1;
      entry.inFlightJobs.clear();
      if (expectedFrameId === undefined) {
        entry.minValidEpochByFrame.clear();
      }
    }
    await enqueueVodCancelChain(tabId, async () => {
      await deps.cancelOffscreenVodTab?.(tabId).catch(() => {});
      await deps.vodHeaderRules?.clearRuleForTab(tabId).catch(() => {});
    });
  }

  async function cancelAllVodJobs(): Promise<void> {
    const tabIds = Array.from(
      new Set<number>([...vodTabJobs.keys(), ...vodCancelChains.keys()]),
    );
    for (const tabId of tabIds) {
      const entry = vodTabJobs.get(tabId);
      if (entry) {
        entry.generation += 1;
        entry.inFlightJobs.clear();
      }
    }
    const previousBarrier = globalVodCancelBarrier;
    const barrier = (async () => {
      if (previousBarrier) {
        await previousBarrier.catch(() => {});
      }
      await Promise.all(
        tabIds.map((tabId) =>
          enqueueVodCancelChain(tabId, async () => {
            await deps.cancelOffscreenVodTab?.(tabId).catch(() => {});
          }),
        ),
      );
      await deps.vodHeaderRules?.clearAllRules().catch(() => {});
    })();
    globalVodCancelBarrier = barrier;
    void barrier.then(
      () => {
        if (globalVodCancelBarrier === barrier) {
          globalVodCancelBarrier = null;
        }
      },
      () => {
        if (globalVodCancelBarrier === barrier) {
          globalVodCancelBarrier = null;
        }
      },
    );
    return barrier;
  }

  function runSerializedCapture<T>(fn: () => Promise<T>): Promise<T> {
    const next = captureLifecycleChain.then(fn, fn);
    captureLifecycleChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async function reconcileCaptureState(): Promise<void> {
    if (capturingTabId !== null || !deps.getOffscreenState) {
      return;
    }
    const offState = await deps.getOffscreenState().catch(() => null);
    if (!offState?.capturing || offState.tabId <= 0) {
      return;
    }
    capturingTabId = offState.tabId;
    const state = ensureTabState(offState.tabId);
    if (state.telemetryMode === 'IDLE') {
      const settings = await deps.loadSettings().catch(() => null);
      state.telemetryMode =
        settings?.audioProvider === 'local-companion' ? 'LOCAL' : 'LIVE';
    }
  }

  async function emitHudMessage(tabId: number, msg: RuntimeMessage): Promise<void> {
    const targetFrame = resolveHudTargetFrameId(tabId);
    if (targetFrame !== null) {
      await deps.sendToFrame(tabId, targetFrame, msg).catch(() => {});
    } else {
      await deps.sendToTabAll(tabId, msg).catch(() => {});
    }
  }

  async function applyOffscreenSettingsUpdate(
    targetTabId: number,
    next: SubPulseSettings,
    activeCtx: PageContextInfo | null,
  ): Promise<void> {
    const state = ensureTabState(targetTabId);
    if (!hasConfiguredAudioKey(next)) {
      await stopCaptureInternal(targetTabId);
      state.telemetryMode = 'AUTH_REQUIRED';
      state.lastError =
        'Vui lòng nhập API key hoặc Companion token trong Cài đặt trước khi chuyển sang engine này.';
      await deps.setBadge(targetTabId, 'KEY').catch(() => {});
      await emitHudMessage(targetTabId, {
        type: 'HUD_SUBTITLE_EVENT',
        payload: {
          stableText: '',
          unstableText: '',
          originalText: '',
          telemetryMode: 'AUTH_REQUIRED',
          latencyMs: null,
          statusMessage: state.lastError,
        },
      });
      return;
    }

    if (
      !hasAudioPipelineRelevantChange(
        lastOffscreenSettings,
        next,
        lastOffscreenPageContext,
        activeCtx,
      )
    ) {
      return;
    }

    const prevProvider = lastOffscreenSettings?.audioProvider ?? null;
    const swapGen = ++settingsSwapGeneration;
    try {
      const result = await deps.updateOffscreenSettings(next, activeCtx);
      if (swapGen !== settingsSwapGeneration || capturingTabId !== targetTabId) {
        return;
      }
      if (result && !result.ok) {
        lastOffscreenSettings = null;
        lastOffscreenPageContext = null;
        const failureCode = result.code ?? 'CONNECTION_ERROR';
        const message =
          result.error ?? 'Không thể chuyển đổi engine âm thanh trong phiên hiện tại.';
        if (failureCode === 'AUTH_REQUIRED') {
          await stopCaptureInternal(targetTabId);
          state.telemetryMode = 'AUTH_REQUIRED';
          state.lastError = message;
          await deps.setBadge(targetTabId, 'KEY').catch(() => {});
        } else {
          state.telemetryMode = 'RECONNECTING';
          state.lastError = message;
          await deps.setBadge(targetTabId, 'ERR').catch(() => {});
        }
        await emitHudMessage(targetTabId, {
          type: 'HUD_SUBTITLE_EVENT',
          payload: {
            stableText: '',
            unstableText: '',
            originalText: '',
            telemetryMode: state.telemetryMode,
            latencyMs: null,
            statusMessage: message,
          },
        });
        return;
      }

      lastOffscreenSettings = next;
      lastOffscreenPageContext = activeCtx;
      const nextTelemetry: HudTelemetryMode =
        next.audioProvider === 'local-companion' ? 'LOCAL' : 'LIVE';
      state.telemetryMode = nextTelemetry;
      state.lastError = null;
      await deps
        .setBadge(targetTabId, nextTelemetry === 'LOCAL' ? 'LOC' : 'LIVE')
        .catch(() => {});
      if (prevProvider !== null && prevProvider !== next.audioProvider) {
        await emitHudMessage(targetTabId, {
          type: 'HUD_SUBTITLE_EVENT',
          payload: {
            stableText: '',
            unstableText: '',
            originalText: '',
            telemetryMode: nextTelemetry,
            latencyMs: null,
          },
        });
      }
    } catch (err: unknown) {
      if (swapGen !== settingsSwapGeneration || capturingTabId !== targetTabId) {
        return;
      }
      lastOffscreenSettings = null;
      lastOffscreenPageContext = null;
      const message =
        err instanceof Error
          ? err.message
          : 'Không thể cập nhật cài đặt cho bộ thu âm thanh.';
      state.telemetryMode = 'RECONNECTING';
      state.lastError = message;
      await deps.setBadge(targetTabId, 'ERR').catch(() => {});
      await emitHudMessage(targetTabId, {
        type: 'HUD_SUBTITLE_EVENT',
        payload: {
          stableText: '',
          unstableText: '',
          originalText: '',
          telemetryMode: 'RECONNECTING',
          latencyMs: null,
          statusMessage: message,
        },
      });
    }
  }

  function resolveHudTargetFrameId(tabId: number): number | null {
    return (
      arbiter.getActiveFrameId(tabId) ??
      (fallbackAudioFrameTabId === tabId ? 0 : null)
    );
  }

  function ensureTabState(tabId: number): TabState {
    let existing = tabStates.get(tabId);
    if (!existing) {
      existing = {
        telemetryMode: 'IDLE',
        latencyMs: null,
        hasSubtitles: false,
        hasVideo: false,
        lastError: null,
        pageContext: null,
      };
      tabStates.set(tabId, existing);
    }
    return existing;
  }

  function mergePageContext(
    primary?: PageContextInfo | null,
    fallback?: PageContextInfo | null,
  ): PageContextInfo | null {
    const cleanPrimary = sanitizePageContext(primary);
    const cleanFallback = sanitizePageContext(fallback);
    if (!cleanPrimary && !cleanFallback) {
      return null;
    }
    const title = cleanPrimary?.title || cleanFallback?.title || '';
    const description = cleanPrimary?.description || cleanFallback?.description;
    const siteName = cleanPrimary?.siteName || cleanFallback?.siteName;
    if (!title && !description) {
      return null;
    }
    return {
      title,
      ...(description ? { description } : {}),
      ...(siteName ? { siteName } : {}),
    };
  }

  function toStatusResponse(tabId: number): TabStatusResponse {
    const state = ensureTabState(tabId);
    return {
      tabId,
      capturing: capturingTabId === tabId,
      activeFrameId: arbiter.getActiveFrameId(tabId),
      telemetryMode: state.telemetryMode,
      latencyMs: state.latencyMs,
      hasSubtitles: state.hasSubtitles,
      hasVideo: state.hasVideo,
      lastError: state.lastError,
    };
  }

  async function syncActiveFrame(
    tabId: number,
    previousFrameId: number | null,
    activeFrameId: number | null,
  ): Promise<void> {
    if (previousFrameId !== null && previousFrameId !== activeFrameId) {
      await deps
        .sendToFrame(tabId, previousFrameId, {
          type: 'HUD_SET_ACTIVE',
          active: false,
        })
        .catch(() => {});
    }
    if (activeFrameId !== null) {
      await deps
        .sendToFrame(tabId, activeFrameId, {
          type: 'HUD_SET_ACTIVE',
          active: true,
        })
        .catch(() => {});
    }
  }

  async function stopCaptureInternal(tabId?: number): Promise<void> {
    if (capturingTabId === null) {
      return;
    }
    if (tabId !== undefined && tabId !== capturingTabId) {
      return;
    }
    const stoppedTab = capturingTabId;
    settingsSwapGeneration += 1;
    capturingTabId = null;
    lastOffscreenSettings = null;
    lastOffscreenPageContext = null;
    const hadFallback = fallbackAudioFrameTabId === stoppedTab;
    fallbackAudioFrameTabId = null;
    await deps.stopOffscreenCapture().catch(() => {});
    const state = ensureTabState(stoppedTab);
    const liveFlags = arbiter.getTabMediaFlags(stoppedTab);
    state.hasVideo = liveFlags.hasVideo;
    state.hasSubtitles = liveFlags.hasSubtitles;
    state.telemetryMode = state.hasSubtitles ? 'SUB' : 'IDLE';
    state.latencyMs = null;
    state.lastError = null;
    await deps.setBadge(stoppedTab, state.hasSubtitles ? 'SUB' : '').catch(() => {});

    const clearMsg: RuntimeMessage = {
      type: 'HUD_SUBTITLE_EVENT',
      payload: {
        stableText: '',
        unstableText: '',
        originalText: '',
        telemetryMode: state.telemetryMode,
        latencyMs: null,
      },
    };
    const activeFrame = arbiter.getActiveFrameId(stoppedTab);
    const targetFrame = activeFrame ?? (hadFallback ? 0 : null);
    if (targetFrame !== null) {
      await deps.sendToFrame(stoppedTab, targetFrame, clearMsg).catch(() => {});
    } else {
      await deps.sendToTabAll(stoppedTab, clearMsg).catch(() => {});
    }
    if (hadFallback && activeFrame === null) {
      await deps
        .sendToFrame(stoppedTab, 0, {
          type: 'HUD_SET_ACTIVE',
          active: false,
        })
        .catch(() => {});
    }
  }

  const recentCommandTimestamps = new Map<string, number>();
  const COMMAND_DEDUPE_MS = 120;
  const fallbackHudRevealTabIds = new Set<number>();
  const reportedTabs = new Set<number>();

  async function handleUpdateSettingsInternal(
    patch: Partial<Omit<SubPulseSettings, 'keys'>>,
    senderTabId?: number,
  ): Promise<SubPulseSettings> {
    await reconcileCaptureState();
    const current = await deps.loadSettings();
    const safePatch = Object.fromEntries(
      Object.entries(patch).filter(([key]) => key !== 'keys'),
    );
    const next = await deps.saveSettings(
      sanitizeSettings({ ...current, ...safePatch }),
    );
    if (
      !next.enabled ||
      !next.experimentalVodLookahead ||
      next.mode === 'subtitles' ||
      (lastVodSourceLang !== null && lastVodSourceLang !== next.sourceLang)
    ) {
      await cancelAllVodJobs();
    }
    lastVodSourceLang = next.sourceLang;
    if (
      patch.enabled === false &&
      capturingTabId !== null &&
      (senderTabId === undefined || senderTabId === capturingTabId)
    ) {
      await stopCaptureInternal(capturingTabId);
    } else if (capturingTabId !== null) {
      const activeCtx = next.autoPageContext
        ? ensureTabState(capturingTabId).pageContext
        : null;
      await applyOffscreenSettingsUpdate(capturingTabId, next, activeCtx);
    }
    if (senderTabId !== undefined) {
      await deps
        .sendToTabAll(senderTabId, {
          type: 'HUD_SETTINGS_UPDATE',
          snapshot: toContentSettingsSnapshot(next),
        })
        .catch(() => {});
    }
    return next;
  }

  async function handleSetHudVisibilityInternal(
    tabId: number,
    visible: boolean,
    reveal = true,
  ): Promise<SetHudVisibilityResponse> {
    await handleUpdateSettingsInternal({ hudVisible: visible }, tabId > 0 ? tabId : undefined);
    if (!visible) {
      fallbackHudRevealTabIds.delete(tabId);
      return { ok: true, hudVisible: false };
    }
    if (tabId <= 0) {
      return {
        ok: false,
        hudVisible: true,
        error: 'Không tìm thấy tab đang mở để hiển thị HUD.',
      };
    }
    if (deps.ensureTabInjected) {
      const injected = await deps.ensureTabInjected(tabId);
      if (!injected.ok) {
        return {
          ok: false,
          hudVisible: true,
          error:
            injected.error ??
            'Trang hiện tại không hỗ trợ hiển thị HUD. Hãy mở một trang web (ví dụ YouTube).',
        };
      }
    }

    const activeFrame = arbiter.getActiveFrameId(tabId);
    const targetFrame = activeFrame ?? 0;
    if (activeFrame === null) {
      fallbackHudRevealTabIds.add(tabId);
      await deps
        .sendToFrame(tabId, 0, {
          type: 'HUD_SET_ACTIVE',
          active: true,
        })
        .catch(() => {});
      await deps
        .sendToTabAll(tabId, {
          type: 'REQUEST_FRAME_REPORT',
        })
        .catch(() => {});
    }
    if (reveal) {
      await deps
        .sendToFrame(tabId, targetFrame, {
          type: 'HUD_REVEAL',
          toastText: 'HUD đã bật · Sẵn sàng dịch',
        })
        .catch(() => {});
    }
    return { ok: true, hudVisible: true };
  }

  async function applyCommand(
    tabId: number,
    command: ShortcutCommandName,
  ): Promise<SubPulseSettings | null> {
    const dedupeKey = `${tabId}:${command}`;
    const now = Date.now();
    const lastAt = recentCommandTimestamps.get(dedupeKey) ?? 0;
    if (now - lastAt < COMMAND_DEDUPE_MS) {
      return null;
    }
    recentCommandTimestamps.set(dedupeKey, now);

    const current = await deps.loadSettings();
    if (command === 'toggle-hud') {
      const nextVisible = !current.hudVisible;
      await handleSetHudVisibilityInternal(tabId, nextVisible, nextVisible);
      return deps.loadSettings();
    }
    let patch: Partial<Omit<SubPulseSettings, 'keys'>>;
    switch (command) {
      case 'toggle-translation':
        patch = { enabled: !current.enabled };
        break;
      case 'toggle-bilingual':
        patch = { bilingual: !current.bilingual };
        break;
      case 'toggle-lock':
        patch = { hudLocked: !current.hudLocked };
        break;
    }
    return handleUpdateSettingsInternal(patch, tabId);
  }

  return {
    async handleFrameReport(
      tabId: number,
      frameId: number,
      report: FramePresenceReport,
      framePageContext?: PageContextInfo | null,
      tabPageContext?: PageContextInfo | null,
    ): Promise<void> {
      reportedTabs.add(tabId);
      const state = ensureTabState(tabId);
      const decision = arbiter.updateFrame(tabId, frameId, report);
      const liveFlags = arbiter.getTabMediaFlags(tabId);
      state.hasVideo = liveFlags.hasVideo;
      state.hasSubtitles = liveFlags.hasSubtitles;

      const mergedPage = mergePageContext(
        framePageContext,
        mergePageContext(tabPageContext, state.pageContext),
      );
      if (mergedPage) {
        state.pageContext = mergedPage;
      }
      if (
        capturingTabId !== tabId &&
        liveFlags.hasSubtitles &&
        (state.telemetryMode === 'IDLE' || state.telemetryMode === 'RECONNECTING')
      ) {
        state.telemetryMode = 'SUB';
        state.latencyMs = 0;
        state.lastError = null;
        await deps.setBadge(tabId, 'SUB').catch(() => {});
      } else if (
        capturingTabId !== tabId &&
        !liveFlags.hasSubtitles &&
        state.telemetryMode === 'SUB'
      ) {
        state.telemetryMode = 'IDLE';
        state.latencyMs = null;
        await deps.setBadge(tabId, '').catch(() => {});
      }

      if (capturingTabId === tabId && decision.activeFrameId === null) {
        fallbackAudioFrameTabId = tabId;
        await deps
          .sendToFrame(tabId, 0, {
            type: 'HUD_SET_ACTIVE',
            active: true,
          })
          .catch(() => {});
        return;
      }

      if (fallbackAudioFrameTabId === tabId || fallbackHudRevealTabIds.has(tabId)) {
        if (decision.activeFrameId !== null) {
          if (fallbackAudioFrameTabId === tabId) {
            fallbackAudioFrameTabId = null;
          }
          fallbackHudRevealTabIds.delete(tabId);
          const prev =
            decision.activeFrameId !== 0 &&
            (!decision.changed || decision.previousFrameId === null)
              ? 0
              : decision.changed
                ? decision.previousFrameId
                : null;
          await syncActiveFrame(tabId, prev, decision.activeFrameId);
        }
      } else {
        await syncActiveFrame(
          tabId,
          decision.changed ? decision.previousFrameId : null,
          decision.activeFrameId,
        );
      }
    },

    async handleFrameRemoved(tabId: number, frameId: number): Promise<void> {
      await cancelVodForTab(tabId, frameId);
      if (fallbackAudioFrameTabId === tabId && frameId === 0) {
        fallbackAudioFrameTabId = null;
      }
      const decision = arbiter.removeFrame(tabId, frameId);
      const state = tabStates.get(tabId);
      if (state) {
        const liveFlags = arbiter.getTabMediaFlags(tabId);
        state.hasVideo = liveFlags.hasVideo;
        state.hasSubtitles = liveFlags.hasSubtitles;
        if (
          capturingTabId !== tabId &&
          !liveFlags.hasSubtitles &&
          state.telemetryMode === 'SUB'
        ) {
          state.telemetryMode = 'IDLE';
          state.latencyMs = null;
          await deps.setBadge(tabId, '').catch(() => {});
        }
      }
      if (decision.changed) {
        await syncActiveFrame(tabId, decision.previousFrameId, decision.activeFrameId);
      }
    },

    async handleTabRemoved(tabId: number): Promise<void> {
      removedTabIds.add(tabId);
      fallbackHudRevealTabIds.delete(tabId);
      reportedTabs.delete(tabId);
      abortTabTranslations(tabId);
      await cancelVodForTab(tabId);
      vodTabJobs.delete(tabId);
      return runSerializedCapture(async () => {
        await reconcileCaptureState();
        if (fallbackAudioFrameTabId === tabId) {
          fallbackAudioFrameTabId = null;
        }
        if (capturingTabId === tabId) {
          await stopCaptureInternal(tabId);
        }
        arbiter.removeTab(tabId);
        tabStates.delete(tabId);
      });
    },

    async handleTabNavigated(tabId: number, url?: string): Promise<void> {
      fallbackHudRevealTabIds.delete(tabId);
      reportedTabs.delete(tabId);
      abortTabTranslations(tabId);
      await cancelVodForTab(tabId);
      const vodJob = vodTabJobs.get(tabId);
      if (vodJob) {
        vodJob.lastNavKey = normalizeVodNavKey(url);
      }
      return runSerializedCapture(async () => {
        await reconcileCaptureState();
        arbiter.removeTab(tabId);
        const state = ensureTabState(tabId);
        state.hasVideo = false;
        state.hasSubtitles = false;
        state.pageContext = null;
        state.lastError = null;

        if (capturingTabId === tabId) {
          if (url !== undefined && !isInjectableWebUrl(url)) {
            await stopCaptureInternal(tabId);
            return;
          }
          fallbackAudioFrameTabId = tabId;
          await deps
            .setBadge(tabId, state.telemetryMode === 'LOCAL' ? 'LOC' : 'LIVE')
            .catch(() => {});
          return;
        }

        if (fallbackAudioFrameTabId === tabId) {
          fallbackAudioFrameTabId = null;
        }
        state.telemetryMode = 'IDLE';
        state.latencyMs = null;
        await deps.setBadge(tabId, '').catch(() => {});
      });
    },

    async handleTabLoadComplete(tabId: number, url?: string): Promise<void> {
      return runSerializedCapture(async () => {
        await reconcileCaptureState();
        if (capturingTabId !== tabId) {
          return;
        }
        if (url !== undefined && !isInjectableWebUrl(url)) {
          await stopCaptureInternal(tabId);
          return;
        }

        const state = ensureTabState(tabId);
        const settings = await deps.loadSettings().catch(() => null);
        if (settings?.autoPageContext && deps.getTabPageContext) {
          const tabCtx = await deps.getTabPageContext(tabId).catch(() => null);
          const cleanCtx = sanitizePageContext(tabCtx);
          if (cleanCtx) {
            state.pageContext = cleanCtx;
            await applyOffscreenSettingsUpdate(tabId, settings, cleanCtx);
          }
        }

        const activeFrame = arbiter.getActiveFrameId(tabId);
        const targetFrame = activeFrame ?? 0;
        if (activeFrame === null) {
          fallbackAudioFrameTabId = tabId;
        }
        await deps
          .sendToFrame(tabId, targetFrame, {
            type: 'HUD_SET_ACTIVE',
            active: true,
          })
          .catch(() => {});
        await deps
          .sendToFrame(tabId, targetFrame, {
            type: 'HUD_SUBTITLE_EVENT',
            payload: {
              stableText: '',
              unstableText: '',
              originalText: '',
              telemetryMode: state.telemetryMode,
              latencyMs: state.latencyMs,
            },
          })
          .catch(() => {});
      });
    },

    async handleTabUrlChanged(tabId: number, url?: string): Promise<void> {
      await reconcileCaptureState();
      const nextNavKey = normalizeVodNavKey(url);
      const vodJob = vodTabJobs.get(tabId);
      if (vodJob && nextNavKey && vodJob.lastNavKey && nextNavKey !== vodJob.lastNavKey) {
        vodJob.lastNavKey = nextNavKey;
        await cancelVodForTab(tabId);
      } else if (vodJob && nextNavKey && !vodJob.lastNavKey) {
        vodJob.lastNavKey = nextNavKey;
      }
      const state = tabStates.get(tabId);
      if (state) {
        state.pageContext = null;
      }
      if (capturingTabId === tabId && url !== undefined && !isInjectableWebUrl(url)) {
        await stopCaptureInternal(tabId);
      }
    },

    handleTranslateCancel(requestId: string, senderTabId?: number, senderFrameId?: number): void {
      if (typeof requestId !== 'string') {
        return;
      }
      const trimmed = requestId.trim();
      if (!trimmed) {
        return;
      }
      const key = `${senderTabId ?? 0}:${senderFrameId ?? 0}:${trimmed}`;
      const entry = activeTranslateControllers.get(key);
      if (!entry) {
        return;
      }
      activeTranslateControllers.delete(key);
      entry.controller.abort();
    },

    async handleTranslateBatch(
      msg: Extract<RuntimeMessage, { readonly type: 'TRANSLATE_BATCH' }>,
      senderTabId?: number,
      tabPageContext?: PageContextInfo | null,
      senderFrameId?: number,
    ): Promise<TranslateBatchResponse> {
      const trimmedReqId =
        typeof msg.requestId === 'string' &&
        msg.requestId.trim().length > 0 &&
        msg.requestId.length <= 128
          ? msg.requestId.trim()
          : '';
      const reqKey = trimmedReqId ? `${senderTabId ?? 0}:${senderFrameId ?? 0}:${trimmedReqId}` : '';
      const controller = reqKey ? new AbortController() : null;
      if (reqKey && controller) {
        const previous = activeTranslateControllers.get(reqKey);
        if (previous) {
          previous.controller.abort();
        }
        activeTranslateControllers.set(reqKey, {
          tabId: senderTabId ?? 0,
          controller,
        });
      }
      const signal = controller?.signal;
      const cancelledResponse: TranslateBatchResponse = {
        ok: false,
        error: '[SubPulse:Background] Translation request cancelled',
      };

      const invokeTranslateBatch = (
        batchItems: readonly string[],
        resolvedPageContext: PageContextInfo | null,
        settings: SubPulseSettings,
        contextOverride?: {
          readonly lines: readonly string[];
          readonly pairs: readonly BilingualContextPair[];
        },
      ): Promise<readonly string[]> => {
        const ctxLines = contextOverride?.lines ?? msg.contextLines;
        const ctxPairs = contextOverride?.pairs ?? msg.contextPairs;
        return signal
          ? deps.translateBatch(
              batchItems,
              ctxLines,
              msg.sourceLang,
              msg.targetLang,
              settings,
              ctxPairs,
              resolvedPageContext,
              signal,
            )
          : deps.translateBatch(
              batchItems,
              ctxLines,
              msg.sourceLang,
              msg.targetLang,
              settings,
              ctxPairs,
              resolvedPageContext,
            );
      };

      try {
        if (msg.items.length === 0) {
          return { ok: true, translations: [] };
        }
        const settings = await deps.loadSettings();
        if (signal?.aborted) {
          return cancelledResponse;
        }
        const storedPage =
          senderTabId !== undefined ? tabStates.get(senderTabId)?.pageContext : null;
        let resolvedTabContext = tabPageContext ?? null;
        if (!sanitizePageContext(resolvedTabContext)?.title && senderTabId !== undefined && deps.getTabPageContext) {
          resolvedTabContext = await deps.getTabPageContext(senderTabId).catch(() => null);
        }
        if (signal?.aborted) {
          return cancelledResponse;
        }
        const resolvedPageContext = settings.autoPageContext
          ? mergePageContext(
              msg.pageContext,
              mergePageContext(resolvedTabContext, storedPage),
            )
          : null;
        if (senderTabId !== undefined && resolvedPageContext) {
          ensureTabState(senderTabId).pageContext = resolvedPageContext;
        }

        const cache = deps.translationCache;
        if (!cache) {
          const translations = await invokeTranslateBatch(
            msg.items,
            resolvedPageContext,
            settings,
          );
          if (signal?.aborted) {
            return cancelledResponse;
          }
          return { ok: true, translations };
        }

        const { provider, model } = resolveTranslatorMeta(settings);
        const pageTitle = resolvedPageContext?.title ?? '';
        const keys = await Promise.all(
          msg.items.map((text, idx) =>
            buildTranslationCacheKey({
              provider,
              model,
              sourceLang: msg.sourceLang,
              targetLang: msg.targetLang,
              promptPreset: settings.promptPreset,
              customSystemPrompt: settings.customSystemPrompt,
              glossaryText: settings.glossaryText,
              pageTitle,
              prevContextSig: buildPrevContextSignature(
                msg.items,
                idx,
                msg.contextLines,
                settings.contextWindowSize,
              ),
              text,
            }),
          ),
        );

        let cachedHits = new Map<string, string>();
        try {
          cachedHits = await cache.getMany(keys);
        } catch (cacheErr: unknown) {
          console.warn('[SubPulse:Background] Translation cache read failed', cacheErr);
        }
        if (signal?.aborted) {
          return cancelledResponse;
        }

        const resolved = new Array<string>(msg.items.length).fill('');
        const missedIndices: number[] = [];
        const missedItems: string[] = [];

        for (let i = 0; i < msg.items.length; i += 1) {
          const key = keys[i];
          const item = msg.items[i] ?? '';
          const cachedVal = key ? cachedHits.get(key) : undefined;
          if (typeof cachedVal === 'string' && cachedVal.length > 0) {
            resolved[i] = cachedVal;
          } else {
            missedIndices.push(i);
            missedItems.push(item);
          }
        }

        if (missedItems.length === 0) {
          return { ok: true, translations: resolved };
        }

        const fresh = await invokeTranslateBatch(
          missedItems,
          resolvedPageContext,
          settings,
          buildMissedBatchContext(
            msg.items,
            resolved,
            missedIndices,
            msg.contextLines,
            msg.contextPairs,
            settings.contextWindowSize,
          ),
        );
        if (signal?.aborted) {
          return cancelledResponse;
        }

        const toStore: TranslationCacheEntry[] = [];
        for (let j = 0; j < missedIndices.length; j += 1) {
          const origIdx = missedIndices[j];
          if (origIdx === undefined) {
            continue;
          }
          const translated = fresh[j] ?? '';
          resolved[origIdx] = translated;
          const key = keys[origIdx];
          if (key && typeof translated === 'string' && translated.length > 0) {
            toStore.push({ key, value: translated });
          }
        }

        if (toStore.length > 0) {
          void cache.setMany(toStore).catch((cacheErr: unknown) => {
            console.warn('[SubPulse:Background] Translation cache write failed', cacheErr);
          });
        }

        return { ok: true, translations: resolved };
      } catch (err: unknown) {
        if (signal?.aborted) {
          return cancelledResponse;
        }
        const message =
          err instanceof Error
            ? err.message
            : '[SubPulse:Background] Translation batch failed';
        if (err instanceof TranslatorHttpError && err.retryAfterMs !== undefined) {
          return {
            ok: false,
            error: message,
            retryAfterMs: err.retryAfterMs,
          };
        }
        return {
          ok: false,
          error: message,
        };
      } finally {
        if (reqKey && controller && activeTranslateControllers.get(reqKey)?.controller === controller) {
          activeTranslateControllers.delete(reqKey);
        }
      }
    },

    async handleVodProcessWindow(
      tabId: number,
      frameId: number,
      request: VodContentWindowRequest,
      senderTabActive?: boolean,
      senderTabUrl?: string,
    ): Promise<VodProcessWindowResponse> {
      if (tabId <= 0 || removedTabIds.has(tabId) || senderTabActive === false) {
        return {
          ok: false,
          errorCode: 'CANCELLED',
          error: '[SubPulse:Background] VOD job skipped for inactive or invalid tab',
        };
      }
      if (
        typeof request.jobId !== 'string' ||
        request.jobId.trim().length === 0 ||
        request.jobId.length > 128 ||
        !Number.isFinite(request.windowStartSec) ||
        !Number.isFinite(request.windowEndSec) ||
        request.windowEndSec <= request.windowStartSec
      ) {
        return {
          ok: false,
          errorCode: 'TRANSCRIBE_FAILED',
          error: '[SubPulse:Background] Invalid VOD window request',
        };
      }
      if (!deps.processOffscreenVodWindow) {
        return {
          ok: false,
          errorCode: 'TRANSCRIBE_FAILED',
          error: '[SubPulse:Background] Offscreen VOD runner is not configured',
        };
      }

      if (request.source.kind === 'mse-segment') {
        const initBytes = estimateBase64ByteLength(request.source.initBase64);
        const segBytes = estimateBase64ByteLength(request.source.segmentBase64);
        if (
          initBytes > MAX_MSE_INIT_BYTES ||
          segBytes <= 0 ||
          segBytes > MAX_MSE_SEGMENT_BYTES
        ) {
          return {
            ok: false,
            errorCode: 'CODEC_UNSUPPORTED',
            error: '[SubPulse:Background] MSE audio payload exceeds size limits',
          };
        }
      }

      const hasRequestEpoch =
        typeof request.epoch === 'number' && Number.isFinite(request.epoch);
      const reqEpoch = hasRequestEpoch ? request.epoch ?? 0 : 0;

      for (let cancelWaitAttempt = 0; cancelWaitAttempt < 16; cancelWaitAttempt += 1) {
        const pendingGlobal = globalVodCancelBarrier;
        const pendingCancel = hasRequestEpoch ? null : vodCancelChains.get(tabId);
        if (!pendingGlobal && !pendingCancel) {
          break;
        }
        if (pendingGlobal) {
          await pendingGlobal.catch(() => {});
        }
        if (pendingCancel) {
          await pendingCancel.catch(() => {});
        }
        if (tabId <= 0 || removedTabIds.has(tabId)) {
          return {
            ok: false,
            errorCode: 'CANCELLED',
            error: '[SubPulse:Background] VOD job skipped for inactive or invalid tab',
          };
        }
      }
      if (globalVodCancelBarrier || (!hasRequestEpoch && vodCancelChains.has(tabId))) {
        return {
          ok: false,
          errorCode: 'CANCELLED',
          error: '[SubPulse:Background] VOD cancel chain still draining',
        };
      }

      const vodJob = ensureVodTabJob(tabId);
      if (hasRequestEpoch && reqEpoch < (vodJob.minValidEpochByFrame.get(frameId) ?? 0)) {
        return {
          ok: false,
          errorCode: 'CANCELLED',
          error: '[SubPulse:Background] VOD job superseded by newer seek epoch',
        };
      }
      const jobKey = `${frameId}:${request.jobId}`;
      if (vodJob.inFlightJobs.has(jobKey)) {
        return {
          ok: false,
          errorCode: 'CANCELLED',
          error: '[SubPulse:Background] Duplicate in-flight VOD job',
        };
      }
      const myGen = vodJob.generation;
      vodJob.lastFrameId = frameId;
      vodJob.inFlightJobs.set(jobKey, { frameId, epoch: reqEpoch });
      const navUrl =
        request.source.kind !== 'mse-segment' && request.source.pageUrl
          ? request.source.pageUrl
          : senderTabUrl;
      if (navUrl) {
        vodJob.lastNavKey = normalizeVodNavKey(navUrl);
      }

      const isStale = (): boolean => {
        const latest = vodTabJobs.get(tabId);
        if (removedTabIds.has(tabId) || latest?.generation !== myGen) {
          return true;
        }
        return (
          hasRequestEpoch && reqEpoch < (latest.minValidEpochByFrame.get(frameId) ?? 0)
        );
      };

      try {
        if (deps.isTabActive) {
          const active = await deps.isTabActive(tabId).catch(() => false);
          if (!active || isStale()) {
            return { ok: false, errorCode: 'CANCELLED', error: 'Tab is no longer active' };
          }
        }

        const settings = await deps.loadSettings();
        lastVodSourceLang = settings.sourceLang;
        if (
          isStale() ||
          !settings.enabled ||
          !settings.experimentalVodLookahead ||
          settings.mode === 'subtitles'
        ) {
          return {
            ok: false,
            errorCode: 'CANCELLED',
            error: '[SubPulse:Background] VOD Audio Lookahead is disabled or superseded',
          };
        }

        if (
          (request.source.kind === 'direct-url' || request.source.kind === 'hls') &&
          request.source.pageUrl &&
          deps.vodHeaderRules
        ) {
          await deps.vodHeaderRules.ensureRuleForTab(
            tabId,
            request.source.url,
            request.source.pageUrl,
            settings,
          );
          if (isStale()) {
            const latestJob = vodTabJobs.get(tabId);
            if (!latestJob || latestJob.inFlightJobs.size === 0) {
              await enqueueVodCancelChain(tabId, async () => {
                const currentJob = vodTabJobs.get(tabId);
                if (currentJob && currentJob.inFlightJobs.size > 0) {
                  return;
                }
                await deps.vodHeaderRules?.clearRuleForTab(tabId).catch(() => {});
              }).catch(() => {});
            }
            return { ok: false, errorCode: 'CANCELLED', error: 'VOD job cancelled' };
          }
        }

        await deps.ensureOffscreenDocument();
        if (isStale()) {
          return { ok: false, errorCode: 'CANCELLED', error: 'VOD job cancelled' };
        }

        const response = await deps.processOffscreenVodWindow(
          {
            ...request,
            tabId,
            frameId,
          },
          settings,
        );
        if (isStale()) {
          return { ok: false, errorCode: 'CANCELLED', error: 'VOD job cancelled' };
        }
        return response;
      } catch (err: unknown) {
        if (isStale()) {
          return { ok: false, errorCode: 'CANCELLED', error: 'VOD job cancelled' };
        }
        return {
          ok: false,
          errorCode: 'TRANSCRIBE_FAILED',
          error:
            err instanceof Error
              ? err.message
              : '[SubPulse:Background] VOD window processing failed',
        };
      } finally {
        const latest = vodTabJobs.get(tabId);
        if (latest && latest.generation === myGen) {
          latest.inFlightJobs.delete(jobKey);
        }
      }
    },

    async handleVodCancelTab(
      tabId: number,
      frameId?: number,
      beforeEpoch?: number,
    ): Promise<void> {
      await cancelVodForTab(tabId, frameId, beforeEpoch);
    },

    async handleStartCapture(tabId: number): Promise<TabStatusResponse> {
      removedTabIds.delete(tabId);
      return runSerializedCapture(async () => {
        if (removedTabIds.has(tabId)) {
          return toStatusResponse(tabId);
        }
        await reconcileCaptureState();
        const state = ensureTabState(tabId);
        const settings = await deps.loadSettings();

        if (!hasConfiguredAudioKey(settings)) {
          if (capturingTabId === tabId) {
            await stopCaptureInternal(tabId);
          }
          state.telemetryMode = 'AUTH_REQUIRED';
          state.lastError =
            'Vui lòng nhập API key hoặc Companion token trong Cài đặt trước khi bật Audio Live.';
          await deps.setBadge(tabId, 'KEY').catch(() => {});
          await deps
            .sendToTabAll(tabId, {
              type: 'HUD_SUBTITLE_EVENT',
              payload: {
                stableText: '',
                unstableText: '',
                originalText: '',
                telemetryMode: 'AUTH_REQUIRED',
                latencyMs: null,
                statusMessage: state.lastError,
              },
            })
            .catch(() => {});
          return toStatusResponse(tabId);
        }

        if (capturingTabId !== null) {
          await stopCaptureInternal(capturingTabId);
        }

        try {
          await deps.ensureOffscreenDocument();
          const streamId = await deps.getMediaStreamId(tabId);
          const tabCtx = deps.getTabPageContext
            ? await deps.getTabPageContext(tabId).catch(() => null)
            : null;
          const resolvedPageContext = settings.autoPageContext
            ? mergePageContext(tabCtx, state.pageContext)
            : null;
          if (resolvedPageContext) {
            state.pageContext = resolvedPageContext;
          }
          const startResult = await deps.startOffscreenCapture(
            streamId,
            tabId,
            settings,
            resolvedPageContext,
          );
          if (!startResult.ok) {
            await deps.stopOffscreenCapture().catch(() => {});
            const failureCode = startResult.code ?? 'CAPTURE_ERROR';
            state.telemetryMode =
              failureCode === 'AUTH_REQUIRED' ? 'AUTH_REQUIRED' : 'RECONNECTING';
            state.lastError =
              startResult.error ?? 'Offscreen audio pipeline rejected start request.';
            await deps
              .setBadge(tabId, failureCode === 'AUTH_REQUIRED' ? 'KEY' : 'ERR')
              .catch(() => {});
            return toStatusResponse(tabId);
          }
          if (removedTabIds.has(tabId)) {
            await deps.stopOffscreenCapture().catch(() => {});
            return toStatusResponse(tabId);
          }
          capturingTabId = tabId;
          lastOffscreenSettings = settings;
          lastOffscreenPageContext = resolvedPageContext;
          state.lastError = null;
          state.telemetryMode =
            settings.audioProvider === 'local-companion' ? 'LOCAL' : 'LIVE';
          await deps
            .setBadge(tabId, state.telemetryMode === 'LOCAL' ? 'LOC' : 'LIVE')
            .catch(() => {});
          const activeFrame = arbiter.getActiveFrameId(tabId);
          if (activeFrame !== null) {
            fallbackAudioFrameTabId = null;
            await deps
              .sendToFrame(tabId, activeFrame, {
                type: 'HUD_SET_ACTIVE',
                active: true,
              })
              .catch(() => {});
          } else {
            fallbackAudioFrameTabId = tabId;
            await deps
              .sendToFrame(tabId, 0, {
                type: 'HUD_SET_ACTIVE',
                active: true,
              })
              .catch(() => {});
          }
        } catch (err: unknown) {
          capturingTabId = null;
          lastOffscreenSettings = null;
          lastOffscreenPageContext = null;
          await deps.stopOffscreenCapture().catch(() => {});
          state.telemetryMode = 'RECONNECTING';
          state.lastError =
            err instanceof Error
              ? err.message
              : 'Không thể khởi tạo thu âm tab (kiểm tra thao tác activeTab).';
        }

        return toStatusResponse(tabId);
      });
    },

    async handleStopCapture(tabId?: number): Promise<TabStatusResponse> {
      return runSerializedCapture(async () => {
        await reconcileCaptureState();
        const targetTab = tabId ?? capturingTabId ?? 0;
        await stopCaptureInternal(tabId);
        return toStatusResponse(targetTab);
      });
    },

    async handleOffscreenEvent(
      tabId: number,
      payload: HudSubtitlePayload,
    ): Promise<void> {
      const state = ensureTabState(tabId);
      state.telemetryMode = payload.telemetryMode;
      state.latencyMs = payload.latencyMs;
      if (!payload.statusMessage) {
        state.lastError = null;
      }

      const targetFrame = resolveHudTargetFrameId(tabId);
      if (targetFrame !== null) {
        await deps
          .sendToFrame(tabId, targetFrame, {
            type: 'HUD_SUBTITLE_EVENT',
            payload,
          })
          .catch(() => {});
      } else {
        await deps
          .sendToTabAll(tabId, {
            type: 'HUD_SUBTITLE_EVENT',
            payload,
          })
          .catch(() => {});
      }
    },

    async handleOffscreenError(
      tabId: number,
      code: 'AUTH_REQUIRED' | 'CONNECTION_ERROR' | 'CAPTURE_ERROR',
      message: string,
    ): Promise<void> {
      await reconcileCaptureState();
      if (
        (code === 'AUTH_REQUIRED' || code === 'CAPTURE_ERROR') &&
        capturingTabId === tabId
      ) {
        settingsSwapGeneration += 1;
        capturingTabId = null;
        fallbackAudioFrameTabId = null;
        lastOffscreenSettings = null;
        lastOffscreenPageContext = null;
        await deps.stopOffscreenCapture().catch(() => {});
      }
      const state = ensureTabState(tabId);
      if (code === 'CAPTURE_ERROR') {
        const liveFlags = arbiter.getTabMediaFlags(tabId);
        state.hasVideo = liveFlags.hasVideo;
        state.hasSubtitles = liveFlags.hasSubtitles;
        state.telemetryMode = liveFlags.hasSubtitles ? 'SUB' : 'IDLE';
        state.latencyMs = null;
        state.lastError = message;
        await deps
          .setBadge(tabId, liveFlags.hasSubtitles ? 'SUB' : '')
          .catch(() => {});
      } else {
        state.telemetryMode =
          code === 'AUTH_REQUIRED' ? 'AUTH_REQUIRED' : 'RECONNECTING';
        state.lastError = message;
        await deps
          .setBadge(tabId, code === 'AUTH_REQUIRED' ? 'KEY' : 'ERR')
          .catch(() => {});
      }

      const notifyMsg: RuntimeMessage = {
        type: 'HUD_SUBTITLE_EVENT',
        payload: {
          stableText: '',
          unstableText: '',
          originalText: '',
          telemetryMode: state.telemetryMode,
          latencyMs: null,
          statusMessage: message,
        },
      };
      await emitHudMessage(tabId, notifyMsg);
    },

    async handleUpdateSettings(
      patch: Partial<Omit<SubPulseSettings, 'keys'>>,
      senderTabId?: number,
    ): Promise<SubPulseSettings> {
      return handleUpdateSettingsInternal(patch, senderTabId);
    },

    async handleExternalSettingsUpdate(next: SubPulseSettings): Promise<void> {
      if (
        !next.enabled ||
        !next.experimentalVodLookahead ||
        next.mode === 'subtitles' ||
        (lastVodSourceLang !== null && lastVodSourceLang !== next.sourceLang)
      ) {
        await cancelAllVodJobs();
      }
      lastVodSourceLang = next.sourceLang;
      await reconcileCaptureState();
      if (capturingTabId === null) {
        return;
      }
      if (!next.enabled) {
        await stopCaptureInternal(capturingTabId);
        return;
      }
      const state = ensureTabState(capturingTabId);
      let activeCtx: PageContextInfo | null = null;
      if (next.autoPageContext) {
        const tabCtx = deps.getTabPageContext
          ? await deps.getTabPageContext(capturingTabId).catch(() => null)
          : null;
        activeCtx = mergePageContext(tabCtx, state.pageContext);
        if (activeCtx) {
          state.pageContext = activeCtx;
        }
      }
      await applyOffscreenSettingsUpdate(capturingTabId, next, activeCtx);
    },

    async handleCommand(
      tabId: number,
      command: ShortcutCommandName,
    ): Promise<void> {
      await applyCommand(tabId, command);
    },

    async handleSetHudVisibility(
      tabId: number,
      visible: boolean,
      reveal = true,
    ): Promise<SetHudVisibilityResponse> {
      return handleSetHudVisibilityInternal(tabId, visible, reveal);
    },

    async handleClearTranslationCache(): Promise<{ readonly ok: boolean }> {
      if (!deps.translationCache) {
        return { ok: true };
      }
      try {
        await deps.translationCache.clear();
        return { ok: true };
      } catch (cacheErr: unknown) {
        console.warn('[SubPulse:Background] Translation cache clear failed', cacheErr);
        return { ok: false };
      }
    },

    hasReportedFrames(tabId: number): boolean {
      return reportedTabs.has(tabId);
    },

    getTabStatus(tabId: number): TabStatusResponse {
      return toStatusResponse(tabId);
    },

    async getTabStatusAsync(tabId: number): Promise<TabStatusResponse> {
      await reconcileCaptureState();
      return toStatusResponse(tabId);
    },
  };
}
