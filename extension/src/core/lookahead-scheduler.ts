import { isRecord } from '../shared/settings';
import type { BilingualContextPair, SubtitleCue } from '../shared/types';

export type BatchTranslateFn = (
  items: readonly string[],
  contextLines: readonly string[],
  signal: AbortSignal,
  contextPairs?: readonly BilingualContextPair[],
) => Promise<readonly string[]>;

export interface ActiveCueResult {
  readonly cueIndex: number;
  readonly originalText: string;
  readonly translatedText: string;
  readonly isTranslated: boolean;
  readonly latencyMs: number | null;
}

export interface LookaheadSchedulerConfig {
  readonly translateBatch: BatchTranslateFn;
  readonly lookaheadSeconds?: number;
  readonly batchSize?: number;
  readonly maxBatchChars?: number;
  readonly maxConcurrency?: number;
  readonly contextSize?: number;
  readonly seekPriorityCount?: number;
  readonly baseErrorBackoffMs?: number;
  readonly nowMs?: () => number;
  readonly onCueReady?: (cueIndex: number, result: ActiveCueResult) => void;
  readonly onError?: (err: unknown) => void;
}

export interface LookaheadScheduler {
  setCues(cues: readonly SubtitleCue[], currentTimeSec?: number): void;
  mergeCues(cues: readonly SubtitleCue[], currentTimeSec?: number): void;
  clearTranslations(): void;
  updateConfig(partial: {
    readonly lookaheadSeconds?: number;
    readonly contextSize?: number;
    readonly maxConcurrency?: number | null;
  }): void;
  updatePlaybackTime(currentTimeSec: number): ActiveCueResult | null;
  onSeek(targetSec: number): ActiveCueResult | null;
  dispose(): void;
}

function extractRetryAfterMs(err: unknown): number | undefined {
  if (!isRecord(err)) {
    return undefined;
  }
  const raw = err.retryAfterMs;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return undefined;
  }
  return raw;
}

function buildCueKey(cue: SubtitleCue): string {
  return `${cue.startSec}|${cue.text}`;
}

/** A parallel batch is only worth losing bilingual context when playback has less lead buffer than this. */
const URGENT_BUFFER_SEC = 4;

interface InFlightRange {
  readonly startSec: number;
  readonly endSec: number;
}

