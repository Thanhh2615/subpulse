import { createBackpressureQueue, type BackpressureQueue } from '../core/backpressure-queue';
import {
  createMicroVadSegmenter,
  type MicroVadSegmenter,
  type VadSegment,
} from '../core/micro-vad';
import type { AudioProviderAdapter, ProviderEvent } from '../providers/types';
import type { PageContextInfo, SubPulseSettings } from '../shared/types';

export interface MediaTrackLike {
  stop(): void;
}

export interface MediaStreamLike {
  getTracks(): readonly MediaTrackLike[];
}

export interface ConnectableNodeLike {
  connect(destination: unknown): void;
  disconnect(): void;
}

export interface GainNodeLike extends ConnectableNodeLike {
  readonly gain: {
    value: number;
  };
}

export interface WorkletPcmMessage {
  readonly pcm: Int16Array;
  readonly capturedAtMs: number;
}

export interface WorkletNodeLike extends ConnectableNodeLike {
  setMessageHandler(handler: ((data: WorkletPcmMessage) => void) | null): void;
}

export interface AudioContextLike<TStream extends MediaStreamLike = MediaStreamLike> {
  readonly destination: unknown;
  readonly audioWorklet: {
    addModule(moduleURL: string): Promise<void>;
  };
  createMediaStreamSource(stream: TStream): ConnectableNodeLike;
  createWorkletNode(name: string): WorkletNodeLike;
  createGain?: () => GainNodeLike;
  close(): Promise<void>;
}

export interface AudioPipelineDeps<TStream extends MediaStreamLike = MediaStreamLike> {
  readonly getCaptureStream: (streamId: string) => Promise<TStream>;
  readonly createAudioContext: () => AudioContextLike<TStream>;
  readonly workletModuleUrl: string;
  readonly createAdapter: (
    settings: SubPulseSettings,
    pageContext?: PageContextInfo | null,
  ) => AudioProviderAdapter;
  readonly onEvent: (event: ProviderEvent) => void;
}

export interface AudioPipeline {
  start(
    streamId: string,
    settings: SubPulseSettings,
    pageContext?: PageContextInfo | null,
  ): Promise<void>;
  updateSettings(
    settings: SubPulseSettings,
    pageContext?: PageContextInfo | null,
  ): Promise<void>;
  stop(): Promise<void>;
  isRunning(): boolean;
}

export class PipelineStartError extends Error {
  readonly code: 'AUTH_REQUIRED' | 'CONNECTION_ERROR';

  constructor(code: 'AUTH_REQUIRED' | 'CONNECTION_ERROR', message: string) {
    super(message);
    this.code = code;
  }
}

