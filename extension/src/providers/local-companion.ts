import { createPrefixStabilizer } from '../core/prefix-stabilizer';
import { pushBilingualContext } from '../core/prompt-builder';
import type {
  BilingualContextPair,
  TranslationContextConfig,
} from '../shared/types';
import { isLikelyHallucination } from './whisper-vad';
import type { TextTranslator } from './text-translator';
import {
  createBrowserWebSocket,
  type AudioAdapterCallbacks,
  type AudioProviderAdapter,
  type FetchLike,
  type ProviderEvent,
  type WebSocketFactory,
  type WebSocketLike,
} from './types';

export interface LocalCompanionConfig {
  readonly host: string;
  readonly port: number;
  readonly token: string;
  readonly model?: string;
  readonly sourceLang: string;
  readonly targetLang: string;
  readonly translator: TextTranslator;
  readonly translationContext?: TranslationContextConfig;
  readonly wsFactory?: WebSocketFactory;
  readonly fetchImpl?: FetchLike;
  readonly nowMs?: () => number;
  readonly maxReconnectAttempts?: number;
  readonly reconnectBaseMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAllowedLoopback(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return normalized === '127.0.0.1' || normalized === 'localhost';
}

function buildBinaryPcmPacket(chunks: readonly Int16Array[], capturedAtMs: number): Uint8Array {
  let totalSamples = 0;
  for (const chunk of chunks) {
    totalSamples += chunk.length;
  }
  const buffer = new ArrayBuffer(8 + totalSamples * 2);
  const view = new DataView(buffer);
  const safeTimestamp = Number.isFinite(capturedAtMs)
    ? Math.max(0, Math.round(capturedAtMs))
    : 0;
  view.setBigUint64(0, BigInt(safeTimestamp), true);

  let sampleOffset = 0;
  for (const chunk of chunks) {
    for (let i = 0; i < chunk.length; i += 1) {
      view.setInt16(8 + (sampleOffset + i) * 2, chunk[i] ?? 0, true);
    }
    sampleOffset += chunk.length;
  }
  return new Uint8Array(buffer);
}

export function createLocalCompanionAdapter(
  config: LocalCompanionConfig,
): AudioProviderAdapter {
  const nowFn = config.nowMs ?? (() => Date.now());
  const createWs: WebSocketFactory = config.wsFactory ?? createBrowserWebSocket;
  const maxReconnectAttempts = Math.max(0, config.maxReconnectAttempts ?? 5);
  const reconnectBaseMs = Math.max(0, config.reconnectBaseMs ?? 1000);
  const stabilizer = createPrefixStabilizer();

  let sourceLang = config.sourceLang;
  let targetLang = config.targetLang;
  let callbacks: AudioAdapterCallbacks | null = null;
  let ws: WebSocketLike | null = null;
  let closed = false;
  let reconnectAttempts = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let cancelPendingOpen: (() => void) | null = null;
  let recentContextPairs: BilingualContextPair[] = [];
  const contextWindowSize = config.translationContext?.contextWindowSize ?? 4;

  let pcmBatch: Int16Array[] = [];
  let pcmSamples = 0;
  let batchCapturedAtMs = 0;

  let utteranceId = 0;
  let lastStableOriginal = '';
  let lastStableTranslated = '';
  let translationInFlight = false;
  let pendingInterim: {
    readonly utterance: number;
    readonly originalFull: string;
    readonly stableSource: string;
    readonly capturedAtMs: number | null;
    readonly inferenceMs: number | null;
  } | null = null;

  function emit(ev: ProviderEvent): void {
    if (closed) {
      return;
    }
    callbacks?.onEvent(ev);
  }

  function clearReconnectTimer(): void {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function resetStabilizerState(): void {
    utteranceId += 1;
    lastStableOriginal = '';
    lastStableTranslated = '';
    pendingInterim = null;
    stabilizer.reset();
  }

  function computeLatencyMs(
    capturedAtMs: number | null,
    inferenceMs: number | null,
  ): number | null {
    if (capturedAtMs !== null && capturedAtMs > 0) {
      return Math.max(0, Math.round(nowFn() - capturedAtMs));
    }
    return inferenceMs;
  }

  function flushBatch(): void {
    if (!ws || ws.readyState !== 1 || pcmSamples === 0) {
      return;
    }
    const packet = buildBinaryPcmPacket(pcmBatch, batchCapturedAtMs);
    pcmBatch = [];
    pcmSamples = 0;
    batchCapturedAtMs = 0;
    ws.send(packet);
  }

  async function translateAndEmitInterim(
    currentUtterance: number,
    originalFull: string,
    stableSource: string,
    capturedAtMs: number | null,
    inferenceMs: number | null,
  ): Promise<void> {
    if (!stableSource || closed) {
      return;
    }
    if (translationInFlight) {
      pendingInterim = {
        utterance: currentUtterance,
        originalFull,
        stableSource,
        capturedAtMs,
        inferenceMs,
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
      if (closed || currentUtterance !== utteranceId || !translated) {
        return;
      }
      const trimmedTranslation = translated.trim();
      if (!trimmedTranslation) {
        return;
      }
      lastStableTranslated = trimmedTranslation;
      emit({
        kind: 'interim',
        originalText: originalFull,
        translatedText: trimmedTranslation,
        stableText: trimmedTranslation,
        unstableText: '',
        latencyMs: computeLatencyMs(capturedAtMs, inferenceMs),
        telemetryMode: 'LOCAL',
      });
    } catch {
      // Skip transient interim translation failure; final pass will translate cleanly
    } finally {
      translationInFlight = false;
      if (
        !closed &&
        pendingInterim !== null &&
        pendingInterim.utterance === utteranceId
      ) {
        const next = pendingInterim;
        pendingInterim = null;
        void translateAndEmitInterim(
          next.utterance,
          next.originalFull,
          next.stableSource,
          next.capturedAtMs,
          next.inferenceMs,
        );
      } else {
        pendingInterim = null;
      }
    }
  }

  async function handleIncomingPayload(parsed: unknown): Promise<void> {
    if (closed || !isRecord(parsed) || typeof parsed.kind !== 'string') {
      return;
    }

    if (parsed.kind === 'ready') {
      emit({ kind: 'status', telemetryMode: 'LOCAL' });
      return;
    }

    if (parsed.kind === 'error') {
      emit({
        kind: 'error',
        code: parsed.code === 'AUTH_REQUIRED' ? 'AUTH_REQUIRED' : 'CONNECTION_ERROR',
        message:
          typeof parsed.message === 'string'
            ? parsed.message
            : '[SubPulse:LocalCompanion] Companion reported error',
      });
      return;
    }

    if (parsed.kind !== 'interim' && parsed.kind !== 'final') {
      return;
    }

    const originalText =
      typeof parsed.originalText === 'string' ? parsed.originalText.trim() : '';
    let translatedText =
      typeof parsed.translatedText === 'string' ? parsed.translatedText.trim() : '';

    if (!originalText && !translatedText) {
      return;
    }
    if (originalText && isLikelyHallucination(originalText)) {
      if (parsed.kind === 'final') {
        resetStabilizerState();
      }
      return;
    }

    const capturedAtMs =
      typeof parsed.capturedAtMs === 'number' && Number.isFinite(parsed.capturedAtMs)
        ? parsed.capturedAtMs
        : null;
    const inferenceMs =
      typeof parsed.inferenceMs === 'number' && Number.isFinite(parsed.inferenceMs)
        ? parsed.inferenceMs
        : null;

    if (parsed.kind === 'interim') {
      if (!translatedText && originalText) {
        const stabilized = stabilizer.pushInterim(originalText);
        if (
          stabilized.stableText &&
          stabilized.stableText !== lastStableOriginal
        ) {
          lastStableOriginal = stabilized.stableText;
          void translateAndEmitInterim(
            utteranceId,
            originalText,
            stabilized.stableText,
            capturedAtMs,
            inferenceMs,
          );
        }
        return;
      }

      emit({
        kind: 'interim',
        originalText,
        translatedText: translatedText || originalText,
        latencyMs: computeLatencyMs(capturedAtMs, inferenceMs),
        telemetryMode: 'LOCAL',
      });
      return;
    }

    stabilizer.commitFinal(originalText);
    utteranceId += 1;
    lastStableOriginal = '';
    pendingInterim = null;
    const fallbackStableTranslated = lastStableTranslated;
    lastStableTranslated = '';

    if (!translatedText && originalText) {
      try {
        const [translated] = await config.translator.translateBatch([originalText], {
          sourceLang,
          targetLang,
          contextLines: recentContextPairs.map((p) => p.original),
          contextPairs: recentContextPairs,
          translationContext: config.translationContext,
        });
        translatedText = (translated || fallbackStableTranslated || originalText).trim();
      } catch (err: unknown) {
        emit({
          kind: 'error',
          code: 'CONNECTION_ERROR',
          message:
            err instanceof Error
              ? err.message
              : '[SubPulse:LocalCompanion] Translation failed',
        });
        return;
      }
    }

    if (closed) {
      return;
    }

    const resolvedTranslation = translatedText || fallbackStableTranslated || originalText;

    if (originalText) {
      recentContextPairs = pushBilingualContext(
        recentContextPairs,
        {
          original: originalText,
          ...(resolvedTranslation ? { translated: resolvedTranslation } : {}),
        },
        contextWindowSize,
      );
    }

    emit({
      kind: 'final',
      originalText,
      translatedText: resolvedTranslation,
      latencyMs: computeLatencyMs(capturedAtMs, inferenceMs),
      telemetryMode: 'LOCAL',
    });
  }

  function scheduleReconnect(): void {
    if (closed || reconnectAttempts >= maxReconnectAttempts) {
      if (!closed && reconnectAttempts >= maxReconnectAttempts) {
        emit({
          kind: 'error',
          code: 'CONNECTION_ERROR',
          message: '[SubPulse:LocalCompanion] Reconnect attempts exhausted',
        });
      }
      return;
    }
    clearReconnectTimer();
    reconnectAttempts += 1;
    const delayMs = Math.min(8000, reconnectBaseMs * 2 ** (reconnectAttempts - 1));
    emit({ kind: 'status', telemetryMode: 'RECONNECTING' });
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!closed && callbacks) {
        void openSocket();
      }
    }, delayMs);
  }

