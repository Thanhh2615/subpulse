import {
  openVerifiedReleaseDownloadUtil,
  runCompanionOneClickUpdateService,
} from '../shared/companion-updater';
import { reloadExtensionSafely } from '../shared/runtime-actions';
import {
  SETTINGS_STORAGE_KEY,
  coerceMultilineText,
  loadSettings,
  sanitizeSettings,
  saveSettings,
} from '../shared/settings';
import { formatShortcutParts } from '../shared/shortcuts';
import { applyUiThemeMode } from '../shared/theme';
import type {
  RuntimeMessage,
  SetHudVisibilityResponse,
  SubPulseSettings,
  TabStatusResponse,
  UiTheme,
  UpdateStatusSnapshot,
} from '../shared/types';
import { isUpdateStatusSnapshotUtil } from '../shared/update-service';

function byId<T extends Element>(id: string, ctor: new () => T): T | null {
  const el = document.getElementById(id);
  return el instanceof ctor ? el : null;
}

function isTabStatus(value: unknown): value is TabStatusResponse {
  return (
    typeof value === 'object' &&
    value !== null &&
    'tabId' in value &&
    'capturing' in value &&
    'telemetryMode' in value
  );
}

function isSetHudVisibilityResponse(
  value: unknown,
): value is SetHudVisibilityResponse {
  return (
    typeof value === 'object' &&
    value !== null &&
    'ok' in value &&
    typeof value.ok === 'boolean' &&
    'hudVisible' in value &&
    typeof value.hudVisible === 'boolean'
  );
}

function resolveStatusTone(mode: string): 'ok' | 'accent' | 'warn' | 'neutral' {
  if (mode === 'LIVE' || mode === 'LOCAL') {
    return 'ok';
  }
  if (mode === 'SUB') {
    return 'accent';
  }
  if (mode === 'AUTH_REQUIRED' || mode === 'RECONNECTING') {
    return 'warn';
  }
  return 'neutral';
}

function updateThemeIcons(resolved: 'dark' | 'light'): void {
  const isDark = resolved === 'dark';
  const sunEl = document.getElementById('theme-icon-sun');
  const moonEl = document.getElementById('theme-icon-moon');
  if (sunEl) {
    sunEl.classList.toggle('hidden', !isDark);
    sunEl.toggleAttribute('hidden', !isDark);
  }
  if (moonEl) {
    moonEl.classList.toggle('hidden', isDark);
    moonEl.toggleAttribute('hidden', isDark);
  }
}

function getActiveModelName(settings: SubPulseSettings): string {
  switch (settings.audioProvider) {
    case 'gemini-live':
      return settings.geminiLiveModel;
    case 'gemini-audio-vad':
      return settings.geminiFlashModel;
    case 'deepgram-live':
      return 'nova-3';
    case 'groq-whisper':
      return settings.groqWhisperModel;
    case 'openai-whisper':
      return settings.openaiWhisperModel;
    case 'local-companion':
      return settings.localWhisperModel;
  }
}

async function getActiveTabId(): Promise<number | null> {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs[0]?.id ?? null;
}

function renderStatus(
  status: TabStatusResponse | null,
  captureBtn: HTMLButtonElement | null,
  statusPill: HTMLSpanElement | null,
  errorBanner: HTMLDivElement | null,
): void {
  const capturing = Boolean(status?.capturing);
  if (captureBtn) {
    captureBtn.setAttribute('data-capturing', String(capturing));
    captureBtn.className = capturing
      ? 'btn btn-danger grow'
      : 'btn btn-primary grow';
    captureBtn.textContent = capturing
      ? 'Dừng dịch âm thanh'
      : 'Bật dịch âm thanh tab';
  }
  if (statusPill) {
    const mode = status?.telemetryMode ?? 'IDLE';
    statusPill.setAttribute('data-mode', mode);
    const label =
      status?.latencyMs !== null && status?.latencyMs !== undefined
        ? `${mode} ${status.latencyMs}ms`
        : mode;
    const statusText = byId('status-text', HTMLSpanElement);
    const statusBar = byId('status-bar', HTMLSpanElement);
    if (statusBar) {
      statusBar.setAttribute('data-tone', resolveStatusTone(mode));
    }
    if (statusText) {
      statusText.textContent = label;
    } else {
      statusPill.textContent = label;
    }
  }
  if (errorBanner) {
    if (status?.lastError) {
      errorBanner.hidden = false;
      errorBanner.textContent = status.lastError;
    } else {
      errorBanner.hidden = true;
      errorBanner.textContent = '';
    }
  }
}

