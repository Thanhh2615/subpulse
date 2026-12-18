import {
  buildLiveTextTranslationPrompt,
  buildTextTranslationPrompt,
  extractTranslationContextConfig,
} from '../core/prompt-builder';
import type {
  BilingualContextPair,
  PageContextInfo,
  SubPulseSettings,
  TranslationContextConfig,
} from '../shared/types';
import { rankOpenAiCompatibleIds } from './model-fetcher';
import {
  buildMissingIndices,
  parseIndexedTranslations,
  stripOuterCodeFence,
  type PartialParseResult,
} from './translation-response-parser';
import type { FetchLike } from './types';

export { parseIndexedTranslations, type PartialParseResult };

export interface TranslateOptions {
  readonly sourceLang: string;
  readonly targetLang: string;
  readonly contextLines: readonly string[];
  readonly contextPairs?: readonly BilingualContextPair[];
  readonly translationContext?: TranslationContextConfig;
  readonly signal?: AbortSignal;
}

export interface TextTranslator {
  translateBatch(
    items: readonly string[],
    options: TranslateOptions,
  ): Promise<string[]>;
  translateStream?(
    text: string,
    options: TranslateOptions,
    onPartial?: (partialText: string) => void,
  ): Promise<string>;
}

const SEP_PREFIX = '[[SP_SEP_';
const SEP_SUFFIX = ']]';
const resolvedCompatModels = new Map<string, string>();
const MAX_COMPAT_CACHE = 16;
const noThinkingCompatCache = new Map<string, true>();
const MAX_THINKING_COMPAT_CACHE = 32;
const GEMINI_THINKING_MODEL_RE = /gemini-(?:2\.5|3)/i;
const OPENAI_REASONING_MODEL_RE = /deepseek|qwen|o[134]|gpt-5|reasoning|r1/i;

export class TranslatorHttpError extends Error {
  readonly status: number;
  readonly retryAfterMs?: number;

  constructor(message: string, status: number, retryAfterMs?: number) {
    super(message);
    this.name = 'TranslatorHttpError';
    this.status = status;
    if (retryAfterMs !== undefined) {
      this.retryAfterMs = retryAfterMs;
    }
  }
}

export function parseRetryAfterMs(
  headerValue: string | null,
  nowMs = Date.now(),
): number | undefined {
  if (!headerValue) {
    return undefined;
  }
  const trimmed = headerValue.trim();
  if (!trimmed) {
    return undefined;
  }
  if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) {
      return undefined;
    }
    return Math.min(60_000, Math.max(500, Math.round(seconds * 1000)));
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isFinite(dateMs)) {
    return undefined;
  }
  return Math.min(60_000, Math.max(500, Math.round(dateMs - nowMs)));
}

function getRetryAfterOn429(res: Response): number | undefined {
  if (res.status !== 429) {
    return undefined;
  }
  const rawHeader = res.headers?.get?.('retry-after') ?? null;
  return parseRetryAfterMs(rawHeader);
}

function setLruEntry<V>(
  cache: Map<string, V>,
  key: string,
  value: V,
  maxSize: number,
): void {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= maxSize) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      cache.delete(oldestKey);
    }
  }
  cache.set(key, value);
}

export function clearResolvedCompatModelCache(): void {
  resolvedCompatModels.clear();
}

export function clearThinkingCompatCache(): void {
  noThinkingCompatCache.clear();
}

function isNoThinkingCached(cacheKey: string): boolean {
  if (!noThinkingCompatCache.has(cacheKey)) {
    return false;
  }
  noThinkingCompatCache.delete(cacheKey);
  noThinkingCompatCache.set(cacheKey, true);
  return true;
}

function cacheResolvedCompatModel(cacheKey: string, modelId: string): void {
  setLruEntry(resolvedCompatModels, cacheKey, modelId, MAX_COMPAT_CACHE);
}

async function extractHttpErrorDetail(res: Response): Promise<string> {
  try {
    const payload: unknown = await res.json();
    if (isRecord(payload) && isRecord(payload.error) && typeof payload.error.message === 'string') {
      return payload.error.message.trim().slice(0, 140);
    }
    if (isRecord(payload) && typeof payload.message === 'string') {
      return payload.message.trim().slice(0, 140);
    }
  } catch {
    // Ignore non-JSON error bodies
  }
  return '';
}

