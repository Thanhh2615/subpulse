import {
  computeHudMaxChars,
  formatHudDisplayWindow,
  formatHudOriginalWindow,
} from '../core/hud-text-window';
import { hexToRgba } from '../shared/settings';
import type {
  HudBackdrop,
  HudSubtitlePayload,
  SubPulseSettings,
  TranscriptEntry,
} from '../shared/types';
import { HUD_SHADOW_STYLES } from './hud-styles';

export type HudAction =
  | { readonly type: 'toggle-enabled' }
  | { readonly type: 'toggle-bilingual' }
  | { readonly type: 'toggle-lock' }
  | { readonly type: 'toggle-hidden' }
  | { readonly type: 'font-delta'; readonly delta: number }
  | { readonly type: 'cycle-backdrop'; readonly next: HudBackdrop }
  | {
      readonly type: 'set-pos';
      readonly xPercent: number;
      readonly yPercent: number;
    }
  | { readonly type: 'open-options' };

export type PublicHudSettings = Omit<SubPulseSettings, 'keys'>;

export interface HudOverlayConfig {
  readonly settings: PublicHudSettings;
  readonly onAction: (action: HudAction) => void;
}

export interface HudOverlay {
  setActive(active: boolean): void;
  mountForFullscreen(fullscreenElement: Element | null): void;
  updateSettings(settings: PublicHudSettings): void;
  renderSubtitle(payload: HudSubtitlePayload): void;
  reveal(toastText?: string): void;
  showNotice(message: string): void;
  clearNotice(): void;
  dispose(): void;
}

const HOST_ID = 'subpulse-hud-root';
const MAX_TRANSCRIPT_ITEMS = 100;
const BACKDROP_ORDER: readonly HudBackdrop[] = ['glass', 'cinema', 'solid'];

