import { describe, expect, it } from 'vitest';
import { createMicroVadSegmenter } from '../src/core/micro-vad';

function makeFrame(amplitude: number, freqHz: number, sampleRate = 16000, samples = 320): Int16Array {
  const out = new Int16Array(samples);
  for (let i = 0; i < samples; i += 1) {
    const sample = Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amplitude;
    out[i] = Math.round(sample * 32767);
  }
  return out;
}

describe('createMicroVadSegmenter', () => {
  it('suppresses steady low-volume background noise and clicks under minSpeechMs', () => {
    const vad = createMicroVadSegmenter({ pauseMs: 320, maxSegmentMs: 2400 });

    // 1.2s steady background hum (~0.008 amplitude)
    for (let i = 0; i < 60; i += 1) {
      const seg = vad.pushFrame(makeFrame(0.008, 60), i * 20);
      expect(seg).toBeNull();
    }

    // 100ms short click (< 220ms minSpeechMs) followed by silence
    for (let i = 0; i < 5; i += 1) {
      expect(vad.pushFrame(makeFrame(0.25, 440), 1200 + i * 20)).toBeNull();
    }
    for (let i = 0; i < 20; i += 1) {
      expect(vad.pushFrame(makeFrame(0.002, 60), 1300 + i * 20)).toBeNull();
    }
  });

  it('prepends 120ms pre-roll and flushes quickly after 320ms pause', () => {
    const vad = createMicroVadSegmenter({
      preRollMs: 120,
      pauseMs: 320,
      minSpeechMs: 220,
    });

    // Silence pre-roll frames (200ms)
    for (let i = 0; i < 10; i += 1) {
      vad.pushFrame(makeFrame(0.001, 60), i * 20);
    }

    // 600ms speech
    for (let i = 0; i < 30; i += 1) {
      const emitted = vad.pushFrame(makeFrame(0.25, 320), 200 + i * 20);
      expect(emitted).toBeNull();
    }

    // 320ms trailing silence triggers pause flush
    let flushed = null;
    for (let i = 0; i < 16; i += 1) {
      flushed = vad.pushFrame(makeFrame(0.001, 60), 800 + i * 20);
      if (flushed) {
        break;
      }
    }

    expect(flushed).not.toBeNull();
    expect(flushed?.reason).toBe('pause');
    // Includes 120ms pre-roll + 600ms speech + trimmed tail (> 700ms)
    expect(flushed?.durationMs).toBeGreaterThanOrEqual(700);
    expect(flushed?.capturedAtMs).toBeLessThanOrEqual(200);
  });

  it('splits continuous 3s speech near an energy valley with 200ms tail overlap', () => {
    const vad = createMicroVadSegmenter({
      preRollMs: 120,
      pauseMs: 320,
      maxSegmentMs: 2400,
      overlapMs: 200,
    });

    // 2.0s strong speech
    let split = null;
    for (let i = 0; i < 150; i += 1) {
      const tMs = i * 20;
      // Inject a clean low-energy dip around t=2040..2120ms (frames 102..106)
      const amp = i >= 102 && i <= 106 ? 0.015 : 0.3;
      const frame = makeFrame(amp, 350);
      const out = vad.pushFrame(frame, tMs);
      if (out) {
        split = out;
        break;
      }
    }

    expect(split).not.toBeNull();
    expect(split?.reason).toBe('max-valley');
    expect(split?.durationMs).toBeGreaterThanOrEqual(1800);
    expect(split?.durationMs).toBeLessThanOrEqual(2440);

    // Remaining speech + pause flushes cleanly with overlap intact
    let second = null;
    for (let i = 0; i < 20; i += 1) {
      second = vad.pushFrame(makeFrame(0.001, 60), 3000 + i * 20);
      if (second) {
        break;
      }
    }
    expect(second).not.toBeNull();
    expect(second?.durationMs).toBeGreaterThanOrEqual(200);
  });

  it('does not copy the entire previous utterance into preRoll when preRollMs is 0', () => {
    const vad = createMicroVadSegmenter({
      preRollMs: 0,
      pauseMs: 200,
      minSpeechMs: 200,
    });

    // Utterance 1: 600ms speech + 200ms silence -> emits ~600ms segment
    for (let i = 0; i < 30; i += 1) {
      vad.pushFrame(makeFrame(0.25, 320), i * 20);
    }
    let first = null;
    for (let i = 0; i < 12; i += 1) {
      first = vad.pushFrame(makeFrame(0.001, 60), 600 + i * 20);
      if (first) break;
    }
    expect(first).not.toBeNull();

    // Utterance 2: 300ms speech + 200ms silence -> MUST NOT include Utterance 1 (~600ms) in preRoll
    for (let i = 0; i < 15; i += 1) {
      vad.pushFrame(makeFrame(0.25, 320), 2000 + i * 20);
    }
    let second = null;
    for (let i = 0; i < 12; i += 1) {
      second = vad.pushFrame(makeFrame(0.001, 60), 2300 + i * 20);
      if (second) break;
    }
    expect(second).not.toBeNull();
    expect(second!.durationMs).toBeLessThan(450);
  });
});