function renderFooterShortcuts(settings: SubPulseSettings): void {
  const host = byId('popup-shortcut-note', HTMLSpanElement);
  if (!host) {
    return;
  }
  host.textContent = '';
  const candidates: Array<{ combo: string; label: string }> = [
    { combo: settings.shortcuts.toggleTranslation, label: 'Dịch' },
    { combo: settings.shortcuts.toggleBilingual, label: 'Song ngữ' },
    { combo: settings.shortcuts.toggleHud, label: 'HUD' },
  ].filter((item) => formatShortcutParts(item.combo).length > 0);

  const visible = candidates.slice(0, 2);
  if (visible.length === 0) {
    const note = document.createElement('span');
    note.textContent = 'Phím tắt chưa gán';
    host.appendChild(note);
    return;
  }

  visible.forEach((item, idx) => {
    if (idx > 0) {
      const sep = document.createElement('span');
      sep.className = 'sep';
      sep.textContent = '·';
      host.appendChild(sep);
    }
    for (const part of formatShortcutParts(item.combo)) {
      const kbd = document.createElement('kbd');
      kbd.className = 'kbd-keycap';
      kbd.textContent = part;
      host.appendChild(kbd);
    }
    const lbl = document.createElement('span');
    lbl.textContent = item.label;
    host.appendChild(lbl);
  });
}

function renderQuickPromptState(settings: SubPulseSettings, syncTextarea = false): void {
  const toggleBtn = byId('quick-prompt-toggle-btn', HTMLButtonElement);
  const textarea = byId('quick-custom-prompt', HTMLTextAreaElement);
  const countEl = byId('quick-prompt-count', HTMLSpanElement);
  const hintEl = byId('quick-prompt-engine-hint', HTMLParagraphElement);
  const hasPrompt = settings.customSystemPrompt.trim().length > 0;

  if (toggleBtn) {
    toggleBtn.setAttribute('data-has-prompt', String(hasPrompt));
  }
  if (textarea && syncTextarea) {
    textarea.value = settings.customSystemPrompt;
  }
  if (countEl && textarea) {
    const cleanLen = coerceMultilineText(textarea.value, '', 1200).length;
    countEl.textContent = `${cleanLen} / 1200`;
  }
  if (hintEl) {
    const promptInactive =
      settings.textTranslator === 'google-free' &&
      settings.audioProvider !== 'gemini-live' &&
      settings.audioProvider !== 'gemini-audio-vad';
    hintEl.hidden = !promptInactive;
  }
}

function renderSettings(settings: SubPulseSettings, syncQuickPrompt = false): void {
  const resolved = applyUiThemeMode(settings.uiTheme);
  updateThemeIcons(resolved);

  const sourceEl = byId('source-lang', HTMLSelectElement);
  const targetEl = byId('target-lang', HTMLSelectElement);
  const providerEl = byId('audio-provider', HTMLSelectElement);
  const presetEl = byId('prompt-preset', HTMLSelectElement);
  if (sourceEl) sourceEl.value = settings.sourceLang;
  if (targetEl) targetEl.value = settings.targetLang;
  if (providerEl) providerEl.value = settings.audioProvider;
  if (presetEl) presetEl.value = settings.promptPreset;

  const modelLine = byId('active-model-line', HTMLDivElement);
  if (modelLine) {
    modelLine.textContent = `Model: ${getActiveModelName(settings)}`;
  }

  document.querySelectorAll<HTMLButtonElement>('.seg-btn').forEach((btn) => {
    const modeVal = btn.getAttribute('data-mode');
    btn.setAttribute('data-active', String(modeVal === settings.mode));
  });

  const biBtnEl = byId('toggle-bilingual', HTMLButtonElement);
  if (biBtnEl) {
    biBtnEl.setAttribute('data-active', String(settings.bilingual));
    biBtnEl.setAttribute('aria-pressed', String(settings.bilingual));
  }
  const hudBtnEl = byId('toggle-hud', HTMLButtonElement);
  if (hudBtnEl) {
    hudBtnEl.setAttribute('data-active', String(settings.hudVisible));
    hudBtnEl.setAttribute('aria-pressed', String(settings.hudVisible));
    hudBtnEl.textContent = settings.hudVisible ? 'Đang hiện HUD' : 'Hiện HUD';
  }
  const lockBtnEl = byId('toggle-lock', HTMLButtonElement);
  if (lockBtnEl) {
    lockBtnEl.setAttribute('data-active', String(settings.hudLocked));
    lockBtnEl.setAttribute('aria-pressed', String(settings.hudLocked));
  }
  const muteBtnEl = byId('toggle-mute-output', HTMLButtonElement);
  if (muteBtnEl) {
    muteBtnEl.setAttribute('data-active', String(settings.muteTabAudio));
    muteBtnEl.setAttribute('aria-pressed', String(settings.muteTabAudio));
  }
  renderQuickPromptState(settings, syncQuickPrompt);
  renderFooterShortcuts(settings);
}

