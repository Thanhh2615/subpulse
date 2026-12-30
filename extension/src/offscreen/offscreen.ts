import { extractTranslationContextConfig } from '../core/prompt-builder';
import { createDeepgramLiveAdapter } from '../providers/deepgram-live';
import { createGeminiAudioVadAdapter } from '../providers/gemini-audio-vad';
import { createGeminiLiveAdapter } from '../providers/gemini-live';
import { createLocalCompanionAdapter } from '../providers/local-companion';
import { createTextTranslator } from '../providers/text-translator';
import type { AudioProviderAdapter } from '../providers/types';
import { createWhisperVadAdapter } from '../providers/whisper-vad';
import type {
  PageContextInfo,
  RuntimeMessage,
  SubPulseSettings,
} from '../shared/types';
import {
  PipelineStartError,
  createAudioPipeline,
  type AudioContextLike,
} from './audio-pipeline';
import { createWebAudioContextBridge } from './audio-context-bridge';
import { createVodOffscreenRunner } from './vod-offscreen-runner';

function buildProviderAdapter(
  settings: SubPulseSettings,
  pageContext?: PageContextInfo | null,
): AudioProviderAdapter {
  const translator = createTextTranslator(settings, { pageContext });
  const translationContext = extractTranslationContextConfig(settings, pageContext);
  switch (settings.audioProvider) {
    case 'gemini-live':
      return createGeminiLiveAdapter({
        apiKey: settings.keys.geminiApiKey,
        model: settings.geminiLiveModel,
        sourceLang: settings.sourceLang,
        targetLang: settings.targetLang,
        translationContext,
        silenceDurationMs: Math.min(1200, Math.max(300, settings.vadPauseMs)),
        maxTurnDurationMs: Math.min(
          4800,
          Math.max(2000, Math.round(settings.vadMaxSegmentMs * 1.15)),
        ),
      });
    case 'gemini-audio-vad':
      return createGeminiAudioVadAdapter({
        apiKey: settings.keys.geminiApiKey,
        model: settings.geminiFlashModel,
        sourceLang: settings.sourceLang,
        targetLang: settings.targetLang,
        translationContext,
      });
    case 'deepgram-live':
      return createDeepgramLiveAdapter({
        apiKey: settings.keys.deepgramApiKey,
        sourceLang: settings.sourceLang,
        targetLang: settings.targetLang,
        endpointingMs: settings.vadPauseMs,
        translator,
        translationContext,
      });
    case 'groq-whisper':
      return createWhisperVadAdapter({
        providerId: 'groq-whisper',
        apiKey: settings.keys.groqApiKey,
        model: settings.groqWhisperModel,
        sourceLang: settings.sourceLang,
        targetLang: settings.targetLang,
        translator,
        translationContext,
      });
    case 'openai-whisper':
      return createWhisperVadAdapter({
        providerId: 'openai-whisper',
        apiKey: settings.keys.openaiApiKey,
        model: settings.openaiWhisperModel,
        sourceLang: settings.sourceLang,
        targetLang: settings.targetLang,
        translator,
        translationContext,
      });
    case 'local-companion':
      return createLocalCompanionAdapter({
        host: settings.localHost,
        port: settings.localPort,
        token: settings.keys.localToken,
        model: settings.localWhisperModel,
        sourceLang: settings.sourceLang,
        targetLang: settings.targetLang,
        vadPauseMs: settings.vadPauseMs,
        vadMaxSegmentMs: settings.vadMaxSegmentMs,
        translator,
        translationContext,
      });
  }
}

interface TabAudioTrackConstraints extends MediaTrackConstraints {
  mandatory: {
    chromeMediaSource: 'tab';
    chromeMediaSourceId: string;
  };
}

async function getTabCaptureStream(streamId: string): Promise<MediaStream> {
  const audioConstraint: TabAudioTrackConstraints = {
    mandatory: {
      chromeMediaSource: 'tab',
      chromeMediaSourceId: streamId,
    },
  };
  return navigator.mediaDevices.getUserMedia({
    audio: audioConstraint,
    video: false,
  });
}

function createBrowserAudioContext(): AudioContextLike<MediaStream> {
  const ctx = new AudioContext();
  return createWebAudioContextBridge<MediaStream, AudioNode>(
    ctx,
    (name) => new AudioWorkletNode(ctx, name),
  );
}

function safeSendOffscreenMessage(msg: RuntimeMessage): void {
  if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
    return;
  }
  try {
    void Promise.resolve(chrome.runtime.sendMessage(msg)).catch(() => {});
  } catch {
    // Ignore invalidated extension context during reload
  }
}

let activeTabId = 0;

