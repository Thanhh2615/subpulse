import type { SubtitleCue } from '../shared/types';

export type SubtitleFormat = 'vtt' | 'srt' | 'json3' | 'ttml';

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

function decodeEntities(text: string): string {
  return text.replace(
    /&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g,
    (match, entity: string) => {
      if (entity.startsWith('#x') || entity.startsWith('#X')) {
        const code = Number.parseInt(entity.slice(2), 16);
        return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : match;
      }
      if (entity.startsWith('#')) {
        const code = Number.parseInt(entity.slice(1), 10);
        return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : match;
      }
      return NAMED_ENTITIES[entity.toLowerCase()] ?? match;
    },
  );
}

const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF]/g;
const NON_SPEECH_BRACKET_RE =
  /\[\s*(?:music|applause|laughter|cheering|groaning|sighs|âm nhạc|vỗ tay|tiếng cười)\s*\]/gi;
const NON_SPEECH_PAREN_RE = /\(\s*(?:music|applause|laughter)\s*\)/gi;
const MUSIC_NOTES_RE = /[♪♫]+/g;

function cleanCueText(raw: string): string {
  const withSpaces = raw.replace(/<br\s*\/?>/gi, ' ').replace(/\r?\n+/g, ' ');
  const noTags = withSpaces.replace(/<\/?[^>]+>/g, '');
  const decoded = decodeEntities(noTags)
    .replace(ZERO_WIDTH_RE, '')
    .replace(NON_SPEECH_BRACKET_RE, ' ')
    .replace(NON_SPEECH_PAREN_RE, ' ')
    .replace(MUSIC_NOTES_RE, ' ');
  return decoded.replace(/\s+/g, ' ').trim();
}

function parseTimestampSec(token: string): number | null {
  const trimmed = token.trim();
  if (!trimmed) {
    return null;
  }

  if (trimmed.endsWith('ms')) {
    const ms = Number.parseFloat(trimmed.slice(0, -2));
    return Number.isFinite(ms) ? Math.round(ms) / 1000 : null;
  }

  if (trimmed.endsWith('s')) {
    const sec = Number.parseFloat(trimmed.slice(0, -1));
    return Number.isFinite(sec) ? Math.round(sec * 1000) / 1000 : null;
  }

  const parts = trimmed.replace(',', '.').split(':');
  if (parts.length === 2) {
    const min = Number.parseFloat(parts[0] ?? '');
    const sec = Number.parseFloat(parts[1] ?? '');
    if (Number.isFinite(min) && Number.isFinite(sec)) {
      return Math.round((min * 60 + sec) * 1000) / 1000;
    }
    return null;
  }

  if (parts.length === 3) {
    const hr = Number.parseFloat(parts[0] ?? '');
    const min = Number.parseFloat(parts[1] ?? '');
    const sec = Number.parseFloat(parts[2] ?? '');
    if (Number.isFinite(hr) && Number.isFinite(min) && Number.isFinite(sec)) {
      return Math.round((hr * 3600 + min * 60 + sec) * 1000) / 1000;
    }
  }

  return null;
}

function parseCueBlockFormat(raw: string): SubtitleCue[] {
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const blocks = normalized.split(/\n{2,}/);
  const cues: SubtitleCue[] = [];

  for (const block of blocks) {
    const lines = block
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (lines.length === 0) {
      continue;
    }

    const first = lines[0] ?? '';
    if (
      first.startsWith('WEBVTT') ||
      first.startsWith('NOTE') ||
      first.startsWith('STYLE') ||
      first.startsWith('REGION')
    ) {
      continue;
    }

    const timingIndex = lines.findIndex((line) => line.includes('-->'));
    if (timingIndex === -1) {
      continue;
    }

    const timingLine = lines[timingIndex] ?? '';
    const arrowParts = timingLine.split('-->');
    if (arrowParts.length < 2) {
      continue;
    }

    const startToken = arrowParts[0]?.trim() ?? '';
    const endAndSettings = (arrowParts[1] ?? '').trim().split(/\s+/);
    const endToken = endAndSettings[0] ?? '';

    const startSec = parseTimestampSec(startToken);
    const endSec = parseTimestampSec(endToken);
    if (startSec === null || endSec === null || endSec <= startSec) {
      continue;
    }

    const bodyLines = lines.slice(timingIndex + 1);
    const text = cleanCueText(bodyLines.join(' '));
    if (!text) {
      continue;
    }

    cues.push({ startSec, endSec, text });
  }

  return cues;
}

interface ParsedJson3Event {
  readonly startMs: number;
  readonly explicitDurationMs: number | null;
  readonly text: string;
}

