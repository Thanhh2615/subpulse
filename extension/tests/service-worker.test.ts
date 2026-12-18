import { describe, expect, it, vi } from 'vitest';
import { createBackgroundController } from '../src/background/controller';
import { createMemoryTranslationCache } from '../src/background/translation-cache';
import { TranslatorHttpError } from '../src/providers/text-translator';
import { DEFAULT_SETTINGS } from '../src/shared/settings';
import type { RuntimeMessage, SubPulseSettings } from '../src/shared/types';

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
      items: ['Line C', 'Line A'],
      contextLines: [],
      sourceLang: 'en',
      targetLang: 'vi',
      pageContext: { title: 'Video Demo' },
    });
    expect(fullHit).toEqual({ ok: true, translations: ['VI:Line C', 'VI:Line A'] });
    expect(translateSpy).toHaveBeenCalledTimes(1);

    // Partial hit/miss: only missed middle item 'Line B' is translated and spliced in order
    const partial = await controller.handleTranslateBatch({
      type: 'TRANSLATE_BATCH',
      items: ['Line A', 'Line B', 'Line C'],
      contextLines: ['Line A'],
      contextPairs: [{ original: 'Line A', translated: 'VI:Line A' }],
      sourceLang: 'en',
      targetLang: 'vi',
      pageContext: { title: 'Video Demo' },
    });
    expect(partial).toEqual({
      ok: true,
      translations: ['VI:Line A', 'VI:Line B', 'VI:Line C'],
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
});
