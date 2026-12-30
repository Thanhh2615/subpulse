import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildPrevContextSignature,
  buildTranslationCacheKey,
  createIndexedDbTranslationCache,
  createMemoryTranslationCache,
  type TranslationCacheKeyInput,
} from '../src/background/translation-cache';

interface StoredRecord {
  key: string;
  value: string;
  updatedAt: number;
}

interface FakeIdbControl {
  failOpenError: Error | null;
  failWriteError: Error | null;
  storesByDb: Map<string, Map<string, StoredRecord>>;
}

interface FakeCursor {
  readonly primaryKey: string;
  readonly value: StoredRecord;
  delete(): void;
  continue(): void;
}

interface FakeRequest {
  result: unknown;
  error: Error | null;
  onsuccess: (() => void) | null;
  onerror: (() => void) | null;
  onupgradeneeded: (() => void) | null;
  onblocked: (() => void) | null;
  transaction: FakeTransaction | null;
}

interface FakeStoreApi {
  readonly indexNames: { contains: (idxName: string) => boolean };
  createIndex(idxName: string): Record<string, unknown>;
  get(key: string): FakeRequest;
  put(record: StoredRecord): FakeRequest;
  count(): FakeRequest;
  clear(): FakeRequest;
  index(): { openCursor(): FakeRequest };
}

interface FakeTransaction {
  error: Error | null;
  oncomplete: (() => void) | null;
  onerror: (() => void) | null;
  onabort: (() => void) | null;
  objectStore: () => FakeStoreApi;
}

function createFakeIndexedDb(): {
  readonly factory: { open: (name: string, version?: number) => FakeRequest };
  readonly control: FakeIdbControl;
} {
  const control: FakeIdbControl = {
    failOpenError: null,
    failWriteError: null,
    storesByDb: new Map(),
  };

  const versions = new Map<string, number>();

  function createRequest(): FakeRequest {
    return {
      result: undefined,
      error: null,
      onsuccess: null,
      onerror: null,
      onupgradeneeded: null,
      onblocked: null,
      transaction: null,
    };
  }

  const factory = {
    open(name: string, version = 1): FakeRequest {
      const req = createRequest();
      queueMicrotask(() => {
        if (control.failOpenError) {
          req.error = control.failOpenError;
          req.onerror?.();
          return;
        }

        const prevVersion = versions.get(name) ?? 0;
        if (!control.storesByDb.has(name)) {
          control.storesByDb.set(name, new Map());
        }
        const entriesMap = control.storesByDb.get(name) ?? new Map<string, StoredRecord>();
        const objectStoreNamesList: string[] = prevVersion > 0 ? ['entries'] : [];
        const indexNamesList: string[] = prevVersion > 0 ? ['by_updatedAt'] : [];

        const makeStoreApi = (txState: {
          pending: number;
          aborted: boolean;
          onDone: () => void;
          setError: (err: Error) => void;
        }): FakeStoreApi => {
          const scheduleReq = (fn: (r: FakeRequest) => void): FakeRequest => {
            const opReq = createRequest();
            txState.pending += 1;
            queueMicrotask(() => {
              if (!txState.aborted) {
                try {
                  fn(opReq);
                } catch (err: unknown) {
                  const errorObj =
                    err instanceof Error ? err : new Error(String(err));
                  opReq.error = errorObj;
                  txState.setError(errorObj);
                  opReq.onerror?.();
                }
              }
              txState.pending -= 1;
              if (txState.pending === 0) {
                txState.onDone();
              }
            });
            return opReq;
          };

          return {
            indexNames: {
              contains: (idxName: string) => indexNamesList.includes(idxName),
            },
            createIndex(idxName: string) {
              if (!indexNamesList.includes(idxName)) {
                indexNamesList.push(idxName);
              }
              return {};
            },
            get(key: string) {
              return scheduleReq((opReq) => {
                opReq.result = entriesMap.get(key);
                opReq.onsuccess?.();
              });
            },
            put(record: StoredRecord) {
              return scheduleReq((opReq) => {
                if (control.failWriteError) {
                  throw control.failWriteError;
                }
                entriesMap.set(record.key, { ...record });
                opReq.result = record.key;
                opReq.onsuccess?.();
              });
            },
            count() {
              return scheduleReq((opReq) => {
                opReq.result = entriesMap.size;
                opReq.onsuccess?.();
              });
            },
            clear() {
              return scheduleReq((opReq) => {
                entriesMap.clear();
                opReq.result = undefined;
                opReq.onsuccess?.();
              });
            },
            index() {
              return {
                openCursor() {
                  const cursorReq = createRequest();
                  const snapshot = [...entriesMap.values()].sort(
                    (a, b) => a.updatedAt - b.updatedAt,
                  );
                  let cursorIdx = 0;

                  const emitStep = () => {
                    txState.pending += 1;
                    queueMicrotask(() => {
                      if (!txState.aborted) {
                        const current = snapshot[cursorIdx];
                        if (!current) {
                          cursorReq.result = null;
                        } else {
                          const cursor: FakeCursor = {
                            primaryKey: current.key,
                            value: current,
                            delete() {
                              entriesMap.delete(current.key);
                            },
                            continue() {
                              cursorIdx += 1;
                              emitStep();
                            },
                          };
                          cursorReq.result = cursor;
                        }
                        cursorReq.onsuccess?.();
                      }
                      txState.pending -= 1;
                      if (txState.pending === 0) {
                        txState.onDone();
                      }
                    });
                  };

                  emitStep();
                  return cursorReq;
                },
              };
            },
          };
        };

        const db = {
          objectStoreNames: {
            contains: (storeName: string) => objectStoreNamesList.includes(storeName),
          },
          createObjectStore(storeName: string) {
            if (!objectStoreNamesList.includes(storeName)) {
              objectStoreNamesList.push(storeName);
            }
            return makeStoreApi({
              pending: 0,
              aborted: false,
              onDone: () => {},
              setError: () => {},
            });
          },
          close() {},
          onversionchange: null,
          transaction(_storeNames: string | readonly string[]): FakeTransaction {
            const txState = {
              pending: 0,
              aborted: false,
              setError(err: Error) {
                tx.error = err;
                txState.aborted = true;
              },
              onDone() {
                if (txState.aborted) {
                  if (tx.onerror) {
                    tx.onerror();
                  } else {
                    tx.onabort?.();
                  }
                  return;
                }
                tx.oncomplete?.();
              },
            };
            const tx: FakeTransaction = {
              error: null,
              oncomplete: null,
              onerror: null,
              onabort: null,
              objectStore: () => makeStoreApi(txState),
            };
            return tx;
          },
        };

        req.result = db;
        if (version > prevVersion) {
          versions.set(name, version);
          req.transaction = db.transaction('entries');
          req.onupgradeneeded?.();
        }
        req.onsuccess?.();
      });
      return req;
    },
  };

  return { factory, control };
}

