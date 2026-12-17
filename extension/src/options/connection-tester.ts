import { parseGeminiModels } from '../providers/model-fetcher';
import type { FetchLike } from '../providers/types';
import type { SubPulseSettings } from '../shared/types';

export interface ProviderTestResult {
  readonly ok: boolean;
  readonly message: string;
}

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

function testCompanionConnection(
  settings: SubPulseSettings,
  deps: ConnectionTesterDeps,
): Promise<ProviderTestResult> {
  if (!settings.keys.localToken) {
    return Promise.resolve({ ok: false, message: 'Chưa nhập Companion Token' });
  }
  const createWs = deps.createWebSocket ?? ((url: string) => new WebSocket(url));
  const timeoutMs = deps.timeoutMs ?? 3000;
  return new Promise((resolve) => {
    const ws = createWs(
      `ws://${settings.localHost}:${settings.localPort}/ws/stream?token=${encodeURIComponent(settings.keys.localToken)}`,
    );
    const timer = setTimeout(() => {
      ws.close();
      resolve({
        ok: false,
        message: 'Quá thời gian chờ Companion (kiểm tra start-companion.ps1)',
      });
    }, timeoutMs);
    ws.onopen = () => {
      clearTimeout(timer);
      ws.close(1000);
      resolve({
        ok: true,
        message: `Kết nối thành công tới ${settings.localHost}:${settings.localPort}`,
      });
    };
    ws.onerror = () => {
      clearTimeout(timer);
      resolve({
        ok: false,
        message: 'Không thể kết nối Local Companion (kiểm tra cổng hoặc token)',
      });
    };
  });
}

async function testGeminiConnection(
  settings: SubPulseSettings,
  fetchFn: FetchLike,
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
  if (settings.audioProvider === 'gemini-audio-vad') {
    const textModels = models.filter((m) => m.category === 'text');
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

  const liveModels = models.filter((m) => m.category === 'live-audio');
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
    return testGeminiConnection(settings, fetchFn);
  }

  if (settings.audioProvider === 'deepgram-live') {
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

  if (settings.audioProvider === 'groq-whisper') {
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
