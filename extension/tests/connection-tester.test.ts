import { describe, expect, it, vi } from 'vitest';
import {
  testProviderConnection,
  testVendorConnection,
  type WebSocketLike,
} from '../src/options/connection-tester';
import { DEFAULT_SETTINGS } from '../src/shared/settings';
import type { SubPulseSettings } from '../src/shared/types';

function makeSettings(overrides: Partial<SubPulseSettings> = {}): SubPulseSettings {
  return {
    ...DEFAULT_SETTINGS,
    ...overrides,
    keys: {
      ...DEFAULT_SETTINGS.keys,
      ...overrides.keys,
    },
  };
}

describe('testProviderConnection', () => {
  it('fails fast when required credentials are missing across providers', async () => {
    for (const provider of [
      'gemini-live',
      'deepgram-live',
      'groq-whisper',
      'openai-whisper',
      'local-companion',
    ] as const) {
      const res = await testProviderConnection(makeSettings({ audioProvider: provider }));
      expect(res.ok, provider).toBe(false);
    }
  });

  it('distinguishes Gemini Live models vs Gemini Flash Audio VAD capabilities', async () => {
    const mockFetch: typeof fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          models: [
            {
              name: 'models/gemini-2.5-flash',
              supportedGenerationMethods: ['generateContent'],
            },
          ],
        }),
        { status: 200 },
      ),
    );

    const liveRes = await testProviderConnection(
      makeSettings({
        audioProvider: 'gemini-live',
        geminiLiveModel: 'gemini-2.0-flash-live-001',
        keys: { ...DEFAULT_SETTINGS.keys, geminiApiKey: 'test-key-placeholder' },
      }),
      { fetchImpl: mockFetch },
    );
    expect(liveRes.ok).toBe(false);
    expect(liveRes.message).toContain('Gemini Flash Audio VAD');

    const vadRes = await testProviderConnection(
      makeSettings({
        audioProvider: 'gemini-audio-vad',
        geminiFlashModel: 'gemini-2.5-flash',
        keys: { ...DEFAULT_SETTINGS.keys, geminiApiKey: 'test-key-placeholder' },
      }),
      { fetchImpl: mockFetch },
    );
    expect(vadRes.ok).toBe(true);
    expect(vadRes.message).toContain('gemini-2.5-flash');
  });

  it('reports HTTP status errors on Deepgram, Groq, and OpenAI probes', async () => {
    const badFetch: typeof fetch = vi.fn(async () => new Response('', { status: 401 }));
    const okFetch: typeof fetch = vi.fn(async () => new Response('{}', { status: 200 }));

    expect(
      (
        await testProviderConnection(
          makeSettings({
            audioProvider: 'deepgram-live',
            keys: { ...DEFAULT_SETTINGS.keys, deepgramApiKey: 'dg-test' },
          }),
          { fetchImpl: badFetch },
        )
      ).message,
    ).toContain('401');

    expect(
      (
        await testProviderConnection(
          makeSettings({
            audioProvider: 'groq-whisper',
            keys: { ...DEFAULT_SETTINGS.keys, groqApiKey: 'groq-test' },
          }),
          { fetchImpl: okFetch },
        )
      ).ok,
    ).toBe(true);

    expect(
      (
        await testProviderConnection(
          makeSettings({
            audioProvider: 'openai-whisper',
            keys: { ...DEFAULT_SETTINGS.keys, openaiApiKey: 'oai-test' },
          }),
          { fetchImpl: okFetch },
        )
      ).ok,
    ).toBe(true);
  });

  it('handles Local Companion WebSocket open, error, and timeout', async () => {
    const openRes = await testProviderConnection(
      makeSettings({
        audioProvider: 'local-companion',
        keys: { ...DEFAULT_SETTINGS.keys, localToken: 'token-123' },
      }),
      {
        createWebSocket: () => {
          const ws: WebSocketLike = {
            onopen: null,
            onerror: null,
            close: vi.fn(),
          };
          queueMicrotask(() => ws.onopen?.({}));
          return ws;
        },
      },
    );
    expect(openRes.ok).toBe(true);

    const errRes = await testProviderConnection(
      makeSettings({
        audioProvider: 'local-companion',
        keys: { ...DEFAULT_SETTINGS.keys, localToken: 'token-123' },
      }),
      {
        createWebSocket: () => {
          const ws: WebSocketLike = {
            onopen: null,
            onerror: null,
            close: vi.fn(),
          };
          queueMicrotask(() => ws.onerror?.({}));
          return ws;
        },
      },
    );
    expect(errRes.ok).toBe(false);

    const timeoutRes = await testProviderConnection(
      makeSettings({
        audioProvider: 'local-companion',
        keys: { ...DEFAULT_SETTINGS.keys, localToken: 'token-123' },
      }),
      {
        timeoutMs: 10,
        createWebSocket: () => ({
          onopen: null,
          onerror: null,
          close: vi.fn(),
        }),
      },
    );
    expect(timeoutRes.ok).toBe(false);
    expect(timeoutRes.message).toContain('Quá thời gian chờ');
  });

  it('distinguishes Companion offline vs wrong token (401) vs connected with model/device info using /health', async () => {
    const healthOkFetch: typeof fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          status: 'ok',
          model: 'small',
          device: 'cpu',
          computeType: 'int8',
          authRequired: true,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const offlineFetch: typeof fetch = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });

    // 1. Server healthy + WS open -> reports active model & device
    const readyRes = await testProviderConnection(
      makeSettings({
        audioProvider: 'local-companion',
        keys: { ...DEFAULT_SETTINGS.keys, localToken: 'good-token' },
      }),
      {
        fetchImpl: healthOkFetch,
        createWebSocket: () => {
          const ws: WebSocketLike = { onopen: null, onerror: null, close: vi.fn() };
          queueMicrotask(() => ws.onopen?.({}));
          return ws;
        },
      },
    );
    expect(readyRes.ok).toBe(true);
    expect(readyRes.message).toContain('small');
    expect(readyRes.message).toContain('cpu');

    // 2. Server healthy + WS error -> identifies Token mismatch clearly
    const badTokRes = await testProviderConnection(
      makeSettings({
        audioProvider: 'local-companion',
        keys: { ...DEFAULT_SETTINGS.keys, localToken: 'wrong-token' },
      }),
      {
        fetchImpl: healthOkFetch,
        createWebSocket: () => {
          const ws: WebSocketLike = { onopen: null, onerror: null, close: vi.fn() };
          queueMicrotask(() => ws.onerror?.({}));
          return ws;
        },
      },
    );
    expect(badTokRes.ok).toBe(false);
    expect(badTokRes.message).toContain('Token không khớp');

    // 3. Server offline (/health unreachable) + WS error -> instructs user to start Companion
    const offlineRes = await testProviderConnection(
      makeSettings({
        audioProvider: 'local-companion',
        keys: { ...DEFAULT_SETTINGS.keys, localToken: 'any-token' },
      }),
      {
        fetchImpl: offlineFetch,
        createWebSocket: () => {
          const ws: WebSocketLike = { onopen: null, onerror: null, close: vi.fn() };
          queueMicrotask(() => ws.onerror?.({}));
          return ws;
        },
      },
    );
    expect(offlineRes.ok).toBe(false);
    expect(offlineRes.message).toContain('Chưa thấy Local Companion chạy');
  });

  it('tests individual credential cards directly via testVendorConnection (Gemini, Deepgram, Groq, OpenAI, and OpenAI-Compatible/Ollama) without altering audioProvider', async () => {
    const mockFetch: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      if (url.includes('generativelanguage.googleapis.com')) {
        return new Response(
          JSON.stringify({
            models: [
              {
                name: 'models/gemini-2.5-flash',
                supportedGenerationMethods: ['generateContent'],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes('127.0.0.1:11434/v1/models')) {
        return new Response(
          JSON.stringify({ data: [{ id: 'qwen2.5:7b' }, { id: 'llama3.2' }] }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 200 });
    });

    // Testing Gemini card while default audioProvider is deepgram-live validates key across capabilities
    const geminiCardRes = await testVendorConnection(
      'gemini',
      makeSettings({
        audioProvider: 'deepgram-live',
        keys: { ...DEFAULT_SETTINGS.keys, geminiApiKey: 'gm-valid-key' },
      }),
      { fetchImpl: mockFetch },
    );
    expect(geminiCardRes.ok).toBe(true);
    expect(geminiCardRes.message).toContain('Gemini API Key hợp lệ');

    // OpenAI-Compatible remote endpoint requires API key, while localhost/Ollama works keyless
    const missingRemoteKey = await testVendorConnection(
      'openai-compatible',
      makeSettings({
        keys: {
          ...DEFAULT_SETTINGS.keys,
          openaiCompatibleBaseUrl: 'https://api.groq.com/openai/v1',
          openaiCompatibleApiKey: '',
        },
      }),
      { fetchImpl: mockFetch },
    );
    expect(missingRemoteKey.ok).toBe(false);
    expect(missingRemoteKey.message).toContain('API Key');

    const localOllamaRes = await testVendorConnection(
      'openai-compatible',
      makeSettings({
        keys: {
          ...DEFAULT_SETTINGS.keys,
          openaiCompatibleBaseUrl: 'http://127.0.0.1:11434/v1/',
          openaiCompatibleApiKey: '',
        },
      }),
      { fetchImpl: mockFetch },
    );
    expect(localOllamaRes.ok).toBe(true);
    expect(localOllamaRes.message).toContain('2 model khả dụng');

    // Deepgram direct test works even when default audioProvider is gemini-live
    const dgRes = await testVendorConnection(
      'deepgram',
      makeSettings({
        audioProvider: 'gemini-live',
        keys: { ...DEFAULT_SETTINGS.keys, deepgramApiKey: 'dg-valid' },
      }),
      { fetchImpl: mockFetch },
    );
    expect(dgRes.ok).toBe(true);
  });
});

describe('connection-tester edge cases', () => {
  it('reports Gemini HTTP errors, live-model mismatches, and missing model capabilities per active audio mode', async () => {
    const httpErrorFetch: typeof fetch = vi.fn(async () => new Response('', { status: 401 }));
    const errRes = await testProviderConnection(
      makeSettings({
        audioProvider: 'gemini-live',
        keys: { ...DEFAULT_SETTINGS.keys, geminiApiKey: 'test-key' },
      }),
      { fetchImpl: httpErrorFetch },
    );
    expect(errRes).toEqual({ ok: false, message: 'Gemini API trả về HTTP 401' });

    const modelsFetch: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      if (url.includes('generativelanguage.googleapis.com')) {
        return new Response(
          JSON.stringify({
            models: [
              {
                name: 'models/gemini-2.5-flash-native-audio-preview-12-2025',
                supportedGenerationMethods: ['bidiGenerateContent'],
              },
              {
                name: 'models/gemini-3.5-flash-lite',
                supportedGenerationMethods: ['generateContent'],
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 200 });
    });

    const liveReady = await testProviderConnection(
      makeSettings({
        audioProvider: 'gemini-live',
        geminiLiveModel: 'gemini-2.5-flash-native-audio-preview-12-2025',
        keys: { ...DEFAULT_SETTINGS.keys, geminiApiKey: 'test-key' },
      }),
      { fetchImpl: modelsFetch },
    );
    expect(liveReady).toEqual({
      ok: true,
      message: 'Gemini Live sẵn sàng (gemini-2.5-flash-native-audio-preview-12-2025)',
    });

    const liveMismatch = await testProviderConnection(
      makeSettings({
        audioProvider: 'gemini-live',
        geminiLiveModel: 'missing-live-model',
        keys: { ...DEFAULT_SETTINGS.keys, geminiApiKey: 'test-key' },
      }),
      { fetchImpl: modelsFetch },
    );
    expect(liveMismatch.ok).toBe(false);
    expect(liveMismatch.message).toContain('không hỗ trợ Live');
    expect(liveMismatch.message).toContain('gemini-2.5-flash-native-audio-preview-12-2025');

    const textOnlyFetch: typeof fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          models: [
            {
              name: 'models/gemini-3.5-flash-lite',
              supportedGenerationMethods: ['generateContent'],
            },
          ],
        }),
        { status: 200 },
      ),
    );
    const liveWithoutLiveModels = await testProviderConnection(
      makeSettings({
        audioProvider: 'gemini-live',
        keys: { ...DEFAULT_SETTINGS.keys, geminiApiKey: 'test-key' },
      }),
      { fetchImpl: textOnlyFetch },
    );
    expect(liveWithoutLiveModels.ok).toBe(false);
    expect(liveWithoutLiveModels.message).toContain('Gemini Flash Audio VAD');

    const vadNoTextModels = await testProviderConnection(
      makeSettings({
        audioProvider: 'gemini-audio-vad',
        keys: { ...DEFAULT_SETTINGS.keys, geminiApiKey: 'test-key' },
      }),
      {
        fetchImpl: vi.fn(async () =>
          new Response(
            JSON.stringify({
              models: [
                {
                  name: 'models/gemini-live-1',
                  supportedGenerationMethods: ['bidiGenerateContent'],
                },
              ],
            }),
            { status: 200 },
          ),
        ),
      },
    );
    expect(vadNoTextModels.ok).toBe(false);
    expect(vadNoTextModels.message).toContain('không tìm thấy model generateContent');

    const vendorEmpty = await testVendorConnection(
      'gemini',
      makeSettings({
        audioProvider: 'deepgram-live',
        keys: { ...DEFAULT_SETTINGS.keys, geminiApiKey: 'test-key' },
      }),
      {
        fetchImpl: vi.fn(async () =>
          new Response(JSON.stringify({ models: [] }), { status: 200 }),
        ),
      },
    );
    expect(vendorEmpty).toEqual({
      ok: false,
      message: 'Gemini API Key hợp lệ nhưng không tìm thấy model khả dụng.',
    });

    const activeLiveEmpty = await testVendorConnection(
      'gemini',
      makeSettings({
        audioProvider: 'gemini-live',
        keys: { ...DEFAULT_SETTINGS.keys, geminiApiKey: 'test-key' },
      }),
      {
        fetchImpl: vi.fn(async () =>
          new Response(JSON.stringify({ models: [] }), { status: 200 }),
        ),
      },
    );
    expect(activeLiveEmpty).toEqual({
      ok: false,
      message: 'Key hợp lệ cho Gemini Flash, không có model Live WebSocket. Hãy chọn "Gemini Flash Audio VAD".',
    });
  });

  it('fails fast for missing credentials and reports OpenAI-Compatible validation and network errors', async () => {
    expect(await testVendorConnection('gemini', makeSettings())).toEqual({
      ok: false,
      message: 'Chưa nhập Gemini API Key',
    });
    expect(await testVendorConnection('deepgram', makeSettings())).toEqual({
      ok: false,
      message: 'Chưa nhập Deepgram API Key',
    });
    expect(await testVendorConnection('groq', makeSettings())).toEqual({
      ok: false,
      message: 'Chưa nhập Groq API Key',
    });
    expect(await testVendorConnection('openai', makeSettings())).toEqual({
      ok: false,
      message: 'Chưa nhập OpenAI API Key',
    });
    await expect(
      testProviderConnection(makeSettings({ audioProvider: 'gemini-audio-vad' })),
    ).resolves.toEqual({
      ok: false,
      message: 'Chưa nhập Gemini API Key',
    });

    const noBaseUrl = await testVendorConnection(
      'openai-compatible',
      makeSettings({ keys: { ...DEFAULT_SETTINGS.keys, openaiCompatibleBaseUrl: '' } }),
    );
    expect(noBaseUrl).toEqual({
      ok: false,
      message: 'Chưa nhập Base URL (ví dụ https://api.groq.com/openai/v1)',
    });

    const badScheme = await testVendorConnection(
      'openai-compatible',
      makeSettings({
        keys: { ...DEFAULT_SETTINGS.keys, openaiCompatibleBaseUrl: 'ftp://example.com' },
      }),
    );
    expect(badScheme.ok).toBe(false);
    expect(badScheme.message).toContain('http:// hoặc https://');

    const remoteNoKey = await testVendorConnection(
      'openai-compatible',
      makeSettings({
        keys: {
          ...DEFAULT_SETTINGS.keys,
          openaiCompatibleBaseUrl: 'https://example.com/v1',
          openaiCompatibleApiKey: '',
        },
      }),
    );
    expect(remoteNoKey.ok).toBe(false);
    expect(remoteNoKey.message).toContain('Chưa nhập API Key');

    const localThrow = await testVendorConnection(
      'openai-compatible',
      makeSettings({
        keys: { ...DEFAULT_SETTINGS.keys, openaiCompatibleBaseUrl: 'http://127.0.0.1:11434/v1' },
      }),
      {
        fetchImpl: vi.fn(async () => {
          throw new Error('connect ECONNREFUSED');
        }),
      },
    );
    expect(localThrow).toEqual({
      ok: false,
      message:
        'Không kết nối được tới http://127.0.0.1:11434/v1 (kiểm tra Ollama/vLLM đang chạy)',
    });

    const remoteThrow = await testVendorConnection(
      'openai-compatible',
      makeSettings({
        keys: {
          ...DEFAULT_SETTINGS.keys,
          openaiCompatibleBaseUrl: 'https://api.example.com/v1',
          openaiCompatibleApiKey: 'sk-test',
        },
      }),
      {
        fetchImpl: vi.fn(async () => {
          throw 'socket reset';
        }),
      },
    );
    expect(remoteThrow.ok).toBe(false);
    expect(remoteThrow.message).toContain(
      'Không kết nối được tới https://api.example.com/v1: Lỗi mạng',
    );

    const badHttp = await testVendorConnection(
      'openai-compatible',
      makeSettings({
        keys: { ...DEFAULT_SETTINGS.keys, openaiCompatibleBaseUrl: 'http://127.0.0.1:11434/v1' },
      }),
      { fetchImpl: vi.fn(async () => new Response('', { status: 500 })) },
    );
    expect(badHttp).toEqual({ ok: false, message: 'OpenAI-Compatible trả về HTTP 500' });

    const nonJsonOk = await testVendorConnection(
      'openai-compatible',
      makeSettings({
        keys: { ...DEFAULT_SETTINGS.keys, openaiCompatibleBaseUrl: 'http://127.0.0.1:11434/v1' },
      }),
      { fetchImpl: vi.fn(async () => new Response('plain text', { status: 200 })) },
    );
    expect(nonJsonOk).toEqual({
      ok: true,
      message: 'OpenAI-Compatible sẵn sàng tại http://127.0.0.1:11434/v1',
    });
  });

  it('reports Companion health metadata on token mismatch and tolerates health probe failures', async () => {
    const mismatch = await testProviderConnection(
      makeSettings({
        audioProvider: 'local-companion',
        keys: { ...DEFAULT_SETTINGS.keys, localToken: 'wrong-token' },
      }),
      {
        fetchImpl: vi.fn(async () =>
          new Response(
            JSON.stringify({ model: 'large-v3', device: 'cuda', computeType: 'float16' }),
            { status: 200 },
          ),
        ),
        createWebSocket: () => {
          const ws: WebSocketLike = { onopen: null, onerror: null, close: vi.fn() };
          queueMicrotask(() => ws.onerror?.({}));
          return ws;
        },
      },
    );
    expect(mismatch.ok).toBe(false);
    expect(mismatch.message).toContain('Token không khớp');
    expect(mismatch.message).toContain('Model: large-v3 · cuda (float16)');

    const openNoHealth = await testProviderConnection(
      makeSettings({
        audioProvider: 'local-companion',
        keys: { ...DEFAULT_SETTINGS.keys, localToken: 'good-token' },
      }),
      {
        fetchImpl: vi.fn(async () => {
          throw new Error('health unreachable');
        }),
        createWebSocket: () => {
          const ws: WebSocketLike = { onopen: null, onerror: null, close: vi.fn() };
          queueMicrotask(() => ws.onopen?.({}));
          return ws;
        },
      },
    );
    expect(openNoHealth).toEqual({
      ok: true,
      message: 'Kết nối thành công tới 127.0.0.1:8765',
    });

    const errorWithBadHealth = await testProviderConnection(
      makeSettings({
        audioProvider: 'local-companion',
        keys: { ...DEFAULT_SETTINGS.keys, localToken: 'wrong-token' },
      }),
      {
        fetchImpl: vi.fn(async () => new Response('', { status: 503 })),
        createWebSocket: () => {
          const ws: WebSocketLike = { onopen: null, onerror: null, close: vi.fn() };
          queueMicrotask(() => ws.onerror?.({}));
          return ws;
        },
      },
    );
    expect(errorWithBadHealth.ok).toBe(false);
    expect(errorWithBadHealth.message).toContain(
      'Chưa thấy Local Companion chạy tại 127.0.0.1:8765',
    );

    const healthNullBody = await testProviderConnection(
      makeSettings({
        audioProvider: 'local-companion',
        keys: { ...DEFAULT_SETTINGS.keys, localToken: 'wrong-token' },
      }),
      {
        fetchImpl: vi.fn(async () => new Response('null', { status: 200 })),
        createWebSocket: () => {
          const ws: WebSocketLike = { onopen: null, onerror: null, close: vi.fn() };
          queueMicrotask(() => ws.onerror?.({}));
          return ws;
        },
      },
    );
    expect(healthNullBody.ok).toBe(false);
    expect(healthNullBody.message).toContain('Token không khớp');
    expect(healthNullBody.message).not.toContain('Model:');
  });
});
