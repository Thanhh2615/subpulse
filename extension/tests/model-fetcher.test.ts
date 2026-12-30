import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_MODEL_PRESETS,
  MODEL_CACHE_STORAGE_KEY,
  fetchProviderModels,
  loadModelCache,
  parseGeminiModels,
  saveModelCache,
} from '../src/providers/model-fetcher';
import { sanitizeSettings } from '../src/shared/settings';

describe('fetchProviderModels', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('fetches Gemini models and splits Live Audio vs Flash Text cleanly', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          models: [
            {
              name: 'models/gemini-2.0-flash-live-001',
              displayName: 'Gemini 2.0 Flash Live',
              supportedGenerationMethods: ['bidiGenerateContent'],
            },
            {
              name: 'models/gemini-2.5-flash',
              displayName: 'Gemini 2.5 Flash',
              supportedGenerationMethods: ['generateContent', 'countTokens'],
            },
            {
              name: 'models/gemini-2.5-flash-native-audio-preview',
              displayName: 'Gemini 2.5 Flash Native Audio',
              supportedGenerationMethods: ['bidiGenerateContent'],
            },
            {
              name: 'models/gemini-3.1-flash-live-preview',
              displayName: 'Gemini 3.1 Flash Live Preview',
              supportedGenerationMethods: ['bidiGenerateContent'],
            },
            {
              name: 'models/gemini-3.5-transcribe-live',
              displayName: 'Gemini 3.5 Transcribe Live',
              supportedGenerationMethods: ['bidiGenerateContent'],
            },
            {
              name: 'models/gemini-robotics-er-2-streaming-preview',
              displayName: 'Gemini Robotics ER 2 Streaming',
              supportedGenerationMethods: ['bidiGenerateContent'],
            },
            {
              name: 'models/gemini-live-duplex-1',
              displayName: 'Gemini Live Duplex 1',
              supportedGenerationMethods: ['bidiGenerateContent'],
            },
            {
              name: 'models/gemini-3.5-flash-lite',
              displayName: 'Gemini 3.5 Flash Lite',
              supportedGenerationMethods: ['generateContent'],
            },
            {
              name: 'models/gemini-2.5-flash-image',
              displayName: 'Gemini 2.5 Flash Image',
              supportedGenerationMethods: ['generateContent'],
            },
            {
              name: 'models/gemini-robotics-er-2-preview',
              displayName: 'Gemini Robotics ER 2',
              supportedGenerationMethods: ['generateContent'],
            },
            {
              name: 'models/gemini-3.5-transcribe',
              displayName: 'Gemini 3.5 Transcribe',
              supportedGenerationMethods: ['generateContent'],
            },
            {
              name: 'models/gemini-2.5-computer-use-preview-10-2025',
              displayName: 'Gemini 2.5 Computer Use',
              supportedGenerationMethods: ['generateContent'],
            },
            {
              name: 'models/deep-research-preview-04-2026',
              displayName: 'Deep Research Preview',
              supportedGenerationMethods: ['generateContent'],
            },
            {
              name: 'models/antigravity-preview-latest',
              displayName: 'Antigravity Preview',
              supportedGenerationMethods: ['generateContent'],
            },
            {
              name: 'models/lyria-3-pro-preview',
              displayName: 'Lyria 3 Pro',
              supportedGenerationMethods: ['generateContent'],
            },
            {
              name: 'models/embedding-001',
              displayName: 'Embedding 001',
              supportedGenerationMethods: ['embedContent'],
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const settings = sanitizeSettings({
      keys: { geminiApiKey: 'AIza-test' },
    });

    const result = await fetchProviderModels('gemini', settings, {
      fetchImpl: fetchMock,
    });

    expect(result.ok).toBe(true);
    expect(result.models.map((m) => [m.id, m.category])).toEqual([
      ['gemini-2.5-flash-native-audio-preview', 'live-audio'],
      ['gemini-2.0-flash-live-001', 'live-audio'],
      ['gemini-3.1-flash-live-preview', 'live-audio'],
      ['gemini-2.5-flash', 'text'],
      ['gemini-3.5-flash-lite', 'text'],
    ]);
  });

  it('curates current Gemini presets without retired or non-translation models', () => {
    const textIds = DEFAULT_MODEL_PRESETS.gemini
      .filter((m) => m.category === 'text')
      .map((m) => m.id);
    expect(textIds).toContain('gemini-3.5-flash-lite');
    expect(textIds).toContain('gemini-2.5-flash');
    expect(textIds).not.toContain('gemini-2.5-flash-lite');
    expect(textIds).not.toContain('gemini-2.0-flash');
  });

  it('keeps general omni/gemma text models and live-translate while filtering specialized Gemini families', () => {
    const models = parseGeminiModels({
      models: [
        {
          name: 'models/gemini-3.5-live-translate-preview',
          displayName: 'Gemini 3.5 Live Translate Preview',
          supportedGenerationMethods: ['bidiGenerateContent'],
        },
        {
          name: 'models/gemini-live-duplex-1',
          displayName: 'Gemini Live Duplex 1',
          supportedGenerationMethods: ['bidiGenerateContent'],
        },
        {
          name: 'models/gemini-3.5-transcribe-live',
          displayName: 'Gemini 3.5 Transcribe Live',
          supportedGenerationMethods: ['bidiGenerateContent'],
        },
        {
          name: 'models/gemini-omni-flash',
          displayName: 'Gemini Omni Flash',
          supportedGenerationMethods: ['generateContent'],
        },
        {
          name: 'models/gemma-3-27b-it',
          displayName: 'Gemma 3 27B IT',
          supportedGenerationMethods: ['generateContent'],
        },
        {
          name: 'models/gemini-2.5-flash-image',
          displayName: 'Gemini 2.5 Flash Image',
          supportedGenerationMethods: ['generateContent'],
        },
        {
          name: 'models/gemini-3.5-flash-lite',
          displayName: 'Gemini 3.5 Flash Lite',
          supportedGenerationMethods: ['generateContent'],
        },
      ],
    });

    expect(models.map((m) => m.id)).toEqual([
      'gemini-3.5-live-translate-preview',
      'gemini-omni-flash',
      'gemma-3-27b-it',
      'gemini-3.5-flash-lite',
    ]);
  });

  it('ranks fast non-free DeepSeek Flash/Chat models ahead of free/cmdcode/big-pickle variants', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: 'big-pickle' },
            { id: 'opencode/big-pickle' },
            { id: 'cmdcode/deepseek/deepseek-v4.1-flash-fast' },
            { id: 'deepseek-v4.1-flash-free' },
            { id: 'deepseek/deepseek-v4-flash-vision-exp' },
            { id: 'deepseek-v4.1-flash' },
            { id: 'some-unknown-model' },
            { id: 'gpt-4o-mini' },
            { id: 'deepseek-v4.1-flash-sg' },
            { id: 'claude-3-5-sonnet' },
          ],
        }),
        { status: 200 },
      ),
    );

    const settings = sanitizeSettings({
      keys: {
        openaiCompatibleBaseUrl: 'http://localhost:8080/v1',
        openaiCompatibleApiKey: 'sk-local',
      },
    });

    const result = await fetchProviderModels('openai-compatible', settings, {
      fetchImpl: fetchMock,
    });

    expect(result.ok).toBe(true);
    expect(result.models.map((m) => m.id)).toEqual([
      'deepseek-v4.1-flash-sg',
      'deepseek-v4.1-flash',
      'deepseek-v4.1-flash-free',
      'deepseek/deepseek-v4-flash-vision-exp',
      'gpt-4o-mini',
      'cmdcode/deepseek/deepseek-v4.1-flash-fast',
      'claude-3-5-sonnet',
      'big-pickle',
      'opencode/big-pickle',
      'some-unknown-model',
    ]);
  });

  it('fetches Groq and OpenAI models categorized accurately', async () => {
    const groqFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: 'whisper-large-v3-turbo' },
            { id: 'whisper-large-v3' },
            { id: 'llama-3.3-70b-versatile' },
            { id: 'llama-3.1-8b-instant' },
          ],
        }),
        { status: 200 },
      ),
    );

    const groqRes = await fetchProviderModels(
      'groq',
      sanitizeSettings({ keys: { groqApiKey: 'gsk-test' } }),
      { fetchImpl: groqFetch },
    );
    expect(groqRes.ok).toBe(true);
    expect(groqRes.models.filter((m) => m.category === 'whisper').map((m) => m.id)).toEqual([
      'whisper-large-v3-turbo',
      'whisper-large-v3',
    ]);
    expect(groqRes.models.filter((m) => m.category === 'text').map((m) => m.id)).toEqual([
      'llama-3.3-70b-versatile',
      'llama-3.1-8b-instant',
    ]);

    const openaiFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: 'whisper-1' },
            { id: 'gpt-4o-transcribe' },
            { id: 'gpt-4o-mini-transcribe' },
            { id: 'gpt-4o-mini' },
            { id: 'dall-e-3' },
          ],
        }),
        { status: 200 },
      ),
    );

    const openaiRes = await fetchProviderModels(
      'openai',
      sanitizeSettings({ keys: { openaiApiKey: 'sk-test' } }),
      { fetchImpl: openaiFetch },
    );
    expect(openaiRes.ok).toBe(true);
    expect(openaiRes.models.filter((m) => m.category === 'whisper').map((m) => m.id)).toEqual([
      'whisper-1',
      'gpt-4o-transcribe',
      'gpt-4o-mini-transcribe',
    ]);
    expect(openaiRes.models.filter((m) => m.category === 'text').map((m) => m.id)).toContain(
      'gpt-4o-mini',
    );
  });

  it('falls back to Ollama /api/tags when localhost OpenAI-compatible /models returns 404', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            models: [{ name: 'qwen2.5:7b' }, { name: 'llama3.2:3b' }],
          }),
          { status: 200 },
        ),
      );

    const settings = sanitizeSettings({
      keys: {
        openaiCompatibleBaseUrl: 'http://127.0.0.1:11434/v1',
        openaiCompatibleApiKey: '',
      },
    });

    const result = await fetchProviderModels('openai-compatible', settings, {
      fetchImpl: fetchMock,
    });

    expect(result.ok).toBe(true);
    expect(result.models.map((m) => m.id)).toEqual(['qwen2.5:7b', 'llama3.2:3b']);
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'http://127.0.0.1:11434/api/tags',
      expect.anything(),
    );
  });

  it('returns curated Faster-Whisper presets for local-companion and fails cleanly on missing remote keys', async () => {
    const localRes = await fetchProviderModels('local-companion', sanitizeSettings({}));
    expect(localRes.ok).toBe(true);
    expect(localRes.models.map((m) => m.id)).toContain('large-v3-turbo');

    const missingGemini = await fetchProviderModels('gemini', sanitizeSettings({}));
    expect(missingGemini.ok).toBe(false);
    expect(missingGemini.models).toEqual([]);
    expect(missingGemini.error).toBeTruthy();
  });

  it('sanitizes stale non-translation entries from cached Gemini model lists', async () => {
    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: vi.fn(async () => ({
            [MODEL_CACHE_STORAGE_KEY]: {
              gemini: [
                { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite', category: 'text' },
                { id: 'gemini-2.5-flash-image', label: 'Gemini 2.5 Flash Image', category: 'text' },
                {
                  id: 'gemini-3.1-flash-live-preview',
                  label: 'Gemini 3.1 Flash Live Preview',
                  category: 'live-audio',
                },
                {
                  id: 'gemini-3.5-transcribe-live',
                  label: 'Gemini 3.5 Transcribe Live',
                  category: 'live-audio',
                },
                {
                  id: 'gemini-live-duplex-1',
                  label: 'Gemini Live Duplex 1',
                  category: 'live-audio',
                },
                {
                  id: 'gemini-3.5-live-translate-preview',
                  label: 'Gemini 3.5 Live Translate Preview',
                  category: 'live-audio',
                },
                {
                  id: 'gemini-omni-flash',
                  label: 'Gemini Omni Flash',
                  category: 'text',
                },
              ],
            },
          })),
        },
      },
    });

    const cache = await loadModelCache();
    expect(cache.gemini?.map((m) => m.id)).toEqual([
      'gemini-3.5-flash-lite',
      'gemini-3.1-flash-live-preview',
      'gemini-3.5-live-translate-preview',
      'gemini-omni-flash',
    ]);
  });
});

