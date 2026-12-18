import { describe, expect, it } from 'vitest';
import { createBackpressureQueue } from '../src/core/backpressure-queue';

describe('createBackpressureQueue', () => {
  it('drops oldest queued items when maxDepth is exceeded and recovers after worker error', async () => {
    const processed: number[] = [];
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((res) => {
      releaseFirst = res;
    });

    const queue = createBackpressureQueue<number>(2, async (item) => {
      if (item === 1) {
        await firstBlocked;
      }
      if (item === 4) {
        throw new Error('transient network error');
      }
      processed.push(item);
    });

    queue.enqueue(1); // running immediately
    queue.enqueue(2); // pending [2]
    queue.enqueue(3); // pending [2, 3]
    queue.enqueue(4); // drops 2 -> pending [3, 4]
    queue.enqueue(5); // drops 3 -> pending [4, 5]

    expect(queue.stats().droppedCount).toBe(2);

    releaseFirst();
    await queue.drain();

    // Item 1 ran, 2 and 3 dropped, 4 threw (still drained), 5 ran cleanly
    expect(processed).toEqual([1, 5]);
    expect(queue.stats()).toEqual({
      pending: 0,
      running: false,
      processedCount: 2,
      droppedCount: 2,
      errorCount: 1,
    });
  });

  it('overlaps up to configured concurrency workers while still capping pending depth', async () => {
    const started: number[] = [];
    let release1!: () => void;
    let release2!: () => void;
    const p1 = new Promise<void>((res) => {
      release1 = res;
    });
    const p2 = new Promise<void>((res) => {
      release2 = res;
    });

    const queue = createBackpressureQueue<number>(
      1,
      async (item) => {
        started.push(item);
        if (item === 1) await p1;
        if (item === 2) await p2;
      },
      2,
    );

    queue.enqueue(1); // active slot 1
    queue.enqueue(2); // active slot 2 (overlaps without waiting for 1!)
    queue.enqueue(3); // pending [3]
    queue.enqueue(4); // drops 3 -> pending [4]

    await Promise.resolve();
    expect(started).toEqual([1, 2]);
    expect(queue.stats().droppedCount).toBe(1);

    release2();
    release1();
    await queue.drain();

    expect(started).toEqual([1, 2, 4]);
    expect(queue.stats()).toEqual({
      pending: 0,
      running: false,
      processedCount: 3,
      droppedCount: 1,
      errorCount: 0,
    });
  });
});
