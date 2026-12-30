import {
  ADTS,
  AudioSampleSink,
  BufferSource,
  FLAC,
  HLS,
  Input,
  MATROSKA,
  MP3,
  MP4,
  MPEG_TS,
  OGG,
  QTFF,
  UrlSource,
  WAVE,
  WEBM,
  type AudioSample,
  type InputAudioTrack,
  type InputFormat,
} from 'mediabunny';
import { decodeBase64ToUint8Array } from '../providers/vod-transcriber';
import type { VodDecodeErrorCode, VodSourceDescriptor } from '../shared/types';
import {
  MAX_MSE_INIT_BYTES,
  MAX_MSE_SEGMENT_BYTES,
  MAX_VOD_SLICE_SEC,
  VOD_TARGET_SAMPLE_RATE,
  concatInt16Chunks,
  downmixChannelsToMono,
  resampleMonoFloatToInt16,
} from './vod-pcm-resample';
import { createByteBoundedLru } from './vod-pcm-cache';

export { MAX_MSE_INIT_BYTES, MAX_MSE_SEGMENT_BYTES, MAX_VOD_SLICE_SEC };
export const MAX_NON_RANGE_200_BYTES = 2 * 1024 * 1024;
export const MAX_HLS_SEGMENT_BYTES = 16 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const MAX_CACHED_URL_INPUTS = 2;
const URL_SOURCE_MAX_CACHE_BYTES = 16 * 1024 * 1024;
const MSE_TIMESTAMP_REFINE_TOLERANCE_SEC = 2;
const MAX_MSE_FULL_DECODE_SEC = 60;
const MAX_MSE_PCM_CACHE_ENTRIES = 2;
const MAX_MSE_PCM_CACHE_BYTES = 8 * 1024 * 1024;

const DIRECT_VOD_FORMATS: InputFormat[] = [
  MP4,
  QTFF,
  WEBM,
  MATROSKA,
  MP3,
  WAVE,
  OGG,
  ADTS,
  FLAC,
  MPEG_TS,
];

const HLS_VOD_FORMATS: InputFormat[] = [
  HLS,
  ...DIRECT_VOD_FORMATS,
];

const MULTI_PART_PUBLIC_SUFFIXES = new Set([
  'co.uk',
  'org.uk',
  'ac.uk',
  'gov.uk',
  'com.vn',
  'net.vn',
  'org.vn',
  'edu.vn',
  'gov.vn',
  'com.au',
  'net.au',
  'org.au',
  'co.jp',
  'or.jp',
  'ne.jp',
  'com.br',
  'com.cn',
  'com.tw',
  'com.hk',
  'com.sg',
  'co.kr',
  'co.in',
  'co.nz',
]);

export class VodDecodeError extends Error {
  readonly code: VodDecodeErrorCode;

  constructor(code: VodDecodeErrorCode, message: string) {
    super(message);
    this.name = 'VodDecodeError';
    this.code = code;
  }
}

export type VodDecodeWorkerRequest =
  | {
      readonly type: 'DECODE_WINDOW';
      readonly jobId: string;
      readonly windowStartSec: number;
      readonly windowEndSec: number;
      readonly source: VodSourceDescriptor;
    }
  | {
      readonly type: 'CANCEL_JOB';
      readonly jobId: string;
    }
  | {
      readonly type: 'RESET_CACHE';
    };

export type VodDecodeWorkerResult =
  | {
      readonly ok: true;
      readonly jobId: string;
      readonly pcm16k: Int16Array;
      readonly sampleRate: 16000;
      readonly effectiveStartSec: number;
      readonly effectiveEndSec: number;
      readonly nextSliceOffsetSec?: number;
    }
  | {
      readonly ok: false;
      readonly jobId: string;
      readonly errorCode: VodDecodeErrorCode;
      readonly error: string;
    };

export interface VodAudioSampleLike {
  readonly timestamp: number;
  readonly duration: number;
  readonly sampleRate: number;
  readonly numberOfChannels: number;
  readonly numberOfFrames: number;
  copyTo(
    destination: Float32Array,
    options: { readonly planeIndex: number; readonly format: 'f32-planar' },
  ): void;
  close(): void;
}

export interface VodAudioTrackLike {
  isLive(): Promise<boolean>;
  canDecode(): Promise<boolean>;
  getFirstTimestampOrNull(): Promise<number | null>;
}

export interface VodInputLike {
  disposed: boolean;
  getPrimaryAudioTrack(): Promise<VodAudioTrackLike | null>;
  computeDuration?: () => Promise<number>;
  createAudioSampleIterator(
    startSec?: number,
    endSec?: number,
  ): AsyncGenerator<VodAudioSampleLike, void, unknown>;
  dispose(): void;
}

export interface VodUrlFetchOptions {
  readonly sourceKind: 'direct-url' | 'hls';
  readonly rootUrl: string;
  readonly pageUrl?: string;
  readonly getActiveSignal: () => AbortSignal | null;
  readonly baseFetch?: typeof fetch;
}

export interface VodDecodeEngineDeps {
  readonly fetchImpl?: typeof fetch;
  readonly createUrlInput?: (
    url: string,
    fetchFn: typeof fetch,
    getRetryDelay: (previousAttempts: number, error: unknown) => number | null,
  ) => VodInputLike;
  readonly createBufferInput?: (bytes: Uint8Array) => VodInputLike;
}

