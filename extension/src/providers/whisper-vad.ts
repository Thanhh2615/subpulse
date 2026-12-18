import type { VadSegment } from '../core/micro-vad';
import {
  buildWhisperHintPrompt,
  pushBilingualContext,
} from '../core/prompt-builder';
import { encodePcm16ToWav } from '../offscreen/wav-encoder';
import type {
  BilingualContextPair,
  TranslationContextConfig,
} from '../shared/types';
import type { TextTranslator } from './text-translator';
import type {
  AudioAdapterCallbacks,
  AudioProviderAdapter,
  FetchLike,
  ProviderEvent,
} from './types';

export interface WhisperVadConfig {
  readonly providerId: 'groq-whisper' | 'openai-whisper';
  readonly apiKey: string;
  readonly model?: string;
  readonly sourceLang: string;
  readonly targetLang: string;
  readonly translator: TextTranslator;
  readonly translationContext?: TranslationContextConfig;
  readonly fetchImpl?: FetchLike;
  readonly nowMs?: () => number;
}

const OPENAI_STREAM_TRANSCRIBE_RE = /gpt-.*transcribe/i;
const MAX_SESSION_TRANSLATION_CACHE = 128;

const HALLUCINATION_PATTERNS: readonly RegExp[] = [
  /^[\s♪♫.,!?…\-_'"()[\]]+$/,
  /thank\s+you\s+(for\s+)?watching/i,
  /thanks\s+for\s+watching/i,
  /subtitles?\s+(by|made\s+by)/i,
  /amara\.org/i,
  /captioned\s+by/i,
  /please\s+subscribe/i,
  /cảm\s+ơn\s+(các\s+)?bạn\s+đã\s+xem/i,
  /hãy\s+đăng\s+ký\s+kênh/i,
  /mbc\s*뉴스/i,
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeCacheKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isLikelyHallucination(text: string): boolean {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (cleaned.length < 2) {
    return true;
  }
  for (const pattern of HALLUCINATION_PATTERNS) {
    if (pattern.test(cleaned)) {
      return true;
    }
  }
  const words = cleaned.toLowerCase().split(/\s+/);
  if (words.length >= 4) {
    const first = words[0];
    if (first && words.every((w) => w === first)) {
      return true;
    }
  }
  return false;
}

async function extractTranscribedText(
  res: Response,
  expectStream: boolean,
): Promise<string> {
  const contentType = res.headers?.get?.('content-type') ?? '';
  const shouldParseSse =
    expectStream || /text\/event-stream/i.test(contentType);

  if (!shouldParseSse) {
    const data: unknown = await res.json();
    return isRecord(data) && typeof data.text === 'string' ? data.text.trim() : '';
  }

  let deltaAccumulated = '';
  let doneText = '';
  let seenSse = false;

  const processLine = (rawLine: string): void => {
    const line = rawLine.trim();
    if (!line || !line.startsWith('data:')) {
      return;
    }
    seenSse = true;
    const dataStr = line.slice(5).trim();
    if (!dataStr || dataStr === '[DONE]') {
      return;
    }
    try {
      const parsed: unknown = JSON.parse(dataStr);
      if (!isRecord(parsed)) {
        return;
      }
      if (parsed.type === 'transcript.text.delta' && typeof parsed.delta === 'string') {
        deltaAccumulated += parsed.delta;
      } else if (
        parsed.type === 'transcript.text.done' &&
        typeof parsed.text === 'string'
      ) {
        doneText = parsed.text;
      } else if (typeof parsed.text === 'string') {
        doneText = parsed.text;
      }
    } catch {
      // Ignore malformed SSE lines
    }
  };

  if (!res.body || typeof res.body.getReader !== 'function') {
    const raw = await res.text();
    if (raw.includes('data:')) {
      for (const line of raw.split(/\r?\n/)) {
        processLine(line);
      }
      return (doneText || deltaAccumulated).trim();
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      return isRecord(parsed) && typeof parsed.text === 'string'
        ? parsed.text.trim()
        : '';
    } catch {
      return raw.trim();
    }
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let rawFallback = '';
  let completed = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        completed = true;
        break;
      }
      const chunk = decoder.decode(value, { stream: true });
      if (!seenSse && rawFallback.length < 65_536) {
        rawFallback += chunk;
      }
      buffer += chunk;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        processLine(line);
      }
    }
    const tail = decoder.decode();
    if (tail) {
      if (!seenSse && rawFallback.length < 65_536) {
        rawFallback += tail;
      }
      buffer += tail;
    }
    if (buffer.trim()) {
      for (const line of buffer.split(/\r?\n/)) {
        processLine(line);
      }
    }
  } finally {
    if (!completed) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }

  if (!seenSse && !doneText && !deltaAccumulated && rawFallback.trim().startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(rawFallback.trim());
      if (isRecord(parsed) && typeof parsed.text === 'string') {
        return parsed.text.trim();
      }
    } catch {
      // Fall through
    }
  }

  return (doneText || deltaAccumulated).trim();
}

