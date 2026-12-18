import { parseGeminiModels } from '../providers/model-fetcher';
import type { FetchLike } from '../providers/types';
import type { SubPulseSettings } from '../shared/types';

export interface ProviderTestResult {
  readonly ok: boolean;
  readonly message: string;
}

export type TestableVendor =
  | 'gemini'
  | 'deepgram'
  | 'groq'
  | 'openai'
  | 'openai-compatible'
  | 'local-companion';

export interface WebSocketLike {
  onopen: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  close(code?: number): void;
}

export interface ConnectionTesterDeps {
  readonly fetchImpl?: FetchLike;
  readonly createWebSocket?: (url: string) => WebSocketLike;
  readonly timeoutMs?: number;
}

interface CompanionHealthInfo {
  readonly model?: string;
  readonly device?: string;
  readonly computeType?: string;
}

async function probeCompanionHealth(
  settings: SubPulseSettings,
  deps: ConnectionTesterDeps,
): Promise<CompanionHealthInfo | null> {
  // Skip live network fetch in unit tests that mock only createWebSocket without fetchImpl.
  if (deps.createWebSocket && !deps.fetchImpl) {
    return null;
  }
  const fetchFn: FetchLike = deps.fetchImpl ?? ((input, init) => fetch(input, init));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(deps.timeoutMs ?? 3000, 1500));
  try {
    const res = await fetchFn(
      `http://${settings.localHost}:${settings.localPort}/health`,
      { signal: controller.signal },
    );
    if (!res.ok) {
      return null;
    }
    const raw: unknown = await res.json().catch(() => null);
    if (typeof raw !== 'object' || raw === null) {
      return {};
    }
    const obj = raw as Record<string, unknown>;
    return {
      model: typeof obj.model === 'string' ? obj.model : undefined,
      device: typeof obj.device === 'string' ? obj.device : undefined,
      computeType: typeof obj.computeType === 'string' ? obj.computeType : undefined,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function testCompanionConnection(
  settings: SubPulseSettings,
  deps: ConnectionTesterDeps,
): Promise<ProviderTestResult> {
  if (!settings.keys.localToken) {
    return { ok: false, message: 'Chưa nhập Companion Token' };
  }
  const createWs = deps.createWebSocket ?? ((url: string) => new WebSocket(url));
  const timeoutMs = deps.timeoutMs ?? 3000;
  const wsResult = await new Promise<'open' | 'error' | 'timeout'>((resolve) => {
    const ws = createWs(
      `ws://${settings.localHost}:${settings.localPort}/ws/stream?token=${encodeURIComponent(settings.keys.localToken)}`,
    );
    const timer = setTimeout(() => {
      ws.close();
      resolve('timeout');
    }, timeoutMs);
    ws.onopen = () => {
      clearTimeout(timer);
      ws.close(1000);
      resolve('open');
    };
    ws.onerror = () => {
      clearTimeout(timer);
      resolve('error');
    };
  });

  if (wsResult === 'timeout') {
    return {
      ok: false,
      message: 'Quá thời gian chờ Companion (kiểm tra start-companion.ps1 đang chạy hoặc còn đang tải model)',
    };
  }

  const health = await probeCompanionHealth(settings, deps);
  const metaSuffix =
    health?.model || health?.device
      ? ` · Model: ${health.model ?? settings.localWhisperModel} · ${health.device ?? 'auto'}${health.computeType ? ` (${health.computeType})` : ''}`
      : '';

  if (wsResult === 'open') {
    return {
      ok: true,
      message: `Kết nối thành công tới ${settings.localHost}:${settings.localPort}${metaSuffix}`,
    };
  }

  if (health !== null) {
    return {
      ok: false,
      message: `Local Companion đang chạy${metaSuffix} nhưng Token không khớp. Hãy copy lại token từ terminal hoặc %LOCALAPPDATA%\\SubPulse\\companion_token.txt.`,
    };
  }

  return {
    ok: false,
    message: `Chưa thấy Local Companion chạy tại ${settings.localHost}:${settings.localPort}. Hãy chạy lệnh ở Bước 1 trong PowerShell và đợi dòng "Listening on...".`,
  };
}

async function testGeminiConnection(
  settings: SubPulseSettings,
  fetchFn: FetchLike,
  mode: 'active-audio' | 'vendor-card' = 'active-audio',
): Promise<ProviderTestResult> {
  if (!settings.keys.geminiApiKey) {
    return { ok: false, message: 'Chưa nhập Gemini API Key' };
  }
  const res = await fetchFn(
    `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(settings.keys.geminiApiKey)}&pageSize=200`,
  );
  if (!res.ok) {
    return { ok: false, message: `Gemini API trả về HTTP ${res.status}` };
  }
  const models = parseGeminiModels(await res.json());
  const textModels = models.filter((m) => m.category === 'text');
  const liveModels = models.filter((m) => m.category === 'live-audio');

  if (
    mode === 'vendor-card' &&
    settings.audioProvider !== 'gemini-live' &&
    settings.audioProvider !== 'gemini-audio-vad'
  ) {
    if (liveModels.length > 0 || textModels.length > 0) {
      return {
        ok: true,
        message: `Gemini API Key hợp lệ (${liveModels.length} model Live · ${textModels.length} model Flash)`,
      };
    }
    return {
      ok: false,
      message: 'Gemini API Key hợp lệ nhưng không tìm thấy model khả dụng.',
    };
  }

  if (settings.audioProvider === 'gemini-audio-vad') {
    if (textModels.some((m) => m.id === settings.geminiFlashModel) || textModels.length > 0) {
      return {
        ok: true,
        message: `Gemini Flash Audio VAD sẵn sàng (${settings.geminiFlashModel})`,
      };
    }
    return {
      ok: false,
      message: 'Gemini API Key hợp lệ nhưng không tìm thấy model generateContent.',
    };
  }

  if (liveModels.some((m) => m.id === settings.geminiLiveModel)) {
    return {
      ok: true,
      message: `Gemini Live sẵn sàng (${settings.geminiLiveModel})`,
    };
  }
  if (liveModels.length > 0) {
    const recommended = liveModels[0]?.id ?? '';
    return {
      ok: false,
      message: `Key hợp lệ nhưng model "${settings.geminiLiveModel}" không hỗ trợ Live. Bấm Tải model để chọn ${recommended}`,
    };
  }
  return {
    ok: false,
    message:
      'Key hợp lệ cho Gemini Flash, không có model Live WebSocket. Hãy chọn "Gemini Flash Audio VAD".',
  };
}

async function testOpenAiCompatibleConnection(
  settings: SubPulseSettings,
  fetchFn: FetchLike,
): Promise<ProviderTestResult> {
  const baseUrl = settings.keys.openaiCompatibleBaseUrl.trim().replace(/\/+$/, '');
  if (!baseUrl) {
    return { ok: false, message: 'Chưa nhập Base URL (ví dụ https://api.groq.com/openai/v1)' };
  }
  if (!/^https?:\/\//i.test(baseUrl)) {
    return { ok: false, message: 'Base URL cần bắt đầu bằng http:// hoặc https://' };
  }
  const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(baseUrl);
  const apiKey = settings.keys.openaiCompatibleApiKey.trim();
  if (!isLocal && !apiKey) {
    return {
      ok: false,
      message: 'Chưa nhập API Key cho OpenAI-Compatible (chỉ để trống với localhost/Ollama)',
    };
  }

  const headers: Record<string, string> = {};
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  let res: Response;
  try {
    res = await fetchFn(`${baseUrl}/models`, { headers });
  } catch (err) {
    const detail = err instanceof Error ? err.message : 'Lỗi mạng';
    return {
      ok: false,
      message: isLocal
        ? `Không kết nối được tới ${baseUrl} (kiểm tra Ollama/vLLM đang chạy)`
        : `Không kết nối được tới ${baseUrl}: ${detail}`,
    };
  }
  if (!res.ok) {
    return { ok: false, message: `OpenAI-Compatible trả về HTTP ${res.status}` };
  }

  let countSuffix = '';
  try {
    const raw: unknown = await res.json();
    if (typeof raw === 'object' && raw !== null && Array.isArray((raw as { data?: unknown }).data)) {
      const count = (raw as { data: unknown[] }).data.length;
      if (count > 0) {
        countSuffix = ` (${count} model khả dụng)`;
      }
    }
  } catch {
    // Non-JSON or empty /models body still indicates HTTP 2xx reachability
  }

  return {
    ok: true,
    message: `OpenAI-Compatible sẵn sàng tại ${baseUrl}${countSuffix}`,
  };
}

async function testBearerEndpoint(
  url: string,
  authHeader: string,
  missingMessage: string,
  okMessage: string,
  errorPrefix: string,
  key: string,
  fetchFn: FetchLike,
): Promise<ProviderTestResult> {
  if (!key) {
    return { ok: false, message: missingMessage };
  }
  const res = await fetchFn(url, {
    headers: { Authorization: authHeader },
  });
  return res.ok
    ? { ok: true, message: okMessage }
    : { ok: false, message: `${errorPrefix} HTTP ${res.status}` };
}

/** Verify credentials for a specific provider card directly without changing the active default pipeline. */
export async function testVendorConnection(
  vendor: TestableVendor,
  settings: SubPulseSettings,
  deps: ConnectionTesterDeps = {},
): Promise<ProviderTestResult> {
  if (vendor === 'local-companion') {
    return testCompanionConnection(settings, deps);
  }

  const fetchFn: FetchLike = deps.fetchImpl ?? ((input, init) => fetch(input, init));

  if (vendor === 'gemini') {
    return testGeminiConnection(settings, fetchFn, 'vendor-card');
  }

  if (vendor === 'deepgram') {
    return testBearerEndpoint(
      'https://api.deepgram.com/v1/projects',
      `Token ${settings.keys.deepgramApiKey}`,
      'Chưa nhập Deepgram API Key',
      'Deepgram API Key hợp lệ',
      'Deepgram API trả về',
      settings.keys.deepgramApiKey,
      fetchFn,
    );
  }

  if (vendor === 'groq') {
    return testBearerEndpoint(
      'https://api.groq.com/openai/v1/models',
      `Bearer ${settings.keys.groqApiKey}`,
      'Chưa nhập Groq API Key',
      'Groq API Key hợp lệ',
      'Groq API trả về',
      settings.keys.groqApiKey,
      fetchFn,
    );
  }

  if (vendor === 'openai') {
    return testBearerEndpoint(
      'https://api.openai.com/v1/models',
      `Bearer ${settings.keys.openaiApiKey}`,
      'Chưa nhập OpenAI API Key',
      'OpenAI API Key hợp lệ',
      'OpenAI API trả về',
      settings.keys.openaiApiKey,
      fetchFn,
    );
  }

  return testOpenAiCompatibleConnection(settings, fetchFn);
}

/** Verify API credentials and model capability for the selected audio provider. */
export async function testProviderConnection(
  settings: SubPulseSettings,
  deps: ConnectionTesterDeps = {},
): Promise<ProviderTestResult> {
  if (settings.audioProvider === 'local-companion') {
    return testCompanionConnection(settings, deps);
  }

  const fetchFn: FetchLike = deps.fetchImpl ?? ((input, init) => fetch(input, init));

  if (
    settings.audioProvider === 'gemini-live' ||
    settings.audioProvider === 'gemini-audio-vad'
  ) {
    return testGeminiConnection(settings, fetchFn, 'active-audio');
  }

  if (settings.audioProvider === 'deepgram-live') {
    return testVendorConnection('deepgram', settings, deps);
  }

  if (settings.audioProvider === 'groq-whisper') {
    return testVendorConnection('groq', settings, deps);
  }

  return testVendorConnection('openai', settings, deps);
}
