import type { VadSegment } from '../core/micro-vad';
import {
  buildAudioVadTranslationPrompt,
  pushBilingualContext,
} from '../core/prompt-builder';
import { encodePcm16ToWav } from '../offscreen/wav-encoder';
import type {
  BilingualContextPair,
  TranslationContextConfig,
} from '../shared/types';
import { fetchGeminiWithThinkingFallback } from './gemini-thinking';
import type {
  AudioAdapterCallbacks,
  AudioProviderAdapter,
  FetchLike,
  ProviderEvent,
} from './types';
import { isLikelyHallucination } from './whisper-vad';

export interface GeminiAudioVadConfig {
  readonly apiKey: string;
  readonly model?: string;
  readonly sourceLang: string;
  readonly targetLang: string;
  readonly translationContext?: TranslationContextConfig;
  readonly fetchImpl?: FetchLike;
  readonly nowMs?: () => number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractGeminiFinishReason(payload: unknown): string | undefined {
  if (!isRecord(payload) || !Array.isArray(payload.candidates)) {
    return undefined;
  }
  const firstCandidate = payload.candidates[0];
  if (!isRecord(firstCandidate)) {
    return undefined;
  }
  return typeof firstCandidate.finishReason === 'string'
    ? firstCandidate.finishReason
    : undefined;
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x4000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function extractGeminiCandidateText(payload: unknown): string {
  if (!isRecord(payload) || !Array.isArray(payload.candidates)) {
    return '';
  }
  const firstCandidate = payload.candidates[0];
  if (!isRecord(firstCandidate) || !isRecord(firstCandidate.content)) {
    return '';
  }
  const parts = firstCandidate.content.parts;
  if (!Array.isArray(parts)) {
    return '';
  }
  let out = '';
  for (const part of parts) {
    if (isRecord(part) && part.thought !== true && typeof part.text === 'string') {
      out += part.text;
    }
  }
  return out;
}

function extractGeminiErrorMessage(payload: unknown): string {
  if (!isRecord(payload) || !isRecord(payload.error)) {
    return '';
  }
  return typeof payload.error.message === 'string'
    ? payload.error.message.trim()
    : '';
}

export function extractPartialJsonStringField(raw: string, fieldName: string): string {
  const keyPattern = new RegExp(`"${fieldName}"\\s*:\\s*"`);
  const match = keyPattern.exec(raw);
  if (!match) {
    return '';
  }
  let out = '';
  let i = match.index + match[0].length;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '"') {
      break;
    }
    if (ch === '\\') {
      if (i + 1 >= raw.length) {
        break;
      }
      const next = raw[i + 1];
      if (next === 'n') {
        out += ' ';
        i += 2;
      } else if (next === 'r' || next === 't') {
        out += ' ';
        i += 2;
      } else if (next === '"' || next === '\\' || next === '/') {
        out += next;
        i += 2;
      } else if (next === 'u' && i + 5 < raw.length) {
        const hex = raw.slice(i + 2, i + 6);
        const code = Number.parseInt(hex, 16);
        if (Number.isFinite(code)) {
          out += String.fromCharCode(code);
        }
        i += 6;
      } else {
        break;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out.replace(/\s+/g, ' ').trim();
}

function parseAudioTranslationJson(rawText: string): {
  readonly original: string;
  readonly translated: string;
} | null {
  const stripped = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();
  if (!stripped) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(stripped);
    if (!isRecord(parsed)) {
      return null;
    }
    const original =
      typeof parsed.original === 'string' ? parsed.original.trim() : '';
    const translated =
      typeof parsed.translated === 'string' ? parsed.translated.trim() : '';
    return { original, translated };
  } catch {
    return null;
  }
}

async function consumeGeminiAudioStream(
  res: Response,
  onPartialRaw: (accumulatedRaw: string) => void,
): Promise<{ readonly rawText: string; readonly finishReason: string | undefined }> {
  let accumulated = '';
  let finishReason: string | undefined;
  let seenSseData = false;

  const handlePayload = (payload: unknown): void => {
    const reason = extractGeminiFinishReason(payload);
    if (reason) {
      finishReason = reason;
    }
    const delta = extractGeminiCandidateText(payload);
    if (delta) {
      accumulated += delta;
      onPartialRaw(accumulated);
    }
  };

  const processLine = (rawLine: string): void => {
    const line = rawLine.trim();
    if (!line || !line.startsWith('data:')) {
      return;
    }
    seenSseData = true;
    const dataStr = line.slice(5).trim();
    if (!dataStr || dataStr === '[DONE]') {
      return;
    }
    try {
      handlePayload(JSON.parse(dataStr));
    } catch {
      // Ignore malformed SSE frame
    }
  };

  if (!res.body || typeof res.body.getReader !== 'function') {
    const raw = await res.text();
    if (raw.includes('data:')) {
      for (const line of raw.split(/\r?\n/)) {
        processLine(line);
      }
      return { rawText: accumulated, finishReason };
    }
    try {
      handlePayload(JSON.parse(raw));
    } catch {
      // Ignore non-JSON body
    }
    return { rawText: accumulated, finishReason };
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
      if (!seenSseData && rawFallback.length < 65_536) {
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
      if (!seenSseData && rawFallback.length < 65_536) {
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

  if (!seenSseData && !accumulated && rawFallback.trim().startsWith('{')) {
    try {
      handlePayload(JSON.parse(rawFallback.trim()));
    } catch {
      // Ignore malformed unary fallback
    }
  }

  return { rawText: accumulated, finishReason };
}

export function createGeminiAudioVadAdapter(
  config: GeminiAudioVadConfig,
): AudioProviderAdapter {
  const fetchFn: FetchLike = config.fetchImpl ?? ((i, init) => fetch(i, init));
  const nowFn = config.nowMs ?? (() => Date.now());
  const model = (config.model?.trim() || 'gemini-2.5-flash').replace(
    /^models\//,
    '',
  );
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(config.apiKey.trim())}`;

  let sourceLang = config.sourceLang;
  let targetLang = config.targetLang;
  let languageEpoch = 0;
  let callbacks: AudioAdapterCallbacks | null = null;
  let closed = false;
  let recentContextPairs: BilingualContextPair[] = [];
  const activeControllers = new Set<AbortController>();
  let segmentSeq = 0;
  let lastEmittedSeq = 0;
  const contextWindowSize = config.translationContext?.contextWindowSize ?? 4;
  const requestTimeoutMs = 15_000;

  function emit(ev: ProviderEvent): void {
    if (closed) {
      return;
    }
    callbacks?.onEvent(ev);
  }

  function abortAllActive(): void {
    for (const ctrl of activeControllers) {
      ctrl.abort();
    }
    activeControllers.clear();
  }

  return {
    id: 'gemini-audio-vad',
    deliveryMode: 'vad-segment',

    async connect(nextCallbacks: AudioAdapterCallbacks): Promise<void> {
      callbacks = nextCallbacks;
      closed = false;
      if (!config.apiKey.trim()) {
        emit({
          kind: 'error',
          code: 'AUTH_REQUIRED',
          message: 'Gemini API key is required for Gemini Flash Audio VAD.',
        });
        return;
      }
      emit({ kind: 'status', telemetryMode: 'LIVE' });
    },

    async processVadSegment(segment: VadSegment): Promise<void> {
      if (closed || !config.apiKey.trim()) {
        return;
      }

      const seq = ++segmentSeq;
      const reqEpoch = languageEpoch;
      const wavBytes = encodePcm16ToWav(segment.pcm, 16000);
      const audioBase64 = uint8ToBase64(wavBytes);
      const built = buildAudioVadTranslationPrompt({
        sourceLang,
        targetLang,
        contextPairs: recentContextPairs,
        translationContext: config.translationContext,
      });

      const controller = new AbortController();
      activeControllers.add(controller);
      const timeoutId = setTimeout(() => controller.abort(), requestTimeoutMs);

      try {
        const res = await fetchGeminiWithThinkingFallback({
          fetchImpl: fetchFn,
          url: endpoint,
          model,
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          buildBody: (thinkingConfig) => ({
            systemInstruction: {
              parts: [{ text: built.systemPrompt }],
            },
            contents: [
              {
                role: 'user',
                parts: [
                  { text: built.userPrompt },
                  {
                    inlineData: {
                      mimeType: 'audio/wav',
                      data: audioBase64,
                    },
                  },
                ],
              },
            ],
            generationConfig: {
              temperature: 0.1,
              maxOutputTokens: 256,
              responseMimeType: 'application/json',
              ...(thinkingConfig ? { thinkingConfig } : {}),
            },
          }),
        });

        if (closed || controller.signal.aborted || reqEpoch !== languageEpoch) {
          void res.body?.cancel?.().catch(() => {});
          return;
        }

        if (!res.ok) {
          let detail = '';
          try {
            detail = extractGeminiErrorMessage(await res.json());
          } catch {
            void res.body?.cancel?.().catch(() => {});
            detail = '';
          }
          const isAuthError =
            res.status === 401 ||
            res.status === 403 ||
            (res.status === 400 &&
              /api.?key|API_KEY_INVALID|permission/i.test(detail));
          emit({
            kind: 'error',
            code: isAuthError ? 'AUTH_REQUIRED' : 'CONNECTION_ERROR',
            message: `[SubPulse:GeminiAudioVad] HTTP ${res.status}${detail ? `: ${detail}` : ''}`,
          });
          return;
        }

        let lastInterimTranslated = '';
        const { rawText, finishReason } = await consumeGeminiAudioStream(
          res,
          (accumulatedRaw) => {
            if (
              closed ||
              controller.signal.aborted ||
              reqEpoch !== languageEpoch ||
              seq !== segmentSeq ||
              seq <= lastEmittedSeq
            ) {
              return;
            }
            const partialTranslated = extractPartialJsonStringField(
              accumulatedRaw,
              'translated',
            );
            if (
              !partialTranslated ||
              partialTranslated === lastInterimTranslated ||
              isLikelyHallucination(partialTranslated)
            ) {
              return;
            }
            // Wait until at least 2 chars and avoid emitting when JSON is already complete (final emits next)
            if (accumulatedRaw.trim().endsWith('}')) {
              return;
            }
            lastInterimTranslated = partialTranslated;
            const partialOriginal = extractPartialJsonStringField(
              accumulatedRaw,
              'original',
            );
            emit({
              kind: 'interim',
              originalText: partialOriginal,
              translatedText: partialTranslated,
              stableText: partialTranslated,
              unstableText: '',
              latencyMs: Math.max(0, Math.round(nowFn() - segment.capturedAtMs)),
              telemetryMode: 'LIVE',
            });
          },
        );

        if (
          closed ||
          controller.signal.aborted ||
          reqEpoch !== languageEpoch ||
          seq < lastEmittedSeq
        ) {
          return;
        }

        const parsed = parseAudioTranslationJson(rawText);
        if (!parsed) {
          if (finishReason === 'MAX_TOKENS') {
            console.warn(
              '[SubPulse:GeminiAudioVad] Response truncated (MAX_TOKENS); skipping segment',
            );
          }
          return;
        }
        if (!parsed.translated) {
          return;
        }
        const origTrimmed = parsed.original.trim();
        const origIsHallucination =
          origTrimmed.length >= 2 && isLikelyHallucination(origTrimmed);
        if (isLikelyHallucination(parsed.translated) || origIsHallucination) {
          return;
        }

        lastEmittedSeq = seq;
        recentContextPairs = pushBilingualContext(
          recentContextPairs,
          {
            original: parsed.original || parsed.translated,
            translated: parsed.translated,
          },
          contextWindowSize,
        );

        const latencyMs = Math.max(0, Math.round(nowFn() - segment.capturedAtMs));
        emit({
          kind: 'final',
          originalText: parsed.original,
          translatedText: parsed.translated,
          latencyMs,
          telemetryMode: 'LIVE',
        });
      } catch (err: unknown) {
        if (closed || controller.signal.aborted || reqEpoch !== languageEpoch) {
          return;
        }
        if (err instanceof Error && err.name === 'AbortError') {
          return;
        }
        emit({
          kind: 'error',
          code: 'CONNECTION_ERROR',
          message:
            err instanceof Error
              ? `[SubPulse:GeminiAudioVad] ${err.message}`
              : '[SubPulse:GeminiAudioVad] Audio translation request failed',
        });
      } finally {
        clearTimeout(timeoutId);
        activeControllers.delete(controller);
      }
    },

    updateLanguages(nextSource: string, nextTarget: string): void {
      if (nextSource !== sourceLang || nextTarget !== targetLang) {
        languageEpoch += 1;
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
      abortAllActive();
    },
  };
}
