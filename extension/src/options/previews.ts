import {
  PROMPT_PRESETS,
  buildTextTranslationPrompt,
  parseGlossaryEntries,
} from '../core/prompt-builder';
import {
  DEFAULT_HUD_ACCENT_COLOR,
  coerceMultilineText,
  coerceNumber,
  hexToRgba,
  normalizeHexColor,
} from '../shared/settings';
import type { PromptPresetId } from '../shared/types';

/** Lookup an element by ID while verifying its concrete DOM constructor. */
export function elById<T extends Element>(id: string, ctor: new () => T): T | null {
  const el = document.getElementById(id);
  return el instanceof ctor ? el : null;
}

export function setInputValue(id: string, value: string | number): void {
  const el = elById(id, HTMLInputElement);
  if (el) {
    el.value = String(value);
  }
}

export function setSelectValue(id: string, value: string): void {
  const el = elById(id, HTMLSelectElement);
  if (el) {
    el.value = value;
  }
}

export function setTextareaValue(id: string, value: string): void {
  const el = elById(id, HTMLTextAreaElement);
  if (el) {
    el.value = value;
  }
}

export function isPromptPresetId(value: string | undefined): value is PromptPresetId {
  return (
    value === 'cinema' ||
    value === 'anime' ||
    value === 'historical' ||
    value === 'tech' ||
    value === 'literal' ||
    value === 'custom'
  );
}

/** Update the live compiled System + User prompt preview panel in Options. */
export function updatePromptPreview(): void {
  const presetRaw = elById('prompt-preset', HTMLSelectElement)?.value;
  const presetId: PromptPresetId = isPromptPresetId(presetRaw) ? presetRaw : 'cinema';
  const customPrompt = coerceMultilineText(
    elById('custom-system-prompt', HTMLTextAreaElement)?.value,
    '',
    1200,
  );
  const glossaryText = coerceMultilineText(
    elById('glossary-text', HTMLTextAreaElement)?.value,
    '',
    2000,
  );
  const autoPageContext =
    elById('auto-page-context', HTMLInputElement)?.checked ?? true;
  const contextWindowSize = coerceNumber(
    elById('context-window-size', HTMLInputElement)?.value,
    4,
    0,
    8,
    true,
  );
  const textTranslator =
    elById('text-translator', HTMLSelectElement)?.value ?? 'google-free';

  const notice = elById('prompt-engine-notice', HTMLDivElement);
  if (notice) {
    notice.hidden = textTranslator !== 'google-free';
  }

  const presetDesc = elById('prompt-preset-desc', HTMLParagraphElement);
  if (presetDesc) {
    presetDesc.textContent = PROMPT_PRESETS[presetId].description;
  }

  const charCount = elById('prompt-char-count', HTMLSpanElement);
  if (charCount) {
    charCount.textContent = `${customPrompt.length} / 1200`;
  }

  const parsedEntries = parseGlossaryEntries(glossaryText);
  const glossaryCount = elById('glossary-entry-count', HTMLSpanElement);
  if (glossaryCount) {
    glossaryCount.textContent = `${parsedEntries.length} / 40 mục`;
  }

  const built = buildTextTranslationPrompt({
    sourceLang: 'en',
    targetLang: 'vi',
    items: ['We need to leave before sunrise, they already found our hideout.'],
    contextPairs: [
      {
        original: 'Check the north gate.',
        translated: 'Kiểm tra cổng phía bắc đi.',
      },
      {
        original: 'The perimeter is clear for now.',
        translated: 'Vành đai tạm thời an toàn rồi.',
      },
    ],
    translationContext: {
      promptPreset: presetId,
      customSystemPrompt: customPrompt,
      glossaryText,
      autoPageContext,
      contextWindowSize,
      pageContext: autoPageContext
        ? { title: 'Ví dụ: Tập 12 · Nhiệm vụ lúc bình minh', siteName: 'SubPulse Demo' }
        : null,
    },
    responseFormatInstruction:
      'Respond only with JSON {"translations": string[]} matching exact input count.',
  });

  const badge = elById('prompt-token-badge', HTMLSpanElement);
  if (badge) {
    badge.textContent = `~${built.estimatedTokens} tokens · KV-cache`;
  }

  const previewEl = document.getElementById('prompt-preview-code');
  if (previewEl) {
    previewEl.textContent = `[SYSTEM — Cố định để tái sử dụng KV Cache]\n${built.systemPrompt}\n\n[USER — Trượt theo ngữ cảnh hội thoại]\n${built.userPrompt}`;
  }
}

