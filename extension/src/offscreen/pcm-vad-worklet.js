// Classic AudioWorkletProcessor script (zero imports for MV3 CSP compatibility)
class SubPulsePcmProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._targetRate = 16000;
    this._chunkSamples = 320; // 20ms at 16kHz
    this._ringCapacity = 8192;
    this._ringMask = 8191;
    this._ring = new Float32Array(this._ringCapacity);
    this._readIdx = 0;
    this._writeIdx = 0;
    this._available = 0;
    this._fracPos = 0;
    this._lpfPrev = 0;
    this._outPcm = new Int16Array(this._chunkSamples);
    this._outIdx = 0;
  }

  process(inputs) {
    const firstInput = inputs[0];
    if (!firstInput || firstInput.length === 0) {
      return true;
    }

    const ch0 = firstInput[0];
    if (!ch0 || ch0.length === 0) {
      return true;
    }
    const ch1 = firstInput.length > 1 ? firstInput[1] : null;
    const hasCh1 = ch1 !== null && ch1 !== undefined && ch1.length > 0;

    const useLpf = sampleRate > this._targetRate;
    const fc = 7200;
    const twoPiFc = 2 * Math.PI * fc;
    const alpha = useLpf ? Math.min(1, twoPiFc / (sampleRate + twoPiFc)) : 1;
    let lpfPrev = this._lpfPrev;

    const len = ch0.length;
    for (let i = 0; i < len; i += 1) {
      let sample = hasCh1
        ? (ch0[i] + (i < ch1.length ? ch1[i] : 0)) * 0.5
        : ch0[i];
      if (useLpf) {
        sample = lpfPrev + alpha * (sample - lpfPrev);
        lpfPrev = sample;
      }

      this._ring[this._writeIdx] = sample;
      this._writeIdx = (this._writeIdx + 1) & this._ringMask;
      if (this._available >= this._ringCapacity) {
        this._readIdx = (this._readIdx + 1) & this._ringMask;
      } else {
        this._available += 1;
      }
    }
    this._lpfPrev = lpfPrev;

    const ratio = sampleRate / this._targetRate;
    while (this._fracPos + 1 < this._available) {
      const idx = Math.floor(this._fracPos);
      const frac = this._fracPos - idx;
      const s0 = this._ring[(this._readIdx + idx) & this._ringMask];
      const s1 = this._ring[(this._readIdx + idx + 1) & this._ringMask];
      const interpolated = s0 + (s1 - s0) * frac;
      const clamped = interpolated < -1 ? -1 : interpolated > 1 ? 1 : interpolated;
      this._outPcm[this._outIdx] =
        clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
      this._outIdx += 1;
      this._fracPos += ratio;

      if (this._outIdx >= this._chunkSamples) {
        const chunk = this._outPcm;
        this.port.postMessage(
          {
            pcm: chunk,
            capturedAtMs: Date.now(),
          },
          [chunk.buffer],
        );
        this._outPcm = new Int16Array(this._chunkSamples);
        this._outIdx = 0;
      }
    }

    const consumed = Math.min(this._available, Math.floor(this._fracPos));
    if (consumed > 0) {
      this._readIdx = (this._readIdx + consumed) & this._ringMask;
      this._available -= consumed;
      this._fracPos -= consumed;
    }

    return true;
  }
}

registerProcessor('subpulse-pcm-processor', SubPulsePcmProcessor);
