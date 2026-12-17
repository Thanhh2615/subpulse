import { PROMPT_PRESETS } from '../core/prompt-builder';
import {
  fetchProviderModels,
  loadModelCache,
  saveModelCache,
  type ModelCacheMap,
  type ModelVendor,
} from '../providers/model-fetcher';
import {
  isRecord,
  loadSettings,
  sanitizeSettings,
  saveSettings,
} from '../shared/settings';
import { applyUiThemeMode } from '../shared/theme';
import type {
  PromptPresetId,
  RuntimeMessage,
  SubPulseSettings,
  UiTheme,
} from '../shared/types';
import { testProviderConnection } from './connection-tester';
import {
  ALL_PICKERS,
  CUSTOM_OPTION_VALUE,
  GEMINI_FLASH_FIELD,
  GEMINI_LIVE_FIELD,
  GROQ_WHISPER_FIELD,
  LOCAL_WHISPER_FIELD,
  OAI_COMPAT_FIELD,
  OPENAI_WHISPER_FIELD,
  populateModelSelect,
  readModelValue,
  type ModelPickerField,
} from './model-picker';
import {
  elById,
  isPromptPresetId,
  setInputValue,
  setSelectValue,
  setTextareaValue,
  updateHudPreview,
  updatePromptPreview,
} from './previews';

type SectionId = 'engines' | 'context' | 'hud' | 'latency' | 'companion' | 'shortcuts';

interface SectionMeta {
  readonly title: string;
  readonly sub: string;
}

const SECTION_META: Readonly<Record<SectionId, SectionMeta>> = {
  engines: {
    title: 'Engine & Model',
    sub: 'Kết nối API và tải danh sách model tự động',
  },
  context: {
    title: 'Ngữ cảnh & Prompt',
    sub: 'Tùy biến phong cách dịch, bộ nhớ thoại song ngữ và bảng thuật ngữ',
  },
  hud: {
    title: 'Giao diện HUD',
    sub: 'Tinh chỉnh kiểu nền, cỡ chữ và vị trí xem trước 16:9',
  },
  latency: {
    title: 'Tối ưu tốc độ',
    sub: 'Tham số Micro-VAD, đón đầu phụ đề và Silent Monitor',
  },
  companion: {
    title: 'Local Companion',
    sub: 'Chạy Faster-Whisper cục bộ qua loopback WebSocket 127.0.0.1',
  },
  shortcuts: {
    title: 'Phím tắt',
    sub: 'Điều khiển HUD nhanh ngay trong lúc xem phim',
  },
};

function isSectionId(value: string | null): value is SectionId {
  return (
    value === 'engines' ||
    value === 'context' ||
    value === 'hud' ||
    value === 'latency' ||
    value === 'companion' ||
    value === 'shortcuts'
  );
}

function applyUiTheme(choice: UiTheme): void {
  applyUiThemeMode(choice);
  document.querySelectorAll<HTMLButtonElement>('[data-theme-choice]').forEach((btn) => {
    btn.classList.toggle('active', btn.getAttribute('data-theme-choice') === choice);
  });
}

