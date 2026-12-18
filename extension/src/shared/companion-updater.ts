import { reloadExtensionSafely } from './runtime-actions';
import { isRecord } from './settings';
import type { SubPulseSettings, UpdateStatusSnapshot } from './types';
import { isTrustedGithubReleaseUrlUtil } from './update-service';

const HEALTH_PROBE_TIMEOUT_MS = 2500;
const UPDATE_SOCKET_TIMEOUT_MS = 90_000;

export interface CompanionUpdateCapabilityDTO {
  readonly reachable: boolean;
  readonly supportsUpdate: boolean;
  readonly version: string | null;
}

export type CompanionUpdateFallbackReason =
  | 'offline'
  | 'outdated_companion'
  | 'missing_token'
  | 'auth_failed'
  | 'dir_not_found';

export type CompanionUpdateOutcome =
  | {
      readonly status: 'updated';
      readonly version: string;
      readonly message: string;
    }
  | {
      readonly status: 'fallback_needed';
      readonly reason: CompanionUpdateFallbackReason;
      readonly message: string;
    }
  | {
      readonly status: 'error';
      readonly code: string;
      readonly message: string;
    };

export type CompanionFetchPort = (input: string, init?: RequestInit) => Promise<Response>;

export interface CompanionUpdaterDeps {
  readonly fetchImpl?: CompanionFetchPort;
  readonly createWebSocket?: (url: string) => WebSocket;
  readonly reloadExtension?: () => Promise<void>;
  readonly onProgress?: (stageText: string) => void;
  readonly timeoutMs?: number;
}

function buildHealthUrlUtil(settings: SubPulseSettings): string {
  const host = settings.localHost === 'localhost' ? 'localhost' : '127.0.0.1';
  return `http://${host}:${settings.localPort}/health`;
}

function buildUpdateSocketUrlUtil(settings: SubPulseSettings): string {
  const host = settings.localHost === 'localhost' ? 'localhost' : '127.0.0.1';
  const tokenParam = encodeURIComponent(settings.keys.localToken.trim());
  return `ws://${host}:${settings.localPort}/ws/update?token=${tokenParam}`;
}

function mapStageToVietnameseUtil(stage: string): string {
  switch (stage) {
    case 'locating':
      return 'Đang tự động tìm thư mục cài đặt SubPulse...';
    case 'downloading':
      return 'Đang tải gói bản mới từ GitHub Releases...';
    case 'verifying':
      return 'Đang xác thực mã băm SHA-256...';
    case 'installing':
      return 'Đang giải nén và ghi đè tệp an toàn...';
    default:
      return 'Đang xử lý cập nhật...';
  }
}

function mapServerErrorToVietnameseUtil(code: string): string {
  switch (code) {
    case 'EXTENSION_DIR_NOT_FOUND':
      return 'Companion không tự tìm thấy thư mục unpacked SubPulse. Hãy tải gói ZIP trực tiếp hoặc khởi chạy Companion kèm cờ --extension-dir.';
    case 'AMBIGUOUS_EXTENSION_DIR':
      return 'Phát hiện nhiều thư mục SubPulse trùng ID. Hãy tải gói ZIP thủ công hoặc chạy Companion kèm --extension-dir.';
    case 'ALREADY_UP_TO_DATE':
      return 'Thư mục cài đặt hiện đã ở phiên bản mới hơn bản phát hành trên GitHub — đã hủy ghi đè để tránh hạ cấp.';
    case 'CHECKSUM_MISMATCH':
    case 'INVALID_CHECKSUM':
      return 'Xác thực SHA-256 thất bại — đã hủy cài đặt để đảm bảo an toàn.';
    case 'INVALID_ARCHIVE':
    case 'VERSION_MISMATCH':
      return 'Gói ZIP tải về không hợp lệ hoặc sai phiên bản manifest.json.';
    case 'MISSING_RELEASE_ASSETS':
    case 'INVALID_RELEASE_METADATA':
      return 'Bản phát hành trên GitHub chưa có đủ gói ZIP và SHA256SUMS.txt.';
    case 'DOWNLOAD_FAILED':
    case 'DOWNLOAD_TOO_LARGE':
      return 'Không thể tải gói cập nhật từ GitHub Releases. Vui lòng kiểm tra mạng hoặc tải ZIP thủ công.';
    case 'UNTRUSTED_URL':
    case 'UNTRUSTED_REDIRECT':
      return 'Đã chặn liên kết tải ngoài tên miền GitHub chính thức để bảo vệ an toàn.';
    case 'INVALID_TARGET_DIR':
      return 'Thư mục cài đặt SubPulse không hợp lệ hoặc không thuộc bản unpacked MV3.';
    case 'INVALID_ORIGIN':
      return 'Nguồn kết nối extension không hợp lệ với Local Companion.';
    case 'UPDATE_IN_PROGRESS':
      return 'Một tiến trình cập nhật khác đang chạy. Vui lòng đợi hoàn tất.';
    case 'INSTALL_FAILED_ROLLED_BACK':
      return 'Không thể ghi tệp cập nhật; Companion đã khôi phục lại phiên bản cũ an toàn.';
    case 'INSTALL_FAILED_ROLLBACK_ERROR':
      return 'Ghi tệp cập nhật gặp lỗi nghiêm trọng. Hãy tải gói ZIP thủ công và giải nén đè lại thư mục SubPulse.';
    default:
      return 'Cập nhật thất bại qua Local Companion. Bạn có thể bấm Tải gói ZIP để cài đặt thủ công.';
  }
}

