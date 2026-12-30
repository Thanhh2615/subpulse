# Engines, Models & Latency Tuning Guide

SubPulse supports six live audio processing engines and three text translation backends so you can optimize for minimal latency, zero marginal cost, custom self-hosted LLMs, or fully offline GPU execution.

---

## Audio Engines Comparison

| Engine ID | Mode | Expected Latency | Requires Whisper? | Text Translation Step | Best Use Case |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `gemini-live` | Bidirectional WebSocket 1-Hop (adaptive thinking config fallback, `maxOutputTokens: 256`) | ~300–550 ms | No | Direct audio-to-target speech-to-text in 1 hop | Fastest end-to-end movie & livestream translation without subtitle tracks |
| `deepgram-live` | Streaming WebSocket ASR (`nova-3`, `no_delay=true`, `utterance_end_ms`) | ~300–600 ms | No | Paired with streaming SSE Text Translator + session cache | Rapid conversational English/multilingual streams with non-freezing LocalAgreement-2 + speculative prefix + SSE streaming translation |
| `gemini-audio-vad` | Pipelined Micro-VAD (concurrency 2) -> Gemini Flash SSE (`streamGenerateContent`) | ~450–900 ms | No | Multimodal Gemini Flash audio SSE streaming in 1 hop (adaptive thinking config fallback) | Fallback when an API key lacks Gemini Live BidiGenerateContent access |
| `groq-whisper` | Pipelined Micro-VAD (concurrency 2) WAV -> Groq REST | ~550–1000 ms | Cloud Whisper (`whisper-large-v3-turbo`) | Paired with SSE Text Translator + session cache | High accuracy on noisy movies, anime, or mixed accents |
| `openai-whisper` | Pipelined Micro-VAD (concurrency 2) WAV -> OpenAI REST (`stream=true` SSE on `gpt-4o-mini-transcribe` / `gpt-4o-transcribe`) | ~600–1100 ms | Cloud Whisper (`whisper-1` / `gpt-4o-mini-transcribe` / `gpt-4o-transcribe`) | Paired with SSE Text Translator + session cache | Maximum transcription fidelity across 50+ languages |
| `local-companion` | Loopback WebSocket -> `faster-whisper` (`without_timestamps=True`, `temperature=0.0`, 650ms live `interim` snapshots) | ~350–750 ms | Local Python + CUDA/CPU | Paired with streaming SSE Text Translator + session cache | Privacy-first offline transcription with zero cloud audio upload |

---

## Text Translation Backends (Soft Subtitles + Transcript Translation)

| Backend ID | Endpoint | Context & Glossary Support | Rate-Limit & Cache Handling |
| :--- | :--- | :--- | :--- |
| `google-free` | Public translate endpoint | Plain line batching | Per-cue LRU cache (`TranslationCache`) |
| `gemini-flash` | Gemini `generateContent` + `streamGenerateContent` SSE (`gemini-3.5-flash-lite` / `gemini-2.5-flash` / `gemini-flash-lite-latest`) | Full `System Prompt`, 6 presets, 40-entry glossary, rolling `0–8` bilingual pairs | Structured index recovery for batch + live token-by-token SSE streaming + adaptive Gemini thinking fallback + `Retry-After` propagation |
| `openai-compatible` | Custom Base URL (`Groq`, `OpenAI`, `Ollama`, `vLLM`, local gateways) | Full `System Prompt`, presets, glossary, rolling dialogue memory | Live `stream: true` SSE token streaming + automatic fallback when reasoning/thinking flags are unsupported + `429` backoff |

---

## Key Latency & Stability Mechanisms

### 1. Bounded Speech-Turn Flushing (`gemini-live.ts`)
Continuous dialogue without clear pauses can cause upstream WebSocket VAD servers to buffer audio for tens of seconds before emitting text. SubPulse tracks frame RMS energy in parallel:
- Starts the WebSocket with `START_SENSITIVITY_LOW` to avoid noise-triggered fragmentation.
- Sends `audioStreamEnd: true` when a sustained quiet valley occurs after speech, when silence exceeds the configured VAD pause threshold, or when a continuous speech segment reaches `vadMaxSegmentMs * 1.15`.
- Cancels stale pending turns safely with an exponential safety cap when upstream turn completion lags.

### 2. Micro-VAD & Energy-Valley Splitting (`micro-vad.ts`)
- **Pre-roll buffer (`120 ms`):** Captures the onset consonant before RMS crosses the speech threshold.
- **Pause flush (`vadPauseMs`, default `320 ms`, range `180–1200 ms`):** Flushes a phrase quickly once the speaker pauses.
- **Max segment split (`vadMaxSegmentMs`, default `2400 ms`, range `1200–4500 ms`):** Looks for a low-energy dip (valley) rather than mid-word slicing, carrying a `200 ms` overlap to preserve continuous meaning.

### 3. Lookahead Soft-Subtitle Scheduler (`lookahead-scheduler.ts`)
- When `.vtt`, `.srt`, `.ttml`, `json3`, or `<track>` subtitles exist on a page, SubPulse translates cues **30 seconds ahead** (`lookaheadSeconds`, configurable `10–60s`) before they play, giving `0 ms` perceived display latency during playback.
- Seeking/scrubbing the timeline immediately triggers `AbortController` to cancel obsolete in-flight requests and re-center around the new playback timestamp.

### 4. Backpressure Queue (`backpressure-queue.ts`)
If network throughput drops temporarily, queued outgoing audio segments are bounded by `backpressureMax` (default `2`, range `1–4`). Oldest stale chunks are evicted first so subtitles always catch up to the scene on screen instead of lagging minutes behind.

