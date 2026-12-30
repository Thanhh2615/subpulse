import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { VadSegment } from '../src/core/micro-vad';
import { clearGeminiThinkingCache } from '../src/providers/gemini-thinking';
import { createGeminiAudioVadAdapter } from '../src/providers/gemini-audio-vad';
import type { ProviderEvent } from '../src/providers/types';

function makeSegment(capturedAtMs: number, sampleCount = 1600): VadSegment {
  return {
    pcm: new Int16Array(sampleCount).fill(700),
    durationMs: Math.round((sampleCount / 16000) * 1000),
    capturedAtMs,
    reason: 'pause',
  };
}

describe('createGeminiAudioVadAdapter', () => {
  beforeEach(() => {
    clearGeminiThinkingCache();
  });
  it('emits AUTH_REQUIRED when geminiApiKey is missing', async () => {
    const events: ProviderEvent[] = [];
    const adapter = createGeminiAudioVadAdapter({
      apiKey: '',
      model: 'gemini-2.5-flash',
      sourceLang: 'en',
      targetLang: 'vi',
    });

    expect(adapter.id).toBe('gemini-audio-vad');
    expect(adapter.deliveryMode).toBe('vad-segment');

    await adapter.connect({ onEvent: (e) => events.push(e) });
    expect(events).toEqual([
      {
        kind: 'error',
        code: 'AUTH_REQUIRED',
        message: 'Gemini API key is required for Gemini Flash Audio VAD.',
      },
    ]);
  });

  it('encodes VAD PCM segment as WAV, sends 1-hop generateContent with systemInstruction + sliding context, and emits bilingual final subtitles', async () => {
    const events: ProviderEvent[] = [];
    const capturedBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    let now = 2000;

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      capturedBodies.push({ url, body });

      const turn = capturedBodies.length;
      const reply =
        turn === 1
          ? { original: 'Check the north gate.', translated: 'Kiểm tra cổng phía bắc.' }
          : { original: 'Perimeter clear.', translated: 'Vành đai an toàn.' };

      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ text: JSON.stringify(reply) }],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const adapter = createGeminiAudioVadAdapter({
      apiKey: 'gm-audio-key',
      model: 'gemini-2.5-flash',
      sourceLang: 'en',
      targetLang: 'vi',
      translationContext: {
        promptPreset: 'cinema',
        customSystemPrompt: 'Xưng hô đồng đội ngắn gọn.',
        glossaryText: 'North Gate = Cổng Bắc',
        autoPageContext: true,
        contextWindowSize: 4,
        pageContext: { title: 'Spy Thriller Ep 1' },
      },
      fetchImpl: fetchMock,
      nowMs: () => now,
    });

    await adapter.connect({ onEvent: (e) => events.push(e) });
    expect(events[0]).toEqual({ kind: 'status', telemetryMode: 'LIVE' });

    now = 2620;
    await adapter.processVadSegment?.(makeSegment(2000));

    expect(capturedBodies).toHaveLength(1);
    const req1 = capturedBodies[0];
    expect(req1?.url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse&key=gm-audio-key',
    );
    const sys1 = JSON.stringify(req1?.body.systemInstruction);
    expect(sys1).toContain('Xưng hô đồng đội ngắn gọn.');
    expect(sys1).toContain('North Gate => Cổng Bắc');
    expect(sys1).toContain('Spy Thriller Ep 1');

    const contents1 = req1?.body.contents as Array<{ parts: Array<Record<string, unknown>> }>;
    const inlinePart = contents1[0]?.parts.find((p) => 'inlineData' in p) as {
      inlineData: { mimeType: string; data: string };
    };
    expect(inlinePart.inlineData.mimeType).toBe('audio/wav');
    expect(atob(inlinePart.inlineData.data).startsWith('RIFF')).toBe(true);

    expect(events[1]).toEqual({
      kind: 'final',
      originalText: 'Check the north gate.',
      translatedText: 'Kiểm tra cổng phía bắc.',
      latencyMs: 620,
      telemetryMode: 'LIVE',
    });

    adapter.updateLanguages?.('ja', 'vi');
    now = 3500;
    await adapter.processVadSegment?.(makeSegment(3000));

    expect(capturedBodies).toHaveLength(2);
    const req2Str = JSON.stringify(capturedBodies[1]?.body);
    expect(req2Str).toContain('Check the north gate. -> Kiểm tra cổng phía bắc.');
    expect(req2Str).toContain('ja');
  });

  it('skips empty or Whisper-like hallucination responses cleanly', async () => {
    const events: ProviderEvent[] = [];
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            candidates: [
              { content: { parts: [{ text: '{"original":"","translated":""}' }] } },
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
                content: {
                  parts: [{ text: '{"original":"Thank you for watching","translated":"Cảm ơn bạn đã xem"}' }],
                },
              },
            ],
          }),
          { status: 200 },
        ),
      );

    const adapter = createGeminiAudioVadAdapter({
      apiKey: 'gm-audio-key',
      model: 'gemini-2.5-flash',
      sourceLang: 'en',
      targetLang: 'vi',
      fetchImpl: fetchMock,
    });

    await adapter.connect({ onEvent: (e) => events.push(e) });
    await adapter.processVadSegment?.(makeSegment(100, 800));
    await adapter.processVadSegment?.(makeSegment(200, 800));

    expect(events.filter((e) => e.kind === 'final')).toHaveLength(0);
  });

  it('maps auth errors vs transient HTTP errors accurately and stops emitting after close()', async () => {
    const events: ProviderEvent[] = [];
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: { message: 'API key not valid. Please pass a valid API key.' } }),
          { status: 400 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: 'Resource exhausted' } }), {
          status: 429,
        }),
      );

    const adapter = createGeminiAudioVadAdapter({
      apiKey: 'bad-key',
      model: 'gemini-2.5-flash',
      sourceLang: 'auto',
      targetLang: 'vi',
      fetchImpl: fetchMock,
    });

    await adapter.connect({ onEvent: (e) => events.push(e) });
    await adapter.processVadSegment?.(makeSegment(100, 800));
    await adapter.processVadSegment?.(makeSegment(200, 800));

    expect(events[1]).toMatchObject({
      kind: 'error',
      code: 'AUTH_REQUIRED',
      message: expect.stringContaining('API key not valid'),
    });
    expect(events[2]).toMatchObject({
      kind: 'error',
      code: 'CONNECTION_ERROR',
      message: expect.stringContaining('429'),
    });

    adapter.close();
    const countBeforeClose = events.length;
    await adapter.processVadSegment?.(makeSegment(300, 800));
    expect(events).toHaveLength(countBeforeClose);
  });

  it('adds thinkingConfig thinkingBudget: 0 for Gemini 2.5/3 models, omits it for 2.0, and handles MAX_TOKENS truncated JSON without throwing', async () => {
    const capturedGenConfigs: Array<Record<string, unknown>> = [];
    const makeFetchForGenConfig = (payload: unknown) =>
      vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          generationConfig?: Record<string, unknown>;
        };
        capturedGenConfigs.push(body.generationConfig ?? {});
        return new Response(JSON.stringify(payload), { status: 200 });
      });

    const events25: ProviderEvent[] = [];
    const adapter25 = createGeminiAudioVadAdapter({
      apiKey: 'gm-audio-key',
      model: 'gemini-2.5-flash',
      sourceLang: 'en',
      targetLang: 'vi',
      fetchImpl: makeFetchForGenConfig({
        candidates: [
          {
            finishReason: 'MAX_TOKENS',
            content: {
              parts: [{ text: '{"original":"Hello","translated":"Xin' }],
            },
          },
        ],
      }),
    });
    await adapter25.connect({ onEvent: (e) => events25.push(e) });
    await expect(
      adapter25.processVadSegment?.(makeSegment(100, 800)),
    ).resolves.toBeUndefined();
    expect(capturedGenConfigs[0]).toMatchObject({
      thinkingConfig: { thinkingBudget: 0 },
    });
    expect(events25.filter((e) => e.kind === 'error' || e.kind === 'final')).toHaveLength(0);

    const events3: ProviderEvent[] = [];
    const adapter3 = createGeminiAudioVadAdapter({
      apiKey: 'gm-audio-key',
      model: 'gemini-3-flash-preview',
      sourceLang: 'en',
      targetLang: 'vi',
      fetchImpl: makeFetchForGenConfig({
        candidates: [
          {
            finishReason: 'STOP',
            content: {
              parts: [{ text: '{"original":"Move","translated":"Di chuyển"}' }],
            },
          },
        ],
      }),
    });
    await adapter3.connect({ onEvent: (e) => events3.push(e) });
    await adapter3.processVadSegment?.(makeSegment(200, 800));
    expect(capturedGenConfigs[1]).toMatchObject({
      thinkingConfig: { thinkingBudget: 0 },
    });
    expect(events3.some((e) => e.kind === 'final')).toBe(true);

    const events20: ProviderEvent[] = [];
    const adapter20 = createGeminiAudioVadAdapter({
      apiKey: 'gm-audio-key',
      model: 'gemini-2.0-flash',
      sourceLang: 'en',
      targetLang: 'vi',
      fetchImpl: makeFetchForGenConfig({
        candidates: [
          {
            finishReason: 'STOP',
            content: {
              parts: [{ text: '{"original":"Stay","translated":"Ở lại"}' }],
            },
          },
        ],
      }),
    });
    await adapter20.connect({ onEvent: (e) => events20.push(e) });
    await adapter20.processVadSegment?.(makeSegment(300, 800));
    expect(capturedGenConfigs[2]).not.toHaveProperty('thinkingConfig');
  });

  it('uses seeded thinkingBudget 1 for gemini-3.5-flash-lite audio VAD on cold start without HTTP 400 probe', async () => {
    const events: ProviderEvent[] = [];
    const budgets: Array<number | undefined> = [];
    const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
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
        JSON.stringify({
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [
                  {
                    text: '{"original":"Move now","translated":"Di chuyển ngay"}',
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const adapter = createGeminiAudioVadAdapter({
      apiKey: 'gm-audio-key',
      model: 'gemini-3.5-flash-lite',
      sourceLang: 'en',
      targetLang: 'vi',
      fetchImpl: fetchMock,
    });
    await adapter.connect({ onEvent: (e) => events.push(e) });
    await adapter.processVadSegment?.(makeSegment(100, 800));
    expect(
      events.some((e) => e.kind === 'final' && e.translatedText === 'Di chuyển ngay'),
    ).toBe(true);
    expect(budgets).toEqual([1]);

    await adapter.processVadSegment?.(makeSegment(200, 800));
    expect(budgets).toEqual([1, 1]);
  });

  it('preserves valid multi-word translation when original CJK utterance is a single character', async () => {
    const events: ProviderEvent[] = [];
    const adapter = createGeminiAudioVadAdapter({
      apiKey: 'gm-audio-key',
      model: 'gemini-2.5-flash',
      sourceLang: 'zh',
      targetLang: 'vi',
      fetchImpl: vi.fn(async () =>
        new Response(
          JSON.stringify({
            candidates: [
              {
                finishReason: 'STOP',
                content: {
                  parts: [{ text: '{"original":"好","translated":"Được rồi"}' }],
                },
              },
            ],
          }),
          { status: 200 },
        ),
      ),
    });

    await adapter.connect({ onEvent: (e) => events.push(e) });
    await adapter.processVadSegment?.(makeSegment(500, 800));

    expect(events.some((e) => e.kind === 'final' && e.translatedText === 'Được rồi')).toBe(true);
  });

  it('streams progressive interim subtitles from SSE chunks and rejects out-of-order late segments', async () => {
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

    const events: ProviderEvent[] = [];
    let releaseSlow!: (res: Response) => void;
    const slowPromise = new Promise<Response>((res) => {
      releaseSlow = res;
    });
    let callIdx = 0;

    const fetchMock = vi.fn(async () => {
      callIdx += 1;
      if (callIdx === 1) {
        return createSseResponse([
          'data: {"candidates":[{"content":{"parts":[{"text":"{\\"original\\":\\"Move now\\",\\"translated\\":\\"Di "}]}}]}\n\n',
          'data: {"candidates":[{"content":{"parts":[{"text":"chuyển ngay\\"}"}]}}]}\n\n',
        ]);
      }
      if (callIdx === 2) {
        return slowPromise;
      }
      return createSseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"{\\"original\\":\\"Fresh\\",\\"translated\\":\\"Mới nhất\\"}"}]}}]}\n\n',
      ]);
    });

    const adapter = createGeminiAudioVadAdapter({
      apiKey: 'gm-audio-key',
      model: 'gemini-2.5-flash',
      sourceLang: 'en',
      targetLang: 'vi',
      fetchImpl: fetchMock,
    });
    await adapter.connect({ onEvent: (e) => events.push(e) });

    // 1) SSE chunks stream interim before final
    await adapter.processVadSegment?.(makeSegment(1000));
    expect(
      events.some((e) => e.kind === 'interim' && e.translatedText === 'Di'),
    ).toBe(true);
    expect(
      events.some((e) => e.kind === 'final' && e.translatedText === 'Di chuyển ngay'),
    ).toBe(true);

    // 2) Concurrent segments: #3 finishes before slow #2 -> #2 must NOT overwrite #3
    const p2 = adapter.processVadSegment?.(makeSegment(2000));
    const p3 = adapter.processVadSegment?.(makeSegment(3000));
    await p3;
    releaseSlow(
      createSseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"{\\"original\\":\\"Old\\",\\"translated\\":\\"Cũ rồi\\"}"}]}}]}\n\n',
      ]),
    );
    await p2;

    const finals = events.filter(
      (e): e is Extract<ProviderEvent, { readonly kind: 'interim' | 'final' }> =>
        e.kind === 'final',
    );
    expect(finals[finals.length - 1]?.translatedText).toBe('Mới nhất');
    expect(finals.some((f) => f.translatedText === 'Cũ rồi')).toBe(false);
    adapter.close();
  });
});
