import { describe, expect, it } from 'vitest';
import { createByteBoundedLru } from '../src/offscreen/vod-pcm-cache';

describe('createByteBoundedLru', () => {
  it('returns null for misses and refreshes recency on get so the least-recently-used entry is evicted', () => {
    const cache = createByteBoundedLru<string>({ maxEntries: 2, maxBytes: 1000 });
    cache.set('a', 'A', 100);
    cache.set('b', 'B', 100);

    expect(cache.get('a')).toBe('A');

    cache.set('c', 'C', 100);
    expect(cache.get('b')).toBeNull();
    expect(cache.get('a')).toBe('A');
    expect(cache.get('c')).toBe('C');
  });

  it('allows an exact byte budget and evicts multiple oldest entries when a large value overflows it', () => {
    const cache = createByteBoundedLru<number>({ maxEntries: 3, maxBytes: 100 });
    cache.set('a', 1, 30);
    cache.set('b', 2, 30);
    cache.set('c', 3, 30);
    cache.set('d', 4, 40);

    expect(cache.get('a')).toBeNull();
    expect(cache.get('b')).toBe(2);
    expect(cache.get('c')).toBe(3);
    expect(cache.get('d')).toBe(4);

    cache.set('e', 5, 55);
    expect(cache.get('b')).toBeNull();
    expect(cache.get('c')).toBeNull();
    expect(cache.get('d')).toBe(4);
    expect(cache.get('e')).toBe(5);
  });

  it('replaces an existing key without double-counting bytes or evicting siblings', () => {
    const cache = createByteBoundedLru<string>({ maxEntries: 2, maxBytes: 100 });
    cache.set('a', 'A1', 40);
    cache.set('b', 'B', 40);
    cache.set('a', 'A2', 50);
    cache.set('c', 'C', 20);

    expect(cache.get('b')).toBeNull();
    expect(cache.get('a')).toBe('A2');
    expect(cache.get('c')).toBe('C');
  });

  it('ignores zero, negative, and oversize values without disturbing existing entries', () => {
    const cache = createByteBoundedLru<string>({ maxEntries: 2, maxBytes: 100 });
    cache.set('a', 'A', 50);
    cache.set('zero', 'Z', 0);
    cache.set('neg', 'N', -10);
    cache.set('huge', 'H', 101);
    cache.set('a', 'A-new', 0);

    expect(cache.get('zero')).toBeNull();
    expect(cache.get('neg')).toBeNull();
    expect(cache.get('huge')).toBeNull();
    expect(cache.get('a')).toBe('A');
  });

  it('handles maxEntries=1 replacement of the same key and eviction of a different key', () => {
    const cache = createByteBoundedLru<number>({ maxEntries: 1, maxBytes: 100 });
    cache.set('a', 1, 60);
    cache.set('a', 2, 90);

    expect(cache.get('a')).toBe(2);

    cache.set('b', 3, 50);
    expect(cache.get('a')).toBeNull();
    expect(cache.get('b')).toBe(3);
  });

  it('clear removes all entries and resets both byte and entry budgets', () => {
    const cache = createByteBoundedLru<string>({ maxEntries: 1, maxBytes: 100 });
    cache.set('a', 'A', 100);
    cache.clear();

    expect(cache.get('a')).toBeNull();

    cache.set('b', 'B', 100);
    expect(cache.get('b')).toBe('B');
  });
});