  function openSocket(): Promise<void> {
    if (closed) {
      return Promise.resolve();
    }
    const url = `ws://${config.host.trim()}:${config.port}/ws/stream?token=${encodeURIComponent(config.token.trim())}`;

    return new Promise<void>((resolve) => {
      let settled = false;
      const socket = createWs(url);
      socket.binaryType = 'arraybuffer';
      ws = socket;

      const settle = (): void => {
        if (!settled) {
          settled = true;
          if (cancelPendingOpen === settle) {
            cancelPendingOpen = null;
          }
          resolve();
        }
      };

      let openedThisAttempt = false;
      let handshakeErrorTimer: ReturnType<typeof setTimeout> | null = null;
      const clearHandshakeErrorTimer = (): void => {
        if (handshakeErrorTimer !== null) {
          clearTimeout(handshakeErrorTimer);
          handshakeErrorTimer = null;
        }
      };
      const settleClean = (): void => {
        clearHandshakeErrorTimer();
        settle();
      };
      cancelPendingOpen = settleClean;

      socket.onopen = () => {
        openedThisAttempt = true;
        settleClean();
        if (closed || ws !== socket) {
          return;
        }
        reconnectAttempts = 0;
        socket.send(
          JSON.stringify({
            type: 'config',
            sourceLang,
            targetLang,
            ...(config.model ? { model: config.model } : {}),
          }),
        );
        emit({ kind: 'status', telemetryMode: 'LOCAL' });
      };

      socket.onmessage = (ev) => {
        if (closed || ws !== socket) {
          return;
        }
        if (typeof ev.data !== 'string') {
          return;
        }
        try {
          const parsed: unknown = JSON.parse(ev.data);
          void handleIncomingPayload(parsed);
        } catch {
          // Ignore malformed JSON frames
        }
      };

      const emitConnectionError = (): void => {
        emit({
          kind: 'error',
          code: 'CONNECTION_ERROR',
          message: '[SubPulse:LocalCompanion] Failed to reach companion WebSocket server',
        });
      };

      socket.onerror = () => {
        if (closed || ws !== socket) {
          settleClean();
          return;
        }
        // During initial handshake, Chromium fires onerror immediately before onclose(1006)
        // on HTTP 401 rejection. Defer briefly so onclose + /health can classify AUTH_REQUIRED.
        if (!openedThisAttempt && (config.fetchImpl || !config.wsFactory)) {
          clearHandshakeErrorTimer();
          handshakeErrorTimer = setTimeout(() => {
            handshakeErrorTimer = null;
            if (!closed && ws === socket && !openedThisAttempt) {
              emitConnectionError();
            }
            settleClean();
          }, 60);
          return;
        }
        settleClean();
        emitConnectionError();
      };

      socket.onclose = (ev) => {
        clearHandshakeErrorTimer();
        if (closed || ws !== socket) {
          settleClean();
          return;
        }
        ws = null;
        const code = ev.code ?? 0;
        if (code === 1008 || code === 4001 || code === 4003) {
          settleClean();
          clearReconnectTimer();
          emit({
            kind: 'error',
            code: 'AUTH_REQUIRED',
            message: '[SubPulse:LocalCompanion] Companion token rejected',
          });
          return;
        }
        if (code === 1006 && !openedThisAttempt && (config.fetchImpl || !config.wsFactory)) {
          const fetchFn: FetchLike =
            config.fetchImpl ?? ((input, init) => fetch(input, init));
          void fetchFn(`http://${config.host.trim()}:${config.port}/health`)
            .then((res) => {
              if (closed) {
                return;
              }
              if (res.ok) {
                clearReconnectTimer();
                emit({
                  kind: 'error',
                  code: 'AUTH_REQUIRED',
                  message:
                    '[SubPulse:LocalCompanion] Companion token rejected (HTTP 401)',
                });
                return;
              }
              emitConnectionError();
              scheduleReconnect();
            })
            .catch(() => {
              if (!closed) {
                emitConnectionError();
                scheduleReconnect();
              }
            })
            .finally(() => {
              settleClean();
            });
          return;
        }
        settleClean();
        if (code !== 1000) {
          scheduleReconnect();
        }
      };
    });
  }

