# Changelog

All notable changes to **SubPulse** are documented in this file.

## [1.3.1] - 2026-12-31

### Fixed
- **OpenAI-Compatible Reasoning Suppression Fallback (`text-translator.ts`):** Extracted shared `postWithReasoningEffortFallback` across batch and streaming OpenAI-compatible requests to send `reasoning_effort: "none"` by default for unknown reasoning models (such as `hy4-flash-free`), automatically caching and retrying once without the field on HTTP `400` instead of relying on a narrow model-name regex.
- **Seek Race & Post-Seek Translation Stall (`vod-audio-lookahead.ts`, `controller.ts`, `service-worker.ts`, `vod-offscreen-runner.ts`, `offscreen.ts`, `content.ts`, `types.ts`):**
  - Added epoch-scoped VOD cancellation (`epoch` / `beforeEpoch` / `VodCancelScope`) and `minValidEpochByFrame` tracking so delayed pre-seek `VOD_CANCEL_TAB` messages never cancel newly scheduled post-seek windows while stale pre-seek requests are still rejected; cleared `minValidEpochByFrame` on frame removal and sent unscoped `cancelVodTab()` on `dispose()` so reloaded iframes starting at epoch `0` are not poisoned.
  - Added bounded `1000ms` retry when `CANCELLED` lands on a paused video with no in-flight jobs, and allowed 1 retry on transient `FETCH_BLOCKED` for a verified HLS manifest URL.
  - Wired real mid-flight `AbortSignal` cancellation for `TRANSLATE_BATCH` via `TRANSLATE_CANCEL` keyed by `(tabId, frameId, requestId)` so pre-seek LLM requests abort cleanly without cross-frame collisions.
  - Unified URL timestamp stripping into `normalizeVideoNavigationKey` (`shared/navigation-key.ts`) across `controller.ts`, `media-observer.ts`, and `page-hook.ts` so pure `?t=` seeks on non-YouTube URLs no longer wipe cues or manifests.

### Changed
- **Dialogue Context Quality Without Extra HTTP Calls (`prompt-builder.ts`, `translation-cache.ts`, `controller.ts`, `live-translator.ts`, `lookahead-scheduler.ts`, `vod-transcriber.ts`, `options.html`):**
  - Added a static KV-cache-safe dialogue continuity instruction in batch and live text `systemPrompt` builders (preserving `custom` preset neutrality) and clarified `customSystemPrompt` helper text in Options.
  - Bumped persistent translation cache schema from `v2` to `v3` with normalized single-line `prevContextSig` (empty when `contextWindowSize === 0`) and scoped `live-translator` `sessionCache` by the preceding context snapshot.
  - Added `buildMissedBatchContext` in `controller.ts` so leading and interior cache hits are forwarded as bilingual reference pairs during partial-hit LLM calls (still 1 request).
  - Made `LookaheadScheduler` concurrency buffer-aware (`URGENT_BUFFER_SEC = 4`): when dialogue context is enabled and an in-flight batch covers playback with lead buffer, the next batch waits to receive translated Vietnamese context instead of running blind in parallel.
  - Raised VOD Deepgram `utt_split` / `WORD_PAUSE_SPLIT_SEC` from `0.55` to `0.75` seconds to reduce mid-sentence splits on brief pauses.
  - Expanded Vitest suite to 47 test files (467 tests).

## [1.3.0] - 2026-12-30

### Added
- **Adaptive Gemini Thinking Fallback (`gemini-thinking.ts`, `lru-cache.ts`):** Shared five-state fallback chain (`budget-0 -> budget-1 -> level-minimal -> level-low -> omit-config`) cached per model in a 32-entry LRU across text translation, Gemini Flash Audio VAD, and Gemini Live. Seeds `gemini-3.5-flash-lite` at `thinkingBudget: 1` to skip the cold-start HTTP 400 probe while preserving explicit/ambiguous rejection handling and transient `502/503/504` retries.
- **VOD Audio Lookahead v2 Throughput Tuning (`vod-audio-lookahead.ts`, `vod-offscreen-runner.ts`, `vod-decode-engine.ts`, `vod-pcm-cache.ts`):**
  - Adaptive `5s -> 15s` lookahead windows with a 2-slot parallel decode/transcribe pipeline, immediate slot refill, and gap backfill up to `12s` behind playback; lookahead horizon scales with `playbackRate` (up to `3x`, capped at `120s`).
  - Overlapped HLS cold-start URL probes with manifest verification gating, `16 MB` `UrlSource` cache with `parallelism: 4`, and per-tab byte-bounded MSE full-segment PCM cache (`segmentKey`, LRU `2 x 8 MB`, `60s` full decode cap) with fallback-cache reuse.
  - Deepgram transcription tuning (`smart_format`, `utt_split=0.55`), `DECODE_TIMEOUT` vs transient `TRANSCRIBE_FAILED` classification, capped exponential backoff honoring `Retry-After` (`429/503`) up to `60s`, and permanent STT `4xx` stop until settings change.
  - Frame-accurate cue switching via `requestVideoFrameCallback` (`mediaTime`) with `timeupdate` fallback and allocation-free covered-horizon fast path.
