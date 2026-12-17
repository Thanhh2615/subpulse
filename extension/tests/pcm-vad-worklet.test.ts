import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

interface PostedWorkletMessage {
  readonly pcm: Int16Array;
  readonly capturedAtMs: number;
}

interface WorkletProcessorInstance {
  process(inputs: Float32Array[][]): boolean;
}

function loadWorkletSource(): string {
  const workletPath = path.resolve(
    __dirname,
    '../src/offscreen/pcm-vad-worklet.js',
  );
  return fs.readFileSync(workletPath, 'utf8');
}

function instantiateWorklet(sampleRateValue: number): {
  readonly processor: WorkletProcessorInstance;
  readonly messages: PostedWorkletMessage[];
  readonly transfers: Transferable[][];
  readonly getFloatAllocCount: () => number;
  readonly resetFloatAllocCount: () => void;
} {
  const code = loadWorkletSource();
  const messages: PostedWorkletMessage[] = [];
  const transfers: Transferable[][] = [];
  let floatAllocCount = 0;

  const TrackedFloat32Array = new Proxy(Float32Array, {
    construct(target, args, newTarget) {
      floatAllocCount += 1;
      return Reflect.construct(target, args, newTarget);
    },
  });

  class MockAudioWorkletProcessor {
    readonly port = {
      postMessage: (
        msg: PostedWorkletMessage,
        transfer?: Transferable[],
      ): void => {
        messages.push(msg);
        if (transfer) {
          transfers.push(transfer);
        }
      },
    };
  }

  let registeredName = '';
  let registeredCtor: (new () => WorkletProcessorInstance) | null = null;

  const sandbox = {
    AudioWorkletProcessor: MockAudioWorkletProcessor,
    registerProcessor: (
      name: string,
      ctor: new () => WorkletProcessorInstance,
    ): void => {
      registeredName = name;
      registeredCtor = ctor;
    },
    sampleRate: sampleRateValue,
    Float32Array: TrackedFloat32Array,
    Int16Array,
    Math,
    Date,
  };

  vm.runInNewContext(code, sandbox);

  expect(registeredName).toBe('subpulse-pcm-processor');
  if (!registeredCtor) {
    throw new Error('subpulse-pcm-processor was not registered');
  }
  const Ctor: new () => WorkletProcessorInstance = registeredCtor;
  const processor = new Ctor();

  return {
    processor,
    messages,
    transfers,
    getFloatAllocCount: () => floatAllocCount,
    resetFloatAllocCount: () => {
      floatAllocCount = 0;
    },
  };
}

function computeRms(chunks: readonly PostedWorkletMessage[]): number {
  let sumSq = 0;
  let count = 0;
  for (const chunk of chunks) {
    for (let i = 0; i < chunk.pcm.length; i += 1) {
      const sample = (chunk.pcm[i] ?? 0) / 32768;
      sumSq += sample * sample;
      count += 1;
    }
  }
  return count > 0 ? Math.sqrt(sumSq / count) : 0;
}

