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
});
