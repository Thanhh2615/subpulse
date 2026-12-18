export interface HudDisplayWindow {
  readonly stableText: string;
  readonly unstableText: string;
}

function clampFontSize(fontSizePx: number): number {
  if (!Number.isFinite(fontSizePx)) {
    return 22;
  }
  return Math.min(42, Math.max(14, fontSizePx));
}

function normalizeInlineText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function sliceReadableTail(text: string, maxChars: number): string {
  const normalized = normalizeInlineText(text);
  if (!normalized) {
    return '';
  }
  const limit = Math.max(1, Math.floor(maxChars));
  const chars = Array.from(normalized);
  if (chars.length <= limit) {
    return normalized;
  }
  if (limit === 1) {
    return '…';
  }

  const budget = limit - 1;
  const startIdx = chars.length - budget;
  const tail = chars.slice(startIdx).join('');
  const prevChar = chars[startIdx - 1] ?? ' ';
  const firstChar = chars[startIdx] ?? ' ';
  const slicedMidWord = !/\s/.test(prevChar) && !/\s/.test(firstChar);

  if (slicedMidWord && /\s/.test(tail)) {
    const firstSpace = tail.indexOf(' ');
    if (firstSpace > 0 && firstSpace <= Math.floor(tail.length * 0.4)) {
      return `…${tail.slice(firstSpace + 1).trimStart()}`;
    }
  }

  return `…${tail.trimStart()}`;
}

export function computeHudMaxChars(
  fontSizePx: number,
  role: 'translated' | 'original',
): number {
  const font = clampFontSize(fontSizePx);
  if (role === 'original') {
    return Math.min(140, Math.max(56, Math.round(115 * (22 / font))));
  }
  return Math.min(160, Math.max(64, Math.round(130 * (22 / font))));
}

export function formatHudOriginalWindow(
  originalText: string,
  maxChars: number,
): string {
  return sliceReadableTail(originalText, maxChars);
}

export function formatHudDisplayWindow(
  stableText: string,
  unstableText: string,
  maxChars: number,
): HudDisplayWindow {
  const cleanStable = normalizeInlineText(stableText);
  const cleanUnstable = normalizeInlineText(unstableText);
  const limit = Math.max(4, Math.floor(maxChars));

  if (!cleanStable) {
    return {
      stableText: '',
      unstableText: sliceReadableTail(cleanUnstable, limit),
    };
  }
  if (!cleanUnstable) {
    return {
      stableText: sliceReadableTail(cleanStable, limit),
      unstableText: '',
    };
  }

  const stableLen = Array.from(cleanStable).length;
  const unstableLen = Array.from(cleanUnstable).length;
  if (stableLen + 1 + unstableLen <= limit) {
    return {
      stableText: cleanStable,
      unstableText: cleanUnstable,
    };
  }

  if (unstableLen > limit - 5) {
    return {
      stableText: '',
      unstableText: sliceReadableTail(cleanUnstable, limit),
    };
  }

  const stableBudget = limit - 1 - unstableLen;
  return {
    stableText: sliceReadableTail(cleanStable, stableBudget),
    unstableText: cleanUnstable,
  };
}
