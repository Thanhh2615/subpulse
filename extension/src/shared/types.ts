import type { ShortcutCommandName, ShortcutMap } from './shortcuts';

export type TranslationMode = 'auto' | 'subtitles' | 'audio';

export type AudioProviderId =
  | 'gemini-live'
  | 'gemini-audio-vad'
  | 'deepgram-live'
  | 'groq-whisper'
  | 'openai-whisper'
  | 'local-companion';

export type TextTranslatorId =
  | 'google-free'
  | 'gemini-flash'
  | 'openai-compatible';

export type HudBackdrop = 'glass' | 'cinema' | 'solid';

export type UiTheme = 'system' | 'light' | 'dark';

export type PromptPresetId =
  | 'cinema'
  | 'anime'
  | 'historical'
  | 'tech'
  | 'literal'
  | 'custom';

export interface BilingualContextPair {
  readonly original: string;
  readonly translated?: string;
}

export interface PageContextInfo {
  readonly title: string;
  readonly description?: string;
  readonly siteName?: string;
}

export interface TranslationContextConfig {
  readonly promptPreset: PromptPresetId;
  readonly customSystemPrompt: string;
  readonly glossaryText: string;
  readonly autoPageContext: boolean;
  readonly contextWindowSize: number;
  readonly pageContext?: PageContextInfo | null;
}

export type HudTelemetryMode =
  | 'IDLE'
  | 'SUB'
  | 'LIVE'
  | 'LOCAL'
  | 'RECONNECTING'
  | 'AUTH_REQUIRED';

export interface ApiKeysConfig {
  readonly geminiApiKey: string;
  readonly deepgramApiKey: string;
  readonly groqApiKey: string;
  readonly openaiApiKey: string;
  readonly openaiCompatibleBaseUrl: string;
  readonly openaiCompatibleApiKey: string;
  readonly openaiCompatibleModel: string;
  readonly localToken: string;
}

export interface SubPulseSettings {
  readonly enabled: boolean;
  readonly mode: TranslationMode;
  readonly sourceLang: string;
  readonly targetLang: string;
  readonly audioProvider: AudioProviderId;
  readonly textTranslator: TextTranslatorId;
  readonly bilingual: boolean;
  readonly hideNativeCaptions: boolean;
  readonly hudVisible: boolean;
  readonly hudLocked: boolean;
  readonly hudBackdrop: HudBackdrop;
  readonly hudAccentColor: string;
  readonly fontSizePx: number;
  readonly hudOpacity: number;
  readonly hudAutoFadeMs: number;
  readonly hudPosXPercent: number;
  readonly hudPosYPercent: number;
  readonly vadPauseMs: number;
  readonly vadMaxSegmentMs: number;
  readonly lookaheadSeconds: number;
  readonly backpressureMax: number;
  readonly experimentalVodLookahead: boolean;
  readonly muteTabAudio: boolean;
  readonly uiTheme: UiTheme;
  readonly localHost: string;
  readonly localPort: number;
  readonly geminiLiveModel: string;
  readonly geminiFlashModel: string;
  readonly groqWhisperModel: string;
  readonly openaiWhisperModel: string;
  readonly localWhisperModel: string;
  readonly promptPreset: PromptPresetId;
  readonly customSystemPrompt: string;
  readonly glossaryText: string;
  readonly autoPageContext: boolean;
  readonly contextWindowSize: number;
  readonly shortcuts: ShortcutMap;
  readonly keys: ApiKeysConfig;
}

export interface SubtitleCue {
  readonly startSec: number;
  readonly endSec: number;
  readonly text: string;
}

export type VodDecodeErrorCode =
  | 'DRM_BLOCKED'
  | 'FETCH_BLOCKED'
  | 'CODEC_UNSUPPORTED'
  | 'LIVE_STREAM'
  | 'TRANSCRIBE_FAILED'
  | 'DECODE_TIMEOUT'
  | 'CANCELLED';

export interface VodHlsManifestMeta {
  readonly url: string;
  readonly isMaster: boolean;
  readonly hasEndList: boolean;
  readonly hasEncryptionKey: boolean;
  readonly isSubtitlePlaylist: boolean;
}

