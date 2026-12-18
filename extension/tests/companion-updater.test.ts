import { describe, expect, it, vi } from 'vitest';
import {
  openVerifiedReleaseDownloadUtil,
  probeCompanionUpdateCapabilityService,
  runCompanionOneClickUpdateService,
} from '../src/shared/companion-updater';
import { DEFAULT_SETTINGS } from '../src/shared/settings';
import type { SubPulseSettings, UpdateStatusSnapshot } from '../src/shared/types';

class FakeWebSocket {
  static readonly OPEN = 1;
  readyState = 0;
  readonly sent: string[] = [];
  closed = false;
  readonly url: string;
  private readonly listeners = new Map<string, Array<(ev: unknown) => void>>();

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: string, cb: (ev: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(cb);
    this.listeners.set(type, list);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }

  emitOpen(): void {
    this.readyState = FakeWebSocket.OPEN;
    for (const cb of this.listeners.get('open') ?? []) {
      cb({});
    }
  }

  emitMessage(payload: Record<string, unknown>): void {
    for (const cb of this.listeners.get('message') ?? []) {
      cb({ data: JSON.stringify(payload) });
    }
  }

  emitClose(): void {
    this.readyState = 3;
    for (const cb of this.listeners.get('close') ?? []) {
      cb({});
    }
  }
}

const configuredSettings: SubPulseSettings = {
  ...DEFAULT_SETTINGS,
  localHost: '127.0.0.1',
  localPort: 8765,
  keys: {
    ...DEFAULT_SETTINGS.keys,
    localToken: 'tok-abc-123',
  },
};