- **VOD-Scoped Scheduler Concurrency 2 (`lookahead-scheduler.ts`, `content.ts`):** Adds a resettable `maxConcurrency` override on `LookaheadScheduler.updateConfig` so active VOD lookahead cues overlap up to 2 translation batches (including seek-back) while restoring automatic live-subtitle concurrency (`contextSize === 0 ? 2 : 1`) and bilingual `contextPairs` when VOD cues clear or native/soft subtitles take over.
- **Default Model & Provider Hardening (`settings.ts`, `model-fetcher.ts`, `controller.ts`, `vod-header-rules.ts`):** Defaults `geminiFlashModel` to `gemini-3.5-flash-lite` with legacy `gemini-2.5-flash` migration, filters unusable Gemini models and validates cached model options, hardens translation response parsing, and tightens scoped DNR header rules and VOD failure handling.

### Changed
- **Tests & Documentation:** Expanded automated test coverage to 47 Vitest test files (446 tests) covering VOD PCM caching, worker runtime, Gemini thinking fallback/retry, live translator, model picker, connection tester, runtime actions, translation response parser, and scheduler/content transition regressions; documented VOD lookahead and Gemini thinking behavior in `docs/ENGINES_AND_LATENCY.md` and `docs/ARCHITECTURE.md`.

### Fixed
- **Cold-Start & Seek Latency Regressions:** Eliminated the mandatory `thinkingBudget: 0` HTTP 400 probe for `gemini-3.5-flash-lite`, prevented stale in-flight VOD batches from overwriting seeked cues, and kept active `Retry-After` cooldowns blocking newly increased scheduler concurrency.

## [1.2.1] - 2026-12-19

### Added
- **Custom HUD Accent Color (`hudAccentColor`):** Options now expose a color picker plus HEX input under **Thông số hiển thị HUD**, mirrored live into the 16:9 Cinema HUD preview. The accent drives LIVE telemetry, translation status, and active HUD buttons. HEX values are normalized to `#rrggbb`, invalid input falls back safely, and the default stays `#2dd4bf`.

### Changed
- **Tokenized HUD Styling (`hud-styles.ts`, `options.css`):** Replaced hard-coded teal values with `--sp-accent*` / `--pv-accent*` CSS variables so custom accents apply consistently across the HUD and the Options preview.

## [1.2.0] - 2026-12-18

### Added
- **In-App GitHub Release Update Checker (`update-service.ts`, `service-worker.ts`):** Automatically checks `Thanhh2615/subpulse` latest GitHub Releases with strict SemVer comparison, 30-minute `chrome.storage.local` caching, automatic post-upgrade cache normalization, trusted HTTPS release URL allowlisting, and graceful offline / rate-limit (`403`/`429`) handling.
- **One-Click Verified Companion Updater (`updater.py`, `/ws/update`, `companion-updater.ts`):** Adds authenticated `ws://127.0.0.1:<port>/ws/update` (`chrome-extension://<32-char a-p>` origin + constant-time Bearer token + single update lock) and `/health` capability discovery (`version`, `capabilities: ["stream", "update"]`). Automatically locates the unpacked SubPulse folder from Chromium-family profile `Preferences`/`Secure Preferences` or Chromium path-hash matching (plus optional `--extension-dir` / `-ExtensionDir`), verifies `SHA256SUMS.txt`, blocks zip-slip/symlinks/downgrades, installs with backup/rollback, and reloads the extension cleanly.
- **Popup Update Banner & Options Updates Section (`#updates`):** Compact Popup notification banner shown only when a newer release exists, full Options **Cập nhật** workbench panel displaying current/latest versions, release notes, manual check button, one-click update progress, and direct verified `.zip` fallback when Local Companion is offline.

### Fixed
- **Global `[hidden]` Enforcement (`tokens.css`):** Added `[hidden] { display: none !important; }` so buttons with `display: inline-flex` properly respect the HTML `hidden` attribute across Popup and Options.

## [1.1.0] - 2026-12-18

