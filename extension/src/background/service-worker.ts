import { sanitizePageContext } from '../core/prompt-builder';
import {
  clearResolvedCompatModelCache,
  clearThinkingCompatCache,
  createTextTranslator,
} from '../providers/text-translator';
import {
  SETTINGS_STORAGE_KEY,
  loadSettings,
  sanitizeSettings,
  saveSettings,
  toContentSettingsSnapshot,
} from '../shared/settings';
import type { RuntimeMessage, VodProcessWindowResponse } from '../shared/types';
import { createUpdateCheckService } from '../shared/update-service';
import { createBackgroundController } from './controller';
import { createIndexedDbTranslationCache } from './translation-cache';
import { createVodHeaderRuleService } from './vod-header-rules';

const translationCache = createIndexedDbTranslationCache({ maxEntries: 4000 });
const vodHeaderRules = createVodHeaderRuleService();
const updateCheckService = createUpdateCheckService();

let offscreenCreating: Promise<void> | null = null;

async function waitForOffscreenReady(): Promise<void> {
  const maxAttempts = 8;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      const pong: unknown = await chrome.runtime.sendMessage({
        type: 'PING_OFFSCREEN',
      } satisfies RuntimeMessage);
      if (typeof pong === 'object' && pong !== null && Reflect.get(pong, 'ok') === true) {
        return;
      }
    } catch {
      // Offscreen listener may still be mounting on cold start
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 40 * (attempt + 1));
    });
  }
  throw new Error('[SubPulse:Background] Offscreen document did not respond to PING_OFFSCREEN');
}

async function hasOffscreenDocument(): Promise<boolean> {
  const offscreenUrl = chrome.runtime.getURL('offscreen.html');
  const contexts = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    documentUrls: [offscreenUrl],
  });
  return contexts.length > 0;
}

async function ensureOffscreenDocument(): Promise<void> {
  if (await hasOffscreenDocument()) {
    await waitForOffscreenReady();
    return;
  }

  if (offscreenCreating) {
    await offscreenCreating;
    await waitForOffscreenReady();
    return;
  }

  offscreenCreating = chrome.offscreen
    .createDocument({
      url: 'offscreen.html',
      reasons: [chrome.offscreen.Reason.USER_MEDIA, chrome.offscreen.Reason.WORKERS],
      justification:
        'Capture active tab audio and run background VOD audio decoding workers for ultra-low-latency subtitle translation.',
    })
    .finally(() => {
      offscreenCreating = null;
    });

  await offscreenCreating;
  await waitForOffscreenReady();
}

function getTabMediaStreamId(targetTabId: number): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    chrome.tabCapture.getMediaStreamId({ targetTabId }, (streamId) => {
      const lastError = chrome.runtime.lastError;
      if (lastError) {
        reject(new Error(lastError.message));
        return;
      }
      if (!streamId) {
        reject(new Error('Empty tabCapture streamId returned.'));
        return;
      }
      resolve(streamId);
    });
  });
}

function isVodProcessWindowResponse(value: unknown): value is VodProcessWindowResponse {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof Reflect.get(value, 'ok') === 'boolean'
  );
}

function isRuntimeMessage(value: unknown): value is RuntimeMessage {
  return typeof value === 'object' && value !== null && 'type' in value;
}

function isInjectableWebUrl(url?: string): boolean {
  if (!url) {
    return false;
  }
  const lower = url.toLowerCase();
  if (!lower.startsWith('http://') && !lower.startsWith('https://')) {
    return false;
  }
  if (
    lower.startsWith('https://chrome.google.com/webstore') ||
    lower.startsWith('https://chromewebstore.google.com')
  ) {
    return false;
  }
  return true;
}

async function ensureContentInjected(
  tabId: number,
): Promise<{ readonly ok: boolean; readonly error?: string }> {
  if (tabId <= 0) {
    return { ok: false, error: 'Không tìm thấy tab đang mở để hiển thị HUD.' };
  }
  if (
    controller.getTabStatus(tabId).activeFrameId !== null ||
    controller.hasReportedFrames(tabId)
  ) {
    return { ok: true };
  }
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!isInjectableWebUrl(tab.url)) {
      return {
        ok: false,
        error:
          'Trang hệ thống Chrome hoặc Chrome Web Store không hỗ trợ hiển thị HUD. Hãy mở một trang web (ví dụ YouTube).',
      };
    }
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ['page-hook.js'],
      world: 'MAIN',
    });
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ['content.js'],
      world: 'ISOLATED',
    });
    await chrome.tabs
      .sendMessage(tabId, {
        type: 'REQUEST_FRAME_REPORT',
      } satisfies RuntimeMessage)
      .catch(() => {});
    return { ok: true };
  } catch {
    return {
      ok: false,
      error:
        'Không thể gắn HUD vào tab này. Hãy tải lại trang web hoặc chuyển sang tab phát video.',
    };
  }
}

