# Changelog

All notable changes to **SubPulse** are documented in this file.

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