function defaultFetch(): FetchLike {
  return (input, init) => fetch(input, init);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface SinglePassTranslateResult {
  readonly rawText: string;
  readonly truncated: boolean;
}

export type SinglePassTranslateFn = (
  items: readonly string[],
  options: TranslateOptions,
) => Promise<SinglePassTranslateResult>;

function isLikelyBrokenJsonText(candidate: string): boolean {
  return (
    candidate.startsWith('{') ||
    candidate.startsWith('[') ||
    /\{\s*"(?:translations|items|0)"/.test(candidate)
  );
}

export async function translateBatchWithRecovery(
  items: readonly string[],
  options: TranslateOptions,
  singlePassFn: SinglePassTranslateFn,
  depth = 0,
  providerTag = 'TextTranslator',
): Promise<string[]> {
  if (items.length === 0) {
    return [];
  }

  const { rawText, truncated } = await singlePassFn(items, options);
  const { resolved, missingIndices } = parseIndexedTranslations(rawText, items.length);

  if (missingIndices.length === 0) {
    return items.map((_, i) => resolved.get(i) ?? '');
  }

  if (resolved.size > 0 && missingIndices.length < items.length && depth < 3) {
    const missingItems = missingIndices.map((idx) => items[idx] ?? '');
    const retried = await translateBatchWithRecovery(
      missingItems,
      options,
      singlePassFn,
      depth + 1,
      providerTag,
    );
    for (let i = 0; i < missingIndices.length; i += 1) {
      const targetIdx = missingIndices[i];
      const value = retried[i];
      if (targetIdx !== undefined && typeof value === 'string' && value.length > 0) {
        resolved.set(targetIdx, value);
      }
    }
    if (buildMissingIndices(items.length, resolved).length === 0) {
      return items.map((_, i) => resolved.get(i) ?? '');
    }
  }

  if ((resolved.size === 0 || truncated) && items.length > 1 && depth < 3) {
    const mid = Math.ceil(items.length / 2);
    const left = await translateBatchWithRecovery(
      items.slice(0, mid),
      options,
      singlePassFn,
      depth + 1,
      providerTag,
    );
    const right = await translateBatchWithRecovery(
      items.slice(mid),
      options,
      singlePassFn,
      depth + 1,
      providerTag,
    );
    return [...left, ...right];
  }

  if (items.length === 1) {
    const plainCandidate = stripOuterCodeFence(rawText);
    if (plainCandidate.length > 0 && !isLikelyBrokenJsonText(plainCandidate)) {
      return [plainCandidate];
    }
  }

  throw new Error(`[SubPulse:${providerTag}] Invalid JSON response alignment`);
}

function extractGeminiCandidateText(payload: unknown): string {
  if (!isRecord(payload) || !Array.isArray(payload.candidates)) {
    return '';
  }
  const firstCandidate = payload.candidates[0];
  if (!isRecord(firstCandidate) || !isRecord(firstCandidate.content)) {
    return '';
  }
  const parts = firstCandidate.content.parts;
  if (!Array.isArray(parts)) {
    return '';
  }
  let out = '';
  for (const part of parts) {
    if (isRecord(part) && part.thought !== true && typeof part.text === 'string') {
      out += part.text;
    }
  }
  return out;
}

function extractGeminiFinishReason(payload: unknown): string | undefined {
  if (!isRecord(payload) || !Array.isArray(payload.candidates)) {
    return undefined;
  }
  const firstCandidate = payload.candidates[0];
  if (!isRecord(firstCandidate)) {
    return undefined;
  }
  return typeof firstCandidate.finishReason === 'string'
    ? firstCandidate.finishReason
    : undefined;
}

function extractOpenAiContent(payload: unknown): string {
  if (!isRecord(payload) || !Array.isArray(payload.choices)) {
    return '';
  }
  const firstChoice = payload.choices[0];
  if (!isRecord(firstChoice) || !isRecord(firstChoice.message)) {
    return '';
  }
  return typeof firstChoice.message.content === 'string'
    ? firstChoice.message.content
    : '';
}

function extractOpenAiDeltaContent(payload: unknown): string {
  if (!isRecord(payload) || !Array.isArray(payload.choices)) {
    return '';
  }
  const firstChoice = payload.choices[0];
  if (!isRecord(firstChoice)) {
    return '';
  }
  if (isRecord(firstChoice.delta) && typeof firstChoice.delta.content === 'string') {
    return firstChoice.delta.content;
  }
  if (isRecord(firstChoice.message) && typeof firstChoice.message.content === 'string') {
    return firstChoice.message.content;
  }
  return '';
}

function cleanLiveTranslatedLine(raw: string): string {
  const stripped = stripOuterCodeFence(raw).replace(/\s+/g, ' ').trim();
  if (
    stripped.length >= 2 &&
    ((stripped.startsWith('"') && stripped.endsWith('"')) ||
      (stripped.startsWith("'") && stripped.endsWith("'")))
  ) {
    return stripped.slice(1, -1).trim();
  }
  return stripped;
}

async function consumeSseTranslationStream(
  res: Response,
  extractDelta: (parsed: unknown) => string,
  onPartial?: (partialText: string) => void,
): Promise<string> {
  let accumulated = '';
  let lastEmitted = '';
  let seenSseData = false;
  let reachedDone = false;

  const processLine = (rawLine: string): void => {
    const line = rawLine.trim();
    if (!line || !line.startsWith('data:')) {
      return;
    }
    seenSseData = true;
    const dataStr = line.slice(5).trim();
    if (!dataStr) {
      return;
    }
    if (dataStr === '[DONE]') {
      reachedDone = true;
      return;
    }
    try {
      const parsed: unknown = JSON.parse(dataStr);
      const delta = extractDelta(parsed);
      if (!delta) {
        return;
      }
      accumulated += delta;
      const cleaned = cleanLiveTranslatedLine(accumulated);
      if (cleaned && cleaned !== lastEmitted) {
        lastEmitted = cleaned;
        onPartial?.(cleaned);
      }
    } catch {
      // Ignore malformed/keepalive SSE frames
    }
  };

  if (!res.body || typeof res.body.getReader !== 'function') {
    const raw = await res.text();
    if (raw.includes('data:')) {
      for (const line of raw.split(/\r?\n/)) {
        processLine(line);
      }
      return cleanLiveTranslatedLine(accumulated);
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      const single = cleanLiveTranslatedLine(extractDelta(parsed));
      if (single) {
        onPartial?.(single);
      }
      return single;
    } catch {
      return cleanLiveTranslatedLine(raw);
    }
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let rawFallbackText = '';
  let streamCompleted = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        streamCompleted = true;
        break;
      }
      const chunkText = decoder.decode(value, { stream: true });
      if (!seenSseData && rawFallbackText.length < 32_768) {
        rawFallbackText += chunkText;
      }
      buffer += chunkText;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        processLine(line);
        if (reachedDone) {
          break;
        }
      }
      if (reachedDone) {
        break;
      }
    }
    const tail = decoder.decode();
    if (tail) {
      if (!seenSseData && rawFallbackText.length < 32_768) {
        rawFallbackText += tail;
      }
      buffer += tail;
    }
    if (!reachedDone && buffer.trim()) {
      for (const line of buffer.split(/\r?\n/)) {
        processLine(line);
      }
    }
  } finally {
    if (!streamCompleted) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }

  if (!seenSseData && !accumulated && rawFallbackText.trim().startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(rawFallbackText.trim());
      const single = cleanLiveTranslatedLine(extractDelta(parsed));
      if (single) {
        onPartial?.(single);
      }
      return single;
    } catch {
      // Fall through to cleaned accumulated
    }
  }

  return cleanLiveTranslatedLine(accumulated);
}

