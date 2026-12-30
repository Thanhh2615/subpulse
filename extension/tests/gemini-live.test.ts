import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearGeminiThinkingCache, getGeminiThinkingConfig } from '../src/providers/gemini-thinking';
import { createGeminiLiveAdapter } from '../src/providers/gemini-live';
import type { ProviderEvent, WebSocketLike } from '../src/providers/types';

function createFakeWs(): {
  ws: WebSocketLike;
  sent: Array<string | ArrayBufferLike | ArrayBufferView>;
  emitOpen: () => void;
  emitMessage: (data: string) => void;
  emitClose: (code: number, reason?: string) => void;
  emitError: () => void;
} {
  const sent: Array<string | ArrayBufferLike | ArrayBufferView> = [];
  const ws: WebSocketLike = {
    readyState: 1,
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send(data) {
      sent.push(data);
    },
    close(code = 1000, reason = 'closed') {
      ws.onclose?.({ code, reason });
    },
  };
  return {
    ws,
    sent,
    emitOpen: () => ws.onopen?.({}),
    emitMessage: (data: string) => ws.onmessage?.({ data }),
    emitClose: (code: number, reason = '') => ws.onclose?.({ code, reason }),
    emitError: () => ws.onerror?.({}),
  };
}

type FakeWs = ReturnType<typeof createFakeWs>;
type LiveScriptStep = readonly [code: number, reason: string] | 'ready';

const TEXT_MODALITY_REJECTION_1007 = [
  1007,
  'The requested combination of response modalities (TEXT) is not supported by the model.',
] as const;

interface LiveSetupPayload {
  readonly setup: {
    readonly model?: string;
    readonly generationConfig: {
      readonly responseModalities: string[];
      readonly maxOutputTokens?: number;
      readonly thinkingConfig?: {
        readonly thinkingBudget?: number;
        readonly thinkingLevel?: string;
      };
    };
    readonly outputAudioTranscription?: unknown;
    readonly realtimeInputConfig?: unknown;
    readonly contextWindowCompression?: unknown;
    readonly sessionResumption?: unknown;
    readonly inputAudioTranscription?: unknown;
  };
}

function getLiveSetupAt(sockets: readonly FakeWs[], index: number): LiveSetupPayload['setup'] {
  const fake = sockets[index];
  if (!fake) {
    throw new Error(`Expected scripted Live socket at index ${index}`);
  }
  return (JSON.parse(String(fake.sent[0])) as LiveSetupPayload).setup;
}

function createScriptedLiveAdapter(options: {
  readonly model: string;
  readonly script: readonly LiveScriptStep[];
}) {
  const sockets = options.script.map(() => createFakeWs());
  const events: ProviderEvent[] = [];
  let callCount = 0;

  const adapter = createGeminiLiveAdapter({
    apiKey: 'gm-live-key',
    model: options.model,
    sourceLang: 'en',
    targetLang: 'vi',
    wsFactory: () => {
      const index = callCount;
      callCount += 1;
      const fake = sockets[index];
      if (!fake) {
        throw new Error(`Unexpected Live socket attempt ${callCount}`);
      }
      queueMicrotask(() => {
        fake.emitOpen();
        const step = options.script[index];
        if (step === 'ready' || step === undefined) {
          fake.emitMessage(JSON.stringify({ setupComplete: {} }));
        } else {
          fake.emitClose(step[0], step[1]);
        }
      });
      return fake.ws;
    },
  });

  return {
    adapter,
    sockets,
    events,
    getCallCount: () => callCount,
  };
}

