import { getLruEntry, setLruEntry } from '../core/lru-cache';
import type { FetchLike } from './types';

export const GEMINI_THINKING_MODEL_RE =
  /gemini-(?:(?:2\.5|3)|flash(?:-lite)?-latest)/i;
export const GEMINI_THINKING_CACHE_LIMIT = 32;

const GEMINI_THINKING_STATES = [
  'budget-0',
  'budget-1',
  'level-minimal',
  'level-low',
  'omit-config',
] as const;

export const GEMINI_THINKING_MAX_ATTEMPTS = GEMINI_THINKING_STATES.length;
export const GEMINI_TRANSIENT_RETRY_DELAYS_MS = [300, 800] as const;
const TRANSIENT_RETRY_STATUSES = new Set([502, 503, 504]);

export type GeminiThinkingConfig =
  | { readonly thinkingBudget: number }
  | { readonly thinkingLevel: 'minimal' | 'low' };

export type GeminiThinkingRejectionHint =
  | 'generic'
  | 'requires-level'
  | 'minimal-unsupported';

export type GeminiThinkingRejectionClassification =
  | { readonly kind: 'explicit'; readonly hint: GeminiThinkingRejectionHint }
  | { readonly kind: 'ambiguous' };

type GeminiThinkingState = (typeof GEMINI_THINKING_STATES)[number];

function getThinkingStateRank(state: GeminiThinkingState): number {
  return GEMINI_THINKING_STATES.indexOf(state);
}

const NON_THINKING_ERROR_RE =
  /api.?key|permission|denied|forbidden|developer instruction|not found|no longer available|quota|billing/;
const EXPLICIT_THINKING_FIELD_RE = /thinking\s*(?:config|budget|level)/;
const EXPLICIT_THINKING_ERROR_RE = /thinking/;
const AMBIGUOUS_INVALID_ARGUMENT_RE =
  /invalid argument|bad request|invalid value|unknown name/;

const thinkingFallbackStates = new Map<string, GeminiThinkingState>();
const SEEDED_GEMINI_THINKING_STATES: Readonly<Record<string, GeminiThinkingState>> = {
  'gemini-3.5-flash-lite': 'budget-1',
};

