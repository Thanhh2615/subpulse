import { loadSettings, sanitizeSettings, saveSettings } from '../shared/settings';
import { applyUiThemeMode } from '../shared/theme';
import type {
  RuntimeMessage,
  SubPulseSettings,
  TabStatusResponse,
  UiTheme,
} from '../shared/types';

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
  document.getElementById('theme-icon-sun')?.classList.toggle('hidden', !isDark);
  document.getElementById('theme-icon-moon')?.classList.toggle('hidden', isDark);
}

function getActiveModelName(settings: SubPulseSettings): string {
  switch (settings.audioProvider) {
    case 'gemini-live':
      return settings.geminiLiveModel;
    case 'gemini-audio-vad':
      return settings.geminiFlashModel;
    case 'deepgram-live':
      return 'nova-2';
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

function renderSettings(settings: SubPulseSettings): void {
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

  byId('toggle-bilingual', HTMLButtonElement)?.setAttribute(
    'data-active',
    String(settings.bilingual),
  );
  byId('toggle-hud', HTMLButtonElement)?.setAttribute(
    'data-active',
    String(settings.hudVisible),
  );
  byId('toggle-lock', HTMLButtonElement)?.setAttribute(
    'data-active',
    String(settings.hudLocked),
  );
  byId('toggle-mute-output', HTMLButtonElement)?.setAttribute(
    'data-active',
    String(settings.muteTabAudio),
  );
}

function openOptionsSection(hash: string): void {
  const url = chrome.runtime.getURL(`options.html${hash}`);
  void chrome.tabs.create({ url });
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
  const biBtn = byId('toggle-bilingual', HTMLButtonElement);
  const hudBtn = byId('toggle-hud', HTMLButtonElement);
  const lockBtn = byId('toggle-lock', HTMLButtonElement);
  const muteOutputBtn = byId('toggle-mute-output', HTMLButtonElement);
  const optionsBtn = byId('open-options', HTMLButtonElement);
  const optionsIconBtn = byId('open-options-icon', HTMLButtonElement);
  const changeModelBtn = byId('change-model-btn', HTMLButtonElement);

  renderSettings(settings);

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

  captureBtn?.addEventListener('click', () => {
    if (tabId === null) {
      return;
    }
    const capturing = Boolean(currentStatus?.capturing);
    const msg: RuntimeMessage = capturing
      ? { type: 'STOP_TAB_CAPTURE', tabId }
      : { type: 'START_TAB_CAPTURE', tabId };

    void (async () => {
      if (!capturing && !settings.enabled) {
        settings = await saveSettings({ enabled: true });
      }
      const resp: unknown = await chrome.runtime.sendMessage(msg).catch(() => null);
      currentStatus = isTabStatus(resp) ? resp : null;
      renderStatus(currentStatus, captureBtn, statusPill, errorBanner);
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
      });
    });
  });

  sourceEl?.addEventListener('change', () => {
    void saveSettings({ sourceLang: sourceEl.value }).then((saved) => {
      settings = saved;
    });
  });

  targetEl?.addEventListener('change', () => {
    void saveSettings({ targetLang: targetEl.value }).then((saved) => {
      settings = saved;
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
    });
  });

  biBtn?.addEventListener('click', () => {
    void saveSettings({ bilingual: !settings.bilingual }).then((saved) => {
      settings = saved;
      renderSettings(settings);
    });
  });

  hudBtn?.addEventListener('click', () => {
    void saveSettings({ hudVisible: !settings.hudVisible }).then((saved) => {
      settings = saved;
      renderSettings(settings);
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

  setInterval(() => {
    void refreshStatus().then((st) => {
      currentStatus = st;
    });
  }, 1500);
}

void init();
