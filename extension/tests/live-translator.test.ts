import { describe, expect, it, vi } from 'vitest';
import {
  createLiveStreamTranslator,
  splitCompletedSentencePrefix,
  stripCommittedPrefix,
} from '../src/core/live-translator';
import type { TextTranslator, TranslateOptions } from '../src/providers/text-translator';
import type { ProviderEvent } from '../src/providers/types';
import type { TranslationContextConfig } from '../src/shared/types';

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
}

function createHarness(
  translator: TextTranslator,
  options: {
    readonly sourceLang?: string;
    readonly targetLang?: string;
    readonly contextWindowSize?: number;
  } = {},
) {
  const events: ProviderEvent[] = [];
  const translationContext: TranslationContextConfig = {
    promptPreset: 'cinema',
    customSystemPrompt: '',
    glossaryText: '',
    autoPageContext: false,
    contextWindowSize: options.contextWindowSize ?? 4,
  };
  const live = createLiveStreamTranslator({
    translator,
    sourceLang: options.sourceLang ?? 'en',
    targetLang: options.targetLang ?? 'vi',
    translationContext,
    telemetryMode: 'LIVE',
    providerTag: 'MyTag',
    emit: (event) => events.push(event),
    computeLatencyMs: (capturedAtMs, fallbackLatencyMs) =>
      capturedAtMs === null ? (fallbackLatencyMs ?? null) : 1000 - capturedAtMs,
  });
  return { live, events };
}

function finals(events: readonly ProviderEvent[]) {
  return events.flatMap((event) =>
    event.kind === 'final'
      ? [
          {
            originalText: event.originalText,
            translatedText: event.translatedText,
            latencyMs: event.latencyMs,
            telemetryMode: event.telemetryMode,
          },
        ]
      : [],
  );
}

function interims(events: readonly ProviderEvent[]) {
  return events.flatMap((event) =>
    event.kind === 'interim'
      ? [
          {
            originalText: event.originalText,
            translatedText: event.translatedText,
            stableText: event.stableText,
            unstableText: event.unstableText,
            latencyMs: event.latencyMs,
          },
        ]
      : [],
  );
}

function errors(events: readonly ProviderEvent[]) {
  return events.flatMap((event) =>
    event.kind === 'error' ? [{ code: event.code, message: event.message }] : [],
  );
}

describe('stripCommittedPrefix', () => {
  it('matches tokens case/punctuation-insensitively and strips leading separators from remainder', () => {
    expect(stripCommittedPrefix('  Xin chào các bạn  ', '   ')).toEqual({
      matched: true,
      remainder: 'Xin chào các bạn',
    });
    expect(stripCommittedPrefix('Xin chào các bạn', '...')).toEqual({
      matched: true,
      remainder: 'Xin chào các bạn',
    });
    expect(
      stripCommittedPrefix(
        'Welcome back, TO ANOTHER AI video! In this one we go.',
        'welcome back to another ai video',
      ),
    ).toEqual({
      matched: true,
      remainder: 'In this one we go.',
    });
    expect(stripCommittedPrefix('欢迎回来。今天我们继续。', '欢迎回来')).toEqual({
      matched: true,
      remainder: '今天我们继续。',
    });
  });

  it('returns unmatched with full trimmed text when prefix is longer, mismatched, or lacks tokens', () => {
    expect(stripCommittedPrefix('Only two words', 'three words total')).toEqual({
      matched: false,
      remainder: 'Only two words',
    });
    expect(stripCommittedPrefix('Hello there friend', 'Hello world')).toEqual({
      matched: false,
      remainder: 'Hello there friend',
    });
    expect(stripCommittedPrefix('!...', 'Hello')).toEqual({
      matched: false,
      remainder: '!...',
    });
  });
});

