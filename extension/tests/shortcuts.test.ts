import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SHORTCUTS,
  eventToShortcut,
  findShortcutConflicts,
  formatShortcutParts,
  isEditableEventTarget,
  matchShortcutCommand,
  normalizeShortcut,
  sanitizeShortcuts,
} from '../src/shared/shortcuts';
import { areSettingsEqual, DEFAULT_SETTINGS, sanitizeSettings } from '../src/shared/settings';

describe('Customizable shortcuts utilities & settings integration', () => {
  it('normalizes canonical modifier order, supports function keys, allows explicit empty string, and rejects bare typing keys', () => {
    expect(normalizeShortcut('shift+alt+t')).toBe('Alt+Shift+T');
    expect(normalizeShortcut('Control + Shift + h')).toBe('Ctrl+Shift+H');
    expect(normalizeShortcut('option+b')).toBe('Alt+B');
    expect(normalizeShortcut('f8')).toBe('F8');
    expect(normalizeShortcut('')).toBe('');
    expect(normalizeShortcut('   ')).toBe('');
    expect(normalizeShortcut('t', 'Alt+T')).toBe('Alt+T');
    expect(normalizeShortcut('Shift+T', 'Alt+T')).toBe('Alt+T');
    expect(normalizeShortcut('Alt+', 'Alt+T')).toBe('Alt+T');
  });

  it('converts KeyboardEvent via event.code cleanly (immune to macOS Option dead-key glyphs)', () => {
    expect(
      eventToShortcut({
        code: 'KeyT',
        key: '†',
        ctrlKey: false,
        altKey: true,
        shiftKey: false,
        metaKey: false,
      }),
    ).toBe('Alt+T');

    expect(
      eventToShortcut({
        code: 'KeyH',
        key: 'H',
        ctrlKey: true,
        altKey: false,
        shiftKey: true,
        metaKey: false,
      }),
    ).toBe('Ctrl+Shift+H');

    expect(
      eventToShortcut({
        code: 'F9',
        key: 'F9',
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        metaKey: false,
      }),
    ).toBe('F9');

    // Pure modifier or bare printable key or Shift+letter must return null
    expect(
      eventToShortcut({
        code: 'AltLeft',
        key: 'Alt',
        ctrlKey: false,
        altKey: true,
        shiftKey: false,
        metaKey: false,
      }),
    ).toBeNull();
    expect(
      eventToShortcut({
        code: 'KeyT',
        key: 'T',
        ctrlKey: false,
        altKey: false,
        shiftKey: true,
        metaKey: false,
      }),
    ).toBeNull();
    expect(
      eventToShortcut({
        code: 'Escape',
        key: 'Escape',
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        metaKey: false,
      }),
    ).toBeNull();
  });

  it('detects duplicate shortcut conflicts while ignoring cleared shortcuts', () => {
    const conflicts = findShortcutConflicts({
      toggleTranslation: 'Alt+T',
      toggleBilingual: '',
      toggleHud: 'Alt+T',
      toggleLock: '',
    });
    expect(conflicts).toEqual({
      toggleTranslation: ['toggleHud'],
      toggleHud: ['toggleTranslation'],
    });
    expect(findShortcutConflicts(DEFAULT_SHORTCUTS)).toEqual({});
  });

  it('formats shortcut parts and matches commands cleanly', () => {
    expect(formatShortcutParts('Ctrl+Shift+H')).toEqual(['Ctrl', 'Shift', 'H']);
    expect(formatShortcutParts('')).toEqual([]);

    const matched = matchShortcutCommand(
      {
        code: 'KeyH',
        key: 'h',
        ctrlKey: true,
        altKey: false,
        shiftKey: true,
        metaKey: false,
      },
      {
        ...DEFAULT_SHORTCUTS,
        toggleHud: 'Ctrl+Shift+H',
      },
    );
    expect(matched).toBe('toggle-hud');
  });

  it('identifies editable DOM targets (INPUT, TEXTAREA, SELECT, contentEditable)', () => {
    const input = document.createElement('input');
    const textarea = document.createElement('textarea');
    const editableDiv = document.createElement('div');
    editableDiv.setAttribute('contenteditable', 'true');
    const childSpan = document.createElement('span');
    editableDiv.appendChild(childSpan);
    const plainDiv = document.createElement('div');

    expect(isEditableEventTarget(input)).toBe(true);
    expect(isEditableEventTarget(textarea)).toBe(true);
    expect(isEditableEventTarget(editableDiv)).toBe(true);
    expect(isEditableEventTarget(childSpan)).toBe(true);
    expect(isEditableEventTarget(plainDiv)).toBe(false);
    expect(isEditableEventTarget(null)).toBe(false);
  });

  it('sanitizes and compares shortcuts inside SubPulseSettings', () => {
    const sanitized = sanitizeSettings({
      shortcuts: {
        toggleTranslation: 'ctrl+shift+t',
        toggleBilingual: '',
        toggleHud: 'invalid-bare-key',
      },
    });
    expect(sanitized.shortcuts).toEqual({
      toggleTranslation: 'Ctrl+Shift+T',
      toggleBilingual: '',
      toggleHud: 'Alt+H',
      toggleLock: 'Alt+L',
    });

    const modified = sanitizeSettings({
      ...DEFAULT_SETTINGS,
      shortcuts: { ...DEFAULT_SHORTCUTS, toggleHud: 'Alt+Shift+H' },
    });
    expect(areSettingsEqual(DEFAULT_SETTINGS, modified)).toBe(false);
    expect(sanitizeShortcuts(undefined)).toEqual(DEFAULT_SHORTCUTS);
  });
});
