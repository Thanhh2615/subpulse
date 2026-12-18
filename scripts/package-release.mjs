import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { posix, relative, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const DIST = resolve(ROOT, 'extension', 'dist');
const RELEASE_DIR = resolve(ROOT, 'release');

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  let c = i;
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function walkFiles(dir, out = []) {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function buildZipBuffer(rootDir) {
  const files = walkFiles(rootDir);
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const fullPath of files) {
    const relPath = relative(rootDir, fullPath).split('\\').join(posix.sep);
    const nameBuf = Buffer.from(relPath, 'utf8');
    const rawData = readFileSync(fullPath);
    const compressed = deflateRawSync(rawData, { level: 9 });
    const useDeflate = compressed.length < rawData.length;
    const payload = useDeflate ? compressed : rawData;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(rawData);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0x5421, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(rawData.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x5421, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(rawData.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const endRecord = Buffer.alloc(22);
  endRecord.writeUInt32LE(0x06054b50, 0);
  endRecord.writeUInt16LE(0, 4);
  endRecord.writeUInt16LE(0, 6);
  endRecord.writeUInt16LE(files.length, 8);
  endRecord.writeUInt16LE(files.length, 10);
  endRecord.writeUInt32LE(centralSize, 12);
  endRecord.writeUInt32LE(offset, 16);
  endRecord.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, endRecord]);
}

// 1. Fresh production build
execFileSync(process.execPath, [resolve(ROOT, 'scripts', 'build.mjs')], {
  cwd: ROOT,
  stdio: 'inherit',
});

// 2. Verify required bundle artifacts exist
const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8'));
const manifest = JSON.parse(readFileSync(resolve(DIST, 'manifest.json'), 'utf8'));
if (pkg.version !== manifest.version) {
  throw new Error(
    `[SubPulse:Package] Version mismatch: package.json=${pkg.version} vs manifest.json=${manifest.version}`,
  );
}

const requiredFiles = [
  'manifest.json',
  'background.js',
  'offscreen.js',
  'offscreen.html',
  'vod-decode-worker.js',
  'pcm-vad-worklet.js',
  'content.js',
  'page-hook.js',
  'popup.html',
  'popup.js',
  'popup.css',
  'options.html',
  'options.js',
  'options.css',
  'tokens.css',
];
for (const rel of requiredFiles) {
  const full = resolve(DIST, rel);
  if (!existsSync(full) || statSync(full).size === 0) {
    throw new Error(`[SubPulse:Package] Missing or empty dist artifact: ${rel}`);
  }
}

// 3. Produce clean POSIX zip + SHA256SUMS.txt inside gitignored release/
rmSync(RELEASE_DIR, { recursive: true, force: true });
mkdirSync(RELEASE_DIR, { recursive: true });

const zipName = `subpulse-extension-v${pkg.version}.zip`;
const zipPath = resolve(RELEASE_DIR, zipName);
const zipBuffer = buildZipBuffer(DIST);
writeFileSync(zipPath, zipBuffer);

const sha256 = createHash('sha256').update(zipBuffer).digest('hex');
const sumsPath = resolve(RELEASE_DIR, 'SHA256SUMS.txt');
writeFileSync(sumsPath, `${sha256}  ${zipName}\n`, 'utf8');

console.log(
  `[SubPulse:Package] Created ${zipPath} (${(zipBuffer.length / 1024).toFixed(1)} KB, sha256=${sha256})`,
);