describe('createGeminiLiveAdapter', () => {
  beforeEach(() => {
    clearGeminiThinkingCache();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('connects to v1beta, gates on setupComplete, uses AUDIO+outputAudioTranscription for native-audio models, and ignores thought parts', async () => {
    const fake = createFakeWs();
    let capturedUrl = '';
    let now = 10000;
    const events: ProviderEvent[] = [];

    const adapter = createGeminiLiveAdapter({
      apiKey: 'gm-live-key',
      model: 'gemini-2.5-flash-native-audio-preview-12-2025',
      sourceLang: 'en',
      targetLang: 'vi',
      translationContext: {
        promptPreset: 'tech',
        customSystemPrompt: 'Giữ nguyên tên thư viện.',
        glossaryText: 'KV Cache = KV Cache',
        autoPageContext: true,
        contextWindowSize: 4,
        pageContext: { title: 'LLM Systems Lecture' },
      },
      nowMs: () => now,
      wsFactory: (url) => {
        capturedUrl = url;
        queueMicrotask(() => {
          fake.emitOpen();
          // Pre-setup PCM must not be flushed before setupComplete
          adapter.pushPcmFrame?.(new Int16Array(1280).fill(100), 9900);
          queueMicrotask(() => {
            fake.emitMessage(JSON.stringify({ setupComplete: {} }));
          });
        });
        return fake.ws;
      },
    });

    await adapter.connect({ onEvent: (e) => events.push(e) });

    expect(capturedUrl).toContain(
      'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=gm-live-key',
    );
    expect(capturedUrl).not.toContain('v1alpha');

    // Setup message sent first, plus buffered pre-setup PCM flushed right after setupComplete
    expect(fake.sent.length).toBe(2);
    const setupMsg = JSON.parse(String(fake.sent[0])) as {
      setup: {
        model: string;
        generationConfig: {
          responseModalities: string[];
          maxOutputTokens?: number;
          thinkingConfig?: { thinkingBudget?: number };
        };
        outputAudioTranscription?: Record<string, unknown>;
        systemInstruction?: { parts?: Array<{ text?: string }> };
      };
    };
    expect(setupMsg.setup.model).toBe(
      'models/gemini-2.5-flash-native-audio-preview-12-2025',
    );
    expect(setupMsg.setup.generationConfig.responseModalities).toEqual(['AUDIO']);
    expect(setupMsg.setup.generationConfig.maxOutputTokens).toBe(256);
    expect(setupMsg.setup.generationConfig.thinkingConfig).toEqual({
      thinkingBudget: 0,
    });
    expect(setupMsg.setup.outputAudioTranscription).toEqual({});
    const liveSysText = setupMsg.setup.systemInstruction?.parts?.[0]?.text ?? '';
    expect(liveSysText).toContain('Giữ nguyên tên thư viện.');
    expect(liveSysText).toContain('KV Cache => KV Cache');
    expect(liveSysText).toContain('LLM Systems Lecture');

    // Feed four 20ms frames (= two 40ms batches = 2 realtimeInput packets)
    for (let i = 0; i < 4; i += 1) {
      adapter.pushPcmFrame?.(new Int16Array(320).fill(500), 10000 + i * 20);
    }

    expect(fake.sent.length).toBe(4);
    const audioMsg = JSON.parse(String(fake.sent[2])) as {
      realtimeInput: { audio?: { mimeType: string; data: string } };
    };
    expect(audioMsg.realtimeInput.audio?.mimeType).toBe('audio/pcm;rate=16000');
    expect(audioMsg.realtimeInput.audio?.data).toBeTruthy();

    // Thought part must be ignored when outputTranscription or modelTurn arrives
    now = 10450;
    fake.emitMessage(
      JSON.stringify({
        serverContent: {
          modelTurn: { parts: [{ text: 'Thinking about audio...', thought: true }] },
        },
      }),
    );
    fake.emitMessage(
      JSON.stringify({
        serverContent: { outputTranscription: { text: 'Xin chào ' } },
      }),
    );
    fake.emitMessage(
      JSON.stringify({
        serverContent: {
          outputTranscription: { text: 'các bạn' },
          turnComplete: true,
        },
      }),
    );

    const subs = events.filter((e) => e.kind === 'interim' || e.kind === 'final');
    expect(subs).toHaveLength(2);
    expect(subs[0]).toMatchObject({
      kind: 'interim',
      translatedText: 'Xin chào ',
      telemetryMode: 'LIVE',
    });
    expect(subs[1]).toMatchObject({
      kind: 'final',
      translatedText: 'Xin chào các bạn',
      latencyMs: 410,
      telemetryMode: 'LIVE',
    });

    adapter.close();
  });

  it('uses TEXT modality for text-only live models and ignores thought parts', async () => {
    const fake = createFakeWs();
    const events: ProviderEvent[] = [];

    const adapter = createGeminiLiveAdapter({
      apiKey: 'gm-live-key',
      model: 'gemini-live-2.5-flash-preview',
      sourceLang: 'en',
      targetLang: 'vi',
      wsFactory: () => {
        queueMicrotask(() => {
          fake.emitOpen();
          fake.emitMessage(JSON.stringify({ setupComplete: {} }));
        });
        return fake.ws;
      },
    });

    await adapter.connect({ onEvent: (e) => events.push(e) });

    const setupMsg = JSON.parse(String(fake.sent[0])) as {
      setup: { generationConfig: { responseModalities: string[] }; outputAudioTranscription?: unknown };
    };
    expect(setupMsg.setup.generationConfig.responseModalities).toEqual(['TEXT']);
    expect(setupMsg.setup.outputAudioTranscription).toBeUndefined();

    fake.emitMessage(
      JSON.stringify({
        serverContent: {
          modelTurn: {
            parts: [
              { text: 'internal reasoning', thought: true },
              { text: 'Bắt đầu ngay.' },
            ],
          },
          turnComplete: true,
        },
      }),
    );

    const finals = events.filter((e) => e.kind === 'final');
    expect(finals).toHaveLength(1);
    expect(finals[0]).toMatchObject({ translatedText: 'Bắt đầu ngay.' });
    adapter.close();
  });

  it('auto-discovers active bidiGenerateContent model via v1beta REST when close 1008 reports retired/unsupported model', async () => {
    const socket1 = createFakeWs();
    const socket2 = createFakeWs();
    let callCount = 0;
    const events: ProviderEvent[] = [];
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          models: [
            {
              name: 'models/gemini-2.5-flash-native-audio-preview-12-2025',
              displayName: 'Gemini 2.5 Flash Native Audio',
              supportedGenerationMethods: ['bidiGenerateContent'],
            },
          ],
        }),
        { status: 200 },
      ),
    );

    const adapter = createGeminiLiveAdapter({
      apiKey: 'gm-live-key',
      model: 'gemini-2.0-flash-live-001',
      sourceLang: 'en',
      targetLang: 'vi',
      fetchImpl: fetchMock,
      wsFactory: () => {
        callCount += 1;
        if (callCount === 1) {
          queueMicrotask(() => {
            socket1.emitOpen();
            socket1.emitClose(1008, 'models/gemini-2.0-flash-live-001 is not found for API version v1beta');
          });
          return socket1.ws;
        }
        queueMicrotask(() => {
          socket2.emitOpen();
          socket2.emitMessage(JSON.stringify({ setupComplete: {} }));
        });
        return socket2.ws;
      },
    });

    await adapter.connect({ onEvent: (e) => events.push(e) });

    expect(callCount).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const secondSetup = JSON.parse(String(socket2.sent[0])) as {
      setup: { model: string; generationConfig: { responseModalities: string[] } };
    };
    expect(secondSetup.setup.model).toBe(
      'models/gemini-2.5-flash-native-audio-preview-12-2025',
    );
    expect(secondSetup.setup.generationConfig.responseModalities).toEqual(['AUDIO']);
    expect(events.some((e) => e.kind === 'error')).toBe(false);
    expect(events.some((e) => e.kind === 'status' && e.telemetryMode === 'LIVE')).toBe(true);
    adapter.close();
  });

  it('retries once with AUDIO + outputAudioTranscription when TEXT modality is rejected with 1008', async () => {
    const socket1 = createFakeWs();
    const socket2 = createFakeWs();
    let callCount = 0;
    const events: ProviderEvent[] = [];

    const adapter = createGeminiLiveAdapter({
      apiKey: 'gm-live-key',
      model: 'gemini-live-custom-preview',
      sourceLang: 'en',
      targetLang: 'vi',
      wsFactory: () => {
        callCount += 1;
        if (callCount === 1) {
          queueMicrotask(() => {
            socket1.emitOpen();
            socket1.emitClose(1008, 'Cannot extract voices from a non-audio response modality');
          });
          return socket1.ws;
        }
        queueMicrotask(() => {
          socket2.emitOpen();
          socket2.emitMessage(JSON.stringify({ setupComplete: {} }));
        });
        return socket2.ws;
      },
    });

    await adapter.connect({ onEvent: (e) => events.push(e) });

    expect(callCount).toBe(2);
    const setup1 = JSON.parse(String(socket1.sent[0])) as {
      setup: { generationConfig: { responseModalities: string[] } };
    };
    const setup2 = JSON.parse(String(socket2.sent[0])) as {
      setup: { generationConfig: { responseModalities: string[] }; outputAudioTranscription?: unknown };
    };
    expect(setup1.setup.generationConfig.responseModalities).toEqual(['TEXT']);
    expect(setup2.setup.generationConfig.responseModalities).toEqual(['AUDIO']);
    expect(setup2.setup.outputAudioTranscription).toEqual({});
    expect(events.some((e) => e.kind === 'error')).toBe(false);
    adapter.close();
  });

  it('retries with AUDIO on 1007 modality rejection without dropping advanced setup fields', async () => {
    const { adapter, sockets, events, getCallCount } = createScriptedLiveAdapter({
      model: 'gemini-3.1-flash-live-preview',
      script: [TEXT_MODALITY_REJECTION_1007, 'ready'],
    });

    await adapter.connect({ onEvent: (e) => events.push(e) });

    expect(getCallCount()).toBe(2);
    const setup2 = getLiveSetupAt(sockets, 1);
    expect(setup2.generationConfig.responseModalities).toEqual(['AUDIO']);
    expect(setup2.generationConfig.thinkingConfig).toEqual({ thinkingBudget: 0 });
    expect(setup2.outputAudioTranscription).toEqual({});
    expect(setup2.realtimeInputConfig).toBeDefined();
    expect(setup2.contextWindowCompression).toBeDefined();
    expect(setup2.sessionResumption).toBeDefined();
    expect(setup2.inputAudioTranscription).toEqual({});
    expect(events.some((e) => e.kind === 'error')).toBe(false);
    expect(events.some((e) => e.kind === 'status' && e.telemetryMode === 'LIVE')).toBe(true);
    adapter.close();
  });

  it('falls through thinkingLevel minimal and low before dropping thinkingConfig after generic level rejections, preserving AUDIO and advanced setup', async () => {
    const { adapter, sockets, events, getCallCount } = createScriptedLiveAdapter({
      model: 'gemini-3.8-live',
      script: [
        TEXT_MODALITY_REJECTION_1007,
        [1007, 'Thinking budget is not supported for this model. Use thinking level instead.'],
        [1007, 'Thinking level is not supported for this model.'],
        [1007, 'Thinking level LOW is not supported for this model.'],
        'ready',
      ],
    });

    await adapter.connect({ onEvent: (e) => events.push(e) });

    expect(getCallCount()).toBe(5);
    const setupAt = (index: number) => getLiveSetupAt(sockets, index);
    expect(setupAt(1).generationConfig.responseModalities).toEqual(['AUDIO']);
    expect(setupAt(1).generationConfig.thinkingConfig).toEqual({ thinkingBudget: 0 });
    expect(setupAt(2).generationConfig.responseModalities).toEqual(['AUDIO']);
    expect(setupAt(2).generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'minimal' });
    expect(setupAt(3).generationConfig.responseModalities).toEqual(['AUDIO']);
    expect(setupAt(3).generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'low' });
    expect(setupAt(4).generationConfig.responseModalities).toEqual(['AUDIO']);
    expect(setupAt(4).generationConfig.thinkingConfig).toBeUndefined();
    expect(setupAt(4).outputAudioTranscription).toEqual({});
    expect(setupAt(4).realtimeInputConfig).toBeDefined();
    expect(events.some((e) => e.kind === 'error')).toBe(false);
    expect(events.some((e) => e.kind === 'status' && e.telemetryMode === 'LIVE')).toBe(true);
    adapter.close();
  });

  it('falls back to thinkingLevel low for gemini-3.8-live-extended-thinking after minimal is rejected', async () => {
    const { adapter, sockets, events, getCallCount } = createScriptedLiveAdapter({
      model: 'gemini-3.8-live-extended-thinking',
      script: [
        TEXT_MODALITY_REJECTION_1007,
        [1007, 'Thinking level must be specified for this model.'],
        [
          1007,
          'Thinking level MINIMAL is not supported for this model. Please retry with other thinking level.',
        ],
        'ready',
      ],
    });

    await adapter.connect({ onEvent: (e) => events.push(e) });

    expect(getCallCount()).toBe(4);
    const setupAt = (index: number) => getLiveSetupAt(sockets, index);
    expect(setupAt(1).generationConfig.thinkingConfig).toEqual({ thinkingBudget: 0 });
    expect(setupAt(2).generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'minimal' });
    expect(setupAt(3).generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'low' });
    expect(setupAt(3).generationConfig.responseModalities).toEqual(['AUDIO']);
    expect(setupAt(3).outputAudioTranscription).toEqual({});
    expect(setupAt(3).realtimeInputConfig).toBeDefined();
    expect(events.some((e) => e.kind === 'error')).toBe(false);
    expect(events.some((e) => e.kind === 'status' && e.telemetryMode === 'LIVE')).toBe(true);
    adapter.close();
  });

  it('omits thinkingConfig after low thinking level is rejected', async () => {
    const { adapter, sockets, events, getCallCount } = createScriptedLiveAdapter({
      model: 'gemini-3.8-live-extended-thinking',
      script: [
        TEXT_MODALITY_REJECTION_1007,
        [1007, 'Thinking level must be specified for this model.'],
        [
          1007,
          'Thinking level MINIMAL is not supported for this model. Please retry with other thinking level.',
        ],
        [1007, 'Thinking level LOW is not supported for this model.'],
        'ready',
      ],
    });

    await adapter.connect({ onEvent: (e) => events.push(e) });

    expect(getCallCount()).toBe(5);
    const setups = sockets.map((_, index) => getLiveSetupAt(sockets, index));
    expect(setups.map((setup) => setup.generationConfig.thinkingConfig)).toEqual([
      { thinkingBudget: 0 },
      { thinkingBudget: 0 },
      { thinkingLevel: 'minimal' },
      { thinkingLevel: 'low' },
      undefined,
    ]);
    expect(setups[4]?.generationConfig.responseModalities).toEqual(['AUDIO']);
    expect(setups[4]?.generationConfig.thinkingConfig).toBeUndefined();
    expect(setups[4]?.outputAudioTranscription).toEqual({});
    expect(setups[4]?.realtimeInputConfig).toBeDefined();
    expect(events.some((e) => e.kind === 'error')).toBe(false);
    expect(events.some((e) => e.kind === 'status' && e.telemetryMode === 'LIVE')).toBe(true);
    adapter.close();
  });

  it('probes one fallback config on ambiguous 1007 and commits it after setupComplete', async () => {
    const { adapter, sockets, events, getCallCount } = createScriptedLiveAdapter({
      model: 'gemini-3.1-flash-live-preview',
      script: [[1007, 'Request contains an invalid argument.'], 'ready'],
    });

    await adapter.connect({ onEvent: (e) => events.push(e) });

    expect(getCallCount()).toBe(2);
    expect(getLiveSetupAt(sockets, 0).generationConfig.thinkingConfig).toEqual({
      thinkingBudget: 0,
    });
    const setup2 = getLiveSetupAt(sockets, 1);
    expect(setup2.generationConfig.thinkingConfig).toEqual({ thinkingBudget: 1 });
    expect(setup2.realtimeInputConfig).toBeDefined();
    expect(getGeminiThinkingConfig('gemini-3.1-flash-live-preview')).toEqual({
      thinkingBudget: 1,
    });
    expect(events.some((e) => e.kind === 'error')).toBe(false);
    adapter.close();
  });

  it('stops ambiguous probing after one failure and falls back to base setup without poisoning cache', async () => {
    const { adapter, sockets, events, getCallCount } = createScriptedLiveAdapter({
      model: 'gemini-3.1-flash-live-preview',
      script: [
        [1007, 'Request contains an invalid argument.'],
        [1007, 'Request contains an invalid argument.'],
        'ready',
      ],
    });

    await adapter.connect({ onEvent: (e) => events.push(e) });

    expect(getCallCount()).toBe(3);
    expect(getLiveSetupAt(sockets, 0).generationConfig.thinkingConfig).toEqual({
      thinkingBudget: 0,
    });
    const setup2 = getLiveSetupAt(sockets, 1);
    expect(setup2.generationConfig.thinkingConfig).toEqual({ thinkingBudget: 1 });
    expect(setup2.realtimeInputConfig).toBeDefined();
    const setup3 = getLiveSetupAt(sockets, 2);
    expect(setup3.generationConfig.thinkingConfig).toBeUndefined();
    expect(setup3.generationConfig.maxOutputTokens).toBeUndefined();
    expect(setup3.realtimeInputConfig).toBeUndefined();
    expect(getGeminiThinkingConfig('gemini-3.1-flash-live-preview')).toEqual({
      thinkingBudget: 0,
    });
    expect(events.some((e) => e.kind === 'error')).toBe(false);
    adapter.close();
  });

  it('does not treat a non-thinking 1007 budget error as a thinking rejection', async () => {
    const { adapter, sockets, events, getCallCount } = createScriptedLiveAdapter({
      model: 'gemini-3.1-flash-live-preview',
      script: [[1007, 'The request exceeded its token budget.'], 'ready'],
    });

    await adapter.connect({ onEvent: (e) => events.push(e) });

    expect(getCallCount()).toBe(2);
    const setup2 = getLiveSetupAt(sockets, 1);
    expect(setup2.generationConfig.thinkingConfig).toBeUndefined();
    expect(setup2.generationConfig.maxOutputTokens).toBeUndefined();
    expect(setup2.realtimeInputConfig).toBeUndefined();
    expect(getGeminiThinkingConfig('gemini-3.1-flash-live-preview')).toEqual({
      thinkingBudget: 0,
    });
    expect(events.some((e) => e.kind === 'error')).toBe(false);
    adapter.close();
  });

  it('surfaces real close 1008 reason as CONNECTION_ERROR instead of fake auth error, and classifies real auth rejections as AUTH_REQUIRED', async () => {
    const nonAuthSocket = createFakeWs();
    const nonAuthEvents: ProviderEvent[] = [];
    const fetchNoAlt = vi.fn(async () => new Response(JSON.stringify({ models: [] }), { status: 200 }));

    const nonAuthAdapter = createGeminiLiveAdapter({
      apiKey: 'gm-live-key',
      model: 'gemini-custom-broken',
      sourceLang: 'en',
      targetLang: 'vi',
      fetchImpl: fetchNoAlt,
      wsFactory: () => {
        queueMicrotask(() => {
          nonAuthSocket.emitOpen();
          nonAuthSocket.emitClose(1008, 'Operation is not implemented, or supported, or enabled.');
        });
        return nonAuthSocket.ws;
      },
    });

    await nonAuthAdapter.connect({ onEvent: (e) => nonAuthEvents.push(e) });
    expect(nonAuthEvents).toContainEqual({
      kind: 'error',
      code: 'CONNECTION_ERROR',
      message: expect.stringContaining('Operation is not implemented, or supported, or enabled.'),
    });
    expect(JSON.stringify(nonAuthEvents)).not.toContain('Authentication rejected');

    const authSocket = createFakeWs();
    const authEvents: ProviderEvent[] = [];
    const authAdapter = createGeminiLiveAdapter({
      apiKey: 'bad-key',
      model: 'gemini-2.5-flash-native-audio-preview-12-2025',
      sourceLang: 'en',
      targetLang: 'vi',
      wsFactory: () => {
        queueMicrotask(() => {
          authSocket.emitOpen();
          authSocket.emitClose(1008, 'API key not valid. Please pass a valid API key.');
        });
        return authSocket.ws;
      },
    });

    await authAdapter.connect({ onEvent: (e) => authEvents.push(e) });
    expect(authEvents).toContainEqual({
      kind: 'error',
      code: 'AUTH_REQUIRED',
      message: expect.stringContaining('API key not valid'),
    });
  });

  it('fails cleanly with CONNECTION_ERROR on handshake setup timeout without hanging connect()', async () => {
    vi.useFakeTimers();
    const staleSocket = createFakeWs();
    const events: ProviderEvent[] = [];

    const adapter = createGeminiLiveAdapter({
      apiKey: 'gm-live-key',
      model: 'gemini-2.5-flash-native-audio-preview-12-2025',
      sourceLang: 'en',
      targetLang: 'vi',
      setupTimeoutMs: 500,
      wsFactory: () => {
        queueMicrotask(() => staleSocket.emitOpen());
        return staleSocket.ws;
      },
    });

    const connectPromise = adapter.connect({ onEvent: (e) => events.push(e) });
    await vi.advanceTimersByTimeAsync(1500);
    await connectPromise;

    expect(events).toContainEqual({
      kind: 'error',
      code: 'CONNECTION_ERROR',
      message: expect.stringContaining('timeout'),
    });
    adapter.close();
  });

  it('emits AUTH_REQUIRED cleanly when API key is missing', async () => {
    const events: ProviderEvent[] = [];
    const adapter = createGeminiLiveAdapter({
      apiKey: '',
      model: 'gemini-2.5-flash-native-audio-preview-12-2025',
      sourceLang: 'en',
      targetLang: 'vi',
    });

    await adapter.connect({ onEvent: (e) => events.push(e) });
    expect(events[0]).toMatchObject({ kind: 'error', code: 'AUTH_REQUIRED' });
  });

  it('locks common CJK non-space prefixes across multiple interim deltas and resets cleanly on turnComplete', async () => {
    const fake = createFakeWs();
    const events: ProviderEvent[] = [];

    const adapter = createGeminiLiveAdapter({
      apiKey: 'gm-live-key',
      model: 'gemini-live-2.5-flash-preview',
      sourceLang: 'en',
      targetLang: 'ja',
      wsFactory: () => {
        queueMicrotask(() => {
          fake.emitOpen();
          fake.emitMessage(JSON.stringify({ setupComplete: {} }));
        });
        return fake.ws;
      },
    });

    await adapter.connect({ onEvent: (e) => events.push(e) });

    fake.emitMessage(
      JSON.stringify({
        serverContent: { modelTurn: { parts: [{ text: '今日は' }] } },
      }),
    );
    fake.emitMessage(
      JSON.stringify({
        serverContent: { modelTurn: { parts: [{ text: '天気が' }] } },
      }),
    );
    fake.emitMessage(
      JSON.stringify({
        serverContent: { modelTurn: { parts: [{ text: 'いいですね' }] } },
      }),
    );
    fake.emitMessage(
      JSON.stringify({
        serverContent: {
          modelTurn: { parts: [{ text: '。' }] },
          turnComplete: true,
        },
      }),
    );

    // Second turn must start with a clean stabilizer state
    fake.emitMessage(
      JSON.stringify({
        serverContent: { modelTurn: { parts: [{ text: '明日も' }] } },
      }),
    );
    fake.emitMessage(
      JSON.stringify({
        serverContent: { modelTurn: { parts: [{ text: '晴れます' }] } },
      }),
    );

    const subs = events.filter(
      (e): e is Extract<ProviderEvent, { readonly kind: 'interim' | 'final' }> =>
        e.kind === 'interim' || e.kind === 'final',
    );
    expect(subs).toHaveLength(6);

    expect(subs[0]).toMatchObject({
      kind: 'interim',
      translatedText: '今日は',
      stableText: '',
      unstableText: '今日は',
    });
    expect(subs[1]).toMatchObject({
      kind: 'interim',
      translatedText: '今日は天気が',
      stableText: '今日は',
      unstableText: '天気が',
    });
    expect(subs[2]).toMatchObject({
      kind: 'interim',
      translatedText: '今日は天気がいいですね',
      stableText: '今日は天気が',
      unstableText: 'いいですね',
    });
    expect(subs[3]).toMatchObject({
      kind: 'final',
      translatedText: '今日は天気がいいですね。',
      stableText: '今日は天気がいいですね。',
      unstableText: '',
    });
    expect(subs[4]).toMatchObject({
      kind: 'interim',
      translatedText: '明日も',
      stableText: '',
      unstableText: '明日も',
    });
    expect(subs[5]).toMatchObject({
      kind: 'interim',
      translatedText: '明日も晴れます',
      stableText: '明日も',
      unstableText: '晴れます',
    });

    adapter.close();
  });

  it('sends NO_INTERRUPTION, server VAD (clamped silenceDurationMs), slidingWindow compression, sessionResumption, and inputAudioTranscription in setup', async () => {
    const fakeDefault = createFakeWs();
    const adapterDefault = createGeminiLiveAdapter({
      apiKey: 'gm-live-key',
      model: 'gemini-2.5-flash-native-audio-preview-12-2025',
      sourceLang: 'en',
      targetLang: 'vi',
      wsFactory: () => {
        queueMicrotask(() => {
          fakeDefault.emitOpen();
          fakeDefault.emitMessage(JSON.stringify({ setupComplete: {} }));
        });
        return fakeDefault.ws;
      },
    });
    await adapterDefault.connect({ onEvent: () => {} });

    const defaultSetup = JSON.parse(String(fakeDefault.sent[0])) as {
      setup: {
        realtimeInputConfig?: {
          activityHandling?: string;
          automaticActivityDetection?: Record<string, unknown>;
        };
        contextWindowCompression?: Record<string, unknown>;
        sessionResumption?: Record<string, unknown>;
        inputAudioTranscription?: Record<string, unknown>;
      };
    };
    expect(defaultSetup.setup.realtimeInputConfig).toEqual({
      activityHandling: 'NO_INTERRUPTION',
      automaticActivityDetection: {
        disabled: false,
        startOfSpeechSensitivity: 'START_SENSITIVITY_LOW',
        endOfSpeechSensitivity: 'END_SENSITIVITY_HIGH',
        prefixPaddingMs: 40,
        silenceDurationMs: 450,
      },
    });
    expect(defaultSetup.setup.contextWindowCompression).toEqual({ slidingWindow: {} });
    expect(defaultSetup.setup.sessionResumption).toEqual({});
    expect(defaultSetup.setup.inputAudioTranscription).toEqual({});
    adapterDefault.close();

    // Verify silenceDurationMs clamping [300, 1200]
    const fakeLow = createFakeWs();
    const adapterLow = createGeminiLiveAdapter({
      apiKey: 'gm-live-key',
      model: 'gemini-2.5-flash-native-audio-preview-12-2025',
      sourceLang: 'en',
      targetLang: 'vi',
      silenceDurationMs: 100,
      wsFactory: () => {
        queueMicrotask(() => {
          fakeLow.emitOpen();
          fakeLow.emitMessage(JSON.stringify({ setupComplete: {} }));
        });
        return fakeLow.ws;
      },
    });
    await adapterLow.connect({ onEvent: () => {} });
    const lowSetup = JSON.parse(String(fakeLow.sent[0])) as {
      setup: { realtimeInputConfig?: { automaticActivityDetection?: { silenceDurationMs?: number } } };
    };
    expect(lowSetup.setup.realtimeInputConfig?.automaticActivityDetection?.silenceDurationMs).toBe(300);
    adapterLow.close();

    const fakeHigh = createFakeWs();
    const adapterHigh = createGeminiLiveAdapter({
      apiKey: 'gm-live-key',
      model: 'gemini-2.5-flash-native-audio-preview-12-2025',
      sourceLang: 'en',
      targetLang: 'vi',
      silenceDurationMs: 2500,
      wsFactory: () => {
        queueMicrotask(() => {
          fakeHigh.emitOpen();
          fakeHigh.emitMessage(JSON.stringify({ setupComplete: {} }));
        });
        return fakeHigh.ws;
      },
    });
    await adapterHigh.connect({ onEvent: () => {} });
    const highSetup = JSON.parse(String(fakeHigh.sent[0])) as {
      setup: { realtimeInputConfig?: { automaticActivityDetection?: { silenceDurationMs?: number } } };
    };
    expect(highSetup.setup.realtimeInputConfig?.automaticActivityDetection?.silenceDurationMs).toBe(1200);
    adapterHigh.close();
  });

  it('downgrades cleanly once by dropping extended setup fields when handshake closes with 1007', async () => {
    const socket1 = createFakeWs();
    const socket2 = createFakeWs();
    let callCount = 0;
    const events: ProviderEvent[] = [];

    const adapter = createGeminiLiveAdapter({
      apiKey: 'gm-live-key',
      model: 'gemini-2.5-flash-native-audio-preview-12-2025',
      sourceLang: 'en',
      targetLang: 'vi',
      wsFactory: () => {
        callCount += 1;
        if (callCount === 1) {
          queueMicrotask(() => {
            socket1.emitOpen();
            socket1.emitClose(1007, 'Invalid JSON payload received. Unknown name "realtimeInputConfig"');
          });
          return socket1.ws;
        }
        queueMicrotask(() => {
          socket2.emitOpen();
          socket2.emitMessage(JSON.stringify({ setupComplete: {} }));
        });
        return socket2.ws;
      },
    });

    await adapter.connect({ onEvent: (e) => events.push(e) });

    expect(callCount).toBe(2);
    const setup2 = JSON.parse(String(socket2.sent[0])) as {
      setup: {
        realtimeInputConfig?: unknown;
        contextWindowCompression?: unknown;
        sessionResumption?: unknown;
        inputAudioTranscription?: unknown;
      };
    };
    expect(setup2.setup.realtimeInputConfig).toBeUndefined();
    expect(setup2.setup.contextWindowCompression).toBeUndefined();
    expect(setup2.setup.sessionResumption).toBeUndefined();
    expect(setup2.setup.inputAudioTranscription).toBeUndefined();
    expect(events.some((e) => e.kind === 'error')).toBe(false);
    expect(events.some((e) => e.kind === 'status' && e.telemetryMode === 'LIVE')).toBe(true);
    adapter.close();
  });

  it('captures bilingual inputAudioTranscription and isolates overlapping next-turn input under NO_INTERRUPTION', async () => {
    const fake = createFakeWs();
    const events: ProviderEvent[] = [];

    const adapter = createGeminiLiveAdapter({
      apiKey: 'gm-live-key',
      model: 'gemini-2.5-flash-native-audio-preview-12-2025',
      sourceLang: 'en',
      targetLang: 'vi',
      wsFactory: () => {
        queueMicrotask(() => {
          fake.emitOpen();
          fake.emitMessage(JSON.stringify({ setupComplete: {} }));
        });
        return fake.ws;
      },
    });

    await adapter.connect({ onEvent: (e) => events.push(e) });

    // Only inputTranscription arrives -> must NOT emit an empty translation event
    fake.emitMessage(JSON.stringify({ serverContent: { inputTranscription: { text: 'Hello ' } } }));
    fake.emitMessage(JSON.stringify({ serverContent: { inputTranscription: { text: 'world' } } }));
    expect(events.filter((e) => e.kind === 'interim' || e.kind === 'final')).toHaveLength(0);

    // Output starts for Turn 1 -> freezes activeInputText = 'Hello world'
    fake.emitMessage(JSON.stringify({ serverContent: { outputTranscription: { text: 'Xin chào ' } } }));
    // Next sentence spoken early before Turn 1 finishes -> queued for Turn 2
    fake.emitMessage(JSON.stringify({ serverContent: { inputTranscription: { text: 'Next sentence' } } }));
    fake.emitMessage(
      JSON.stringify({
        serverContent: {
          outputTranscription: { text: 'thế giới' },
          turnComplete: true,
        },
      }),
    );

    // Turn 2 finishes
    fake.emitMessage(
      JSON.stringify({
        serverContent: {
          outputTranscription: { text: 'Câu tiếp theo' },
          turnComplete: true,
        },
      }),
    );

    const subs = events.filter((e) => e.kind === 'interim' || e.kind === 'final');
    expect(subs).toHaveLength(3);
    expect(subs[0]).toMatchObject({
      kind: 'interim',
      originalText: 'Hello world',
      translatedText: 'Xin chào ',
    });
    expect(subs[1]).toMatchObject({
      kind: 'final',
      originalText: 'Hello world',
      translatedText: 'Xin chào thế giới',
    });
    expect(subs[2]).toMatchObject({
      kind: 'final',
      originalText: 'Next sentence',
      translatedText: 'Câu tiếp theo',
    });
    adapter.close();
  });

  it('commits cleanly and resets turn state on serverContent.interrupted so subsequent turns stay isolated', async () => {
    const fake = createFakeWs();
    const events: ProviderEvent[] = [];

    const adapter = createGeminiLiveAdapter({
      apiKey: 'gm-live-key',
      model: 'gemini-2.5-flash-native-audio-preview-12-2025',
      sourceLang: 'en',
      targetLang: 'vi',
      wsFactory: () => {
        queueMicrotask(() => {
          fake.emitOpen();
          fake.emitMessage(JSON.stringify({ setupComplete: {} }));
        });
        return fake.ws;
      },
    });

    await adapter.connect({ onEvent: (e) => events.push(e) });

    fake.emitMessage(JSON.stringify({ serverContent: { inputTranscription: { text: 'Cut line' } } }));
    fake.emitMessage(JSON.stringify({ serverContent: { outputTranscription: { text: 'Đoạn đang dở' } } }));
    fake.emitMessage(JSON.stringify({ serverContent: { interrupted: true } }));

    fake.emitMessage(JSON.stringify({ serverContent: { outputTranscription: { text: 'Câu mới' }, turnComplete: true } }));

    const finals = events.filter((e) => e.kind === 'final');
    expect(finals).toHaveLength(2);
    expect(finals[0]).toMatchObject({
      originalText: 'Cut line',
      translatedText: 'Đoạn đang dở',
    });
    expect(finals[1]).toMatchObject({
      originalText: '',
      translatedText: 'Câu mới',
    });
    adapter.close();
  });

  it('tracks resumable session handles, proactively reconnects on goAway without errors, and cancels on close()', async () => {
    vi.useFakeTimers();
    const socket1 = createFakeWs();
    const socket2 = createFakeWs();
    let callCount = 0;
    const closeSpy1 = vi.spyOn(socket1.ws, 'close');
    const events: ProviderEvent[] = [];

    const adapter = createGeminiLiveAdapter({
      apiKey: 'gm-live-key',
      model: 'gemini-2.5-flash-native-audio-preview-12-2025',
      sourceLang: 'en',
      targetLang: 'vi',
      goAwayReconnectDelayMs: 50,
      wsFactory: () => {
        callCount += 1;
        const target = callCount === 1 ? socket1 : socket2;
        queueMicrotask(() => {
          target.emitOpen();
          target.emitMessage(JSON.stringify({ setupComplete: {} }));
        });
        return target.ws;
      },
    });

    const p1 = adapter.connect({ onEvent: (e) => events.push(e) });
    await vi.advanceTimersByTimeAsync(10);
    await p1;

    // Resumable token saved; non-resumable empty update ignored
    socket1.emitMessage(
      JSON.stringify({ sessionResumptionUpdate: { newHandle: 'tok-abc-123', resumable: true } }),
    );
    socket1.emitMessage(
      JSON.stringify({ sessionResumptionUpdate: { newHandle: '', resumable: false } }),
    );
    socket1.emitMessage(JSON.stringify({ goAway: { timeLeft: '55s' } }));

    await vi.advanceTimersByTimeAsync(100);

    expect(callCount).toBe(2);
    expect(closeSpy1).toHaveBeenCalledWith(1000, expect.any(String));
    const setup2 = JSON.parse(String(socket2.sent[0])) as {
      setup: { sessionResumption?: { handle?: string } };
    };
    expect(setup2.setup.sessionResumption).toEqual({ handle: 'tok-abc-123' });
    expect(events.some((e) => e.kind === 'error')).toBe(false);

    // Calling close() before a pending goAway timer fires must cancel reconnect
    socket2.emitMessage(JSON.stringify({ goAway: { timeLeft: '55s' } }));
    adapter.close();
    await vi.advanceTimersByTimeAsync(200);
    expect(callCount).toBe(2);
  });

  it('anchors latencyMs to the voiced-to-silence transition rather than trailing silent audio packets', async () => {
    const fake = createFakeWs();
    let now = 10000;
    const events: ProviderEvent[] = [];

    const adapter = createGeminiLiveAdapter({
      apiKey: 'gm-live-key',
      model: 'gemini-2.5-flash-native-audio-preview-12-2025',
      sourceLang: 'en',
      targetLang: 'vi',
      nowMs: () => now,
      wsFactory: () => {
        queueMicrotask(() => {
          fake.emitOpen();
          fake.emitMessage(JSON.stringify({ setupComplete: {} }));
        });
        return fake.ws;
      },
    });

    await adapter.connect({ onEvent: (e) => events.push(e) });

    // 4 voiced frames (= 80ms batch, RMS ~0.061)
    for (let i = 0; i < 4; i += 1) {
      adapter.pushPcmFrame?.(new Int16Array(320).fill(2000), 10000 + i * 20);
    }
    // 4 silent frames (= 80ms batch, RMS ~0.0006 -> pause anchor = 10080)
    for (let i = 0; i < 4; i += 1) {
      adapter.pushPcmFrame?.(new Int16Array(320).fill(20), 10080 + i * 20);
    }
    // 4 more silent frames (= 80ms batch at 10160 -> must NOT move anchor away from 10080)
    for (let i = 0; i < 4; i += 1) {
      adapter.pushPcmFrame?.(new Int16Array(320).fill(20), 10160 + i * 20);
    }

    now = 10600;
    fake.emitMessage(
      JSON.stringify({
        serverContent: {
          outputTranscription: { text: 'Xong rồi' },
          turnComplete: true,
        },
      }),
    );

    const finals = events.filter((e) => e.kind === 'final');
    expect(finals).toHaveLength(1);
    expect(finals[0]).toMatchObject({
      translatedText: 'Xong rồi',
      latencyMs: 520,
    });
    adapter.close();
  });

  it('resets frozen inputTranscription and latency state across mid-turn goAway reconnect', async () => {
    vi.useFakeTimers();
    const socket1 = createFakeWs();
    const socket2 = createFakeWs();
    let callCount = 0;
    let now = 10000;
    const events: ProviderEvent[] = [];

    const adapter = createGeminiLiveAdapter({
      apiKey: 'gm-live-key',
      model: 'gemini-2.5-flash-native-audio-preview-12-2025',
      sourceLang: 'en',
      targetLang: 'vi',
      nowMs: () => now,
      goAwayReconnectDelayMs: 50,
      wsFactory: () => {
        callCount += 1;
        const target = callCount === 1 ? socket1 : socket2;
        queueMicrotask(() => {
          target.emitOpen();
          target.emitMessage(JSON.stringify({ setupComplete: {} }));
        });
        return target.ws;
      },
    });

    const p1 = adapter.connect({ onEvent: (e) => events.push(e) });
    await vi.advanceTimersByTimeAsync(10);
    await p1;

    // Socket 1: accumulate voiced->silent dip + start a turn WITHOUT turnComplete
    for (let i = 0; i < 4; i += 1) {
      adapter.pushPcmFrame?.(new Int16Array(320).fill(2000), 10000 + i * 20);
    }
    for (let i = 0; i < 4; i += 1) {
      adapter.pushPcmFrame?.(new Int16Array(320).fill(20), 10080 + i * 20);
    }
    socket1.emitMessage(JSON.stringify({ serverContent: { inputTranscription: { text: 'Stale sentence' } } }));
    socket1.emitMessage(JSON.stringify({ serverContent: { outputTranscription: { text: 'Mảnh dở' } } }));

    // Mid-turn goAway reconnect -> Socket 2 takes over cleanly
    socket1.emitMessage(JSON.stringify({ goAway: { timeLeft: '30s' } }));
    await vi.advanceTimersByTimeAsync(100);
    expect(callCount).toBe(2);

    // Late error on stale socket1 after reconnect must be ignored
    socket1.emitError();

    // Socket 2 processes a new turn cleanly without leaking Socket 1 activeInputText or latency anchor
    for (let i = 0; i < 4; i += 1) {
      adapter.pushPcmFrame?.(new Int16Array(320).fill(1500), 11200 + i * 20);
    }
    now = 11500;
    socket2.emitMessage(JSON.stringify({ serverContent: { inputTranscription: { text: 'Fresh line' } } }));
    socket2.emitMessage(
      JSON.stringify({
        serverContent: {
          outputTranscription: { text: 'Câu mới' },
          turnComplete: true,
        },
      }),
    );

    const finals = events.filter((e) => e.kind === 'final');
    expect(finals).toHaveLength(1);
    expect(finals[0]).toMatchObject({
      originalText: 'Fresh line',
      translatedText: 'Câu mới',
      latencyMs: 260,
    });
    expect(events.some((e) => e.kind === 'error')).toBe(false);
    adapter.close();
  });

  it('settles connect() immediately when close() cancels a stalled handshake or pending model discovery without spurious errors', async () => {
    // Part A: socket whose close() does not fire onclose synchronously must not hang connect()
    const hungSocket: WebSocketLike = {
      readyState: 0,
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
      send() {},
      close() {},
    };
    const eventsA: ProviderEvent[] = [];
    const adapterA = createGeminiLiveAdapter({
      apiKey: 'gm-live-key',
      model: 'gemini-2.5-flash-native-audio-preview-12-2025',
      sourceLang: 'en',
      targetLang: 'vi',
      setupTimeoutMs: 5000,
      wsFactory: () => hungSocket,
    });

    const connectA = adapterA.connect({ onEvent: (e) => eventsA.push(e) });
    adapterA.close();
    const settled = await Promise.race([
      connectA.then(() => 'settled'),
      new Promise<string>((r) => setTimeout(() => r('hung'), 50)),
    ]);
    expect(settled).toBe('settled');

    // Late callbacks on closed socket must be ignored completely
    hungSocket.onerror?.({});
    hungSocket.onclose?.({ code: 1006, reason: 'late close' });
    expect(eventsA).toEqual([]);

    // Part B: close() during pending discoverActiveLiveModel() must suppress post-close errors
    const socketB = createFakeWs();
    const resolveHolder: { fn?: (res: Response) => void } = {};
    const eventsB: ProviderEvent[] = [];
    const adapterB = createGeminiLiveAdapter({
      apiKey: 'gm-live-key',
      model: 'gemini-retired-model',
      sourceLang: 'en',
      targetLang: 'vi',
      fetchImpl: () =>
        new Promise<Response>((resolve) => {
          resolveHolder.fn = resolve;
        }),
      wsFactory: () => {
        queueMicrotask(() => {
          socketB.emitOpen();
          socketB.emitClose(1008, 'not found');
        });
        return socketB.ws;
      },
    });

    const connectB = adapterB.connect({ onEvent: (e) => eventsB.push(e) });
    await new Promise((r) => setTimeout(r, 10));
    adapterB.close();
    resolveHolder.fn?.(new Response(JSON.stringify({ models: [] }), { status: 200 }));
    await connectB;
    expect(eventsB.some((e) => e.kind === 'error')).toBe(false);
  });

  it('sends a single audioStreamEnd flush when continuous speech hits maxTurnDurationMs without spamming batches', async () => {
    const fake = createFakeWs();
    const adapter = createGeminiLiveAdapter({
      apiKey: 'gm-live-key',
      model: 'gemini-2.5-flash-native-audio-preview-12-2025',
      sourceLang: 'en',
      targetLang: 'vi',
      maxTurnDurationMs: 3200,
      wsFactory: () => {
        queueMicrotask(() => {
          fake.emitOpen();
          fake.emitMessage(JSON.stringify({ setupComplete: {} }));
        });
        return fake.ws;
      },
    });

    await adapter.connect({ onEvent: () => {} });

    const countAudioStreamEnd = () =>
      fake.sent.filter((raw) => {
        const parsed = JSON.parse(String(raw)) as {
          realtimeInput?: { audioStreamEnd?: boolean };
        };
        return parsed.realtimeInput?.audioStreamEnd === true;
      }).length;

    // 3120ms of continuous speech (156 frames * 20ms) -> below 3200ms threshold
    for (let i = 0; i < 156; i += 1) {
      adapter.pushPcmFrame?.(new Int16Array(320).fill(2500), 10000 + i * 20);
    }
    expect(countAudioStreamEnd()).toBe(0);

    // Next 80ms batch reaches 3200ms -> exactly one audioStreamEnd flush
    for (let i = 156; i < 160; i += 1) {
      adapter.pushPcmFrame?.(new Int16Array(320).fill(2500), 10000 + i * 20);
    }
    expect(countAudioStreamEnd()).toBe(1);

    // Next 400ms (up to 3600ms) must NOT spam extra flushes
    for (let i = 160; i < 180; i += 1) {
      adapter.pushPcmFrame?.(new Int16Array(320).fill(2500), 10000 + i * 20);
    }
    expect(countAudioStreamEnd()).toBe(1);

    // Pushing through another full 3200ms window triggers a second flush cleanly
    for (let i = 180; i < 320; i += 1) {
      adapter.pushPcmFrame?.(new Int16Array(320).fill(2500), 10000 + i * 20);
    }
    expect(countAudioStreamEnd()).toBe(2);
    adapter.close();
  });

  it('soft-flushes at an energy valley once speech reaches 78% of maxTurnDurationMs', async () => {
    const fake = createFakeWs();
    const adapter = createGeminiLiveAdapter({
      apiKey: 'gm-live-key',
      model: 'gemini-2.5-flash-native-audio-preview-12-2025',
      sourceLang: 'en',
      targetLang: 'vi',
      maxTurnDurationMs: 3000,
      wsFactory: () => {
        queueMicrotask(() => {
          fake.emitOpen();
          fake.emitMessage(JSON.stringify({ setupComplete: {} }));
        });
        return fake.ws;
      },
    });

    await adapter.connect({ onEvent: () => {} });

    const countAudioStreamEnd = () =>
      fake.sent.filter((raw) => {
        const parsed = JSON.parse(String(raw)) as {
          realtimeInput?: { audioStreamEnd?: boolean };
        };
        return parsed.realtimeInput?.audioStreamEnd === true;
      }).length;

    // 2400ms of loud speech (>= softFlushMs 2340ms, < hard cap 3000ms) without dip -> no flush yet
    for (let i = 0; i < 120; i += 1) {
      adapter.pushPcmFrame?.(new Int16Array(320).fill(4000), 20000 + i * 20);
    }
    expect(countAudioStreamEnd()).toBe(0);

    // One lower-energy valley batch (< 0.45 * recentPeakRms) triggers immediate soft flush at 2480ms
    for (let i = 120; i < 124; i += 1) {
      adapter.pushPcmFrame?.(new Int16Array(320).fill(800), 20000 + i * 20);
    }
    expect(countAudioStreamEnd()).toBe(1);
    adapter.close();
  });

  it('cancels watchdog when server VAD replies naturally and never flushes pure silence', async () => {
    const fake = createFakeWs();
    const adapter = createGeminiLiveAdapter({
      apiKey: 'gm-live-key',
      model: 'gemini-2.5-flash-native-audio-preview-12-2025',
      sourceLang: 'en',
      targetLang: 'vi',
      maxTurnDurationMs: 3000,
      wsFactory: () => {
        queueMicrotask(() => {
          fake.emitOpen();
          fake.emitMessage(JSON.stringify({ setupComplete: {} }));
        });
        return fake.ws;
      },
    });

    await adapter.connect({ onEvent: () => {} });

    // 1520ms of speech
    for (let i = 0; i < 76; i += 1) {
      adapter.pushPcmFrame?.(new Int16Array(320).fill(2500), 30000 + i * 20);
    }

    // Server VAD naturally responds and finishes turn
    fake.emitMessage(
      JSON.stringify({
        serverContent: {
          outputTranscription: { text: 'Bình thường' },
          turnComplete: true,
        },
      }),
    );

    // 4000ms of pure silence afterwards
    for (let i = 76; i < 276; i += 1) {
      adapter.pushPcmFrame?.(new Int16Array(320).fill(10), 30000 + i * 20);
    }

    const flushCount = fake.sent.filter((raw) => {
      const parsed = JSON.parse(String(raw)) as {
        realtimeInput?: { audioStreamEnd?: boolean };
      };
      return parsed.realtimeInput?.audioStreamEnd === true;
    }).length;
    expect(flushCount).toBe(0);
    adapter.close();
  });

  it('flushes once as a fallback after post-speech silence without repeating during extended silence', async () => {
    const fake = createFakeWs();
    const adapter = createGeminiLiveAdapter({
      apiKey: 'gm-live-key',
      model: 'gemini-2.5-flash-native-audio-preview-12-2025',
      sourceLang: 'en',
      targetLang: 'vi',
      silenceDurationMs: 450,
      maxTurnDurationMs: 4000,
      wsFactory: () => {
        queueMicrotask(() => {
          fake.emitOpen();
          fake.emitMessage(JSON.stringify({ setupComplete: {} }));
        });
        return fake.ws;
      },
    });

    await adapter.connect({ onEvent: () => {} });

    const countAudioStreamEnd = () =>
      fake.sent.filter((raw) => {
        const parsed = JSON.parse(String(raw)) as {
          realtimeInput?: { audioStreamEnd?: boolean };
        };
        return parsed.realtimeInput?.audioStreamEnd === true;
      }).length;

    // 1040ms of voiced speech
    for (let i = 0; i < 52; i += 1) {
      adapter.pushPcmFrame?.(new Int16Array(320).fill(2500), 40000 + i * 20);
    }
    expect(countAudioStreamEnd()).toBe(0);

    // 800ms of post-speech silence (>= silenceDurationMs 450 + 250ms grace)
    for (let i = 52; i < 92; i += 1) {
      adapter.pushPcmFrame?.(new Int16Array(320).fill(10), 40000 + i * 20);
    }
    expect(countAudioStreamEnd()).toBe(1);

    // 2000ms more silence must emit zero additional flushes
    for (let i = 92; i < 192; i += 1) {
      adapter.pushPcmFrame?.(new Int16Array(320).fill(10), 40000 + i * 20);
    }
    expect(countAudioStreamEnd()).toBe(1);
    adapter.close();
  });

  it('gates flushes during active model turns with 2x safety cap, preserves post-flush Turn 2 timing, resets on reconnect, and clamps maxTurnDurationMs', async () => {
    vi.useFakeTimers();

    const countAudioStreamEnd = (sent: Array<string | ArrayBufferLike | ArrayBufferView>) =>
      sent.filter((raw) => {
        const parsed = JSON.parse(String(raw)) as {
          realtimeInput?: { audioStreamEnd?: boolean };
        };
        return parsed.realtimeInput?.audioStreamEnd === true;
      }).length;

    // 1) Gating during active model turn + release upon turnComplete + 2x safety cap
    const fake1 = createFakeWs();
    const adapter1 = createGeminiLiveAdapter({
      apiKey: 'gm-live-key',
      model: 'gemini-2.5-flash-native-audio-preview-12-2025',
      sourceLang: 'en',
      targetLang: 'vi',
      maxTurnDurationMs: 3000,
      wsFactory: () => {
        queueMicrotask(() => {
          fake1.emitOpen();
          fake1.emitMessage(JSON.stringify({ setupComplete: {} }));
        });
        return fake1.ws;
      },
    });
    const p1 = adapter1.connect({ onEvent: () => {} });
    await vi.advanceTimersByTimeAsync(10);
    await p1;

    // Initial 640ms speech -> Turn 1 triggers output without turnComplete yet
    for (let i = 0; i < 32; i += 1) {
      adapter1.pushPcmFrame?.(new Int16Array(320).fill(2500), 50000 + i * 20);
    }
    fake1.emitMessage(JSON.stringify({ serverContent: { outputTranscription: { text: 'Đang dịch' } } }));

    // Push 3520ms continuous speech while modelTurnInProgress === true (below 2 * 3000 = 6000ms)
    for (let i = 32; i < 208; i += 1) {
      adapter1.pushPcmFrame?.(new Int16Array(320).fill(2500), 50000 + i * 20);
    }
    expect(countAudioStreamEnd(fake1.sent)).toBe(0);

    // Emit turnComplete -> next voiced batch flushes immediately because elapsed >= 3000ms
    fake1.emitMessage(JSON.stringify({ serverContent: { turnComplete: true } }));
    for (let i = 208; i < 212; i += 1) {
      adapter1.pushPcmFrame?.(new Int16Array(320).fill(2500), 50000 + i * 20);
    }
    expect(countAudioStreamEnd(fake1.sent)).toBe(1);

    // 2) pendingClientFlushReply preserves Turn 2 speech timing when Turn 1 replies after a client flush
    for (let i = 212; i < 272; i += 1) {
      adapter1.pushPcmFrame?.(new Int16Array(320).fill(2500), 50000 + i * 20); // 1200ms of Turn 2 speech
    }
    fake1.emitMessage(JSON.stringify({ serverContent: { outputTranscription: { text: 'Câu một' } } }));
    fake1.emitMessage(JSON.stringify({ serverContent: { turnComplete: true } }));
    for (let i = 272; i < 364; i += 1) {
      adapter1.pushPcmFrame?.(new Int16Array(320).fill(2500), 50000 + i * 20); // +1840ms = 3040ms Turn 2 total
    }
    expect(countAudioStreamEnd(fake1.sent)).toBe(2);

    // 3) Safety cap triggers at 2 * maxTurnDurationMs even if turnComplete never arrives
    fake1.emitMessage(JSON.stringify({ serverContent: { outputTranscription: { text: 'Kẹt turn' } } }));
    for (let i = 364; i < 664; i += 1) {
      adapter1.pushPcmFrame?.(new Int16Array(320).fill(2500), 50000 + i * 20); // 6000ms continuous speech
    }
    expect(countAudioStreamEnd(fake1.sent)).toBe(3);
    adapter1.close();

    // 4) Reconnect state reset & maxTurnDurationMs clamping (NaN -> 4000ms, 500 -> 2000ms, 20000 -> 8000ms)
    const sockA = createFakeWs();
    const sockB = createFakeWs();
    let callIdx = 0;
    const adapterReset = createGeminiLiveAdapter({
      apiKey: 'gm-live-key',
      model: 'gemini-2.5-flash-native-audio-preview-12-2025',
      sourceLang: 'en',
      targetLang: 'vi',
      maxTurnDurationMs: Number.NaN,
      goAwayReconnectDelayMs: 50,
      wsFactory: () => {
        callIdx += 1;
        const target = callIdx === 1 ? sockA : sockB;
        queueMicrotask(() => {
          target.emitOpen();
          target.emitMessage(JSON.stringify({ setupComplete: {} }));
        });
        return target.ws;
      },
    });
    const pReset = adapterReset.connect({ onEvent: () => {} });
    await vi.advanceTimersByTimeAsync(10);
    await pReset;

    // 3200ms on sockA (< fallback 4000ms)
    for (let i = 0; i < 160; i += 1) {
      adapterReset.pushPcmFrame?.(new Int16Array(320).fill(2500), 70000 + i * 20);
    }
    expect(countAudioStreamEnd(sockA.sent)).toBe(0);

    sockA.emitMessage(JSON.stringify({ goAway: { timeLeft: '10s' } }));
    await vi.advanceTimersByTimeAsync(100);
    expect(callIdx).toBe(2);

    // 1040ms on sockB must NOT leak sockA's 3200ms window to flush early
    for (let i = 0; i < 52; i += 1) {
      adapterReset.pushPcmFrame?.(new Int16Array(320).fill(2500), 74000 + i * 20);
    }
    expect(countAudioStreamEnd(sockB.sent)).toBe(0);

    // Reaching full 4000ms fallback flushes once on sockB
    for (let i = 52; i < 200; i += 1) {
      adapterReset.pushPcmFrame?.(new Int16Array(320).fill(2500), 74000 + i * 20);
    }
    expect(countAudioStreamEnd(sockB.sent)).toBe(1);
    adapterReset.close();

    // Verify lower bound clamp (500 -> 2000ms) and upper bound clamp (20000 -> 8000ms)
    const sockMin = createFakeWs();
    const adapterMin = createGeminiLiveAdapter({
      apiKey: 'gm-live-key',
      model: 'gemini-2.5-flash-native-audio-preview-12-2025',
      sourceLang: 'en',
      targetLang: 'vi',
      maxTurnDurationMs: 500,
      wsFactory: () => {
        queueMicrotask(() => {
          sockMin.emitOpen();
          sockMin.emitMessage(JSON.stringify({ setupComplete: {} }));
        });
        return sockMin.ws;
      },
    });
    const pMin = adapterMin.connect({ onEvent: () => {} });
    await vi.advanceTimersByTimeAsync(10);
    await pMin;
    for (let i = 0; i < 96; i += 1) {
      adapterMin.pushPcmFrame?.(new Int16Array(320).fill(2500), 80000 + i * 20); // 1920ms < 2000ms
    }
    expect(countAudioStreamEnd(sockMin.sent)).toBe(0);
    for (let i = 96; i < 100; i += 1) {
      adapterMin.pushPcmFrame?.(new Int16Array(320).fill(2500), 80000 + i * 20); // 2000ms
    }
    expect(countAudioStreamEnd(sockMin.sent)).toBe(1);
    adapterMin.close();

    const sockMax = createFakeWs();
    const adapterMax = createGeminiLiveAdapter({
      apiKey: 'gm-live-key',
      model: 'gemini-2.5-flash-native-audio-preview-12-2025',
      sourceLang: 'en',
      targetLang: 'vi',
      maxTurnDurationMs: 20000,
      wsFactory: () => {
        queueMicrotask(() => {
          sockMax.emitOpen();
          sockMax.emitMessage(JSON.stringify({ setupComplete: {} }));
        });
        return sockMax.ws;
      },
    });
    const pMax = adapterMax.connect({ onEvent: () => {} });
    await vi.advanceTimersByTimeAsync(10);
    await pMax;
    for (let i = 0; i < 396; i += 1) {
      adapterMax.pushPcmFrame?.(new Int16Array(320).fill(2500), 90000 + i * 20); // 7920ms < 8000ms
    }
    expect(countAudioStreamEnd(sockMax.sent)).toBe(0);
    for (let i = 396; i < 400; i += 1) {
      adapterMax.pushPcmFrame?.(new Int16Array(320).fill(2500), 90000 + i * 20); // 8000ms
    }
    expect(countAudioStreamEnd(sockMax.sent)).toBe(1);
    adapterMax.close();
  });

  it('auto-reconnects on unexpected server code 1000 close and prevents dual sockets when server closes right after goAway', async () => {
    vi.useFakeTimers();
    const sockets = [createFakeWs(), createFakeWs(), createFakeWs()];
    let created = 0;
    const events: ProviderEvent[] = [];

    const adapter = createGeminiLiveAdapter({
      apiKey: 'gm-live-key',
      model: 'gemini-2.5-flash-native-audio-preview-12-2025',
      sourceLang: 'en',
      targetLang: 'vi',
      goAwayReconnectDelayMs: 50,
      wsFactory: () => {
        const s = sockets[created] ?? createFakeWs();
        created += 1;
        queueMicrotask(() => {
          s.emitOpen();
          s.emitMessage(JSON.stringify({ setupComplete: {} }));
        });
        return s.ws;
      },
    });

    const p = adapter.connect({ onEvent: (e) => events.push(e) });
    await vi.advanceTimersByTimeAsync(10);
    await p;
    expect(created).toBe(1);

    // Server sends goAway, then closes unexpectedly 10ms later -> must create ONLY 1 replacement socket, not 2!
    sockets[0]!.emitMessage(JSON.stringify({ goAway: { timeLeft: '5s' } }));
    await vi.advanceTimersByTimeAsync(10);
    sockets[0]!.ws.onclose?.({ code: 1006, reason: 'closed after goAway' });
    await vi.advanceTimersByTimeAsync(2500);
    expect(created).toBe(2);

    // Unexpected server close with code 1000 (e.g. session timeout without goAway) must trigger reconnect instead of silent death
    sockets[1]!.ws.onclose?.({ code: 1000, reason: 'Session time limit reached' });
    await vi.advanceTimersByTimeAsync(2000);
    expect(created).toBe(3);

    adapter.close();
  });
});
