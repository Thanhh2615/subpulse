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

export function createWhisperVadAdapter(
  config: WhisperVadConfig,
): AudioProviderAdapter {
  const fetchFn: FetchLike = config.fetchImpl ?? ((i, init) => fetch(i, init));
  const nowFn = config.nowMs ?? (() => Date.now());

  let sourceLang = config.sourceLang;
  let targetLang = config.targetLang;
  let callbacks: AudioAdapterCallbacks | null = null;
  let closed = false;
  let recentContextPairs: BilingualContextPair[] = [];
  let activeController: AbortController | null = null;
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

  function emit(ev: ProviderEvent): void {
    if (closed) {
      return;
    }
    callbacks?.onEvent(ev);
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

      const wavBytes = encodePcm16ToWav(segment.pcm, 16000);
      const copyBuf = new ArrayBuffer(wavBytes.byteLength);
      new Uint8Array(copyBuf).set(wavBytes);
      const form = new FormData();
      form.append('file', new Blob([copyBuf], { type: 'audio/wav' }), 'segment.wav');
      form.append('model', model);
      form.append('response_format', 'json');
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
      activeController = controller;
      const timeoutId = setTimeout(() => controller.abort(), requestTimeoutMs);

      try {
        const res = await fetchFn(endpoint, {
          method: 'POST',
          headers: { Authorization: `Bearer ${trimmedApiKey}` },
          body: form,
          signal: controller.signal,
        });

        if (closed) {
          return;
        }

        if (res.status === 401 || res.status === 403) {
          emit({
            kind: 'error',
            code: 'AUTH_REQUIRED',
            message: `[SubPulse:WhisperVad] HTTP ${res.status} authentication rejected`,
          });
          return;
        }

        if (!res.ok) {
          emit({
            kind: 'error',
            code: 'CONNECTION_ERROR',
            message: `[SubPulse:WhisperVad] Transcription HTTP ${res.status}`,
          });
          return;
        }

        const data: unknown = await res.json();
        if (closed) {
          return;
        }
        const rawText =
          isRecord(data) && typeof data.text === 'string' ? data.text.trim() : '';

        if (!rawText || isLikelyHallucination(rawText)) {
          return;
        }

        const contextLines = recentContextPairs.map((p) => p.original);
        const [translated] = await config.translator.translateBatch([rawText], {
          sourceLang,
          targetLang,
          contextLines,
          contextPairs: recentContextPairs,
          translationContext: config.translationContext,
          signal: controller.signal,
        });
        if (closed) {
          return;
        }

        const finalTranslated = (translated || rawText).trim();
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
        if (closed) {
          return;
        }
        if (err instanceof Error && err.name === 'AbortError') {
          emit({
            kind: 'error',
            code: 'CONNECTION_ERROR',
            message: '[SubPulse:WhisperVad] Transcription request timed out',
          });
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
