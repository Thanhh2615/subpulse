import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLocalCompanionAdapter } from '../src/providers/local-companion';
import type { TranslateOptions } from '../src/providers/text-translator';
import type { ProviderEvent, WebSocketLike } from '../src/providers/types';

function createFakeWs() {
  const sent: Array<string | ArrayBufferLike | ArrayBufferView> = [];
  const ws: WebSocketLike = {
    readyState: 1,
    binaryType: 'blob',
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send(data) {
      sent.push(data);
    },
    close() {
      ws.onclose?.({ code: 1000 });
    },
  };
  return {
    ws,
    sent,
    emitOpen: () => ws.onopen?.({}),
    emitMessage: (payload: unknown) =>
      ws.onmessage?.({ data: JSON.stringify(payload) }),
    emitClose: (code: number, reason = '') => ws.onclose?.({ code, reason }),
  };
}

describe('createLocalCompanionAdapter', () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  it('connects to loopback ws://127.0.0.1 with token, frames uint64 capturedAtMs + PCM, and translates final output', async () => {
    const fake = createFakeWs();
    let wsUrl = '';
    const events: ProviderEvent[] = [];
    let now = 8000;

    const translateCalls: TranslateOptions[] = [];
    const translateBatch = vi.fn(
      async (items: readonly string[], options: TranslateOptions) => {
        translateCalls.push(options);
        return items.map((t) => `VI:${t}`);
      },
    );

    const adapter = createLocalCompanionAdapter({
      host: '127.0.0.1',
      port: 8765,
      token: 'local-tok-abc',
      sourceLang: 'en',
      targetLang: 'vi',
      vadPauseMs: 220,
      vadMaxSegmentMs: 1800,
      translationContext: {
        promptPreset: 'cinema',
        customSystemPrompt: 'Ngắn gọn.',
        glossaryText: 'North Gate = Cổng Bắc',
        autoPageContext: true,
        contextWindowSize: 4,
      },
      translator: { translateBatch },
      nowMs: () => now,
      wsFactory: (url) => {
        wsUrl = url;
        queueMicrotask(() => fake.emitOpen());
        return fake.ws;
      },
    });

    await adapter.connect({ onEvent: (e) => events.push(e) });
    expect(wsUrl).toBe('ws://127.0.0.1:8765/ws/stream?token=local-tok-abc');
    expect(JSON.parse(String(fake.sent[0]))).toMatchObject({
      type: 'config',
      sourceLang: 'en',
      targetLang: 'vi',
      vadPauseMs: 220,
      vadMaxSegmentMs: 1800,
    });

    // Two 20ms frames -> one 40ms binary frame (8 + 640*2 = 1288 bytes)
    adapter.pushPcmFrame?.(new Int16Array(320).fill(300), 7500);
    adapter.pushPcmFrame?.(new Int16Array(320).fill(300), 7520);

    const binFrame = fake.sent[1];
    expect(binFrame instanceof Uint8Array).toBe(true);
    if (binFrame instanceof Uint8Array) {
      expect(binFrame.byteLength).toBe(8 + 640 * 2);
      const view = new DataView(binFrame.buffer, binFrame.byteOffset, binFrame.byteLength);
      expect(Number(view.getBigUint64(0, true))).toBe(7500);
    }

    now = 8050;
    fake.emitMessage({
      kind: 'final',
      originalText: 'Open the gate',
      translatedText: '',
      inferenceMs: 210,
      capturedAtMs: 7500,
    });

    await vi.waitFor(() => {
      expect(events.some((e) => e.kind === 'final')).toBe(true);
    });

    const finalEv = events.find((e) => e.kind === 'final');
    expect(finalEv).toMatchObject({
      kind: 'final',
      originalText: 'Open the gate',
      translatedText: 'VI:Open the gate',
      latencyMs: 550,
      telemetryMode: 'LOCAL',
    });

    // Second final receives bilingual contextPair from first utterance
    fake.emitMessage({
      kind: 'final',
      originalText: 'Check the North Gate',
      translatedText: '',
      inferenceMs: 180,
      capturedAtMs: 7900,
    });
    await vi.waitFor(() => {
      expect(events.filter((e) => e.kind === 'final')).toHaveLength(2);
    });
    expect(translateCalls[1]?.contextPairs).toEqual([
      { original: 'Open the gate', translated: 'VI:Open the gate' },
    ]);
    expect(translateCalls[1]?.translationContext?.glossaryText).toContain('North Gate');

    adapter.close();
  });

  it('rejects non-loopback hosts for security', async () => {
    const events: ProviderEvent[] = [];
    const adapter = createLocalCompanionAdapter({
      host: 'evil.example.com',
      port: 8765,
      token: 'tok',
      sourceLang: 'en',
      targetLang: 'vi',
      translator: { translateBatch: async () => [] },
    });

    await adapter.connect({ onEvent: (e) => events.push(e) });
    expect(events[0]).toMatchObject({ kind: 'error', code: 'CONNECTION_ERROR' });
  });

  it('emits RECONNECTING and reconnects with exponential backoff on 1006 disconnect, resetting attempts on open', async () => {
    vi.useFakeTimers();
    const sockets = [
      createFakeWs(),
      createFakeWs(),
      createFakeWs(),
      createFakeWs(),
      createFakeWs(),
    ];
    let openAttempts = 0;
    const events: ProviderEvent[] = [];

    const adapter = createLocalCompanionAdapter({
      host: 'localhost',
      port: 8765,
      token: 'local-tok',
      sourceLang: 'en',
      targetLang: 'vi',
      maxReconnectAttempts: 2,
      reconnectBaseMs: 500,
      translator: { translateBatch: async (items) => items.map((t) => `VI:${t}`) },
      wsFactory: () => {
        const current = sockets[openAttempts];
        openAttempts += 1;
        if (!current) {
          throw new Error('Unexpected extra socket creation');
        }
        return current.ws;
      },
    });

    const connectPromise = adapter.connect({ onEvent: (e) => events.push(e) });
    sockets[0]?.emitOpen();
    await connectPromise;
    expect(openAttempts).toBe(1);

    // First unexpected disconnect -> backoff 500ms
    sockets[0]?.emitClose(1006, 'connection dropped');
    expect(events).toContainEqual({
      kind: 'status',
      telemetryMode: 'RECONNECTING',
    });

    await vi.advanceTimersByTimeAsync(499);
    expect(openAttempts).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(openAttempts).toBe(2);

    // Second socket fails before onopen -> attempt 2 backoff = 1000ms
    sockets[1]?.emitClose(1006, 'still down');
    await vi.advanceTimersByTimeAsync(999);
    expect(openAttempts).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(openAttempts).toBe(3);

    // Third socket opens cleanly -> resets reconnectAttempts back to 0
    sockets[2]?.emitOpen();
    expect(events[events.length - 1]).toEqual({
      kind: 'status',
      telemetryMode: 'LOCAL',
    });

    // Subsequent disconnect starts again at base 500ms (proving counter reset)
    sockets[2]?.emitClose(1006, 'dropped again');
    await vi.advanceTimersByTimeAsync(500);
    expect(openAttempts).toBe(4);

    // Exhaust remaining maxReconnectAttempts = 2
    sockets[3]?.emitClose(1006, 'down 1');
    await vi.advanceTimersByTimeAsync(1000);
    expect(openAttempts).toBe(5);

    sockets[4]?.emitClose(1006, 'down 2');
    await vi.advanceTimersByTimeAsync(20000);
    expect(openAttempts).toBe(5);
    expect(events[events.length - 1]).toMatchObject({
      kind: 'error',
      code: 'CONNECTION_ERROR',
    });

    adapter.close();
  });

  it('cancels reconnect timer on close() with zero extra socket opens and ignores late events', async () => {
    vi.useFakeTimers();
    const socket1 = createFakeWs();
    let socketCount = 0;
    const events: ProviderEvent[] = [];

    const adapter = createLocalCompanionAdapter({
      host: '127.0.0.1',
      port: 8765,
      token: 'local-tok',
      sourceLang: 'en',
      targetLang: 'vi',
      maxReconnectAttempts: 5,
      reconnectBaseMs: 1000,
      translator: { translateBatch: async (items) => items.map((t) => `VI:${t}`) },
      wsFactory: () => {
        socketCount += 1;
        return socket1.ws;
      },
    });

    const connectPromise = adapter.connect({ onEvent: (e) => events.push(e) });
    socket1.emitOpen();
    await connectPromise;
    expect(socketCount).toBe(1);

    socket1.emitClose(1006, 'dropped');
    expect(events.some((e) => e.kind === 'status' && e.telemetryMode === 'RECONNECTING')).toBe(true);

    // Close during backoff window
    adapter.close();
    const countBeforeAdvance = events.length;

    await vi.advanceTimersByTimeAsync(20000);
    expect(socketCount).toBe(1);

    // Late callbacks from old socket must be dropped
    socket1.emitMessage({
      kind: 'final',
      originalText: 'Should never arrive',
      translatedText: 'Should never arrive',
    });
    socket1.emitClose(1006, 'late close');
    await Promise.resolve();

    expect(events).toHaveLength(countBeforeAdvance);
  });

  it('never reconnects on auth errors (4001/1008/4003) or clean 1000 close', async () => {
    vi.useFakeTimers();
    for (const code of [4001, 1008, 4003, 1000]) {
      const socket = createFakeWs();
      let socketCount = 0;
      const events: ProviderEvent[] = [];

      const adapter = createLocalCompanionAdapter({
        host: '127.0.0.1',
        port: 8765,
        token: 'bad-tok',
        sourceLang: 'en',
        targetLang: 'vi',
        reconnectBaseMs: 200,
        translator: { translateBatch: async () => [] },
        wsFactory: () => {
          socketCount += 1;
          return socket.ws;
        },
      });

      const connectPromise = adapter.connect({ onEvent: (e) => events.push(e) });
      socket.emitOpen();
      await connectPromise;

      socket.emitClose(code, 'rejected');
      await vi.advanceTimersByTimeAsync(10000);

      expect(socketCount).toBe(1);
      expect(events.some((e) => e.kind === 'status' && e.telemetryMode === 'RECONNECTING')).toBe(false);
      if (code !== 1000) {
        expect(events).toContainEqual({
          kind: 'error',
          code: 'AUTH_REQUIRED',
          message: expect.stringContaining('rejected'),
        });
      }
      adapter.close();
    }
  });

  it('stabilizes interim transcripts incrementally, coalesces rapid updates, and resets on final', async () => {
    const fake = createFakeWs();
    const events: ProviderEvent[] = [];
    const translatedCalls: string[][] = [];
    const deferred = (() => {
      let resolve: (val: string[]) => void = () => {};
      const promise = new Promise<string[]>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    })();

    const translateBatch = vi.fn(async (items: readonly string[]) => {
      translatedCalls.push([...items]);
      if (translatedCalls.length === 1) {
        return deferred.promise;
      }
      return items.map((t) => `VI:${t}`);
    });

    const adapter = createLocalCompanionAdapter({
      host: '127.0.0.1',
      port: 8765,
      token: 'local-tok',
      sourceLang: 'en',
      targetLang: 'vi',
      translator: { translateBatch },
      wsFactory: () => {
        queueMicrotask(() => fake.emitOpen());
        return fake.ws;
      },
    });

    await adapter.connect({ onEvent: (e) => events.push(e) });

    // Stabilize first prefix "Open the" -> in-flight call #1
    fake.emitMessage({
      kind: 'interim',
      originalText: 'Open the window',
      translatedText: '',
    });
    fake.emitMessage({
      kind: 'interim',
      originalText: 'Open the gate',
      translatedText: '',
    });
    expect(translateBatch).toHaveBeenCalledTimes(1);

    // Rapid subsequent interims while #1 is in-flight -> #2 overwritten by #3
    fake.emitMessage({
      kind: 'interim',
      originalText: 'Open the gate slowly',
      translatedText: '',
    });
    fake.emitMessage({
      kind: 'interim',
      originalText: 'Open the gate now',
      translatedText: '',
    });
    fake.emitMessage({
      kind: 'interim',
      originalText: 'Open the gate right away',
      translatedText: '',
    });
    fake.emitMessage({
      kind: 'interim',
      originalText: 'Open the gate right here',
      translatedText: '',
    });
    expect(translateBatch).toHaveBeenCalledTimes(1);

    deferred.resolve(['VI:Open the']);

    await vi.waitFor(() => {
      expect(events.filter((e) => e.kind === 'interim')).toHaveLength(2);
    });

    expect(translatedCalls).toEqual([['Open the'], ['Open the gate right']]);
    const interims = events.filter(
      (e): e is Extract<ProviderEvent, { readonly kind: 'interim' }> =>
        e.kind === 'interim',
    );
    expect(interims[1]).toMatchObject({
      kind: 'interim',
      originalText: 'Open the gate right here',
      translatedText: 'VI:Open the gate right',
      stableText: 'VI:Open the gate right',
      telemetryMode: 'LOCAL',
    });

    // Final resets stabilizer so next utterance starts clean
    fake.emitMessage({
      kind: 'final',
      originalText: 'Open the gate right here please',
      translatedText: '',
    });
    await vi.waitFor(() => {
      expect(events.filter((e) => e.kind === 'final')).toHaveLength(1);
    });

    // New utterance single interim does not inherit previous utterance's prefix
    const callsBeforeNext = translatedCalls.length;
    fake.emitMessage({
      kind: 'interim',
      originalText: 'Close the door',
      translatedText: '',
    });
    await Promise.resolve();
    expect(translatedCalls).toHaveLength(callsBeforeNext);

    adapter.close();
  });

  it('resets stabilizer state when final is filtered as hallucination and guards non-finite capturedAtMs without throwing', async () => {
    const fake = createFakeWs();
    const events: ProviderEvent[] = [];
    const translateCalls: string[][] = [];

    const adapter = createLocalCompanionAdapter({
      host: '127.0.0.1',
      port: 8765,
      token: 'tok-safe',
      sourceLang: 'en',
      targetLang: 'vi',
      translator: {
        translateBatch: vi.fn(async (items: readonly string[]) => {
          translateCalls.push([...items]);
          return items.map((s) => `VI:${s}`);
        }),
      },
      wsFactory: () => {
        queueMicrotask(() => fake.emitOpen());
        return fake.ws;
      },
    });

    await adapter.connect({ onEvent: (e) => events.push(e) });

    // Non-finite capturedAtMs must not throw RangeError inside BigInt()
    expect(() => {
      adapter.pushPcmFrame?.(new Int16Array(640).fill(100), Number.NaN);
    }).not.toThrow();

    // Stabilize an interim, then receive hallucinated final -> must reset stabilizer for next utterance
    fake.emitMessage({ kind: 'interim', originalText: 'Thank you alpha', translatedText: '' });
    fake.emitMessage({ kind: 'interim', originalText: 'Thank you beta', translatedText: '' });
    await vi.waitFor(() => {
      expect(translateCalls).toHaveLength(1);
    });
    fake.emitMessage({
      kind: 'final',
      originalText: 'Thank you for watching',
      translatedText: '',
    });
    await Promise.resolve();

    // Next fresh single interim must not inherit old stabilized tokens
    const countAfterHallucination = translateCalls.length;
    fake.emitMessage({ kind: 'interim', originalText: 'Thank you doctor', translatedText: '' });
    await Promise.resolve();
    expect(translateCalls).toHaveLength(countAfterHallucination);

    adapter.close();
  });

  it('reports AUTH_REQUIRED immediately without emitting CONNECTION_ERROR or reconnect loop when Chromium fires onerror followed by onclose(1006) while /health is alive', async () => {
    vi.useFakeTimers();
    const fake = createFakeWs();
    let socketCount = 0;
    const events: ProviderEvent[] = [];

    const adapter = createLocalCompanionAdapter({
      host: '127.0.0.1',
      port: 8765,
      token: 'wrong-token',
      sourceLang: 'en',
      targetLang: 'vi',
      reconnectBaseMs: 200,
      translator: { translateBatch: async () => [] },
      fetchImpl: vi.fn(async () =>
        new Response(JSON.stringify({ status: 'ok', authRequired: true }), { status: 200 }),
      ),
      wsFactory: () => {
        socketCount += 1;
        return fake.ws;
      },
    });

    const connectPromise = adapter.connect({ onEvent: (e) => events.push(e) });
    // Real Chromium sequence on HTTP 401 handshake rejection: onerror fires BEFORE onclose(1006)
    fake.ws.onerror?.({});
    fake.emitClose(1006, 'HTTP 401');
    await connectPromise;
    await vi.advanceTimersByTimeAsync(5000);

    expect(socketCount).toBe(1);
    expect(events.some((e) => e.kind === 'error' && e.code === 'CONNECTION_ERROR')).toBe(false);
    expect(events.some((e) => e.kind === 'error' && e.code === 'AUTH_REQUIRED')).toBe(true);
    expect(events.some((e) => e.kind === 'status' && e.telemetryMode === 'RECONNECTING')).toBe(
      false,
    );
    adapter.close();
  });

  it('prevents out-of-order late finals from overwriting newer subtitles and reuses cached interim translation on matching final', async () => {
    const fake = createFakeWs();
    const events: ProviderEvent[] = [];
    let callCount = 0;
    let resolveSlow: (v: string[]) => void = () => {};
    let resolveFast: (v: string[]) => void = () => {};
    const slowPromise = new Promise<string[]>((res) => {
      resolveSlow = res;
    });
    const fastPromise = new Promise<string[]>((res) => {
      resolveFast = res;
    });

    const translateBatch = vi.fn(async (items: readonly string[]) => {
      callCount += 1;
      if (callCount === 1) return slowPromise;
      if (callCount === 2) return fastPromise;
      return items.map((t) => `VI:${t}`);
    });

    const adapter = createLocalCompanionAdapter({
      host: '127.0.0.1',
      port: 8765,
      token: 'local-tok',
      sourceLang: 'en',
      targetLang: 'vi',
      translator: { translateBatch },
      wsFactory: () => {
        queueMicrotask(() => fake.emitOpen());
        return fake.ws;
      },
    });
    await adapter.connect({ onEvent: (e) => events.push(e) });

    fake.emitMessage({ kind: 'final', originalText: 'Old local line', translatedText: '' });
    fake.emitMessage({ kind: 'final', originalText: 'Fresh local line', translatedText: '' });

    resolveFast(['VI:Fresh local line']);
    await vi.waitFor(() => {
      expect(events.some((e) => e.kind === 'final')).toBe(true);
    });
    resolveSlow(['VI:Old local line']);
    await Promise.resolve();
    await Promise.resolve();

    const finals = events.filter((e) => e.kind === 'final');
    expect(finals).toHaveLength(1);
    expect(finals[0]).toMatchObject({
      originalText: 'Fresh local line',
      translatedText: 'VI:Fresh local line',
    });

    adapter.close();
  });
});
