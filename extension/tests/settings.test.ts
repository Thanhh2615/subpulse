import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SETTINGS,
  SETTINGS_STORAGE_KEY,
  areSettingsEqual,
  coerceMultilineText,
  coerceNumber,
  hasConfiguredAudioKey,
  hasVodTranscriberKey,
  hexToRgba,
  loadSettings,
  normalizeHexColor,
  sanitizeSettings,
  saveSettings,
  shouldInvalidateTranslationCache,
  toContentSettingsSnapshot,
} from '../src/shared/settings';

describe('sanitizeSettings', () => {
  it('returns default settings when raw input is null, undefined, or invalid', () => {
    expect(sanitizeSettings(null)).toEqual(DEFAULT_SETTINGS);
    expect(sanitizeSettings(undefined)).toEqual(DEFAULT_SETTINGS);
    expect(sanitizeSettings('invalid')).toEqual(DEFAULT_SETTINGS);
  });

  it('coerces string numeric payloads and clamps out-of-range values safely', () => {
    const raw = {
      vadPauseMs: '320',
      fontSizePx: ' 26 ',
      localPort: '999999',
      vadMaxSegmentMs: 'abc',
      hudOpacity: '0.1',
      hudPosXPercent: '140',
      hudPosYPercent: '120',
      lookaheadSeconds: '5',
      backpressureMax: '9',
      hudAutoFadeMs: '500',
      bilingual: false,
      mode: 'audio',
      audioProvider: 'gemini-live',
      hudBackdrop: 'cinema',
    };

    const result = sanitizeSettings(raw);

    expect(result.vadPauseMs).toBe(320);
    expect(result.vadPauseMs + 80).toBe(400);
    expect(result.fontSizePx).toBe(26);
    expect(result.localPort).toBe(65535);
    expect(result.vadMaxSegmentMs).toBe(DEFAULT_SETTINGS.vadMaxSegmentMs);
    expect(result.hudOpacity).toBe(0.2);
    expect(result.hudPosXPercent).toBe(100);
    expect(result.hudPosYPercent).toBe(100);
    expect(sanitizeSettings({ hudPosXPercent: '-5', hudPosYPercent: '-10' }).hudPosXPercent).toBe(0);
    expect(sanitizeSettings({ hudPosXPercent: '-5', hudPosYPercent: '-10' }).hudPosYPercent).toBe(0);
    expect(DEFAULT_SETTINGS.hudPosXPercent).toBe(50);
    expect(result.lookaheadSeconds).toBe(10);
    expect(result.backpressureMax).toBe(4);
    expect(result.hudAutoFadeMs).toBe(800);
    expect(result.bilingual).toBe(false);
    expect(result.mode).toBe('audio');
    expect(result.audioProvider).toBe('gemini-live');
    expect(result.hudBackdrop).toBe('cinema');
  });

  it('normalizes HUD accent color to lowercase hex and falls back on invalid values', () => {
    expect(sanitizeSettings({ hudAccentColor: '#FF7A00' }).hudAccentColor).toBe('#ff7a00');
    expect(sanitizeSettings({ hudAccentColor: '00AAFF' }).hudAccentColor).toBe('#00aaff');
    expect(sanitizeSettings({ hudAccentColor: 'red' }).hudAccentColor).toBe(
      DEFAULT_SETTINGS.hudAccentColor,
    );
    expect(sanitizeSettings({ hudAccentColor: '#12' }).hudAccentColor).toBe(
      DEFAULT_SETTINGS.hudAccentColor,
    );
    expect(DEFAULT_SETTINGS.hudAccentColor).toBe('#2dd4bf');
  });

  it('strips unexpected keys and coerces non-loopback localHost safely to 127.0.0.1', () => {
    const result = sanitizeSettings({
      localHost: '192.168.1.50',
      mode: 'unknown-mode',
      keys: {
        geminiApiKey: '  gm-secret-123  ',
        localToken: 'tok-xyz',
      },
    });

    expect(result.localHost).toBe('127.0.0.1');
    expect(result.mode).toBe('auto');
    expect(result.keys.geminiApiKey).toBe('gm-secret-123');
    expect(result.keys.localToken).toBe('tok-xyz');
  });

  it('creates a content snapshot without leaking any API keys or localToken', () => {
    const settings = sanitizeSettings({
      audioProvider: 'gemini-live',
      keys: {
        geminiApiKey: 'secret-key-never-leak',
        localToken: 'local-secret',
      },
    });

    const snapshot = toContentSettingsSnapshot(settings);
    const serialized = JSON.stringify(snapshot);

    expect(serialized).not.toContain('secret-key-never-leak');
    expect(serialized).not.toContain('local-secret');
    expect(snapshot.configuredAudioKey).toBe(true);
    expect(snapshot.settings.audioProvider).toBe('gemini-live');
  });

  it('sanitizes uiTheme and selectable model fields cleanly', () => {
    const valid = sanitizeSettings({
      uiTheme: 'light',
      groqWhisperModel: ' whisper-large-v3 ',
      openaiWhisperModel: 'gpt-4o-transcribe',
      localWhisperModel: 'large-v3-turbo',
    });
    expect(valid.uiTheme).toBe('light');
    expect(valid.groqWhisperModel).toBe('whisper-large-v3');
    expect(valid.openaiWhisperModel).toBe('gpt-4o-transcribe');
    expect(valid.localWhisperModel).toBe('large-v3-turbo');

    const invalid = sanitizeSettings({
      uiTheme: 'neon-purple',
      groqWhisperModel: '   ',
    });
    expect(invalid.uiTheme).toBe('dark');
    expect(invalid.groqWhisperModel).toBe('whisper-large-v3-turbo');
  });

  it('sanitizes promptPreset, multiline prompt/glossary bounds, contextWindowSize, and cache invalidation', () => {
    expect(DEFAULT_SETTINGS.promptPreset).toBe('cinema');
    expect(DEFAULT_SETTINGS.customSystemPrompt).toBe('');
    expect(DEFAULT_SETTINGS.glossaryText).toBe('');
    expect(DEFAULT_SETTINGS.autoPageContext).toBe(true);
    expect(DEFAULT_SETTINGS.contextWindowSize).toBe(4);

    const coerced = sanitizeSettings({
      promptPreset: 'historical',
      customSystemPrompt: `  Keep classical pronouns.\u0000\u0007\r\nUse ${'x'.repeat(1300)}  `,
      glossaryText: `  Han Li = Hàn Lập\r\n${'y'.repeat(2100)}  `,
      autoPageContext: 'false',
      contextWindowSize: '12',
    });

    expect(coerced.promptPreset).toBe('historical');
    expect(coerced.customSystemPrompt).not.toContain('\u0000');
    expect(coerced.customSystemPrompt).not.toContain('\u0007');
    expect(coerced.customSystemPrompt).not.toContain('\r');
    expect(coerced.customSystemPrompt.length).toBeLessThanOrEqual(1200);
    expect(coerced.glossaryText.length).toBeLessThanOrEqual(2000);
    expect(coerced.glossaryText).not.toContain('\r');
    expect(coerced.autoPageContext).toBe(false);
    expect(coerced.contextWindowSize).toBe(8);

    expect(sanitizeSettings({ contextWindowSize: '-3' }).contextWindowSize).toBe(0);
    expect(sanitizeSettings({ contextWindowSize: ' 6 ' }).contextWindowSize).toBe(6);
    expect(sanitizeSettings({ promptPreset: 'unknown-style' }).promptPreset).toBe('cinema');

    const snapshot = toContentSettingsSnapshot(
      sanitizeSettings({
        promptPreset: 'anime',
        customSystemPrompt: 'Keep -san',
        keys: { geminiApiKey: 'secret-should-hide' },
      }),
    );
    expect(snapshot.settings.promptPreset).toBe('anime');
    expect(snapshot.settings.customSystemPrompt).toBe('Keep -san');
    expect(JSON.stringify(snapshot)).not.toContain('secret-should-hide');

    const base = sanitizeSettings({});
    const hudOnlyChange = { ...base, hudOpacity: 0.5, fontSizePx: 30 };
    expect(shouldInvalidateTranslationCache(base, hudOnlyChange)).toBe(false);
    expect(shouldInvalidateTranslationCache(base, { ...base, sourceLang: 'ja' })).toBe(true);
    expect(shouldInvalidateTranslationCache(base, { ...base, targetLang: 'en' })).toBe(true);
    expect(
      shouldInvalidateTranslationCache(base, { ...base, textTranslator: 'openai-compatible' }),
    ).toBe(true);
    expect(
      shouldInvalidateTranslationCache(base, { ...base, promptPreset: 'anime' }),
    ).toBe(true);
    expect(
      shouldInvalidateTranslationCache(base, { ...base, customSystemPrompt: 'Use informal tone' }),
    ).toBe(true);
    expect(
      shouldInvalidateTranslationCache(base, { ...base, glossaryText: 'A = B' }),
    ).toBe(true);
    expect(
      shouldInvalidateTranslationCache(base, { ...base, autoPageContext: false }),
    ).toBe(true);
    expect(
      shouldInvalidateTranslationCache(base, { ...base, contextWindowSize: 6 }),
    ).toBe(true);
  });

  it('supports gemini-audio-vad key check and auto-migrates retired Gemini Live model IDs', () => {
    const vadSettings = sanitizeSettings({
      audioProvider: 'gemini-audio-vad',
      geminiLiveModel: 'gemini-2.0-flash-live-001',
      keys: { geminiApiKey: 'gm-key-123' },
    });

    expect(vadSettings.audioProvider).toBe('gemini-audio-vad');
    expect(hasConfiguredAudioKey(vadSettings)).toBe(true);
    expect(vadSettings.geminiLiveModel).toBe(
      'gemini-2.5-flash-native-audio-preview-12-2025',
    );
    expect(DEFAULT_SETTINGS.geminiLiveModel).toBe(
      'gemini-2.5-flash-native-audio-preview-12-2025',
    );

    const retiredExp = sanitizeSettings({
      geminiLiveModel: 'gemini-2.0-flash-exp',
    });
    expect(retiredExp.geminiLiveModel).toBe(
      'gemini-2.5-flash-native-audio-preview-12-2025',
    );

    const retiredDialog = sanitizeSettings({
      geminiLiveModel: 'gemini-2.5-flash-preview-native-audio-dialog',
    });
    expect(retiredDialog.geminiLiveModel).toBe(
      'gemini-2.5-flash-native-audio-preview-12-2025',
    );

    const customLive = sanitizeSettings({
      geminiLiveModel: 'gemini-2.5-flash-native-audio-preview-09-2025',
    });
    expect(customLive.geminiLiveModel).toBe(
      'gemini-2.5-flash-native-audio-preview-09-2025',
    );
  });

  it('defaults hideNativeCaptions to true, coerces boolean payloads, and exposes it in public snapshot without keys', () => {
    expect(DEFAULT_SETTINGS.hideNativeCaptions).toBe(true);
    expect(sanitizeSettings({}).hideNativeCaptions).toBe(true);
    expect(sanitizeSettings({ hideNativeCaptions: false }).hideNativeCaptions).toBe(false);
    expect(sanitizeSettings({ hideNativeCaptions: 'false' }).hideNativeCaptions).toBe(false);
    expect(sanitizeSettings({ hideNativeCaptions: 'invalid' }).hideNativeCaptions).toBe(true);

    const snapshot = toContentSettingsSnapshot(
      sanitizeSettings({
        hideNativeCaptions: false,
        keys: { geminiApiKey: 'secret-gm-key' },
      }),
    );
    expect(snapshot.settings.hideNativeCaptions).toBe(false);
    expect(JSON.stringify(snapshot)).not.toContain('secret-gm-key');
  });

  it('defaults experimentalVodLookahead to false, coerces boolean values, and reports vodTranscribeReady without leaking keys', () => {
    expect(DEFAULT_SETTINGS.experimentalVodLookahead).toBe(false);
    expect(sanitizeSettings({}).experimentalVodLookahead).toBe(false);
    expect(sanitizeSettings({ experimentalVodLookahead: true }).experimentalVodLookahead).toBe(true);
    expect(sanitizeSettings({ experimentalVodLookahead: 'true' }).experimentalVodLookahead).toBe(true);
    expect(sanitizeSettings({ experimentalVodLookahead: 'invalid' }).experimentalVodLookahead).toBe(false);

    const noKeySnap = toContentSettingsSnapshot(
      sanitizeSettings({ experimentalVodLookahead: true }),
    );
    expect(noKeySnap.vodTranscribeReady).toBe(false);

    const dgSnap = toContentSettingsSnapshot(
      sanitizeSettings({
        experimentalVodLookahead: true,
        keys: { deepgramApiKey: 'dg-secret-never-leak' },
      }),
    );
    expect(dgSnap.vodTranscribeReady).toBe(true);
    expect(JSON.stringify(dgSnap)).not.toContain('dg-secret-never-leak');
  });

  it('defaults Gemini Flash to gemini-3.5-flash-lite and migrates legacy gemini-2.5-flash while preserving custom models', () => {
    expect(DEFAULT_SETTINGS.geminiFlashModel).toBe('gemini-3.5-flash-lite');
    expect(sanitizeSettings({}).geminiFlashModel).toBe('gemini-3.5-flash-lite');
    expect(sanitizeSettings({ geminiFlashModel: '   ' }).geminiFlashModel).toBe(
      'gemini-3.5-flash-lite',
    );
    expect(sanitizeSettings({ geminiFlashModel: 'gemini-2.5-flash' }).geminiFlashModel).toBe(
      'gemini-3.5-flash-lite',
    );
    expect(
      sanitizeSettings({ geminiFlashModel: '  models/gemini-2.5-flash  ' }).geminiFlashModel,
    ).toBe('gemini-3.5-flash-lite');
    expect(
      sanitizeSettings({ geminiFlashModel: 'gemini-3.5-flash-lite' }).geminiFlashModel,
    ).toBe('gemini-3.5-flash-lite');
    expect(sanitizeSettings({ geminiFlashModel: 'gemini-2.5-pro' }).geminiFlashModel).toBe(
      'gemini-2.5-pro',
    );
    expect(sanitizeSettings({ geminiFlashModel: 'custom/model-v1' }).geminiFlashModel).toBe(
      'custom/model-v1',
    );

    const legacySnapshot = toContentSettingsSnapshot(
      sanitizeSettings({ geminiFlashModel: 'gemini-2.5-flash' }),
    );
    expect(legacySnapshot.settings.geminiFlashModel).toBe('gemini-3.5-flash-lite');

    const aqStyleKey = 'AQ.TestPlaceholderKey_0123456789abcdefghijklmnopqrstuvwxyz';
    const aqSettings = sanitizeSettings({
      keys: { geminiApiKey: `  ${aqStyleKey}  ` },
    });
    expect(aqSettings.keys.geminiApiKey).toBe(aqStyleKey);
    expect(aqSettings.keys.geminiApiKey.length).toBeGreaterThan(50);
  });

  it('evaluates VOD transcriber readiness across Deepgram/Groq/OpenAI keys and detects settings differences', () => {
    const base = sanitizeSettings({});
    expect(hasVodTranscriberKey(base)).toBe(false);
    expect(hasVodTranscriberKey(sanitizeSettings({ keys: { groqApiKey: 'gsk-test' } }))).toBe(true);
    expect(hasVodTranscriberKey(sanitizeSettings({ keys: { openaiApiKey: 'sk-test' } }))).toBe(true);
    expect(hasVodTranscriberKey(sanitizeSettings({ keys: { geminiApiKey: 'gm-test' } }))).toBe(false);

    expect(hasConfiguredAudioKey(sanitizeSettings({ audioProvider: 'gemini-audio-vad', keys: { geminiApiKey: 'gm' } }))).toBe(true);
    expect(hasConfiguredAudioKey(sanitizeSettings({ audioProvider: 'local-companion', keys: { localToken: 'tok' } }))).toBe(true);
    expect(hasConfiguredAudioKey(sanitizeSettings({ audioProvider: 'groq-whisper', keys: { groqApiKey: '' } }))).toBe(false);

    expect(areSettingsEqual(base, sanitizeSettings({}))).toBe(true);
    expect(areSettingsEqual(base, { ...base, geminiFlashModel: 'gemini-2.5-pro' })).toBe(false);
    expect(areSettingsEqual(base, { ...base, keys: { ...base.keys, deepgramApiKey: 'dg' } })).toBe(
      false,
    );
  });
});

