export interface PartialParseResult {
  readonly resolved: Map<number, string>;
  readonly missingIndices: readonly number[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function stripOuterCodeFence(rawText: string): string {
  return rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
}

function parseValidIndex(rawId: unknown, expectedLen: number): number | null {
  if (typeof rawId === 'number') {
    return Number.isInteger(rawId) && rawId >= 0 && rawId < expectedLen
      ? rawId
      : null;
  }
  if (typeof rawId === 'string') {
    const trimmed = rawId.trim();
    if (!/^\d+$/.test(trimmed)) {
      return null;
    }
    const idx = Number(trimmed);
    return Number.isInteger(idx) && idx >= 0 && idx < expectedLen ? idx : null;
  }
  return null;
}

function pickItemText(entry: Record<string, unknown>): string {
  for (const key of ['t', 'text', 'translation'] as const) {
    const value = entry[key];
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
    }
  }
  return '';
}

function populateFromRecord(
  obj: Record<string, unknown>,
  expectedLen: number,
  resolved: Map<number, string>,
): void {
  for (const [rawKey, rawVal] of Object.entries(obj)) {
    const idx = parseValidIndex(rawKey, expectedLen);
    if (idx === null || resolved.has(idx) || typeof rawVal !== 'string') {
      continue;
    }
    const trimmed = rawVal.trim();
    if (trimmed.length > 0) {
      resolved.set(idx, trimmed);
    }
  }
}

function populateFromLegacyArray(
  arr: readonly unknown[],
  expectedLen: number,
  resolved: Map<number, string>,
): void {
  if (!arr.every((v): v is string => typeof v === 'string')) {
    return;
  }
  const cleaned = arr.map((v) => v.trim());
  if (cleaned.length === expectedLen) {
    for (let i = 0; i < expectedLen; i += 1) {
      const val = cleaned[i];
      if (val) {
        resolved.set(i, val);
      }
    }
    return;
  }
  if (expectedLen === 1 && cleaned.length > 0 && cleaned[0]) {
    resolved.set(0, cleaned[0]);
  }
}

function extractFromParsedShape(
  parsed: unknown,
  expectedLen: number,
): Map<number, string> {
  const resolved = new Map<number, string>();
  if (isRecord(parsed)) {
    if ('translations' in parsed) {
      const tr = parsed.translations;
      if (isRecord(tr)) {
        populateFromRecord(tr, expectedLen, resolved);
      } else if (Array.isArray(tr)) {
        populateFromLegacyArray(tr, expectedLen, resolved);
      }
      return resolved;
    }
    if (Array.isArray(parsed.items)) {
      for (const entry of parsed.items) {
        if (!isRecord(entry)) {
          continue;
        }
        const idx = parseValidIndex(entry.id, expectedLen);
        if (idx === null || resolved.has(idx)) {
          continue;
        }
        const val = pickItemText(entry);
        if (val) {
          resolved.set(idx, val);
        }
      }
      return resolved;
    }
    populateFromRecord(parsed, expectedLen, resolved);
    return resolved;
  }
  if (Array.isArray(parsed)) {
    populateFromLegacyArray(parsed, expectedLen, resolved);
  }
  return resolved;
}

function collectBalancedJsonSlices(text: string): string[] {
  const slices: string[] = [];
  for (let start = 0; start < text.length; start += 1) {
    const open = text[start];
    if (open !== '{' && open !== '[') {
      continue;
    }
    const close = open === '{' ? '}' : ']';
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === open) {
        depth += 1;
      } else if (ch === close) {
        depth -= 1;
        if (depth === 0) {
          slices.push(text.slice(start, i + 1));
          break;
        }
      }
    }
  }
  return slices;
}

export function buildMissingIndices(
  expectedLen: number,
  resolved: ReadonlyMap<number, string>,
): number[] {
  const missing: number[] = [];
  for (let i = 0; i < expectedLen; i += 1) {
    if (!resolved.has(i)) {
      missing.push(i);
    }
  }
  return missing;
}

function tryResolveFromCandidates(
  candidates: readonly string[],
  expectedLen: number,
): PartialParseResult | null {
  for (const candidate of candidates) {
    if (!candidate) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(candidate);
      const resolved = extractFromParsedShape(parsed, expectedLen);
      if (resolved.size > 0) {
        return {
          resolved,
          missingIndices: buildMissingIndices(expectedLen, resolved),
        };
      }
    } catch {
      // Try next JSON candidate
    }
  }
  return null;
}

/** Parse structured LLM translation output into aligned index-to-text entries. */
export function parseIndexedTranslations(
  rawText: string,
  expectedLen: number,
): PartialParseResult {
  if (expectedLen <= 0) {
    return { resolved: new Map(), missingIndices: [] };
  }
  const trimmed = rawText.trim();
  if (!trimmed) {
    return {
      resolved: new Map(),
      missingIndices: buildMissingIndices(expectedLen, new Map()),
    };
  }

  const fenceStripped = stripOuterCodeFence(trimmed);
  const fastCandidates: string[] = [fenceStripped];
  for (const match of trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)\s*```/gi)) {
    if (match[1]) {
      fastCandidates.push(match[1].trim());
    }
  }
  const fastResult = tryResolveFromCandidates(fastCandidates, expectedLen);
  if (fastResult) {
    return fastResult;
  }

  const proseResult = tryResolveFromCandidates(
    collectBalancedJsonSlices(fenceStripped),
    expectedLen,
  );
  if (proseResult) {
    return proseResult;
  }

  const empty = new Map<number, string>();
  return {
    resolved: empty,
    missingIndices: buildMissingIndices(expectedLen, empty),
  };
}
