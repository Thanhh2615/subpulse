import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearGeminiThinkingCache } from '../src/providers/gemini-thinking';
import {
  type PartialParseResult,
  TranslatorHttpError,
  clearResolvedCompatModelCache,
  clearThinkingCompatCache,
  createGeminiFlashTranslator,
  createGoogleFreeTranslator,
  createOpenAICompatibleTranslator,
  createTextTranslator,
  parseIndexedTranslations,
  parseRetryAfterMs,
  translateBatchWithRecovery,
} from '../src/providers/text-translator';
import { sanitizeSettings } from '../src/shared/settings';

describe('TextTranslator adapters', () => {
  beforeEach(() => {
    clearResolvedCompatModelCache();
    clearThinkingCompatCache();
    clearGeminiThinkingCache();
  });
  it('translates batches via google-free and aligns array output cleanly', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify([
          [
            ['Xin chào thế giới\n[[SP_SEP_0]]\n', 'Hello world'],
            ['Hẹn gặp lại', 'See you later'],
          ],
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const translator = createGoogleFreeTranslator({ fetchImpl: fetchMock });
    const out = await translator.translateBatch(['Hello world', 'See you later'], {
      sourceLang: 'en',
      targetLang: 'vi',
      contextLines: [],
    });

    expect(out).toEqual(['Xin chào thế giới', 'Hẹn gặp lại']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('parses structured JSON translations from gemini-flash including context lines', async () => {
    let capturedBody = '';
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBody = typeof init?.body === 'string' ? init.body : '';
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  { text: JSON.stringify({ translations: ['Chào thám tử', 'Đi thôi'] }) },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const translator = createGeminiFlashTranslator({
      apiKey: 'gm-test-key',
      model: 'gemini-2.5-flash',
      fetchImpl: fetchMock,
    });

    const out = await translator.translateBatch(['Hello detective', "Let's go"], {
      sourceLang: 'en',
      targetLang: 'vi',
      contextLines: ['Previously on the rooftop'],
    });

    expect(out).toEqual(['Chào thám tử', 'Đi thôi']);
    expect(capturedBody).toContain('Previously on the rooftop');
  });

  it('sends seeded thinkingBudget 1 for gemini-3.5-flash-lite batch translation without HTTP 400 probe', async () => {
    const budgets: Array<number | undefined> = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        generationConfig?: { thinkingConfig?: { thinkingBudget?: number } };
      };
      budgets.push(body.generationConfig?.thinkingConfig?.thinkingBudget);
      if (body.generationConfig?.thinkingConfig?.thinkingBudget !== 1) {
        return new Response(
          JSON.stringify({
            error: {
              code: 400,
              message: 'Request contains an invalid argument.',
              status: 'INVALID_ARGUMENT',
            },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ text: JSON.stringify({ translations: ['Xin chào'] }) }],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const translator = createGeminiFlashTranslator({
      apiKey: 'gm-key',
      model: 'gemini-3.5-flash-lite',
      fetchImpl: fetchMock,
    });

    const out = await translator.translateBatch(['Hello'], {
      sourceLang: 'en',
      targetLang: 'vi',
      contextLines: [],
    });
    expect(out).toEqual(['Xin chào']);
    expect(budgets).toEqual([1]);

    const cached = await translator.translateBatch(['Bye'], {
      sourceLang: 'en',
      targetLang: 'vi',
      contextLines: [],
    });
    expect(cached).toEqual(['Xin chào']);
    expect(budgets).toEqual([1, 1]);
  });

  it('sends seeded thinkingBudget 1 for gemini-3.5-flash-lite streaming translation without HTTP 400 probe', async () => {
    const encoder = new TextEncoder();
    const budgets: Array<number | undefined> = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        generationConfig?: { thinkingConfig?: { thinkingBudget?: number } };
      };
      budgets.push(body.generationConfig?.thinkingConfig?.thinkingBudget);
      if (body.generationConfig?.thinkingConfig?.thinkingBudget !== 1) {
        return new Response(
          JSON.stringify({
            error: { code: 400, message: 'Request contains an invalid argument.' },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                'data: {"candidates":[{"content":{"parts":[{"text":"Xin "}]}}]}\n\n',
              ),
            );
            controller.enqueue(
              encoder.encode(
                'data: {"candidates":[{"content":{"parts":[{"text":"chào"}]}}]}\n\n',
              ),
            );
            controller.close();
          },
        }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );
    });

    const translator = createGeminiFlashTranslator({
      apiKey: 'gm-key',
      model: 'gemini-3.5-flash-lite',
      fetchImpl: fetchMock,
    });
    const partials: string[] = [];
    const out = await translator.translateStream?.(
      'Hello',
      { sourceLang: 'en', targetLang: 'vi', contextLines: [] },
      (partial) => partials.push(partial),
    );
    expect(out).toBe('Xin chào');
    expect(partials).toEqual(['Xin', 'Xin chào']);
    expect(budgets).toEqual([1]);
  });

  it('retries gemini-3.5-flash batch translation with thinkingBudget 1 when budget 0 is rejected with HTTP 400', async () => {
    const budgets: Array<number | undefined> = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        generationConfig?: { thinkingConfig?: { thinkingBudget?: number } };
      };
      budgets.push(body.generationConfig?.thinkingConfig?.thinkingBudget);
      if (body.generationConfig?.thinkingConfig?.thinkingBudget === 0) {
        return new Response(
          JSON.stringify({
            error: {
              code: 400,
              message: 'Request contains an invalid argument.',
              status: 'INVALID_ARGUMENT',
            },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ text: JSON.stringify({ translations: ['Xin chào'] }) }],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const translator = createGeminiFlashTranslator({
      apiKey: 'gm-key',
      model: 'gemini-3.5-flash',
      fetchImpl: fetchMock,
    });

    const out = await translator.translateBatch(['Hello'], {
      sourceLang: 'en',
      targetLang: 'vi',
      contextLines: [],
    });
    expect(out).toEqual(['Xin chào']);
    expect(budgets).toEqual([0, 1]);
  });

  it('supports openai-compatible endpoint (Groq/OpenAI/Ollama) and rejects auth errors cleanly', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              { message: { content: '{"translations":["Tôi hiểu rồi"]}' } },
            ],
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(new Response('Unauthorized', { status: 401 }));

    const translator = createOpenAICompatibleTranslator({
      baseUrl: 'https://api.groq.com/openai/v1',
      apiKey: 'gsk-test',
      model: 'llama-3.1-8b-instant',
      fetchImpl: fetchMock,
    });

    const ok = await translator.translateBatch(['I understand'], {
      sourceLang: 'en',
      targetLang: 'vi',
      contextLines: [],
    });
    expect(ok).toEqual(['Tôi hiểu rồi']);

    await expect(
      translator.translateBatch(['Next line'], {
        sourceLang: 'en',
        targetLang: 'vi',
        contextLines: [],
      }),
    ).rejects.toThrow(/401/);
  });

  it('falls back gracefully or selects configured translator via factory', async () => {
    const settings = sanitizeSettings({
      textTranslator: 'google-free',
    });
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify([[['Xin chào', 'Hello']]]), { status: 200 }),
    );
    const translator = createTextTranslator(settings, { fetchImpl: fetchMock });
    const out = await translator.translateBatch(['Hello'], {
      sourceLang: 'en',
      targetLang: 'vi',
      contextLines: [],
      contextPairs: [{ original: 'Hi', translated: 'Chào' }],
      translationContext: {
        promptPreset: 'anime',
        customSystemPrompt: 'Ignored safely by google-free',
        glossaryText: 'Senpai = Tiền bối',
        autoPageContext: true,
        contextWindowSize: 4,
        pageContext: { title: 'Anime Episode 1' },
      },
    });
    expect(out).toEqual(['Xin chào']);
  });

  it('routes static preset/glossary/metadata to systemInstruction (Gemini) and system message (OpenAI) while sliding bilingual pairs in user message', async () => {
    const oaiBodies: Array<{ messages: Array<{ role: string; content: string }> }> = [];
    const oaiFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
        messages: Array<{ role: string; content: string }>;
      };
      oaiBodies.push(parsed);
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ translations: ['Đi thôi sư huynh'] }) } }],
        }),
        { status: 200 },
      );
    });

    const settings = sanitizeSettings({
      textTranslator: 'openai-compatible',
      promptPreset: 'historical',
      customSystemPrompt: 'Luôn giữ xưng hô sư huynh - sư đệ.',
      glossaryText: '韩立 = Hàn Lập\n筑基期 = Trúc Cơ kỳ',
      autoPageContext: true,
      contextWindowSize: 4,
      keys: {
        openaiCompatibleBaseUrl: 'http://localhost:8080/v1',
        openaiCompatibleApiKey: 'test-compat-key',
        openaiCompatibleModel: 'deepseek-v4.1-flash-sg',
      },
    });

    const oaiTranslator = createTextTranslator(settings, {
      fetchImpl: oaiFetch,
      pageContext: { title: 'Phàm Nhân Tu Tiên Tập 12 - YouTube' },
    });

    await oaiTranslator.translateBatch(['走吧师兄'], {
      sourceLang: 'zh',
      targetLang: 'vi',
      contextLines: ['前面危险'],
      contextPairs: [{ original: '前面危险', translated: 'Phía trước nguy hiểm' }],
    });

    await oaiTranslator.translateBatch(['小心陷阱'], {
      sourceLang: 'zh',
      targetLang: 'vi',
      contextLines: ['走吧师兄'],
      contextPairs: [{ original: '走吧师兄', translated: 'Đi thôi sư huynh' }],
    });

    expect(oaiBodies).toHaveLength(2);
    expect(oaiBodies[0]?.messages[0]?.role).toBe('system');
    expect(oaiBodies[0]?.messages[0]?.content).toBe(oaiBodies[1]?.messages[0]?.content);
    expect(oaiBodies[0]?.messages[0]?.content).toContain('Sino-Vietnamese');
    expect(oaiBodies[0]?.messages[0]?.content).toContain('Luôn giữ xưng hô sư huynh - sư đệ.');
    expect(oaiBodies[0]?.messages[0]?.content).toContain('韩立 => Hàn Lập');
    expect(oaiBodies[0]?.messages[0]?.content).toContain('<video_metadata>');
    expect(oaiBodies[0]?.messages[0]?.content).toContain('Phàm Nhân Tu Tiên Tập 12');
    expect(oaiBodies[0]?.messages[1]?.content).toContain('前面危险 -> Phía trước nguy hiểm');
    expect(oaiBodies[1]?.messages[1]?.content).toContain('走吧师兄 -> Đi thôi sư huynh');

    let geminiPayload = '';
    const geminiFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      geminiPayload = typeof init?.body === 'string' ? init.body : '';
      return new Response(
        JSON.stringify({
          candidates: [
            { content: { parts: [{ text: JSON.stringify({ translations: ['Lãnh Địa Triển Khai!'] }) }] } },
          ],
        }),
        { status: 200 },
      );
    });

    const geminiTranslator = createGeminiFlashTranslator({
      apiKey: 'gm-key',
      model: 'gemini-2.5-flash',
      fetchImpl: geminiFetch,
      translationContext: {
        promptPreset: 'anime',
        customSystemPrompt: 'Giữ tên chiêu thức.',
        glossaryText: '領域展開 = Lãnh Địa Triển Khai',
        autoPageContext: true,
        contextWindowSize: 4,
        pageContext: { title: 'Jujutsu Kaisen' },
      },
    });

    const geminiOut = await geminiTranslator.translateBatch(['領域展開！'], {
      sourceLang: 'ja',
      targetLang: 'vi',
      contextLines: ['来い'],
      contextPairs: [{ original: '来い', translated: 'Lại đây' }],
    });
    expect(geminiOut).toEqual(['Lãnh Địa Triển Khai!']);
    const parsedGemini = JSON.parse(geminiPayload) as {
      systemInstruction?: { parts?: Array<{ text?: string }> };
      contents?: Array<{ parts?: Array<{ text?: string }> }>;
    };
    const sysText = parsedGemini.systemInstruction?.parts?.[0]?.text ?? '';
    const userText = parsedGemini.contents?.[0]?.parts?.[0]?.text ?? '';
    expect(sysText).toContain('Lãnh Địa Triển Khai');
    expect(sysText).toContain('Jujutsu Kaisen');
    expect(userText).toContain('来い -> Lại đây');
  });

  it('auto-discovers ranked OpenAI-Compatible model on HTTP 404, caches fallback, and surfaces upstream error detail on failure', async () => {
    const requestedModels: string[] = [];
    const recoveryFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/models')) {
        return new Response(
          JSON.stringify({
            data: [
              { id: 'big-pickle' },
              { id: 'deepseek-v4.1-flash-free' },
              { id: 'deepseek-v4.1-flash-sg' },
            ],
          }),
          { status: 200 },
        );
      }

      const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string };
      requestedModels.push(body.model ?? '');
      if (body.model === 'llama-3.1-8b-instant') {
        return new Response(
          JSON.stringify({
            error: {
              message: 'model "llama-3.1-8b-instant" was not found in the upstream model catalog',
            },
          }),
          { status: 404 },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"translations":["Đã khôi phục"]}' } }],
        }),
        { status: 200 },
      );
    });

    const translator = createOpenAICompatibleTranslator({
      baseUrl: 'http://localhost:8080/v1',
      apiKey: 'sk-local',
      model: 'llama-3.1-8b-instant',
      fetchImpl: recoveryFetch,
    });

    const first = await translator.translateBatch(['Recovered'], {
      sourceLang: 'en',
      targetLang: 'vi',
      contextLines: [],
    });
    expect(first).toEqual(['Đã khôi phục']);
    expect(requestedModels).toEqual(['llama-3.1-8b-instant', 'deepseek-v4.1-flash-sg']);

    // Second batch reuses cached resolved model directly without another 404 round trip
    const second = await translator.translateBatch(['Next line'], {
      sourceLang: 'en',
      targetLang: 'vi',
      contextLines: [],
    });
    expect(second).toEqual(['Đã khôi phục']);
    expect(requestedModels).toEqual([
      'llama-3.1-8b-instant',
      'deepseek-v4.1-flash-sg',
      'deepseek-v4.1-flash-sg',
    ]);

    // Unrecoverable 404 or 429 includes upstream JSON error detail in thrown error message
    clearResolvedCompatModelCache();
    const failingFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: { message: 'model "missing-id" was not found in catalog' } }),
          { status: 404 },
        ),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [] }), { status: 200 }));

    const failingTranslator = createOpenAICompatibleTranslator({
      baseUrl: 'http://localhost:8080/v1',
      apiKey: 'sk-local',
      model: 'missing-id',
      fetchImpl: failingFetch,
    });

    await expect(
      failingTranslator.translateBatch(['Test'], {
        sourceLang: 'en',
        targetLang: 'vi',
        contextLines: [],
      }),
    ).rejects.toThrow(/missing-id.*not found in catalog/);
  });

  it('tries up to 3 fallback candidates across 404/429 without caching failed models, evicts stale cache on 429, and never retries 401/403', async () => {
    const requested: string[] = [];
    let staleMode = false;

    const multiFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/models')) {
        return new Response(
          JSON.stringify({
            data: [
              { id: 'deepseek-v4.1-flash-sg' },
              { id: 'deepseek-v4.1-flash' },
              { id: 'gpt-4o-mini' },
            ],
          }),
          { status: 200 },
        );
      }

      const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string };
      const m = body.model ?? '';
      requested.push(m);

      if (m === 'missing-model') {
        return new Response(
          JSON.stringify({ error: { message: 'model not found' } }),
          { status: 404 },
        );
      }
      if (m === 'deepseek-v4.1-flash-sg') {
        if (!staleMode && requested.filter((x) => x === m).length === 1) {
          // Fail candidate #1 on initial discovery so candidate #2 is tried and cached instead
          return new Response(
            JSON.stringify({ error: { message: 'rate limited sg' } }),
            { status: 429 },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: '{"translations":["Từ sg"]}' } }],
          }),
          { status: 200 },
        );
      }
      if (m === 'deepseek-v4.1-flash') {
        if (staleMode) {
          return new Response(
            JSON.stringify({ error: { message: 'all Command Code accounts are rate limited' } }),
            { status: 429 },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: '{"translations":["Từ flash"]}' } }],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ error: { message: 'fallback ok' } }), { status: 500 });
    });

    const translator = createOpenAICompatibleTranslator({
      baseUrl: 'http://localhost:8080/v1',
      apiKey: 'sk-local',
      model: 'missing-model',
      fetchImpl: multiFetch,
    });

    const out1 = await translator.translateBatch(['One'], {
      sourceLang: 'en',
      targetLang: 'vi',
      contextLines: [],
    });
    expect(out1).toEqual(['Từ flash']);
    expect(requested).toEqual(['missing-model', 'deepseek-v4.1-flash-sg', 'deepseek-v4.1-flash']);

    // Now cached model `deepseek-v4.1-flash` becomes 429 -> evicts cache and fails over to `deepseek-v4.1-flash-sg`
    staleMode = true;
    const out2 = await translator.translateBatch(['Two'], {
      sourceLang: 'en',
      targetLang: 'vi',
      contextLines: [],
    });
    expect(out2).toEqual(['Từ sg']);

    // Auth rejection (401/403) must NOT query /models or retry candidates
    let authModelsCalled = false;
    const authFetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/models')) {
        authModelsCalled = true;
      }
      return new Response(JSON.stringify({ error: { message: 'Invalid API key' } }), {
        status: 401,
      });
    });

    const authTranslator = createOpenAICompatibleTranslator({
      baseUrl: 'https://api.example/v1',
      apiKey: 'bad-key',
      model: 'gpt-4o-mini',
      fetchImpl: authFetch,
    });

    await expect(
      authTranslator.translateBatch(['Three'], {
        sourceLang: 'en',
        targetLang: 'vi',
        contextLines: [],
      }),
    ).rejects.toThrow(/401.*Invalid API key/);
    expect(authModelsCalled).toBe(false);
  });

  it('parses Retry-After seconds and HTTP-dates clamped to [500, 60_000] and throws TranslatorHttpError with status and retryAfterMs', async () => {
    expect(parseRetryAfterMs(null)).toBeUndefined();
    expect(parseRetryAfterMs('')).toBeUndefined();
    expect(parseRetryAfterMs('invalid-value')).toBeUndefined();
    expect(parseRetryAfterMs('-5')).toBeUndefined();
    expect(parseRetryAfterMs('0')).toBe(500);
    expect(parseRetryAfterMs('0.2')).toBe(500);
    expect(parseRetryAfterMs('5')).toBe(5000);
    expect(parseRetryAfterMs('120')).toBe(60_000);

    const baseNow = Date.parse('Wed, 21 Oct 2026 07:28:00 GMT');
    expect(parseRetryAfterMs('Wed, 21 Oct 2026 07:28:15 GMT', baseNow)).toBe(15_000);
    expect(parseRetryAfterMs('Wed, 21 Oct 2026 07:35:00 GMT', baseNow)).toBe(60_000);
    expect(parseRetryAfterMs('Wed, 21 Oct 2026 07:27:55 GMT', baseNow)).toBe(500);

    const geminiFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: 'Quota exceeded' } }), {
          status: 429,
          headers: { 'Retry-After': '12' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: 'Backend down' } }), {
          status: 500,
        }),
      );

    const gemini = createGeminiFlashTranslator({
      apiKey: 'gm-key',
      model: 'gemini-2.5-flash',
      fetchImpl: geminiFetch,
    });

    let err429: unknown;
    try {
      await gemini.translateBatch(['Hello'], {
        sourceLang: 'en',
        targetLang: 'vi',
        contextLines: [],
      });
    } catch (e) {
      err429 = e;
    }
    expect(err429).toBeInstanceOf(TranslatorHttpError);
    if (err429 instanceof TranslatorHttpError) {
      expect(err429.status).toBe(429);
      expect(err429.retryAfterMs).toBe(12_000);
      expect(err429.message).toMatch(/^\[SubPulse:GeminiFlash\] HTTP 429/);
    }

    let err500: unknown;
    try {
      await gemini.translateBatch(['Hello'], {
        sourceLang: 'en',
        targetLang: 'vi',
        contextLines: [],
      });
    } catch (e) {
      err500 = e;
    }
    expect(err500).toBeInstanceOf(TranslatorHttpError);
    if (err500 instanceof TranslatorHttpError) {
      expect(err500.status).toBe(500);
      expect(err500.retryAfterMs).toBeUndefined();
      expect(err500.message).toMatch(/^\[SubPulse:GeminiFlash\] HTTP 500/);
    }

    const oaiFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: 'Too many requests' } }), {
          status: 429,
          headers: { 'retry-after': '18' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: [{ id: 'gpt-4o-mini' }] }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: 'Fallback also limited' } }), {
          status: 429,
          headers: { 'retry-after': '9' },
        }),
      );

    const oai = createOpenAICompatibleTranslator({
      baseUrl: 'https://api.example/v1',
      apiKey: 'oai-key',
      model: 'llama-3.1-8b-instant',
      fetchImpl: oaiFetch,
    });

    let oaiErr: unknown;
    try {
      await oai.translateBatch(['Hi'], {
        sourceLang: 'en',
        targetLang: 'vi',
        contextLines: [],
      });
    } catch (e) {
      oaiErr = e;
    }
    expect(oaiErr).toBeInstanceOf(TranslatorHttpError);
    if (oaiErr instanceof TranslatorHttpError) {
      expect(oaiErr.status).toBe(429);
      expect(oaiErr.retryAfterMs).toBe(9000);
      expect(oaiErr.message).toMatch(/^\[SubPulse:OpenAICompat\] HTTP 429/);
    }
  });

  it('suppresses thinking tokens on Gemini 2.5/3 and OpenAI-Compatible reasoning models, caches HTTP 400 rejections in LRU(32), and retries once without reasoning_effort', async () => {
    const geminiGenConfigs: Array<Record<string, unknown>> = [];
    const geminiFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as {
        generationConfig?: Record<string, unknown>;
      };
      geminiGenConfigs.push(parsed.generationConfig ?? {});
      return new Response(
        JSON.stringify({
          candidates: [
            { content: { parts: [{ text: JSON.stringify({ translations: ['Xin chào'] }) }] } },
          ],
        }),
        { status: 200 },
      );
    });

    for (const model of ['gemini-2.5-flash', 'gemini-3-flash-preview', 'gemini-2.0-flash']) {
      const t = createGeminiFlashTranslator({
        apiKey: 'gm-key',
        model,
        fetchImpl: geminiFetch,
      });
      await t.translateBatch(['Hello'], {
        sourceLang: 'en',
        targetLang: 'vi',
        contextLines: [],
      });
    }

    expect(geminiGenConfigs[0]).toMatchObject({ thinkingConfig: { thinkingBudget: 0 } });
    expect(geminiGenConfigs[1]).toMatchObject({ thinkingConfig: { thinkingBudget: 0 } });
    expect(geminiGenConfigs[2]).not.toHaveProperty('thinkingConfig');

    const sentBodies: Array<Record<string, unknown>> = [];
    let reject400 = true;
    const oaiFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      sentBodies.push(body);
      if (reject400 && 'reasoning_effort' in body) {
        return new Response(
          JSON.stringify({ error: { message: 'Unknown field reasoning_effort' } }),
          { status: 400 },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ translations: ['Xong'] }) } }],
        }),
        { status: 200 },
      );
    });

    // Model matching reasoning regex -> tries with reasoning_effort='none', gets 400, caches baseUrl|model, retries once without it
    const reasoningTranslator = createOpenAICompatibleTranslator({
      baseUrl: 'http://proxy.local/v1/',
      apiKey: 'sk-test',
      model: 'deepseek-r1',
      fetchImpl: oaiFetch,
    });

    const res1 = await reasoningTranslator.translateBatch(['Done'], {
      sourceLang: 'en',
      targetLang: 'vi',
      contextLines: [],
    });
    expect(res1).toEqual(['Xong']);
    expect(sentBodies).toHaveLength(2);
    expect(sentBodies[0]?.reasoning_effort).toBe('none');
    expect('reasoning_effort' in (sentBodies[1] ?? {})).toBe(false);

    // Second call on cached baseUrl|model skips reasoning_effort immediately (1 call)
    const res2 = await reasoningTranslator.translateBatch(['Again'], {
      sourceLang: 'en',
      targetLang: 'vi',
      contextLines: [],
    });
    expect(res2).toEqual(['Xong']);
    expect(sentBodies).toHaveLength(3);
    expect('reasoning_effort' in (sentBodies[2] ?? {})).toBe(false);

    // Clearing cache re-enables reasoning_effort
    clearThinkingCompatCache();
    reject400 = false;
    await reasoningTranslator.translateBatch(['Third'], {
      sourceLang: 'en',
      targetLang: 'vi',
      contextLines: [],
    });
    expect(sentBodies[3]?.reasoning_effort).toBe('none');

    // Arbitrary non-regex model (e.g. openrouter/free) also sends reasoning_effort='none' by default on stream
    clearThinkingCompatCache();
    const openRouterBodies: Array<Record<string, unknown>> = [];
    const openRouterFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      openRouterBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return new Response(
        'data: {"choices":[{"delta":{"content":"Chào buổi sáng"}}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );
    });
    const openRouter = createOpenAICompatibleTranslator({
      baseUrl: 'http://proxy.local/v1',
      apiKey: 'sk-test',
      model: 'openrouter/free',
      fetchImpl: openRouterFetch,
    });
    const streamed = await openRouter.translateStream?.('おはようございます', {
      sourceLang: 'ja',
      targetLang: 'vi',
      contextLines: [],
    });
    expect(streamed).toBe('Chào buổi sáng');
    expect(openRouterBodies).toHaveLength(1);
    expect(openRouterBodies[0]?.reasoning_effort).toBe('none');

    // Model returning HTTP 400 on bad payload retries once without reasoning_effort, caches rejection, and propagates 400
    clearThinkingCompatCache();
    const badBodies: Array<Record<string, unknown>> = [];
    const badPayloadFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      badBodies.push(body);
      return new Response(JSON.stringify({ error: { message: 'Bad payload' } }), { status: 400 });
    });
    const llama = createOpenAICompatibleTranslator({
      baseUrl: 'http://proxy.local/v1',
      apiKey: 'sk-test',
      model: 'llama-3.1-8b-instant',
      fetchImpl: badPayloadFetch,
    });
    await expect(
      llama.translateBatch(['Fail'], {
        sourceLang: 'en',
        targetLang: 'vi',
        contextLines: [],
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect(badBodies).toHaveLength(2);
    expect(badBodies[0]?.reasoning_effort).toBe('none');
    expect('reasoning_effort' in (badBodies[1] ?? {})).toBe(false);
    await expect(
      llama.translateBatch(['Fail again'], {
        sourceLang: 'en',
        targetLang: 'vi',
        contextLines: [],
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect(badBodies).toHaveLength(3);
    expect('reasoning_effort' in (badBodies[2] ?? {})).toBe(false);

    // LRU cap 32: populate 32 models (m0..m31), add m32 -> evicts m0
    clearThinkingCompatCache();
    const lruBodies: Array<{ model: unknown; hasEffort: boolean }> = [];
    const lruFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      const hasEffort = 'reasoning_effort' in body;
      lruBodies.push({ model: body.model, hasEffort });
      if (hasEffort) {
        return new Response(JSON.stringify({ error: { message: 'unsupported' } }), { status: 400 });
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { content: '{"translations":["Ok"]}' } }] }),
        { status: 200 },
      );
    });

    for (let i = 0; i < 33; i += 1) {
      const tr = createOpenAICompatibleTranslator({
        baseUrl: 'http://lru.local/v1',
        apiKey: 'sk-test',
        model: `qwen-model-${i}`,
        fetchImpl: lruFetch,
      });
      await tr.translateBatch(['Hi'], { sourceLang: 'en', targetLang: 'vi', contextLines: [] });
    }
    const beforeCheckLen = lruBodies.length;
    // m1 is still cached (no reasoning_effort sent); m0 was evicted (reasoning_effort sent -> 400 -> retry)
    const m1 = createOpenAICompatibleTranslator({
      baseUrl: 'http://lru.local/v1',
      apiKey: 'sk-test',
      model: 'qwen-model-1',
      fetchImpl: lruFetch,
    });
    await m1.translateBatch(['Check m1'], { sourceLang: 'en', targetLang: 'vi', contextLines: [] });
    expect(lruBodies.length).toBe(beforeCheckLen + 1);
    expect(lruBodies[beforeCheckLen]?.hasEffort).toBe(false);

    const m0 = createOpenAICompatibleTranslator({
      baseUrl: 'http://lru.local/v1',
      apiKey: 'sk-test',
      model: 'qwen-model-0',
      fetchImpl: lruFetch,
    });
    await m0.translateBatch(['Check m0'], { sourceLang: 'en', targetLang: 'vi', contextLines: [] });
    expect(lruBodies.length).toBe(beforeCheckLen + 3);
    expect(lruBodies[beforeCheckLen + 1]?.hasEffort).toBe(true);
    expect(lruBodies[beforeCheckLen + 2]?.hasEffort).toBe(false);
  });

  it('parses all 4 indexed/legacy JSON shapes, strips fences/prose, and ignores duplicate/out-of-range/empty IDs', () => {
    const shapeA: PartialParseResult = parseIndexedTranslations(
      'Here is your result:\n```json\n{"translations":{"0":"Xin chào {bạn}","1":"Tạm biệt"}}\n```\nDone!',
      2,
    );
    expect(Array.from(shapeA.resolved.entries())).toEqual([
      [0, 'Xin chào {bạn}'],
      [1, 'Tạm biệt'],
    ]);
    expect(shapeA.missingIndices).toEqual([]);

    const shapeB = parseIndexedTranslations(
      'Note [1]: {"0":"Dòng một","2":"Dòng ba","": "rỗng","-1":"âm","5":"lố"}',
      3,
    );
    expect(Array.from(shapeB.resolved.entries())).toEqual([
      [0, 'Dòng một'],
      [2, 'Dòng ba'],
    ]);
    expect(shapeB.missingIndices).toEqual([1]);

    const shapeC = parseIndexedTranslations(
      JSON.stringify({
        items: [
          { id: 0, t: 'Thứ nhất' },
          { id: 0, t: 'Trùng lặp bị bỏ qua' },
          { id: '1', text: 'Thứ hai' },
          { id: 2, translation: 'Thứ ba' },
          { id: '', t: 'ID rỗng' },
          { id: 9, t: 'Ngoài phạm vi' },
        ],
      }),
      3,
    );
    expect(Array.from(shapeC.resolved.entries())).toEqual([
      [0, 'Thứ nhất'],
      [1, 'Thứ hai'],
      [2, 'Thứ ba'],
    ]);
    expect(shapeC.missingIndices).toEqual([]);

    const shapeD = parseIndexedTranslations('Output: ["A", "B"]', 2);
    expect(Array.from(shapeD.resolved.entries())).toEqual([
      [0, 'A'],
      [1, 'B'],
    ]);
    expect(shapeD.missingIndices).toEqual([]);

    // Legacy array length mismatch on multi-item batch is rejected safely for binary split
    const misaligned = parseIndexedTranslations('{"translations":["Chỉ một"]}', 3);
    expect(misaligned.resolved.size).toBe(0);
    expect(misaligned.missingIndices).toEqual([0, 1, 2]);
  });

  it('recovers missing indices via partial retry, binary-splits on MAX_TOKENS/length up to depth 3, preserves KV-cache across batch size 1..N, and rejects broken single-item JSON', async () => {
    // 1) KV-cache invariant across batch size 1 vs 3 + partial rescue on GeminiFlash
    const geminiBodies: Array<{
      system: string;
      user: string;
    }> = [];
    const geminiFetch = vi
      .fn()
      .mockImplementation(async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          systemInstruction?: { parts?: Array<{ text?: string }> };
          contents?: Array<{ parts?: Array<{ text?: string }> }>;
        };
        geminiBodies.push({
          system: body.systemInstruction?.parts?.[0]?.text ?? '',
          user: body.contents?.[0]?.parts?.[0]?.text ?? '',
        });
        const callIdx = geminiBodies.length;
        if (callIdx === 1) {
          // Batch of 3 drops key "1" -> partial rescue keeps "0" & "2", retries ONLY ["Two"]
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  finishReason: 'STOP',
                  content: {
                    parts: [{ text: JSON.stringify({ translations: { '0': 'Một', '2': 'Ba' } }) }],
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            candidates: [
              {
                finishReason: 'STOP',
                content: { parts: [{ text: JSON.stringify({ translations: { '0': 'Hai' } }) }] },
              },
            ],
          }),
          { status: 200 },
        );
      });

    const gemini = createGeminiFlashTranslator({
      apiKey: 'gm-key',
      model: 'gemini-2.5-flash',
      translationContext: {
        promptPreset: 'cinema',
        customSystemPrompt: '',
        glossaryText: '',
        autoPageContext: false,
        contextWindowSize: 4,
      },
      fetchImpl: geminiFetch,
    });

    const rescued = await gemini.translateBatch(['One', 'Two', 'Three'], {
      sourceLang: 'en',
      targetLang: 'vi',
      contextLines: [],
    });
    expect(rescued).toEqual(['Một', 'Hai', 'Ba']);
    expect(geminiBodies).toHaveLength(2);
    // Batch of 3 and batch of 1 (retry) MUST keep byte-identical systemInstruction and use indexed object
    expect(geminiBodies[0]?.system).toBe(geminiBodies[1]?.system);
    expect(geminiBodies[0]?.user).toContain(JSON.stringify({ '0': 'One', '1': 'Two', '2': 'Three' }));
    expect(geminiBodies[1]?.user).toContain(JSON.stringify({ '0': 'Two' }));

    // 2) MAX_TOKENS binary split on GeminiFlash (4 -> 2 + 2)
    const splitGeminiFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            candidates: [
              {
                finishReason: 'MAX_TOKENS',
                content: { parts: [{ text: '{"translations":{"0":"A","1":"B' }] },
              },
            ],
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            candidates: [
              {
                finishReason: 'STOP',
                content: { parts: [{ text: JSON.stringify({ translations: { '0': 'A', '1': 'B' } }) }] },
              },
            ],
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            candidates: [
              {
                finishReason: 'STOP',
                content: { parts: [{ text: JSON.stringify({ translations: { '0': 'C', '1': 'D' } }) }] },
              },
            ],
          }),
          { status: 200 },
        ),
      );

    const splitGemini = createGeminiFlashTranslator({
      apiKey: 'gm-key',
      model: 'gemini-2.5-flash',
      fetchImpl: splitGeminiFetch,
    });
    const splitOut = await splitGemini.translateBatch(['A0', 'B0', 'C0', 'D0'], {
      sourceLang: 'en',
      targetLang: 'vi',
      contextLines: [],
    });
    expect(splitOut).toEqual(['A', 'B', 'C', 'D']);
    expect(splitGeminiFetch).toHaveBeenCalledTimes(3);

    // 3) OpenAI finish_reason === 'length' binary split (3 -> ceil(3/2)=2 + 1) + KV-cache across len 3 and len 1
    const oaiCaptured: Array<{ system: string; user: string }> = [];
    const oaiFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as {
        messages: Array<{ role: string; content: string }>;
      };
      oaiCaptured.push({
        system: parsed.messages[0]?.content ?? '',
        user: parsed.messages[1]?.content ?? '',
      });
      const n = oaiCaptured.length;
      if (n === 1) {
        return new Response(
          JSON.stringify({
            choices: [{ finish_reason: 'length', message: { content: '{"translations":{"0":"Một"' } }],
          }),
          { status: 200 },
        );
      }
      if (n === 2) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: { content: JSON.stringify({ translations: { '0': 'Một', '1': 'Hai' } }) },
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { content: 'Ba' } }],
        }),
        { status: 200 },
      );
    });

    const oaiSplit = createOpenAICompatibleTranslator({
      baseUrl: 'http://localhost:8080/v1',
      apiKey: 'sk-test',
      model: 'gpt-4o-mini',
      fetchImpl: oaiFetch,
    });
    const oaiRes = await oaiSplit.translateBatch(['One', 'Two', 'Three'], {
      sourceLang: 'en',
      targetLang: 'vi',
      contextLines: [],
    });
    expect(oaiRes).toEqual(['Một', 'Hai', 'Ba']);
    expect(oaiCaptured[0]?.system).toBe(oaiCaptured[2]?.system);
    expect(oaiCaptured[2]?.user).toContain(JSON.stringify({ '0': 'Three' }));

    // Single-item plain text fallback succeeds while broken '{' JSON throws alignment error
    await expect(
      translateBatchWithRecovery(
        ['Single'],
        { sourceLang: 'en', targetLang: 'vi', contextLines: [] },
        async () => ({ rawText: '  Chỉ một dòng  ', truncated: false }),
        0,
        'GeminiFlash',
      ),
    ).resolves.toEqual(['Chỉ một dòng']);

    await expect(
      translateBatchWithRecovery(
        ['Single'],
        { sourceLang: 'en', targetLang: 'vi', contextLines: [] },
        async () => ({ rawText: '{"translations":{"0":"broken', truncated: true }),
        0,
        'GeminiFlash',
      ),
    ).rejects.toThrow('[SubPulse:GeminiFlash] Invalid JSON response alignment');

    const sixteen = Array.from({ length: 16 }, (_, i) => `L${i}`);
    let callsAtDepthCap = 0;
    await expect(
      translateBatchWithRecovery(
        sixteen,
        { sourceLang: 'en', targetLang: 'vi', contextLines: [] },
        async () => {
          callsAtDepthCap += 1;
          return { rawText: '{"broken', truncated: true };
        },
        0,
        'OpenAICompat',
      ),
    ).rejects.toThrow('[SubPulse:OpenAICompat] Invalid JSON response alignment');
    // Depth 0 -> split at depth 1 (left 8) -> depth 2 (4) -> depth 3 (2) -> stops & throws on first leaf (4 calls)
    expect(callsAtDepthCap).toBe(4);
  });

  it('allows keyless localhost OpenAI-Compatible endpoints without falling back to google-free or leaking groqApiKey', async () => {
    const capturedHeaders: Array<HeadersInit | undefined> = [];
    const capturedUrls: string[] = [];

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      capturedUrls.push(url);
      capturedHeaders.push(init?.headers);
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"translations":{"0":"Xin chào Ollama"}}' } }],
        }),
        { status: 200 },
      );
    });

    const settings = sanitizeSettings({
      textTranslator: 'openai-compatible',
      keys: {
        groqApiKey: 'gsk-secret-must-not-leak',
        openaiCompatibleBaseUrl: 'http://127.0.0.1:11434/v1',
        openaiCompatibleApiKey: '',
        openaiCompatibleModel: 'qwen2.5:7b',
      },
    });

    const translator = createTextTranslator(settings, { fetchImpl: fetchMock });
    const out = await translator.translateBatch(['Hello Ollama'], {
      sourceLang: 'en',
      targetLang: 'vi',
      contextLines: [],
    });

    expect(out).toEqual(['Xin chào Ollama']);
    expect(capturedUrls[0]).toBe('http://127.0.0.1:11434/v1/chat/completions');
    expect(JSON.stringify(capturedHeaders[0] ?? {})).not.toContain('gsk-secret-must-not-leak');
  });

  it('streams progressive SSE translation deltas via translateStream for GeminiFlash and OpenAICompatible', async () => {
    const encoder = new TextEncoder();
    const createSseResponse = (chunks: readonly string[]): Response =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of chunks) {
              controller.enqueue(encoder.encode(chunk));
            }
            controller.close();
          },
        }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );

    let geminiUrl = '';
    const geminiFetch = vi.fn(async (input: string | URL | Request) => {
      geminiUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      return createSseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"Xin "}]}}]}\n\n',
        'data: {"candidates":[{"content":{"parts":[{"thought":true,"text":"internal"}]}}]}\n\n',
        'data: {"candidates":[{"content":{"parts":[{"text":"chào bạn"}]}}]}\n\n',
      ]);
    });

    const gemini = createGeminiFlashTranslator({
      apiKey: 'gm-key',
      model: 'gemini-2.5-flash',
      fetchImpl: geminiFetch,
    });
    const geminiPartials: string[] = [];
    const geminiResult = await gemini.translateStream?.(
      'Hello friend',
      { sourceLang: 'en', targetLang: 'vi', contextLines: [] },
      (partial) => geminiPartials.push(partial),
    );
    expect(geminiUrl).toContain(':streamGenerateContent?alt=sse');
    expect(geminiPartials).toEqual(['Xin', 'Xin chào bạn']);
    expect(geminiResult).toBe('Xin chào bạn');

    let oaiBody: Record<string, unknown> = {};
    const oaiFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      oaiBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return createSseResponse([
        'data: {"choices":[{"delta":{"content":"Chào "}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"mọi người"}}]}\n\n',
        'data: [DONE]\n\n',
      ]);
    });

    const oai = createOpenAICompatibleTranslator({
      baseUrl: 'https://api.groq.com/openai/v1',
      apiKey: 'gsk-key',
      model: 'llama-3.1-8b-instant',
      fetchImpl: oaiFetch,
    });
    const oaiPartials: string[] = [];
    const oaiResult = await oai.translateStream?.(
      'Hello everyone',
      { sourceLang: 'en', targetLang: 'vi', contextLines: [] },
      (partial) => oaiPartials.push(partial),
    );
    expect(oaiBody.stream).toBe(true);
    expect(oaiBody.response_format).toBeUndefined();
    expect(oaiPartials).toEqual(['Chào', 'Chào mọi người']);
    expect(oaiResult).toBe('Chào mọi người');

    // Non-SSE multi-line unary JSON fallback via ReadableStream
    const unaryFallbackFetch = vi.fn(async () =>
      createSseResponse([
        '{\n  "choices": [\n',
        '    { "message": { "content": "Phản hồi dự phòng" } }\n  ]\n}\n',
      ]),
    );
    const fallbackOai = createOpenAICompatibleTranslator({
      baseUrl: 'https://api.groq.com/openai/v1',
      apiKey: 'gsk-key',
      model: 'llama-3.1-8b-instant',
      fetchImpl: unaryFallbackFetch,
    });
    const fallbackOut = await fallbackOai.translateStream?.('Fallback test', {
      sourceLang: 'en',
      targetLang: 'vi',
      contextLines: [],
    });
    expect(fallbackOut).toBe('Phản hồi dự phòng');
  });
});