describe('settings helpers and persistence', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('coerces numeric and multiline helpers at boundaries and converts hex colors to rgba', () => {
    expect(coerceNumber('', 22, 10, 30)).toBe(22);
    expect(coerceNumber('   ', 22, 10, 30)).toBe(22);
    expect(coerceNumber(true, 22, 10, 30)).toBe(22);
    expect(coerceNumber(null, 22, 10, 30)).toBe(22);
    expect(coerceNumber(undefined, 22, 10, 30)).toBe(22);
    expect(coerceNumber(Number.POSITIVE_INFINITY, 22, 10, 30)).toBe(22);
    expect(coerceNumber(' 3.456 ', 1, 0, 10)).toBe(3.46);
    expect(coerceNumber('17.8', 1, 0, 10, true)).toBe(10);
    expect(coerceNumber('-2.6', 1, 0, 10, true)).toBe(0);
    expect(coerceNumber('3.6', 1, 0, 10, true)).toBe(4);

    expect(normalizeHexColor('#ABCDEF', '#000000')).toBe('#abcdef');
    expect(normalizeHexColor(123, '#000000')).toBe('#000000');
    expect(normalizeHexColor('#12345', '#000000')).toBe('#000000');
    expect(hexToRgba('#ff7a00', 0.5)).toBe('rgba(255, 122, 0, 0.5)');
    expect(hexToRgba('2dd4bf', 1)).toBe('rgba(45, 212, 191, 1)');
    expect(hexToRgba('not-a-color', 0.78)).toBe('rgba(45, 212, 191, 0.78)');

    expect(coerceMultilineText('line1\r\nline2\rline3\u0000\u007f\ttab', 'fallback', 50)).toBe(
      'line1\nline2\nline3\ttab',
    );
    expect(coerceMultilineText('  abcdef  ', 'fallback', 3)).toBe('abc');
    expect(coerceMultilineText(42, 'fallback', 10)).toBe('fallback');
  });

  it('loadSettings migrates persisted legacy Gemini Flash and saveSettings merges partial keys and shortcuts', async () => {
    const stored: Record<string, unknown> = {
      [SETTINGS_STORAGE_KEY]: {
        geminiFlashModel: 'gemini-2.5-flash',
        audioProvider: 'deepgram-live',
        targetLang: 'ja',
        keys: {
          deepgramApiKey: 'dg-existing',
          geminiApiKey: 'gm-existing',
        },
        shortcuts: {
          toggleTranslation: 'ctrl+alt+t',
        },
      },
    };
    const getSpy = vi.fn(async (key: string) => ({ [key]: stored[key] }));
    const setSpy = vi.fn(async (patch: Record<string, unknown>) => {
      Object.assign(stored, patch);
    });
    vi.stubGlobal('chrome', {
      storage: {
        local: { get: getSpy, set: setSpy },
      },
    });

    const loaded = await loadSettings();
    expect(loaded.geminiFlashModel).toBe('gemini-3.5-flash-lite');
    expect(loaded.audioProvider).toBe('deepgram-live');
    expect(loaded.targetLang).toBe('ja');
    expect(loaded.keys.deepgramApiKey).toBe('dg-existing');
    expect(loaded.shortcuts.toggleTranslation).toBe('Ctrl+Alt+T');

    const saved = await saveSettings({
      targetLang: 'en',
      keys: { deepgramApiKey: 'dg-updated' },
      shortcuts: { toggleBilingual: 'alt+shift+b' },
    });
    expect(saved.targetLang).toBe('en');
    expect(saved.geminiFlashModel).toBe('gemini-3.5-flash-lite');
    expect(saved.keys.deepgramApiKey).toBe('dg-updated');
    expect(saved.keys.geminiApiKey).toBe('gm-existing');
    expect(saved.shortcuts).toEqual({
      toggleTranslation: 'Ctrl+Alt+T',
      toggleBilingual: 'Alt+Shift+B',
      toggleHud: 'Alt+H',
      toggleLock: 'Alt+L',
    });
    expect(getSpy).toHaveBeenCalledWith(SETTINGS_STORAGE_KEY);
    expect(setSpy).toHaveBeenCalledWith({ [SETTINGS_STORAGE_KEY]: saved });
    expect(stored[SETTINGS_STORAGE_KEY]).toEqual(saved);
  });
});
