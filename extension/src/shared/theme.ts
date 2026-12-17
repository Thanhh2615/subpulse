import type { UiTheme } from './types';

/**
 * Resolve explicit UI theme preference ('dark' | 'light' | 'system') to a concrete surface theme.
 */
export function resolveUiTheme(choice: UiTheme): 'dark' | 'light' {
  if (choice === 'light' || choice === 'dark') {
    return choice;
  }
  const prefersLight =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: light)').matches;
  return prefersLight ? 'light' : 'dark';
}

/**
 * Apply theme attributes cleanly while suppressing mid-switch CSS transition lag.
 */
export function applyUiThemeMode(choice: UiTheme): 'dark' | 'light' {
  const nextTheme = resolveUiTheme(choice);
  if (typeof document !== 'undefined') {
    const root = document.documentElement;
    const prevTheme = root.getAttribute('data-theme');
    const isThemeSwitch = prevTheme !== null && prevTheme !== nextTheme;
    if (isThemeSwitch) {
      root.setAttribute('data-theme-switching', '1');
    }
    root.setAttribute('data-theme', nextTheme);
    root.setAttribute('data-theme-mode', choice);
    if (isThemeSwitch) {
      // Flush style recalc while transitions are suppressed so surfaces snap together cleanly.
      void root.offsetHeight;
      root.removeAttribute('data-theme-switching');
    }
  }
  return nextTheme;
}