const controller = createBackgroundController({
  loadSettings,
  saveSettings,
  ensureTabInjected: ensureContentInjected,
  async sendToFrame(tabId, frameId, message) {
    await chrome.tabs.sendMessage(tabId, message, { frameId });
  },
  async sendToTabAll(tabId, message) {
    await chrome.tabs.sendMessage(tabId, message);
  },
  getMediaStreamId: getTabMediaStreamId,
  async getTabPageContext(tabId) {
    try {
      const tab = await chrome.tabs.get(tabId);
      return sanitizePageContext({ title: tab.title ?? '' });
    } catch {
      return null;
    }
  },
  ensureOffscreenDocument,
  async getOffscreenState() {
    try {
      const offscreenUrl = chrome.runtime.getURL('offscreen.html');
      const contexts = await chrome.runtime.getContexts({
        contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
        documentUrls: [offscreenUrl],
      });
      if (contexts.length === 0) {
        return { capturing: false, tabId: 0 };
      }
      const resp: unknown = await chrome.runtime.sendMessage({
        type: 'OFFSCREEN_GET_STATE',
      } satisfies RuntimeMessage);
      if (
        typeof resp === 'object' &&
        resp !== null &&
        'capturing' in resp &&
        typeof resp.capturing === 'boolean' &&
        'tabId' in resp &&
        typeof resp.tabId === 'number'
      ) {
        return { capturing: resp.capturing, tabId: resp.tabId };
      }
      return { capturing: false, tabId: 0 };
    } catch {
      return null;
    }
  },
  async startOffscreenCapture(streamId, tabId, settings, pageContext) {
    const resp: unknown = await chrome.runtime.sendMessage({
      type: 'OFFSCREEN_START_CAPTURE',
      streamId,
      tabId,
      settings,
      pageContext,
    } satisfies RuntimeMessage);
    if (typeof resp === 'object' && resp !== null && 'ok' in resp) {
      const ok = resp.ok === true;
      const code =
        'code' in resp &&
        (resp.code === 'AUTH_REQUIRED' ||
          resp.code === 'CONNECTION_ERROR' ||
          resp.code === 'CAPTURE_ERROR')
          ? resp.code
          : undefined;
      const error =
        'error' in resp && typeof resp.error === 'string' ? resp.error : undefined;
      return { ok, code, error };
    }
    return { ok: false, error: 'Offscreen audio document returned no response.' };
  },
  async stopOffscreenCapture() {
    await chrome.runtime
      .sendMessage({ type: 'OFFSCREEN_STOP_CAPTURE' } satisfies RuntimeMessage)
      .catch(() => {});
  },
  async updateOffscreenSettings(settings, pageContext) {
    try {
      const resp: unknown = await chrome.runtime.sendMessage({
        type: 'OFFSCREEN_UPDATE_SETTINGS',
        settings,
        pageContext,
      } satisfies RuntimeMessage);
      if (typeof resp === 'object' && resp !== null && 'ok' in resp) {
        const ok = resp.ok === true;
        const code =
          'code' in resp &&
          (resp.code === 'AUTH_REQUIRED' ||
            resp.code === 'CONNECTION_ERROR' ||
            resp.code === 'CAPTURE_ERROR')
            ? resp.code
            : undefined;
        const error =
          'error' in resp && typeof resp.error === 'string' ? resp.error : undefined;
        return { ok, code, error };
      }
      return { ok: false, code: 'CONNECTION_ERROR', error: 'Offscreen audio document returned no response.' };
    } catch (err: unknown) {
      return {
        ok: false,
        code: 'CONNECTION_ERROR',
        error: err instanceof Error ? err.message : 'Offscreen settings update failed.',
      };
    }
  },
  async setBadge(tabId, text) {
    await chrome.action.setBadgeBackgroundColor({
      tabId,
      color: '#10b981',
    });
    await chrome.action.setBadgeText({ tabId, text });
  },
  async translateBatch(
    items,
    contextLines,
    sourceLang,
    targetLang,
    settings,
    contextPairs,
    pageContext,
    signal,
  ) {
    const translator = createTextTranslator(settings, { pageContext });
    return translator.translateBatch(items, {
      sourceLang,
      targetLang,
      contextLines,
      contextPairs,
      signal,
    });
  },
  vodHeaderRules,
  async isTabActive(tabId) {
    try {
      const tab = await chrome.tabs.get(tabId);
      return tab.active !== false;
    } catch {
      return false;
    }
  },
  async processOffscreenVodWindow(request, settings): Promise<VodProcessWindowResponse> {
    const resp: unknown = await chrome.runtime.sendMessage({
      type: 'OFFSCREEN_VOD_PROCESS',
      request,
      settings,
    } satisfies RuntimeMessage);
    if (isVodProcessWindowResponse(resp)) {
      return resp;
    }
    return {
      ok: false,
      errorCode: 'TRANSCRIBE_FAILED',
      error: '[SubPulse:Background] Offscreen VOD document returned no response',
    };
  },
  async cancelOffscreenVodTab(tabId, scope) {
    if (!(await hasOffscreenDocument())) {
      return;
    }
    await chrome.runtime
      .sendMessage({
        type: 'OFFSCREEN_VOD_CANCEL',
        tabId,
        ...(scope?.frameId !== undefined ? { frameId: scope.frameId } : {}),
        ...(scope?.beforeEpoch !== undefined ? { beforeEpoch: scope.beforeEpoch } : {}),
      } satisfies RuntimeMessage)
      .catch(() => {});
  },
  translationCache,
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void controller.handleTabRemoved(tabId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const resolvedUrl = changeInfo.url ?? tab.url;
  if (changeInfo.status === 'loading') {
    void controller.handleTabNavigated(tabId, resolvedUrl);
    return;
  }
  if (changeInfo.status === 'complete') {
    void (async () => {
      const status = await controller.getTabStatusAsync(tabId);
      if (status.capturing && isInjectableWebUrl(resolvedUrl)) {
        await ensureContentInjected(tabId);
      }
      await controller.handleTabLoadComplete(tabId, resolvedUrl);
    })();
    return;
  }
  if (changeInfo.url) {
    void controller.handleTabUrlChanged(tabId, changeInfo.url);
  }
});

chrome.commands.onCommand.addListener((command, tab) => {
  if (!tab?.id) {
    return;
  }
  if (
    command === 'toggle-translation' ||
    command === 'toggle-bilingual' ||
    command === 'toggle-hud' ||
    command === 'toggle-lock'
  ) {
    void controller.handleCommand(tab.id, command);
  }
});

chrome.runtime.onMessage.addListener((rawMessage: unknown, sender, sendResponse) => {
  if (!isRuntimeMessage(rawMessage)) {
    return false;
  }

  switch (rawMessage.type) {
    case 'GET_SETTINGS_SNAPSHOT':
      void loadSettings()
        .then((settings) => sendResponse(toContentSettingsSnapshot(settings)))
        .catch(() => sendResponse(null));
      return true;

    case 'UPDATE_SETTINGS':
      void controller
        .handleUpdateSettings(rawMessage.patch, sender.tab?.id)
        .then((next) => {
          sendResponse(toContentSettingsSnapshot(next));
        })
        .catch(() => sendResponse(null));
      return true;

    case 'OPEN_OPTIONS':
      void chrome.runtime.openOptionsPage();
      sendResponse({ ok: true });
      return false;

    case 'SHORTCUT_TRIGGERED':
      if (sender.tab?.id !== undefined) {
        void controller.handleCommand(sender.tab.id, rawMessage.command);
      }
      sendResponse({ ok: true });
      return false;

    case 'SET_HUD_VISIBILITY':
      void controller
        .handleSetHudVisibility(
          rawMessage.tabId,
          rawMessage.visible,
          rawMessage.reveal ?? true,
        )
        .then((resp) => sendResponse(resp))
        .catch(() =>
          sendResponse({
            ok: false,
            hudVisible: rawMessage.visible,
            error: 'Không thể cập nhật trạng thái HUD.',
          }),
        );
      return true;

    case 'FRAME_REPORT':
      if (sender.tab?.id !== undefined && sender.frameId !== undefined) {
        const tabCtx = sender.tab.title ? { title: sender.tab.title } : null;
        void controller.handleFrameReport(
          sender.tab.id,
          sender.frameId,
          rawMessage.report,
          rawMessage.pageContext,
          tabCtx,
        );
      }
      return false;

    case 'FRAME_REMOVED':
      if (sender.tab?.id !== undefined && sender.frameId !== undefined) {
        void controller.handleFrameRemoved(sender.tab.id, sender.frameId);
      }
      return false;

    case 'TRANSLATE_BATCH': {
      const tabCtx = sender.tab?.title ? { title: sender.tab.title } : null;
      void controller
        .handleTranslateBatch(rawMessage, sender.tab?.id, tabCtx, sender.frameId)
        .then((resp) => sendResponse(resp));
      return true;
    }

    case 'TRANSLATE_CANCEL':
      controller.handleTranslateCancel(rawMessage.requestId, sender.tab?.id, sender.frameId);
      sendResponse({ ok: true });
      return false;

    case 'VOD_PROCESS_WINDOW': {
      const senderTabId = sender.tab?.id;
      if (senderTabId === undefined) {
        sendResponse({
          ok: false,
          errorCode: 'CANCELLED',
          error: '[SubPulse:Background] Missing sender tabId',
        } satisfies VodProcessWindowResponse);
        return false;
      }
      void controller
        .handleVodProcessWindow(
          senderTabId,
          sender.frameId ?? 0,
          rawMessage.request,
          sender.tab?.active,
          sender.tab?.url,
        )
        .then((resp) => sendResponse(resp))
        .catch(() =>
          sendResponse({
            ok: false,
            errorCode: 'TRANSCRIBE_FAILED',
            error: '[SubPulse:Background] VOD window processing failed',
          } satisfies VodProcessWindowResponse),
        );
      return true;
    }

    case 'VOD_CANCEL_TAB':
      if (sender.tab?.id !== undefined) {
        void controller.handleVodCancelTab(
          sender.tab.id,
          sender.frameId,
          rawMessage.beforeEpoch,
        );
      }
      sendResponse({ ok: true });
      return false;

    case 'GET_TAB_STATUS': {
      const targetTab = rawMessage.tabId ?? sender.tab?.id ?? 0;
      void (async () => {
        try {
          if (targetTab > 0) {
            void ensureContentInjected(targetTab);
          }
          const status = await controller.getTabStatusAsync(targetTab);
          sendResponse(status);
        } catch {
          sendResponse(controller.getTabStatus(targetTab));
        }
      })();
      return true;
    }

    case 'START_TAB_CAPTURE':
      void ensureContentInjected(rawMessage.tabId)
        .then(() => controller.handleStartCapture(rawMessage.tabId))
        .then((status) => sendResponse(status))
        .catch(() => sendResponse(controller.getTabStatus(rawMessage.tabId)));
      return true;

    case 'STOP_TAB_CAPTURE':
      void controller
        .handleStopCapture(rawMessage.tabId)
        .then((status) => sendResponse(status))
        .catch(() => sendResponse(controller.getTabStatus(rawMessage.tabId ?? 0)));
      return true;

    case 'OFFSCREEN_SUBTITLE_EVENT':
      void controller.handleOffscreenEvent(rawMessage.tabId, rawMessage.payload);
      return false;

    case 'OFFSCREEN_ERROR':
      void controller.handleOffscreenError(
        rawMessage.tabId,
        rawMessage.code,
        rawMessage.message,
      );
      return false;

    case 'CLEAR_TRANSLATION_CACHE':
      void controller
        .handleClearTranslationCache()
        .then((resp) => {
          if (resp.ok) {
            void chrome.tabs
              .query({})
              .then((tabs) => {
                for (const tab of tabs) {
                  if (tab.id !== undefined) {
                    void chrome.tabs
                      .sendMessage(tab.id, {
                        type: 'TRANSLATION_CACHE_CLEARED',
                      } satisfies RuntimeMessage)
                      .catch(() => {});
                  }
                }
              })
              .catch(() => {});
          }
          sendResponse(resp);
        })
        .catch(() => sendResponse({ ok: false }));
      return true;

    case 'GET_UPDATE_STATUS':
      void updateCheckService
        .getStatus()
        .then((status) => sendResponse(status))
        .catch(() => sendResponse(null));
      return true;

    case 'CHECK_FOR_UPDATES':
      void updateCheckService
        .checkForUpdates({ force: rawMessage.force === true })
        .then((status) => sendResponse(status))
        .catch(() => sendResponse(null));
      return true;

    default:
      return false;
  }
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local' || !(SETTINGS_STORAGE_KEY in changes)) {
    return;
  }
  const change = changes[SETTINGS_STORAGE_KEY];
  if (!change?.newValue) {
    return;
  }
  const next = sanitizeSettings(change.newValue);
  const snapshot = toContentSettingsSnapshot(next);
  clearResolvedCompatModelCache();
  clearThinkingCompatCache();
  void controller.handleExternalSettingsUpdate(next);

  void chrome.tabs
    .query({})
    .then((tabs) => {
      for (const tab of tabs) {
        if (tab.id !== undefined) {
          void chrome.tabs
            .sendMessage(tab.id, {
              type: 'HUD_SETTINGS_UPDATE',
              snapshot,
            } satisfies RuntimeMessage)
            .catch(() => {});
        }
      }
    })
    .catch(() => {});
});
