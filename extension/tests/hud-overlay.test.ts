import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHudOverlay } from '../src/content/hud-overlay';
import { HUD_SHADOW_STYLES } from '../src/content/hud-styles';
import { DEFAULT_SETTINGS } from '../src/shared/settings';

describe('createHudOverlay', () => {
  afterEach(() => {
    document.documentElement.querySelectorAll('#subpulse-hud-root').forEach((n) => n.remove());
    document.body.innerHTML = '';
  });

  it('mounts Shadow DOM, re-parents cleanly into fullscreenElement and restores on exit, and honors setActive', () => {
    const hud = createHudOverlay({
      settings: DEFAULT_SETTINGS,
      onAction: vi.fn(),
    });

    const host = document.getElementById('subpulse-hud-root');
    expect(host).not.toBeNull();
    expect(host?.parentElement).toBe(document.documentElement);
    expect(host?.shadowRoot).not.toBeNull();

    // Enter fullscreen on inner player wrapper -> host re-parents directly inside it
    const playerWrapper = document.createElement('div');
    document.body.appendChild(playerWrapper);
    hud.mountForFullscreen(playerWrapper);
    expect(host?.parentElement).toBe(playerWrapper);

    // Exit fullscreen -> returns cleanly to documentElement
    hud.mountForFullscreen(null);
    expect(host?.parentElement).toBe(document.documentElement);

    // Enter fullscreen on raw <video> -> uses Top Layer manual popover fallback without nesting inside <video>
    const videoEl = document.createElement('video');
    document.body.appendChild(videoEl);
    hud.mountForFullscreen(videoEl);
    expect(host?.parentElement).toBe(document.documentElement);
    expect(host?.getAttribute('popover')).toBe('manual');

    // Exit fullscreen -> clears popover attribute safely
    hud.mountForFullscreen(null);
    expect(host?.hasAttribute('popover')).toBe(false);

    // Deactivating frame hides overlay completely without removing host permanently
    hud.setActive(false);
    expect(host?.style.display).toBe('none');
    hud.setActive(true);
    expect(host?.style.display).not.toBe('none');

    hud.dispose();
    expect(document.getElementById('subpulse-hud-root')).toBeNull();
  });

  it('renders stable vs unstable prefix spans, switches backdrops, and caps transcript rail at 100 items', () => {
    const onAction = vi.fn();
    const hud = createHudOverlay({
      settings: { ...DEFAULT_SETTINGS, bilingual: true, hudBackdrop: 'cinema' },
      onAction,
    });
    hud.setActive(true);

    const shadow = document.getElementById('subpulse-hud-root')?.shadowRoot;
    expect(shadow).not.toBeNull();

    hud.renderSubtitle({
      stableText: 'Xin chào',
      unstableText: 'mọi người',
      originalText: 'Hello everyone',
      telemetryMode: 'LIVE',
      latencyMs: 420,
      timeLabel: '00:12',
      isFinal: false,
    });

    expect(shadow?.querySelector('.sp-stable')?.textContent).toBe('Xin chào');
    expect(shadow?.querySelector('.sp-unstable')?.textContent).toBe('mọi người');
    expect(shadow?.querySelector('.sp-orig')?.textContent).toBe('Hello everyone');
    expect(shadow?.querySelector('.sp-telemetry')?.textContent).toContain('LIVE');
    expect(shadow?.querySelector('.sp-telemetry')?.textContent).toContain('420ms');

    const box = shadow?.querySelector('.sp-sub-band');
    expect(box?.getAttribute('data-backdrop')).toBe('cinema');

    hud.updateSettings({ ...DEFAULT_SETTINGS, bilingual: false, hudBackdrop: 'solid' });
    expect(box?.getAttribute('data-backdrop')).toBe('solid');
    expect((shadow?.querySelector('.sp-orig') as HTMLElement | null)?.style.display).toBe('none');

    // Push 120 final lines -> transcript rail retains latest 100 items
    for (let i = 1; i <= 120; i += 1) {
      hud.renderSubtitle({
        stableText: `Line ${i}`,
        unstableText: '',
        originalText: `Orig ${i}`,
        telemetryMode: 'SUB',
        latencyMs: 0,
        timeLabel: '00:20',
        isFinal: true,
      });
    }

    const railItems = shadow?.querySelectorAll('.sp-rail-item');
    expect(railItems?.length).toBe(100);
    expect(railItems?.[0]?.textContent).toContain('Line 120');
    expect(railItems?.[99]?.textContent).toContain('Line 21');

    hud.dispose();
  });

  it('keeps error toast visible across untranslated fallback renders, clears it on final translated subtitle, and keeps toast out of flex flow', () => {
    expect(HUD_SHADOW_STYLES).toMatch(/\.sp-stage[\s\S]*?transform:\s*translate\(-50%,\s*-100%\)/);
    expect(HUD_SHADOW_STYLES).toMatch(/\.sp-toast[\s\S]*?position:\s*absolute/);

    const hud = createHudOverlay({
      settings: DEFAULT_SETTINGS,
      onAction: vi.fn(),
    });
    hud.setActive(true);

    const shadow = document.getElementById('subpulse-hud-root')?.shadowRoot;
    const toast = shadow?.querySelector('.sp-toast');

    hud.showNotice('[SubPulse:OpenAICompat] HTTP 404');
    expect(toast?.getAttribute('data-visible')).toBe('true');

    // Untranslated fallback (isFinal: false) must NOT flicker the error toast off
    hud.renderSubtitle({
      stableText: 'Hello',
      unstableText: '',
      originalText: 'Hello',
      telemetryMode: 'SUB',
      latencyMs: null,
      isFinal: false,
    });
    expect(toast?.getAttribute('data-visible')).toBe('true');

    // Translated final subtitle clears the previous error toast cleanly
    hud.renderSubtitle({
      stableText: 'Xin chào',
      unstableText: '',
      originalText: 'Hello',
      telemetryMode: 'SUB',
      latencyMs: 0,
      isFinal: true,
    });
    expect(toast?.getAttribute('data-visible')).toBe('false');

    hud.dispose();
  });

  it('windows long subtitles on HUD while retaining complete untruncated text in transcript rail and adapting on font resize', () => {
    expect(HUD_SHADOW_STYLES).not.toMatch(/\.sp-trans[\s\S]*?-webkit-line-clamp:\s*2/);

    const hud = createHudOverlay({
      settings: { ...DEFAULT_SETTINGS, bilingual: true, fontSizePx: 22 },
      onAction: vi.fn(),
    });
    hud.setActive(true);

    const shadow = document.getElementById('subpulse-hud-root')?.shadowRoot;
    const longOrig =
      'Raise your right hand and repeat after me. I, Ronald Reagan, do solemnly swear that I will faithfully execute the Office of President of the United States, and will to the best of my ability, preserve, protect and defend the Constitution. So help me God.';
    const longTrans =
      'và giơ tay phải lên và đọc theo tôi. Tôi, Ronald Reagan, xin trịnh trọng tuyên thệ rằng tôi sẽ thực hiện trung thành chức vụ Tổng thống Hợp chủng quốc Hoa Kỳ, và tận tâm bảo vệ, che chở và giữ gìn Hiến pháp Hợp chủng quốc Hoa Kỳ. Xin Chúa phù hộ.';

    hud.renderSubtitle({
      stableText: longTrans,
      unstableText: '',
      originalText: longOrig,
      telemetryMode: 'LIVE',
      latencyMs: 520,
      timeLabel: '03:52',
      isFinal: true,
    });

    const renderedTrans = shadow?.querySelector('.sp-stable')?.textContent ?? '';
    const renderedOrig = shadow?.querySelector('.sp-orig')?.textContent ?? '';
    expect(renderedTrans.startsWith('…')).toBe(true);
    expect(Array.from(renderedTrans).length).toBeLessThanOrEqual(130);
    expect(renderedTrans.endsWith('Xin Chúa phù hộ.')).toBe(true);
    expect(renderedOrig.startsWith('…')).toBe(true);
    expect(Array.from(renderedOrig).length).toBeLessThanOrEqual(115);
    expect(renderedOrig.endsWith('So help me God.')).toBe(true);

    // Transcript rail must retain 100% untruncated content
    const railItems = shadow?.querySelectorAll('.sp-rail-item');
    expect(railItems?.length).toBe(1);
    expect(railItems?.[0]?.querySelector('.sp-rail-trans')?.textContent).toBe(longTrans);
    expect(railItems?.[0]?.querySelector('.sp-rail-orig')?.textContent).toBe(longOrig);

    // Increasing font size to 36px tightens HUD display window immediately without adding duplicate rail item
    hud.updateSettings({ ...DEFAULT_SETTINGS, bilingual: true, fontSizePx: 36 });
    const resizedTrans = shadow?.querySelector('.sp-stable')?.textContent ?? '';
    expect(resizedTrans.startsWith('…')).toBe(true);
    expect(Array.from(resizedTrans).length).toBeLessThanOrEqual(79);
    expect(resizedTrans.endsWith('Xin Chúa phù hộ.')).toBe(true);
    expect(shadow?.querySelectorAll('.sp-rail-item').length).toBe(1);

    hud.dispose();
  });
});
