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

    hud.updateSettings({ ...DEFAULT_SETTINGS, hudAccentColor: '#ff7a00' });
    const spRoot = shadow?.querySelector('.sp-root') as HTMLElement | null;
    expect(spRoot?.style.getPropertyValue('--sp-accent')).toBe('#ff7a00');
    expect(spRoot?.style.getPropertyValue('--sp-accent-soft')).toBe('rgba(255, 122, 0, 0.13)');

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
    expect(HUD_SHADOW_STYLES).toMatch(/\.sp-stage[\s\S]*?transform:\s*translate3d\(/);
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

  it('supports lag-free 2D full-screen dragging without IPC spam during pointermove and commits once on pointerup', () => {
    const onAction = vi.fn();
    Object.defineProperty(window, 'innerWidth', { value: 1024, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 624, configurable: true });

    const hud = createHudOverlay({
      settings: { ...DEFAULT_SETTINGS, hudPosXPercent: 50, hudPosYPercent: 84, hudLocked: false },
      onAction,
    });
    hud.setActive(true);

    const shadow = document.getElementById('subpulse-hud-root')?.shadowRoot;
    const root = shadow?.querySelector('.sp-root') as HTMLElement | null;
    const stage = shadow?.querySelector('.sp-stage') as HTMLElement | null;
    const dragGrip = shadow?.querySelector('.sp-drag-grip') as HTMLElement | null;
    expect(root).not.toBeNull();
    expect(stage).not.toBeNull();
    expect(dragGrip).not.toBeNull();

    vi.spyOn(root!, 'getBoundingClientRect').mockReturnValue({
      left: 12,
      top: 12,
      right: 1012,
      bottom: 612,
      width: 1000,
      height: 600,
      x: 12,
      y: 12,
      toJSON: () => ({}),
    });
    vi.spyOn(stage!, 'getBoundingClientRect').mockReturnValue({
      left: 412,
      top: 432,
      right: 612,
      bottom: 532,
      width: 200,
      height: 100,
      x: 412,
      y: 432,
      toJSON: () => ({}),
    });

    // Start dragging from (500, 500) toward top-left corner across 20 rapid pointermove events
    dragGrip!.dispatchEvent(
      new MouseEvent('pointerdown', { clientX: 500, clientY: 500, button: 0, bubbles: true }),
    );
    for (let step = 1; step <= 20; step += 1) {
      window.dispatchEvent(
        new MouseEvent('pointermove', {
          clientX: 500 - step * 25,
          clientY: 500 - step * 25,
          bubbles: true,
        }),
      );
    }

    // ZERO onAction IPC calls while dragging -> completely eliminates storage/IPC lag storm!
    expect(onAction).not.toHaveBeenCalled();

    // Incoming stale settings echo mid-drag MUST NOT snap HUD back while dragging
    hud.updateSettings({ ...DEFAULT_SETTINGS, hudPosXPercent: 50, hudPosYPercent: 84 });
    expect(stage?.getAttribute('data-dragging')).toBe('true');

    // Release mouse -> commits final 2D position ONCE (clamped cleanly to top-left 0%, 0%)
    window.dispatchEvent(
      new MouseEvent('pointerup', { clientX: 0, clientY: 0, bubbles: true }),
    );
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onAction).toHaveBeenCalledWith({
      type: 'set-pos',
      xPercent: 0,
      yPercent: 0,
    });
    expect(root?.style.getPropertyValue('--sp-pos-x')).toBe('0%');
    expect(root?.style.getPropertyValue('--sp-pos-y')).toBe('0%');
    expect(stage?.getAttribute('data-toast-side')).toBe('bottom');

    // Double-clicking drag grip resets HUD back to default center-bottom (50%, 84%)
    dragGrip!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    expect(onAction).toHaveBeenLastCalledWith({
      type: 'set-pos',
      xPercent: 50,
      yPercent: 84,
    });

    hud.dispose();
  });

  it('cancels active drag cleanly if hudLocked turns true mid-drag and aligns edge toasts horizontally', () => {
    const onAction = vi.fn();
    const hud = createHudOverlay({
      settings: { ...DEFAULT_SETTINGS, hudPosXPercent: 50, hudPosYPercent: 84, hudLocked: false },
      onAction,
    });
    hud.setActive(true);

    const shadow = document.getElementById('subpulse-hud-root')?.shadowRoot;
    const root = shadow?.querySelector('.sp-root');
    const stage = shadow?.querySelector('.sp-stage');
    const dragGrip = shadow?.querySelector('.sp-drag-grip');
    if (
      !(root instanceof HTMLElement) ||
      !(stage instanceof HTMLElement) ||
      !(dragGrip instanceof HTMLElement)
    ) {
      throw new Error('Expected HUD elements to be mounted');
    }

    // Toast horizontal alignment adapts near left and right edges to prevent clipping
    expect(stage.getAttribute('data-toast-align')).toBe('center');
    hud.updateSettings({ ...DEFAULT_SETTINGS, hudPosXPercent: 8, hudPosYPercent: 84, hudLocked: false });
    expect(stage.getAttribute('data-toast-align')).toBe('left');
    hud.updateSettings({ ...DEFAULT_SETTINGS, hudPosXPercent: 92, hudPosYPercent: 84, hudLocked: false });
    expect(stage.getAttribute('data-toast-align')).toBe('right');
    hud.updateSettings({ ...DEFAULT_SETTINGS, hudPosXPercent: 50, hudPosYPercent: 84, hudLocked: false });

    vi.spyOn(root, 'getBoundingClientRect').mockReturnValue({
      left: 12,
      top: 12,
      right: 1012,
      bottom: 612,
      width: 1000,
      height: 600,
      x: 12,
      y: 12,
      toJSON: () => ({}),
    });
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      left: 412,
      top: 432,
      right: 612,
      bottom: 532,
      width: 200,
      height: 100,
      x: 412,
      y: 432,
      toJSON: () => ({}),
    });

    // Begin dragging
    dragGrip.dispatchEvent(
      new MouseEvent('pointerdown', { clientX: 500, clientY: 500, button: 0, bubbles: true }),
    );
    window.dispatchEvent(
      new MouseEvent('pointermove', { clientX: 300, clientY: 300, bubbles: true }),
    );
    expect(stage.getAttribute('data-dragging')).toBe('true');

    // User presses Alt+L to lock HUD while dragging -> drag must cancel immediately
    hud.updateSettings({ ...DEFAULT_SETTINGS, hudPosXPercent: 50, hudPosYPercent: 84, hudLocked: true });
    expect(stage.getAttribute('data-dragging')).toBeNull();
    expect(stage.style.getPropertyValue('--sp-drag-dx')).toBe('0px');

    // Releasing pointer afterwards MUST NOT commit any position change
    window.dispatchEvent(
      new MouseEvent('pointerup', { clientX: 250, clientY: 250, bubbles: true }),
    );
    expect(onAction).not.toHaveBeenCalled();

    hud.dispose();
  });

  it('un-fades capsule immediately when hudVisible flips false->true or reveal() is called, and shows temporary reveal toast when subtitle band is empty', () => {
    vi.useFakeTimers();
    try {
      const hud = createHudOverlay({
        settings: { ...DEFAULT_SETTINGS, hudVisible: true, hudAutoFadeMs: 1200 },
        onAction: vi.fn(),
      });
      hud.setActive(true);

      const shadow = document.getElementById('subpulse-hud-root')?.shadowRoot;
      const capsule = shadow?.querySelector('.sp-capsule');
      const toast = shadow?.querySelector('.sp-toast');

      // Let capsule auto-fade completely while subtitle band is empty
      vi.advanceTimersByTime(1500);
      expect(capsule?.getAttribute('data-faded')).toBe('true');

      // Hide HUD then show HUD again -> capsule must immediately un-fade so HUD is visible
      hud.updateSettings({ ...DEFAULT_SETTINGS, hudVisible: false, hudAutoFadeMs: 1200 });
      hud.updateSettings({ ...DEFAULT_SETTINGS, hudVisible: true, hudAutoFadeMs: 1200 });
      expect(capsule?.getAttribute('data-faded')).toBe('false');

      // Let it fade again, then call reveal() explicitly -> un-fades + shows transient toast
      vi.advanceTimersByTime(1500);
      expect(capsule?.getAttribute('data-faded')).toBe('true');

      hud.reveal('HUD đã bật · Sẵn sàng dịch');
      expect(capsule?.getAttribute('data-faded')).toBe('false');
      expect(toast?.getAttribute('data-visible')).toBe('true');
      expect(toast?.textContent).toContain('HUD đã bật');

      // Reveal toast auto-dismisses cleanly after transient window
      vi.advanceTimersByTime(3200);
      expect(toast?.getAttribute('data-visible')).toBe('false');

      hud.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('restarts capsule auto-fade timer immediately when hudAutoFadeMs changes in updateSettings', () => {
    vi.useFakeTimers();
    try {
      const hud = createHudOverlay({
        settings: { ...DEFAULT_SETTINGS, hudVisible: true, hudAutoFadeMs: 5000 },
        onAction: vi.fn(),
      });
      hud.setActive(true);
      const capsule = document
        .getElementById('subpulse-hud-root')
        ?.shadowRoot?.querySelector('.sp-capsule');
      expect(capsule?.getAttribute('data-faded')).toBe('false');

      // Shorten hudAutoFadeMs to 900ms while capsule is visible -> must fade at 950ms (not 5000ms)
      hud.updateSettings({ ...DEFAULT_SETTINGS, hudVisible: true, hudAutoFadeMs: 900 });
      vi.advanceTimersByTime(950);
      expect(capsule?.getAttribute('data-faded')).toBe('true');

      hud.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