export function createHudOverlay(config: HudOverlayConfig): HudOverlay {
  const existing = document.getElementById(HOST_ID);
  if (existing) {
    existing.remove();
  }

  let settings = config.settings;
  let active = true;
  let railOpen = false;
  let capsuleHovered = false;
  let dragging = false;
  let dragPointerId: number | null = null;
  let dragCaptureTarget: Element | null = null;
  let dragStartClientX = 0;
  let dragStartClientY = 0;
  let dragStartOffsetX = 0;
  let dragStartOffsetY = 0;
  let revealToastTimer: ReturnType<typeof setTimeout> | null = null;

  function clearRevealToastTimer(): void {
    if (revealToastTimer !== null) {
      clearTimeout(revealToastTimer);
      revealToastTimer = null;
    }
  }
  let dragMaxTravelX = 0;
  let dragMaxTravelY = 0;
  let dragPendingDx = 0;
  let dragPendingDy = 0;
  let dragMoved = false;
  let dragRafId: number | null = null;
  let autoFadeTimer: ReturnType<typeof setTimeout> | null = null;
  let lastLoggedKey = '';
  let lastRenderedPayload: HudSubtitlePayload | null = null;
  const history: TranscriptEntry[] = [];

  const host = document.createElement('div');
  host.id = HOST_ID;
  host.style.display = 'none';

  const shadow = host.attachShadow({ mode: 'open' });
  let styleNode: HTMLStyleElement | null = null;
  if (
    typeof CSSStyleSheet !== 'undefined' &&
    'replaceSync' in CSSStyleSheet.prototype &&
    Array.isArray(shadow.adoptedStyleSheets)
  ) {
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(HUD_SHADOW_STYLES);
      shadow.adoptedStyleSheets = [sheet];
    } catch {
      styleNode = document.createElement('style');
      styleNode.textContent = HUD_SHADOW_STYLES;
    }
  } else {
    styleNode = document.createElement('style');
    styleNode.textContent = HUD_SHADOW_STYLES;
  }

  const root = document.createElement('div');
  root.className = 'sp-root';

  const stage = document.createElement('div');
  stage.className = 'sp-stage';

  const subBand = document.createElement('div');
  subBand.className = 'sp-sub-band';
  subBand.setAttribute('data-empty', 'true');

  const origEl = document.createElement('div');
  origEl.className = 'sp-orig';

  const transEl = document.createElement('div');
  transEl.className = 'sp-trans';

  const stableSpan = document.createElement('span');
  stableSpan.className = 'sp-stable';
  const spaceNode = document.createTextNode('');
  const unstableSpan = document.createElement('span');
  unstableSpan.className = 'sp-unstable';

  transEl.append(stableSpan, spaceNode, unstableSpan);
  subBand.append(origEl, transEl);

  const toastEl = document.createElement('div');
  toastEl.className = 'sp-toast';
  toastEl.setAttribute('data-visible', 'false');
  const toastMsg = document.createElement('span');
  const toastBtn = document.createElement('button');
  toastBtn.className = 'sp-btn';
  toastBtn.textContent = 'Cài đặt';
  toastBtn.addEventListener('click', () => {
    config.onAction({ type: 'open-options' });
  });
  toastEl.append(toastMsg, toastBtn);

  const capsule = document.createElement('div');
  capsule.className = 'sp-capsule';

  const dragGrip = document.createElement('span');
  dragGrip.className = 'sp-drag-grip';
  dragGrip.title = 'Kéo tự do toàn màn hình (nhấp đúp để đặt lại vị trí mặc định)';
  dragGrip.textContent = '::';

  const telemetryPill = document.createElement('span');
  telemetryPill.className = 'sp-telemetry';
  telemetryPill.setAttribute('data-mode', 'IDLE');
  telemetryPill.textContent = 'IDLE';

  const toggleBtn = document.createElement('button');
  toggleBtn.className = 'sp-btn';
  const biBtn = document.createElement('button');
  biBtn.className = 'sp-btn';
  biBtn.textContent = 'Song ngữ';
  const fontDownBtn = document.createElement('button');
  fontDownBtn.className = 'sp-btn';
  fontDownBtn.textContent = 'A-';
  const fontUpBtn = document.createElement('button');
  fontUpBtn.className = 'sp-btn';
  fontUpBtn.textContent = 'A+';
  const backdropBtn = document.createElement('button');
  backdropBtn.className = 'sp-btn';
  const lockBtn = document.createElement('button');
  lockBtn.className = 'sp-btn';
  const railBtn = document.createElement('button');
  railBtn.className = 'sp-btn';
  railBtn.textContent = 'Thoại';
  const hideBtn = document.createElement('button');
  hideBtn.className = 'sp-btn';
  hideBtn.textContent = 'Ẩn';

  capsule.append(
    dragGrip,
    telemetryPill,
    toggleBtn,
    biBtn,
    fontDownBtn,
    fontUpBtn,
    backdropBtn,
    lockBtn,
    railBtn,
    hideBtn,
  );

  stage.append(subBand, toastEl, capsule);

  const rail = document.createElement('aside');
  rail.className = 'sp-rail';
  rail.setAttribute('data-open', 'false');

  const railHead = document.createElement('div');
  railHead.className = 'sp-rail-head';
  const railTitle = document.createElement('span');
  railTitle.textContent = 'Lịch sử thoại HUD (100 dòng gần nhất)';
  const railCloseBtn = document.createElement('button');
  railCloseBtn.className = 'sp-btn';
  railCloseBtn.textContent = 'Đóng';
  railHead.append(railTitle, railCloseBtn);

  const railList = document.createElement('div');
  railList.className = 'sp-rail-list';
  rail.append(railHead, railList);

  root.append(stage, rail);
  if (styleNode) {
    shadow.append(styleNode, root);
  } else {
    shadow.append(root);
  }

  const mountTarget = document.documentElement ?? document.body;
  mountTarget?.appendChild(host);

  function bumpCapsuleVisibility(): void {
    capsule.setAttribute('data-faded', 'false');
    if (autoFadeTimer) {
      clearTimeout(autoFadeTimer);
    }
    autoFadeTimer = setTimeout(() => {
      if (!railOpen && !capsuleHovered && !dragging) {
        capsule.setAttribute('data-faded', 'true');
      }
    }, settings.hudAutoFadeMs);
  }

  function syncStagePosition(xPercent: number, yPercent: number): void {
    const clampedX = Math.min(100, Math.max(0, Math.round(xPercent * 10) / 10));
    const clampedY = Math.min(100, Math.max(0, Math.round(yPercent * 10) / 10));
    root.style.setProperty('--sp-pos-x', `${clampedX}%`);
    root.style.setProperty('--sp-pos-y', `${clampedY}%`);
    stage.setAttribute('data-toast-side', clampedY < 22 ? 'bottom' : 'top');
    stage.setAttribute(
      'data-toast-align',
      clampedX < 25 ? 'left' : clampedX > 75 ? 'right' : 'center',
    );
  }

  function applySettingsToDom(): void {
    root.style.setProperty('--sp-font', `${settings.fontSizePx}px`);
    root.style.setProperty('--sp-opacity', String(settings.hudOpacity));
    root.style.setProperty('--sp-accent', settings.hudAccentColor);
    root.style.setProperty('--sp-accent-soft', hexToRgba(settings.hudAccentColor, 0.13));
    root.style.setProperty('--sp-accent-border', hexToRgba(settings.hudAccentColor, 0.32));
    if (!dragging) {
      syncStagePosition(settings.hudPosXPercent, settings.hudPosYPercent);
    }

    root.classList.toggle('sp-hidden', !settings.hudVisible);
    subBand.setAttribute('data-backdrop', settings.hudBackdrop);
    origEl.style.display = settings.bilingual ? 'block' : 'none';

    toggleBtn.textContent = settings.enabled ? 'Đang dịch' : 'Tạm dừng';
    toggleBtn.setAttribute('data-active', String(settings.enabled));
    biBtn.setAttribute('data-active', String(settings.bilingual));
    backdropBtn.textContent =
      settings.hudBackdrop === 'glass'
        ? 'Kính'
        : settings.hudBackdrop === 'cinema'
          ? 'Rạp'
          : 'Đậm';
    lockBtn.textContent = settings.hudLocked ? 'Đã khóa' : 'Mở vị trí';
    lockBtn.setAttribute('data-active', String(settings.hudLocked));
    dragGrip.setAttribute('data-locked', String(settings.hudLocked));
    railBtn.setAttribute('data-active', String(railOpen));
  }

  function createRailCard(item: TranscriptEntry): HTMLButtonElement {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'sp-rail-item';
    card.title = 'Bấm để sao chép';

    const meta = document.createElement('div');
    meta.className = 'sp-rail-meta';
    const msLabel = item.latencyMs !== null ? ` · ${item.latencyMs}ms` : '';
    meta.textContent = `${item.timeLabel} · ${item.telemetryMode}${msLabel}`;

    const trans = document.createElement('div');
    trans.className = 'sp-rail-trans';
    trans.textContent = item.translatedText;

    card.append(meta, trans);
    if (item.originalText) {
      const orig = document.createElement('div');
      orig.className = 'sp-rail-orig';
      orig.textContent = item.originalText;
      card.append(orig);
    }

    card.addEventListener('click', () => {
      void navigator.clipboard?.writeText(item.translatedText).catch(() => {});
    });
    return card;
  }

  function pushTranscriptEntry(payload: HudSubtitlePayload): void {
    const combinedTrans = [payload.stableText, payload.unstableText]
      .filter(Boolean)
      .join(' ')
      .trim();
    if (!combinedTrans) {
      return;
    }
    const dedupeKey = `${payload.originalText}|${combinedTrans}`;
    if (dedupeKey === lastLoggedKey) {
      return;
    }
    lastLoggedKey = dedupeKey;

    const entry: TranscriptEntry = {
      id: `${Date.now()}-${history.length}`,
      timeLabel: payload.timeLabel || '--:--',
      originalText: payload.originalText,
      translatedText: combinedTrans,
      telemetryMode: payload.telemetryMode,
      latencyMs: payload.latencyMs,
    };

    history.unshift(entry);
    railList.prepend(createRailCard(entry));

    while (history.length > MAX_TRANSCRIPT_ITEMS) {
      history.pop();
    }
    while (railList.childElementCount > MAX_TRANSCRIPT_ITEMS) {
      railList.lastElementChild?.remove();
    }
  }

  toggleBtn.addEventListener('click', () => config.onAction({ type: 'toggle-enabled' }));
  biBtn.addEventListener('click', () => config.onAction({ type: 'toggle-bilingual' }));
  fontDownBtn.addEventListener('click', () =>
    config.onAction({ type: 'font-delta', delta: -2 }),
  );
  fontUpBtn.addEventListener('click', () =>
    config.onAction({ type: 'font-delta', delta: 2 }),
  );
  backdropBtn.addEventListener('click', () => {
    const idx = BACKDROP_ORDER.indexOf(settings.hudBackdrop);
    const next = BACKDROP_ORDER[(idx + 1) % BACKDROP_ORDER.length] ?? 'glass';
    config.onAction({ type: 'cycle-backdrop', next });
  });
  lockBtn.addEventListener('click', () => config.onAction({ type: 'toggle-lock' }));
  hideBtn.addEventListener('click', () => config.onAction({ type: 'toggle-hidden' }));

  const toggleRail = () => {
    railOpen = !railOpen;
    rail.setAttribute('data-open', String(railOpen));
    railBtn.setAttribute('data-active', String(railOpen));
    bumpCapsuleVisibility();
  };
  railBtn.addEventListener('click', toggleRail);
  railCloseBtn.addEventListener('click', toggleRail);

  const onCapsuleEnter = () => {
    capsuleHovered = true;
    bumpCapsuleVisibility();
  };
  const onCapsuleLeave = () => {
    capsuleHovered = false;
    bumpCapsuleVisibility();
  };
  capsule.addEventListener('mouseenter', onCapsuleEnter);
  capsule.addEventListener('mouseleave', onCapsuleLeave);
  toastEl.addEventListener('mouseenter', onCapsuleEnter);
  toastEl.addEventListener('mouseleave', onCapsuleLeave);

  function flushDragVisualDelta(): void {
    dragRafId = null;
    if (!dragging) {
      return;
    }
    stage.style.setProperty('--sp-drag-dx', `${Math.round(dragPendingDx)}px`);
    stage.style.setProperty('--sp-drag-dy', `${Math.round(dragPendingDy)}px`);
  }

  function clampNumber(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
  }

  function finishDrag(commitPosition: boolean): void {
    if (!dragging) {
      return;
    }
    if (dragRafId !== null) {
      cancelAnimationFrame(dragRafId);
      dragRafId = null;
    }
    if (dragCaptureTarget && dragPointerId !== null) {
      try {
        if ('releasePointerCapture' in dragCaptureTarget && typeof dragCaptureTarget.releasePointerCapture === 'function') {
          dragCaptureTarget.releasePointerCapture(dragPointerId);
        }
      } catch {
        // Ignore synthetic or already-released pointer capture
      }
    }
    dragging = false;
    dragPointerId = null;
    dragCaptureTarget = null;
    stage.removeAttribute('data-dragging');
    capsule.removeAttribute('data-dragging');
    stage.style.setProperty('--sp-drag-dx', '0px');
    stage.style.setProperty('--sp-drag-dy', '0px');

    const prevX = settings.hudPosXPercent;
    const prevY = settings.hudPosYPercent;
    const finalOffsetX = clampNumber(dragStartOffsetX + dragPendingDx, 0, dragMaxTravelX);
    const finalOffsetY = clampNumber(dragStartOffsetY + dragPendingDy, 0, dragMaxTravelY);
    const nextX =
      dragMaxTravelX > 0
        ? Math.round((finalOffsetX / dragMaxTravelX) * 1000) / 10
        : prevX;
    const nextY =
      dragMaxTravelY > 0
        ? Math.round((finalOffsetY / dragMaxTravelY) * 1000) / 10
        : prevY;

    const moved = dragMoved;
    dragMoved = false;
    dragPendingDx = 0;
    dragPendingDy = 0;

    if (commitPosition && moved) {
      settings = {
        ...settings,
        hudPosXPercent: nextX,
        hudPosYPercent: nextY,
      };
      syncStagePosition(nextX, nextY);
      if (nextX !== prevX || nextY !== prevY) {
        config.onAction({
          type: 'set-pos',
          xPercent: nextX,
          yPercent: nextY,
        });
      }
    } else {
      syncStagePosition(settings.hudPosXPercent, settings.hudPosYPercent);
    }
    bumpCapsuleVisibility();
  }

  const onPointerMoveDrag = (ev: PointerEvent) => {
    if (!dragging || settings.hudLocked) {
      return;
    }
    if (dragPointerId !== null && typeof ev.pointerId === 'number' && ev.pointerId !== dragPointerId) {
      return;
    }
    const rawDx = ev.clientX - dragStartClientX;
    const rawDy = ev.clientY - dragStartClientY;
    const nextOffsetX = clampNumber(dragStartOffsetX + rawDx, 0, dragMaxTravelX);
    const nextOffsetY = clampNumber(dragStartOffsetY + rawDy, 0, dragMaxTravelY);
    dragPendingDx = nextOffsetX - dragStartOffsetX;
    dragPendingDy = nextOffsetY - dragStartOffsetY;
    if (Math.abs(rawDx) > 1 || Math.abs(rawDy) > 1) {
      dragMoved = true;
    }

    if (typeof requestAnimationFrame === 'function') {
      if (dragRafId === null) {
        dragRafId = requestAnimationFrame(flushDragVisualDelta);
      }
    } else {
      flushDragVisualDelta();
    }
  };

  const onPointerUpDrag = (ev: PointerEvent) => {
    if (!dragging) {
      return;
    }
    if (settings.hudLocked) {
      finishDrag(false);
      return;
    }
    if (dragPointerId !== null && typeof ev.pointerId === 'number' && ev.pointerId !== dragPointerId) {
      return;
    }
    const rawDx = ev.clientX - dragStartClientX;
    const rawDy = ev.clientY - dragStartClientY;
    const nextOffsetX = clampNumber(dragStartOffsetX + rawDx, 0, dragMaxTravelX);
    const nextOffsetY = clampNumber(dragStartOffsetY + rawDy, 0, dragMaxTravelY);
    dragPendingDx = nextOffsetX - dragStartOffsetX;
    dragPendingDy = nextOffsetY - dragStartOffsetY;
    if (Math.abs(rawDx) > 1 || Math.abs(rawDy) > 1) {
      dragMoved = true;
    }
    finishDrag(true);
  };

  const onPointerCancelDrag = () => {
    finishDrag(false);
  };

  function beginDrag(ev: PointerEvent, targetEl: Element): void {
    if (settings.hudLocked) {
      return;
    }
    if (typeof ev.button === 'number' && ev.button !== 0) {
      return;
    }
    const boundsRect = root.getBoundingClientRect();
    const stageRect = stage.getBoundingClientRect();
    const boundsW = boundsRect.width > 0 ? boundsRect.width : Math.max(100, (window.innerWidth || 1280) - 24);
    const boundsH = boundsRect.height > 0 ? boundsRect.height : Math.max(100, (window.innerHeight || 720) - 24);
    const stageW = stageRect.width > 0 ? stageRect.width : Math.min(360, boundsW * 0.5);
    const stageH = stageRect.height > 0 ? stageRect.height : 64;

    dragMaxTravelX = Math.max(0, boundsW - stageW);
    dragMaxTravelY = Math.max(0, boundsH - stageH);
    dragStartOffsetX = (settings.hudPosXPercent / 100) * dragMaxTravelX;
    dragStartOffsetY = (settings.hudPosYPercent / 100) * dragMaxTravelY;
    dragStartClientX = ev.clientX;
    dragStartClientY = ev.clientY;
    dragPendingDx = 0;
    dragPendingDy = 0;
    dragMoved = false;
    dragging = true;
    dragPointerId = typeof ev.pointerId === 'number' ? ev.pointerId : null;
    dragCaptureTarget = targetEl;

    stage.setAttribute('data-dragging', 'true');
    capsule.setAttribute('data-dragging', 'true');
    if (dragPointerId !== null) {
      try {
        if ('setPointerCapture' in targetEl && typeof targetEl.setPointerCapture === 'function') {
          targetEl.setPointerCapture(dragPointerId);
        }
      } catch {
        // Ignore synthetic PointerEvents without active pointer id
      }
    }
    ev.preventDefault();
    bumpCapsuleVisibility();
  }

  dragGrip.addEventListener('pointerdown', (ev) => {
    beginDrag(ev, dragGrip);
  });

  capsule.addEventListener('pointerdown', (ev) => {
    const target = ev.target;
    if (target instanceof Element && (target.closest('button') || target === dragGrip)) {
      return;
    }
    beginDrag(ev, capsule);
  });

  dragGrip.addEventListener('dblclick', (ev) => {
    if (settings.hudLocked) {
      return;
    }
    ev.preventDefault();
    settings = {
      ...settings,
      hudPosXPercent: 50,
      hudPosYPercent: 84,
    };
    syncStagePosition(50, 84);
    config.onAction({
      type: 'set-pos',
      xPercent: 50,
      yPercent: 84,
    });
  });

  const onMouseActivity = () => bumpCapsuleVisibility();
  window.addEventListener('mousemove', onMouseActivity, { passive: true });
  window.addEventListener('pointermove', onPointerMoveDrag, { passive: true });
  window.addEventListener('pointerup', onPointerUpDrag, { passive: true });
  window.addEventListener('pointercancel', onPointerCancelDrag, { passive: true });
  window.addEventListener('blur', onPointerCancelDrag, { passive: true });

  applySettingsToDom();
  bumpCapsuleVisibility();

  function applySubtitleTextToDom(payload: HudSubtitlePayload): boolean {
    const isEmpty =
      payload.stableText.trim().length === 0 &&
      payload.unstableText.trim().length === 0 &&
      payload.originalText.trim().length === 0;
    if (isEmpty) {
      origEl.textContent = '';
      origEl.style.display = 'none';
      stableSpan.textContent = '';
      unstableSpan.textContent = '';
      spaceNode.textContent = '';
      subBand.setAttribute('data-empty', 'true');
      return true;
    }

    const origMaxChars = computeHudMaxChars(settings.fontSizePx, 'original');
    const transMaxChars = computeHudMaxChars(settings.fontSizePx, 'translated');
    const origWindow = formatHudOriginalWindow(payload.originalText, origMaxChars);
    const transWindow = formatHudDisplayWindow(
      payload.stableText,
      payload.unstableText,
      transMaxChars,
    );

    const hasOrig = origWindow.length > 0;
    origEl.textContent = origWindow;
    origEl.style.display = settings.bilingual && hasOrig ? 'block' : 'none';

    stableSpan.textContent = transWindow.stableText;
    unstableSpan.textContent = transWindow.unstableText;
    const needSpace =
      transWindow.stableText.length > 0 &&
      transWindow.unstableText.length > 0 &&
      !/\s$/.test(transWindow.stableText);
    spaceNode.textContent = needSpace ? ' ' : '';
    subBand.setAttribute('data-empty', 'false');
    return false;
  }

  return {
    setActive(nextActive: boolean): void {
      active = nextActive;
      host.style.display = active ? 'block' : 'none';
      if (active) {
        bumpCapsuleVisibility();
      }
    },

    mountForFullscreen(fullscreenElement: Element | null): void {
      const rootHostTarget = document.documentElement ?? document.body;
      const hideTopPopover = (): void => {
        if (host.hasAttribute('popover')) {
          try {
            if ('hidePopover' in host && typeof host.hidePopover === 'function') {
              host.hidePopover();
            }
          } catch {
            // Ignore popover dismissal errors outside browser Top Layer
          }
          host.removeAttribute('popover');
        }
      };

      if (!fullscreenElement) {
        hideTopPopover();
        if (rootHostTarget && host.parentElement !== rootHostTarget) {
          rootHostTarget.appendChild(host);
        }
        return;
      }

      if (fullscreenElement.tagName === 'IFRAME') {
        return;
      }

      if (fullscreenElement instanceof HTMLMediaElement) {
        if (rootHostTarget && host.parentElement !== rootHostTarget) {
          rootHostTarget.appendChild(host);
        }
        host.setAttribute('popover', 'manual');
        try {
          if ('showPopover' in host && typeof host.showPopover === 'function') {
            host.showPopover();
          }
        } catch {
          // Safe fallback in test/older environments
        }
        return;
      }

      hideTopPopover();
      if (host.parentElement !== fullscreenElement) {
        fullscreenElement.appendChild(host);
      }
    },

    updateSettings(nextSettings: PublicHudSettings): void {
      const prevVisible = settings.hudVisible;
      const prevFadeMs = settings.hudAutoFadeMs;
      settings = nextSettings;
      if (settings.hudLocked && dragging) {
        finishDrag(false);
      }
      applySettingsToDom();
      if (lastRenderedPayload) {
        applySubtitleTextToDom(lastRenderedPayload);
      }
      if (!prevVisible && settings.hudVisible) {
        bumpCapsuleVisibility();
      } else if (
        prevFadeMs !== settings.hudAutoFadeMs &&
        capsule.getAttribute('data-faded') !== 'true'
      ) {
        bumpCapsuleVisibility();
      }
    },

    reveal(toastText?: string): void {
      bumpCapsuleVisibility();
      if (toastText && subBand.getAttribute('data-empty') === 'true') {
        clearRevealToastTimer();
        toastMsg.textContent = toastText;
        toastEl.setAttribute('data-visible', 'true');
        revealToastTimer = setTimeout(() => {
          revealToastTimer = null;
          if (toastMsg.textContent === toastText) {
            toastEl.setAttribute('data-visible', 'false');
          }
        }, 2600);
      }
    },

    renderSubtitle(payload: HudSubtitlePayload): void {
      const isEmpty = applySubtitleTextToDom(payload);
      lastRenderedPayload = isEmpty ? null : payload;

      telemetryPill.setAttribute('data-mode', payload.telemetryMode);
      telemetryPill.textContent =
        payload.latencyMs !== null
          ? `${payload.telemetryMode} ${payload.latencyMs}ms`
          : payload.telemetryMode;

      if (payload.statusMessage) {
        toastMsg.textContent = payload.statusMessage;
        toastEl.setAttribute('data-visible', 'true');
      } else if (payload.isFinal) {
        toastEl.setAttribute('data-visible', 'false');
      }

      if (payload.isFinal) {
        pushTranscriptEntry(payload);
      }
    },

    showNotice(message: string): void {
      clearRevealToastTimer();
      toastMsg.textContent = message;
      toastEl.setAttribute('data-visible', 'true');
      bumpCapsuleVisibility();
    },

    clearNotice(): void {
      clearRevealToastTimer();
      toastEl.setAttribute('data-visible', 'false');
    },

    dispose(): void {
      clearRevealToastTimer();
      if (dragRafId !== null) {
        cancelAnimationFrame(dragRafId);
        dragRafId = null;
      }
      dragging = false;
      if (autoFadeTimer) {
        clearTimeout(autoFadeTimer);
        autoFadeTimer = null;
      }
      window.removeEventListener('mousemove', onMouseActivity);
      window.removeEventListener('pointermove', onPointerMoveDrag);
      window.removeEventListener('pointerup', onPointerUpDrag);
      window.removeEventListener('pointercancel', onPointerCancelDrag);
      window.removeEventListener('blur', onPointerCancelDrag);
      host.remove();
    },
  };
}
