# Changelog

All notable changes to **SubPulse** are documented in this file.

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
