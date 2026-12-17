# Local Whisper Companion Setup (`127.0.0.1`)

The **Local Whisper Companion** is an optional standalone Python WebSocket server (`companion/subpulse_companion/`) powered by `faster-whisper`. Use it when you want offline speech recognition or local NVIDIA CUDA acceleration without uploading tab audio to third-party speech APIs.

---

## Windows Quick Start (One Command)

```powershell
powershell -ExecutionPolicy Bypass -File .\companion\start-companion.ps1
```

The startup script (`companion/start-companion.ps1`):
1. Prefers Python `3.12` (via `uv` if installed) to ensure prebuilt binary wheels on Windows.
2. Creates an isolated virtual environment at `companion/.venv-whisper`.
3. Installs the companion package with `[whisper]` dependencies (`faster-whisper>=1.1.0`, `numpy>=1.26.0`, `websockets>=12.0`).
4. Generates (or reuses) a random 48-hex-character auth token saved at:
   `%LOCALAPPDATA%\SubPulse\companion_token.txt`
5. Starts listening strictly on `ws://127.0.0.1:8765/ws/stream` with the default `small` model (`--device auto`).

Paste the printed token into **SubPulse Workbench -> Engine & Model -> Local Companion Token** and switch **Engine âm thanh** to **Local Whisper Companion (`local-companion`)**.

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
| `--port` | `8765` | `1024–65535` | Must match **Cổng Local Companion** in Options |
| `--model` | `small` | `tiny`, `base`, `small`, `medium`, `large-v3-turbo`, `large-v3`, `distil-large-v3` | First run downloads CTranslate2 weights |
| `--device` | `auto` | `auto`, `cuda`, `cpu` | Selects CUDA `int8_float16` when GPU is available, else CPU `int8` |
| `--token` | Auto-generated | Non-empty string | Overrides token persisted in `companion_token.txt` |

---

## Binary Frame Protocol & Security

- **Authentication:** Every WebSocket handshake must supply a valid token via `?token=...` query parameter or `Authorization: Bearer ...` header (`hmac.compare_digest`), and an allowed `Origin` header (`chrome-extension://`, `moz-extension://`, or empty non-browser client).
- **Audio Packet Format (`protocol.py`):** Binary WebSocket frames containing an 8-byte little-endian `uint64` timestamp header followed by `16 kHz` signed `Int16` mono PCM payload.
- **Hallucination Filtering (`server.py`, `engine.py`):** Runs `condition_on_previous_text=False`, Silero VAD verification (with automatic RMS energy fallback), n-gram repetition loop suppression, and known multilingual Whisper hallucination phrase filtering.

---

## Running Companion Tests

```powershell
pytest companion/tests -v -c companion/pyproject.toml
```
