import { sanitizePageContext } from '../core/prompt-builder';
import { createTextTranslator } from '../providers/text-translator';
import {
  SETTINGS_STORAGE_KEY,
  loadSettings,
  sanitizeSettings,
  saveSettings,
  toContentSettingsSnapshot,
} from '../shared/settings';
import type { RuntimeMessage } from '../shared/types';
import { createBackgroundController } from './controller';
import { createIndexedDbTranslationCache } from './translation-cache';

const translationCache = createIndexedDbTranslationCache({ maxEntries: 4000 });

let offscreenCreating: Promise<void> | null = null;

async function ensureOffscreenDocument(): Promise<void> {
  const offscreenUrl = chrome.runtime.getURL('offscreen.html');
  const contexts = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    documentUrls: [offscreenUrl],
  });
  if (contexts.length > 0) {
    return;
  }

  if (offscreenCreating) {
    await offscreenCreating;
    return;
  }

  offscreenCreating = chrome.offscreen
    .createDocument({
      url: 'offscreen.html',
      reasons: [chrome.offscreen.Reason.USER_MEDIA],
      justification:
        'Capture active tab audio at 16kHz PCM for ultra-low-latency live subtitle translation.',
    })
    .finally(() => {
      offscreenCreating = null;
    });

  await offscreenCreating;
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

function isRuntimeMessage(value: unknown): value is RuntimeMessage {
  return typeof value === 'object' && value !== null && 'type' in value;
}

function isInjectableWebUrl(url?: string): boolean {
  return Boolean(url && (url.startsWith('http://') || url.startsWith('https://')));
}

async function ensureContentInjected(tabId: number): Promise<void> {
  if (tabId <= 0 || controller.getTabStatus(tabId).activeFrameId !== null) {
    return;
  }
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!isInjectableWebUrl(tab.url)) {
      return;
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
  } catch {
    // Ignore restricted chrome:// or cross-origin frame injection failures
  }
}

const controller = createBackgroundController({
  loadSettings,
  saveSettings,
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
    await chrome.runtime
      .sendMessage({
        type: 'OFFSCREEN_UPDATE_SETTINGS',
        settings,
        pageContext,
      } satisfies RuntimeMessage)
      .catch(() => {});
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
  ) {
    const translator = createTextTranslator(settings, { pageContext });
    return translator.translateBatch(items, {
      sourceLang,
      targetLang,
      contextLines,
      contextPairs,
    });
  },
  translationCache,
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void controller.handleTabRemoved(tabId);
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
        .handleTranslateBatch(rawMessage, sender.tab?.id, tabCtx)
        .then((resp) => sendResponse(resp));
      return true;
    }

    case 'GET_TAB_STATUS': {
      const targetTab = rawMessage.tabId ?? sender.tab?.id ?? 0;
      if (targetTab > 0) {
        void ensureContentInjected(targetTab);
      }
      sendResponse(controller.getTabStatus(targetTab));
      return false;
    }

    case 'START_TAB_CAPTURE':
      void ensureContentInjected(rawMessage.tabId)
        .then(() => controller.handleStartCapture(rawMessage.tabId))
        .then((status) => sendResponse(status));
      return true;

    case 'STOP_TAB_CAPTURE':
      void controller
        .handleStopCapture(rawMessage.tabId)
        .then((status) => sendResponse(status));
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
        .then((resp) => sendResponse(resp))
        .catch(() => sendResponse({ ok: false }));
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
