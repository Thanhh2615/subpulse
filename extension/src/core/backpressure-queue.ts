export interface BackpressureStats {
  readonly pending: number;
  readonly running: boolean;
  readonly processedCount: number;
  readonly droppedCount: number;
  readonly errorCount: number;
}

export interface BackpressureQueue<T> {
  enqueue(item: T): void;
  drain(): Promise<void>;
  clear(): number;
  stats(): BackpressureStats;
}

export function createBackpressureQueue<T>(
  maxDepth: number,
  worker: (item: T) => Promise<void>,
): BackpressureQueue<T> {
  const bound = Math.max(1, Math.floor(maxDepth));
  const pending: T[] = [];
  let running = false;
  let processedCount = 0;
  let droppedCount = 0;
  let errorCount = 0;
  let drainWaiters: Array<() => void> = [];

  function resolveDrainWaiters(): void {
    if (!running && pending.length === 0 && drainWaiters.length > 0) {
      const waiters = drainWaiters;
      drainWaiters = [];
      for (const resolve of waiters) {
        resolve();
      }
    }
  }

  async function pump(): Promise<void> {
    if (running) {
      return;
    }
    running = true;
    try {
      while (pending.length > 0) {
        const nextItem = pending.shift();
        if (nextItem === undefined) {
          continue;
        }
        try {
          await worker(nextItem);
          processedCount += 1;
        } catch {
          errorCount += 1;
        }
      }
    } finally {
      running = false;
      resolveDrainWaiters();
    }
  }

  return {
    enqueue(item: T): void {
      pending.push(item);
      while (pending.length > bound) {
        pending.shift();
        droppedCount += 1;
      }
      void pump();
    },

    drain(): Promise<void> {
      if (!running && pending.length === 0) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        drainWaiters.push(resolve);
      });
    },

    clear(): number {
      const count = pending.length;
      pending.length = 0;
      return count;
    },

    stats(): BackpressureStats {
      return {
        pending: pending.length,
        running,
        processedCount,
        droppedCount,
        errorCount,
      };
    },
  };
}
