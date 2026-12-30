import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS, isRecord } from '../src/shared/settings';
import type { PublicHudSettings } from '../src/content/hud-overlay';
import type { RuntimeMessage } from '../src/shared/types';

type RuntimeMessageListener = (
  message: unknown,
  sender: unknown,
  sendResponse: (response?: unknown) => void,
) => boolean | undefined;

function createPublicSettings(
  overrides: Partial<PublicHudSettings> = {},
): PublicHudSettings {
  const { keys: _omitted, ...base } = DEFAULT_SETTINGS;
  return { ...base, ...overrides };
}

describe('content script Stage 2B integration', () => {
  const origAddEventListener = window.addEventListener.bind(window);
  const origRemoveEventListener = window.removeEventListener.bind(window);
  const origPostMessage = window.postMessage.bind(window);
  const origChrome = Reflect.get(globalThis, 'chrome');

  let trackedWindowListeners: Array<{
    readonly type: string;
    readonly listener: EventListenerOrEventListenerObject;
    readonly options: boolean | AddEventListenerOptions | undefined;
  }> = [];
  let runtimeListeners: RuntimeMessageListener[] = [];
  let sendMessageHandler: (msg: unknown) => Promise<unknown> = async () => null;

  beforeEach(() => {
    vi.resetModules();
    document.body.innerHTML = '';
    document.head.innerHTML = '';
    Reflect.deleteProperty(window, '__subpulseContentInstalled');

    trackedWindowListeners = [];
    runtimeListeners = [];
    sendMessageHandler = async () => null;

    window.addEventListener = function trackedAddEventListener(
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions,
    ): void {
      trackedWindowListeners.push({ type, listener, options });
      origAddEventListener(type, listener, options);
    };

    vi.spyOn(window, 'postMessage').mockImplementation(() => {});

    Reflect.set(globalThis, 'chrome', {
      runtime: {
        sendMessage: vi.fn((msg: unknown) => sendMessageHandler(msg)),
        onMessage: {
          addListener: vi.fn((fn: RuntimeMessageListener) => {
            runtimeListeners.push(fn);
          }),
          removeListener: vi.fn((fn: RuntimeMessageListener) => {
            runtimeListeners = runtimeListeners.filter((item) => item !== fn);
          }),
        },
      },
    });
  });

  afterEach(() => {
    window.dispatchEvent(new Event('beforeunload'));
    for (const entry of trackedWindowListeners) {
      origRemoveEventListener(entry.type, entry.listener, entry.options);
    }
    trackedWindowListeners = [];
    runtimeListeners = [];
    window.addEventListener = origAddEventListener;
    window.postMessage = origPostMessage;

    if (origChrome === undefined) {
      Reflect.deleteProperty(globalThis, 'chrome');
    } else {
      Reflect.set(globalThis, 'chrome', origChrome);
    }

    document.body.innerHTML = '';
    document.head.innerHTML = '';
    document.getElementById('subpulse-hud-root')?.remove();
    document.getElementById('subpulse-native-cc-hide')?.remove();
    Reflect.deleteProperty(window, '__subpulseContentInstalled');
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  async function installContentScript(): Promise<void> {
    await import('../src/content/content');
    await Promise.resolve();
    await Promise.resolve();
  }

  function sendRuntimeMessageToContent(message: RuntimeMessage): void {
    for (const listener of runtimeListeners) {
      listener(message, {}, () => {});
    }
  }

  function postVttPayload(url: string, start: string, end: string, text: string): void {
    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        data: {
          source: 'subpulse-page-hook',
          type: 'SUBTITLE_PAYLOAD',
          url,
          contentType: 'text/vtt',
          body: `WEBVTT\n\n${start} --> ${end}\n${text}`,
        },
      }),
    );
  }

  function getHudElements(): {
    readonly host: HTMLElement | null;
    readonly subBand: Element | null;
    readonly stableSpan: Element | null;
    readonly toastEl: Element | null;
  } {
    const host = document.getElementById('subpulse-hud-root');
    const shadow = host?.shadowRoot ?? null;
    return {
      host,
      subBand: shadow?.querySelector('.sp-sub-band') ?? null,
      stableSpan: shadow?.querySelector('.sp-stable') ?? null,
      toastEl: shadow?.querySelector('.sp-toast') ?? null,
    };
  }

  type PendingTranslate = {
    readonly items: readonly string[];
    readonly resolve: (res: { ok: boolean; translations: string[] }) => void;
  };

  function buildSequentialVtt(count: number): string {
    const lines = ['WEBVTT', ''];
    for (let i = 0; i < count; i += 1) {
      const start = `00:${String(i).padStart(2, '0')}.000`;
      const end = `00:${String(i + 1).padStart(2, '0')}.000`;
      lines.push(`${start} --> ${end}`, `Live cue ${i}`, '');
    }
    return lines.join('\n');
  }

  async function setupTwoPendingVodBatches(): Promise<{
    readonly video: HTMLVideoElement;
    readonly translateCalls: string[][];
    readonly pendingTranslations: PendingTranslate[];
    readonly sentMessages: RuntimeMessage[];
    readonly vodCalls: () => number;
  }> {
    const sentMessages: RuntimeMessage[] = [];
    const translateCalls: string[][] = [];
    const pendingTranslations: PendingTranslate[] = [];
    let vodCalls = 0;

    sendMessageHandler = async (msg: unknown) => {
      if (!isRecord(msg) || typeof msg.type !== 'string') {
        return null;
      }
      sentMessages.push(msg as RuntimeMessage);
      if (msg.type === 'GET_SETTINGS_SNAPSHOT') {
        return {
          settings: createPublicSettings({
            enabled: true,
            mode: 'auto',
            experimentalVodLookahead: true,
            lookaheadSeconds: 20,
            contextWindowSize: 4,
          }),
          configuredAudioKey: true,
          vodTranscribeReady: true,
        };
      }
      if (msg.type === 'VOD_PROCESS_WINDOW') {
        vodCalls += 1;
        const req = msg.request as { windowStartSec: number; windowEndSec: number };
        const cues =
          vodCalls === 1
            ? [{ startSec: 0.5, endSec: 5, text: 'VOD one' }]
            : vodCalls === 2
              ? [{ startSec: 5.5, endSec: 9, text: 'VOD two' }]
              : [];
        return {
          ok: true,
          provider: 'deepgram',
          effectiveStartSec: req.windowStartSec,
          effectiveEndSec: req.windowEndSec,
          cues,
        };
      }
      if (msg.type === 'TRANSLATE_BATCH') {
        const items = Array.isArray(msg.items)
          ? msg.items.filter((item): item is string => typeof item === 'string')
          : [];
        translateCalls.push(items);
        return new Promise<{ ok: boolean; translations: string[] }>((resolve) => {
          pendingTranslations.push({
            items,
            resolve: (res) => resolve(res),
          });
        });
      }
      return null;
    };

    const video = document.createElement('video');
    Object.defineProperty(video, 'currentSrc', {
      value: 'https://cdn.example/demo.mp4',
      configurable: true,
    });
    Object.defineProperty(video, 'duration', { value: 30, configurable: true });
    Object.defineProperty(video, 'currentTime', {
      value: 1,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(video, 'paused', { value: false, configurable: true });
    Object.defineProperty(video, 'mediaKeys', { value: null, configurable: true });
    document.body.appendChild(video);

    await installContentScript();
    sendRuntimeMessageToContent({ type: 'HUD_SET_ACTIVE', active: true });

    await vi.waitFor(() => {
      expect(vodCalls).toBeGreaterThanOrEqual(2);
      expect(translateCalls).toHaveLength(1);
    });
    // Buffer-aware gate: VOD two waits for VOD one so it receives the translated context pair
    pendingTranslations.shift()?.resolve({ ok: true, translations: ['VI:VOD one'] });
    await vi.waitFor(() => {
      expect(translateCalls).toHaveLength(2);
    });

    return {
      video,
      translateCalls,
      pendingTranslations,
      sentMessages,
      vodCalls: () => vodCalls,
    };
  }

  async function postTenLiveCuesAndVerifySingleConcurrency(
    translateCalls: string[][],
    pendingTranslations: PendingTranslate[],
    expectedCallCountAfter: number,
    urlSuffix: string,
  ): Promise<void> {
    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        data: {
          source: 'subpulse-page-hook',
          type: 'SUBTITLE_PAYLOAD',
          url: `https://cdn.example/subs/${urlSuffix}.vtt`,
          contentType: 'text/vtt',
          body: buildSequentialVtt(10),
        },
      }),
    );

    await vi.waitFor(() => {
      expect(translateCalls).toHaveLength(expectedCallCountAfter);
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(translateCalls).toHaveLength(expectedCallCountAfter);
    expect(translateCalls[expectedCallCountAfter - 1]).toEqual(
      Array.from({ length: 8 }, (_, idx) => `Live cue ${idx}`),
    );

    const remaining = pendingTranslations.splice(0);
    for (const entry of remaining) {
      entry.resolve({ ok: true, translations: entry.items.map((s) => `VI:${s}`) });
    }
  }

  it('restores single-batch live subtitle concurrency when VOD cues clear via VOD_LOOKAHEAD_BLOCKED', async () => {
    const harness = await setupTwoPendingVodBatches();
    expect(getHudElements().stableSpan?.textContent).toBe('VI:VOD one');

    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        data: { source: 'subpulse-page-hook', type: 'VOD_LOOKAHEAD_BLOCKED' },
      }),
    );

    await vi.waitFor(() => {
      expect(harness.sentMessages.some((m) => m.type === 'VOD_CANCEL_TAB')).toBe(true);
      expect(getHudElements().stableSpan?.textContent).toBe('');
    });

    await postTenLiveCuesAndVerifySingleConcurrency(
      harness.translateCalls,
      harness.pendingTranslations,
      3,
      'after-empty-vod-cues',
    );
  });

  it('restores single-batch live subtitle concurrency when VOD lookahead is disabled', async () => {
    const harness = await setupTwoPendingVodBatches();

    sendRuntimeMessageToContent({
      type: 'HUD_SETTINGS_UPDATE',
      snapshot: {
        settings: createPublicSettings({
          enabled: true,
          mode: 'auto',
          experimentalVodLookahead: false,
          lookaheadSeconds: 20,
          contextWindowSize: 4,
        }),
        configuredAudioKey: true,
        vodTranscribeReady: true,
      },
    });

    await vi.waitFor(() => {
      expect(harness.sentMessages.some((m) => m.type === 'VOD_CANCEL_TAB')).toBe(true);
      expect(getHudElements().stableSpan?.textContent).toBe('');
    });

    await postTenLiveCuesAndVerifySingleConcurrency(
      harness.translateCalls,
      harness.pendingTranslations,
      3,
      'after-vod-disabled',
    );
  });

  it('restores single-batch live subtitle concurrency after VIDEO_NAVIGATION reset', async () => {
    const harness = await setupTwoPendingVodBatches();

    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        data: {
          source: 'subpulse-page-hook',
          type: 'VIDEO_NAVIGATION',
          url: 'https://cdn.example/next-episode',
        },
      }),
    );

    await vi.waitFor(() => {
      expect(harness.sentMessages.some((m) => m.type === 'VOD_CANCEL_TAB')).toBe(true);
      expect(getHudElements().stableSpan?.textContent).toBe('');
    });

    await postTenLiveCuesAndVerifySingleConcurrency(
      harness.translateCalls,
      harness.pendingTranslations,
      3,
      'after-navigation-reset',
    );
  });

  it('restores single-batch live subtitle concurrency on soft-subtitle onStateChange', async () => {
    const harness = await setupTwoPendingVodBatches();

    const container = document.createElement('div');
    container.className = 'ytp-caption-window-container';
    const segment = document.createElement('span');
    segment.className = 'ytp-caption-segment';
    segment.textContent = 'DOM soft caption';
    container.appendChild(segment);
    document.body.appendChild(container);

    await vi.waitFor(() => {
      expect(harness.translateCalls).toHaveLength(3);
      expect(harness.translateCalls[2]).toEqual(['DOM soft caption']);
      expect(harness.sentMessages.some((m) => m.type === 'VOD_CANCEL_TAB')).toBe(true);
    });
    expect(
      harness.sentMessages.some(
        (m) => m.type === 'FRAME_REPORT' && m.report.hasSubtitles === true,
      ),
    ).toBe(true);

    const domCaptionCalls = harness.pendingTranslations.splice(1, 1);
    domCaptionCalls[0]?.resolve({ ok: true, translations: ['VI:DOM soft caption'] });
    await vi.waitFor(() => {
      expect(getHudElements().stableSpan?.textContent).toBe('VI:DOM soft caption');
    });

    await postTenLiveCuesAndVerifySingleConcurrency(
      harness.translateCalls,
      harness.pendingTranslations,
      4,
      'after-soft-subtitles',
    );
  });

  it('ignores stale VOD batches and renders seeked cues after seeking while two batches are in flight', async () => {
    const pendingOld: PendingTranslate[] = [];
    const translateCalls: string[][] = [];
    const sentMessages: RuntimeMessage[] = [];
    let vodCalls = 0;
    sendMessageHandler = async (msg: unknown) => {
      if (!isRecord(msg) || typeof msg.type !== 'string') {
        return null;
      }
      sentMessages.push(msg as RuntimeMessage);
      if (msg.type === 'GET_SETTINGS_SNAPSHOT') {
        return {
          settings: createPublicSettings({
            enabled: true,
            mode: 'auto',
            experimentalVodLookahead: true,
            lookaheadSeconds: 20,
            contextWindowSize: 4,
          }),
          configuredAudioKey: true,
          vodTranscribeReady: true,
        };
      }
      if (msg.type === 'VOD_PROCESS_WINDOW') {
        vodCalls += 1;
        const req = msg.request as { windowStartSec: number; windowEndSec: number };
        const cues =
          vodCalls === 1
            ? [{ startSec: 0.5, endSec: 5, text: 'Old one' }]
            : vodCalls === 2
              ? [{ startSec: 5.5, endSec: 9, text: 'Old two' }]
              : [];
        return {
          ok: true,
          provider: 'deepgram',
          effectiveStartSec: req.windowStartSec,
          effectiveEndSec: req.windowEndSec,
          cues,
        };
      }
      if (msg.type === 'TRANSLATE_BATCH') {
        const items = Array.isArray(msg.items)
          ? msg.items.filter((item): item is string => typeof item === 'string')
          : [];
        translateCalls.push(items);
        if (translateCalls.length <= 1) {
          return new Promise<{ ok: boolean; translations: string[] }>((resolve) => {
            pendingOld.push({
              items,
              resolve: (res) => resolve(res),
            });
          });
        }
        return { ok: true, translations: items.map((s) => `VI:${s}`) };
      }
      return null;
    };

    const video = document.createElement('video');
    Object.defineProperty(video, 'currentSrc', {
      value: 'https://cdn.example/demo.mp4',
      configurable: true,
    });
    Object.defineProperty(video, 'duration', { value: 30, configurable: true });
    Object.defineProperty(video, 'currentTime', {
      value: 1,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(video, 'paused', { value: false, configurable: true });
    Object.defineProperty(video, 'mediaKeys', { value: null, configurable: true });
    document.body.appendChild(video);

    await installContentScript();
    sendRuntimeMessageToContent({ type: 'HUD_SET_ACTIVE', active: true });

    await vi.waitFor(() => {
      expect(translateCalls).toHaveLength(1);
      expect(pendingOld).toHaveLength(1);
    });
    expect(translateCalls.map((items) => items.join(','))).toEqual(['Old one']);

    video.currentTime = 6;
    video.dispatchEvent(new Event('seeked'));

    await vi.waitFor(() => {
      expect(translateCalls).toHaveLength(2);
      expect(getHudElements().stableSpan?.textContent).toBe('VI:Old two');
    });
    expect(translateCalls[1]).toEqual(['Old two']);

    pendingOld[0]?.resolve({ ok: true, translations: ['STALE_ONE'] });
    pendingOld[1]?.resolve({ ok: true, translations: ['STALE_TWO'] });
    await Promise.resolve();
    await Promise.resolve();
    video.dispatchEvent(new Event('timeupdate'));

    expect(getHudElements().stableSpan?.textContent).toBe('VI:Old two');
    expect(sentMessages.some((m) => m.type === 'VOD_CANCEL_TAB')).toBe(true);
  });

  it('propagates retryAfterMs from TRANSLATE_BATCH error responses into scheduler backoff', async () => {
    vi.useFakeTimers();

    const translateCalls: string[][] = [];
    sendMessageHandler = async (msg: unknown) => {
      if (!isRecord(msg) || typeof msg.type !== 'string') {
        return null;
      }
      if (msg.type === 'GET_SETTINGS_SNAPSHOT') {
        return {
          settings: createPublicSettings({ enabled: true, mode: 'subtitles' }),
          configuredAudioKey: false,
        };
      }
      if (msg.type === 'TRANSLATE_BATCH') {
        const items = Array.isArray(msg.items)
          ? msg.items.filter((item): item is string => typeof item === 'string')
          : [];
        translateCalls.push(items);
        if (translateCalls.length === 1) {
          return {
            ok: false,
            error: 'HTTP 429: Too Many Requests',
            retryAfterMs: 12_000,
          };
        }
        return {
          ok: true,
          translations: items.map((s) => `VI:${s}`),
        };
      }
      return null;
    };

    const video = document.createElement('video');
    Object.defineProperty(video, 'currentTime', {
      value: 1,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(video, 'paused', { value: false, configurable: true });
    document.body.appendChild(video);

    await installContentScript();
    sendRuntimeMessageToContent({ type: 'HUD_SET_ACTIVE', active: true });
    postVttPayload('https://cdn.example/subs/en.vtt', '00:00.000', '00:10.000', 'Hello');

    await vi.advanceTimersByTimeAsync(10);
    expect(translateCalls).toHaveLength(1);
    expect(getHudElements().toastEl?.textContent).toContain('HTTP 429: Too Many Requests');

    // Default backoff without retryAfterMs is 3000ms; at +5000ms retryAfterMs=12000 must still hold
    await vi.advanceTimersByTimeAsync(5000);
    video.currentTime = 2;
    video.dispatchEvent(new Event('timeupdate'));
    await vi.advanceTimersByTimeAsync(10);
    expect(translateCalls).toHaveLength(1);

    // Past 12000ms backoff window -> next playback tick triggers retry and succeeds
    await vi.advanceTimersByTimeAsync(7500);
    video.currentTime = 3;
    video.dispatchEvent(new Event('timeupdate'));
    await vi.advanceTimersByTimeAsync(10);
    expect(translateCalls).toHaveLength(2);
    expect(getHudElements().stableSpan?.textContent).toBe('VI:Hello');
  });

  it('suppresses HUD subtitles while YouTube ad is playing and restores active cue when ad finishes', async () => {
    sendMessageHandler = async (msg: unknown) => {
      if (!isRecord(msg) || typeof msg.type !== 'string') {
        return null;
      }
      if (msg.type === 'GET_SETTINGS_SNAPSHOT') {
        return {
          settings: createPublicSettings({ enabled: true, mode: 'subtitles' }),
          configuredAudioKey: false,
        };
      }
      if (msg.type === 'TRANSLATE_BATCH') {
        const items = Array.isArray(msg.items)
          ? msg.items.filter((item): item is string => typeof item === 'string')
          : [];
        return {
          ok: true,
          translations: items.map((s) => `VI:${s}`),
        };
      }
      return null;
    };

    const player = document.createElement('div');
    player.className = 'html5-video-player';
    const video = document.createElement('video');
    Object.defineProperty(video, 'currentTime', {
      value: 2,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(video, 'paused', { value: false, configurable: true });
    player.appendChild(video);
    document.body.appendChild(player);

    await installContentScript();
    sendRuntimeMessageToContent({ type: 'HUD_SET_ACTIVE', active: true });
    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        data: {
          source: 'subpulse-page-hook',
          type: 'SUBTITLE_PAYLOAD',
          url: 'https://www.youtube.com/api/timedtext?v=ad1&lang=en&fmt=vtt',
          contentType: 'text/vtt',
          body: [
            'WEBVTT',
            '',
            '00:00.000 --> 00:10.000',
            'Main video cue',
            '',
            '00:40.000 --> 00:50.000',
            'Delayed cue',
          ].join('\n'),
        },
      }),
    );

    await vi.waitFor(() => {
      expect(getHudElements().stableSpan?.textContent).toBe('VI:Main video cue');
    });

    // Ad starts -> HUD subtitle cleared and hidden
    player.classList.add('ad-showing');
    await vi.waitFor(() => {
      const els = getHudElements();
      expect(els.subBand?.getAttribute('data-empty')).toBe('true');
      expect(els.stableSpan?.textContent).toBe('');
      expect(els.host?.style.display).toBe('none');
    });

    // Time updates and newly translated cues arriving during ad must NOT render subtitles
    video.currentTime = 42;
    video.dispatchEvent(new Event('timeupdate'));
    await new Promise((r) => setTimeout(r, 30));
    expect(getHudElements().stableSpan?.textContent).toBe('');
    expect(getHudElements().host?.style.display).toBe('none');

    // Ad ends -> HUD restores immediately and renders active cue
    player.classList.remove('ad-showing');
    await vi.waitFor(() => {
      const els = getHudElements();
      expect(els.host?.style.display).toBe('block');
      expect(els.stableSpan?.textContent).toBe('VI:Delayed cue');
    });
  });

  it('toggles #subpulse-native-cc-hide style cleanly based on active HUD, hideNativeCaptions, ad state, navigation, and beforeunload', async () => {
    sendMessageHandler = async (msg: unknown) => {
      if (!isRecord(msg) || typeof msg.type !== 'string') {
        return null;
      }
      if (msg.type === 'GET_SETTINGS_SNAPSHOT') {
        return {
          settings: createPublicSettings({
            enabled: true,
            hudVisible: true,
            hideNativeCaptions: true,
            mode: 'subtitles',
          }),
          configuredAudioKey: false,
        };
      }
      if (msg.type === 'TRANSLATE_BATCH') {
        return { ok: true, translations: ['VI:Test'] };
      }
      return null;
    };

    const player = document.createElement('div');
    player.className = 'html5-video-player';
    const video = document.createElement('video');
    document.body.append(player, video);

    await installContentScript();
    expect(document.getElementById('subpulse-native-cc-hide')).toBeNull();

    // Activate frame without subtitles yet -> still not hidden
    sendRuntimeMessageToContent({ type: 'HUD_SET_ACTIVE', active: true });
    expect(document.getElementById('subpulse-native-cc-hide')).toBeNull();

    // Subtitles arrive -> style injected with opacity: 0 (never display: none)
    postVttPayload('https://www.youtube.com/api/timedtext?v=cc1&lang=en&fmt=vtt', '00:00.000', '00:05.000', 'Native CC');
    const styleEl = document.getElementById('subpulse-native-cc-hide');
    expect(styleEl).not.toBeNull();
    expect(styleEl?.textContent).toContain('.ytp-caption-window-container');
    expect(styleEl?.textContent).toContain('opacity: 0 !important');
    expect(styleEl?.textContent).toContain('pointer-events: none !important');
    expect(styleEl?.textContent).not.toContain('display: none');

    // Ad starts -> native CC hide style removed; ad ends -> re-injected
    player.classList.add('ad-showing');
    await vi.waitFor(() => {
      expect(document.getElementById('subpulse-native-cc-hide')).toBeNull();
    });
    player.classList.remove('ad-showing');
    await vi.waitFor(() => {
      expect(document.getElementById('subpulse-native-cc-hide')).not.toBeNull();
    });

    // hideNativeCaptions = false -> removed
    sendRuntimeMessageToContent({
      type: 'HUD_SETTINGS_UPDATE',
      snapshot: {
        settings: createPublicSettings({ hideNativeCaptions: false, mode: 'subtitles' }),
        configuredAudioKey: false,
      },
    });
    expect(document.getElementById('subpulse-native-cc-hide')).toBeNull();

    // hudVisible = false -> removed even if hideNativeCaptions = true
    sendRuntimeMessageToContent({
      type: 'HUD_SETTINGS_UPDATE',
      snapshot: {
        settings: createPublicSettings({
          hideNativeCaptions: true,
          hudVisible: false,
          mode: 'subtitles',
        }),
        configuredAudioKey: false,
      },
    });
    expect(document.getElementById('subpulse-native-cc-hide')).toBeNull();

    // enabled = false -> removed
    sendRuntimeMessageToContent({
      type: 'HUD_SETTINGS_UPDATE',
      snapshot: {
        settings: createPublicSettings({
          hideNativeCaptions: true,
          hudVisible: true,
          enabled: false,
          mode: 'subtitles',
        }),
        configuredAudioKey: false,
      },
    });
    expect(document.getElementById('subpulse-native-cc-hide')).toBeNull();

    // Re-enable -> restored
    sendRuntimeMessageToContent({
      type: 'HUD_SETTINGS_UPDATE',
      snapshot: {
        settings: createPublicSettings({
          hideNativeCaptions: true,
          hudVisible: true,
          enabled: true,
          mode: 'subtitles',
        }),
        configuredAudioKey: false,
      },
    });
    expect(document.getElementById('subpulse-native-cc-hide')).not.toBeNull();

    // Navigation resets hasSubtitles -> style removed
    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        data: {
          source: 'subpulse-page-hook',
          type: 'VIDEO_NAVIGATION',
          url: 'https://www.youtube.com/watch?v=next',
        },
      }),
    );
    expect(document.getElementById('subpulse-native-cc-hide')).toBeNull();

    // Re-add subtitles, then beforeunload removes style cleanly
    postVttPayload('https://www.youtube.com/api/timedtext?v=cc2&lang=en&fmt=vtt', '00:00.000', '00:05.000', 'Next CC');
    expect(document.getElementById('subpulse-native-cc-hide')).not.toBeNull();
    window.dispatchEvent(new Event('beforeunload'));
    expect(document.getElementById('subpulse-native-cc-hide')).toBeNull();
  });

  it('catches synchronous Extension context invalidated errors across media/beforeunload and tears down orphaned content script cleanly', async () => {
    const windowErrors: unknown[] = [];
    const onWindowError = (ev: ErrorEvent): void => {
      ev.preventDefault();
      windowErrors.push(ev.error ?? ev.message);
    };
    window.addEventListener('error', onWindowError);

    try {
      // Case A: chrome.runtime.sendMessage throws synchronously after extension reload
      Reflect.set(chrome.runtime, 'id', 'subpulse-test-id');
      sendMessageHandler = async (msg: unknown) => {
        if (isRecord(msg) && msg.type === 'GET_SETTINGS_SNAPSHOT') {
          return {
            settings: createPublicSettings({ enabled: true, mode: 'subtitles' }),
            configuredAudioKey: false,
          };
        }
        return null;
      };

      const videoA = document.createElement('video');
      Object.defineProperty(videoA, 'paused', {
        value: true,
        configurable: true,
        writable: true,
      });
      document.body.appendChild(videoA);

      await installContentScript();
      expect(getHudElements().host).not.toBeNull();

      const throwingSend = vi.fn(() => {
        throw new Error('Extension context invalidated.');
      });
      chrome.runtime.sendMessage = throwingSend;

      Object.defineProperty(videoA, 'paused', { value: false, configurable: true });
      videoA.dispatchEvent(new Event('play'));
      expect(windowErrors).toEqual([]);
      expect(getHudElements().host).toBeNull();
      expect(document.getElementById('subpulse-native-cc-hide')).toBeNull();
      expect(Reflect.get(window, '__subpulseContentInstalled')).toBeUndefined();

      const callsAfterTeardown = throwingSend.mock.calls.length;
      videoA.dispatchEvent(new Event('pause'));
      window.dispatchEvent(new Event('beforeunload'));
      expect(windowErrors).toEqual([]);
      expect(throwingSend).toHaveBeenCalledTimes(callsAfterTeardown);

      // Case B: chrome.runtime.id becomes undefined -> teardown proactively without calling sendMessage
      vi.resetModules();
      document.body.innerHTML = '';
      const sendAfterIdGone = vi.fn(async () => null);
      Reflect.set(globalThis, 'chrome', {
        runtime: {
          id: 'subpulse-test-id',
          sendMessage: sendAfterIdGone,
          onMessage: {
            addListener: vi.fn((fn: RuntimeMessageListener) => {
              runtimeListeners.push(fn);
            }),
            removeListener: vi.fn((fn: RuntimeMessageListener) => {
              runtimeListeners = runtimeListeners.filter((item) => item !== fn);
            }),
          },
        },
      });

      const videoB = document.createElement('video');
      Object.defineProperty(videoB, 'paused', {
        value: true,
        configurable: true,
        writable: true,
      });
      document.body.appendChild(videoB);

      await installContentScript();
      expect(getHudElements().host).not.toBeNull();

      sendAfterIdGone.mockClear();
      Reflect.set(chrome.runtime, 'id', undefined);

      Object.defineProperty(videoB, 'paused', { value: false, configurable: true });
      videoB.dispatchEvent(new Event('play'));
      window.dispatchEvent(new Event('beforeunload'));

      expect(windowErrors).toEqual([]);
      expect(sendAfterIdGone).not.toHaveBeenCalled();
      expect(getHudElements().host).toBeNull();
    } finally {
      window.removeEventListener('error', onWindowError);
    }
  });

  it('dispatches SHORTCUT_TRIGGERED for custom configured shortcuts and ignores keystrokes inside editable inputs', async () => {
    const sent: RuntimeMessage[] = [];
    sendMessageHandler = async (msg: unknown) => {
      if (isRecord(msg) && typeof msg.type === 'string') {
        sent.push(msg as RuntimeMessage);
        if (msg.type === 'GET_SETTINGS_SNAPSHOT') {
          return {
            settings: createPublicSettings({
              shortcuts: {
                toggleTranslation: 'Alt+T',
                toggleBilingual: 'Alt+B',
                toggleHud: 'Ctrl+Shift+H',
                toggleLock: 'F8',
              },
            }),
            configuredAudioKey: false,
          };
        }
      }
      return null;
    };

    await installContentScript();
    sent.length = 0;

    // Pressing custom Ctrl+Shift+H on document body triggers SHORTCUT_TRIGGERED
    window.dispatchEvent(
      new KeyboardEvent('keydown', {
        code: 'KeyH',
        key: 'H',
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(sent).toContainEqual({
      type: 'SHORTCUT_TRIGGERED',
      command: 'toggle-hud',
    });

    // Pressing the old default Alt+H must NOT trigger when user rebound toggleHud to Ctrl+Shift+H
    sent.length = 0;
    window.dispatchEvent(
      new KeyboardEvent('keydown', {
        code: 'KeyH',
        key: 'h',
        altKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(sent.filter((m) => m.type === 'SHORTCUT_TRIGGERED')).toHaveLength(0);

    // Pressing configured F8 while typing inside an <input> must be ignored
    const input = document.createElement('input');
    document.body.appendChild(input);
    input.dispatchEvent(
      new KeyboardEvent('keydown', {
        code: 'F8',
        key: 'F8',
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(sent.filter((m) => m.type === 'SHORTCUT_TRIGGERED')).toHaveLength(0);
  });

  it('re-emits FRAME_REPORT on REQUEST_FRAME_REPORT and un-fades HUD capsule on HUD_REVEAL', async () => {
    vi.useFakeTimers();
    const sent: RuntimeMessage[] = [];
    sendMessageHandler = async (msg: unknown) => {
      if (isRecord(msg) && typeof msg.type === 'string') {
        sent.push(msg as RuntimeMessage);
        if (msg.type === 'GET_SETTINGS_SNAPSHOT') {
          return {
            settings: createPublicSettings({ hudVisible: true, hudAutoFadeMs: 1000 }),
            configuredAudioKey: false,
          };
        }
      }
      return null;
    };

    await installContentScript();
    sendRuntimeMessageToContent({ type: 'HUD_SET_ACTIVE', active: true });
    await vi.advanceTimersByTimeAsync(1500);

    const shadow = document.getElementById('subpulse-hud-root')?.shadowRoot;
    expect(shadow?.querySelector('.sp-capsule')?.getAttribute('data-faded')).toBe('true');

    sent.length = 0;
    sendRuntimeMessageToContent({ type: 'REQUEST_FRAME_REPORT' });
    expect(sent.some((m) => m.type === 'FRAME_REPORT')).toBe(true);

    sendRuntimeMessageToContent({
      type: 'HUD_REVEAL',
      toastText: 'HUD đã bật · Sẵn sàng dịch',
    });
    expect(shadow?.querySelector('.sp-capsule')?.getAttribute('data-faded')).toBe('false');
    expect(shadow?.querySelector('.sp-toast')?.getAttribute('data-visible')).toBe('true');
  });

  it('clears in-memory scheduler translations when TRANSLATION_CACHE_CLEARED arrives', async () => {
    let translateCount = 0;
    sendMessageHandler = async (msg: unknown) => {
      if (!isRecord(msg) || typeof msg.type !== 'string') {
        return null;
      }
      if (msg.type === 'GET_SETTINGS_SNAPSHOT') {
        return {
          settings: createPublicSettings({ enabled: true, mode: 'subtitles' }),
          configuredAudioKey: false,
        };
      }
      if (msg.type === 'TRANSLATE_BATCH') {
        translateCount += 1;
        return {
          ok: true,
          translations: [`VI-${translateCount}`],
        };
      }
      return null;
    };

    const video = document.createElement('video');
    Object.defineProperty(video, 'currentTime', {
      value: 1,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(video, 'paused', { value: false, configurable: true });
    document.body.appendChild(video);

    await installContentScript();
    sendRuntimeMessageToContent({ type: 'HUD_SET_ACTIVE', active: true });
    postVttPayload('https://cdn.example/subs/cache.vtt', '00:00.000', '00:10.000', 'Cache me');

    await vi.waitFor(() => {
      expect(getHudElements().stableSpan?.textContent).toBe('VI-1');
    });
    expect(translateCount).toBe(1);

    // Clear translation cache broadcast must purge in-memory scheduler map and re-translate
    sendRuntimeMessageToContent({ type: 'TRANSLATION_CACHE_CLEARED' });
    await vi.waitFor(() => {
      expect(translateCount).toBe(2);
      expect(getHudElements().stableSpan?.textContent).toBe('VI-2');
    });
  });

  it('routes VOD lookahead through VOD_PROCESS_WINDOW with mergeCues (non-aborting) and cancels on visibility hidden', async () => {
    const sentMessages: RuntimeMessage[] = [];
    let vodCalls = 0;
    let resolveFirstTranslate!: (val: { ok: boolean; translations: string[] }) => void;
    let translateCalls = 0;

    sendMessageHandler = async (msg: unknown) => {
      if (!isRecord(msg) || typeof msg.type !== 'string') {
        return null;
      }
      sentMessages.push(msg as RuntimeMessage);
      if (msg.type === 'GET_SETTINGS_SNAPSHOT') {
        return {
          settings: createPublicSettings({
            enabled: true,
            mode: 'auto',
            experimentalVodLookahead: true,
            lookaheadSeconds: 20,
          }),
          configuredAudioKey: true,
          vodTranscribeReady: true,
        };
      }
      if (msg.type === 'VOD_PROCESS_WINDOW') {
        vodCalls += 1;
        const req = msg.request as { windowStartSec: number; windowEndSec: number };
        if (vodCalls === 1) {
          return {
            ok: true,
            provider: 'deepgram',
            effectiveStartSec: req.windowStartSec,
            effectiveEndSec: req.windowEndSec,
            cues: [{ startSec: 0.5, endSec: 5, text: 'First VOD line' }],
          };
        }
        return {
          ok: true,
          provider: 'deepgram',
          effectiveStartSec: req.windowStartSec,
          effectiveEndSec: req.windowEndSec,
          cues: [{ startSec: 9, endSec: 13, text: 'Second VOD line' }],
        };
      }
      if (msg.type === 'TRANSLATE_BATCH') {
        translateCalls += 1;
        if (translateCalls === 1) {
          return new Promise((resolve) => {
            resolveFirstTranslate = resolve;
          });
        }
        const items = Array.isArray(msg.items)
          ? msg.items.filter((x): x is string => typeof x === 'string')
          : [];
        return { ok: true, translations: items.map((s) => `VI:${s}`) };
      }
      return null;
    };

    const video = document.createElement('video');
    Object.defineProperty(video, 'currentSrc', {
      value: 'https://cdn.example/demo.mp4',
      configurable: true,
    });
    Object.defineProperty(video, 'duration', { value: 30, configurable: true });
    Object.defineProperty(video, 'currentTime', { value: 1, writable: true, configurable: true });
    Object.defineProperty(video, 'paused', { value: false, configurable: true });
    Object.defineProperty(video, 'mediaKeys', { value: null, configurable: true });
    document.body.appendChild(video);

    await installContentScript();
    // Activate frame -> triggers VOD_PROCESS_WINDOW for [0..5] and [5..20] in parallel
    sendRuntimeMessageToContent({ type: 'HUD_SET_ACTIVE', active: true });

    await vi.waitFor(() => {
      expect(vodCalls).toBeGreaterThanOrEqual(2);
      expect(translateCalls).toBeGreaterThanOrEqual(1);
    });

    // Resolve first translation AFTER 2nd VOD window was merged -> must still render (not aborted!)
    resolveFirstTranslate({ ok: true, translations: ['VI:First VOD line'] });
    await vi.waitFor(() => {
      expect(getHudElements().stableSpan?.textContent).toBe('VI:First VOD line');
    });

    // Tab becomes hidden -> sends VOD_CANCEL_TAB
    Object.defineProperty(document, 'visibilityState', {
      value: 'hidden',
      configurable: true,
    });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(sentMessages.some((m) => m.type === 'VOD_CANCEL_TAB')).toBe(true);

    // Restore visibilityState for clean teardown
    Object.defineProperty(document, 'visibilityState', {
      value: 'visible',
      configurable: true,
    });
  });

  it('serializes VOD lookahead batches for bilingual context and restores single-batch live subtitle concurrency on timedtext switch', async () => {
    const multiCueVtt = buildSequentialVtt(10);
    const translateCalls: string[][] = [];
    const pendingTranslations: Array<{
      readonly items: readonly string[];
      readonly resolve: (res: { ok: boolean; translations: string[] }) => void;
    }> = [];
    let vodCalls = 0;

    sendMessageHandler = async (msg: unknown) => {
      if (!isRecord(msg) || typeof msg.type !== 'string') {
        return null;
      }
      if (msg.type === 'GET_SETTINGS_SNAPSHOT') {
        return {
          settings: createPublicSettings({
            enabled: true,
            mode: 'auto',
            experimentalVodLookahead: true,
            lookaheadSeconds: 20,
            contextWindowSize: 4,
          }),
          configuredAudioKey: true,
          vodTranscribeReady: true,
        };
      }
      if (msg.type === 'VOD_PROCESS_WINDOW') {
        vodCalls += 1;
        const req = msg.request as { windowStartSec: number; windowEndSec: number };
        if (vodCalls === 1) {
          return {
            ok: true,
            provider: 'deepgram',
            effectiveStartSec: req.windowStartSec,
            effectiveEndSec: req.windowEndSec,
            cues: [{ startSec: 0.5, endSec: 5, text: 'VOD one' }],
          };
        }
        return {
          ok: true,
          provider: 'deepgram',
          effectiveStartSec: req.windowStartSec,
          effectiveEndSec: req.windowEndSec,
          cues: [{ startSec: 5.5, endSec: 9, text: 'VOD two' }],
        };
      }
      if (msg.type === 'TRANSLATE_BATCH') {
        const items = Array.isArray(msg.items)
          ? msg.items.filter((item): item is string => typeof item === 'string')
          : [];
        translateCalls.push(items);
        return new Promise((resolve) => {
          pendingTranslations.push({ items, resolve });
        });
      }
      return null;
    };

    const video = document.createElement('video');
    Object.defineProperty(video, 'currentSrc', {
      value: 'https://cdn.example/demo.mp4',
      configurable: true,
    });
    Object.defineProperty(video, 'duration', { value: 30, configurable: true });
    Object.defineProperty(video, 'currentTime', { value: 1, writable: true, configurable: true });
    Object.defineProperty(video, 'paused', { value: false, configurable: true });
    Object.defineProperty(video, 'mediaKeys', { value: null, configurable: true });
    document.body.appendChild(video);

    await installContentScript();
    sendRuntimeMessageToContent({ type: 'HUD_SET_ACTIVE', active: true });

    await vi.waitFor(() => {
      expect(vodCalls).toBeGreaterThanOrEqual(2);
      expect(translateCalls).toHaveLength(1);
    });
    pendingTranslations.shift()?.resolve({ ok: true, translations: ['VI:VOD one'] });
    await vi.waitFor(() => {
      expect(translateCalls).toHaveLength(2);
    });
    expect(translateCalls.map((items) => items.join(','))).toEqual(['VOD one', 'VOD two']);

    const vodTranslations = pendingTranslations.splice(0, 1);
    for (const entry of vodTranslations) {
      entry.resolve({ ok: true, translations: entry.items.map((s) => `VI:${s}`) });
    }
    await vi.waitFor(() => {
      expect(getHudElements().stableSpan?.textContent).toBe('VI:VOD one');
    });

    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        data: {
          source: 'subpulse-page-hook',
          type: 'SUBTITLE_PAYLOAD',
          url: 'https://cdn.example/subs/live.vtt',
          contentType: 'text/vtt',
          body: multiCueVtt,
        },
      }),
    );

    await vi.waitFor(() => {
      expect(translateCalls).toHaveLength(3);
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(translateCalls).toHaveLength(3);
    expect(translateCalls[2]).toEqual([
      'Live cue 0',
      'Live cue 1',
      'Live cue 2',
      'Live cue 3',
      'Live cue 4',
      'Live cue 5',
      'Live cue 6',
      'Live cue 7',
    ]);

    const liveTranslations = pendingTranslations.splice(0);
    for (const entry of liveTranslations) {
      entry.resolve({ ok: true, translations: entry.items.map((s) => `VI:${s}`) });
    }
    await vi.waitFor(() => {
      expect(getHudElements().toastEl?.textContent ?? '').not.toContain('Lỗi');
    });
  });

  it('sends TRANSLATE_CANCEL with matching requestId when lookahead-scheduler aborts pre-seek batch', async () => {
    const sentMessages: Array<Record<string, unknown>> = [];
    const pendingTranslates: Array<{ requestId?: string; resolve: (v: unknown) => void }> = [];
    sendMessageHandler = async (msg: unknown) => {
      if (!isRecord(msg) || typeof msg.type !== 'string') {
        return null;
      }
      sentMessages.push(msg);
      if (msg.type === 'GET_SETTINGS_SNAPSHOT') {
        return {
          settings: createPublicSettings({
            enabled: true,
            mode: 'subtitles',
            lookaheadSeconds: 30,
            contextWindowSize: 2,
          }),
          configuredAudioKey: true,
        };
      }
      if (msg.type === 'TRANSLATE_BATCH') {
        return new Promise((resolve) => {
          pendingTranslates.push({
            requestId: typeof msg.requestId === 'string' ? msg.requestId : undefined,
            resolve,
          });
        });
      }
      return { ok: true };
    };

    const video = document.createElement('video');
    Object.defineProperty(video, 'duration', { value: 120, configurable: true });
    Object.defineProperty(video, 'currentTime', {
      value: 0,
      writable: true,
      configurable: true,
    });
    document.body.appendChild(video);

    await installContentScript();
    sendRuntimeMessageToContent({ type: 'HUD_SET_ACTIVE', active: true });

    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        data: {
          source: 'subpulse-page-hook',
          type: 'SUBTITLE_PAYLOAD',
          url: 'https://cdn.example/subs/seek-abort.vtt',
          contentType: 'text/vtt',
          body: 'WEBVTT\n\n00:00:00.000 --> 00:00:04.000\nFirst line\n\n00:01:00.000 --> 00:01:04.000\nAfter seek line\n',
        },
      }),
    );

    await vi.waitFor(() => {
      expect(pendingTranslates).toHaveLength(1);
    });
    const abortedReqId = pendingTranslates[0]?.requestId;
    expect(typeof abortedReqId).toBe('string');

    video.currentTime = 60;
    video.dispatchEvent(new Event('seeked'));

    await vi.waitFor(() => {
      expect(
        sentMessages.some(
          (m) => m.type === 'TRANSLATE_CANCEL' && m.requestId === abortedReqId,
        ),
      ).toBe(true);
    });
    for (const entry of pendingTranslates) {
      entry.resolve({ ok: true, translations: ['VI:ok'] });
    }
  });
});
