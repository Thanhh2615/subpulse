import { createFrameArbiter } from '../core/frame-arbiter';
import { sanitizePageContext } from '../core/prompt-builder';
import { TranslatorHttpError } from '../providers/text-translator';
import {
  hasConfiguredAudioKey,
  sanitizeSettings,
  toContentSettingsSnapshot,
} from '../shared/settings';
import type {
  BilingualContextPair,
  FramePresenceReport,
  HudSubtitlePayload,
  HudTelemetryMode,
  PageContextInfo,
  RuntimeMessage,
  SubPulseSettings,
  TabStatusResponse,
  TranslateBatchResponse,
} from '../shared/types';
import {
  buildTranslationCacheKey,
  type TranslationCache,
  type TranslationCacheEntry,
} from './translation-cache';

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
  readonly getMediaStreamId: (tabId: number) => Promise<string>;
  readonly getTabPageContext?: (tabId: number) => Promise<PageContextInfo | null>;
  readonly ensureOffscreenDocument: () => Promise<void>;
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
  ) => Promise<void>;
  readonly setBadge: (tabId: number, text: string) => Promise<void>;
  readonly translateBatch: (
    items: readonly string[],
    contextLines: readonly string[],
    sourceLang: string,
    targetLang: string,
    settings: SubPulseSettings,
    contextPairs?: readonly BilingualContextPair[],
    pageContext?: PageContextInfo | null,
  ) => Promise<readonly string[]>;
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
  handleTranslateBatch(
    msg: Extract<RuntimeMessage, { readonly type: 'TRANSLATE_BATCH' }>,
    senderTabId?: number,
    tabPageContext?: PageContextInfo | null,
  ): Promise<TranslateBatchResponse>;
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
  handleCommand(
    tabId: number,
    command: 'toggle-translation' | 'toggle-bilingual' | 'toggle-hud' | 'toggle-lock',
  ): Promise<void>;
  handleClearTranslationCache(): Promise<{ readonly ok: boolean }>;
  getTabStatus(tabId: number): TabStatusResponse;
}

