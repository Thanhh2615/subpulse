import { describe, expect, it, vi } from 'vitest';
import {
  createAudioPipeline,
  type WorkletPcmMessage,
} from '../src/offscreen/audio-pipeline';
import { createWebAudioContextBridge } from '../src/offscreen/audio-context-bridge';
import type { AudioProviderAdapter, ProviderEvent } from '../src/providers/types';
import { sanitizeSettings } from '../src/shared/settings';
import type { PageContextInfo } from '../src/shared/types';

describe('createAudioPipeline', () => {
  it('connects MediaStreamAudioSource to destination (movie passthrough) AND workletNode, NEVER workletNode to destination', async () => {
    const destinationNode = { id: 'audio-destination' };
    const workletConnectCalls: unknown[] = [];
    const sourceConnectCalls: unknown[] = [];
    const trackStop = vi.fn();

    const holder: {
      portMessageHandler?: ((data: WorkletPcmMessage) => void) | null;
      adapterCallbacks?: { onEvent: (e: ProviderEvent) => void };
    } = {};

    const fakeWorkletNode = {
      setMessageHandler(fn: ((data: WorkletPcmMessage) => void) | null) {
        holder.portMessageHandler = fn;
      },
      connect: vi.fn((dest: unknown) => {
        workletConnectCalls.push(dest);
      }),
      disconnect: vi.fn(),
    };

    const fakeSourceNode = {
      connect: vi.fn((dest: unknown) => {
        sourceConnectCalls.push(dest);
      }),
      disconnect: vi.fn(),
    };

    const fakeCtx = {
      destination: destinationNode,
      audioWorklet: {
        addModule: vi.fn(async () => {}),
      },
      createMediaStreamSource: vi.fn(() => fakeSourceNode),
      createWorkletNode: vi.fn(() => fakeWorkletNode),
      close: vi.fn(async () => {}),
    };

    const pushedFrames: Array<{ len: number; ts: number }> = [];

    const fakeAdapter: AudioProviderAdapter = {
      id: 'gemini-live',
      deliveryMode: 'pcm-stream',
      connect: vi.fn(async (cb) => {
        holder.adapterCallbacks = cb;
      }),
      pushPcmFrame: vi.fn((pcm, ts) => {
        pushedFrames.push({ len: pcm.length, ts });
      }),
      close: vi.fn(),
    };

    const emitted: ProviderEvent[] = [];
    const pipeline = createAudioPipeline({
      getCaptureStream: vi.fn(async () => ({
        getTracks: () => [{ stop: trackStop }],
      })),
      createAudioContext: () => fakeCtx,
      workletModuleUrl: 'chrome-extension://test/pcm-vad-worklet.js',
      createAdapter: () => fakeAdapter,
      onEvent: (ev) => emitted.push(ev),
    });

    await pipeline.start(
      'stream-123',
      sanitizeSettings({
        audioProvider: 'gemini-live',
        keys: { geminiApiKey: 'gm-key' },
      }),
    );

    // Mandatory passthrough & no-echo assertions (Review Focus #2)
    expect(sourceConnectCalls).toContain(destinationNode);
    expect(sourceConnectCalls).toContain(fakeWorkletNode);
    expect(workletConnectCalls).not.toContain(destinationNode);
    expect(fakeCtx.audioWorklet.addModule).toHaveBeenCalledWith(
      'chrome-extension://test/pcm-vad-worklet.js',
    );

    holder.portMessageHandler?.({
      pcm: new Int16Array(320).fill(42),
      capturedAtMs: 12345,
    });
    expect(pushedFrames).toEqual([{ len: 320, ts: 12345 }]);

    holder.adapterCallbacks?.onEvent({
      kind: 'final',
      originalText: '',
      translatedText: 'Xin chào',
      latencyMs: 410,
      telemetryMode: 'LIVE',
    });
    expect(emitted).toHaveLength(1);

    await pipeline.stop();
    expect(fakeAdapter.close).toHaveBeenCalledTimes(1);
    expect(trackStop).toHaveBeenCalledTimes(1);
    expect(fakeCtx.close).toHaveBeenCalledTimes(1);
  });

  it('routes vad-segment adapters through MicroVadSegmenter and BackpressureQueue', async () => {
    const destinationNode = { id: 'audio-destination' };
    const holder: {
      portMessageHandler?: ((data: WorkletPcmMessage) => void) | null;
    } = {};

    const fakeWorkletNode = {
      setMessageHandler(fn: ((data: WorkletPcmMessage) => void) | null) {
        holder.portMessageHandler = fn;
      },
      connect: vi.fn(),
      disconnect: vi.fn(),
    };

    const fakeCtx = {
      destination: destinationNode,
      audioWorklet: { addModule: vi.fn(async () => {}) },
      createMediaStreamSource: vi.fn(() => ({
        connect: vi.fn(),
        disconnect: vi.fn(),
      })),
      createWorkletNode: vi.fn(() => fakeWorkletNode),
      close: vi.fn(async () => {}),
    };

    const processVadSegment = vi.fn(async () => {});
    const fakeAdapter: AudioProviderAdapter = {
      id: 'groq-whisper',
      deliveryMode: 'vad-segment',
      connect: vi.fn(async () => {}),
      processVadSegment,
      close: vi.fn(),
    };

    const pipeline = createAudioPipeline({
      getCaptureStream: vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] })),
      createAudioContext: () => fakeCtx,
      workletModuleUrl: 'chrome-extension://test/pcm-vad-worklet.js',
      createAdapter: () => fakeAdapter,
      onEvent: vi.fn(),
    });

    await pipeline.start(
      'stream-vad',
      sanitizeSettings({
        audioProvider: 'groq-whisper',
        vadPauseMs: 200,
        keys: { groqApiKey: 'gsk-key' },
      }),
    );

    const voiced = new Int16Array(320);
    for (let i = 0; i < 320; i += 1) {
      voiced[i] = Math.round(Math.sin((2 * Math.PI * 350 * i) / 16000) * 0.3 * 32767);
    }
    const quiet = new Int16Array(320);

    for (let i = 0; i < 20; i += 1) {
      holder.portMessageHandler?.({ pcm: voiced, capturedAtMs: i * 20 });
    }
    for (let i = 0; i < 12; i += 1) {
      holder.portMessageHandler?.({ pcm: quiet, capturedAtMs: 400 + i * 20 });
    }

    await vi.waitFor(() => {
      expect(processVadSegment).toHaveBeenCalledTimes(1);
    });

    await pipeline.stop();
  });

  it('supports Silent Monitor muteTabAudio via GainNode, adapter hot-swap, and rejects startup auth errors', async () => {
    const destinationNode = { id: 'audio-destination' };
    const gainNode = {
      gain: { value: 1 },
      connect: vi.fn(),
      disconnect: vi.fn(),
    };
    const srcConnects: unknown[] = [];
    const holder: {
      portMessageHandler?: ((data: WorkletPcmMessage) => void) | null;
    } = {};

    const fakeWorklet = {
      setMessageHandler(fn: ((data: WorkletPcmMessage) => void) | null) {
        holder.portMessageHandler = fn;
      },
      connect: vi.fn(),
      disconnect: vi.fn(),
    };

    const fakeCtx = {
      destination: destinationNode,
      audioWorklet: { addModule: vi.fn(async () => {}) },
      createMediaStreamSource: vi.fn(() => ({
        connect: vi.fn((dest: unknown) => {
          srcConnects.push(dest);
        }),
        disconnect: vi.fn(),
      })),
      createGain: vi.fn(() => gainNode),
      createWorkletNode: vi.fn(() => fakeWorklet),
      close: vi.fn(async () => {}),
    };

    const closeAdapter1 = vi.fn();
    const push2 = vi.fn();
    let callIdx = 0;

    const pipeline = createAudioPipeline({
      getCaptureStream: vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] })),
      createAudioContext: () => fakeCtx,
      workletModuleUrl: 'chrome-extension://test/pcm-vad-worklet.js',
      createAdapter: () => {
        callIdx += 1;
        if (callIdx === 1) {
          return {
            id: 'gemini-live',
            deliveryMode: 'pcm-stream',
            connect: vi.fn(async () => {}),
            pushPcmFrame: vi.fn(),
            close: closeAdapter1,
          };
        }
        return {
          id: 'deepgram-live',
          deliveryMode: 'pcm-stream',
          connect: vi.fn(async () => {}),
          pushPcmFrame: push2,
          close: vi.fn(),
        };
      },
      onEvent: vi.fn(),
    });

    await pipeline.start(
      'stream-gain',
      sanitizeSettings({ audioProvider: 'gemini-live', muteTabAudio: true }),
    );
    expect(srcConnects).toContain(gainNode);
    expect(gainNode.connect).toHaveBeenCalledWith(destinationNode);
    expect(gainNode.gain.value).toBe(0);

    // Hot-swap unmutes gain and swaps adapter over the same MediaStream
    await pipeline.updateSettings(
      sanitizeSettings({ audioProvider: 'deepgram-live', muteTabAudio: false }),
    );
    expect(gainNode.gain.value).toBe(1);
    expect(closeAdapter1).toHaveBeenCalledTimes(1);

    holder.portMessageHandler?.({
      pcm: new Int16Array(320),
      capturedAtMs: 999,
    });
    expect(push2).toHaveBeenCalledTimes(1);
    await pipeline.stop();

    // Verify startup AUTH_REQUIRED fails start() cleanly rather than leaving a dead pipeline running
    const failingPipeline = createAudioPipeline({
      getCaptureStream: vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] })),
      createAudioContext: () => fakeCtx,
      workletModuleUrl: 'chrome-extension://test/pcm-vad-worklet.js',
      createAdapter: () => ({
        id: 'gemini-live',
        deliveryMode: 'pcm-stream',
        connect: vi.fn(async (cb) => {
          cb.onEvent({
            kind: 'error',
            code: 'AUTH_REQUIRED',
            message: 'Missing API key',
          });
        }),
        close: vi.fn(),
      }),
      onEvent: vi.fn(),
    });

    await expect(
      failingPipeline.start('stream-err', sanitizeSettings({})),
    ).rejects.toThrow('Missing API key');
    expect(failingPipeline.isRunning()).toBe(false);
  });

  it('unwraps bridged GainNode and AudioWorkletNode wrappers to native AudioNode instances so connect() never throws Overload resolution failed', async () => {
    class FakeNativeAudioNode {
      readonly connectedTo: FakeNativeAudioNode[] = [];
      connect(destination: unknown): FakeNativeAudioNode {
        if (!(destination instanceof FakeNativeAudioNode)) {
          throw new TypeError(
            "Failed to execute 'connect' on 'AudioNode': Overload resolution failed.",
          );
        }
        this.connectedTo.push(destination);
        return destination;
      }
      disconnect(): void {}
    }

    class FakeNativeGain extends FakeNativeAudioNode {
      readonly gain = { value: 1 };
    }

    class FakeNativeWorklet extends FakeNativeAudioNode {
      readonly port = {
        onmessage: null as ((ev: MessageEvent) => void) | null,
      };
    }

    const nativeDestination = new FakeNativeAudioNode();
    const nativeSource = new FakeNativeAudioNode();
    const nativeGain = new FakeNativeGain();
    const nativeWorklet = new FakeNativeWorklet();

    const bridgeCtx = createWebAudioContextBridge(
      {
        destination: nativeDestination,
        audioWorklet: { addModule: vi.fn(async () => {}) },
        createMediaStreamSource: () => nativeSource,
        createGain: () => nativeGain,
        close: vi.fn(async () => {}),
      },
      () => nativeWorklet,
    );

    const pipeline = createAudioPipeline({
      getCaptureStream: vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] })),
      createAudioContext: () => bridgeCtx,
      workletModuleUrl: 'chrome-extension://test/pcm-vad-worklet.js',
      createAdapter: () => ({
        id: 'gemini-live',
        deliveryMode: 'pcm-stream',
        connect: vi.fn(async () => {}),
        pushPcmFrame: vi.fn(),
        close: vi.fn(),
      }),
      onEvent: vi.fn(),
    });

    await pipeline.start(
      'stream-native',
      sanitizeSettings({
        audioProvider: 'gemini-live',
        muteTabAudio: true,
        keys: { geminiApiKey: 'gm-key' },
      }),
    );

    expect(nativeSource.connectedTo).toEqual([nativeGain, nativeWorklet]);
    expect(nativeGain.connectedTo).toEqual([nativeDestination]);
    expect(nativeGain.gain.value).toBe(0);
    expect(nativeWorklet.connectedTo).toEqual([]);

    await pipeline.stop();
  });

  it('hot-swaps audio adapter whenever promptPreset, customSystemPrompt, glossaryText, contextWindowSize, or pageContext changes', async () => {
    const closeFns: Array<ReturnType<typeof vi.fn>> = [];
    const seenContexts: Array<PageContextInfo | null | undefined> = [];

    const fakeCtx = {
      destination: { id: 'audio-destination' },
      audioWorklet: { addModule: vi.fn(async () => {}) },
      createMediaStreamSource: vi.fn(() => ({
        connect: vi.fn(),
        disconnect: vi.fn(),
      })),
      createWorkletNode: vi.fn(() => ({
        setMessageHandler: vi.fn(),
        connect: vi.fn(),
        disconnect: vi.fn(),
      })),
      close: vi.fn(async () => {}),
    };

    const createAdapter = vi.fn(
      (_settings, pageContext?: PageContextInfo | null): AudioProviderAdapter => {
        const close = vi.fn();
        closeFns.push(close);
        seenContexts.push(pageContext);
        return {
          id: 'groq-whisper',
          deliveryMode: 'vad-segment',
          connect: vi.fn(async () => {}),
          processVadSegment: vi.fn(async () => {}),
          updateLanguages: vi.fn(),
          close,
        };
      },
    );

    const pipeline = createAudioPipeline({
      getCaptureStream: vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] })),
      createAudioContext: () => fakeCtx,
      workletModuleUrl: 'chrome-extension://test/pcm-vad-worklet.js',
      createAdapter,
      onEvent: vi.fn(),
    });

    const base = sanitizeSettings({
      audioProvider: 'groq-whisper',
      promptPreset: 'cinema',
      keys: { groqApiKey: 'gsk-key' },
    });
    const initialCtx: PageContextInfo = { title: 'Episode 1' };

    await pipeline.start('stream-prompt', base, initialCtx);
    expect(createAdapter).toHaveBeenCalledTimes(1);
    expect(seenContexts[0]).toEqual(initialCtx);

    // Omitting pageContext preserves initialCtx; changing promptPreset triggers hot-swap
    await pipeline.updateSettings({ ...base, promptPreset: 'historical' });
    expect(createAdapter).toHaveBeenCalledTimes(2);
    expect(closeFns[0]).toHaveBeenCalledTimes(1);
    expect(seenContexts[1]).toEqual(initialCtx);

    // Changing glossaryText triggers hot-swap
    await pipeline.updateSettings({
      ...base,
      promptPreset: 'historical',
      glossaryText: 'Han Li = Hàn Lập',
    });
    expect(createAdapter).toHaveBeenCalledTimes(3);
    expect(closeFns[1]).toHaveBeenCalledTimes(1);

    // Changing customSystemPrompt triggers hot-swap
    await pipeline.updateSettings({
      ...base,
      promptPreset: 'historical',
      glossaryText: 'Han Li = Hàn Lập',
      customSystemPrompt: 'Keep it formal',
    });
    expect(createAdapter).toHaveBeenCalledTimes(4);

    // Changing pageContext triggers hot-swap
    await pipeline.updateSettings(
      {
        ...base,
        promptPreset: 'historical',
        glossaryText: 'Han Li = Hàn Lập',
        customSystemPrompt: 'Keep it formal',
      },
      { title: 'Episode 2' },
    );
    expect(createAdapter).toHaveBeenCalledTimes(5);
    expect(seenContexts[4]).toEqual({ title: 'Episode 2' });

    await pipeline.stop();
  });

  it('closes superseded pending adapters and drops their late events during concurrent updateSettings calls', async () => {
    let resolveFirstUpdate!: () => void;
    const firstUpdateDeferred = new Promise<void>((res) => {
      resolveFirstUpdate = res;
    });

    const emitted: ProviderEvent[] = [];
    const callbacksList: Array<(ev: ProviderEvent) => void> = [];
    const closeSpies: Array<ReturnType<typeof vi.fn>> = [];
    let idx = 0;

    const fakeCtx = {
      destination: { id: 'dest' },
      audioWorklet: { addModule: vi.fn(async () => {}) },
      createMediaStreamSource: vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() })),
      createWorkletNode: vi.fn(() => ({
        setMessageHandler: vi.fn(),
        connect: vi.fn(),
        disconnect: vi.fn(),
      })),
      close: vi.fn(async () => {}),
    };

    const createAdapter = vi.fn((): AudioProviderAdapter => {
      const myIdx = idx++;
      const close = vi.fn();
      closeSpies.push(close);
      return {
        id: 'groq-whisper',
        deliveryMode: 'vad-segment',
        connect: vi.fn(async (cb) => {
          callbacksList[myIdx] = cb.onEvent;
          if (myIdx === 1) {
            await firstUpdateDeferred;
          }
        }),
        processVadSegment: vi.fn(async () => {}),
        close,
      };
    });

    const pipeline = createAudioPipeline({
      getCaptureStream: vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] })),
      createAudioContext: () => fakeCtx,
      workletModuleUrl: 'chrome-extension://test/pcm-vad-worklet.js',
      createAdapter,
      onEvent: (ev) => emitted.push(ev),
    });

    const base = sanitizeSettings({
      audioProvider: 'groq-whisper',
      keys: { groqApiKey: 'gsk-key' },
    });

    await pipeline.start('stream-race', base);

    // Trigger hot-swap #1 (connect hangs), then supersede with hot-swap #2 immediately
    const p1 = pipeline.updateSettings({ ...base, promptPreset: 'anime' });
    const p2 = pipeline.updateSettings({ ...base, promptPreset: 'historical' });
    await p2;

    // Resolve hung connect() of superseded adapter #1
    resolveFirstUpdate();
    await p1;

    // Superseded adapter #1 (index 1) must be closed and any late event from it dropped
    expect(closeSpies[1]).toHaveBeenCalled();
    callbacksList[1]?.({
      kind: 'final',
      originalText: 'stale',
      translatedText: 'STALE_LEAK',
      latencyMs: 100,
      telemetryMode: 'LIVE',
    });
    expect(emitted.some((e) => 'translatedText' in e && e.translatedText === 'STALE_LEAK')).toBe(false);

    // Active adapter #2 (index 2) delivers events normally
    callbacksList[2]?.({
      kind: 'final',
      originalText: 'fresh',
      translatedText: 'FRESH_OK',
      latencyMs: 100,
      telemetryMode: 'LIVE',
    });
    expect(emitted.some((e) => 'translatedText' in e && e.translatedText === 'FRESH_OK')).toBe(true);

    await pipeline.stop();
  });

  it('surfaces hot-swap connect errors cleanly, allows retrying or switching to another engine on the same stream, and cleans up on track ended', async () => {
    const endedListeners: Array<() => void> = [];
    const trackStop = vi.fn();
    const resumeSpy = vi.fn(async () => {});
    const push3 = vi.fn();
    const holder: {
      portMessageHandler?: ((data: WorkletPcmMessage) => void) | null;
    } = {};

    const fakeCtx = {
      state: 'suspended',
      resume: resumeSpy,
      destination: { id: 'dest' },
      audioWorklet: { addModule: vi.fn(async () => {}) },
      createMediaStreamSource: vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() })),
      createWorkletNode: vi.fn(() => ({
        setMessageHandler(fn: ((data: WorkletPcmMessage) => void) | null) {
          holder.portMessageHandler = fn;
        },
        connect: vi.fn(),
        disconnect: vi.fn(),
      })),
      close: vi.fn(async () => {}),
    };

    const emitted: ProviderEvent[] = [];
    const adapterClosed: string[] = [];

    const pipeline = createAudioPipeline({
      getCaptureStream: vi.fn(async () => ({
        getTracks: () => [
          {
            stop: trackStop,
            addEventListener: (_type: 'ended', cb: () => void) => {
              endedListeners.push(cb);
            },
            removeEventListener: (_type: 'ended', cb: () => void) => {
              const idx = endedListeners.indexOf(cb);
              if (idx >= 0) endedListeners.splice(idx, 1);
            },
          },
        ],
      })),
      createAudioContext: () => fakeCtx,
      workletModuleUrl: 'chrome-extension://test/pcm-vad-worklet.js',
      createAdapter: (settings): AudioProviderAdapter => {
        if (settings.audioProvider === 'deepgram-live') {
          return {
            id: 'deepgram-live',
            deliveryMode: 'pcm-stream',
            connect: vi.fn(async (cb) => {
              cb.onEvent({
                kind: 'error',
                code: 'AUTH_REQUIRED',
                message: 'Missing Deepgram API key',
              });
            }),
            close: () => adapterClosed.push('deepgram-live'),
          };
        }
        if (settings.audioProvider === 'groq-whisper') {
          return {
            id: 'groq-whisper',
            deliveryMode: 'pcm-stream',
            connect: vi.fn(async () => {}),
            pushPcmFrame: push3,
            close: () => adapterClosed.push('groq-whisper'),
          };
        }
        return {
          id: 'gemini-live',
          deliveryMode: 'pcm-stream',
          connect: vi.fn(async () => {}),
          pushPcmFrame: vi.fn(),
          close: () => adapterClosed.push('gemini-live'),
        };
      },
      onEvent: (ev) => emitted.push(ev),
    });

    await pipeline.start(
      'stream-hot',
      sanitizeSettings({
        audioProvider: 'gemini-live',
        keys: { geminiApiKey: 'gm-key' },
      }),
    );
    expect(resumeSpy).toHaveBeenCalledTimes(1);

    // Hot-swap to engine that fails during connect() -> MUST reject cleanly and close failed adapter
    await expect(
      pipeline.updateSettings(
        sanitizeSettings({
          audioProvider: 'deepgram-live',
          keys: { geminiApiKey: 'gm-key', deepgramApiKey: '' },
        }),
      ),
    ).rejects.toThrow('Missing Deepgram API key');
    expect(adapterClosed).toContain('gemini-live');
    expect(adapterClosed).toContain('deepgram-live');

    // Immediately switching to a working engine (or retrying gemini-live) works on the SAME live stream
    await pipeline.updateSettings(
      sanitizeSettings({
        audioProvider: 'groq-whisper',
        keys: { groqApiKey: 'gsk-key' },
      }),
    );
    expect(pipeline.isRunning()).toBe(true);
    holder.portMessageHandler?.({ pcm: new Int16Array(320), capturedAtMs: 500 });
    expect(push3).toHaveBeenCalledTimes(1);

    // Browser ends MediaStreamTrack (e.g. tab navigated to chrome:// or user clicked Stop sharing)
    expect(endedListeners).toHaveLength(1);
    endedListeners[0]?.();
    await vi.waitFor(() => {
      expect(pipeline.isRunning()).toBe(false);
    });
    expect(emitted.some((ev) => ev.kind === 'error' && ev.code === 'CAPTURE_ERROR')).toBe(true);
  });

  it('releases only stale local resources when a slow start() is superseded by a newer start()', async () => {
    let resolveFirstStream!: (stream: { getTracks: () => Array<{ stop: () => void }> }) => void;
    const firstStreamDeferred = new Promise<{ getTracks: () => Array<{ stop: () => void }> }>(
      (res) => {
        resolveFirstStream = res;
      },
    );
    let markFirstStreamRequested!: () => void;
    const firstStreamRequested = new Promise<void>((res) => {
      markFirstStreamRequested = res;
    });

    const track1Stop = vi.fn();
    const track2Stop = vi.fn();
    const ctx2Close = vi.fn(async () => {});
    const push2 = vi.fn();
    const holder: {
      portMessageHandler?: ((data: WorkletPcmMessage) => void) | null;
    } = {};

    const pipeline = createAudioPipeline({
      getCaptureStream: vi.fn(async (streamId: string) => {
        if (streamId === 'stream-slow-1') {
          markFirstStreamRequested();
          return firstStreamDeferred;
        }
        return { getTracks: () => [{ stop: track2Stop }] };
      }),
      createAudioContext: () => ({
        destination: { id: 'dest' },
        audioWorklet: { addModule: vi.fn(async () => {}) },
        createMediaStreamSource: vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() })),
        createWorkletNode: vi.fn(() => ({
          setMessageHandler(fn: ((data: WorkletPcmMessage) => void) | null) {
            holder.portMessageHandler = fn;
          },
          connect: vi.fn(),
          disconnect: vi.fn(),
        })),
        close: ctx2Close,
      }),
      workletModuleUrl: 'chrome-extension://test/pcm-vad-worklet.js',
      createAdapter: () => ({
        id: 'gemini-live',
        deliveryMode: 'pcm-stream',
        connect: vi.fn(async () => {}),
        pushPcmFrame: push2,
        close: vi.fn(),
      }),
      onEvent: vi.fn(),
    });

    const settings = sanitizeSettings({
      audioProvider: 'gemini-live',
      keys: { geminiApiKey: 'gm-key' },
    });

    // Launch slow start #1 and wait until it is suspended inside getCaptureStream()
    const p1 = pipeline.start('stream-slow-1', settings);
    await firstStreamRequested;

    // Supersede with start #2 while start #1 is still waiting for its MediaStream
    const p2 = pipeline.start('stream-fast-2', settings);
    await p2;

    expect(pipeline.isRunning()).toBe(true);
    expect(track2Stop).not.toHaveBeenCalled();

    // Now slow start #1 resolves its MediaStream -> must stop ONLY track1 without tearing down start #2
    resolveFirstStream({ getTracks: () => [{ stop: track1Stop }] });
    await p1;

    expect(track1Stop).toHaveBeenCalledTimes(1);
    expect(track2Stop).not.toHaveBeenCalled();
    expect(ctx2Close).not.toHaveBeenCalled();
    expect(pipeline.isRunning()).toBe(true);

    holder.portMessageHandler?.({ pcm: new Int16Array(320), capturedAtMs: 777 });
    expect(push2).toHaveBeenCalledTimes(1);

    await pipeline.stop();
  });

  it('does not tear down or reconnect a pcm-stream adapter when only backpressureMax changes', async () => {
    const connectSpy = vi.fn(async () => {});
    const closeSpy = vi.fn();
    const createAdapterSpy = vi.fn(() => ({
      id: 'gemini-live' as const,
      deliveryMode: 'pcm-stream' as const,
      connect: connectSpy,
      pushPcmFrame: vi.fn(),
      close: closeSpy,
    }));

    const pipeline = createAudioPipeline({
      getCaptureStream: vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] })),
      createAudioContext: () => ({
        destination: { id: 'dest' },
        audioWorklet: { addModule: vi.fn(async () => {}) },
        createMediaStreamSource: vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() })),
        createWorkletNode: vi.fn(() => ({
          setMessageHandler: vi.fn(),
          connect: vi.fn(),
          disconnect: vi.fn(),
        })),
        close: vi.fn(async () => {}),
      }),
      workletModuleUrl: 'chrome-extension://test/pcm-vad-worklet.js',
      createAdapter: createAdapterSpy,
      onEvent: vi.fn(),
    });

    const base = sanitizeSettings({
      audioProvider: 'gemini-live',
      backpressureMax: 2,
      keys: { geminiApiKey: 'gm-key' },
    });
    await pipeline.start('stream-bp', base);
    expect(createAdapterSpy).toHaveBeenCalledTimes(1);
    expect(connectSpy).toHaveBeenCalledTimes(1);

    await pipeline.updateSettings({ ...base, backpressureMax: 4 });
    expect(createAdapterSpy).toHaveBeenCalledTimes(1);
    expect(connectSpy).toHaveBeenCalledTimes(1);
    expect(closeSpy).not.toHaveBeenCalled();

    await pipeline.stop();
  });
});
