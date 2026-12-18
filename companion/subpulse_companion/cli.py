import argparse
import asyncio
import os
from pathlib import Path
import secrets
from typing import Optional

from .engine import FasterWhisperEngine
from .server import start_companion_server


def _default_token_path() -> Path:
    local_app_data = os.environ.get("LOCALAPPDATA")
    if local_app_data:
        return Path(local_app_data) / "SubPulse" / "companion_token.txt"
    return Path.home() / ".config" / "subpulse" / "companion_token.txt"


def load_or_create_token(explicit_token: str = "") -> str:
    if explicit_token.strip():
        return explicit_token.strip()
    token_path = _default_token_path()
    if token_path.exists():
        existing = token_path.read_text(encoding="utf-8").strip()
        if existing:
            return existing
    token_path.parent.mkdir(parents=True, exist_ok=True)
    generated = secrets.token_hex(24)
    token_path.write_text(generated, encoding="utf-8")
    return generated


async def _run_forever(
    *,
    host: str,
    port: int,
    token: str,
    model: str,
    device: str,
    extension_dir: Optional[Path] = None,
) -> None:
    engine = FasterWhisperEngine(model_name=model, device=device)
    try:
        handle = await start_companion_server(
            host=host,
            port=port,
            token=token,
            engine=engine,
            extension_dir=extension_dir,
        )
    except OSError as exc:
        print(
            f"[SubPulse:Companion] Failed to bind {host}:{port} ({exc}). "
            "Another Companion process may already be running on this port; close it or pass --port 8766.",
            flush=True,
        )
        raise SystemExit(1) from exc
    print(f"[SubPulse:Companion] Listening on ws://{handle.host}:{handle.port}/ws/stream", flush=True)
    print(f"[SubPulse:Companion] Health check: http://{handle.host}:{handle.port}/health", flush=True)
    print(f"[SubPulse:Companion] Token file: {_default_token_path()}", flush=True)
    print(f"[SubPulse:Companion] Auth token: {token}", flush=True)
    try:
        await handle.server.serve_forever()
    finally:
        await handle.close()


def _valid_port(raw: str) -> int:
    port = int(raw)
    if port < 1024 or port > 65535:
        raise argparse.ArgumentTypeError("Port must be between 1024 and 65535.")
    return port


def main() -> None:
    parser = argparse.ArgumentParser(description="SubPulse Local Whisper Companion")
    parser.add_argument("--host", default="127.0.0.1", choices=["127.0.0.1", "localhost"])
    parser.add_argument("--port", type=_valid_port, default=8765)
    parser.add_argument("--model", default="small")
    parser.add_argument("--device", default="auto", choices=["auto", "cuda", "cpu"])
    parser.add_argument("--token", default="")
    parser.add_argument("--extension-dir", default="")
    args = parser.parse_args()

    token = load_or_create_token(args.token)
    extension_dir = Path(args.extension_dir).expanduser() if args.extension_dir.strip() else None
    try:
        asyncio.run(
            _run_forever(
                host=args.host,
                port=args.port,
                token=token,
                model=args.model,
                device=args.device,
                extension_dir=extension_dir,
            )
        )
    except KeyboardInterrupt:
        print("[SubPulse:Companion] Shutdown requested", flush=True)