export interface VodDecodeEngine {
  decodeWindow(
    req: Extract<VodDecodeWorkerRequest, { readonly type: 'DECODE_WINDOW' }>,
  ): Promise<VodDecodeWorkerResult>;
  cancelJob(jobId: string): void;
  resetCache(): void;
}

function roundSec(value: number): number {
  return Math.round(Math.max(0, value) * 1000) / 1000;
}

function getSiteKey(hostname: string): string {
  const normalized = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (!normalized) {
    return '';
  }
  if (
    normalized === 'localhost' ||
    /^\d+\.\d+\.\d+\.\d+$/.test(normalized) ||
    normalized.includes(':')
  ) {
    return normalized;
  }
  const parts = normalized.split('.');
  if (parts.length <= 2) {
    return normalized;
  }
  const lastTwo = `${parts[parts.length - 2] ?? ''}.${parts[parts.length - 1] ?? ''}`;
  if (MULTI_PART_PUBLIC_SUFFIXES.has(lastTwo) && parts.length >= 3) {
    return `${parts[parts.length - 3] ?? ''}.${lastTwo}`;
  }
  return lastTwo;
}

export function isSameSiteUrl(mediaUrl: string, pageUrl?: string): boolean {
  if (!pageUrl) {
    return false;
  }
  try {
    const media = new URL(mediaUrl);
    const page = new URL(pageUrl);
    if (
      (media.protocol !== 'http:' && media.protocol !== 'https:') ||
      (page.protocol !== 'http:' && page.protocol !== 'https:')
    ) {
      return false;
    }
    const mediaKey = getSiteKey(media.hostname);
    const pageKey = getSiteKey(page.hostname);
    return mediaKey.length > 0 && mediaKey === pageKey;
  } catch {
    return false;
  }
}

export function hasBlockedHlsEncryption(manifestText: string): boolean {
  if (!manifestText) {
    return false;
  }
  if (/#EXT-X-SESSION-KEY\b/i.test(manifestText)) {
    return true;
  }
  const keyTagRe = /#EXT-X-KEY:([^\r\n]+)/gi;
  let match: RegExpExecArray | null = keyTagRe.exec(manifestText);
  while (match !== null) {
    const attrs = match[1] ?? '';
    const methodMatch = /\bMETHOD=([^,\s]+)/i.exec(attrs);
    const method = (methodMatch?.[1] ?? '').trim().toUpperCase();
    if (!method || method !== 'NONE') {
      return true;
    }
    match = keyTagRe.exec(manifestText);
  }
  return false;
}

function isTransientHttpStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

export function vodUrlRetryDelay(previousAttempts: number, error: unknown): number | null {
  if (previousAttempts > 1) {
    return null;
  }
  if (error instanceof VodDecodeError) {
    return null;
  }
  if (error instanceof Error) {
    if (error.name === 'AbortError' || error.name === 'InputDisposedError') {
      return null;
    }
    const statusMatch = /\bhttp\s*(4\d\d)\b/i.exec(error.message);
    if (statusMatch) {
      const status = Number(statusMatch[1]);
      if (!isTransientHttpStatus(status)) {
        return null;
      }
    }
  }
  return 0.4;
}

function extractRequestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') {
    return input;
  }
  if (input instanceof URL) {
    return input.href;
  }
  return input.url;
}

