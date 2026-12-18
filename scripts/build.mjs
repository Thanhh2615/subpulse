import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const EXT = resolve(ROOT, 'extension');
const DIST = resolve(EXT, 'dist');

rmSync(DIST, { recursive: true, force: true });
mkdirSync(resolve(DIST, 'icons'), { recursive: true });

const common = {
  bundle: true,
  sourcemap: false,
  target: ['chrome120'],
  minify: false,
  logLevel: 'info',
};

await esbuild.build({
  ...common,
  entryPoints: {
    background: resolve(EXT, 'src/background/service-worker.ts'),
    offscreen: resolve(EXT, 'src/offscreen/offscreen.ts'),
    'vod-decode-worker': resolve(EXT, 'src/offscreen/vod-decode-worker.ts'),
    popup: resolve(EXT, 'src/popup/popup.ts'),
    options: resolve(EXT, 'src/options/options.ts'),
  },
  outdir: DIST,
  format: 'esm',
});

await esbuild.build({
  ...common,
  entryPoints: {
    content: resolve(EXT, 'src/content/content.ts'),
    'page-hook': resolve(EXT, 'src/content/page-hook.ts'),
  },
  outdir: DIST,
  format: 'iife',
});

const staticCopies = [
  ['manifest.json', 'manifest.json'],
  ['src/offscreen/pcm-vad-worklet.js', 'pcm-vad-worklet.js'],
  ['src/offscreen/offscreen.html', 'offscreen.html'],
  ['src/shared/tokens.css', 'tokens.css'],
  ['src/popup/popup.html', 'popup.html'],
  ['src/popup/popup.css', 'popup.css'],
  ['src/options/options.html', 'options.html'],
  ['src/options/options.css', 'options.css'],
];

for (const [srcRel, destRel] of staticCopies) {
  const srcPath = resolve(EXT, srcRel);
  if (!existsSync(srcPath)) {
    throw new Error(`[SubPulse:Build] Missing static file: ${srcPath}`);
  }
  cpSync(srcPath, resolve(DIST, destRel));
}

const fontsSrc = resolve(EXT, 'public/fonts');
if (existsSync(fontsSrc)) {
  cpSync(fontsSrc, resolve(DIST, 'fonts'), { recursive: true });
}

const iconsSrc = resolve(EXT, 'public/icons');
if (existsSync(iconsSrc)) {
  cpSync(iconsSrc, resolve(DIST, 'icons'), { recursive: true });
}

console.log(`[SubPulse:Build] Bundle written cleanly to ${DIST}`);
