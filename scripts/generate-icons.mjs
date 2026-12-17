import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUT_DIR = resolve(__dirname, '../extension/public/icons');

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([typeBytes, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function encodePng(width, height, rgba) {
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0;
    rgba.copy(raw, rowStart + 1, y * width * 4, (y + 1) * width * 4);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = deflateSync(raw, { level: 9 });
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function insideRoundedRect(x, y, rx, ry, rw, rh, radius) {
  const cx = Math.max(rx + radius, Math.min(x, rx + rw - radius));
  const cy = Math.max(ry + radius, Math.min(y, ry + rh - radius));
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= radius * radius;
}

function samplePixel(nx, ny) {
  // Warm Film Carbon squircle (#131210 with #2b2723 border)
  const pad = 0.04;
  const outer = insideRoundedRect(nx, ny, pad, pad, 1 - 2 * pad, 1 - 2 * pad, 0.22);
  if (!outer) {
    return [0, 0, 0, 0];
  }
  const inner = insideRoundedRect(nx, ny, pad + 0.03, pad + 0.03, 1 - 2 * (pad + 0.03), 1 - 2 * (pad + 0.03), 0.19);
  let r = inner ? 19 : 43;
  let g = inner ? 18 : 39;
  let b = inner ? 16 : 35;

  // Warm Cinema Amber waveform pulse bars (#e08a3c)
  const bars = [
    { x: 0.25, w: 0.08, h: 0.18 },
    { x: 0.39, w: 0.08, h: 0.34 },
    { x: 0.53, w: 0.08, h: 0.28 },
    { x: 0.67, w: 0.08, h: 0.16 },
  ];
  const centerY = 0.42;
  for (const bar of bars) {
    const top = centerY - bar.h / 2;
    if (insideRoundedRect(nx, ny, bar.x, top, bar.w, bar.h, 0.035)) {
      r = 224;
      g = 138;
      b = 60;
    }
  }

  // Dual subtitle bars below (#f2f0ec main, #9c968d secondary)
  if (insideRoundedRect(nx, ny, 0.22, 0.67, 0.56, 0.075, 0.035)) {
    r = 242;
    g = 240;
    b = 236;
  } else if (insideRoundedRect(nx, ny, 0.31, 0.78, 0.38, 0.055, 0.025)) {
    r = 156;
    g = 150;
    b = 141;
  }

  return [r, g, b, 255];
}

function renderIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const sub = 3;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let sr = 0;
      let sg = 0;
      let sb = 0;
      let sa = 0;
      for (let sy = 0; sy < sub; sy += 1) {
        for (let sx = 0; sx < sub; sx += 1) {
          const nx = (x + (sx + 0.5) / sub) / size;
          const ny = (y + (sy + 0.5) / sub) / size;
          const [r, g, b, a] = samplePixel(nx, ny);
          sr += r * (a / 255);
          sg += g * (a / 255);
          sb += b * (a / 255);
          sa += a;
        }
      }
      const samples = sub * sub;
      const alpha = Math.round(sa / samples);
      const offset = (y * size + x) * 4;
      if (alpha > 0) {
        const aNorm = alpha / 255;
        rgba[offset] = Math.min(255, Math.round((sr / samples) / aNorm));
        rgba[offset + 1] = Math.min(255, Math.round((sg / samples) / aNorm));
        rgba[offset + 2] = Math.min(255, Math.round((sb / samples) / aNorm));
        rgba[offset + 3] = alpha;
      }
    }
  }
  return encodePng(size, size, rgba);
}

mkdirSync(OUT_DIR, { recursive: true });
for (const size of [16, 32, 48, 128]) {
  const png = renderIcon(size);
  writeFileSync(resolve(OUT_DIR, `icon-${size}.png`), png);
}
console.log('[SubPulse:Icons] Generated PNG icons 16, 32, 48, 128');
