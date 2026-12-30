import { describe, expect, it, vi } from 'vitest';
import { createBackgroundController } from '../src/background/controller';
import {
  buildTranslationCacheKey,
  createMemoryTranslationCache,
} from '../src/background/translation-cache';
import { TranslatorHttpError } from '../src/providers/text-translator';
import { DEFAULT_SETTINGS } from '../src/shared/settings';
import type { RuntimeMessage, SubPulseSettings, VodProcessWindowResponse } from '../src/shared/types';

describe('createBackgroundController', () => {
  it('switches HUD ownership between top frame and fullscreen iframe and cleans up on tab close', async () => {
    const sentToFrames: Array<{ tabId: number; frameId: number; message: unknown }> = [];
    const stoppedTabs: number[] = [];

    const configuredSettings = {
      ...DEFAULT_SETTINGS,
      keys: { ...DEFAULT_SETTINGS.keys, geminiApiKey: 'gm-test-key' },
    };
    const controller = createBackgroundController({
      loadSettings: async () => configuredSettings,
      saveSettings: async () => configuredSettings,
      sendToFrame: async (tabId, frameId, message) => {
        sentToFrames.push({ tabId, frameId, message });
      },
      sendToTabAll: async () => {},
      getMediaStreamId: async () => 'stream-abc',
      ensureOffscreenDocument: async () => {},
      startOffscreenCapture: async () => ({ ok: true }),
      stopOffscreenCapture: async () => {
        stoppedTabs.push(1);
      },
      updateOffscreenSettings: async () => {},
      setBadge: async () => {},
      translateBatch: async (items) => items.map((s) => `VI:${s}`),
    });

    await controller.handleFrameReport(5, 0, {
      hasVideo: true,
      isPlaying: true,
      isFullscreen: false,
      hasSubtitles: false,
    });
    expect(sentToFrames[sentToFrames.length - 1]).toEqual({
      tabId: 5,
      frameId: 0,
      message: { type: 'HUD_SET_ACTIVE', active: true },
    });

    // Cross-origin iframe 9 enters fullscreen -> frame 0 deactivated, frame 9 activated
    sentToFrames.length = 0;
    await controller.handleFrameReport(5, 9, {
      hasVideo: true,
      isPlaying: true,
      isFullscreen: true,
      hasSubtitles: false,
    });

    expect(sentToFrames).toContainEqual({
      tabId: 5,
      frameId: 0,
      message: { type: 'HUD_SET_ACTIVE', active: false },
    });
    expect(sentToFrames).toContainEqual({
      tabId: 5,
      frameId: 9,
      message: { type: 'HUD_SET_ACTIVE', active: true },
    });

    const translateResp = await controller.handleTranslateBatch({
      type: 'TRANSLATE_BATCH',
      items: ['Watch out'],
      contextLines: [],
      sourceLang: 'en',
      targetLang: 'vi',
    });
    expect(translateResp).toEqual({ ok: true, translations: ['VI:Watch out'] });

    // Start capture for tab 5, then close tab 5 -> offscreen capture stops
    const started = await controller.handleStartCapture(5);
    expect(started.capturing).toBe(true);

    await controller.handleTabRemoved(5);
    expect(stoppedTabs).toHaveLength(1);
  });

  it('rejects capture cleanly with AUTH_REQUIRED message when cloud key is missing', async () => {
    const controller = createBackgroundController({
      loadSettings: async () => ({
        ...DEFAULT_SETTINGS,
        audioProvider: 'gemini-live',
      }),
      saveSettings: async () => DEFAULT_SETTINGS,
      sendToFrame: vi.fn(async () => {}),
      sendToTabAll: vi.fn(async () => {}),
      getMediaStreamId: vi.fn(async () => 'stream-x'),
      ensureOffscreenDocument: vi.fn(async () => {}),
      startOffscreenCapture: vi.fn(async () => ({ ok: true })),
      stopOffscreenCapture: vi.fn(async () => {}),
      updateOffscreenSettings: vi.fn(async () => {}),
      setBadge: vi.fn(async () => {}),
      translateBatch: vi.fn(async () => []),
    });

    const status = await controller.handleStartCapture(8);
    expect(status.capturing).toBe(false);
    expect(status.telemetryMode).toBe('AUTH_REQUIRED');
    expect(status.lastError).toBeTruthy();
  });

  it('does not mark tab as capturing when offscreen start fails with transport error', async () => {
    const configured = {
      ...DEFAULT_SETTINGS,
      keys: { ...DEFAULT_SETTINGS.keys, geminiApiKey: 'gm-test-key' },
    };
    const controller = createBackgroundController({
      loadSettings: async () => configured,
      saveSettings: async () => configured,
      sendToFrame: vi.fn(async () => {}),
      sendToTabAll: vi.fn(async () => {}),
      getMediaStreamId: vi.fn(async () => 'stream-x'),
      ensureOffscreenDocument: vi.fn(async () => {}),
      startOffscreenCapture: vi.fn(async () => ({
        ok: false,
        code: 'CONNECTION_ERROR' as const,
        error: 'WebSocket handshake failed',
      })),
      stopOffscreenCapture: vi.fn(async () => {}),
      updateOffscreenSettings: vi.fn(async () => {}),
      setBadge: vi.fn(async () => {}),
      translateBatch: vi.fn(async () => []),
    });

    const status = await controller.handleStartCapture(9);
    expect(status.capturing).toBe(false);
    expect(status.telemetryMode).toBe('RECONNECTING');
    expect(status.lastError).toBe('WebSocket handshake failed');
  });

  it('merges cross-origin iframe placeholder pageContext with tab title for Tier 0 batch translation and Live Audio capture', async () => {
    const translateSpy = vi.fn(async (items: readonly string[]) =>
      items.map((s) => `VI:${s}`),
    );
    const startOffscreenSpy = vi.fn(async () => ({ ok: true }));
    const updateOffscreenSpy = vi.fn(async () => {});

    let stored = {
      ...DEFAULT_SETTINGS,
      keys: { ...DEFAULT_SETTINGS.keys, geminiApiKey: 'gm-test-key' },
    };

    const controller = createBackgroundController({
      loadSettings: async () => stored,
      saveSettings: async (patch) => {
        stored = { ...stored, ...patch };
        return stored;
      },
      sendToFrame: vi.fn(async () => {}),
      sendToTabAll: vi.fn(async () => {}),
      getMediaStreamId: async () => 'stream-iframe',
      ensureOffscreenDocument: async () => {},
      startOffscreenCapture: startOffscreenSpy,
      stopOffscreenCapture: vi.fn(async () => {}),
      updateOffscreenSettings: updateOffscreenSpy,
      setBadge: vi.fn(async () => {}),
      translateBatch: translateSpy,
      getTabPageContext: async () => ({
        title: 'Phàm Nhân Tu Tiên Tập 12 - YouTube',
      }),
    });

    await controller.handleFrameReport(
      21,
      9,
      {
        hasVideo: true,
        isPlaying: true,
        isFullscreen: true,
        hasSubtitles: true,
      },
      { title: 'Player', description: 'Ký sự tu tiên' },
    );

    const pairs = [{ original: '前面有禁制', translated: 'Phía trước có cấm chế' }];
    await controller.handleTranslateBatch(
      {
        type: 'TRANSLATE_BATCH',
        items: ['小心些'],
        contextLines: ['前面有禁制'],
        contextPairs: pairs,
        sourceLang: 'zh',
        targetLang: 'vi',
        pageContext: { title: 'Player', description: 'Ký sự tu tiên' },
      },
      21,
      { title: 'Phàm Nhân Tu Tiên Tập 12 - YouTube' },
    );

    expect(translateSpy).toHaveBeenCalledWith(
      ['小心些'],
      ['前面有禁制'],
      'zh',
      'vi',
      stored,
      pairs,
      {
        title: 'Phàm Nhân Tu Tiên Tập 12',
        description: 'Ký sự tu tiên',
      },
    );

    await controller.handleStartCapture(21);
    expect(startOffscreenSpy).toHaveBeenCalledWith(
      'stream-iframe',
      21,
      stored,
      {
        title: 'Phàm Nhân Tu Tiên Tập 12',
        description: 'Ký sự tu tiên',
      },
    );

    await controller.handleUpdateSettings({ promptPreset: 'historical' }, 21);
    expect(updateOffscreenSpy).toHaveBeenCalledWith(
      expect.objectContaining({ promptPreset: 'historical' }),
      {
        title: 'Phàm Nhân Tu Tiên Tập 12',
        description: 'Ký sự tu tiên',
      },
    );
  });

  it('recovers telemetryMode from RECONNECTING to SUB on subtitle detection and resolves pageContext on external storage updates', async () => {
    const badges: Array<{ tabId: number; text: string }> = [];
    const updateOffscreenSpy = vi.fn(async () => {});
    const initialSettings = {
      ...DEFAULT_SETTINGS,
      autoPageContext: false,
      keys: { ...DEFAULT_SETTINGS.keys, geminiApiKey: 'gm-test-key' },
    };

    const controller = createBackgroundController({
      loadSettings: async () => initialSettings,
      saveSettings: async (patch) => ({ ...initialSettings, ...patch }),
      sendToFrame: vi.fn(async () => {}),
      sendToTabAll: vi.fn(async () => {}),
      getMediaStreamId: async () => 'stream-ok',
      getTabPageContext: async () => ({
        title: 'External Update Video - YouTube',
      }),
      ensureOffscreenDocument: vi.fn(async () => {}),
      startOffscreenCapture: vi.fn(async () => ({ ok: true })),
      stopOffscreenCapture: vi.fn(async () => {}),
      updateOffscreenSettings: updateOffscreenSpy,
      setBadge: async (tabId, text) => {
        badges.push({ tabId, text });
      },
      translateBatch: vi.fn(async () => []),
    });

    // Simulate failed audio error leaving tab in RECONNECTING
    await controller.handleOffscreenError(31, 'CONNECTION_ERROR', 'AudioNode crash');
    expect(controller.getTabStatus(31).telemetryMode).toBe('RECONNECTING');
    expect(controller.getTabStatus(31).lastError).toBe('AudioNode crash');

    // Frame discovers subtitles -> cleanly recovers to SUB and clears stale audio error
    await controller.handleFrameReport(31, 0, {
      hasVideo: true,
      isPlaying: true,
      isFullscreen: false,
      hasSubtitles: true,
    });
    expect(controller.getTabStatus(31).telemetryMode).toBe('SUB');
    expect(controller.getTabStatus(31).lastError).toBeNull();
    expect(badges[badges.length - 1]).toEqual({ tabId: 31, text: 'SUB' });

    // Start live capture with autoPageContext=false, then enable autoPageContext externally via storage.onChanged
    await controller.handleStartCapture(31);
    const updatedExternal = { ...initialSettings, autoPageContext: true };
    await controller.handleExternalSettingsUpdate(updatedExternal);
    expect(updateOffscreenSpy).toHaveBeenCalledWith(updatedExternal, {
      title: 'External Update Video',
    });
  });

  it('stops offscreen capture and clears capturing flag on fatal AUTH_REQUIRED error while keeping error banner and mode', async () => {
    const stopSpy = vi.fn(async () => {});
    const badges: Array<{ tabId: number; text: string }> = [];
    const configured = {
      ...DEFAULT_SETTINGS,
      keys: { ...DEFAULT_SETTINGS.keys, geminiApiKey: 'gm-test-key' },
    };

    const controller = createBackgroundController({
      loadSettings: async () => configured,
      saveSettings: async () => configured,
      sendToFrame: vi.fn(async () => {}),
      sendToTabAll: vi.fn(async () => {}),
      getMediaStreamId: async () => 'stream-42',
      ensureOffscreenDocument: vi.fn(async () => {}),
      startOffscreenCapture: vi.fn(async () => ({ ok: true })),
      stopOffscreenCapture: stopSpy,
      updateOffscreenSettings: vi.fn(async () => {}),
      setBadge: async (tabId, text) => {
        badges.push({ tabId, text });
      },
      translateBatch: vi.fn(async () => []),
    });

    const started = await controller.handleStartCapture(42);
    expect(started.capturing).toBe(true);

    await controller.handleOffscreenError(42, 'AUTH_REQUIRED', 'API key rejected');

    expect(stopSpy).toHaveBeenCalledTimes(1);
    const status = controller.getTabStatus(42);
    expect(status.capturing).toBe(false);
    expect(status.telemetryMode).toBe('AUTH_REQUIRED');
    expect(status.lastError).toBe('API key rejected');
    expect(badges[badges.length - 1]).toEqual({ tabId: 42, text: 'KEY' });
  });

  it('propagates retryAfterMs from TranslatorHttpError on handleTranslateBatch failure', async () => {
    const controller = createBackgroundController({
      loadSettings: async () => DEFAULT_SETTINGS,
      saveSettings: async () => DEFAULT_SETTINGS,
      sendToFrame: vi.fn(async () => {}),
      sendToTabAll: vi.fn(async () => {}),
      getMediaStreamId: async () => 'stream-429',
      ensureOffscreenDocument: vi.fn(async () => {}),
      startOffscreenCapture: vi.fn(async () => ({ ok: true })),
      stopOffscreenCapture: vi.fn(async () => {}),
      updateOffscreenSettings: vi.fn(async () => {}),
      setBadge: vi.fn(async () => {}),
      translateBatch: async () => {
        throw new TranslatorHttpError('[SubPulse:GeminiFlash] HTTP 429', 429, 7500);
      },
    });

    const resp = await controller.handleTranslateBatch({
      type: 'TRANSLATE_BATCH',
      items: ['Hello'],
      contextLines: [],
      sourceLang: 'en',
      targetLang: 'vi',
    });

    expect(resp).toEqual({
      ok: false,
      error: '[SubPulse:GeminiFlash] HTTP 429',
      retryAfterMs: 7500,
    });
  });

  it('serves 100% cache hits without calling translateBatch, splices partial hits/misses in order, isolates secrets, and clears cache', async () => {
    const cache = createMemoryTranslationCache(100);
    let activeSettings: SubPulseSettings = {
      ...DEFAULT_SETTINGS,
      textTranslator: 'gemini-flash',
      geminiFlashModel: 'gemini-2.5-flash',
      promptPreset: 'cinema',
      keys: { ...DEFAULT_SETTINGS.keys, geminiApiKey: 'key-secret-1' },
    };

    const translateSpy = vi.fn(async (items: readonly string[]) =>
      items.map((item) => `VI:${item}`),
    );

    const controller = createBackgroundController({
      loadSettings: async () => activeSettings,
      saveSettings: async () => activeSettings,
      sendToFrame: vi.fn(async () => {}),
      sendToTabAll: vi.fn(async () => {}),
      getMediaStreamId: async () => 'stream-cache',
      ensureOffscreenDocument: vi.fn(async () => {}),
      startOffscreenCapture: vi.fn(async () => ({ ok: true })),
      stopOffscreenCapture: vi.fn(async () => {}),
      updateOffscreenSettings: vi.fn(async () => {}),
      setBadge: vi.fn(async () => {}),
      translateBatch: translateSpy,
      translationCache: cache,
    });

    // Cold batch: translates A and C, persists them
    const first = await controller.handleTranslateBatch({
      type: 'TRANSLATE_BATCH',
      items: ['Line A', 'Line C'],
      contextLines: ['Prev'],
      contextPairs: [{ original: 'Prev', translated: 'Trước' }],
      sourceLang: 'en',
      targetLang: 'vi',
      pageContext: { title: 'Video Demo' },
    });
    expect(first).toEqual({ ok: true, translations: ['VI:Line A', 'VI:Line C'] });
    expect(translateSpy).toHaveBeenCalledTimes(1);

    // 100% hit even if secret API key rotates -> must NOT call translateBatch
    activeSettings = {
      ...activeSettings,
      keys: { ...activeSettings.keys, geminiApiKey: 'key-secret-2' },
    };
    const fullHit = await controller.handleTranslateBatch({
      type: 'TRANSLATE_BATCH',
      items: ['Line A', 'Line C'],
      contextLines: ['Prev'],
      contextPairs: [{ original: 'Prev', translated: 'Trước' }],
      sourceLang: 'en',
      targetLang: 'vi',
      pageContext: { title: 'Video Demo' },
    });
    expect(fullHit).toEqual({ ok: true, translations: ['VI:Line A', 'VI:Line C'] });
    expect(translateSpy).toHaveBeenCalledTimes(1);

    // Partial hit/miss: cache keys are scoped by preceding line, so Line A (same prev) hits and
    // only the new following item 'Line B' is translated and spliced in order
    const partial = await controller.handleTranslateBatch({
      type: 'TRANSLATE_BATCH',
      items: ['Line A', 'Line B'],
      contextLines: ['Prev'],
      contextPairs: [{ original: 'Prev', translated: 'Trước' }],
      sourceLang: 'en',
      targetLang: 'vi',
      pageContext: { title: 'Video Demo' },
    });
    expect(partial).toEqual({
      ok: true,
      translations: ['VI:Line A', 'VI:Line B'],
    });
    expect(translateSpy).toHaveBeenCalledTimes(2);
    expect(translateSpy.mock.calls[1]?.[0]).toEqual(['Line B']);

    // Switching promptPreset misses cache cleanly
    activeSettings = { ...activeSettings, promptPreset: 'anime' };
    await controller.handleTranslateBatch({
      type: 'TRANSLATE_BATCH',
      items: ['Line A'],
      contextLines: [],
      sourceLang: 'en',
      targetLang: 'vi',
      pageContext: { title: 'Video Demo' },
    });
    expect(translateSpy).toHaveBeenCalledTimes(3);

    // Clear translation cache resets stored items
    const clearResp = await controller.handleClearTranslationCache();
    expect(clearResp).toEqual({ ok: true });
    expect(await cache.size()).toBe(0);
  });

  it('returns translated items without waiting for slow persistent cache writes', async () => {
    let releaseSetMany!: () => void;
    const slowWrite = new Promise<void>((resolve) => {
      releaseSetMany = resolve;
    });
    const setManySpy = vi.fn(async () => {
      await slowWrite;
    });
    const activeSettings: SubPulseSettings = {
      ...DEFAULT_SETTINGS,
      keys: { ...DEFAULT_SETTINGS.keys, geminiApiKey: 'key-slow-cache' },
    };
    const controller = createBackgroundController({
      loadSettings: async () => activeSettings,
      saveSettings: async () => activeSettings,
      sendToFrame: vi.fn(async () => {}),
      sendToTabAll: vi.fn(async () => {}),
      getMediaStreamId: vi.fn(async () => 'stream-slow-cache'),
      ensureOffscreenDocument: vi.fn(async () => {}),
      startOffscreenCapture: vi.fn(async () => ({ ok: true })),
      stopOffscreenCapture: vi.fn(async () => {}),
      updateOffscreenSettings: vi.fn(async () => {}),
      setBadge: vi.fn(async () => {}),
      translateBatch: vi.fn(async (items: readonly string[]) => items.map((s) => `VI:${s}`)),
      translationCache: {
        getMany: vi.fn(async () => new Map<string, string>()),
        setMany: setManySpy,
        clear: vi.fn(async () => {}),
        size: vi.fn(async () => 0),
      },
    });

    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        controller.handleTranslateBatch({
          type: 'TRANSLATE_BATCH',
          items: ['Fast line'],
          contextLines: [],
          sourceLang: 'en',
          targetLang: 'vi',
        }),
        new Promise<'timeout'>((resolve) => {
          timeoutId = setTimeout(() => resolve('timeout'), 50);
        }),
      ]);
      expect(result).toEqual({ ok: true, translations: ['VI:Fast line'] });
      expect(setManySpy).toHaveBeenCalledTimes(1);
    } finally {
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
      }
      releaseSetMany();
    }
    await Promise.resolve();
  });

  it('activates fallback top frame 0 for detached WebAudio-only tabs and hands off cleanly when a child media frame mounts', async () => {
    const sentToFrames: Array<{ tabId: number; frameId: number; message: unknown }> = [];
    const configured = {
      ...DEFAULT_SETTINGS,
      keys: { ...DEFAULT_SETTINGS.keys, geminiApiKey: 'gm-test-key' },
    };

    const controller = createBackgroundController({
      loadSettings: async () => configured,
      saveSettings: async () => configured,
      sendToFrame: async (tabId, frameId, message) => {
        sentToFrames.push({ tabId, frameId, message });
      },
      sendToTabAll: async () => {},
      getMediaStreamId: async () => 'stream-webaudio',
      ensureOffscreenDocument: async () => {},
      startOffscreenCapture: async () => ({ ok: true }),
      stopOffscreenCapture: async () => {},
      updateOffscreenSettings: async () => {},
      setBadge: async () => {},
      translateBatch: async () => [],
    });

    // Tab 31 has no DOM media frames (activeFrameId === null) -> top frame 0 becomes fallback HUD host
    const started = await controller.handleStartCapture(31);
    expect(started.capturing).toBe(true);
    expect(sentToFrames).toContainEqual({
      tabId: 31,
      frameId: 0,
      message: { type: 'HUD_SET_ACTIVE', active: true },
    });

    sentToFrames.length = 0;
    const livePayload = {
      stableText: 'Xin chào',
      unstableText: '',
      originalText: 'Hello',
      telemetryMode: 'LIVE' as const,
      latencyMs: 420,
    };
    await controller.handleOffscreenEvent(31, livePayload);
    expect(sentToFrames).toContainEqual({
      tabId: 31,
      frameId: 0,
      message: { type: 'HUD_SUBTITLE_EVENT', payload: livePayload },
    });

    sentToFrames.length = 0;
    await controller.handleStopCapture(31);
    expect(sentToFrames).toContainEqual({
      tabId: 31,
      frameId: 0,
      message: {
        type: 'HUD_SUBTITLE_EVENT',
        payload: {
          stableText: '',
          unstableText: '',
          originalText: '',
          telemetryMode: 'IDLE',
          latencyMs: null,
        },
      },
    });
    expect(sentToFrames).toContainEqual({
      tabId: 31,
      frameId: 0,
      message: { type: 'HUD_SET_ACTIVE', active: false },
    });

    // Tab 32 starts in detached-audio fallback (frame 0), then hands off when child iframe 9 reports video
    sentToFrames.length = 0;
    await controller.handleStartCapture(32);
    expect(sentToFrames).toContainEqual({
      tabId: 32,
      frameId: 0,
      message: { type: 'HUD_SET_ACTIVE', active: true },
    });

    sentToFrames.length = 0;
    await controller.handleFrameReport(32, 9, {
      hasVideo: true,
      isPlaying: true,
      isFullscreen: false,
      hasSubtitles: false,
    });
    expect(sentToFrames).toContainEqual({
      tabId: 32,
      frameId: 0,
      message: { type: 'HUD_SET_ACTIVE', active: false },
    });
    expect(sentToFrames).toContainEqual({
      tabId: 32,
      frameId: 9,
      message: { type: 'HUD_SET_ACTIVE', active: true },
    });
  });

  it('reconciles active offscreen capture after Service Worker wake-up so engine switching works mid-listen without creating a new tab', async () => {
    const sentToFrames: Array<{ tabId: number; frameId: number; message: unknown }> = [];
    const badges: Array<{ tabId: number; text: string }> = [];
    let offscreenState: { capturing: boolean; tabId: number } = {
      capturing: true,
      tabId: 55,
    };
    const updateOffscreenSpy = vi.fn(async () => ({ ok: true as const }));
    const stopOffscreenSpy = vi.fn(async () => {
      offscreenState = { capturing: false, tabId: 0 };
    });

    const initial = {
      ...DEFAULT_SETTINGS,
      audioProvider: 'gemini-live' as const,
      keys: {
        ...DEFAULT_SETTINGS.keys,
        geminiApiKey: 'gm-key',
        groqApiKey: 'gsk-key',
        localToken: 'tok-local',
      },
    };

    // Fresh controller simulates MV3 Service Worker cold wake-up while offscreen is STILL capturing tab 55
    const controller = createBackgroundController({
      loadSettings: async () => initial,
      saveSettings: async (patch) => ({ ...initial, ...patch }),
      sendToFrame: async (tabId, frameId, message) => {
        sentToFrames.push({ tabId, frameId, message });
      },
      sendToTabAll: vi.fn(async () => {}),
      getMediaStreamId: vi.fn(async () => 'stream-new'),
      ensureOffscreenDocument: vi.fn(async () => {}),
      getOffscreenState: async () => offscreenState,
      startOffscreenCapture: vi.fn(async () => ({ ok: true })),
      stopOffscreenCapture: stopOffscreenSpy,
      updateOffscreenSettings: updateOffscreenSpy,
      setBadge: async (tabId, text) => {
        badges.push({ tabId, text });
      },
      translateBatch: vi.fn(async () => []),
    });

    // Reconciled status accurately shows capturing: true
    const statusBefore = await controller.getTabStatusAsync(55);
    expect(statusBefore.capturing).toBe(true);

    // User switches engine to local-companion mid-listen -> hot-swaps seamlessly on tab 55 & updates badge/mode to LOCAL
    const switchedToLocal = { ...initial, audioProvider: 'local-companion' as const };
    await controller.handleExternalSettingsUpdate(switchedToLocal);
    expect(updateOffscreenSpy).toHaveBeenCalledWith(switchedToLocal, null);
    expect(controller.getTabStatus(55).telemetryMode).toBe('LOCAL');
    expect(badges[badges.length - 1]).toEqual({ tabId: 55, text: 'LOC' });

    // Switching to an engine missing an API key stops cleanly and surfaces AUTH_REQUIRED instead of dead silence
    const missingKeySettings = {
      ...initial,
      audioProvider: 'deepgram-live' as const,
      keys: { ...initial.keys, deepgramApiKey: '' },
    };
    await controller.handleExternalSettingsUpdate(missingKeySettings);
    expect(stopOffscreenSpy).toHaveBeenCalledTimes(1);
    expect(controller.getTabStatus(55).capturing).toBe(false);
    expect(controller.getTabStatus(55).telemetryMode).toBe('AUTH_REQUIRED');
    expect(controller.getTabStatus(55).lastError).toBeTruthy();
  });

  it('keeps live capture alive across web page navigation on the same tab, purges stale frames/flags, re-activates HUD on load complete, and stops on restricted URLs', async () => {
    const sentToFrames: Array<{ tabId: number; frameId: number; message: unknown }> = [];
    const badges: Array<{ tabId: number; text: string }> = [];
    const stopSpy = vi.fn(async () => {});
    const startSpy = vi.fn(async () => ({ ok: true }));
    const configured = {
      ...DEFAULT_SETTINGS,
      keys: { ...DEFAULT_SETTINGS.keys, geminiApiKey: 'gm-key' },
    };

    let currentTitle = 'First Video - YouTube';
    const controller = createBackgroundController({
      loadSettings: async () => configured,
      saveSettings: async () => configured,
      sendToFrame: async (tabId, frameId, message) => {
        sentToFrames.push({ tabId, frameId, message });
      },
      sendToTabAll: vi.fn(async () => {}),
      getMediaStreamId: vi.fn(async () => 'stream-nav'),
      getTabPageContext: async () => ({ title: currentTitle }),
      ensureOffscreenDocument: vi.fn(async () => {}),
      startOffscreenCapture: startSpy,
      stopOffscreenCapture: stopSpy,
      updateOffscreenSettings: vi.fn(async () => ({ ok: true })),
      setBadge: async (tabId, text) => {
        badges.push({ tabId, text });
      },
      translateBatch: vi.fn(async () => []),
    });

    // Old page had iframe 9 with video + subtitles
    await controller.handleFrameReport(70, 9, {
      hasVideo: true,
      isPlaying: true,
      isFullscreen: false,
      hasSubtitles: true,
    });
    expect(controller.getTabStatus(70).hasSubtitles).toBe(true);

    // Start live capture on tab 70
    const started = await controller.handleStartCapture(70);
    expect(started.capturing).toBe(true);

    // Tab 70 navigates to a brand-new web page (old iframe 9 never sent FRAME_REMOVED)
    sentToFrames.length = 0;
    currentTitle = 'Second Page Article';
    await controller.handleTabNavigated(70, 'https://example.com/page-2');

    expect(stopSpy).not.toHaveBeenCalled();
    expect(controller.getTabStatus(70).capturing).toBe(true);
    expect(controller.getTabStatus(70).activeFrameId).toBeNull();
    expect(controller.getTabStatus(70).hasVideo).toBe(false);
    expect(controller.getTabStatus(70).hasSubtitles).toBe(false);

    // Page 2 finishes loading -> controller re-activates fallback HUD on top frame 0
    await controller.handleTabLoadComplete(70, 'https://example.com/page-2');
    expect(sentToFrames).toContainEqual({
      tabId: 70,
      frameId: 0,
      message: { type: 'HUD_SET_ACTIVE', active: true },
    });

    // Starting capture again on the SAME capturing tab stops the old stream first cleanly
    await controller.handleStartCapture(70);
    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(startSpy).toHaveBeenCalledTimes(2);

    // Navigating capturing tab to chrome://settings stops capture cleanly
    await controller.handleTabNavigated(70, 'chrome://settings');
    expect(stopSpy).toHaveBeenCalledTimes(2);
    expect(controller.getTabStatus(70).capturing).toBe(false);
  });

  it('guards against stale slow engine hot-swaps overwriting newer swaps or stopped capture, and stops offscreen on AUTH_REQUIRED after SW wake-up', async () => {
    const badges: Array<{ tabId: number; text: string }> = [];
    let resolveSlowSwap!: () => void;
    const slowSwapDeferred = new Promise<void>((res) => {
      resolveSlowSwap = res;
    });
    let updateCallCount = 0;

    const base = {
      ...DEFAULT_SETTINGS,
      audioProvider: 'gemini-live' as const,
      keys: {
        ...DEFAULT_SETTINGS.keys,
        geminiApiKey: 'gm-key',
        groqApiKey: 'gsk-key',
        localToken: 'tok-local',
      },
    };

    const controller = createBackgroundController({
      loadSettings: async () => base,
      saveSettings: async () => base,
      sendToFrame: vi.fn(async () => {}),
      sendToTabAll: vi.fn(async () => {}),
      getMediaStreamId: vi.fn(async () => 'stream-gen'),
      ensureOffscreenDocument: vi.fn(async () => {}),
      startOffscreenCapture: vi.fn(async () => ({ ok: true })),
      stopOffscreenCapture: vi.fn(async () => {}),
      updateOffscreenSettings: vi.fn(async () => {
        updateCallCount += 1;
        if (updateCallCount === 1 || updateCallCount === 3) {
          await slowSwapDeferred;
        }
        return { ok: true as const };
      }),
      setBadge: async (tabId, text) => {
        badges.push({ tabId, text });
      },
      translateBatch: vi.fn(async () => []),
    });

    await controller.handleStartCapture(81);

    // Trigger slow swap #1 to local-companion, then immediately trigger fast swap #2 to groq-whisper
    const slowSwap = controller.handleExternalSettingsUpdate({
      ...base,
      audioProvider: 'local-companion',
    });
    const fastSwap = controller.handleExternalSettingsUpdate({
      ...base,
      audioProvider: 'groq-whisper',
    });
    await fastSwap;
    expect(controller.getTabStatus(81).telemetryMode).toBe('LIVE');
    expect(badges[badges.length - 1]).toEqual({ tabId: 81, text: 'LIVE' });

    // Resolving superseded slow swap #1 MUST NOT revert mode/badge to LOCAL/LOC
    resolveSlowSwap();
    await slowSwap;
    expect(controller.getTabStatus(81).telemetryMode).toBe('LIVE');
    expect(badges[badges.length - 1]).toEqual({ tabId: 81, text: 'LIVE' });

    // Fresh controller after SW cold wake-up: AUTH_REQUIRED error from offscreen reconciles active capture and stops it
    const coldStopSpy = vi.fn(async () => {});
    const coldBadges: Array<{ tabId: number; text: string }> = [];
    const coldController = createBackgroundController({
      loadSettings: async () => base,
      saveSettings: async () => base,
      sendToFrame: vi.fn(async () => {}),
      sendToTabAll: vi.fn(async () => {}),
      getMediaStreamId: vi.fn(async () => 'stream-cold'),
      ensureOffscreenDocument: vi.fn(async () => {}),
      getOffscreenState: async () => ({ capturing: true, tabId: 82 }),
      startOffscreenCapture: vi.fn(async () => ({ ok: true })),
      stopOffscreenCapture: coldStopSpy,
      updateOffscreenSettings: vi.fn(async () => ({ ok: true })),
      setBadge: async (tabId, text) => {
        coldBadges.push({ tabId, text });
      },
      translateBatch: vi.fn(async () => []),
    });

    await coldController.handleOffscreenError(82, 'AUTH_REQUIRED', 'Expired API key');
    expect(coldStopSpy).toHaveBeenCalledTimes(1);
    expect(coldController.getTabStatus(82).capturing).toBe(false);
    expect(coldController.getTabStatus(82).telemetryMode).toBe('AUTH_REQUIRED');
    expect(coldBadges[coldBadges.length - 1]).toEqual({ tabId: 82, text: 'KEY' });
  });

  it('mutates settings centrally once inside handleCommand (preventing multi-iframe toggle races) and deduplicates rapid duplicate commands', async () => {
    let currentSettings = { ...DEFAULT_SETTINGS, bilingual: true, hudLocked: false, enabled: true };
    const savedPatches: Array<Partial<typeof DEFAULT_SETTINGS>> = [];
    const sentToTab: RuntimeMessage[] = [];

    const controller = createBackgroundController({
      loadSettings: async () => currentSettings,
      saveSettings: async (patch) => {
        savedPatches.push(patch);
        currentSettings = { ...currentSettings, ...patch };
        return currentSettings;
      },
      sendToFrame: vi.fn(async () => {}),
      sendToTabAll: async (_tabId, msg) => {
        sentToTab.push(msg);
      },
      getMediaStreamId: vi.fn(async () => 's-cmd'),
      ensureOffscreenDocument: vi.fn(async () => {}),
      startOffscreenCapture: vi.fn(async () => ({ ok: true })),
      stopOffscreenCapture: vi.fn(async () => {}),
      updateOffscreenSettings: vi.fn(async () => ({ ok: true })),
      setBadge: vi.fn(async () => {}),
      translateBatch: vi.fn(async () => []),
    });

    await controller.handleCommand(55, 'toggle-bilingual');
    // Immediate duplicate call within dedupe window (e.g. from nested iframe) must be ignored
    await controller.handleCommand(55, 'toggle-bilingual');

    expect(savedPatches).toHaveLength(1);
    expect(currentSettings.bilingual).toBe(false);
    // Must broadcast HUD_SETTINGS_UPDATE rather than raw HUD_COMMAND that races across iframes
    expect(sentToTab.some((m) => m.type === 'HUD_COMMAND')).toBe(false);
    expect(sentToTab.some((m) => m.type === 'HUD_SETTINGS_UPDATE')).toBe(true);
  });

  it('activates fallback frame 0 and sends HUD_REVEAL when handleSetHudVisibility turns HUD on, and reports restricted-tab errors', async () => {
    let currentSettings = { ...DEFAULT_SETTINGS, hudVisible: false };
    const sentToFrames: Array<{ tabId: number; frameId: number; message: RuntimeMessage }> = [];
    const sentToTabAll: RuntimeMessage[] = [];

    const controller = createBackgroundController({
      loadSettings: async () => currentSettings,
      saveSettings: async (patch) => {
        currentSettings = { ...currentSettings, ...patch };
        return currentSettings;
      },
      ensureTabInjected: vi.fn(async (tabId: number) =>
        tabId === 99
          ? { ok: false, error: 'Trang hệ thống Chrome không hỗ trợ hiển thị HUD.' }
          : { ok: true },
      ),
      sendToFrame: async (tabId, frameId, message) => {
        sentToFrames.push({ tabId, frameId, message });
      },
      sendToTabAll: async (_tabId, message) => {
        sentToTabAll.push(message);
      },
      getMediaStreamId: vi.fn(async () => 's-hud'),
      ensureOffscreenDocument: vi.fn(async () => {}),
      startOffscreenCapture: vi.fn(async () => ({ ok: true })),
      stopOffscreenCapture: vi.fn(async () => {}),
      updateOffscreenSettings: vi.fn(async () => ({ ok: true })),
      setBadge: vi.fn(async () => {}),
      translateBatch: vi.fn(async () => []),
    });

    // Normal tab with NO video frame reported yet -> must activate fallback frame 0 + send HUD_REVEAL
    const shown = await controller.handleSetHudVisibility(61, true, true);
    expect(shown.ok).toBe(true);
    expect(shown.hudVisible).toBe(true);
    expect(sentToFrames).toContainEqual({
      tabId: 61,
      frameId: 0,
      message: { type: 'HUD_SET_ACTIVE', active: true },
    });
    expect(
      sentToFrames.some((x) => x.tabId === 61 && x.frameId === 0 && x.message.type === 'HUD_REVEAL'),
    ).toBe(true);
    expect(sentToTabAll.some((m) => m.type === 'HUD_SETTINGS_UPDATE')).toBe(true);

    // Restricted chrome:// tab -> returns ok: false with actionable Vietnamese error
    const blocked = await controller.handleSetHudVisibility(99, true, true);
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toContain('không hỗ trợ');

    // Child iframe claiming video after fallback frame 0 reveal MUST deactivate frame 0 (no dual HUD)
    sentToFrames.length = 0;
    await controller.handleFrameReport(61, 9, {
      hasVideo: true,
      isPlaying: true,
      isFullscreen: false,
      hasSubtitles: false,
    });
    expect(sentToFrames).toContainEqual({
      tabId: 61,
      frameId: 0,
      message: { type: 'HUD_SET_ACTIVE', active: false },
    });
    expect(sentToFrames).toContainEqual({
      tabId: 61,
      frameId: 9,
      message: { type: 'HUD_SET_ACTIVE', active: true },
    });
    expect(controller.hasReportedFrames(61)).toBe(true);
    expect(controller.hasReportedFrames(777)).toBe(false);
  });

  it('orchestrates VOD_PROCESS_WINDOW with tab.active guard, MSE size cap, jobGeneration cancellation, frameId-checked VOD_CANCEL_TAB, and DNR cleanup', async () => {
    let settings: SubPulseSettings = {
      ...DEFAULT_SETTINGS,
      experimentalVodLookahead: true,
      keys: { ...DEFAULT_SETTINGS.keys, deepgramApiKey: 'dg-test' },
    };
    const ensureRuleSpy = vi.fn(async () => true);
    const clearRuleSpy = vi.fn(async () => {});
    const clearAllRulesSpy = vi.fn(async () => {});
    const cancelOffscreenVodSpy = vi.fn(async () => {});
    const ensureOffscreenSpy = vi.fn(async () => {});
    let releaseSlowVod!: () => void;
    const waitSlowVod = new Promise<void>((resolve) => {
      releaseSlowVod = resolve;
    });
    let vodCallCount = 0;

    const processOffscreenVodSpy = vi.fn(async () => {
      vodCallCount += 1;
      if (vodCallCount === 1) {
        await waitSlowVod;
      }
      return {
        ok: true,
        provider: 'deepgram',
        cues: [{ startSec: 1, endSec: 3, text: 'VOD cue' }],
      };
    });

    const controller = createBackgroundController({
      loadSettings: async () => settings,
      saveSettings: async (patch) => {
        settings = { ...settings, ...patch };
        return settings;
      },
      sendToFrame: vi.fn(async () => {}),
      sendToTabAll: vi.fn(async () => {}),
      getMediaStreamId: vi.fn(async () => 's'),
      ensureOffscreenDocument: ensureOffscreenSpy,
      startOffscreenCapture: vi.fn(async () => ({ ok: true })),
      stopOffscreenCapture: vi.fn(async () => {}),
      updateOffscreenSettings: vi.fn(async () => ({ ok: true })),
      setBadge: vi.fn(async () => {}),
      translateBatch: vi.fn(async () => []),
      vodHeaderRules: {
        ensureRuleForTab: ensureRuleSpy,
        clearRuleForTab: clearRuleSpy,
        clearAllRules: clearAllRulesSpy,
      },
      isTabActive: async (tabId) => tabId !== 200,
      processOffscreenVodWindow: processOffscreenVodSpy,
      cancelOffscreenVodTab: cancelOffscreenVodSpy,
    });

    // 1. Background/inactive tab (tabId 200) must be rejected immediately
    const inactiveRes = await controller.handleVodProcessWindow(
      200,
      0,
      {
        jobId: 'j-inactive',
        windowStartSec: 0,
        windowEndSec: 8,
        sourceLang: 'en',
        source: { kind: 'direct-url', url: 'https://cdn.example/v.mp4', pageUrl: 'https://site.example/w' },
      },
      false,
    );
    expect(inactiveRes.ok).toBe(false);
    expect(inactiveRes.errorCode).toBe('CANCELLED');
    expect(ensureRuleSpy).not.toHaveBeenCalled();

    // 2. Oversized MSE initBase64 (> 256 KB) must be rejected in SW before touching Offscreen
    const oversizedInit = 'A'.repeat(360_000);
    const oversizedRes = await controller.handleVodProcessWindow(
      101,
      0,
      {
        jobId: 'j-big-mse',
        windowStartSec: 0,
        windowEndSec: 8,
        sourceLang: 'en',
        source: {
          kind: 'mse-segment',
          mimeType: 'audio/mp4',
          startSec: 0,
          endSec: 8,
          initBase64: oversizedInit,
          segmentBase64: 'AAAA',
        },
      },
      true,
    );
    expect(oversizedRes.ok).toBe(false);
    expect(oversizedRes.errorCode).toBe('CODEC_UNSUPPORTED');
    expect(processOffscreenVodSpy).not.toHaveBeenCalled();

    // 3. Start slow VOD job on tab 101 frame 0 -> installs DNR rule + calls Offscreen
    const slowPromise = controller.handleVodProcessWindow(
      101,
      0,
      {
        jobId: 'j-slow',
        windowStartSec: 0,
        windowEndSec: 8,
        sourceLang: 'en',
        source: { kind: 'hls', url: 'https://cdn.example/m.m3u8', pageUrl: 'https://site.example/w' },
      },
      true,
    );
    await vi.waitFor(() => {
      expect(processOffscreenVodSpy).toHaveBeenCalledTimes(1);
    });
    expect(ensureRuleSpy).toHaveBeenCalledTimes(1);

    // 4. Unloading ad iframe (frameId 9) calling VOD_CANCEL_TAB must NOT cancel main player (frameId 0)
    await controller.handleVodCancelTab(101, 9);
    expect(cancelOffscreenVodSpy).not.toHaveBeenCalled();

    // 5. Main frame (frameId 0) calling VOD_CANCEL_TAB cancels Offscreen + clears DNR + invalidates slowPromise
    await controller.handleVodCancelTab(101, 0);
    expect(cancelOffscreenVodSpy).toHaveBeenCalledWith(101);
    expect(clearRuleSpy).toHaveBeenCalledWith(101);

    releaseSlowVod();
    const slowResult = await slowPromise;
    expect(slowResult.ok).toBe(false);
    expect(slowResult.errorCode).toBe('CANCELLED');

    // 6. External settings update turning experimentalVodLookahead OFF clears all DNR rules
    await controller.handleExternalSettingsUpdate({
      ...settings,
      experimentalVodLookahead: false,
    });
    expect(clearAllRulesSpy).toHaveBeenCalled();

    // 7. MSE job tracks senderTabUrl so first SPA URL change cancels VOD cleanly
    settings = { ...settings, experimentalVodLookahead: true };
    cancelOffscreenVodSpy.mockClear();
    await controller.handleVodProcessWindow(
      105,
      0,
      {
        jobId: 'j-mse-spa',
        windowStartSec: 0,
        windowEndSec: 8,
        sourceLang: 'en',
        source: {
          kind: 'mse-segment',
          mimeType: 'audio/mp4',
          startSec: 0,
          endSec: 8,
          initBase64: '',
          segmentBase64: 'AAAA',
        },
      },
      true,
      'https://www.youtube.com/watch?v=videoA',
    );
    await controller.handleTabUrlChanged(105, 'https://www.youtube.com/watch?v=videoB');
    expect(cancelOffscreenVodSpy).toHaveBeenCalledWith(105);
  });

  it('runs concurrent VOD windows on the same tab without cancelling siblings and serializes post-cancel windows', async () => {
    const settings: SubPulseSettings = {
      ...DEFAULT_SETTINGS,
      experimentalVodLookahead: true,
      keys: { ...DEFAULT_SETTINGS.keys, deepgramApiKey: 'dg-test' },
    };
    const cancelOffscreenVodSpy = vi.fn(async () => {});
    const ensureRuleSpy = vi.fn(async () => true);
    const clearRuleSpy = vi.fn(async () => {});
    const deferreds: Array<(value: VodProcessWindowResponse) => void> = [];
    const processOffscreenVodWindow = vi.fn(
      () =>
        new Promise<VodProcessWindowResponse>((resolve) => {
          deferreds.push(resolve);
        }),
    );

    const controller = createBackgroundController({
      loadSettings: async () => settings,
      saveSettings: async () => settings,
      sendToFrame: vi.fn(async () => {}),
      sendToTabAll: vi.fn(async () => {}),
      getMediaStreamId: vi.fn(async () => 's'),
      ensureOffscreenDocument: vi.fn(async () => {}),
      startOffscreenCapture: vi.fn(async () => ({ ok: true })),
      stopOffscreenCapture: vi.fn(async () => {}),
      updateOffscreenSettings: vi.fn(async () => ({ ok: true })),
      setBadge: vi.fn(async () => {}),
      translateBatch: vi.fn(async () => []),
      vodHeaderRules: {
        ensureRuleForTab: ensureRuleSpy,
        clearRuleForTab: clearRuleSpy,
        clearAllRules: vi.fn(async () => {}),
      },
      isTabActive: async () => true,
      processOffscreenVodWindow,
      cancelOffscreenVodTab: cancelOffscreenVodSpy,
    });

    const makeReq = (jobId: string, startSec: number, endSec: number) => ({
      jobId,
      windowStartSec: startSec,
      windowEndSec: endSec,
      sourceLang: 'en',
      source: {
        kind: 'direct-url' as const,
        url: 'https://cdn.example/v.mp4',
        pageUrl: 'https://site.example/w',
      },
    });

    const p1 = controller.handleVodProcessWindow(111, 0, makeReq('j1', 0, 5), true);
    const p2 = controller.handleVodProcessWindow(111, 0, makeReq('j2', 5, 20), true);
    await vi.waitFor(() => {
      expect(processOffscreenVodWindow).toHaveBeenCalledTimes(2);
    });
    expect(cancelOffscreenVodSpy).not.toHaveBeenCalled();

    deferreds[0]?.({ ok: true, provider: 'deepgram', cues: [] });
    deferreds[1]?.({ ok: true, provider: 'deepgram', cues: [] });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);

    // A new window issued right after VOD_CANCEL_TAB must wait for cancel cleanup first
    let releaseCancel!: () => void;
    const waitCancel = new Promise<void>((resolve) => {
      releaseCancel = resolve;
    });
    cancelOffscreenVodSpy.mockImplementationOnce(async () => {
      await waitCancel;
    });
    const cancelPromise = controller.handleVodCancelTab(111, 0);
    const p3 = controller.handleVodProcessWindow(111, 0, makeReq('j3', 0, 5), true);
    await Promise.resolve();
    await Promise.resolve();
    expect(processOffscreenVodWindow).toHaveBeenCalledTimes(2);

    releaseCancel();
    await cancelPromise;
    await vi.waitFor(() => {
      expect(processOffscreenVodWindow).toHaveBeenCalledTimes(3);
    });
    deferreds[2]?.({ ok: true, provider: 'deepgram', cues: [] });
    const r3 = await p3;
    expect(r3.ok).toBe(true);
  });

  it('blocks new VOD jobs on the global cancel barrier until clearAllRules completes', async () => {
    const settings: SubPulseSettings = {
      ...DEFAULT_SETTINGS,
      experimentalVodLookahead: true,
      keys: { ...DEFAULT_SETTINGS.keys, deepgramApiKey: 'dg-test' },
    };
    let releaseClearAll!: () => void;
    const waitClearAll = new Promise<void>((resolve) => {
      releaseClearAll = resolve;
    });
    const ensureRuleSpy = vi.fn(async () => true);
    const clearAllRulesSpy = vi.fn(async () => {
      await waitClearAll;
    });
    const processOffscreenVodWindow = vi.fn(async (): Promise<VodProcessWindowResponse> => ({
      ok: true,
      provider: 'deepgram',
      effectiveStartSec: 0,
      effectiveEndSec: 5,
      cues: [],
    }));
    const controller = createBackgroundController({
      loadSettings: async () => settings,
      saveSettings: async () => settings,
      sendToFrame: vi.fn(async () => {}),
      sendToTabAll: vi.fn(async () => {}),
      getMediaStreamId: vi.fn(async () => 's'),
      ensureOffscreenDocument: vi.fn(async () => {}),
      startOffscreenCapture: vi.fn(async () => ({ ok: true })),
      stopOffscreenCapture: vi.fn(async () => {}),
      updateOffscreenSettings: vi.fn(async () => ({ ok: true })),
      setBadge: vi.fn(async () => {}),
      translateBatch: vi.fn(async () => []),
      vodHeaderRules: {
        ensureRuleForTab: ensureRuleSpy,
        clearRuleForTab: vi.fn(async () => {}),
        clearAllRules: clearAllRulesSpy,
      },
      isTabActive: async () => true,
      processOffscreenVodWindow,
      cancelOffscreenVodTab: vi.fn(async () => {}),
    });

    const disablePromise = controller.handleExternalSettingsUpdate({
      ...settings,
      experimentalVodLookahead: false,
    });
    const jobPromise = controller.handleVodProcessWindow(
      201,
      0,
      {
        jobId: 'j-after-barrier',
        windowStartSec: 0,
        windowEndSec: 5,
        sourceLang: 'en',
        source: {
          kind: 'direct-url',
          url: 'https://cdn.example/v.mp4',
          pageUrl: 'https://site.example/w',
        },
      },
      true,
    );

    await vi.waitFor(() => {
      expect(clearAllRulesSpy).toHaveBeenCalledTimes(1);
    });
    for (let i = 0; i < 8; i += 1) {
      await Promise.resolve();
    }
    expect(ensureRuleSpy).not.toHaveBeenCalled();
    expect(processOffscreenVodWindow).not.toHaveBeenCalled();

    releaseClearAll();
    await disablePromise;
    const res = await jobPromise;
    expect(res.ok).toBe(true);
    expect(ensureRuleSpy).toHaveBeenCalledTimes(1);
    expect(processOffscreenVodWindow).toHaveBeenCalledTimes(1);
  });

  it('serializes stale DNR rule cleanup through the tab cancel chain before post-cancel jobs', async () => {
    const settings: SubPulseSettings = {
      ...DEFAULT_SETTINGS,
      experimentalVodLookahead: true,
      keys: { ...DEFAULT_SETTINGS.keys, deepgramApiKey: 'dg-test' },
    };
    let releaseEnsure!: (value: boolean) => void;
    const ensureDeferred = new Promise<boolean>((resolve) => {
      releaseEnsure = resolve;
    });
    let releaseCancel!: () => void;
    const cancelDeferred = new Promise<void>((resolve) => {
      releaseCancel = resolve;
    });
    const events: string[] = [];
    let ensureCalls = 0;
    const ensureRuleSpy = vi.fn(async () => {
      ensureCalls += 1;
      events.push(`ensure${ensureCalls}`);
      if (ensureCalls === 1) {
        return ensureDeferred;
      }
      return true;
    });
    const clearRuleSpy = vi.fn(async () => {
      events.push('clear');
    });
    const cancelOffscreenVodTab = vi.fn(async () => {
      events.push('cancelStart');
      await cancelDeferred;
      events.push('cancelDone');
    });
    const processOffscreenVodWindow = vi.fn(async (): Promise<VodProcessWindowResponse> => ({
      ok: true,
      provider: 'deepgram',
      effectiveStartSec: 0,
      effectiveEndSec: 5,
      cues: [],
    }));

    const controller = createBackgroundController({
      loadSettings: async () => settings,
      saveSettings: async () => settings,
      sendToFrame: vi.fn(async () => {}),
      sendToTabAll: vi.fn(async () => {}),
      getMediaStreamId: vi.fn(async () => 's'),
      ensureOffscreenDocument: vi.fn(async () => {}),
      startOffscreenCapture: vi.fn(async () => ({ ok: true })),
      stopOffscreenCapture: vi.fn(async () => {}),
      updateOffscreenSettings: vi.fn(async () => ({ ok: true })),
      setBadge: vi.fn(async () => {}),
      translateBatch: vi.fn(async () => []),
      vodHeaderRules: {
        ensureRuleForTab: ensureRuleSpy,
        clearRuleForTab: clearRuleSpy,
        clearAllRules: vi.fn(async () => {}),
      },
      isTabActive: async () => true,
      processOffscreenVodWindow,
      cancelOffscreenVodTab,
    });

    const makeReq = (jobId: string) => ({
      jobId,
      windowStartSec: 0,
      windowEndSec: 5,
      sourceLang: 'en',
      source: {
        kind: 'direct-url' as const,
        url: 'https://cdn.example/v.mp4',
        pageUrl: 'https://site.example/w',
      },
    });

    const pOld = controller.handleVodProcessWindow(205, 0, makeReq('j-old'), true);
    await vi.waitFor(() => {
      expect(ensureRuleSpy).toHaveBeenCalledTimes(1);
    });

    const cancelPromise = controller.handleVodCancelTab(205, 0);
    await vi.waitFor(() => {
      expect(events).toContain('cancelStart');
    });

    // Complete the stale ensure while cancelOffscreen is still blocked in the cancel chain
    releaseEnsure(true);
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
    expect(clearRuleSpy).not.toHaveBeenCalled();

    const pNew = controller.handleVodProcessWindow(205, 0, makeReq('j-new'), true);
    for (let i = 0; i < 4; i += 1) {
      await Promise.resolve();
    }
    expect(ensureRuleSpy).toHaveBeenCalledTimes(1);

    releaseCancel();
    await cancelPromise;
    const [resOld, resNew] = await Promise.all([pOld, pNew]);
    expect(resOld.ok).toBe(false);
    if (!resOld.ok) {
      expect(resOld.errorCode).toBe('CANCELLED');
    }
    expect(resNew.ok).toBe(true);
    expect(events).toEqual(['ensure1', 'cancelStart', 'cancelDone', 'clear', 'clear', 'ensure2']);
  });

  it('passes frameId to offscreen and isolates identical jobIds across frames with duplicate guard', async () => {
    const settings: SubPulseSettings = {
      ...DEFAULT_SETTINGS,
      experimentalVodLookahead: true,
      keys: { ...DEFAULT_SETTINGS.keys, deepgramApiKey: 'dg-test' },
    };
    const deferreds = new Map<string, (resp: VodProcessWindowResponse) => void>();
    const processOffscreenVodWindow = vi.fn(
      (request: import('../src/shared/types').VodProcessWindowRequest) =>
        new Promise<VodProcessWindowResponse>((resolve) => {
          deferreds.set(`${request.frameId ?? -1}:${request.jobId}`, resolve);
        }),
    );
    const cancelOffscreenVodSpy = vi.fn(async () => {});
    const controller = createBackgroundController({
      loadSettings: async () => settings,
      saveSettings: async () => settings,
      sendToFrame: vi.fn(async () => {}),
      sendToTabAll: vi.fn(async () => {}),
      getMediaStreamId: vi.fn(async () => 's'),
      ensureOffscreenDocument: vi.fn(async () => {}),
      startOffscreenCapture: vi.fn(async () => ({ ok: true })),
      stopOffscreenCapture: vi.fn(async () => {}),
      updateOffscreenSettings: vi.fn(async () => ({ ok: true })),
      setBadge: vi.fn(async () => {}),
      translateBatch: vi.fn(async () => []),
      vodHeaderRules: {
        ensureRuleForTab: vi.fn(async () => true),
        clearRuleForTab: vi.fn(async () => {}),
        clearAllRules: vi.fn(async () => {}),
      },
      isTabActive: async () => true,
      processOffscreenVodWindow,
      cancelOffscreenVodTab: cancelOffscreenVodSpy,
    });
    const makeReq = (startSec: number, endSec: number) => ({
      jobId: 'vod-1',
      windowStartSec: startSec,
      windowEndSec: endSec,
      sourceLang: 'en',
      source: { kind: 'direct-url' as const, url: 'https://cdn.example/v.mp4', pageUrl: 'https://site.example/w' },
    });
    const p0 = controller.handleVodProcessWindow(301, 0, makeReq(0, 5), true);
    await vi.waitFor(() => expect(processOffscreenVodWindow).toHaveBeenCalledTimes(1));
    const p9 = controller.handleVodProcessWindow(301, 9, makeReq(5, 20), true);
    await vi.waitFor(() => expect(processOffscreenVodWindow).toHaveBeenCalledTimes(2));
    const dup = await controller.handleVodProcessWindow(301, 0, makeReq(0, 5), true);
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.errorCode).toBe('CANCELLED');
    expect(processOffscreenVodWindow.mock.calls[0]?.[0]).toMatchObject({ tabId: 301, frameId: 0, jobId: 'vod-1' });
    expect(processOffscreenVodWindow.mock.calls[1]?.[0]).toMatchObject({ tabId: 301, frameId: 9, jobId: 'vod-1' });
    deferreds.get('9:vod-1')?.({ ok: true, provider: 'deepgram', cues: [] });
    expect((await p9).ok).toBe(true);
    await controller.handleVodCancelTab(301, 9);
    expect(cancelOffscreenVodSpy).not.toHaveBeenCalled();
    deferreds.get('0:vod-1')?.({ ok: true, provider: 'deepgram', cues: [] });
    expect((await p0).ok).toBe(true);
  });
});