function resolveTranslatorMeta(settings: SubPulseSettings): {
  readonly provider: string;
  readonly model: string;
} {
  switch (settings.textTranslator) {
    case 'gemini-flash':
      return {
        provider: 'gemini-flash',
        model: settings.geminiFlashModel || 'gemini-2.5-flash',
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

export function createBackgroundController(
  deps: BackgroundDeps,
): BackgroundController {
  const arbiter = createFrameArbiter();
  const tabStates = new Map<number, TabState>();
  let capturingTabId: number | null = null;
  let fallbackAudioFrameTabId: number | null = null;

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
    capturingTabId = null;
    const hadFallback = fallbackAudioFrameTabId === stoppedTab;
    fallbackAudioFrameTabId = null;
    await deps.stopOffscreenCapture().catch(() => {});
    const state = ensureTabState(stoppedTab);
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

  return {
    async handleFrameReport(
      tabId: number,
      frameId: number,
      report: FramePresenceReport,
      framePageContext?: PageContextInfo | null,
      tabPageContext?: PageContextInfo | null,
    ): Promise<void> {
      const state = ensureTabState(tabId);
      state.hasVideo = state.hasVideo || report.hasVideo;
      state.hasSubtitles = state.hasSubtitles || report.hasSubtitles;
      const mergedPage = mergePageContext(
        framePageContext,
        mergePageContext(tabPageContext, state.pageContext),
      );
      if (mergedPage) {
        state.pageContext = mergedPage;
      }
      if (
        capturingTabId !== tabId &&
        report.hasSubtitles &&
        (state.telemetryMode === 'IDLE' || state.telemetryMode === 'RECONNECTING')
      ) {
        state.telemetryMode = 'SUB';
        state.latencyMs = 0;
        state.lastError = null;
        await deps.setBadge(tabId, 'SUB').catch(() => {});
      }

      const decision = arbiter.updateFrame(tabId, frameId, report);
      if (fallbackAudioFrameTabId === tabId) {
        if (decision.activeFrameId !== null) {
          fallbackAudioFrameTabId = null;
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
      if (fallbackAudioFrameTabId === tabId && frameId === 0) {
        fallbackAudioFrameTabId = null;
      }
      const decision = arbiter.removeFrame(tabId, frameId);
      if (decision.changed) {
        await syncActiveFrame(tabId, decision.previousFrameId, decision.activeFrameId);
      }
    },

    async handleTabRemoved(tabId: number): Promise<void> {
      if (fallbackAudioFrameTabId === tabId) {
        fallbackAudioFrameTabId = null;
      }
      if (capturingTabId === tabId) {
        await stopCaptureInternal(tabId);
      }
      arbiter.removeTab(tabId);
      tabStates.delete(tabId);
    },

    async handleTranslateBatch(
      msg: Extract<RuntimeMessage, { readonly type: 'TRANSLATE_BATCH' }>,
      senderTabId?: number,
      tabPageContext?: PageContextInfo | null,
    ): Promise<TranslateBatchResponse> {
      try {
        if (msg.items.length === 0) {
          return { ok: true, translations: [] };
        }
        const settings = await deps.loadSettings();
        const storedPage =
          senderTabId !== undefined ? tabStates.get(senderTabId)?.pageContext : null;
        let resolvedTabContext = tabPageContext ?? null;
        if (!sanitizePageContext(resolvedTabContext)?.title && senderTabId !== undefined && deps.getTabPageContext) {
          resolvedTabContext = await deps.getTabPageContext(senderTabId).catch(() => null);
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
          const translations = await deps.translateBatch(
            msg.items,
            msg.contextLines,
            msg.sourceLang,
            msg.targetLang,
            settings,
            msg.contextPairs,
            resolvedPageContext,
          );
          return { ok: true, translations };
        }

        const { provider, model } = resolveTranslatorMeta(settings);
        const pageTitle = resolvedPageContext?.title ?? '';
        const keys = await Promise.all(
          msg.items.map((text) =>
            buildTranslationCacheKey({
              provider,
              model,
              sourceLang: msg.sourceLang,
              targetLang: msg.targetLang,
              promptPreset: settings.promptPreset,
              customSystemPrompt: settings.customSystemPrompt,
              glossaryText: settings.glossaryText,
              pageTitle,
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

        const fresh = await deps.translateBatch(
          missedItems,
          msg.contextLines,
          msg.sourceLang,
          msg.targetLang,
          settings,
          msg.contextPairs,
          resolvedPageContext,
        );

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
          await cache.setMany(toStore).catch((cacheErr: unknown) => {
            console.warn('[SubPulse:Background] Translation cache write failed', cacheErr);
          });
        }

        return { ok: true, translations: resolved };
      } catch (err: unknown) {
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
      }
    },

    async handleStartCapture(tabId: number): Promise<TabStatusResponse> {
      const state = ensureTabState(tabId);
      const settings = await deps.loadSettings();

      if (!hasConfiguredAudioKey(settings)) {
        state.telemetryMode = 'AUTH_REQUIRED';
        state.lastError =
          'Vui lòng nhập API key hoặc Companion token trong Cài đặt trước khi bật Audio Live.';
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

      if (capturingTabId !== null && capturingTabId !== tabId) {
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
        capturingTabId = tabId;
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
        state.telemetryMode = 'RECONNECTING';
        state.lastError =
          err instanceof Error
            ? err.message
            : 'Không thể khởi tạo thu âm tab (kiểm tra thao tác activeTab).';
      }

      return toStatusResponse(tabId);
    },

    async handleStopCapture(tabId?: number): Promise<TabStatusResponse> {
      const targetTab = tabId ?? capturingTabId ?? 0;
      await stopCaptureInternal(tabId);
      return toStatusResponse(targetTab);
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
      if (code === 'AUTH_REQUIRED' && capturingTabId === tabId) {
        capturingTabId = null;
        await deps.stopOffscreenCapture().catch(() => {});
      }
      const state = ensureTabState(tabId);
      state.telemetryMode =
        code === 'AUTH_REQUIRED' ? 'AUTH_REQUIRED' : 'RECONNECTING';
      state.lastError = message;
      await deps
        .setBadge(tabId, code === 'AUTH_REQUIRED' ? 'KEY' : 'ERR')
        .catch(() => {});

      const targetFrame = resolveHudTargetFrameId(tabId);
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
      if (targetFrame !== null) {
        await deps.sendToFrame(tabId, targetFrame, notifyMsg).catch(() => {});
      } else {
        await deps.sendToTabAll(tabId, notifyMsg).catch(() => {});
      }
    },

    async handleUpdateSettings(
      patch: Partial<Omit<SubPulseSettings, 'keys'>>,
      senderTabId?: number,
    ): Promise<SubPulseSettings> {
      const current = await deps.loadSettings();
      const safePatch = Object.fromEntries(
        Object.entries(patch).filter(([key]) => key !== 'keys'),
      );
      const next = await deps.saveSettings(
        sanitizeSettings({ ...current, ...safePatch }),
      );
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
        await deps.updateOffscreenSettings(next, activeCtx).catch(() => {});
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
    },

    async handleExternalSettingsUpdate(next: SubPulseSettings): Promise<void> {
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
      await deps.updateOffscreenSettings(next, activeCtx).catch(() => {});
    },

    async handleCommand(
      tabId: number,
      command:
        | 'toggle-translation'
        | 'toggle-bilingual'
        | 'toggle-hud'
        | 'toggle-lock',
    ): Promise<void> {
      await deps.sendToTabAll(tabId, {
        type: 'HUD_COMMAND',
        command,
      });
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

    getTabStatus(tabId: number): TabStatusResponse {
      return toStatusResponse(tabId);
    },
  };
}
