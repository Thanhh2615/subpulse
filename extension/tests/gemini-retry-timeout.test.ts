import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearGeminiThinkingCache,
  fetchGeminiWithThinkingFallback,
  getGeminiThinkingConfig,
  type GeminiThinkingConfig,
} from '../src/providers/gemini-thinking';
import type { FetchLike } from '../src/providers/types';
import { createGeminiFlashTranslator } from '../src/providers/text-translator';

function jsonResponse(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('fetchGeminiWithThinkingFallback transient retry and timeout', () => {
  beforeEach(() => {
    clearGeminiThinkingCache();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('retries HTTP 503 with the same request payload until the model recovers', async () => {
    const sentBodies: string[] = [];
    const fetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      sentBodies.push(String(init?.body ?? ''));
      if (sentBodies.length < 3) {
        return jsonResponse(503, {
          error: {
            code: 503,
            status: 'UNAVAILABLE',
            message: 'This model is currently experiencing high demand.',
          },
        });
      }
      return jsonResponse(200, { ok: true });
    });

    const pending = fetchGeminiWithThinkingFallback({
      fetchImpl,
      url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent',
      model: 'gemini-2.0-flash',
      requestTimeoutMs: 15_000,
      buildBody: (thinkingConfig) => ({
        generationConfig: thinkingConfig ? { thinkingConfig } : {},
      }),
    });

    await vi.advanceTimersByTimeAsync(5_000);
    const res = await pending;

    expect(res.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(sentBodies).toHaveLength(3);
    expect(new Set(sentBodies).size).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('returns the final HTTP 503 response with an unread body after the retry budget is exhausted', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(503, { error: { code: 503, message: 'still overloaded' } }),
    );

    const pending = fetchGeminiWithThinkingFallback({
      fetchImpl,
      url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent',
      model: 'gemini-2.0-flash',
      buildBody: () => ({}),
    });

    await vi.advanceTimersByTimeAsync(5_000);
    const res = await pending;

    expect(res.status).toBe(503);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    await expect(res.json()).resolves.toEqual({
      error: { code: 503, message: 'still overloaded' },
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    [429, 'RESOURCE_EXHAUSTED'],
    [500, 'INTERNAL'],
    [400, 'INVALID_ARGUMENT'],
  ])('does not transient-retry HTTP %i responses', async (status, errorStatus) => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(status, {
        error: { code: status, status: errorStatus, message: 'not transient overload' },
      }),
    );

    const res = await fetchGeminiWithThinkingFallback({
      fetchImpl,
      url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent',
      model: 'gemini-2.0-flash',
      buildBody: () => ({}),
    });

    expect(res.status).toBe(status);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('sends seeded thinkingBudget 1 for gemini-3.5-flash-lite on cold start without HTTP 400 probe', async () => {
    const configs: Array<GeminiThinkingConfig | undefined> = [];
    const fetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        generationConfig?: { thinkingConfig?: GeminiThinkingConfig };
      };
      configs.push(body.generationConfig?.thinkingConfig);
      return jsonResponse(200, { ok: true });
    });

    const res = await fetchGeminiWithThinkingFallback({
      fetchImpl,
      url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent',
      model: 'gemini-3.5-flash-lite',
      buildBody: (thinkingConfig) => ({
        generationConfig: thinkingConfig ? { thinkingConfig } : {},
      }),
    });

    expect(res.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(configs).toEqual([{ thinkingBudget: 1 }]);
  });

  it('advances seeded gemini-3.5-flash-lite to thinkingLevel minimal on explicit rejection', async () => {
    const configs: Array<GeminiThinkingConfig | undefined> = [];
    const fetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        generationConfig?: { thinkingConfig?: GeminiThinkingConfig };
      };
      const thinkingConfig = body.generationConfig?.thinkingConfig;
      configs.push(thinkingConfig);
      if (thinkingConfig && 'thinkingBudget' in thinkingConfig) {
        return jsonResponse(400, {
          error: {
            code: 400,
            message: 'Thinking budget is not supported for this model.',
          },
        });
      }
      return jsonResponse(200, { ok: true });
    });

    const res = await fetchGeminiWithThinkingFallback({
      fetchImpl,
      url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent',
      model: 'gemini-3.5-flash-lite',
      buildBody: (thinkingConfig) => ({
        generationConfig: thinkingConfig ? { thinkingConfig } : {},
      }),
    });

    expect(res.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(configs).toEqual([
      { thinkingBudget: 1 },
      { thinkingLevel: 'minimal' },
    ]);
    expect(getGeminiThinkingConfig('gemini-3.5-flash-lite')).toEqual({
      thinkingLevel: 'minimal',
    });
  });

  it('probes one fallback for ambiguous 400 on seeded gemini-3.5-flash-lite and commits cache only after HTTP 200', async () => {
    const configs: Array<GeminiThinkingConfig | undefined> = [];
    let succeedOnProbe = false;
    const fetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        generationConfig?: { thinkingConfig?: GeminiThinkingConfig };
      };
      const thinkingConfig = body.generationConfig?.thinkingConfig;
      configs.push(thinkingConfig);
      if (thinkingConfig && 'thinkingBudget' in thinkingConfig) {
        return jsonResponse(400, {
          error: { code: 400, message: 'Request contains an invalid argument.' },
        });
      }
      if (!succeedOnProbe) {
        return jsonResponse(400, {
          error: { code: 400, message: 'Request contains an invalid argument.' },
        });
      }
      return jsonResponse(200, { ok: true });
    });

    const failed = await fetchGeminiWithThinkingFallback({
      fetchImpl,
      url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent',
      model: 'gemini-3.5-flash-lite',
      buildBody: (thinkingConfig) => ({
        generationConfig: thinkingConfig ? { thinkingConfig } : {},
      }),
    });

    expect(failed.status).toBe(400);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(configs).toEqual([
      { thinkingBudget: 1 },
      { thinkingLevel: 'minimal' },
    ]);
    expect(getGeminiThinkingConfig('gemini-3.5-flash-lite')).toEqual({
      thinkingBudget: 1,
    });

    succeedOnProbe = true;
    const recovered = await fetchGeminiWithThinkingFallback({
      fetchImpl,
      url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent',
      model: 'gemini-3.5-flash-lite',
      buildBody: (thinkingConfig) => ({
        generationConfig: thinkingConfig ? { thinkingConfig } : {},
      }),
    });

    expect(recovered.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(configs).toEqual([
      { thinkingBudget: 1 },
      { thinkingLevel: 'minimal' },
      { thinkingBudget: 1 },
      { thinkingLevel: 'minimal' },
    ]);
    expect(getGeminiThinkingConfig('gemini-3.5-flash-lite')).toEqual({
      thinkingLevel: 'minimal',
    });
  });

  it('retries HTTP 503 during thinking fallback and caches the successful thinking config', async () => {
    const configs: Array<GeminiThinkingConfig | undefined> = [];
    let callCount = 0;
    const fetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        generationConfig?: { thinkingConfig?: GeminiThinkingConfig };
      };
      configs.push(body.generationConfig?.thinkingConfig);
      callCount += 1;
      if (callCount === 1) {
        return jsonResponse(400, {
          error: { code: 400, message: 'Request contains an invalid argument.' },
        });
      }
      if (callCount === 2) {
        return jsonResponse(503, {
          error: { code: 503, status: 'UNAVAILABLE', message: 'high demand' },
        });
      }
      return jsonResponse(200, { ok: true });
    });

    const pending = fetchGeminiWithThinkingFallback({
      fetchImpl,
      url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:generateContent',
      model: 'gemini-3.5-flash',
      buildBody: (thinkingConfig) => ({
        generationConfig: thinkingConfig ? { thinkingConfig } : {},
      }),
    });

    await vi.advanceTimersByTimeAsync(5_000);
    const res = await pending;

    expect(res.status).toBe(200);
    expect(configs).toEqual([
      { thinkingBudget: 0 },
      { thinkingBudget: 1 },
      { thinkingBudget: 1 },
    ]);
    expect(getGeminiThinkingConfig('gemini-3.5-flash')).toEqual({
      thinkingBudget: 1,
    });
  });

  it('rejects promptly with AbortError when the caller aborts during retry delay', async () => {
    let markStarted: (() => void) | undefined;
    const fetchStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const fetchImpl = vi.fn(async () => {
      markStarted?.();
      return jsonResponse(503, { error: { code: 503, message: 'high demand' } });
    });
    const controller = new AbortController();

    const pending = fetchGeminiWithThinkingFallback({
      fetchImpl,
      url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent',
      model: 'gemini-2.0-flash',
      signal: controller.signal,
      buildBody: () => ({}),
    });

    await fetchStarted;
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('aborts a hung request after requestTimeoutMs and reports a timeout error', async () => {
    const fetchImpl = vi.fn<FetchLike>((_input, init) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const abortError = new Error('The operation was aborted.');
          abortError.name = 'AbortError';
          reject(abortError);
        });
      });
    });

    const pending = fetchGeminiWithThinkingFallback({
      fetchImpl,
      url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent',
      model: 'gemini-2.0-flash',
      requestTimeoutMs: 15_000,
      buildBody: () => ({}),
    });
    const assertion = expect(pending).rejects.toThrow(
      'Request timed out after 15000ms',
    );

    await vi.advanceTimersByTimeAsync(15_000);
    await assertion;
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('wires the 20s request timeout into GeminiFlash batch translation', async () => {
    const fetchImpl = vi.fn<FetchLike>((_input, init) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const abortError = new Error('The operation was aborted.');
          abortError.name = 'AbortError';
          reject(abortError);
        });
      });
    });
    const translator = createGeminiFlashTranslator({
      apiKey: 'gm-key',
      model: 'gemini-2.0-flash',
      fetchImpl,
    });

    const pending = translator.translateBatch(['Hello'], {
      sourceLang: 'en',
      targetLang: 'vi',
      contextLines: [],
    });
    const assertion = expect(pending).rejects.toThrow(
      'Request timed out after 20000ms',
    );

    await vi.advanceTimersByTimeAsync(20_000);
    await assertion;
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