function parseJson3(raw: string): SubtitleCue[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('events' in parsed) ||
    !Array.isArray(parsed.events)
  ) {
    return [];
  }

  const parsedEvents: ParsedJson3Event[] = [];
  for (const ev of parsed.events) {
    if (typeof ev !== 'object' || ev === null || !Array.isArray(ev.segs)) {
      continue;
    }
    const startMs =
      typeof ev.tStartMs === 'number' && Number.isFinite(ev.tStartMs)
        ? ev.tStartMs
        : null;
    if (startMs === null) {
      continue;
    }
    const rawText = ev.segs
      .map((seg: unknown) =>
        typeof seg === 'object' && seg !== null && 'utf8' in seg && typeof seg.utf8 === 'string'
          ? seg.utf8
          : '',
      )
      .join('');
    const text = cleanCueText(rawText);
    if (!text) {
      continue;
    }
    const explicitDurationMs =
      typeof ev.dDurationMs === 'number' &&
      Number.isFinite(ev.dDurationMs) &&
      ev.dDurationMs > 0
        ? ev.dDurationMs
        : null;
    parsedEvents.push({ startMs, explicitDurationMs, text });
  }

  const cues: SubtitleCue[] = [];
  for (let i = 0; i < parsedEvents.length; i += 1) {
    const ev = parsedEvents[i];
    if (!ev) {
      continue;
    }
    let durationMs = ev.explicitDurationMs;
    if (durationMs === null) {
      let nextValidStartMs: number | null = null;
      for (let j = i + 1; j < parsedEvents.length; j += 1) {
        const candidate = parsedEvents[j];
        if (candidate && candidate.startMs > ev.startMs) {
          nextValidStartMs = candidate.startMs;
          break;
        }
      }
      durationMs =
        nextValidStartMs !== null
          ? Math.min(4000, nextValidStartMs - ev.startMs)
          : 4000;
    }
    const startSec = Math.round(ev.startMs) / 1000;
    const endSec = Math.round(ev.startMs + durationMs) / 1000;
    cues.push({ startSec, endSec, text: ev.text });
  }

  return cues;
}

function extractAttr(attrs: string, name: string): string | null {
  const match = attrs.match(
    new RegExp(`(?:^|\\s)${name}\\s*=\\s*["']([^"']+)["']`, 'i'),
  );
  return match?.[1] ?? null;
}

function parseFiniteFloat(raw: string | null): number | null {
  if (!raw) {
    return null;
  }
  const num = Number.parseFloat(raw.trim());
  return Number.isFinite(num) ? num : null;
}

function parseXmlTimedText(raw: string): SubtitleCue[] {
  const cues: SubtitleCue[] = [];
  const pTagRegex = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
  let match: RegExpExecArray | null = pTagRegex.exec(raw);

  while (match !== null) {
    const attrs = match[1] ?? '';
    const inner = match[2] ?? '';
    const beginStr = extractAttr(attrs, 'begin');
    const endStr = extractAttr(attrs, 'end');
    const durStr = extractAttr(attrs, 'dur');

    let startSec = beginStr ? parseTimestampSec(beginStr) : null;
    let endSec = endStr ? parseTimestampSec(endStr) : null;
    if (startSec !== null && endSec === null && durStr) {
      const durSec = parseTimestampSec(durStr);
      if (durSec !== null && durSec > 0) {
        endSec = Math.round((startSec + durSec) * 1000) / 1000;
      }
    }

    // YouTube srv3: <p t="1240" d="3500"><s>word </s>...</p> (milliseconds)
    if (startSec === null) {
      const tMs = parseFiniteFloat(extractAttr(attrs, 't'));
      if (tMs !== null && tMs >= 0) {
        const dMs = parseFiniteFloat(extractAttr(attrs, 'd'));
        const resolvedDurMs = dMs !== null && dMs > 0 ? dMs : 4000;
        startSec = Math.round(tMs) / 1000;
        endSec = Math.round(tMs + resolvedDurMs) / 1000;
      }
    }

    if (startSec !== null && endSec !== null && endSec > startSec) {
      const text = cleanCueText(inner);
      if (text) {
        cues.push({ startSec, endSec, text });
      }
    }
    match = pTagRegex.exec(raw);
  }

  // YouTube srv1: <transcript><text start="1.5" dur="2.5">...</text></transcript>
  if (cues.length === 0) {
    const textTagRegex = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;
    let textMatch: RegExpExecArray | null = textTagRegex.exec(raw);
    while (textMatch !== null) {
      const attrs = textMatch[1] ?? '';
      const inner = textMatch[2] ?? '';
      const startSecRaw = parseFiniteFloat(extractAttr(attrs, 'start'));
      if (startSecRaw !== null && startSecRaw >= 0) {
        const durSecRaw = parseFiniteFloat(extractAttr(attrs, 'dur'));
        const durSec = durSecRaw !== null && durSecRaw > 0 ? durSecRaw : 4;
        const text = cleanCueText(inner);
        if (text) {
          cues.push({
            startSec: Math.round(startSecRaw * 1000) / 1000,
            endSec: Math.round((startSecRaw + durSec) * 1000) / 1000,
            text,
          });
        }
      }
      textMatch = textTagRegex.exec(raw);
    }
  }

  return cues;
}