describe('service-worker update status and forced update check messages', () => {
  it('handles GET_UPDATE_STATUS with storage cache and refreshes on CHECK_FOR_UPDATES force=true', async () => {
    vi.resetModules();
    const origChrome = Reflect.get(globalThis, 'chrome');
    const origFetch = globalThis.fetch;

    type OnMessageCallback = (
      message: unknown,
      sender: chrome.runtime.MessageSender,
      sendResponse: (response?: unknown) => void,
    ) => boolean | void;

    const listenerHolder: { current: OnMessageCallback | null } = { current: null };
    const stored: Record<string, unknown> = {};
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            tag_name: 'v1.2.0',
            name: 'SubPulse v1.2.0',
            draft: false,
            prerelease: false,
            html_url: 'https://github.com/Thanhh2615/subpulse/releases/tag/v1.2.0',
            published_at: '2026-12-18T10:00:00Z',
            body: 'Release notes 1.2.0',
            assets: [
              {
                name: 'subpulse-extension-v1.2.0.zip',
                browser_download_url:
                  'https://github.com/Thanhh2615/subpulse/releases/download/v1.2.0/subpulse-extension-v1.2.0.zip',
              },
              {
                name: 'SHA256SUMS.txt',
                browser_download_url:
                  'https://github.com/Thanhh2615/subpulse/releases/download/v1.2.0/SHA256SUMS.txt',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            tag_name: 'v1.3.0',
            name: 'SubPulse v1.3.0',
            draft: false,
            prerelease: false,
            html_url: 'https://github.com/Thanhh2615/subpulse/releases/tag/v1.3.0',
            published_at: '2026-12-18T11:00:00Z',
            body: 'Release notes 1.3.0',
            assets: [
              {
                name: 'subpulse-extension-v1.3.0.zip',
                browser_download_url:
                  'https://github.com/Thanhh2615/subpulse/releases/download/v1.3.0/subpulse-extension-v1.3.0.zip',
              },
              {
                name: 'SHA256SUMS.txt',
                browser_download_url:
                  'https://github.com/Thanhh2615/subpulse/releases/download/v1.3.0/SHA256SUMS.txt',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

    try {
      Reflect.set(globalThis, 'fetch', fetchMock);
      Reflect.set(globalThis, 'chrome', {
        storage: {
          local: {
            get: vi.fn(async (key: string) => ({ [key]: stored[key] })),
            set: vi.fn(async (patch: Record<string, unknown>) => {
              Object.assign(stored, patch);
            }),
          },
          onChanged: { addListener: vi.fn() },
        },
        tabs: {
          onRemoved: { addListener: vi.fn() },
          onUpdated: { addListener: vi.fn() },
          query: vi.fn(async () => []),
        },
        commands: {
          onCommand: { addListener: vi.fn() },
        },
        runtime: {
          getManifest: () => ({ version: '1.1.0' }),
          getURL: (path: string) => `chrome-extension://test/${path}`,
          onMessage: {
            addListener: (cb: OnMessageCallback) => {
              listenerHolder.current = cb;
            },
          },
        },
      });

      await import('../src/background/service-worker');

      const dispatchMessage = (msg: RuntimeMessage): Promise<unknown> =>
        new Promise((resolve) => {
          if (!listenerHolder.current) {
            resolve(undefined);
            return;
          }
          const asyncReply = listenerHolder.current(msg, {}, (resp?: unknown) => {
            resolve(resp);
          });
          if (asyncReply !== true) {
            resolve(undefined);
          }
        });

      const firstStatus = await dispatchMessage({ type: 'GET_UPDATE_STATUS' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(firstStatus).toMatchObject({
        currentVersion: '1.1.0',
        latestVersion: '1.2.0',
        hasUpdate: true,
        zipAssetName: 'subpulse-extension-v1.2.0.zip',
      });

      const cachedStatus = await dispatchMessage({ type: 'GET_UPDATE_STATUS' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(cachedStatus).toMatchObject({
        latestVersion: '1.2.0',
        hasUpdate: true,
      });

      const forcedStatus = await dispatchMessage({
        type: 'CHECK_FOR_UPDATES',
        force: true,
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(forcedStatus).toMatchObject({
        currentVersion: '1.1.0',
        latestVersion: '1.3.0',
        hasUpdate: true,
        zipAssetName: 'subpulse-extension-v1.3.0.zip',
      });
    } finally {
      Reflect.set(globalThis, 'fetch', origFetch);
      if (origChrome === undefined) {
        Reflect.deleteProperty(globalThis, 'chrome');
      } else {
        Reflect.set(globalThis, 'chrome', origChrome);
      }
      vi.resetModules();
    }
  });

  it('uses gemini-3.5-flash-lite as the Gemini Flash fallback model in translation cache keys when model is blank', async () => {
    const cache = createMemoryTranslationCache(10);
    const settings: SubPulseSettings = {
      ...DEFAULT_SETTINGS,
      textTranslator: 'gemini-flash',
      geminiFlashModel: '',
      keys: { ...DEFAULT_SETTINGS.keys, geminiApiKey: 'gm-key' },
    };
    const translateSpy = vi.fn(async (items: readonly string[]) =>
      items.map((item) => `VI:${item}`),
    );
    const seededKey = await buildTranslationCacheKey({
      provider: 'gemini-flash',
      model: 'gemini-3.5-flash-lite',
      sourceLang: 'en',
      targetLang: 'vi',
      promptPreset: settings.promptPreset,
      customSystemPrompt: settings.customSystemPrompt,
      glossaryText: settings.glossaryText,
      pageTitle: '',
      text: 'Hello world',
    });
    await cache.setMany([{ key: seededKey, value: 'Xin chào thế giới' }]);

    const controller = createBackgroundController({
      loadSettings: async () => settings,
      saveSettings: async () => settings,
      sendToFrame: vi.fn(async () => {}),
      sendToTabAll: vi.fn(async () => {}),
      getMediaStreamId: async () => 'stream-meta',
      ensureOffscreenDocument: vi.fn(async () => {}),
      startOffscreenCapture: vi.fn(async () => ({ ok: true })),
      stopOffscreenCapture: vi.fn(async () => {}),
      updateOffscreenSettings: vi.fn(async () => {}),
      setBadge: vi.fn(async () => {}),
      translateBatch: translateSpy,
      translationCache: cache,
    });

    const resp = await controller.handleTranslateBatch({
      type: 'TRANSLATE_BATCH',
      items: ['Hello world'],
      contextLines: [],
      sourceLang: 'en',
      targetLang: 'vi',
    });

    expect(resp).toEqual({ ok: true, translations: ['Xin chào thế giới'] });
    expect(translateSpy).not.toHaveBeenCalled();
  });
});

describe('createBackgroundController edge paths', () => {
  type ControllerDeps = Parameters<typeof createBackgroundController>[0];

  const createDeps = (overrides: Partial<ControllerDeps> = {}): ControllerDeps => ({
    loadSettings: async () => DEFAULT_SETTINGS,
    saveSettings: async (patch) => ({ ...DEFAULT_SETTINGS, ...patch }),
    sendToFrame: vi.fn(async () => {}),
    sendToTabAll: vi.fn(async () => {}),
    getMediaStreamId: vi.fn(async () => 'stream-test'),
    ensureOffscreenDocument: vi.fn(async () => {}),
    startOffscreenCapture: vi.fn(async () => ({ ok: true })),
    stopOffscreenCapture: vi.fn(async () => {}),
    updateOffscreenSettings: vi.fn(async () => ({ ok: true })),
    setBadge: vi.fn(async () => {}),
    translateBatch: vi.fn(async () => []),
    ...overrides,
  });

  const makeDirectVodRequest = (
    jobId: string,
    pageUrl = 'https://www.youtube.com/watch?v=abc',
  ) => ({
    jobId,
    windowStartSec: 0,
    windowEndSec: 8,
    sourceLang: 'en',
    source: {
      kind: 'direct-url' as const,
      url: 'https://cdn.example/video.mp4',
      pageUrl,
    },
  });

  it('rejects invalid VOD window payloads, oversized/empty MSE segments, and unconfigured runners before calling offscreen', async () => {
    const processSpy = vi.fn(async (): Promise<VodProcessWindowResponse> => ({
      ok: true,
      provider: 'deepgram',
      cues: [],
    }));
    const controller = createBackgroundController(
      createDeps({ processOffscreenVodWindow: processSpy }),
    );

    const invalidTab = await controller.handleVodProcessWindow(
      0,
      0,
      makeDirectVodRequest('j0'),
      true,
    );
    expect(invalidTab).toEqual({
      ok: false,
      errorCode: 'CANCELLED',
      error: '[SubPulse:Background] VOD job skipped for inactive or invalid tab',
    });

    for (const req of [
      makeDirectVodRequest('   '),
      makeDirectVodRequest('a'.repeat(129)),
      { ...makeDirectVodRequest('j-equal'), windowStartSec: 5, windowEndSec: 5 },
      { ...makeDirectVodRequest('j-nan'), windowStartSec: Number.NaN, windowEndSec: 8 },
    ]) {
      const res = await controller.handleVodProcessWindow(11, 0, req, true);
      expect(res).toEqual({
        ok: false,
        errorCode: 'TRANSCRIBE_FAILED',
        error: '[SubPulse:Background] Invalid VOD window request',
      });
    }

    const mseCases = [
      { initBase64: 'A'.repeat(350_000), segmentBase64: 'AAAA' },
      { initBase64: '', segmentBase64: '' },
      { initBase64: '', segmentBase64: 'A'.repeat(5_600_000) },
    ];
    for (const mse of mseCases) {
      const res = await controller.handleVodProcessWindow(
        11,
        0,
        {
          jobId: 'j-mse-bad',
          windowStartSec: 0,
          windowEndSec: 8,
          sourceLang: 'en',
          source: {
            kind: 'mse-segment',
            mimeType: 'audio/mp4',
            startSec: 0,
            endSec: 8,
            ...mse,
          },
        },
        true,
      );
      expect(res).toEqual({
        ok: false,
        errorCode: 'CODEC_UNSUPPORTED',
        error: '[SubPulse:Background] MSE audio payload exceeds size limits',
      });
    }
    expect(processSpy).not.toHaveBeenCalled();

    const unconfigured = createBackgroundController(createDeps());
    const unconfiguredRes = await unconfigured.handleVodProcessWindow(
      11,
      0,
      makeDirectVodRequest('j-no-runner'),
      true,
    );
    expect(unconfiguredRes).toEqual({
      ok: false,
      errorCode: 'TRANSCRIBE_FAILED',
      error: '[SubPulse:Background] Offscreen VOD runner is not configured',
    });
  });

  it('cancels VOD jobs when lookahead is disabled, subtitles mode is active, or tab activity fails, and maps runner errors', async () => {
    const activeSettings: SubPulseSettings = {
      ...DEFAULT_SETTINGS,
      experimentalVodLookahead: true,
      enabled: true,
      mode: 'auto',
    };
    const processSpy = vi.fn(async (): Promise<VodProcessWindowResponse> => ({
      ok: true,
      provider: 'deepgram',
      cues: [],
    }));

    for (const settings of [
      { ...activeSettings, experimentalVodLookahead: false },
      { ...activeSettings, enabled: false },
      { ...activeSettings, mode: 'subtitles' as const },
    ]) {
      const controller = createBackgroundController(
        createDeps({
          loadSettings: async () => settings,
          processOffscreenVodWindow: processSpy,
        }),
      );
      const res = await controller.handleVodProcessWindow(
        21,
        0,
        makeDirectVodRequest('j-disabled'),
        true,
      );
      expect(res).toEqual({
        ok: false,
        errorCode: 'CANCELLED',
        error: '[SubPulse:Background] VOD Audio Lookahead is disabled or superseded',
      });
    }

    const inactiveController = createBackgroundController(
      createDeps({
        loadSettings: async () => activeSettings,
        isTabActive: vi.fn(async () => false),
        processOffscreenVodWindow: processSpy,
      }),
    );
    const inactiveRes = await inactiveController.handleVodProcessWindow(
      21,
      0,
      makeDirectVodRequest('j-inactive'),
      true,
    );
    expect(inactiveRes).toEqual({
      ok: false,
      errorCode: 'CANCELLED',
      error: 'Tab is no longer active',
    });

    const throwingActiveController = createBackgroundController(
      createDeps({
        loadSettings: async () => activeSettings,
        isTabActive: vi.fn(async () => {
          throw new Error('tabs API unavailable');
        }),
        processOffscreenVodWindow: processSpy,
      }),
    );
    const throwingActiveRes = await throwingActiveController.handleVodProcessWindow(
      21,
      0,
      makeDirectVodRequest('j-throw-active'),
      true,
    );
    expect(throwingActiveRes).toEqual({
      ok: false,
      errorCode: 'CANCELLED',
      error: 'Tab is no longer active',
    });
    expect(processSpy).not.toHaveBeenCalled();

    const errorRunner = createBackgroundController(
      createDeps({
        loadSettings: async () => activeSettings,
        processOffscreenVodWindow: vi.fn(async () => {
          throw new Error('Deepgram 503');
        }),
      }),
    );
    expect(
      await errorRunner.handleVodProcessWindow(
        21,
        0,
        makeDirectVodRequest('j-err'),
        true,
      ),
    ).toEqual({
      ok: false,
      errorCode: 'TRANSCRIBE_FAILED',
      error: 'Deepgram 503',
    });

    const nonErrorRunner = createBackgroundController(
      createDeps({
        loadSettings: async () => activeSettings,
        processOffscreenVodWindow: vi.fn(async () => {
          throw 'boom';
        }),
      }),
    );
    expect(
      await nonErrorRunner.handleVodProcessWindow(
        21,
        0,
        makeDirectVodRequest('j-nonerr'),
        true,
      ),
    ).toEqual({
      ok: false,
      errorCode: 'TRANSCRIBE_FAILED',
      error: '[SubPulse:Background] VOD window processing failed',
    });
  });

  it('handles translation cache clearing when missing, succeeding, or rejecting', async () => {
    const noCacheController = createBackgroundController(createDeps());
    expect(await noCacheController.handleClearTranslationCache()).toEqual({ ok: true });

    const clearSpy = vi.fn(async () => {});
    const cacheController = createBackgroundController(
      createDeps({
        translationCache: {
          getMany: vi.fn(async () => new Map<string, string>()),
          setMany: vi.fn(async () => {}),
          clear: clearSpy,
          size: vi.fn(async () => 0),
        },
      }),
    );
    expect(await cacheController.handleClearTranslationCache()).toEqual({ ok: true });
    expect(clearSpy).toHaveBeenCalledTimes(1);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const failingController = createBackgroundController(
        createDeps({
          translationCache: {
            getMany: vi.fn(async () => new Map<string, string>()),
            setMany: vi.fn(async () => {}),
            clear: vi.fn(async () => {
              throw new Error('IndexedDB blocked');
            }),
            size: vi.fn(async () => 0),
          },
        }),
      );
      expect(await failingController.handleClearTranslationCache()).toEqual({ ok: false });
      expect(warnSpy).toHaveBeenCalledWith(
        '[SubPulse:Background] Translation cache clear failed',
        expect.any(Error),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('handles HUD visibility edge cases for missing tab, blocked injection, and hide without injection', async () => {
    let currentSettings: SubPulseSettings = { ...DEFAULT_SETTINGS, hudVisible: false };
    const sentToFrames: Array<{ tabId: number; frameId: number; message: RuntimeMessage }> = [];
    const ensureTabInjected = vi.fn(async (tabId: number) =>
      tabId === 7 ? { ok: false, error: 'Trang bị chặn' } : { ok: true },
    );
    const controller = createBackgroundController(
      createDeps({
        loadSettings: async () => currentSettings,
        saveSettings: async (patch) => {
          currentSettings = { ...currentSettings, ...patch };
          return currentSettings;
        },
        ensureTabInjected,
        sendToFrame: async (tabId, frameId, message) => {
          sentToFrames.push({ tabId, frameId, message });
        },
      }),
    );

    const hidden = await controller.handleSetHudVisibility(12, false);
    expect(hidden).toEqual({ ok: true, hudVisible: false });
    expect(ensureTabInjected).not.toHaveBeenCalled();
    expect(currentSettings.hudVisible).toBe(false);

    const noTab = await controller.handleSetHudVisibility(0, true, true);
    expect(noTab).toEqual({
      ok: false,
      hudVisible: true,
      error: 'Không tìm thấy tab đang mở để hiển thị HUD.',
    });
    expect(currentSettings.hudVisible).toBe(true);
    expect(ensureTabInjected).not.toHaveBeenCalled();

    const blocked = await controller.handleSetHudVisibility(7, true, true);
    expect(blocked).toEqual({
      ok: false,
      hudVisible: true,
      error: 'Trang bị chặn',
    });
    expect(ensureTabInjected).toHaveBeenCalledWith(7);
    expect(sentToFrames.some((entry) => entry.message.type === 'HUD_REVEAL')).toBe(false);
  });

  it('keeps VOD job alive across timestamp/hash-only YouTube URL changes and cancels on real video changes', async () => {
    const settings: SubPulseSettings = {
      ...DEFAULT_SETTINGS,
      experimentalVodLookahead: true,
    };
    const cancelSpy = vi.fn(async () => {});
    const controller = createBackgroundController(
      createDeps({
        loadSettings: async () => settings,
        processOffscreenVodWindow: vi.fn(
          async (): Promise<VodProcessWindowResponse> => ({
            ok: true,
            provider: 'deepgram',
            cues: [],
          }),
        ),
        cancelOffscreenVodTab: cancelSpy,
      }),
    );

    await controller.handleVodProcessWindow(
      77,
      0,
      makeDirectVodRequest('j-nav', 'https://www.youtube.com/watch?v=abc&t=10#hash'),
      true,
    );
    await controller.handleTabUrlChanged(77, 'https://www.youtube.com/watch?v=abc&t=99#frag');
    expect(cancelSpy).not.toHaveBeenCalled();

    await controller.handleTabUrlChanged(77, 'https://www.youtube.com/watch?v=def');
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(cancelSpy).toHaveBeenCalledWith(77);
  });

  it('keeps live capture active on CONNECTION_ERROR and stops capture into SUB mode on CAPTURE_ERROR', async () => {
    const settings: SubPulseSettings = {
      ...DEFAULT_SETTINGS,
      keys: { ...DEFAULT_SETTINGS.keys, geminiApiKey: 'gm-test' },
    };
    const stopSpy = vi.fn(async () => {});
    const sentToFrames: Array<{ tabId: number; frameId: number; message: RuntimeMessage }> = [];
    const badges: Array<{ tabId: number; text: string }> = [];
    const controller = createBackgroundController(
      createDeps({
        loadSettings: async () => settings,
        stopOffscreenCapture: stopSpy,
        sendToFrame: async (tabId, frameId, message) => {
          sentToFrames.push({ tabId, frameId, message });
        },
        setBadge: async (tabId, text) => {
          badges.push({ tabId, text });
        },
      }),
    );

    await controller.handleFrameReport(3, 0, {
      hasVideo: true,
      isPlaying: true,
      isFullscreen: false,
      hasSubtitles: true,
    });
    await controller.handleStartCapture(3);
    sentToFrames.length = 0;
    badges.length = 0;

    await controller.handleOffscreenError(3, 'CONNECTION_ERROR', 'Socket closed');
    expect(stopSpy).not.toHaveBeenCalled();
    expect(controller.getTabStatus(3)).toMatchObject({
      capturing: true,
      telemetryMode: 'RECONNECTING',
      lastError: 'Socket closed',
    });
    expect(badges[badges.length - 1]).toEqual({ tabId: 3, text: 'ERR' });
    expect(sentToFrames).toContainEqual({
      tabId: 3,
      frameId: 0,
      message: {
        type: 'HUD_SUBTITLE_EVENT',
        payload: {
          stableText: '',
          unstableText: '',
          originalText: '',
          telemetryMode: 'RECONNECTING',
          latencyMs: null,
          statusMessage: 'Socket closed',
        },
      },
    });

    sentToFrames.length = 0;
    badges.length = 0;
    await controller.handleOffscreenError(3, 'CAPTURE_ERROR', 'AudioContext failed');
    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(controller.getTabStatus(3)).toMatchObject({
      capturing: false,
      telemetryMode: 'SUB',
      lastError: 'AudioContext failed',
    });
    expect(badges[badges.length - 1]).toEqual({ tabId: 3, text: 'SUB' });
    expect(sentToFrames).toContainEqual({
      tabId: 3,
      frameId: 0,
      message: {
        type: 'HUD_SUBTITLE_EVENT',
        payload: {
          stableText: '',
          unstableText: '',
          originalText: '',
          telemetryMode: 'SUB',
          latencyMs: null,
          statusMessage: 'AudioContext failed',
        },
      },
    });
  });

  it('keeps post-seek VOD_PROCESS_WINDOW alive when delayed VOD_CANCEL_TAB(beforeEpoch) arrives after enqueue', async () => {
    const settings: SubPulseSettings = {
      ...DEFAULT_SETTINGS,
      experimentalVodLookahead: true,
    };
    let releaseEnsure!: () => void;
    const ensureGate = new Promise<void>((resolve) => {
      releaseEnsure = resolve;
    });
    const cancelSpy = vi.fn(async () => {});
    const processSpy = vi.fn(
      async (): Promise<VodProcessWindowResponse> => ({
        ok: true,
        provider: 'deepgram',
        effectiveStartSec: 300,
        effectiveEndSec: 305,
        cues: [{ startSec: 300.5, endSec: 304, text: 'after seek' }],
      }),
    );
    const controller = createBackgroundController(
      createDeps({
        loadSettings: async () => settings,
        ensureOffscreenDocument: () => ensureGate,
        processOffscreenVodWindow: processSpy,
        cancelOffscreenVodTab: cancelSpy,
      }),
    );

    const postSeekPromise = controller.handleVodProcessWindow(
      1,
      0,
      {
        ...makeDirectVodRequest('vod-3', 'https://cdn.example/video.mp4'),
        windowStartSec: 300,
        windowEndSec: 305,
        epoch: 1,
      },
      true,
      'https://example.com/watch',
    );
    await Promise.resolve();
    await Promise.resolve();

    await controller.handleVodCancelTab(1, 0, 1);
    releaseEnsure();

    const resp = await postSeekPromise;
    expect(resp.ok).toBe(true);
    expect(resp.cues?.[0]?.text).toBe('after seek');
    expect(cancelSpy).toHaveBeenCalledWith(1, { frameId: 0, beforeEpoch: 1 });
  });

  it('rejects late pre-seek VOD_PROCESS_WINDOW whose epoch is below minValidEpochByFrame', async () => {
    const settings: SubPulseSettings = {
      ...DEFAULT_SETTINGS,
      experimentalVodLookahead: true,
    };
    const processSpy = vi.fn(
      async (): Promise<VodProcessWindowResponse> => ({
        ok: true,
        provider: 'deepgram',
        cues: [],
      }),
    );
    const controller = createBackgroundController(
      createDeps({
        loadSettings: async () => settings,
        processOffscreenVodWindow: processSpy,
        cancelOffscreenVodTab: vi.fn(async () => {}),
      }),
    );

    await controller.handleVodCancelTab(1, 0, 2);
    const staleResp = await controller.handleVodProcessWindow(
      1,
      0,
      {
        ...makeDirectVodRequest('vod-old', 'https://cdn.example/video.mp4'),
        windowStartSec: 5,
        windowEndSec: 10,
        epoch: 1,
      },
      true,
      'https://example.com/watch',
    );

    expect(staleResp.ok).toBe(false);
    expect(staleResp.errorCode).toBe('CANCELLED');
    expect(processSpy).not.toHaveBeenCalled();
  });

  it('aborts in-flight translateBatch signal on handleTranslateCancel and skips cache write', async () => {
    const cache = createMemoryTranslationCache();
    let capturedSignal: AbortSignal | undefined;
    let resolveTranslate!: (values: readonly string[]) => void;
    const translatePromise = new Promise<readonly string[]>((resolve) => {
      resolveTranslate = resolve;
    });
    const controller = createBackgroundController(
      createDeps({
        translationCache: cache,
        translateBatch: vi.fn(async (items, _ctx, _src, _tgt, _s, _p, _pc, signal) => {
          capturedSignal = signal;
          const res = await translatePromise;
          return res.length > 0 ? res : items.map(() => '');
        }),
      }),
    );

    const pending = controller.handleTranslateBatch(
      {
        type: 'TRANSLATE_BATCH',
        requestId: 'tr-1',
        items: ['Hello before seek'],
        contextLines: [],
        sourceLang: 'en',
        targetLang: 'vi',
      },
      11,
    );

    await vi.waitFor(() => {
      expect(capturedSignal).toBeDefined();
    });
    expect(capturedSignal?.aborted).toBe(false);

    controller.handleTranslateCancel('tr-1', 11);
    expect(capturedSignal?.aborted).toBe(true);

    resolveTranslate(['Xin chao stale']);
    const resp = await pending;
    expect(resp.ok).toBe(false);
    expect(resp.error).toMatch(/cancel/i);
    expect(await cache.size()).toBe(0);
  });

  it('ignores handleTranslateCancel for unknown or settled requestIds and aborts on tab removal', async () => {
    let capturedSignal: AbortSignal | undefined;
    let resolveTranslate!: (values: readonly string[]) => void;
    const controller = createBackgroundController(
      createDeps({
        translateBatch: vi.fn(async (_items, _ctx, _src, _tgt, _s, _p, _pc, signal) => {
          capturedSignal = signal;
          return new Promise<readonly string[]>((resolve) => {
            resolveTranslate = resolve;
          });
        }),
      }),
    );

    expect(() => controller.handleTranslateCancel('missing-id', 12)).not.toThrow();

    const pending = controller.handleTranslateBatch(
      {
        type: 'TRANSLATE_BATCH',
        requestId: 'tr-remove',
        items: ['Line'],
        contextLines: [],
        sourceLang: 'en',
        targetLang: 'vi',
      },
      12,
    );

    await vi.waitFor(() => {
      expect(capturedSignal).toBeDefined();
    });
    await controller.handleTabRemoved(12);
    expect(capturedSignal?.aborted).toBe(true);

    resolveTranslate(['Dong']);
    const resp = await pending;
    expect(resp.ok).toBe(false);
    expect(() => controller.handleTranslateCancel('tr-remove', 12)).not.toThrow();
  });

  it('isolates TRANSLATE_BATCH requestIds across frames so frame 1 cannot abort frame 0', async () => {
    const signals: Array<{ items: readonly string[]; signal?: AbortSignal }> = [];
    const resolvers: Array<(v: readonly string[]) => void> = [];
    const controller = createBackgroundController(
      createDeps({
        translateBatch: vi.fn(async (items, _ctx, _src, _tgt, _s, _p, _pc, signal) => {
          signals.push({ items, signal });
          return new Promise<readonly string[]>((resolve) => {
            resolvers.push(resolve);
          });
        }),
      }),
    );

    const pFrame0 = controller.handleTranslateBatch(
      {
        type: 'TRANSLATE_BATCH',
        requestId: 'tr-1',
        items: ['Frame 0 line'],
        contextLines: [],
        sourceLang: 'en',
        targetLang: 'vi',
      },
      20,
      null,
      0,
    );
    const pFrame1 = controller.handleTranslateBatch(
      {
        type: 'TRANSLATE_BATCH',
        requestId: 'tr-1',
        items: ['Frame 1 line'],
        contextLines: [],
        sourceLang: 'en',
        targetLang: 'vi',
      },
      20,
      null,
      1,
    );

    await vi.waitFor(() => {
      expect(signals).toHaveLength(2);
    });
    expect(signals[0]?.signal?.aborted).toBe(false);
    expect(signals[1]?.signal?.aborted).toBe(false);

    controller.handleTranslateCancel('tr-1', 20, 1);
    expect(signals[1]?.signal?.aborted).toBe(true);
    expect(signals[0]?.signal?.aborted).toBe(false);

    resolvers[0]?.(['VI:F0']);
    resolvers[1]?.(['VI:F1']);
    const [r0, r1] = await Promise.all([pFrame0, pFrame1]);
    expect(r0).toEqual({ ok: true, translations: ['VI:F0'] });
    expect(r1.ok).toBe(false);
  });

  it('clears minValidEpochByFrame on handleFrameRemoved even when another frame is active', async () => {
    const settings: SubPulseSettings = {
      ...DEFAULT_SETTINGS,
      experimentalVodLookahead: true,
    };
    const processSpy = vi.fn(
      async (): Promise<VodProcessWindowResponse> => ({
        ok: true,
        provider: 'deepgram',
        cues: [],
      }),
    );
    let releaseFrame2: (() => void) | undefined;
    const frame2Gate = new Promise<void>((resolve) => {
      releaseFrame2 = resolve;
    });
    const controller = createBackgroundController(
      createDeps({
        loadSettings: async () => settings,
        processOffscreenVodWindow: vi.fn(async (req) => {
          if (req.frameId === 2) {
            await frame2Gate;
          }
          return processSpy();
        }),
        cancelOffscreenVodTab: vi.fn(async () => {}),
      }),
    );

    // Frame 1 advances its epoch to 3; Frame 2 starts an active job
    await controller.handleVodCancelTab(30, 1, 3);
    const pFrame2 = controller.handleVodProcessWindow(
      30,
      2,
      { ...makeDirectVodRequest('f2-active', 'https://cdn.example/v.mp4'), epoch: 0 },
      true,
      'https://example.com/watch',
    );
    await Promise.resolve();

    // Frame 1 is removed while Frame 2 is still in flight
    await controller.handleFrameRemoved(30, 1);

    // Reloaded Frame 1 starts fresh at epoch 0 and must NOT be rejected
    const respReloaded = await controller.handleVodProcessWindow(
      30,
      1,
      { ...makeDirectVodRequest('f1-reloaded', 'https://cdn.example/v.mp4'), epoch: 0 },
      true,
      'https://example.com/watch',
    );
    expect(respReloaded.ok).toBe(true);

    releaseFrame2?.();
    await pFrame2;
  });

  it('isolates persistent translation cache keys by preceding context line even when pageTitle is empty', async () => {
    const cache = createMemoryTranslationCache(100);
    const settings: SubPulseSettings = {
      ...DEFAULT_SETTINGS,
      textTranslator: 'openai-compatible',
      contextWindowSize: 4,
      keys: {
        ...DEFAULT_SETTINGS.keys,
        openaiCompatibleBaseUrl: 'http://localhost:8080/v1',
        openaiCompatibleModel: 'test-model',
      },
    };
    const translateBatch = vi.fn(async (items: readonly string[]) =>
      items.map((item) => `VI#${translateBatch.mock.calls.length}:${item}`),
    );
    const controller = createBackgroundController(
      createDeps({
        loadSettings: async () => settings,
        translationCache: cache,
        translateBatch,
      }),
    );

    const first = await controller.handleTranslateBatch(
      {
        type: 'TRANSLATE_BATCH',
        items: ['待って'],
        contextLines: ['行くよ'],
        contextPairs: [{ original: '行くよ', translated: 'Anh đi đây' }],
        sourceLang: 'ja',
        targetLang: 'vi',
        pageContext: null,
      },
      1,
      null,
      0,
    );
    const secondDifferentCtx = await controller.handleTranslateBatch(
      {
        type: 'TRANSLATE_BATCH',
        items: ['待って'],
        contextLines: ['帰りなさい'],
        contextPairs: [{ original: '帰りなさい', translated: 'Về đi' }],
        sourceLang: 'ja',
        targetLang: 'vi',
        pageContext: null,
      },
      1,
      null,
      0,
    );
    const thirdReplaySameCtx = await controller.handleTranslateBatch(
      {
        type: 'TRANSLATE_BATCH',
        items: ['待って'],
        contextLines: ['行くよ'],
        contextPairs: [{ original: '行くよ', translated: 'Anh đi đây' }],
        sourceLang: 'ja',
        targetLang: 'vi',
        pageContext: null,
      },
      1,
      null,
      0,
    );

    expect(translateBatch).toHaveBeenCalledTimes(2);
    expect(first).toEqual({ ok: true, translations: ['VI#1:待って'] });
    expect(secondDifferentCtx).toEqual({ ok: true, translations: ['VI#2:待って'] });
    expect(thirdReplaySameCtx).toEqual({ ok: true, translations: ['VI#1:待って'] });
  });

  describe('partial cache hit context preservation', () => {
    function createContextHarness(contextWindowSize: number) {
      const cache = createMemoryTranslationCache(100);
      const settings: SubPulseSettings = {
        ...DEFAULT_SETTINGS,
        textTranslator: 'openai-compatible',
        contextWindowSize,
        keys: {
          ...DEFAULT_SETTINGS.keys,
          openaiCompatibleBaseUrl: 'http://localhost:8080/v1',
          openaiCompatibleModel: 'ctx-model',
        },
      };
      const calls: Array<{
        items: readonly string[];
        contextLines: readonly string[];
        contextPairs: readonly { original: string; translated?: string }[] | undefined;
      }> = [];
      const translateBatch = vi.fn(
        async (
          items: readonly string[],
          contextLines: readonly string[],
          _src: string,
          _tgt: string,
          _settings: SubPulseSettings,
          contextPairs?: readonly { original: string; translated?: string }[],
        ) => {
          calls.push({ items: [...items], contextLines: [...contextLines], contextPairs });
          return items.map((item) => `VI:${item}`);
        },
      );
      const controller = createBackgroundController(
        createDeps({
          loadSettings: async () => settings,
          translationCache: cache,
          translateBatch,
        }),
      );
      const send = (items: string[], ctxLine: string) =>
        controller.handleTranslateBatch(
          {
            type: 'TRANSLATE_BATCH',
            items,
            contextLines: [ctxLine],
            contextPairs: [{ original: ctxLine, translated: `T:${ctxLine}` }],
            sourceLang: 'ja',
            targetLang: 'vi',
            pageContext: null,
          },
          1,
          null,
          0,
        );
      return { calls, translateBatch, send };
    }

    it('keeps leading cached hits as bilingual context for the missed tail in a single call', async () => {
      const { calls, translateBatch, send } = createContextHarness(4);
      await send(['A'], 'P');
      const resp = await send(['A', 'B', 'C'], 'P');

      expect(resp).toEqual({ ok: true, translations: ['VI:A', 'VI:B', 'VI:C'] });
      expect(translateBatch).toHaveBeenCalledTimes(2);
      expect(calls[1]?.items).toEqual(['B', 'C']);
      expect(calls[1]?.contextPairs?.at(-1)).toEqual({ original: 'A', translated: 'VI:A' });
      expect(calls[1]?.contextLines.at(-1)).toBe('A');
    });

    it('keeps interior cached hits as reference context while still issuing exactly one call', async () => {
      const { calls, translateBatch, send } = createContextHarness(4);
      await send(['A', 'B'], 'P');
      const resp = await send(['A', 'B', 'C'], 'Q');

      expect(resp).toEqual({ ok: true, translations: ['VI:A', 'VI:B', 'VI:C'] });
      expect(translateBatch).toHaveBeenCalledTimes(2);
      expect(calls[1]?.items).toEqual(['A', 'C']);
      expect(calls[1]?.contextPairs).toContainEqual({ original: 'B', translated: 'VI:B' });
    });

    it('sends no cached-hit context when contextWindowSize is 0', async () => {
      const { calls, send } = createContextHarness(0);
      await send(['A'], 'P');
      await send(['A', 'B'], 'P');

      expect(calls[1]?.items).toEqual(['B']);
      expect(calls[1]?.contextPairs ?? []).toEqual([]);
      expect(calls[1]?.contextLines).toEqual([]);
    });
  });
});