function populateForm(settings: SubPulseSettings, cache: ModelCacheMap): void {
  setSelectValue('audio-provider', settings.audioProvider);
  setSelectValue('text-translator', settings.textTranslator);
  setSelectValue('hud-backdrop', settings.hudBackdrop);

  setInputValue('key-gemini', settings.keys.geminiApiKey);
  setInputValue('key-deepgram', settings.keys.deepgramApiKey);
  setInputValue('key-groq', settings.keys.groqApiKey);
  setInputValue('key-openai', settings.keys.openaiApiKey);
  setInputValue('key-oai-base', settings.keys.openaiCompatibleBaseUrl);
  setInputValue('key-oai-compat', settings.keys.openaiCompatibleApiKey);
  setInputValue('key-local-token', settings.keys.localToken);

  populateModelSelect(GEMINI_LIVE_FIELD, cache, settings.geminiLiveModel);
  populateModelSelect(GEMINI_FLASH_FIELD, cache, settings.geminiFlashModel);
  populateModelSelect(GROQ_WHISPER_FIELD, cache, settings.groqWhisperModel);
  populateModelSelect(OPENAI_WHISPER_FIELD, cache, settings.openaiWhisperModel);
  populateModelSelect(OAI_COMPAT_FIELD, cache, settings.keys.openaiCompatibleModel);
  populateModelSelect(LOCAL_WHISPER_FIELD, cache, settings.localWhisperModel);

  setInputValue('vad-pause-ms', settings.vadPauseMs);
  setInputValue('vad-max-ms', settings.vadMaxSegmentMs);
  setInputValue('lookahead-sec', settings.lookaheadSeconds);
  setInputValue('backpressure-max', settings.backpressureMax);
  setInputValue('hud-font-px', settings.fontSizePx);
  setInputValue('hud-opacity', settings.hudOpacity);
  setInputValue('hud-fade-ms', settings.hudAutoFadeMs);
  setInputValue('hud-pos-y', settings.hudPosYPercent);
  setInputValue('local-host', settings.localHost);
  setInputValue('local-port', settings.localPort);

  const biCheck = elById('hud-bilingual', HTMLInputElement);
  if (biCheck) biCheck.checked = settings.bilingual;

  const hideNativeCheck = elById('hud-hide-native-cc', HTMLInputElement);
  if (hideNativeCheck) hideNativeCheck.checked = settings.hideNativeCaptions;

  const muteCheck = elById('mute-tab-audio', HTMLInputElement);
  if (muteCheck) muteCheck.checked = settings.muteTabAudio;

  setSelectValue('prompt-preset', settings.promptPreset);
  setTextareaValue('custom-system-prompt', settings.customSystemPrompt);
  setTextareaValue('glossary-text', settings.glossaryText);
  const autoPageCheck = elById('auto-page-context', HTMLInputElement);
  if (autoPageCheck) autoPageCheck.checked = settings.autoPageContext;
  setInputValue('context-window-size', settings.contextWindowSize);

  const providerPill = elById('active-provider-pill', HTMLSpanElement);
  if (providerPill) providerPill.textContent = settings.audioProvider;

  applyUiTheme(settings.uiTheme);
  updateHudPreview();
  updatePromptPreview();
}

function mergeOptionsDraft(base: SubPulseSettings, activeTheme: UiTheme): SubPulseSettings {
  return sanitizeSettings({
    ...base,
    uiTheme: activeTheme,
    audioProvider: elById('audio-provider', HTMLSelectElement)?.value ?? base.audioProvider,
    textTranslator: elById('text-translator', HTMLSelectElement)?.value ?? base.textTranslator,
    promptPreset: elById('prompt-preset', HTMLSelectElement)?.value ?? base.promptPreset,
    customSystemPrompt:
      elById('custom-system-prompt', HTMLTextAreaElement)?.value ?? base.customSystemPrompt,
    glossaryText: elById('glossary-text', HTMLTextAreaElement)?.value ?? base.glossaryText,
    autoPageContext:
      elById('auto-page-context', HTMLInputElement)?.checked ?? base.autoPageContext,
    contextWindowSize:
      elById('context-window-size', HTMLInputElement)?.value ?? base.contextWindowSize,
    hudBackdrop: elById('hud-backdrop', HTMLSelectElement)?.value ?? base.hudBackdrop,
    bilingual: elById('hud-bilingual', HTMLInputElement)?.checked ?? base.bilingual,
    hideNativeCaptions:
      elById('hud-hide-native-cc', HTMLInputElement)?.checked ??
      base.hideNativeCaptions,
    muteTabAudio: elById('mute-tab-audio', HTMLInputElement)?.checked ?? base.muteTabAudio,
    geminiLiveModel: readModelValue(GEMINI_LIVE_FIELD, base.geminiLiveModel),
    geminiFlashModel: readModelValue(GEMINI_FLASH_FIELD, base.geminiFlashModel),
    groqWhisperModel: readModelValue(GROQ_WHISPER_FIELD, base.groqWhisperModel),
    openaiWhisperModel: readModelValue(OPENAI_WHISPER_FIELD, base.openaiWhisperModel),
    localWhisperModel: readModelValue(LOCAL_WHISPER_FIELD, base.localWhisperModel),
    vadPauseMs: elById('vad-pause-ms', HTMLInputElement)?.value,
    vadMaxSegmentMs: elById('vad-max-ms', HTMLInputElement)?.value,
    lookaheadSeconds: elById('lookahead-sec', HTMLInputElement)?.value,
    backpressureMax: elById('backpressure-max', HTMLInputElement)?.value,
    fontSizePx: elById('hud-font-px', HTMLInputElement)?.value,
    hudOpacity: elById('hud-opacity', HTMLInputElement)?.value,
    hudAutoFadeMs: elById('hud-fade-ms', HTMLInputElement)?.value,
    hudPosYPercent: elById('hud-pos-y', HTMLInputElement)?.value,
    localHost: elById('local-host', HTMLInputElement)?.value,
    localPort: elById('local-port', HTMLInputElement)?.value,
    keys: {
      geminiApiKey: elById('key-gemini', HTMLInputElement)?.value ?? '',
      deepgramApiKey: elById('key-deepgram', HTMLInputElement)?.value ?? '',
      groqApiKey: elById('key-groq', HTMLInputElement)?.value ?? '',
      openaiApiKey: elById('key-openai', HTMLInputElement)?.value ?? '',
      openaiCompatibleBaseUrl: elById('key-oai-base', HTMLInputElement)?.value ?? '',
      openaiCompatibleModel: readModelValue(
        OAI_COMPAT_FIELD,
        base.keys.openaiCompatibleModel,
      ),
      openaiCompatibleApiKey: elById('key-oai-compat', HTMLInputElement)?.value ?? '',
      localToken: elById('key-local-token', HTMLInputElement)?.value ?? '',
    },
  });
}

