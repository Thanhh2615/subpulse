import type {
  BilingualContextPair,
  TranslationContextConfig,
} from '../shared/types';
import type { TextTranslator } from '../providers/text-translator';
import type { ProviderEvent } from '../providers/types';
import { createPrefixStabilizer } from './prefix-stabilizer';
import { pushBilingualContext } from './prompt-builder';

export interface LiveStreamTranslatorConfig {
  readonly translator: TextTranslator;
  readonly sourceLang: string;
  readonly targetLang: string;
  readonly translationContext?: TranslationContextConfig;
  readonly telemetryMode: 'LIVE' | 'LOCAL';
  readonly providerTag: string;
  readonly emit: (event: ProviderEvent) => void;
  readonly computeLatencyMs: (
    capturedAtMs: number | null,
    fallbackLatencyMs?: number | null,
  ) => number | null;
}

export interface LiveStreamTranslator {
  pushInterim(
    originalText: string,
    capturedAtMs: number | null,
    fallbackLatencyMs?: number | null,
  ): void;
  commitFinal(
    finalText: string,
    capturedAtMs: number | null,
    fallbackLatencyMs?: number | null,
  ): void;
  getPendingInterimText(): string;
  updateLanguages(sourceLang: string, targetLang: string): void;
  resetUtterance(): void;
  dispose(): void;
}

interface PendingInterimTask {
  readonly utterance: number;
  readonly originalFull: string;
  readonly sourceText: string;
  readonly capturedAtMs: number | null;
  readonly fallbackLatencyMs: number | null;
}

interface PendingFinalTask {
  readonly seq: number;
  readonly finalText: string;
  readonly fallbackStable: string;
  readonly capturedAtMs: number | null;
  readonly fallbackLatencyMs: number | null;
}

interface ActiveFinalSlot {
  readonly seq: number;
  readonly controller: AbortController;
}

interface ActiveInterimFlight {
  readonly normalizedKey: string;
  readonly contextPairs: readonly BilingualContextPair[];
  readonly controller: AbortController;
  promise: Promise<string>;
  adoptedByFinal: boolean;
  adoptedSeq: number;
  adoptedFinalText: string;
}

