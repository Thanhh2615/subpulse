import { describe, expect, it, vi } from 'vitest';
import { createDeepgramLiveAdapter } from '../src/providers/deepgram-live';
import type { TranslateOptions } from '../src/providers/text-translator';
import type { ProviderEvent, WebSocketLike } from '../src/providers/types';

function createFakeWs() {
  const sent: Array<string | ArrayBufferLike | ArrayBufferView> = [];
  let closed = false;
  const ws: WebSocketLike = {
    readyState: 1,
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send(data) {
      sent.push(data);
    },
    close() {
      closed = true;
      ws.onclose?.({ code: 1000 });
    },
  };
  return {
    ws,
    sent,
    isClosed: () => closed,
    emitOpen: () => ws.onopen?.({}),
    emitMessage: (payload: unknown) =>
      ws.onmessage?.({ data: JSON.stringify(payload) }),
  };
}

function createDeferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
} {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('createDeepgramLiveAdapter', () => {
  it('connects with token subprotocol, stabilizes interim prefixes incrementally, and commits finals', async () => {
    const fake = createFakeWs();
    let capturedUrl = '';
    let capturedProtocols: string | string[] | undefined;
    let now = 5000;
    const events: ProviderEvent[] = [];

    const translateCalls: TranslateOptions[] = [];
    const translateBatch = vi.fn(
      async (items: readonly string[], options: TranslateOptions) => {
        translateCalls.push(options);
        return items.map((text) => `VI:${text}`);
      },
    );

    const adapter = createDeepgramLiveAdapter({
      apiKey: 'dg-secret',
      sourceLang: 'en',
      targetLang: 'vi',
      translationContext: {
        promptPreset: 'cinema',
        customSystemPrompt: 'Keep callsigns intact.',
        glossaryText: 'Valkyrie = Valkyrie',
        autoPageContext: true,
        contextWindowSize: 4,
      },
      translator: { translateBatch },
      nowMs: () => now,
      wsFactory: (url, protocols) => {
        capturedUrl = url;
        capturedProtocols = protocols;
        queueMicrotask(() => fake.emitOpen());
        return fake.ws;
      },
    });

    await adapter.connect({ onEvent: (e) => events.push(e) });
    expect(capturedUrl).toContain('encoding=linear16');
    expect(capturedUrl).toContain('interim_results=true');
    expect(capturedProtocols).toEqual(['token', 'dg-secret']);

    // Feed two 20ms frames -> each 20ms frame dispatches immediately without client batch lag
    adapter.pushPcmFrame?.(new Int16Array(320).fill(100), 5000);
    adapter.pushPcmFrame?.(new Int16Array(320).fill(100), 5020);
    expect(fake.sent).toHaveLength(2);

    // Two interims stabilize "Hold the" -> triggers incremental translation
    now = 5280;
    fake.emitMessage({
      is_final: false,
      channel: { alternatives: [{ transcript: 'Hold the door' }] },
    });
    fake.emitMessage({
      is_final: false,
      channel: { alternatives: [{ transcript: 'Hold the line' }] },
    });

    await vi.waitFor(() => {
      expect(events.some((e) => e.kind === 'interim')).toBe(true);
    });

    const interim = events.find((e) => e.kind === 'interim');
    expect(interim).toMatchObject({
      kind: 'interim',
      originalText: 'Hold the line',
      translatedText: 'VI:Hold the',
      telemetryMode: 'LIVE',
    });

    // Final utterance commits complete sentence
    now = 5420;
    fake.emitMessage({
      is_final: true,
      speech_final: true,
      channel: { alternatives: [{ transcript: 'Hold the line please' }] },
    });

    await vi.waitFor(() => {
      expect(events.some((e) => e.kind === 'final')).toBe(true);
    });

    const finalEv = events.find((e) => e.kind === 'final');
    expect(finalEv).toMatchObject({
      kind: 'final',
      originalText: 'Hold the line please',
      translatedText: 'VI:Hold the line please',
      latencyMs: 400,
      telemetryMode: 'LIVE',
    });

    // Second utterance receives bilingual contextPairs from first final
    fake.emitMessage({
      is_final: true,
      speech_final: true,
      channel: { alternatives: [{ transcript: 'Valkyrie ready.' }] },
    });
    await vi.waitFor(() => {
      expect(events.filter((e) => e.kind === 'final')).toHaveLength(2);
    });
    const lastTranslateCall = translateCalls[translateCalls.length - 1];
    expect(lastTranslateCall?.contextPairs).toEqual([
      { original: 'Hold the line please', translated: 'VI:Hold the line please' },
    ]);
    expect(lastTranslateCall?.translationContext?.glossaryText).toContain('Valkyrie');

    adapter.close();
    expect(fake.isClosed()).toBe(true);
  });

  it('coalesces rapid interims while translation is in-flight to run only #1 and latest #3', async () => {
    const fake = createFakeWs();
    const events: ProviderEvent[] = [];
    const translatedInputs: string[][] = [];
    const deferred = createDeferred<string[]>();

    const translateBatch = vi.fn(async (items: readonly string[]) => {
      translatedInputs.push([...items]);
      if (translatedInputs.length === 1) {
        return deferred.promise;
      }
      return items.map((text) => `VI:${text}`);
    });

    const adapter = createDeepgramLiveAdapter({
      apiKey: 'dg-secret',
      sourceLang: 'en',
      targetLang: 'vi',
      translator: { translateBatch },
      wsFactory: () => {
        queueMicrotask(() => fake.emitOpen());
        return fake.ws;
      },
    });

    await adapter.connect({ onEvent: (e) => events.push(e) });

    // Trigger stabilized interim #1 -> in-flight
    fake.emitMessage({
      is_final: false,
      channel: { alternatives: [{ transcript: 'One two alpha' }] },
    });
    fake.emitMessage({
      is_final: false,
      channel: { alternatives: [{ transcript: 'One two beta' }] },
    });
    expect(translateBatch).toHaveBeenCalledTimes(1);

    // Trigger stabilized interim #2 while #1 is still in-flight (queued, then superseded)
    fake.emitMessage({
      is_final: false,
      channel: { alternatives: [{ transcript: 'One two three gamma' }] },
    });
    fake.emitMessage({
      is_final: false,
      channel: { alternatives: [{ transcript: 'One two three delta' }] },
    });

    // Trigger stabilized interim #3 while #1 is still in-flight (overwrites #2)
    fake.emitMessage({
      is_final: false,
      channel: { alternatives: [{ transcript: 'One two three four epsilon' }] },
    });
    fake.emitMessage({
      is_final: false,
      channel: { alternatives: [{ transcript: 'One two three four zeta' }] },
    });
    expect(translateBatch).toHaveBeenCalledTimes(1);

    // Resolve call #1 -> dequeues latest #3 and skips obsolete #2
    deferred.resolve(['VI:One two']);

    await vi.waitFor(() => {
      expect(events.filter((e) => e.kind === 'interim')).toHaveLength(2);
    });

    expect(translateBatch).toHaveBeenCalledTimes(2);
    expect(translatedInputs).toEqual([['One two'], ['One two three four']]);

    const interims = events.filter(
      (e): e is Extract<ProviderEvent, { readonly kind: 'interim' }> =>
        e.kind === 'interim',
    );
    expect(interims[0]).toMatchObject({
      originalText: 'One two beta',
      translatedText: 'VI:One two',
    });
    expect(interims[1]).toMatchObject({
      originalText: 'One two three four zeta',
      translatedText: 'VI:One two three four',
    });

    adapter.close();
  });

  it('drops pending interim when isFinal arrives before in-flight translation completes', async () => {
    const fake = createFakeWs();
    const events: ProviderEvent[] = [];
    const translatedInputs: string[][] = [];
    const deferred = createDeferred<string[]>();

    const translateBatch = vi.fn(async (items: readonly string[]) => {
      translatedInputs.push([...items]);
      if (translatedInputs.length === 1) {
        return deferred.promise;
      }
      return items.map((text) => `VI:${text}`);
    });

    const adapter = createDeepgramLiveAdapter({
      apiKey: 'dg-secret',
      sourceLang: 'en',
      targetLang: 'vi',
      translator: { translateBatch },
      wsFactory: () => {
        queueMicrotask(() => fake.emitOpen());
        return fake.ws;
      },
    });

    await adapter.connect({ onEvent: (e) => events.push(e) });

    // Start interim #1 in-flight, queue pending interim #2
    fake.emitMessage({
      is_final: false,
      channel: { alternatives: [{ transcript: 'Hold on now' }] },
    });
    fake.emitMessage({
      is_final: false,
      channel: { alternatives: [{ transcript: 'Hold on please' }] },
    });
    fake.emitMessage({
      is_final: false,
      channel: { alternatives: [{ transcript: 'Hold on right now' }] },
    });
    fake.emitMessage({
      is_final: false,
      channel: { alternatives: [{ transcript: 'Hold on right away' }] },
    });

    // Final arrives before #1 resolves -> clears pendingInterim and translates final
    fake.emitMessage({
      is_final: true,
      speech_final: true,
      channel: { alternatives: [{ transcript: 'Hold on right away sir' }] },
    });

    deferred.resolve(['VI:Hold on']);

    await vi.waitFor(() => {
      expect(events.some((e) => e.kind === 'final')).toBe(true);
    });

    expect(translatedInputs).toEqual([['Hold on'], ['Hold on right away sir']]);
    expect(events.filter((e) => e.kind === 'interim')).toHaveLength(0);

    adapter.close();
  });

  it('does not leak previous utterance lastStableTranslated into the next utterance and reports unexpected disconnects', async () => {
    const fake = createFakeWs();
    const events: ProviderEvent[] = [];
    let callIdx = 0;

    const translateBatch = vi.fn(async (items: readonly string[]) => {
      callIdx += 1;
      if (callIdx === 1) {
        return ['VI:Old utterance stable'];
      }
      if (callIdx === 2) {
        return ['VI:Old utterance full'];
      }
      // Next utterance final returns empty translation -> must fall back to its OWN original text, NOT Old utterance stable!
      return [''];
    });

    const adapter = createDeepgramLiveAdapter({
      apiKey: 'dg-secret',
      sourceLang: 'en',
      targetLang: 'vi',
      translator: { translateBatch },
      wsFactory: () => {
        queueMicrotask(() => fake.emitOpen());
        return fake.ws;
      },
    });

    await adapter.connect({ onEvent: (e) => events.push(e) });

    // Utterance 1 stabilizes an interim then finalizes
    fake.emitMessage({
      is_final: false,
      channel: { alternatives: [{ transcript: 'Old utterance alpha' }] },
    });
    fake.emitMessage({
      is_final: false,
      channel: { alternatives: [{ transcript: 'Old utterance beta' }] },
    });
    await vi.waitFor(() => {
      expect(events.some((e) => e.kind === 'interim')).toBe(true);
    });
    fake.emitMessage({
      is_final: true,
      speech_final: true,
      channel: { alternatives: [{ transcript: 'Old utterance complete' }] },
    });
    await vi.waitFor(() => {
      expect(events.filter((e) => e.kind === 'final')).toHaveLength(1);
    });

    // Utterance 2 finalizes with empty translator output -> must NOT reuse Utterance 1's lastStableTranslated!
    fake.emitMessage({
      is_final: true,
      speech_final: true,
      channel: { alternatives: [{ transcript: 'Brand new sentence' }] },
    });
    await vi.waitFor(() => {
      expect(events.filter((e) => e.kind === 'final')).toHaveLength(2);
    });
    const finals = events.filter(
      (e): e is Extract<ProviderEvent, { readonly kind: 'interim' | 'final' }> =>
        e.kind === 'final',
    );
    expect(finals[1]?.translatedText).toBe('Brand new sentence');

    // Unexpected server close (1011 / 1006) notifies HUD instead of silently dying
    fake.ws.onclose?.({ code: 1011, reason: 'Audio timeout' });
    expect(events.some((e) => e.kind === 'error' && e.code === 'CONNECTION_ERROR')).toBe(true);

    adapter.close();
  });

  it('passes configured endpointingMs cleanly into Deepgram WebSocket query params', async () => {
    const fake = createFakeWs();
    let capturedUrl = '';
    const adapter = createDeepgramLiveAdapter({
      apiKey: 'dg-secret',
      sourceLang: 'en',
      targetLang: 'vi',
      endpointingMs: 560,
      translator: { translateBatch: vi.fn(async (items) => [...items]) },
      wsFactory: (url) => {
        capturedUrl = url;
        queueMicrotask(() => fake.emitOpen());
        return fake.ws;
      },
    });
    await adapter.connect({ onEvent: vi.fn() });
    expect(capturedUrl).toContain('endpointing=560');
    expect(capturedUrl).toContain('model=nova-3');
    expect(capturedUrl).toContain('no_delay=true');
    expect(capturedUrl).toContain('utterance_end_ms=1680');
    adapter.close();
  });

  it('uses language=multi for auto mode, finalizes pending speech on UtteranceEnd after quiet gap, and triggers speculative draft on 4+ uninterrupted words', async () => {
    const fake = createFakeWs();
    let capturedUrl = '';
    let now = 1000;
    const events: ProviderEvent[] = [];
    const translateBatch = vi.fn(async (items: readonly string[]) =>
      items.map((text) => `VI:${text}`),
    );

    const adapter = createDeepgramLiveAdapter({
      apiKey: 'dg-secret',
      sourceLang: 'auto',
      targetLang: 'vi',
      endpointingMs: 240,
      nowMs: () => now,
      translator: { translateBatch },
      wsFactory: (url) => {
        capturedUrl = url;
        queueMicrotask(() => fake.emitOpen());
        return fake.ws;
      },
    });
    await adapter.connect({ onEvent: (e) => events.push(e) });

    const parsed = new URL(capturedUrl);
    expect(parsed.searchParams.get('model')).toBe('nova-3');
    expect(parsed.searchParams.get('language')).toBe('multi');
    expect(parsed.searchParams.has('detect_language')).toBe(false);
    expect(parsed.searchParams.get('no_delay')).toBe('true');
    expect(parsed.searchParams.get('utterance_end_ms')).toBe('1000');

    // First interim has 4+ words -> triggers speculative draft immediately without waiting for second interim
    fake.emitMessage({
      is_final: false,
      channel: {
        alternatives: [{ transcript: 'So today we are going to build' }],
      },
    });
    await vi.waitFor(() => {
      expect(events.some((e) => e.kind === 'interim')).toBe(true);
    });
    expect(events.find((e) => e.kind === 'interim')).toMatchObject({
      kind: 'interim',
      translatedText: 'VI:So today we are going to',
    });

    // Premature UtteranceEnd right after interim (< 700ms) is ignored to prevent duplicate finals
    now = 1300;
    fake.emitMessage({ type: 'UtteranceEnd' });
    await Promise.resolve();
    expect(events.some((e) => e.kind === 'final')).toBe(false);

    // BGM prevents VAD speech_final; after >= 700ms quiet gap, UtteranceEnd flushes pending speech cleanly
    now = 1800;
    fake.emitMessage({ type: 'UtteranceEnd' });
    await vi.waitFor(() => {
      expect(events.some((e) => e.kind === 'final')).toBe(true);
    });
    expect(events.find((e) => e.kind === 'final')).toMatchObject({
      kind: 'final',
      originalText: 'So today we are going to build',
      translatedText: 'VI:So today we are going to build',
    });

    adapter.close();
  });

  it('aborts superseded interim on new final, adopts matching in-flight interim, prevents out-of-order overwrites, and bounds rapid backlog', async () => {
    const fake = createFakeWs();
    const events: ProviderEvent[] = [];
    const signals: Array<AbortSignal | undefined> = [];
    const deferreds = [
      createDeferred<string[]>(),
      createDeferred<string[]>(),
      createDeferred<string[]>(),
      createDeferred<string[]>(),
    ];
    let callIdx = 0;

    const translateBatch = vi.fn(
      async (items: readonly string[], options: TranslateOptions) => {
        const idx = callIdx;
        callIdx += 1;
        signals.push(options.signal);
        const pending = deferreds[idx];
        if (pending) {
          return pending.promise;
        }
        return items.map((t) => `VI:${t}`);
      },
    );

    const adapter = createDeepgramLiveAdapter({
      apiKey: 'dg-secret',
      sourceLang: 'en',
      targetLang: 'vi',
      translator: { translateBatch },
      wsFactory: () => {
        queueMicrotask(() => fake.emitOpen());
        return fake.ws;
      },
    });
    await adapter.connect({ onEvent: (e) => events.push(e) });

    // 1) In-flight interim gets aborted when final arrives with different text
    fake.emitMessage({
      is_final: false,
      channel: { alternatives: [{ transcript: 'Hold the door' }] },
    });
    fake.emitMessage({
      is_final: false,
      channel: { alternatives: [{ transcript: 'Hold the line' }] },
    });
    expect(translateBatch).toHaveBeenCalledTimes(1);

    fake.emitMessage({
      is_final: true,
      speech_final: true,
      channel: { alternatives: [{ transcript: 'First final sentence' }] },
    });
    expect(signals[0]?.aborted).toBe(true);

    // 2) Rapid continuous finals: Final #2 & #3 arrive while #1 is slow -> #1 aborted when #3 arrives, #4 overwrites queued #3
    fake.emitMessage({
      is_final: true,
      speech_final: true,
      channel: { alternatives: [{ transcript: 'Second final sentence' }] },
    });
    fake.emitMessage({
      is_final: true,
      speech_final: true,
      channel: { alternatives: [{ transcript: 'Third dropped sentence' }] },
    });
    fake.emitMessage({
      is_final: true,
      speech_final: true,
      channel: { alternatives: [{ transcript: 'Fourth latest sentence' }] },
    });

    // Slot 1 (Final #1) was aborted when backlog exceeded 2 concurrent finals
    expect(signals[1]?.aborted).toBe(true);
    deferreds[1]?.resolve(['VI:First final sentence']);
    deferreds[2]?.resolve(['VI:Second final sentence']);
    deferreds[3]?.resolve(['VI:Fourth latest sentence']);

    await vi.waitFor(() => {
      expect(events.filter((e) => e.kind === 'final').length).toBeGreaterThanOrEqual(2);
    });

    const finals = events.filter(
      (e): e is Extract<ProviderEvent, { readonly kind: 'interim' | 'final' }> =>
        e.kind === 'final',
    );
    expect(finals.some((f) => f.originalText === 'First final sentence')).toBe(false);
    expect(finals.some((f) => f.originalText === 'Third dropped sentence')).toBe(false);
    expect(finals[finals.length - 1]).toMatchObject({
      originalText: 'Fourth latest sentence',
      translatedText: 'VI:Fourth latest sentence',
    });

    // 3) Matching in-flight interim is adopted by final without a redundant duplicate HTTP request
    const callsBeforeAdopt = translateBatch.mock.calls.length;
    fake.emitMessage({
      is_final: false,
      channel: { alternatives: [{ transcript: 'Welcome back everyone' }] },
    });
    fake.emitMessage({
      is_final: false,
      channel: { alternatives: [{ transcript: 'Welcome back everyone' }] },
    });
    fake.emitMessage({
      is_final: true,
      speech_final: true,
      channel: { alternatives: [{ transcript: 'Welcome back everyone.' }] },
    });
    await vi.waitFor(() => {
      expect(
        events.some(
          (e) => e.kind === 'final' && e.originalText === 'Welcome back everyone.',
        ),
      ).toBe(true);
    });
    expect(translateBatch.mock.calls.length).toBe(callsBeforeAdopt + 1);

    adapter.close();
  });

  it('streams progressive translateStream tokens into interim events and sends KeepAlive during silent intervals', async () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeWs();
      const events: ProviderEvent[] = [];
      let now = 1000;

      const translateStream = vi.fn(
        async (
          _text: string,
          _options: TranslateOptions,
          onPartial?: (partial: string) => void,
        ) => {
          onPartial?.('Xin');
          onPartial?.('Xin chào bạn');
          return 'Xin chào bạn';
        },
      );

      const adapter = createDeepgramLiveAdapter({
        apiKey: 'dg-secret',
        sourceLang: 'en',
        targetLang: 'vi',
        nowMs: () => now,
        translator: {
          translateBatch: vi.fn(async (items) => [...items]),
          translateStream,
        },
        wsFactory: () => {
          queueMicrotask(() => fake.emitOpen());
          return fake.ws;
        },
      });
      await adapter.connect({ onEvent: (e) => events.push(e) });

      fake.emitMessage({
        is_final: true,
        speech_final: true,
        channel: { alternatives: [{ transcript: 'Hello friend' }] },
      });
      await vi.waitFor(() => {
        expect(events.some((e) => e.kind === 'final')).toBe(true);
      });

      const interims = events.filter(
        (e): e is Extract<ProviderEvent, { readonly kind: 'interim' | 'final' }> =>
          e.kind === 'interim',
      );
      expect(interims.map((e) => e.translatedText)).toEqual(['Xin', 'Xin chào bạn']);
      expect(events.find((e) => e.kind === 'final')).toMatchObject({
        originalText: 'Hello friend',
        translatedText: 'Xin chào bạn',
      });

      // Idle period triggers KeepAlive JSON frame to avoid 1011 Audio timeout
      now = 9000;
      await vi.advanceTimersByTimeAsync(7500);
      expect(fake.sent).toContain(JSON.stringify({ type: 'KeepAlive' }));

      adapter.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('commits completed sentences early during long uninterrupted interims, skips abbreviations, and translates only the remaining delta on final', async () => {
    const fake = createFakeWs();
    const events: ProviderEvent[] = [];
    const translatedInputs: string[] = [];

    const translateBatch = vi.fn(async (items: readonly string[]) => {
      translatedInputs.push(...items);
      return items.map((text) => `VI:${text}`);
    });

    const adapter = createDeepgramLiveAdapter({
      apiKey: 'dg-secret',
      sourceLang: 'en',
      targetLang: 'vi',
      translator: { translateBatch },
      wsFactory: () => {
        queueMicrotask(() => fake.emitOpen());
        return fake.ws;
      },
    });
    await adapter.connect({ onEvent: (e) => events.push(e) });

    // Abbreviations like "Dr." must NOT trigger premature sentence split
    fake.emitMessage({
      is_final: false,
      channel: { alternatives: [{ transcript: 'Welcome back Dr. Smith today we' }] },
    });
    fake.emitMessage({
      is_final: false,
      channel: { alternatives: [{ transcript: 'Welcome back Dr. Smith today we study' }] },
    });
    await vi.waitFor(() => {
      expect(events.some((e) => e.kind === 'interim')).toBe(true);
    });
    expect(events.filter((e) => e.kind === 'final')).toHaveLength(0);

    // Finalize the abbreviation utterance cleanly
    fake.emitMessage({
      is_final: true,
      speech_final: true,
      channel: { alternatives: [{ transcript: 'Welcome back Dr. Smith today we study.' }] },
    });
    await vi.waitFor(() => {
      expect(events.filter((e) => e.kind === 'final')).toHaveLength(1);
    });

    // Long run-on multi-sentence utterance without pause:
    // Interim 1 + 2 stabilize "Welcome back to another AI video." while speaker moves into sentence 2
    translatedInputs.length = 0;
    fake.emitMessage({
      is_final: false,
      channel: {
        alternatives: [
          { transcript: 'Welcome back to another AI video. In this one I' },
        ],
      },
    });
    fake.emitMessage({
      is_final: false,
      channel: {
        alternatives: [
          { transcript: 'Welcome back to another AI video. In this one I wanna talk' },
        ],
      },
    });

    await vi.waitFor(() => {
      expect(events.filter((e) => e.kind === 'final')).toHaveLength(2);
    });
    const earlyFinal = events
      .filter((e): e is Extract<ProviderEvent, { readonly kind: 'final' }> => e.kind === 'final')
      .at(-1);
    expect(earlyFinal).toMatchObject({
      originalText: 'Welcome back to another AI video.',
      translatedText: 'VI:Welcome back to another AI video.',
    });

    // When Deepgram eventually commits the full utterance, ONLY the delta tail is translated!
    fake.emitMessage({
      is_final: true,
      speech_final: true,
      channel: {
        alternatives: [
          {
            transcript:
              'Welcome back to another AI video. In this one I wanna talk about audio.',
          },
        ],
      },
    });

    await vi.waitFor(() => {
      expect(events.filter((e) => e.kind === 'final')).toHaveLength(3);
    });
    const tailFinal = events
      .filter((e): e is Extract<ProviderEvent, { readonly kind: 'final' }> => e.kind === 'final')
      .at(-1);
    expect(tailFinal).toMatchObject({
      originalText: 'In this one I wanna talk about audio.',
      translatedText: 'VI:In this one I wanna talk about audio.',
    });
    expect(
      translatedInputs.some((t) =>
        t.includes('Welcome back to another AI video. In this one I wanna talk about audio.'),
      ),
    ).toBe(false);

    // If ASR later revises a word inside an already early-committed sentence, must NOT loop-commit duplicates
    fake.emitMessage({
      is_final: false,
      channel: { alternatives: [{ transcript: 'First sentence is done. Second part begins' }] },
    });
    fake.emitMessage({
      is_final: false,
      channel: { alternatives: [{ transcript: 'First sentence is done. Second part begins now' }] },
    });
    await vi.waitFor(() => {
      expect(events.filter((e) => e.kind === 'final')).toHaveLength(4);
    });
    // ASR revises "done" -> "finished" across 2 more interims: must NOT re-emit another early final
    fake.emitMessage({
      is_final: false,
      channel: { alternatives: [{ transcript: 'First sentence is finished. Second part begins now here' }] },
    });
    fake.emitMessage({
      is_final: false,
      channel: { alternatives: [{ transcript: 'First sentence is finished. Second part begins now here today' }] },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(events.filter((e) => e.kind === 'final')).toHaveLength(4);

    adapter.close();
  });
});
