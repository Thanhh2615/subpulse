import type {
  AudioContextLike,
  ConnectableNodeLike,
  GainNodeLike,
  MediaStreamLike,
  WorkletNodeLike,
  WorkletPcmMessage,
} from './audio-pipeline';

export interface NativeAudioNodeLike<TNode extends object> {
  connect(destinationNode: TNode): unknown;
  disconnect(): void;
}

export interface NativeGainNodeLike<TNode extends object>
  extends NativeAudioNodeLike<TNode> {
  readonly gain: {
    value: number;
  };
}

export interface NativeWorkletNodeLike<TNode extends object>
  extends NativeAudioNodeLike<TNode> {
  readonly port: {
    onmessage: ((ev: MessageEvent) => void) | null;
  };
}

export interface NativeAudioContextLike<TStream, TNode extends object> {
  readonly state?: string;
  readonly destination: TNode;
  readonly audioWorklet: {
    addModule(moduleURL: string): Promise<void>;
  };
  createMediaStreamSource(stream: TStream): NativeAudioNodeLike<TNode>;
  createGain(): TNode & NativeGainNodeLike<TNode>;
  resume?: () => Promise<void>;
  close(): Promise<void>;
}

function isObjectRecord(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}

function extractPcmWorkletPayload(data: unknown): WorkletPcmMessage | null {
  if (
    typeof data === 'object' &&
    data !== null &&
    'pcm' in data &&
    data.pcm instanceof Int16Array &&
    'capturedAtMs' in data &&
    typeof data.capturedAtMs === 'number'
  ) {
    return { pcm: data.pcm, capturedAtMs: data.capturedAtMs };
  }
  return null;
}

export function createWebAudioContextBridge<
  TStream extends MediaStreamLike,
  TNode extends NativeAudioNodeLike<TNode> | object,
>(
  nativeCtx: NativeAudioContextLike<TStream, TNode>,
  createNativeWorkletNode: (name: string) => TNode & NativeWorkletNodeLike<TNode>,
): AudioContextLike<TStream> {
  const wrapperToNative = new WeakMap<object, TNode>();
  const directNative = new WeakMap<object, TNode>();
  directNative.set(nativeCtx.destination, nativeCtx.destination);

  function resolveNativeNode(target: unknown): TNode | null {
    if (!isObjectRecord(target)) {
      return null;
    }
    return wrapperToNative.get(target) ?? directNative.get(target) ?? null;
  }

  function connectNative(
    nativeSource: NativeAudioNodeLike<TNode>,
    destination: unknown,
  ): void {
    const resolved = resolveNativeNode(destination);
    if (!resolved) {
      throw new TypeError(
        '[SubPulse:AudioBridge] Destination is not a registered AudioNode.',
      );
    }
    nativeSource.connect(resolved);
  }

  const nativeResume = nativeCtx.resume;
  return {
    get state() {
      return nativeCtx.state;
    },
    destination: nativeCtx.destination,
    audioWorklet: nativeCtx.audioWorklet,
    resume: nativeResume ? () => nativeResume.call(nativeCtx) : undefined,

    createMediaStreamSource(stream: TStream): ConnectableNodeLike {
      const nativeSource = nativeCtx.createMediaStreamSource(stream);
      return {
        connect(destination: unknown) {
          connectNative(nativeSource, destination);
        },
        disconnect() {
          nativeSource.disconnect();
        },
      };
    },

    createGain(): GainNodeLike {
      const nativeGain = nativeCtx.createGain();
      const wrapper: GainNodeLike = {
        gain: nativeGain.gain,
        connect(destination: unknown) {
          connectNative(nativeGain, destination);
        },
        disconnect() {
          nativeGain.disconnect();
        },
      };
      wrapperToNative.set(wrapper, nativeGain);
      directNative.set(nativeGain, nativeGain);
      return wrapper;
    },

    createWorkletNode(name: string): WorkletNodeLike {
      const nativeWorklet = createNativeWorkletNode(name);
      const wrapper: WorkletNodeLike = {
        connect(destination: unknown) {
          connectNative(nativeWorklet, destination);
        },
        disconnect() {
          nativeWorklet.disconnect();
        },
        setMessageHandler(handler) {
          if (!handler) {
            nativeWorklet.port.onmessage = null;
            return;
          }
          nativeWorklet.port.onmessage = (ev: MessageEvent) => {
            const payload = extractPcmWorkletPayload(ev.data);
            if (payload) {
              handler(payload);
            }
          };
        },
      };
      wrapperToNative.set(wrapper, nativeWorklet);
      directNative.set(nativeWorklet, nativeWorklet);
      return wrapper;
    },

    close: () => nativeCtx.close(),
  };
}