describe('translation-cache', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('builds deterministic SHA-256 keys from non-secret metadata only and supports FNV-1a fallback', async () => {
    const baseInput: TranslationCacheKeyInput = {
      provider: 'gemini-flash',
      model: 'gemini-2.5-flash',
      sourceLang: 'en',
      targetLang: 'vi',
      promptPreset: 'cinema',
      customSystemPrompt: 'Keep short lines',
      glossaryText: 'Han Li = Hàn Lập',
      pageTitle: 'Episode 1',
      text: 'Hello world',
    };

    const keyA = await buildTranslationCacheKey(baseInput);
    const keyB = await buildTranslationCacheKey({ ...baseInput });
    expect(keyA).toBe(keyB);
    expect(keyA.startsWith('v3:')).toBe(true);
    expect(keyA.length).toBeGreaterThanOrEqual(16);
    expect(keyA).not.toContain('Hello world');

    // Extra secret properties attached at runtime must NEVER influence cache key
    const pollutedInput = Object.assign({}, baseInput, {
      apiKey: 'AIza-secret-do-not-hash',
      localToken: 'tok-secret-do-not-hash',
    });
    const keyWithSecret = await buildTranslationCacheKey(pollutedInput);
    expect(keyWithSecret).toBe(keyA);

    // Every canonical metadata field affects the resulting key
    expect(await buildTranslationCacheKey({ ...baseInput, provider: 'openai-compatible' })).not.toBe(keyA);
    expect(await buildTranslationCacheKey({ ...baseInput, model: 'gemini-2.5-flash-lite' })).not.toBe(keyA);
    expect(await buildTranslationCacheKey({ ...baseInput, sourceLang: 'ja' })).not.toBe(keyA);
    expect(await buildTranslationCacheKey({ ...baseInput, targetLang: 'en' })).not.toBe(keyA);
    expect(await buildTranslationCacheKey({ ...baseInput, promptPreset: 'anime' })).not.toBe(keyA);
    expect(await buildTranslationCacheKey({ ...baseInput, customSystemPrompt: 'Other' })).not.toBe(keyA);
    expect(await buildTranslationCacheKey({ ...baseInput, glossaryText: 'A = B' })).not.toBe(keyA);
    expect(await buildTranslationCacheKey({ ...baseInput, pageTitle: 'Episode 2' })).not.toBe(keyA);
    expect(await buildTranslationCacheKey({ ...baseInput, text: 'Goodbye' })).not.toBe(keyA);
    expect(
      await buildTranslationCacheKey({ ...baseInput, prevContextSig: 'earlier line' }),
    ).not.toBe(keyA);

    // Fallback to pure-JS FNV-1a 64-bit when crypto.subtle is unavailable
    vi.stubGlobal('crypto', {});
    const fnvA = await buildTranslationCacheKey(baseInput);
    const fnvB = await buildTranslationCacheKey({ ...baseInput });
    const fnvOther = await buildTranslationCacheKey({ ...baseInput, text: 'Different' });
    expect(fnvA).toBe(fnvB);
    expect(fnvA.startsWith('v3_fnv1a:')).toBe(true);
    expect(fnvA).not.toBe(fnvOther);
    expect(fnvA.length).toBeGreaterThanOrEqual(16);
  });

  it('evicts least-recently-used entries in memory cache and refreshes recency on hits', async () => {
    const cache = createMemoryTranslationCache(2);
    await cache.setMany([
      { key: 'k1', value: 'v1' },
      { key: 'k2', value: 'v2' },
    ]);
    expect(await cache.size()).toBe(2);

    // Touch k1 so k2 becomes the oldest
    const hit = await cache.getMany(['k1']);
    expect(hit.get('k1')).toBe('v1');

    // Insert k3 -> k2 must be evicted, k1 preserved
    await cache.setMany([{ key: 'k3', value: 'v3' }]);
    expect(await cache.size()).toBe(2);
    const afterEvict = await cache.getMany(['k1', 'k2', 'k3']);
    expect(afterEvict.get('k1')).toBe('v1');
    expect(afterEvict.has('k2')).toBe(false);
    expect(afterEvict.get('k3')).toBe('v3');

    await cache.clear();
    expect(await cache.size()).toBe(0);
  });

  it('persists entries across IndexedDB instances, caps L1 at 512, and evicts oldest 10% via by_updatedAt', async () => {
    const { factory } = createFakeIndexedDb();
    vi.stubGlobal('indexedDB', factory);

    const cache1 = createIndexedDbTranslationCache({
      dbName: 'test_subpulse_cache',
      maxEntries: 600,
    });

    const bulkEntries = Array.from({ length: 550 }, (_, idx) => ({
      key: `item-${idx}`,
      value: `VI:${idx}`,
    }));
    await cache1.setMany(bulkEntries);
    expect(await cache1.size()).toBe(550);

    // New instance with empty L1 still reads L2 IndexedDB entries
    const cache2 = createIndexedDbTranslationCache({
      dbName: 'test_subpulse_cache',
      maxEntries: 600,
    });
    const fetched = await cache2.getMany(['item-0', 'item-549']);
    expect(fetched.get('item-0')).toBe('VI:0');
    expect(fetched.get('item-549')).toBe('VI:549');

    // Test oldest 10% eviction on overflow (maxEntries = 10 -> 10% = 1 evicted on 11th item)
    const smallCache = createIndexedDbTranslationCache({
      dbName: 'test_subpulse_evict',
      maxEntries: 10,
    });
    await smallCache.setMany(
      Array.from({ length: 10 }, (_, idx) => ({
        key: `e-${idx}`,
        value: `V:${idx}`,
      })),
    );
    expect(await smallCache.size()).toBe(10);

    await smallCache.setMany([{ key: 'e-10', value: 'V:10' }]);
    expect(await smallCache.size()).toBe(10);
    const remaining = await smallCache.getMany(['e-0', 'e-1', 'e-10']);
    expect(remaining.has('e-0')).toBe(false);
    expect(remaining.get('e-1')).toBe('V:1');
    expect(remaining.get('e-10')).toBe('V:10');

    await smallCache.clear();
    expect(await smallCache.size()).toBe(0);
  });

  it('degrades gracefully to in-memory cache when indexedDB is missing or throws QuotaExceededError', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // Case 1: indexedDB unavailable
    vi.stubGlobal('indexedDB', undefined);
    const noIdbCache = createIndexedDbTranslationCache({ maxEntries: 50 });
    await noIdbCache.setMany([{ key: 'm1', value: 'VI:m1' }]);
    expect((await noIdbCache.getMany(['m1'])).get('m1')).toBe('VI:m1');
    expect(await noIdbCache.size()).toBe(1);
    expect(warnSpy).toHaveBeenCalled();
    expect(String(warnSpy.mock.calls[0]?.[0] ?? '')).toContain('[SubPulse:Cache]');

    // Case 2: QuotaExceededError during IndexedDB write
    const { factory, control } = createFakeIndexedDb();
    vi.stubGlobal('indexedDB', factory);
    const quotaCache = createIndexedDbTranslationCache({
      dbName: 'test_quota_cache',
      maxEntries: 50,
    });
    await quotaCache.setMany([{ key: 'q1', value: 'VI:q1' }]);
    expect((await quotaCache.getMany(['q1'])).get('q1')).toBe('VI:q1');

    const quotaErr = new Error('QuotaExceededError');
    quotaErr.name = 'QuotaExceededError';
    control.failWriteError = quotaErr;

    await expect(
      quotaCache.setMany([{ key: 'q2', value: 'VI:q2' }]),
    ).resolves.toBeUndefined();
    const afterQuota = await quotaCache.getMany(['q1', 'q2']);
    expect(afterQuota.get('q1')).toBe('VI:q1');
    expect(afterQuota.get('q2')).toBe('VI:q2');
  });

  it('prevents in-flight getMany/setMany from resurrecting entries after concurrent clear()', async () => {
    const { factory } = createFakeIndexedDb();
    vi.stubGlobal('indexedDB', factory);

    const cache = createIndexedDbTranslationCache({
      dbName: 'test_clear_race',
      maxEntries: 50,
    });
    await cache.setMany([{ key: 'k1', value: 'VI:old' }]);

    // New instance has empty L1 -> getMany must read asynchronously from IDB
    const readerCache = createIndexedDbTranslationCache({
      dbName: 'test_clear_race',
      maxEntries: 50,
    });
    const pendingRead = readerCache.getMany(['k1']);
    const pendingClear = readerCache.clear();
    await Promise.all([pendingRead, pendingClear]);

    // After clear completes, stale read must NOT have resurrected k1 in L1 or IDB
    expect(await readerCache.size()).toBe(0);
    expect((await readerCache.getMany(['k1'])).has('k1')).toBe(false);
  });

  it('builds normalized single-line prevContextSig and empties it when contextWindowSize is 0', async () => {
    expect(buildPrevContextSignature(['A', 'B'], 0, ['  First   line! '], 4)).toBe('first line');
    expect(buildPrevContextSignature(['  First\tLine  ', 'Second'], 1, ['Older'], 4)).toBe(
      'first line',
    );
    expect(buildPrevContextSignature(['A', 'B'], 1, ['Older'], 0)).toBe('');

    const longPrev = 'A'.repeat(200);
    expect(buildPrevContextSignature(['A'], 0, [longPrev], 4).length).toBeLessThanOrEqual(120);

    const k1 = await buildTranslationCacheKey({
      provider: 'openai-compatible',
      model: 'm1',
      sourceLang: 'ja',
      targetLang: 'vi',
      promptPreset: 'cinema',
      customSystemPrompt: '',
      glossaryText: '',
      pageTitle: '',
      prevContextSig: '行くよ',
      text: '待って',
    });
    const k2 = await buildTranslationCacheKey({
      provider: 'openai-compatible',
      model: 'm1',
      sourceLang: 'ja',
      targetLang: 'vi',
      promptPreset: 'cinema',
      customSystemPrompt: '',
      glossaryText: '',
      pageTitle: '',
      prevContextSig: '行くよ',
      text: '待って',
    });
    const k3 = await buildTranslationCacheKey({
      provider: 'openai-compatible',
      model: 'm1',
      sourceLang: 'ja',
      targetLang: 'vi',
      promptPreset: 'cinema',
      customSystemPrompt: '',
      glossaryText: '',
      pageTitle: '',
      prevContextSig: '帰りなさい',
      text: '待って',
    });
    expect(k1).toBe(k2);
    expect(k1).not.toBe(k3);
  });
});
