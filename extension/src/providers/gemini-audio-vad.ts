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

const GEMINI_THINKING_MODEL_RE = /gemini-(?:2\.5|3)/i;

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

export function createGeminiAudioVadAdapter(
  config: GeminiAudioVadConfig,
): AudioProviderAdapter {
  const fetchFn: FetchLike = config.fetchImpl ?? ((i, init) => fetch(i, init));
  const nowFn = config.nowMs ?? (() => Date.now());
  const model = (config.model?.trim() || 'gemini-2.5-flash').replace(
    /^models\//,
    '',
  );
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(config.apiKey.trim())}`;

  let sourceLang = config.sourceLang;
  let targetLang = config.targetLang;
  let callbacks: AudioAdapterCallbacks | null = null;
  let closed = false;
  let recentContextPairs: BilingualContextPair[] = [];
  let activeController: AbortController | null = null;
  const contextWindowSize = config.translationContext?.contextWindowSize ?? 4;
  const requestTimeoutMs = 15_000;

  function emit(ev: ProviderEvent): void {
    if (closed) {
      return;
    }
    callbacks?.onEvent(ev);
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

      const wavBytes = encodePcm16ToWav(segment.pcm, 16000);
      const audioBase64 = uint8ToBase64(wavBytes);
      const built = buildAudioVadTranslationPrompt({
        sourceLang,
        targetLang,
        contextPairs: recentContextPairs,
        translationContext: config.translationContext,
      });

      const controller = new AbortController();
      activeController = controller;
      const timeoutId = setTimeout(() => controller.abort(), requestTimeoutMs);

      try {
        const res = await fetchFn(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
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
              temperature: 0.2,
              responseMimeType: 'application/json',
              ...(GEMINI_THINKING_MODEL_RE.test(model)
                ? { thinkingConfig: { thinkingBudget: 0 } }
                : {}),
            },
          }),
        });

        if (closed) {
          return;
        }

        if (!res.ok) {
          let detail = '';
          try {
            detail = extractGeminiErrorMessage(await res.json());
          } catch {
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

        const payload: unknown = await res.json();
        if (closed) {
          return;
        }
        const finishReason = extractGeminiFinishReason(payload);
        const parsed = parseAudioTranslationJson(
          extractGeminiCandidateText(payload),
        );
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
        if (closed) {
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
        if (activeController === controller) {
          activeController = null;
        }
      }
    },

    updateLanguages(nextSource: string, nextTarget: string): void {
      if (nextTarget !== targetLang) {
        recentContextPairs = [];
      }
      sourceLang = nextSource;
      targetLang = nextTarget;
    },

    close(): void {
      closed = true;
      recentContextPairs = [];
      activeController?.abort();
      activeController = null;
    },
  };
}
