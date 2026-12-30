import { isRecord } from '../shared/settings';

export interface TranslationCacheEntry {
  readonly key: string;
  readonly value: string;
}

export interface TranslationCache {
  getMany(keys: readonly string[]): Promise<Map<string, string>>;
  setMany(entries: ReadonlyArray<TranslationCacheEntry>): Promise<void>;
  clear(): Promise<void>;
  size(): Promise<number>;
}

export interface TranslationCacheKeyInput {
  readonly provider: string;
  readonly model: string;
  readonly sourceLang: string;
  readonly targetLang: string;
  readonly promptPreset: string;
  readonly customSystemPrompt: string;
  readonly glossaryText: string;
  readonly pageTitle: string;
  readonly prevContextSig?: string;
  readonly text: string;
}

export interface IndexedDbTranslationCacheOptions {
  readonly dbName?: string;
  readonly maxEntries?: number;
}

const DEFAULT_DB_NAME = 'subpulse_translation_cache_v1';
const STORE_NAME = 'entries';
const UPDATED_AT_INDEX = 'by_updatedAt';
const DEFAULT_MAX_ENTRIES = 4000;
const L1_MAX_ENTRIES = 512;

const FNV64_OFFSET_BASIS = 0xcbf29ce484222325n;
const FNV64_PRIME = 0x100000001b3n;
const FNV64_MASK = 0xffffffffffffffffn;

interface LruStore {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
  delete(key: string): void;
  clear(): void;
  size(): number;
  entries(): IterableIterator<[string, string]>;
}

function createLruStore(maxEntries: number): LruStore {
  const limit = Math.max(0, Math.floor(maxEntries));
  const map = new Map<string, string>();

  return {
    get(key: string): string | undefined {
      const val = map.get(key);
      if (val === undefined) {
        return undefined;
      }
      map.delete(key);
      map.set(key, val);
      return val;
    },

    set(key: string, value: string): void {
      if (limit <= 0 || !key) {
        return;
      }
      if (map.has(key)) {
        map.delete(key);
      } else if (map.size >= limit) {
        const oldestKey = map.keys().next().value;
        if (oldestKey !== undefined) {
          map.delete(oldestKey);
        }
      }
      map.set(key, value);
    },

    delete(key: string): void {
      map.delete(key);
    },

    clear(): void {
      map.clear();
    },

    size(): number {
      return map.size;
    },

    entries(): IterableIterator<[string, string]> {
      return map.entries();
    },
  };
}

function encodeUtf8(text: string): Uint8Array {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text);
  }
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    let code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i += 1;
        bytes.push(
          0xf0 | (code >> 18),
          0x80 | ((code >> 12) & 0x3f),
          0x80 | ((code >> 6) & 0x3f),
          0x80 | (code & 0x3f),
        );
      } else {
        bytes.push(0xef, 0xbf, 0xbd);
      }
    } else {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  return new Uint8Array(bytes);
}

function fnv1a64Hex(bytes: Uint8Array): string {
  let hash = FNV64_OFFSET_BASIS;
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i] ?? 0;
    hash ^= BigInt(b);
    hash = (hash * FNV64_PRIME) & FNV64_MASK;
  }
  return hash.toString(16).padStart(16, '0');
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i] ?? 0;
    hex += b.toString(16).padStart(2, '0');
  }
  return hex;
}