const MAX_SESSION_CACHE = 128;
const MAX_CONCURRENT_FINALS = 2;
const SPECULATIVE_LATIN_WORDS = 4;
const SPECULATIVE_CJK_CHARS = 8;
const MIN_CLAUSE_LATIN_WORDS = 3;
const MIN_CLAUSE_CJK_CHARS = 6;
const MIN_TAIL_LATIN_WORDS = 2;
const MIN_TAIL_CJK_CHARS = 4;
const NO_SPACE_SCRIPT_RE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\u0e00-\u0e7f]/;
const TOKEN_SPAN_RE =
  /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]|[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu;
const SENTENCE_END_RE = /([。！？]+)|([.!?]+)(?=\s|$)/g;
const ABBREVIATION_BEFORE_DOT_RE =
  /(?:^|[\s(])(?:mr|mrs|ms|dr|prof|sr|jr|st|vs|etc|e\.g|i\.e|no|fig|vol|inc|ltd|co)$/i;
const SINGLE_INITIAL_BEFORE_DOT_RE = /(?:^|[\s(])[A-Za-z]$/;

interface TokenSpan {
  readonly norm: string;
  readonly end: number;
}

function scanNormalizedTokens(text: string): TokenSpan[] {
  const spans: TokenSpan[] = [];
  for (const match of text.matchAll(TOKEN_SPAN_RE)) {
    const token = match[0];
    const start = match.index ?? 0;
    if (!token) {
      continue;
    }
    spans.push({
      norm: token.toLowerCase(),
      end: start + token.length,
    });
  }
  return spans;
}

function hasMinimumSpeechContent(
  text: string,
  minLatinWords: number,
  minCjkChars: number,
): boolean {
  const cleaned = text.replace(/[\p{P}\p{S}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) {
    return false;
  }
  if (/\s/.test(cleaned) || !NO_SPACE_SCRIPT_RE.test(cleaned)) {
    return cleaned.split(' ').length >= minLatinWords;
  }
  return Array.from(cleaned.replace(/\s+/g, '')).length >= minCjkChars;
}

export function stripCommittedPrefix(
  fullText: string,
  committedPrefix: string,
): { readonly matched: boolean; readonly remainder: string } {
  const trimmedFull = fullText.trim();
  const trimmedPrefix = committedPrefix.trim();
  if (!trimmedPrefix) {
    return { matched: true, remainder: trimmedFull };
  }
  const prefixTokens = scanNormalizedTokens(trimmedPrefix);
  if (prefixTokens.length === 0) {
    return { matched: true, remainder: trimmedFull };
  }
  const fullTokens = scanNormalizedTokens(trimmedFull);
  if (fullTokens.length < prefixTokens.length) {
    return { matched: false, remainder: trimmedFull };
  }
  for (let i = 0; i < prefixTokens.length; i += 1) {
    if (fullTokens[i]?.norm !== prefixTokens[i]?.norm) {
      return { matched: false, remainder: trimmedFull };
    }
  }
  const lastMatchedEnd = fullTokens[prefixTokens.length - 1]?.end ?? 0;
  const remainder = trimmedFull
    .slice(lastMatchedEnd)
    .replace(/^[\s.,!?;:。！？、，—–-]+/, '')
    .trim();
  return { matched: true, remainder };
}

export function splitCompletedSentencePrefix(
  stableText: string,
  fullTailText: string,
): { readonly completedClause: string; readonly remainingTail: string } | null {
  const cleanStable = stableText.trim();
  const cleanFull = fullTailText.trim();
  if (!cleanStable || !cleanFull) {
    return null;
  }

  let bestSplit: { readonly completedClause: string; readonly remainingTail: string } | null = null;
  for (const match of cleanStable.matchAll(SENTENCE_END_RE)) {
    const delim = match[1] ?? match[2] ?? '';
    const idx = match.index ?? -1;
    if (idx < 0 || !delim) {
      continue;
    }
    const before = cleanStable.slice(0, idx);
    if (delim === '.') {
      if (
        ABBREVIATION_BEFORE_DOT_RE.test(before) ||
        SINGLE_INITIAL_BEFORE_DOT_RE.test(before)
      ) {
        continue;
      }
      const nextChar = cleanFull[idx + delim.length] ?? '';
      if (/\d$/.test(before) && /^\d/.test(nextChar)) {
        continue;
      }
    }

    const candidateClause = cleanStable.slice(0, idx + delim.length).trim();
    if (
      !hasMinimumSpeechContent(
        candidateClause,
        MIN_CLAUSE_LATIN_WORDS,
        MIN_CLAUSE_CJK_CHARS,
      )
    ) {
      continue;
    }

    const stripped = stripCommittedPrefix(cleanFull, candidateClause);
    if (
      !stripped.matched ||
      !hasMinimumSpeechContent(
        stripped.remainder,
        MIN_TAIL_LATIN_WORDS,
        MIN_TAIL_CJK_CHARS,
      )
    ) {
      continue;
    }

    bestSplit = {
      completedClause: candidateClause,
      remainingTail: stripped.remainder,
    };
  }
  return bestSplit;
}

function normalizePhraseKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

function extractSpeculativePrefix(text: string): string {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (!cleaned) {
    return '';
  }
  if (/\s/.test(cleaned) || !NO_SPACE_SCRIPT_RE.test(cleaned)) {
    const words = cleaned.split(' ');
    if (words.length >= SPECULATIVE_LATIN_WORDS) {
      return words.slice(0, -1).join(' ');
    }
    return '';
  }
  const chars = Array.from(cleaned);
  if (chars.length >= SPECULATIVE_CJK_CHARS) {
    return chars.slice(0, -2).join('');
  }
  return '';
}

export function createLiveStreamTranslator(
  config: LiveStreamTranslatorConfig,
): LiveStreamTranslator {
  const stabilizer = createPrefixStabilizer();
  const contextWindowSize = config.translationContext?.contextWindowSize ?? 4;
  const sessionCache = new Map<string, string>();

  let sourceLang = config.sourceLang;
  let targetLang = config.targetLang;
  let languageEpoch = 0;
  let disposed = false;

  let utteranceId = 0;
  let lastTriggeredInterimKey = '';
  let lastStableTranslated = '';
  let latestInterimText = '';
  let committedUtterancePrefix = '';
  let utterancePrefixDiverged = false;
  let recentContextPairs: BilingualContextPair[] = [];

  let activeInterimFlight: ActiveInterimFlight | null = null;
  let pendingInterim: PendingInterimTask | null = null;

  let finalSeq = 0;
  let lastEmittedFinalSeq = 0;
  const activeFinals: ActiveFinalSlot[] = [];
  let pendingFinal: PendingFinalTask | null = null;

  function buildSessionCacheKey(
    source: string,
    contextPairs: readonly BilingualContextPair[],
  ): string {
    const sourceKey = normalizePhraseKey(source);
    if (!sourceKey) {
      return '';
    }
    if (contextWindowSize <= 0) {
      return `|${sourceKey}`;
    }
    const prevKey = normalizePhraseKey(contextPairs[contextPairs.length - 1]?.original ?? '').slice(
      0,
      120,
    );
    return `${prevKey}|${sourceKey}`;
  }

  function cacheGet(
    source: string,
    contextPairs: readonly BilingualContextPair[],
  ): string | undefined {
    const key = buildSessionCacheKey(source, contextPairs);
    if (!key) {
      return undefined;
    }
    const hit = sessionCache.get(key);
    if (hit !== undefined) {
      sessionCache.delete(key);
      sessionCache.set(key, hit);
    }
    return hit;
  }

  function cachePut(
    source: string,
    translated: string,
    contextPairs: readonly BilingualContextPair[],
  ): void {
    const key = buildSessionCacheKey(source, contextPairs);
    const value = translated.trim();
    if (!key || !value) {
      return;
    }
    if (sessionCache.has(key)) {
      sessionCache.delete(key);
    } else if (sessionCache.size >= MAX_SESSION_CACHE) {
      const oldest = sessionCache.keys().next().value;
      if (oldest !== undefined) {
        sessionCache.delete(oldest);
      }
    }
    sessionCache.set(key, value);
  }

  function abortActiveInterim(): void {
    pendingInterim = null;
    if (activeInterimFlight) {
      activeInterimFlight.controller.abort();
      activeInterimFlight = null;
    }
  }

  async function runTranslateSingle(
    text: string,
    signal: AbortSignal,
    contextPairs: readonly BilingualContextPair[],
    onPartial?: (partial: string) => void,
  ): Promise<string> {
    const options = {
      sourceLang,
      targetLang,
      contextLines: contextPairs.map((p) => p.original),
      contextPairs,
      translationContext: config.translationContext,
      signal,
    };
    if (typeof config.translator.translateStream === 'function') {
      return (await config.translator.translateStream(text, options, onPartial)).trim();
    }
    const [translated] = await config.translator.translateBatch([text], options);
    return (translated ?? '').trim();
  }

  function emitInterimText(
    originalFull: string,
    translated: string,
    capturedAtMs: number | null,
    fallbackLatencyMs: number | null,
  ): void {
    lastStableTranslated = translated;
    config.emit({
      kind: 'interim',
      originalText: originalFull,
      translatedText: translated,
      stableText: translated,
      unstableText: '',
      latencyMs: config.computeLatencyMs(capturedAtMs, fallbackLatencyMs),
      telemetryMode: config.telemetryMode,
    });
  }

  async function translateAndEmitInterim(task: PendingInterimTask): Promise<void> {
    if (disposed || !task.sourceText) {
      return;
    }
    const interimContext = recentContextPairs.slice(-2);
    const cached = cacheGet(task.sourceText, interimContext);
    if (cached && task.utterance === utteranceId) {
      emitInterimText(
        task.originalFull,
        cached,
        task.capturedAtMs,
        task.fallbackLatencyMs,
      );
      return;
    }

    if (activeInterimFlight !== null) {
      pendingInterim = task;
      return;
    }

    const controller = new AbortController();
    const flightEpoch = languageEpoch;
    let lastStreamed = '';

    const flight: ActiveInterimFlight = {
      normalizedKey: normalizePhraseKey(task.sourceText),
      contextPairs: interimContext,
      controller,
      promise: Promise.resolve(''),
      adoptedByFinal: false,
      adoptedSeq: 0,
      adoptedFinalText: '',
    };
    const flightPromise = runTranslateSingle(
      task.sourceText,
      controller.signal,
      interimContext,
      (partial) => {
        if (
          disposed ||
          controller.signal.aborted ||
          flightEpoch !== languageEpoch ||
          !partial ||
          partial === lastStreamed
        ) {
          return;
        }
        if (flight.adoptedByFinal) {
          if (flight.adoptedSeq !== finalSeq || flight.adoptedSeq <= lastEmittedFinalSeq) {
            return;
          }
          lastStreamed = partial;
          config.emit({
            kind: 'interim',
            originalText: flight.adoptedFinalText,
            translatedText: partial,
            stableText: partial,
            unstableText: '',
            latencyMs: config.computeLatencyMs(task.capturedAtMs, task.fallbackLatencyMs),
            telemetryMode: config.telemetryMode,
          });
          return;
        }
        if (task.utterance !== utteranceId) {
          return;
        }
        lastStreamed = partial;
        emitInterimText(
          task.originalFull,
          partial,
          task.capturedAtMs,
          task.fallbackLatencyMs,
        );
      },
    );
    flight.promise = flightPromise;
    activeInterimFlight = flight;

    try {
      const translated = await flightPromise;
      if (translated && !disposed && !controller.signal.aborted && flightEpoch === languageEpoch) {
        cachePut(task.sourceText, translated, interimContext);
      }
      if (
        disposed ||
        controller.signal.aborted ||
        flightEpoch !== languageEpoch ||
        flight.adoptedByFinal ||
        task.utterance !== utteranceId ||
        !translated
      ) {
        return;
      }
      if (translated !== lastStreamed) {
        emitInterimText(
          task.originalFull,
          translated,
          task.capturedAtMs,
          task.fallbackLatencyMs,
        );
      }
    } catch {
      // Skip transient or aborted interim translation; final pass will translate cleanly
    } finally {
      if (activeInterimFlight === flight) {
        activeInterimFlight = null;
      }
      if (
        !disposed &&
        activeInterimFlight === null &&
        pendingInterim !== null &&
        pendingInterim.utterance === utteranceId
      ) {
        const next = pendingInterim;
        pendingInterim = null;
        void translateAndEmitInterim(next);
      } else if (activeInterimFlight === null) {
        pendingInterim = null;
      }
    }
  }

  function emitFinalSuccess(
    seq: number,
    finalText: string,
    resolvedTranslation: string,
    capturedAtMs: number | null,
    fallbackLatencyMs: number | null,
  ): void {
    if (disposed || seq < lastEmittedFinalSeq) {
      return;
    }
    lastEmittedFinalSeq = seq;
    recentContextPairs = pushBilingualContext(
      recentContextPairs,
      { original: finalText, translated: resolvedTranslation },
      contextWindowSize,
    );
    config.emit({
      kind: 'final',
      originalText: finalText,
      translatedText: resolvedTranslation,
      latencyMs: config.computeLatencyMs(capturedAtMs, fallbackLatencyMs),
      telemetryMode: config.telemetryMode,
    });
  }

  function removeActiveFinalSlot(slot: ActiveFinalSlot): void {
    const idx = activeFinals.indexOf(slot);
    if (idx !== -1) {
      activeFinals.splice(idx, 1);
    }
  }

  function drainPendingFinal(): void {
    if (disposed || pendingFinal === null || activeFinals.length >= MAX_CONCURRENT_FINALS) {
      return;
    }
    const next = pendingFinal;
    pendingFinal = null;
    void runFinalTask(next);
  }

  async function runFinalTask(task: PendingFinalTask): Promise<void> {
    if (disposed || task.seq < lastEmittedFinalSeq) {
      return;
    }
    const controller = new AbortController();
    const taskEpoch = languageEpoch;
    const slot: ActiveFinalSlot = { seq: task.seq, controller };
    activeFinals.push(slot);

    const taskContext = recentContextPairs;
    try {
      let lastStreamed = '';
      const translated = await runTranslateSingle(
        task.finalText,
        controller.signal,
        taskContext,
        (partial) => {
          if (
            disposed ||
            controller.signal.aborted ||
            taskEpoch !== languageEpoch ||
            task.seq !== finalSeq ||
            task.seq <= lastEmittedFinalSeq ||
            !partial ||
            partial === lastStreamed
          ) {
            return;
          }
          lastStreamed = partial;
          config.emit({
            kind: 'interim',
            originalText: task.finalText,
            translatedText: partial,
            stableText: partial,
            unstableText: '',
            latencyMs: config.computeLatencyMs(task.capturedAtMs, task.fallbackLatencyMs),
            telemetryMode: config.telemetryMode,
          });
        },
      );
      if (
        disposed ||
        controller.signal.aborted ||
        taskEpoch !== languageEpoch ||
        task.seq < lastEmittedFinalSeq
      ) {
        return;
      }
      if (translated) {
        cachePut(task.finalText, translated, taskContext);
      }
      const resolvedTranslation = translated || task.fallbackStable || task.finalText;
      emitFinalSuccess(
        task.seq,
        task.finalText,
        resolvedTranslation,
        task.capturedAtMs,
        task.fallbackLatencyMs,
      );
    } catch (err: unknown) {
      if (
        disposed ||
        controller.signal.aborted ||
        taskEpoch !== languageEpoch ||
        isAbortError(err) ||
        task.seq < lastEmittedFinalSeq
      ) {
        return;
      }
      config.emit({
        kind: 'error',
        code: 'CONNECTION_ERROR',
        message:
          err instanceof Error
            ? err.message
            : `[SubPulse:${config.providerTag}] Translation failed`,
      });
    } finally {
      removeActiveFinalSlot(slot);
      drainPendingFinal();
    }
  }

  function dispatchFinalTranslation(
    trimmed: string,
    capturedAtMs: number | null,
    fallbackLatencyMs: number | null,
  ): void {
    const seq = ++finalSeq;
    const commitEpoch = languageEpoch;
    const finalKey = normalizePhraseKey(trimmed);
    const adoptedFlight =
      activeInterimFlight !== null && activeInterimFlight.normalizedKey === finalKey
        ? activeInterimFlight
        : null;

    if (adoptedFlight) {
      adoptedFlight.adoptedByFinal = true;
      adoptedFlight.adoptedSeq = seq;
      adoptedFlight.adoptedFinalText = trimmed;
      activeInterimFlight = null;
      pendingInterim = null;
    } else {
      abortActiveInterim();
    }

    const fallbackStable = lastStableTranslated;
    lastTriggeredInterimKey = '';
    lastStableTranslated = '';

    const dispatchContext = recentContextPairs;
    const cached = cacheGet(trimmed, dispatchContext);
    if (cached) {
      adoptedFlight?.controller.abort();
      if (activeFinals.length >= MAX_CONCURRENT_FINALS) {
        pendingFinal = null;
        for (const stale of activeFinals.splice(0)) {
          stale.controller.abort();
        }
      }
      emitFinalSuccess(seq, trimmed, cached, capturedAtMs, fallbackLatencyMs);
      return;
    }

    if (adoptedFlight) {
      const slot: ActiveFinalSlot = { seq, controller: adoptedFlight.controller };
      while (activeFinals.length >= MAX_CONCURRENT_FINALS) {
        const oldest = activeFinals.shift();
        oldest?.controller.abort();
      }
      activeFinals.push(slot);
      void adoptedFlight.promise
        .then((translated) => {
          if (
            disposed ||
            adoptedFlight.controller.signal.aborted ||
            commitEpoch !== languageEpoch ||
            seq < lastEmittedFinalSeq
          ) {
            return;
          }
          const clean = translated.trim();
          if (clean) {
            cachePut(trimmed, clean, adoptedFlight.contextPairs);
          }
          emitFinalSuccess(
            seq,
            trimmed,
            clean || fallbackStable || trimmed,
            capturedAtMs,
            fallbackLatencyMs,
          );
        })
        .catch((err: unknown) => {
          if (
            disposed ||
            adoptedFlight.controller.signal.aborted ||
            commitEpoch !== languageEpoch ||
            isAbortError(err) ||
            seq < lastEmittedFinalSeq
          ) {
            return;
          }
          config.emit({
            kind: 'error',
            code: 'CONNECTION_ERROR',
            message:
              err instanceof Error
                ? err.message
                : `[SubPulse:${config.providerTag}] Translation failed`,
          });
        })
        .finally(() => {
          removeActiveFinalSlot(slot);
          drainPendingFinal();
        });
      return;
    }

    const task: PendingFinalTask = {
      seq,
      finalText: trimmed,
      fallbackStable,
      capturedAtMs,
      fallbackLatencyMs,
    };

    if (activeFinals.length >= MAX_CONCURRENT_FINALS) {
      // Drop backlog drift: abort the oldest stalled final and keep only the latest waiting
      const oldest = activeFinals[0];
      oldest?.controller.abort();
      pendingFinal = task;
      return;
    }

    void runFinalTask(task);
  }

  return {
    pushInterim(
      originalText: string,
      capturedAtMs: number | null,
      fallbackLatencyMs: number | null = null,
    ): void {
      if (disposed || !originalText.trim()) {
        return;
      }
      latestInterimText = originalText.trim();
      const stripped = committedUtterancePrefix
        ? stripCommittedPrefix(latestInterimText, committedUtterancePrefix)
        : { matched: true, remainder: latestInterimText };
      if (committedUtterancePrefix && !stripped.matched) {
        // ASR revised an earlier committed word: stop further early splits in this
        // utterance so we never loop-commit duplicates; commitFinal will resolve cleanly.
        utterancePrefixDiverged = true;
      }
      const activeTail = stripped.matched ? stripped.remainder : latestInterimText;
      if (!activeTail) {
        return;
      }

      const stabilized = stabilizer.pushInterim(activeTail);
      const stableCandidate = stabilized.stableText;

      // Clause-level early commit: if a complete sentence inside the 2-tick stabilized
      // prefix is followed by fresh speech in the next sentence, commit it immediately
      // and continue translating only the uncommitted delta tail.
      if (stableCandidate && !utterancePrefixDiverged) {
        const earlySplit = splitCompletedSentencePrefix(stableCandidate, activeTail);
        if (earlySplit) {
          utteranceId += 1;
          committedUtterancePrefix = committedUtterancePrefix
            ? `${committedUtterancePrefix} ${earlySplit.completedClause}`
            : earlySplit.completedClause;
          dispatchFinalTranslation(
            earlySplit.completedClause,
            capturedAtMs,
            fallbackLatencyMs,
          );
          stabilizer.reset();
          stabilizer.pushInterim(earlySplit.remainingTail);
          const speculativeTail = extractSpeculativePrefix(earlySplit.remainingTail);
          if (speculativeTail) {
            const tailKey = normalizePhraseKey(speculativeTail);
            if (tailKey) {
              lastTriggeredInterimKey = tailKey;
              void translateAndEmitInterim({
                utterance: utteranceId,
                originalFull: earlySplit.remainingTail,
                sourceText: speculativeTail,
                capturedAtMs,
                fallbackLatencyMs,
              });
            }
          }
          return;
        }
      }

      const speculativeCandidate =
        !stableCandidate && activeInterimFlight === null && !lastTriggeredInterimKey
          ? extractSpeculativePrefix(activeTail)
          : '';
      const sourceToTranslate = stableCandidate || speculativeCandidate;
      if (!sourceToTranslate) {
        return;
      }
      const normalizedKey = normalizePhraseKey(sourceToTranslate);
      if (!normalizedKey || normalizedKey === lastTriggeredInterimKey) {
        return;
      }
      lastTriggeredInterimKey = normalizedKey;
      void translateAndEmitInterim({
        utterance: utteranceId,
        originalFull: activeTail,
        sourceText: sourceToTranslate,
        capturedAtMs,
        fallbackLatencyMs,
      });
    },

    commitFinal(
      finalText: string,
      capturedAtMs: number | null,
      fallbackLatencyMs: number | null = null,
    ): void {
      const trimmed = finalText.trim();
      if (disposed || !trimmed) {
        return;
      }
      const prevCommitted = committedUtterancePrefix;
      committedUtterancePrefix = '';
      utterancePrefixDiverged = false;
      stabilizer.commitFinal(trimmed);
      utteranceId += 1;
      latestInterimText = '';

      const stripped = prevCommitted
        ? stripCommittedPrefix(trimmed, prevCommitted)
        : { matched: true, remainder: trimmed };
      if (stripped.matched && !stripped.remainder) {
        abortActiveInterim();
        lastTriggeredInterimKey = '';
        lastStableTranslated = '';
        return;
      }

      const effectiveFinal = stripped.matched ? stripped.remainder : trimmed;
      dispatchFinalTranslation(effectiveFinal, capturedAtMs, fallbackLatencyMs);
    },

    getPendingInterimText(): string {
      return latestInterimText;
    },

    updateLanguages(nextSource: string, nextTarget: string): void {
      if (nextSource !== sourceLang || nextTarget !== targetLang) {
        languageEpoch += 1;
        sessionCache.clear();
        abortActiveInterim();
        pendingFinal = null;
        for (const slot of activeFinals.splice(0)) {
          slot.controller.abort();
        }
        lastTriggeredInterimKey = '';
        lastStableTranslated = '';
        latestInterimText = '';
        committedUtterancePrefix = '';
        utterancePrefixDiverged = false;
        stabilizer.reset();
      }
      if (nextTarget !== targetLang) {
        recentContextPairs = [];
      }
      sourceLang = nextSource;
      targetLang = nextTarget;
    },

    resetUtterance(): void {
      utteranceId += 1;
      abortActiveInterim();
      lastTriggeredInterimKey = '';
      lastStableTranslated = '';
      latestInterimText = '';
      committedUtterancePrefix = '';
      utterancePrefixDiverged = false;
      stabilizer.reset();
    },

    dispose(): void {
      disposed = true;
      abortActiveInterim();
      pendingFinal = null;
      for (const slot of activeFinals) {
        slot.controller.abort();
      }
      activeFinals.length = 0;
      lastTriggeredInterimKey = '';
      lastStableTranslated = '';
      latestInterimText = '';
      committedUtterancePrefix = '';
      utterancePrefixDiverged = false;
      recentContextPairs = [];
      sessionCache.clear();
      stabilizer.reset();
    },
  };
}
