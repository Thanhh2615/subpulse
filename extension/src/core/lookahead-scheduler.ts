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

export function createLookaheadScheduler(
  config: LookaheadSchedulerConfig,
): LookaheadScheduler {
  let cues: SubtitleCue[] = [];
  let translations = new Map<number, string>();
  let inFlightIndices = new Set<number>();
  let generation = 0;
  let activeControllers = new Set<AbortController>();
  let lastPlaybackSec = 0;
  let lookaheadSeconds = config.lookaheadSeconds ?? 30;
  const batchSize = Math.max(1, config.batchSize ?? 8);
  const maxBatchChars = Math.max(1, config.maxBatchChars ?? 2500);
  let contextSize = Math.max(0, Math.min(8, Math.round(config.contextSize ?? 2)));
  const seekPriorityCount = Math.max(1, config.seekPriorityCount ?? 5);
  const baseBackoffMs = Math.max(250, config.baseErrorBackoffMs ?? 3000);
  const nowFn = config.nowMs ?? (() => Date.now());
  let consecutiveErrors = 0;
  let retryNotBeforeMs = 0;
  let disposed = false;

  function getEffectiveConcurrency(): number {
    return Math.max(1, Math.round(config.maxConcurrency ?? (contextSize === 0 ? 2 : 1)));
  }

  function resetErrorBackoff(): void {
    consecutiveErrors = 0;
    retryNotBeforeMs = 0;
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
    const translated = translations.get(cueIndex);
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
    inFlightIndices.clear();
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
    const pendingIndices: number[] = [];
    let accumulatedChars = 0;

    for (let i = startIdx; i < cues.length; i += 1) {
      const cue = cues[i];
      if (!cue) {
        continue;
      }
      if (cue.startSec > horizonSec && (!limitCount || pendingIndices.length >= limitCount)) {
        break;
      }
      if (translations.has(i) || inFlightIndices.has(i)) {
        continue;
      }
      if (
        pendingIndices.length > 0 &&
        accumulatedChars + cue.text.length > maxBatchChars
      ) {
        break;
      }
      pendingIndices.push(i);
      accumulatedChars += cue.text.length;
      if (pendingIndices.length >= (limitCount ?? batchSize)) {
        break;
      }
    }

    if (pendingIndices.length === 0) {
      return;
    }

    const firstIndex = pendingIndices[0] ?? 0;
    const contextLines: string[] = [];
    const contextPairs: BilingualContextPair[] = [];
    for (let c = Math.max(0, firstIndex - contextSize); c < firstIndex; c += 1) {
      const ctxCue = cues[c];
      if (ctxCue) {
        contextLines.push(ctxCue.text);
        const cachedTranslation = translations.get(c);
        contextPairs.push(
          cachedTranslation
            ? { original: ctxCue.text, translated: cachedTranslation }
            : { original: ctxCue.text },
        );
      }
    }

    const items: string[] = [];
    for (const idx of pendingIndices) {
      const cue = cues[idx];
      if (cue) {
        items.push(cue.text);
        inFlightIndices.add(idx);
      }
    }

    const batchGen = generation;
    const controller = new AbortController();
    activeControllers.add(controller);

    const handleFailure = (err: unknown): void => {
      activeControllers.delete(controller);
      if (batchGen === generation) {
        for (const idx of pendingIndices) {
          inFlightIndices.delete(idx);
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
          if (batchGen === generation) {
            for (const idx of pendingIndices) {
              inFlightIndices.delete(idx);
            }
          }
          if (disposed || batchGen !== generation || controller.signal.aborted) {
            return;
          }
          let newlyTranslatedCount = 0;
          for (let offset = 0; offset < pendingIndices.length; offset += 1) {
            const idx = pendingIndices[offset];
            if (idx === undefined) {
              continue;
            }
            const translated = results[offset];
            if (typeof translated === 'string' && translated.length > 0) {
              translations.set(idx, translated);
              newlyTranslatedCount += 1;
            }
          }

          if (newlyTranslatedCount > 0) {
            resetErrorBackoff();
          }

          const currentIdx = findCueIndexAt(lastPlaybackSec);
          if (currentIdx !== -1 && pendingIndices.includes(currentIdx)) {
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
      translations = new Map();
      return;
    }

    const preserved = new Map<string, string>();
    for (let i = 0; i < cues.length; i += 1) {
      const oldCue = cues[i];
      const tr = translations.get(i);
      if (oldCue && tr) {
        preserved.set(`${oldCue.startSec}|${oldCue.endSec}|${oldCue.text}`, tr);
      }
    }

    generation += 1;
    abortAllInFlight();
    resetErrorBackoff();
    cues = [...nextCues];
    translations = new Map();
    for (let i = 0; i < cues.length; i += 1) {
      const nextCue = cues[i];
      if (!nextCue) {
        continue;
      }
      const hit = preserved.get(`${nextCue.startSec}|${nextCue.endSec}|${nextCue.text}`);
      if (hit) {
        translations.set(i, hit);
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
      let isStrictPrefixExtension = true;
      let anyEndSecChanged = false;
      for (let i = 0; i < cues.length; i += 1) {
        const cur = cues[i];
        const inc = nextCues[i];
        if (!cur || !inc || cur.startSec !== inc.startSec || cur.text !== inc.text) {
          isStrictPrefixExtension = false;
          break;
        }
        if (cur.endSec !== inc.endSec) {
          anyEndSecChanged = true;
        }
      }
      if (!isStrictPrefixExtension) {
        setCuesInternal(nextCues, currentTimeSec);
        return;
      }
      if (nextCues.length > cues.length || anyEndSecChanged) {
        cues = [...nextCues];
      }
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
    }): void {
      if (typeof partial.lookaheadSeconds === 'number' && Number.isFinite(partial.lookaheadSeconds)) {
        lookaheadSeconds = Math.max(5, Math.min(120, partial.lookaheadSeconds));
      }
      if (typeof partial.contextSize === 'number' && Number.isFinite(partial.contextSize)) {
        contextSize = Math.max(0, Math.min(8, Math.round(partial.contextSize)));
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