export function createWhisperVadAdapter(
  config: WhisperVadConfig,
): AudioProviderAdapter {
  const fetchFn: FetchLike = config.fetchImpl ?? ((i, init) => fetch(i, init));
  const nowFn = config.nowMs ?? (() => Date.now());

  let sourceLang = config.sourceLang;
  let targetLang = config.targetLang;
  let languageEpoch = 0;
  let callbacks: AudioAdapterCallbacks | null = null;
  let closed = false;
  let recentContextPairs: BilingualContextPair[] = [];
  const activeControllers = new Set<AbortController>();
  const translationCache = new Map<string, string>();
  let segmentSeq = 0;
  let lastEmittedSeq = 0;
  const contextWindowSize = config.translationContext?.contextWindowSize ?? 4;
  const trimmedApiKey = config.apiKey.trim();
  const requestTimeoutMs = 15_000;

  const endpoint =
    config.providerId === 'groq-whisper'
      ? 'https://api.groq.com/openai/v1/audio/transcriptions'
      : 'https://api.openai.com/v1/audio/transcriptions';
  const fallbackModel =
    config.providerId === 'groq-whisper' ? 'whisper-large-v3-turbo' : 'whisper-1';
  const model = config.model?.trim() || fallbackModel;
  const useOpenAiStreaming =
    config.providerId === 'openai-whisper' && OPENAI_STREAM_TRANSCRIBE_RE.test(model);

  function emit(ev: ProviderEvent): void {
    if (closed) {
      return;
    }
    callbacks?.onEvent(ev);
  }

  function cacheGet(source: string): string | undefined {
    const key = normalizeCacheKey(source);
    if (!key) {
      return undefined;
    }
    const hit = translationCache.get(key);
    if (hit !== undefined) {
      translationCache.delete(key);
      translationCache.set(key, hit);
    }
    return hit;
  }

  function cachePut(source: string, translated: string): void {
    const key = normalizeCacheKey(source);
    const value = translated.trim();
    if (!key || !value) {
      return;
    }
    if (translationCache.has(key)) {
      translationCache.delete(key);
    } else if (translationCache.size >= MAX_SESSION_TRANSLATION_CACHE) {
      const oldest = translationCache.keys().next().value;
      if (oldest !== undefined) {
        translationCache.delete(oldest);
      }
    }
    translationCache.set(key, value);
  }

  function abortAllActive(): void {
    for (const ctrl of activeControllers) {
      ctrl.abort();
    }
    activeControllers.clear();
  }

  return {
    id: config.providerId,
    deliveryMode: 'vad-segment',

    async connect(nextCallbacks: AudioAdapterCallbacks): Promise<void> {
      callbacks = nextCallbacks;
      closed = false;
      if (!trimmedApiKey) {
        emit({
          kind: 'error',
          code: 'AUTH_REQUIRED',
          message: `API key is required for ${config.providerId}.`,
        });
        return;
      }
      emit({ kind: 'status', telemetryMode: 'LIVE' });
    },

    async processVadSegment(segment: VadSegment): Promise<void> {
      if (closed || !trimmedApiKey) {
        return;
      }

      const seq = ++segmentSeq;
      const reqEpoch = languageEpoch;
      const wavBytes = encodePcm16ToWav(segment.pcm, 16000);
      const copyBuf = new ArrayBuffer(wavBytes.byteLength);
      new Uint8Array(copyBuf).set(wavBytes);
      const form = new FormData();
      form.append('file', new Blob([copyBuf], { type: 'audio/wav' }), 'segment.wav');
      form.append('model', model);
      if (useOpenAiStreaming) {
        form.append('stream', 'true');
      } else {
        form.append('response_format', 'json');
      }
      form.append('temperature', '0');
      if (sourceLang && sourceLang !== 'auto') {
        form.append('language', sourceLang);
      }
      const prompt = buildWhisperHintPrompt(
        config.translationContext?.glossaryText ?? '',
        recentContextPairs.map((p) => p.original),
      );
      if (prompt) {
        form.append('prompt', prompt);
      }

      const controller = new AbortController();
      activeControllers.add(controller);
      const timeoutId = setTimeout(() => controller.abort(), requestTimeoutMs);

      try {
        const res = await fetchFn(endpoint, {
          method: 'POST',
          headers: { Authorization: `Bearer ${trimmedApiKey}` },
          body: form,
          signal: controller.signal,
        });

        if (closed || controller.signal.aborted || reqEpoch !== languageEpoch) {
          void res.body?.cancel?.().catch(() => {});
          return;
        }

        if (res.status === 401 || res.status === 403) {
          void res.body?.cancel?.().catch(() => {});
          emit({
            kind: 'error',
            code: 'AUTH_REQUIRED',
            message: `[SubPulse:WhisperVad] HTTP ${res.status} authentication rejected`,
          });
          return;
        }

        if (!res.ok) {
          void res.body?.cancel?.().catch(() => {});
          emit({
            kind: 'error',
            code: 'CONNECTION_ERROR',
            message: `[SubPulse:WhisperVad] Transcription HTTP ${res.status}`,
          });
          return;
        }

        const rawText = await extractTranscribedText(res, useOpenAiStreaming);
        if (
          closed ||
          controller.signal.aborted ||
          reqEpoch !== languageEpoch ||
          seq < lastEmittedSeq
        ) {
          return;
        }

        if (!rawText || isLikelyHallucination(rawText)) {
          return;
        }

        let translated = cacheGet(rawText) ?? '';
        if (!translated) {
          const contextLines = recentContextPairs.map((p) => p.original);
          const translateOptions = {
            sourceLang,
            targetLang,
            contextLines,
            contextPairs: recentContextPairs,
            translationContext: config.translationContext,
            signal: controller.signal,
          };
          if (typeof config.translator.translateStream === 'function') {
            let lastPartial = '';
            translated = await config.translator.translateStream(
              rawText,
              translateOptions,
              (partial) => {
                if (
                  closed ||
                  controller.signal.aborted ||
                  reqEpoch !== languageEpoch ||
                  seq !== segmentSeq ||
                  seq <= lastEmittedSeq ||
                  !partial ||
                  partial === lastPartial
                ) {
                  return;
                }
                lastPartial = partial;
                emit({
                  kind: 'interim',
                  originalText: rawText,
                  translatedText: partial,
                  stableText: partial,
                  unstableText: '',
                  latencyMs: Math.max(0, Math.round(nowFn() - segment.capturedAtMs)),
                  telemetryMode: 'LIVE',
                });
              },
            );
          } else {
            const [batchTranslated] = await config.translator.translateBatch(
              [rawText],
              translateOptions,
            );
            translated = batchTranslated ?? '';
          }
          if (translated.trim() && !closed && !controller.signal.aborted && reqEpoch === languageEpoch) {
            cachePut(rawText, translated);
          }
        }

        if (
          closed ||
          controller.signal.aborted ||
          reqEpoch !== languageEpoch ||
          seq < lastEmittedSeq
        ) {
          return;
        }

        lastEmittedSeq = seq;
        const finalTranslated = translated.trim() || rawText;
        recentContextPairs = pushBilingualContext(
          recentContextPairs,
          { original: rawText, translated: finalTranslated },
          contextWindowSize,
        );
        const latencyMs = Math.max(0, Math.round(nowFn() - segment.capturedAtMs));
        emit({
          kind: 'final',
          originalText: rawText,
          translatedText: finalTranslated,
          latencyMs,
          telemetryMode: 'LIVE',
        });
      } catch (err: unknown) {
        if (closed || reqEpoch !== languageEpoch) {
          return;
        }
        if (err instanceof Error && err.name === 'AbortError') {
          if (seq < lastEmittedSeq) {
            return;
          }
          emit({
            kind: 'error',
            code: 'CONNECTION_ERROR',
            message: '[SubPulse:WhisperVad] Transcription request timed out',
          });
          return;
        }
        if (seq < lastEmittedSeq) {
          return;
        }
        emit({
          kind: 'error',
          code: 'CONNECTION_ERROR',
          message:
            err instanceof Error
              ? `[SubPulse:WhisperVad] ${err.message}`
              : '[SubPulse:WhisperVad] Transcription request failed',
        });
      } finally {
        clearTimeout(timeoutId);
        activeControllers.delete(controller);
      }
    },

    updateLanguages(nextSource: string, nextTarget: string): void {
      if (nextSource !== sourceLang || nextTarget !== targetLang) {
        languageEpoch += 1;
        translationCache.clear();
        abortAllActive();
      }
      if (nextTarget !== targetLang) {
        recentContextPairs = [];
      }
      sourceLang = nextSource;
      targetLang = nextTarget;
    },

    close(): void {
      closed = true;
      recentContextPairs = [];
      translationCache.clear();
      abortAllActive();
    },
  };
}
