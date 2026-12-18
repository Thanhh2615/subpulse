import { describe, expect, it, vi } from 'vitest';
import {
  decodeBase64ToUint8Array,
  encodeUint8ArrayToBase64,
  parseDeepgramVodCues,
  parseWhisperVodCues,
  resolveVodTranscriberProvider,
  transcribeVodAudioWindow,
} from '../src/providers/vod-transcriber';
import { sanitizeSettings } from '../src/shared/settings';

describe('vod-transcriber', () => {
  it('resolves VOD provider honoring active audioProvider first and falling back by priority', () => {
    expect(resolveVodTranscriberProvider(sanitizeSettings({}))).toBeNull();

    expect(
      resolveVodTranscriberProvider(
        sanitizeSettings({
          audioProvider: 'groq-whisper',
          keys: { deepgramApiKey: 'dg-1', groqApiKey: 'gsk-1' },
        }),
      ),
    ).toBe('groq');

    expect(
      resolveVodTranscriberProvider(
        sanitizeSettings({
          audioProvider: 'gemini-live',
          keys: { geminiApiKey: 'gm-1', deepgramApiKey: 'dg-1', openaiApiKey: 'sk-1' },
        }),
      ),
    ).toBe('deepgram');

    expect(
      resolveVodTranscriberProvider(
        sanitizeSettings({
          audioProvider: 'gemini-live',
          keys: { openaiApiKey: 'sk-1' },
        }),
      ),
    ).toBe('openai');
  });

  it('parses Deepgram utterances, splits long utterances by words, and shifts by windowStartSec', () => {
    const cues = parseDeepgramVodCues(
      {
        results: {
          utterances: [
            { start: 0.4, end: 2.1, transcript: 'Welcome back everyone.' },
            {
              start: 2.5,
              end: 11.0,
              transcript:
                'One two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty twenty-one twenty-two twenty-three twenty-four.',
              words: Array.from({ length: 24 }, (_, idx) => ({
                punctuated_word: idx === 11 ? 'twelve.' : `w${idx + 1}`,
                start: 2.5 + idx * 0.3,
                end: 2.75 + idx * 0.3,
              })),
            },
          ],
        },
      },
      15,
    );

    expect(cues).toHaveLength(3);
    expect(cues[0]).toEqual({
      startSec: 15.4,
      endSec: 17.1,
      text: 'Welcome back everyone.',
    });
    expect(cues[1]?.text).toContain('twelve.');
    expect(cues[1]?.startSec).toBe(17.5);
    expect(cues[2]?.startSec).toBeGreaterThan(cues[1]?.endSec ?? 0);
  });

  it('falls back to channel words when Deepgram utterances array is absent', () => {
    const cues = parseDeepgramVodCues(
      {
        results: {
          channels: [
            {
              alternatives: [
                {
                  words: [
                    { punctuated_word: 'Hello', start: 0.1, end: 0.4 },
                    { punctuated_word: 'world.', start: 0.5, end: 0.9 },
                    { punctuated_word: 'Next', start: 2.0, end: 2.3 },
                    { punctuated_word: 'line', start: 2.4, end: 2.8 },
                  ],
                },
              ],
            },
          ],
        },
      },
      30,
    );

    expect(cues).toEqual([
      { startSec: 30.1, endSec: 30.9, text: 'Hello world.' },
      { startSec: 32, endSec: 32.8, text: 'Next line' },
    ]);
  });

  it('parses Whisper verbose_json segments and filters known silence hallucinations', () => {
    const cues = parseWhisperVodCues(
      {
        segments: [
          { start: 0.2, end: 1.8, text: 'Thank you for watching.' },
          { start: 2.0, end: 4.5, text: 'Real spoken lecture sentence.' },
        ],
      },
      10,
    );

    expect(cues).toEqual([
      { startSec: 12, endSec: 14.5, text: 'Real spoken lecture sentence.' },
    ]);
  });

  it('calls Deepgram Nova-3 pre-recorded REST endpoint and returns shifted cues', async () => {
    let capturedUrl = '';
    let capturedAuth = '';
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const headers = new Headers(init?.headers);
      capturedAuth = headers.get('Authorization') ?? '';
      return new Response(
        JSON.stringify({
          results: {
            utterances: [{ start: 1.0, end: 3.2, transcript: 'Zero millisecond lookahead.' }],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const settings = sanitizeSettings({
      audioProvider: 'deepgram-live',
      keys: { deepgramApiKey: 'dg-live-key' },
    });
    const wavBytes = new Uint8Array([82, 73, 70, 70, 1, 2, 3, 4]);
    const encoded = encodeUint8ArrayToBase64(wavBytes);
    const decoded = decodeBase64ToUint8Array(encoded);
    expect(decoded).toEqual(wavBytes);

    const result = await transcribeVodAudioWindow({
      wavBytes: decoded ?? wavBytes,
      windowStartSec: 45,
      sourceLang: 'auto',
      settings,
      fetchImpl,
    });

    expect(capturedUrl).toContain('https://api.deepgram.com/v1/listen');
    expect(capturedUrl).toContain('model=nova-3');
    expect(capturedUrl).toContain('utterances=true');
    expect(capturedUrl).toContain('language=multi');
    expect(capturedAuth).toBe('Token dg-live-key');
    expect(result).toEqual({
      provider: 'deepgram',
      cues: [{ startSec: 46, endSec: 48.2, text: 'Zero millisecond lookahead.' }],
    });
  });

  it('calls Groq Whisper verbose_json endpoint and falls back OpenAI gpt-4o-transcribe to whisper-1', async () => {
    const calledModels: string[] = [];
    const fetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const form = init?.body as FormData;
      calledModels.push(String(form.get('model') ?? ''));
      return new Response(
        JSON.stringify({
          segments: [{ start: 0.5, end: 2.5, text: 'Spoken segment.' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const groqResult = await transcribeVodAudioWindow({
      wavBytes: new Uint8Array([1, 2, 3, 4]),
      windowStartSec: 0,
      sourceLang: 'en',
      settings: sanitizeSettings({
        audioProvider: 'groq-whisper',
        groqWhisperModel: 'whisper-large-v3-turbo',
        keys: { groqApiKey: 'gsk-test' },
      }),
      fetchImpl,
    });
    expect(groqResult.provider).toBe('groq');
    expect(groqResult.cues).toEqual([
      { startSec: 0.5, endSec: 2.5, text: 'Spoken segment.' },
    ]);

    await transcribeVodAudioWindow({
      wavBytes: new Uint8Array([1, 2, 3, 4]),
      windowStartSec: 15,
      sourceLang: 'en',
      settings: sanitizeSettings({
        audioProvider: 'openai-whisper',
        openaiWhisperModel: 'gpt-4o-mini-transcribe',
        keys: { openaiApiKey: 'sk-test' },
      }),
      fetchImpl,
    });
    expect(calledModels).toEqual(['whisper-large-v3-turbo', 'whisper-1']);
  });
});
