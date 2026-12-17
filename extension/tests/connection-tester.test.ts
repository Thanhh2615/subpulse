import { describe, expect, it, vi } from 'vitest';
import { testProviderConnection, type WebSocketLike } from '../src/options/connection-tester';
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
});