### 5. Silent Monitor Mode
Enable **Tắt tiếng loa khi dịch (Silent Monitor)** in Options -> **Tối ưu tốc độ** or directly from the extension Popup to mute the captured tab's `GainNode` to `0` locally while continuing live PCM streaming to your translation engine.

### 6. VOD Audio Lookahead v2 (`mediabunny` + WebCodecs Offscreen Worker)
Enable **Đón đầu âm thanh VOD ~0ms (Thử nghiệm Beta)** (`experimentalVodLookahead`) to pre-transcribe and pre-translate upcoming audio windows on finite, non-DRM VOD videos that lack subtitle tracks:
- **Zero-copy HTTP Range & HLS `.m3u8`:** Runs `mediabunny` (`UrlSource` + `HlsDemuxer` + `BufferSource`) and WebCodecs `AudioDecoder` inside an ESM Web Worker (`vod-decode-worker.js`) hosted by the MV3 Offscreen Document (`USER_MEDIA` + `WORKERS`), removing the old `48 MB` direct-file ceiling and supporting large MP4/WebM/MKV files as well as non-encrypted VOD HLS playlists and MSE audio segments.
- **Adaptive windows (`5s → 15s`), 2-slot parallel pipeline & gap backfill:** Fetches an initial `5s` window after cold start, seek, or catch-up while behind playback, then scales to `15s` slices with up to 2 concurrent decode/transcribe windows per tab (`MAX_CONCURRENT_WINDOWS = 2`) that refill slots immediately on completion and backfill gaps up to `12s` behind playback; HLS cold-start probes overlap two windows on the same URL while gating competing unverified manifests (mixed probe failure/success clears the failed-URL entry on success and never blacklists a verified URL), and the lookahead horizon scales with `playbackRate` (up to `3x`, capped at `120s`). Jobs are keyed by `tabId + frameId + jobId` with duplicate active-job rejection, and per-tab cancel cleanup chains, a global cancel barrier and serialized DNR header rule mutations prevent seek/window/cancel races and sibling cancellation.
- **Decode/STT throughput & transient recovery:** `UrlSource` uses a `16 MB` cache with `parallelism: 4` and concurrent-safe shared abort handling; MSE slices reuse a full-segment PCM cache keyed by page-origin + payload hash and scoped per tab (`segmentKey`, LRU `2 × 8 MB` in both worker and offline fallback, full decode capped at `60s` with slice-only continuation for offsets beyond the cached prefix, single-slice `≤ 15s` segments not cached, and the fallback cache checked before posting a worker decode); Deepgram omits redundant `punctuate=true` (`smart_format=true` already punctuates) and uses `utt_split=0.55`; worker timeouts return `DECODE_TIMEOUT` (not permanent `FETCH_BLOCKED`), worker crashes and non-clone `postMessage` failures map to transient `TRANSCRIBE_FAILED` rather than false `CODEC_UNSUPPORTED` DRM blocks (per-job `DataCloneError` is isolated without terminating the shared worker), HTTP `408/425/429/5xx` are classified as transient with capped exponential backoff (`4s → 30s`) honoring `Retry-After` (`429/503`) up to `60s` across sibling success and seek, while permanent STT `4xx` errors (`4xx` except `408/425/429`) stop retries until a settings update so invalid keys do not loop forever.
- **Key-based `mergeCues`, context-aware scheduling & frame-accurate sync:** Preserves in-flight translations when out-of-order cue merges keep existing cue keys (`${startSec}|${text}`), deduplicates identical `startSec+text` cues within a batch, keeps context-aware pipelining (`2` concurrent batches only when `contextWindowSize === 0`, otherwise `1` to preserve bilingual `contextPairs`; active VOD lookahead cues temporarily override concurrency to `2` and restore automatic concurrency when VOD cues clear or native/soft subtitles take over), returns batch responses without waiting on IndexedDB persistence (L1 cache remains synchronous), and uses `requestVideoFrameCallback` (`mediaTime`) for frame-accurate cue switching while retaining `timeupdate` fallback with an allocation-free covered-horizon fast path and cached cue keys.
- **Strict fail-closed & privacy hygiene:** Immediately stops with `DRM_BLOCKED` on EME `mediaKeys`, `encrypted`, MP4 `pssh`/`enca`/`schm`, WebM `ContentEncodings`, or HLS `#EXT-X-KEY` (`METHOD != NONE`) / `#EXT-X-SESSION-KEY`; rejects live streams via `audioTrack.isLive()`; scopes temporary `declarativeNetRequest` origin-only `Referer` session rules strictly to extension-initiated Offscreen requests (`tabIds: [-1]`, `initiatorDomains: [runtimeId]`, per-CDN `requestDomains`, excluding all STT/LLM/local hosts).

### 7. Adaptive Gemini Thinking Fallback (`gemini-thinking.ts`)
`gemini-3.5-flash-lite` is seeded at `thinkingConfig: { thinkingBudget: 1 }` (verified live to return HTTP 200 with 0 thought tokens) so cold starts skip the HTTP 400 `thinkingBudget: 0` probe. Other Gemini 2.5/3 models and the `gemini-flash-latest` / `gemini-flash-lite-latest` aliases start with `thinkingConfig: { thinkingBudget: 0 }` and downgrade on rejection through a shared five-state chain: `budget-0 -> budget-1 -> level-minimal -> level-low -> omit-config` (the cache records `omit-config` and subsequent requests send no `thinkingConfig`). Successful capability state is cached per model in a 32-entry LRU shared by text translation, Gemini Flash Audio VAD, and Gemini Live; clearing the cache restores model seeds. Explicit rejections advance and persist immediately; ambiguous HTTP `400` payloads and Live `1007` close reasons probe at most one next step and commit the cache only after the retry succeeds, so unrelated invalid requests never poison the model cache.