function extractOpenAiFinishReason(payload: unknown): string | undefined {
  if (!isRecord(payload) || !Array.isArray(payload.choices)) {
    return undefined;
  }
  const firstChoice = payload.choices[0];
  if (!isRecord(firstChoice)) {
    return undefined;
  }
  return typeof firstChoice.finish_reason === 'string'
    ? firstChoice.finish_reason
    : undefined;
}

export function createGoogleFreeTranslator(
  deps: { readonly fetchImpl?: FetchLike } = {},
): TextTranslator {
  const fetchFn = deps.fetchImpl ?? defaultFetch();

  async function translateSingle(
    text: string,
    options: TranslateOptions,
  ): Promise<string> {
    const params = new URLSearchParams({
      client: 'gtx',
      sl: options.sourceLang || 'auto',
      tl: options.targetLang || 'vi',
      dt: 't',
      q: text,
    });
    const res = await fetchFn(
      `https://translate.googleapis.com/translate_a/single?${params.toString()}`,
      { method: 'GET', signal: options.signal },
    );
    if (!res.ok) {
      throw new TranslatorHttpError(
        `[SubPulse:GoogleTranslate] HTTP ${res.status}`,
        res.status,
        getRetryAfterOn429(res),
      );
    }
    const data: unknown = await res.json();
    if (!Array.isArray(data) || !Array.isArray(data[0])) {
      return text;
    }
    return data[0]
      .map((seg) => (Array.isArray(seg) && typeof seg[0] === 'string' ? seg[0] : ''))
      .join('')
      .trim();
  }

  return {
    async translateBatch(
      items: readonly string[],
      options: TranslateOptions,
    ): Promise<string[]> {
      if (items.length === 0) {
        return [];
      }
      if (items.length === 1) {
        return [await translateSingle(items[0] ?? '', options)];
      }

      const joined = items
        .map((line, idx) =>
          idx < items.length - 1 ? `${line}\n${SEP_PREFIX}${idx}${SEP_SUFFIX}\n` : line,
        )
        .join('');
      const translatedAll = await translateSingle(joined, options);

      const results: string[] = [];
      let cursor = 0;
      let aligned = true;

      for (let idx = 0; idx < items.length - 1; idx += 1) {
        const marker = `${SEP_PREFIX}${idx}${SEP_SUFFIX}`;
        const pos = translatedAll.indexOf(marker, cursor);
        if (pos === -1) {
          aligned = false;
          break;
        }
        results.push(translatedAll.slice(cursor, pos).trim());
        cursor = pos + marker.length;
      }

      if (aligned) {
        results.push(translatedAll.slice(cursor).trim());
        if (results.length === items.length) {
          return results;
        }
      }

      return Promise.all(items.map((line) => translateSingle(line, options)));
    },
  };
}

