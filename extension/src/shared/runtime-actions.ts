import type { RuntimeMessage } from './types';

/**
 * Gracefully ask the background worker to stop active capture (bounded timeout),
 * then reload the extension runtime even if the service worker is unresponsive.
 */
export async function reloadExtensionSafely(timeoutMs = 250): Promise<void> {
  if (typeof chrome === 'undefined' || !chrome.runtime) {
    return;
  }

  try {
    if (typeof chrome.runtime.sendMessage === 'function') {
      const stopMsg: RuntimeMessage = { type: 'STOP_TAB_CAPTURE' };
      let timer: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([
        Promise.resolve(chrome.runtime.sendMessage(stopMsg)).catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.max(0, timeoutMs));
        }),
      ]);
      if (timer !== null) {
        clearTimeout(timer);
      }
    }
  } catch {
    // Ignore transport failure while forcing reload
  } finally {
    if (typeof chrome.runtime.reload === 'function') {
      chrome.runtime.reload();
    }
  }
}