describe('Companion one-click updater client', () => {
  it('probes /health capabilities and falls back cleanly when Companion is offline, outdated, or missing token', async () => {
    const offline = await runCompanionOneClickUpdateService(configuredSettings, {
      fetchImpl: vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
    });
    expect(offline.status).toBe('fallback_needed');
    if (offline.status === 'fallback_needed') {
      expect(offline.reason).toBe('offline');
    }

    const outdatedHealth = await probeCompanionUpdateCapabilityService(configuredSettings, {
      fetchImpl: vi.fn(async () =>
        new Response(JSON.stringify({ status: 'ok', model: 'small' }), { status: 200 }),
      ),
    });
    expect(outdatedHealth).toEqual({
      reachable: true,
      supportsUpdate: false,
      version: null,
    });

    const outdated = await runCompanionOneClickUpdateService(configuredSettings, {
      fetchImpl: vi.fn(async () =>
        new Response(JSON.stringify({ status: 'ok', capabilities: ['stream'] }), { status: 200 }),
      ),
    });
    expect(outdated.status).toBe('fallback_needed');
    if (outdated.status === 'fallback_needed') {
      expect(outdated.reason).toBe('outdated_companion');
    }

    const noToken = await runCompanionOneClickUpdateService(
      {
        ...configuredSettings,
        keys: { ...configuredSettings.keys, localToken: '' },
      },
      {
        fetchImpl: vi.fn(async () =>
          new Response(
            JSON.stringify({ status: 'ok', version: '1.1.0', capabilities: ['stream', 'update'] }),
            { status: 200 },
          ),
        ),
      },
    );
    expect(noToken.status).toBe('fallback_needed');
    if (noToken.status === 'fallback_needed') {
      expect(noToken.reason).toBe('missing_token');
    }
  });

  it('connects to /ws/update, streams Vietnamese stage progress, and reloads extension on ready_to_reload', async () => {
    const sockets: FakeWebSocket[] = [];
    const progressMessages: string[] = [];
    const reloadSpy = vi.fn(async () => {});

    const runPromise = runCompanionOneClickUpdateService(configuredSettings, {
      fetchImpl: vi.fn(async () =>
        new Response(
          JSON.stringify({ status: 'ok', version: '1.1.0', capabilities: ['stream', 'update'] }),
          { status: 200 },
        ),
      ),
      createWebSocket: (url: string) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws as unknown as WebSocket;
      },
      onProgress: (text) => progressMessages.push(text),
      reloadExtension: reloadSpy,
    });

    await vi.waitFor(() => {
      expect(sockets).toHaveLength(1);
    });
    const ws = sockets[0];
    expect(ws?.url).toBe('ws://127.0.0.1:8765/ws/update?token=tok-abc-123');

    ws?.emitOpen();
    expect(ws?.sent).toEqual([JSON.stringify({ type: 'start_update' })]);

    ws?.emitMessage({ kind: 'progress', stage: 'locating', detail: 'Locating' });
    ws?.emitMessage({ kind: 'progress', stage: 'downloading', detail: 'Downloading' });
    ws?.emitMessage({ kind: 'progress', stage: 'verifying', detail: 'Verifying' });
    ws?.emitMessage({ kind: 'progress', stage: 'installing', detail: 'Installing' });
    ws?.emitMessage({ kind: 'ready_to_reload', version: '1.2.0' });

    const outcome = await runPromise;
    expect(outcome).toMatchObject({ status: 'updated', version: '1.2.0' });
    expect(reloadSpy).toHaveBeenCalledTimes(1);
    expect(progressMessages.length).toBeGreaterThanOrEqual(4);
    expect(progressMessages.some((msg) => msg.includes('SHA-256'))).toBe(true);
  });

  it('opens only trusted GitHub release download URLs', async () => {
    const createTabSpy = vi.fn(async () => ({}));
    const goodSnapshot: UpdateStatusSnapshot = {
      currentVersion: '1.1.0',
      latestVersion: '1.2.0',
      hasUpdate: true,
      releaseName: 'SubPulse v1.2.0',
      releaseUrl: 'https://github.com/Thanhh2615/subpulse/releases/tag/v1.2.0',
      releaseNotes: 'Notes',
      publishedAt: '2026-12-18T10:00:00Z',
      zipAssetName: 'subpulse-extension-v1.2.0.zip',
      zipDownloadUrl:
        'https://github.com/Thanhh2615/subpulse/releases/download/v1.2.0/subpulse-extension-v1.2.0.zip',
      checksumUrl:
        'https://github.com/Thanhh2615/subpulse/releases/download/v1.2.0/SHA256SUMS.txt',
      checkedAtMs: Date.now(),
      error: null,
    };

    const opened = await openVerifiedReleaseDownloadUtil(goodSnapshot, {
      openTab: createTabSpy,
    });
    expect(opened).toBe(true);
    expect(createTabSpy).toHaveBeenCalledWith(goodSnapshot.zipDownloadUrl);

    const evilOpened = await openVerifiedReleaseDownloadUtil(
      {
        ...goodSnapshot,
        zipDownloadUrl: 'https://evil.example.com/malware.zip',
        releaseUrl: 'https://evil.example.com/release',
      },
      { openTab: createTabSpy },
    );
    expect(evilOpened).toBe(false);
    expect(createTabSpy).toHaveBeenCalledTimes(1);
  });

  it('maps server update errors to safe Vietnamese messages without leaking raw English exception strings', async () => {
    const sockets: FakeWebSocket[] = [];
    const runPromise = runCompanionOneClickUpdateService(configuredSettings, {
      fetchImpl: vi.fn(async () =>
        new Response(
          JSON.stringify({ status: 'ok', version: '1.1.0', capabilities: ['stream', 'update'] }),
          { status: 200 },
        ),
      ),
      createWebSocket: (url: string) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws as unknown as WebSocket;
      },
    });

    await vi.waitFor(() => {
      expect(sockets).toHaveLength(1);
    });
    sockets[0]?.emitOpen();
    sockets[0]?.emitMessage({
      kind: 'error',
      code: 'DOWNLOAD_FAILED',
      message: 'Raw English urllib error on C:\\Private\\tmp',
    });

    const outcome = await runPromise;
    expect(outcome.status).toBe('error');
    if (outcome.status === 'error') {
      expect(outcome.code).toBe('DOWNLOAD_FAILED');
      expect(outcome.message).not.toContain('Raw English');
      expect(outcome.message).not.toContain('C:\\Private');
      expect(outcome.message).toContain('GitHub');
    }
  });
});
