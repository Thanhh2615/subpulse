export interface StabilizedPrefixResult {
  readonly stableText: string;
  readonly unstableText: string;
  readonly newlyStabilizedText: string;
}

export interface PrefixStabilizer {
  pushInterim(text: string): StabilizedPrefixResult;
  commitFinal(text: string): StabilizedPrefixResult;
  reset(): void;
}

const NO_SPACE_SCRIPT_RE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\u0e00-\u0e7f]/;

function tokenizeUtterance(text: string): {
  readonly tokens: string[];
  readonly joiner: string;
} {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) {
    return { tokens: [], joiner: '' };
  }
  if (/\s/.test(normalized) || !NO_SPACE_SCRIPT_RE.test(normalized)) {
    return { tokens: normalized.split(' '), joiner: ' ' };
  }
  // CJK / script without ASCII spaces: split by Unicode code point
  return { tokens: Array.from(normalized), joiner: '' };
}

function joinTokens(tokens: readonly string[], joiner: string): string {
  return tokens.join(joiner).trim();
}

export function createPrefixStabilizer(): PrefixStabilizer {
  let prevTokens: string[] = [];
  let confirmedTokens: string[] = [];
  let currentJoiner = ' ';

  function resetState(): void {
    prevTokens = [];
    confirmedTokens = [];
    currentJoiner = ' ';
  }

  return {
    pushInterim(text: string): StabilizedPrefixResult {
      const { tokens, joiner } = tokenizeUtterance(text);
      if (tokens.length === 0) {
        return {
          stableText: joinTokens(confirmedTokens, currentJoiner),
          unstableText: '',
          newlyStabilizedText: '',
        };
      }
      if (confirmedTokens.length > 0 && joiner !== currentJoiner) {
        const prevConfirmedStr = joinTokens(confirmedTokens, currentJoiner);
        confirmedTokens =
          joiner === ' '
            ? prevConfirmedStr.split(' ').filter(Boolean)
            : Array.from(prevConfirmedStr);
        prevTokens =
          joiner === ' '
            ? joinTokens(prevTokens, currentJoiner).split(' ').filter(Boolean)
            : Array.from(joinTokens(prevTokens, currentJoiner));
      }
      currentJoiner = joiner;

      let lcp = 0;
      const minLen = Math.min(prevTokens.length, tokens.length);
      while (lcp < minLen && prevTokens[lcp] === tokens[lcp]) {
        lcp += 1;
      }

      let newlyStabilizedTokens: string[] = [];
      if (lcp > confirmedTokens.length) {
        const prefixMatchesConfirmed = confirmedTokens.every(
          (tok, idx) => tokens[idx] === tok,
        );
        if (prefixMatchesConfirmed || confirmedTokens.length === 0) {
          newlyStabilizedTokens = tokens.slice(confirmedTokens.length, lcp);
          confirmedTokens = tokens.slice(0, lcp);
        }
      }

      prevTokens = tokens;

      const unstableStart = Math.min(confirmedTokens.length, tokens.length);
      return {
        stableText: joinTokens(confirmedTokens, currentJoiner),
        unstableText: joinTokens(tokens.slice(unstableStart), currentJoiner),
        newlyStabilizedText: joinTokens(newlyStabilizedTokens, currentJoiner),
      };
    },

    commitFinal(text: string): StabilizedPrefixResult {
      const { tokens, joiner } = tokenizeUtterance(text);
      const effectiveJoiner = tokens.length > 0 ? joiner : currentJoiner;
      const unemittedStart = Math.min(confirmedTokens.length, tokens.length);
      const remainingMatchesPrefix = confirmedTokens.every(
        (tok, idx) => tokens[idx] === tok,
      );
      const newlyStabilized = remainingMatchesPrefix
        ? joinTokens(tokens.slice(unemittedStart), effectiveJoiner)
        : joinTokens(tokens, effectiveJoiner);
      const stableText = joinTokens(tokens, effectiveJoiner);

      resetState();
      return {
        stableText,
        unstableText: '',
        newlyStabilizedText: newlyStabilized,
      };
    },

    reset(): void {
      resetState();
    },
  };
}
