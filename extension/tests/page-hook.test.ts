import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface PostedMessageRecord {
  readonly data: unknown;
  readonly targetOrigin: string;
  readonly transfer?: readonly Transferable[];
}

describe('page-hook', () => {
  const origFetch = window.fetch;
  const origXhrOpen = XMLHttpRequest.prototype.open;
  const origXhrSend = XMLHttpRequest.prototype.send;
  const origPushState = history.pushState;
  const origReplaceState = history.replaceState;
  const origPostMessage = window.postMessage.bind(window);
  const origAddEventListener = window.addEventListener.bind(window);
  const origRemoveEventListener = window.removeEventListener.bind(window);
  const origGetEntriesByType = performance.getEntriesByType?.bind(performance);
  const origPerformanceObserver = Reflect.get(globalThis, 'PerformanceObserver');
  const origMediaSource = Reflect.get(globalThis, 'MediaSource');
  const origSourceBuffer = Reflect.get(globalThis, 'SourceBuffer');
  const origSetMediaKeys = HTMLMediaElement.prototype.setMediaKeys;

  let trackedListeners: Array<{
    readonly type: string;
    readonly listener: EventListenerOrEventListenerObject;
    readonly options: boolean | AddEventListenerOptions | undefined;
  }> = [];
  let postedMessages: PostedMessageRecord[] = [];

  beforeEach(() => {
    vi.resetModules();
    Reflect.deleteProperty(window, '__subpulsePageHookInstalled');
    Reflect.deleteProperty(window, 'ytInitialPlayerResponse');
    origReplaceState.call(history, null, '', '/watch?v=init');

    trackedListeners = [];
    postedMessages = [];

    window.addEventListener = function trackedAddEventListener(
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions,
    ): void {
      trackedListeners.push({ type, listener, options });
      origAddEventListener(type, listener, options);
    };

    vi.spyOn(window, 'postMessage').mockImplementation(
      (
        message: unknown,
        targetOriginOrOptions?: string | WindowPostMessageOptions,
        transfer?: Transferable[],
      ) => {
        const origin =
          typeof targetOriginOrOptions === 'string' ? targetOriginOrOptions : '*';
        const resolvedTransfer =
          Array.isArray(transfer)
            ? transfer
            : typeof targetOriginOrOptions === 'object' &&
                targetOriginOrOptions !== null &&
                Array.isArray(targetOriginOrOptions.transfer)
              ? targetOriginOrOptions.transfer
              : undefined;
        postedMessages.push({
          data: message,
          targetOrigin: origin,
          transfer: resolvedTransfer,
        });
      },
    );
  });

  afterEach(() => {
    for (const entry of trackedListeners) {
      origRemoveEventListener(entry.type, entry.listener, entry.options);
    }
    trackedListeners = [];

    window.addEventListener = origAddEventListener;
    window.fetch = origFetch;
    XMLHttpRequest.prototype.open = origXhrOpen;
    XMLHttpRequest.prototype.send = origXhrSend;
    history.pushState = origPushState;
    history.replaceState = origReplaceState;
    window.postMessage = origPostMessage;

    if (origGetEntriesByType) {
      Object.defineProperty(performance, 'getEntriesByType', {
        value: origGetEntriesByType,
        configurable: true,
        writable: true,
      });
    }
    if (origPerformanceObserver === undefined) {
      Reflect.deleteProperty(globalThis, 'PerformanceObserver');
    } else {
      Reflect.set(globalThis, 'PerformanceObserver', origPerformanceObserver);
    }
    if (origMediaSource === undefined) {
      Reflect.deleteProperty(globalThis, 'MediaSource');
    } else {
      Reflect.set(globalThis, 'MediaSource', origMediaSource);
    }
    if (origSourceBuffer === undefined) {
      Reflect.deleteProperty(globalThis, 'SourceBuffer');
    } else {
      Reflect.set(globalThis, 'SourceBuffer', origSourceBuffer);
    }
    HTMLMediaElement.prototype.setMediaKeys = origSetMediaKeys;

    Reflect.deleteProperty(window, '__subpulsePageHookInstalled');
    Reflect.deleteProperty(window, 'ytInitialPlayerResponse');
    origReplaceState.call(history, null, '', '/');
    vi.restoreAllMocks();
    vi.resetModules();
  });

  async function installPageHook(): Promise<void> {
    await import('../src/content/page-hook');
  }

  function dispatchReplayRequest(): void {
    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        data: { source: 'subpulse-content', type: 'REPLAY_SUBTITLES' },
      }),
    );
  }

  function getSubpulseMessages(): Array<Record<string, unknown>> {
    return postedMessages
      .map((entry) => entry.data)
      .filter(
        (data): data is Record<string, unknown> =>
          typeof data === 'object' &&
          data !== null &&
          'source' in data &&
          data.source === 'subpulse-page-hook',
      );
  }

  it('captures .m3u8 URLs and Apple/x-mpegurl MIME responses via fetch', async () => {
    const playlistBody = '#EXTM3U\n#EXTINF:6,\nseg1.vtt';
    window.fetch = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('playlist.m3u8')) {
        return new Response(playlistBody, {
          status: 200,
          headers: { 'content-type': 'application/vnd.apple.mpegurl' },
        });
      }
      return new Response('#EXTM3U\n#EXTINF:6,\nseg2.vtt', {
        status: 200,
        headers: { 'content-type': 'application/x-mpegurl' },
      });
    });

    await installPageHook();

    await window.fetch('https://cdn.example/subs/playlist.m3u8?tok=1');
    await window.fetch('https://cdn.example/stream/opaque-endpoint');

    await vi.waitFor(() => {
      expect(getSubpulseMessages()).toHaveLength(2);
    });

    expect(getSubpulseMessages()).toEqual([
      {
        source: 'subpulse-page-hook',
        type: 'SUBTITLE_PAYLOAD',
        url: 'https://cdn.example/subs/playlist.m3u8?tok=1',
        contentType: 'application/vnd.apple.mpegurl',
        body: playlistBody,
      },
      {
        source: 'subpulse-page-hook',
        type: 'SUBTITLE_PAYLOAD',
        url: 'https://cdn.example/stream/opaque-endpoint',
        contentType: 'application/x-mpegurl',
        body: '#EXTM3U\n#EXTINF:6,\nseg2.vtt',
      },
    ]);
  });

  it('guards XHR load listener to status 200..299 only', async () => {
    let nextStatus = 404;
    let nextBody = '<html>Not found</html>';

    XMLHttpRequest.prototype.open = function mockOpen(): void {};
    XMLHttpRequest.prototype.send = function mockSend(): void {
      Object.defineProperty(this, 'status', { value: nextStatus, configurable: true });
      Object.defineProperty(this, 'responseType', { value: '', configurable: true });
      Object.defineProperty(this, 'responseText', { value: nextBody, configurable: true });
      Object.defineProperty(this, 'responseURL', {
        value: 'https://cdn.example/subs/en.vtt',
        configurable: true,
      });
      this.getResponseHeader = (name: string) =>
        name.toLowerCase() === 'content-type' ? 'text/vtt' : null;
      this.dispatchEvent(new Event('load'));
    };

    await installPageHook();

    const xhrFail = new XMLHttpRequest();
    xhrFail.open('GET', 'https://cdn.example/subs/en.vtt');
    xhrFail.send();
    expect(getSubpulseMessages()).toHaveLength(0);

    nextStatus = 503;
    const xhrServerErr = new XMLHttpRequest();
    xhrServerErr.open('GET', 'https://cdn.example/subs/en.vtt');
    xhrServerErr.send();
    expect(getSubpulseMessages()).toHaveLength(0);

    nextStatus = 200;
    nextBody = 'WEBVTT\n\n00:01.000 --> 00:02.000\nOK';
    const xhrOk = new XMLHttpRequest();
    xhrOk.open('GET', 'https://cdn.example/subs/en.vtt');
    xhrOk.send();

    expect(getSubpulseMessages()).toEqual([
      {
        source: 'subpulse-page-hook',
        type: 'SUBTITLE_PAYLOAD',
        url: 'https://cdn.example/subs/en.vtt',
        contentType: 'text/vtt',
        body: nextBody,
      },
    ]);
  });

  it('guards fetch response.ok, skips huge content-length, cancels oversized streams, and falls back to .text() when body is null', async () => {
    let streamCancelled = false;
    let cloneBodyNullCount = 0;

    window.fetch = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

      if (url.includes('not-ok.vtt')) {
        return new Response('WEBVTT\n\nerror', {
          status: 404,
          headers: { 'content-type': 'text/vtt' },
        });
      }

      if (url.includes('huge-header.vtt')) {
        const resp = new Response('WEBVTT\n\nsmall body', {
          status: 200,
          headers: {
            'content-type': 'text/vtt',
            'content-length': '2500000',
          },
        });
        vi.spyOn(resp, 'clone').mockImplementation(() => {
          throw new Error('should not clone when content-length exceeds cap');
        });
        return resp;
      }

      if (url.includes('huge-stream.vtt')) {
        const encoder = new TextEncoder();
        let emitted = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            emitted += 1;
            if (emitted <= 5) {
              controller.enqueue(encoder.encode('a'.repeat(1_000_000)));
            } else {
              controller.close();
            }
          },
        });
        const resp = new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/vtt' },
        });
        const origClone = resp.clone.bind(resp);
        vi.spyOn(resp, 'clone').mockImplementation(() => {
          const cloned = origClone();
          const clonedBody = cloned.body;
          if (clonedBody) {
            const origGetReader = clonedBody.getReader.bind(clonedBody);
            Object.defineProperty(clonedBody, 'getReader', {
              value: () => {
                const reader = origGetReader();
                const origCancel = reader.cancel.bind(reader);
                vi.spyOn(reader, 'cancel').mockImplementation(async (reason?: unknown) => {
                  streamCancelled = true;
                  return origCancel(reason);
                });
                return reader;
              },
              configurable: true,
            });
          }
          return cloned;
        });
        return resp;
      }

      // body === null fallback to .text()
      const resp = new Response(null, {
        status: 200,
        headers: { 'content-type': 'text/vtt' },
      });
      const fakeClone = new Response(null, {
        status: 200,
        headers: { 'content-type': 'text/vtt' },
      });
      Object.defineProperty(fakeClone, 'body', { value: null, configurable: true });
      vi.spyOn(fakeClone, 'text').mockImplementation(async () => {
        cloneBodyNullCount += 1;
        return 'WEBVTT\n\n00:01.000 --> 00:02.000\nFallback text';
      });
      vi.spyOn(resp, 'clone').mockReturnValue(fakeClone);
      return resp;
    });

    await installPageHook();

    await window.fetch('https://cdn.example/not-ok.vtt');
    await window.fetch('https://cdn.example/huge-header.vtt');
    await window.fetch('https://cdn.example/huge-stream.vtt');
    await window.fetch('https://cdn.example/null-body.vtt');

    await vi.waitFor(() => {
      expect(getSubpulseMessages()).toHaveLength(1);
    });
    // Allow microtasks from stream cancellation to settle
    await new Promise((r) => setTimeout(r, 20));

    expect(streamCancelled).toBe(true);
    expect(cloneBodyNullCount).toBe(1);
    expect(getSubpulseMessages()).toEqual([
      {
        source: 'subpulse-page-hook',
        type: 'SUBTITLE_PAYLOAD',
        url: 'https://cdn.example/null-body.vtt',
        contentType: 'text/vtt',
        body: 'WEBVTT\n\n00:01.000 --> 00:02.000\nFallback text',
      },
    ]);
  });

  it('handles yt-navigate-start by resetting replayBuffer and emitting VIDEO_NAVIGATION', async () => {
    window.fetch = vi.fn().mockResolvedValue(
      new Response('WEBVTT\n\n00:01.000 --> 00:02.000\nFirst video', {
        status: 200,
        headers: { 'content-type': 'text/vtt' },
      }),
    );

    await installPageHook();
    await window.fetch('https://cdn.example/subs/v1.vtt');
    await vi.waitFor(() => {
      expect(getSubpulseMessages()).toHaveLength(1);
    });

    origReplaceState.call(history, null, '', '/watch?v=next');
    window.dispatchEvent(new Event('yt-navigate-start'));

    const msgs = getSubpulseMessages();
    expect(msgs[1]).toEqual({
      source: 'subpulse-page-hook',
      type: 'VIDEO_NAVIGATION',
      url: window.location.href,
    });

    // Replay buffer was cleared on navigation
    dispatchReplayRequest();
    expect(getSubpulseMessages()).toHaveLength(2);
  });

  it('scans buffered resources up to 4 per page href, deduplicates, uses PerformanceObserver, and resets budget on navigation', async () => {
    const fetchedCalls: Array<{ url: string; init: RequestInit | undefined }> = [];
    window.fetch = vi.fn().mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        fetchedCalls.push({ url, init });
        return new Response(`WEBVTT\n\n00:01.000 --> 00:02.000\nCue for ${url}`, {
          status: 200,
          headers: { 'content-type': 'text/vtt' },
        });
      },
    );

    Object.defineProperty(performance, 'getEntriesByType', {
      value: (type: string) =>
        type === 'resource'
          ? [
              { name: 'https://cdn.example/app.js' },
              { name: 'https://cdn.example/sub1.vtt' },
              { name: 'https://cdn.example/sub1.vtt' },
              { name: 'https://cdn.example/sub2.vtt' },
              { name: 'https://cdn.example/sub3.vtt' },
              { name: 'https://cdn.example/sub4.vtt' },
              { name: 'https://cdn.example/sub5.vtt' },
              { name: 'https://cdn.example/sub6.vtt' },
            ]
          : [],
      configurable: true,
      writable: true,
    });

    const observerCallbacks: Array<
      (list: { getEntries: () => Array<{ name: string }> }) => void
    > = [];
    const observeOptions: Array<Record<string, unknown>> = [];

    class MockPerformanceObserver {
      constructor(
        cb: (list: { getEntries: () => Array<{ name: string }> }) => void,
      ) {
        observerCallbacks.push(cb);
      }
      observe(options: Record<string, unknown>): void {
        observeOptions.push(options);
      }
      disconnect(): void {}
    }
    Reflect.set(globalThis, 'PerformanceObserver', MockPerformanceObserver);

    await installPageHook();

    await vi.waitFor(() => {
      expect(getSubpulseMessages()).toHaveLength(4);
    });

    expect(observeOptions).toEqual([{ type: 'resource', buffered: true }]);
    expect(fetchedCalls.map((c) => c.url)).toEqual([
      'https://cdn.example/sub1.vtt',
      'https://cdn.example/sub2.vtt',
      'https://cdn.example/sub3.vtt',
      'https://cdn.example/sub4.vtt',
    ]);
    for (const call of fetchedCalls) {
      expect(call.init).toEqual({ credentials: 'same-origin' });
    }

    // Budget exhausted on current href -> observer entry ignored until navigation
    observerCallbacks[0]?.({
      getEntries: () => [{ name: 'https://cdn.example/sub5.vtt' }],
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchedCalls).toHaveLength(4);

    // Navigate via history.pushState -> resets budget and seen URLs
    history.pushState(null, '', '/watch?v=second');
    await vi.waitFor(() => {
      expect(getSubpulseMessages().some((m) => m.type === 'VIDEO_NAVIGATION')).toBe(true);
    });

    // Passive fetch on new page marks URL seen so PerformanceObserver doesn't re-fetch it
    await window.fetch('https://cdn.example/already-fetched.vtt');
    await vi.waitFor(() => {
      expect(fetchedCalls).toHaveLength(5);
    });
    observerCallbacks[0]?.({
      getEntries: () => [
        { name: 'https://cdn.example/already-fetched.vtt' },
        { name: 'https://cdn.example/next1.vtt' },
      ],
    });

    await vi.waitFor(() => {
      expect(fetchedCalls).toHaveLength(6);
    });
    expect(fetchedCalls[5]?.url).toBe('https://cdn.example/next1.vtt');
  });

  it('ignores PerformanceObserver errors cleanly without breaking page-hook', async () => {
    class BrokenPerformanceObserver {
      observe(): void {
        throw new Error('Unsupported entry type');
      }
    }
    Reflect.set(globalThis, 'PerformanceObserver', BrokenPerformanceObserver);
    window.fetch = vi.fn().mockResolvedValue(
      new Response('WEBVTT\n\n00:01.000 --> 00:02.000\nStill works', {
        status: 200,
        headers: { 'content-type': 'text/vtt' },
      }),
    );

    await expect(installPageHook()).resolves.toBeUndefined();
    await window.fetch('https://cdn.example/works.vtt');
    await vi.waitFor(() => {
      expect(getSubpulseMessages()).toHaveLength(1);
    });
  });

  it('probes ytInitialPlayerResponse captionTracks on empty REPLAY_SUBTITLES, preferring non-ASR non-tlang track and forcing fmt=json3', async () => {
    const fetchedUrls: string[] = [];
    const json3Body = JSON.stringify({
      events: [{ tStartMs: 0, dDurationMs: 2000, segs: [{ utf8: 'Probed track' }] }],
    });
    window.fetch = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      fetchedUrls.push(url);
      return new Response(json3Body, {
        status: 200,
        headers: { 'content-type': 'application/json; charset=UTF-8' },
      });
    });

    Reflect.set(window, 'ytInitialPlayerResponse', {
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [
            {
              baseUrl: 'https://www.youtube.com/api/timedtext?v=abc&lang=en&tlang=vi',
              kind: 'captions',
            },
            {
              baseUrl: 'https://evilyoutube.com/api/timedtext?v=abc&lang=en',
              kind: 'captions',
            },
            {
              baseUrl: 'https://www.youtube.com/api/timedtext?v=abc&lang=en&kind=asr',
              kind: 'asr',
            },
            {
              baseUrl: 'https://www.youtube.com/api/timedtext?v=abc&lang=en&fmt=srv3',
              vssId: '.en',
            },
          ],
        },
      },
    });

    await installPageHook();
    dispatchReplayRequest();

    await vi.waitFor(() => {
      expect(getSubpulseMessages()).toHaveLength(1);
    });

    expect(fetchedUrls).toEqual([
      'https://www.youtube.com/api/timedtext?v=abc&lang=en&fmt=json3',
    ]);
    expect(getSubpulseMessages()[0]).toEqual({
      source: 'subpulse-page-hook',
      type: 'SUBTITLE_PAYLOAD',
      url: 'https://www.youtube.com/api/timedtext?v=abc&lang=en&fmt=json3',
      contentType: 'application/json; charset=UTF-8',
      body: json3Body,
    });
  });

  it('falls back to valid ASR googlevideo.com track, rejects spoofed hosts, and skips probe when replayBuffer is non-empty', async () => {
    const fetchedUrls: string[] = [];
    window.fetch = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      fetchedUrls.push(url);
      return new Response(
        JSON.stringify({ events: [{ tStartMs: 100, dDurationMs: 1000, segs: [{ utf8: 'ASR' }] }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    Reflect.set(window, 'ytInitialPlayerResponse', {
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [
            { baseUrl: 'https://youtube.com.evil.example/api/timedtext?v=1' },
            { baseUrl: 'https://evilyoutube.com/api/timedtext?v=1' },
            {
              baseUrl: 'https://r3---sn-demo.googlevideo.com/api/timedtext?v=1&lang=ja&kind=asr',
              kind: 'asr',
            },
          ],
        },
      },
    });

    await installPageHook();
    dispatchReplayRequest();

    await vi.waitFor(() => {
      expect(getSubpulseMessages()).toHaveLength(1);
    });

    expect(fetchedUrls).toEqual([
      'https://r3---sn-demo.googlevideo.com/api/timedtext?v=1&lang=ja&kind=asr&fmt=json3',
    ]);

    // Subsequent REPLAY_SUBTITLES replays buffer without probing again
    dispatchReplayRequest();
    expect(getSubpulseMessages()).toHaveLength(2);
    expect(fetchedUrls).toHaveLength(1);
  });

  it('drops stale scanResourceUrl and probeYouTubeInitialTracks payloads if SPA navigation changes href mid-fetch', async () => {
    const resolvers: Array<(res: Response) => void> = [];
    window.fetch = vi.fn().mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        }),
    );

    Object.defineProperty(performance, 'getEntriesByType', {
      value: (type: string) =>
        type === 'resource' ? [{ name: 'https://cdn.example/stale-resource.vtt' }] : [],
      configurable: true,
      writable: true,
    });

    Reflect.set(window, 'ytInitialPlayerResponse', {
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [
            { baseUrl: 'https://www.youtube.com/api/timedtext?v=old&lang=en' },
          ],
        },
      },
    });

    await installPageHook();
    dispatchReplayRequest();

    expect(resolvers).toHaveLength(2);

    // Navigate to a new video before either async fetch resolves
    history.pushState(null, '', '/watch?v=new-video');

    resolvers[0]?.(
      new Response('WEBVTT\n\n00:01.000 --> 00:02.000\nStale resource', {
        status: 200,
        headers: { 'content-type': 'text/vtt' },
      }),
    );
    resolvers[1]?.(
      new Response(
        JSON.stringify({
          events: [{ tStartMs: 0, dDurationMs: 2000, segs: [{ utf8: 'Stale probe' }] }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    await new Promise((r) => setTimeout(r, 20));

    expect(getSubpulseMessages()).toEqual([
      {
        source: 'subpulse-page-hook',
        type: 'VIDEO_NAVIGATION',
        url: window.location.href,
      },
    ]);
  });

  it('ignores video/audio media segments matching subtitle keywords, drops stale video fetch responses after SPA nav, and skips stale ytInitialPlayerResponse for different videoId', async () => {
    let resolveSlowVtt!: (res: Response) => void;
    const fetchedUrls: string[] = [];

    window.fetch = vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      fetchedUrls.push(url);
      if (url.includes('video-caption-seg.m4s')) {
        return Promise.resolve(
          new Response(new Uint8Array([0, 1, 2, 3]), {
            status: 200,
            headers: { 'content-type': 'video/mp4' },
          }),
        );
      }
      if (url.includes('slow-video1.vtt')) {
        return new Promise<Response>((res) => {
          resolveSlowVtt = res;
        });
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({ events: [{ tStartMs: 0, dDurationMs: 1000, segs: [{ utf8: 'Old' }] }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    });

    Reflect.set(window, 'ytInitialPlayerResponse', {
      videoDetails: { videoId: 'init' },
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [
            { baseUrl: 'https://www.youtube.com/api/timedtext?v=init&lang=en' },
          ],
        },
      },
    });

    await installPageHook();

    // 1. Video chunk with "caption" in URL MUST NOT be emitted as subtitle payload
    await window.fetch('https://cdn.example/video-caption-seg.m4s');
    await new Promise((r) => setTimeout(r, 10));
    expect(getSubpulseMessages()).toHaveLength(0);

    // 2. Start slow subtitle fetch on video 1, then SPA navigate to video 2 before response returns
    const slowPromise = window.fetch('https://cdn.example/slow-video1.vtt');
    history.pushState(null, '', '/watch?v=second_video');
    resolveSlowVtt(
      new Response('WEBVTT\n\n00:01.000 --> 00:03.000\nStale video 1 cue', {
        status: 200,
        headers: { 'content-type': 'text/vtt' },
      }),
    );
    await slowPromise;
    await new Promise((r) => setTimeout(r, 15));

    // Only VIDEO_NAVIGATION should have been posted; stale video 1 VTT must be dropped
    expect(getSubpulseMessages()).toEqual([
      {
        source: 'subpulse-page-hook',
        type: 'VIDEO_NAVIGATION',
        url: window.location.href,
      },
    ]);

    // 3. REPLAY_SUBTITLES on video 2 MUST NOT probe stale ytInitialPlayerResponse belonging to videoId="init"
    const fetchCountBeforeReplay = fetchedUrls.length;
    dispatchReplayRequest();
    await new Promise((r) => setTimeout(r, 15));
    expect(fetchedUrls.length).toBe(fetchCountBeforeReplay);
  });

  it('passively captures non-DRM MSE audio segments only when VOD tap is enabled and fails closed on DRM pssh boxes', async () => {
    class MockSourceBuffer extends EventTarget {
      private rangeEnd = 0;
      get buffered(): TimeRanges {
        const endVal = this.rangeEnd;
        return {
          length: endVal > 0 ? 1 : 0,
          start: () => 0,
          end: () => endVal,
        };
      }
      appendBuffer(_data: BufferSource): void {
        this.rangeEnd += 5;
        this.dispatchEvent(new Event('updateend'));
      }
    }
    class MockMediaSource {
      addSourceBuffer(_mime: string): SourceBuffer {
        return new MockSourceBuffer() as unknown as SourceBuffer;
      }
    }
    Reflect.set(globalThis, 'SourceBuffer', MockSourceBuffer);
    Reflect.set(globalThis, 'MediaSource', MockMediaSource);

    await installPageHook();

    const ms = new MockMediaSource();
    const videoSb = ms.addSourceBuffer('video/webm; codecs="vp9"');
    const audioSb = ms.addSourceBuffer('audio/webm; codecs="opus"');

    // WebM EBML init header captured passively BEFORE tap is enabled
    const webmInit = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81]);
    audioSb.appendBuffer(webmInit);
    videoSb.appendBuffer(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]));

    // Media chunk while tap is OFF must NOT emit
    audioSb.appendBuffer(new Uint8Array([0x1f, 0x43, 0xb6, 0x75, 1, 2, 3, 4, 5, 6, 7, 8]));
    expect(getSubpulseMessages()).toHaveLength(0);

    // Enable VOD audio tap -> subsequent non-DRM audio media chunk (even with 0x6D 0x80 inside Opus payload)
    // must NOT falsely trigger DRM and must emit VOD_MSE_AUDIO_SEGMENT
    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        data: { source: 'subpulse-content', type: 'SET_VOD_AUDIO_TAP', enabled: true },
      }),
    );
    audioSb.appendBuffer(new Uint8Array([0x1f, 0x43, 0xb6, 0x75, 0x6d, 0x80, 7, 6, 5, 4, 3, 2]));

    const segMsg = getSubpulseMessages().find((m) => m.type === 'VOD_MSE_AUDIO_SEGMENT');
    expect(segMsg).toBeDefined();
    expect(segMsg?.mimeType).toBe('audio/webm; codecs="opus"');
    expect(segMsg?.initBuffer).toBeInstanceOf(ArrayBuffer);
    expect(segMsg?.segmentBuffer).toBeInstanceOf(ArrayBuffer);
    expect(getSubpulseMessages().some((m) => m.type === 'VOD_LOOKAHEAD_BLOCKED')).toBe(false);

    // DRM pssh box on MP4 audio buffer triggers VOD_LOOKAHEAD_BLOCKED immediately
    const mp4Sb = ms.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
    const drmInit = new TextEncoder().encode('0000ftypisom0000psshENCRYPTED');
    mp4Sb.appendBuffer(drmInit);
    expect(
      getSubpulseMessages().some(
        (m) => m.type === 'VOD_LOOKAHEAD_BLOCKED' && m.reason === 'DRM',
      ),
    ).toBe(true);
  });

  it('classifies HLS manifests (master, VOD, live, encrypted, subtitle, octet-stream), resolves relative XHR URLs, and replays early manifests on SET_VOD_AUDIO_TAP(true)', async () => {
    const masterPlaylist = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1280000\n720p.m3u8\n';
    const vodPlaylist = '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\nseg0.ts\n#EXT-X-ENDLIST\n';
    const livePlaylist = '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nchunk10.ts\n';
    const encryptedPlaylist =
      '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.example/key"\n#EXTINF:6,\nseg0.ts\n#EXT-X-ENDLIST\n';
    const subPlaylist = '#EXTM3U\n#EXTINF:6,\nseg0.vtt\n#EXT-X-ENDLIST\n';

    window.fetch = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('master.m3u8')) {
        return new Response(masterPlaylist, {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
        });
      }
      if (url.includes('vod.m3u8')) {
        return new Response(vodPlaylist, {
          status: 200,
          headers: { 'content-type': 'application/vnd.apple.mpegurl' },
        });
      }
      if (url.includes('live.m3u8')) {
        return new Response(livePlaylist, {
          status: 200,
          headers: { 'content-type': 'application/x-mpegurl' },
        });
      }
      if (url.includes('enc.m3u8')) {
        return new Response(encryptedPlaylist, {
          status: 200,
          headers: { 'content-type': 'application/vnd.apple.mpegurl' },
        });
      }
      return new Response(subPlaylist, {
        status: 200,
        headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      });
    });

    XMLHttpRequest.prototype.open = function mockOpen(): void {};
    XMLHttpRequest.prototype.send = function mockSend(): void {
      Object.defineProperty(this, 'status', { value: 200, configurable: true });
      Object.defineProperty(this, 'responseType', { value: '', configurable: true });
      Object.defineProperty(this, 'responseText', { value: vodPlaylist, configurable: true });
      Object.defineProperty(this, 'responseURL', { value: '', configurable: true });
      this.getResponseHeader = (name: string) =>
        name.toLowerCase() === 'content-type' ? 'application/octet-stream' : null;
      this.dispatchEvent(new Event('load'));
    };

    await installPageHook();

    // Fetch early BEFORE SET_VOD_AUDIO_TAP(true) (simulates document_start)
    await window.fetch('https://cdn.example/hls/master.m3u8');
    await window.fetch('https://cdn.example/hls/vod.m3u8');
    await window.fetch('https://cdn.example/hls/live.m3u8');
    await window.fetch('https://cdn.example/hls/enc.m3u8');
    await window.fetch('https://cdn.example/hls/subs.m3u8');

    // Relative XHR URL with octet-stream .m3u8
    const xhr = new XMLHttpRequest();
    xhr.open('GET', '/relative/stream.m3u8?sig=1');
    xhr.send();

    await vi.waitFor(() => {
      expect(getSubpulseMessages().filter((m) => m.type === 'SUBTITLE_PAYLOAD')).toHaveLength(6);
    });

    // Enable VOD tap -> hlsReplayBuffer replays all captured manifests
    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        data: { source: 'subpulse-content', type: 'SET_VOD_AUDIO_TAP', enabled: true },
      }),
    );

    const manifests = getSubpulseMessages()
      .filter((m) => m.type === 'VOD_HLS_MANIFEST')
      .map((m) => m.manifest as Record<string, unknown>);
    expect(manifests).toHaveLength(6);

    const byUrl = new Map(manifests.map((m) => [String(m.url), m]));
    expect(byUrl.get('https://cdn.example/hls/master.m3u8')).toMatchObject({
      isMaster: true,
      hasEncryptionKey: false,
      isSubtitlePlaylist: false,
    });
    expect(byUrl.get('https://cdn.example/hls/vod.m3u8')).toMatchObject({
      isMaster: false,
      hasEndList: true,
      hasEncryptionKey: false,
      isSubtitlePlaylist: false,
    });
    expect(byUrl.get('https://cdn.example/hls/live.m3u8')).toMatchObject({
      isMaster: false,
      hasEndList: false,
      hasEncryptionKey: false,
    });
    expect(byUrl.get('https://cdn.example/hls/enc.m3u8')).toMatchObject({
      hasEncryptionKey: true,
    });
    expect(byUrl.get('https://cdn.example/hls/subs.m3u8')).toMatchObject({
      isSubtitlePlaylist: true,
    });
    const resolvedXhrUrl = new URL('/relative/stream.m3u8?sig=1', window.location.href).href;
    expect(byUrl.get(resolvedXhrUrl)).toMatchObject({
      isMaster: false,
      hasEndList: true,
    });
  });

  it('splits combined MSE init+media chunks at MP4 moof and WebM Cluster boundaries and transfers distinct ArrayBuffers', async () => {
    class MockSourceBuffer extends EventTarget {
      private rangeEnd = 0;
      get buffered(): TimeRanges {
        const endVal = this.rangeEnd;
        return {
          length: endVal > 0 ? 1 : 0,
          start: () => 0,
          end: () => endVal,
        };
      }
      appendBuffer(_data: BufferSource): void {
        this.rangeEnd += 6;
        this.dispatchEvent(new Event('updateend'));
      }
    }
    class MockMediaSource {
      addSourceBuffer(_mime: string): SourceBuffer {
        return new MockSourceBuffer() as unknown as SourceBuffer;
      }
    }
    Reflect.set(globalThis, 'SourceBuffer', MockSourceBuffer);
    Reflect.set(globalThis, 'MediaSource', MockMediaSource);

    await installPageHook();

    const makeBox = (type: string, payloadLen: number): Uint8Array<ArrayBuffer> => {
      const size = 8 + payloadLen;
      const box = new Uint8Array(new ArrayBuffer(size));
      const view = new DataView(box.buffer);
      view.setUint32(0, size);
      for (let i = 0; i < 4; i += 1) {
        box[4 + i] = type.charCodeAt(i);
      }
      return box;
    };

    const concat = (...parts: Uint8Array[]): Uint8Array<ArrayBuffer> => {
      const total = parts.reduce((acc, p) => acc + p.length, 0);
      const out = new Uint8Array(new ArrayBuffer(total));
      let off = 0;
      for (const p of parts) {
        out.set(p, off);
        off += p.length;
      }
      return out;
    };

    const ms = new MockMediaSource();
    // 1. Large combined MP4 init+media (> 256 KB) appended BEFORE tap is enabled still captures init cleanly
    const mp4Sb = ms.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
    const ftyp = makeBox('ftyp', 16);
    const moov = makeBox('moov', 32);
    const bigMoof = makeBox('moof', 300_000);
    mp4Sb.appendBuffer(concat(ftyp, moov, bigMoof));

    // Enable tap and append a normal media-only moof -> must use extracted ftyp+moov init
    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        data: { source: 'subpulse-content', type: 'SET_VOD_AUDIO_TAP', enabled: true },
      }),
    );
    const smallMoof = makeBox('moof', 64);
    mp4Sb.appendBuffer(smallMoof);

    const mp4Posted = postedMessages.find(
      (rec) =>
        typeof rec.data === 'object' &&
        rec.data !== null &&
        Reflect.get(rec.data, 'type') === 'VOD_MSE_AUDIO_SEGMENT' &&
        Reflect.get(rec.data, 'mimeType') === 'audio/mp4; codecs="mp4a.40.2"',
    );
    expect(mp4Posted).toBeDefined();
    const mp4InitBuf = Reflect.get(mp4Posted!.data as object, 'initBuffer') as ArrayBuffer;
    const mp4SegBuf = Reflect.get(mp4Posted!.data as object, 'segmentBuffer') as ArrayBuffer;
    expect(mp4InitBuf.byteLength).toBe(ftyp.length + moov.length);
    expect(mp4SegBuf.byteLength).toBe(smallMoof.length);
    expect(mp4InitBuf).not.toBe(mp4SegBuf);
    expect(mp4Posted?.transfer).toEqual([mp4InitBuf, mp4SegBuf]);

    // 2. Combined WebM EBML header + Cluster appended WHILE tap is enabled splits and emits immediately
    const webmSb = ms.addSourceBuffer('audio/webm; codecs="opus"');
    const ebmlHeader = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06]);
    const cluster = new Uint8Array([0x1f, 0x43, 0xb6, 0x75, 0x6d, 0x80, 0x11, 0x22, 0x33, 0x44]);
    webmSb.appendBuffer(concat(ebmlHeader, cluster));

    const webmPosted = postedMessages.find(
      (rec) =>
        typeof rec.data === 'object' &&
        rec.data !== null &&
        Reflect.get(rec.data, 'type') === 'VOD_MSE_AUDIO_SEGMENT' &&
        Reflect.get(rec.data, 'mimeType') === 'audio/webm; codecs="opus"',
    );
    expect(webmPosted).toBeDefined();
    const webmInitBuf = Reflect.get(webmPosted!.data as object, 'initBuffer') as ArrayBuffer;
    const webmSegBuf = Reflect.get(webmPosted!.data as object, 'segmentBuffer') as ArrayBuffer;
    expect(webmInitBuf.byteLength).toBe(ebmlHeader.length);
    expect(webmSegBuf.byteLength).toBe(cluster.length);
    expect(webmPosted?.transfer).toEqual([webmInitBuf, webmSegBuf]);

    // 3. WebM init containing SeekHead -> SeekID (0x53 0xAB 0x84) pointing to Cluster (0x1F 0x43 0xB6 0x75)
    // BEFORE Tracks (0x16 0x54 0xAE 0x6B) must NOT split inside SeekHead and MUST still detect ContentEncodings DRM
    const webmSeekHeadSb = ms.addSourceBuffer('audio/webm; codecs="opus"');
    const seekHeadInitWithDrm = new Uint8Array([
      0x1a, 0x45, 0xdf, 0xa3, 0x9f, // EBML header
      0x18, 0x53, 0x80, 0x67, 0x01, // Segment
      0x11, 0x4d, 0x9b, 0x74, // SeekHead
      0x53, 0xab, 0x84, 0x1f, 0x43, 0xb6, 0x75, // SeekID pointing to Cluster ID!
      0x16, 0x54, 0xae, 0x6b, // Tracks element
      0x6d, 0x80, // ContentEncodings DRM inside Tracks!
      0x00, 0x01, 0x02,
    ]);
    webmSeekHeadSb.appendBuffer(seekHeadInitWithDrm);
    expect(
      getSubpulseMessages().some(
        (m) => m.type === 'VOD_LOOKAHEAD_BLOCKED' && m.reason === 'DRM',
      ),
    ).toBe(true);
  });

  it('ignores non-YouTube pure timestamp ?t= updates while resetting on non-timestamp ?t= values', async () => {
    await installPageHook();
    const startHref = window.location.href;
    history.replaceState({}, '', '/watch/42');
    const baselineNavs = getSubpulseMessages().filter((m) => m.type === 'VIDEO_NAVIGATION').length;

    history.replaceState({}, '', '/watch/42?t=300');
    history.replaceState({}, '', '/watch/42?t=1m30s');
    expect(
      getSubpulseMessages().filter((m) => m.type === 'VIDEO_NAVIGATION').length,
    ).toBe(baselineNavs);

    history.replaceState({}, '', '/watch?t=clipA');
    history.replaceState({}, '', '/watch?t=clipB');
    expect(
      getSubpulseMessages().filter((m) => m.type === 'VIDEO_NAVIGATION').length,
    ).toBe(baselineNavs + 2);

    history.replaceState({}, '', startHref);
  });
});
