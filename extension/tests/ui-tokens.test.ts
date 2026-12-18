import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HUD_SHADOW_STYLES } from '../src/content/hud-styles';
import { applyUiThemeMode } from '../src/shared/theme';

const tokensCss = readFileSync(
  resolve(__dirname, '../src/shared/tokens.css'),
  'utf8',
);
const popupCss = readFileSync(
  resolve(__dirname, '../src/popup/popup.css'),
  'utf8',
);
const optionsCss = readFileSync(
  resolve(__dirname, '../src/options/options.css'),
  'utf8',
);
const optionsHtml = readFileSync(
  resolve(__dirname, '../src/options/options.html'),
  'utf8',
);
const popupHtml = readFileSync(
  resolve(__dirname, '../src/popup/popup.html'),
  'utf8',
);

function readCssVar(block: string, name: string): string {
  const match = block.match(new RegExp(`${name}:\\s*([^;]+);`, 'm'));
  return match?.[1]?.trim() ?? '';
}

function contrastRatio(foreground: string, background: string): number {
  const luminance = (hex: string): number => {
    const channels = hex.match(/[\da-f]{2}/gi)?.map((channel) => {
      const value = parseInt(channel, 16) / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    if (!channels || channels.length !== 3) {
      throw new Error(`Expected six-digit hex color, received: "${hex}"`);
    }
    const [r = 0, g = 0, b = 0] = channels;
    return r * 0.2126 + g * 0.7152 + b * 0.0722;
  };
  const l1 = luminance(foreground);
  const l2 = luminance(background);
  const bright = Math.max(l1, l2);
  const dark = Math.min(l1, l2);
  return (bright + 0.05) / (dark + 0.05);
}

describe('SubPulse flat OLED/Porcelain design tokens and unslop rules', () => {
  afterEach(() => {
    document.documentElement.removeAttribute('data-theme');
    document.documentElement.removeAttribute('data-theme-mode');
    document.documentElement.removeAttribute('data-theme-switching');
  });

  it('keeps WCAG AA (>= 4.5:1) contrast on all text, button, nav, and semantic pairs in both themes', () => {
    const lightBlock = tokensCss.match(/:root\s*\{([^}]+)\}/)?.[1] ?? '';
    const darkBlock =
      tokensCss.match(/:root\[data-theme="dark"\]\s*\{([^}]+)\}/)?.[1] ?? '';

    expect(lightBlock).not.toBe('');
    expect(darkBlock).not.toBe('');

    const pairs: Array<readonly [string, string]> = [
      ['--text-1', '--surface'],
      ['--text-2', '--surface-2'],
      ['--text-3', '--surface-2'],
      ['--btn-primary-text', '--btn-primary-bg'],
      ['--btn-primary-text', '--btn-primary-hover'],
      ['--btn-accent-text', '--accent'],
      ['--btn-sec-text', '--btn-sec-bg'],
      ['--ok-text', '--ok-bg'],
      ['--warn-text', '--warn-bg'],
      ['--bad-text', '--bad-bg'],
      ['--accent-text', '--accent-soft'],
      ['--nav-active-text', '--nav-active-bg'],
    ];

    for (const [label, block] of [
      ['light', lightBlock],
      ['dark', darkBlock],
    ] as const) {
      for (const [fg, bg] of pairs) {
        const ratio = contrastRatio(readCssVar(block, fg), readCssVar(block, bg));
        expect(ratio, `${label}: ${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
      }
      for (const surface of ['--bg', '--surface', '--surface-2', '--surface-3']) {
        const focusRatio = contrastRatio(
          readCssVar(block, '--focus-outline'),
          readCssVar(block, surface),
        );
        expect(focusRatio, `${label}: --focus-outline on ${surface}`).toBeGreaterThanOrEqual(
          3.0,
        );
      }
    }
  });

  it('uses pure #000000 OLED dark ground and #f1f3f7 light ground with four distinct surface elevation steps', () => {
    const lightBlock = tokensCss.match(/:root\s*\{([^}]+)\}/)?.[1] ?? '';
    const darkBlock =
      tokensCss.match(/:root\[data-theme="dark"\]\s*\{([^}]+)\}/)?.[1] ?? '';

    expect(readCssVar(lightBlock, '--bg').toLowerCase()).toBe('#f1f3f7');
    expect(readCssVar(darkBlock, '--bg').toLowerCase()).toBe('#000000');

    const darkSteps = [
      readCssVar(darkBlock, '--bg').toLowerCase(),
      readCssVar(darkBlock, '--sidebar-bg').toLowerCase(),
      readCssVar(darkBlock, '--surface').toLowerCase(),
      readCssVar(darkBlock, '--surface-2').toLowerCase(),
    ];
    expect(new Set(darkSteps).size).toBe(4);
  });

  it('bundles Geist font and editorial micro-dot grid while forbidding gradients, neon rails, glass blur, violet slop, and pill radii', () => {
    expect(tokensCss).toContain('@font-face');
    expect(tokensCss).toContain('font-family: "Geist"');
    expect(tokensCss).toContain('url("fonts/geist.woff2")');
    expect(tokensCss).toContain('background-size: 18px 18px;');

    const surfaceStyles = [tokensCss, popupCss, optionsCss].join('\n');
    expect(surfaceStyles).not.toContain('linear-gradient');
    expect(surfaceStyles).not.toContain('neon-rail');
    expect(surfaceStyles).not.toContain('backdrop-filter');
    expect(surfaceStyles).not.toContain('inset 0 1px 0');

    const allStyles = [surfaceStyles, HUD_SHADOW_STYLES].join('\n');
    expect(allStyles).not.toMatch(/999px|9999px/);
    expect(allStyles).not.toMatch(/#(8b5cf6|a855f7|7c3aed|9333ea|c084fc)/i);
    expect(HUD_SHADOW_STYLES).not.toContain('linear-gradient');

    expect(popupHtml).toContain('href="tokens.css"');
    expect(popupHtml).not.toContain('neon-rail');
    expect(popupHtml).not.toContain('editorial-canvas');
    expect(optionsHtml).toContain('href="tokens.css"');
    expect(optionsHtml).toContain('class="sheet-body editorial-canvas"');
    expect(optionsHtml).not.toContain('neon-rail');
    expect(optionsHtml).not.toContain('STREAM PREVIEW');
    expect(tokensCss).toMatch(/\[hidden\]\s*\{[^}]*display:\s*none\s*!important;/);
  });

  it('applies SubPulse zero-flash theme switching attributes cleanly', () => {
    expect(applyUiThemeMode('dark')).toBe('dark');
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(document.documentElement.getAttribute('data-theme-mode')).toBe('dark');

    expect(applyUiThemeMode('light')).toBe('light');
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    expect(document.documentElement.getAttribute('data-theme-mode')).toBe('light');
    expect(document.documentElement.hasAttribute('data-theme-switching')).toBe(false);
  });
});