### Added
- **VOD Audio Lookahead v2 (`mediabunny` + WebCodecs Offscreen Worker + HLS):** Pre-transcribes and pre-translates upcoming audio windows on finite, non-DRM VOD videos without subtitles using an ESM Web Worker (`vod-decode-worker.js`) hosted in the MV3 Offscreen Document (`USER_MEDIA` + `WORKERS`). Supports HTTP `206 Partial Content` Range fetching for large MP4/WebM/MKV files (no 48 MB ceiling), VOD HLS `.m3u8` playlists (automatically choosing audio-only / lowest-bitrate renditions), and passive MSE audio segments (with MP4 `moof` and WebM `Cluster` boundary splitting + `OfflineAudioContext` fallback).
- **Strict Fail-Closed DRM & Scoped DNR Referer Rules:** Blocks encrypted streams immediately (`DRM_BLOCKED`) across EME `mediaKeys`, `setMediaKeys`, `encrypted`, MP4 `pssh`/`enca`/`schm`, WebM `ContentEncodings`, and HLS `#EXT-X-KEY` / `#EXT-X-SESSION-KEY` (including `#EXTM3U` sniffing on opaque `octet-stream` variant playlists). Uses tightly scoped `declarativeNetRequestWithHostAccess` origin-only `Referer` session rules locked to extension-initiated Offscreen requests (`tabIds: [-1]`, `initiatorDomains`, per-CDN `requestDomains`, excluding all STT/LLM/translator/local hosts).
- **Non-Aborting `LookaheadScheduler.mergeCues` & Adaptive Windows:** Fetches an initial `8s` window after video start or seek for rapid time-to-first-cue, then scales to `15s` slices (`<= 20s` RPC budget) while preserving in-flight cue translations.
- **Workbench UI Overhaul, Shortcuts & Packaging:** Full-width Options workbench, live 16:9 HUD preview, custom shortcut recorder, per-provider credential test buttons, speed presets, and reproducible `npm run package` release bundler (`subpulse-extension-v<version>.zip` + `SHA256SUMS.txt`).

### Changed
- **Ultra-Low-Latency Live Audio Pipeline (All 6 Engines):**
  - Upgraded **Deepgram Live** to `nova-3` with 20 ms zero-batch PCM streaming, `no_delay=true`, LocalAgreement-2 + speculative prefix + clause-level early commit and delta-only final translation (`live-translator.ts`).
  - Optimized **Gemini Live** (40 ms PCM frames, bounded speech-turn flushing), **Gemini Flash Audio VAD** (`streamGenerateContent` SSE + `thinkingBudget: 0`), **Groq/OpenAI Whisper VAD** (pipelined concurrency-2 Micro-VAD + SSE streaming on `gpt-4o-transcribe`), **Text Translator** (SSE token streaming + session cache), and **Local Whisper Companion** (650 ms live interim snapshots, `without_timestamps=True`, `temperature=0.0`).
- **Verification & CI:** Expanded automated coverage to **275 Vitest tests across 37 suites** and **16 Python Companion pytest checks**.

## [1.0.0] - 2026-12-17

### Added
- **Chrome MV3 Extension & Shadow DOM Cinema HUD:** CSS-isolated floating subtitle overlay (`#subpulse-hud-root`) with `all_frames: true`, cross-origin `<iframe>` fullscreen attachment, drag-repositioning, `A-`/`A+` font scaling, `Kính`/`Rạp`/`Đậm` backdrops, live latency telemetry (`SUB 0ms`, `LIVE ...ms`, `LOCAL ...ms`), and a 100-entry copyable HUD Transcript Rail.
- **4-Tier Latency Stack:**
  - **Tier 0 (~0ms):** Passive `MAIN` world hook (`page-hook.js`) for `.vtt`, `.srt`, `.ttml`, `json3`, `timedtext`, `.m3u8` + `LookaheadCueScheduler` (`30s` ahead, seek `AbortController`).
  - **Tier 1 (~350–650ms):** `chrome.tabCapture` + Offscreen `AudioWorklet` (`16 kHz Int16 PCM`, Silent Monitor `GainNode`) streaming to **Gemini Live** (with bounded speech-turn flushing) and **Deepgram Nova Live** (`PrefixStabilizer`).
  - **Tier 2 (~700–1300ms):** Energy-valley splitting `MicroVadSegmenter` feeding **Groq Whisper**, **OpenAI Whisper**, and **Gemini Flash Audio VAD**.
  - **Tier 3 (Local):** Loopback Python WebSocket server (`subpulse_companion`) running `faster-whisper` + Silero VAD + hallucination filtering with constant-time token & origin verification.
- **Context & Prompt Workbench:** 6 style presets (`cinema`, `anime`, `historical`, `tech`, `literal`, `custom`), 40-entry glossary normalization, rolling bilingual dialogue memory, page context detection, dynamic model fetcher, and live 16:9 HUD preview with Sapphire OLED Dark / Cool Porcelain Light themes.
- **Verification & CI:** 168 Vitest unit/integration tests across 28 suites, 14 Python Companion pytest checks, strict TypeScript typechecking, and GitHub Actions CI.