function normalizeContextSignatureText(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

/** Build a compact normalized key from the immediately preceding dialogue line. */
export function buildPrevContextSignature(
  items: readonly string[],
  itemIndex: number,
  contextLines: readonly string[],
  contextWindowSize: number,
): string {
  if (contextWindowSize <= 0) {
    return '';
  }
  const prevRaw =
    itemIndex > 0
      ? (items[itemIndex - 1] ?? '')
      : (contextLines[contextLines.length - 1] ?? '');
  return normalizeContextSignatureText(prevRaw);
}

export async function buildTranslationCacheKey(
  input: TranslationCacheKeyInput,
): Promise<string> {
  // Hash only non-secret canonical fields; never include API keys or tokens.
  const canonical = JSON.stringify([
    'v3',
    input.provider,
    input.model,
    input.sourceLang,
    input.targetLang,
    input.promptPreset,
    input.customSystemPrompt,
    input.glossaryText,
    input.pageTitle,
    input.prevContextSig ?? '',
    input.text,
  ]);
  const bytes = encodeUtf8(canonical);

  const subtle =
    typeof globalThis.crypto !== 'undefined' ? globalThis.crypto.subtle : undefined;
  if (subtle && typeof subtle.digest === 'function') {
    try {
      const digestInput = new Uint8Array(bytes);
      const digest = await subtle.digest('SHA-256', digestInput);
      return `v3:${bytesToHex(new Uint8Array(digest))}`;
    } catch {
      // Fall through to pure-JS FNV-1a 64-bit hash
    }
  }

  return `v3_fnv1a:${fnv1a64Hex(bytes)}`;
}

export function createMemoryTranslationCache(
  maxEntries = DEFAULT_MAX_ENTRIES,
): TranslationCache {
  const store = createLruStore(maxEntries);

  return {
    async getMany(keys: readonly string[]): Promise<Map<string, string>> {
      const out = new Map<string, string>();
      for (const key of keys) {
        const val = store.get(key);
        if (val !== undefined) {
          out.set(key, val);
        }
      }
      return out;
    },

    async setMany(entries: ReadonlyArray<TranslationCacheEntry>): Promise<void> {
      for (const entry of entries) {
        store.set(entry.key, entry.value);
      }
    },

    async clear(): Promise<void> {
      store.clear();
    },

    async size(): Promise<number> {
      return store.size();
    },
  };
}

function extractStoredValue(raw: unknown): string | null {
  if (!isRecord(raw) || typeof raw.value !== 'string') {
    return null;
  }
  return raw.value;
}

export function createIndexedDbTranslationCache(
  options?: IndexedDbTranslationCacheOptions,
): TranslationCache {
  const dbName = options?.dbName?.trim() || DEFAULT_DB_NAME;
  const rawMax = options?.maxEntries;
  const maxEntries =
    typeof rawMax === 'number' && Number.isFinite(rawMax)
      ? Math.max(1, Math.floor(rawMax))
      : DEFAULT_MAX_ENTRIES;
  const l1 = createLruStore(Math.min(L1_MAX_ENTRIES, maxEntries));
  const fallback = createLruStore(maxEntries);

  let db: IDBDatabase | null = null;
  let openPromise: Promise<IDBDatabase | null> | null = null;
  let degraded = false;
  let warned = false;
  let lastTimestamp = 0;
  let clearGeneration = 0;

  function nextUpdatedAt(): number {
    const now = Date.now();
    lastTimestamp = now > lastTimestamp ? now : lastTimestamp + 1;
    return lastTimestamp;
  }

  function degrade(reason: string, err?: unknown): void {
    if (!warned) {
      warned = true;
      console.warn(`[SubPulse:Cache] ${reason}; degrading to in-memory cache.`, err ?? '');
    }
    if (!degraded) {
      degraded = true;
      for (const [k, v] of l1.entries()) {
        fallback.set(k, v);
      }
    }
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close failure during degradation
      }
      db = null;
    }
    openPromise = null;
  }

  function openDb(): Promise<IDBDatabase | null> {
    if (degraded) {
      return Promise.resolve(null);
    }
    if (db) {
      return Promise.resolve(db);
    }
    if (openPromise) {
      return openPromise;
    }
    if (typeof indexedDB === 'undefined' || typeof indexedDB?.open !== 'function') {
      degrade('IndexedDB is unavailable');
      return Promise.resolve(null);
    }

    openPromise = new Promise<IDBDatabase | null>((resolve) => {
      let settled = false;
      const finish = (database: IDBDatabase | null): void => {
        if (settled) {
          return;
        }
        settled = true;
        openPromise = null;
        resolve(database);
      };

      try {
        const req = indexedDB.open(dbName, 1);
        req.onupgradeneeded = () => {
          const database = req.result;
          const store = database.objectStoreNames.contains(STORE_NAME)
            ? (req.transaction?.objectStore(STORE_NAME) ?? null)
            : database.createObjectStore(STORE_NAME, { keyPath: 'key' });
          if (store && !store.indexNames.contains(UPDATED_AT_INDEX)) {
            store.createIndex(UPDATED_AT_INDEX, 'updatedAt', { unique: false });
          }
        };
        req.onsuccess = () => {
          const opened = req.result;
          opened.onversionchange = () => {
            opened.close();
            if (db === opened) {
              db = null;
            }
          };
          db = opened;
          finish(opened);
        };
        req.onerror = () => {
          degrade('IndexedDB open failed', req.error);
          finish(null);
        };
        req.onblocked = () => {
          degrade('IndexedDB open blocked');
          finish(null);
        };
      } catch (err: unknown) {
        degrade('IndexedDB open threw', err);
        finish(null);
      }
    });

    return openPromise;
  }

  return {
    async getMany(keys: readonly string[]): Promise<Map<string, string>> {
      const out = new Map<string, string>();
      if (keys.length === 0) {
        return out;
      }

      if (degraded) {
        for (const key of keys) {
          const val = fallback.get(key);
          if (val !== undefined) {
            out.set(key, val);
          }
        }
        return out;
      }

      const missedSet = new Set<string>();
      for (const key of keys) {
        if (!key) {
          continue;
        }
        const l1Val = l1.get(key);
        if (l1Val !== undefined) {
          out.set(key, l1Val);
        } else {
          missedSet.add(key);
        }
      }

      if (missedSet.size === 0) {
        return out;
      }

      const readGen = clearGeneration;
      const database = await openDb();
      if (readGen !== clearGeneration) {
        return new Map();
      }
      if (!database) {
        for (const key of missedSet) {
          const val = fallback.get(key);
          if (val !== undefined) {
            out.set(key, val);
          }
        }
        return out;
      }

      const l2Hits = await new Promise<Map<string, string>>((resolve) => {
        const fetched = new Map<string, string>();
        let settled = false;
        const finish = (result: Map<string, string>): void => {
          if (settled) {
            return;
          }
          settled = true;
          resolve(result);
        };

        try {
          const tx = database.transaction(STORE_NAME, 'readonly');
          const store = tx.objectStore(STORE_NAME);
          for (const key of missedSet) {
            const getReq = store.get(key);
            getReq.onsuccess = () => {
              const val = extractStoredValue(getReq.result);
              if (val !== null) {
                fetched.set(key, val);
              }
            };
          }
          tx.oncomplete = () => finish(fetched);
          tx.onerror = () => {
            degrade('IndexedDB read failed', tx.error);
            finish(new Map());
          };
          tx.onabort = () => {
            degrade('IndexedDB read aborted', tx.error);
            finish(new Map());
          };
        } catch (err: unknown) {
          degrade('IndexedDB read transaction threw', err);
          finish(new Map());
        }
      });

      if (readGen !== clearGeneration) {
        return new Map();
      }

      for (const [key, val] of l2Hits) {
        l1.set(key, val);
        out.set(key, val);
      }

      if (degraded) {
        for (const key of missedSet) {
          if (!out.has(key)) {
            const fbVal = fallback.get(key);
            if (fbVal !== undefined) {
              out.set(key, fbVal);
            }
          }
        }
      }

      return out;
    },

    async setMany(entries: ReadonlyArray<TranslationCacheEntry>): Promise<void> {
      const valid = entries.filter((entry) => entry.key.length > 0);
      if (valid.length === 0) {
        return;
      }

      if (degraded) {
        for (const entry of valid) {
          fallback.set(entry.key, entry.value);
        }
        return;
      }

      const writeGen = clearGeneration;
      for (const entry of valid) {
        l1.set(entry.key, entry.value);
      }

      const database = await openDb();
      if (writeGen !== clearGeneration) {
        return;
      }
      if (!database) {
        for (const entry of valid) {
          fallback.set(entry.key, entry.value);
        }
        return;
      }

      const evictedKeys = await new Promise<readonly string[] | null>((resolve) => {
        let settled = false;
        const removed: string[] = [];
        const finish = (result: readonly string[] | null): void => {
          if (settled) {
            return;
          }
          settled = true;
          resolve(result);
        };

        try {
          const tx = database.transaction(STORE_NAME, 'readwrite');
          const store = tx.objectStore(STORE_NAME);
          for (const entry of valid) {
            store.put({
              key: entry.key,
              value: entry.value,
              updatedAt: nextUpdatedAt(),
            });
          }

          const countReq = store.count();
          countReq.onsuccess = () => {
            const total = countReq.result;
            if (total <= maxEntries) {
              return;
            }
            const batchEvict = Math.max(1, Math.floor(maxEntries * 0.1));
            const toDelete = Math.max(total - maxEntries, batchEvict);
            let deleted = 0;

            const cursorReq = store.index(UPDATED_AT_INDEX).openCursor();
            cursorReq.onsuccess = () => {
              const cursor = cursorReq.result;
              if (!cursor || deleted >= toDelete) {
                return;
              }
              if (typeof cursor.primaryKey === 'string') {
                removed.push(cursor.primaryKey);
              }
              cursor.delete();
              deleted += 1;
              cursor.continue();
            };
          };

          tx.oncomplete = () => finish(removed);
          tx.onerror = () => {
            degrade('IndexedDB write failed', tx.error);
            finish(null);
          };
          tx.onabort = () => {
            degrade('IndexedDB write aborted', tx.error);
            finish(null);
          };
        } catch (err: unknown) {
          degrade('IndexedDB write transaction threw', err);
          finish(null);
        }
      });

      if (writeGen !== clearGeneration) {
        return;
      }
      if (evictedKeys === null) {
        for (const entry of valid) {
          fallback.set(entry.key, entry.value);
        }
        return;
      }

      for (const key of evictedKeys) {
        l1.delete(key);
      }
    },

    async clear(): Promise<void> {
      clearGeneration += 1;
      l1.clear();
      fallback.clear();
      if (degraded) {
        return;
      }

      const database = await openDb();
      if (!database) {
        return;
      }

      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = (): void => {
          if (settled) {
            return;
          }
          settled = true;
          resolve();
        };

        try {
          const tx = database.transaction(STORE_NAME, 'readwrite');
          const store = tx.objectStore(STORE_NAME);
          store.clear();
          tx.oncomplete = () => finish();
          tx.onerror = () => {
            degrade('IndexedDB clear failed', tx.error);
            finish();
          };
          tx.onabort = () => {
            degrade('IndexedDB clear aborted', tx.error);
            finish();
          };
        } catch (err: unknown) {
          degrade('IndexedDB clear transaction threw', err);
          finish();
        }
      });
    },

    async size(): Promise<number> {
      if (degraded) {
        return fallback.size();
      }

      const database = await openDb();
      if (!database) {
        return fallback.size();
      }

      return new Promise<number>((resolve) => {
        let settled = false;
        let count = 0;
        const finish = (value: number): void => {
          if (settled) {
            return;
          }
          settled = true;
          resolve(value);
        };

        try {
          const tx = database.transaction(STORE_NAME, 'readonly');
          const store = tx.objectStore(STORE_NAME);
          const countReq = store.count();
          countReq.onsuccess = () => {
            count = countReq.result;
          };
          tx.oncomplete = () => finish(count);
          tx.onerror = () => {
            degrade('IndexedDB count failed', tx.error);
            finish(fallback.size());
          };
          tx.onabort = () => {
            degrade('IndexedDB count aborted', tx.error);
            finish(fallback.size());
          };
        } catch (err: unknown) {
          degrade('IndexedDB count transaction threw', err);
          finish(fallback.size());
        }
      });
    },
  };
}
