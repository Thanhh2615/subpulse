import { afterEach, describe, expect, it, vi } from 'vitest';
import { reloadExtensionSafely } from '../src/shared/runtime-actions';

describe('reloadExtensionSafely', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('returns without throwing when chrome runtime is unavailable', async () => {
    vi.stubGlobal('chrome', undefined);
    await expect(reloadExtensionSafely(10)).resolves.toBeUndefined();
  });

  it('sends STOP_TAB_CAPTURE and reloads the runtime even when the message rejects', async () => {
    const events: string[] = [];
    const sendMessage = vi.fn(async (msg: unknown) => {
      events.push(`send:${(msg as { type?: string }).type ?? ''}`);
      throw new Error('worker asleep');
    });
    const reload = vi.fn(() => {
      events.push('reload');
    });
    vi.stubGlobal('chrome', {
      runtime: { sendMessage, reload },
    });

    await reloadExtensionSafely(50);

    expect(events).toEqual(['send:STOP_TAB_CAPTURE', 'reload']);
  });

  it('reloads the runtime even if no sendMessage helper exists', async () => {
    const reload = vi.fn();
    vi.stubGlobal('chrome', {
      runtime: { reload },
    });

    await reloadExtensionSafely(50);

    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('bounds hung capture stop messages by timeout before reloading', async () => {
    vi.useFakeTimers();
    const reload = vi.fn();
    const sendMessage = vi.fn(() => new Promise<void>(() => {}));
    vi.stubGlobal('chrome', {
      runtime: { sendMessage, reload },
    });

    const pending = reloadExtensionSafely(25);
    await vi.advanceTimersByTimeAsync(24);
    expect(reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