export type VodSourceDescriptor =
  | {
      readonly kind: 'direct-url';
      readonly url: string;
      readonly pageUrl?: string;
    }
  | {
      readonly kind: 'hls';
      readonly url: string;
      readonly pageUrl?: string;
    }
  | {
      readonly kind: 'mse-segment';
      readonly mimeType: string;
      readonly startSec: number;
      readonly endSec: number;
      readonly initBase64: string;
      readonly segmentBase64: string;
      readonly sliceOffsetSec?: number;
      readonly segmentKey?: string;
    };

export interface VodContentWindowRequest {
  readonly jobId: string;
  readonly windowStartSec: number;
  readonly windowEndSec: number;
  readonly sourceLang: string;
  readonly source: VodSourceDescriptor;
  readonly epoch?: number;
}

export interface VodProcessWindowRequest extends VodContentWindowRequest {
  readonly tabId: number;
  readonly frameId?: number;
}

export interface VodProcessWindowResponse {
  readonly ok: boolean;
  readonly cues?: readonly SubtitleCue[];
  readonly provider?: string;
  readonly effectiveStartSec?: number;
  readonly effectiveEndSec?: number;
  readonly nextSliceOffsetSec?: number;
  readonly errorCode?: VodDecodeErrorCode;
  readonly error?: string;
  readonly retryAfterMs?: number;
  readonly httpStatus?: number;
}

export interface HudSubtitlePayload {
  readonly stableText: string;
  readonly unstableText: string;
  readonly originalText: string;
  readonly telemetryMode: HudTelemetryMode;
  readonly latencyMs: number | null;
  readonly statusMessage?: string;
  readonly timeLabel?: string;
  readonly isFinal?: boolean;
}

export interface TranscriptEntry {
  readonly id: string;
  readonly timeLabel: string;
  readonly originalText: string;
  readonly translatedText: string;
  readonly telemetryMode: HudTelemetryMode;
  readonly latencyMs: number | null;
}

export interface FramePresenceReport {
  readonly hasVideo: boolean;
  readonly isPlaying: boolean;
  readonly isFullscreen: boolean;
  readonly hasSubtitles: boolean;
}

