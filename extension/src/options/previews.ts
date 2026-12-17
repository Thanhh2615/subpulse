import {
  PROMPT_PRESETS,
  buildTextTranslationPrompt,
  parseGlossaryEntries,
} from '../core/prompt-builder';
import { coerceMultilineText, coerceNumber } from '../shared/settings';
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

/** Update the 16:9 Cinema HUD visual preview stage in Options. */
export function updateHudPreview(): void {
  const stage = elById('hud-preview-stage', HTMLDivElement);
  const band = elById('preview-sub-band', HTMLDivElement);
  const orig = elById('preview-orig', HTMLDivElement);
  const backdropLabel = elById('preview-backdrop-label', HTMLSpanElement);

  const fontPx = coerceNumber(elById('hud-font-px', HTMLInputElement)?.value, 22, 14, 42, true);
  const opacity = coerceNumber(elById('hud-opacity', HTMLInputElement)?.value, 0.78, 0.2, 1.0);
  const posY = coerceNumber(elById('hud-pos-y', HTMLInputElement)?.value, 80, 4, 92, true);
  const backdrop = elById('hud-backdrop', HTMLSelectElement)?.value || 'glass';
  const bilingual = elById('hud-bilingual', HTMLInputElement)?.checked ?? true;

  if (stage) {
    const previewFont = Math.max(12, Math.round(fontPx * 0.64));
    stage.style.setProperty('--pv-font', `${previewFont}px`);
    stage.style.setProperty('--pv-opacity', String(opacity));
    stage.style.setProperty('--pv-pos-y', `${posY}%`);
    stage.style.setProperty('--pv-anchor-y', `${posY}%`);
  }
  if (band) {
    band.setAttribute('data-backdrop', backdrop);
  }
  if (orig) {
    orig.style.display = bilingual ? 'block' : 'none';
  }
  if (backdropLabel) {
    backdropLabel.textContent =
      backdrop === 'glass' ? 'Kính' : backdrop === 'cinema' ? 'Rạp' : 'Đậm';
  }
}