export function createGeminiFlashTranslator(config: {
  readonly apiKey: string;
  readonly model: string;
  readonly translationContext?: TranslationContextConfig;
  readonly fetchImpl?: FetchLike;
}): TextTranslator {
  const fetchFn = config.fetchImpl ?? defaultFetch();

  return {
    async translateBatch(
      items: readonly string[],
      options: TranslateOptions,
    ): Promise<string[]> {
      if (items.length === 0) {
        return [];
      }
      if (!config.apiKey) {
        throw new Error('[SubPulse:GeminiFlash] 401 API key is missing');
      }

      const rawModel = (config.model?.trim() || 'gemini-2.5-flash').replace(/^models\//, '');
      const model = encodeURIComponent(rawModel);
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(config.apiKey)}`;

      const singlePass = async (
        subItems: readonly string[],
        subOptions: TranslateOptions,
      ): Promise<SinglePassTranslateResult> => {
        const built = buildTextTranslationPrompt({
          sourceLang: subOptions.sourceLang,
          targetLang: subOptions.targetLang,
          items: subItems,
          contextLines: subOptions.contextLines,
          contextPairs: subOptions.contextPairs,
          translationContext: subOptions.translationContext ?? config.translationContext,
          responseFormatInstruction:
            'Return strictly valid JSON: {"translations": {"0": "...", "1": "..."}} preserving every input key.',
          useIndexedBatch: true,
        });

        const res = await fetchFn(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: subOptions.signal,
          body: JSON.stringify({
            systemInstruction: {
              parts: [{ text: built.systemPrompt }],
            },
            contents: [{ role: 'user', parts: [{ text: built.userPrompt }] }],
            generationConfig: {
              temperature: 0.2,
              responseMimeType: 'application/json',
              ...(GEMINI_THINKING_MODEL_RE.test(rawModel)
                ? { thinkingConfig: { thinkingBudget: 0 } }
                : {}),
            },
          }),
        });

        if (!res.ok) {
          const detail = await extractHttpErrorDetail(res);
          throw new TranslatorHttpError(
            `[SubPulse:GeminiFlash] HTTP ${res.status}${detail ? `: ${detail}` : ''}`,
            res.status,
            getRetryAfterOn429(res),
          );
        }

        const payload: unknown = await res.json();
        return {
          rawText: extractGeminiCandidateText(payload),
          truncated: extractGeminiFinishReason(payload) === 'MAX_TOKENS',
        };
      };

      return translateBatchWithRecovery(
        items,
        options,
        singlePass,
        0,
        'GeminiFlash',
      );
    },

    async translateStream(
      text: string,
      options: TranslateOptions,
      onPartial?: (partialText: string) => void,
    ): Promise<string> {
      const trimmed = text.trim();
      if (!trimmed) {
        return '';
      }
      if (!config.apiKey) {
        throw new Error('[SubPulse:GeminiFlash] 401 API key is missing');
      }

      const rawModel = (config.model?.trim() || 'gemini-2.5-flash').replace(/^models\//, '');
      const model = encodeURIComponent(rawModel);
      const streamUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse&key=${encodeURIComponent(config.apiKey)}`;
      const built = buildLiveTextTranslationPrompt({
        sourceLang: options.sourceLang,
        targetLang: options.targetLang,
        text: trimmed,
        contextLines: options.contextLines,
        contextPairs: options.contextPairs,
        translationContext: options.translationContext ?? config.translationContext,
      });

      const res = await fetchFn(streamUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: options.signal,
        body: JSON.stringify({
          systemInstruction: {
            parts: [{ text: built.systemPrompt }],
          },
          contents: [{ role: 'user', parts: [{ text: built.userPrompt }] }],
          generationConfig: {
            temperature: 0.1,
            maxOutputTokens: 256,
            ...(GEMINI_THINKING_MODEL_RE.test(rawModel)
              ? { thinkingConfig: { thinkingBudget: 0 } }
              : {}),
          },
        }),
      });

      if (!res.ok) {
        const detail = await extractHttpErrorDetail(res);
        throw new TranslatorHttpError(
          `[SubPulse:GeminiFlash] HTTP ${res.status}${detail ? `: ${detail}` : ''}`,
          res.status,
          getRetryAfterOn429(res),
        );
      }

      return consumeSseTranslationStream(res, extractGeminiCandidateText, onPartial);
    },
  };
}

