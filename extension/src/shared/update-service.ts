import { isRecord, stripAsciiControlChars } from './settings';
import type { UpdateStatusSnapshot } from './types';

export const UPDATE_CACHE_STORAGE_KEY = 'subpulse_update_status_v1';
export const UPDATE_CACHE_TTL_MS = 30 * 60 * 1000;
export const GITHUB_LATEST_RELEASE_API_URL =
  'https://api.github.com/repos/Thanhh2615/subpulse/releases/latest';

const GITHUB_REPO_RELEASE_PREFIX = '/thanhh2615/subpulse/releases/';
const TRUSTED_ASSET_CDN_HOSTS = new Set<string>([
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);
const SEMVER_PATTERN =
  /^[vV]?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const MAX_RELEASE_NOTES_LEN = 4000;
const FETCH_TIMEOUT_MS = 10_000;

interface ParsedSemverDTO {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
}

export interface TrustedGithubUrlOptions {
  readonly allowAssetCdn?: boolean;
}

export interface UpdateStoragePort {
  readonly get: (key: string) => Promise<Record<string, unknown>>;
  readonly set: (items: Record<string, unknown>) => Promise<void>;
}

export type UpdateFetchPort = (input: string, init?: RequestInit) => Promise<Response>;

export interface UpdateCheckServiceDeps {
  readonly getCurrentVersion?: () => string;
  readonly fetchImpl?: UpdateFetchPort;
  readonly now?: () => number;
  readonly storage?: UpdateStoragePort | null;
  readonly ttlMs?: number;
}

export interface UpdateCheckService {
  readonly getStatus: () => Promise<UpdateStatusSnapshot>;
  readonly checkForUpdates: (options?: {
    readonly force?: boolean;
  }) => Promise<UpdateStatusSnapshot>;
}

function parseSemverUtil(raw: string): ParsedSemverDTO | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const match = SEMVER_PATTERN.exec(raw.trim());
  if (!match) {
    return null;
  }
  const prerelease = match[4] ? match[4].split('.').filter((part) => part.length > 0) : [];
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
  };
}

export function normalizeSemverTagUtil(raw: string): string | null {
  const parsed = parseSemverUtil(raw);
  if (!parsed) {
    return null;
  }
  const core = `${parsed.major}.${parsed.minor}.${parsed.patch}`;
  return parsed.prerelease.length > 0 ? `${core}-${parsed.prerelease.join('.')}` : core;
}

function compareSingleIdentifierUtil(left: string, right: string): -1 | 0 | 1 {
  if (left === right) {
    return 0;
  }
  const leftNumeric = /^\d+$/.test(left);
  const rightNumeric = /^\d+$/.test(right);
  if (leftNumeric && rightNumeric) {
    const diff = Number(left) - Number(right);
    return diff > 0 ? 1 : diff < 0 ? -1 : 0;
  }
  if (leftNumeric !== rightNumeric) {
    return leftNumeric ? -1 : 1;
  }
  return left > right ? 1 : -1;
}

function compareIdentifierListsUtil(
  leftParts: readonly string[],
  rightParts: readonly string[],
  index = 0,
): -1 | 0 | 1 {
  if (index >= leftParts.length || index >= rightParts.length) {
    return leftParts.length > rightParts.length
      ? 1
      : leftParts.length < rightParts.length
        ? -1
        : 0;
  }
  const cmp = compareSingleIdentifierUtil(leftParts[index] ?? '', rightParts[index] ?? '');
  return cmp !== 0 ? cmp : compareIdentifierListsUtil(leftParts, rightParts, index + 1);
}

export function compareSemverUtil(leftRaw: string, rightRaw: string): -1 | 0 | 1 {
  const left = parseSemverUtil(leftRaw);
  const right = parseSemverUtil(rightRaw);
  if (!left || !right) {
    return 0;
  }
  if (left.major !== right.major) {
    return left.major > right.major ? 1 : -1;
  }
  if (left.minor !== right.minor) {
    return left.minor > right.minor ? 1 : -1;
  }
  if (left.patch !== right.patch) {
    return left.patch > right.patch ? 1 : -1;
  }
  if (left.prerelease.length === 0 && right.prerelease.length === 0) {
    return 0;
  }
  if (left.prerelease.length === 0) {
    return 1;
  }
  if (right.prerelease.length === 0) {
    return -1;
  }
  return compareIdentifierListsUtil(left.prerelease, right.prerelease);
}

export function isTrustedGithubReleaseUrlUtil(
  rawUrl: string,
  options?: TrustedGithubUrlOptions,
): boolean {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl.trim());
    if (
      parsed.protocol !== 'https:' ||
      parsed.username.length > 0 ||
      parsed.password.length > 0 ||
      parsed.port.length > 0 ||
      parsed.pathname.includes('..')
    ) {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    if (host === 'github.com') {
      return parsed.pathname.toLowerCase().startsWith(GITHUB_REPO_RELEASE_PREFIX);
    }
    if (options?.allowAssetCdn === true && TRUSTED_ASSET_CDN_HOSTS.has(host)) {
      return parsed.pathname.length > 1;
    }
    return false;
  } catch {
    return false;
  }
}

