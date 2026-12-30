import { describe, expect, it } from 'vitest';
import {
  buildMissingIndices,
  parseIndexedTranslations,
  stripOuterCodeFence,
} from '../src/providers/translation-response-parser';

describe('translation response parser', () => {
  it('strips outer json code fences while preserving inner content', () => {
    expect(stripOuterCodeFence('```json\n{"translations":{"0":"a"}}\n```')).toBe(
      '{"translations":{"0":"a"}}',
    );
    expect(stripOuterCodeFence('  ```\nhello\n```  ')).toBe('hello');
    expect(stripOuterCodeFence('{"translations":{}}')).toBe('{"translations":{}}');
  });

  it('reports missing indices in ascending order for gaps', () => {
    const resolved = new Map<number, string>([
      [1, 'b'],
      [3, 'd'],
    ]);
    expect(buildMissingIndices(5, resolved)).toEqual([0, 2, 4]);
    expect(buildMissingIndices(0, new Map())).toEqual([]);
  });

  it('returns all indices missing for non-positive expected length or blank output', () => {
    expect(parseIndexedTranslations('{"translations":{"0":"x"}}', 0)).toEqual({
      resolved: new Map(),
      missingIndices: [],
    });
    expect(parseIndexedTranslations('   ', 3)).toEqual({
      resolved: new Map(),
      missingIndices: [0, 1, 2],
    });
  });

  it('parses keyed translations object and skips empty, non-string, or out-of-range entries', () => {
    const res = parseIndexedTranslations(
      JSON.stringify({
        translations: {
          '0': '  Xin chào  ',
          '1': '   ',
          '2': 42,
          '3': 'Tạm biệt',
          '4': 'Ngoài phạm vi',
          '-1': 'Âm',
          abc: 'Sai',
        },
      }),
      4,
    );

    expect([...res.resolved.entries()]).toEqual([
      [0, 'Xin chào'],
      [3, 'Tạm biệt'],
    ]);
    expect(res.missingIndices).toEqual([1, 2]);
  });

  it('accepts legacy string arrays only at exact length or single-item expected length', () => {
    const exact = parseIndexedTranslations('["một","hai"]', 2);
    expect([...exact.resolved.entries()]).toEqual([
      [0, 'một'],
      [1, 'hai'],
    ]);
    expect(exact.missingIndices).toEqual([]);

    const tooLong = parseIndexedTranslations('["một","hai","ba"]', 2);
    expect([...tooLong.resolved.entries()]).toEqual([]);
    expect(tooLong.missingIndices).toEqual([0, 1]);

    const single = parseIndexedTranslations('["một","hai"]', 1);
    expect([...single.resolved.entries()]).toEqual([[0, 'một']]);
    expect(single.missingIndices).toEqual([]);

    const nonString = parseIndexedTranslations('["một", 2]', 2);
    expect([...nonString.resolved.entries()]).toEqual([]);
    expect(nonString.missingIndices).toEqual([0, 1]);
  });

  it('parses items array with t > text > translation priority and skips duplicates or invalid ids', () => {
    const payload = JSON.stringify({
      items: [
        { id: 0, translation: 'Dự phòng 0' },
        { id: '1', t: '   ', text: 'Văn bản 1', translation: 'Dự phòng 1' },
        { id: '0', t: 'Trùng lặp' },
        { id: '2', t: 123, text: 'Văn bản 2' },
        { id: '99', t: 'Ngoài phạm vi' },
        { id: -1, t: 'Âm' },
        { id: 'abc', t: 'Sai' },
        'bad-entry',
      ],
    });

    const res = parseIndexedTranslations(payload, 4);
    expect([...res.resolved.entries()]).toEqual([
      [0, 'Dự phòng 0'],
      [1, 'Văn bản 1'],
      [2, 'Văn bản 2'],
    ]);
    expect(res.missingIndices).toEqual([3]);
  });

  it('parses top-level numeric maps and respects translations property precedence', () => {
    const direct = parseIndexedTranslations('{"0":"Không","2":"Hai"}', 3);
    expect([...direct.resolved.entries()]).toEqual([
      [0, 'Không'],
      [2, 'Hai'],
    ]);
    expect(direct.missingIndices).toEqual([1]);

    const locked = parseIndexedTranslations('{"translations":{},"0":"Bỏ qua"}', 1);
    expect([...locked.resolved.entries()]).toEqual([]);
    expect(locked.missingIndices).toEqual([0]);
  });

  it('extracts balanced JSON from prose, fences, and strings containing braces or escaped quotes', () => {
    const fenced = parseIndexedTranslations(
      'Kết quả:\n```json\n{"translations":{"0":"Anh nói: \\"xin chào\\" {ok}","1":"Tạm biệt"}}\n```\nXong.',
      2,
    );
    expect([...fenced.resolved.entries()]).toEqual([
      [0, 'Anh nói: "xin chào" {ok}'],
      [1, 'Tạm biệt'],
    ]);
    expect(fenced.missingIndices).toEqual([]);

    const prose = parseIndexedTranslations(
      'Sure! First {"unrelated":true} then {"translations":{"0":"Một {hai} ba"}} done',
      2,
    );
    expect([...prose.resolved.entries()]).toEqual([[0, 'Một {hai} ba']]);
    expect(prose.missingIndices).toEqual([1]);
  });

  it('falls back to all indices missing for malformed JSON or prose without translation payloads', () => {
    const broken = parseIndexedTranslations('{"translations":{"0":"chưa đóng', 2);
    expect([...broken.resolved.entries()]).toEqual([]);
    expect(broken.missingIndices).toEqual([0, 1]);

    const prose = parseIndexedTranslations('no json here at all', 2);
    expect([...prose.resolved.entries()]).toEqual([]);
    expect(prose.missingIndices).toEqual([0, 1]);
  });
});