export type RuntimeMessage =
  | {
      readonly type: 'FRAME_REPORT';
      readonly report: FramePresenceReport;
      readonly pageContext?: PageContextInfo | null;
    }
  | {
      readonly type: 'FRAME_REMOVED';
    }
  | {
      readonly type: 'TRANSLATE_BATCH';
      readonly requestId?: string;
      readonly items: readonly string[];
      readonly contextLines: readonly string[];
      readonly contextPairs?: readonly BilingualContextPair[];
      readonly sourceLang: string;
      readonly targetLang: string;
      readonly pageContext?: PageContextInfo | null;
    }
  | {
      readonly type: 'TRANSLATE_CANCEL';
      readonly requestId: string;
    }
  | {
      readonly type: 'VOD_PROCESS_WINDOW';
      readonly request: VodContentWindowRequest;
    }
  | {
      readonly type: 'VOD_CANCEL_TAB';
      readonly beforeEpoch?: number;
    }
  | {
      readonly type: 'OFFSCREEN_VOD_PROCESS';
      readonly request: VodProcessWindowRequest;
      readonly settings: SubPulseSettings;
    }
  | {
      readonly type: 'OFFSCREEN_VOD_CANCEL';
      readonly tabId: number;
      readonly frameId?: number;
      readonly beforeEpoch?: number;
    }
  | {
      readonly type: 'HUD_SET_ACTIVE';
      readonly active: boolean;
      readonly reason?: string;
    }
  | {
      readonly type: 'HUD_REVEAL';
      readonly toastText?: string;
    }
  | {
      readonly type: 'REQUEST_FRAME_REPORT';
    }
  | {
      readonly type: 'SET_HUD_VISIBILITY';
      readonly tabId: number;
      readonly visible: boolean;
      readonly reveal?: boolean;
    }
  | {
      readonly type: 'HUD_SUBTITLE_EVENT';
      readonly payload: HudSubtitlePayload;
    }
  | {
      readonly type: 'HUD_SETTINGS_UPDATE';
      readonly snapshot: ContentSettingsSnapshot;
    }
  | {
      readonly type: 'GET_SETTINGS_SNAPSHOT';
    }
  | {
      readonly type: 'UPDATE_SETTINGS';
      readonly patch: Partial<Omit<SubPulseSettings, 'keys'>>;
    }
  | {
      readonly type: 'OPEN_OPTIONS';
    }
  | {
      readonly type: 'HUD_COMMAND';
      readonly command: ShortcutCommandName;
    }
  | {
      readonly type: 'SHORTCUT_TRIGGERED';
      readonly command: ShortcutCommandName;
    }
  | {
      readonly type: 'GET_TAB_STATUS';
      readonly tabId?: number;
    }
  | {
      readonly type: 'START_TAB_CAPTURE';
      readonly tabId: number;
    }
  | {
      readonly type: 'STOP_TAB_CAPTURE';
      readonly tabId?: number;
    }
  | {
      readonly type: 'OFFSCREEN_START_CAPTURE';
      readonly streamId: string;
      readonly tabId: number;
      readonly settings: SubPulseSettings;
      readonly pageContext?: PageContextInfo | null;
    }
  | {
      readonly type: 'OFFSCREEN_STOP_CAPTURE';
    }
  | {
      readonly type: 'OFFSCREEN_UPDATE_SETTINGS';
      readonly settings: SubPulseSettings;
      readonly pageContext?: PageContextInfo | null;
    }
  | {
      readonly type: 'OFFSCREEN_SUBTITLE_EVENT';
      readonly tabId: number;
      readonly payload: HudSubtitlePayload;
    }
  | {
      readonly type: 'OFFSCREEN_ERROR';
      readonly tabId: number;
      readonly code: 'AUTH_REQUIRED' | 'CONNECTION_ERROR' | 'CAPTURE_ERROR';
      readonly message: string;
    }
  | {
      readonly type: 'PING_OFFSCREEN';
    }
  | {
      readonly type: 'OFFSCREEN_GET_STATE';
    }
  | {
      readonly type: 'CLEAR_TRANSLATION_CACHE';
    }
  | {
      readonly type: 'TRANSLATION_CACHE_CLEARED';
    }
  | {
      readonly type: 'GET_UPDATE_STATUS';
    }
  | {
      readonly type: 'CHECK_FOR_UPDATES';
      readonly force?: boolean;
    };

export interface OffscreenCaptureState {
  readonly capturing: boolean;
  readonly tabId: number;
}

export interface TranslateBatchResponse {
  readonly ok: boolean;
  readonly translations?: readonly string[];
  readonly error?: string;
  readonly retryAfterMs?: number;
  readonly httpStatus?: number;
}

export interface TabStatusResponse {
  readonly tabId: number;
  readonly capturing: boolean;
  readonly activeFrameId: number | null;
  readonly telemetryMode: HudTelemetryMode;
  readonly latencyMs: number | null;
  readonly hasSubtitles: boolean;
  readonly hasVideo: boolean;
  readonly lastError: string | null;
}

export interface SetHudVisibilityResponse {
  readonly ok: boolean;
  readonly hudVisible: boolean;
  readonly error?: string;
}

export interface ContentSettingsSnapshot {
  readonly settings: Omit<SubPulseSettings, 'keys'>;
  readonly configuredAudioKey: boolean;
  readonly vodTranscribeReady?: boolean;
}

export interface UpdateStatusSnapshot {
  readonly currentVersion: string;
  readonly latestVersion: string | null;
  readonly hasUpdate: boolean;
  readonly releaseName: string | null;
  readonly releaseUrl: string | null;
  readonly releaseNotes: string;
  readonly publishedAt: string | null;
  readonly zipAssetName: string | null;
  readonly zipDownloadUrl: string | null;
  readonly checksumUrl: string | null;
  readonly checkedAtMs: number;
  readonly error: string | null;
}
