import {
  DEFAULT_SHORTCUTS,
  areShortcutsEqual,
  sanitizeShortcuts,
  type ShortcutMap,
} from './shortcuts';
import type {
  ApiKeysConfig,
  AudioProviderId,
  ContentSettingsSnapshot,
  HudBackdrop,
  PromptPresetId,
  SubPulseSettings,
  TextTranslatorId,
  TranslationMode,
  UiTheme,
} from './types';

export const SETTINGS_STORAGE_KEY = 'subpulse_settings_v1';
export const DEFAULT_HUD_ACCENT_COLOR = '#2dd4bf';

const VALID_MODES: readonly TranslationMode[] = ['auto', 'subtitles', 'audio'];
const VALID_AUDIO_PROVIDERS: readonly AudioProviderId[] = [
  'gemini-live',
  'gemini-audio-vad',
  'deepgram-live',
  'groq-whisper',
  'openai-whisper',
  'local-companion',
];
const RETIRED_GEMINI_LIVE_MODELS = new Set<string>([
  'gemini-2.0-flash-live-001',
  'gemini-2.0-flash-exp',
  'gemini-2.5-flash-preview-native-audio-dialog',
]);
const LEGACY_GEMINI_FLASH_MODELS = new Set<string>(['gemini-2.5-flash']);
const VALID_TEXT_TRANSLATORS: readonly TextTranslatorId[] = [
  'google-free',
  'gemini-flash',
  'openai-compatible',
];
const VALID_BACKDROPS: readonly HudBackdrop[] = ['glass', 'cinema', 'solid'];
const VALID_THEMES: readonly UiTheme[] = ['system', 'light', 'dark'];
const VALID_PROMPT_PRESETS: readonly PromptPresetId[] = [
  'cinema',
  'anime',
  'historical',
  'tech',
  'literal',
  'custom',
];

export const DEFAULT_KEYS: ApiKeysConfig = {
  geminiApiKey: '',
  deepgramApiKey: '',
  groqApiKey: '',
  openaiApiKey: '',
  openaiCompatibleBaseUrl: 'https://api.groq.com/openai/v1',
  openaiCompatibleApiKey: '',
  openaiCompatibleModel: 'llama-3.1-8b-instant',
  localToken: '',
};

export const DEFAULT_SETTINGS: SubPulseSettings = {
  enabled: true,
  mode: 'auto',
  sourceLang: 'auto',
  targetLang: 'vi',
  audioProvider: 'gemini-live',
  textTranslator: 'google-free',
  bilingual: true,
  hideNativeCaptions: true,
  hudVisible: true,
  hudLocked: false,
  hudBackdrop: 'glass',
  hudAccentColor: DEFAULT_HUD_ACCENT_COLOR,
  fontSizePx: 22,
  hudOpacity: 0.78,
  hudAutoFadeMs: 2500,
  hudPosXPercent: 50,
  hudPosYPercent: 84,
  vadPauseMs: 320,
  vadMaxSegmentMs: 2400,
  lookaheadSeconds: 30,
  backpressureMax: 2,
  experimentalVodLookahead: false,
  muteTabAudio: false,
  uiTheme: 'dark',
  localHost: '127.0.0.1',
  localPort: 8765,
  geminiLiveModel: 'gemini-2.5-flash-native-audio-preview-12-2025',
  geminiFlashModel: 'gemini-3.5-flash-lite',
  groqWhisperModel: 'whisper-large-v3-turbo',
  openaiWhisperModel: 'whisper-1',
  localWhisperModel: 'small',
  promptPreset: 'cinema',
  customSystemPrompt: '',
  glossaryText: '',
  autoPageContext: true,
  contextWindowSize: 4,
  shortcuts: DEFAULT_SHORTCUTS,
  keys: DEFAULT_KEYS,
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const HEX_COLOR_PATTERN = /^#?([0-9a-f]{6})$/i;

/** Normalize a 6-digit HEX color (with or without '#') to canonical lowercase '#rrggbb'. */
export function normalizeHexColor(value: unknown, fallback: string): string {
  if (typeof value !== 'string') {
    return fallback;
  }
  const digits = HEX_COLOR_PATTERN.exec(value.trim())?.[1];
  return digits ? `#${digits.toLowerCase()}` : fallback;
}

/** Convert a HEX color to an rgba() string with the given alpha. */
export function hexToRgba(hex: string, alpha: number): string {
  const digits = HEX_COLOR_PATTERN.exec(hex)?.[1];
  if (!digits) {
    return `rgba(45, 212, 191, ${alpha})`;
  }
  const rgb = Number.parseInt(digits, 16);
  const red = (rgb >> 16) & 255;
  const green = (rgb >> 8) & 255;
  const blue = rgb & 255;
  return `rgba(${red}, ${green}, ${blue}, ${alpha})`;
}

function pickUnion<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fallback: T,
): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

