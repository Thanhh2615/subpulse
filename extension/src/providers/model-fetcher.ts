import type { SubPulseSettings } from '../shared/types';
import type { FetchLike } from './types';

export type ModelVendor =
  | 'gemini'
  | 'groq'
  | 'openai'
  | 'openai-compatible'
  | 'local-companion';

export type ModelCategory = 'live-audio' | 'whisper' | 'text';

export interface ModelOption {
  readonly id: string;
  readonly label: string;
  readonly category: ModelCategory;
}

export interface FetchModelsResult {
  readonly ok: boolean;
  readonly vendor: ModelVendor;
  readonly models: readonly ModelOption[];
  readonly error?: string;
  readonly fetchedAtMs: number;
}

export type ModelCacheMap = Partial<Record<ModelVendor, readonly ModelOption[]>>;

export const MODEL_CACHE_STORAGE_KEY = 'subpulse_model_cache_v1';

export const DEFAULT_MODEL_PRESETS: Readonly<Record<ModelVendor, readonly ModelOption[]>> = {
  gemini: [
    {
      id: 'gemini-2.5-flash-native-audio-preview-12-2025',
      label: 'Gemini 2.5 Native Audio (12-2025)',
      category: 'live-audio',
    },
    {
      id: 'gemini-2.5-flash-native-audio-preview-09-2025',
      label: 'Gemini 2.5 Native Audio (09-2025)',
      category: 'live-audio',
    },
    { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite', category: 'text' },
    { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', category: 'text' },
    { id: 'gemini-flash-lite-latest', label: 'Gemini Flash Lite Latest', category: 'text' },
  ],
  groq: [
    { id: 'whisper-large-v3-turbo', label: 'Whisper Large v3 Turbo', category: 'whisper' },
    { id: 'whisper-large-v3', label: 'Whisper Large v3', category: 'whisper' },
    { id: 'llama-3.1-8b-instant', label: 'Llama 3.1 8B Instant', category: 'text' },
    { id: 'llama-3.3-70b-versatile', label: 'Llama 3.3 70B Versatile', category: 'text' },
  ],
  openai: [
    { id: 'whisper-1', label: 'Whisper 1', category: 'whisper' },
    { id: 'gpt-4o-transcribe', label: 'GPT-4o Transcribe', category: 'whisper' },
    { id: 'gpt-4o-mini-transcribe', label: 'GPT-4o Mini Transcribe', category: 'whisper' },
    { id: 'gpt-4o-mini', label: 'GPT-4o Mini', category: 'text' },
  ],
  'openai-compatible': [
    { id: 'llama-3.1-8b-instant', label: 'llama-3.1-8b-instant', category: 'text' },
    { id: 'llama-3.3-70b-versatile', label: 'llama-3.3-70b-versatile', category: 'text' },
    { id: 'gpt-4o-mini', label: 'gpt-4o-mini', category: 'text' },
  ],
  'local-companion': [
    { id: 'tiny', label: 'tiny (39M · Rất nhẹ)', category: 'whisper' },
    { id: 'base', label: 'base (74M · Nhẹ)', category: 'whisper' },
    { id: 'small', label: 'small (244M · Cân bằng)', category: 'whisper' },
    { id: 'medium', label: 'medium (769M · Chính xác)', category: 'whisper' },
    { id: 'large-v3-turbo', label: 'large-v3-turbo (809M · Nhanh + Chuẩn)', category: 'whisper' },
    { id: 'large-v3', label: 'large-v3 (1.55B · GPU khuyến nghị)', category: 'whisper' },
    { id: 'distil-large-v3', label: 'distil-large-v3 (756M · Tiếng Anh)', category: 'whisper' },
  ],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost';
  } catch {
    return false;
  }
}

function dedupeOptions(items: readonly ModelOption[]): ModelOption[] {
  const seen = new Set<string>();
  const out: ModelOption[] = [];
  for (const item of items) {
    if (!item.id || seen.has(item.id)) {
      continue;
    }
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

function scoreGeminiLiveModel(id: string): number {
  const lower = id.toLowerCase();
  if (lower.includes('2.5') && lower.includes('native-audio')) {
    return 0;
  }
  if (lower.includes('native-audio') || lower.includes('2.5')) {
    return 1;
  }
  return 2;
}

function isUnusableGeminiLiveModel(id: string): boolean {
  const lower = id.toLowerCase();
  return (
    lower.includes('transcribe') ||
    lower.includes('robotics') ||
    lower.includes('duplex')
  );
}

function isUnusableGeminiTextModel(id: string): boolean {
  const lower = id.toLowerCase();
  return (
    lower.includes('embedding') ||
    lower.includes('imagen') ||
    lower.includes('veo') ||
    lower.includes('aqa') ||
    lower.includes('tts') ||
    lower.includes('image') ||
    lower.includes('nano-banana') ||
    lower.includes('lyria') ||
    lower.includes('transcribe') ||
    lower.includes('robotics') ||
    lower.includes('computer-use') ||
    lower.includes('deep-research') ||
    lower.includes('antigravity')
  );
}

export function parseGeminiModels(payload: unknown): ModelOption[] {
  if (!isRecord(payload) || !Array.isArray(payload.models)) {
    return [];
  }

  const liveModels: ModelOption[] = [];
  const textModels: ModelOption[] = [];

  for (const rawModel of payload.models) {
    if (!isRecord(rawModel) || typeof rawModel.name !== 'string') {
      continue;
    }
    const id = rawModel.name.replace(/^models\//, '').trim();
    if (!id) {
      continue;
    }
    const label =
      typeof rawModel.displayName === 'string' && rawModel.displayName.trim()
        ? rawModel.displayName.trim()
        : id;
    const methods = Array.isArray(rawModel.supportedGenerationMethods)
      ? rawModel.supportedGenerationMethods.filter((m): m is string => typeof m === 'string')
      : [];

    const lower = id.toLowerCase();
    const isLive =
      methods.includes('bidiGenerateContent') ||
      lower.includes('live') ||
      lower.includes('native-audio');
    if (isLive) {
      if (!isUnusableGeminiLiveModel(id)) {
        liveModels.push({ id, label, category: 'live-audio' });
      }
      continue;
    }

    if (!isUnusableGeminiTextModel(id) && methods.includes('generateContent')) {
      textModels.push({ id, label, category: 'text' });
    }
  }

  liveModels.sort((a, b) => scoreGeminiLiveModel(a.id) - scoreGeminiLiveModel(b.id));

  return dedupeOptions([...liveModels, ...textModels]);
}

function scoreOpenAiCompatModel(id: string): number {
  const lower = id.toLowerCase();
  if (
    lower.includes('deepseek') &&
    (lower.includes('flash') || lower.includes('chat')) &&
    lower.includes('-sg') &&
    !lower.includes('free') &&
    !lower.includes('vision') &&
    !lower.includes('/')
  ) {
    return 0;
  }
  if (
    lower.includes('deepseek') &&
    (lower.includes('flash') || lower.includes('chat')) &&
    !lower.includes('free') &&
    !lower.includes('vision') &&
    !lower.includes('/')
  ) {
    return 1;
  }
  if (
    lower.includes('deepseek') &&
    (lower.includes('flash') ||
      lower.includes('chat') ||
      lower.includes('v4') ||
      lower.includes('v3')) &&
    !lower.includes('cmdcode/') &&
    !lower.includes('opencode/')
  ) {
    return 2;
  }
  if (
    (lower.includes('gemini') && (lower.includes('flash') || lower.includes('lite'))) ||
    (lower.includes('llama') && (lower.includes('instant') || lower.includes('8b'))) ||
    lower.includes('gpt-4o-mini') ||
    lower.includes('gpt-4.1-mini') ||
    lower.includes('gpt-4.1-nano') ||
    (lower.includes('qwen') &&
      (lower.includes('flash') ||
        lower.includes('turbo') ||
        lower.includes('7b') ||
        lower.includes('14b')))
  ) {
    return 3;
  }
  if (
    lower.includes('deepseek') ||
    lower.includes('gemini') ||
    lower.includes('gpt-4') ||
    lower.includes('claude') ||
    lower.includes('llama') ||
    lower.includes('qwen') ||
    lower.includes('mistral')
  ) {
    return 4;
  }
  return 5;
}

export function rankOpenAiCompatibleIds(ids: readonly string[]): string[] {
  return [...ids].sort((a, b) => scoreOpenAiCompatModel(a) - scoreOpenAiCompatModel(b));
}

function parseOpenAiListIds(payload: unknown): string[] {
  if (!isRecord(payload) || !Array.isArray(payload.data)) {
    return [];
  }
  const ids: string[] = [];
  for (const entry of payload.data) {
    if (isRecord(entry) && typeof entry.id === 'string' && entry.id.trim()) {
      ids.push(entry.id.trim());
    }
  }
  return ids;
}

function classifyGroqModels(ids: readonly string[]): ModelOption[] {
  const whisper: ModelOption[] = [];
  const text: ModelOption[] = [];
  for (const id of ids) {
    const lower = id.toLowerCase();
    if (lower.includes('whisper')) {
      whisper.push({ id, label: id, category: 'whisper' });
    } else if (!lower.includes('tts') && !lower.includes('guard')) {
      text.push({ id, label: id, category: 'text' });
    }
  }
  return dedupeOptions([...whisper, ...text]);
}

function classifyOpenAiModels(ids: readonly string[]): ModelOption[] {
  const whisper: ModelOption[] = [];
  const text: ModelOption[] = [];
  for (const id of ids) {
    const lower = id.toLowerCase();
    if (lower.includes('whisper') || lower.includes('transcribe')) {
      whisper.push({ id, label: id, category: 'whisper' });
    } else if (
      (lower.startsWith('gpt-') || lower.startsWith('o1') || lower.startsWith('o3') || lower.startsWith('o4')) &&
      !lower.includes('audio') &&
      !lower.includes('realtime') &&
      !lower.includes('tts') &&
      !lower.includes('image')
    ) {
      text.push({ id, label: id, category: 'text' });
    }
  }
  return dedupeOptions([...whisper, ...text]);
}

function parseOllamaTags(payload: unknown): ModelOption[] {
  if (!isRecord(payload) || !Array.isArray(payload.models)) {
    return [];
  }
  const out: ModelOption[] = [];
  for (const entry of payload.models) {
    if (isRecord(entry) && typeof entry.name === 'string' && entry.name.trim()) {
      const id = entry.name.trim();
      out.push({ id, label: id, category: 'text' });
    }
  }
  return dedupeOptions(out);
}

export async function fetchProviderModels(
  vendor: ModelVendor,
  settings: SubPulseSettings,
  deps: { readonly fetchImpl?: FetchLike } = {},
): Promise<FetchModelsResult> {
  const fetchFn: FetchLike = deps.fetchImpl ?? ((i, init) => fetch(i, init));
  const now = Date.now();

  if (vendor === 'local-companion') {
    return {
      ok: true,
      vendor,
      models: DEFAULT_MODEL_PRESETS['local-companion'],
      fetchedAtMs: now,
    };
  }

  try {
    if (vendor === 'gemini') {
      const key = settings.keys.geminiApiKey.trim();
      if (!key) {
        return {
          ok: false,
          vendor,
          models: [],
          error: 'Chưa nhập Gemini API Key',
          fetchedAtMs: now,
        };
      }
      const res = await fetchFn(
        `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(key)}&pageSize=200`,
        { method: 'GET' },
      );
      if (!res.ok) {
        return {
          ok: false,
          vendor,
          models: [],
          error: `Gemini API trả về HTTP ${res.status}`,
          fetchedAtMs: now,
        };
      }
      const models = parseGeminiModels(await res.json());
      return { ok: true, vendor, models, fetchedAtMs: now };
    }

    if (vendor === 'groq') {
      const key = settings.keys.groqApiKey.trim();
      if (!key) {
        return {
          ok: false,
          vendor,
          models: [],
          error: 'Chưa nhập Groq API Key',
          fetchedAtMs: now,
        };
      }
      const res = await fetchFn('https://api.groq.com/openai/v1/models', {
        method: 'GET',
        headers: { Authorization: `Bearer ${key}` },
      });
      if (!res.ok) {
        return {
          ok: false,
          vendor,
          models: [],
          error: `Groq API trả về HTTP ${res.status}`,
          fetchedAtMs: now,
        };
      }
      const models = classifyGroqModels(parseOpenAiListIds(await res.json()));
      return { ok: true, vendor, models, fetchedAtMs: now };
    }

    if (vendor === 'openai') {
      const key = settings.keys.openaiApiKey.trim();
      if (!key) {
        return {
          ok: false,
          vendor,
          models: [],
          error: 'Chưa nhập OpenAI API Key',
          fetchedAtMs: now,
        };
      }
      const res = await fetchFn('https://api.openai.com/v1/models', {
        method: 'GET',
        headers: { Authorization: `Bearer ${key}` },
      });
      if (!res.ok) {
        return {
          ok: false,
          vendor,
          models: [],
          error: `OpenAI API trả về HTTP ${res.status}`,
          fetchedAtMs: now,
        };
      }
      const models = classifyOpenAiModels(parseOpenAiListIds(await res.json()));
      return { ok: true, vendor, models, fetchedAtMs: now };
    }

    const baseUrl = settings.keys.openaiCompatibleBaseUrl.trim().replace(/\/+$/, '');
    if (!baseUrl) {
      return {
        ok: false,
        vendor,
        models: [],
        error: 'Chưa nhập Base URL OpenAI-Compatible',
        fetchedAtMs: now,
      };
    }
    const isGroqEndpoint = (() => {
      try {
        const host = new URL(baseUrl).hostname.toLowerCase();
        return host === 'api.groq.com' || host.endsWith('.groq.com');
      } catch {
        return false;
      }
    })();
    const compatKey =
      settings.keys.openaiCompatibleApiKey.trim() ||
      (isGroqEndpoint ? settings.keys.groqApiKey.trim() : '');
    if (!compatKey && !isLoopbackUrl(baseUrl)) {
      return {
        ok: false,
        vendor,
        models: [],
        error: 'Cần API Key cho endpoint từ xa (endpoint localhost/127.0.0.1 không bắt buộc)',
        fetchedAtMs: now,
      };
    }

    const headers: Record<string, string> = {};
    if (compatKey) {
      headers.Authorization = `Bearer ${compatKey}`;
    }
    const res = await fetchFn(`${baseUrl}/models`, { method: 'GET', headers });
    if (res.ok) {
      const ids = rankOpenAiCompatibleIds(parseOpenAiListIds(await res.json()));
      const models = dedupeOptions(
        ids.map((id) => ({ id, label: id, category: 'text' })),
      );
      return { ok: true, vendor, models, fetchedAtMs: now };
    }

    if (res.status === 404 && isLoopbackUrl(baseUrl)) {
      const parsedBase = new URL(baseUrl);
      const tagsRes = await fetchFn(`${parsedBase.origin}/api/tags`, { method: 'GET' });
      if (tagsRes.ok) {
        const ollamaModels = parseOllamaTags(await tagsRes.json());
        return { ok: true, vendor, models: ollamaModels, fetchedAtMs: now };
      }
    }

    return {
      ok: false,
      vendor,
      models: [],
      error: `Endpoint trả về HTTP ${res.status}`,
      fetchedAtMs: now,
    };
  } catch (err: unknown) {
    return {
      ok: false,
      vendor,
      models: [],
      error: err instanceof Error ? err.message : 'Không thể tải danh sách model',
      fetchedAtMs: now,
    };
  }
}

function isValidCachedModelOption(item: unknown): item is ModelOption {
  if (!isRecord(item)) {
    return false;
  }
  if (typeof item.id !== 'string' || typeof item.label !== 'string') {
    return false;
  }
  return (
    item.category === 'live-audio' ||
    item.category === 'whisper' ||
    item.category === 'text'
  );
}

function isUsableCachedGeminiModel(option: ModelOption): boolean {
  if (option.category === 'live-audio') {
    return !isUnusableGeminiLiveModel(option.id);
  }
  if (option.category === 'text') {
    return !isUnusableGeminiTextModel(option.id);
  }
  return true;
}

export async function loadModelCache(): Promise<ModelCacheMap> {
  try {
    const stored = await chrome.storage.local.get(MODEL_CACHE_STORAGE_KEY);
    const raw = stored[MODEL_CACHE_STORAGE_KEY];
    if (!isRecord(raw)) {
      return {};
    }
    const out: ModelCacheMap = {};
    const vendors: readonly ModelVendor[] = [
      'gemini',
      'groq',
      'openai',
      'openai-compatible',
      'local-companion',
    ];
    for (const vendor of vendors) {
      const list = raw[vendor];
      if (!Array.isArray(list)) {
        continue;
      }
      const parsed: ModelOption[] = [];
      for (const item of list) {
        if (!isValidCachedModelOption(item)) {
          continue;
        }
        if (vendor === 'gemini' && !isUsableCachedGeminiModel(item)) {
          continue;
        }
        parsed.push({
          id: item.id,
          label: item.label,
          category: item.category,
        });
      }
      if (parsed.length > 0) {
        out[vendor] = parsed;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export async function saveModelCache(
  vendor: ModelVendor,
  models: readonly ModelOption[],
): Promise<ModelCacheMap> {
  const current = await loadModelCache();
  const next: ModelCacheMap = { ...current, [vendor]: models };
  await chrome.storage.local.set({ [MODEL_CACHE_STORAGE_KEY]: next });
  return next;
}