function openOptionsSection(hash: string): void {
  const baseUrl = chrome.runtime.getURL('options.html');
  const fullUrl = `${baseUrl}${hash}`;
  if (typeof chrome.tabs?.query === 'function' && typeof chrome.tabs?.update === 'function') {
    void chrome.tabs
      .query({ url: `${baseUrl}*` })
      .then((tabs) => {
        const existing = tabs.find((tab) => typeof tab.id === 'number');
        if (existing?.id !== undefined) {
          return chrome.tabs.update(existing.id, { active: true, url: fullUrl });
        }
        return chrome.tabs.create({ url: fullUrl });
      })
      .catch(() => chrome.tabs.create({ url: fullUrl }));
    return;
  }
  void chrome.tabs.create({ url: fullUrl });
}

async function init(): Promise<void> {
  let settings = await loadSettings();
  const tabId = await getActiveTabId();

  const captureBtn = byId('capture-btn', HTMLButtonElement);
  const statusPill = byId('status-pill', HTMLSpanElement);
  const errorBanner = byId('error-banner', HTMLDivElement);
  const themeBtn = byId('theme-btn', HTMLButtonElement);
  const sourceEl = byId('source-lang', HTMLSelectElement);
  const targetEl = byId('target-lang', HTMLSelectElement);
  const providerEl = byId('audio-provider', HTMLSelectElement);
  const presetEl = byId('prompt-preset', HTMLSelectElement);
  const editPromptBtn = byId('edit-prompt-btn', HTMLButtonElement);
  const quickPromptToggleBtn = byId('quick-prompt-toggle-btn', HTMLButtonElement);
  const quickPromptDrawer = byId('quick-prompt-drawer', HTMLDivElement);
  const quickPromptTextarea = byId('quick-custom-prompt', HTMLTextAreaElement);
  const quickPromptApplyBtn = byId('quick-prompt-apply-btn', HTMLButtonElement);
  const quickPromptClearBtn = byId('quick-prompt-clear-btn', HTMLButtonElement);
  const quickPromptStatus = byId('quick-prompt-status', HTMLSpanElement);
  const biBtn = byId('toggle-bilingual', HTMLButtonElement);
  const hudBtn = byId('toggle-hud', HTMLButtonElement);
  const lockBtn = byId('toggle-lock', HTMLButtonElement);
  const muteOutputBtn = byId('toggle-mute-output', HTMLButtonElement);
  const optionsBtn = byId('open-options', HTMLButtonElement);
  const optionsIconBtn = byId('open-options-icon', HTMLButtonElement);
  const reloadExtBtn = byId('reload-extension-btn', HTMLButtonElement);
  const changeModelBtn = byId('change-model-btn', HTMLButtonElement);
  const updateBanner = document.getElementById('update-banner');
  const popupUpdateTitle = byId('popup-update-title', HTMLSpanElement);
  const popupUpdateBtn = byId('popup-update-btn', HTMLButtonElement);
  const popupUpdateDownloadBtn = byId('popup-update-download-btn', HTMLButtonElement);
  const popupUpdateDetailsBtn = byId('popup-update-details-btn', HTMLButtonElement);
  const popupUpdateStatus = byId('popup-update-status', HTMLDivElement);

  renderSettings(settings, true);

  let latestUpdateSnapshot: UpdateStatusSnapshot | null = null;
  let updateInProgress = false;

  const renderUpdateBanner = (snapshot: UpdateStatusSnapshot | null): void => {
    latestUpdateSnapshot = snapshot;
    if (!updateBanner) {
      return;
    }
    if (!snapshot || !snapshot.hasUpdate || !snapshot.latestVersion) {
      updateBanner.hidden = true;
      return;
    }
    updateBanner.hidden = false;
    if (popupUpdateTitle) {
      popupUpdateTitle.textContent = `Đã có bản v${snapshot.latestVersion}`;
    }
  };

  const setPopupUpdateStatus = (
    text: string | null,
    tone: 'neutral' | 'warn' | 'ok' = 'neutral',
  ): void => {
    if (!popupUpdateStatus) {
      return;
    }
    if (!text) {
      popupUpdateStatus.hidden = true;
      popupUpdateStatus.textContent = '';
      popupUpdateStatus.removeAttribute('data-tone');
      return;
    }
    popupUpdateStatus.hidden = false;
    popupUpdateStatus.setAttribute('data-tone', tone);
    popupUpdateStatus.textContent = text;
  };

  void chrome.runtime
    .sendMessage({ type: 'GET_UPDATE_STATUS' } satisfies RuntimeMessage)
    .then((resp: unknown) => {
      if (isUpdateStatusSnapshotUtil(resp)) {
        renderUpdateBanner(resp);
      }
    })
    .catch(() => {});

  popupUpdateDetailsBtn?.addEventListener('click', () => {
    openOptionsSection('#updates');
  });

  popupUpdateDownloadBtn?.addEventListener('click', () => {
    void openVerifiedReleaseDownloadUtil(latestUpdateSnapshot);
  });

  popupUpdateBtn?.addEventListener('click', () => {
    if (updateInProgress || !latestUpdateSnapshot?.hasUpdate) {
      return;
    }
    updateInProgress = true;
    popupUpdateBtn.disabled = true;
    popupUpdateBtn.textContent = 'Đang cập nhật...';
    setPopupUpdateStatus('Đang kiểm tra kết nối Local Companion...', 'neutral');

    void runCompanionOneClickUpdateService(settings, {
      onProgress: (stageText) => {
        setPopupUpdateStatus(stageText, 'neutral');
      },
    })
      .then((outcome) => {
        if (outcome.status === 'updated') {
          setPopupUpdateStatus(outcome.message, 'ok');
          return;
        }
        setPopupUpdateStatus(outcome.message, 'warn');
        if (popupUpdateDownloadBtn) {
          popupUpdateDownloadBtn.hidden = false;
        }
      })
      .catch(() => {
        setPopupUpdateStatus(
          'Không thể hoàn tất cập nhật tự động. Bạn có thể tải gói ZIP trực tiếp.',
          'warn',
        );
        if (popupUpdateDownloadBtn) {
          popupUpdateDownloadBtn.hidden = false;
        }
      })
      .finally(() => {
        updateInProgress = false;
        popupUpdateBtn.disabled = false;
        popupUpdateBtn.textContent = 'Cập nhật';
      });
  });

  let captureActionPending = false;
  let followUpRefreshTimer: ReturnType<typeof setTimeout> | null = null;

  const refreshStatus = async (): Promise<TabStatusResponse | null> => {
    if (tabId === null) {
      renderStatus(null, captureBtn, statusPill, errorBanner);
      return null;
    }
    const resp: unknown = await chrome.runtime
      .sendMessage({ type: 'GET_TAB_STATUS', tabId } satisfies RuntimeMessage)
      .catch(() => null);
    const parsed = isTabStatus(resp) ? resp : null;
    renderStatus(parsed, captureBtn, statusPill, errorBanner);
    return parsed;
  };

  const scheduleStatusRefreshAfterSwitch = (): void => {
    if (followUpRefreshTimer) {
      clearTimeout(followUpRefreshTimer);
    }
    followUpRefreshTimer = setTimeout(() => {
      followUpRefreshTimer = null;
      if (captureActionPending) {
        return;
      }
      void refreshStatus().then((st) => {
        currentStatus = st;
      });
    }, 350);
  };

  let currentStatus = await refreshStatus();

  themeBtn?.addEventListener('click', () => {
    const activeTheme = document.documentElement.getAttribute('data-theme');
    const nextTheme: UiTheme = activeTheme === 'dark' ? 'light' : 'dark';
    const resolved = applyUiThemeMode(nextTheme);
    updateThemeIcons(resolved);
    void saveSettings({ uiTheme: nextTheme }).then((saved) => {
      settings = saved;
    });
  });

  reloadExtBtn?.addEventListener('click', () => {
    reloadExtBtn.disabled = true;
    void reloadExtensionSafely();
  });

  captureBtn?.addEventListener('click', () => {
    if (tabId === null || captureActionPending) {
      return;
    }
    captureActionPending = true;
    captureBtn.disabled = true;
    const capturing = Boolean(currentStatus?.capturing);
    captureBtn.textContent = capturing ? 'Đang dừng...' : 'Đang kết nối...';
    const msg: RuntimeMessage = capturing
      ? { type: 'STOP_TAB_CAPTURE', tabId }
      : { type: 'START_TAB_CAPTURE', tabId };

    void (async () => {
      try {
        if (!capturing && !settings.enabled) {
          settings = await saveSettings({ enabled: true });
        }
        const resp: unknown = await chrome.runtime.sendMessage(msg).catch(() => null);
        currentStatus = isTabStatus(resp) ? resp : await refreshStatus();
        renderStatus(currentStatus, captureBtn, statusPill, errorBanner);
      } finally {
        captureActionPending = false;
        captureBtn.disabled = false;
      }
    })();
  });

  document.querySelectorAll<HTMLButtonElement>('.seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextMode = btn.getAttribute('data-mode');
      if (nextMode !== 'auto' && nextMode !== 'subtitles' && nextMode !== 'audio') {
        return;
      }
      const sanitized = sanitizeSettings({ ...settings, mode: nextMode });
      void saveSettings({ mode: sanitized.mode }).then((saved) => {
        settings = saved;
        renderSettings(settings);
        scheduleStatusRefreshAfterSwitch();
      });
    });
  });

  sourceEl?.addEventListener('change', () => {
    void saveSettings({ sourceLang: sourceEl.value }).then((saved) => {
      settings = saved;
      scheduleStatusRefreshAfterSwitch();
    });
  });

  targetEl?.addEventListener('change', () => {
    void saveSettings({ targetLang: targetEl.value }).then((saved) => {
      settings = saved;
      scheduleStatusRefreshAfterSwitch();
    });
  });

  providerEl?.addEventListener('change', () => {
    const provider = sanitizeSettings({
      ...settings,
      audioProvider: providerEl.value,
    }).audioProvider;
    void saveSettings({ audioProvider: provider }).then((saved) => {
      settings = saved;
      renderSettings(settings);
      scheduleStatusRefreshAfterSwitch();
    });
  });

  presetEl?.addEventListener('change', () => {
    const promptPreset = sanitizeSettings({
      ...settings,
      promptPreset: presetEl.value,
    }).promptPreset;
    void saveSettings({ promptPreset }).then((saved) => {
      settings = saved;
      renderSettings(settings);
      scheduleStatusRefreshAfterSwitch();
    });
  });

  biBtn?.addEventListener('click', () => {
    void saveSettings({ bilingual: !settings.bilingual }).then((saved) => {
      settings = saved;
      renderSettings(settings);
    });
  });

  let transientUiError: string | null = null;

  const renderPopupError = (statusError: string | null): void => {
    if (!errorBanner) {
      return;
    }
    const text = transientUiError ?? statusError;
    if (text) {
      errorBanner.hidden = false;
      errorBanner.textContent = text;
    } else {
      errorBanner.hidden = true;
      errorBanner.textContent = '';
    }
  };

  hudBtn?.addEventListener('click', () => {
    const nextVisible = !settings.hudVisible;
    transientUiError = null;
    if (tabId === null) {
      void saveSettings({ hudVisible: nextVisible }).then((saved) => {
        settings = saved;
        renderSettings(settings);
      });
      return;
    }
    void chrome.runtime
      .sendMessage({
        type: 'SET_HUD_VISIBILITY',
        tabId,
        visible: nextVisible,
        reveal: nextVisible,
      } satisfies RuntimeMessage)
      .then((resp: unknown) => {
        if (isSetHudVisibilityResponse(resp)) {
          settings = { ...settings, hudVisible: resp.hudVisible };
          renderSettings(settings);
          transientUiError = !resp.ok && resp.error ? resp.error : null;
          renderPopupError(currentStatus?.lastError ?? null);
          return;
        }
        return saveSettings({ hudVisible: nextVisible }).then((saved) => {
          settings = saved;
          renderSettings(settings);
        });
      })
      .catch(() => {
        void saveSettings({ hudVisible: nextVisible }).then((saved) => {
          settings = saved;
          renderSettings(settings);
        });
      });
  });

  lockBtn?.addEventListener('click', () => {
    void saveSettings({ hudLocked: !settings.hudLocked }).then((saved) => {
      settings = saved;
      renderSettings(settings);
    });
  });

  muteOutputBtn?.addEventListener('click', () => {
    void saveSettings({ muteTabAudio: !settings.muteTabAudio }).then((saved) => {
      settings = saved;
      renderSettings(settings);
    });
  });

  let quickStatusTimer: ReturnType<typeof setTimeout> | null = null;
  const flashQuickPromptStatus = (text: string): void => {
    if (!quickPromptStatus) {
      return;
    }
    if (quickStatusTimer !== null) {
      clearTimeout(quickStatusTimer);
    }
    quickPromptStatus.hidden = false;
    quickPromptStatus.textContent = text;
    quickStatusTimer = setTimeout(() => {
      quickStatusTimer = null;
      quickPromptStatus.hidden = true;
      quickPromptStatus.textContent = '';
    }, 1800);
  };

  quickPromptToggleBtn?.addEventListener('click', () => {
    if (!quickPromptDrawer) {
      return;
    }
    const willOpen = quickPromptDrawer.hidden;
    quickPromptDrawer.hidden = !willOpen;
    quickPromptToggleBtn.setAttribute('aria-expanded', String(willOpen));
    if (willOpen) {
      renderQuickPromptState(settings, true);
      quickPromptTextarea?.focus();
    }
  });

  quickPromptTextarea?.addEventListener('input', () => {
    renderQuickPromptState(settings, false);
  });

  quickPromptApplyBtn?.addEventListener('click', () => {
    const cleaned = coerceMultilineText(quickPromptTextarea?.value ?? '', '', 1200);
    void saveSettings({ customSystemPrompt: cleaned }).then((saved) => {
      settings = saved;
      renderSettings(settings, true);
      flashQuickPromptStatus('Đã áp dụng');
      scheduleStatusRefreshAfterSwitch();
    });
  });

  quickPromptClearBtn?.addEventListener('click', () => {
    if (quickPromptTextarea) {
      quickPromptTextarea.value = '';
    }
    void saveSettings({ customSystemPrompt: '' }).then((saved) => {
      settings = saved;
      renderSettings(settings, true);
      flashQuickPromptStatus('Đã xóa');
      scheduleStatusRefreshAfterSwitch();
    });
  });

  optionsBtn?.addEventListener('click', () => {
    void chrome.runtime.openOptionsPage();
  });
  optionsIconBtn?.addEventListener('click', () => {
    void chrome.runtime.openOptionsPage();
  });
  changeModelBtn?.addEventListener('click', () => {
    openOptionsSection('#engines');
  });
  editPromptBtn?.addEventListener('click', () => {
    openOptionsSection('#context');
  });

  const onStorageChanged = (
    changes: Record<string, chrome.storage.StorageChange>,
    areaName: string,
  ): void => {
    if (areaName !== 'local' || !(SETTINGS_STORAGE_KEY in changes)) {
      return;
    }
    const nextRaw = changes[SETTINGS_STORAGE_KEY]?.newValue;
    if (!nextRaw) {
      return;
    }
    settings = sanitizeSettings(nextRaw);
    const drawerOpen = Boolean(quickPromptDrawer && !quickPromptDrawer.hidden);
    renderSettings(settings, !drawerOpen);
  };
  chrome.storage?.onChanged?.addListener?.(onStorageChanged);

  const statusTimer = setInterval(() => {
    if (!captureActionPending) {
      void refreshStatus().then((st) => {
        currentStatus = st;
        if (transientUiError) {
          renderPopupError(st?.lastError ?? null);
        }
      });
    }
  }, 1500);

  window.addEventListener(
    'unload',
    () => {
      clearInterval(statusTimer);
      chrome.storage?.onChanged?.removeListener?.(onStorageChanged);
      if (quickStatusTimer !== null) {
        clearTimeout(quickStatusTimer);
        quickStatusTimer = null;
      }
      if (followUpRefreshTimer) {
        clearTimeout(followUpRefreshTimer);
        followUpRefreshTimer = null;
      }
    },
    { once: true },
  );
}

void init();
