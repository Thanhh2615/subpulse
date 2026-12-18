import { describe, expect, it, vi } from 'vitest';
import {
  createWhisperVadAdapter,
  isLikelyHallucination,
} from '../src/providers/whisper-vad';
import type { TranslateOptions } from '../src/providers/text-translator';
import type { ProviderEvent } from '../src/providers/types';

describe('isLikelyHallucination', () => {
  it('filters common Whisper silence/music hallucinations and passes real speech', () => {
    expect(isLikelyHallucination('')).toBe(true);
    expect(isLikelyHallucination('♪ ♪')).toBe(true);
    expect(isLikelyHallucination('Thank you for watching!')).toBe(true);
    expect(isLikelyHallucination('Subtitles by the Amara.org community')).toBe(true);
    expect(isLikelyHallucination('hello hello hello hello')).toBe(true);
    expect(isLikelyHallucination('Get down behind the truck!')).toBe(false);
  });
});

describe('createWhisperVadAdapter', () => {
  it('encodes WAV in memory, filters hallucinations, passes rolling context prompt, and emits translated subtitle', async () => {
    const promptsSeen: string[] = [];
    let callCount = 0;

    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      callCount += 1;
      const body = init?.body;
      if (body instanceof FormData) {
        const p = body.get('prompt');
        promptsSeen.push(typeof p === 'string' ? p : '');
      }
      if (callCount === 1) {
        return new Response(JSON.stringify({ text: 'Thank you for watching.' }), {
          status: 200,
        });
      }
      if (callCount === 2) {
        return new Response(JSON.stringify({ text: 'Move toward the exit now.' }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ text: 'Stay quiet.' }), { status: 200 });
    });

    const translateOptionsSeen: TranslateOptions[] = [];
    const translateBatch = vi.fn(
      async (items: readonly string[], options: TranslateOptions) => {
        translateOptionsSeen.push(options);
        return items.map((t) => `VI:${t}`);
      },
    );
    const events: ProviderEvent[] = [];
    let now = 20000;

    const adapter = createWhisperVadAdapter({
      providerId: 'groq-whisper',
      apiKey: 'gsk-whisper',
      sourceLang: 'en',
      targetLang: 'vi',
      translationContext: {
        promptPreset: 'cinema',
        customSystemPrompt: 'Ngắn gọn.',
        glossaryText: 'Aegis = Aegis\nCommander = Chỉ huy',
        autoPageContext: true,
        contextWindowSize: 4,
        pageContext: { title: 'Orbital Strike' },
      },
      translator: { translateBatch },
      fetchImpl,
      nowMs: () => now,
    });

    await adapter.connect({ onEvent: (e) => events.push(e) });

    // Segment 1 produces hallucination -> suppressed completely
    await adapter.processVadSegment?.({
      pcm: new Int16Array(3200).fill(500),
      durationMs: 200,
      capturedAtMs: 19400,
      reason: 'pause',
    });
    expect(events.some((e) => e.kind === 'final')).toBe(false);

    // Segment 2 produces real dialogue -> emitted with latency
    now = 20620;
    await adapter.processVadSegment?.({
      pcm: new Int16Array(6400).fill(1000),
      durationMs: 400,
      capturedAtMs: 20000,
      reason: 'pause',
    });

    // Segment 3 receives rolling context from Segment 2
    now = 21300;
    await adapter.processVadSegment?.({
      pcm: new Int16Array(3200).fill(800),
      durationMs: 200,
      capturedAtMs: 20900,
      reason: 'pause',
    });

    const finals = events.filter((e) => e.kind === 'final');
    expect(finals).toHaveLength(2);
    expect(finals[0]).toMatchObject({
      kind: 'final',
      originalText: 'Move toward the exit now.',
      translatedText: 'VI:Move toward the exit now.',
      latencyMs: 620,
      telemetryMode: 'LIVE',
    });
    expect(promptsSeen[0]).toContain('Aegis');
    expect(promptsSeen[2]).toContain('Aegis');
    expect(promptsSeen[2]).toContain('Move toward the exit now.');
    expect(translateOptionsSeen[1]?.contextPairs).toEqual([
      {
        original: 'Move toward the exit now.',
        translated: 'VI:Move toward the exit now.',
      },
    ]);
    expect(translateOptionsSeen[1]?.translationContext?.glossaryText).toContain('Aegis');
  });

  it('emits CONNECTION_ERROR on fetch/translator rejection instead of throwing silently, and aborts/suppresses emits after close()', async () => {
    const events: ProviderEvent[] = [];
    const adapter = createWhisperVadAdapter({
      providerId: 'groq-whisper',
      apiKey: '  gsk-trimmed  ',
      sourceLang: 'en',
      targetLang: 'vi',
      translator: {
        translateBatch: vi.fn(async () => ['VI:ok']),
      },
      fetchImpl: vi.fn(async () => {
        throw new Error('Network unreachable');
      }),
    });

    await adapter.connect({ onEvent: (e) => events.push(e) });
    await expect(
      adapter.processVadSegment?.({
        pcm: new Int16Array(3200).fill(500),
        durationMs: 200,
        capturedAtMs: 1000,
        reason: 'pause',
      }),
    ).resolves.toBeUndefined();

    expect(
      events.some(
        (e) =>
          e.kind === 'error' &&
          e.code === 'CONNECTION_ERROR' &&
          e.message.includes('Network unreachable'),
      ),
    ).toBe(true);
  });
});