function normalizeGeminiModel(model: string): string {
  return model.trim().replace(/^models\//, '').toLowerCase();
}

function stateForConfig(
  config: GeminiThinkingConfig,
): Exclude<GeminiThinkingState, 'omit-config'> {
  if ('thinkingBudget' in config) {
    return config.thinkingBudget === 0 ? 'budget-0' : 'budget-1';
  }
  return config.thinkingLevel === 'minimal' ? 'level-minimal' : 'level-low';
}

function configForState(
  state: GeminiThinkingState,
): GeminiThinkingConfig | undefined {
  if (state === 'omit-config') {
    return undefined;
  }
  if (state === 'level-minimal') {
    return { thinkingLevel: 'minimal' };
  }
  if (state === 'level-low') {
    return { thinkingLevel: 'low' };
  }
  if (state === 'budget-1') {
    return { thinkingBudget: 1 };
  }
  return { thinkingBudget: 0 };
}

function nextStateAfterRejection(
  rejected: Exclude<GeminiThinkingState, 'omit-config'>,
  hint: GeminiThinkingRejectionHint,
): GeminiThinkingState {
  if (rejected === 'budget-0') {
    return hint === 'requires-level' ? 'level-minimal' : 'budget-1';
  }
  if (rejected === 'budget-1') {
    return 'level-minimal';
  }
  if (rejected === 'level-minimal') {
    return 'level-low';
  }
  return 'omit-config';
}

function storeThinkingState(
  normalized: string,
  next: GeminiThinkingState,
): void {
  const current = thinkingFallbackStates.get(normalized);
  if (
    current &&
    getThinkingStateRank(current) >= getThinkingStateRank(next)
  ) {
    return;
  }
  setLruEntry(
    thinkingFallbackStates,
    normalized,
    next,
    GEMINI_THINKING_CACHE_LIMIT,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function clearGeminiThinkingCache(): void {
  thinkingFallbackStates.clear();
}

export function getGeminiThinkingConfig(
  model: string,
): GeminiThinkingConfig | undefined {
  const normalized = normalizeGeminiModel(model);
  if (!GEMINI_THINKING_MODEL_RE.test(normalized)) {
    return undefined;
  }
  const state =
    getLruEntry(thinkingFallbackStates, normalized) ??
    SEEDED_GEMINI_THINKING_STATES[normalized] ??
    'budget-0';
  return configForState(state);
}

export function markGeminiThinkingRejected(
  model: string,
  rejectedConfig: GeminiThinkingConfig,
  hint: GeminiThinkingRejectionHint = 'generic',
): void {
  const normalized = normalizeGeminiModel(model);
  if (!GEMINI_THINKING_MODEL_RE.test(normalized)) {
    return;
  }
  const next = nextStateAfterRejection(stateForConfig(rejectedConfig), hint);
  storeThinkingState(normalized, next);
}

export function computeNextGeminiThinkingConfig(
  model: string,
  rejectedConfig: GeminiThinkingConfig,
  hint: GeminiThinkingRejectionHint = 'generic',
): GeminiThinkingConfig | undefined {
  const normalized = normalizeGeminiModel(model);
  if (!GEMINI_THINKING_MODEL_RE.test(normalized)) {
    return undefined;
  }
  return configForState(
    nextStateAfterRejection(stateForConfig(rejectedConfig), hint),
  );
}

function getHintFromNormalized(normalized: string): GeminiThinkingRejectionHint {
  if (
    /level\s+minimal\b/.test(normalized) &&
    /not supported|unsupported|not found|not available/.test(normalized)
  ) {
    return 'minimal-unsupported';
  }
  if (
    /thinking level must be specified|use thinking level instead|thinking level is required|thinking level.*not specified/.test(
      normalized,
    )
  ) {
    return 'requires-level';
  }
  return 'generic';
}

export function getGeminiThinkingRejectionHint(
  detail: string,
): GeminiThinkingRejectionHint {
  return getHintFromNormalized(detail.trim().toLowerCase());
}

export function classifyGeminiThinkingRejection(
  detail: string,
): GeminiThinkingRejectionClassification | undefined {
  const normalized = detail.trim().toLowerCase();
  if (!normalized) {
    return { kind: 'ambiguous' };
  }
  if (
    !EXPLICIT_THINKING_FIELD_RE.test(normalized) &&
    NON_THINKING_ERROR_RE.test(normalized)
  ) {
    return undefined;
  }
  if (EXPLICIT_THINKING_ERROR_RE.test(normalized)) {
    return { kind: 'explicit', hint: getHintFromNormalized(normalized) };
  }
  if (AMBIGUOUS_INVALID_ARGUMENT_RE.test(normalized)) {
    return { kind: 'ambiguous' };
  }
  return undefined;
}

function createAbortError(): Error {
  const error = new Error('The operation was aborted.');
  error.name = 'AbortError';
  return error;
}

function waitForRetryDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? createAbortError());
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? createAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function readGeminiErrorDetail(res: Response): Promise<string> {
  try {
    const text = await res.clone().text();
    if (!text) {
      return '';
    }
    try {
      const payload: unknown = JSON.parse(text);
      if (isRecord(payload)) {
        if (isRecord(payload.error) && typeof payload.error.message === 'string') {
          return payload.error.message;
        }
        if (typeof payload.message === 'string') {
          return payload.message;
        }
      }
    } catch {
      // Non-JSON error body; use raw text below
    }
    return text;
  } catch {
    return '';
  }
}

export async function fetchGeminiWithThinkingFallback(params: {
  readonly fetchImpl: FetchLike;
  readonly url: string;
  readonly model: string;
  readonly headers?: Record<string, string>;
  readonly signal?: AbortSignal;
  readonly requestTimeoutMs?: number;
  readonly buildBody: (
    thinkingConfig: GeminiThinkingConfig | undefined,
  ) => Record<string, unknown>;
}): Promise<Response> {
  const {
    fetchImpl,
    url,
    model,
    headers,
    signal,
    requestTimeoutMs,
    buildBody,
  } = params;
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) {
      controller.abort(signal.reason);
    } else {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  let timedOut = false;
  const createTimeoutError = (): Error =>
    new Error(`[SubPulse:Gemini] Request timed out after ${requestTimeoutMs}ms`);
  const timeoutId =
    requestTimeoutMs && requestTimeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, requestTimeoutMs)
      : undefined;
  const sendRequest = (
    thinkingConfig: GeminiThinkingConfig | undefined,
  ): Promise<Response> =>
    fetchImpl(url, {
      method: 'POST',
      headers: headers ?? { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify(buildBody(thinkingConfig)),
    });

  let thinkingConfig = getGeminiThinkingConfig(model);
  let ambiguousProbeUsed = false;
  let attempts = 0;
  let pendingState: {
    readonly normalized: string;
    readonly state: GeminiThinkingState;
  } | null = null;

  try {
    while (true) {
      attempts += 1;
      let res = await sendRequest(thinkingConfig);

      for (
        let retryIndex = 0;
        TRANSIENT_RETRY_STATUSES.has(res.status) &&
        retryIndex < GEMINI_TRANSIENT_RETRY_DELAYS_MS.length;
        retryIndex += 1
      ) {
        void res.body?.cancel?.().catch(() => {});
        await waitForRetryDelay(
          GEMINI_TRANSIENT_RETRY_DELAYS_MS[retryIndex] ?? 0,
          controller.signal,
        );
        res = await sendRequest(thinkingConfig);
      }

      if (timedOut) {
        void res.body?.cancel?.().catch(() => {});
        throw createTimeoutError();
      }

      if (pendingState && res.ok) {
        storeThinkingState(pendingState.normalized, pendingState.state);
        pendingState = null;
      }
      if (
        !thinkingConfig ||
        res.status !== 400 ||
        attempts >= GEMINI_THINKING_MAX_ATTEMPTS
      ) {
        return res;
      }

      const detail = await readGeminiErrorDetail(res);
      const rejection = classifyGeminiThinkingRejection(detail);
      if (!rejection) {
        return res;
      }
      if (rejection.kind === 'ambiguous') {
        if (ambiguousProbeUsed) {
          return res;
        }
        ambiguousProbeUsed = true;
      }

      const normalized = normalizeGeminiModel(model);
      if (!GEMINI_THINKING_MODEL_RE.test(normalized)) {
        return res;
      }
      const hint = rejection.kind === 'explicit' ? rejection.hint : 'generic';
      const nextState = nextStateAfterRejection(
        stateForConfig(thinkingConfig),
        hint,
      );
      if (rejection.kind === 'explicit') {
        storeThinkingState(normalized, nextState);
        pendingState = null;
      } else {
        pendingState = { normalized, state: nextState };
      }

      void res.body?.cancel?.().catch(() => {});
      thinkingConfig = configForState(nextState);
    }
  } catch (error) {
    if (timedOut) {
      throw createTimeoutError();
    }
    throw error;
  } finally {
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
    }
    signal?.removeEventListener('abort', onExternalAbort);
  }
}
