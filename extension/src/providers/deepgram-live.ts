import {
  createLiveStreamTranslator,
  type LiveStreamTranslator,
} from '../core/live-translator';
import type { TranslationContextConfig } from '../shared/types';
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

const KEEPALIVE_CHECK_INTERVAL_MS = 2500;
const KEEPALIVE_IDLE_THRESHOLD_MS = 5000;
const MIN_FLUSH_SAMPLES = 320; // 20ms at 16kHz (Deepgram optimal 20-100ms streaming frame)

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

type DeepgramParsedMessage =
  | { readonly kind: 'ignore' }
  | { readonly kind: 'utterance-end' }
  | {
      readonly kind: 'transcript';
      readonly transcript: string;
      readonly isFinal: boolean;
      readonly speechFinal: boolean;
    };

function extractDeepgramPayload(parsed: unknown): DeepgramParsedMessage {
  if (!isRecord(parsed)) {
    return { kind: 'ignore' };
  }
  if (parsed.type === 'UtteranceEnd') {
    return { kind: 'utterance-end' };
  }
  if (!isRecord(parsed.channel)) {
    return { kind: 'ignore' };
  }
  const speechFinal = parsed.speech_final === true;
  const isFinal = parsed.is_final === true || speechFinal;
  const alts = parsed.channel.alternatives;
  if (!Array.isArray(alts) || !isRecord(alts[0])) {
    return { kind: 'transcript', transcript: '', isFinal, speechFinal };
  }
  const transcript = typeof alts[0].transcript === 'string' ? alts[0].transcript.trim() : '';
  return { kind: 'transcript', transcript, isFinal, speechFinal };
}