function sanitizeReleaseNotesUtil(raw: unknown): string {
  if (typeof raw !== 'string') {
    return '';
  }
  const normalized = raw.replace(/\r\n?/g, '\n');
  return stripAsciiControlChars(normalized).trim().slice(0, MAX_RELEASE_NOTES_LEN);
}

function createEmptySnapshotUtil(currentVersion: string): UpdateStatusSnapshot {
  return {
    currentVersion,
    latestVersion: null,
    hasUpdate: false,
    releaseName: null,
    releaseUrl: null,
    releaseNotes: '',
    publishedAt: null,
    zipAssetName: null,
    zipDownloadUrl: null,
    checksumUrl: null,
    checkedAtMs: 0,
    error: null,
  };
}

export function isUpdateStatusSnapshotUtil(value: unknown): value is UpdateStatusSnapshot {
  if (!isRecord(value)) {
    return false;
  }
  return (
    typeof value.currentVersion === 'string' &&
    (typeof value.latestVersion === 'string' || value.latestVersion === null) &&
    typeof value.hasUpdate === 'boolean' &&
    typeof value.releaseNotes === 'string' &&
    typeof value.checkedAtMs === 'number' &&
    Number.isFinite(value.checkedAtMs)
  );
}

function alignSnapshotToCurrentVersionUtil(
  snapshot: UpdateStatusSnapshot,
  currentVersion: string,
): UpdateStatusSnapshot {
  const hasUpdate =
    snapshot.latestVersion !== null &&
    compareSemverUtil(snapshot.latestVersion, currentVersion) > 0;
  return {
    ...snapshot,
    currentVersion,
    hasUpdate,
  };
}

interface ExtractedAssetsDTO {
  readonly zipAssetName: string | null;
  readonly zipDownloadUrl: string | null;
  readonly checksumUrl: string | null;
}

function extractReleaseAssetsUtil(
  assetsRaw: unknown,
  latestVersion: string,
): ExtractedAssetsDTO {
  if (!Array.isArray(assetsRaw)) {
    return { zipAssetName: null, zipDownloadUrl: null, checksumUrl: null };
  }
  const expectedZipName = `subpulse-extension-v${latestVersion}.zip`;
  const validAssets = assetsRaw.filter(isRecord).flatMap((item) => {
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    const url =
      typeof item.browser_download_url === 'string' ? item.browser_download_url.trim() : '';
    return name.length > 0 && isTrustedGithubReleaseUrlUtil(url) ? [{ name, url }] : [];
  });
  const zipEntry =
    validAssets.find((item) => item.name === expectedZipName) ??
    validAssets.find((item) => /^subpulse-extension-v[\w.-]+\.zip$/i.test(item.name)) ??
    null;
  const checksumEntry = validAssets.find((item) => item.name === 'SHA256SUMS.txt') ?? null;
  return {
    zipAssetName: zipEntry?.name ?? null,
    zipDownloadUrl: zipEntry?.url ?? null,
    checksumUrl: checksumEntry?.url ?? null,
  };
}

function parseGithubReleaseSnapshotUtil(
  payload: unknown,
  currentVersion: string,
  checkedAtMs: number,
): UpdateStatusSnapshot | null {
  if (!isRecord(payload) || payload.draft === true || payload.prerelease === true) {
    return null;
  }
  const tagRaw = typeof payload.tag_name === 'string' ? payload.tag_name : '';
  const latestVersion = normalizeSemverTagUtil(tagRaw);
  if (!latestVersion) {
    return null;
  }
  const htmlUrl = typeof payload.html_url === 'string' ? payload.html_url.trim() : '';
  const releaseUrl = isTrustedGithubReleaseUrlUtil(htmlUrl) ? htmlUrl : null;
  const releaseName =
    typeof payload.name === 'string' && payload.name.trim().length > 0
      ? payload.name.trim().slice(0, 128)
      : `SubPulse v${latestVersion}`;
  const publishedAt =
    typeof payload.published_at === 'string' && payload.published_at.trim().length > 0
      ? payload.published_at.trim().slice(0, 64)
      : null;
  const assets = extractReleaseAssetsUtil(payload.assets, latestVersion);
  return {
    currentVersion,
    latestVersion,
    hasUpdate: compareSemverUtil(latestVersion, currentVersion) > 0,
    releaseName,
    releaseUrl,
    releaseNotes: sanitizeReleaseNotesUtil(payload.body),
    publishedAt,
    zipAssetName: assets.zipAssetName,
    zipDownloadUrl: assets.zipDownloadUrl,
    checksumUrl: assets.checksumUrl,
    checkedAtMs,
    error: null,
  };
}

function formatHttpUpdateErrorUtil(status: number): string {
  if (status === 403 || status === 429) {
    return `Tạm thời chạm giới hạn truy vấn GitHub API (HTTP ${status}). Vui lòng thử lại sau ít phút.`;
  }
  return `Không thể kiểm tra bản mới từ GitHub Releases (HTTP ${status}).`;
}

