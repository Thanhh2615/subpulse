import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS, SETTINGS_STORAGE_KEY } from '../src/shared/settings';

const popupHtmlRaw = readFileSync(
  resolve(__dirname, '../src/popup/popup.html'),
  'utf8',
);
const optionsHtmlRaw = readFileSync(
  resolve(__dirname, '../src/options/options.html'),
  'utf8',
);

function mountBodyFromHtml(html: string): void {
  const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  document.body.innerHTML = bodyMatch?.[1] ?? '';
  document.documentElement.setAttribute('data-theme', 'dark');
}

describe('Popup & Options UI behavior regressions', () => {
  const origChrome = Reflect.get(globalThis, 'chrome');

  beforeEach(() => {
    vi.resetModules();
    document.body.innerHTML = '';
    window.location.hash = '';
  });

  afterEach(() => {
    window.dispatchEvent(new Event('unload'));
    if (origChrome === undefined) {
      Reflect.deleteProperty(globalThis, 'chrome');
    } else {
      Reflect.set(globalThis, 'chrome', origChrome);
    }
    document.body.innerHTML = '';
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it('renders a distinct settings gear icon (never a duplicate sun icon), exactly one visible theme icon, and a working Reload Extension button in popup', async () => {
    mountBodyFromHtml(popupHtmlRaw);

    const stored: Record<string, unknown> = {
      [SETTINGS_STORAGE_KEY]: { ...DEFAULT_SETTINGS, uiTheme: 'dark' },
    };
    const sentMessages: unknown[] = [];
    const reloadSpy = vi.fn();

    Reflect.set(globalThis, 'chrome', {
      storage: {
        local: {
          get: vi.fn(async (key: string) => ({ [key]: stored[key] })),
          set: vi.fn(async (patch: Record<string, unknown>) => {
            Object.assign(stored, patch);
          }),
        },
        onChanged: {
          addListener: vi.fn(),
          removeListener: vi.fn(),
        },
      },
      tabs: {
        query: vi.fn(async () => [{ id: 12 }]),
        create: vi.fn(async () => ({})),
      },
      runtime: {
        getURL: (p: string) => `chrome-extension://test/${p}`,
        openOptionsPage: vi.fn(async () => {}),
        reload: reloadSpy,
        sendMessage: vi.fn(async (msg: unknown) => {
          sentMessages.push(msg);
          return {
            tabId: 12,
            capturing: false,
            activeFrameId: 0,
            telemetryMode: 'IDLE',
            latencyMs: null,
            hasSubtitles: false,
            hasVideo: true,
            lastError: null,
          };
        }),
      },
    });

    await import('../src/popup/popup');
    await vi.waitFor(() => {
      expect(sentMessages.some((m) => typeof m === 'object' && m !== null && 'type' in m && m.type === 'GET_TAB_STATUS')).toBe(true);
    });

    // 1. #theme-btn shows ONLY sun in dark mode (moon has hidden class & attribute)
    const sunIcon = document.getElementById('theme-icon-sun');
    const moonIcon = document.getElementById('theme-icon-moon');
    expect(sunIcon?.classList.contains('hidden')).toBe(false);
    expect(moonIcon?.classList.contains('hidden')).toBe(true);
    expect(moonIcon?.hasAttribute('hidden')).toBe(true);

    // 2. #open-options-icon MUST NOT draw the 8-ray sun path (M12 2v4M12 18v4...)
    const optionsIconSvg = document.querySelector('#open-options-icon svg')?.innerHTML ?? '';
    expect(optionsIconSvg).not.toContain('M12 2v4M12 18v4');

    // 3. Reload extension button exists in popup and calls stop + chrome.runtime.reload()
    const reloadBtn = document.getElementById('reload-extension-btn') as HTMLButtonElement | null;
    expect(reloadBtn).not.toBeNull();
    reloadBtn!.click();

    await vi.waitFor(() => {
      expect(reloadSpy).toHaveBeenCalledTimes(1);
    });
    expect(
      sentMessages.some(
        (m) => typeof m === 'object' && m !== null && 'type' in m && m.type === 'STOP_TAB_CAPTURE',
      ),
    ).toBe(true);
  });

  it('dims/disables Options Save button when clean, lights it up only when config changes, resets on revert or save, and exposes Reload Extension button', async () => {
    mountBodyFromHtml(optionsHtmlRaw);

    const stored: Record<string, unknown> = {
      [SETTINGS_STORAGE_KEY]: {
        ...DEFAULT_SETTINGS,
        audioProvider: 'gemini-live',
        keys: { ...DEFAULT_SETTINGS.keys, geminiApiKey: 'initial-key' },
      },
    };
    const reloadSpy = vi.fn();

    Reflect.set(globalThis, 'chrome', {
      storage: {
        local: {
          get: vi.fn(async (key: string) => ({ [key]: stored[key] })),
          set: vi.fn(async (patch: Record<string, unknown>) => {
            Object.assign(stored, patch);
          }),
        },
        onChanged: {
          addListener: vi.fn(),
          removeListener: vi.fn(),
        },
      },
      runtime: {
        getURL: (p: string) => `chrome-extension://test/${p}`,
        reload: reloadSpy,
        sendMessage: vi.fn(async () => ({ ok: true })),
      },
    });

    await import('../src/options/options');

    const saveBtn = document.getElementById('save-btn') as HTMLButtonElement | null;
    const saveStatus = document.getElementById('save-status');
    const saveStatusBar = document.getElementById('save-status-bar');
    const keyGemini = document.getElementById('key-gemini') as HTMLInputElement | null;
    const audioProvider = document.getElementById('audio-provider') as HTMLSelectElement | null;

    await vi.waitFor(() => {
      expect(keyGemini?.value).toBe('initial-key');
    });

    // Initially clean -> Save button MUST NOT be lit up
    expect(saveBtn?.disabled).toBe(true);
    expect(saveBtn?.getAttribute('data-dirty')).toBe('false');

    // User edits Gemini API key -> Save button MUST light up immediately
    keyGemini!.value = 'updated-key-123';
    keyGemini!.dispatchEvent(new Event('input', { bubbles: true }));
    expect(saveBtn?.disabled).toBe(false);
    expect(saveBtn?.getAttribute('data-dirty')).toBe('true');
    expect(saveStatus?.textContent).toContain('Chưa lưu');
    expect(saveStatusBar?.getAttribute('data-tone')).toBe('warn');

    // Reverting back to original value -> Save button dims back automatically
    keyGemini!.value = 'initial-key';
    keyGemini!.dispatchEvent(new Event('input', { bubbles: true }));
    expect(saveBtn?.disabled).toBe(true);
    expect(saveBtn?.getAttribute('data-dirty')).toBe('false');

    // Changing AI engine dropdown lights up Save button; clicking Save persists & returns to clean state
    audioProvider!.value = 'groq-whisper';
    audioProvider!.dispatchEvent(new Event('change', { bubbles: true }));
    expect(saveBtn?.disabled).toBe(false);
    expect(saveBtn?.getAttribute('data-dirty')).toBe('true');

    saveBtn!.click();
    await vi.waitFor(() => {
      expect(saveBtn?.disabled).toBe(true);
      expect(saveBtn?.getAttribute('data-dirty')).toBe('false');
    });
    expect(saveStatus?.textContent).toBe('Đã lưu');

    // Reload button also exists in Options and invokes chrome.runtime.reload()
    const optionsReloadBtn = document.getElementById('reload-extension-btn') as HTMLButtonElement | null;
    expect(optionsReloadBtn).not.toBeNull();
    optionsReloadBtn!.click();
    await vi.waitFor(() => {
      expect(reloadSpy).toHaveBeenCalledTimes(1);
    });
  });

  it('allows recording, conflict detection, clearing, resetting, and saving custom shortcuts in Options and renders them in Popup footer', async () => {
    mountBodyFromHtml(optionsHtmlRaw);

    const stored: Record<string, unknown> = {
      [SETTINGS_STORAGE_KEY]: { ...DEFAULT_SETTINGS },
    };
    const tabsCreateSpy = vi.fn(async () => ({}));

    Reflect.set(globalThis, 'chrome', {
      storage: {
        local: {
          get: vi.fn(async (key: string) => ({ [key]: stored[key] })),
          set: vi.fn(async (patch: Record<string, unknown>) => {
            Object.assign(stored, patch);
          }),
        },
        onChanged: {
          addListener: vi.fn(),
          removeListener: vi.fn(),
        },
      },
      tabs: {
        create: tabsCreateSpy,
      },
      runtime: {
        getURL: (p: string) => `chrome-extension://test/${p}`,
        reload: vi.fn(),
        sendMessage: vi.fn(async () => ({ ok: true })),
      },
    });

    await import('../src/options/options');

    const saveBtn = document.getElementById('save-btn') as HTMLButtonElement | null;
    const recordHudBtn = document.querySelector<HTMLButtonElement>(
      '[data-shortcut-record="toggleHud"]',
    );
    const recordLockBtn = document.querySelector<HTMLButtonElement>(
      '[data-shortcut-record="toggleLock"]',
    );
    const clearLockBtn = document.querySelector<HTMLButtonElement>(
      '[data-shortcut-clear="toggleLock"]',
    );
    const resetBtn = document.getElementById('reset-shortcuts-btn') as HTMLButtonElement | null;
    const conflictBanner = document.getElementById('shortcut-conflict-banner');
    const chromeShortcutsBtn = document.getElementById(
      'open-chrome-shortcuts-btn',
    ) as HTMLButtonElement | null;

    await vi.waitFor(() => {
      expect(recordHudBtn).not.toBeNull();
    });

    // Record Ctrl+Shift+H for toggleHud
    recordHudBtn!.click();
    expect(recordHudBtn!.getAttribute('data-recording')).toBe('true');
    window.dispatchEvent(
      new KeyboardEvent('keydown', {
        code: 'KeyH',
        key: 'H',
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(recordHudBtn!.getAttribute('data-recording')).toBe('false');
    expect(saveBtn?.disabled).toBe(false);
    expect(
      document.querySelector('[data-shortcut-keys="toggleHud"]')?.textContent,
    ).toContain('Ctrl');
    expect(
      document.querySelector('[data-shortcut-keys="toggleHud"]')?.textContent,
    ).toContain('Shift');

    // Assign duplicate Ctrl+Shift+H to toggleLock -> shows conflict warning
    recordLockBtn!.click();
    window.dispatchEvent(
      new KeyboardEvent('keydown', {
        code: 'KeyH',
        key: 'H',
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(conflictBanner?.hidden).toBe(false);

    // Clear toggleLock -> conflict resolves
    clearLockBtn!.click();
    expect(conflictBanner?.hidden).toBe(true);
    expect(
      document.querySelector('[data-shortcut-keys="toggleLock"]')?.textContent,
    ).toContain('Chưa gán');

    // Save persists customized shortcuts
    saveBtn!.click();
    await vi.waitFor(() => {
      expect(saveBtn?.disabled).toBe(true);
    });
    const savedSettings = stored[SETTINGS_STORAGE_KEY] as typeof DEFAULT_SETTINGS;
    expect(savedSettings.shortcuts.toggleHud).toBe('Ctrl+Shift+H');
    expect(savedSettings.shortcuts.toggleLock).toBe('');

    // Reset button restores defaults and marks dirty
    resetBtn!.click();
    expect(saveBtn?.disabled).toBe(false);
    expect(
      document.querySelector('[data-shortcut-keys="toggleHud"]')?.textContent,
    ).toContain('Alt');

    // Chrome shortcuts button opens chrome://extensions/shortcuts
    chromeShortcutsBtn!.click();
    expect(tabsCreateSpy).toHaveBeenCalledWith({ url: 'chrome://extensions/shortcuts' });

    // Popup footer dynamically renders saved custom shortcuts
    window.dispatchEvent(new Event('unload'));
    vi.resetModules();
    mountBodyFromHtml(popupHtmlRaw);
    stored[SETTINGS_STORAGE_KEY] = {
      ...DEFAULT_SETTINGS,
      shortcuts: {
        toggleTranslation: 'Ctrl+Shift+T',
        toggleBilingual: 'F8',
        toggleHud: 'Alt+H',
        toggleLock: 'Alt+L',
      },
    };
    Reflect.set(globalThis, 'chrome', {
      storage: {
        local: {
          get: vi.fn(async (key: string) => ({ [key]: stored[key] })),
          set: vi.fn(async (patch: Record<string, unknown>) => {
            Object.assign(stored, patch);
          }),
        },
        onChanged: {
          addListener: vi.fn(),
          removeListener: vi.fn(),
        },
      },
      tabs: {
        query: vi.fn(async () => [{ id: 12 }]),
        create: vi.fn(async () => ({})),
      },
      runtime: {
        getURL: (p: string) => `chrome-extension://test/${p}`,
        openOptionsPage: vi.fn(async () => {}),
        reload: vi.fn(),
        sendMessage: vi.fn(async () => ({
          tabId: 12,
          capturing: false,
          activeFrameId: 0,
          telemetryMode: 'IDLE',
          latencyMs: null,
          hasSubtitles: false,
          hasVideo: true,
          lastError: null,
        })),
      },
    });
    await import('../src/popup/popup');
    await vi.waitFor(() => {
      const footerText = document.getElementById('popup-shortcut-note')?.textContent ?? '';
      expect(footerText).toContain('Ctrl');
      expect(footerText).toContain('F8');
    });
  });

  it('sends SET_HUD_VISIBILITY with reveal, updates dynamic label/aria-pressed, syncs external storage changes, and surfaces restricted-tab error in Popup', async () => {
    mountBodyFromHtml(popupHtmlRaw);

    const stored: Record<string, unknown> = {
      [SETTINGS_STORAGE_KEY]: { ...DEFAULT_SETTINGS, hudVisible: false },
    };
    const sentMessages: unknown[] = [];
    const storageListeners: Array<
      (changes: Record<string, chrome.storage.StorageChange>, area: string) => void
    > = [];
    let nextHudResp: { ok: boolean; hudVisible: boolean; error?: string } = {
      ok: true,
      hudVisible: true,
    };

    Reflect.set(globalThis, 'chrome', {
      storage: {
        local: {
          get: vi.fn(async (key: string) => ({ [key]: stored[key] })),
          set: vi.fn(async (patch: Record<string, unknown>) => {
            Object.assign(stored, patch);
          }),
        },
        onChanged: {
          addListener: vi.fn(
            (fn: (changes: Record<string, chrome.storage.StorageChange>, area: string) => void) => {
              storageListeners.push(fn);
            },
          ),
          removeListener: vi.fn(),
        },
      },
      tabs: {
        query: vi.fn(async () => [{ id: 12 }]),
        create: vi.fn(async () => ({})),
      },
      runtime: {
        getURL: (p: string) => `chrome-extension://test/${p}`,
        openOptionsPage: vi.fn(async () => {}),
        reload: vi.fn(),
        sendMessage: vi.fn(async (msg: unknown) => {
          sentMessages.push(msg);
          if (typeof msg === 'object' && msg !== null && 'type' in msg) {
            if (msg.type === 'SET_HUD_VISIBILITY') {
              return nextHudResp;
            }
          }
          return {
            tabId: 12,
            capturing: false,
            activeFrameId: null,
            telemetryMode: 'IDLE',
            latencyMs: null,
            hasSubtitles: false,
            hasVideo: false,
            lastError: null,
          };
        }),
      },
    });

    await import('../src/popup/popup');

    const hudBtn = document.getElementById('toggle-hud') as HTMLButtonElement | null;
    const errorBanner = document.getElementById('error-banner') as HTMLDivElement | null;

    await vi.waitFor(() => {
      expect(hudBtn?.getAttribute('aria-pressed')).toBe('false');
    });
    expect(hudBtn?.textContent).toBe('Hiện HUD');

    // Click to show HUD -> calls SET_HUD_VISIBILITY with reveal: true
    hudBtn!.click();
    await vi.waitFor(() => {
      expect(hudBtn?.getAttribute('aria-pressed')).toBe('true');
    });
    expect(hudBtn?.textContent).toBe('Đang hiện HUD');
    expect(sentMessages).toContainEqual({
      type: 'SET_HUD_VISIBILITY',
      tabId: 12,
      visible: true,
      reveal: true,
    });

    // External storage change (e.g. shortcut Alt+H hides HUD) syncs button immediately
    for (const listener of storageListeners) {
      listener(
        {
          [SETTINGS_STORAGE_KEY]: {
            newValue: { ...DEFAULT_SETTINGS, hudVisible: false },
            oldValue: { ...DEFAULT_SETTINGS, hudVisible: true },
          },
        },
        'local',
      );
    }
    expect(hudBtn?.getAttribute('aria-pressed')).toBe('false');
    expect(hudBtn?.textContent).toBe('Hiện HUD');

    // Restricted page returns ok: false -> error banner explains why HUD cannot display there
    nextHudResp = {
      ok: false,
      hudVisible: true,
      error: 'Trang hệ thống Chrome không hỗ trợ hiển thị HUD.',
    };
    hudBtn!.click();
    await vi.waitFor(() => {
      expect(errorBanner?.hidden).toBe(false);
    });
    expect(errorBanner?.textContent).toContain('không hỗ trợ');
  });

  it('reflects HUD display parameters live in the Options 16:9 preview (backdrop, monotonic font, opacity, X/Y + sliders, auto-fade demo, bilingual chip, hide native CC)', async () => {
    vi.useFakeTimers();
    try {
      mountBodyFromHtml(optionsHtmlRaw);

      const stored: Record<string, unknown> = {
        [SETTINGS_STORAGE_KEY]: { ...DEFAULT_SETTINGS },
      };

      Reflect.set(globalThis, 'chrome', {
        storage: {
          local: {
            get: vi.fn(async (key: string) => ({ [key]: stored[key] })),
            set: vi.fn(async (patch: Record<string, unknown>) => {
              Object.assign(stored, patch);
            }),
          },
          onChanged: {
            addListener: vi.fn(),
            removeListener: vi.fn(),
          },
        },
        runtime: {
          getURL: (p: string) => `chrome-extension://test/${p}`,
          reload: vi.fn(),
          sendMessage: vi.fn(async () => ({ ok: true })),
        },
      });

      await import('../src/options/options');
      await vi.advanceTimersByTimeAsync(20);

      const stage = document.getElementById('hud-preview-stage') as HTMLDivElement | null;
      const band = document.getElementById('preview-sub-band') as HTMLDivElement | null;
      const orig = document.getElementById('preview-orig') as HTMLDivElement | null;
      const capsule = document.getElementById('preview-capsule') as HTMLDivElement | null;
      const biChip = document.getElementById('preview-bi-chip') as HTMLSpanElement | null;
      const nativeCc = document.getElementById('preview-native-cc') as HTMLDivElement | null;
      const posReadout = document.getElementById('preview-pos-readout') as HTMLSpanElement | null;
      const fadeBadge = document.getElementById('preview-fade-badge') as HTMLSpanElement | null;
      const opacityNote = document.getElementById('hud-opacity-note') as HTMLSpanElement | null;
      const testFadeBtn = document.getElementById('preview-test-fade-btn') as HTMLButtonElement | null;

      expect(stage?.querySelector('svg.preview-scene-svg')).not.toBeNull();
      expect(nativeCc).not.toBeNull();
      expect(capsule).not.toBeNull();
      expect(biChip).not.toBeNull();

      // 1. Backdrop -> cinema shows opacity note; solid updates data-backdrop
      const backdropSel = document.getElementById('hud-backdrop') as HTMLSelectElement;
      backdropSel.value = 'cinema';
      backdropSel.dispatchEvent(new Event('change', { bubbles: true }));
      expect(band?.getAttribute('data-backdrop')).toBe('cinema');
      expect(opacityNote?.hidden).toBe(false);

      backdropSel.value = 'solid';
      backdropSel.dispatchEvent(new Event('change', { bubbles: true }));
      expect(band?.getAttribute('data-backdrop')).toBe('solid');
      expect(opacityNote?.hidden).toBe(true);

      // 2. Font size scales monotonically even between 14px and 18px (no flat 12px clamp)
      const fontInput = document.getElementById('hud-font-px') as HTMLInputElement;
      fontInput.value = '14';
      fontInput.dispatchEvent(new Event('input', { bubbles: true }));
      const pv14 = parseFloat(stage?.style.getPropertyValue('--pv-font') ?? '0');
      fontInput.value = '18';
      fontInput.dispatchEvent(new Event('input', { bubbles: true }));
      const pv18 = parseFloat(stage?.style.getPropertyValue('--pv-font') ?? '0');
      expect(pv18).toBeGreaterThan(pv14);

      // 3. Opacity via synced range slider updates --pv-opacity & numeric input
      const opacityRange = document.getElementById('hud-opacity-range') as HTMLInputElement | null;
      expect(opacityRange).not.toBeNull();
      opacityRange!.value = '0.35';
      opacityRange!.dispatchEvent(new Event('input', { bubbles: true }));
      expect(stage?.style.getPropertyValue('--pv-opacity')).toBe('0.35');
      expect((document.getElementById('hud-opacity') as HTMLInputElement).value).toBe('0.35');

      // 4 & 5. Pos X and Pos Y update CSS vars + coordinate readout
      const posX = document.getElementById('hud-pos-x') as HTMLInputElement;
      const posY = document.getElementById('hud-pos-y') as HTMLInputElement;
      posX.value = '20';
      posX.dispatchEvent(new Event('input', { bubbles: true }));
      posY.value = '30';
      posY.dispatchEvent(new Event('input', { bubbles: true }));
      expect(stage?.style.getPropertyValue('--pv-pos-x')).toBe('20%');
      expect(stage?.style.getPropertyValue('--pv-pos-y')).toBe('30%');
      expect(posReadout?.textContent).toContain('20%');
      expect(posReadout?.textContent).toContain('30%');

      // 6. Auto-fade ms updates badge & drives live fade demo on preview capsule
      const fadeInput = document.getElementById('hud-fade-ms') as HTMLInputElement;
      fadeInput.value = '900';
      fadeInput.dispatchEvent(new Event('input', { bubbles: true }));
      expect(fadeBadge?.textContent).toContain('0.9s');
      testFadeBtn!.click();
      expect(capsule?.getAttribute('data-faded')).toBe('false');
      await vi.advanceTimersByTimeAsync(950);
      expect(capsule?.getAttribute('data-faded')).toBe('true');

      // 7. Bilingual toggle updates both #preview-orig and capsule #preview-bi-chip
      const biCheck = document.getElementById('hud-bilingual') as HTMLInputElement;
      biCheck.checked = false;
      biCheck.dispatchEvent(new Event('change', { bubbles: true }));
      expect(orig?.style.display).toBe('none');
      expect(biChip?.getAttribute('data-active')).toBe('false');

      // 8. Hide native captions toggles simulated player native CC layer
      const hideCcCheck = document.getElementById('hud-hide-native-cc') as HTMLInputElement;
      hideCcCheck.checked = false;
      hideCcCheck.dispatchEvent(new Event('change', { bubbles: true }));
      expect(nativeCc?.getAttribute('data-hidden')).toBe('false');
      hideCcCheck.checked = true;
      hideCcCheck.dispatchEvent(new Event('change', { bubbles: true }));
      expect(nativeCc?.getAttribute('data-hidden')).toBe('true');

      // 9. Accent color picker drives preview vars and mirrors into hex text
      const accentPicker = document.getElementById('hud-accent') as HTMLInputElement | null;
      const accentHex = document.getElementById('hud-accent-hex') as HTMLInputElement | null;
      expect(accentPicker).not.toBeNull();
      expect(accentHex).not.toBeNull();
      accentPicker!.value = '#ff7a00';
      accentPicker!.dispatchEvent(new Event('input', { bubbles: true }));
      expect(accentHex?.value).toBe('#ff7a00');
      expect(stage?.style.getPropertyValue('--pv-accent')).toBe('#ff7a00');
      expect(stage?.style.getPropertyValue('--pv-accent-soft')).toBe('rgba(255, 122, 0, 0.16)');
      accentHex!.value = '00aaff';
      accentHex!.dispatchEvent(new Event('input', { bubbles: true }));
      expect(accentPicker!.value).toBe('#00aaff');
      expect(stage?.style.getPropertyValue('--pv-accent')).toBe('#00aaff');
      accentHex!.value = 'nope';
      accentHex!.dispatchEvent(new Event('change', { bubbles: true }));
      expect(accentHex!.value).toBe('#00aaff');
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses a full-width desktop workbench layout (centering only on responsive narrow viewports), keeps unslopped flat styling, distinguishes Default Pipeline from API credentials, separates Deepgram, and uses teal icons', async () => {
    const optionsCssRaw = readFileSync(
      resolve(__dirname, '../src/options/options.css'),
      'utf8',
    );
    const iconScriptRaw = readFileSync(
      resolve(__dirname, '../../scripts/generate-icons.mjs'),
      'utf8',
    );
    // Desktop layout spans full width without narrow 980px centered column
    const beforeMedia = optionsCssRaw.split('@media')[0] ?? optionsCssRaw;
    expect(beforeMedia).toMatch(/\.panel-view\s*\{[^}]*width:\s*100%/s);
    expect(beforeMedia).not.toMatch(/\.panel-view\s*\{[^}]*margin:\s*0\s+auto/s);
    expect(beforeMedia).not.toMatch(/\.pagehead-inner\s*\{[^}]*margin:\s*0\s+auto/s);
    // Responsive narrow viewport still centers gracefully
    expect(optionsCssRaw).toMatch(/@media\s*\(max-width:\s*780px\)\s*\{[\s\S]*\.panel-view\s*\{[^}]*margin:\s*0\s+auto/s);
    // Unslop invariants: no uppercase eyebrow, no 3px colored left border hero, no boxed scope-tag soup
    expect(optionsHtmlRaw).not.toContain('pipeline-eyebrow');
    expect(optionsHtmlRaw).not.toContain('scope-tag');
    expect(optionsCssRaw).not.toContain('border-left: 3px solid');
    // Icon generator uses SubPulse theme teal (#14b8a6 -> 20, 184, 166) rather than legacy orange (#e08a3c)
    expect(iconScriptRaw).not.toContain('#e08a3c');
    expect(iconScriptRaw).toContain('#14b8a6');

    mountBodyFromHtml(optionsHtmlRaw);

    const stored: Record<string, unknown> = {
      [SETTINGS_STORAGE_KEY]: {
        ...DEFAULT_SETTINGS,
        audioProvider: 'gemini-live',
        textTranslator: 'google-free',
        keys: { ...DEFAULT_SETTINGS.keys, geminiApiKey: '' },
      },
    };

    Reflect.set(globalThis, 'chrome', {
      storage: {
        local: {
          get: vi.fn(async (key: string) => ({ [key]: stored[key] })),
          set: vi.fn(async (patch: Record<string, unknown>) => {
            Object.assign(stored, patch);
          }),
        },
        onChanged: {
          addListener: vi.fn(),
          removeListener: vi.fn(),
        },
      },
      runtime: {
        getURL: (p: string) => `chrome-extension://test/${p}`,
        reload: vi.fn(),
        sendMessage: vi.fn(async () => ({ ok: true })),
      },
    });

    await import('../src/options/options');

    const pipelinePanel = document.querySelector('.pipeline-panel');
    const groupBar = document.querySelector('.group-bar');
    const deepgramCard = document.querySelector<HTMLElement>(
      '.credential-card[data-cred-vendor="deepgram"]',
    );
    const geminiCard = document.querySelector<HTMLElement>(
      '.credential-card[data-cred-vendor="gemini"]',
    );
    const geminiBar = document.querySelector<HTMLElement>('[data-cred-bar="gemini"]');
    const deepgramBar = document.querySelector<HTMLElement>('[data-cred-bar="deepgram"]');
    const readiness = document.getElementById('pipeline-readiness');
    const geminiStatus = document.querySelector('[data-cred-status="gemini"]');

    await vi.waitFor(() => {
      expect(readiness).not.toBeNull();
    });

    expect(pipelinePanel).not.toBeNull();
    expect(groupBar).not.toBeNull();
    expect(deepgramCard).not.toBeNull();
    expect(document.querySelector('.pagehead-inner')).not.toBeNull();

    // Initially gemini-live with empty key -> readiness warns, gemini card marked in-use & missing key
    expect(readiness?.getAttribute('data-ready')).toBe('false');
    expect(geminiCard?.getAttribute('data-in-use')).toBe('true');
    expect(geminiBar?.getAttribute('data-tone')).toBe('accent');
    expect(geminiStatus?.textContent).toContain('Chưa điền');
    expect(geminiStatus?.getAttribute('data-configured')).toBe('false');

    // Filling Gemini key immediately flips status to ready & configured
    const keyGemini = document.getElementById('key-gemini') as HTMLInputElement;
    keyGemini.value = 'gm-secret-live-key';
    keyGemini.dispatchEvent(new Event('input', { bubbles: true }));
    expect(readiness?.getAttribute('data-ready')).toBe('true');
    expect(geminiStatus?.textContent).toContain('Đã điền');
    expect(geminiStatus?.getAttribute('data-configured')).toBe('true');

    // Switching audio provider to deepgram-live shifts in-use highlight to Deepgram card
    const audioSel = document.getElementById('audio-provider') as HTMLSelectElement;
    audioSel.value = 'deepgram-live';
    audioSel.dispatchEvent(new Event('change', { bubbles: true }));
    expect(deepgramCard?.getAttribute('data-in-use')).toBe('true');
    expect(deepgramBar?.getAttribute('data-tone')).toBe('accent');
    expect(geminiCard?.getAttribute('data-in-use')).toBe('false');
    expect(geminiBar?.getAttribute('data-tone')).toBe('neutral');
    expect(readiness?.getAttribute('data-ready')).toBe('false');
  });

  it('provides an inline quick-prompt input drawer in Popup right beside the full Options Prompt button and saves sanitized customSystemPrompt immediately', async () => {
    mountBodyFromHtml(popupHtmlRaw);

    const stored: Record<string, unknown> = {
      [SETTINGS_STORAGE_KEY]: {
        ...DEFAULT_SETTINGS,
        customSystemPrompt: 'Giữ nguyên tên nhân vật.',
      },
    };
    const tabsCreateSpy = vi.fn(async () => ({}));
    const tabsUpdateSpy = vi.fn(async () => ({}));
    let existingOptionsTabs: Array<{ id: number; url?: string }> = [];

    Reflect.set(globalThis, 'chrome', {
      storage: {
        local: {
          get: vi.fn(async (key: string) => ({ [key]: stored[key] })),
          set: vi.fn(async (patch: Record<string, unknown>) => {
            Object.assign(stored, patch);
          }),
        },
        onChanged: {
          addListener: vi.fn(),
          removeListener: vi.fn(),
        },
      },
      tabs: {
        query: vi.fn(async (queryInfo: { active?: boolean; url?: string }) => {
          if (queryInfo.active) {
            return [{ id: 12 }];
          }
          return existingOptionsTabs;
        }),
        create: tabsCreateSpy,
        update: tabsUpdateSpy,
      },
      runtime: {
        getURL: (p: string) => `chrome-extension://test/${p}`,
        openOptionsPage: vi.fn(async () => {}),
        reload: vi.fn(),
        sendMessage: vi.fn(async () => ({
          tabId: 12,
          capturing: false,
          activeFrameId: 0,
          telemetryMode: 'IDLE',
          latencyMs: null,
          hasSubtitles: false,
          hasVideo: true,
          lastError: null,
        })),
      },
    });

    await import('../src/popup/popup');

    const toggleBtn = document.getElementById('quick-prompt-toggle-btn') as HTMLButtonElement | null;
    const fullSettingsBtn = document.getElementById('edit-prompt-btn') as HTMLButtonElement | null;
    const drawer = document.getElementById('quick-prompt-drawer') as HTMLDivElement | null;
    const textarea = document.getElementById('quick-custom-prompt') as HTMLTextAreaElement | null;
    const applyBtn = document.getElementById('quick-prompt-apply-btn') as HTMLButtonElement | null;
    const clearBtn = document.getElementById('quick-prompt-clear-btn') as HTMLButtonElement | null;
    const countEl = document.getElementById('quick-prompt-count');
    const statusEl = document.getElementById('quick-prompt-status');

    await vi.waitFor(() => {
      expect(toggleBtn?.getAttribute('data-has-prompt')).toBe('true');
    });
    expect(fullSettingsBtn).not.toBeNull();
    expect(drawer?.hidden).toBe(true);

    // Click quick-prompt toggle -> drawer opens immediately with existing prompt hydrated
    toggleBtn!.click();
    expect(drawer?.hidden).toBe(false);
    expect(toggleBtn?.getAttribute('aria-expanded')).toBe('true');
    expect(textarea?.value).toBe('Giữ nguyên tên nhân vật.');

    // Enter new prompt with ASCII control char -> Apply sanitizes and saves to chrome.storage.local
    textarea!.value = '  Dịch kiểu kiếm hiệp\u0007 cổ trang.  ';
    textarea!.dispatchEvent(new Event('input', { bubbles: true }));
    expect(countEl?.textContent).toContain('/ 1200');
    applyBtn!.click();

    await vi.waitFor(() => {
      const saved = stored[SETTINGS_STORAGE_KEY] as typeof DEFAULT_SETTINGS;
      expect(saved.customSystemPrompt).toBe('Dịch kiểu kiếm hiệp cổ trang.');
    });
    expect(statusEl?.textContent).toContain('Đã áp dụng');

    // Clear removes prompt and flips data-has-prompt to false
    clearBtn!.click();
    await vi.waitFor(() => {
      const saved = stored[SETTINGS_STORAGE_KEY] as typeof DEFAULT_SETTINGS;
      expect(saved.customSystemPrompt).toBe('');
    });
    expect(toggleBtn?.getAttribute('data-has-prompt')).toBe('false');

    // Full settings button reuses an already-open Options tab when present
    existingOptionsTabs = [{ id: 88, url: 'chrome-extension://test/options.html#engines' }];
    fullSettingsBtn!.click();
    await vi.waitFor(() => {
      expect(tabsUpdateSpy).toHaveBeenCalledWith(88, {
        active: true,
        url: 'chrome-extension://test/options.html#context',
      });
    });
    expect(tabsCreateSpy).not.toHaveBeenCalled();
  });

  it('applies speed optimization usage preset combos cleanly and switches indicator to custom when edited manually', async () => {
    mountBodyFromHtml(optionsHtmlRaw);

    const stored: Record<string, unknown> = {
      [SETTINGS_STORAGE_KEY]: { ...DEFAULT_SETTINGS },
    };

    Reflect.set(globalThis, 'chrome', {
      storage: {
        local: {
          get: vi.fn(async (key: string) => ({ [key]: stored[key] })),
          set: vi.fn(async (patch: Record<string, unknown>) => {
            Object.assign(stored, patch);
          }),
        },
        onChanged: {
          addListener: vi.fn(),
          removeListener: vi.fn(),
        },
      },
      runtime: {
        getURL: (p: string) => `chrome-extension://test/${p}`,
        reload: vi.fn(),
        sendMessage: vi.fn(async () => ({ ok: true })),
      },
    });

    await import('../src/options/options');

    const livestreamBtn = document.querySelector<HTMLButtonElement>(
      '[data-speed-preset="livestream"]',
    );
    const cinemaBtn = document.querySelector<HTMLButtonElement>(
      '[data-speed-preset="cinema"]',
    );
    const activeBadge = document.getElementById('speed-preset-active-badge');
    const saveBtn = document.getElementById('save-btn') as HTMLButtonElement | null;

    await vi.waitFor(() => {
      expect(cinemaBtn?.getAttribute('data-active')).toBe('true');
    });

    // Click Livestream combo -> fills all 4 latency params and lights up Save
    livestreamBtn!.click();
    expect((document.getElementById('vad-pause-ms') as HTMLInputElement).value).toBe('220');
    expect((document.getElementById('vad-max-ms') as HTMLInputElement).value).toBe('1800');
    expect((document.getElementById('lookahead-sec') as HTMLInputElement).value).toBe('15');
    expect((document.getElementById('backpressure-max') as HTMLInputElement).value).toBe('1');
    expect(livestreamBtn?.getAttribute('data-active')).toBe('true');
    expect(saveBtn?.disabled).toBe(false);

    // Manually tweaking one field flips active badge to Tùy chỉnh
    const vadInput = document.getElementById('vad-pause-ms') as HTMLInputElement;
    vadInput.value = '400';
    vadInput.dispatchEvent(new Event('input', { bubbles: true }));
    expect(livestreamBtn?.getAttribute('data-active')).toBe('false');
    expect(activeBadge?.textContent).toContain('Tùy chỉnh');
  });

  it('syncs Local Companion launch command with model/port, keeps copy feedback separate from test status, and offers 1-click engine activation', async () => {
    mountBodyFromHtml(optionsHtmlRaw);

    const stored: Record<string, unknown> = {
      [SETTINGS_STORAGE_KEY]: {
        ...DEFAULT_SETTINGS,
        audioProvider: 'gemini-live',
        localPort: 8765,
        localWhisperModel: 'small',
      },
    };
    const writeTextSpy = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: writeTextSpy },
      configurable: true,
    });

    Reflect.set(globalThis, 'chrome', {
      storage: {
        local: {
          get: vi.fn(async (key: string) => ({ [key]: stored[key] })),
          set: vi.fn(async (patch: Record<string, unknown>) => {
            Object.assign(stored, patch);
          }),
        },
        onChanged: {
          addListener: vi.fn(),
          removeListener: vi.fn(),
        },
      },
      runtime: {
        getURL: (p: string) => `chrome-extension://test/${p}`,
        reload: vi.fn(),
        sendMessage: vi.fn(async () => ({ ok: true })),
      },
    });

    await import('../src/options/options');

    const cmdEl = document.getElementById('companion-cmd');
    const portInput = document.getElementById('local-port') as HTMLInputElement;
    const modelSel = document.getElementById('local-whisper-select') as HTMLSelectElement;
    const copyBtn = document.getElementById('copy-companion-cmd') as HTMLButtonElement;
    const copyFeedback = document.getElementById('copy-companion-feedback');
    const testStatus = document.getElementById('test-companion-status');
    const activateBtn = document.getElementById(
      'use-local-companion-btn',
    ) as HTMLButtonElement | null;
    const saveBtn = document.getElementById('save-btn') as HTMLButtonElement;

    await vi.waitFor(() => {
      expect(cmdEl?.textContent).toContain('-Model small');
      expect(cmdEl?.textContent).toContain('-Port 8765');
    });

    // Changing port & model dynamically updates the PowerShell launch command
    portInput.value = '8766';
    portInput.dispatchEvent(new Event('input', { bubbles: true }));
    modelSel.value = 'medium';
    modelSel.dispatchEvent(new Event('change', { bubbles: true }));
    expect(cmdEl?.textContent).toContain('-Model medium');
    expect(cmdEl?.textContent).toContain('-Port 8766');

    // Copying command updates dedicated copy feedback without overwriting test-companion-status
    if (testStatus) {
      testStatus.hidden = false;
      testStatus.textContent = 'Trạng thái kiểm tra cũ';
    }
    copyBtn.click();
    await vi.waitFor(() => {
      expect(writeTextSpy).toHaveBeenCalledTimes(1);
    });
    expect(copyFeedback?.hidden).toBe(false);
    expect(testStatus?.textContent).toBe('Trạng thái kiểm tra cũ');

    // 1-click activation switches default audioProvider to local-companion and marks dirty
    expect(activateBtn).not.toBeNull();
    activateBtn!.click();
    expect((document.getElementById('audio-provider') as HTMLSelectElement).value).toBe(
      'local-companion',
    );
    expect(saveBtn.disabled).toBe(false);
  });

  it('cancels active shortcut recording and clears stale error hint when switching sections or clearing/resetting shortcuts', async () => {
    mountBodyFromHtml(optionsHtmlRaw);

    const stored: Record<string, unknown> = {
      [SETTINGS_STORAGE_KEY]: { ...DEFAULT_SETTINGS },
    };

    Reflect.set(globalThis, 'chrome', {
      storage: {
        local: {
          get: vi.fn(async (key: string) => ({ [key]: stored[key] })),
          set: vi.fn(async (patch: Record<string, unknown>) => {
            Object.assign(stored, patch);
          }),
        },
        onChanged: {
          addListener: vi.fn(),
          removeListener: vi.fn(),
        },
      },
      runtime: {
        getURL: (p: string) => `chrome-extension://test/${p}`,
        reload: vi.fn(),
        sendMessage: vi.fn(async () => ({ ok: true })),
      },
    });

    await import('../src/options/options');

    const recordHudBtn = document.querySelector<HTMLButtonElement>(
      '[data-shortcut-record="toggleHud"]',
    );
    const enginesNavBtn = document.querySelector<HTMLButtonElement>(
      '.navitem[data-section="engines"]',
    );
    const recordHint = document.getElementById('shortcut-record-hint');

    await vi.waitFor(() => {
      expect(recordHudBtn).not.toBeNull();
    });

    // Start recording, trigger invalid bare key warning, then switch section
    recordHudBtn!.click();
    window.dispatchEvent(
      new KeyboardEvent('keydown', {
        code: 'KeyT',
        key: 't',
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(recordHint?.hidden).toBe(false);
    expect(recordHint?.getAttribute('data-ok')).toBe('false');

    enginesNavBtn!.click();
    expect(recordHudBtn?.getAttribute('data-recording')).toBe('false');
    expect(recordHint?.hidden).toBe(true);

    // Subsequent keydown in another section must NOT be swallowed/prevented
    const nextEv = new KeyboardEvent('keydown', {
      code: 'KeyA',
      key: 'a',
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(nextEv);
    expect(nextEv.defaultPrevented).toBe(false);
  });

  it('provides direct per-provider Test buttons right on every credential card and tests unsaved keys without changing the default pipeline', async () => {
    mountBodyFromHtml(optionsHtmlRaw);

    const stored: Record<string, unknown> = {
      [SETTINGS_STORAGE_KEY]: {
        ...DEFAULT_SETTINGS,
        audioProvider: 'gemini-live',
        textTranslator: 'google-free',
      },
    };
    const fetchSpy = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('api.deepgram.com/v1/projects')) {
        return new Response('{}', { status: 200 });
      }
      if (url.includes('127.0.0.1:11434/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'qwen2.5:7b' }] }), { status: 200 });
      }
      if (url.includes('api.groq.com/openai/v1/models')) {
        return new Response('{}', { status: 200 });
      }
      return new Response('', { status: 401 });
    });
    vi.stubGlobal('fetch', fetchSpy);

    Reflect.set(globalThis, 'chrome', {
      storage: {
        local: {
          get: vi.fn(async (key: string) => ({ [key]: stored[key] })),
          set: vi.fn(async (patch: Record<string, unknown>) => {
            Object.assign(stored, patch);
          }),
        },
        onChanged: {
          addListener: vi.fn(),
          removeListener: vi.fn(),
        },
      },
      runtime: {
        getURL: (p: string) => `chrome-extension://test/${p}`,
        reload: vi.fn(),
        sendMessage: vi.fn(async () => ({ ok: true })),
      },
    });

    await import('../src/options/options');

    const testGeminiBtn = document.getElementById('test-gemini-btn') as HTMLButtonElement | null;
    const testCompatBtn = document.getElementById('test-oai-compat-btn') as HTMLButtonElement | null;
    const testGroqBtn = document.getElementById('test-groq-btn') as HTMLButtonElement | null;
    const testOpenAiBtn = document.getElementById('test-openai-btn') as HTMLButtonElement | null;
    const testDeepgramBtn = document.getElementById('test-deepgram-btn') as HTMLButtonElement | null;

    await vi.waitFor(() => {
      expect(testDeepgramBtn).not.toBeNull();
    });
    expect(testGeminiBtn).not.toBeNull();
    expect(testCompatBtn).not.toBeNull();
    expect(testGroqBtn).not.toBeNull();
    expect(testOpenAiBtn).not.toBeNull();

    // Paste unsaved Deepgram key while default pipeline stays gemini-live -> click Deepgram card Test directly
    const keyDeepgram = document.getElementById('key-deepgram') as HTMLInputElement;
    keyDeepgram.value = 'dg-live-draft-key';
    keyDeepgram.dispatchEvent(new Event('input', { bubbles: true }));
    testDeepgramBtn!.click();

    const dgStatus = document.getElementById('test-deepgram-status');
    await vi.waitFor(() => {
      expect(dgStatus?.getAttribute('data-ok')).toBe('true');
    });
    expect(dgStatus?.textContent).toContain('Deepgram API Key hợp lệ');
    expect((document.getElementById('audio-provider') as HTMLSelectElement).value).toBe('gemini-live');

    // Test OpenAI-Compatible localhost Ollama directly on card
    const oaiBase = document.getElementById('key-oai-base') as HTMLInputElement;
    oaiBase.value = 'http://127.0.0.1:11434/v1';
    oaiBase.dispatchEvent(new Event('input', { bubbles: true }));
    testCompatBtn!.click();

    const compatStatus = document.getElementById('fetch-oai-compat-status');
    await vi.waitFor(() => {
      expect(compatStatus?.getAttribute('data-ok')).toBe('true');
    });
    expect(compatStatus?.textContent).toContain('1 model khả dụng');

    // Test Groq key directly inside Whisper card
    const keyGroq = document.getElementById('key-groq') as HTMLInputElement;
    keyGroq.value = 'gsk-draft-test';
    keyGroq.dispatchEvent(new Event('input', { bubbles: true }));
    testGroqBtn!.click();

    const whisperStatus = document.getElementById('fetch-whisper-status');
    await vi.waitFor(() => {
      expect(whisperStatus?.getAttribute('data-ok')).toBe('true');
    });
    expect(whisperStatus?.textContent).toContain('Groq API Key hợp lệ');
  });

  it('shows Popup update banner only when a newer release exists and offers direct ZIP fallback when Companion is offline', async () => {
    mountBodyFromHtml(popupHtmlRaw);

    const stored: Record<string, unknown> = {
      [SETTINGS_STORAGE_KEY]: {
        ...DEFAULT_SETTINGS,
        keys: { ...DEFAULT_SETTINGS.keys, localToken: 'tok-popup' },
      },
    };
    const createdTabs: Array<{ url?: string }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('Companion offline');
      }),
    );

    Reflect.set(globalThis, 'chrome', {
      storage: {
        local: {
          get: vi.fn(async (key: string) => ({ [key]: stored[key] })),
          set: vi.fn(async (patch: Record<string, unknown>) => {
            Object.assign(stored, patch);
          }),
        },
        onChanged: {
          addListener: vi.fn(),
          removeListener: vi.fn(),
        },
      },
      tabs: {
        query: vi.fn(async () => [{ id: 12 }]),
        create: vi.fn(async (opts: { url?: string }) => {
          createdTabs.push(opts);
          return {};
        }),
      },
      runtime: {
        getManifest: () => ({ version: '1.1.0' }),
        getURL: (p: string) => `chrome-extension://test/${p}`,
        openOptionsPage: vi.fn(async () => {}),
        reload: vi.fn(),
        sendMessage: vi.fn(async (msg: unknown) => {
          if (typeof msg === 'object' && msg !== null && 'type' in msg && msg.type === 'GET_UPDATE_STATUS') {
            return {
              currentVersion: '1.1.0',
              latestVersion: '1.2.0',
              hasUpdate: true,
              releaseName: 'SubPulse v1.2.0',
              releaseUrl: 'https://github.com/Thanhh2615/subpulse/releases/tag/v1.2.0',
              releaseNotes: 'Added one-click updater',
              publishedAt: '2026-12-18T10:00:00Z',
              zipAssetName: 'subpulse-extension-v1.2.0.zip',
              zipDownloadUrl:
                'https://github.com/Thanhh2615/subpulse/releases/download/v1.2.0/subpulse-extension-v1.2.0.zip',
              checksumUrl:
                'https://github.com/Thanhh2615/subpulse/releases/download/v1.2.0/SHA256SUMS.txt',
              checkedAtMs: Date.now(),
              error: null,
            };
          }
          return {
            tabId: 12,
            capturing: false,
            activeFrameId: 0,
            telemetryMode: 'IDLE',
            latencyMs: null,
            hasSubtitles: false,
            hasVideo: true,
            lastError: null,
          };
        }),
      },
    });

    await import('../src/popup/popup');

    const banner = document.getElementById('update-banner');
    const updateBtn = document.getElementById('popup-update-btn') as HTMLButtonElement | null;
    const downloadBtn = document.getElementById('popup-update-download-btn') as HTMLButtonElement | null;
    const statusEl = document.getElementById('popup-update-status');

    await vi.waitFor(() => {
      expect(banner?.hidden).toBe(false);
    });
    expect(banner?.textContent).toContain('1.2.0');
    expect(updateBtn).not.toBeNull();

    updateBtn!.click();
    await vi.waitFor(() => {
      expect(statusEl?.hidden).toBe(false);
      expect(downloadBtn?.hidden).toBe(false);
    });
    expect(statusEl?.textContent).toContain('Companion');

    downloadBtn!.click();
    await vi.waitFor(() => {
      expect(createdTabs.some((t) => t.url?.includes('subpulse-extension-v1.2.0.zip'))).toBe(true);
    });
  });

  it('supports manual update check and changelog display in Options Updates section', async () => {
    mountBodyFromHtml(optionsHtmlRaw);

    const stored: Record<string, unknown> = {
      [SETTINGS_STORAGE_KEY]: { ...DEFAULT_SETTINGS },
    };
    const sentMessages: unknown[] = [];

    Reflect.set(globalThis, 'chrome', {
      storage: {
        local: {
          get: vi.fn(async (key: string) => ({ [key]: stored[key] })),
          set: vi.fn(async (patch: Record<string, unknown>) => {
            Object.assign(stored, patch);
          }),
        },
        onChanged: {
          addListener: vi.fn(),
          removeListener: vi.fn(),
        },
      },
      tabs: {
        create: vi.fn(async () => ({})),
      },
      runtime: {
        getManifest: () => ({ version: '1.1.0' }),
        getURL: (p: string) => `chrome-extension://test/${p}`,
        reload: vi.fn(),
        sendMessage: vi.fn(async (msg: unknown) => {
          sentMessages.push(msg);
          if (typeof msg === 'object' && msg !== null && 'type' in msg) {
            if (msg.type === 'GET_UPDATE_STATUS') {
              return {
                currentVersion: '1.1.0',
                latestVersion: '1.1.0',
                hasUpdate: false,
                releaseName: 'SubPulse v1.1.0',
                releaseUrl: 'https://github.com/Thanhh2615/subpulse/releases/tag/v1.1.0',
                releaseNotes: 'Initial 1.1.0 notes',
                publishedAt: '2026-12-18T09:00:00Z',
                zipAssetName: 'subpulse-extension-v1.1.0.zip',
                zipDownloadUrl:
                  'https://github.com/Thanhh2615/subpulse/releases/download/v1.1.0/subpulse-extension-v1.1.0.zip',
                checksumUrl:
                  'https://github.com/Thanhh2615/subpulse/releases/download/v1.1.0/SHA256SUMS.txt',
                checkedAtMs: Date.now(),
                error: null,
              };
            }
            if (msg.type === 'CHECK_FOR_UPDATES') {
              return {
                currentVersion: '1.1.0',
                latestVersion: '1.2.0',
                hasUpdate: true,
                releaseName: 'SubPulse v1.2.0',
                releaseUrl: 'https://github.com/Thanhh2615/subpulse/releases/tag/v1.2.0',
                releaseNotes: '- One-click Companion update\n- SHA-256 verification',
                publishedAt: '2026-12-18T10:00:00Z',
                zipAssetName: 'subpulse-extension-v1.2.0.zip',
                zipDownloadUrl:
                  'https://github.com/Thanhh2615/subpulse/releases/download/v1.2.0/subpulse-extension-v1.2.0.zip',
                checksumUrl:
                  'https://github.com/Thanhh2615/subpulse/releases/download/v1.2.0/SHA256SUMS.txt',
                checkedAtMs: Date.now(),
                error: null,
              };
            }
          }
          return { ok: true };
        }),
      },
    });

    await import('../src/options/options');

    const checkBtn = document.getElementById('check-update-btn') as HTMLButtonElement | null;
    const applyBtn = document.getElementById('apply-update-btn') as HTMLButtonElement | null;
    const downloadBtn = document.getElementById('download-update-zip-btn') as HTMLButtonElement | null;
    const setupBtn = document.getElementById('open-companion-setup-btn') as HTMLButtonElement | null;
    const notesEl = document.getElementById('update-release-notes');
    const latestEl = document.getElementById('update-latest-version');

    expect(checkBtn).not.toBeNull();
    expect(applyBtn).not.toBeNull();

    await vi.waitFor(() => {
      expect(latestEl?.textContent).toContain('1.1.0');
    });
    expect(applyBtn?.disabled).toBe(true);
    expect(applyBtn?.getAttribute('data-available')).toBe('false');
    expect(applyBtn?.textContent).not.toContain('v1.1.0');
    expect(downloadBtn?.hidden).toBe(true);
    expect(setupBtn?.hidden).toBe(true);

    checkBtn!.click();
    await vi.waitFor(() => {
      expect(latestEl?.textContent).toContain('1.2.0');
      expect(applyBtn?.disabled).toBe(false);
    });
    expect(applyBtn?.getAttribute('data-available')).toBe('true');
    expect(applyBtn?.textContent).toContain('v1.2.0');
    expect(downloadBtn?.hidden).toBe(false);
    expect(notesEl?.textContent).toContain('SHA-256 verification');
    expect(
      sentMessages.some(
        (m) =>
          typeof m === 'object' &&
          m !== null &&
          'type' in m &&
          m.type === 'CHECK_FOR_UPDATES' &&
          'force' in m &&
          m.force === true,
      ),
    ).toBe(true);
  });
});
