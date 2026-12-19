<div align="center">
  <img src="extension/public/icons/icon-128.png" alt="SubPulse Logo" width="88" height="88" />
  <h1>SubPulse</h1>
  <p><strong>Ultra-low-latency Cinema HUD video translator for soft subtitles and live browser tab audio across any website.</strong></p>
  <p>
    <a href="https://github.com/Thanhh2615/subpulse/releases/tag/v1.2.1"><img src="https://img.shields.io/badge/release-v1.2.1-111827?style=flat-square" alt="Release v1.2.1" /></a>
    <a href="https://github.com/Thanhh2615/subpulse/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Thanhh2615/subpulse/ci.yml?branch=main&style=flat-square&label=CI" alt="CI Status" /></a>
    <img src="https://img.shields.io/badge/Chrome-MV3-1d4ed8?style=flat-square" alt="Chrome MV3" />
    <img src="https://img.shields.io/badge/Python-Companion%203.10%2B-0f766e?style=flat-square" alt="Python Companion" />
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-15803d?style=flat-square" alt="MIT License" /></a>
  </p>
  <p><strong>English</strong> | <a href="README.vi.md">Tiếng Việt</a></p>
</div>

---

**SubPulse** is a Chromium Manifest V3 extension (`Chrome`, `Edge`, `Brave`) paired with an optional local **Faster-Whisper Python Companion**. It delivers real-time bilingual subtitles inside an isolated Shadow DOM **Cinema HUD** across major streaming platforms and third-party HLS/DASH/iframe video players—even when no native subtitle track exists.

---

## Visual Showcase

<table>
  <tr>
    <td align="center" width="50%">
      <img src="docs/assets/cinema-hud-demo.png" alt="Cinema HUD Overlay Demo" /><br />
      <sub><strong>Cinema HUD Mode</strong> — Bilingual Shadow DOM overlay with live latency pill</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/assets/options-engines-dark.png" alt="Options Workbench Dark" /><br />
      <sub><strong>Engine &amp; Model Workbench (Dark)</strong> — API config &amp; dynamic model discovery</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="docs/assets/options-context-dark.png" alt="Context and Glossary Workbench" /><br />
      <sub><strong>Context &amp; Prompt</strong> — Style presets, 40-term glossary &amp; KV-cache preview</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/assets/options-hud-dark.png" alt="HUD Preview Workbench" /><br />
      <sub><strong>HUD Layout Customizer</strong> — Real-time 16:9 backdrop, font &amp; vertical position preview</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="docs/assets/options-engines-light.png" alt="Options Workbench Light" /><br />
      <sub><strong>Light Mode</strong> — Automatic System, Porcelain Light &amp; OLED Dark switching</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/assets/popup-dark.png" alt="Extension Popup" width="260" /><br />
      <sub><strong>Quick Control Popup</strong> — One-click tab audio capture, Silent Monitor &amp; toggles</sub>
    </td>
  </tr>
</table>

---

## 4-Tier Low-Latency Architecture

| Tier | Source Signal | Perceived Latency | Core Mechanism |
| :--- | :--- | :--- | :--- |
| **Tier 0** | Soft subtitles (`.vtt`, `.srt`, `.ttml`, `json3`, `<track>`) | **~0 ms** | `MAIN` world hook (`page-hook.js`) + `30s` `LookaheadCueScheduler` + seek `AbortController` |
| **Tier 1** | Tab audio -> **Gemini Live** or **Deepgram Nova Live** | **~350–650 ms** | `Offscreen` `AudioWorklet` (`16 kHz Int16 PCM`) + bounded speech-turn flushing / LocalAgreement-2 |
| **Tier 2** | Tab audio -> **Groq Whisper** / **OpenAI Whisper** / **Gemini Flash VAD** | **~700–1300 ms** | `MicroVadSegmenter` with `320ms` pause flush, energy-valley split (`2400ms` + `200ms` overlap) & pre-roll |
| **Tier 3** | Tab audio -> **Local Whisper Companion (`127.0.0.1`)** | **~450–900 ms** | Loopback Python WebSocket + `faster-whisper` (CUDA/CPU `int8`) + Silero VAD + hallucination guard |

