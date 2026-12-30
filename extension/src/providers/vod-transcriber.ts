import type { SubPulseSettings, SubtitleCue } from '../shared/types';
import type { FetchLike } from './types';
import { parseRetryAfterMs } from './text-translator';
import { isLikelyHallucination } from './whisper-vad';

export type VodTranscriberProvider = 'deepgram' | 'groq' | 'openai';

export class VodTranscribeError extends Error {
  readonly provider: VodTranscriberProvider;
  readonly status: number;
  readonly retryAfterMs?: number;

  constructor(
    provider: VodTranscriberProvider,
    status: number,
    message: string,
    retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'VodTranscribeError';
    this.provider = provider;
    this.status = status;
    if (retryAfterMs !== undefined) {
      this.retryAfterMs = retryAfterMs;
    }
  }
}

export interface VodTranscribeWindowInput {
  readonly wavBytes: Uint8Array;
  readonly windowStartSec: number;
  readonly sourceLang: string;
  readonly settings: SubPulseSettings;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: FetchLike;
}

export interface VodTranscribeWindowResult {
  readonly provider: VodTranscriberProvider;
  readonly cues: readonly SubtitleCue[];
}

export const MAX_VOD_WAV_BYTES = 1_600_000;
const MIN_CUE_DURATION_SEC = 0.25;
const WORD_PAUSE_SPLIT_SEC = 0.75;
const MAX_WORDS_PER_CUE = 22;
const SENTENCE_TERMINATOR_RE = /[.!?。！？]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function roundSec(value: number): number {
  return Math.round(Math.max(0, value) * 1000) / 1000;
}