export function createOpenAICompatibleTranslator(config: {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  readonly translationContext?: TranslationContextConfig;
  readonly fetchImpl?: FetchLike;
}): TextTranslator {
  const fetchFn = config.fetchImpl ?? defaultFetch();

  async function discoverFallbackCompatModels(
    trimmedBase: string,
    authHeader: string | undefined,
    excludedModel: string,
    signal?: AbortSignal,
  ): Promise<string[]> {
    try {
      const headers: Record<string, string> = {};
      if (authHeader) {
        headers.Authorization = authHeader;
      }
      const res = await fetchFn(`${trimmedBase}/models`, {
        method: 'GET',
        headers,
        signal,
      });
      if (!res.ok) {
        return [];
      }
      const payload: unknown = await res.json();
      if (!isRecord(payload) || !Array.isArray(payload.data)) {
        return [];
      }
      const ids: string[] = [];
      for (const entry of payload.data) {
        if (isRecord(entry) && typeof entry.id === 'string' && entry.id.trim()) {
          ids.push(entry.id.trim());
        }
      }
      return rankOpenAiCompatibleIds(ids)
        .filter((id) => id !== excludedModel)
        .slice(0, 3);
    } catch {
      return [];
    }
  }

  return {
    async translateBatch(
      items: readonly string[],
      options: TranslateOptions,
    ): Promise<string[]> {
      if (items.length === 0) {
        return [];
      }
      const trimmedBase = config.baseUrl.replace(/\/+$/, '');
      const url = `${trimmedBase}/chat/completions`;
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (config.apiKey) {
        headers.Authorization = `Bearer ${config.apiKey}`;
      }

      const configuredModel = config.model || 'llama-3.1-8b-instant';
      const cacheKey = `${trimmedBase}|${configuredModel}`;

      const singlePass = async (
        subItems: readonly string[],
        subOptions: TranslateOptions,
      ): Promise<SinglePassTranslateResult> => {
        const built = buildTextTranslationPrompt({
          sourceLang: subOptions.sourceLang,
          targetLang: subOptions.targetLang,
          items: subItems,
          contextLines: subOptions.contextLines,
          contextPairs: subOptions.contextPairs,
          translationContext: subOptions.translationContext ?? config.translationContext,
          responseFormatInstruction:
            'Respond only with JSON {"translations": {"0": "...", "1": "..."}} preserving every input key.',
          useIndexedBatch: true,
        });

        const sendCompletion = async (modelId: string): Promise<Response> => {
          const compatKey = `${trimmedBase}|${modelId}`;
          const shouldSuppressThinking =
            OPENAI_REASONING_MODEL_RE.test(modelId) && !isNoThinkingCached(compatKey);

          const postCompletion = (includeReasoningEffort: boolean): Promise<Response> =>
            fetchFn(url, {
              method: 'POST',
              headers,
              signal: subOptions.signal,
              body: JSON.stringify({
                model: modelId,
                temperature: 0.2,
                response_format: { type: 'json_object' },
                messages: [
                  { role: 'system', content: built.systemPrompt },
                  { role: 'user', content: built.userPrompt },
                ],
                ...(includeReasoningEffort ? { reasoning_effort: 'none' } : {}),
              }),
            });

          const firstRes = await postCompletion(shouldSuppressThinking);
          if (firstRes.status === 400 && shouldSuppressThinking) {
            setLruEntry(noThinkingCompatCache, compatKey, true, MAX_THINKING_COMPAT_CACHE);
            return postCompletion(false);
          }
          return firstRes;
        };

        const activeModel = resolvedCompatModels.get(cacheKey) ?? configuredModel;

        let res = await sendCompletion(activeModel);
        if (res.status === 404 || res.status === 429) {
          resolvedCompatModels.delete(cacheKey);
          let lastStatus = res.status;
          let lastDetail = await extractHttpErrorDetail(res);
          let lastRetryAfterMs = getRetryAfterOn429(res);
          const fallbackModels = await discoverFallbackCompatModels(
            trimmedBase,
            headers.Authorization,
            activeModel,
            subOptions.signal,
          );
          for (const candidate of fallbackModels) {
            const candidateRes = await sendCompletion(candidate);
            if (candidateRes.ok) {
              cacheResolvedCompatModel(cacheKey, candidate);
              res = candidateRes;
              break;
            }
            lastStatus = candidateRes.status;
            lastDetail = await extractHttpErrorDetail(candidateRes);
            lastRetryAfterMs = getRetryAfterOn429(candidateRes);
            if (candidateRes.status === 401 || candidateRes.status === 403) {
              throw new TranslatorHttpError(
                `[SubPulse:OpenAICompat] HTTP ${lastStatus}${lastDetail ? `: ${lastDetail}` : ''}`,
                lastStatus,
              );
            }
          }
          if (!res.ok) {
            throw new TranslatorHttpError(
              `[SubPulse:OpenAICompat] HTTP ${lastStatus}${lastDetail ? `: ${lastDetail}` : ''}`,
              lastStatus,
              lastRetryAfterMs,
            );
          }
        }

        if (!res.ok) {
          const detail = await extractHttpErrorDetail(res);
          throw new TranslatorHttpError(
            `[SubPulse:OpenAICompat] HTTP ${res.status}${detail ? `: ${detail}` : ''}`,
            res.status,
            getRetryAfterOn429(res),
          );
        }

        const payload: unknown = await res.json();
        return {
          rawText: extractOpenAiContent(payload),
          truncated: extractOpenAiFinishReason(payload) === 'length',
        };
      };

      return translateBatchWithRecovery(
        items,
        options,
        singlePass,
        0,
        'OpenAICompat',
      );
    },

    async translateStream(
      text: string,
      options: TranslateOptions,
      onPartial?: (partialText: string) => void,
    ): Promise<string> {
      const trimmed = text.trim();
      if (!trimmed) {
        return '';
      }
      const trimmedBase = config.baseUrl.replace(/\/+$/, '');
      const url = `${trimmedBase}/chat/completions`;
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (config.apiKey) {
        headers.Authorization = `Bearer ${config.apiKey}`;
      }

      const configuredModel = config.model || 'llama-3.1-8b-instant';
      const cacheKey = `${trimmedBase}|${configuredModel}`;
      const built = buildLiveTextTranslationPrompt({
        sourceLang: options.sourceLang,
        targetLang: options.targetLang,
        text: trimmed,
        contextLines: options.contextLines,
        contextPairs: options.contextPairs,
        translationContext: options.translationContext ?? config.translationContext,
      });

      const sendStreamCompletion = async (modelId: string): Promise<Response> => {
        const compatKey = `${trimmedBase}|${modelId}`;
        const shouldSuppressThinking =
          OPENAI_REASONING_MODEL_RE.test(modelId) && !isNoThinkingCached(compatKey);

        const postStream = (includeReasoningEffort: boolean): Promise<Response> =>
          fetchFn(url, {
            method: 'POST',
            headers,
            signal: options.signal,
            body: JSON.stringify({
              model: modelId,
              temperature: 0.1,
              max_tokens: 256,
              stream: true,
              messages: [
                { role: 'system', content: built.systemPrompt },
                { role: 'user', content: built.userPrompt },
              ],
              ...(includeReasoningEffort ? { reasoning_effort: 'none' } : {}),
            }),
          });

        const firstRes = await postStream(shouldSuppressThinking);
        if (firstRes.status === 400 && shouldSuppressThinking) {
          void firstRes.body?.cancel?.().catch(() => {});
          setLruEntry(noThinkingCompatCache, compatKey, true, MAX_THINKING_COMPAT_CACHE);
          return postStream(false);
        }
        return firstRes;
      };

      const activeModel = resolvedCompatModels.get(cacheKey) ?? configuredModel;
      let res = await sendStreamCompletion(activeModel);
      if (res.status === 404 || res.status === 429) {
        resolvedCompatModels.delete(cacheKey);
        let lastStatus = res.status;
        let lastDetail = await extractHttpErrorDetail(res);
        let lastRetryAfterMs = getRetryAfterOn429(res);
        const fallbackModels = await discoverFallbackCompatModels(
          trimmedBase,
          headers.Authorization,
          activeModel,
          options.signal,
        );
        for (const candidate of fallbackModels) {
          const candidateRes = await sendStreamCompletion(candidate);
          if (candidateRes.ok) {
            cacheResolvedCompatModel(cacheKey, candidate);
            res = candidateRes;
            break;
          }
          lastStatus = candidateRes.status;
          lastDetail = await extractHttpErrorDetail(candidateRes);
          lastRetryAfterMs = getRetryAfterOn429(candidateRes);
          if (candidateRes.status === 401 || candidateRes.status === 403) {
            throw new TranslatorHttpError(
              `[SubPulse:OpenAICompat] HTTP ${lastStatus}${lastDetail ? `: ${lastDetail}` : ''}`,
              lastStatus,
            );
          }
        }
        if (!res.ok) {
          throw new TranslatorHttpError(
            `[SubPulse:OpenAICompat] HTTP ${lastStatus}${lastDetail ? `: ${lastDetail}` : ''}`,
            lastStatus,
            lastRetryAfterMs,
          );
        }
      }

      if (!res.ok) {
        const detail = await extractHttpErrorDetail(res);
        throw new TranslatorHttpError(
          `[SubPulse:OpenAICompat] HTTP ${res.status}${detail ? `: ${detail}` : ''}`,
          res.status,
          getRetryAfterOn429(res),
        );
      }

      return consumeSseTranslationStream(res, extractOpenAiDeltaContent, onPartial);
    },
  };
}

function isLoopbackBaseUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
  } catch {
    return false;
  }
}

function isGroqBaseUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host === 'api.groq.com' || host.endsWith('.groq.com');
  } catch {
    return false;
  }
}

export function createTextTranslator(
  settings: SubPulseSettings,
  deps: {
    readonly fetchImpl?: FetchLike;
    readonly pageContext?: PageContextInfo | null;
  } = {},
): TextTranslator {
  const translationContext = extractTranslationContextConfig(
    settings,
    deps.pageContext,
  );
  switch (settings.textTranslator) {
    case 'gemini-flash':
      if (settings.keys.geminiApiKey) {
        return createGeminiFlashTranslator({
          apiKey: settings.keys.geminiApiKey,
          model: settings.geminiFlashModel,
          translationContext,
          fetchImpl: deps.fetchImpl,
        });
      }
      return createGoogleFreeTranslator(deps);
    case 'openai-compatible': {
      const baseUrl = settings.keys.openaiCompatibleBaseUrl.trim();
      const compatKey =
        settings.keys.openaiCompatibleApiKey ||
        (isGroqBaseUrl(baseUrl) ? settings.keys.groqApiKey : '');
      if (baseUrl && (compatKey || isLoopbackBaseUrl(baseUrl))) {
        return createOpenAICompatibleTranslator({
          baseUrl,
          apiKey: compatKey,
          model: settings.keys.openaiCompatibleModel,
          translationContext,
          fetchImpl: deps.fetchImpl,
        });
      }
      return createGoogleFreeTranslator(deps);
    }
    case 'google-free':
      return createGoogleFreeTranslator(deps);
  }
}
