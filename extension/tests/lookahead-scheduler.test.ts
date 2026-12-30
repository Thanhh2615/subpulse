import { describe, expect, it, vi } from 'vitest';
import { createLookaheadScheduler } from '../src/core/lookahead-scheduler';
import type { BilingualContextPair, SubtitleCue } from '../src/shared/types';

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function buildCues(): SubtitleCue[] {
  return Array.from({ length: 12 }, (_, idx) => ({
    startSec: idx * 5,
    endSec: idx * 5 + 4,
    text: `Line ${idx}`,
  }));
}

describe('createLookaheadScheduler', () => {
  it('prefetches lookahead cues in batches with context overlap and serves cached cues at 0ms', async () => {
    const cues = buildCues();
    const calls: Array<{ items: readonly string[]; context: readonly string[] }> = [];
    const onCueReady = vi.fn();

    const translateBatch = vi.fn(
      async (items: readonly string[], contextLines: readonly string[]) => {
        calls.push({ items, context: contextLines });
        return items.map((s) => `VI:${s}`);
      },
    );

    const scheduler = createLookaheadScheduler({
      translateBatch,
      lookaheadSeconds: 30,
      batchSize: 4,
      contextSize: 2,
      onCueReady,
    });

    scheduler.setCues(cues);

    const beforeFetch = scheduler.updatePlaybackTime(1);
    expect(beforeFetch).toEqual({
      cueIndex: 0,
      originalText: 'Line 0',
      translatedText: '',
      isTranslated: false,
      latencyMs: null,
    });

    await vi.waitFor(() => {
      expect(translateBatch).toHaveBeenCalled();
    });

    // Cached cue is returned synchronously at 0ms latency
    const afterFetch = scheduler.updatePlaybackTime(6);
    expect(afterFetch).toEqual({
      cueIndex: 1,
      originalText: 'Line 1',
      translatedText: 'VI:Line 1',
      isTranslated: true,
      latencyMs: 0,
    });
    expect(calls[0]?.items).toEqual(['Line 0', 'Line 1', 'Line 2', 'Line 3']);

    // Advancing triggers next batch with 2 context lines from previous translated cues
    scheduler.updatePlaybackTime(16);
    await vi.waitFor(() => {
      expect(calls.length).toBeGreaterThanOrEqual(2);
    });
    expect(calls[1]?.context).toEqual(['Line 2', 'Line 3']);
  });

  it('cancels stale generation batches on seek so delayed responses never corrupt new seek position', async () => {
    const cues: SubtitleCue[] = [
      { startSec: 0, endSec: 4, text: 'Intro' },
      { startSec: 5, endSec: 9, text: 'Second' },
      { startSec: 1200, endSec: 1204, text: 'Late scene one' },
      { startSec: 1205, endSec: 1209, text: 'Late scene two' },
    ];

    const gen1Deferred = makeDeferred<string[]>();
    const signals: AbortSignal[] = [];

    const translateBatch = vi.fn(
      (items: readonly string[], _ctx: readonly string[], signal: AbortSignal) => {
        signals.push(signal);
        if (items[0] === 'Intro') {
          return gen1Deferred.promise;
        }
        return Promise.resolve(items.map((t) => `VI:${t}`));
      },
    );

    const onCueReady = vi.fn();
    const scheduler = createLookaheadScheduler({
      translateBatch,
      lookaheadSeconds: 30,
      batchSize: 8,
      onCueReady,
    });
    scheduler.setCues(cues);

    scheduler.updatePlaybackTime(1);
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);

    // User jumps far ahead before generation 1 finishes
    scheduler.onSeek(1201);
    expect(signals[0]?.aborted).toBe(true);

    await vi.waitFor(() => {
      const snap = scheduler.updatePlaybackTime(1201);
      expect(snap?.translatedText).toBe('VI:Late scene one');
    });

    // Resolve the stale generation 1 batch late with poisoned strings
    gen1Deferred.resolve(['STALE_POISON_1', 'STALE_POISON_2']);
    await Promise.resolve();
    await Promise.resolve();

    // Returning to index 0 must NOT show stale poisoned translation from aborted gen 1
    const snapIntro = scheduler.updatePlaybackTime(1);
    expect(snapIntro?.translatedText).not.toBe('STALE_POISON_1');
  });

  it('preserves cached translations when incremental cues are appended via setCues', async () => {
    const translateBatch = vi.fn(async (items: readonly string[]) =>
      items.map((s) => `VI:${s}`),
    );
    const scheduler = createLookaheadScheduler({
      translateBatch,
      lookaheadSeconds: 30,
      batchSize: 8,
    });

    const initialCue: SubtitleCue = { startSec: 1, endSec: 4, text: 'First cue' };
    scheduler.setCues([initialCue]);
    await vi.waitFor(() => {
      expect(scheduler.updatePlaybackTime(2)?.translatedText).toBe('VI:First cue');
    });

    const callsBefore = translateBatch.mock.calls.length;

    // Incremental playlist update merges a second cue without wiping cue #1
    scheduler.setCues([
      initialCue,
      { startSec: 6, endSec: 9, text: 'Second cue' },
    ]);

    expect(scheduler.updatePlaybackTime(2)?.translatedText).toBe('VI:First cue');
    await vi.waitFor(() => {
      expect(scheduler.updatePlaybackTime(7)?.translatedText).toBe('VI:Second cue');
    });
    expect(translateBatch.mock.calls[callsBefore]?.[0]).toEqual(['Second cue']);
  });

  it('passes bilingual contextPairs from cached prior cues and respects dynamic contextSize=0 updates', async () => {
    const cues = buildCues();
    const calls: Array<{
      items: readonly string[];
      contextLines: readonly string[];
      contextPairs: readonly BilingualContextPair[] | undefined;
    }> = [];

    const translateBatch = vi.fn(
      async (
        items: readonly string[],
        contextLines: readonly string[],
        _signal: AbortSignal,
        contextPairs?: readonly BilingualContextPair[],
      ) => {
        calls.push({ items, contextLines, contextPairs });
        return items.map((s) => `VI:${s}`);
      },
    );

    const scheduler = createLookaheadScheduler({
      translateBatch,
      lookaheadSeconds: 16,
      batchSize: 4,
      contextSize: 4,
    });

    scheduler.setCues(cues);
    await vi.waitFor(() => {
      expect(scheduler.updatePlaybackTime(1)?.isTranslated).toBe(true);
    });

    expect(calls).toHaveLength(1);
    scheduler.updatePlaybackTime(16);
    await vi.waitFor(() => {
      expect(calls.length).toBeGreaterThanOrEqual(2);
    });

    expect(calls[1]?.contextLines).toEqual(['Line 0', 'Line 1', 'Line 2', 'Line 3']);
    expect(calls[1]?.contextPairs).toEqual([
      { original: 'Line 0', translated: 'VI:Line 0' },
      { original: 'Line 1', translated: 'VI:Line 1' },
      { original: 'Line 2', translated: 'VI:Line 2' },
      { original: 'Line 3', translated: 'VI:Line 3' },
    ]);

    scheduler.updateConfig({ contextSize: 0 });
    scheduler.updatePlaybackTime(36);
    await vi.waitFor(() => {
      expect(calls.length).toBeGreaterThanOrEqual(3);
    });
    expect(calls[2]?.contextLines).toEqual([]);
    expect(calls[2]?.contextPairs).toEqual([]);
  });

  it('schedules around currentTimeSec when setCues is called mid-video and clears cache when given empty cues', async () => {
    const cues = buildCues();
    const calls: string[][] = [];
    const translateBatch = vi.fn(async (items: readonly string[]) => {
      calls.push([...items]);
      return items.map((s) => `VI:${s}`);
    });

    const scheduler = createLookaheadScheduler({
      translateBatch,
      lookaheadSeconds: 30,
      batchSize: 4,
    });

    // Video is already playing at 45s (Line 9: 45..49s) when subtitles are discovered
    scheduler.setCues(cues, 45);
    await vi.waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    expect(calls[0]).toEqual(['Line 9', 'Line 10', 'Line 11']);
    expect(scheduler.updatePlaybackTime(46)?.translatedText).toBe('VI:Line 9');

    // Empty cue list on SPA navigation clears prior cached translations
    scheduler.setCues([]);
    expect(scheduler.updatePlaybackTime(46)).toBeNull();
  });

  it('applies exponential error backoff to prevent 4Hz retry storms and resets immediately on seek/clear/success', async () => {
    let now = 10_000;
    let shouldFail = true;
    const onError = vi.fn();
    const translateBatch = vi.fn(async (items: readonly string[]) => {
      if (shouldFail) {
        throw new Error('[SubPulse:OpenAICompat] HTTP 404');
      }
      return items.map((s) => `VI:${s}`);
    });

    const scheduler = createLookaheadScheduler({
      translateBatch,
      lookaheadSeconds: 15,
      batchSize: 4,
      nowMs: () => now,
      baseErrorBackoffMs: 2000,
      onError,
    });

    scheduler.setCues(buildCues(), 1);
    await vi.waitFor(() => {
      expect(onError).toHaveBeenCalledTimes(1);
    });
    expect(translateBatch).toHaveBeenCalledTimes(1);

    // Simulated 4Hz video timeupdate events within the 2000ms cooldown window must NOT re-trigger requests
    now = 10_250;
    scheduler.updatePlaybackTime(1.25);
    now = 10_500;
    scheduler.updatePlaybackTime(1.5);
    now = 11_000;
    scheduler.updatePlaybackTime(2.0);
    await Promise.resolve();
    expect(translateBatch).toHaveBeenCalledTimes(1);

    // Past 2000ms -> second attempt fires; on second consecutive error cooldown doubles to 4000ms
    now = 12_000;
    scheduler.updatePlaybackTime(2.5);
    await vi.waitFor(() => {
      expect(onError).toHaveBeenCalledTimes(2);
    });
    expect(translateBatch).toHaveBeenCalledTimes(2);

    now = 15_500; // < 12000 + 4000
    scheduler.updatePlaybackTime(3.0);
    await Promise.resolve();
    expect(translateBatch).toHaveBeenCalledTimes(2);

    // onSeek or clearTranslations clears error cooldown immediately
    shouldFail = false;
    scheduler.onSeek(10);
    await vi.waitFor(() => {
      expect(translateBatch).toHaveBeenCalledTimes(3);
      expect(scheduler.updatePlaybackTime(11)?.isTranslated).toBe(true);
    });

    // Clear after recovery runs immediately without cooldown
    scheduler.clearTranslations();
    await vi.waitFor(() => {
      expect(translateBatch).toHaveBeenCalledTimes(4);
    });
  });

  it('caps batch size by maxBatchChars while always accepting at least one oversized cue', async () => {
    const cues: SubtitleCue[] = [
      { startSec: 0, endSec: 3, text: 'Short 1' }, // 7 chars
      { startSec: 4, endSec: 7, text: 'Short 2' }, // 7 chars -> total 14 <= 15
      { startSec: 8, endSec: 11, text: 'Third line pushes past limit' }, // 28 chars -> would exceed 15
      { startSec: 12, endSec: 15, text: 'Fourth' },
    ];
    const batches: string[][] = [];
    const translateBatch = vi.fn(async (items: readonly string[]) => {
      batches.push([...items]);
      return items.map((s) => `VI:${s}`);
    });

    const scheduler = createLookaheadScheduler({
      translateBatch,
      lookaheadSeconds: 30,
      batchSize: 8,
      maxBatchChars: 15,
      contextSize: 1,
    });

    scheduler.setCues(cues, 0);
    await vi.waitFor(() => {
      expect(batches.length).toBeGreaterThanOrEqual(1);
    });
    expect(batches[0]).toEqual(['Short 1', 'Short 2']);

    // Next update picks up the oversized single cue alone even though > maxBatchChars
    scheduler.updatePlaybackTime(8);
    await vi.waitFor(() => {
      expect(batches.length).toBeGreaterThanOrEqual(2);
    });
    expect(batches[1]).toEqual(['Third line pushes past limit']);

    scheduler.updatePlaybackTime(12);
    await vi.waitFor(() => {
      expect(batches.length).toBeGreaterThanOrEqual(3);
    });
    expect(batches[2]).toEqual(['Fourth']);
  });

  it('pipelining runs up to 2 concurrent batches when contextSize === 0 and keeps 1 when contextSize > 0', async () => {
    const cues: SubtitleCue[] = Array.from({ length: 6 }, (_, i) => ({
      startSec: i * 4,
      endSec: i * 4 + 3,
      text: `Cue ${i}`,
    }));

    const deferreds: Array<ReturnType<typeof makeDeferred<string[]>>> = [];
    let activeNow = 0;
    let peakActive = 0;

    const translateBatch = vi.fn((items: readonly string[]) => {
      activeNow += 1;
      peakActive = Math.max(peakActive, activeNow);
      const d = makeDeferred<string[]>();
      deferreds.push(d);
      return d.promise.finally(() => {
        activeNow -= 1;
      });
    });

    const scheduler = createLookaheadScheduler({
      translateBatch,
      lookaheadSeconds: 30,
      batchSize: 2,
      contextSize: 0,
    });

    scheduler.setCues(cues, 0);
    expect(translateBatch).toHaveBeenCalledTimes(2);
    expect(peakActive).toBe(2);

    // Resolving batch 0 triggers batch 2 (remaining cues in lookahead window)
    deferreds[0]?.resolve(['VI:Cue 0', 'VI:Cue 1']);
    await vi.waitFor(() => {
      expect(translateBatch).toHaveBeenCalledTimes(3);
    });
    deferreds[1]?.resolve(['VI:Cue 2', 'VI:Cue 3']);
    deferreds[2]?.resolve(['VI:Cue 4', 'VI:Cue 5']);

    await vi.waitFor(() => {
      expect(scheduler.updatePlaybackTime(20)?.translatedText).toBe('VI:Cue 5');
    });

    // When contextSize > 0, concurrency stays strictly at 1
    let seqActive = 0;
    let seqPeak = 0;
    const seqDeferreds: Array<ReturnType<typeof makeDeferred<string[]>>> = [];
    const seqScheduler = createLookaheadScheduler({
      translateBatch: vi.fn(() => {
        seqActive += 1;
        seqPeak = Math.max(seqPeak, seqActive);
        const d = makeDeferred<string[]>();
        seqDeferreds.push(d);
        return d.promise.finally(() => {
          seqActive -= 1;
        });
      }),
      lookaheadSeconds: 30,
      batchSize: 2,
      contextSize: 2,
    });
    seqScheduler.setCues(cues, 0);
    expect(seqDeferreds).toHaveLength(1);
    expect(seqPeak).toBe(1);
    seqDeferreds[0]?.resolve(['VI:Cue 0', 'VI:Cue 1']);
  });

  it('honors retryAfterMs on thrown errors up to 60000ms cap', async () => {
    let now = 10_000;
    let nextRetryAfterMs = 7500;
    const onError = vi.fn();
    const translateBatch = vi.fn(async () => {
      const err = Object.assign(new Error('[SubPulse:GeminiFlash] HTTP 429'), {
        retryAfterMs: nextRetryAfterMs,
      });
      throw err;
    });

    const scheduler = createLookaheadScheduler({
      translateBatch,
      lookaheadSeconds: 15,
      batchSize: 4,
      nowMs: () => now,
      baseErrorBackoffMs: 2000,
      onError,
    });

    scheduler.setCues(buildCues(), 1);
    await vi.waitFor(() => {
      expect(onError).toHaveBeenCalledTimes(1);
    });

    // At +5000ms (> base 2000ms, < retryAfterMs 7500ms) -> still blocked
    now = 15_000;
    scheduler.updatePlaybackTime(1.5);
    await Promise.resolve();
    expect(translateBatch).toHaveBeenCalledTimes(1);

    // At +7500ms -> allowed again; next error uses 120_000ms which caps at 60_000ms
    nextRetryAfterMs = 120_000;
    now = 17_500;
    scheduler.updatePlaybackTime(2.0);
    await vi.waitFor(() => {
      expect(onError).toHaveBeenCalledTimes(2);
    });
    expect(translateBatch).toHaveBeenCalledTimes(2);

    now = 17_500 + 59_000;
    scheduler.updatePlaybackTime(2.25);
    await Promise.resolve();
    expect(translateBatch).toHaveBeenCalledTimes(2);

    now = 17_500 + 60_000;
    scheduler.updatePlaybackTime(2.5);
    await vi.waitFor(() => {
      expect(translateBatch).toHaveBeenCalledTimes(3);
    });
  });

  it('prevents stale aborted generation from deleting newer generation inFlightIndices and keeps sequential lookahead chaining within horizon', async () => {
    const cues: SubtitleCue[] = Array.from({ length: 8 }, (_, i) => ({
      startSec: i * 3,
      endSec: i * 3 + 2.5,
      text: `Cue ${i}`,
    }));

    const gen1Deferred = makeDeferred<string[]>();
    const gen2Deferred = makeDeferred<string[]>();
    let callCount = 0;

    const translateBatch = vi.fn((items: readonly string[]) => {
      callCount += 1;
      if (callCount === 1) {
        return gen1Deferred.promise;
      }
      if (callCount === 2) {
        return gen2Deferred.promise;
      }
      return Promise.resolve(items.map((s) => `VI:${s}`));
    });

    const scheduler = createLookaheadScheduler({
      translateBatch,
      lookaheadSeconds: 30,
      batchSize: 4,
      contextSize: 2,
    });

    // Gen 1 starts batch for Cue 0..3
    scheduler.setCues(cues, 0);
    expect(translateBatch).toHaveBeenCalledTimes(1);

    // Clear triggers Gen 2 immediately for the SAME indices 0..3
    scheduler.clearTranslations();
    expect(translateBatch).toHaveBeenCalledTimes(2);

    // Now stale Gen 1 finishes late — it MUST NOT clear Gen 2's inFlightIndices!
    gen1Deferred.resolve(['STALE_0', 'STALE_1', 'STALE_2', 'STALE_3']);
    await Promise.resolve();
    await Promise.resolve();

    // Playback tick while Gen 2 is still in flight MUST NOT launch duplicate call #3 for Cue 0..3
    scheduler.updatePlaybackTime(1);
    expect(translateBatch).toHaveBeenCalledTimes(2);

    // When Gen 2 completes, sequential lookahead (concurrency=1) automatically chains batch for Cue 4..7 within 30s horizon
    gen2Deferred.resolve(['VI:Cue 0', 'VI:Cue 1', 'VI:Cue 2', 'VI:Cue 3']);
    await vi.waitFor(() => {
      expect(scheduler.updatePlaybackTime(13)?.translatedText).toBe('VI:Cue 4');
    });

    // After dispose(), further updatePlaybackTime calls do not schedule new translations
    const callsBeforeDispose = translateBatch.mock.calls.length;
    scheduler.dispose();
    scheduler.clearTranslations();
    scheduler.updatePlaybackTime(20);
    expect(translateBatch).toHaveBeenCalledTimes(callsBeforeDispose);
  });

  it('mergeCues appends upcoming VOD cues without aborting in-flight translations of earlier cues', async () => {
    const batch1Deferred = makeDeferred<string[]>();
    const signals: AbortSignal[] = [];
    let callNum = 0;

    const translateBatch = vi.fn((items: readonly string[], _ctx: readonly string[], signal: AbortSignal) => {
      callNum += 1;
      signals.push(signal);
      if (callNum === 1) {
        return batch1Deferred.promise;
      }
      return Promise.resolve(items.map((s) => `VI:${s}`));
    });

    const scheduler = createLookaheadScheduler({
      translateBatch,
      lookaheadSeconds: 30,
      batchSize: 2,
      contextSize: 1,
    });

    // Window 1 cues start translating
    scheduler.setCues(
      [
        { startSec: 0, endSec: 3, text: 'Win1 A' },
        { startSec: 4, endSec: 7, text: 'Win1 B' },
      ],
      0,
    );
    expect(translateBatch).toHaveBeenCalledTimes(1);
    expect(signals[0]?.aborted).toBe(false);

    // Window 2 cues arrive while Window 1 batch is still in-flight, and normalizeAndSortCues
    // trimmed the boundary cue's endSec (7 -> 6.8) -> MUST STILL NOT abort batch 1!
    scheduler.mergeCues(
      [
        { startSec: 0, endSec: 3, text: 'Win1 A' },
        { startSec: 4, endSec: 6.8, text: 'Win1 B' },
        { startSec: 6.8, endSec: 12, text: 'Win2 C' },
      ],
      1,
    );
    expect(signals[0]?.aborted).toBe(false);

    // Resolve batch 1 -> automatically chains batch 2 for Win2 C without repeating Win1
    batch1Deferred.resolve(['VI:Win1 A', 'VI:Win1 B']);
    await vi.waitFor(() => {
      expect(scheduler.updatePlaybackTime(9)?.translatedText).toBe('VI:Win2 C');
    });
    expect(scheduler.updatePlaybackTime(1)?.translatedText).toBe('VI:Win1 A');
    expect(translateBatch).toHaveBeenCalledTimes(2);
    scheduler.dispose();
  });

  it('mergeCues preserves in-flight batches when earlier VOD cues are inserted out of order', async () => {
    const deferreds: Array<ReturnType<typeof makeDeferred<string[]>>> = [];
    const calls: Array<{ items: readonly string[]; signal: AbortSignal }> = [];
    const translateBatch = vi.fn(
      (items: readonly string[], _ctx: readonly string[], signal: AbortSignal) => {
        calls.push({ items: [...items], signal });
        const d = makeDeferred<string[]>();
        deferreds.push(d);
        return d.promise;
      },
    );
    const scheduler = createLookaheadScheduler({
      translateBatch,
      lookaheadSeconds: 30,
      batchSize: 2,
      contextSize: 1,
      maxConcurrency: 2,
    });

    // Window 2 arrives first [5..20]
    scheduler.setCues(
      [
        { startSec: 5, endSec: 9, text: 'Win2 A' },
        { startSec: 9, endSec: 12, text: 'Win2 B' },
      ],
      6,
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.signal.aborted).toBe(false);

    // Window 1 arrives late with earlier cues inserted before existing ones
    scheduler.mergeCues(
      [
        { startSec: 0, endSec: 4, text: 'Win1 A' },
        { startSec: 5, endSec: 9, text: 'Win2 A' },
        { startSec: 9, endSec: 12, text: 'Win2 B' },
      ],
      2,
    );

    expect(calls[0]?.signal.aborted).toBe(false);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.items).toEqual(['Win1 A']);

    // Resolve out of order; both batches map to their cues by stable key
    deferreds[0]?.resolve(['VI:Win2 A', 'VI:Win2 B']);
    deferreds[1]?.resolve(['VI:Win1 A']);
    await vi.waitFor(() => {
      expect(scheduler.updatePlaybackTime(2)?.translatedText).toBe('VI:Win1 A');
      expect(scheduler.updatePlaybackTime(6)?.translatedText).toBe('VI:Win2 A');
    });
    expect(scheduler.updatePlaybackTime(10)?.translatedText).toBe('VI:Win2 B');
    expect(translateBatch).toHaveBeenCalledTimes(2);
    scheduler.dispose();
  });

  it('mergeCues falls back to full replacement and aborts in-flight work when an existing cue disappears', async () => {
    const deferreds: Array<ReturnType<typeof makeDeferred<string[]>>> = [];
    const calls: Array<{ items: readonly string[]; signal: AbortSignal }> = [];
    const translateBatch = vi.fn(
      (items: readonly string[], _ctx: readonly string[], signal: AbortSignal) => {
        calls.push({ items: [...items], signal });
        const d = makeDeferred<string[]>();
        deferreds.push(d);
        return d.promise;
      },
    );
    const scheduler = createLookaheadScheduler({
      translateBatch,
      lookaheadSeconds: 30,
      batchSize: 2,
      contextSize: 1,
      maxConcurrency: 2,
    });

    scheduler.setCues(
      [
        { startSec: 0, endSec: 3, text: 'Keep' },
        { startSec: 4, endSec: 7, text: 'Drop' },
      ],
      0,
    );
    expect(calls).toHaveLength(1);

    scheduler.mergeCues(
      [
        { startSec: 0, endSec: 3, text: 'Keep' },
        { startSec: 8, endSec: 10, text: 'Replacement' },
      ],
      0,
    );
    expect(calls[0]?.signal.aborted).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.items).toEqual(['Keep', 'Replacement']);

    deferreds[1]?.resolve(['VI:Keep', 'VI:Replacement']);
    await vi.waitFor(() => {
      expect(scheduler.updatePlaybackTime(0)?.translatedText).toBe('VI:Keep');
    });
    scheduler.dispose();
  });

  it('preserves active Retry-After cooldown when a concurrent sibling batch succeeds', async () => {
    let now = 10_000;
    const deferreds: Array<ReturnType<typeof makeDeferred<string[]>>> = [];
    const onError = vi.fn();
    const translateBatch = vi.fn(() => {
      const d = makeDeferred<string[]>();
      deferreds.push(d);
      return d.promise;
    });

    const scheduler = createLookaheadScheduler({
      translateBatch,
      lookaheadSeconds: 30,
      batchSize: 2,
      contextSize: 0,
      maxConcurrency: 2,
      baseErrorBackoffMs: 2000,
      nowMs: () => now,
      onError,
    });

    scheduler.setCues(buildCues(), 0);
    expect(translateBatch).toHaveBeenCalledTimes(2);

    deferreds[0]?.reject(
      Object.assign(new Error('[SubPulse:GeminiFlash] HTTP 429'), { retryAfterMs: 7500 }),
    );
    await vi.waitFor(() => {
      expect(onError).toHaveBeenCalledTimes(1);
    });

    // Sibling batch succeeds 1s later while the 7.5s Retry-After cooldown is still active
    now = 11_000;
    deferreds[1]?.resolve(['VI:Cue 2', 'VI:Cue 3']);
    await Promise.resolve();
    await Promise.resolve();
    expect(translateBatch).toHaveBeenCalledTimes(2);

    now = 12_000;
    scheduler.updatePlaybackTime(5);
    await Promise.resolve();
    expect(translateBatch).toHaveBeenCalledTimes(2);

    // Once the Retry-After cooldown expires, scheduling resumes
    now = 17_500;
    scheduler.updatePlaybackTime(9);
    expect(translateBatch.mock.calls.length).toBeGreaterThan(2);
    scheduler.dispose();
  });

  it('deduplicates identical startSec+text cues with different endSec inside the same batch', async () => {
    const translateBatch = vi.fn(async (items: readonly string[]) => items.map((s) => `VI:${s}`));
    const scheduler = createLookaheadScheduler({
      translateBatch,
      lookaheadSeconds: 30,
      batchSize: 8,
      contextSize: 0,
    });
    scheduler.setCues(
      [
        { startSec: 1, endSec: 3, text: 'Hello' },
        { startSec: 1, endSec: 4, text: 'Hello' },
      ],
      0,
    );
    expect(translateBatch).toHaveBeenCalledTimes(1);
    expect(translateBatch.mock.calls[0]?.[0]).toEqual(['Hello']);
    scheduler.dispose();
  });

  it('allows VOD-scoped maxConcurrency override on contextSize > 0 and resets to auto concurrency when cleared', async () => {
    const cues: SubtitleCue[] = Array.from({ length: 6 }, (_, i) => ({
      startSec: i * 4,
      endSec: i * 4 + 3,
      text: `Cue ${i}`,
    }));
    const deferreds: Array<ReturnType<typeof makeDeferred<string[]>>> = [];
    const calls: Array<{ readonly items: readonly string[]; readonly signal: AbortSignal }> = [];

    const translateBatch = vi.fn(
      (items: readonly string[], _ctx: readonly string[], signal: AbortSignal) => {
        calls.push({ items: [...items], signal });
        const d = makeDeferred<string[]>();
        deferreds.push(d);
        return d.promise;
      },
    );

    const scheduler = createLookaheadScheduler({
      translateBatch,
      lookaheadSeconds: 30,
      batchSize: 2,
      contextSize: 4,
    });

    scheduler.setCues(cues, 0);
    expect(translateBatch).toHaveBeenCalledTimes(1);
    expect(calls[0]?.items).toEqual(['Cue 0', 'Cue 1']);
    expect(calls[0]?.signal.aborted).toBe(false);

    // Buffer-aware gate: batch 1 covers playback and Cue 2 is >= 4s ahead, so the override alone
    // does not start a context-blind sibling batch
    scheduler.updateConfig({ maxConcurrency: 2 });
    expect(translateBatch).toHaveBeenCalledTimes(1);

    scheduler.updateConfig({ maxConcurrency: null });
    expect(calls[0]?.signal.aborted).toBe(false);

    deferreds[0]?.resolve(['VI:Cue 0', 'VI:Cue 1']);
    await vi.waitFor(() => {
      expect(translateBatch).toHaveBeenCalledTimes(2);
    });
    expect(calls[1]?.items).toEqual(['Cue 2', 'Cue 3']);

    deferreds[1]?.resolve(['VI:Cue 2', 'VI:Cue 3']);
    await vi.waitFor(() => {
      expect(translateBatch).toHaveBeenCalledTimes(3);
    });
    expect(calls[2]?.items).toEqual(['Cue 4', 'Cue 5']);

    deferreds[2]?.resolve(['VI:Cue 4', 'VI:Cue 5']);
    await vi.waitFor(() => {
      expect(scheduler.updatePlaybackTime(20)?.translatedText).toBe('VI:Cue 5');
    });
    scheduler.dispose();
  });

  it('clamps non-positive maxConcurrency overrides to a single active batch', async () => {
    const cues: SubtitleCue[] = Array.from({ length: 6 }, (_, i) => ({
      startSec: i * 4,
      endSec: i * 4 + 3,
      text: `Cue ${i}`,
    }));
    const deferreds: Array<ReturnType<typeof makeDeferred<string[]>>> = [];
    const translateBatch = vi.fn(() => {
      const d = makeDeferred<string[]>();
      deferreds.push(d);
      return d.promise;
    });

    const scheduler = createLookaheadScheduler({
      translateBatch,
      lookaheadSeconds: 30,
      batchSize: 2,
      contextSize: 0,
    });

    scheduler.updateConfig({ maxConcurrency: 0 });
    scheduler.setCues(cues, 0);
    expect(translateBatch).toHaveBeenCalledTimes(1);

    scheduler.updateConfig({ maxConcurrency: -4 });
    deferreds[0]?.resolve(['VI:Cue 0', 'VI:Cue 1']);
    await vi.waitFor(() => {
      expect(translateBatch).toHaveBeenCalledTimes(2);
    });

    deferreds[1]?.resolve(['VI:Cue 2', 'VI:Cue 3']);
    await vi.waitFor(() => {
      expect(translateBatch).toHaveBeenCalledTimes(3);
    });
    scheduler.dispose();
  });

  it('clamps zero and negative constructor maxConcurrency and ignores non-finite overrides', async () => {
    const cues: SubtitleCue[] = Array.from({ length: 6 }, (_, i) => ({
      startSec: i * 4,
      endSec: i * 4 + 3,
      text: `Cue ${i}`,
    }));

    const zeroDeferreds: Array<ReturnType<typeof makeDeferred<string[]>>> = [];
    const zeroScheduler = createLookaheadScheduler({
      translateBatch: vi.fn(() => {
        const d = makeDeferred<string[]>();
        zeroDeferreds.push(d);
        return d.promise;
      }),
      lookaheadSeconds: 30,
      batchSize: 2,
      contextSize: 0,
      maxConcurrency: 0,
    });
    zeroScheduler.setCues(cues, 0);
    expect(zeroDeferreds).toHaveLength(1);
    zeroScheduler.updateConfig({ maxConcurrency: Number.NaN });
    expect(zeroDeferreds).toHaveLength(1);
    zeroDeferreds[0]?.resolve(['VI:Cue 0', 'VI:Cue 1']);
    await vi.waitFor(() => {
      expect(zeroDeferreds).toHaveLength(2);
    });
    expect(zeroDeferreds).toHaveLength(2);
    zeroScheduler.dispose();

    const negativeBatch = vi.fn(() => makeDeferred<string[]>().promise);
    const negativeScheduler = createLookaheadScheduler({
      translateBatch: negativeBatch,
      lookaheadSeconds: 30,
      batchSize: 2,
      contextSize: 0,
      maxConcurrency: -3,
    });
    negativeScheduler.setCues(cues, 0);
    expect(negativeBatch).toHaveBeenCalledTimes(1);
    negativeScheduler.dispose();

    for (const nonFinite of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      const autoBatch = vi.fn(() => makeDeferred<string[]>().promise);
      const autoScheduler = createLookaheadScheduler({
        translateBatch: autoBatch,
        lookaheadSeconds: 30,
        batchSize: 2,
        contextSize: 0,
        maxConcurrency: nonFinite,
      });
      autoScheduler.setCues(cues, 0);
      expect(autoBatch).toHaveBeenCalledTimes(2);
      autoScheduler.dispose();
    }
  });

  it('ignores updateConfig after dispose without scheduling new batches', () => {
    const signals: AbortSignal[] = [];
    const translateBatch = vi.fn(
      (_items: readonly string[], _ctx: readonly string[], signal: AbortSignal) => {
        signals.push(signal);
        return makeDeferred<string[]>().promise;
      },
    );
    const scheduler = createLookaheadScheduler({
      translateBatch,
      lookaheadSeconds: 30,
      batchSize: 2,
      contextSize: 4,
    });
    scheduler.setCues(
      Array.from({ length: 6 }, (_, i) => ({
        startSec: i * 4,
        endSec: i * 4 + 3,
        text: `Cue ${i}`,
      })),
      0,
    );
    expect(translateBatch).toHaveBeenCalledTimes(1);

    scheduler.dispose();
    expect(signals[0]?.aborted).toBe(true);

    scheduler.updateConfig({ maxConcurrency: 2, contextSize: 0, lookaheadSeconds: 90 });
    expect(translateBatch).toHaveBeenCalledTimes(1);
    expect(scheduler.updatePlaybackTime(2)).toBeNull();
    expect(scheduler.onSeek(1)).toBeNull();
  });

  it('blocks newly increased concurrency while Retry-After cooldown is active', async () => {
    let now = 10_000;
    const onError = vi.fn();
    const deferreds: Array<ReturnType<typeof makeDeferred<string[]>>> = [];
    const itemsSeen: string[][] = [];
    const translateBatch = vi.fn((items: readonly string[]) => {
      itemsSeen.push([...items]);
      if (itemsSeen.length === 1) {
        return Promise.reject(
          Object.assign(new Error('[SubPulse:GeminiFlash] HTTP 429'), {
            retryAfterMs: 7500,
          }),
        );
      }
      const d = makeDeferred<string[]>();
      deferreds.push(d);
      return d.promise;
    });

    const scheduler = createLookaheadScheduler({
      translateBatch,
      lookaheadSeconds: 30,
      batchSize: 2,
      contextSize: 4,
      baseErrorBackoffMs: 2000,
      nowMs: () => now,
      onError,
    });
    scheduler.setCues(
      Array.from({ length: 6 }, (_, i) => ({
        startSec: i * 4,
        endSec: i * 4 + 3,
        text: `Cue ${i}`,
      })),
      1,
    );

    await vi.waitFor(() => {
      expect(onError).toHaveBeenCalledTimes(1);
    });
    expect(translateBatch).toHaveBeenCalledTimes(1);

    now = 11_000;
    scheduler.updateConfig({ maxConcurrency: 2 });
    await Promise.resolve();
    expect(translateBatch).toHaveBeenCalledTimes(1);

    now = 17_499;
    scheduler.updatePlaybackTime(1.5);
    await Promise.resolve();
    expect(translateBatch).toHaveBeenCalledTimes(1);

    now = 17_500;
    scheduler.updatePlaybackTime(2);
    // Buffer-aware gate: the in-flight batch covers playback, so the sibling waits for its context
    expect(translateBatch).toHaveBeenCalledTimes(2);
    expect(itemsSeen[1]).toEqual(['Cue 0', 'Cue 1']);
    deferreds[0]?.resolve(['VI:Cue 0', 'VI:Cue 1']);
    await vi.waitFor(() => {
      expect(translateBatch).toHaveBeenCalledTimes(3);
    });
    expect(itemsSeen[2]).toEqual(['Cue 2', 'Cue 3']);
    scheduler.dispose();
  });

  it('waits for the covering sibling batch so context pairs carry translations, and only parallelizes when playback starves', async () => {
    const cues: SubtitleCue[] = Array.from({ length: 6 }, (_, i) => ({
      startSec: i * 4,
      endSec: i * 4 + 3,
      text: `Cue ${i}`,
    }));
    const deferreds: Array<ReturnType<typeof makeDeferred<string[]>>> = [];
    const pairsSeen: Array<readonly { original: string; translated?: string }[] | undefined> = [];
    const translateBatch = vi.fn(
      (
        _items: readonly string[],
        _ctx: readonly string[],
        _signal: AbortSignal,
        contextPairs?: readonly { original: string; translated?: string }[],
      ) => {
        pairsSeen.push(contextPairs);
        const d = makeDeferred<string[]>();
        deferreds.push(d);
        return d.promise;
      },
    );
    const scheduler = createLookaheadScheduler({
      translateBatch,
      lookaheadSeconds: 30,
      batchSize: 2,
      contextSize: 4,
      maxConcurrency: 2,
    });

    // Batch 1 covers playback at 0 and the next cue is >= 4s ahead -> sibling waits
    scheduler.setCues(cues, 0);
    expect(translateBatch).toHaveBeenCalledTimes(1);
    deferreds[0]?.resolve(['VI:Cue 0', 'VI:Cue 1']);
    await vi.waitFor(() => {
      expect(translateBatch).toHaveBeenCalledTimes(2);
    });
    expect(pairsSeen[1]).toEqual([
      { original: 'Cue 0', translated: 'VI:Cue 0' },
      { original: 'Cue 1', translated: 'VI:Cue 1' },
    ]);
    scheduler.dispose();

    // Playback in a gap no in-flight batch covers, with the next cue < 4s away -> parallel
    const starvedDeferreds: Array<ReturnType<typeof makeDeferred<string[]>>> = [];
    const starved = createLookaheadScheduler({
      translateBatch: vi.fn(() => {
        const d = makeDeferred<string[]>();
        starvedDeferreds.push(d);
        return d.promise;
      }),
      lookaheadSeconds: 30,
      batchSize: 1,
      contextSize: 4,
      maxConcurrency: 2,
    });
    starved.setCues(cues, 0);
    expect(starvedDeferreds).toHaveLength(1);
    starved.updatePlaybackTime(3.5);
    expect(starvedDeferreds).toHaveLength(2);
    starved.dispose();
  });
});
