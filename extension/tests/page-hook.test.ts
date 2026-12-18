import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface PostedMessageRecord {
  readonly data: unknown;
  readonly targetOrigin: string;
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
      (message: unknown, targetOriginOrOptions?: string | WindowPostMessageOptions) => {
        const origin =
          typeof targetOriginOrOptions === 'string' ? targetOriginOrOptions : '*';
        postedMessages.push({ data: message, targetOrigin: origin });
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
});