describe('model-fetcher edge cases', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('parses malformed Gemini model payloads defensively and dedupes repeated ids', () => {
    expect(parseGeminiModels(null)).toEqual([]);
    expect(parseGeminiModels({ models: 'not-array' })).toEqual([]);
    expect(
      parseGeminiModels({
        models: [
          'bad-entry',
          { displayName: 'No Name', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/', supportedGenerationMethods: ['generateContent'] },
          {
            name: 'models/gemini-3.5-flash-lite',
            supportedGenerationMethods: ['generateContent'],
          },
          {
            name: 'models/gemini-3.5-flash-lite',
            displayName: 'Duplicate',
            supportedGenerationMethods: ['generateContent'],
          },
          { name: 'models/gemini-text-nomethods' },
          {
            name: 'models/gemini-2.5-flash-native-audio-preview',
            displayName: '   ',
            supportedGenerationMethods: 'bad',
          },
        ],
      }),
    ).toEqual([
      {
        id: 'gemini-2.5-flash-native-audio-preview',
        label: 'gemini-2.5-flash-native-audio-preview',
        category: 'live-audio',
      },
      {
        id: 'gemini-3.5-flash-lite',
        label: 'gemini-3.5-flash-lite',
        category: 'text',
      },
    ]);
  });

  it('returns provider-specific errors for HTTP failures, missing keys, network errors, and failed Ollama fallback', async () => {
    const geminiHttp = await fetchProviderModels(
      'gemini',
      sanitizeSettings({ keys: { geminiApiKey: 'gm-test' } }),
      { fetchImpl: vi.fn(async () => new Response('', { status: 500 })) },
    );
    expect(geminiHttp).toMatchObject({
      ok: false,
      models: [],
      error: 'Gemini API trả về HTTP 500',
    });

    const groqMissing = await fetchProviderModels('groq', sanitizeSettings({}));
    expect(groqMissing).toMatchObject({ ok: false, models: [], error: 'Chưa nhập Groq API Key' });

    const openaiMissing = await fetchProviderModels('openai', sanitizeSettings({}));
    expect(openaiMissing).toMatchObject({ ok: false, error: 'Chưa nhập OpenAI API Key' });

    const openaiHttp = await fetchProviderModels(
      'openai',
      sanitizeSettings({ keys: { openaiApiKey: 'sk-test' } }),
      { fetchImpl: vi.fn(async () => new Response('', { status: 401 })) },
    );
    expect(openaiHttp).toMatchObject({ ok: false, error: 'OpenAI API trả về HTTP 401' });

    const networkErr = await fetchProviderModels(
      'gemini',
      sanitizeSettings({ keys: { geminiApiKey: 'gm-test' } }),
      {
        fetchImpl: vi.fn(async () => {
          throw new Error('network down');
        }),
      },
    );
    expect(networkErr).toMatchObject({ ok: false, error: 'network down' });

    const ollamaFail = await fetchProviderModels(
      'openai-compatible',
      sanitizeSettings({
        keys: {
          openaiCompatibleBaseUrl: 'http://localhost:11434/v1',
          openaiCompatibleApiKey: '',
        },
      }),
      {
        fetchImpl: vi
          .fn()
          .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
          .mockResolvedValueOnce(new Response('', { status: 500 })),
      },
    );
    expect(ollamaFail).toMatchObject({ ok: false, error: 'Endpoint trả về HTTP 404' });
  });

  it('uses the Groq key for api.groq.com OpenAI-compatible endpoints and trims trailing base-url slashes', async () => {
    let capturedUrl = '';
    let capturedAuth = '';
    const compatFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl =
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      capturedAuth = new Headers(init?.headers).get('Authorization') ?? '';
      return new Response(JSON.stringify({ data: [{ id: 'llama-3.1-8b-instant' }] }), {
        status: 200,
      });
    });

    const res = await fetchProviderModels(
      'openai-compatible',
      sanitizeSettings({
        keys: {
          openaiCompatibleBaseUrl: 'https://api.groq.com/openai/v1///',
          openaiCompatibleApiKey: '',
          groqApiKey: 'gsk-fallback',
        },
      }),
      { fetchImpl: compatFetch },
    );

    expect(res.ok).toBe(true);
    expect(res.models.map((m) => m.id)).toEqual(['llama-3.1-8b-instant']);
    expect(capturedUrl).toBe('https://api.groq.com/openai/v1/models');
    expect(capturedAuth).toBe('Bearer gsk-fallback');
  });

  it('sanitizes malformed cache entries, saves preserving other vendors, and returns empty on storage errors', async () => {
    const setSpy = vi.fn(async () => {});
    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: vi.fn(async () => ({
            [MODEL_CACHE_STORAGE_KEY]: {
              gemini: [
                { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite', category: 'text' },
                { id: 'bad-label', label: 1, category: 'text' },
                { id: 'bad-cat', label: 'Bad', category: 'weird' },
              ],
            },
          })),
          set: setSpy,
        },
      },
    });

    const loaded = await loadModelCache();
    expect(loaded.gemini).toEqual([
      { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite', category: 'text' },
    ]);

    const saved = await saveModelCache('groq', [
      { id: 'whisper-large-v3', label: 'Whisper Large v3', category: 'whisper' },
    ]);
    expect(saved.gemini?.map((m) => m.id)).toEqual(['gemini-3.5-flash-lite']);
    expect(saved.groq?.map((m) => m.id)).toEqual(['whisper-large-v3']);
    expect(setSpy).toHaveBeenCalledWith({ [MODEL_CACHE_STORAGE_KEY]: saved });

    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: vi.fn(async () => {
            throw new Error('storage unavailable');
          }),
          set: vi.fn(async () => {}),
        },
      },
    });
    expect(await loadModelCache()).toEqual({});
  });
});
