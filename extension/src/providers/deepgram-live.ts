import { createPrefixStabilizer } from '../core/prefix-stabilizer';
import { pushBilingualContext } from '../core/prompt-builder';
import type {
  BilingualContextPair,
  TranslationContextConfig,
} from '../shared/types';
import type { TextTranslator } from './text-translator';
import {
  createBrowserWebSocket,
  type AudioAdapterCallbacks,
  type AudioProviderAdapter,
  type ProviderEvent,
  type WebSocketFactory,
  type WebSocketLike,
} from './types';

export interface DeepgramLiveConfig {
  readonly apiKey: string;
  readonly sourceLang: string;
  readonly targetLang: string;
  readonly endpointingMs?: number;
  readonly translator: TextTranslator;
  readonly translationContext?: TranslationContextConfig;
  readonly wsFactory?: WebSocketFactory;
  readonly nowMs?: () => number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function concatInt16(chunks: readonly Int16Array[]): Int16Array {
  let total = 0;
  for (const c of chunks) {
    total += c.length;
  }
  const merged = new Int16Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.length;
  }
  return merged;
}

function extractDeepgramPayload(parsed: unknown): {
  readonly transcript: string;
  readonly isFinal: boolean;
} {
  if (!isRecord(parsed) || !isRecord(parsed.channel)) {
    return { transcript: '', isFinal: false };
  }
  const isFinal = parsed.is_final === true || parsed.speech_final === true;
  const alts = parsed.channel.alternatives;
  if (!Array.isArray(alts) || !isRecord(alts[0])) {
    return { transcript: '', isFinal };
  }
  const transcript = typeof alts[0].transcript === 'string' ? alts[0].transcript.trim() : '';
  return { transcript, isFinal };
}

