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

    // Feed two 20ms frames -> 40ms binary batch
    adapter.pushPcmFrame?.(new Int16Array(320).fill(100), 5000);
    adapter.pushPcmFrame?.(new Int16Array(320).fill(100), 5020);
    expect(fake.sent).toHaveLength(1);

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
      latencyMs: 420,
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
    adapter.close();
  });
});
