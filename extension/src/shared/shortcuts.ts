export type ShortcutActionId =
  | 'toggleTranslation'
  | 'toggleBilingual'
  | 'toggleHud'
  | 'toggleLock';

export type ShortcutCommandName =
  | 'toggle-translation'
  | 'toggle-bilingual'
  | 'toggle-hud'
  | 'toggle-lock';

export type ShortcutMap = Record<ShortcutActionId, string>;

export interface ShortcutActionMeta {
  readonly id: ShortcutActionId;
  readonly command: ShortcutCommandName;
  readonly label: string;
  readonly description: string;
  readonly defaultKey: string;
}

export const DEFAULT_SHORTCUTS: ShortcutMap = {
  toggleTranslation: 'Alt+T',
  toggleBilingual: 'Alt+B',
  toggleHud: 'Alt+H',
  toggleLock: 'Alt+L',
};

export const SHORTCUT_ACTION_META: readonly ShortcutActionMeta[] = [
  {
    id: 'toggleTranslation',
    command: 'toggle-translation',
    label: 'Bật / Tạm dừng dịch trực tiếp',
    description: 'Áp dụng trên tab video hiện tại',
    defaultKey: DEFAULT_SHORTCUTS.toggleTranslation,
  },
  {
    id: 'toggleBilingual',
    command: 'toggle-bilingual',
    label: 'Bật / Tắt dòng gốc song ngữ',
    description: 'Chuyển đổi nhanh giữa song ngữ và chỉ bản dịch',
    defaultKey: DEFAULT_SHORTCUTS.toggleBilingual,
  },
  {
    id: 'toggleHud',
    command: 'toggle-hud',
    label: 'Hiện / Ẩn Cinema HUD',
    description: 'Ẩn hoặc gọi lại khung phụ đề trên tab hiện tại',
    defaultKey: DEFAULT_SHORTCUTS.toggleHud,
  },
  {
    id: 'toggleLock',
    command: 'toggle-lock',
    label: 'Khóa / Mở khóa vị trí kéo thả HUD',
    description: 'Chống kéo lệch vô tình khi xem phim',
    defaultKey: DEFAULT_SHORTCUTS.toggleLock,
  },
];

const SHORTCUT_ACTION_IDS: readonly ShortcutActionId[] = [
  'toggleTranslation',
  'toggleBilingual',
  'toggleHud',
  'toggleLock',
];

const ACTION_TO_COMMAND: Record<ShortcutActionId, ShortcutCommandName> = {
  toggleTranslation: 'toggle-translation',
  toggleBilingual: 'toggle-bilingual',
  toggleHud: 'toggle-hud',
  toggleLock: 'toggle-lock',
};

const MODIFIER_ALIASES: Record<string, 'Ctrl' | 'Alt' | 'Shift' | 'Meta'> = {
  ctrl: 'Ctrl',
  control: 'Ctrl',
  alt: 'Alt',
  option: 'Alt',
  opt: 'Alt',
  shift: 'Shift',
  meta: 'Meta',
  cmd: 'Meta',
  command: 'Meta',
  win: 'Meta',
  super: 'Meta',
};

const SPECIAL_KEY_MAP: Record<string, string> = {
  space: 'Space',
  ' ': 'Space',
  enter: 'Enter',
  tab: 'Tab',
  backspace: 'Backspace',
  delete: 'Delete',
  del: 'Delete',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  arrowup: 'ArrowUp',
  up: 'ArrowUp',
  arrowdown: 'ArrowDown',
  down: 'ArrowDown',
  arrowleft: 'ArrowLeft',
  left: 'ArrowLeft',
  arrowright: 'ArrowRight',
  right: 'ArrowRight',
  bracketleft: 'BracketLeft',
  '[': 'BracketLeft',
  bracketright: 'BracketRight',
  ']': 'BracketRight',
  minus: 'Minus',
  '-': 'Minus',
  equal: 'Equal',
  '=': 'Equal',
  comma: 'Comma',
  ',': 'Comma',
  period: 'Period',
  '.': 'Period',
  slash: 'Slash',
  '/': 'Slash',
  backslash: 'Backslash',
  '\\': 'Backslash',
  backquote: 'Backquote',
  '`': 'Backquote',
  semicolon: 'Semicolon',
  ';': 'Semicolon',
  quote: 'Quote',
  "'": 'Quote',
};

const MODIFIER_CODES = new Set<string>([
  'ControlLeft',
  'ControlRight',
  'AltLeft',
  'AltRight',
  'ShiftLeft',
  'ShiftRight',
  'MetaLeft',
  'MetaRight',
]);

function normalizePrimaryKey(token: string): string | null {
  const trimmed = token.trim();
  if (!trimmed) {
    return null;
  }
  const lower = trimmed.toLowerCase();
  if (/^key[a-z]$/.test(lower)) {
    return lower.slice(3).toUpperCase();
  }
  if (/^digit[0-9]$/.test(lower)) {
    return lower.slice(5);
  }
  if (/^[a-z]$/.test(lower)) {
    return lower.toUpperCase();
  }
  if (/^[0-9]$/.test(lower)) {
    return lower;
  }
  const fnMatch = /^f([1-9]|1[0-2])$/.exec(lower);
  if (fnMatch) {
    return `F${fnMatch[1]}`;
  }
  return SPECIAL_KEY_MAP[lower] ?? null;
}

function isFunctionKey(key: string): boolean {
  return /^F([1-9]|1[0-2])$/.test(key);
}

