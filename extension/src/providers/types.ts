import type { VadSegment } from '../core/micro-vad';
import type { AudioProviderId, HudTelemetryMode } from '../shared/types';

export type AudioDeliveryMode = 'pcm-stream' | 'vad-segment';

export type ProviderEvent =
  | {
      readonly kind: 'interim' | 'final';
      readonly originalText: string;
      readonly translatedText: string;
      readonly stableText?: string;
      readonly unstableText?: string;
      readonly latencyMs: number | null;
      readonly telemetryMode: HudTelemetryMode;
    }
  | {
      readonly kind: 'status';
      readonly telemetryMode: HudTelemetryMode;
      readonly message?: string;
    }
  | {
      readonly kind: 'error';
      readonly code: 'AUTH_REQUIRED' | 'CONNECTION_ERROR' | 'CAPTURE_ERROR';
      readonly message: string;
    };

export interface AudioAdapterCallbacks {
  readonly onEvent: (event: ProviderEvent) => void;
}

export interface AudioProviderAdapter {
  readonly id: AudioProviderId;
  readonly deliveryMode: AudioDeliveryMode;
  connect(callbacks: AudioAdapterCallbacks): Promise<void>;
  pushPcmFrame?(pcm16k: Int16Array, capturedAtMs: number): void;
  processVadSegment?(segment: VadSegment): Promise<void>;
  updateLanguages?(sourceLang: string, targetLang: string): void;
  close(): void;
}

export interface WebSocketLike {
  readonly readyState: number;
  binaryType?: string;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { readonly data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: { readonly code?: number; readonly reason?: string }) => void) | null;
  send(data: string | ArrayBufferLike | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketFactory = (
  url: string,
  protocols?: string | string[],
) => WebSocketLike;

export function createBrowserWebSocket(
  url: string,
  protocols?: string | string[],
): WebSocketLike {
  const nativeWs = protocols ? new WebSocket(url, protocols) : new WebSocket(url);
  nativeWs.binaryType = 'arraybuffer';

  const wrapper: WebSocketLike = {
    get readyState() {
      return nativeWs.readyState;
    },
    get binaryType() {
      return nativeWs.binaryType;
    },
    set binaryType(val: string | undefined) {
      if (val === 'blob' || val === 'arraybuffer') {
        nativeWs.binaryType = val;
      }
    },
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send(data) {
      if (nativeWs.readyState !== 1) {
        return;
      }
      try {
        nativeWs.send(data);
      } catch {
        // Ignore transient send errors on closing sockets
      }
    },
    close(code?: number, reason?: string) {
      try {
        nativeWs.close(code, reason);
      } catch {
        // Ignore close errors on already-closed sockets
      }
    },
  };

  nativeWs.onopen = (ev) => wrapper.onopen?.(ev);
  nativeWs.onmessage = (ev) => wrapper.onmessage?.({ data: ev.data });
  nativeWs.onerror = (ev) => wrapper.onerror?.(ev);
  nativeWs.onclose = (ev) =>
    wrapper.onclose?.({ code: ev.code, reason: ev.reason });

  return wrapper;
}

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;