function resolveDefaultVersionUtil(): string {
  if (
    typeof chrome !== 'undefined' &&
    typeof chrome.runtime?.getManifest === 'function'
  ) {
    const raw = chrome.runtime.getManifest().version;
    return normalizeSemverTagUtil(raw) ?? raw;
  }
  return '1.2.0';
}

function resolveDefaultStorageUtil(): UpdateStoragePort | null {
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    return chrome.storage.local;
  }
  return null;
}

async function readCachedSnapshotUtil(
  storage: UpdateStoragePort | null,
): Promise<UpdateStatusSnapshot | null> {
  if (!storage) {
    return null;
  }
  try {
    const raw = await storage.get(UPDATE_CACHE_STORAGE_KEY);
    const candidate = raw[UPDATE_CACHE_STORAGE_KEY];
    return isUpdateStatusSnapshotUtil(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

async function writeCachedSnapshotUtil(
  storage: UpdateStoragePort | null,
  snapshot: UpdateStatusSnapshot,
): Promise<void> {
  if (!storage) {
    return;
  }
  try {
    await storage.set({ [UPDATE_CACHE_STORAGE_KEY]: snapshot });
  } catch {
    // Ignore storage quota or transient persistence errors
  }
}

export function createUpdateCheckService(
  deps: UpdateCheckServiceDeps = {},
): UpdateCheckService {
  const getCurrentVersion = deps.getCurrentVersion ?? resolveDefaultVersionUtil;
  const fetchImpl: UpdateFetchPort = deps.fetchImpl ?? ((url, init) => fetch(url, init));
  const now = deps.now ?? (() => Date.now());
  const storage =
    deps.storage !== undefined ? deps.storage : resolveDefaultStorageUtil();
  const ttlMs = deps.ttlMs ?? UPDATE_CACHE_TTL_MS;
  const state: { inFlight: Promise<UpdateStatusSnapshot> | null } = { inFlight: null };

  const runNetworkCheck = async (
    prior: UpdateStatusSnapshot | null,
  ): Promise<UpdateStatusSnapshot> => {
    const currentVersion =
      normalizeSemverTagUtil(getCurrentVersion()) ?? getCurrentVersion().trim();
    const baseSnapshot = prior
      ? alignSnapshotToCurrentVersionUtil(prior, currentVersion)
      : createEmptySnapshotUtil(currentVersion);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const response = await fetchImpl(GITHUB_LATEST_RELEASE_API_URL, {
        method: 'GET',
        headers: { Accept: 'application/vnd.github+json' },
        cache: 'no-store',
        signal: controller.signal,
      });
      if (!response.ok) {
        const failed: UpdateStatusSnapshot = {
          ...baseSnapshot,
          checkedAtMs: now(),
          error: formatHttpUpdateErrorUtil(response.status),
        };
        await writeCachedSnapshotUtil(storage, failed);
        return failed;
      }
      const jsonPayload: unknown = await response.json();
      const parsed = parseGithubReleaseSnapshotUtil(jsonPayload, currentVersion, now());
      if (!parsed) {
        const invalid: UpdateStatusSnapshot = {
          ...baseSnapshot,
          checkedAtMs: now(),
          error: 'Dữ liệu phiên bản từ GitHub Releases không hợp lệ.',
        };
        await writeCachedSnapshotUtil(storage, invalid);
        return invalid;
      }
      await writeCachedSnapshotUtil(storage, parsed);
      return parsed;
    } catch {
      const errored: UpdateStatusSnapshot = {
        ...baseSnapshot,
        checkedAtMs: now(),
        error: 'Không thể kết nối GitHub Releases để kiểm tra bản cập nhật.',
      };
      await writeCachedSnapshotUtil(storage, errored);
      return errored;
    } finally {
      clearTimeout(timer);
    }
  };

  const checkForUpdates: UpdateCheckService['checkForUpdates'] = async (options) => {
    const force = options?.force === true;
    const currentVersion =
      normalizeSemverTagUtil(getCurrentVersion()) ?? getCurrentVersion().trim();
    const cached = await readCachedSnapshotUtil(storage);
    if (!force && cached && cached.checkedAtMs > 0 && now() - cached.checkedAtMs < ttlMs) {
      const aligned = alignSnapshotToCurrentVersionUtil(cached, currentVersion);
      if (
        aligned.currentVersion !== cached.currentVersion ||
        aligned.hasUpdate !== cached.hasUpdate
      ) {
        await writeCachedSnapshotUtil(storage, aligned);
      }
      return aligned;
    }
    if (state.inFlight) {
      return state.inFlight;
    }
    const promise = runNetworkCheck(cached).finally(() => {
      state.inFlight = null;
    });
    state.inFlight = promise;
    return promise;
  };

  return {
    getStatus: () => checkForUpdates({ force: false }),
    checkForUpdates,
  };
}
