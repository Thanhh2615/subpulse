import { describe, expect, it, vi } from 'vitest';
import { fetchProviderModels } from '../src/providers/model-fetcher';
import { sanitizeSettings } from '../src/shared/settings';

describe('fetchProviderModels', () => {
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
      ['gemini-2.5-flash', 'text'],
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
});