const SRT_ARROW_TIMESTAMP_RE = /(?:\d{1,2}:)?\d{2}:\d{2}[,.]\d{3}\s*-->/;
const MAX_HLS_SEGMENTS = 400;
const NON_SUBTITLE_HLS_SEGMENT_RE =
  /\.(?:ts|m4s|m4a|m4v|mp4|aac|mp3|m3u8|key|cmf[av]|png|jpe?g|webp|html?|js|css)(\b|[?#]|$)/i;
const SUBTITLE_HLS_SEGMENT_RE =
  /\.(?:web)?vtt(\b|[?#]|$)|\.(?:srt|ttml|dfxp)(\b|[?#]|$)|(?:subtitle|captions?|timedtext|[=/]vtt)/i;

export function detectSubtitleFormat(
  raw: string,
): SubtitleFormat | 'm3u8' | null {
  const trimmed = raw.replace(/^\uFEFF/, '').trimStart();
  const head = trimmed.slice(0, 512);
  if (head.startsWith('WEBVTT')) {
    return 'vtt';
  }
  if (head.startsWith('#EXTM3U')) {
    return 'm3u8';
  }
  if (head.startsWith('{') && trimmed.slice(0, 4096).includes('"events"')) {
    return 'json3';
  }
  if (
    head.includes('<tt') ||
    head.includes('<timedtext') ||
    head.includes('<transcript') ||
    head.startsWith('<?xml')
  ) {
    return 'ttml';
  }
  if (SRT_ARROW_TIMESTAMP_RE.test(trimmed.slice(0, 1024))) {
    return 'srt';
  }
  return null;
}

export function parseHlsSubtitlePlaylist(
  raw: string,
  baseUrl: string,
): string[] {
  if (!raw || typeof raw !== 'string' || !baseUrl) {
    return [];
  }
  let parsedBase: URL;
  try {
    parsedBase = new URL(baseUrl);
  } catch {
    return [];
  }

  const seen = new Set<string>();
  const results: string[] = [];
  const lines = raw.split(/\r?\n/);

  for (const line of lines) {
    if (results.length >= MAX_HLS_SEGMENTS) {
      break;
    }
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    let resolved: URL;
    try {
      resolved = new URL(trimmed, parsedBase);
    } catch {
      continue;
    }
    if (resolved.protocol !== 'https:' && resolved.protocol !== 'http:') {
      continue;
    }
    const href = resolved.href;
    if (
      NON_SUBTITLE_HLS_SEGMENT_RE.test(resolved.pathname + resolved.search) ||
      !SUBTITLE_HLS_SEGMENT_RE.test(href)
    ) {
      continue;
    }
    if (seen.has(href)) {
      continue;
    }
    seen.add(href);
    results.push(href);
  }

  return results;
}

export function normalizeAndSortCues(cues: readonly SubtitleCue[]): SubtitleCue[] {
  const sorted = [...cues].sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);
  const deduped: SubtitleCue[] = [];
  for (const cue of sorted) {
    const prev = deduped[deduped.length - 1];
    if (
      prev &&
      prev.startSec === cue.startSec &&
      prev.endSec === cue.endSec &&
      prev.text === cue.text
    ) {
      continue;
    }
    deduped.push(cue);
  }
  for (let i = 0; i < deduped.length - 1; i += 1) {
    const curr = deduped[i];
    const next = deduped[i + 1];
    if (curr && next && curr.endSec > next.startSec && next.startSec > curr.startSec) {
      deduped[i] = { ...curr, endSec: next.startSec };
    }
  }
  return deduped;
}

export function parseSubtitles(
  raw: string,
  formatHint?: SubtitleFormat | 'm3u8',
): SubtitleCue[] {
  if (!raw || typeof raw !== 'string') {
    return [];
  }
  const format = formatHint ?? detectSubtitleFormat(raw);
  if (format === null || format === 'm3u8') {
    return [];
  }
  switch (format) {
    case 'json3':
      return normalizeAndSortCues(parseJson3(raw));
    case 'ttml':
      return normalizeAndSortCues(parseXmlTimedText(raw));
    case 'vtt':
    case 'srt':
      return normalizeAndSortCues(parseCueBlockFormat(raw));
  }
}

export interface AsrMergeOptions {
  readonly maxGapSec?: number;
  readonly maxWords?: number;
  readonly maxCjkChars?: number;
  readonly maxDurationSec?: number;
}

const TERMINAL_PUNCTUATION_RE = /[.!?。！？…]$/;
const SPEAKER_CHANGE_RE = /^(?:[-–—]|>>)\s*/;
const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/g;

export function looksLikeFragmentedAsr(cues: readonly SubtitleCue[]): boolean {
  if (cues.length < 4) {
    return false;
  }
  const durations = cues
    .map((cue) => Math.max(0, cue.endSec - cue.startSec))
    .sort((a, b) => a - b);
  const mid = Math.floor(durations.length / 2);
  const medianDuration =
    durations.length % 2 === 1
      ? (durations[mid] ?? 0)
      : ((durations[mid - 1] ?? 0) + (durations[mid] ?? 0)) / 2;
  if (medianDuration >= 3.5) {
    return false;
  }

  let punctuatedCount = 0;
  for (const cue of cues) {
    if (TERMINAL_PUNCTUATION_RE.test(cue.text.trim())) {
      punctuatedCount += 1;
    }
  }
  return punctuatedCount / cues.length < 0.25;
}

function isPredominantlyCjk(texts: readonly string[]): boolean {
  const compact = texts.join('').replace(/\s+/g, '');
  if (!compact) {
    return false;
  }
  const matches = compact.match(CJK_CHAR_RE);
  const cjkCount = matches ? matches.length : 0;
  return cjkCount / compact.length >= 0.3;
}

function joinCueTexts(texts: readonly string[], cjkMode: boolean): string {
  const trimmed = texts.map((t) => t.trim()).filter((t) => t.length > 0);
  if (cjkMode) {
    return trimmed.join('');
  }
  return trimmed.join(' ').replace(/\s+/g, ' ').trim();
}

export function mergeAsrCueFragments(
  cues: readonly SubtitleCue[],
  options?: AsrMergeOptions,
): SubtitleCue[] {
  if (cues.length === 0) {
    return [];
  }

  const maxGapSec = options?.maxGapSec ?? 1.0;
  const maxWords = options?.maxWords ?? 15;
  const maxCjkChars = options?.maxCjkChars ?? 30;
  const maxDurationSec = options?.maxDurationSec ?? 7.5;

  const firstCue = cues[0];
  if (!firstCue) {
    return [];
  }

  const merged: SubtitleCue[] = [];
  let groupStartCue = firstCue;
  let groupLastCue = firstCue;
  let groupTexts: string[] = [firstCue.text];

  const flushGroup = (): void => {
    const cjkMode = isPredominantlyCjk(groupTexts);
    const text = joinCueTexts(groupTexts, cjkMode);
    if (text) {
      merged.push({
        startSec: groupStartCue.startSec,
        endSec: groupLastCue.endSec,
        text,
      });
    }
  };

  for (let i = 1; i < cues.length; i += 1) {
    const next = cues[i];
    if (!next) {
      continue;
    }

    const currTextTrimmed = groupLastCue.text.trim();
    const nextTextTrimmed = next.text.trim();
    const gapSec = next.startSec - groupLastCue.endSec;
    const spanSec = next.endSec - groupStartCue.startSec;

    let shouldSplit =
      TERMINAL_PUNCTUATION_RE.test(currTextTrimmed) ||
      SPEAKER_CHANGE_RE.test(nextTextTrimmed) ||
      gapSec - maxGapSec > 1e-9 ||
      spanSec - maxDurationSec > 1e-9;

    if (!shouldSplit) {
      const candidateTexts = [...groupTexts, next.text];
      const cjkMode = isPredominantlyCjk(candidateTexts);
      const candidateJoined = joinCueTexts(candidateTexts, cjkMode);
      if (cjkMode) {
        shouldSplit = candidateJoined.length > maxCjkChars;
      } else {
        const wordCount = candidateJoined.split(/\s+/).filter(Boolean).length;
        shouldSplit = wordCount > maxWords;
      }
    }

    if (shouldSplit) {
      flushGroup();
      groupStartCue = next;
      groupLastCue = next;
      groupTexts = [next.text];
    } else {
      groupLastCue = next;
      groupTexts.push(next.text);
    }
  }

  flushGroup();
  return merged;
}