```mermaid
flowchart LR
    A["Web Video / Cross-Origin Iframe"] -->|".vtt / .srt / json3 / TextTracks"| B["page-hook.js (MAIN) & MediaObserver"]
    B -->|"Lookahead 30s cues"| C["Service Worker & FrameArbiter"]
    A -->|"chrome.tabCapture"| D["Offscreen AudioWorklet (16kHz PCM)"]
    D -->|"1-Hop / Streaming / Micro-VAD"| E["Gemini Live · Deepgram · Groq · OpenAI · Local Companion"]
    C -->|"System Prompt + Glossary + Cache"| F["Google Free · Gemini Flash · OpenAI-Compatible"]
    E --> C
    F --> C
    C -->|"Single Winning Frame"| G["Shadow DOM Cinema HUD + 100-Line Transcript"]
```

---

## Quick Start

### Option A — Install Prebuilt Release (Fastest)
1. Download `subpulse-extension-v1.2.1.zip` and verify `SHA256SUMS.txt` from [GitHub Releases](https://github.com/Thanhh2615/subpulse/releases/tag/v1.2.1).
2. Extract the zip archive into a folder (for example `subpulse-extension/`).
3. Open `chrome://extensions` (Chrome) or `edge://extensions` (Edge) and enable **Developer mode**.
4. Click **Load unpacked** and select the extracted folder containing `manifest.json`.
5. Click the **SubPulse** icon -> **Cài đặt API**, paste your Gemini / Groq / Deepgram / OpenAI key, click **Tải model**, and save.

### Option B — Build from Source

```powershell
git clone https://github.com/Thanhh2615/subpulse.git
cd subpulse
npm ci
npm run build
```

Then load the generated `extension/dist` folder via **Load unpacked** in `chrome://extensions` / `edge://extensions`.

### In-App Update Check & One-Click Companion Update
- SubPulse automatically checks GitHub Releases (`Thanhh2615/subpulse`) and displays an update banner in the Popup and the **Cập nhật** tab in Options whenever a newer version is published.
- When **Local Companion** (`127.0.0.1:8765`) is running with its Bearer token configured, clicking **Cập nhật** automatically locates your unpacked SubPulse directory, downloads the release `.zip` and `SHA256SUMS.txt` over trusted GitHub HTTPS hosts, verifies the `SHA-256` checksum, applies an atomic-style update with automatic rollback on failure, and reloads the extension.
- If Companion is not running, the UI falls back smoothly to a direct verified `.zip` download button.

---

## Keyboard Shortcuts

| Shortcut | Action |
| :--- | :--- |
| `Alt + T` | Toggle live translation on the active tab |
| `Alt + B` | Toggle bilingual source subtitle line |
| `Alt + H` | Show / hide the Cinema HUD overlay |
| `Alt + L` | Lock / unlock vertical HUD drag positioning |

---

## Optional: Local Whisper Companion (Offline / GPU)

For offline speech recognition without sending tab audio to external APIs, launch the local loopback companion:

```powershell
powershell -ExecutionPolicy Bypass -File .\companion\start-companion.ps1
```

It provisions an isolated Python environment under `companion/.venv-whisper`, installs `faster-whisper`, stores a cryptographic loopback token in `%LOCALAPPDATA%\SubPulse\companion_token.txt`, and listens on `ws://127.0.0.1:8765/ws/stream`. See [docs/LOCAL_COMPANION.md](docs/LOCAL_COMPANION.md) for Linux/macOS and CLI options.

---

## Cinema Demo Harness & Verification

Test soft subtitles, HUD dragging, and cross-origin `<iframe>` fullscreen handoff locally:

```powershell
npx serve .
# Open http://localhost:3000/demo/test-cinema.html in your Chromium browser
```

Run the complete test suite:

```powershell
npm run typecheck
npm test
npm run build
.\companion\.venv\Scripts\python.exe -m pytest companion/tests -v -c companion/pyproject.toml
```

---

## Documentation Index

- [Architecture Overview](docs/ARCHITECTURE.md) — MV3 contexts, `FrameArbiter`, Shadow DOM HUD, `AudioWorklet`, and data flows
- [Engines & Latency Tuning](docs/ENGINES_AND_LATENCY.md) — Provider matrix, bounded Live flushing, Micro-VAD, and BackpressureQueue
- [Context, Prompts & Glossary](docs/CONTEXT_AND_PROMPTS.md) — Presets, glossary syntax, and KV-cache-friendly prompt layout
- [Local Whisper Companion](docs/LOCAL_COMPANION.md) — Windows one-command launcher, manual setup, CLI flags, and security model
- [Troubleshooting](docs/TROUBLESHOOTING.md) — Resolving capture permissions, API/model errors, and fullscreen edge cases
- [Security Policy](SECURITY.md) · [Changelog](CHANGELOG.md) · [MIT License](LICENSE)
