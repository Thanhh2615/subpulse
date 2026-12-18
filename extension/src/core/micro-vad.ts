export interface MicroVadConfig {
  readonly sampleRate?: number;
  readonly frameMs?: number;
  readonly preRollMs?: number;
  readonly pauseMs?: number;
  readonly maxSegmentMs?: number;
  readonly minSpeechMs?: number;
  readonly overlapMs?: number;
  readonly onsetFrames?: number;
}

export interface VadSegment {
  readonly pcm: Int16Array;
  readonly durationMs: number;
  readonly capturedAtMs: number;
  readonly reason: 'pause' | 'max-valley' | 'flush';
}

export interface MicroVadSegmenter {
  pushFrame(pcmFrame: Int16Array, capturedAtMs?: number): VadSegment | null;
  flush(): VadSegment | null;
  reset(): void;
}

interface BufferedFrame {
  readonly pcm: Int16Array;
  readonly rms: number;
  readonly capturedAtMs: number;
}

function measureFrame(pcm: Int16Array): { readonly rms: number; readonly zcr: number } {
  if (pcm.length === 0) {
    return { rms: 0, zcr: 0 };
  }
  let sumSq = 0;
  let crossings = 0;
  let prevSign = (pcm[0] ?? 0) >= 0;

  for (let i = 0; i < pcm.length; i += 1) {
    const norm = (pcm[i] ?? 0) / 32768;
    sumSq += norm * norm;
    const sign = (pcm[i] ?? 0) >= 0;
    if (i > 0 && sign !== prevSign) {
      crossings += 1;
    }
    prevSign = sign;
  }

  return {
    rms: Math.sqrt(sumSq / pcm.length),
    zcr: pcm.length > 1 ? crossings / (pcm.length - 1) : 0,
  };
}

function concatFrames(frames: readonly BufferedFrame[]): Int16Array {
  let totalSamples = 0;
  for (const frame of frames) {
    totalSamples += frame.pcm.length;
  }
  const merged = new Int16Array(totalSamples);
  let offset = 0;
  for (const frame of frames) {
    merged.set(frame.pcm, offset);
    offset += frame.pcm.length;
  }
  return merged;
}

