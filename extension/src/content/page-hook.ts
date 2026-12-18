// MAIN world passive subtitle response observer (non-blocking, zero mutation)
(() => {
  const FLAG = '__subpulsePageHookInstalled';
  if (Reflect.get(window, FLAG) === true) {
    return;
  }
  Reflect.set(window, FLAG, true);

  const MAX_BODY_CHARS = 2_000_000;
  const MAX_REPLAY_BUFFER = 12;
  const MAX_RESOURCE_SCANS_PER_PAGE = 4;
  const NON_SUBTITLE_ASSET_RE =
    /\.(?:m?js|css|wasm|png|jpe?g|webp|gif|svg|woff2?|ico|mp4|m4s|m4a|m4v|ts|webm|mp3|aac|ogg|opus|flac|mkv|avi|mov)(\b|[?#]|$)/i;
  const NON_SUBTITLE_MIME_RE =
    /javascript|ecmascript|text\/css|image\/|font\/|video\/|audio\/|application\/octet-stream/i;
  const URL_SUBTITLE_RE =
    /\.(vtt|srt|ttml|dfxp|m3u8)(\b|[?#]|$)|timedtext|subtitle|captions?|fmt=json3/i;
  const MIME_SUBTITLE_RE =
    /text\/vtt|application\/x-subrip|application\/ttml\+xml|application\/vnd\.youtube\.timedtext|application\/vnd\.apple\.mpegurl|application\/x-mpegurl/i;

  interface CapturedPayload {
    readonly url: string;
    readonly contentType: string;
    readonly body: string;
  }
  const replayBuffer: CapturedPayload[] = [];
  const seenResourceUrls = new Set<string>();
  let resourceScansOnPage = 0;
  let inFlightProbeUrl: string | null = null;
  let lastKnownHref = window.location.href;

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

  function looksLikeSubtitleRequest(url: string, contentType: string): boolean {
    if (NON_SUBTITLE_ASSET_RE.test(url) || NON_SUBTITLE_MIME_RE.test(contentType)) {
      return false;
    }
    return URL_SUBTITLE_RE.test(url) || MIME_SUBTITLE_RE.test(contentType);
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
    seenResourceUrls.clear();
    resourceScansOnPage = 0;
    inFlightProbeUrl = null;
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

  window.addEventListener('message', (event: MessageEvent) => {
    if (event.source !== window || typeof event.data !== 'object' || event.data === null) {
      return;
    }
    if (
      'source' in event.data &&
      event.data.source === 'subpulse-content' &&
      'type' in event.data &&
      event.data.type === 'REPLAY_SUBTITLES'
    ) {
      if (replayBuffer.length === 0) {
        probeYouTubeInitialTracks();
        return;
      }
      for (const entry of replayBuffer) {
        emitPayload(entry);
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
      const reqUrl =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url;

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
    xhrMeta.set(this, typeof url === 'string' ? url : url.href);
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
  scanBufferedResources();
})();

export {};