export function createDeepgramLiveAdapter(
  config: DeepgramLiveConfig,
): AudioProviderAdapter {
  const nowFn = config.nowMs ?? (() => Date.now());
  const createWs: WebSocketFactory = config.wsFactory ?? createBrowserWebSocket;

  let sourceLang = config.sourceLang;
  let targetLang = config.targetLang;
  let callbacks: AudioAdapterCallbacks | null = null;
  let ws: WebSocketLike | null = null;
  let closedByCaller = false;
  let keepAliveTimer: ReturnType<typeof setInterval> | null = null;

  let pcmBatch: Int16Array[] = [];
  let pcmBatchSamples = 0;
  let firstCapturedAtMs = 0;
  let lastAudioCapturedAtMs = 0;
  let lastAudioSentAtMs = 0;
  let utteranceAnchorCapturedAtMs = 0;
  let lastInterimAtMs = 0;
  let liveTranslator: LiveStreamTranslator | null = null;

  function emit(ev: ProviderEvent): void {
    if (closedByCaller) {
      return;
    }
    callbacks?.onEvent(ev);
  }

  function clearKeepAliveTimer(): void {
    if (keepAliveTimer !== null) {
      clearInterval(keepAliveTimer);
      keepAliveTimer = null;
    }
  }

  function startKeepAliveTimer(socket: WebSocketLike): void {
    clearKeepAliveTimer();
    lastAudioSentAtMs = nowFn();
    keepAliveTimer = setInterval(() => {
      if (closedByCaller || ws !== socket || socket.readyState !== 1) {
        return;
      }
      if (nowFn() - lastAudioSentAtMs >= KEEPALIVE_IDLE_THRESHOLD_MS) {
        lastAudioSentAtMs = nowFn();
        socket.send(JSON.stringify({ type: 'KeepAlive' }));
      }
    }, KEEPALIVE_CHECK_INTERVAL_MS);
  }

  function buildUrl(): string {
    const endpointing = Math.min(
      1200,
      Math.max(100, Math.round(config.endpointingMs ?? 220)),
    );
    const utteranceEndMs = Math.min(2000, Math.max(1000, endpointing * 3));
    const params = new URLSearchParams({
      model: 'nova-3',
      encoding: 'linear16',
      sample_rate: '16000',
      channels: '1',
      interim_results: 'true',
      endpointing: String(endpointing),
      utterance_end_ms: String(utteranceEndMs),
      smart_format: 'true',
      no_delay: 'true',
      punctuate: 'true',
    });
    if (sourceLang && sourceLang !== 'auto') {
      params.set('language', sourceLang);
    } else {
      params.set('language', 'multi');
    }
    return `wss://api.deepgram.com/v1/listen?${params.toString()}`;
  }

  function flushPcmBatch(): void {
    if (!ws || ws.readyState !== 1 || pcmBatchSamples === 0) {
      return;
    }
    const merged =
      pcmBatch.length === 1 && pcmBatch[0] ? pcmBatch[0] : concatInt16(pcmBatch);
    lastAudioCapturedAtMs = firstCapturedAtMs;
    lastAudioSentAtMs = nowFn();
    pcmBatch = [];
    pcmBatchSamples = 0;
    firstCapturedAtMs = 0;
    ws.send(new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength));
  }

  function computeLatencyMs(capturedAtMs: number | null): number | null {
    const anchor = capturedAtMs && capturedAtMs > 0 ? capturedAtMs : lastAudioCapturedAtMs;
    return anchor > 0 ? Math.max(0, Math.round(nowFn() - anchor)) : null;
  }

  function ensureLiveTranslator(): LiveStreamTranslator {
    if (!liveTranslator) {
      liveTranslator = createLiveStreamTranslator({
        translator: config.translator,
        sourceLang,
        targetLang,
        translationContext: config.translationContext,
        telemetryMode: 'LIVE',
        providerTag: 'Deepgram',
        emit,
        computeLatencyMs: (capturedAtMs) => computeLatencyMs(capturedAtMs),
      });
    }
    return liveTranslator;
  }

  return {
    id: 'deepgram-live',
    deliveryMode: 'pcm-stream',

    async connect(nextCallbacks: AudioAdapterCallbacks): Promise<void> {
      callbacks = nextCallbacks;
      closedByCaller = false;
      utteranceAnchorCapturedAtMs = 0;
      liveTranslator?.dispose();
      liveTranslator = null;

      if (!config.apiKey.trim()) {
        emit({
          kind: 'error',
          code: 'AUTH_REQUIRED',
          message: 'Deepgram API key is required for Deepgram Live mode.',
        });
        return;
      }

      const translatorCoord = ensureLiveTranslator();

      await new Promise<void>((resolve) => {
        let settled = false;
        const socket = createWs(buildUrl(), ['token', config.apiKey]);
        ws = socket;

        socket.onopen = () => {
          if (closedByCaller || ws !== socket) {
            if (!settled) {
              settled = true;
              resolve();
            }
            return;
          }
          startKeepAliveTimer(socket);
          emit({ kind: 'status', telemetryMode: 'LIVE' });
          if (!settled) {
            settled = true;
            resolve();
          }
        };

        socket.onmessage = (ev) => {
          if (closedByCaller || ws !== socket || typeof ev.data !== 'string') {
            return;
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(ev.data);
          } catch {
            return;
          }
          const msg = extractDeepgramPayload(parsed);
          if (msg.kind === 'ignore') {
            return;
          }

          if (msg.kind === 'utterance-end') {
            const pendingText = translatorCoord.getPendingInterimText();
            const quietLongEnough =
              lastInterimAtMs === 0 || nowFn() - lastInterimAtMs >= 700;
            if (pendingText && quietLongEnough) {
              const anchor = utteranceAnchorCapturedAtMs || lastAudioCapturedAtMs || null;
              utteranceAnchorCapturedAtMs = 0;
              lastInterimAtMs = 0;
              translatorCoord.commitFinal(pendingText, anchor);
            }
            return;
          }

          if (!msg.transcript) {
            if (msg.speechFinal) {
              const pendingText = translatorCoord.getPendingInterimText();
              if (pendingText) {
                const anchor = utteranceAnchorCapturedAtMs || lastAudioCapturedAtMs || null;
                utteranceAnchorCapturedAtMs = 0;
                lastInterimAtMs = 0;
                translatorCoord.commitFinal(pendingText, anchor);
              }
            }
            return;
          }

          if (msg.isFinal) {
            const anchor = utteranceAnchorCapturedAtMs || lastAudioCapturedAtMs || null;
            utteranceAnchorCapturedAtMs = 0;
            lastInterimAtMs = 0;
            translatorCoord.commitFinal(msg.transcript, anchor);
            return;
          }

          if (utteranceAnchorCapturedAtMs === 0 && lastAudioCapturedAtMs > 0) {
            utteranceAnchorCapturedAtMs = lastAudioCapturedAtMs;
          }
          lastInterimAtMs = nowFn();
          translatorCoord.pushInterim(
            msg.transcript,
            utteranceAnchorCapturedAtMs || lastAudioCapturedAtMs || null,
          );
        };

        socket.onerror = () => {
          if (!settled) {
            settled = true;
            resolve();
          }
          if (closedByCaller || ws !== socket) {
            return;
          }
          emit({
            kind: 'error',
            code: 'CONNECTION_ERROR',
            message: '[SubPulse:Deepgram] WebSocket connection error',
          });
        };

        socket.onclose = (ev) => {
          if (!settled) {
            settled = true;
            resolve();
          }
          if (ws !== socket) {
            return;
          }
          clearKeepAliveTimer();
          ws = null;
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
      if (pcmBatchSamples >= MIN_FLUSH_SAMPLES) {
        flushPcmBatch();
      }
    },

    updateLanguages(nextSource: string, nextTarget: string): void {
      sourceLang = nextSource;
      targetLang = nextTarget;
      liveTranslator?.updateLanguages(nextSource, nextTarget);
    },

    close(): void {
      closedByCaller = true;
      clearKeepAliveTimer();
      liveTranslator?.dispose();
      liveTranslator = null;
      utteranceAnchorCapturedAtMs = 0;
      lastInterimAtMs = 0;
      pcmBatch = [];
      pcmBatchSamples = 0;
      if (ws) {
        ws.close(1000, 'SubPulse stopped');
        ws = null;
      }
    },
  };
}