function isLikelyHlsManifest(
  url: string,
  contentType: string,
  sourceKind: 'direct-url' | 'hls',
  rootUrl: string,
): boolean {
  if (sourceKind === 'hls' && url === rootUrl) {
    return true;
  }
  const ct = contentType.toLowerCase();
  if (ct.includes('mpegurl') || ct.includes('m3u8')) {
    return true;
  }
  try {
    const parsed = new URL(url);
    if (/\.m3u8?$/i.test(parsed.pathname)) {
      return true;
    }
  } catch {
    if (/\.m3u8?(?:$|[?#])/i.test(url)) {
      return true;
    }
  }
  if (sourceKind === 'hls' && (ct.startsWith('text/plain') || ct.startsWith('text/html'))) {
    return true;
  }
  return false;
}

function combineAbortSignals(
  jobSignal: AbortSignal | null,
  innerSignal?: AbortSignal | null,
): AbortSignal | undefined {
  if (!jobSignal && !innerSignal) {
    return undefined;
  }
  if (!jobSignal) {
    return innerSignal ?? undefined;
  }
  if (!innerSignal) {
    return jobSignal;
  }
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
    return AbortSignal.any([jobSignal, innerSignal]);
  }
  const controller = new AbortController();
  const abortCombined = (): void => {
    controller.abort();
  };
  if (jobSignal.aborted || innerSignal.aborted) {
    controller.abort();
    return controller.signal;
  }
  jobSignal.addEventListener('abort', abortCombined, { once: true });
  innerSignal.addEventListener('abort', abortCombined, { once: true });
  return controller.signal;
}

function defineResponseMetadata(
  synthetic: Response,
  original: Response,
): Response {
  if (original.url) {
    Object.defineProperty(synthetic, 'url', { value: original.url, configurable: true });
  }
  if (original.redirected) {
    Object.defineProperty(synthetic, 'redirected', { value: true, configurable: true });
  }
  return synthetic;
}

function buildSanitizedManifestResponse(text: string, original: Response): Response {
  const headers = new Headers(original.headers);
  headers.delete('content-encoding');
  headers.delete('content-length');
  headers.delete('content-range');
  const synthetic = new Response(text, {
    status: 200,
    statusText: 'OK',
    headers,
  });
  return defineResponseMetadata(synthetic, original);
}

function startsWithExtM3u(chunk: Uint8Array): boolean {
  const sampleLen = Math.min(chunk.byteLength, 32);
  let i = 0;
  // Skip UTF-8 BOM if present
  if (sampleLen >= 3 && chunk[0] === 0xef && chunk[1] === 0xbb && chunk[2] === 0xbf) {
    i = 3;
  }
  while (
    i < sampleLen &&
    (chunk[i] === 0x20 || chunk[i] === 0x09 || chunk[i] === 0x0a || chunk[i] === 0x0d)
  ) {
    i += 1;
  }
  const magic = '#EXTM3U';
  if (i + magic.length > sampleLen) {
    return false;
  }
  for (let j = 0; j < magic.length; j += 1) {
    if (chunk[i + j] !== magic.charCodeAt(j)) {
      return false;
    }
  }
  return true;
}

async function readRemainingManifestText(
  firstChunk: Uint8Array,
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<string> {
  const chunks: Uint8Array[] = [firstChunk];
  let total = firstChunk.byteLength;
  if (total > MAX_MANIFEST_BYTES) {
    await reader.cancel().catch(() => {});
    throw new VodDecodeError('FETCH_BLOCKED', 'HLS manifest exceeded safety limit');
  }
  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (value) {
      total += value.byteLength;
      if (total > MAX_MANIFEST_BYTES) {
        await reader.cancel().catch(() => {});
        throw new VodDecodeError('FETCH_BLOCKED', 'HLS manifest exceeded safety limit');
      }
      chunks.push(value);
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function wrapPrefixedStreamResponse(
  res: Response,
  firstChunk: Uint8Array | null,
  reader: ReadableStreamDefaultReader<Uint8Array> | null,
  maxBytes: number | null,
): Response {
  let receivedBytes = firstChunk ? firstChunk.byteLength : 0;
  if (maxBytes !== null && receivedBytes > maxBytes) {
    void reader?.cancel().catch(() => {});
    throw new VodDecodeError(
      'FETCH_BLOCKED',
      `Response exceeded ${maxBytes} byte non-Range safety cap`,
    );
  }
  let pendingFirst = firstChunk;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (pendingFirst !== null) {
        const chunk = pendingFirst;
        pendingFirst = null;
        controller.enqueue(chunk);
        if (!reader) {
          controller.close();
        }
        return;
      }
      if (!reader) {
        controller.close();
        return;
      }
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      if (value) {
        receivedBytes += value.byteLength;
        if (maxBytes !== null && receivedBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          controller.error(
            new VodDecodeError(
              'FETCH_BLOCKED',
              `Response exceeded ${maxBytes} byte non-Range safety cap`,
            ),
          );
          return;
        }
        controller.enqueue(value);
      }
    },
    cancel() {
      return reader ? reader.cancel() : undefined;
    },
  });

  const synthetic = new Response(stream, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
  return defineResponseMetadata(synthetic, res);
}

export function createVodUrlFetchFn(options: VodUrlFetchOptions): typeof fetch {
  const baseFetch = options.baseFetch ?? ((input, init) => fetch(input, init));

  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const targetUrl = extractRequestUrl(input);
    const activeSignal = options.getActiveSignal();
    if (activeSignal?.aborted) {
      throw new VodDecodeError('CANCELLED', 'VOD decode job cancelled before fetch');
    }

    const signal = combineAbortSignals(activeSignal, init?.signal ?? null);
    const credentials: RequestCredentials = isSameSiteUrl(targetUrl, options.pageUrl)
      ? 'include'
      : 'omit';

    try {
      const res = await baseFetch(input, {
        ...init,
        credentials,
        signal,
      });

      // Mediabunny UrlSource treats HTTP 416 as EOF / size discovery; pass through untouched
      if (res.status === 416) {
        return res;
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        const transientStatus = isTransientHttpStatus(res.status);
        if (transientStatus) {
          throw new Error(`Media HTTP ${res.status}`);
        }
        throw new VodDecodeError('FETCH_BLOCKED', `Media HTTP ${res.status}`);
      }

      const contentType = res.headers.get('content-type') ?? '';
      const lenHeader = res.headers.get('content-length');
      const declaredBytes = lenHeader ? Number.parseInt(lenHeader, 10) : NaN;
      const manifestCandidate = isLikelyHlsManifest(
        targetUrl,
        contentType,
        options.sourceKind,
        options.rootUrl,
      );

      if (manifestCandidate) {
        if (Number.isFinite(declaredBytes) && declaredBytes > MAX_MANIFEST_BYTES) {
          await res.body?.cancel().catch(() => {});
          throw new VodDecodeError('FETCH_BLOCKED', 'HLS manifest exceeded safety limit');
        }
        const text = await res.text();
        if (text.length > MAX_MANIFEST_BYTES) {
          throw new VodDecodeError('FETCH_BLOCKED', 'HLS manifest exceeded safety limit');
        }
        if (hasBlockedHlsEncryption(text)) {
          throw new VodDecodeError(
            'DRM_BLOCKED',
            'Encrypted HLS playlist (#EXT-X-KEY / #EXT-X-SESSION-KEY) is blocked',
          );
        }
        return buildSanitizedManifestResponse(text, res);
      }

      const capBytes =
        res.status === 200
          ? options.sourceKind === 'hls'
            ? MAX_HLS_SEGMENT_BYTES
            : MAX_NON_RANGE_200_BYTES
          : null;

      if (capBytes !== null && Number.isFinite(declaredBytes) && declaredBytes > capBytes) {
        await res.body?.cancel().catch(() => {});
        throw new VodDecodeError(
          'FETCH_BLOCKED',
          `Non-Range 200 OK response (${declaredBytes} bytes) exceeded ${capBytes} byte cap`,
        );
      }

      if (!res.body) {
        return res;
      }

      // Sniff first chunk of EVERY 200/206 response to catch opaque/octet-stream #EXTM3U playlists
      const reader = res.body.getReader();
      const firstRead = await reader.read();
      if (firstRead.done || !firstRead.value) {
        return wrapPrefixedStreamResponse(res, null, null, capBytes);
      }

      if (startsWithExtM3u(firstRead.value)) {
        const text = await readRemainingManifestText(firstRead.value, reader);
        if (hasBlockedHlsEncryption(text)) {
          throw new VodDecodeError(
            'DRM_BLOCKED',
            'Encrypted HLS playlist (#EXT-X-KEY / #EXT-X-SESSION-KEY) is blocked',
          );
        }
        return buildSanitizedManifestResponse(text, res);
      }

      return wrapPrefixedStreamResponse(res, firstRead.value, reader, capBytes);
    } catch (err: unknown) {
      if (err instanceof VodDecodeError) {
        throw err;
      }
      if (activeSignal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
        throw new VodDecodeError('CANCELLED', 'VOD fetch cancelled');
      }
      throw err;
    }
  };
}

function wrapMediabunnySample(sample: AudioSample): VodAudioSampleLike {
  return {
    timestamp: sample.timestamp,
    duration: sample.duration,
    sampleRate: sample.sampleRate,
    numberOfChannels: sample.numberOfChannels,
    numberOfFrames: sample.numberOfFrames,
    copyTo(destination, copyOpts) {
      sample.copyTo(destination, copyOpts);
    },
    close() {
      sample.close();
    },
  };
}

async function pickLowestBandwidthAudioTrack(
  input: Input,
  preferLowestBitrate: boolean,
): Promise<InputAudioTrack | null> {
  if (!preferLowestBitrate) {
    return input.getPrimaryAudioTrack();
  }
  const tracks = await input.getAudioTracks();
  if (tracks.length <= 1) {
    return tracks[0] ?? null;
  }
  const scored = await Promise.all(
    tracks.map(async (track, index) => {
      const [hasVideo, disposition, bitrate, pairedVideos] = await Promise.all([
        track.hasPairableVideoTrack().catch(() => true),
        track.getDisposition().catch(() => ({ default: false })),
        track.getBitrate().catch(() => null),
        track.getPairableVideoTracks().catch(() => []),
      ]);
      let minPairedVideoBitrate = 0;
      if (pairedVideos.length > 0) {
        const vRates = await Promise.all(
          pairedVideos.map((v) => v.getBitrate().catch(() => null)),
        );
        const positiveRates = vRates.filter((r): r is number => typeof r === 'number' && r > 0);
        if (positiveRates.length > 0) {
          minPairedVideoBitrate = Math.min(...positiveRates);
        }
      }
      const totalBitrate =
        (typeof bitrate === 'number' && bitrate > 0 ? bitrate : Number.MAX_SAFE_INTEGER / 2) +
        minPairedVideoBitrate;
      return {
        track,
        index,
        audioOnly: !hasVideo,
        isDefault: Boolean(disposition.default),
        totalBitrate,
      };
    }),
  );
  scored.sort((a, b) => {
    if (a.audioOnly !== b.audioOnly) {
      return a.audioOnly ? -1 : 1;
    }
    if (a.isDefault !== b.isDefault) {
      return a.isDefault ? -1 : 1;
    }
    if (a.totalBitrate !== b.totalBitrate) {
      return a.totalBitrate - b.totalBitrate;
    }
    return a.index - b.index;
  });
  return scored[0]?.track ?? null;
}

function wrapMediabunnyInput(input: Input, preferLowestBitrate = false): VodInputLike {
  let cachedTrack: InputAudioTrack | null = null;
  let cachedTrackPromise: Promise<InputAudioTrack | null> | null = null;
  let trackResolved = false;
  return {
    get disposed() {
      return input.disposed;
    },
    set disposed(_val: boolean) {
      // Mediabunny Input tracks disposed internally via dispose()
    },
    async getPrimaryAudioTrack(): Promise<VodAudioTrackLike | null> {
      if (!cachedTrack && !trackResolved) {
        if (!cachedTrackPromise) {
          cachedTrackPromise = pickLowestBandwidthAudioTrack(input, preferLowestBitrate);
        }
        try {
          cachedTrack = await cachedTrackPromise;
          trackResolved = true;
        } finally {
          cachedTrackPromise = null;
        }
      }
      if (!cachedTrack) {
        return null;
      }
      const track = cachedTrack;
      return {
        isLive: () => track.isLive(),
        canDecode: () => track.canDecode(),
        getFirstTimestampOrNull: () => track.getFirstTimestampOrNull(),
      };
    },
    createAudioSampleIterator(startSec?: number, endSec?: number) {
      const track = cachedTrack;
      if (!track) {
        async function* empty(): AsyncGenerator<VodAudioSampleLike, void, unknown> {
          // No audio track
        }
        return empty();
      }
      const sink = new AudioSampleSink(track);
      const rawIter = sink.samples(startSec, endSec, { skipLiveWait: true });
      async function* wrapped(): AsyncGenerator<VodAudioSampleLike, void, unknown> {
        try {
          for await (const sample of rawIter) {
            yield wrapMediabunnySample(sample);
          }
        } finally {
          await rawIter.return?.().catch(() => {});
        }
      }
      return wrapped();
    },
    dispose() {
      input.dispose();
    },
  };
}

function classifyDecodeError(err: unknown, aborted: boolean): {
  readonly code: VodDecodeErrorCode;
  readonly message: string;
} {
  if (err instanceof VodDecodeError) {
    return { code: err.code, message: err.message };
  }
  const msg = err instanceof Error ? err.message : 'VOD decode failed';
  const name = err instanceof Error ? err.name : '';
  if (aborted || name === 'AbortError' || name === 'InputDisposedError') {
    return { code: 'CANCELLED', message: msg };
  }
  if (/drm|encrypt|cenc|sinf|pssh|protected|ext-x-key/i.test(msg)) {
    return { code: 'DRM_BLOCKED', message: msg };
  }
  const statusMatch = /\bhttp\s*(\d{3})\b/i.exec(msg);
  if (statusMatch) {
    const status = Number(statusMatch[1]);
    if (isTransientHttpStatus(status)) {
      return { code: 'TRANSCRIBE_FAILED', message: msg };
    }
    if (status >= 400) {
      return { code: 'FETCH_BLOCKED', message: msg };
    }
  }
  if (/timeout|timed out/i.test(msg)) {
    return { code: 'TRANSCRIBE_FAILED', message: msg };
  }
  if (/http\s*[45]\d\d|fetch|network|cors|range|failed to load/i.test(msg)) {
    return { code: 'FETCH_BLOCKED', message: msg };
  }
  return { code: 'CODEC_UNSUPPORTED', message: msg };
}

interface CachedUrlInputEntry {
  readonly key: string;
  readonly input: VodInputLike;
  readonly abortController: AbortController;
}

interface CachedMsePcmEntry {
  readonly key: string;
  readonly pcm16k: Int16Array;
  readonly firstSampleTs: number;
  readonly baseTrackTs: number;
  readonly alignedToTimeline: boolean;
  readonly truncated: boolean;
}

function extractPageOrigin(pageUrl?: string): string {
  if (!pageUrl) {
    return '';
  }
  try {
    return new URL(pageUrl).origin;
  } catch {
    return '';
  }
}

function buildUrlCacheKey(
  source: Extract<VodSourceDescriptor, { readonly kind: 'direct-url' | 'hls' }>,
): string {
  return `${source.kind}|${extractPageOrigin(source.pageUrl)}|${source.url}`;
}

export function createVodDecodeEngine(deps: VodDecodeEngineDeps = {}): VodDecodeEngine {
  const activeJobs = new Map<
    string,
    { readonly controller: AbortController; readonly cacheKey: string | null }
  >();
  const urlCache = new Map<string, CachedUrlInputEntry>();
  const msePcmCache = createByteBoundedLru<CachedMsePcmEntry>({
    maxEntries: MAX_MSE_PCM_CACHE_ENTRIES,
    maxBytes: MAX_MSE_PCM_CACHE_BYTES,
  });

  const defaultCreateUrlInput = (
    url: string,
    fetchFn: typeof fetch,
    getRetryDelay: (previousAttempts: number, error: unknown) => number | null,
    sourceKind: 'direct-url' | 'hls' = 'direct-url',
  ): VodInputLike => {
    const source = new UrlSource(url, {
      fetchFn,
      getRetryDelay,
      maxCacheSize: URL_SOURCE_MAX_CACHE_BYTES,
      parallelism: 4,
      handleUnhandledError: () => {},
    });
    const formats = sourceKind === 'hls' ? HLS_VOD_FORMATS : DIRECT_VOD_FORMATS;
    const input = new Input({ formats, source });
    return wrapMediabunnyInput(input, sourceKind === 'hls');
  };

  const defaultCreateBufferInput = (bytes: Uint8Array): VodInputLike => {
    const source = new BufferSource(bytes);
    const input = new Input({ formats: DIRECT_VOD_FORMATS, source });
    return wrapMediabunnyInput(input, false);
  };

  const createUrlInput = deps.createUrlInput;
  const createBufferInput = deps.createBufferInput ?? defaultCreateBufferInput;

  function isCacheKeyInUse(cacheKey: string, ignoreJobId?: string): boolean {
    for (const [jobId, job] of activeJobs.entries()) {
      if (jobId !== ignoreJobId && job.cacheKey === cacheKey) {
        return true;
      }
    }
    return false;
  }

  function evictCacheKey(cacheKey: string): void {
    const entry = urlCache.get(cacheKey);
    if (!entry) {
      return;
    }
    urlCache.delete(cacheKey);
    try {
      entry.abortController.abort();
    } catch {
      // Ignore abort errors
    }
    try {
      entry.input.dispose();
    } catch {
      // Ignore dispose errors
    }
  }

  function evictIdleCacheEntriesToCap(): void {
    if (urlCache.size < MAX_CACHED_URL_INPUTS) {
      return;
    }
    for (const key of Array.from(urlCache.keys())) {
      if (urlCache.size < MAX_CACHED_URL_INPUTS) {
        break;
      }
      if (!isCacheKeyInUse(key)) {
        evictCacheKey(key);
      }
    }
  }

  function getOrCreateUrlEntry(
    source: Extract<VodSourceDescriptor, { readonly kind: 'direct-url' | 'hls' }>,
  ): CachedUrlInputEntry {
    const key = buildUrlCacheKey(source);
    const existing = urlCache.get(key);
    if (existing && !existing.input.disposed) {
      urlCache.delete(key);
      urlCache.set(key, existing);
      return existing;
    }
    if (existing) {
      urlCache.delete(key);
    }
    evictIdleCacheEntriesToCap();

    const abortController = new AbortController();
    const fetchFn = createVodUrlFetchFn({
      sourceKind: source.kind,
      rootUrl: source.url,
      pageUrl: source.pageUrl,
      getActiveSignal: () => abortController.signal,
      baseFetch: deps.fetchImpl,
    });
    const createdInput = createUrlInput
      ? createUrlInput(source.url, fetchFn, vodUrlRetryDelay)
      : defaultCreateUrlInput(source.url, fetchFn, vodUrlRetryDelay, source.kind);
    const initializedEntry: CachedUrlInputEntry = {
      key,
      input: createdInput,
      abortController,
    };
    urlCache.set(key, initializedEntry);
    return initializedEntry;
  }

  function hasCachedSliceCoverage(entry: CachedMsePcmEntry, sliceOffsetSec: number): boolean {
    if (!entry.truncated) {
      return true;
    }
    const iterStartTs = entry.baseTrackTs + sliceOffsetSec;
    const rawStartSample = Math.round(
      (iterStartTs - entry.firstSampleTs) * VOD_TARGET_SAMPLE_RATE,
    );
    return rawStartSample < entry.pcm16k.length;
  }

  function buildMseSliceFromCached(
    entry: CachedMsePcmEntry,
    sliceOffsetSec: number,
    startSec: number,
    jobId: string,
  ): Extract<VodDecodeWorkerResult, { readonly ok: true }> {
    const maxSliceSamples = MAX_VOD_SLICE_SEC * VOD_TARGET_SAMPLE_RATE;
    const iterStartTs = entry.baseTrackTs + sliceOffsetSec;
    const rawStartSample = Math.round(
      (iterStartTs - entry.firstSampleTs) * VOD_TARGET_SAMPLE_RATE,
    );
    const startSample = Math.max(0, rawStartSample);
    if (startSample >= entry.pcm16k.length) {
      const emptyStart = roundSec(startSec + sliceOffsetSec);
      return {
        ok: true,
        jobId,
        pcm16k: new Int16Array(0),
        sampleRate: VOD_TARGET_SAMPLE_RATE,
        effectiveStartSec: emptyStart,
        effectiveEndSec: emptyStart,
      };
    }

    const endSample = Math.min(entry.pcm16k.length, startSample + maxSliceSamples);
    const slice = entry.pcm16k.slice(startSample, endSample);
    const sliceDurSec = slice.length / VOD_TARGET_SAMPLE_RATE;
    const effectiveStartTs = entry.firstSampleTs + startSample / VOD_TARGET_SAMPLE_RATE;
    const effectiveStartSec = entry.alignedToTimeline
      ? roundSec(effectiveStartTs)
      : roundSec(startSec + Math.max(0, effectiveStartTs - entry.baseTrackTs));
    const effectiveEndSec = roundSec(effectiveStartSec + sliceDurSec);
    let nextSliceOffsetSec: number | undefined;
    if (endSample < entry.pcm16k.length) {
      const nextSampleTs = entry.firstSampleTs + endSample / VOD_TARGET_SAMPLE_RATE;
      nextSliceOffsetSec = roundSec(
        Math.max(sliceOffsetSec + sliceDurSec, nextSampleTs - entry.baseTrackTs),
      );
    } else if (entry.truncated) {
      nextSliceOffsetSec = roundSec(sliceOffsetSec + sliceDurSec);
    }
    return {
      ok: true,
      jobId,
      pcm16k: slice,
      sampleRate: VOD_TARGET_SAMPLE_RATE,
      effectiveStartSec,
      effectiveEndSec,
      ...(nextSliceOffsetSec !== undefined ? { nextSliceOffsetSec } : {}),
    };
  }

  async function extractResampledSamples(options: {
    readonly input: VodInputLike;
    readonly signal: AbortSignal;
    readonly startSec: number;
    readonly endSec?: number;
    readonly maxSliceDurationSec: number;
  }): Promise<{
    readonly pcm16k: Int16Array;
    readonly firstSampleTs: number | null;
    readonly lastSampleEndTs: number | null;
    readonly nextSampleTs: number | null;
  }> {
    const iterator = options.input.createAudioSampleIterator(options.startSec, options.endSec);
    const pcmChunks: Int16Array[] = [];
    let firstSampleTs: number | null = null;
    let lastSampleEndTs: number | null = null;
    let nextSampleTs: number | null = null;
    let decodedSamplesCount = 0;
    const maxSamples = Math.ceil(options.maxSliceDurationSec * VOD_TARGET_SAMPLE_RATE);

    try {
      for await (const sample of iterator) {
        try {
          if (options.signal.aborted) {
            throw new VodDecodeError('CANCELLED', 'VOD decode cancelled during sample iteration');
          }
          if (firstSampleTs !== null && decodedSamplesCount >= maxSamples) {
            nextSampleTs = sample.timestamp;
            break;
          }
          const numChannels = Math.max(0, Math.floor(sample.numberOfChannels));
          const frameCount = Math.max(0, Math.floor(sample.numberOfFrames));
          const sampleRate = sample.sampleRate;
          if (numChannels === 0 || frameCount === 0 || !Number.isFinite(sampleRate) || sampleRate <= 0) {
            continue;
          }

          const planes: Float32Array[] = [];
          for (let ch = 0; ch < numChannels; ch += 1) {
            const plane = new Float32Array(frameCount);
            sample.copyTo(plane, { planeIndex: ch, format: 'f32-planar' });
            planes.push(plane);
          }

          const mono = downmixChannelsToMono(planes, frameCount);
          const resampled = resampleMonoFloatToInt16(mono, sampleRate, VOD_TARGET_SAMPLE_RATE);
          if (resampled.length === 0) {
            continue;
          }

          if (firstSampleTs === null && Number.isFinite(sample.timestamp)) {
            firstSampleTs = sample.timestamp;
          }
          const remaining = maxSamples - decodedSamplesCount;
          if (resampled.length > remaining && remaining > 0) {
            pcmChunks.push(resampled.subarray(0, remaining));
            decodedSamplesCount += remaining;
            const keptDurSec = remaining / VOD_TARGET_SAMPLE_RATE;
            lastSampleEndTs = sample.timestamp + keptDurSec;
            nextSampleTs = lastSampleEndTs;
            break;
          }

          pcmChunks.push(resampled);
          decodedSamplesCount += resampled.length;
          if (Number.isFinite(sample.timestamp) && Number.isFinite(sample.duration)) {
            lastSampleEndTs = sample.timestamp + Math.max(0, sample.duration);
          }
        } finally {
          sample.close();
        }
      }
    } finally {
      await iterator.return?.().catch(() => {});
    }

    return {
      pcm16k: concatInt16Chunks(pcmChunks),
      firstSampleTs,
      lastSampleEndTs,
      nextSampleTs,
    };
  }

  return {
    async decodeWindow(req): Promise<VodDecodeWorkerResult> {
      const controller = new AbortController();
      const cacheKey =
        req.source.kind === 'mse-segment' ? null : buildUrlCacheKey(req.source);
      activeJobs.set(req.jobId, { controller, cacheKey });

      let singleUseInput: VodInputLike | null = null;

      try {
        if (req.source.kind === 'mse-segment') {
          const mse = req.source;
          const sliceOffsetSec = Math.max(0, mse.sliceOffsetSec ?? 0);
          const mseCacheKey =
            typeof mse.segmentKey === 'string' && mse.segmentKey.trim().length > 0
              ? mse.segmentKey
              : null;
          let sliceOnlyFromCachedTail = false;
          if (mseCacheKey !== null) {
            const cached = msePcmCache.get(mseCacheKey);
            if (cached) {
              if (hasCachedSliceCoverage(cached, sliceOffsetSec)) {
                return buildMseSliceFromCached(cached, sliceOffsetSec, mse.startSec, req.jobId);
              }
              sliceOnlyFromCachedTail = true;
            }
          }

          const initBytes =
            mse.initBase64.trim().length === 0
              ? new Uint8Array(0)
              : decodeBase64ToUint8Array(mse.initBase64, MAX_MSE_INIT_BYTES);
          if (initBytes === null) {
            throw new VodDecodeError('CODEC_UNSUPPORTED', 'Invalid MSE init segment payload');
          }
          const segBytes = decodeBase64ToUint8Array(mse.segmentBase64, MAX_MSE_SEGMENT_BYTES);
          if (segBytes === null || segBytes.byteLength === 0) {
            throw new VodDecodeError('CODEC_UNSUPPORTED', 'Invalid MSE media segment payload');
          }

          const combined = new Uint8Array(initBytes.byteLength + segBytes.byteLength);
          if (initBytes.byteLength > 0) {
            combined.set(initBytes, 0);
          }
          combined.set(segBytes, initBytes.byteLength);

          singleUseInput = createBufferInput(combined);
          const audioTrack = await singleUseInput.getPrimaryAudioTrack();
          if (!audioTrack) {
            throw new VodDecodeError('CODEC_UNSUPPORTED', 'MSE segment has no audio track');
          }
          if (!(await audioTrack.canDecode())) {
            throw new VodDecodeError('CODEC_UNSUPPORTED', 'MSE audio codec unsupported');
          }

          const baseTrackTs = (await audioTrack.getFirstTimestampOrNull()) ?? 0;
          const shouldCacheFull = mseCacheKey !== null && !sliceOnlyFromCachedTail;
          const iterStartSec = shouldCacheFull ? baseTrackTs : baseTrackTs + sliceOffsetSec;
          const extracted = await extractResampledSamples({
            input: singleUseInput,
            signal: controller.signal,
            startSec: iterStartSec,
            endSec: undefined,
            maxSliceDurationSec: shouldCacheFull ? MAX_MSE_FULL_DECODE_SEC : MAX_VOD_SLICE_SEC,
          });

          if (shouldCacheFull && mseCacheKey !== null) {
            const firstSampleTs =
              extracted.firstSampleTs !== null ? extracted.firstSampleTs : baseTrackTs;
            const singleSliceSamples = MAX_VOD_SLICE_SEC * VOD_TARGET_SAMPLE_RATE;
            if (extracted.pcm16k.length > singleSliceSamples) {
              const fullEntry: CachedMsePcmEntry = {
                key: mseCacheKey,
                pcm16k: extracted.pcm16k,
                firstSampleTs,
                baseTrackTs,
                alignedToTimeline:
                  Math.abs(baseTrackTs - mse.startSec) <= MSE_TIMESTAMP_REFINE_TOLERANCE_SEC,
                truncated: extracted.nextSampleTs !== null,
              };
              msePcmCache.set(mseCacheKey, fullEntry, fullEntry.pcm16k.byteLength);
              return buildMseSliceFromCached(fullEntry, sliceOffsetSec, mse.startSec, req.jobId);
            }
          }

          const decodedDurSec = extracted.pcm16k.length / VOD_TARGET_SAMPLE_RATE;
          const alignedToTimeline =
            Math.abs(baseTrackTs - mse.startSec) <= MSE_TIMESTAMP_REFINE_TOLERANCE_SEC;
          const effectiveStartSec =
            extracted.firstSampleTs !== null
              ? alignedToTimeline
                ? roundSec(extracted.firstSampleTs)
                : roundSec(mse.startSec + Math.max(0, extracted.firstSampleTs - baseTrackTs))
              : roundSec(mse.startSec + sliceOffsetSec);
          const effectiveEndSec = roundSec(effectiveStartSec + decodedDurSec);
          const nextSliceOffsetSec =
            extracted.nextSampleTs !== null
              ? roundSec(Math.max(sliceOffsetSec + decodedDurSec, extracted.nextSampleTs - baseTrackTs))
              : undefined;

          return {
            ok: true,
            jobId: req.jobId,
            pcm16k: extracted.pcm16k,
            sampleRate: VOD_TARGET_SAMPLE_RATE,
            effectiveStartSec,
            effectiveEndSec,
            ...(nextSliceOffsetSec !== undefined ? { nextSliceOffsetSec } : {}),
          };
        }

        // Direct-URL or HLS via cached UrlSource Input
        const startSec = Math.max(0, req.windowStartSec);
        const endSec = Math.min(
          Math.max(startSec + 0.5, req.windowEndSec),
          startSec + MAX_VOD_SLICE_SEC,
        );
        const entry = getOrCreateUrlEntry(req.source);
        const audioTrack = await entry.input.getPrimaryAudioTrack();
        if (controller.signal.aborted) {
          throw new VodDecodeError('CANCELLED', 'VOD decode cancelled');
        }
        if (!audioTrack) {
          throw new VodDecodeError('CODEC_UNSUPPORTED', 'Media has no audio track');
        }
        if (await audioTrack.isLive()) {
          throw new VodDecodeError('LIVE_STREAM', 'Live audio stream is not eligible for VOD lookahead');
        }
        if (!(await audioTrack.canDecode())) {
          throw new VodDecodeError('CODEC_UNSUPPORTED', 'Audio codec unsupported by WebCodecs');
        }

        const extracted = await extractResampledSamples({
          input: entry.input,
          signal: controller.signal,
          startSec,
          endSec,
          maxSliceDurationSec: MAX_VOD_SLICE_SEC,
        });

        const decodedDurSec = extracted.pcm16k.length / VOD_TARGET_SAMPLE_RATE;
        const effectiveStartSec =
          extracted.firstSampleTs !== null ? roundSec(extracted.firstSampleTs) : roundSec(startSec);
        const effectiveEndSec =
          extracted.lastSampleEndTs !== null
            ? roundSec(extracted.lastSampleEndTs)
            : roundSec(effectiveStartSec + decodedDurSec);

        return {
          ok: true,
          jobId: req.jobId,
          pcm16k: extracted.pcm16k,
          sampleRate: VOD_TARGET_SAMPLE_RATE,
          effectiveStartSec,
          effectiveEndSec,
        };
      } catch (err: unknown) {
        const classified = classifyDecodeError(err, controller.signal.aborted);
        if (
          cacheKey &&
          classified.code !== 'CANCELLED' &&
          !isCacheKeyInUse(cacheKey, req.jobId)
        ) {
          evictCacheKey(cacheKey);
        }
        return {
          ok: false,
          jobId: req.jobId,
          errorCode: classified.code,
          error: classified.message,
        };
      } finally {
        activeJobs.delete(req.jobId);
        if (singleUseInput) {
          try {
            singleUseInput.dispose();
          } catch {
            // Ignore dispose errors
          }
        }
        if (urlCache.size > MAX_CACHED_URL_INPUTS) {
          for (const key of Array.from(urlCache.keys())) {
            if (urlCache.size <= MAX_CACHED_URL_INPUTS) {
              break;
            }
            if (!isCacheKeyInUse(key)) {
              evictCacheKey(key);
            }
          }
        }
      }
    },

    cancelJob(jobId: string): void {
      const job = activeJobs.get(jobId);
      if (!job) {
        return;
      }
      job.controller.abort();
      if (job.cacheKey && !isCacheKeyInUse(job.cacheKey, jobId)) {
        evictCacheKey(job.cacheKey);
      }
    },

    resetCache(): void {
      for (const job of activeJobs.values()) {
        job.controller.abort();
      }
      activeJobs.clear();
      for (const key of Array.from(urlCache.keys())) {
        evictCacheKey(key);
      }
      msePcmCache.clear();
    },
  };
}