export function coerceNumber(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  integer = false,
): number {
  if (typeof value === 'string' && value.trim() === '') {
    return fallback;
  }
  if (typeof value === 'boolean' || value === null || value === undefined) {
    return fallback;
  }
  const num = Number(value);
  if (!Number.isFinite(num)) {
    return fallback;
  }
  const bounded = Math.min(max, Math.max(min, num));
  return integer ? Math.round(bounded) : Math.round(bounded * 100) / 100;
}

function coerceString(value: unknown, fallback: string, maxLen = 512): string {
  if (typeof value !== 'string') {
    return fallback;
  }
  return value.trim().slice(0, maxLen);
}

export function stripAsciiControlChars(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const keep = code === 9 || code === 10 || (code >= 32 && code !== 127);
    if (keep) {
      out += text[i];
    }
  }
  return out;
}

export function coerceMultilineText(
  value: unknown,
  fallback: string,
  maxLen: number,
): string {
  if (typeof value !== 'string') {
    return fallback;
  }
  const normalized = value.replace(/\r\n?/g, '\n');
  return stripAsciiControlChars(normalized).trim().slice(0, maxLen);
}

function coerceBoolean(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') {
    return value;
  }
  if (value === 'true') {
    return true;
  }
  if (value === 'false') {
    return false;
  }
  return fallback;
}

function sanitizeLocalHost(value: unknown): string {
  const trimmed = coerceString(value, DEFAULT_SETTINGS.localHost, 64).toLowerCase();
  return trimmed === '127.0.0.1' || trimmed === 'localhost'
    ? trimmed
    : DEFAULT_SETTINGS.localHost;
}

function sanitizeKeys(raw: unknown): ApiKeysConfig {
  const obj = isRecord(raw) ? raw : {};
  return {
    geminiApiKey: coerceString(obj.geminiApiKey, DEFAULT_KEYS.geminiApiKey, 256),
    deepgramApiKey: coerceString(obj.deepgramApiKey, DEFAULT_KEYS.deepgramApiKey, 256),
    groqApiKey: coerceString(obj.groqApiKey, DEFAULT_KEYS.groqApiKey, 256),
    openaiApiKey: coerceString(obj.openaiApiKey, DEFAULT_KEYS.openaiApiKey, 256),
    openaiCompatibleBaseUrl: coerceString(
      obj.openaiCompatibleBaseUrl,
      DEFAULT_KEYS.openaiCompatibleBaseUrl,
      512,
    ),
    openaiCompatibleApiKey: coerceString(
      obj.openaiCompatibleApiKey,
      DEFAULT_KEYS.openaiCompatibleApiKey,
      256,
    ),
    openaiCompatibleModel: coerceString(
      obj.openaiCompatibleModel,
      DEFAULT_KEYS.openaiCompatibleModel,
      128,
    ),
    localToken: coerceString(obj.localToken, DEFAULT_KEYS.localToken, 256),
  };
}

