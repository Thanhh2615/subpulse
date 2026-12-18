import { describe, expect, it } from 'vitest';
import {
  concatInt16Chunks,
  downmixChannelsToMono,
  resampleMonoFloatToInt16,
} from '../src/offscreen/vod-pcm-resample';

describe('vod-pcm-resample', () => {
  it('downmixes all 6 channels of 5.1 surround audio so center-channel dialogue (ch 2) is preserved', () => {
    const frames = 256;
    const silent = new Float32Array(frames);
    const center = new Float32Array(frames);
    for (let i = 0; i < frames; i += 1) {
      center[i] = 0.8 * Math.sin((2 * Math.PI * 440 * i) / 48000);
    }
    const mono = downmixChannelsToMono(
      [silent, silent, center, silent, silent, silent],
      frames,
    );
    expect(mono.length).toBe(frames);
    let maxAbs = 0;
    for (let i = 0; i < mono.length; i += 1) {
      maxAbs = Math.max(maxAbs, Math.abs(mono[i] ?? 0));
    }
    // Preserves center channel dialogue clearly (not dropped like 2-channel stereo downmix)
    expect(maxAbs).toBeGreaterThan(0.1);
  });

  it('resamples 48kHz and 44.1kHz mono Float32 audio cleanly to 16kHz Int16 PCM with clamping', () => {
    const src48k = new Float32Array(4800);
    src48k.fill(0.5);
    src48k[0] = 2.0;
    src48k[1] = 2.0;
    src48k[2] = 2.0;
    src48k[3] = -2.0;
    src48k[4] = -2.0;
    src48k[5] = -2.0;
    const pcm48 = resampleMonoFloatToInt16(src48k, 48000, 16000);
    expect(pcm48.length).toBe(1600);
    expect(pcm48[0]).toBe(32767);
    expect(pcm48[1]).toBe(-32768);
    expect(pcm48[100]).toBeGreaterThan(16000);

    const src44k = new Float32Array(4410).fill(0.25);
    const pcm44 = resampleMonoFloatToInt16(src44k, 44100, 16000);
    expect(pcm44.length).toBe(1600);

    expect(resampleMonoFloatToInt16(new Float32Array(0), 48000)).toHaveLength(0);
    expect(resampleMonoFloatToInt16(src48k, 0)).toHaveLength(0);
  });

  it('concatenates Int16 chunks preserving order and samples', () => {
    const merged = concatInt16Chunks([
      new Int16Array([1, 2]),
      new Int16Array([3, 4, 5]),
    ]);
    expect(Array.from(merged)).toEqual([1, 2, 3, 4, 5]);
  });
});
