// MAIN world passive subtitle response observer (non-blocking, zero mutation)
(() => {
  const FLAG = '__subpulsePageHookInstalled';
  if (Reflect.get(window, FLAG) === true) {
    return;
  }
  Reflect.set(window, FLAG, true);

  const MAX_BODY_CHARS = 2_000_000;
  const MAX_REPLAY_BUFFER = 12;
  const MAX_HLS_REPLAY_BUFFER = 8;
  const MAX_RESOURCE_SCANS_PER_PAGE = 4;
  const MAX_MSE_INIT_BYTES = 262_144;
  const MAX_MSE_SEGMENT_BYTES = 4_194_304;
  const MAX_MSE_REPLAY_SEGMENTS = 8;
  const NON_SUBTITLE_ASSET_RE =
    /\.(?:m?js|css|wasm|png|jpe?g|webp|gif|svg|woff2?|ico|mp4|m4s|m4a|m4v|ts|webm|mp3|aac|ogg|opus|flac|mkv|avi|mov)(\b|[?#]|$)/i;
  const NON_SUBTITLE_MIME_RE =
    /javascript|ecmascript|text\/css|image\/|font\/|video\/|audio\/|application\/octet-stream/i;
  const NON_HLS_MIME_RE =
    /javascript|ecmascript|text\/css|image\/|font\/|video\/|audio\//i;
  const HLS_URL_RE = /\.m3u8(\b|[?#]|$)/i;
  const HLS_MIME_RE =
    /application\/vnd\.apple\.mpegurl|application\/x-mpegurl/i;
  const URL_SUBTITLE_RE =
    /\.(vtt|srt|ttml|dfxp|m3u8)(\b|[?#]|$)|timedtext|subtitle|captions?|fmt=json3/i;
  const MIME_SUBTITLE_RE =
    /text\/vtt|application\/x-subrip|application\/ttml\+xml|application\/vnd\.youtube\.timedtext|application\/vnd\.apple\.mpegurl|application\/x-mpegurl/i;

  interface CapturedPayload {
    readonly url: string;
    readonly contentType: string;
    readonly body: string;
  }
  interface CapturedHlsManifest {
    readonly url: string;
    readonly isMaster: boolean;
    readonly hasEndList: boolean;
    readonly hasEncryptionKey: boolean;
    readonly isSubtitlePlaylist: boolean;
  }
  const replayBuffer: CapturedPayload[] = [];
  const hlsReplayBuffer: CapturedHlsManifest[] = [];
  const seenResourceUrls = new Set<string>();
  let resourceScansOnPage = 0;
  let inFlightProbeUrl: string | null = null;
  let lastKnownHref = window.location.href;
  let vodAudioTapEnabled = false;
  let vodDrmBlocked = false;

  interface MseAudioBufferState {
    readonly mimeType: string;
    initSegment: Uint8Array | null;
    lastBufferedEndSec: number;
  }
  interface MseBufferedSegment {
    readonly mimeType: string;
    readonly startSec: number;
    readonly endSec: number;
    readonly initSegment: Uint8Array;
    readonly segmentBytes: Uint8Array;
  }
  const mseAudioBuffers = new WeakMap<SourceBuffer, MseAudioBufferState>();
  const mseSegmentReplay: MseBufferedSegment[] = [];

  function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }

  function isAllowedYouTubeHost(hostname: string): boolean {
    const lower = hostname.toLowerCase();
    return (
      lower === 'youtube.com' ||
      lower.endsWith('.youtube.com') ||
      lower === 'googlevideo.com' ||
      lower.endsWith('.googlevideo.com')
    );
  }

  function resolveAbsoluteUrl(rawUrl: string): string {
    if (!rawUrl) {
      return '';
    }
    try {
      return new URL(rawUrl, window.location.href).href;
    } catch {
      return rawUrl;
    }
  }

  function looksLikeSubtitleRequest(url: string, contentType: string): boolean {
    if (NON_SUBTITLE_ASSET_RE.test(url)) {
      return false;
    }
    if (HLS_URL_RE.test(url) && !NON_HLS_MIME_RE.test(contentType)) {
      return true;
    }
    if (NON_SUBTITLE_MIME_RE.test(contentType)) {
      return false;
    }
    return URL_SUBTITLE_RE.test(url) || MIME_SUBTITLE_RE.test(contentType);
  }

  function hasHlsEncryptionTag(body: string): boolean {
    if (/#EXT-X-SESSION-KEY\b/i.test(body)) {
      return true;
    }
    const keyTagRe = /#EXT-X-KEY:([^\r\n]+)/gi;
    let match: RegExpExecArray | null = keyTagRe.exec(body);
    while (match !== null) {
      const attrs = match[1] ?? '';
      const methodMatch = /\bMETHOD=([^,\s]+)/i.exec(attrs);
      const method = (methodMatch?.[1] ?? '').trim().toUpperCase();
      if (!method || method !== 'NONE') {
        return true;
      }
      match = keyTagRe.exec(body);
    }
    return false;
  }

  function classifyHlsPlaylist(url: string, body: string): CapturedHlsManifest {
    const isMaster = /#EXT-X-STREAM-INF\b/i.test(body);
    const hasEndList =
      /#EXT-X-ENDLIST\b/i.test(body) || /#EXT-X-PLAYLIST-TYPE\s*:\s*VOD\b/i.test(body);
    const hasEncryptionKey = hasHlsEncryptionTag(body);

    let isSubtitlePlaylist = false;
    if (!isMaster) {
      const segmentLines = body
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith('#'));
      if (segmentLines.length > 0) {
        let subCount = 0;
        for (const segLine of segmentLines) {
          if (/\.(?:vtt|webvtt|ttml|srt|dfxp)(?:$|[?#])/i.test(segLine)) {
            subCount += 1;
          }
        }
        isSubtitlePlaylist = subCount > 0 && subCount * 2 >= segmentLines.length;
      }
    }

    return {
      url,
      isMaster,
      hasEndList,
      hasEncryptionKey,
      isSubtitlePlaylist,
    };
  }

  function emitHlsManifest(manifest: CapturedHlsManifest): void {
    window.postMessage(
      {
        source: 'subpulse-page-hook',
        type: 'VOD_HLS_MANIFEST',
        manifest,
      },
      '*',
    );
  }

  function recordHlsManifest(url: string, contentType: string, body: string): void {
    const isHls =
      HLS_URL_RE.test(url) ||
      HLS_MIME_RE.test(contentType) ||
      body.trimStart().startsWith('#EXTM3U');
    if (!isHls) {
      return;
    }
    const manifest = classifyHlsPlaylist(url, body);
    const existingIdx = hlsReplayBuffer.findIndex((item) => item.url === manifest.url);
    if (existingIdx >= 0) {
      hlsReplayBuffer[existingIdx] = manifest;
    } else {
      hlsReplayBuffer.push(manifest);
      if (hlsReplayBuffer.length > MAX_HLS_REPLAY_BUFFER) {
        hlsReplayBuffer.shift();
      }
    }
    if (vodAudioTapEnabled) {
      emitHlsManifest(manifest);
    }
  }

  function normalizeNavigationKey(rawHref: string): string {
    try {
      const parsed = new URL(rawHref);
      parsed.hash = '';
      if (parsed.searchParams.has('v')) {
        parsed.searchParams.delete('t');
      }
      return parsed.href;
    } catch {
      return rawHref;
    }
  }

  let lastKnownNavKey = normalizeNavigationKey(lastKnownHref);

  function handlePotentialNavigation(): void {
    const nextHref = window.location.href;
    const nextNavKey = normalizeNavigationKey(nextHref);
    if (nextHref === lastKnownHref || nextNavKey === lastKnownNavKey) {
      lastKnownHref = nextHref;
      return;
    }
    lastKnownHref = nextHref;
    lastKnownNavKey = nextNavKey;
    replayBuffer.length = 0;
    hlsReplayBuffer.length = 0;
    seenResourceUrls.clear();
    resourceScansOnPage = 0;
    inFlightProbeUrl = null;
    vodDrmBlocked = false;
    mseSegmentReplay.length = 0;
    window.postMessage(
      {
        source: 'subpulse-page-hook',
        type: 'VIDEO_NAVIGATION',
        url: nextHref,
      },
      '*',
    );
  }

  function emitPayload(payload: CapturedPayload): void {
    window.postMessage(
      {
        source: 'subpulse-page-hook',
        type: 'SUBTITLE_PAYLOAD',
        url: payload.url,
        contentType: payload.contentType,
        body: payload.body,
      },
      '*',
    );
  }

  function postSubtitlePayload(
    url: string,
    contentType: string,
    body: string,
  ): void {
    seenResourceUrls.add(url);
    if (!body || body.length > MAX_BODY_CHARS) {
      return;
    }
    const entry: CapturedPayload = { url, contentType, body };
    replayBuffer.push(entry);
    if (replayBuffer.length > MAX_REPLAY_BUFFER) {
      replayBuffer.shift();
    }
    emitPayload(entry);
    recordHlsManifest(url, contentType, body);
  }

  function probeYouTubeInitialTracks(): void {
    if (typeof origFetch !== 'function') {
      return;
    }
    const playerResp = Reflect.get(window, 'ytInitialPlayerResponse');
    if (!isRecord(playerResp)) {
      return;
    }
    const videoDetails = playerResp.videoDetails;
    const playerVideoId =
      isRecord(videoDetails) && typeof videoDetails.videoId === 'string'
        ? videoDetails.videoId.trim()
        : '';
    let urlVideoId = '';
    try {
      urlVideoId = new URL(window.location.href).searchParams.get('v')?.trim() ?? '';
    } catch {
      urlVideoId = '';
    }
    if (playerVideoId && urlVideoId && playerVideoId !== urlVideoId) {
      return;
    }
    const captions = playerResp.captions;
    if (!isRecord(captions)) {
      return;
    }
    const renderer = captions.playerCaptionsTracklistRenderer;
    if (!isRecord(renderer) || !Array.isArray(renderer.captionTracks)) {
      return;
    }

    let preferredUrl: string | null = null;
    let asrFallbackUrl: string | null = null;

    for (const track of renderer.captionTracks) {
      if (!isRecord(track) || typeof track.baseUrl !== 'string' || !track.baseUrl) {
        continue;
      }
      let parsed: URL;
      try {
        parsed = new URL(track.baseUrl, window.location.href);
      } catch {
        continue;
      }
      if (
        (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
        !isAllowedYouTubeHost(parsed.hostname) ||
        parsed.searchParams.has('tlang')
      ) {
        continue;
      }
      parsed.searchParams.set('fmt', 'json3');
      const isAsr = track.kind === 'asr';
      if (!isAsr) {
        preferredUrl = parsed.href;
        break;
      }
      if (asrFallbackUrl === null) {
        asrFallbackUrl = parsed.href;
      }
    }

    const targetUrl = preferredUrl ?? asrFallbackUrl;
    if (!targetUrl || inFlightProbeUrl === targetUrl || seenResourceUrls.has(targetUrl)) {
      return;
    }

    const startNavKey = normalizeNavigationKey(window.location.href);
    inFlightProbeUrl = targetUrl;
    void origFetch(targetUrl)
      .then((response) =>
        consumeSubtitleResponseIfSamePage(
          response,
          targetUrl,
          startNavKey,
          'application/json',
          false,
          false,
        ),
      )
      .catch(() => {})
      .finally(() => {
        if (inFlightProbeUrl === targetUrl) {
          inFlightProbeUrl = null;
        }
      });
  }

  async function consumeSubtitleResponseIfSamePage(
    response: Response,
    fallbackUrl: string,
    startNavKey: string,
    defaultContentType: string,
    requireSubtitleMatch: boolean,
    shouldClone = true,
  ): Promise<void> {
    if (!response.ok || normalizeNavigationKey(window.location.href) !== startNavKey) {
      return;
    }
    const contentType = response.headers.get('content-type') ?? defaultContentType;
    const finalUrl = response.url || fallbackUrl;
    if (requireSubtitleMatch && !looksLikeSubtitleRequest(finalUrl, contentType)) {
      return;
    }
    const body = await readResponseTextCapped(response, shouldClone);
    if (body && normalizeNavigationKey(window.location.href) === startNavKey) {
      postSubtitlePayload(finalUrl, contentType, body);
    }
  }

  function hasPageDrmMediaKeys(): boolean {
    const checkRoot = (root: Document | ShadowRoot): boolean => {
      try {
        const mediaEls = root.querySelectorAll('video, audio');
        for (let i = 0; i < mediaEls.length; i += 1) {
          const el = mediaEls[i];
          if (el instanceof HTMLMediaElement && el.mediaKeys !== null) {
            return true;
          }
        }
        const all = root.querySelectorAll('*');
        for (let i = 0; i < all.length; i += 1) {
          const host = all[i];
          if (host?.shadowRoot && checkRoot(host.shadowRoot)) {
            return true;
          }
        }
      } catch {
        // Ignore restricted DOM/ShadowRoot access
      }
      return false;
    };
    return checkRoot(document);
  }

  function containsAsciiMarker(bytes: Uint8Array, marker: string, maxOffset: number): boolean {
    const limit = Math.min(bytes.length, maxOffset) - marker.length;
    for (let i = 0; i <= limit; i += 1) {
      let matched = true;
      for (let j = 0; j < marker.length; j += 1) {
        if (bytes[i + j] !== marker.charCodeAt(j)) {
          matched = false;
          break;
        }
      }
      if (matched) {
        return true;
      }
    }
    return false;
  }

  function hasDrmInitMarker(initBytes: Uint8Array, mimeType: string): boolean {
    const scanLen = Math.min(initBytes.length, MAX_MSE_INIT_BYTES);
    if (mimeType.includes('mp4')) {
      return (
        containsAsciiMarker(initBytes, 'pssh', scanLen) ||
        containsAsciiMarker(initBytes, 'enca', scanLen) ||
        containsAsciiMarker(initBytes, 'encv', scanLen) ||
        containsAsciiMarker(initBytes, 'schm', scanLen)
      );
    }
    if (mimeType.includes('webm')) {
      // Only scan verified WebM EBML init headers (Tracks/ContentEncodings 0x6D 0x80),
      // NEVER compressed Opus media clusters where 0x6D 0x80 occurs randomly.
      for (let i = 0; i + 1 < scanLen; i += 1) {
        if (initBytes[i] === 0x6d && initBytes[i + 1] === 0x80) {
          return true;
        }
      }
    }
    return false;
  }

  function snapshotBufferedRanges(sb: SourceBuffer): Array<readonly [number, number]> {
    const out: Array<readonly [number, number]> = [];
    try {
      const ranges = sb.buffered;
      if (ranges) {
        for (let i = 0; i < ranges.length; i += 1) {
          const start = ranges.start(i);
          const end = ranges.end(i);
          if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
            out.push([start, end]);
          }
        }
      }
    } catch {
      // Ignore InvalidStateError if SourceBuffer was removed
    }
    return out;
  }

  function diffBufferedRanges(
    prev: readonly (readonly [number, number])[],
    next: readonly (readonly [number, number])[],
  ): { readonly startSec: number; readonly endSec: number } | null {
    const eps = 0.1;
    // 1) Range whose end extended forward (normal playback append or seek-ahead)
    for (const [nStart, nEnd] of next) {
      let matchedPrev: readonly [number, number] | null = null;
      for (const p of prev) {
        if (p[0] <= nEnd + eps && p[1] >= nStart - eps) {
          if (!matchedPrev || p[1] > matchedPrev[1]) {
            matchedPrev = p;
          }
        }
      }
      if (!matchedPrev) {
        if (nEnd - nStart > eps) {
          return { startSec: nStart, endSec: nEnd };
        }
        continue;
      }
      if (nEnd > matchedPrev[1] + eps) {
        return { startSec: Math.max(nStart, matchedPrev[1]), endSec: nEnd };
      }
      if (nStart + eps < matchedPrev[0]) {
        return { startSec: nStart, endSec: Math.min(nEnd, matchedPrev[0]) };
      }
    }
    return null;
  }

  function isAudioInitChunk(bytes: Uint8Array, mimeType: string): boolean {
    if (bytes.length < 12) {
      return false;
    }
    if (mimeType.includes('webm')) {
      return (
        bytes[0] === 0x1a &&
        bytes[1] === 0x45 &&
        bytes[2] === 0xdf &&
        bytes[3] === 0xa3
      );
    }
    if (mimeType.includes('mp4')) {
      return (
        containsAsciiMarker(bytes, 'ftyp', 64) ||
        containsAsciiMarker(bytes, 'moov', 2048)
      );
    }
    return false;
  }

  function copyBufferSource(data: BufferSource, maxBytes: number): Uint8Array | null {
    const byteLength = data.byteLength;
    if (byteLength <= 0 || byteLength > maxBytes) {
      return null;
    }
    if (data instanceof ArrayBuffer) {
      return new Uint8Array(data.slice(0));
    }
    const view = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const copy = new Uint8Array(view.byteLength);
    copy.set(view);
    return copy;
  }

  function splitCombinedMseChunk(
    bytes: Uint8Array,
    mimeType: string,
  ): { readonly initBytes: Uint8Array; readonly mediaBytes: Uint8Array | null } | null {
    if (bytes.length < 12) {
      return null;
    }
    if (mimeType.includes('webm')) {
      const isEbml =
        bytes[0] === 0x1a &&
        bytes[1] === 0x45 &&
        bytes[2] === 0xdf &&
        bytes[3] === 0xa3;
      if (!isEbml) {
        return null;
      }
      const searchLimit = Math.min(bytes.length, MAX_MSE_INIT_BYTES) - 4;
      // Locate EBML Tracks element (0x16 0x54 0xAE 0x6B) so SeekHead -> SeekID references
      // pointing to Cluster (0x1F 0x43 0xB6 0x75) before Tracks NEVER split the init header.
      let tracksOffset = -1;
      for (let i = 4; i <= searchLimit; i += 1) {
        if (
          bytes[i] === 0x16 &&
          bytes[i + 1] === 0x54 &&
          bytes[i + 2] === 0xae &&
          bytes[i + 3] === 0x6b
        ) {
          tracksOffset = i;
          break;
        }
      }
      const clusterScanStart = tracksOffset >= 0 ? tracksOffset + 4 : 4;
      for (let i = clusterScanStart; i <= searchLimit; i += 1) {
        if (
          bytes[i] === 0x1f &&
          bytes[i + 1] === 0x43 &&
          bytes[i + 2] === 0xb6 &&
          bytes[i + 3] === 0x75
        ) {
          // Skip SeekID (0x53 0xAB 0x84) referencing Cluster ID even if Tracks was absent
          const isSeekIdRef =
            i >= 3 &&
            bytes[i - 3] === 0x53 &&
            bytes[i - 2] === 0xab &&
            bytes[i - 1] === 0x84;
          if (isSeekIdRef) {
            continue;
          }
          return {
            initBytes: bytes.subarray(0, i),
            mediaBytes: bytes.subarray(i),
          };
        }
      }
      return { initBytes: bytes, mediaBytes: null };
    }
    if (mimeType.includes('mp4')) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      let offset = 0;
      let sawInitBox = false;
      let validBoxWalk = false;
      while (offset + 8 <= bytes.byteLength) {
        let boxSize = view.getUint32(offset);
        const type = String.fromCharCode(
          bytes[offset + 4] ?? 0,
          bytes[offset + 5] ?? 0,
          bytes[offset + 6] ?? 0,
          bytes[offset + 7] ?? 0,
        );
        if (boxSize === 1) {
          if (offset + 16 > bytes.byteLength) {
            break;
          }
          const hi = view.getUint32(offset + 8);
          const lo = view.getUint32(offset + 12);
          boxSize = hi * 0x100000000 + lo;
        } else if (boxSize === 0) {
          boxSize = bytes.byteLength - offset;
        }
        if (boxSize < 8 || offset + boxSize > bytes.byteLength) {
          break;
        }
        validBoxWalk = true;
        if (type === 'moof' || type === 'mdat' || type === 'styp') {
          if (sawInitBox && offset > 0) {
            return {
              initBytes: bytes.subarray(0, offset),
              mediaBytes: bytes.subarray(offset),
            };
          }
          return null;
        }
        if (type === 'ftyp' || type === 'moov') {
          sawInitBox = true;
        }
        offset += boxSize;
      }
      if (validBoxWalk && sawInitBox) {
        return { initBytes: bytes, mediaBytes: null };
      }
      if (isAudioInitChunk(bytes, mimeType)) {
        return { initBytes: bytes, mediaBytes: null };
      }
    }
    return null;
  }

  function emitMseAudioSegment(seg: MseBufferedSegment): void {
    const initCopy = seg.initSegment.slice().buffer;
    const segCopy = seg.segmentBytes.slice().buffer;
    const transfer: Transferable[] =
      initCopy.byteLength > 0 ? [initCopy, segCopy] : [segCopy];
    window.postMessage(
      {
        source: 'subpulse-page-hook',
        type: 'VOD_MSE_AUDIO_SEGMENT',
        mimeType: seg.mimeType,
        startSec: seg.startSec,
        endSec: seg.endSec,
        initBuffer: initCopy,
        segmentBuffer: segCopy,
      },
      '*',
      transfer,
    );
  }

  function markVodDrmBlocked(): void {
    if (vodDrmBlocked) {
      return;
    }
    vodDrmBlocked = true;
    mseSegmentReplay.length = 0;
    window.postMessage(
      {
        source: 'subpulse-page-hook',
        type: 'VOD_LOOKAHEAD_BLOCKED',
        reason: 'DRM',
      },
      '*',
    );
  }

  function installPassiveMseAudioTap(): void {
    if (
      typeof HTMLMediaElement === 'function' &&
      typeof HTMLMediaElement.prototype.setMediaKeys === 'function'
    ) {
      const origSetMediaKeys = HTMLMediaElement.prototype.setMediaKeys;
      HTMLMediaElement.prototype.setMediaKeys = function wrappedSetMediaKeys(
        this: HTMLMediaElement,
        mediaKeys: MediaKeys | null,
      ): Promise<void> {
        if (mediaKeys !== null) {
          markVodDrmBlocked();
        }
        return origSetMediaKeys.call(this, mediaKeys);
      };
    }
    document.addEventListener(
      'encrypted',
      () => {
        markVodDrmBlocked();
      },
      true,
    );

    if (typeof MediaSource !== 'function' || typeof SourceBuffer !== 'function') {
      return;
    }
    const origAddSourceBuffer = MediaSource.prototype.addSourceBuffer;
    const origAppendBuffer = SourceBuffer.prototype.appendBuffer;
    if (typeof origAddSourceBuffer !== 'function' || typeof origAppendBuffer !== 'function') {
      return;
    }

    MediaSource.prototype.addSourceBuffer = function wrappedAddSourceBuffer(
      this: MediaSource,
      type: string,
    ): SourceBuffer {
      const sb = origAddSourceBuffer.call(this, type);
      const lowerMime = typeof type === 'string' ? type.toLowerCase() : '';
      if (lowerMime.startsWith('audio/')) {
        mseAudioBuffers.set(sb, {
          mimeType: lowerMime,
          initSegment: null,
          lastBufferedEndSec: 0,
        });
      }
      return sb;
    };

    SourceBuffer.prototype.appendBuffer = function wrappedAppendBuffer(
      this: SourceBuffer,
      data: BufferSource,
    ): void {
      const state = mseAudioBuffers.get(this);
      let prevRanges: Array<readonly [number, number]> = [];
      let peekBytes: Uint8Array | null = null;
      let shouldWatchUpdateEnd = false;
      let initSnapshot: Uint8Array | null = null;

      if (state && !vodDrmBlocked) {
        // When tap is disabled and we already have the tiny init header, do ZERO work or copies.
        if (!vodAudioTapEnabled && state.initSegment !== null) {
          origAppendBuffer.call(this, data);
          return;
        }
        if (hasPageDrmMediaKeys()) {
          markVodDrmBlocked();
        } else {
          peekBytes = copyBufferSource(data, MAX_MSE_SEGMENT_BYTES);
          if (peekBytes) {
            const split = splitCombinedMseChunk(peekBytes, state.mimeType);
            if (split) {
              if (hasDrmInitMarker(split.initBytes, state.mimeType)) {
                markVodDrmBlocked();
                peekBytes = null;
              } else {
                if (split.initBytes.byteLength <= MAX_MSE_INIT_BYTES) {
                  state.initSegment = split.initBytes.slice();
                }
                if (
                  vodAudioTapEnabled &&
                  state.initSegment &&
                  split.mediaBytes &&
                  split.mediaBytes.byteLength > 0
                ) {
                  prevRanges = snapshotBufferedRanges(this);
                  initSnapshot = state.initSegment;
                  peekBytes = split.mediaBytes.slice();
                  shouldWatchUpdateEnd = true;
                } else {
                  peekBytes = null;
                }
              }
            } else if (vodAudioTapEnabled && state.initSegment) {
              prevRanges = snapshotBufferedRanges(this);
              initSnapshot = state.initSegment;
              shouldWatchUpdateEnd = true;
            } else {
              peekBytes = null;
            }
          }
        }
      }

      const sb = this;
      const startNavKey = normalizeNavigationKey(window.location.href);
      let onUpdateEnd: (() => void) | null = null;
      if (shouldWatchUpdateEnd && state && initSnapshot && peekBytes) {
        const capturedInit = initSnapshot;
        const capturedSeg = peekBytes;
        const capturedPrevRanges = prevRanges;
        onUpdateEnd = (): void => {
          if (
            vodDrmBlocked ||
            !vodAudioTapEnabled ||
            normalizeNavigationKey(window.location.href) !== startNavKey
          ) {
            return;
          }
          const nextRanges = snapshotBufferedRanges(sb);
          const diff = diffBufferedRanges(capturedPrevRanges, nextRanges);
          if (!diff) {
            return;
          }
          state.lastBufferedEndSec = Math.max(state.lastBufferedEndSec, diff.endSec);
          const seg: MseBufferedSegment = {
            mimeType: state.mimeType,
            startSec: Math.round(diff.startSec * 1000) / 1000,
            endSec: Math.round(diff.endSec * 1000) / 1000,
            initSegment: capturedInit,
            segmentBytes: capturedSeg,
          };
          mseSegmentReplay.push(seg);
          if (mseSegmentReplay.length > MAX_MSE_REPLAY_SEGMENTS) {
            mseSegmentReplay.shift();
          }
          emitMseAudioSegment(seg);
        };
        if (typeof sb.addEventListener === 'function') {
          sb.addEventListener('updateend', onUpdateEnd, { once: true });
        }
      }

      try {
        origAppendBuffer.call(this, data);
      } catch (err: unknown) {
        if (onUpdateEnd && typeof sb.removeEventListener === 'function') {
          sb.removeEventListener('updateend', onUpdateEnd);
        }
        throw err;
      }

      if (onUpdateEnd && typeof sb.addEventListener !== 'function') {
        queueMicrotask(onUpdateEnd);
      }
    };
  }

  window.addEventListener('message', (event: MessageEvent) => {
    if (event.source !== window || typeof event.data !== 'object' || event.data === null) {
      return;
    }
    if (!('source' in event.data) || event.data.source !== 'subpulse-content' || !('type' in event.data)) {
      return;
    }
    if (event.data.type === 'REPLAY_SUBTITLES') {
      if (replayBuffer.length === 0) {
        probeYouTubeInitialTracks();
        return;
      }
      for (const entry of replayBuffer) {
        emitPayload(entry);
      }
      return;
    }
    if (event.data.type === 'SET_VOD_AUDIO_TAP' && 'enabled' in event.data) {
      const nextEnabled = event.data.enabled === true;
      vodAudioTapEnabled = nextEnabled;
      if (!nextEnabled) {
        mseSegmentReplay.length = 0;
        return;
      }
      if (vodDrmBlocked) {
        window.postMessage(
          {
            source: 'subpulse-page-hook',
            type: 'VOD_LOOKAHEAD_BLOCKED',
            reason: 'DRM',
          },
          '*',
        );
        return;
      }
      for (const manifest of hlsReplayBuffer) {
        emitHlsManifest(manifest);
      }
      for (const seg of mseSegmentReplay) {
        emitMseAudioSegment(seg);
      }
    }
  });

  async function readResponseTextCapped(
    response: Response,
    shouldClone = true,
  ): Promise<string | null> {
    const contentLengthHeader = response.headers.get('content-length');
    if (contentLengthHeader !== null) {
      const declaredBytes = Number.parseInt(contentLengthHeader, 10);
      if (Number.isFinite(declaredBytes) && declaredBytes > MAX_BODY_CHARS) {
        return null;
      }
    }

    const readable = shouldClone ? response.clone() : response;
    if (readable.body === null) {
      const body = await readable.text();
      return body.length > MAX_BODY_CHARS ? null : body;
    }

    const reader = readable.body.getReader();
    const decoder = new TextDecoder();
    const chunks: string[] = [];
    let totalChars = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (value) {
          const textChunk = decoder.decode(value, { stream: true });
          totalChars += textChunk.length;
          if (totalChars > MAX_BODY_CHARS) {
            await reader.cancel().catch(() => {});
            return null;
          }
          chunks.push(textChunk);
        }
      }
      const tail = decoder.decode();
      if (tail) {
        totalChars += tail.length;
        if (totalChars > MAX_BODY_CHARS) {
          return null;
        }
        chunks.push(tail);
      }
      return chunks.join('');
    } catch {
      await reader.cancel().catch(() => {});
      return null;
    }
  }

  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function wrappedFetch(
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> {
      const rawReqUrl =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const reqUrl = resolveAbsoluteUrl(rawReqUrl);

      const startNavKey = normalizeNavigationKey(window.location.href);
      const fetchPromise = origFetch.call(window, input, init);
      void fetchPromise
        .then(async (response) => {
          if (!response.ok || normalizeNavigationKey(window.location.href) !== startNavKey) {
            return;
          }
          const contentType = response.headers.get('content-type') ?? '';
          const finalUrl = response.url || reqUrl;
          if (!looksLikeSubtitleRequest(finalUrl, contentType)) {
            return;
          }
          seenResourceUrls.add(finalUrl);
          if (reqUrl) {
            seenResourceUrls.add(reqUrl);
          }
          const body = await readResponseTextCapped(response, true);
          if (body && normalizeNavigationKey(window.location.href) === startNavKey) {
            postSubtitlePayload(finalUrl, contentType, body);
          }
        })
        .catch(() => {});

      return fetchPromise;
    };
  }

  const xhrMeta = new WeakMap<XMLHttpRequest, string>();
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;

  function readXhrSubtitleBody(
    xhr: XMLHttpRequest,
    url: string,
    contentType: string,
    startNavKey: string,
  ): void {
    if (normalizeNavigationKey(window.location.href) !== startNavKey) {
      return;
    }
    if (xhr.responseType === '' || xhr.responseType === 'text') {
      if (typeof xhr.responseText === 'string') {
        postSubtitlePayload(url, contentType, xhr.responseText);
      }
      return;
    }
    if (xhr.responseType === 'json') {
      if (xhr.response !== null && xhr.response !== undefined) {
        try {
          postSubtitlePayload(url, contentType, JSON.stringify(xhr.response));
        } catch {
          // Ignore unserializable JSON objects
        }
      }
      return;
    }
    if (xhr.responseType === 'document') {
      if (xhr.response instanceof Document) {
        try {
          const serialized = new XMLSerializer().serializeToString(xhr.response);
          postSubtitlePayload(url, contentType, serialized);
        } catch {
          // Ignore DOM serialization failures
        }
      }
      return;
    }
    if (xhr.responseType === 'arraybuffer') {
      if (xhr.response instanceof ArrayBuffer && xhr.response.byteLength <= MAX_BODY_CHARS) {
        const decoded = new TextDecoder().decode(new Uint8Array(xhr.response));
        postSubtitlePayload(url, contentType, decoded);
      }
      return;
    }
    if (xhr.responseType === 'blob' && xhr.response instanceof Blob) {
      if (xhr.response.size > MAX_BODY_CHARS) {
        return;
      }
      void xhr.response
        .text()
        .then((txt) => {
          if (normalizeNavigationKey(window.location.href) === startNavKey) {
            postSubtitlePayload(url, contentType, txt);
          }
        })
        .catch(() => {});
    }
  }

  XMLHttpRequest.prototype.open = function wrappedOpen(
    method: string,
    url: string | URL,
    asyncFlag?: boolean,
    username?: string | null,
    password?: string | null,
  ): void {
    const rawUrl = typeof url === 'string' ? url : url.href;
    xhrMeta.set(this, resolveAbsoluteUrl(rawUrl));
    return origOpen.call(
      this,
      method,
      url,
      asyncFlag ?? true,
      username ?? null,
      password ?? null,
    );
  };

  XMLHttpRequest.prototype.send = function wrappedSend(
    body?: Document | XMLHttpRequestBodyInit | null,
  ): void {
    const reqUrl = xhrMeta.get(this) ?? '';
    const startNavKey = normalizeNavigationKey(window.location.href);
    this.addEventListener(
      'load',
      () => {
        if (
          this.status < 200 ||
          this.status >= 300 ||
          normalizeNavigationKey(window.location.href) !== startNavKey
        ) {
          return;
        }
        const contentType = this.getResponseHeader('content-type') ?? '';
        const finalUrl = this.responseURL || reqUrl;
        if (!looksLikeSubtitleRequest(finalUrl, contentType)) {
          return;
        }
        seenResourceUrls.add(finalUrl);
        if (reqUrl) {
          seenResourceUrls.add(reqUrl);
        }
        readXhrSubtitleBody(this, finalUrl, contentType, startNavKey);
      },
      { once: true },
    );
    return origSend.call(this, body);
  };

  const origPushState = history.pushState.bind(history);
  const origReplaceState = history.replaceState.bind(history);
  history.pushState = function wrappedPushState(
    data: unknown,
    unused: string,
    url?: string | URL | null,
  ): void {
    origPushState(data, unused, url);
    handlePotentialNavigation();
  };
  history.replaceState = function wrappedReplaceState(
    data: unknown,
    unused: string,
    url?: string | URL | null,
  ): void {
    origReplaceState(data, unused, url);
    handlePotentialNavigation();
  };
  function scanResourceUrl(rawUrl: string): void {
    if (
      !rawUrl ||
      resourceScansOnPage >= MAX_RESOURCE_SCANS_PER_PAGE ||
      seenResourceUrls.has(rawUrl)
    ) {
      return;
    }
    if (!looksLikeSubtitleRequest(rawUrl, '') || typeof origFetch !== 'function') {
      return;
    }
    const startNavKey = normalizeNavigationKey(window.location.href);
    seenResourceUrls.add(rawUrl);
    resourceScansOnPage += 1;

    void origFetch(rawUrl, { credentials: 'same-origin' })
      .then((response) =>
        consumeSubtitleResponseIfSamePage(response, rawUrl, startNavKey, '', true, false),
      )
      .catch(() => {});
  }

  function scanBufferedResources(): void {
    try {
      if (
        typeof performance !== 'undefined' &&
        typeof performance.getEntriesByType === 'function'
      ) {
        const entries = performance.getEntriesByType('resource');
        for (const entry of entries) {
          scanResourceUrl(entry.name);
        }
      }
    } catch {
      // Ignore restricted performance timeline access
    }

    try {
      if (typeof PerformanceObserver === 'function') {
        const observer = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            scanResourceUrl(entry.name);
          }
        });
        observer.observe({ type: 'resource', buffered: true });
      }
    } catch {
      // Ignore unsupported PerformanceObserver resource type
    }
  }

  window.addEventListener('popstate', handlePotentialNavigation);
  window.addEventListener('hashchange', handlePotentialNavigation);
  window.addEventListener('yt-navigate-start', handlePotentialNavigation);
  window.addEventListener('yt-navigate-finish', handlePotentialNavigation);
  installPassiveMseAudioTap();
  scanBufferedResources();
})();

export {};
