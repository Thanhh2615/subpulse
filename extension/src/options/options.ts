import { PROMPT_PRESETS } from '../core/prompt-builder';
import {
  fetchProviderModels,
  loadModelCache,
  saveModelCache,
  type ModelCacheMap,
  type ModelVendor,
} from '../providers/model-fetcher';
import {
  openVerifiedReleaseDownloadUtil,
  runCompanionOneClickUpdateService,
} from '../shared/companion-updater';
import { reloadExtensionSafely } from '../shared/runtime-actions';
import {
  SETTINGS_STORAGE_KEY,
  areSettingsEqual,
  isRecord,
  loadSettings,
  normalizeHexColor,
  sanitizeSettings,
  saveSettings,
} from '../shared/settings';
import {
  DEFAULT_SHORTCUTS,
  SHORTCUT_ACTION_META,
  eventToShortcut,
  findShortcutConflicts,
  formatShortcutParts,
  type ShortcutActionId,
  type ShortcutMap,
} from '../shared/shortcuts';
import {
  detectMatchingSpeedPreset,
  getSpeedPresetById,
} from '../shared/speed-presets';
import { applyUiThemeMode } from '../shared/theme';
import type {
  PromptPresetId,
  RuntimeMessage,
  SubPulseSettings,
  UiTheme,
  UpdateStatusSnapshot,
} from '../shared/types';
import {
  isTrustedGithubReleaseUrlUtil,
  isUpdateStatusSnapshotUtil,
} from '../shared/update-service';
import {
  testProviderConnection,
  testVendorConnection,
  type TestableVendor,
} from './connection-tester';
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
  bindHudPreviewDrag,
  cancelHudPreviewFadeDemo,
  elById,
  isPromptPresetId,
  setInputValue,
  setSelectValue,
  setTextareaValue,
  triggerHudPreviewFadeDemo,
  updateHudPreview,
  updatePromptPreview,
} from './previews';

type SectionId =
  | 'engines'
  | 'context'
  | 'hud'
  | 'latency'
  | 'companion'
  | 'shortcuts'
  | 'updates';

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
  updates: {
    title: 'Cập nhật phiên bản',
    sub: 'Kiểm tra GitHub Releases và cập nhật 1-click có xác thực SHA-256',
  },
};