describe('splitCompletedSentencePrefix', () => {
  it('skips abbreviations, single initials, short clauses, and short tails; splits latest sentence', () => {
    expect(splitCompletedSentencePrefix('', 'anything')).toBeNull();
    expect(splitCompletedSentencePrefix('Hello.', '')).toBeNull();
    expect(
      splitCompletedSentencePrefix('Welcome back Dr.', 'Welcome back Dr. Smith today'),
    ).toBeNull();
    expect(
      splitCompletedSentencePrefix('Plan B. Then we continue', 'Plan B. Then we continue now'),
    ).toBeNull();
    expect(
      splitCompletedSentencePrefix('Hi. Continue speaking now', 'Hi. Continue speaking now please'),
    ).toBeNull();
    expect(splitCompletedSentencePrefix('This is enough.', 'This is enough. Ok')).toBeNull();
    expect(
      splitCompletedSentencePrefix(
        'First sentence here. Second sentence here!',
        'First sentence here. Second sentence here! And the tail goes on',
      ),
    ).toEqual({
      completedClause: 'First sentence here. Second sentence here!',
      remainingTail: 'And the tail goes on',
    });
  });

  it('splits CJK sentence delimiters when clause and tail meet minimum lengths', () => {
    expect(
      splitCompletedSentencePrefix('今天我们开始学习。', '今天我们开始学习。然后继续往前走'),
    ).toEqual({
      completedClause: '今天我们开始学习。',
      remainingTail: '然后继续往前走',
    });
  });
});

