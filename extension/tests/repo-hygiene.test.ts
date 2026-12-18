import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(__dirname, '..', '..');

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  '.venv',
  '.venv-whisper',
  '__pycache__',
  '.pytest_cache',
  'release',
]);

const TEXT_EXTS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.mjs',
  '.cjs',
  '.py',
  '.css',
  '.html',
  '.md',
  '.json',
  '.toml',
  '.yml',
  '.yaml',
  '.ps1',
  '.sh',
]);

function walkTextFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) {
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTextFiles(full, out);
    } else if (entry.isFile() && TEXT_EXTS.has(extname(entry.name).toLowerCase())) {
      out.push(full);
    }
  }
  return out;
}

describe('SubPulse repository hygiene, version alignment, and CI contracts', () => {
  it('aligns version across Node, Extension manifest, Options UI, and Python Companion', () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as {
      version: string;
    };
    const manifest = JSON.parse(
      readFileSync(join(REPO_ROOT, 'extension', 'manifest.json'), 'utf8'),
    ) as { version: string };
    const pyproject = readFileSync(join(REPO_ROOT, 'companion', 'pyproject.toml'), 'utf8');
    const pyInit = readFileSync(
      join(REPO_ROOT, 'companion', 'subpulse_companion', '__init__.py'),
      'utf8',
    );
    const optionsHtml = readFileSync(
      join(REPO_ROOT, 'extension', 'src', 'options', 'options.html'),
      'utf8',
    );

    const expectedVersion = pkg.version;
    expect(expectedVersion).toMatch(/^\d+\.\d+\.\d+$/);
    expect(manifest.version).toBe(expectedVersion);
    expect(pyproject).toMatch(new RegExp(`^version\\s*=\\s*"${expectedVersion.replaceAll('.', '\\.')}"`, 'm'));
    expect(pyInit).toContain(`__version__ = "${expectedVersion}"`);
    expect(optionsHtml).toContain(`<span class="appversion mono">${expectedVersion}</span>`);
  });

  it('contains zero legacy/reference project names, personal paths, or hardcoded API keys', () => {
    const forbiddenTokens = [
      ['unified', '2api'].join(''),
      ['alias', 'mode'].join(''),
      ['camou', 'cat'].join(''),
      ['obs', 'cura'].join(''),
      ['hide', 'mium'].join(''),
      ['data', 'noa'].join(''),
      ['vi', 'ai'].join(''),
      `\\b${['m', 'kt'].join('')}\\b`,
      ['C:\\\\Users\\\\', 'Vi', 'tech'].join(''),
      ['\\.gemini\\\\antigravity\\\\', 'scratch'].join(''),
      ['AI', 'za[0-9A-Za-z_-]{20,}'].join(''),
      ['sk-', 'u2a-[0-9A-Za-z_-]{12,}'].join(''),
      ['gh', 'p_[0-9A-Za-z]{20,}'].join(''),
    ];
    const forbiddenRe = new RegExp(`(${forbiddenTokens.join('|')})`, 'i');

    const violations: string[] = [];
    for (const file of walkTextFiles(REPO_ROOT)) {
      const content = readFileSync(file, 'utf8');
      const hit = content.match(forbiddenRe);
      if (hit) {
        violations.push(`${relative(REPO_ROOT, file)}: ${hit[0]}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it('ships LICENSE, SECURITY.md, and SHA-pinned GitHub Actions CI workflow', () => {
    expect(existsSync(join(REPO_ROOT, 'LICENSE'))).toBe(true);
    expect(existsSync(join(REPO_ROOT, 'SECURITY.md'))).toBe(true);

    const ciPath = join(REPO_ROOT, '.github', 'workflows', 'ci.yml');
    expect(existsSync(ciPath)).toBe(true);
    const ciContent = readFileSync(ciPath, 'utf8');
    expect(ciContent).toMatch(/^permissions:\s*\r?\n\s+contents:\s*read\b/m);
    const usesRefs = [...ciContent.matchAll(/^\s*(?:-\s+)?uses:\s*([^\s#]+)/gm)].map(
      (m) => m[1],
    );
    expect(usesRefs.length).toBeGreaterThanOrEqual(3);
    for (const ref of usesRefs) {
      expect(ref).toMatch(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[0-9a-f]{40}$/);
    }
  });

  it('includes complete bilingual documentation and visual demo assets', () => {
    const requiredDocs = [
      'README.md',
      'README.vi.md',
      'CHANGELOG.md',
      'docs/ARCHITECTURE.md',
      'docs/ENGINES_AND_LATENCY.md',
      'docs/CONTEXT_AND_PROMPTS.md',
      'docs/LOCAL_COMPANION.md',
      'docs/TROUBLESHOOTING.md',
      'docs/assets/options-engines-dark.png',
      'docs/assets/options-engines-light.png',
      'docs/assets/options-context-dark.png',
      'docs/assets/options-hud-dark.png',
      'docs/assets/popup-dark.png',
      'docs/assets/cinema-hud-demo.png',
    ];
    for (const rel of requiredDocs) {
      expect(existsSync(join(REPO_ROOT, rel)), `Missing doc/asset: ${rel}`).toBe(true);
    }
  });
});