describe('subpulse-pcm-processor AudioWorklet', () => {
  it('stays MV3 CSP compliant without import/export statements', () => {
    const source = loadWorkletSource();
    expect(source).not.toMatch(/^\s*(import|export)\b/m);
    expect(source).not.toMatch(/\.push\s*\(/);
    expect(source).not.toMatch(/\.splice\s*\(/);
  });

  it('allocates zero Float32Array buffers in process() and wraps >20,000 samples cleanly at 48kHz', () => {
    const {
      processor,
      messages,
      transfers,
      getFloatAllocCount,
      resetFloatAllocCount,
    } = instantiateWorklet(48000);

    // Constructor must pre-allocate the 8192-sample ring buffer
    expect(getFloatAllocCount()).toBe(1);
    resetFloatAllocCount();

    const quantum = new Float32Array(128);
    const totalSamples = 28800; // 0.6s at 48kHz -> 9600 samples at 16kHz -> 30 chunks of 320
    let sampleIdx = 0;
    while (sampleIdx < totalSamples) {
      for (let i = 0; i < 128; i += 1) {
        quantum[i] = 0.6 * Math.sin((2 * Math.PI * 440 * (sampleIdx + i)) / 48000);
      }
      const keepAlive = processor.process([[quantum]]);
      expect(keepAlive).toBe(true);
      sampleIdx += 128;
    }

    expect(getFloatAllocCount()).toBe(0);
    expect(messages).toHaveLength(30);
    expect(transfers).toHaveLength(30);
    for (let i = 0; i < messages.length; i += 1) {
      const msg = messages[i];
      expect(msg?.pcm).toBeInstanceOf(Int16Array);
      expect(msg?.pcm.length).toBe(320);
      expect(typeof msg?.capturedAtMs).toBe('number');
      expect(transfers[i]).toEqual([msg?.pcm.buffer]);
    }
    // Verify signal energy remained healthy across ring wraparound
    const lateRms = computeRms(messages.slice(15));
    expect(lateRms).toBeGreaterThan(0.35);
  });

  it('resamples >20,000 samples accurately at 44.1kHz across multiple ring wraparounds', () => {
    const { processor, messages, getFloatAllocCount, resetFloatAllocCount } =
      instantiateWorklet(44100);
    resetFloatAllocCount();

    const block128 = new Float32Array(128);
    const totalSamples = 44100; // 1.0s at 44.1kHz = 344 * 128 + 68 -> 16000 samples -> 50 chunks
    let fed = 0;
    while (fed + 128 <= totalSamples) {
      for (let i = 0; i < 128; i += 1) {
        block128[i] = 0.5 * Math.sin((2 * Math.PI * 440 * (fed + i)) / 44100);
      }
      processor.process([[block128]]);
      fed += 128;
    }
    const rem = totalSamples - fed;
    if (rem > 0) {
      const tail = new Float32Array(rem);
      for (let i = 0; i < rem; i += 1) {
        tail[i] = 0.5 * Math.sin((2 * Math.PI * 440 * (fed + i)) / 44100);
      }
      processor.process([[tail]]);
    }

    expect(getFloatAllocCount()).toBe(0);
    expect(messages).toHaveLength(50);
  });

  it('attenuates 20kHz aliasing energy strongly compared to 440Hz via 1-pole LPF', () => {
    const runTone = (freqHz: number, rateHz: number): number => {
      const { processor, messages } = instantiateWorklet(rateHz);
      const block = new Float32Array(128);
      for (let offset = 0; offset < 4800; offset += 128) {
        for (let i = 0; i < 128; i += 1) {
          block[i] = 0.8 * Math.sin((2 * Math.PI * freqHz * (offset + i)) / rateHz);
        }
        processor.process([[block]]);
      }
      return computeRms(messages.slice(1));
    };

    const rms440 = runTone(440, 48000);
    const rms20k = runTone(20000, 48000);

    expect(rms440).toBeGreaterThan(0.45);
    expect(rms20k).toBeLessThan(rms440 * 0.45);

    const rms440At44k = runTone(440, 44100);
    const rms20kAt44k = runTone(20000, 44100);
    expect(rms440At44k).toBeGreaterThan(0.45);
    expect(rms20kAt44k).toBeLessThan(rms440At44k * 0.45);
  });

  it('downmixes stereo channels inline and clamps out-of-range PCM samples', () => {
    const { processor, messages } = instantiateWorklet(16000);
    const ch0 = new Float32Array(321);
    const ch1 = new Float32Array(321);
    ch0.fill(1.0);
    ch1.fill(-1.0);
    // Samples 0..9: cancelled stereo pair -> 0
    // Sample 10..19: positive clip (2.0 + 2.0) * 0.5 -> +32767
    for (let i = 10; i < 20; i += 1) {
      ch0[i] = 2.0;
      ch1[i] = 2.0;
    }
    // Sample 20..29: negative clip (-2.0 + -2.0) * 0.5 -> -32768
    for (let i = 20; i < 30; i += 1) {
      ch0[i] = -2.0;
      ch1[i] = -2.0;
    }

    processor.process([[ch0, ch1]]);

    expect(messages).toHaveLength(1);
    expect(messages[0]?.pcm[0]).toBe(0);
    expect(messages[0]?.pcm[10]).toBe(32767);
    expect(messages[0]?.pcm[20]).toBe(-32768);
  });
});
