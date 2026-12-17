import {
  DEFAULT_MODEL_PRESETS,
  type ModelCacheMap,
  type ModelCategory,
  type ModelOption,
  type ModelVendor,
} from '../providers/model-fetcher';
import { elById } from './previews';

export const CUSTOM_OPTION_VALUE = '__custom__';

export interface ModelPickerField {
  readonly selectId: string;
  readonly customInputId: string;
  readonly vendor: ModelVendor;
  readonly categories: readonly ModelCategory[];
}

export const GEMINI_LIVE_FIELD: ModelPickerField = {
  selectId: 'gemini-live-select',
  customInputId: 'gemini-live-custom',
  vendor: 'gemini',
  categories: ['live-audio'],
};

export const GEMINI_FLASH_FIELD: ModelPickerField = {
  selectId: 'gemini-flash-select',
  customInputId: 'gemini-flash-custom',
  vendor: 'gemini',
  categories: ['text'],
};

export const GROQ_WHISPER_FIELD: ModelPickerField = {
  selectId: 'groq-whisper-select',
  customInputId: 'groq-whisper-custom',
  vendor: 'groq',
  categories: ['whisper'],
};

export const OPENAI_WHISPER_FIELD: ModelPickerField = {
  selectId: 'openai-whisper-select',
  customInputId: 'openai-whisper-custom',
  vendor: 'openai',
  categories: ['whisper'],
};

export const OAI_COMPAT_FIELD: ModelPickerField = {
  selectId: 'oai-compat-select',
  customInputId: 'oai-compat-custom',
  vendor: 'openai-compatible',
  categories: ['text'],
};

export const LOCAL_WHISPER_FIELD: ModelPickerField = {
  selectId: 'local-whisper-select',
  customInputId: 'local-whisper-custom',
  vendor: 'local-companion',
  categories: ['whisper'],
};

export const ALL_PICKERS: readonly ModelPickerField[] = [
  GEMINI_LIVE_FIELD,
  GEMINI_FLASH_FIELD,
  GROQ_WHISPER_FIELD,
  OPENAI_WHISPER_FIELD,
  OAI_COMPAT_FIELD,
  LOCAL_WHISPER_FIELD,
];

/** Populate a provider model <select> from cached or default presets. */
export function populateModelSelect(
  field: ModelPickerField,
  cache: ModelCacheMap,
  activeValue: string,
  preferFetchedWhenMissing = false,
): void {
  const sel = elById(field.selectId, HTMLSelectElement);
  const customInput = elById(field.customInputId, HTMLInputElement);
  if (!sel) {
    return;
  }

  const cached = cache[field.vendor];
  const sourceModels =
    cached && cached.length > 0 ? cached : DEFAULT_MODEL_PRESETS[field.vendor];
  const filtered = sourceModels.filter((m) => field.categories.includes(m.category));
  const candidates: readonly ModelOption[] =
    filtered.length > 0 ? filtered : sourceModels;

  sel.innerHTML = '';
  for (const m of candidates) {
    const opt = document.createElement('option');
    opt.value = m.id;
    opt.textContent = m.label === m.id ? m.id : `${m.label} (${m.id})`;
    sel.appendChild(opt);
  }

  const hasExact = candidates.some((m) => m.id === activeValue);
  let resolvedValue = activeValue || candidates[0]?.id || CUSTOM_OPTION_VALUE;
  if (activeValue && !hasExact) {
    if (preferFetchedWhenMissing && candidates.length > 0) {
      resolvedValue = candidates[0]?.id ?? CUSTOM_OPTION_VALUE;
    } else {
      const savedOpt = document.createElement('option');
      savedOpt.value = activeValue;
      savedOpt.textContent = `${activeValue} (đang dùng)`;
      sel.insertBefore(savedOpt, sel.firstChild);
    }
  }

  const customOpt = document.createElement('option');
  customOpt.value = CUSTOM_OPTION_VALUE;
  customOpt.textContent = 'Nhập model ID thủ công...';
  sel.appendChild(customOpt);

  sel.value = resolvedValue;
  if (customInput) {
    customInput.hidden = sel.value !== CUSTOM_OPTION_VALUE;
    if (sel.value !== CUSTOM_OPTION_VALUE) {
      customInput.value = sel.value;
    }
  }
}

/** Read the selected or manually entered model ID for a picker field. */
export function readModelValue(field: ModelPickerField, fallback: string): string {
  const sel = elById(field.selectId, HTMLSelectElement);
  const customInput = elById(field.customInputId, HTMLInputElement);
  if (!sel) {
    return fallback;
  }
  if (sel.value === CUSTOM_OPTION_VALUE) {
    return customInput?.value.trim() || fallback;
  }
  return sel.value.trim() || fallback;
}