export function sanitizeSettings(raw: unknown): SubPulseSettings {
  if (!isRecord(raw)) {
    return {
      ...DEFAULT_SETTINGS,
      shortcuts: { ...DEFAULT_SHORTCUTS },
      keys: { ...DEFAULT_KEYS },
    };
  }

  return {
    enabled: coerceBoolean(raw.enabled, DEFAULT_SETTINGS.enabled),
    mode: pickUnion(raw.mode, VALID_MODES, DEFAULT_SETTINGS.mode),
    sourceLang: coerceString(raw.sourceLang, DEFAULT_SETTINGS.sourceLang, 16) || 'auto',
    targetLang: coerceString(raw.targetLang, DEFAULT_SETTINGS.targetLang, 16) || 'vi',
    audioProvider: pickUnion(
      raw.audioProvider,
      VALID_AUDIO_PROVIDERS,
      DEFAULT_SETTINGS.audioProvider,
    ),
    textTranslator: pickUnion(
      raw.textTranslator,
      VALID_TEXT_TRANSLATORS,
      DEFAULT_SETTINGS.textTranslator,
    ),
    bilingual: coerceBoolean(raw.bilingual, DEFAULT_SETTINGS.bilingual),
    hideNativeCaptions: coerceBoolean(
      raw.hideNativeCaptions,
      DEFAULT_SETTINGS.hideNativeCaptions,
    ),
    hudVisible: coerceBoolean(raw.hudVisible, DEFAULT_SETTINGS.hudVisible),
    hudLocked: coerceBoolean(raw.hudLocked, DEFAULT_SETTINGS.hudLocked),
    hudBackdrop: pickUnion(raw.hudBackdrop, VALID_BACKDROPS, DEFAULT_SETTINGS.hudBackdrop),
    hudAccentColor: normalizeHexColor(raw.hudAccentColor, DEFAULT_SETTINGS.hudAccentColor),
    fontSizePx: coerceNumber(raw.fontSizePx, DEFAULT_SETTINGS.fontSizePx, 14, 42, true),
    hudOpacity: coerceNumber(raw.hudOpacity, DEFAULT_SETTINGS.hudOpacity, 0.2, 1.0),
    hudAutoFadeMs: coerceNumber(
      raw.hudAutoFadeMs,
      DEFAULT_SETTINGS.hudAutoFadeMs,
      800,
      8000,
      true,
    ),
    hudPosXPercent: coerceNumber(
      raw.hudPosXPercent,
      DEFAULT_SETTINGS.hudPosXPercent,
      0,
      100,
      false,
    ),
    hudPosYPercent: coerceNumber(
      raw.hudPosYPercent,
      DEFAULT_SETTINGS.hudPosYPercent,
      0,
      100,
      false,
    ),
    vadPauseMs: coerceNumber(raw.vadPauseMs, DEFAULT_SETTINGS.vadPauseMs, 180, 1200, true),
    vadMaxSegmentMs: coerceNumber(
      raw.vadMaxSegmentMs,
      DEFAULT_SETTINGS.vadMaxSegmentMs,
      1200,
      4500,
      true,
    ),
    lookaheadSeconds: coerceNumber(
      raw.lookaheadSeconds,
      DEFAULT_SETTINGS.lookaheadSeconds,
      10,
      60,
      true,
    ),
    backpressureMax: coerceNumber(
      raw.backpressureMax,
      DEFAULT_SETTINGS.backpressureMax,
      1,
      4,
      true,
    ),
    experimentalVodLookahead: coerceBoolean(
      raw.experimentalVodLookahead,
      DEFAULT_SETTINGS.experimentalVodLookahead,
    ),
    muteTabAudio: coerceBoolean(raw.muteTabAudio, DEFAULT_SETTINGS.muteTabAudio),
    uiTheme: pickUnion(raw.uiTheme, VALID_THEMES, DEFAULT_SETTINGS.uiTheme),
    localHost: sanitizeLocalHost(raw.localHost),
    localPort: coerceNumber(raw.localPort, DEFAULT_SETTINGS.localPort, 1024, 65535, true),
    geminiLiveModel: (() => {
      const rawModel = coerceString(
        raw.geminiLiveModel,
        DEFAULT_SETTINGS.geminiLiveModel,
        128,
      );
      if (!rawModel || RETIRED_GEMINI_LIVE_MODELS.has(rawModel)) {
        return DEFAULT_SETTINGS.geminiLiveModel;
      }
      return rawModel;
    })(),
    geminiFlashModel: (() => {
      const rawModel = coerceString(
        raw.geminiFlashModel,
        DEFAULT_SETTINGS.geminiFlashModel,
        128,
      );
      const normalized = rawModel.replace(/^models\//, '');
      if (!normalized || LEGACY_GEMINI_FLASH_MODELS.has(normalized)) {
        return DEFAULT_SETTINGS.geminiFlashModel;
      }
      return rawModel;
    })(),
    groqWhisperModel:
      coerceString(raw.groqWhisperModel, DEFAULT_SETTINGS.groqWhisperModel, 128) ||
      DEFAULT_SETTINGS.groqWhisperModel,
    openaiWhisperModel:
      coerceString(raw.openaiWhisperModel, DEFAULT_SETTINGS.openaiWhisperModel, 128) ||
      DEFAULT_SETTINGS.openaiWhisperModel,
    localWhisperModel:
      coerceString(raw.localWhisperModel, DEFAULT_SETTINGS.localWhisperModel, 128) ||
      DEFAULT_SETTINGS.localWhisperModel,
    promptPreset: pickUnion(
      raw.promptPreset,
      VALID_PROMPT_PRESETS,
      DEFAULT_SETTINGS.promptPreset,
    ),
    customSystemPrompt: coerceMultilineText(raw.customSystemPrompt, '', 1200),
    glossaryText: coerceMultilineText(raw.glossaryText, '', 2000),
    autoPageContext: coerceBoolean(
      raw.autoPageContext,
      DEFAULT_SETTINGS.autoPageContext,
    ),
    contextWindowSize: coerceNumber(
      raw.contextWindowSize,
      DEFAULT_SETTINGS.contextWindowSize,
      0,
      8,
      true,
    ),
    shortcuts: sanitizeShortcuts(raw.shortcuts),
    keys: sanitizeKeys(raw.keys),
  };
}

export type TranslationCacheKeyFields = Pick<
  SubPulseSettings,
  | 'sourceLang'
  | 'targetLang'
  | 'textTranslator'
  | 'geminiFlashModel'
  | 'promptPreset'
  | 'customSystemPrompt'
  | 'glossaryText'
  | 'autoPageContext'
  | 'contextWindowSize'
>;

export function shouldInvalidateTranslationCache(
  prev: TranslationCacheKeyFields,
  next: TranslationCacheKeyFields,
): boolean {
  return (
    prev.sourceLang !== next.sourceLang ||
    prev.targetLang !== next.targetLang ||
    prev.textTranslator !== next.textTranslator ||
    prev.geminiFlashModel !== next.geminiFlashModel ||
    prev.promptPreset !== next.promptPreset ||
    prev.customSystemPrompt !== next.customSystemPrompt ||
    prev.glossaryText !== next.glossaryText ||
    prev.autoPageContext !== next.autoPageContext ||
    prev.contextWindowSize !== next.contextWindowSize
  );
}

export function areSettingsEqual(a: SubPulseSettings, b: SubPulseSettings): boolean {
  return (
    a.enabled === b.enabled &&
    a.mode === b.mode &&
    a.sourceLang === b.sourceLang &&
    a.targetLang === b.targetLang &&
    a.audioProvider === b.audioProvider &&
    a.textTranslator === b.textTranslator &&
    a.bilingual === b.bilingual &&
    a.hideNativeCaptions === b.hideNativeCaptions &&
    a.hudVisible === b.hudVisible &&
    a.hudLocked === b.hudLocked &&
    a.hudBackdrop === b.hudBackdrop &&
    a.hudAccentColor === b.hudAccentColor &&
    a.fontSizePx === b.fontSizePx &&
    a.hudOpacity === b.hudOpacity &&
    a.hudAutoFadeMs === b.hudAutoFadeMs &&
    a.hudPosXPercent === b.hudPosXPercent &&
    a.hudPosYPercent === b.hudPosYPercent &&
    a.vadPauseMs === b.vadPauseMs &&
    a.vadMaxSegmentMs === b.vadMaxSegmentMs &&
    a.lookaheadSeconds === b.lookaheadSeconds &&
    a.backpressureMax === b.backpressureMax &&
    a.experimentalVodLookahead === b.experimentalVodLookahead &&
    a.muteTabAudio === b.muteTabAudio &&
    a.uiTheme === b.uiTheme &&
    a.localHost === b.localHost &&
    a.localPort === b.localPort &&
    a.geminiLiveModel === b.geminiLiveModel &&
    a.geminiFlashModel === b.geminiFlashModel &&
    a.groqWhisperModel === b.groqWhisperModel &&
    a.openaiWhisperModel === b.openaiWhisperModel &&
    a.localWhisperModel === b.localWhisperModel &&
    a.promptPreset === b.promptPreset &&
    a.customSystemPrompt === b.customSystemPrompt &&
    a.glossaryText === b.glossaryText &&
    a.autoPageContext === b.autoPageContext &&
    a.contextWindowSize === b.contextWindowSize &&
    areShortcutsEqual(a.shortcuts, b.shortcuts) &&
    a.keys.geminiApiKey === b.keys.geminiApiKey &&
    a.keys.deepgramApiKey === b.keys.deepgramApiKey &&
    a.keys.groqApiKey === b.keys.groqApiKey &&
    a.keys.openaiApiKey === b.keys.openaiApiKey &&
    a.keys.openaiCompatibleBaseUrl === b.keys.openaiCompatibleBaseUrl &&
    a.keys.openaiCompatibleApiKey === b.keys.openaiCompatibleApiKey &&
    a.keys.openaiCompatibleModel === b.keys.openaiCompatibleModel &&
    a.keys.localToken === b.keys.localToken
  );
}

export function hasConfiguredAudioKey(settings: SubPulseSettings): boolean {
  switch (settings.audioProvider) {
    case 'gemini-live':
    case 'gemini-audio-vad':
      return settings.keys.geminiApiKey.length > 0;
    case 'deepgram-live':
      return settings.keys.deepgramApiKey.length > 0;
    case 'groq-whisper':
      return settings.keys.groqApiKey.length > 0;
    case 'openai-whisper':
      return settings.keys.openaiApiKey.length > 0;
    case 'local-companion':
      return settings.keys.localToken.length > 0;
  }
}

export function hasVodTranscriberKey(settings: SubPulseSettings): boolean {
  return (
    settings.keys.deepgramApiKey.length > 0 ||
    settings.keys.groqApiKey.length > 0 ||
    settings.keys.openaiApiKey.length > 0
  );
}

export function toContentSettingsSnapshot(
  settings: SubPulseSettings,
): ContentSettingsSnapshot {
  const { keys: _omitted, ...publicSettings } = settings;
  return {
    settings: publicSettings,
    configuredAudioKey: hasConfiguredAudioKey(settings),
    vodTranscribeReady: hasVodTranscriberKey(settings),
  };
}

export async function loadSettings(): Promise<SubPulseSettings> {
  const stored = await chrome.storage.local.get(SETTINGS_STORAGE_KEY);
  return sanitizeSettings(stored[SETTINGS_STORAGE_KEY]);
}

export async function saveSettings(
  patch: Partial<Omit<SubPulseSettings, 'keys' | 'shortcuts'>> & {
    keys?: Partial<ApiKeysConfig>;
    shortcuts?: Partial<ShortcutMap>;
  },
): Promise<SubPulseSettings> {
  const current = await loadSettings();
  const merged = sanitizeSettings({
    ...current,
    ...patch,
    shortcuts: {
      ...current.shortcuts,
      ...(patch.shortcuts ?? {}),
    },
    keys: {
      ...current.keys,
      ...(patch.keys ?? {}),
    },
  });
  await chrome.storage.local.set({ [SETTINGS_STORAGE_KEY]: merged });
  return merged;
}