export function createAudioPipeline<TStream extends MediaStreamLike = MediaStreamLike>(
  deps: AudioPipelineDeps<TStream>,
): AudioPipeline {
  let running = false;
  let activeStream: TStream | null = null;
  let activeContext: AudioContextLike<TStream> | null = null;
  let sourceNode: ConnectableNodeLike | null = null;
  let outputGainNode: GainNodeLike | null = null;
  let workletNode: WorkletNodeLike | null = null;
  let adapter: AudioProviderAdapter | null = null;
  let connectingAdapter: AudioProviderAdapter | null = null;
  let vad: MicroVadSegmenter | null = null;
  let queue: BackpressureQueue<VadSegment> | null = null;
  let currentSettings: SubPulseSettings | null = null;
  let currentPageContext: PageContextInfo | null = null;
  let swapGeneration = 0;

  function clearProcessingUnits(): void {
    queue?.clear();
    queue = null;
    vad?.reset();
    vad = null;
    if (connectingAdapter) {
      connectingAdapter.close();
      connectingAdapter = null;
    }
    if (adapter) {
      adapter.close();
      adapter = null;
    }
  }

  async function cleanupResources(): Promise<void> {
    swapGeneration += 1;
    running = false;
    currentSettings = null;
    currentPageContext = null;
    clearProcessingUnits();

    if (workletNode) {
      workletNode.setMessageHandler(null);
      workletNode.disconnect();
      workletNode = null;
    }
    if (outputGainNode) {
      outputGainNode.disconnect();
      outputGainNode = null;
    }
    if (sourceNode) {
      sourceNode.disconnect();
      sourceNode = null;
    }
    if (activeStream) {
      for (const track of activeStream.getTracks()) {
        track.stop();
      }
      activeStream = null;
    }
    if (activeContext) {
      await activeContext.close();
      activeContext = null;
    }
  }

  async function connectAdapterAndBuildUnits(
    settings: SubPulseSettings,
    pageContext: PageContextInfo | null,
    expectedGen: number,
  ): Promise<AudioProviderAdapter | null> {
    const nextAdapter = deps.createAdapter(settings, pageContext);
    let startupError: Extract<ProviderEvent, { readonly kind: 'error' }> | null = null;
    connectingAdapter = nextAdapter;

    await nextAdapter.connect({
      onEvent: (ev) => {
        if (expectedGen !== swapGeneration) {
          return;
        }
        if (ev.kind === 'error' && startupError === null && !running) {
          startupError = ev;
        }
        deps.onEvent(ev);
      },
    });

    if (connectingAdapter === nextAdapter) {
      connectingAdapter = null;
    }

    if (expectedGen !== swapGeneration) {
      nextAdapter.close();
      return null;
    }

    if (startupError !== null) {
      nextAdapter.close();
      const err: Extract<ProviderEvent, { readonly kind: 'error' }> = startupError;
      throw new PipelineStartError(err.code, err.message);
    }

    if (nextAdapter.deliveryMode === 'vad-segment') {
      vad = createMicroVadSegmenter({
        pauseMs: settings.vadPauseMs,
        maxSegmentMs: settings.vadMaxSegmentMs,
      });
      queue = createBackpressureQueue<VadSegment>(
        settings.backpressureMax,
        async (segment) => {
          await nextAdapter.processVadSegment?.(segment);
        },
      );
    } else {
      vad = null;
      queue = null;
    }

    adapter = nextAdapter;
    return nextAdapter;
  }

  function hasContextOrModelChanged(
    prev: SubPulseSettings,
    next: SubPulseSettings,
    prevPageCtx: PageContextInfo | null,
    nextPageCtx: PageContextInfo | null,
  ): boolean {
    return (
      prev.geminiLiveModel !== next.geminiLiveModel ||
      prev.geminiFlashModel !== next.geminiFlashModel ||
      prev.groqWhisperModel !== next.groqWhisperModel ||
      prev.openaiWhisperModel !== next.openaiWhisperModel ||
      prev.localWhisperModel !== next.localWhisperModel ||
      prev.localHost !== next.localHost ||
      prev.localPort !== next.localPort ||
      prev.promptPreset !== next.promptPreset ||
      prev.customSystemPrompt !== next.customSystemPrompt ||
      prev.glossaryText !== next.glossaryText ||
      prev.autoPageContext !== next.autoPageContext ||
      prev.contextWindowSize !== next.contextWindowSize ||
      JSON.stringify(prev.keys) !== JSON.stringify(next.keys) ||
      JSON.stringify(prevPageCtx ?? null) !== JSON.stringify(nextPageCtx ?? null)
    );
  }

  function needsAdapterHotSwap(
    prev: SubPulseSettings | null,
    next: SubPulseSettings,
    prevPageCtx: PageContextInfo | null,
    nextPageCtx: PageContextInfo | null,
  ): boolean {
    if (!prev) {
      return true;
    }
    return (
      prev.audioProvider !== next.audioProvider ||
      prev.textTranslator !== next.textTranslator ||
      prev.sourceLang !== next.sourceLang ||
      prev.targetLang !== next.targetLang ||
      prev.vadPauseMs !== next.vadPauseMs ||
      prev.vadMaxSegmentMs !== next.vadMaxSegmentMs ||
      prev.backpressureMax !== next.backpressureMax ||
      hasContextOrModelChanged(prev, next, prevPageCtx, nextPageCtx)
    );
  }

  return {
    async start(
      streamId: string,
      settings: SubPulseSettings,
      pageContext: PageContextInfo | null = null,
    ): Promise<void> {
      await cleanupResources();
      const startGen = ++swapGeneration;

      try {
        const resolvedPageCtx = pageContext ?? null;
        const connected = await connectAdapterAndBuildUnits(
          settings,
          resolvedPageCtx,
          startGen,
        );
        if (!connected || startGen !== swapGeneration) {
          return;
        }

        const stream = await deps.getCaptureStream(streamId);
        if (startGen !== swapGeneration) {
          for (const track of stream.getTracks()) {
            track.stop();
          }
          return;
        }
        activeStream = stream;

        const ctx = deps.createAudioContext();
        activeContext = ctx;
        await ctx.audioWorklet.addModule(deps.workletModuleUrl);
        if (startGen !== swapGeneration) {
          await cleanupResources();
          return;
        }

        const src = ctx.createMediaStreamSource(stream);
        const worklet = ctx.createWorkletNode('subpulse-pcm-processor');
        sourceNode = src;
        workletNode = worklet;

        // INVARIANT: Route captured tab audio via optional GainNode -> ctx.destination
        // (supports Silent Monitor muteTabAudio without muting Chromium's tab mixer)
        // AND route raw source -> worklet. NEVER connect worklet -> destination.
        if (ctx.createGain) {
          const gainNode = ctx.createGain();
          gainNode.gain.value = settings.muteTabAudio ? 0 : 1;
          outputGainNode = gainNode;
          src.connect(gainNode);
          gainNode.connect(ctx.destination);
        } else {
          src.connect(ctx.destination);
        }
        src.connect(worklet);

        worklet.setMessageHandler(({ pcm, capturedAtMs }) => {
          if (!running || !adapter) {
            return;
          }
          if (adapter.deliveryMode === 'pcm-stream') {
            adapter.pushPcmFrame?.(pcm, capturedAtMs);
            return;
          }
          const seg = vad?.pushFrame(pcm, capturedAtMs);
          if (seg && queue) {
            queue.enqueue(seg);
          }
        });

        currentSettings = settings;
        currentPageContext = pageContext ?? null;
        running = true;
      } catch (err: unknown) {
        await cleanupResources();
        throw err;
      }
    },

    async updateSettings(
      nextSettings: SubPulseSettings,
      pageContext?: PageContextInfo | null,
    ): Promise<void> {
      const resolvedPageCtx =
        pageContext === undefined ? currentPageContext : pageContext;
      if (outputGainNode) {
        outputGainNode.gain.value = nextSettings.muteTabAudio ? 0 : 1;
      }
      if (
        !running ||
        !needsAdapterHotSwap(
          currentSettings,
          nextSettings,
          currentPageContext,
          resolvedPageCtx,
        )
      ) {
        currentSettings = nextSettings;
        currentPageContext = resolvedPageCtx;
        return;
      }
      const prev = currentSettings;
      const prevPageCtx = currentPageContext;
      currentSettings = nextSettings;
      currentPageContext = resolvedPageCtx;
      if (
        prev &&
        prev.audioProvider === nextSettings.audioProvider &&
        prev.audioProvider !== 'gemini-live' &&
        prev.audioProvider !== 'deepgram-live' &&
        prev.textTranslator === nextSettings.textTranslator &&
        prev.vadPauseMs === nextSettings.vadPauseMs &&
        prev.vadMaxSegmentMs === nextSettings.vadMaxSegmentMs &&
        prev.backpressureMax === nextSettings.backpressureMax &&
        !hasContextOrModelChanged(prev, nextSettings, prevPageCtx, resolvedPageCtx)
      ) {
        adapter?.updateLanguages?.(nextSettings.sourceLang, nextSettings.targetLang);
        return;
      }

      const hotSwapGen = ++swapGeneration;
      clearProcessingUnits();
      await connectAdapterAndBuildUnits(nextSettings, resolvedPageCtx, hotSwapGen);
    },

    async stop(): Promise<void> {
      await cleanupResources();
    },

    isRunning(): boolean {
      return running;
    },
  };
}