export function createLookaheadScheduler(
  config: LookaheadSchedulerConfig,
): LookaheadScheduler {
  let cues: SubtitleCue[] = [];
  let cueKeys: string[] = [];
  let translations = new Map<string, string>();
  let generation = 0;
  const inFlightKeys = new Set<string>();
  const activeControllers = new Set<AbortController>();
  const inFlightRanges = new Map<AbortController, InFlightRange>();
  let lastPlaybackSec = 0;
  let lookaheadSeconds = config.lookaheadSeconds ?? 30;
  const batchSize = Math.max(1, config.batchSize ?? 8);
  const maxBatchChars = Math.max(1, config.maxBatchChars ?? 2500);
  let contextSize = Math.max(0, Math.min(8, Math.round(config.contextSize ?? 2)));
  let maxConcurrencyOverride: number | undefined =
    typeof config.maxConcurrency === 'number' && Number.isFinite(config.maxConcurrency)
      ? Math.max(1, Math.round(config.maxConcurrency))
      : undefined;
  const seekPriorityCount = Math.max(1, config.seekPriorityCount ?? 5);
  const baseBackoffMs = Math.max(250, config.baseErrorBackoffMs ?? 3000);
  const nowFn = config.nowMs ?? (() => Date.now());
  let consecutiveErrors = 0;
  let retryNotBeforeMs = 0;
  let disposed = false;

  function getEffectiveConcurrency(): number {
    return maxConcurrencyOverride ?? (contextSize === 0 ? 2 : 1);
  }

  function resetErrorBackoff(): void {
    consecutiveErrors = 0;
    retryNotBeforeMs = 0;
  }

  function recordSiblingSuccess(): void {
    consecutiveErrors = 0;
    if (nowFn() >= retryNotBeforeMs) {
      retryNotBeforeMs = 0;
    }
  }

  function findCueIndexAt(timeSec: number): number {
    if (cues.length === 0) {
      return -1;
    }
    let lo = 0;
    let hi = cues.length - 1;
    let candidate = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const cue = cues[mid];
      if (!cue) {
        break;
      }
      if (cue.startSec <= timeSec) {
        candidate = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    for (let i = candidate; i >= 0; i -= 1) {
      const cue = cues[i];
      if (!cue) {
        continue;
      }
      if (cue.startSec <= timeSec && timeSec <= cue.endSec) {
        return i;
      }
      if (timeSec - cue.endSec > 30) {
        break;
      }
    }
    return -1;
  }

  function findFirstIndexAtOrAfter(timeSec: number): number {
    let lo = 0;
    let hi = cues.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const cue = cues[mid];
      if (!cue) {
        break;
      }
      if (cue.endSec < timeSec) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo;
  }

  function buildSnapshot(cueIndex: number): ActiveCueResult | null {
    if (cueIndex < 0 || cueIndex >= cues.length) {
      return null;
    }
    const cue = cues[cueIndex];
    if (!cue) {
      return null;
    }
    const translated = translations.get(cueKeys[cueIndex] ?? buildCueKey(cue));
    const isTranslated = typeof translated === 'string';
    return {
      cueIndex,
      originalText: cue.text,
      translatedText: translated ?? '',
      isTranslated,
      latencyMs: isTranslated ? 0 : null,
    };
  }

  function abortAllInFlight(): void {
    for (const ctrl of activeControllers) {
      ctrl.abort();
    }
    activeControllers.clear();
    inFlightRanges.clear();
    inFlightKeys.clear();
  }

  /**
   * With dialogue context enabled, a sibling batch only runs in parallel when playback is starving:
   * no in-flight batch covers the current cue and the next pending cue is closer than the lead buffer.
   * Otherwise it waits so it can receive the sibling's translated context pairs.
   */
  function shouldAllowParallelBatch(pendingFirstStartSec: number): boolean {
    if (activeControllers.size === 0 || contextSize === 0) {
      return true;
    }
    for (const range of inFlightRanges.values()) {
      if (range.startSec <= lastPlaybackSec && lastPlaybackSec <= range.endSec) {
        return false;
      }
    }
    return pendingFirstStartSec < lastPlaybackSec + URGENT_BUFFER_SEC;
  }

  function scheduleWindow(fromSec: number, limitCount?: number): void {
    const effectiveConcurrency = getEffectiveConcurrency();
    if (
      disposed ||
      cues.length === 0 ||
      nowFn() < retryNotBeforeMs ||
      activeControllers.size >= effectiveConcurrency
    ) {
      return;
    }
    const startIdx = findFirstIndexAtOrAfter(fromSec);
    const horizonSec = fromSec + lookaheadSeconds;
    const pendingCues: Array<{ readonly index: number; readonly key: string; readonly text: string }> = [];
    const pendingKeySet = new Set<string>();
    let accumulatedChars = 0;

    for (let i = startIdx; i < cues.length; i += 1) {
      const cue = cues[i];
      if (!cue) {
        continue;
      }
      if (cue.startSec > horizonSec && (!limitCount || pendingCues.length >= limitCount)) {
        break;
      }
      const key = cueKeys[i] ?? buildCueKey(cue);
      if (translations.has(key) || inFlightKeys.has(key) || pendingKeySet.has(key)) {
        continue;
      }
      if (pendingCues.length > 0 && accumulatedChars + cue.text.length > maxBatchChars) {
        break;
      }
      pendingCues.push({ index: i, key, text: cue.text });
      pendingKeySet.add(key);
      accumulatedChars += cue.text.length;
      if (pendingCues.length >= (limitCount ?? batchSize)) {
        break;
      }
    }

    if (pendingCues.length === 0) {
      return;
    }

    const firstIndex = pendingCues[0]?.index ?? 0;
    const firstPendingCue = cues[firstIndex];
    if (firstPendingCue && !shouldAllowParallelBatch(firstPendingCue.startSec)) {
      return;
    }
    const lastPendingCue = cues[pendingCues[pendingCues.length - 1]?.index ?? firstIndex];
    const contextLines: string[] = [];
    const contextPairs: BilingualContextPair[] = [];
    for (let c = Math.max(0, firstIndex - contextSize); c < firstIndex; c += 1) {
      const ctxCue = cues[c];
      if (ctxCue) {
        contextLines.push(ctxCue.text);
        const cachedTranslation = translations.get(cueKeys[c] ?? buildCueKey(ctxCue));
        contextPairs.push(
          cachedTranslation
            ? { original: ctxCue.text, translated: cachedTranslation }
            : { original: ctxCue.text },
        );
      }
    }

    const pendingKeys = pendingCues.map((entry) => entry.key);
    const items = pendingCues.map((entry) => entry.text);
    for (const key of pendingKeys) {
      inFlightKeys.add(key);
    }

    const batchGen = generation;
    const controller = new AbortController();
    activeControllers.add(controller);
    if (firstPendingCue && lastPendingCue) {
      inFlightRanges.set(controller, {
        startSec: firstPendingCue.startSec,
        endSec: lastPendingCue.endSec,
      });
    }

    const handleFailure = (err: unknown): void => {
      activeControllers.delete(controller);
      inFlightRanges.delete(controller);
      if (batchGen === generation) {
        for (const key of pendingKeys) {
          inFlightKeys.delete(key);
        }
      }
      if (!disposed && !controller.signal.aborted && batchGen === generation) {
        consecutiveErrors += 1;
        const expDelay = Math.min(30_000, baseBackoffMs * 2 ** (consecutiveErrors - 1));
        const retryAfterMs = extractRetryAfterMs(err);
        const delayMs = Math.min(60_000, Math.max(expDelay, retryAfterMs ?? 0));
        retryNotBeforeMs = nowFn() + delayMs;
        config.onError?.(err);
      }
    };

    try {
      void config
        .translateBatch(items, contextLines, controller.signal, contextPairs)
        .then((results) => {
          activeControllers.delete(controller);
          inFlightRanges.delete(controller);
          if (batchGen === generation) {
            for (const key of pendingKeys) {
              inFlightKeys.delete(key);
            }
          }
          if (disposed || batchGen !== generation || controller.signal.aborted) {
            return;
          }
          let newlyTranslatedCount = 0;
          for (let offset = 0; offset < pendingCues.length; offset += 1) {
            const key = pendingKeys[offset];
            if (key === undefined) {
              continue;
            }
            const translated = results[offset];
            if (typeof translated === 'string' && translated.length > 0) {
              translations.set(key, translated);
              newlyTranslatedCount += 1;
            }
          }

          if (newlyTranslatedCount > 0) {
            recordSiblingSuccess();
          }

          const currentIdx = findCueIndexAt(lastPlaybackSec);
          const currentCue = currentIdx !== -1 ? cues[currentIdx] : undefined;
          if (currentIdx !== -1 && currentCue && pendingKeys.includes(cueKeys[currentIdx] ?? buildCueKey(currentCue))) {
            const snap = buildSnapshot(currentIdx);
            if (snap) {
              config.onCueReady?.(currentIdx, snap);
            }
          }

          if (newlyTranslatedCount > 0) {
            scheduleWindow(lastPlaybackSec);
          }
        })
        .catch(handleFailure);
    } catch (syncErr: unknown) {
      handleFailure(syncErr);
      return;
    }

    if (effectiveConcurrency > 1 && activeControllers.size < effectiveConcurrency) {
      scheduleWindow(lastPlaybackSec);
    }
  }

  function setCuesInternal(nextCues: readonly SubtitleCue[], currentTimeSec?: number): void {
    if (disposed) {
      return;
    }
    if (typeof currentTimeSec === 'number' && Number.isFinite(currentTimeSec)) {
      lastPlaybackSec = Math.max(0, currentTimeSec);
    }

    if (nextCues.length === 0) {
      generation += 1;
      abortAllInFlight();
      resetErrorBackoff();
      cues = [];
      cueKeys = [];
      translations = new Map();
      return;
    }

    const preserved = new Map<string, string>();
    for (let i = 0; i < cues.length; i += 1) {
      const oldCue = cues[i];
      if (!oldCue) {
        continue;
      }
      const key = cueKeys[i] ?? buildCueKey(oldCue);
      const tr = translations.get(key);
      if (tr) {
        preserved.set(key, tr);
      }
    }

    generation += 1;
    abortAllInFlight();
    resetErrorBackoff();
    cues = [...nextCues];
    cueKeys = nextCues.map((cue) => buildCueKey(cue));
    translations = new Map();
    for (let i = 0; i < cues.length; i += 1) {
      const nextCue = cues[i];
      if (!nextCue) {
        continue;
      }
      const key = cueKeys[i] ?? buildCueKey(nextCue);
      const hit = preserved.get(key);
      if (hit) {
        translations.set(key, hit);
      }
    }
    scheduleWindow(lastPlaybackSec);
  }

  return {
    setCues(nextCues: readonly SubtitleCue[], currentTimeSec?: number): void {
      setCuesInternal(nextCues, currentTimeSec);
    },

    mergeCues(nextCues: readonly SubtitleCue[], currentTimeSec?: number): void {
      if (disposed) {
        return;
      }
      if (typeof currentTimeSec === 'number' && Number.isFinite(currentTimeSec)) {
        lastPlaybackSec = Math.max(0, currentTimeSec);
      }
      if (cues.length === 0 || nextCues.length < cues.length) {
        setCuesInternal(nextCues, currentTimeSec);
        return;
      }
      const nextKeyList = nextCues.map((cue) => buildCueKey(cue));
      const nextKeys = new Set(nextKeyList);
      const preservesAllExisting =
        cueKeys.length === cues.length && cueKeys.every((key) => nextKeys.has(key));
      if (!preservesAllExisting) {
        setCuesInternal(nextCues, currentTimeSec);
        return;
      }
      cues = [...nextCues];
      cueKeys = nextKeyList;
      scheduleWindow(lastPlaybackSec);
    },

    clearTranslations(): void {
      if (disposed) {
        return;
      }
      generation += 1;
      abortAllInFlight();
      resetErrorBackoff();
      translations = new Map();
      scheduleWindow(lastPlaybackSec);
    },

    updateConfig(partial: {
      readonly lookaheadSeconds?: number;
      readonly contextSize?: number;
      readonly maxConcurrency?: number | null;
    }): void {
      if (disposed) {
        return;
      }
      const prevEffective = getEffectiveConcurrency();
      if (typeof partial.lookaheadSeconds === 'number' && Number.isFinite(partial.lookaheadSeconds)) {
        lookaheadSeconds = Math.max(5, Math.min(120, partial.lookaheadSeconds));
      }
      if (typeof partial.contextSize === 'number' && Number.isFinite(partial.contextSize)) {
        contextSize = Math.max(0, Math.min(8, Math.round(partial.contextSize)));
      }
      if (partial.maxConcurrency === null) {
        maxConcurrencyOverride = undefined;
      } else if (
        typeof partial.maxConcurrency === 'number' &&
        Number.isFinite(partial.maxConcurrency)
      ) {
        maxConcurrencyOverride = Math.max(1, Math.round(partial.maxConcurrency));
      }
      if (getEffectiveConcurrency() > prevEffective) {
        scheduleWindow(lastPlaybackSec);
      }
    },

    updatePlaybackTime(currentTimeSec: number): ActiveCueResult | null {
      if (disposed) {
        return null;
      }
      lastPlaybackSec = currentTimeSec;
      scheduleWindow(currentTimeSec);
      const idx = findCueIndexAt(currentTimeSec);
      return buildSnapshot(idx);
    },

    onSeek(targetSec: number): ActiveCueResult | null {
      if (disposed) {
        return null;
      }
      generation += 1;
      abortAllInFlight();
      resetErrorBackoff();
      lastPlaybackSec = targetSec;
      scheduleWindow(targetSec, seekPriorityCount);
      const idx = findCueIndexAt(targetSec);
      return buildSnapshot(idx);
    },

    dispose(): void {
      disposed = true;
      generation += 1;
      abortAllInFlight();
    },
  };
}