describe('createLiveStreamTranslator', () => {
  it('triggers speculative prefix translation on the first interim and reuses session cache for normalized repeats', async () => {
    const translateBatch = vi.fn(async (items: readonly string[]) =>
      items.map((item) => `VI:${item}`),
    );
    const { live, events } = createHarness({ translateBatch });

    live.pushInterim('  Hello world today everyone  ', 100, 40);
    expect(live.getPendingInterimText()).toBe('Hello world today everyone');
    await flushMicrotasks();

    expect(interims(events)).toEqual([
      {
        originalText: 'Hello world today everyone',
        translatedText: 'VI:Hello world today',
        stableText: 'VI:Hello world today',
        unstableText: '',
        latencyMs: 900,
      },
    ]);
    expect(translateBatch).toHaveBeenCalledTimes(1);
    expect(translateBatch.mock.calls[0]?.[0]).toEqual(['Hello world today']);

    live.resetUtterance();
    live.pushInterim('Hello, world today friends', null, 55);
    await flushMicrotasks();

    expect(interims(events)).toHaveLength(2);
    expect(interims(events)[1]).toMatchObject({
      originalText: 'Hello, world today friends',
      translatedText: 'VI:Hello world today',
      latencyMs: 55,
    });
    expect(translateBatch).toHaveBeenCalledTimes(1);
  });

  it('adopts a matching in-flight interim stream as final and guards duplicate or stale partials', async () => {
    const deferred = createDeferred<string>();
    let streamOnPartial: ((partial: string) => void) | undefined;
    let streamOptions: TranslateOptions | undefined;
    const translateStream = vi.fn(
      (
        _text: string,
        options: TranslateOptions,
        onPartial?: (partial: string) => void,
      ): Promise<string> => {
        streamOptions = options;
        streamOnPartial = onPartial;
        return deferred.promise;
      },
    );
    const translateBatch = vi.fn(async () => []);
    const { live, events } = createHarness({ translateBatch, translateStream });

    live.pushInterim('Hello world today everyone', 10, null);
    expect(translateStream).toHaveBeenCalledTimes(1);
    expect(translateStream.mock.calls[0]?.[0]).toBe('Hello world today');

    streamOnPartial?.('Xin chào');
    live.commitFinal('Hello world today', 10, null);
    streamOnPartial?.('Xin chào thế giới');
    streamOnPartial?.('Xin chào thế giới');

    deferred.resolve('  Xin chào thế giới  ');
    await flushMicrotasks();
    streamOnPartial?.('stale partial');

    expect(translateBatch).not.toHaveBeenCalled();
    expect(translateStream).toHaveBeenCalledTimes(1);
    expect(streamOptions).toMatchObject({ sourceLang: 'en', targetLang: 'vi' });
    expect(interims(events)).toEqual([
      {
        originalText: 'Hello world today everyone',
        translatedText: 'Xin chào',
        stableText: 'Xin chào',
        unstableText: '',
        latencyMs: 990,
      },
      {
        originalText: 'Hello world today',
        translatedText: 'Xin chào thế giới',
        stableText: 'Xin chào thế giới',
        unstableText: '',
        latencyMs: 990,
      },
    ]);
    expect(finals(events)).toEqual([
      {
        originalText: 'Hello world today',
        translatedText: 'Xin chào thế giới',
        latencyMs: 990,
        telemetryMode: 'LIVE',
      },
    ]);
  });

  it('commits a completed sentence early and translates only the remaining delta on final', async () => {
    const translatedInputs: string[][] = [];
    const translateBatch = vi.fn(async (items: readonly string[]) => {
      translatedInputs.push([...items]);
      return items.map((item) => `VI:${item}`);
    });
    const { live, events } = createHarness({ translateBatch });

    live.pushInterim('Welcome back to another AI video. In this one I', 100, null);
    live.pushInterim('Welcome back to another AI video. In this one I wanna talk', 100, null);
    await flushMicrotasks();

    expect(finals(events)).toEqual([
      {
        originalText: 'Welcome back to another AI video.',
        translatedText: 'VI:Welcome back to another AI video.',
        latencyMs: 900,
        telemetryMode: 'LIVE',
      },
    ]);
    expect(translatedInputs).toContainEqual(['Welcome back to another AI video.']);

    live.commitFinal(
      'Welcome back to another AI video. In this one I wanna talk about audio.',
      200,
      null,
    );
    await flushMicrotasks();

    expect(finals(events)).toHaveLength(2);
    expect(finals(events)[1]).toEqual({
      originalText: 'In this one I wanna talk about audio.',
      translatedText: 'VI:In this one I wanna talk about audio.',
      latencyMs: 800,
      telemetryMode: 'LIVE',
    });
    expect(
      translatedInputs.some((items) =>
        items.includes('Welcome back to another AI video. In this one I wanna talk about audio.'),
      ),
    ).toBe(false);
    expect(live.getPendingInterimText()).toBe('');
  });

  it('does not emit a duplicate final when commitFinal contains only the already-committed sentence prefix', async () => {
    const translateBatch = vi.fn(async (items: readonly string[]) =>
      items.map((item) => `VI:${item}`),
    );
    const { live, events } = createHarness({ translateBatch });

    live.pushInterim('Welcome back to another AI video. In this one I', 100, null);
    live.pushInterim('Welcome back to another AI video. In this one I wanna talk', 100, null);
    await flushMicrotasks();
    expect(finals(events)).toHaveLength(1);
    const callsBefore = translateBatch.mock.calls.length;

    live.commitFinal('Welcome back to another AI video.', 150, null);
    await flushMicrotasks();

    expect(finals(events)).toHaveLength(1);
    expect(translateBatch.mock.calls.length).toBe(callsBefore);
  });

  it('stops early splitting after committed prefix divergence and translates the full revised final text', async () => {
    const translateBatch = vi.fn(async (items: readonly string[]) =>
      items.map((item) => `VI:${item}`),
    );
    const { live, events } = createHarness({ translateBatch });

    live.pushInterim('Welcome back to another AI video. In this one I', 100, null);
    live.pushInterim('Welcome back to another AI video. In this one I wanna talk', 100, null);
    await flushMicrotasks();
    expect(finals(events)).toHaveLength(1);

    const revised = 'Welcome back to a different intro. Completely new tail here now.';
    live.pushInterim(revised, 200, null);
    live.commitFinal(revised, 200, null);
    await flushMicrotasks();

    expect(finals(events)).toHaveLength(2);
    expect(finals(events)[1]).toEqual({
      originalText: revised,
      translatedText: `VI:${revised}`,
      latencyMs: 800,
      telemetryMode: 'LIVE',
    });
  });

  it('bounds concurrent final translations to two, aborts the oldest, and queues only the latest pending final', async () => {
    type PendingCall = {
      readonly items: readonly string[];
      readonly options: TranslateOptions;
      readonly deferred: ReturnType<typeof createDeferred<string[]>>;
    };
    const calls: PendingCall[] = [];
    const translateBatch = vi.fn((items: readonly string[], options: TranslateOptions) => {
      const deferred = createDeferred<string[]>();
      calls.push({ items, options, deferred });
      return deferred.promise;
    });
    const { live, events } = createHarness({ translateBatch });

    live.commitFinal('First', 10, null);
    live.commitFinal('Second', 10, null);
    live.commitFinal('Third', 10, null);
    live.commitFinal('Fourth', 10, null);

    expect(calls.map((call) => call.items[0])).toEqual(['First', 'Second']);
    expect(calls[0]?.options.signal?.aborted).toBe(true);
    expect(calls[1]?.options.signal?.aborted).toBe(false);

    calls[1]?.deferred.resolve(['VI:Second']);
    await flushMicrotasks();
    expect(calls.map((call) => call.items[0])).toEqual(['First', 'Second', 'Fourth']);

    calls[0]?.deferred.resolve(['VI:First']);
    await flushMicrotasks();
    calls[2]?.deferred.resolve(['VI:Fourth']);
    await flushMicrotasks();

    expect(finals(events).map((event) => event.translatedText)).toEqual([
      'VI:Second',
      'VI:Fourth',
    ]);
  });

  it('emits fallback stable translation when final translation returns empty and falls back to original when none exists', async () => {
    const translateBatch = vi.fn(async (items: readonly string[]) => {
      if (items.includes('Hello there friend')) {
        return ['Xin chào bạn ơi'];
      }
      return [''];
    });
    const { live, events } = createHarness({ translateBatch });

    live.pushInterim('Hello there friend today', 100, null);
    await flushMicrotasks();
    live.commitFinal('Hello there friend today', 100, null);
    await flushMicrotasks();

    expect(finals(events)).toEqual([
      {
        originalText: 'Hello there friend today',
        translatedText: 'Xin chào bạn ơi',
        latencyMs: 900,
        telemetryMode: 'LIVE',
      },
    ]);

    live.commitFinal('No interim fallback here', 100, null);
    await flushMicrotasks();
    expect(finals(events)[1]).toEqual({
      originalText: 'No interim fallback here',
      translatedText: 'No interim fallback here',
      latencyMs: 900,
      telemetryMode: 'LIVE',
    });
  });

  it('emits an error event with underlying message and fallback text for non-Error rejections', async () => {
    const { live, events } = createHarness(
      {
        translateBatch: vi.fn(async () => {
          throw new Error('upstream boom');
        }),
      },
    );
    live.commitFinal('Broken line', 100, null);
    await flushMicrotasks();
    expect(errors(events)).toEqual([
      { code: 'CONNECTION_ERROR', message: 'upstream boom' },
    ]);

    const rawHarness = createHarness({
      translateBatch: vi.fn(async () => {
        throw 'raw failure';
      }),
    });
    rawHarness.live.commitFinal('Raw failure line', 100, null);
    await flushMicrotasks();
    expect(errors(rawHarness.events)).toEqual([
      { code: 'CONNECTION_ERROR', message: '[SubPulse:MyTag] Translation failed' },
    ]);

    const abortError = new Error('aborted');
    abortError.name = 'AbortError';
    const abortHarness = createHarness({
      translateBatch: vi.fn(async () => {
        throw abortError;
      }),
    });
    abortHarness.live.commitFinal('Aborted line', 100, null);
    await flushMicrotasks();
    expect(abortHarness.events).toEqual([]);
  });

  it('aborts in-flight work and clears cache when languages change, while ignoring no-op language updates', async () => {
    const calls: Array<{
      readonly items: readonly string[];
      readonly options: TranslateOptions;
      readonly deferred: ReturnType<typeof createDeferred<string[]>>;
    }> = [];
    const translateBatch = vi.fn((items: readonly string[], options: TranslateOptions) => {
      const deferred = createDeferred<string[]>();
      calls.push({ items, options, deferred });
      return deferred.promise;
    });
    const { live, events } = createHarness({ translateBatch }, { contextWindowSize: 0 });

    live.commitFinal('Cached phrase', 100, null);
    calls[0]?.deferred.resolve(['VI:en:Cached phrase']);
    await flushMicrotasks();
    expect(finals(events)).toHaveLength(1);

    live.commitFinal('In flight', 100, null);
    const inFlightSignal = calls[1]?.options.signal;
    expect(inFlightSignal?.aborted).toBe(false);

    live.updateLanguages('en', 'vi');
    expect(inFlightSignal?.aborted).toBe(false);

    live.updateLanguages('fr', 'vi');
    expect(inFlightSignal?.aborted).toBe(true);
    calls[1]?.deferred.resolve(['VI:fr:ignored']);
    await flushMicrotasks();
    expect(finals(events)).toHaveLength(1);
    expect(errors(events)).toEqual([]);

    live.commitFinal('Cached phrase', 100, null);
    expect(calls).toHaveLength(3);
    expect(calls[2]?.options.sourceLang).toBe('fr');
    calls[2]?.deferred.resolve(['VI:fr:Cached phrase']);
    await flushMicrotasks();
    expect(finals(events)[1]?.translatedText).toBe('VI:fr:Cached phrase');
  });

  it('forwards recent bilingual context within target language and clears it when target changes', async () => {
    const batchOptions: TranslateOptions[] = [];
    const translateBatch = vi.fn((items: readonly string[], options: TranslateOptions) => {
      batchOptions.push(options);
      return Promise.resolve(items.map((item) => `VI:${item}`));
    });
    const { live } = createHarness({ translateBatch }, { contextWindowSize: 1 });

    live.commitFinal('First line', 100, null);
    await flushMicrotasks();
    live.commitFinal('Second line', 100, null);
    await flushMicrotasks();
    live.commitFinal('Third line', 100, null);
    await flushMicrotasks();

    expect(batchOptions[0]?.contextPairs).toEqual([]);
    expect(batchOptions[1]?.contextPairs).toEqual([
      { original: 'First line', translated: 'VI:First line' },
    ]);
    expect(batchOptions[1]?.contextLines).toEqual(['First line']);
    expect(batchOptions[2]?.contextPairs).toEqual([
      { original: 'Second line', translated: 'VI:Second line' },
    ]);

    live.updateLanguages('en', 'ja');
    live.commitFinal('Fourth line', 100, null);
    await flushMicrotasks();
    expect(batchOptions[3]?.targetLang).toBe('ja');
    expect(batchOptions[3]?.contextPairs).toEqual([]);
  });

  it('serves cached finals synchronously without translator calls and aborts any active stale interim', async () => {
    const activeInterim = createDeferred<string[]>();
    let deferNextCall = false;
    let interimSignal: AbortSignal | undefined;
    const translateBatch = vi.fn((items: readonly string[], options: TranslateOptions) => {
      if (deferNextCall) {
        interimSignal = options.signal;
        return activeInterim.promise;
      }
      return Promise.resolve(items.map((item) => `VI:${item}`));
    });
    const { live, events } = createHarness({ translateBatch }, { contextWindowSize: 0 });

    live.commitFinal('Cached phrase', 100, null);
    await flushMicrotasks();
    expect(finals(events)).toHaveLength(1);
    expect(translateBatch).toHaveBeenCalledTimes(1);

    deferNextCall = true;
    live.pushInterim('Another phrase with four words', 200, null);
    expect(interimSignal?.aborted).toBe(false);

    live.commitFinal('Cached phrase', 200, null);
    expect(interimSignal?.aborted).toBe(true);
    expect(finals(events)).toHaveLength(2);
    expect(finals(events)[1]).toEqual({
      originalText: 'Cached phrase',
      translatedText: 'VI:Cached phrase',
      latencyMs: 800,
      telemetryMode: 'LIVE',
    });
    expect(translateBatch).toHaveBeenCalledTimes(2);

    activeInterim.resolve(['ignored']);
    await flushMicrotasks();
  });

  it('streams deduplicated final partials, suppresses stale callbacks after completion, and ignores duplicate partial text', async () => {
    const streamDeferred = createDeferred<string>();
    let capturedOnPartial: ((partial: string) => void) | undefined;
    const translateStream = vi.fn(
      (
        _text: string,
        _options: TranslateOptions,
        onPartial?: (partial: string) => void,
      ): Promise<string> => {
        capturedOnPartial = onPartial;
        return streamDeferred.promise;
      },
    );
    const { live, events } = createHarness({
      translateBatch: vi.fn(async () => []),
      translateStream,
    });

    live.commitFinal('Hello world', 100, null);
    capturedOnPartial?.('Xin');
    capturedOnPartial?.('Xin');
    capturedOnPartial?.('Xin chào');
    expect(interims(events).map((event) => event.translatedText)).toEqual(['Xin', 'Xin chào']);

    streamDeferred.resolve('  Xin chào  ');
    await flushMicrotasks();
    capturedOnPartial?.('stale');

    expect(finals(events)).toEqual([
      {
        originalText: 'Hello world',
        translatedText: 'Xin chào',
        latencyMs: 900,
        telemetryMode: 'LIVE',
      },
    ]);
    expect(events).toHaveLength(3);
  });

  it('dispose aborts in-flight final work and ignores subsequent interim, final, and language calls', async () => {
    const deferred = createDeferred<string[]>();
    let signal: AbortSignal | undefined;
    const translateBatch = vi.fn((_items: readonly string[], options: TranslateOptions) => {
      signal = options.signal;
      return deferred.promise;
    });
    const { live, events } = createHarness({ translateBatch });

    live.commitFinal('Keep alive', 100, null);
    expect(signal?.aborted).toBe(false);

    live.dispose();
    expect(signal?.aborted).toBe(true);
    deferred.resolve(['VI:ignored']);
    await flushMicrotasks();

    live.pushInterim('Hello world today everyone', 100, null);
    live.commitFinal('Another line', 100, null);
    live.updateLanguages('ja', 'en');
    await flushMicrotasks();

    expect(events).toEqual([]);
    expect(translateBatch).toHaveBeenCalledTimes(1);
    expect(live.getPendingInterimText()).toBe('');
  });

  it('scopes sessionCache by preceding context line when contextWindowSize > 0 and keeps context-free hits when 0', async () => {
    const calls: string[] = [];
    const translateBatch = vi.fn(async (items: readonly string[]) => {
      const text = items[0] ?? '';
      calls.push(text);
      return [`VI:${calls.length}:${text}`];
    });
    const { live, events } = createHarness(
      { translateBatch },
      { sourceLang: 'ja', targetLang: 'vi', contextWindowSize: 4 },
    );

    live.commitFinal('兄さん行くよ', 100, null);
    await flushMicrotasks();
    live.commitFinal('大丈夫？', 100, null);
    await flushMicrotasks();

    live.commitFinal('お父さん落ち着いて', 100, null);
    await flushMicrotasks();
    live.commitFinal('大丈夫？', 100, null);
    await flushMicrotasks();

    expect(calls).toEqual(['兄さん行くよ', '大丈夫？', 'お父さん落ち着いて', '大丈夫？']);
    expect(finals(events).map((e) => e.translatedText)).toEqual([
      'VI:1:兄さん行くよ',
      'VI:2:大丈夫？',
      'VI:3:お父さん落ち着いて',
      'VI:4:大丈夫？',
    ]);

    const zeroCalls: string[] = [];
    const zeroHarness = createHarness(
      {
        translateBatch: vi.fn(async (items: readonly string[]) => {
          const text = items[0] ?? '';
          zeroCalls.push(text);
          return [`Z:${zeroCalls.length}:${text}`];
        }),
      },
      { sourceLang: 'ja', targetLang: 'vi', contextWindowSize: 0 },
    );
    zeroHarness.live.commitFinal('Line one', 100, null);
    await flushMicrotasks();
    zeroHarness.live.commitFinal('大丈夫？', 100, null);
    await flushMicrotasks();
    zeroHarness.live.commitFinal('Line two', 100, null);
    await flushMicrotasks();
    zeroHarness.live.commitFinal('大丈夫？', 100, null);
    await flushMicrotasks();

    expect(zeroCalls).toEqual(['Line one', '大丈夫？', 'Line two']);
    expect(finals(zeroHarness.events)[3]?.translatedText).toBe('Z:2:大丈夫？');
  });
});
