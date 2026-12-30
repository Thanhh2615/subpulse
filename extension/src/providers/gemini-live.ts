import { createPrefixStabilizer } from '../core/prefix-stabilizer';
import { buildLiveAudioSystemPrompt } from '../core/prompt-builder';
import type { TranslationContextConfig } from '../shared/types';
import {
  classifyGeminiThinkingRejection,
  computeNextGeminiThinkingConfig,
  GEMINI_THINKING_MAX_ATTEMPTS,
  getGeminiThinkingConfig,
  markGeminiThinkingRejected,
  type GeminiThinkingConfig,
} from './gemini-thinking';
import { parseGeminiModels } from './model-fetcher';
import {
  createBrowserWebSocket,
  type AudioAdapterCallbacks,
  type AudioProviderAdapter,
  type FetchLike,
  type ProviderEvent,
  type WebSocketFactory,
  type WebSocketLike,
} from './types';

const MAX_LIVE_MODEL_CANDIDATES = 2;
const LIVE_NON_THINKING_FALLBACK_STEPS = 2;
const MAX_LIVE_CONNECT_ATTEMPTS =
  MAX_LIVE_MODEL_CANDIDATES * GEMINI_THINKING_MAX_ATTEMPTS +
  LIVE_NON_THINKING_FALLBACK_STEPS;

export interface GeminiLiveConfig {
  readonly apiKey: string;
  readonly model: string;
  readonly sourceLang: string;
  readonly targetLang: string;
  readonly translationContext?: TranslationContextConfig;
  readonly wsFactory?: WebSocketFactory;
  readonly fetchImpl?: FetchLike;
  readonly nowMs?: () => number;
  readonly batchMs?: number;
  readonly setupTimeoutMs?: number;
  readonly silenceDurationMs?: number;
  readonly maxTurnDurationMs?: number;
  readonly goAwayReconnectDelayMs?: number;
}