const pipeline = createAudioPipeline<MediaStream>({
  getCaptureStream: getTabCaptureStream,
  createAudioContext: createBrowserAudioContext,
  workletModuleUrl: chrome.runtime.getURL('pcm-vad-worklet.js'),
  createAdapter: buildProviderAdapter,
  onEvent: (event) => {
    if (activeTabId <= 0) {
      return;
    }
    if (event.kind === 'error') {
      const msg: RuntimeMessage = {
        type: 'OFFSCREEN_ERROR',
        tabId: activeTabId,
        code: event.code,
        message: event.message,
      };
      safeSendOffscreenMessage(msg);
      return;
    }
    if (event.kind === 'status') {
      const msg: RuntimeMessage = {
        type: 'OFFSCREEN_SUBTITLE_EVENT',
        tabId: activeTabId,
        payload: {
          stableText: '',
          unstableText: '',
          originalText: '',
          telemetryMode: event.telemetryMode,
          latencyMs: null,
          statusMessage: event.message,
        },
      };
      safeSendOffscreenMessage(msg);
      return;
    }
    const stableText =
      event.stableText ?? (event.kind === 'final' ? event.translatedText : '');
    const unstableText =
      event.unstableText ?? (event.kind === 'interim' ? event.translatedText : '');

    const msg: RuntimeMessage = {
      type: 'OFFSCREEN_SUBTITLE_EVENT',
      tabId: activeTabId,
      payload: {
        stableText,
        unstableText,
        originalText: event.originalText,
        telemetryMode: event.telemetryMode,
        latencyMs: event.latencyMs,
        isFinal: event.kind === 'final',
      },
    };
    safeSendOffscreenMessage(msg);
  },
});

function isRuntimeMessage(value: unknown): value is RuntimeMessage {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof Reflect.get(value, 'type') === 'string'
  );
}

const vodRunner = createVodOffscreenRunner({
  workerUrl: chrome.runtime.getURL('vod-decode-worker.js'),
});

chrome.runtime.onMessage.addListener(
  (rawMessage: unknown, _sender, sendResponse) => {
    if (!isRuntimeMessage(rawMessage)) {
      return false;
    }
    const message = rawMessage;
    if (message.type === 'PING_OFFSCREEN') {
      sendResponse({ ok: true });
      return false;
    }
    if (message.type === 'OFFSCREEN_VOD_PROCESS') {
      void vodRunner
        .processWindow(message.request, message.settings)
        .then((result) => sendResponse(result))
        .catch((err: unknown) => {
          sendResponse({
            ok: false,
            errorCode: 'TRANSCRIBE_FAILED',
            error: err instanceof Error ? err.message : 'VOD process failed',
          });
        });
      return true;
    }
    if (message.type === 'OFFSCREEN_VOD_CANCEL') {
      if (message.frameId !== undefined || message.beforeEpoch !== undefined) {
        vodRunner.cancelTab(message.tabId, {
          ...(message.frameId !== undefined ? { frameId: message.frameId } : {}),
          ...(message.beforeEpoch !== undefined ? { beforeEpoch: message.beforeEpoch } : {}),
        });
      } else {
        vodRunner.cancelTab(message.tabId);
      }
      sendResponse({ ok: true });
      return false;
    }
    if (message.type === 'OFFSCREEN_GET_STATE') {
      sendResponse({
        capturing: pipeline.isRunning(),
        tabId: pipeline.isRunning() ? activeTabId : 0,
      });
      return false;
    }
    if (message.type === 'OFFSCREEN_START_CAPTURE') {
      activeTabId = message.tabId;
      void pipeline
        .start(message.streamId, message.settings, message.pageContext)
        .then(() => sendResponse({ ok: true }))
        .catch((err: unknown) => {
          console.error('[SubPulse:Offscreen] Failed to start capture', err);
          activeTabId = 0;
          const code =
            err instanceof PipelineStartError ? err.code : 'CAPTURE_ERROR';
          sendResponse({
            ok: false,
            code,
            error: err instanceof Error ? err.message : 'Capture start failed',
          });
        });
      return true;
    }
    if (message.type === 'OFFSCREEN_UPDATE_SETTINGS') {
      void pipeline.updateSettings(message.settings, message.pageContext).then(
        () => sendResponse({ ok: true }),
        (err: unknown) => {
          console.error('[SubPulse:Offscreen] Failed to update pipeline settings', err);
          const code =
            err instanceof PipelineStartError ? err.code : 'CONNECTION_ERROR';
          sendResponse({
            ok: false,
            code,
            error: err instanceof Error ? err.message : 'Settings update failed',
          });
        },
      );
      return true;
    }
    if (message.type === 'OFFSCREEN_STOP_CAPTURE') {
      activeTabId = 0;
      void pipeline
        .stop()
        .then(() => sendResponse({ ok: true }))
        .catch(() => sendResponse({ ok: false }));
      return true;
    }
    return false;
  },
);