export function normalizeShortcut(raw: unknown, fallback = ''): string {
  if (typeof raw !== 'string') {
    return fallback;
  }
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed.toLowerCase() === 'none' || trimmed.toLowerCase() === 'off') {
    return '';
  }

  const parts = trimmed
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    return fallback;
  }

  let hasCtrl = false;
  let hasAlt = false;
  let hasShift = false;
  let hasMeta = false;
  let primaryKey: string | null = null;

  for (const part of parts) {
    const mod = MODIFIER_ALIASES[part.toLowerCase()];
    if (mod) {
      if (mod === 'Ctrl') hasCtrl = true;
      else if (mod === 'Alt') hasAlt = true;
      else if (mod === 'Shift') hasShift = true;
      else hasMeta = true;
      continue;
    }
    if (primaryKey !== null) {
      return fallback;
    }
    const normalized = normalizePrimaryKey(part);
    if (!normalized) {
      return fallback;
    }
    primaryKey = normalized;
  }

  if (!primaryKey) {
    return fallback;
  }

  // Require Ctrl/Alt/Meta for non-function keys so bare letters or Shift+Letter never hijack typing.
  if (!isFunctionKey(primaryKey) && !hasCtrl && !hasAlt && !hasMeta) {
    return fallback;
  }

  const ordered: string[] = [];
  if (hasCtrl) ordered.push('Ctrl');
  if (hasAlt) ordered.push('Alt');
  if (hasShift) ordered.push('Shift');
  if (hasMeta) ordered.push('Meta');
  ordered.push(primaryKey);
  return ordered.join('+');
}

export function sanitizeShortcuts(raw: unknown): ShortcutMap {
  const obj =
    typeof raw === 'object' && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  return {
    toggleTranslation:
      'toggleTranslation' in obj && obj.toggleTranslation !== undefined
        ? normalizeShortcut(obj.toggleTranslation, DEFAULT_SHORTCUTS.toggleTranslation)
        : DEFAULT_SHORTCUTS.toggleTranslation,
    toggleBilingual:
      'toggleBilingual' in obj && obj.toggleBilingual !== undefined
        ? normalizeShortcut(obj.toggleBilingual, DEFAULT_SHORTCUTS.toggleBilingual)
        : DEFAULT_SHORTCUTS.toggleBilingual,
    toggleHud:
      'toggleHud' in obj && obj.toggleHud !== undefined
        ? normalizeShortcut(obj.toggleHud, DEFAULT_SHORTCUTS.toggleHud)
        : DEFAULT_SHORTCUTS.toggleHud,
    toggleLock:
      'toggleLock' in obj && obj.toggleLock !== undefined
        ? normalizeShortcut(obj.toggleLock, DEFAULT_SHORTCUTS.toggleLock)
        : DEFAULT_SHORTCUTS.toggleLock,
  };
}

export function areShortcutsEqual(a: ShortcutMap, b: ShortcutMap): boolean {
  return (
    a.toggleTranslation === b.toggleTranslation &&
    a.toggleBilingual === b.toggleBilingual &&
    a.toggleHud === b.toggleHud &&
    a.toggleLock === b.toggleLock
  );
}

export type ShortcutKeyboardEventLike = Pick<
  KeyboardEvent,
  'code' | 'key' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey'
>;

export function eventToShortcut(ev: ShortcutKeyboardEventLike): string | null {
  if (MODIFIER_CODES.has(ev.code) || ev.code === 'Escape' || ev.key === 'Escape') {
    return null;
  }
  const primary = normalizePrimaryKey(ev.code || '') ?? normalizePrimaryKey(ev.key || '');
  if (!primary) {
    return null;
  }
  if (!isFunctionKey(primary) && !ev.ctrlKey && !ev.altKey && !ev.metaKey) {
    return null;
  }
  const parts: string[] = [];
  if (ev.ctrlKey) parts.push('Ctrl');
  if (ev.altKey) parts.push('Alt');
  if (ev.shiftKey) parts.push('Shift');
  if (ev.metaKey) parts.push('Meta');
  parts.push(primary);
  const normalized = normalizeShortcut(parts.join('+'), '');
  return normalized || null;
}

export function formatShortcutParts(combo: string): string[] {
  const normalized = normalizeShortcut(combo, '');
  if (!normalized) {
    return [];
  }
  return normalized.split('+');
}

export function findShortcutConflicts(
  map: ShortcutMap,
): Partial<Record<ShortcutActionId, ShortcutActionId[]>> {
  const byCombo = new Map<string, ShortcutActionId[]>();
  for (const id of SHORTCUT_ACTION_IDS) {
    const combo = normalizeShortcut(map[id], '');
    if (!combo) {
      continue;
    }
    const list = byCombo.get(combo) ?? [];
    list.push(id);
    byCombo.set(combo, list);
  }
  const conflicts: Partial<Record<ShortcutActionId, ShortcutActionId[]>> = {};
  for (const ids of byCombo.values()) {
    if (ids.length < 2) {
      continue;
    }
    for (const id of ids) {
      conflicts[id] = ids.filter((other) => other !== id);
    }
  }
  return conflicts;
}

export function matchShortcutCommand(
  ev: ShortcutKeyboardEventLike,
  map: ShortcutMap,
): ShortcutCommandName | null {
  const combo = eventToShortcut(ev);
  if (!combo) {
    return null;
  }
  for (const id of SHORTCUT_ACTION_IDS) {
    const bound = normalizeShortcut(map[id], '');
    if (bound && bound === combo) {
      return ACTION_TO_COMMAND[id];
    }
  }
  return null;
}

export function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) {
    return false;
  }
  const tag = target.tagName.toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    return true;
  }
  if (target instanceof HTMLElement && target.isContentEditable) {
    return true;
  }
  const editableAncestor = target.closest('[contenteditable]');
  if (editableAncestor) {
    const attr = editableAncestor.getAttribute('contenteditable');
    if (attr !== null && attr.toLowerCase() !== 'false') {
      return true;
    }
  }
  return false;
}