export function decodeBase64ToUint8Array(
  base64: string,
  maxBytes = MAX_VOD_WAV_BYTES,
): Uint8Array | null {
  const cleaned = base64.trim();
  if (!cleaned) {
    return null;
  }
  const pad = cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0;
  const estimatedBytes = Math.max(0, Math.floor((cleaned.length * 3) / 4) - pad);
  if (estimatedBytes > maxBytes) {
    return null;
  }
  try {
    const binary = atob(cleaned);
    if (binary.length === 0 || binary.length > maxBytes) {
      return null;
    }
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

export function encodeUint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x4000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function resolveVodTranscriberProvider(
  settings: SubPulseSettings,
): VodTranscriberProvider | null {
  if (settings.audioProvider === 'deepgram-live' && settings.keys.deepgramApiKey) {
    return 'deepgram';
  }
  if (settings.audioProvider === 'groq-whisper' && settings.keys.groqApiKey) {
    return 'groq';
  }
  if (settings.audioProvider === 'openai-whisper' && settings.keys.openaiApiKey) {
    return 'openai';
  }
  if (settings.keys.deepgramApiKey) {
    return 'deepgram';
  }
  if (settings.keys.groqApiKey) {
    return 'groq';
  }
  if (settings.keys.openaiApiKey) {
    return 'openai';
  }
  return null;
}

interface RawTimedWord {
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

function extractTimedWords(rawWords: unknown): RawTimedWord[] {
  if (!Array.isArray(rawWords)) {
    return [];
  }
  const words: RawTimedWord[] = [];
  for (const item of rawWords) {
    if (!isRecord(item)) {
      continue;
    }
    const text =
      (typeof item.punctuated_word === 'string' && item.punctuated_word.trim()) ||
      (typeof item.word === 'string' && item.word.trim()) ||
      '';
    const start = typeof item.start === 'number' && Number.isFinite(item.start) ? item.start : -1;
    const end = typeof item.end === 'number' && Number.isFinite(item.end) ? item.end : -1;
    if (text && start >= 0) {
      words.push({
        text,
        start,
        end: end >= start ? end : start + MIN_CUE_DURATION_SEC,
      });
    }
  }
  return words;
}

function groupWordsIntoCues(
  words: readonly RawTimedWord[],
  windowStartSec: number,
): SubtitleCue[] {
  if (words.length === 0) {
    return [];
  }
  const cues: SubtitleCue[] = [];
  let bucket: RawTimedWord[] = [];

  const flushBucket = (): void => {
    if (bucket.length === 0) {
      return;
    }
    const first = bucket[0];
    const last = bucket[bucket.length - 1];
    if (!first || !last) {
      bucket = [];
      return;
    }
    const text = bucket
      .map((w) => w.text)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (text) {
      const startSec = roundSec(windowStartSec + first.start);
      const endSec = roundSec(
        Math.max(windowStartSec + last.end, startSec + MIN_CUE_DURATION_SEC),
      );
      cues.push({ startSec, endSec, text });
    }
    bucket = [];
  };

  for (const word of words) {
    const prev = bucket[bucket.length - 1];
    if (prev && word.start - prev.end >= WORD_PAUSE_SPLIT_SEC) {
      flushBucket();
    }
    bucket.push(word);
    if (SENTENCE_TERMINATOR_RE.test(word.text) || bucket.length >= MAX_WORDS_PER_CUE) {
      flushBucket();
    }
  }
  flushBucket();
  return cues;
}

export function parseDeepgramVodCues(
  payload: unknown,
  windowStartSec: number,
): SubtitleCue[] {
  if (!isRecord(payload) || !isRecord(payload.results)) {
    return [];
  }
  const results = payload.results;
  const cues: SubtitleCue[] = [];

  if (Array.isArray(results.utterances) && results.utterances.length > 0) {
    for (const utt of results.utterances) {
      if (!isRecord(utt)) {
        continue;
      }
      const transcript = typeof utt.transcript === 'string' ? utt.transcript.trim() : '';
      const start = typeof utt.start === 'number' && Number.isFinite(utt.start) ? utt.start : -1;
      const end = typeof utt.end === 'number' && Number.isFinite(utt.end) ? utt.end : -1;
      if (!transcript || start < 0) {
        continue;
      }
      const words = extractTimedWords(utt.words);
      if (words.length > MAX_WORDS_PER_CUE) {
        cues.push(...groupWordsIntoCues(words, windowStartSec));
        continue;
      }
      const startSec = roundSec(windowStartSec + start);
      const endSec = roundSec(
        Math.max(windowStartSec + (end >= start ? end : start), startSec + MIN_CUE_DURATION_SEC),
      );
      cues.push({ startSec, endSec, text: transcript });
    }
    if (cues.length > 0) {
      return cues;
    }
  }

  const channels = results.channels;
  if (!Array.isArray(channels) || !isRecord(channels[0])) {
    return [];
  }
  const alts = channels[0].alternatives;
  if (!Array.isArray(alts) || !isRecord(alts[0])) {
    return [];
  }
  const altWords = extractTimedWords(alts[0].words);
  if (altWords.length > 0) {
    return groupWordsIntoCues(altWords, windowStartSec);
  }
  return [];
}

export function parseWhisperVodCues(
  payload: unknown,
  windowStartSec: number,
): SubtitleCue[] {
  if (!isRecord(payload) || !Array.isArray(payload.segments)) {
    return [];
  }
  const cues: SubtitleCue[] = [];
  for (const seg of payload.segments) {
    if (!isRecord(seg)) {
      continue;
    }
    const text = typeof seg.text === 'string' ? seg.text.trim() : '';
    const start = typeof seg.start === 'number' && Number.isFinite(seg.start) ? seg.start : -1;
    const end = typeof seg.end === 'number' && Number.isFinite(seg.end) ? seg.end : -1;
    if (!text || start < 0 || isLikelyHallucination(text)) {
      continue;
    }
    const startSec = roundSec(windowStartSec + start);
    const endSec = roundSec(
      Math.max(windowStartSec + (end >= start ? end : start), startSec + MIN_CUE_DURATION_SEC),
    );
    cues.push({ startSec, endSec, text });
  }
  return cues;
}

function extractRetryAfterMs(res: Response): number | undefined {
  if (res.status !== 429 && res.status !== 503) {
    return undefined;
  }
  return parseRetryAfterMs(res.headers.get('retry-after'));
}

async function transcribeWithDeepgram(
  input: VodTranscribeWindowInput,
  fetchFn: FetchLike,
): Promise<readonly SubtitleCue[]> {
  const params = new URLSearchParams({
    model: 'nova-3',
    smart_format: 'true',
    utterances: 'true',
    utt_split: String(WORD_PAUSE_SPLIT_SEC),
  });
  if (input.sourceLang && input.sourceLang !== 'auto') {
    params.set('language', input.sourceLang);
  } else {
    params.set('language', 'multi');
  }

  const bodyBytes = new Uint8Array(input.wavBytes);
  const res = await fetchFn(`https://api.deepgram.com/v1/listen?${params.toString()}`, {
    method: 'POST',
    headers: {
      Authorization: `Token ${input.settings.keys.deepgramApiKey}`,
      'Content-Type': 'audio/wav',
    },
    body: bodyBytes,
    signal: input.signal,
  });

  if (!res.ok) {
    throw new VodTranscribeError(
      'deepgram',
      res.status,
      `[SubPulse:VodTranscriber] Deepgram HTTP ${res.status}`,
      extractRetryAfterMs(res),
    );
  }
  const data: unknown = await res.json();
  return parseDeepgramVodCues(data, input.windowStartSec);
}

async function transcribeWithWhisper(
  provider: 'groq' | 'openai',
  input: VodTranscribeWindowInput,
  fetchFn: FetchLike,
): Promise<readonly SubtitleCue[]> {
  const isGroq = provider === 'groq';
  const endpoint = isGroq
    ? 'https://api.groq.com/openai/v1/audio/transcriptions'
    : 'https://api.openai.com/v1/audio/transcriptions';
  const apiKey = isGroq ? input.settings.keys.groqApiKey : input.settings.keys.openaiApiKey;
  const rawModel = isGroq
    ? input.settings.groqWhisperModel || 'whisper-large-v3-turbo'
    : input.settings.openaiWhisperModel || 'whisper-1';
  // OpenAI gpt-4o-transcribe does not support verbose_json timestamps; fall back to whisper-1 for VOD cues
  const model = !isGroq && /gpt-.*transcribe/i.test(rawModel) ? 'whisper-1' : rawModel;

  const form = new FormData();
  const wavCopy = new Uint8Array(input.wavBytes);
  form.append('file', new Blob([wavCopy], { type: 'audio/wav' }), 'vod-window.wav');
  form.append('model', model);
  form.append('response_format', 'verbose_json');
  form.append('timestamp_granularities[]', 'segment');
  form.append('temperature', '0');
  if (input.sourceLang && input.sourceLang !== 'auto') {
    form.append('language', input.sourceLang);
  }

  const res = await fetchFn(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
    },
    body: form,
    signal: input.signal,
  });

  if (!res.ok) {
    throw new VodTranscribeError(
      provider,
      res.status,
      `[SubPulse:VodTranscriber] ${provider} Whisper HTTP ${res.status}`,
      extractRetryAfterMs(res),
    );
  }
  const data: unknown = await res.json();
  return parseWhisperVodCues(data, input.windowStartSec);
}

export async function transcribeVodAudioWindow(
  input: VodTranscribeWindowInput,
): Promise<VodTranscribeWindowResult> {
  if (input.wavBytes.byteLength === 0 || input.wavBytes.byteLength > MAX_VOD_WAV_BYTES) {
    throw new Error('[SubPulse:VodTranscriber] Invalid VOD audio buffer size');
  }
  if (!Number.isFinite(input.windowStartSec) || input.windowStartSec < 0) {
    throw new Error('[SubPulse:VodTranscriber] Invalid VOD windowStartSec');
  }
  const provider = resolveVodTranscriberProvider(input.settings);
  if (!provider) {
    throw new Error(
      '[SubPulse:VodTranscriber] No Deepgram, Groq, or OpenAI API key configured for VOD Lookahead',
    );
  }
  const fetchFn: FetchLike = input.fetchImpl ?? ((url, init) => fetch(url, init));
  const cues =
    provider === 'deepgram'
      ? await transcribeWithDeepgram(input, fetchFn)
      : await transcribeWithWhisper(provider, input, fetchFn);
  return { provider, cues };
}
