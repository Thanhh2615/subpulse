import { beforeEach, describe, expect, it } from 'vitest';
import {
  CUSTOM_OPTION_VALUE,
  GEMINI_FLASH_FIELD,
  populateModelSelect,
  readModelValue,
  type ModelPickerField,
} from '../src/options/model-picker';

const TEST_FIELD: ModelPickerField = {
  selectId: 'test-model-select',
  customInputId: 'test-model-custom',
  vendor: 'gemini',
  categories: ['text'],
};

function setupDom(): { select: HTMLSelectElement; custom: HTMLInputElement } {
  document.body.innerHTML = `
    <select id="test-model-select"></select>
    <input id="test-model-custom" />
    <select id="gemini-flash-select"></select>
    <input id="gemini-flash-custom" />
  `;
  const select = document.getElementById('test-model-select') as HTMLSelectElement;
  const custom = document.getElementById('test-model-custom') as HTMLInputElement;
  return { select, custom };
}

describe('model-picker', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('does nothing when the target select element is absent', () => {
    document.body.innerHTML = '<input id="test-model-custom" value="keep-me" />';

    expect(() => populateModelSelect(TEST_FIELD, {}, 'text-1')).not.toThrow();
    expect((document.getElementById('test-model-custom') as HTMLInputElement).value).toBe(
      'keep-me',
    );
  });

  it('populates category-filtered options from cached vendor models with readable labels', () => {
    const { select, custom } = setupDom();
    const cache = {
      gemini: [
        { id: 'live-1', label: 'Live One', category: 'live-audio' as const },
        { id: 'text-1', label: 'Text One', category: 'text' as const },
        { id: 'text-2', label: 'text-2', category: 'text' as const },
      ],
    };

    populateModelSelect(TEST_FIELD, cache, 'text-1');

    const options = Array.from(select.options);
    expect(options.map((o) => o.value)).toEqual(['text-1', 'text-2', CUSTOM_OPTION_VALUE]);
    expect(options.map((o) => o.textContent)).toEqual([
      'Text One (text-1)',
      'text-2',
      'Nhập model ID thủ công...',
    ]);
    expect(select.value).toBe('text-1');
    expect(custom.hidden).toBe(true);
    expect(custom.value).toBe('text-1');
  });

  it('falls back to all vendor models when category filtering yields no candidates', () => {
    const { select } = setupDom();
    const cache = {
      gemini: [{ id: 'live-only', label: 'Live Only', category: 'live-audio' as const }],
    };

    populateModelSelect(TEST_FIELD, cache, 'live-only');

    expect(Array.from(select.options).map((o) => o.value)).toEqual([
      'live-only',
      CUSTOM_OPTION_VALUE,
    ]);
    expect(select.value).toBe('live-only');
  });

  it('keeps a missing saved model option unless preferFetchedWhenMissing is enabled', () => {
    const { select } = setupDom();
    const cache = {
      gemini: [
        { id: 'text-1', label: 'Text One', category: 'text' as const },
        { id: 'text-2', label: 'Text Two', category: 'text' as const },
      ],
    };

    populateModelSelect(TEST_FIELD, cache, 'legacy-model');
    expect(select.options[0]?.value).toBe('legacy-model');
    expect(select.options[0]?.textContent).toBe('legacy-model (đang dùng)');
    expect(select.value).toBe('legacy-model');

    populateModelSelect(TEST_FIELD, cache, 'legacy-model', true);
    expect(Array.from(select.options).map((o) => o.value)).toEqual([
      'text-1',
      'text-2',
      CUSTOM_OPTION_VALUE,
    ]);
    expect(select.value).toBe('text-1');
  });

  it('selects the default gemini-3.5-flash-lite preset when the Gemini Flash picker has no active value or cache', () => {
    setupDom();
    populateModelSelect(GEMINI_FLASH_FIELD, {}, '');

    const select = document.getElementById('gemini-flash-select') as HTMLSelectElement;
    const custom = document.getElementById('gemini-flash-custom') as HTMLInputElement;
    expect(select.value).toBe('gemini-3.5-flash-lite');
    expect(custom.hidden).toBe(true);
    expect(custom.value).toBe('gemini-3.5-flash-lite');
  });

  it('uses default presets when cached vendor list is empty', () => {
    const { select } = setupDom();

    populateModelSelect(TEST_FIELD, { gemini: [] }, '');

    expect(select.value).toBe('gemini-3.5-flash-lite');
  });

  it('reads custom model values trimmed when custom option is selected and falls back when blank or missing', () => {
    const { select, custom } = setupDom();
    populateModelSelect(TEST_FIELD, {}, 'text-1');

    select.value = CUSTOM_OPTION_VALUE;
    custom.value = '  custom-llm-v2  ';
    expect(readModelValue(TEST_FIELD, 'fallback-model')).toBe('custom-llm-v2');

    custom.value = '   ';
    expect(readModelValue(TEST_FIELD, 'fallback-model')).toBe('fallback-model');

    populateModelSelect(TEST_FIELD, {}, 'text-1');
    expect(readModelValue(TEST_FIELD, 'fallback-model')).toBe('text-1');

    select.remove();
    expect(readModelValue(TEST_FIELD, 'fallback-model')).toBe('fallback-model');
  });
});
