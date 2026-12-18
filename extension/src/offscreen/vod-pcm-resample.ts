export const VOD_TARGET_SAMPLE_RATE = 16000;
export const MAX_VOD_SLICE_SEC = 15;
export const MAX_MSE_INIT_BYTES = 262_144;
export const MAX_MSE_SEGMENT_BYTES = 4_194_304;

export function downmixChannelsToMono(
  channels: readonly Float32Array[],
  frameCount: number,
): Float32Array {
  const count = Math.max(0, Math.floor(frameCount));
  if (count === 0 || channels.length === 0) {
    return new Float32Array(0);
  }
  const ch0 = channels[0];
  if (channels.length === 1 && ch0) {
    return ch0.length === count ? ch0 : ch0.subarray(0, count);
  }
  const mono = new Float32Array(count);
  const invChannels = 1 / channels.length;
  for (let chIdx = 0; chIdx < channels.length; chIdx += 1) {
    const plane = channels[chIdx];
    if (!plane) {
      continue;
    }
    const len = Math.min(count, plane.length);
    for (let i = 0; i < len; i += 1) {
      mono[i] = (mono[i] ?? 0) + (plane[i] ?? 0) * invChannels;
    }
  }
  return mono;
}

export function resampleMonoFloatToInt16(
  mono: Float32Array,
  sourceRate: number,
  targetRate = VOD_TARGET_SAMPLE_RATE,
): Int16Array {
  if (
    mono.length === 0 ||
    !Number.isFinite(sourceRate) ||
    sourceRate <= 0 ||
    !Number.isFinite(targetRate) ||
    targetRate <= 0
  ) {
    return new Int16Array(0);
  }

  const outLen = Math.max(1, Math.round((mono.length * targetRate) / sourceRate));
  const pcm = new Int16Array(outLen);
  const ratio = sourceRate / targetRate;
  const maxIdx = mono.length - 1;

  for (let i = 0; i < outLen; i += 1) {
    const pos = i * ratio;
    const idx = Math.min(maxIdx, Math.floor(pos));
    const nextIdx = Math.min(maxIdx, idx + 1);
    const frac = pos - idx;
    const s0 = mono[idx] ?? 0;
    const s1 = mono[nextIdx] ?? s0;
    const sample = s0 + (s1 - s0) * frac;
    const clamped = sample < -1 ? -1 : sample > 1 ? 1 : sample;
    pcm[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
  }
  return pcm;
}

export function concatInt16Chunks(chunks: readonly Int16Array[]): Int16Array {
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.length;
  }
  if (total === 0) {
    return new Int16Array(0);
  }
  const merged = new Int16Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}
