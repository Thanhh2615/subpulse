import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMediaObserver } from '../src/content/media-observer';

function makeVideoFrameMetadata(mediaTime: number): VideoFrameCallbackMetadata {
  return {
    expectedDisplayTime: 0,
    height: 450,
    mediaTime,
    presentationTime: 0,
    presentedFrames: 1,
    width: 800,
  };
}

describe('createMediaObserver', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('discovers dynamic video elements, parses sniffed WebVTT payloads, and tracks fullscreen changes', async () => {
    const reports: Array<{
      hasVideo: boolean;
      isPlaying: boolean;
      isFullscreen: boolean;
      hasSubtitles: boolean;
    }> = [];
    const subtitleCuesCount: number[] = [];
    const timeUpdates: number[] = [];
    const seeks: number[] = [];

    const observer = createMediaObserver({
      onStateChange: (report) => reports.push(report),
      onCuesDiscovered: (cues) => subtitleCuesCount.push(cues.length),
      onTimeUpdate: (sec) => timeUpdates.push(sec),
      onSeeked: (sec) => seeks.push(sec),
    });

    observer.start();
    expect(reports[reports.length - 1]?.hasVideo).toBe(false);

    // Dynamically insert a video element (e.g. SPA player mount)
    const video = document.createElement('video');
    Object.defineProperty(video, 'paused', { value: false, configurable: true });
    Object.defineProperty(video, 'readyState', { value: 2, configurable: true });
    Object.defineProperty(video, 'currentTime', {
      value: 12.5,
      writable: true,
      configurable: true,
    });
    vi.spyOn(video, 'getBoundingClientRect').mockReturnValue({
      width: 800,
      height: 450,
      top: 0,
      left: 0,
      right: 800,
      bottom: 450,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    document.body.appendChild(video);

    await vi.waitFor(() => {
      expect(reports[reports.length - 1]?.hasVideo).toBe(true);
    });

    video.dispatchEvent(new Event('timeupdate'));
    expect(timeUpdates).toContain(12.5);

    video.currentTime = 45;
    video.dispatchEvent(new Event('seeked'));
    expect(seeks).toContain(45);

    // Simulate passive subtitle interception from page-hook
    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        data: {
          source: 'subpulse-page-hook',
          type: 'SUBTITLE_PAYLOAD',
          url: 'https://cdn.obscure.example/subs/en.vtt',
          contentType: 'text/vtt',
          body: 'WEBVTT\n\n00:01.000 --> 00:03.000\nWelcome aboard',
        },
      }),
    );

    expect(subtitleCuesCount).toEqual([1]);
    expect(reports[reports.length - 1]?.hasSubtitles).toBe(true);

    // Simulate entering fullscreen
    Object.defineProperty(document, 'fullscreenElement', {
      value: video,
      configurable: true,
    });
    document.dispatchEvent(new Event('fullscreenchange'));
    expect(reports[reports.length - 1]?.isFullscreen).toBe(true);

    Object.defineProperty(document, 'fullscreenElement', {
      value: null,
      configurable: true,
    });
    document.dispatchEvent(new Event('fullscreenchange'));
    expect(reports[reports.length - 1]?.isFullscreen).toBe(false);

    observer.dispose();
  });

  it('falls back to live player DOM captions when timedtext payload is absent and resets on VIDEO_NAVIGATION', async () => {
    const reports: Array<{ hasSubtitles: boolean }> = [];
    const liveTexts: string[] = [];
    let navResets = 0;

    const observer = createMediaObserver({
      onStateChange: (report) => reports.push({ hasSubtitles: report.hasSubtitles }),
      onCuesDiscovered: () => {},
      onTimeUpdate: () => {},
      onSeeked: () => {},
      onLiveCaptionText: (text) => liveTexts.push(text),
      onNavigationReset: () => {
        navResets += 1;
      },
    });

    observer.start();

    const container = document.createElement('div');
    container.className = 'ytp-caption-window-container';
    const seg1 = document.createElement('span');
    seg1.className = 'ytp-caption-segment';
    seg1.textContent = 'Hello from YouTube';
    const seg2 = document.createElement('span');
    seg2.className = 'ytp-caption-segment';
    seg2.textContent = 'DOM captions';
    container.append(seg1, seg2);
    document.body.appendChild(container);

    await vi.waitFor(() => {
      expect(liveTexts).toContain('Hello from YouTube DOM captions');
    });
    expect(reports[reports.length - 1]?.hasSubtitles).toBe(true);

    // Full timedtext arrives -> disables DOM fallback and keeps hasSubtitles=true
    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        data: {
          source: 'subpulse-page-hook',
          type: 'SUBTITLE_PAYLOAD',
          url: 'https://www.youtube.com/api/timedtext?v=test',
          contentType: 'text/vtt',
          body: 'WEBVTT\n\n00:01.000 --> 00:03.000\nTimed cue',
        },
      }),
    );

    seg1.textContent = 'Should not emit DOM caption once timedtext loaded';
    await new Promise((r) => setTimeout(r, 200));
    expect(liveTexts).not.toContain('Should not emit DOM caption once timedtext loaded DOM captions');

    // SPA navigation resets discovered cues and live DOM caption state
    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        data: {
          source: 'subpulse-page-hook',
          type: 'VIDEO_NAVIGATION',
          url: 'https://www.youtube.com/watch?v=next',
        },
      }),
    );
    expect(navResets).toBe(1);
    expect(reports[reports.length - 1]?.hasSubtitles).toBe(false);

    observer.dispose();
  });

  it('ignores YouTube tlang auto-translated tracks, replaces cues on language switch, and preserves incremental HLS VTT segment merges', () => {
    const discoveredSnapshots: string[][] = [];

    const observer = createMediaObserver({
      onStateChange: () => {},
      onCuesDiscovered: (cues) => discoveredSnapshots.push(cues.map((c) => c.text)),
      onTimeUpdate: () => {},
      onSeeked: () => {},
    });

    observer.start();

    const postJson3 = (url: string, text: string, tStartMs = 240, dDurationMs = 4000) => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: window,
          data: {
            source: 'subpulse-page-hook',
            type: 'SUBTITLE_PAYLOAD',
            url,
            contentType: 'application/json; charset=UTF-8',
            body: JSON.stringify({
              events: [{ tStartMs, dDurationMs, segs: [{ utf8: text }] }],
            }),
          },
        }),
      );
    };

    // 1. Source English ASR track arrives
    postJson3(
      'https://www.youtube.com/api/timedtext?v=abc&lang=en&kind=asr&fmt=json3',
      'Open AI is back',
    );
    expect(discoveredSnapshots).toEqual([['Open AI is back']]);

    // 2. Duplicate identical track payload must NOT trigger redundant discovery
    postJson3(
      'https://www.youtube.com/api/timedtext?v=abc&lang=en&kind=asr&fmt=json3',
      'Open AI is back',
    );
    expect(discoveredSnapshots).toHaveLength(1);

    // 3. YouTube auto-translated tlang=vi track must NOT interleave with original English track
    postJson3(
      'https://www.youtube.com/api/timedtext?v=abc&lang=en&tlang=vi&kind=asr&fmt=json3',
      'Open AI đã trở lại',
    );
    expect(discoveredSnapshots).toHaveLength(1);

    // 4. User switches source caption language to Japanese -> replaces cues cleanly
    postJson3(
      'https://www.youtube.com/api/timedtext?v=abc&lang=ja&fmt=json3',
      'こんにちは',
    );
    expect(discoveredSnapshots).toEqual([['Open AI is back'], ['こんにちは']]);

    // 5. Incremental non-overlapping HLS .vtt segments still merge cleanly on SPA reset
    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        data: {
          source: 'subpulse-page-hook',
          type: 'VIDEO_NAVIGATION',
          url: 'https://stream.example/watch/1',
        },
      }),
    );

    const postVtt = (url: string, start: string, end: string, text: string) => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: window,
          data: {
            source: 'subpulse-page-hook',
            type: 'SUBTITLE_PAYLOAD',
            url,
            contentType: 'text/vtt',
            body: `WEBVTT\n\n${start} --> ${end}\n${text}`,
          },
        }),
      );
    };

    postVtt('https://cdn.example/seg1.vtt', '00:01.000', '00:04.000', 'Segment one');
    postVtt('https://cdn.example/seg2.vtt', '00:05.000', '00:08.000', 'Segment two');
    expect(discoveredSnapshots[discoveredSnapshots.length - 1]).toEqual([
      'Segment one',
      'Segment two',
    ]);

    observer.dispose();
  });

  it('coalesces multiple MutationObserver callbacks via queueMicrotask instead of rescanning synchronously', async () => {
    const capturedCallbacks: MutationCallback[] = [];
    const RealMutationObserver = globalThis.MutationObserver;
    vi.spyOn(globalThis, 'MutationObserver').mockImplementation((cb) => {
      capturedCallbacks.push(cb);
      return new RealMutationObserver(cb);
    });

    const video1 = document.createElement('video');
    const video2 = document.createElement('video');
    const rectSpy = vi.spyOn(video1, 'getBoundingClientRect').mockReturnValue({
      width: 640,
      height: 360,
      top: 0,
      left: 0,
      right: 640,
      bottom: 360,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    vi.spyOn(video2, 'getBoundingClientRect').mockReturnValue({
      width: 320,
      height: 180,
      top: 0,
      left: 0,
      right: 320,
      bottom: 180,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    document.body.append(video1, video2);

    const observer = createMediaObserver({
      onStateChange: () => {},
      onCuesDiscovered: () => {},
      onTimeUpdate: () => {},
      onSeeked: () => {},
    });

    observer.start();
    expect(capturedCallbacks.length).toBeGreaterThanOrEqual(1);
    const moCallback = capturedCallbacks[0];
    expect(moCallback).toBeTypeOf('function');

    const callsPerScan = rectSpy.mock.calls.length;
    expect(callsPerScan).toBeGreaterThan(0);
    rectSpy.mockClear();

    const fakeObserver = new RealMutationObserver(() => {});
    // Trigger 5 callbacks synchronously before microtasks flush
    for (let i = 0; i < 5; i += 1) {
      moCallback?.([], fakeObserver);
    }

    // Must NOT have scanned synchronously inside MutationObserver callbacks
    expect(rectSpy).toHaveBeenCalledTimes(0);

    // Flush queued microtasks
    await new Promise<void>((resolve) => {
      queueMicrotask(resolve);
    });

    // All 5 callbacks coalesced into a single rescanMedia() call
    expect(rectSpy).toHaveBeenCalledTimes(callsPerScan);

    observer.dispose();
  });

  it('distinguishes YouTube tracks with identical lang via vssId and name', () => {
    const discoveredSnapshots: string[][] = [];

    const observer = createMediaObserver({
      onStateChange: () => {},
      onCuesDiscovered: (cues) => discoveredSnapshots.push(cues.map((c) => c.text)),
      onTimeUpdate: () => {},
      onSeeked: () => {},
    });

    observer.start();

    const postJson3 = (url: string, text: string) => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: window,
          data: {
            source: 'subpulse-page-hook',
            type: 'SUBTITLE_PAYLOAD',
            url,
            contentType: 'application/json; charset=UTF-8',
            body: JSON.stringify({
              events: [{ tStartMs: 1000, dDurationMs: 2500, segs: [{ utf8: text }] }],
            }),
          },
        }),
      );
    };

    // 1. Standard English track
    postJson3(
      'https://www.youtube.com/api/timedtext?v=vid1&lang=en&vssId=.en&name=English&fmt=json3',
      'Standard English line.',
    );
    // 2. Duplicate of identical vssId & name is ignored
    postJson3(
      'https://www.youtube.com/api/timedtext?v=vid1&lang=en&vssId=.en&name=English&fmt=json3',
      'Standard English line.',
    );
    // 3. Same lang=en but different vssId & name (SDH/CC) replaces cleanly
    postJson3(
      'https://www.youtube.com/api/timedtext?v=vid1&lang=en&vssId=.en.SDH&name=English%20(CC)&fmt=json3',
      'SDH English line.',
    );
    // 4. Same lang & vssId but different name also replaces cleanly
    postJson3(
      'https://www.youtube.com/api/timedtext?v=vid1&lang=en&vssId=.en.SDH&name=English%20Director&fmt=json3',
      'Director commentary line.',
    );

    expect(discoveredSnapshots).toEqual([
      ['Standard English line.'],
      ['SDH English line.'],
      ['Director commentary line.'],
    ]);

    observer.dispose();
  });

  it('skips m3u8 playlists cleanly and merges fragmented ASR json3 cues while leaving manual vtt/srt unmerged', () => {
    const discoveredSnapshots: Array<Array<{ startSec: number; endSec: number; text: string }>> = [];
    const reports: Array<{ hasSubtitles: boolean }> = [];

    const observer = createMediaObserver({
      onStateChange: (report) => reports.push({ hasSubtitles: report.hasSubtitles }),
      onCuesDiscovered: (cues) => discoveredSnapshots.push([...cues]),
      onTimeUpdate: () => {},
      onSeeked: () => {},
    });

    observer.start();

    const postPayload = (url: string, contentType: string, body: string) => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: window,
          data: {
            source: 'subpulse-page-hook',
            type: 'SUBTITLE_PAYLOAD',
            url,
            contentType,
            body,
          },
        }),
      );
    };

    // 1. m3u8 playlists (by URL extension or mpegurl MIME) must be skipped without mutating cues
    postPayload(
      'https://cdn.example/subs/en.vtt.m3u8',
      '',
      '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nseg1.vtt',
    );
    postPayload(
      'https://cdn.example/playlist',
      'application/vnd.apple.mpegurl',
      '#EXTM3U\n#EXTINF:4.0,\nseg2.vtt',
    );
    expect(discoveredSnapshots).toHaveLength(0);
    expect(reports[reports.length - 1]?.hasSubtitles).toBe(false);

    // 2. Multi-fragment YouTube kind=asr json3 merges into 1 sentence
    postPayload(
      'https://www.youtube.com/api/timedtext?v=asr1&lang=en&kind=asr&fmt=json3',
      'application/json; charset=UTF-8',
      JSON.stringify({
        events: [
          { tStartMs: 1000, dDurationMs: 800, segs: [{ utf8: 'Hello' }] },
          { tStartMs: 1850, dDurationMs: 750, segs: [{ utf8: 'everyone' }] },
          { tStartMs: 2650, dDurationMs: 750, segs: [{ utf8: 'welcome' }] },
          { tStartMs: 3450, dDurationMs: 750, segs: [{ utf8: 'back.' }] },
        ],
      }),
    );
    expect(discoveredSnapshots[0]).toEqual([
      { startSec: 1, endSec: 4.2, text: 'Hello everyone welcome back.' },
    ]);

    // 3. Fragmented json3 without kind=asr merges via looksLikeFragmentedAsr heuristic
    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        data: {
          source: 'subpulse-page-hook',
          type: 'VIDEO_NAVIGATION',
          url: 'https://www.youtube.com/watch?v=asr2',
        },
      }),
    );
    postPayload(
      'https://www.youtube.com/api/timedtext?v=asr2&lang=en&fmt=json3',
      'application/json',
      JSON.stringify({
        events: [
          { tStartMs: 2000, dDurationMs: 700, segs: [{ utf8: 'we' }] },
          { tStartMs: 2750, dDurationMs: 700, segs: [{ utf8: 'are' }] },
          { tStartMs: 3500, dDurationMs: 700, segs: [{ utf8: 'testing' }] },
          { tStartMs: 4250, dDurationMs: 700, segs: [{ utf8: 'live' }] },
          { tStartMs: 5000, dDurationMs: 700, segs: [{ utf8: 'captions' }] },
        ],
      }),
    );
    expect(discoveredSnapshots[1]).toEqual([
      { startSec: 2, endSec: 5.7, text: 'we are testing live captions' },
    ]);

    // 4. Manual .vtt and .srt tracks with short unpunctuated cues must NEVER be merged
    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        data: {
          source: 'subpulse-page-hook',
          type: 'VIDEO_NAVIGATION',
          url: 'https://movie.example/watch/1',
        },
      }),
    );
    postPayload(
      'https://movie.example/subs/en.vtt',
      'text/vtt',
      [
        'WEBVTT',
        '',
        '00:01.000 --> 00:01.700',
        'Wait',
        '',
        '00:01.800 --> 00:02.500',
        'Look',
        '',
        '00:02.600 --> 00:03.300',
        'Over',
        '',
        '00:03.400 --> 00:04.100',
        'There',
      ].join('\n'),
    );
    expect(discoveredSnapshots[2]).toHaveLength(4);
    expect(discoveredSnapshots[2]?.map((c) => c.text)).toEqual([
      'Wait',
      'Look',
      'Over',
      'There',
    ]);

    // Verify manual .srt with short unpunctuated cues also stays unmerged
    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        data: {
          source: 'subpulse-page-hook',
          type: 'VIDEO_NAVIGATION',
          url: 'https://movie.example/watch/2',
        },
      }),
    );
    postPayload(
      'https://movie.example/subs/en.srt',
      'application/x-subrip',
      [
        '1',
        '00:00:01,000 --> 00:00:01,700',
        'Run',
        '',
        '2',
        '00:00:01,800 --> 00:00:02,500',
        'Now',
        '',
        '3',
        '00:00:02,600 --> 00:00:03,300',
        'Dont',
        '',
        '4',
        '00:00:03,400 --> 00:00:04,100',
        'Stop',
      ].join('\n'),
    );
    expect(discoveredSnapshots[3]).toHaveLength(4);
    expect(discoveredSnapshots[3]?.map((c) => c.text)).toEqual([
      'Run',
      'Now',
      'Dont',
      'Stop',
    ]);

    // Verify m3u8 arriving AFTER cues are loaded also does not mutate allCues
    postPayload(
      'https://movie.example/subs/master.m3u8',
      'application/x-mpegurl',
      '#EXTM3U\n#EXTINF:4.0,\nen.vtt',
    );
    expect(discoveredSnapshots).toHaveLength(4);

    observer.dispose();
  });

  it('detects YouTube ad state flips via .ad-showing and .ad-interrupting and resets on navigation/dispose', async () => {
    const adStates: boolean[] = [];

    const player = document.createElement('div');
    player.className = 'html5-video-player';
    document.body.appendChild(player);

    const observer = createMediaObserver({
      onStateChange: () => {},
      onCuesDiscovered: () => {},
      onTimeUpdate: () => {},
      onSeeked: () => {},
      onAdStateChange: (isAdPlaying) => adStates.push(isAdPlaying),
    });

    observer.start();
    // Should not fire spuriously when no ad is playing at start
    expect(adStates).toEqual([]);

    // 1. Class toggle on existing player node triggers ad=true
    player.classList.add('ad-showing');
    await vi.waitFor(() => {
      expect(adStates).toEqual([true]);
    });

    // 2. Unrelated DOM mutation while ad remains active must NOT duplicate event
    const extra = document.createElement('div');
    document.body.appendChild(extra);
    await new Promise<void>((resolve) => {
      queueMicrotask(resolve);
    });
    expect(adStates).toEqual([true]);

    // 3. Removing ad-showing flips ad=false
    player.classList.remove('ad-showing');
    await vi.waitFor(() => {
      expect(adStates).toEqual([true, false]);
    });

    // 4. Child .ad-interrupting insertion flips ad=true, VIDEO_NAVIGATION resets to false
    const interrupting = document.createElement('div');
    interrupting.className = 'ad-interrupting';
    player.appendChild(interrupting);
    await vi.waitFor(() => {
      expect(adStates).toEqual([true, false, true]);
    });

    interrupting.remove();
    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        data: {
          source: 'subpulse-page-hook',
          type: 'VIDEO_NAVIGATION',
          url: 'https://www.youtube.com/watch?v=next-ad-test',
        },
      }),
    );
    expect(adStates).toEqual([true, false, true, false]);

    observer.dispose();

    // 5. After dispose, DOM ad mutations must not trigger callbacks
    player.classList.add('ad-showing');
    await new Promise((r) => setTimeout(r, 20));
    expect(adStates).toEqual([true, false, true, false]);

    // 6. If ad-showing is already active before start(), start() reports true immediately
    const initialAdStates: boolean[] = [];
    const preAdObserver = createMediaObserver({
      onStateChange: () => {},
      onCuesDiscovered: () => {},
      onTimeUpdate: () => {},
      onSeeked: () => {},
      onAdStateChange: (isAdPlaying) => initialAdStates.push(isAdPlaying),
    });
    preAdObserver.start();
    expect(initialAdStates).toEqual([true]);
    preAdObserver.dispose();
  });

  it('fires onNavigationReset even without prior subtitles (audio mode), deduplicates same-URL resets, and avoids collapsing non-YouTube timedtext URLs', () => {
    const navResets: number[] = [];
    const discoveredSnapshots: string[][] = [];

    const observer = createMediaObserver({
      onStateChange: () => {},
      onCuesDiscovered: (cues) => discoveredSnapshots.push(cues.map((c) => c.text)),
      onTimeUpdate: () => {},
      onSeeked: () => {},
      onNavigationReset: () => navResets.push(1),
    });

    observer.start();

    // Audio-only mode (no subtitles discovered yet): SPA navigation MUST still invoke onNavigationReset once
    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        data: {
          source: 'subpulse-page-hook',
          type: 'VIDEO_NAVIGATION',
          url: 'https://example.com/watch/audio-2',
        },
      }),
    );
    // Duplicate VIDEO_NAVIGATION for the exact same URL must NOT wipe freshly discovered state
    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        data: {
          source: 'subpulse-page-hook',
          type: 'VIDEO_NAVIGATION',
          url: 'https://example.com/watch/audio-2',
        },
      }),
    );
    expect(navResets).toHaveLength(1);

    // Non-YouTube player using /timedtext chunked URLs without v/lang params MUST merge Chunk 1 + Chunk 2
    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        data: {
          source: 'subpulse-page-hook',
          type: 'SUBTITLE_PAYLOAD',
          url: 'https://stream.example.com/timedtext/chunk1.vtt',
          contentType: 'text/vtt',
          body: 'WEBVTT\n\n00:01.000 --> 00:03.000\nChunk one',
        },
      }),
    );
    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        data: {
          source: 'subpulse-page-hook',
          type: 'SUBTITLE_PAYLOAD',
          url: 'https://stream.example.com/timedtext/chunk2.vtt',
          contentType: 'text/vtt',
          body: 'WEBVTT\n\n00:04.000 --> 00:06.000\nChunk two',
        },
      }),
    );

    expect(discoveredSnapshots[discoveredSnapshots.length - 1]).toEqual([
      'Chunk one',
      'Chunk two',
    ]);

    observer.dispose();
  });

  it('ignores hash and YouTube timestamp-only URL changes without wiping subtitles, while resetting on actual video changes', () => {
    const navResets: number[] = [];
    const reports: Array<{ hasSubtitles: boolean }> = [];

    const observer = createMediaObserver({
      onStateChange: (report) => reports.push({ hasSubtitles: report.hasSubtitles }),
      onCuesDiscovered: () => {},
      onTimeUpdate: () => {},
      onSeeked: () => {},
      onNavigationReset: () => navResets.push(1),
    });

    observer.start();

    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        data: {
          source: 'subpulse-page-hook',
          type: 'VIDEO_NAVIGATION',
          url: 'https://www.youtube.com/watch?v=abc123',
        },
      }),
    );
    expect(navResets).toHaveLength(1);

    // Load subtitles on video abc123
    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        data: {
          source: 'subpulse-page-hook',
          type: 'SUBTITLE_PAYLOAD',
          url: 'https://www.youtube.com/api/timedtext?v=abc123&lang=en&fmt=json3',
          contentType: 'application/json',
          body: JSON.stringify({
            events: [{ tStartMs: 1000, dDurationMs: 2500, segs: [{ utf8: 'Chapter one' }] }],
          }),
        },
      }),
    );
    expect(reports[reports.length - 1]?.hasSubtitles).toBe(true);

    // Clicking a timestamp link (&t=120s) or hash anchor (#comments) on the SAME video MUST NOT reset subtitles
    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        data: {
          source: 'subpulse-page-hook',
          type: 'VIDEO_NAVIGATION',
          url: 'https://www.youtube.com/watch?v=abc123&t=120s#comments',
        },
      }),
    );
    expect(navResets).toHaveLength(1);
    expect(reports[reports.length - 1]?.hasSubtitles).toBe(true);

    // Switching to a different video ID DOES trigger reset and clears stale subtitles
    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        data: {
          source: 'subpulse-page-hook',
          type: 'VIDEO_NAVIGATION',
          url: 'https://www.youtube.com/watch?v=def456',
        },
      }),
    );
    expect(navResets).toHaveLength(2);
    expect(reports[reports.length - 1]?.hasSubtitles).toBe(false);

    // Non-YouTube timestamp-only query params (?t=300, ?t=1m30s) MUST NOT reset subtitles
    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        data: {
          source: 'subpulse-page-hook',
          type: 'VIDEO_NAVIGATION',
          url: 'https://video.example/watch/42',
        },
      }),
    );
    expect(navResets).toHaveLength(3);
    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        data: {
          source: 'subpulse-page-hook',
          type: 'VIDEO_NAVIGATION',
          url: 'https://video.example/watch/42?t=300',
        },
      }),
    );
    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        data: {
          source: 'subpulse-page-hook',
          type: 'VIDEO_NAVIGATION',
          url: 'https://video.example/watch/42?t=1m30s',
        },
      }),
    );
    expect(navResets).toHaveLength(3);

    // Non-timestamp ?t= token values MUST still trigger navigation reset
    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        data: {
          source: 'subpulse-page-hook',
          type: 'VIDEO_NAVIGATION',
          url: 'https://video.example/watch?t=clipA',
        },
      }),
    );
    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        data: {
          source: 'subpulse-page-hook',
          type: 'VIDEO_NAVIGATION',
          url: 'https://video.example/watch?t=clipB',
        },
      }),
    );
    expect(navResets).toHaveLength(5);

    observer.dispose();
  });

  it('forwards VOD_HLS_MANIFEST messages and notifies onPrimaryMediaChange on durationchange and emptied events', async () => {
    const vodMessages: Array<Record<string, unknown>> = [];
    const mediaChanges: Array<HTMLMediaElement | null> = [];

    const video = document.createElement('video');
    vi.spyOn(video, 'getBoundingClientRect').mockReturnValue({
      width: 640,
      height: 360,
      top: 0,
      left: 0,
      right: 640,
      bottom: 360,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    document.body.appendChild(video);

    const observer = createMediaObserver({
      onStateChange: () => {},
      onCuesDiscovered: () => {},
      onTimeUpdate: () => {},
      onSeeked: () => {},
      onPrimaryMediaChange: (m) => mediaChanges.push(m),
      onPageHookVodMessage: (data) => vodMessages.push(data),
    });

    observer.start();
    const initialCount = mediaChanges.length;
    expect(initialCount).toBeGreaterThanOrEqual(1);

    video.dispatchEvent(new Event('durationchange'));
    expect(mediaChanges.length).toBe(initialCount + 1);

    video.dispatchEvent(new Event('emptied'));
    expect(mediaChanges.length).toBe(initialCount + 2);

    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        data: {
          source: 'subpulse-page-hook',
          type: 'VOD_HLS_MANIFEST',
          manifest: {
            url: 'https://cdn.example/hls/master.m3u8',
            isMaster: true,
            hasEndList: false,
            hasEncryptionKey: false,
            isSubtitlePlaylist: false,
          },
        },
      }),
    );

    expect(vodMessages).toHaveLength(1);
    expect(vodMessages[0]?.type).toBe('VOD_HLS_MANIFEST');

    observer.dispose();

    // After dispose, durationchange must NOT trigger callbacks
    const countAfterDispose = mediaChanges.length;
    video.dispatchEvent(new Event('durationchange'));
    expect(mediaChanges.length).toBe(countAfterDispose);
  });

  it('syncs onTimeUpdate via requestVideoFrameCallback while playing and cancels on pause, ended, emptied, and dispose', async () => {
    const timeUpdates: number[] = [];
    let paused = false;
    let ended = false;
    let nextHandle = 1;
    const pendingCallbacks = new Map<number, VideoFrameRequestCallback>();
    const cancelledHandles: number[] = [];

    const video = document.createElement('video');
    Object.defineProperty(video, 'paused', { get: () => paused, configurable: true });
    Object.defineProperty(video, 'ended', { get: () => ended, configurable: true });
    Object.defineProperty(video, 'currentTime', {
      value: 1,
      writable: true,
      configurable: true,
    });
    vi.spyOn(video, 'getBoundingClientRect').mockReturnValue({
      width: 800,
      height: 450,
      top: 0,
      left: 0,
      right: 800,
      bottom: 450,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    const requestVideoFrameCallbackSpy = vi.fn((cb: VideoFrameRequestCallback): number => {
      const handle = nextHandle;
      nextHandle += 1;
      pendingCallbacks.set(handle, (now, metadata) => {
        pendingCallbacks.delete(handle);
        cb(now, metadata);
      });
      return handle;
    });
    const cancelVideoFrameCallbackSpy = vi.fn((handle: number): void => {
      cancelledHandles.push(handle);
      pendingCallbacks.delete(handle);
    });
    Object.defineProperty(video, 'requestVideoFrameCallback', {
      value: requestVideoFrameCallbackSpy,
      configurable: true,
    });
    Object.defineProperty(video, 'cancelVideoFrameCallback', {
      value: cancelVideoFrameCallbackSpy,
      configurable: true,
    });
    document.body.appendChild(video);

    const observer = createMediaObserver({
      onStateChange: () => {},
      onCuesDiscovered: () => {},
      onTimeUpdate: (sec) => timeUpdates.push(sec),
      onSeeked: () => {},
    });

    observer.start();

    // Attaching an already-playing video immediately starts the frame callback loop
    expect(requestVideoFrameCallbackSpy).toHaveBeenCalledTimes(1);
    expect(pendingCallbacks.size).toBe(1);
    const firstEntry = [...pendingCallbacks.entries()][0];
    expect(firstEntry).toBeDefined();
    const firstHandle = firstEntry?.[0] ?? -1;
    const firstCb = firstEntry?.[1];

    // Invoking the presented-frame callback emits exact mediaTime and requeues next frame
    firstCb?.(100, makeVideoFrameMetadata(7.3));
    expect(timeUpdates).toContain(7.3);
    expect(requestVideoFrameCallbackSpy).toHaveBeenCalledTimes(2);
    expect(pendingCallbacks.has(firstHandle)).toBe(false);
    const secondEntry = [...pendingCallbacks.entries()][0];
    const secondHandle = secondEntry?.[0] ?? -1;
    const secondCb = secondEntry?.[1];

    // Pausing cancels the pending frame callback and stops the loop
    paused = true;
    video.dispatchEvent(new Event('pause'));
    expect(cancelVideoFrameCallbackSpy).toHaveBeenCalledWith(secondHandle);

    // Stale callback firing after pause must not emit or requeue
    secondCb?.(120, makeVideoFrameMetadata(8.0));
    expect(timeUpdates).not.toContain(8.0);
    expect(requestVideoFrameCallbackSpy).toHaveBeenCalledTimes(2);

    // Resuming restarts the frame callback loop
    paused = false;
    video.dispatchEvent(new Event('play'));
    expect(requestVideoFrameCallbackSpy).toHaveBeenCalledTimes(3);
    const thirdEntry = [...pendingCallbacks.entries()][0];
    const thirdCb = thirdEntry?.[1];
    thirdCb?.(140, makeVideoFrameMetadata(9.25));
    expect(timeUpdates).toContain(9.25);

    // Ended event stops the loop and cancels pending callback
    const fourthEntry = [...pendingCallbacks.entries()][0];
    const fourthHandle = fourthEntry?.[0] ?? -1;
    ended = true;
    video.dispatchEvent(new Event('ended'));
    expect(cancelVideoFrameCallbackSpy).toHaveBeenCalledWith(fourthHandle);

    // Emptied event also cancels any pending loop when playing
    ended = false;
    paused = false;
    video.dispatchEvent(new Event('play'));
    const fifthEntry = [...pendingCallbacks.entries()][0];
    const fifthHandle = fifthEntry?.[0] ?? -1;
    video.dispatchEvent(new Event('emptied'));
    expect(cancelVideoFrameCallbackSpy).toHaveBeenCalledWith(fifthHandle);

    // Dispose cancels active loop and suppresses late callbacks
    video.dispatchEvent(new Event('play'));
    const sixthEntry = [...pendingCallbacks.entries()][0];
    const sixthHandle = sixthEntry?.[0] ?? -1;
    const sixthCb = sixthEntry?.[1];
    observer.dispose();
    expect(cancelVideoFrameCallbackSpy).toHaveBeenCalledWith(sixthHandle);
    const countBeforeLate = timeUpdates.length;
    sixthCb?.(200, makeVideoFrameMetadata(12.0));
    expect(timeUpdates).toHaveLength(countBeforeLate);
  });
});