export function createMicroVadSegmenter(config: MicroVadConfig = {}): MicroVadSegmenter {
  const frameMs = Math.max(10, config.frameMs ?? 20);
  const preRollFrames = Math.max(0, Math.round((config.preRollMs ?? 120) / frameMs));
  const pauseFramesLimit = Math.max(3, Math.round((config.pauseMs ?? 320) / frameMs));
  const maxSegmentFrames = Math.max(20, Math.round((config.maxSegmentMs ?? 2400) / frameMs));
  const minSpeechFrames = Math.max(2, Math.round((config.minSpeechMs ?? 220) / frameMs));
  const overlapFrames = Math.max(0, Math.round((config.overlapMs ?? 200) / frameMs));
  const onsetTarget = Math.max(1, config.onsetFrames ?? 2);

  let noiseFloorRms = 0.008;
  let preRoll: BufferedFrame[] = [];
  let onsetBuffer: BufferedFrame[] = [];
  let activeFrames: BufferedFrame[] = [];
  let inSpeech = false;
  let silenceFrames = 0;
  let activeVoicedFrames = 0;
  let continuedFromSplit = false;

  function clearSpeechState(): void {
    onsetBuffer = [];
    activeFrames = [];
    inSpeech = false;
    silenceFrames = 0;
    activeVoicedFrames = 0;
    continuedFromSplit = false;
  }

  function isVoicedFrame(rms: number, zcr: number): boolean {
    const rmsThreshold = Math.max(0.016, noiseFloorRms * 2.5);
    if (rms < rmsThreshold) {
      return false;
    }
    // Reject ultra-low-frequency DC hum unless strong
    if (zcr < 0.01 && rms < rmsThreshold * 1.8) {
      return false;
    }
    return true;
  }

  function buildSegment(
    frames: readonly BufferedFrame[],
    reason: VadSegment['reason'],
  ): VadSegment {
    const pcm = concatFrames(frames);
    const first = frames[0];
    return {
      pcm,
      durationMs: frames.length * frameMs,
      capturedAtMs: first ? first.capturedAtMs : Date.now(),
      reason,
    };
  }

  function emitMaxValleySplit(): VadSegment {
    const minSplitIdx = Math.min(
      activeFrames.length - 1,
      Math.max(Math.floor(activeFrames.length * 0.65), minSpeechFrames),
    );
    const maxSplitIdx = Math.max(
      minSplitIdx,
      activeFrames.length - Math.max(2, Math.floor(overlapFrames / 2)),
    );

    let valleyIdx = maxSplitIdx;
    let lowestRms = Number.POSITIVE_INFINITY;
    for (let i = minSplitIdx; i <= maxSplitIdx; i += 1) {
      const f = activeFrames[i];
      if (f && f.rms < lowestRms) {
        lowestRms = f.rms;
        valleyIdx = i;
      }
    }

    const headFrames = activeFrames.slice(0, valleyIdx + 1);
    const overlapStart = Math.max(0, valleyIdx + 1 - overlapFrames);
    const carriedFrames = activeFrames.slice(overlapStart);

    const segment = buildSegment(headFrames, 'max-valley');
    activeFrames = carriedFrames;
    silenceFrames = 0;
    activeVoicedFrames = carriedFrames.length;
    continuedFromSplit = true;
    return segment;
  }

  return {
    pushFrame(pcmFrame: Int16Array, capturedAtMs = Date.now()): VadSegment | null {
      const copy = new Int16Array(pcmFrame);
      const { rms, zcr } = measureFrame(copy);
      const frame: BufferedFrame = { pcm: copy, rms, capturedAtMs };
      const voiced = isVoicedFrame(rms, zcr);

      if (!inSpeech) {
        if (!voiced) {
          noiseFloorRms = Math.min(
            0.035,
            Math.max(0.004, noiseFloorRms * 0.96 + Math.min(rms, 0.04) * 0.04),
          );
          if (onsetBuffer.length > 0) {
            for (const f of onsetBuffer) {
              preRoll.push(f);
            }
            onsetBuffer = [];
          }
          preRoll.push(frame);
          while (preRoll.length > preRollFrames) {
            preRoll.shift();
          }
          return null;
        }

        onsetBuffer.push(frame);
        if (onsetBuffer.length < onsetTarget) {
          return null;
        }

        inSpeech = true;
        silenceFrames = 0;
        continuedFromSplit = false;
        activeFrames = [...preRoll, ...onsetBuffer];
        activeVoicedFrames = onsetBuffer.length;
        preRoll = [];
        onsetBuffer = [];
        return null;
      }

      activeFrames.push(frame);
      if (voiced) {
        silenceFrames = 0;
        activeVoicedFrames += 1;
      } else {
        silenceFrames += 1;
      }

      if (silenceFrames >= pauseFramesLimit) {
        const trimSilentCount = Math.max(0, silenceFrames - 2);
        const endSlice = Math.max(0, activeFrames.length - trimSilentCount);
        const speechEndFrames = activeFrames.slice(0, endSlice);
        const hasEnoughSpeech =
          activeVoicedFrames >= minSpeechFrames ||
          (continuedFromSplit && speechEndFrames.length >= Math.max(2, overlapFrames));

        const tailFrames = preRollFrames > 0 ? activeFrames.slice(-preRollFrames) : [];
        clearSpeechState();
        preRoll = tailFrames;

        if (!hasEnoughSpeech || speechEndFrames.length === 0) {
          return null;
        }
        return buildSegment(speechEndFrames, 'pause');
      }

      if (activeFrames.length >= maxSegmentFrames) {
        return emitMaxValleySplit();
      }

      return null;
    },

    flush(): VadSegment | null {
      if (!inSpeech || activeFrames.length === 0) {
        clearSpeechState();
        return null;
      }
      const frames = activeFrames;
      const enough =
        activeVoicedFrames >= minSpeechFrames ||
        (continuedFromSplit && frames.length >= Math.max(2, overlapFrames));
      clearSpeechState();
      preRoll = [];
      if (!enough) {
        return null;
      }
      return buildSegment(frames, 'flush');
    },

    reset(): void {
      preRoll = [];
      clearSpeechState();
      noiseFloorRms = 0.008;
    },
  };
}