  return {
    id: 'local-companion',
    deliveryMode: 'pcm-stream',

    async connect(nextCallbacks: AudioAdapterCallbacks): Promise<void> {
      callbacks = nextCallbacks;
      closed = false;
      reconnectAttempts = 0;
      clearReconnectTimer();
      resetStabilizerState();

      if (!isAllowedLoopback(config.host)) {
        emit({
          kind: 'error',
          code: 'CONNECTION_ERROR',
          message: '[SubPulse:LocalCompanion] Only 127.0.0.1 or localhost hosts are permitted',
        });
        return;
      }

      if (!config.token.trim()) {
        emit({
          kind: 'error',
          code: 'AUTH_REQUIRED',
          message: 'Local Companion token is required.',
        });
        return;
      }

      await openSocket();
    },

    pushPcmFrame(pcm16k: Int16Array, capturedAtMs: number): void {
      if (closed) {
        return;
      }
      const safeCapturedAtMs = Number.isFinite(capturedAtMs) ? capturedAtMs : nowFn();
      if (pcmSamples === 0) {
        batchCapturedAtMs = safeCapturedAtMs;
      }
      pcmBatch.push(pcm16k);
      pcmSamples += pcm16k.length;
      if (!ws || ws.readyState !== 1) {
        const maxBufferedSamples = 16000;
        while (pcmSamples > maxBufferedSamples && pcmBatch.length > 1) {
          const dropped = pcmBatch.shift();
          if (dropped) {
            pcmSamples -= dropped.length;
          }
        }
        return;
      }
      if (pcmSamples >= 640) {
        flushBatch();
      }
    },

    updateLanguages(nextSource: string, nextTarget: string): void {
      if (nextTarget !== targetLang) {
        recentContextPairs = [];
      }
      sourceLang = nextSource;
      targetLang = nextTarget;
      if (!closed && ws && ws.readyState === 1) {
        ws.send(JSON.stringify({ type: 'config', sourceLang, targetLang }));
      }
    },

    close(): void {
      closed = true;
      clearReconnectTimer();
      cancelPendingOpen?.();
      cancelPendingOpen = null;
      pcmBatch = [];
      pcmSamples = 0;
      recentContextPairs = [];
      resetStabilizerState();
      if (ws) {
        const currentWs = ws;
        ws = null;
        currentWs.close(1000, 'SubPulse stopped');
      }
    },
  };
}
