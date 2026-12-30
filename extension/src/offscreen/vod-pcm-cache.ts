export interface ByteBoundedLru<V> {
  get(key: string): V | null;
  set(key: string, value: V, byteLength: number): void;
  clear(): void;
}

export function createByteBoundedLru<V>(options: {
  readonly maxEntries: number;
  readonly maxBytes: number;
}): ByteBoundedLru<V> {
  const store = new Map<string, { readonly value: V; readonly bytes: number }>();
  let totalBytes = 0;

  function evictOldest(): void {
    const oldestKey = store.keys().next().value;
    if (oldestKey === undefined) {
      return;
    }
    const oldest = store.get(oldestKey);
    store.delete(oldestKey);
    if (oldest) {
      totalBytes -= oldest.bytes;
    }
  }

  return {
    get(key: string): V | null {
      const hit = store.get(key);
      if (!hit) {
        return null;
      }
      store.delete(key);
      store.set(key, hit);
      return hit.value;
    },
    set(key: string, value: V, byteLength: number): void {
      if (byteLength <= 0 || byteLength > options.maxBytes) {
        return;
      }
      const existing = store.get(key);
      if (existing) {
        store.delete(key);
        totalBytes -= existing.bytes;
      }
      while (store.size >= options.maxEntries || totalBytes + byteLength > options.maxBytes) {
        if (store.size === 0) {
          break;
        }
        evictOldest();
      }
      store.set(key, { value, bytes: byteLength });
      totalBytes += byteLength;
    },
    clear(): void {
      store.clear();
      totalBytes = 0;
    },
  };
}