let previewFadeTimer: ReturnType<typeof setTimeout> | null = null;

export function cancelHudPreviewFadeDemo(): void {
  if (previewFadeTimer !== null) {
    clearTimeout(previewFadeTimer);
    previewFadeTimer = null;
  }
  const capsule = elById('preview-capsule', HTMLDivElement);
  capsule?.setAttribute('data-faded', 'false');
}

export function triggerHudPreviewFadeDemo(): void {
  cancelHudPreviewFadeDemo();
  const capsule = elById('preview-capsule', HTMLDivElement);
  if (!capsule) {
    return;
  }
  const fadeMs = coerceNumber(
    elById('hud-fade-ms', HTMLInputElement)?.value,
    2500,
    800,
    8000,
    true,
  );
  capsule.setAttribute('data-faded', 'false');
  previewFadeTimer = setTimeout(() => {
    previewFadeTimer = null;
    capsule.setAttribute('data-faded', 'true');
  }, fadeMs);
}

/** Update the 16:9 Cinema HUD visual preview stage in Options across all HUD parameters. */
export function updateHudPreview(options?: { readonly restartFadeDemo?: boolean }): void {
  const stage = elById('hud-preview-stage', HTMLDivElement);
  const band = elById('preview-sub-band', HTMLDivElement);
  const orig = elById('preview-orig', HTMLDivElement);
  const backdropLabel = elById('preview-backdrop-label', HTMLSpanElement);
  const biChip = elById('preview-bi-chip', HTMLSpanElement);
  const nativeCc = elById('preview-native-cc', HTMLDivElement);
  const nativeCcStatus = elById('preview-native-cc-status', HTMLSpanElement);
  const posReadout = elById('preview-pos-readout', HTMLSpanElement);
  const fadeBadge = elById('preview-fade-badge', HTMLSpanElement);
  const opacityNote = elById('hud-opacity-note', HTMLSpanElement);
  const opacityRow = document.getElementById('hud-opacity-row');

  const fontPx = coerceNumber(elById('hud-font-px', HTMLInputElement)?.value, 22, 14, 42, true);
  const opacity = coerceNumber(elById('hud-opacity', HTMLInputElement)?.value, 0.78, 0.2, 1.0);
  const posX = coerceNumber(elById('hud-pos-x', HTMLInputElement)?.value, 50, 0, 100, false);
  const posY = coerceNumber(elById('hud-pos-y', HTMLInputElement)?.value, 84, 0, 100, false);
  const fadeMs = coerceNumber(elById('hud-fade-ms', HTMLInputElement)?.value, 2500, 800, 8000, true);
  const backdrop = elById('hud-backdrop', HTMLSelectElement)?.value || 'glass';
  const accent = normalizeHexColor(
    elById('hud-accent', HTMLInputElement)?.value,
    DEFAULT_HUD_ACCENT_COLOR,
  );
  const bilingual = elById('hud-bilingual', HTMLInputElement)?.checked ?? true;
  const hideNative = elById('hud-hide-native-cc', HTMLInputElement)?.checked ?? true;

  // Keep range sliders synchronized with numeric inputs
  setInputValue('hud-font-range', fontPx);
  setInputValue('hud-opacity-range', opacity);
  setInputValue('hud-pos-x-range', posX);
  setInputValue('hud-pos-y-range', posY);
  setInputValue('hud-fade-range', fadeMs);

  if (stage) {
    const previewFont = Math.max(10, Math.round(fontPx * 0.72));
    stage.style.setProperty('--pv-font', `${previewFont}px`);
    stage.style.setProperty('--pv-opacity', String(opacity));
    stage.style.setProperty('--pv-pos-x', `${posX}%`);
    stage.style.setProperty('--pv-anchor-x', `${posX}%`);
    stage.style.setProperty('--pv-pos-y', `${posY}%`);
    stage.style.setProperty('--pv-anchor-y', `${posY}%`);
    stage.style.setProperty('--pv-accent', accent);
    stage.style.setProperty('--pv-accent-soft', hexToRgba(accent, 0.16));
    stage.style.setProperty('--pv-accent-border', hexToRgba(accent, 0.36));
  }
  if (band) {
    band.setAttribute('data-backdrop', backdrop);
  }
  if (orig) {
    orig.style.display = bilingual ? 'block' : 'none';
  }
  if (biChip) {
    biChip.setAttribute('data-active', String(bilingual));
  }
  if (backdropLabel) {
    backdropLabel.textContent =
      backdrop === 'glass' ? 'Kính' : backdrop === 'cinema' ? 'Rạp' : 'Đậm';
  }
  const isCinema = backdrop === 'cinema';
  if (opacityNote) {
    opacityNote.hidden = !isCinema;
  }
  opacityRow?.setAttribute('data-dim', String(isCinema));

  if (nativeCc) {
    nativeCc.setAttribute('data-hidden', String(hideNative));
  }
  if (nativeCcStatus) {
    nativeCcStatus.textContent = hideNative ? 'CC gốc: Đã ẩn' : 'CC gốc: Đang hiện';
    nativeCcStatus.setAttribute('data-tone', hideNative ? 'accent' : 'warn');
  }
  if (posReadout) {
    posReadout.textContent = `X: ${Math.round(posX)}% · Y: ${Math.round(posY)}%`;
  }
  if (fadeBadge) {
    fadeBadge.textContent = `Tự ẩn: ${(fadeMs / 1000).toFixed(1)}s`;
  }

  if (options?.restartFadeDemo) {
    triggerHudPreviewFadeDemo();
  }
}