function showFeedback(
  elIdStr: string,
  ok: boolean | null,
  text: string,
): void {
  const el = document.getElementById(elIdStr);
  if (!el) {
    return;
  }
  el.hidden = false;
  if (ok === null) {
    el.removeAttribute('data-ok');
  } else {
    el.setAttribute('data-ok', String(ok));
  }
  el.textContent = text;
}

function switchSection(sectionId: SectionId): void {
  const meta = SECTION_META[sectionId];
  const titleEl = document.getElementById('page-title');
  const subEl = document.getElementById('page-sub');
  if (titleEl) titleEl.textContent = meta.title;
  if (subEl) subEl.textContent = meta.sub;

  document.querySelectorAll<HTMLButtonElement>('.navitem').forEach((btn) => {
    btn.classList.toggle('active', btn.getAttribute('data-section') === sectionId);
  });
  document.querySelectorAll<HTMLElement>('.panel-view').forEach((panel) => {
    panel.classList.toggle('active', panel.getAttribute('data-panel') === sectionId);
  });
}

function parseInitialSection(): SectionId {
  const hash = window.location.hash.replace(/^#/, '');
  return isSectionId(hash) ? hash : 'engines';
}

async function init(): Promise<void> {
  let settings = await loadSettings();
  let modelCache = await loadModelCache();
  let activeTheme: UiTheme = settings.uiTheme;

  populateForm(settings, modelCache);
  switchSection(parseInitialSection());

  const sidebar = document.getElementById('sidebar');
  const railToggle = document.getElementById('rail-toggle');
  railToggle?.addEventListener('click', () => {
    sidebar?.classList.toggle('collapsed');
  });

  document.querySelectorAll<HTMLButtonElement>('.navitem').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.getAttribute('data-section');
      if (isSectionId(target)) {
        switchSection(target);
        window.history.replaceState(null, '', `#${target}`);
      }
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-theme-choice]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.getAttribute('data-theme-choice');
      if (next !== 'system' && next !== 'light' && next !== 'dark') {
        return;
      }
      activeTheme = next;
      applyUiTheme(activeTheme);
      void saveSettings({ uiTheme: activeTheme }).then((saved) => {
        settings = saved;
      });
    });
  });

  document.querySelectorAll<HTMLButtonElement>('.reveal-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetId = btn.getAttribute('data-reveal-for');
      if (!targetId) {
        return;
      }
      const input = elById(targetId, HTMLInputElement);
      if (!input) {
        return;
      }
      const nextType = input.type === 'password' ? 'text' : 'password';
      input.type = nextType;
      btn.textContent = nextType === 'password' ? 'Hiện' : 'Ẩn';
    });
  });

  for (const picker of ALL_PICKERS) {
    const sel = elById(picker.selectId, HTMLSelectElement);
    const customInput = elById(picker.customInputId, HTMLInputElement);
    sel?.addEventListener('change', () => {
      if (customInput) {
        customInput.hidden = sel.value !== CUSTOM_OPTION_VALUE;
      }
    });
  }

  for (const hudControlId of [
    'hud-backdrop',
    'hud-font-px',
    'hud-opacity',
    'hud-pos-y',
    'hud-bilingual',
  ]) {
    document.getElementById(hudControlId)?.addEventListener('input', updateHudPreview);
    document.getElementById(hudControlId)?.addEventListener('change', updateHudPreview);
  }

  for (const ctxControlId of [
    'prompt-preset',
    'custom-system-prompt',
    'glossary-text',
    'auto-page-context',
    'context-window-size',
    'text-translator',
  ]) {
    document.getElementById(ctxControlId)?.addEventListener('input', updatePromptPreview);
    document.getElementById(ctxControlId)?.addEventListener('change', updatePromptPreview);
  }

  document.getElementById('insert-sample-prompt-btn')?.addEventListener('click', () => {
    const presetRaw = elById('prompt-preset', HTMLSelectElement)?.value;
    const presetId: PromptPresetId = isPromptPresetId(presetRaw) ? presetRaw : 'cinema';
    const area = elById('custom-system-prompt', HTMLTextAreaElement);
    if (area) {
      area.value = PROMPT_PRESETS[presetId].samplePrompt;
      updatePromptPreview();
    }
  });

  document.getElementById('clear-custom-prompt-btn')?.addEventListener('click', () => {
    const area = elById('custom-system-prompt', HTMLTextAreaElement);
    if (area) {
      area.value = '';
      updatePromptPreview();
    }
  });

  const audioSel = elById('audio-provider', HTMLSelectElement);
  audioSel?.addEventListener('change', () => {
    const pill = elById('active-provider-pill', HTMLSpanElement);
    if (pill) pill.textContent = audioSel.value;
  });

  const handleSave = async (): Promise<void> => {
    const latest = await loadSettings();
    const draft = mergeOptionsDraft(latest, activeTheme);
    const saved = await saveSettings(draft);
    settings = saved;
    populateForm(saved, modelCache);
    const status = document.getElementById('save-status');
    const statusBar = document.getElementById('save-status-bar');
    if (status) {
      status.textContent = 'Đã lưu';
      statusBar?.setAttribute('data-tone', 'ok');
      setTimeout(() => {
        status.textContent = 'Sẵn sàng';
        statusBar?.setAttribute('data-tone', 'accent');
      }, 2000);
    }
  };

  document.getElementById('save-btn')?.addEventListener('click', () => {
    void handleSave();
  });

  const runFetch = async (
    vendor: ModelVendor,
    buttonId: string,
    statusId: string,
    fieldsToRefresh: readonly ModelPickerField[],
    currentValues: readonly string[],
  ): Promise<void> => {
    const btn = elById(buttonId, HTMLButtonElement);
    if (btn) btn.disabled = true;
    showFeedback(statusId, null, 'Đang tải danh sách model...');

    const latest = await loadSettings();
    const draft = mergeOptionsDraft(latest, activeTheme);
    const result = await fetchProviderModels(vendor, draft);

    if (btn) btn.disabled = false;
    if (!result.ok) {
      showFeedback(statusId, false, result.error ?? 'Tải model thất bại');
      return;
    }
    if (result.models.length === 0) {
      showFeedback(statusId, false, 'API không trả về model nào phù hợp');
      return;
    }

    modelCache = await saveModelCache(vendor, result.models);
    fieldsToRefresh.forEach((field, idx) => {
      const current = currentValues[idx] ?? '';
      populateModelSelect(field, modelCache, current, true);
    });
    showFeedback(
      statusId,
      true,
      `Đã tải ${result.models.length} model từ ${vendor}`,
    );
  };

  document.getElementById('fetch-gemini-btn')?.addEventListener('click', () => {
    const liveCurr = readModelValue(GEMINI_LIVE_FIELD, settings.geminiLiveModel);
    const flashCurr = readModelValue(GEMINI_FLASH_FIELD, settings.geminiFlashModel);
    void runFetch(
      'gemini',
      'fetch-gemini-btn',
      'fetch-gemini-status',
      [GEMINI_LIVE_FIELD, GEMINI_FLASH_FIELD],
      [liveCurr, flashCurr],
    );
  });

  document.getElementById('fetch-groq-btn')?.addEventListener('click', () => {
    const groqCurr = readModelValue(GROQ_WHISPER_FIELD, settings.groqWhisperModel);
    void runFetch(
      'groq',
      'fetch-groq-btn',
      'fetch-whisper-status',
      [GROQ_WHISPER_FIELD],
      [groqCurr],
    );
  });

  document.getElementById('fetch-openai-btn')?.addEventListener('click', () => {
    const oaiCurr = readModelValue(OPENAI_WHISPER_FIELD, settings.openaiWhisperModel);
    void runFetch(
      'openai',
      'fetch-openai-btn',
      'fetch-whisper-status',
      [OPENAI_WHISPER_FIELD],
      [oaiCurr],
    );
  });

  document.getElementById('fetch-oai-compat-btn')?.addEventListener('click', () => {
    const compatCurr = readModelValue(
      OAI_COMPAT_FIELD,
      settings.keys.openaiCompatibleModel,
    );
    void runFetch(
      'openai-compatible',
      'fetch-oai-compat-btn',
      'fetch-oai-compat-status',
      [OAI_COMPAT_FIELD],
      [compatCurr],
    );
  });

  const runConnTest = (resultElId: string, forceCompanion = false): void => {
    const latestDraft = mergeOptionsDraft(settings, activeTheme);
    const targetSettings = forceCompanion
      ? { ...latestDraft, audioProvider: 'local-companion' as const }
      : latestDraft;
    const out = document.getElementById(resultElId);
    if (out) {
      out.hidden = false;
      out.removeAttribute('data-ok');
      out.textContent = 'Đang kiểm tra kết nối...';
    }
    void testProviderConnection(targetSettings)
      .then((res) => {
        if (out) {
          out.setAttribute('data-ok', String(res.ok));
          out.textContent = res.message;
        }
      })
      .catch((err: unknown) => {
        if (out) {
          out.setAttribute('data-ok', 'false');
          out.textContent =
            err instanceof Error ? err.message : 'Lỗi kiểm tra kết nối';
        }
      });
  };

  document.getElementById('test-conn-btn')?.addEventListener('click', () => {
    runConnTest('test-conn-result');
  });
  document.getElementById('test-conn-sidebar-btn')?.addEventListener('click', () => {
    switchSection('engines');
    runConnTest('test-conn-result');
  });
  document.getElementById('test-companion-btn')?.addEventListener('click', () => {
    runConnTest('test-companion-status', true);
  });

  document.getElementById('copy-companion-cmd')?.addEventListener('click', () => {
    const cmdText =
      document.getElementById('companion-cmd')?.textContent ?? '';
    if (cmdText) {
      void navigator.clipboard?.writeText(cmdText).then(() => {
        showFeedback('test-companion-status', true, 'Đã sao chép lệnh khởi chạy');
      });
    }
  });

  document
    .getElementById('clear-translation-cache-btn')
    ?.addEventListener('click', () => {
      const btn = elById('clear-translation-cache-btn', HTMLButtonElement);
      if (btn) btn.disabled = true;
      showFeedback('clear-cache-status', null, 'Đang xóa bộ nhớ đệm...');
      void chrome.runtime
        .sendMessage({
          type: 'CLEAR_TRANSLATION_CACHE',
        } satisfies RuntimeMessage)
        .then((resp: unknown) => {
          const ok = isRecord(resp) && resp.ok === true;
          showFeedback(
            'clear-cache-status',
            ok,
            ok
              ? 'Đã xóa bộ nhớ đệm bản dịch.'
              : 'Không thể xóa bộ nhớ đệm bản dịch.',
          );
        })
        .catch(() => {
          showFeedback(
            'clear-cache-status',
            false,
            'Không thể kết nối Service Worker để xóa bộ nhớ đệm.',
          );
        })
        .finally(() => {
          if (btn) btn.disabled = false;
        });
    });
}

void init();