export function createDeepgramLiveAdapter(
  config: DeepgramLiveConfig,
): AudioProviderAdapter {
  const nowFn = config.nowMs ?? (() => Date.now());
  const createWs: WebSocketFactory = config.wsFactory ?? createBrowserWebSocket;
  const stabilizer = createPrefixStabilizer();

  let sourceLang = config.sourceLang;
  let targetLang = config.targetLang;
  let callbacks: AudioAdapterCallbacks | null = null;
  let ws: WebSocketLike | null = null;
  let closedByCaller = false;

  let pcmBatch: Int16Array[] = [];
  let pcmBatchSamples = 0;
  let firstCapturedAtMs = 0;
  let lastAudioCapturedAtMs = 0;

  let utteranceId = 0;
  let lastStableOriginal = '';
  let lastStableTranslated = '';
  let recentContextPairs: BilingualContextPair[] = [];
  const contextWindowSize = config.translationContext?.contextWindowSize ?? 4;
  let translationInFlight = false;
  let pendingInterim: {
    readonly utterance: number;
    readonly originalFull: string;
    readonly stableSource: string;
  } | null = null;

  function emit(ev: ProviderEvent): void {
    if (closedByCaller) {
      return;
    }
    callbacks?.onEvent(ev);
  }

  function buildUrl(): string {
    const endpointing = Math.min(
      1200,
      Math.max(180, Math.round(config.endpointingMs ?? 280)),
    );
    const params = new URLSearchParams({
      model: 'nova-2',
      encoding: 'linear16',
      sample_rate: '16000',
      channels: '1',
      interim_results: 'true',
      endpointing: String(endpointing),
      smart_format: 'true',
      punctuate: 'true',
    });
    if (sourceLang && sourceLang !== 'auto') {
      params.set('language', sourceLang);
    } else {
      params.set('detect_language', 'true');
    }
    return `wss://api.deepgram.com/v1/listen?${params.toString()}`;
  }

  function flushPcmBatch(): void {
    if (!ws || ws.readyState !== 1 || pcmBatchSamples === 0) {
      return;
    }
    const merged = concatInt16(pcmBatch);
    lastAudioCapturedAtMs = firstCapturedAtMs;
    pcmBatch = [];
    pcmBatchSamples = 0;
    firstCapturedAtMs = 0;
    ws.send(new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength));
  }

  async function translateAndEmitInterim(
    currentUtterance: number,
    originalFull: string,
    stableSource: string,
  ): Promise<void> {
    if (!stableSource) {
      return;
    }
    if (translationInFlight) {
      pendingInterim = {
        utterance: currentUtterance,
        originalFull,
        stableSource,
      };
      return;
    }
    translationInFlight = true;
    try {
      const [translated] = await config.translator.translateBatch([stableSource], {
        sourceLang,
        targetLang,
        contextLines: recentContextPairs.map((p) => p.original),
        contextPairs: recentContextPairs,
        translationContext: config.translationContext,
      });
      if (closedByCaller || currentUtterance !== utteranceId || !translated) {
        return;
      }
      lastStableTranslated = translated;
      const latencyMs =
        lastAudioCapturedAtMs > 0
          ? Math.max(0, Math.round(nowFn() - lastAudioCapturedAtMs))
          : null;
      emit({
        kind: 'interim',
        originalText: originalFull,
        translatedText: translated,
        stableText: translated,
        unstableText: '',
        latencyMs,
        telemetryMode: 'LIVE',
      });
    } catch {
      // Skip transient interim translation failure; final pass will translate cleanly
    } finally {
      translationInFlight = false;
      if (
        !closedByCaller &&
        pendingInterim !== null &&
        pendingInterim.utterance === utteranceId
      ) {
        const next = pendingInterim;
        pendingInterim = null;
        void translateAndEmitInterim(
          next.utterance,
          next.originalFull,
          next.stableSource,
        );
      } else {
        pendingInterim = null;
      }
    }
  }

  async function translateAndEmitFinal(
    _currentUtterance: number,
    finalText: string,
    fallbackStableTranslated: string,
  ): Promise<void> {
    try {
      const [translated] = await config.translator.translateBatch([finalText], {
        sourceLang,
        targetLang,
        contextLines: recentContextPairs.map((p) => p.original),
        contextPairs: recentContextPairs,
        translationContext: config.translationContext,
      });
      if (closedByCaller) {
        return;
      }
      const resolvedTranslation = translated || fallbackStableTranslated || finalText;
      recentContextPairs = pushBilingualContext(
        recentContextPairs,
        { original: finalText, translated: resolvedTranslation },
        contextWindowSize,
      );
      const latencyMs =
        lastAudioCapturedAtMs > 0
          ? Math.max(0, Math.round(nowFn() - lastAudioCapturedAtMs))
          : null;
      emit({
        kind: 'final',
        originalText: finalText,
        translatedText: resolvedTranslation,
        latencyMs,
        telemetryMode: 'LIVE',
      });
    } catch (err: unknown) {
      emit({
        kind: 'error',
        code: 'CONNECTION_ERROR',
        message: err instanceof Error ? err.message : '[SubPulse:Deepgram] Translation failed',
      });
    }
  }

  return {
    id: 'deepgram-live',
    deliveryMode: 'pcm-stream',

    async connect(nextCallbacks: AudioAdapterCallbacks): Promise<void> {
      callbacks = nextCallbacks;
      closedByCaller = false;
      if (!config.apiKey.trim()) {
        emit({
          kind: 'error',
          code: 'AUTH_REQUIRED',
          message: 'Deepgram API key is required for Deepgram Live mode.',
        });
        return;
      }

      await new Promise<void>((resolve) => {
        let settled = false;
        const socket = createWs(buildUrl(), ['token', config.apiKey]);
        ws = socket;

        socket.onopen = () => {
          emit({ kind: 'status', telemetryMode: 'LIVE' });
          if (!settled) {
            settled = true;
            resolve();
          }
        };

        socket.onmessage = (ev) => {
          if (typeof ev.data !== 'string') {
            return;
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(ev.data);
          } catch {
            return;
          }
          const { transcript, isFinal } = extractDeepgramPayload(parsed);
          if (!transcript) {
            return;
          }

          if (isFinal) {
            stabilizer.commitFinal(transcript);
            const committedUtterance = utteranceId;
            utteranceId += 1;
            lastStableOriginal = '';
            const fallbackStable = lastStableTranslated;
            lastStableTranslated = '';
            pendingInterim = null;
            void translateAndEmitFinal(committedUtterance, transcript, fallbackStable);
            return;
          }

          const stabilized = stabilizer.pushInterim(transcript);
          if (
            stabilized.stableText &&
            stabilized.stableText !== lastStableOriginal
          ) {
            lastStableOriginal = stabilized.stableText;
            void translateAndEmitInterim(
              utteranceId,
              transcript,
              stabilized.stableText,
            );
          }
        };

        socket.onerror = () => {
          if (!settled) {
            settled = true;
            resolve();
          }
          emit({
            kind: 'error',
            code: 'CONNECTION_ERROR',
            message: '[SubPulse:Deepgram] WebSocket connection error',
          });
        };

        socket.onclose = (ev) => {
          if (ws === socket) {
            ws = null;
          }
          if (!settled) {
            settled = true;
            resolve();
          }
          if (closedByCaller) {
            return;
          }
          if (ev.code === 1008 || ev.code === 4001) {
            emit({
              kind: 'error',
              code: 'AUTH_REQUIRED',
              message: '[SubPulse:Deepgram] Authentication rejected',
            });
            return;
          }
          emit({
            kind: 'error',
            code: 'CONNECTION_ERROR',
            message: `[SubPulse:Deepgram] Connection closed (${ev.code ?? 0})${ev.reason ? `: ${ev.reason}` : ''}`,
          });
        };
      });
    },

    pushPcmFrame(pcm16k: Int16Array, capturedAtMs: number): void {
      if (closedByCaller) {
        return;
      }
      if (pcmBatchSamples === 0) {
        firstCapturedAtMs = capturedAtMs;
      }
      pcmBatch.push(pcm16k);
      pcmBatchSamples += pcm16k.length;
      if (!ws || ws.readyState !== 1) {
        const maxBufferedSamples = 16000; // cap at 1s while disconnected
        while (pcmBatchSamples > maxBufferedSamples && pcmBatch.length > 1) {
          const dropped = pcmBatch.shift();
          if (dropped) {
            pcmBatchSamples -= dropped.length;
          }
        }
        return;
      }
      if (pcmBatchSamples >= 640) {
        flushPcmBatch();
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
      closedByCaller = true;
      pendingInterim = null;
      lastStableOriginal = '';
      lastStableTranslated = '';
      pcmBatch = [];
      pcmBatchSamples = 0;
      recentContextPairs = [];
      stabilizer.reset();
      if (ws) {
        ws.close(1000, 'SubPulse stopped');
        ws = null;
      }
    },
  };
}