export function bindHudPreviewDrag(
  onPositionChange: (xPercent: number, yPercent: number) => void,
): () => void {
  const film = elById('hud-preview-film', HTMLDivElement);
  const anchor = elById('preview-sub-anchor', HTMLDivElement);
  if (!film || !anchor) {
    return () => {};
  }

  let dragging = false;

  const updateFromClient = (clientX: number, clientY: number): void => {
    const rect = film.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      return;
    }
    const pctX = Math.min(100, Math.max(0, Math.round(((clientX - rect.left) / rect.width) * 100)));
    const pctY = Math.min(100, Math.max(0, Math.round(((clientY - rect.top) / rect.height) * 100)));
    onPositionChange(pctX, pctY);
  };

  const onPointerDown = (ev: PointerEvent): void => {
    if (ev.button !== 0) {
      return;
    }
    dragging = true;
    anchor.setAttribute('data-dragging', 'true');
    updateFromClient(ev.clientX, ev.clientY);
  };

  const onPointerMove = (ev: PointerEvent): void => {
    if (!dragging) {
      return;
    }
    updateFromClient(ev.clientX, ev.clientY);
  };

  const onPointerUp = (): void => {
    if (!dragging) {
      return;
    }
    dragging = false;
    anchor.removeAttribute('data-dragging');
  };

  const onDblClick = (): void => {
    onPositionChange(50, 84);
  };

  anchor.addEventListener('pointerdown', onPointerDown);
  anchor.addEventListener('dblclick', onDblClick);
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', onPointerUp);
  window.addEventListener('pointercancel', onPointerUp);

  return () => {
    anchor.removeEventListener('pointerdown', onPointerDown);
    anchor.removeEventListener('dblclick', onDblClick);
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', onPointerUp);
    window.removeEventListener('pointercancel', onPointerUp);
  };
}
