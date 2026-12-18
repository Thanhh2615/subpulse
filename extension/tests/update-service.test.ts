import { describe, expect, it, vi } from 'vitest';
import {
  UPDATE_CACHE_STORAGE_KEY,
  UPDATE_CACHE_TTL_MS,
  compareSemverUtil,
  createUpdateCheckService,
  isTrustedGithubReleaseUrlUtil,
} from '../src/shared/update-service';

interface MemoryStorage {
  readonly data: Record<string, unknown>;
  readonly get: (keys?: string | string[] | Record<string, unknown> | null) => Promise<Record<string, unknown>>;
  readonly set: (items: Record<string, unknown>) => Promise<void>;
}

function createMemoryStorage(initial: Record<string, unknown> = {}): MemoryStorage {
  const data: Record<string, unknown> = { ...initial };
  return {
    data,
    get: vi.fn(async (keys) => {
      if (typeof keys === 'string') {
        return { [keys]: data[keys] };
      }
      return { ...data };
    }),
    set: vi.fn(async (items: Record<string, unknown>) => {
      Object.assign(data, items);
    }),
  };
}

function buildGithubReleasePayload(version = '1.2.0'): Record<string, unknown> {
  return {
    tag_name: `v${version}`,
    name: `SubPulse v${version}`,
    draft: false,
    prerelease: false,
    html_url: `https://github.com/Thanhh2615/subpulse/releases/tag/v${version}`,
    published_at: '2026-12-18T10:00:00Z',
    body: '### Added\n- One-click Companion update flow\n- Automatic unpacked path discovery',
    assets: [
      {
        name: `subpulse-extension-v${version}.zip`,
        browser_download_url: `https://github.com/Thanhh2615/subpulse/releases/download/v${version}/subpulse-extension-v${version}.zip`,
      },
      {
        name: 'SHA256SUMS.txt',
        browser_download_url: `https://github.com/Thanhh2615/subpulse/releases/download/v${version}/SHA256SUMS.txt`,
      },
    ],
  };
}

describe('SemVer comparison and GitHub URL trust guards', () => {
  it('compares release versions, leading v prefixes, prereleases, and invalid inputs safely', () => {
    expect(compareSemverUtil('1.2.0', '1.1.0')).toBe(1);
    expect(compareSemverUtil('v1.1.1', '1.1.0')).toBe(1);
    expect(compareSemverUtil('1.1.0', 'v1.1.0')).toBe(0);
    expect(compareSemverUtil('1.0.9', '1.1.0')).toBe(-1);
    expect(compareSemverUtil('1.1.0', '1.1.0-beta.1')).toBe(1);
    expect(compareSemverUtil('1.1.0-beta.2', '1.1.0-beta.1')).toBe(1);
    expect(compareSemverUtil('invalid', '1.1.0')).toBe(0);
    expect(compareSemverUtil('1.1.0', '')).toBe(0);
  });

  it('accepts only HTTPS SubPulse GitHub release URLs and optional GitHub asset CDN redirects', () => {
    expect(
      isTrustedGithubReleaseUrlUtil(
        'https://github.com/Thanhh2615/subpulse/releases/tag/v1.2.0',
      ),
    ).toBe(true);
    expect(
      isTrustedGithubReleaseUrlUtil(
        'https://github.com/Thanhh2615/subpulse/releases/download/v1.2.0/subpulse-extension-v1.2.0.zip',
      ),
    ).toBe(true);
    expect(
      isTrustedGithubReleaseUrlUtil(
        'https://objects.githubusercontent.com/github-production-release-asset-2e65be/12345',
        { allowAssetCdn: true },
      ),
    ).toBe(true);

    expect(
      isTrustedGithubReleaseUrlUtil(
        'https://objects.githubusercontent.com/github-production-release-asset-2e65be/12345',
      ),
    ).toBe(false);
    expect(
      isTrustedGithubReleaseUrlUtil(
        'http://github.com/Thanhh2615/subpulse/releases/tag/v1.2.0',
      ),
    ).toBe(false);
    expect(
      isTrustedGithubReleaseUrlUtil(
        'https://github.com/evil-actor/subpulse/releases/download/v1.2.0/subpulse-extension-v1.2.0.zip',
      ),
    ).toBe(false);
    expect(
      isTrustedGithubReleaseUrlUtil('https://user:pass@github.com/Thanhh2615/subpulse/releases/tag/v1.2.0'),
    ).toBe(false);
    expect(isTrustedGithubReleaseUrlUtil('https://evil.example.com/subpulse.zip')).toBe(false);
  });
});

