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
  concurrency = 1,
): BackpressureQueue<T> {
  const safeDepth = Number.isFinite(maxDepth) ? maxDepth : 1;
  const safeConcurrency = Number.isFinite(concurrency) ? concurrency : 1;
  const bound = Math.max(1, Math.floor(safeDepth));
  const concurrencyLimit = Math.max(1, Math.floor(safeConcurrency));
  const pending: T[] = [];
  let activeCount = 0;
  let processedCount = 0;
  let droppedCount = 0;
  let errorCount = 0;
  let drainWaiters: Array<() => void> = [];

  function resolveDrainWaiters(): void {
    if (activeCount === 0 && pending.length === 0 && drainWaiters.length > 0) {
      const waiters = drainWaiters;
      drainWaiters = [];
      for (const resolve of waiters) {
        resolve();
      }
    }
  }

  function pump(): void {
    while (activeCount < concurrencyLimit && pending.length > 0) {
      const nextItem = pending.shift();
      if (nextItem === undefined) {
        continue;
      }
      activeCount += 1;
      void Promise.resolve()
        .then(() => worker(nextItem))
        .then(
          () => {
            processedCount += 1;
          },
          () => {
            errorCount += 1;
          },
        )
        .finally(() => {
          activeCount -= 1;
          pump();
          resolveDrainWaiters();
        });
    }
  }

  return {
    enqueue(item: T): void {
      pending.push(item);
      while (pending.length > bound) {
        pending.shift();
        droppedCount += 1;
      }
      pump();
    },

    drain(): Promise<void> {
      if (activeCount === 0 && pending.length === 0) {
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
        running: activeCount > 0,
        processedCount,
        droppedCount,
        errorCount,
      };
    },
  };
}
