const PURE_TIMESTAMP_QUERY_RE =
  /^(?:(?:\d+h)?(?:\d+m)?\d+(?:\.\d+)?s?|\d+h(?:\d+m)?|\d+m)$/i;

/**
 * Normalize a video page URL into a navigation identity key.
 * Strips hash fragments and drops `?t=` when it is a pure playback timestamp
 * (or on `?v=` URLs matching the standard video-ID convention), while keeping
 * opaque non-timestamp `?t=` values intact so distinct videos still reset.
 */
export function normalizeVideoNavigationKey(rawUrl?: string): string {
  if (!rawUrl) {
    return '';
  }
  try {
    const parsed = new URL(rawUrl);
    parsed.hash = '';
    const tVal = parsed.searchParams.get('t');
    if (
      tVal !== null &&
      (parsed.searchParams.has('v') || PURE_TIMESTAMP_QUERY_RE.test(tVal.trim()))
    ) {
      parsed.searchParams.delete('t');
    }
    return parsed.href;
  } catch {
    return rawUrl;
  }
}
