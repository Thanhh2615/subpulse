import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  classifyGeminiThinkingRejection,
  clearGeminiThinkingCache,
  fetchGeminiWithThinkingFallback,
  GEMINI_THINKING_CACHE_LIMIT,
  GEMINI_THINKING_MAX_ATTEMPTS,
  getGeminiThinkingConfig,
  markGeminiThinkingRejected,
  type GeminiThinkingConfig,
} from '../src/providers/gemini-thinking';

describe('gemini thinking fallback', () => {
  beforeEach(() => {
    clearGeminiThinkingCache();
  });

  it('classifies explicit thinking rejections, ambiguous 400s, and unrelated errors separately', () => {
    expect(
      classifyGeminiThinkingRejection(
        'Thinking budget is not supported for this model. Use thinking level instead.',
      ),
    ).toEqual({ kind: 'explicit', hint: 'requires-level' });

    expect(
      classifyGeminiThinkingRejection(
        'Thinking level MINIMAL is not supported for this model.',
      ),
    ).toEqual({ kind: 'explicit', hint: 'minimal-unsupported' });

    expect(classifyGeminiThinkingRejection('Request contains an invalid argument.')).toEqual({
      kind: 'ambiguous',
    });
    expect(classifyGeminiThinkingRejection('')).toEqual({ kind: 'ambiguous' });
    expect(
      classifyGeminiThinkingRejection('API key not valid. Please pass a valid API key.'),
    ).toBeUndefined();
    expect(
      classifyGeminiThinkingRejection('Invalid JSON payload received. Unknown name "foo".'),
    ).toEqual({ kind: 'ambiguous' });
    expect(
      classifyGeminiThinkingRejection('The request exceeded its token budget.'),
    ).toBeUndefined();
    expect(
      classifyGeminiThinkingRejection(
        'Thinking level MINIMAL was not found for this model.',
      ),
    ).toEqual({ kind: 'explicit', hint: 'minimal-unsupported' });
  });

  it('enables adaptive thinking for -latest flash aliases', () => {
    expect(getGeminiThinkingConfig('gemini-flash-lite-latest')).toEqual({
      thinkingBudget: 0,
    });
    expect(getGeminiThinkingConfig('models/gemini-flash-latest')).toEqual({
      thinkingBudget: 0,
    });
    expect(getGeminiThinkingConfig('gemini-2.0-flash')).toBeUndefined();

    markGeminiThinkingRejected(
      'gemini-flash-lite-latest',
      { thinkingBudget: 0 },
      'generic',
    );
    expect(getGeminiThinkingConfig('gemini-flash-lite-latest')).toEqual({
      thinkingBudget: 1,
    });
  });

  it('seeds gemini-3.5-flash-lite at thinkingBudget 1 on cold start and restores seed after cache clear', () => {
    expect(getGeminiThinkingConfig('gemini-3.5-flash-lite')).toEqual({
      thinkingBudget: 1,
    });
    expect(getGeminiThinkingConfig('models/GEMINI-3.5-FLASH-LITE')).toEqual({
      thinkingBudget: 1,
    });
    expect(getGeminiThinkingConfig('gemini-3.5-flash')).toEqual({
      thinkingBudget: 0,
    });

    markGeminiThinkingRejected(
      'gemini-3.5-flash-lite',
      { thinkingBudget: 1 },
      'generic',
    );
    expect(getGeminiThinkingConfig('gemini-3.5-flash-lite')).toEqual({
      thinkingLevel: 'minimal',
    });

    clearGeminiThinkingCache();
    expect(getGeminiThinkingConfig('gemini-3.5-flash-lite')).toEqual({
      thinkingBudget: 1,
    });
  });

  it('advances relative to the rejected config so duplicate rejection events stay on the same step', () => {
    markGeminiThinkingRejected('gemini-3.8-live', { thinkingBudget: 0 }, 'generic');
    markGeminiThinkingRejected('gemini-3.8-live', { thinkingBudget: 0 }, 'generic');
    expect(getGeminiThinkingConfig('gemini-3.8-live')).toEqual({ thinkingBudget: 1 });

    markGeminiThinkingRejected('gemini-3.8-live', { thinkingBudget: 1 }, 'requires-level');
    markGeminiThinkingRejected('gemini-3.8-live', { thinkingBudget: 1 }, 'requires-level');
    expect(getGeminiThinkingConfig('gemini-3.8-live')).toEqual({ thinkingLevel: 'minimal' });

    markGeminiThinkingRejected(
      'gemini-3.8-live',
      { thinkingLevel: 'minimal' },
      'minimal-unsupported',
    );
    expect(getGeminiThinkingConfig('gemini-3.8-live')).toEqual({ thinkingLevel: 'low' });

    markGeminiThinkingRejected('gemini-3.8-live', { thinkingLevel: 'low' }, 'generic');
    markGeminiThinkingRejected('gemini-3.8-live', { thinkingBudget: 0 }, 'generic');
    expect(getGeminiThinkingConfig('gemini-3.8-live')).toBeUndefined();
  });

  it('refreshes entries on read so cache eviction follows LRU order', () => {
    for (let i = 0; i < GEMINI_THINKING_CACHE_LIMIT; i += 1) {
      markGeminiThinkingRejected(`gemini-3.5-flash-${i}`, { thinkingBudget: 0 }, 'generic');
    }
    expect(getGeminiThinkingConfig('gemini-3.5-flash-0')).toEqual({ thinkingBudget: 1 });

    markGeminiThinkingRejected(
      `gemini-3.5-flash-${GEMINI_THINKING_CACHE_LIMIT}`,
      { thinkingBudget: 0 },
      'generic',
    );
    expect(getGeminiThinkingConfig('gemini-3.5-flash-0')).toEqual({ thinkingBudget: 1 });
    expect(getGeminiThinkingConfig('gemini-3.5-flash-1')).toEqual({ thinkingBudget: 0 });
  });

  it('probes one fallback for repeated ambiguous 400s without polluting shared cache', async () => {
    const configs: Array<GeminiThinkingConfig | undefined> = [];
    const fetchImpl = vi.fn(async () =>
      new Response(
        JSON.stringify({ error: { message: 'Request contains an invalid argument.' } }),
        { status: 400 },
      ),
    );

    const res = await fetchGeminiWithThinkingFallback({
      fetchImpl,
      url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:generateContent',
      model: 'gemini-3.5-flash',
      buildBody: (thinkingConfig) => {
        configs.push(thinkingConfig);
        return { generationConfig: thinkingConfig ? { thinkingConfig } : {} };
      },
    });

    expect(res.status).toBe(400);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(configs).toEqual([{ thinkingBudget: 0 }, { thinkingBudget: 1 }]);
    expect(getGeminiThinkingConfig('gemini-3.5-flash')).toEqual({ thinkingBudget: 0 });
  });

  it('does not retry non-thinking 400 errors', async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ error: { message: 'API key not valid.' } }), {
        status: 400,
      }),
    );

    const res = await fetchGeminiWithThinkingFallback({
      fetchImpl,
      url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent',
      model: 'gemini-3.5-flash-lite',
      buildBody: () => ({ generationConfig: {} }),
    });

    expect(res.status).toBe(400);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(getGeminiThinkingConfig('gemini-3.5-flash-lite')).toEqual({
      thinkingBudget: 1,
    });
  });

  it('walks every explicit fallback state and omits thinkingConfig after low is rejected', async () => {
    const configs: Array<GeminiThinkingConfig | undefined> = [];
    const responses = [
      { status: 400, message: 'Thinking budget is not supported for this model.' },
      { status: 400, message: 'Thinking budget is not supported for this model.' },
      { status: 400, message: 'Thinking level is not supported for this model.' },
      { status: 400, message: 'Thinking level LOW is not supported for this model.' },
      { status: 200, message: '' },
    ];
    let attempt = 0;
    const fetchImpl = vi.fn(async () => {
      const step = responses[attempt];
      attempt += 1;
      if (!step) {
        throw new Error('Unexpected fallback attempt');
      }
      if (step.status === 200) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: { message: step.message } }), {
        status: step.status,
      });
    });

    const res = await fetchGeminiWithThinkingFallback({
      fetchImpl,
      url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:generateContent',
      model: 'gemini-3.5-flash',
      buildBody: (thinkingConfig) => {
        configs.push(thinkingConfig);
        return { generationConfig: thinkingConfig ? { thinkingConfig } : {} };
      },
    });

    expect(res.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(GEMINI_THINKING_MAX_ATTEMPTS);
    expect(configs).toEqual([
      { thinkingBudget: 0 },
      { thinkingBudget: 1 },
      { thinkingLevel: 'minimal' },
      { thinkingLevel: 'low' },
      undefined,
    ]);
    expect(getGeminiThinkingConfig('gemini-3.5-flash')).toBeUndefined();
  });

  it('returns the final 400 when the explicit fallback chain is exhausted', async () => {
    const responses = [
      'Thinking budget is not supported for this model.',
      'Thinking budget is not supported for this model.',
      'Thinking level is not supported for this model.',
      'Thinking level LOW is not supported for this model.',
      'Thinking level LOW is not supported for this model.',
    ];
    let attempt = 0;
    const fetchImpl = vi.fn(async () => {
      const message = responses[attempt] ?? 'Unexpected attempt';
      attempt += 1;
      return new Response(JSON.stringify({ error: { message } }), { status: 400 });
    });

    const res = await fetchGeminiWithThinkingFallback({
      fetchImpl,
      url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:generateContent',
      model: 'gemini-3.5-flash',
      buildBody: (thinkingConfig) => ({
        generationConfig: thinkingConfig ? { thinkingConfig } : {},
      }),
    });

    expect(res.status).toBe(400);
    expect(fetchImpl).toHaveBeenCalledTimes(GEMINI_THINKING_MAX_ATTEMPTS);
    expect(attempt).toBe(GEMINI_THINKING_MAX_ATTEMPTS);
    expect(getGeminiThinkingConfig('gemini-3.5-flash')).toBeUndefined();
  });
});