export async function probeCompanionUpdateCapabilityService(
  settings: SubPulseSettings,
  deps: Pick<CompanionUpdaterDeps, 'fetchImpl'> = {},
): Promise<CompanionUpdateCapabilityDTO> {
  const fetchImpl: CompanionFetchPort = deps.fetchImpl ?? ((url, init) => fetch(url, init));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HEALTH_PROBE_TIMEOUT_MS);
  try {
    const resp = await fetchImpl(buildHealthUrlUtil(settings), {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!resp.ok) {
      return { reachable: false, supportsUpdate: false, version: null };
    }
    const payload: unknown = await resp.json().catch(() => null);
    if (!isRecord(payload) || payload.status !== 'ok') {
      return { reachable: false, supportsUpdate: false, version: null };
    }
    const capabilities = Array.isArray(payload.capabilities)
      ? payload.capabilities.filter((item): item is string => typeof item === 'string')
      : [];
    const version =
      typeof payload.version === 'string' && payload.version.trim().length > 0
        ? payload.version.trim()
        : null;
    return {
      reachable: true,
      supportsUpdate: capabilities.includes('update'),
      version,
    };
  } catch {
    return { reachable: false, supportsUpdate: false, version: null };
  } finally {
    clearTimeout(timer);
  }
}

export async function runCompanionOneClickUpdateService(
  settings: SubPulseSettings,
  deps: CompanionUpdaterDeps = {},
): Promise<CompanionUpdateOutcome> {
  const onProgress = deps.onProgress ?? (() => {});
  const reloadExtension = deps.reloadExtension ?? (() => reloadExtensionSafely());
  const timeoutMs = deps.timeoutMs ?? UPDATE_SOCKET_TIMEOUT_MS;

  onProgress('Đang kiểm tra kết nối Local Companion...');
  const health = await probeCompanionUpdateCapabilityService(settings, {
    fetchImpl: deps.fetchImpl,
  });
  if (!health.reachable) {
    return {
      status: 'fallback_needed',
      reason: 'offline',
      message:
        'Chưa thấy Local Companion đang chạy tại 127.0.0.1. Bạn có thể tải gói ZIP trực tiếp hoặc bật Companion để cập nhật 1-click.',
    };
  }
  if (!health.supportsUpdate) {
    return {
      status: 'fallback_needed',
      reason: 'outdated_companion',
      message:
        'Local Companion đang chạy là bản cũ chưa hỗ trợ tự cập nhật. Hãy tải gói ZIP trực tiếp hoặc cập nhật Companion.',
    };
  }
  if (settings.keys.localToken.trim().length === 0) {
    return {
      status: 'fallback_needed',
      reason: 'missing_token',
      message:
        'Chưa nhập Bearer Token của Local Companion trong Cài đặt. Hãy dán token hoặc tải gói ZIP trực tiếp.',
    };
  }

  const createSocket = deps.createWebSocket ?? ((url: string) => new WebSocket(url));
  const wsUrl = buildUpdateSocketUrlUtil(settings);

  return new Promise<CompanionUpdateOutcome>((resolve) => {
    const state = { settled: false, opened: false };
    let socket: WebSocket;
    try {
      socket = createSocket(wsUrl);
    } catch {
      resolve({
        status: 'error',
        code: 'SOCKET_CREATE_FAILED',
        message: 'Không thể khởi tạo kết nối WebSocket tới Local Companion.',
      });
      return;
    }

    const finish = (outcome: CompanionUpdateOutcome): void => {
      if (state.settled) {
        return;
      }
      state.settled = true;
      clearTimeout(timeoutId);
      try {
        socket.close();
      } catch {
        // Ignore close errors
      }
      resolve(outcome);
    };

    const timeoutId = setTimeout(() => {
      finish({
        status: 'error',
        code: 'UPDATE_TIMEOUT',
        message: 'Quá thời gian chờ phản hồi từ Local Companion khi cập nhật.',
      });
    }, timeoutMs);

    socket.addEventListener('open', () => {
      state.opened = true;
      onProgress('Đã kết nối Companion, bắt đầu cập nhật...');
      try {
        socket.send(JSON.stringify({ type: 'start_update' }));
      } catch {
        finish({
          status: 'error',
          code: 'SEND_FAILED',
          message: 'Không thể gửi lệnh bắt đầu cập nhật tới Local Companion.',
        });
      }
    });

    socket.addEventListener('message', (event: MessageEvent) => {
      if (state.settled || typeof event.data !== 'string') {
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!isRecord(parsed) || typeof parsed.kind !== 'string') {
        return;
      }
      if (parsed.kind === 'progress') {
        const stage = typeof parsed.stage === 'string' ? parsed.stage : '';
        onProgress(mapStageToVietnameseUtil(stage));
        return;
      }
      if (parsed.kind === 'ready_to_reload') {
        const version = typeof parsed.version === 'string' ? parsed.version : '';
        onProgress(
          version
            ? `Đã cài đặt SubPulse v${version}. Đang tải lại extension...`
            : 'Đã cài đặt bản mới. Đang tải lại extension...',
        );
        state.settled = true;
        clearTimeout(timeoutId);
        try {
          socket.close();
        } catch {
          // Ignore close errors
        }
        void reloadExtension()
          .catch(() => {})
          .finally(() => {
            resolve({
              status: 'updated',
              version,
              message: version
                ? `Đã cập nhật thành công lên SubPulse v${version}.`
                : 'Đã cập nhật extension thành công.',
            });
          });
        return;
      }
      if (parsed.kind === 'error') {
        const code = typeof parsed.code === 'string' ? parsed.code : 'UPDATE_FAILED';
        const friendly = mapServerErrorToVietnameseUtil(code);
        if (code === 'EXTENSION_DIR_NOT_FOUND' || code === 'AMBIGUOUS_EXTENSION_DIR') {
          finish({
            status: 'fallback_needed',
            reason: 'dir_not_found',
            message: friendly,
          });
          return;
        }
        finish({
          status: 'error',
          code,
          message: friendly,
        });
      }
    });

    socket.addEventListener('close', () => {
      if (state.settled) {
        return;
      }
      if (!state.opened) {
        finish({
          status: 'fallback_needed',
          reason: 'auth_failed',
          message:
            'Local Companion từ chối kết nối (sai Bearer Token hoặc cần khởi động lại Companion). Hãy kiểm tra Token hoặc tải gói ZIP.',
        });
        return;
      }
      finish({
        status: 'error',
        code: 'CONNECTION_CLOSED',
        message: 'Kết nối tới Local Companion bị ngắt trước khi hoàn tất cập nhật.',
      });
    });

    socket.addEventListener('error', () => {
      if (state.settled) {
        return;
      }
      if (!state.opened) {
        finish({
          status: 'fallback_needed',
          reason: 'auth_failed',
          message:
            'Không thể xác thực WebSocket tới Local Companion. Hãy kiểm tra Bearer Token trong Cài đặt hoặc tải gói ZIP.',
        });
      }
    });
  });
}

export interface OpenReleaseDownloadDeps {
  readonly openTab?: (url: string) => Promise<unknown>;
}

export async function openVerifiedReleaseDownloadUtil(
  snapshot: UpdateStatusSnapshot | null,
  deps: OpenReleaseDownloadDeps = {},
): Promise<boolean> {
  if (!snapshot) {
    return false;
  }
  const candidate =
    (snapshot.zipDownloadUrl && isTrustedGithubReleaseUrlUtil(snapshot.zipDownloadUrl)
      ? snapshot.zipDownloadUrl
      : null) ??
    (snapshot.releaseUrl && isTrustedGithubReleaseUrlUtil(snapshot.releaseUrl)
      ? snapshot.releaseUrl
      : null);
  if (!candidate) {
    return false;
  }
  if (deps.openTab) {
    await deps.openTab(candidate);
    return true;
  }
  if (typeof chrome !== 'undefined' && typeof chrome.tabs?.create === 'function') {
    await chrome.tabs.create({ url: candidate });
    return true;
  }
  if (typeof window !== 'undefined' && typeof window.open === 'function') {
    window.open(candidate, '_blank', 'noopener,noreferrer');
    return true;
  }
  return false;
}
