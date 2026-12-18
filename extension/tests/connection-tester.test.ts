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