describe('UpdateCheckService caching, upgrade normalization, and failure resilience', () => {
  it('detects a newer GitHub release, caches within 30-minute TTL, and refreshes on force=true', async () => {
    const clock = { nowMs: 1_000_000 };
    const storage = createMemoryStorage();
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify(buildGithubReleasePayload('1.2.0')), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const service = createUpdateCheckService({
      getCurrentVersion: () => '1.1.0',
      fetchImpl: fetchMock,
      now: () => clock.nowMs,
      storage,
    });

    const first = await service.getStatus();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(first.currentVersion).toBe('1.1.0');
    expect(first.latestVersion).toBe('1.2.0');
    expect(first.hasUpdate).toBe(true);
    expect(first.zipAssetName).toBe('subpulse-extension-v1.2.0.zip');
    expect(first.zipDownloadUrl).toBe(
      'https://github.com/Thanhh2615/subpulse/releases/download/v1.2.0/subpulse-extension-v1.2.0.zip',
    );
    expect(first.checksumUrl).toBe(
      'https://github.com/Thanhh2615/subpulse/releases/download/v1.2.0/SHA256SUMS.txt',
    );
    expect(first.error).toBeNull();
    expect(storage.data[UPDATE_CACHE_STORAGE_KEY]).toBeDefined();

    clock.nowMs += UPDATE_CACHE_TTL_MS - 1_000;
    const cached = await service.getStatus();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(cached.hasUpdate).toBe(true);

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify(buildGithubReleasePayload('1.3.0')), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const forced = await service.checkForUpdates({ force: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(forced.latestVersion).toBe('1.3.0');
    expect(forced.zipAssetName).toBe('subpulse-extension-v1.3.0.zip');
  });

  it('clears stale hasUpdate flag immediately after extension upgrades to the cached latestVersion', async () => {
    const versionState = { current: '1.1.0' };
    const storage = createMemoryStorage();
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify(buildGithubReleasePayload('1.2.0')), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const service = createUpdateCheckService({
      getCurrentVersion: () => versionState.current,
      fetchImpl: fetchMock,
      now: () => 5_000_000,
      storage,
    });

    const beforeUpgrade = await service.checkForUpdates({ force: true });
    expect(beforeUpgrade.hasUpdate).toBe(true);

    versionState.current = '1.2.0';
    const afterUpgrade = await service.getStatus();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(afterUpgrade.currentVersion).toBe('1.2.0');
    expect(afterUpgrade.latestVersion).toBe('1.2.0');
    expect(afterUpgrade.hasUpdate).toBe(false);
  });

  it('handles GitHub rate limits (403/429) and network failures without throwing while keeping prior release info', async () => {
    const storage = createMemoryStorage();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(buildGithubReleasePayload('1.2.0')), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(new Response('rate limit exceeded', { status: 403 }))
      .mockRejectedValueOnce(new Error('Failed to fetch'));

    const service = createUpdateCheckService({
      getCurrentVersion: () => '1.1.0',
      fetchImpl: fetchMock,
      now: () => 9_000_000,
      storage,
    });

    const initial = await service.checkForUpdates({ force: true });
    expect(initial.hasUpdate).toBe(true);

    const rateLimited = await service.checkForUpdates({ force: true });
    expect(rateLimited.hasUpdate).toBe(true);
    expect(rateLimited.latestVersion).toBe('1.2.0');
    expect(rateLimited.error).toContain('GitHub');

    const offline = await service.checkForUpdates({ force: true });
    expect(offline.hasUpdate).toBe(true);
    expect(offline.error).not.toBeNull();
  });
});