function isSectionId(value: string | null): value is SectionId {
  return (
    value === 'engines' ||
    value === 'context' ||
    value === 'hud' ||
    value === 'latency' ||
    value === 'companion' ||
    value === 'shortcuts' ||
    value === 'updates'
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
  setInputValue('hud-accent', settings.hudAccentColor);
  setInputValue('hud-accent-hex', settings.hudAccentColor);
  setInputValue('hud-opacity', settings.hudOpacity);
  setInputValue('hud-fade-ms', settings.hudAutoFadeMs);
  setInputValue('hud-pos-x', settings.hudPosXPercent);
  setInputValue('hud-pos-y', settings.hudPosYPercent);
  setInputValue('local-host', settings.localHost);
  setInputValue('local-port', settings.localPort);

  const biCheck = elById('hud-bilingual', HTMLInputElement);
  if (biCheck) biCheck.checked = settings.bilingual;

  const hideNativeCheck = elById('hud-hide-native-cc', HTMLInputElement);
  if (hideNativeCheck) hideNativeCheck.checked = settings.hideNativeCaptions;

  const muteCheck = elById('mute-tab-audio', HTMLInputElement);
  if (muteCheck) muteCheck.checked = settings.muteTabAudio;

  const vodLookaheadCheck = elById('experimental-vod-lookahead', HTMLInputElement);
  if (vodLookaheadCheck) vodLookaheadCheck.checked = settings.experimentalVodLookahead;

  setSelectValue('prompt-preset', settings.promptPreset);
  setTextareaValue('custom-system-prompt', settings.customSystemPrompt);
  setTextareaValue('glossary-text', settings.glossaryText);
  const autoPageCheck = elById('auto-page-context', HTMLInputElement);
  if (autoPageCheck) autoPageCheck.checked = settings.autoPageContext;
  setInputValue('context-window-size', settings.contextWindowSize);

  const providerPill = elById('active-provider-pill', HTMLSpanElement);
  if (providerPill) providerPill.textContent = settings.audioProvider;

  applyUiTheme(settings.uiTheme);
  updatePipelineAndCredentialStatus(settings);
  updateSpeedPresetUI(settings);
  updateCompanionUI(settings);
  updateHudPreview();
  updatePromptPreview();
}

function updateCompanionUI(draft: SubPulseSettings): void {
  const cmdEl = document.getElementById('companion-cmd');
  if (cmdEl) {
    const safeModel = draft.localWhisperModel.trim() || 'small';
    cmdEl.textContent = `powershell -ExecutionPolicy Bypass -File .\\companion\\start-companion.ps1 -Model ${safeModel} -Port ${draft.localPort}`;
  }
  const activeBadge = document.getElementById('companion-active-engine-badge');
  const activateBtn = elById('use-local-companion-btn', HTMLButtonElement);
  const isLocalActive = draft.audioProvider === 'local-companion';
  if (activeBadge) {
    activeBadge.textContent = isLocalActive
      ? 'Đang chọn: Local Companion'
      : `Engine hiện tại: ${draft.audioProvider}`;
    activeBadge.className = 'meta-readout';
    activeBadge.setAttribute('data-tone', isLocalActive ? 'ok' : 'neutral');
  }
  if (activateBtn) {
    activateBtn.disabled = isLocalActive;
    activateBtn.textContent = isLocalActive
      ? 'Đã chọn làm Engine mặc định'
      : 'Chọn Local Companion làm Engine mặc định';
  }
}

function updateSpeedPresetUI(draft: SubPulseSettings): void {
  const matchedId = detectMatchingSpeedPreset({
    vadPauseMs: draft.vadPauseMs,
    vadMaxSegmentMs: draft.vadMaxSegmentMs,
    lookaheadSeconds: draft.lookaheadSeconds,
    backpressureMax: draft.backpressureMax,
  });

  document.querySelectorAll<HTMLButtonElement>('[data-speed-preset]').forEach((btn) => {
    const id = btn.getAttribute('data-speed-preset');
    const isActive = id === matchedId;
    btn.setAttribute('data-active', String(isActive));
    btn.setAttribute('aria-pressed', String(isActive));
  });

  const badge = document.getElementById('speed-preset-active-badge');
  if (badge) {
    if (matchedId === 'custom') {
      badge.textContent = 'Tùy chỉnh';
      badge.className = 'meta-readout mono';
      badge.setAttribute('data-tone', 'neutral');
    } else {
      const preset = getSpeedPresetById(matchedId);
      badge.textContent = preset?.name ?? matchedId;
      badge.className = 'meta-readout mono';
      badge.setAttribute('data-tone', 'accent');
    }
  }

  const provider = draft.audioProvider;
  const isVad =
    provider === 'gemini-audio-vad' ||
    provider === 'groq-whisper' ||
    provider === 'openai-whisper';
  const vadPauseScope = document.getElementById('vad-pause-scope');
  if (vadPauseScope) {
    if (provider === 'local-companion') {
      vadPauseScope.textContent = 'Companion tự dùng VAD nội bộ';
      vadPauseScope.setAttribute('data-active', 'false');
    } else if (provider === 'deepgram-live') {
      vadPauseScope.textContent = 'Đang áp dụng (Deepgram endpointing)';
      vadPauseScope.setAttribute('data-active', 'true');
    } else if (provider === 'gemini-live') {
      vadPauseScope.textContent = 'Đang áp dụng (Gemini Live ≥300ms)';
      vadPauseScope.setAttribute('data-active', 'true');
    } else {
      vadPauseScope.textContent = 'Đang áp dụng (Micro-VAD)';
      vadPauseScope.setAttribute('data-active', 'true');
    }
  }

  const vadMaxScope = document.getElementById('vad-max-scope');
  if (vadMaxScope) {
    if (isVad || provider === 'gemini-live') {
      vadMaxScope.textContent =
        provider === 'gemini-live' ? 'Đang áp dụng (Turn max ×1.5)' : 'Đang áp dụng (Micro-VAD)';
      vadMaxScope.setAttribute('data-active', 'true');
    } else {
      vadMaxScope.textContent = 'Không dùng cho Engine đang chọn';
      vadMaxScope.setAttribute('data-active', 'false');
    }
  }

  const bpScope = document.getElementById('backpressure-scope');
  if (bpScope) {
    if (isVad) {
      bpScope.textContent = 'Đang áp dụng (Chế độ cắt đoạn VAD)';
      bpScope.setAttribute('data-active', 'true');
    } else {
      bpScope.textContent = 'Chỉ áp dụng cho chế độ cắt đoạn VAD';
      bpScope.setAttribute('data-active', 'false');
    }
  }
}

function setCredentialStatusTag(
  selector: string,
  configured: boolean,
  prefix = '',
): void {
  const el = document.querySelector<HTMLElement>(selector);
  if (!el) {
    return;
  }
  const baseLabel = configured ? 'Đã điền khóa' : 'Chưa điền';
  el.textContent = prefix ? `${prefix}: ${baseLabel}` : baseLabel;
  el.setAttribute('data-configured', String(configured));
}

function updatePipelineAndCredentialStatus(draft: SubPulseSettings): void {
  const pill = elById('active-provider-pill', HTMLSpanElement);
  if (pill) {
    pill.textContent = draft.audioProvider;
  }

  const hasGemini = draft.keys.geminiApiKey.trim().length > 0;
  const hasDeepgram = draft.keys.deepgramApiKey.trim().length > 0;
  const hasGroq = draft.keys.groqApiKey.trim().length > 0;
  const hasOpenAi = draft.keys.openaiApiKey.trim().length > 0;
  const hasCompatBase = draft.keys.openaiCompatibleBaseUrl.trim().length > 0;
  const isLocalCompat = /127\.0\.0\.1|localhost/i.test(draft.keys.openaiCompatibleBaseUrl);
  const hasCompatReady =
    hasCompatBase &&
    (isLocalCompat || draft.keys.openaiCompatibleApiKey.trim().length > 0);
  const hasLocalToken = draft.keys.localToken.trim().length > 0;

  setCredentialStatusTag('[data-cred-status="gemini"]', hasGemini);
  setCredentialStatusTag('[data-cred-status="deepgram"]', hasDeepgram);
  setCredentialStatusTag('[data-cred-status="groq"]', hasGroq, 'Groq');
  setCredentialStatusTag('[data-cred-status="openai"]', hasOpenAi, 'OpenAI');
  setCredentialStatusTag('[data-cred-status="oai-compat"]', hasCompatReady);

  const geminiInUse =
    draft.audioProvider === 'gemini-live' ||
    draft.audioProvider === 'gemini-audio-vad' ||
    draft.textTranslator === 'gemini-flash';
  const deepgramInUse = draft.audioProvider === 'deepgram-live';
  const whisperInUse =
    draft.audioProvider === 'groq-whisper' || draft.audioProvider === 'openai-whisper';
  const compatInUse = draft.textTranslator === 'openai-compatible';

  const cardStates: ReadonlyArray<readonly [string, boolean]> = [
    ['gemini', geminiInUse],
    ['deepgram', deepgramInUse],
    ['whisper', whisperInUse],
    ['oai-compat', compatInUse],
  ];
  for (const [vendor, inUse] of cardStates) {
    document
      .querySelector<HTMLElement>(`.credential-card[data-cred-vendor="${vendor}"]`)
      ?.setAttribute('data-in-use', String(inUse));
    document
      .querySelector<HTMLElement>(`[data-cred-bar="${vendor}"]`)
      ?.setAttribute('data-tone', inUse ? 'accent' : 'neutral');
    const badge = document.querySelector<HTMLElement>(`[data-cred-use="${vendor}"]`);
    if (badge) {
      badge.hidden = !inUse;
    }
  }

  const missing: string[] = [];
  if (
    (draft.audioProvider === 'gemini-live' || draft.audioProvider === 'gemini-audio-vad') &&
    !hasGemini
  ) {
    missing.push('Gemini API Key');
  } else if (draft.audioProvider === 'deepgram-live' && !hasDeepgram) {
    missing.push('Deepgram API Key');
  } else if (draft.audioProvider === 'groq-whisper' && !hasGroq) {
    missing.push('Groq API Key');
  } else if (draft.audioProvider === 'openai-whisper' && !hasOpenAi) {
    missing.push('OpenAI API Key');
  } else if (draft.audioProvider === 'local-companion' && !hasLocalToken) {
    missing.push('Local Companion Token');
  }

  if (draft.textTranslator === 'gemini-flash' && !hasGemini && !missing.includes('Gemini API Key')) {
    missing.push('Gemini API Key');
  } else if (draft.textTranslator === 'openai-compatible' && !hasCompatReady) {
    missing.push('OpenAI-Compatible URL/Key');
  }

  const readiness = document.getElementById('pipeline-readiness');
  const readinessBar = document.getElementById('pipeline-readiness-bar');
  const readinessText = document.getElementById('pipeline-readiness-text');
  const isReady = missing.length === 0;
  if (readiness) {
    readiness.setAttribute('data-ready', String(isReady));
  }
  if (readinessBar) {
    readinessBar.setAttribute('data-tone', isReady ? 'ok' : 'warn');
  }
  if (readinessText) {
    readinessText.textContent = isReady
      ? 'Đường ống đã sẵn sàng'
      : `Cần điền: ${missing.join(' + ')}`;
  }
}

function mergeOptionsDraft(
  base: SubPulseSettings,
  activeTheme: UiTheme,
  draftShortcuts: ShortcutMap,
): SubPulseSettings {
  return sanitizeSettings({
    ...base,
    uiTheme: activeTheme,
    shortcuts: { ...draftShortcuts },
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
    hudAccentColor: normalizeHexColor(
      elById('hud-accent', HTMLInputElement)?.value,
      base.hudAccentColor,
    ),
    bilingual: elById('hud-bilingual', HTMLInputElement)?.checked ?? base.bilingual,
    hideNativeCaptions:
      elById('hud-hide-native-cc', HTMLInputElement)?.checked ??
      base.hideNativeCaptions,
    muteTabAudio: elById('mute-tab-audio', HTMLInputElement)?.checked ?? base.muteTabAudio,
    experimentalVodLookahead:
      elById('experimental-vod-lookahead', HTMLInputElement)?.checked ??
      base.experimentalVodLookahead,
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
    hudPosXPercent: elById('hud-pos-x', HTMLInputElement)?.value,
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
  let draftShortcuts: ShortcutMap = { ...settings.shortcuts };
  let recordingShortcutId: ShortcutActionId | null = null;
  let isDirty = false;
  let saveStatusTimer: ReturnType<typeof setTimeout> | null = null;

  const saveBtn = elById('save-btn', HTMLButtonElement);
  const saveBtnLabel = elById('save-btn-label', HTMLSpanElement);
  const saveStatusEl = document.getElementById('save-status');
  const saveStatusBar = document.getElementById('save-status-bar');
  const reloadExtBtn = elById('reload-extension-btn', HTMLButtonElement);

  const clearSaveStatusTimer = (): void => {
    if (saveStatusTimer !== null) {
      clearTimeout(saveStatusTimer);
      saveStatusTimer = null;
    }
  };

  const renderSaveState = (dirty: boolean, justSaved = false): void => {
    isDirty = dirty;
    if (saveBtn) {
      saveBtn.disabled = !dirty;
      saveBtn.setAttribute('data-dirty', String(dirty));
      saveBtn.title = dirty
        ? 'Có thay đổi chưa lưu (Ctrl+S)'
        : 'Tất cả cài đặt đã được lưu';
    }
    if (saveBtnLabel) {
      saveBtnLabel.textContent = dirty ? 'Lưu thay đổi' : 'Lưu cài đặt';
    }
    if (saveStatusEl) {
      if (dirty) {
        clearSaveStatusTimer();
        saveStatusEl.textContent = 'Chưa lưu thay đổi';
        saveStatusBar?.setAttribute('data-tone', 'warn');
      } else if (justSaved) {
        saveStatusEl.textContent = 'Đã lưu';
        saveStatusBar?.setAttribute('data-tone', 'ok');
        clearSaveStatusTimer();
        saveStatusTimer = setTimeout(() => {
          saveStatusTimer = null;
          if (!isDirty) {
            saveStatusEl.textContent = 'Sẵn sàng';
            saveStatusBar?.setAttribute('data-tone', 'neutral');
          }
        }, 2000);
      } else if (saveStatusTimer === null) {
        saveStatusEl.textContent = 'Sẵn sàng';
        saveStatusBar?.setAttribute('data-tone', 'neutral');
      }
    }
  };

  const renderShortcutsEditor = (): void => {
    const conflicts = findShortcutConflicts(draftShortcuts);
    const conflictEntries: string[] = [];

    for (const meta of SHORTCUT_ACTION_META) {
      const row = document.querySelector<HTMLElement>(`[data-shortcut-row="${meta.id}"]`);
      const keysHost = document.querySelector<HTMLElement>(`[data-shortcut-keys="${meta.id}"]`);
      const recordBtn = document.querySelector<HTMLButtonElement>(
        `[data-shortcut-record="${meta.id}"]`,
      );
      const clearBtn = document.querySelector<HTMLButtonElement>(
        `[data-shortcut-clear="${meta.id}"]`,
      );
      const isRecording = recordingShortcutId === meta.id;
      const hasConflict = Boolean(conflicts[meta.id]?.length);
      const combo = draftShortcuts[meta.id];

      row?.setAttribute('data-recording', String(isRecording));
      row?.setAttribute('data-conflict', String(hasConflict));
      if (recordBtn) {
        recordBtn.setAttribute('data-recording', String(isRecording));
        recordBtn.textContent = isRecording ? 'Nhấn tổ hợp...' : 'Đổi phím';
      }
      if (clearBtn) {
        clearBtn.disabled = combo.length === 0;
      }
      if (keysHost) {
        keysHost.textContent = '';
        const parts = formatShortcutParts(combo);
        if (parts.length === 0) {
          const empty = document.createElement('span');
          empty.className = 'shortcut-empty';
          empty.textContent = 'Chưa gán';
          keysHost.appendChild(empty);
        } else {
          for (const part of parts) {
            const kbd = document.createElement('kbd');
            kbd.className = 'kbd-keycap';
            kbd.textContent = part;
            keysHost.appendChild(kbd);
          }
        }
      }
      if (hasConflict) {
        conflictEntries.push(`${meta.label} (${combo})`);
      }
    }

    const conflictBanner = document.getElementById('shortcut-conflict-banner');
    if (conflictBanner) {
      if (conflictEntries.length > 0) {
        conflictBanner.hidden = false;
        conflictBanner.textContent = `Phím tắt bị trùng: ${conflictEntries.join(' · ')}. Hãy đổi hoặc xóa một mục để tránh xung đột.`;
      } else {
        conflictBanner.hidden = true;
        conflictBanner.textContent = '';
      }
    }

    const recordHint = document.getElementById('shortcut-record-hint');
    if (recordHint) {
      if (recordingShortcutId) {
        const meta = SHORTCUT_ACTION_META.find((m) => m.id === recordingShortcutId);
        recordHint.hidden = false;
        recordHint.removeAttribute('data-ok');
        recordHint.textContent = `Đang ghi phím cho "${meta?.label ?? recordingShortcutId}": Nhấn tổ hợp có Alt / Ctrl / Meta hoặc phím F1–F12. Nhấn Esc để hủy.`;
      } else if (recordHint.getAttribute('data-ok') !== 'false') {
        recordHint.hidden = true;
        recordHint.textContent = '';
      }
    }
  };

  const clearShortcutRecordHint = (): void => {
    const hint = document.getElementById('shortcut-record-hint');
    if (hint) {
      hint.hidden = true;
      hint.removeAttribute('data-ok');
      hint.textContent = '';
    }
  };

  const cancelShortcutRecording = (): void => {
    if (recordingShortcutId !== null) {
      recordingShortcutId = null;
    }
    clearShortcutRecordHint();
    renderShortcutsEditor();
  };

  const syncDirtyState = (): boolean => {
    const draft = mergeOptionsDraft(settings, activeTheme, draftShortcuts);
    updatePipelineAndCredentialStatus(draft);
    updateSpeedPresetUI(draft);
    updateCompanionUI(draft);
    const dirty = !areSettingsEqual(settings, draft);
    renderSaveState(dirty);
    return dirty;
  };

  populateForm(settings, modelCache);
  renderShortcutsEditor();
  renderSaveState(false);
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
        cancelShortcutRecording();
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
        settings = { ...settings, uiTheme: saved.uiTheme };
        syncDirtyState();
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
      syncDirtyState();
    });
  }

  const sheetBody = document.querySelector('.sheet-body');
  sheetBody?.addEventListener('input', () => {
    syncDirtyState();
  });
  sheetBody?.addEventListener('change', () => {
    syncDirtyState();
  });

  const accentPicker = elById('hud-accent', HTMLInputElement);
  const accentHex = elById('hud-accent-hex', HTMLInputElement);
  accentPicker?.addEventListener('input', () => {
    if (accentHex) {
      accentHex.value = accentPicker.value;
    }
  });
  accentHex?.addEventListener('input', () => {
    const normalized = normalizeHexColor(accentHex.value, '');
    if (normalized && accentPicker) {
      accentPicker.value = normalized;
    }
  });
  accentHex?.addEventListener('change', () => {
    const normalized = normalizeHexColor(accentHex.value, '');
    if (normalized) {
      accentHex.value = normalized;
      if (accentPicker) {
        accentPicker.value = normalized;
      }
    } else if (accentPicker) {
      accentHex.value = accentPicker.value;
    }
  });

  for (const hudControlId of [
    'hud-backdrop',
    'hud-accent',
    'hud-accent-hex',
    'hud-font-px',
    'hud-opacity',
    'hud-pos-x',
    'hud-pos-y',
    'hud-fade-ms',
    'hud-bilingual',
    'hud-hide-native-cc',
  ]) {
    const isFadeControl = hudControlId === 'hud-fade-ms';
    const onHudChange = () => updateHudPreview({ restartFadeDemo: isFadeControl });
    document.getElementById(hudControlId)?.addEventListener('input', onHudChange);
    document.getElementById(hudControlId)?.addEventListener('change', onHudChange);
  }

  const sliderPairs: ReadonlyArray<readonly [string, string, boolean]> = [
    ['hud-font-range', 'hud-font-px', false],
    ['hud-opacity-range', 'hud-opacity', false],
    ['hud-pos-x-range', 'hud-pos-x', false],
    ['hud-pos-y-range', 'hud-pos-y', false],
    ['hud-fade-range', 'hud-fade-ms', true],
  ];
  for (const [rangeId, numId, restartFadeDemo] of sliderPairs) {
    const rangeEl = elById(rangeId, HTMLInputElement);
    const numEl = elById(numId, HTMLInputElement);
    if (!rangeEl || !numEl) {
      continue;
    }
    const syncFromSlider = (): void => {
      numEl.value = rangeEl.value;
      updateHudPreview({ restartFadeDemo });
      syncDirtyState();
    };
    rangeEl.addEventListener('input', syncFromSlider);
    rangeEl.addEventListener('change', syncFromSlider);
  }

  document.getElementById('preview-test-fade-btn')?.addEventListener('click', () => {
    triggerHudPreviewFadeDemo();
  });
  document.getElementById('hud-preview-film')?.addEventListener('pointerenter', () => {
    cancelHudPreviewFadeDemo();
  });
  document.getElementById('preview-reset-pos-btn')?.addEventListener('click', () => {
    setInputValue('hud-pos-x', 50);
    setInputValue('hud-pos-y', 84);
    updateHudPreview();
    syncDirtyState();
  });

  const disposePreviewDrag = bindHudPreviewDrag((xPercent, yPercent) => {
    setInputValue('hud-pos-x', xPercent);
    setInputValue('hud-pos-y', yPercent);
    updateHudPreview();
    syncDirtyState();
  });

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
      syncDirtyState();
    }
  });

  document.getElementById('clear-custom-prompt-btn')?.addEventListener('click', () => {
    const area = elById('custom-system-prompt', HTMLTextAreaElement);
    if (area) {
      area.value = '';
      updatePromptPreview();
      syncDirtyState();
    }
  });

  document.querySelectorAll<HTMLButtonElement>('[data-speed-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-speed-preset') ?? '';
      const preset = getSpeedPresetById(id);
      if (!preset) {
        return;
      }
      setInputValue('vad-pause-ms', preset.values.vadPauseMs);
      setInputValue('vad-max-ms', preset.values.vadMaxSegmentMs);
      setInputValue('lookahead-sec', preset.values.lookaheadSeconds);
      setInputValue('backpressure-max', preset.values.backpressureMax);
      syncDirtyState();
    });
  });

  const audioSel = elById('audio-provider', HTMLSelectElement);
  audioSel?.addEventListener('change', () => {
    const pill = elById('active-provider-pill', HTMLSpanElement);
    if (pill) pill.textContent = audioSel.value;
  });

  const handleSave = async (): Promise<void> => {
    if (!syncDirtyState()) {
      return;
    }
    const latest = await loadSettings();
    const draft = mergeOptionsDraft(latest, activeTheme, draftShortcuts);
    const saved = await saveSettings(draft);
    settings = saved;
    draftShortcuts = { ...saved.shortcuts };
    recordingShortcutId = null;
    populateForm(saved, modelCache);
    renderShortcutsEditor();
    renderSaveState(false, true);
  };

  saveBtn?.addEventListener('click', () => {
    void handleSave();
  });

  reloadExtBtn?.addEventListener('click', () => {
    reloadExtBtn.disabled = true;
    void reloadExtensionSafely();
  });

  const onKeyDown = (ev: KeyboardEvent): void => {
    if (recordingShortcutId) {
      ev.preventDefault();
      ev.stopPropagation();
      if (ev.code === 'Escape' || ev.key === 'Escape') {
        cancelShortcutRecording();
        return;
      }
      const captured = eventToShortcut(ev);
      if (!captured) {
        if (
          ev.key !== 'Control' &&
          ev.key !== 'Alt' &&
          ev.key !== 'Shift' &&
          ev.key !== 'Meta'
        ) {
          showFeedback(
            'shortcut-record-hint',
            false,
            'Phím tắt cần kèm phím bổ trợ (Alt / Ctrl / Meta) hoặc dùng phím F1–F12. Nhấn Esc để hủy.',
          );
        }
        return;
      }
      draftShortcuts = { ...draftShortcuts, [recordingShortcutId]: captured };
      cancelShortcutRecording();
      syncDirtyState();
      return;
    }
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 's') {
      ev.preventDefault();
      if (isDirty) {
        void handleSave();
      }
    }
  };
  window.addEventListener('keydown', onKeyDown, true);

  for (const meta of SHORTCUT_ACTION_META) {
    document
      .querySelector<HTMLButtonElement>(`[data-shortcut-record="${meta.id}"]`)
      ?.addEventListener('click', () => {
        recordingShortcutId = recordingShortcutId === meta.id ? null : meta.id;
        const hint = document.getElementById('shortcut-record-hint');
        if (hint) {
          hint.removeAttribute('data-ok');
        }
        renderShortcutsEditor();
      });

    document
      .querySelector<HTMLButtonElement>(`[data-shortcut-clear="${meta.id}"]`)
      ?.addEventListener('click', () => {
        draftShortcuts = { ...draftShortcuts, [meta.id]: '' };
        cancelShortcutRecording();
        syncDirtyState();
      });
  }

  document.getElementById('reset-shortcuts-btn')?.addEventListener('click', () => {
    draftShortcuts = { ...DEFAULT_SHORTCUTS };
    cancelShortcutRecording();
    syncDirtyState();
  });

  document.getElementById('open-chrome-shortcuts-btn')?.addEventListener('click', () => {
    void chrome.tabs?.create?.({ url: 'chrome://extensions/shortcuts' });
  });

  const onHashChange = (): void => {
    cancelShortcutRecording();
    switchSection(parseInitialSection());
  };
  window.addEventListener('hashchange', onHashChange);
  const onWindowBlur = (): void => {
    if (recordingShortcutId !== null) {
      cancelShortcutRecording();
    }
  };
  window.addEventListener('blur', onWindowBlur);

  const onBeforeUnload = (ev: BeforeUnloadEvent): void => {
    if (isDirty) {
      ev.preventDefault();
      ev.returnValue = '';
    }
  };
  window.addEventListener('beforeunload', onBeforeUnload);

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
    const next = sanitizeSettings(nextRaw);
    if (!isDirty) {
      settings = next;
      activeTheme = next.uiTheme;
      draftShortcuts = { ...next.shortcuts };
      populateForm(settings, modelCache);
      renderShortcutsEditor();
      renderSaveState(false);
    } else if (next.uiTheme !== activeTheme) {
      activeTheme = next.uiTheme;
      settings = { ...settings, uiTheme: next.uiTheme };
      applyUiTheme(activeTheme);
      syncDirtyState();
    }
  };
  chrome.storage?.onChanged?.addListener?.(onStorageChanged);

  window.addEventListener(
    'unload',
    () => {
      clearSaveStatusTimer();
      if (copyFeedbackTimer !== null) {
        clearTimeout(copyFeedbackTimer);
        copyFeedbackTimer = null;
      }
      cancelHudPreviewFadeDemo();
      disposePreviewDrag();
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('hashchange', onHashChange);
      window.removeEventListener('blur', onWindowBlur);
      window.removeEventListener('beforeunload', onBeforeUnload);
      chrome.storage?.onChanged?.removeListener?.(onStorageChanged);
    },
    { once: true },
  );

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
    const draft = mergeOptionsDraft(latest, activeTheme, draftShortcuts);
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
    syncDirtyState();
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

  const runConnTest = (resultElId: string): void => {
    const latestDraft = mergeOptionsDraft(settings, activeTheme, draftShortcuts);
    const btn = elById('test-conn-btn', HTMLButtonElement);
    const out = document.getElementById(resultElId);
    if (btn) btn.disabled = true;
    if (out) {
      out.hidden = false;
      out.removeAttribute('data-ok');
      out.textContent = 'Đang kiểm tra kết nối...';
    }
    void testProviderConnection(latestDraft)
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
      })
      .finally(() => {
        if (btn) btn.disabled = false;
      });
  };

  const runVendorTest = (
    vendor: TestableVendor,
    buttonId: string,
    statusId: string,
  ): void => {
    const btn = elById(buttonId, HTMLButtonElement);
    if (btn) btn.disabled = true;
    showFeedback(statusId, null, 'Đang kiểm tra kết nối...');
    const latestDraft = mergeOptionsDraft(settings, activeTheme, draftShortcuts);
    void testVendorConnection(vendor, latestDraft)
      .then((res) => {
        showFeedback(statusId, res.ok, res.message);
      })
      .catch((err: unknown) => {
        showFeedback(
          statusId,
          false,
          err instanceof Error ? err.message : 'Lỗi kiểm tra kết nối',
        );
      })
      .finally(() => {
        if (btn) btn.disabled = false;
      });
  };

  document.getElementById('test-gemini-btn')?.addEventListener('click', () => {
    runVendorTest('gemini', 'test-gemini-btn', 'fetch-gemini-status');
  });
  document.getElementById('test-oai-compat-btn')?.addEventListener('click', () => {
    runVendorTest('openai-compatible', 'test-oai-compat-btn', 'fetch-oai-compat-status');
  });
  document.getElementById('test-groq-btn')?.addEventListener('click', () => {
    runVendorTest('groq', 'test-groq-btn', 'fetch-whisper-status');
  });
  document.getElementById('test-openai-btn')?.addEventListener('click', () => {
    runVendorTest('openai', 'test-openai-btn', 'fetch-whisper-status');
  });
  document.getElementById('test-deepgram-btn')?.addEventListener('click', () => {
    runVendorTest('deepgram', 'test-deepgram-btn', 'test-deepgram-status');
  });

  document.getElementById('test-conn-btn')?.addEventListener('click', () => {
    runConnTest('test-conn-result');
  });
  document.getElementById('test-conn-sidebar-btn')?.addEventListener('click', () => {
    switchSection('engines');
    runConnTest('test-conn-result');
  });
  document.getElementById('test-companion-btn')?.addEventListener('click', () => {
    runVendorTest('local-companion', 'test-companion-btn', 'test-companion-status');
  });

  let copyFeedbackTimer: ReturnType<typeof setTimeout> | null = null;
  document.getElementById('copy-companion-cmd')?.addEventListener('click', () => {
    const cmdText =
      document.getElementById('companion-cmd')?.textContent ?? '';
    const feedbackEl = document.getElementById('copy-companion-feedback');
    if (cmdText) {
      void navigator.clipboard?.writeText(cmdText).then(() => {
        if (feedbackEl) {
          feedbackEl.hidden = false;
          feedbackEl.textContent = 'Đã sao chép';
          if (copyFeedbackTimer !== null) {
            clearTimeout(copyFeedbackTimer);
          }
          copyFeedbackTimer = setTimeout(() => {
            copyFeedbackTimer = null;
            feedbackEl.hidden = true;
          }, 2000);
        }
      });
    }
  });

  document.getElementById('use-local-companion-btn')?.addEventListener('click', () => {
    setSelectValue('audio-provider', 'local-companion');
    syncDirtyState();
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

  // Updates workbench panel & sidebar notification dot
  const navUpdateDot = document.getElementById('nav-update-dot');
  const updateStatusBadge = document.getElementById('update-status-badge');
  const updateCurrentVersionEl = document.getElementById('update-current-version');
  const updateLatestVersionEl = document.getElementById('update-latest-version');
  const checkUpdateBtn = elById('check-update-btn', HTMLButtonElement);
  const applyUpdateBtn = elById('apply-update-btn', HTMLButtonElement);
  const downloadUpdateZipBtn = elById('download-update-zip-btn', HTMLButtonElement);
  const openCompanionSetupBtn = elById('open-companion-setup-btn', HTMLButtonElement);
  const updateReleaseTitleEl = document.getElementById('update-release-title');
  const updateReleaseLinkEl = elById('update-release-link', HTMLAnchorElement);
  const updateReleaseNotesEl = document.getElementById('update-release-notes');

  let latestUpdateSnapshot: UpdateStatusSnapshot | null = null;
  let updateActionRunning = false;

  const manifestVersion =
    typeof chrome !== 'undefined' && typeof chrome.runtime?.getManifest === 'function'
      ? chrome.runtime.getManifest().version
      : '1.2.1';
  if (updateCurrentVersionEl) {
    updateCurrentVersionEl.textContent = `v${manifestVersion}`;
  }

  const renderUpdateSnapshot = (snapshot: UpdateStatusSnapshot | null): void => {
    latestUpdateSnapshot = snapshot;
    if (!snapshot) {
      return;
    }
    if (updateCurrentVersionEl) {
      updateCurrentVersionEl.textContent = `v${snapshot.currentVersion}`;
    }
    if (updateLatestVersionEl) {
      updateLatestVersionEl.textContent = snapshot.latestVersion
        ? `v${snapshot.latestVersion}`
        : '—';
    }
    if (navUpdateDot) {
      navUpdateDot.hidden = !snapshot.hasUpdate;
    }
    if (applyUpdateBtn) {
      applyUpdateBtn.setAttribute('data-available', String(snapshot.hasUpdate));
      applyUpdateBtn.disabled = !snapshot.hasUpdate || updateActionRunning;
      applyUpdateBtn.textContent =
        snapshot.hasUpdate && snapshot.latestVersion
          ? `Cập nhật lên v${snapshot.latestVersion}`
          : 'Đã ở bản mới nhất';
    }
    if (openCompanionSetupBtn && !snapshot.hasUpdate) {
      openCompanionSetupBtn.hidden = true;
    }
    if (downloadUpdateZipBtn) {
      const hasTrustedDownload = Boolean(
        (snapshot.zipDownloadUrl && isTrustedGithubReleaseUrlUtil(snapshot.zipDownloadUrl)) ||
          (snapshot.releaseUrl && isTrustedGithubReleaseUrlUtil(snapshot.releaseUrl)),
      );
      downloadUpdateZipBtn.hidden = !snapshot.hasUpdate || !hasTrustedDownload;
    }
    if (updateStatusBadge) {
      if (snapshot.hasUpdate && snapshot.latestVersion) {
        updateStatusBadge.setAttribute('data-tone', 'accent');
        updateStatusBadge.textContent = `Có bản mới v${snapshot.latestVersion}`;
      } else if (snapshot.error) {
        updateStatusBadge.setAttribute('data-tone', 'warn');
        updateStatusBadge.textContent = 'Lỗi kiểm tra';
      } else if (snapshot.latestVersion) {
        updateStatusBadge.setAttribute('data-tone', 'ok');
        updateStatusBadge.textContent = 'Đang dùng bản mới nhất';
      } else {
        updateStatusBadge.setAttribute('data-tone', 'neutral');
        updateStatusBadge.textContent = 'Chưa kiểm tra';
      }
    }
    if (updateReleaseTitleEl) {
      updateReleaseTitleEl.textContent = snapshot.releaseName || 'Ghi chú phát hành';
    }
    if (updateReleaseLinkEl) {
      if (snapshot.releaseUrl && isTrustedGithubReleaseUrlUtil(snapshot.releaseUrl)) {
        updateReleaseLinkEl.href = snapshot.releaseUrl;
        updateReleaseLinkEl.hidden = false;
      } else {
        updateReleaseLinkEl.removeAttribute('href');
        updateReleaseLinkEl.hidden = true;
      }
    }
    if (updateReleaseNotesEl) {
      updateReleaseNotesEl.textContent =
        snapshot.releaseNotes.trim() ||
        'Không có ghi chú phát hành chi tiết cho phiên bản này.';
    }
    if (snapshot.error) {
      showFeedback('update-action-status', false, snapshot.error);
    }
  };

  const requestUpdateStatus = (force: boolean): void => {
    if (checkUpdateBtn) {
      checkUpdateBtn.disabled = true;
      checkUpdateBtn.textContent = 'Đang kiểm tra...';
    }
    if (force) {
      showFeedback('update-action-status', null, 'Đang kiểm tra bản mới trên GitHub Releases...');
    }
    const msg: RuntimeMessage = force
      ? { type: 'CHECK_FOR_UPDATES', force: true }
      : { type: 'GET_UPDATE_STATUS' };
    void chrome.runtime
      .sendMessage(msg)
      .then((resp: unknown) => {
        if (!isUpdateStatusSnapshotUtil(resp)) {
          if (force) {
            showFeedback(
              'update-action-status',
              false,
              'Không nhận được phản hồi trạng thái cập nhật từ Service Worker.',
            );
          }
          return;
        }
        renderUpdateSnapshot(resp);
        if (force && !resp.error) {
          showFeedback(
            'update-action-status',
            true,
            resp.hasUpdate && resp.latestVersion
              ? `Đã phát hiện SubPulse v${resp.latestVersion}. Bấm "Cập nhật lên v${resp.latestVersion}" để cài đặt.`
              : `Bạn đang sử dụng phiên bản mới nhất (v${resp.currentVersion}).`,
          );
        }
      })
      .catch(() => {
        if (force) {
          showFeedback(
            'update-action-status',
            false,
            'Không thể kết nối Service Worker để kiểm tra bản cập nhật.',
          );
        }
      })
      .finally(() => {
        if (checkUpdateBtn && !updateActionRunning) {
          checkUpdateBtn.disabled = false;
          checkUpdateBtn.textContent = 'Kiểm tra cập nhật';
        }
      });
  };

  document.querySelector('.appversion')?.addEventListener('click', () => {
    cancelShortcutRecording();
    switchSection('updates');
    window.history.replaceState(null, '', '#updates');
  });

  checkUpdateBtn?.addEventListener('click', () => {
    requestUpdateStatus(true);
  });

  downloadUpdateZipBtn?.addEventListener('click', () => {
    void openVerifiedReleaseDownloadUtil(latestUpdateSnapshot);
  });

  openCompanionSetupBtn?.addEventListener('click', () => {
    cancelShortcutRecording();
    switchSection('companion');
    window.history.replaceState(null, '', '#companion');
  });

  applyUpdateBtn?.addEventListener('click', () => {
    if (updateActionRunning || !latestUpdateSnapshot?.hasUpdate) {
      return;
    }
    updateActionRunning = true;
    applyUpdateBtn.disabled = true;
    if (checkUpdateBtn) {
      checkUpdateBtn.disabled = true;
    }
    if (openCompanionSetupBtn) {
      openCompanionSetupBtn.hidden = true;
    }
    showFeedback('update-action-status', null, 'Đang kiểm tra kết nối Local Companion...');
    const latestDraft = mergeOptionsDraft(settings, activeTheme, draftShortcuts);

    void runCompanionOneClickUpdateService(latestDraft, {
      onProgress: (stageText) => {
        showFeedback('update-action-status', null, stageText);
      },
    })
      .then((outcome) => {
        if (outcome.status === 'updated') {
          showFeedback('update-action-status', true, outcome.message);
          return;
        }
        showFeedback('update-action-status', false, outcome.message);
        if (downloadUpdateZipBtn && latestUpdateSnapshot) {
          downloadUpdateZipBtn.hidden = false;
        }
        if (
          openCompanionSetupBtn &&
          outcome.status === 'fallback_needed' &&
          (outcome.reason === 'offline' ||
            outcome.reason === 'missing_token' ||
            outcome.reason === 'auth_failed' ||
            outcome.reason === 'outdated_companion')
        ) {
          openCompanionSetupBtn.hidden = false;
        }
      })
      .catch(() => {
        showFeedback(
          'update-action-status',
          false,
          'Không thể cập nhật tự động. Bạn có thể bấm "Tải gói ZIP" để cài đặt thủ công.',
        );
        if (downloadUpdateZipBtn && latestUpdateSnapshot) {
          downloadUpdateZipBtn.hidden = false;
        }
      })
      .finally(() => {
        updateActionRunning = false;
        applyUpdateBtn.disabled = !Boolean(latestUpdateSnapshot?.hasUpdate);
        if (checkUpdateBtn) {
          checkUpdateBtn.disabled = false;
          checkUpdateBtn.textContent = 'Kiểm tra cập nhật';
        }
      });
  });

  requestUpdateStatus(false);
}

void init();