type HandshakeOutcome =
  | { readonly kind: 'ready' }
  | { readonly kind: 'retry' }
  | { readonly kind: 'aborted' }
  | {
      readonly kind: 'fatal';
      readonly code: 'AUTH_REQUIRED' | 'CONNECTION_ERROR';
      readonly message: string;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function int16ToBase64(pcm: Int16Array): string {
  const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let binary = '';
  const chunkSize = 0x4000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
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

function tryDecodeSyncText(data: unknown): string | null {
  if (typeof data === 'string') {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return new TextDecoder().decode(new Uint8Array(data));
  }
  return null;
}

function isAuthCloseReason(code: number, reason: string): boolean {
  if (code === 4001 || code === 4003) {
    return true;
  }
  if (code !== 1007 && code !== 1008) {
    return false;
  }
  return /api.?key|unauth|permission|denied|forbidden|credential|invalid.?key/i.test(
    reason,
  );
}

function namesUnknownNonThinkingField(reason: string): boolean {
  return /(?:unknown name|unrecognized field)\s+"(?!thinking)/i.test(reason);
}

function clampFiniteInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const numeric =
    typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  return Math.min(max, Math.max(min, Math.round(numeric)));
}

async function discoverActiveLiveModel(
  apiKey: string,
  excludedModel: string,
  fetchFn: FetchLike,
): Promise<string | null> {
  try {
    const res = await fetchFn(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}&pageSize=200`,
      { method: 'GET' },
    );
    if (!res.ok) {
      return null;
    }
    const parsed = parseGeminiModels(await res.json());
    const alt = parsed.find(
      (m) => m.category === 'live-audio' && m.id !== excludedModel,
    );
    return alt?.id ?? null;
  } catch {
    return null;
  }
}

function computeInt16Rms(pcm: Int16Array): number {
  if (pcm.length === 0) {
    return 0;
  }
  let sumSq = 0;
  for (let i = 0; i < pcm.length; i += 1) {
    const norm = (pcm[i] ?? 0) / 32768;
    sumSq += norm * norm;
  }
  return Math.sqrt(sumSq / pcm.length);
}

function appendBoundedInput(current: string, delta: string, maxChars = 600): string {
  const combined = (current + delta).replace(/\s+/g, ' ');
  if (combined.length <= maxChars) {
    return combined;
  }
  return combined.slice(combined.length - maxChars).trimStart();
}

interface ExtractedGeminiLiveTurn {
  readonly setupComplete: boolean;
  readonly textDelta: string;
  readonly inputTextDelta: string;
  readonly turnComplete: boolean;
  readonly interrupted: boolean;
  readonly resumptionHandle: string | null;
  readonly goAway: boolean;
}

function extractGeminiLiveTurn(parsed: unknown): ExtractedGeminiLiveTurn {
  if (!isRecord(parsed)) {
    return {
      setupComplete: false,
      textDelta: '',
      inputTextDelta: '',
      turnComplete: false,
      interrupted: false,
      resumptionHandle: null,
      goAway: false,
    };
  }
  const setupComplete = 'setupComplete' in parsed;
  const goAway = 'goAway' in parsed && isRecord(parsed.goAway);

  let resumptionHandle: string | null = null;
  if (isRecord(parsed.sessionResumptionUpdate)) {
    const update = parsed.sessionResumptionUpdate;
    const rawHandle = typeof update.newHandle === 'string' ? update.newHandle.trim() : '';
    if (rawHandle.length > 0 && update.resumable !== false) {
      resumptionHandle = rawHandle;
    }
  }

  if (!isRecord(parsed.serverContent)) {
    return {
      setupComplete,
      textDelta: '',
      inputTextDelta: '',
      turnComplete: false,
      interrupted: false,
      resumptionHandle,
      goAway,
    };
  }

  const sc = parsed.serverContent;
  const turnComplete = sc.turnComplete === true;
  const interrupted = sc.interrupted === true;
  const inputTextDelta =
    isRecord(sc.inputTranscription) && typeof sc.inputTranscription.text === 'string'
      ? sc.inputTranscription.text
      : '';

  let textDelta = '';
  if (
    isRecord(sc.outputTranscription) &&
    typeof sc.outputTranscription.text === 'string'
  ) {
    textDelta = sc.outputTranscription.text;
  } else if (isRecord(sc.modelTurn) && Array.isArray(sc.modelTurn.parts)) {
    for (const part of sc.modelTurn.parts) {
      if (
        isRecord(part) &&
        part.thought !== true &&
        typeof part.text === 'string'
      ) {
        textDelta += part.text;
      }
    }
  }

  return {
    setupComplete,
    textDelta,
    inputTextDelta,
    turnComplete,
    interrupted,
    resumptionHandle,
    goAway,
  };
}

export function createGeminiLiveAdapter(
  config: GeminiLiveConfig,
): AudioProviderAdapter {
  const nowFn = config.nowMs ?? (() => Date.now());
  const batchMs = clampFiniteInt(config.batchMs, 40, 20, 500);
  const batchSamplesTarget = Math.max(
    320,
    Math.round((batchMs * 16000) / 1000),
  );
  const setupTimeoutMs = clampFiniteInt(config.setupTimeoutMs, 8000, 100, 60000);
  const silenceDurationMs = clampFiniteInt(config.silenceDurationMs, 450, 300, 1200);
  const maxTurnDurationMs = clampFiniteInt(config.maxTurnDurationMs, 4000, 2000, 8000);
  const goAwayReconnectDelayMs = clampFiniteInt(
    config.goAwayReconnectDelayMs,
    50,
    0,
    60000,
  );
  const createWs: WebSocketFactory = config.wsFactory ?? createBrowserWebSocket;
  const fetchFn: FetchLike = config.fetchImpl ?? ((i, init) => fetch(i, init));
  const stabilizer = createPrefixStabilizer();
  const proactivelyClosedSockets = new WeakSet<WebSocketLike>();

  let activeModel = config.model.replace(/^models\//, '').trim();
  let useAudioTranscription = /native-audio/i.test(activeModel);
  let useAdvancedSetup = true;
  let advancedConfigFallbackTried = false;
  let modalityFallbackTried = false;
  let discoveredModelTried = false;
  let liveThinkingOverride: { readonly config: GeminiThinkingConfig | undefined } | null =
    null;
  let pendingLiveThinkingRejection: GeminiThinkingConfig | null = null;
  let liveAmbiguousThinkingProbeUsed = false;
  let resumptionHandle = '';

  let sourceLang = config.sourceLang;
  let targetLang = config.targetLang;
  let callbacks: AudioAdapterCallbacks | null = null;
  let ws: WebSocketLike | null = null;
  let setupReady = false;
  let closedByCaller = false;
  let reconnectAttempts = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let goAwayTimer: ReturnType<typeof setTimeout> | null = null;
  let abortActiveHandshake: (() => void) | null = null;

  let pcmBatch: Int16Array[] = [];
  let pcmBatchSamples = 0;
  let batchFirstCapturedAtMs = 0;
  let lastAudioSentCapturedAtMs = 0;
  let wasVoicedBatch = false;
  let lastSpeechDipCapturedAtMs = 0;
  let noiseFloorRms = 0.008;
  let recentPeakRms = 0;
  let unflushedSpeechStartMs = 0;
  let unflushedVoicedMs = 0;
  let consecutiveSilentMs = 0;
  let modelTurnInProgress = false;
  let pendingClientFlushReply = false;
  let pendingTurnText = '';
  let pendingInputText = '';
  let activeInputText = '';

  function resetWatchdogWindow(): void {
    unflushedSpeechStartMs = 0;
    unflushedVoicedMs = 0;
    consecutiveSilentMs = 0;
    recentPeakRms = 0;
  }

  function emit(ev: ProviderEvent): void {
    if (closedByCaller) {
      return;
    }
    callbacks?.onEvent(ev);
  }

  function clearLiveThinkingProbe(): void {
    liveThinkingOverride = null;
    pendingLiveThinkingRejection = null;
  }

  function resolveLiveThinkingConfig(): GeminiThinkingConfig | undefined {
    if (liveThinkingOverride) {
      return liveThinkingOverride.config;
    }
    return getGeminiThinkingConfig(activeModel);
  }

  function commitLiveThinkingProbe(): void {
    if (!pendingLiveThinkingRejection) {
      return;
    }
    markGeminiThinkingRejected(
      activeModel,
      pendingLiveThinkingRejection,
      'generic',
    );
    clearLiveThinkingProbe();
  }

  function buildSystemPrompt(): string {
    return buildLiveAudioSystemPrompt({
      sourceLang,
      targetLang,
      translationContext: config.translationContext,
    });
  }

  function maybeFlushBufferedSpeech(
    rms: number,
    isVoiced: boolean,
    batchStartMs: number,
    batchDurationMs: number,
  ): void {
    if (!ws || ws.readyState !== 1 || unflushedSpeechStartMs === 0) {
      return;
    }
    if (unflushedVoicedMs < 600) {
      if (!isVoiced && consecutiveSilentMs >= silenceDurationMs + 400) {
        resetWatchdogWindow();
      }
      return;
    }

    const elapsedMs = Math.max(
      unflushedVoicedMs,
      batchStartMs + batchDurationMs - unflushedSpeechStartMs,
    );
    const softFlushMs = Math.round(maxTurnDurationMs * 0.78);
    const isEnergyValley =
      !isVoiced || (recentPeakRms > 0 && rms < recentPeakRms * 0.45);
    const shouldPauseFlush =
      !modelTurnInProgress && consecutiveSilentMs >= silenceDurationMs + 250;
    const shouldSoftValleyFlush =
      !modelTurnInProgress && elapsedMs >= softFlushMs && isEnergyValley;
    const shouldHardFlush =
      (!modelTurnInProgress && elapsedMs >= maxTurnDurationMs) ||
      elapsedMs >= maxTurnDurationMs * 2;

    if (!shouldPauseFlush && !shouldSoftValleyFlush && !shouldHardFlush) {
      return;
    }

    ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
    resetWatchdogWindow();
    pendingClientFlushReply = true;
    if (lastSpeechDipCapturedAtMs === 0) {
      lastSpeechDipCapturedAtMs = batchStartMs + batchDurationMs;
    }
  }

  function flushPcmBatch(): void {
    if (!setupReady || !ws || ws.readyState !== 1 || pcmBatchSamples === 0) {
      return;
    }
    const merged = concatInt16(pcmBatch);
    const batchStartMs = batchFirstCapturedAtMs;
    const batchDurationMs = Math.round((merged.length * 1000) / 16000);
    const rms = computeInt16Rms(merged);
    const voicedThreshold = Math.max(0.015, noiseFloorRms * 2.2);
    const isVoiced = rms >= voicedThreshold;

    if (isVoiced) {
      wasVoicedBatch = true;
      lastSpeechDipCapturedAtMs = 0;
      consecutiveSilentMs = 0;
      recentPeakRms = Math.max(rms, recentPeakRms * 0.92);
      if (unflushedSpeechStartMs === 0) {
        unflushedSpeechStartMs = batchStartMs;
      }
      unflushedVoicedMs += batchDurationMs;
    } else {
      noiseFloorRms = Math.min(
        0.035,
        Math.max(0.004, noiseFloorRms * 0.94 + Math.min(rms, 0.04) * 0.06),
      );
      if (wasVoicedBatch && rms < Math.max(0.012, voicedThreshold * 0.8)) {
        wasVoicedBatch = false;
        lastSpeechDipCapturedAtMs = batchStartMs;
      }
      if (unflushedSpeechStartMs > 0) {
        consecutiveSilentMs += batchDurationMs;
      }
    }

    lastAudioSentCapturedAtMs = batchStartMs;
    pcmBatch = [];
    pcmBatchSamples = 0;
    batchFirstCapturedAtMs = 0;

    ws.send(
      JSON.stringify({
        realtimeInput: {
          audio: {
            mimeType: 'audio/pcm;rate=16000',
            data: int16ToBase64(merged),
          },
        },
      }),
    );

    maybeFlushBufferedSpeech(rms, isVoiced, batchStartMs, batchDurationMs);
  }

  function clearScheduledReconnects(): void {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (goAwayTimer) {
      clearTimeout(goAwayTimer);
      goAwayTimer = null;
    }
  }

  function scheduleReconnect(): void {
    if (closedByCaller || reconnectAttempts >= 4) {
      return;
    }
    if (goAwayTimer || reconnectTimer) {
      return;
    }
    reconnectAttempts += 1;
    const delayMs = Math.min(8000, 1000 * 2 ** (reconnectAttempts - 1));
    emit({ kind: 'status', telemetryMode: 'RECONNECTING' });
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!closedByCaller && callbacks) {
        void openSocket();
      }
    }, delayMs);
  }

  function handleSteadyStateClose(code: number, reason: string): void {
    if (isAuthCloseReason(code, reason)) {
      emit({
        kind: 'error',
        code: 'AUTH_REQUIRED',
        message: `[SubPulse:GeminiLive] ${reason || 'Authentication rejected by Gemini Live API'}`,
      });
      return;
    }
    if (code === 1007 || code === 1008) {
      emit({
        kind: 'error',
        code: 'CONNECTION_ERROR',
        message: `[SubPulse:GeminiLive] Live session rejected (${code}): ${reason || 'Model does not support Live WebSocket'}`,
      });
      return;
    }
    if (!closedByCaller) {
      scheduleReconnect();
    }
  }

  function handleTurnOutput(
    textDelta: string,
    inputTextDelta: string,
    turnComplete: boolean,
    interrupted: boolean,
  ): void {
    if (!textDelta && !inputTextDelta && !turnComplete && !interrupted) {
      return;
    }
    if (inputTextDelta) {
      pendingInputText = appendBoundedInput(pendingInputText, inputTextDelta);
    }
    if (textDelta) {
      if (!modelTurnInProgress) {
        modelTurnInProgress = true;
        if (pendingClientFlushReply) {
          pendingClientFlushReply = false;
        } else {
          resetWatchdogWindow();
        }
      }
      if (
        pendingTurnText.length === 0 &&
        activeInputText.length === 0 &&
        pendingInputText.trim().length > 0
      ) {
        activeInputText = pendingInputText.trim();
        pendingInputText = '';
      }
      pendingTurnText += textDelta;
    }

    const anchorMs =
      lastSpeechDipCapturedAtMs > 0
        ? lastSpeechDipCapturedAtMs
        : lastAudioSentCapturedAtMs;
    const latencyMs =
      anchorMs > 0 ? Math.max(0, Math.round(nowFn() - anchorMs)) : null;

    if (turnComplete || interrupted) {
      modelTurnInProgress = false;
      const hasFrozenActive = activeInputText.length > 0;
      const originalText = hasFrozenActive
        ? activeInputText
        : pendingInputText.trim();
      if (!hasFrozenActive && originalText.length > 0) {
        pendingInputText = '';
      }
      activeInputText = '';
      lastSpeechDipCapturedAtMs = 0;

      const trimmed = pendingTurnText.trim();
      pendingTurnText = '';
      const committed = stabilizer.commitFinal(trimmed);
      if (trimmed) {
        emit({
          kind: 'final',
          originalText,
          translatedText: trimmed,
          stableText: committed.stableText || trimmed,
          unstableText: committed.unstableText,
          latencyMs,
          telemetryMode: 'LIVE',
        });
      }
      return;
    }

    if (textDelta && pendingTurnText.length > 0) {
      const stabilized = stabilizer.pushInterim(pendingTurnText);
      emit({
        kind: 'interim',
        originalText: activeInputText,
        translatedText: pendingTurnText,
        stableText: stabilized.stableText,
        unstableText: stabilized.unstableText,
        latencyMs,
        telemetryMode: 'LIVE',
      });
    }
  }

  function connectOnce(): Promise<HandshakeOutcome> {
    const url = `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${encodeURIComponent(config.apiKey)}`;

    return new Promise<HandshakeOutcome>((resolve) => {
      let handshakeSettled = false;
      setupReady = false;
      pendingTurnText = '';
      pendingInputText = '';
      activeInputText = '';
      wasVoicedBatch = false;
      lastSpeechDipCapturedAtMs = 0;
      noiseFloorRms = 0.008;
      modelTurnInProgress = false;
      pendingClientFlushReply = false;
      resetWatchdogWindow();
      stabilizer.reset();

      const socket = createWs(url);
      ws = socket;
      let sentThinkingConfig: GeminiThinkingConfig | undefined;

      let setupTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
        if (handshakeSettled) {
          return;
        }
        proactivelyClosedSockets.add(socket);
        if (ws === socket) {
          ws = null;
        }
        try {
          socket.close(1000, 'setup timeout');
        } catch {
          // Ignore socket close failures on timeout
        }
        finishHandshake({
          kind: 'fatal',
          code: 'CONNECTION_ERROR',
          message: `[SubPulse:GeminiLive] Live setup handshake timeout (${setupTimeoutMs}ms)`,
        });
      }, setupTimeoutMs);

      let errorGraceTimer: ReturnType<typeof setTimeout> | null = null;

      const clearHandshakeTimers = (): void => {
        if (setupTimer) {
          clearTimeout(setupTimer);
          setupTimer = null;
        }
        if (errorGraceTimer) {
          clearTimeout(errorGraceTimer);
          errorGraceTimer = null;
        }
        abortActiveHandshake = null;
      };

      const finishHandshake = (outcome: HandshakeOutcome): void => {
        if (handshakeSettled) {
          return;
        }
        handshakeSettled = true;
        clearHandshakeTimers();
        resolve(outcome);
      };

      abortActiveHandshake = () => {
        finishHandshake({ kind: 'aborted' });
      };

      socket.onopen = () => {
        if (closedByCaller || socket !== ws || proactivelyClosedSockets.has(socket)) {
          return;
        }
        const generationConfig: Record<string, unknown> = {
          responseModalities: [useAudioTranscription ? 'AUDIO' : 'TEXT'],
          temperature: 0.2,
        };
        if (useAdvancedSetup) {
          generationConfig.maxOutputTokens = 256;
          const thinkingConfig = resolveLiveThinkingConfig();
          sentThinkingConfig = thinkingConfig;
          if (thinkingConfig) {
            generationConfig.thinkingConfig = thinkingConfig;
          }
        }
        const setupConfig: Record<string, unknown> = {
          model: activeModel.startsWith('models/')
            ? activeModel
            : `models/${activeModel}`,
          generationConfig,
          systemInstruction: {
            parts: [{ text: buildSystemPrompt() }],
          },
        };
        if (useAudioTranscription) {
          setupConfig.outputAudioTranscription = {};
        }
        if (useAdvancedSetup) {
          setupConfig.realtimeInputConfig = {
            activityHandling: 'NO_INTERRUPTION',
            automaticActivityDetection: {
              disabled: false,
              startOfSpeechSensitivity: 'START_SENSITIVITY_LOW',
              endOfSpeechSensitivity: 'END_SENSITIVITY_HIGH',
              prefixPaddingMs: 40,
              silenceDurationMs,
            },
          };
          setupConfig.contextWindowCompression = {
            slidingWindow: {},
          };
          setupConfig.sessionResumption = resumptionHandle
            ? { handle: resumptionHandle }
            : {};
          setupConfig.inputAudioTranscription = {};
        }
        socket.send(JSON.stringify({ setup: setupConfig }));
      };

      const scheduleProactiveGoAwayReconnect = (): void => {
        if (closedByCaller || goAwayTimer || !callbacks) {
          return;
        }
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        goAwayTimer = setTimeout(() => {
          goAwayTimer = null;
          if (closedByCaller || !callbacks) {
            return;
          }
          setupReady = false;
          const oldWs = ws;
          ws = null;
          if (oldWs) {
            proactivelyClosedSockets.add(oldWs);
            try {
              oldWs.close(1000, 'goAway proactive reconnect');
            } catch {
              // Ignore socket close failure during proactive reconnect
            }
          }
          void openSocket();
        }, goAwayReconnectDelayMs);
      };

      const handleTextPayload = (rawText: string): void => {
        if (
          !rawText ||
          closedByCaller ||
          socket !== ws ||
          proactivelyClosedSockets.has(socket)
        ) {
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawText);
        } catch {
          return;
        }
        const turn = extractGeminiLiveTurn(parsed);

        if (turn.resumptionHandle) {
          resumptionHandle = turn.resumptionHandle;
        }

        if (turn.setupComplete && !setupReady) {
          commitLiveThinkingProbe();
          setupReady = true;
          reconnectAttempts = 0;
          emit({ kind: 'status', telemetryMode: 'LIVE' });
          finishHandshake({ kind: 'ready' });
          flushPcmBatch();
        }

        if (!setupReady) {
          return;
        }

        if (turn.goAway) {
          scheduleProactiveGoAwayReconnect();
        }

        handleTurnOutput(
          turn.textDelta,
          turn.inputTextDelta,
          turn.turnComplete,
          turn.interrupted,
        );
      };

      socket.onmessage = (ev) => {
        if (closedByCaller || socket !== ws || proactivelyClosedSockets.has(socket)) {
          return;
        }
        const syncText = tryDecodeSyncText(ev.data);
        if (syncText !== null) {
          handleTextPayload(syncText);
          return;
        }
        if (typeof Blob !== 'undefined' && ev.data instanceof Blob) {
          void ev.data.text().then(handleTextPayload).catch(() => {});
        }
      };

      socket.onerror = () => {
        if (closedByCaller || socket !== ws || proactivelyClosedSockets.has(socket)) {
          return;
        }
        if (setupReady) {
          emit({
            kind: 'error',
            code: 'CONNECTION_ERROR',
            message: '[SubPulse:GeminiLive] WebSocket transport error',
          });
          return;
        }
        if (!errorGraceTimer && !handshakeSettled) {
          errorGraceTimer = setTimeout(() => {
            proactivelyClosedSockets.add(socket);
            if (ws === socket) {
              ws = null;
            }
            try {
              socket.close(1000, 'handshake transport error');
            } catch {
              // Ignore close error on failed socket
            }
            finishHandshake({
              kind: 'fatal',
              code: 'CONNECTION_ERROR',
              message: '[SubPulse:GeminiLive] WebSocket transport error',
            });
          }, 25);
        }
      };

      socket.onclose = (ev) => {
        if (proactivelyClosedSockets.has(socket) || socket !== ws) {
          return;
        }
        const code = ev.code ?? 0;
        const reason = (ev.reason ?? '').trim();

        if (setupReady) {
          setupReady = false;
          handleSteadyStateClose(code, reason);
          return;
        }

        clearHandshakeTimers();
        if (closedByCaller) {
          finishHandshake({ kind: 'aborted' });
          return;
        }

        void (async () => {
          if (!isAuthCloseReason(code, reason) && (code === 1007 || code === 1008)) {
            if (
              !useAudioTranscription &&
              !modalityFallbackTried &&
              /modalit|voice|audio|text/i.test(reason)
            ) {
              useAudioTranscription = true;
              modalityFallbackTried = true;
              finishHandshake({ kind: 'retry' });
              return;
            }
            const liveThinkingConfig = useAdvancedSetup
              ? sentThinkingConfig
              : undefined;
            const thinkingRejection =
              code === 1007 && liveThinkingConfig
                ? classifyGeminiThinkingRejection(reason)
                : undefined;
            if (thinkingRejection?.kind === 'explicit' && liveThinkingConfig) {
              markGeminiThinkingRejected(
                activeModel,
                liveThinkingConfig,
                thinkingRejection.hint,
              );
              clearLiveThinkingProbe();
              finishHandshake({ kind: 'retry' });
              return;
            }
            if (
              thinkingRejection?.kind === 'ambiguous' &&
              liveThinkingConfig &&
              !liveAmbiguousThinkingProbeUsed &&
              !namesUnknownNonThinkingField(reason)
            ) {
              liveAmbiguousThinkingProbeUsed = true;
              liveThinkingOverride = {
                config: computeNextGeminiThinkingConfig(
                  activeModel,
                  liveThinkingConfig,
                  'generic',
                ),
              };
              pendingLiveThinkingRejection = liveThinkingConfig;
              finishHandshake({ kind: 'retry' });
              return;
            }
            if (
              code === 1007 &&
              useAdvancedSetup &&
              !advancedConfigFallbackTried
            ) {
              advancedConfigFallbackTried = true;
              useAdvancedSetup = false;
              resumptionHandle = '';
              clearLiveThinkingProbe();
              finishHandshake({ kind: 'retry' });
              return;
            }
            if (!discoveredModelTried) {
              discoveredModelTried = true;
              const altModel = await discoverActiveLiveModel(
                config.apiKey,
                activeModel,
                fetchFn,
              );
              if (altModel && altModel !== activeModel) {
                activeModel = altModel;
                useAudioTranscription = /native-audio/i.test(altModel);
                clearLiveThinkingProbe();
                liveAmbiguousThinkingProbeUsed = false;
                finishHandshake({ kind: 'retry' });
                return;
              }
            }
          }

          if (isAuthCloseReason(code, reason)) {
            finishHandshake({
              kind: 'fatal',
              code: 'AUTH_REQUIRED',
              message: `[SubPulse:GeminiLive] ${reason || 'Authentication rejected by Gemini Live API'}`,
            });
            return;
          }

          if (code === 1007 || code === 1008) {
            finishHandshake({
              kind: 'fatal',
              code: 'CONNECTION_ERROR',
              message: `[SubPulse:GeminiLive] Live session rejected (${code}): ${reason || 'Model does not support Live WebSocket or was deprecated'}`,
            });
            return;
          }

          finishHandshake({
            kind: 'fatal',
            code: 'CONNECTION_ERROR',
            message: `[SubPulse:GeminiLive] Handshake closed (${code}): ${reason || 'Connection closed before setupComplete'}`,
          });
        })();
      };
    });
  }

  async function openSocket(): Promise<void> {
    for (let attempt = 0; attempt < MAX_LIVE_CONNECT_ATTEMPTS; attempt += 1) {
      if (closedByCaller) {
        return;
      }
      const outcome = await connectOnce();
      if (closedByCaller || outcome.kind === 'ready' || outcome.kind === 'aborted') {
        return;
      }
      if (outcome.kind === 'fatal') {
        emit({
          kind: 'error',
          code: outcome.code,
          message: outcome.message,
        });
        return;
      }
    }
    emit({
      kind: 'error',
      code: 'CONNECTION_ERROR',
      message: '[SubPulse:GeminiLive] Live connection fallback attempts exhausted',
    });
  }

  return {
    id: 'gemini-live',
    deliveryMode: 'pcm-stream',

    async connect(nextCallbacks: AudioAdapterCallbacks): Promise<void> {
      clearScheduledReconnects();
      abortActiveHandshake?.();
      abortActiveHandshake = null;
      if (ws) {
        proactivelyClosedSockets.add(ws);
        try {
          ws.close(1000, 'reconnect');
        } catch {
          // Ignore close error on previous socket
        }
        ws = null;
      }
      callbacks = nextCallbacks;
      closedByCaller = false;
      reconnectAttempts = 0;
      useAdvancedSetup = true;
      advancedConfigFallbackTried = false;
      modalityFallbackTried = false;
      discoveredModelTried = false;
      clearLiveThinkingProbe();
      liveAmbiguousThinkingProbeUsed = false;
      resumptionHandle = '';
      if (!config.apiKey.trim()) {
        emit({
          kind: 'error',
          code: 'AUTH_REQUIRED',
          message: 'Gemini API key is required for Gemini Live mode.',
        });
        return;
      }
      await openSocket();
    },

    pushPcmFrame(pcm16k: Int16Array, capturedAtMs: number): void {
      if (closedByCaller) {
        return;
      }
      if (pcmBatchSamples === 0) {
        batchFirstCapturedAtMs = capturedAtMs;
      }
      pcmBatch.push(pcm16k);
      pcmBatchSamples += pcm16k.length;
      if (!setupReady) {
        const preSetupCap = batchSamplesTarget * 2;
        while (pcmBatchSamples > preSetupCap && pcmBatch.length > 1) {
          const dropped = pcmBatch.shift();
          if (dropped) {
            pcmBatchSamples -= dropped.length;
          }
        }
        return;
      }
      if (pcmBatchSamples >= batchSamplesTarget) {
        flushPcmBatch();
      }
    },

    updateLanguages(nextSource: string, nextTarget: string): void {
      sourceLang = nextSource;
      targetLang = nextTarget;
    },

    close(): void {
      closedByCaller = true;
      setupReady = false;
      abortActiveHandshake?.();
      abortActiveHandshake = null;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (goAwayTimer) {
        clearTimeout(goAwayTimer);
        goAwayTimer = null;
      }
      pcmBatch = [];
      pcmBatchSamples = 0;
      wasVoicedBatch = false;
      lastSpeechDipCapturedAtMs = 0;
      noiseFloorRms = 0.008;
      modelTurnInProgress = false;
      pendingClientFlushReply = false;
      resetWatchdogWindow();
      pendingTurnText = '';
      pendingInputText = '';
      activeInputText = '';
      stabilizer.reset();
      if (ws) {
        const activeWs = ws;
        ws = null;
        proactivelyClosedSockets.add(activeWs);
        try {
          activeWs.close(1000, 'SubPulse stopped');
        } catch {
          // Ignore close errors during adapter teardown
        }
      }
    },
  };
}
