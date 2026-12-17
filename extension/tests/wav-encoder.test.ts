import { describe, expect, it } from 'vitest';
import { encodePcm16ToWav } from '../src/offscreen/wav-encoder';

describe('encodePcm16ToWav', () => {
  it('encodes 16kHz mono Int16 PCM into a valid 44-byte RIFF/WAVE buffer in memory', () => {
    const pcm = new Int16Array([0, 1200, -1200, 32767, -32768]);
    const wav = encodePcm16ToWav(pcm, 16000);

    expect(wav.byteLength).toBe(44 + pcm.length * 2);

    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    const ascii = (offset: number, len: number) =>
      String.fromCharCode(...wav.slice(offset, offset + len));

    expect(ascii(0, 4)).toBe('RIFF');
    expect(view.getUint32(4, true)).toBe(36 + pcm.length * 2);
    expect(ascii(8, 4)).toBe('WAVE');
    expect(ascii(12, 4)).toBe('fmt ');
    expect(view.getUint16(20, true)).toBe(1); // PCM format
    expect(view.getUint16(22, true)).toBe(1); // Mono
    expect(view.getUint32(24, true)).toBe(16000);
    expect(view.getUint32(28, true)).toBe(32000); // byteRate = 16000 * 2
    expect(view.getUint16(34, true)).toBe(16); // bitsPerSample
    expect(ascii(36, 4)).toBe('data');
    expect(view.getUint32(40, true)).toBe(pcm.length * 2);
    expect(view.getInt16(46, true)).toBe(1200);
    expect(view.getInt16(48, true)).toBe(-1200);
  });
});
