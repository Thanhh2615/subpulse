# Local Whisper Companion Setup (`127.0.0.1`)

The **Local Whisper Companion** is an optional standalone Python WebSocket server (`companion/subpulse_companion/`) powered by `faster-whisper`. Use it when you want offline speech recognition or local NVIDIA CUDA acceleration without uploading tab audio to third-party speech APIs.

---

## Windows Quick Start (Step-by-Step from Scratch)

1. **Ensure you have the source repository** (`subpulse/` containing `companion/`). Prebuilt extension `.zip` archives do not include the Python Companion server.
2. **Install `uv` (recommended) or Python `3.10–3.12`:**
   ```powershell
   winget install --id astral-sh.uv -e
   ```
   *(Or `winget install --id Python.Python.3.12 -e` — reopen PowerShell after installation.)*
3. **Open PowerShell in the `subpulse` repository root** (e.g. `cd D:\projects\subpulse`) and run:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\companion\start-companion.ps1 -Model small -Port 8765
   ```
   *(If a previous install was interrupted, re-run with `-Reinstall` at the end.)*

The startup script (`companion/start-companion.ps1`):
1. Switches safely to `companion/` via `$PSScriptRoot` (so it also works when invoked via an absolute path from any working directory).
2. Prefers Python `3.12` via `uv` (or probes `py -3.12` / real Python `>= 3.10`, skipping Microsoft Store `WindowsApps` stubs) and verifies real module imports so partial installs self-repair.
3. Installs the companion package with `[whisper]` dependencies (`faster-whisper>=1.1.0`, `numpy>=1.26.0`, `websockets>=12.0`).
4. Generates (or reuses) a random 48-hex-character auth token saved at:
   `%LOCALAPPDATA%\SubPulse\companion_token.txt`
5. Loads Faster-Whisper (automatically falling back from CUDA to CPU `int8` if CUDA DLLs are missing) and starts listening on `ws://127.0.0.1:8765/ws/stream` plus `http://127.0.0.1:8765/health`.

Paste the printed token into **SubPulse Workbench -> Local Companion -> Bearer Token xác thực**, click **Kiểm tra WebSocket**, then switch **Engine âm thanh live** to **Local Whisper Companion (`local-companion`)** and click **Lưu cài đặt**.

---

## Manual Setup (Linux / macOS / Custom Python)

```bash
cd companion
python3 -m venv .venv
source .venv/bin/activate
pip install -e ".[whisper,dev]"
python -m subpulse_companion --host 127.0.0.1 --port 8765 --model small --device auto
```

### CLI Options (`subpulse_companion/cli.py`)

| Flag | Default | Allowed Values | Notes |
| :--- | :--- | :--- | :--- |
| `--host` | `127.0.0.1` | `127.0.0.1`, `localhost` | Loopback-only binding enforced |
| `--port` | `8765` | `1024–65535` | Must match **Cổng WebSocket** in Options -> Local Companion |
| `--model` | `small` | `tiny`, `base`, `small`, `medium`, `large-v3-turbo`, `large-v3`, `distil-large-v3` | First run downloads CTranslate2 weights |
| `--device` | `auto` | `auto`, `cuda`, `cpu` | Selects CUDA `int8_float16` when GPU is available, else CPU `int8` |
| `--token` | Auto-generated | Non-empty string | Overrides token persisted in `companion_token.txt` |
| `--extension-dir` | Auto-detected | Local folder path | Optional explicit unpacked SubPulse directory override for portable browsers |

---

## Binary Frame Protocol & Security

- **Authentication:** Every WebSocket handshake must supply a valid token via `?token=...` query parameter or `Authorization: Bearer ...` header (`hmac.compare_digest`), and an allowed `Origin` header (`chrome-extension://`, `moz-extension://`, or empty non-browser client).
- **Audio Packet Format (`protocol.py`):** Binary WebSocket frames containing an 8-byte little-endian `uint64` timestamp header followed by `16 kHz` signed `Int16` mono PCM payload.
- **Hallucination Filtering (`server.py`, `engine.py`):** Runs `condition_on_previous_text=False`, Silero VAD verification (with automatic RMS energy fallback), n-gram repetition loop suppression, and known multilingual Whisper hallucination phrase filtering.
- **Verified One-Click Extension Updater (`updater.py`, `/ws/update`):** Accepts only authenticated `chrome-extension://<32-char a-p>` connections, auto-discovers the unpacked SubPulse folder from Chromium profile `Preferences`/`Secure Preferences` or Chromium path-hash matching (failing closed on Web Store directories, symlinks, invalid manifests, or ambiguous matches), fetches `SHA256SUMS.txt` and `.zip` strictly from trusted GitHub HTTPS hosts, blocks zip-slip entries, and installs with backup/rollback.

---

## Running Companion Tests

```powershell
pytest companion/tests -v -c companion/pyproject.toml
```
