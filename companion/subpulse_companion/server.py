import asyncio
from dataclasses import dataclass
import hmac
from http import HTTPStatus
import json
import math
from pathlib import Path
import re
import time
from typing import Awaitable, Callable, Optional
from urllib.parse import parse_qs, urlparse
import websockets
from websockets.asyncio.server import Server, ServerConnection, serve
from websockets.datastructures import Headers
from websockets.http11 import Request, Response

from . import __version__
from .engine import TranscriptionEngine
from .protocol import decode_pcm_frame, encode_event
from .updater import (
    ProgressCallback,
    UpdateResult,
    UpdaterError,
    extract_chrome_extension_id,
    perform_verified_extension_update,
)
from .vad import FRAME_BYTES, VadSegment, create_streaming_vad


ALLOWED_ORIGIN_PREFIXES = ("chrome-extension://", "moz-extension://")

_HALLUCINATION_SUBSTRINGS = (
    "thank you for watching",
    "thanks for watching",
    "subtitles by",
    "amara.org",
    "captioned by",
    "please subscribe",
    "mbc 뉴스",
    "hãy subscribe cho kênh",
    "cảm ơn các bạn đã theo dõi",
    "ご視聴ありがとうございました",
    "字幕由",
    "谢谢观看",
)

_WORD_PUNCTUATION_RE = re.compile(r"[^\w\s]")
_REPEATED_CHAR_OR_SUBSTR_RE = re.compile(r"([^\W\d_]{1,4})\1{3,}")


def _has_ngram_repetition_loop(
    words: list[str],
    *,
    min_n: int = 2,
    max_n: int = 6,
    min_repeats: int = 3,
) -> bool:
    """Detect consecutive identical word n-grams indicative of Whisper decoding loops."""
    if min_n < 1 or max_n < min_n or min_repeats < 2:
        return False
    total = len(words)
    if total < min_n * min_repeats:
        return False
    upper_n = min(max_n, total // min_repeats)
    for n in range(min_n, upper_n + 1):
        span = n * min_repeats
        for start in range(0, total - span + 1):
            ngram = words[start : start + n]
            if all(
                words[start + k * n : start + (k + 1) * n] == ngram
                for k in range(1, min_repeats)
            ):
                return True
    return False


def _is_likely_hallucination(text: str) -> bool:
    cleaned = " ".join(text.strip().split())
    if len(cleaned) < 2:
        return True
    lowered = cleaned.lower()
    if any(p in lowered for p in _HALLUCINATION_SUBSTRINGS):
        return True
    if _REPEATED_CHAR_OR_SUBSTR_RE.search(lowered):
        return True
    words = _WORD_PUNCTUATION_RE.sub(" ", lowered).split()
    if not words:
        return True
    if len(words) >= 4 and len(set(words)) == 1:
        return True
    if _has_ngram_repetition_loop(words):
        return True
    return False


def _extract_token(request: Request) -> str:
    parsed = urlparse(request.path)
    query_tokens = parse_qs(parsed.query).get("token", [])
    if query_tokens and query_tokens[0]:
        return query_tokens[0].strip()
    auth_header = request.headers.get("Authorization", "")
    if auth_header.lower().startswith("bearer "):
        return auth_header[7:].strip()
    return ""


def _is_origin_allowed(origin: Optional[str]) -> bool:
    if origin is None or origin == "":
        return True
    return origin.startswith(ALLOWED_ORIGIN_PREFIXES)


@dataclass(frozen=True)
class _WorkItem:
    segment: VadSegment
    is_interim: bool = False


INTERIM_SNAPSHOT_INTERVAL_MS = 650


@dataclass
class CompanionServerHandle:
    server: Server
    host: str
    port: int

    async def close(self) -> None:
        self.server.close()
        await self.server.wait_closed()


UpdateRunnerFn = Callable[[str, ProgressCallback], Awaitable[UpdateResult]]


async def start_companion_server(
    *,
    host: str = "127.0.0.1",
    port: int = 8765,
    token: str,
    engine: TranscriptionEngine,
    extension_dir: Optional[Path] = None,
    update_runner: Optional[UpdateRunnerFn] = None,
) -> CompanionServerHandle:
    if host not in ("127.0.0.1", "localhost"):
        raise ValueError("Companion server must bind strictly to 127.0.0.1 or localhost")
    if not token:
        raise ValueError("Companion server requires a non-empty auth token")

    update_lock = asyncio.Lock()

    async def process_request(
        connection: ServerConnection, request: Request
    ) -> Optional[Response]:
        origin = request.headers.get("Origin")
        if not _is_origin_allowed(origin):
            return connection.respond(
                HTTPStatus.FORBIDDEN,
                "Forbidden: origin is not an allowed browser extension.\n",
            )

        parsed = urlparse(request.path)
        if parsed.path == "/health":
            body = json.dumps(
                {
                    "status": "ok",
                    "version": __version__,
                    "capabilities": ["stream", "update"],
                    "model": engine.model_name,
                    "device": engine.device,
                    "computeType": engine.compute_type,
                    "authRequired": True,
                }
            ).encode("utf-8")
            headers = Headers(
                [
                    ("Content-Type", "application/json; charset=utf-8"),
                    ("Content-Length", str(len(body))),
                    ("Cache-Control", "no-store"),
                ]
            )
            if origin:
                headers["Access-Control-Allow-Origin"] = origin
            return Response(HTTPStatus.OK.value, HTTPStatus.OK.phrase, headers, body)

        if parsed.path == "/ws/update":
            if extract_chrome_extension_id(origin) is None:
                return connection.respond(
                    HTTPStatus.FORBIDDEN,
                    "Forbidden: update endpoint requires a valid Chrome extension origin.\n",
                )
            supplied = _extract_token(request)
            if not supplied or not hmac.compare_digest(
                supplied.encode("utf-8"), token.encode("utf-8")
            ):
                return connection.respond(
                    HTTPStatus.UNAUTHORIZED,
                    "Unauthorized: invalid companion token.\n",
                )
            return None

        if parsed.path != "/ws/stream":
            return connection.respond(HTTPStatus.NOT_FOUND, "Not found.\n")

        supplied = _extract_token(request)
        if not supplied or not hmac.compare_digest(
            supplied.encode("utf-8"), token.encode("utf-8")
        ):
            return connection.respond(
                HTTPStatus.UNAUTHORIZED,
                "Unauthorized: invalid companion token.\n",
            )
        return None

    async def handle_update_client(ws: ServerConnection) -> None:
        origin = ws.request.headers.get("Origin") if ws.request else None
        extension_id = extract_chrome_extension_id(origin)
        if not extension_id:
            await ws.send(
                json.dumps(
                    {
                        "kind": "error",
                        "code": "INVALID_ORIGIN",
                        "message": "Invalid Chrome extension origin.",
                    }
                )
            )
            return

        loop = asyncio.get_running_loop()

        try:
            async for raw_msg in ws:
                if not isinstance(raw_msg, str):
                    continue
                try:
                    payload = json.loads(raw_msg)
                except json.JSONDecodeError:
                    continue
                if not isinstance(payload, dict) or payload.get("type") != "start_update":
                    continue

                if update_lock.locked():
                    await ws.send(
                        json.dumps(
                            {
                                "kind": "error",
                                "code": "UPDATE_IN_PROGRESS",
                                "message": "Another extension update is already running.",
                            }
                        )
                    )
                    return

                async with update_lock:
                    progress_queue: asyncio.Queue[Optional[tuple[str, str]]] = asyncio.Queue()

                    def on_progress(stage: str, detail: str) -> None:
                        loop.call_soon_threadsafe(progress_queue.put_nowait, (stage, detail))

                    async def _safe_send(payload_obj: dict[str, object]) -> None:
                        try:
                            await ws.send(json.dumps(payload_obj))
                        except websockets.exceptions.ConnectionClosed:
                            pass

                    async def forward_progress() -> None:
                        while True:
                            item = await progress_queue.get()
                            if item is None:
                                break
                            stage, detail = item
                            await _safe_send(
                                {
                                    "kind": "progress",
                                    "stage": stage,
                                    "detail": detail,
                                }
                            )

                    forward_task = asyncio.create_task(forward_progress())
                    try:
                        if update_runner is not None:
                            result = await update_runner(extension_id, on_progress)
                        else:
                            result = await asyncio.to_thread(
                                perform_verified_extension_update,
                                extension_id=extension_id,
                                explicit_dir=extension_dir,
                                on_progress=on_progress,
                            )
                    except UpdaterError as exc:
                        print(
                            f"[SubPulse:Companion] Extension update failed [{exc.code}]: {exc.message}",
                            flush=True,
                        )
                        loop.call_soon_threadsafe(progress_queue.put_nowait, None)
                        await forward_task
                        await _safe_send(
                            {
                                "kind": "error",
                                "code": exc.code,
                                "message": exc.message,
                            }
                        )
                        return
                    except Exception as exc:
                        print(
                            f"[SubPulse:Companion] Unexpected update failure: {exc}",
                            flush=True,
                        )
                        loop.call_soon_threadsafe(progress_queue.put_nowait, None)
                        await forward_task
                        await _safe_send(
                            {
                                "kind": "error",
                                "code": "UPDATE_FAILED",
                                "message": "Unexpected internal update error.",
                            }
                        )
                        return
                    else:
                        print(
                            f"[SubPulse:Companion] Extension updated to v{result.version}",
                            flush=True,
                        )
                        loop.call_soon_threadsafe(progress_queue.put_nowait, None)
                        await forward_task
                        await _safe_send(
                            {
                                "kind": "ready_to_reload",
                                "version": result.version,
                            }
                        )
                        return
                    finally:
                        if not forward_task.done():
                            forward_task.cancel()
                            try:
                                await forward_task
                            except asyncio.CancelledError:
                                pass
        except websockets.exceptions.ConnectionClosed:
            pass

    async def handle_client(ws: ServerConnection) -> None:
        req_path = urlparse(ws.request.path).path if ws.request else "/ws/stream"
        if req_path == "/ws/update":
            await handle_update_client(ws)
            return
        source_lang = "auto"
        recent_context = ""
        vad = create_streaming_vad()
        work_queue: asyncio.Queue[_WorkItem] = asyncio.Queue(maxsize=2)
        pending_pcm = bytearray()
        pending_ts = 0
        worker_busy = False
        last_interim_duration_ms = 0

        await ws.send(
            json.dumps(
                {
                    "kind": "ready",
                    "device": engine.device,
                    "computeType": engine.compute_type,
                    "model": engine.model_name,
                }
            )
        )

        async def worker_loop() -> None:
            nonlocal recent_context, worker_busy
            while True:
                item = await work_queue.get()
                worker_busy = True
                try:
                    t0 = time.monotonic()
                    text = await asyncio.to_thread(
                        engine.transcribe,
                        item.segment.pcm_bytes,
                        source_lang=source_lang,
                        initial_prompt=recent_context[-60:],
                    )
                    inference_ms = int((time.monotonic() - t0) * 1000)
                    if text and not _is_likely_hallucination(text):
                        if item.is_interim:
                            if not work_queue.empty():
                                continue
                            await ws.send(
                                encode_event(
                                    kind="interim",
                                    original_text=text,
                                    translated_text="",
                                    inference_ms=inference_ms,
                                    captured_at_ms=item.segment.captured_at_ms,
                                )
                            )
                        else:
                            recent_context = f"{recent_context} {text}".strip()[-120:]
                            await ws.send(
                                encode_event(
                                    kind="final",
                                    original_text=text,
                                    translated_text="",
                                    inference_ms=inference_ms,
                                    captured_at_ms=item.segment.captured_at_ms,
                                )
                            )
                except websockets.exceptions.ConnectionClosed:
                    break
                except Exception as exc:
                    print(
                        f"[SubPulse:Companion] Worker transcription error: {exc}",
                        flush=True,
                    )
                finally:
                    worker_busy = False
                    work_queue.task_done()

        worker_task = asyncio.create_task(worker_loop())

        def enqueue_oldest_drop(segment: VadSegment, *, is_interim: bool = False) -> None:
            if is_interim:
                if worker_busy or not work_queue.empty():
                    return
                try:
                    work_queue.put_nowait(_WorkItem(segment=segment, is_interim=True))
                except asyncio.QueueFull:
                    pass
                return

            # Final segments always preempt any queued interim preview
            drained_finals: list[_WorkItem] = []
            while not work_queue.empty():
                try:
                    queued = work_queue.get_nowait()
                    work_queue.task_done()
                    if not queued.is_interim:
                        drained_finals.append(queued)
                except asyncio.QueueEmpty:
                    break
            for kept in drained_finals[-(work_queue.maxsize - 1) :] if work_queue.maxsize > 1 else []:
                try:
                    work_queue.put_nowait(kept)
                except asyncio.QueueFull:
                    break
            try:
                work_queue.put_nowait(_WorkItem(segment=segment, is_interim=False))
            except asyncio.QueueFull:
                pass

        try:
            async for message in ws:
                if isinstance(message, str):
                    try:
                        cfg = json.loads(message)
                    except json.JSONDecodeError:
                        continue
                    if isinstance(cfg, dict) and cfg.get("type") == "config":
                        next_src = cfg.get("sourceLang")
                        if isinstance(next_src, str) and next_src.strip():
                            source_lang = next_src.strip()
                        raw_pause = cfg.get("vadPauseMs")
                        raw_max = cfg.get("vadMaxSegmentMs")
                        pause_val = (
                            int(round(raw_pause))
                            if isinstance(raw_pause, (int, float))
                            and not isinstance(raw_pause, bool)
                            and math.isfinite(raw_pause)
                            else None
                        )
                        max_val = (
                            int(round(raw_max))
                            if isinstance(raw_max, (int, float))
                            and not isinstance(raw_max, bool)
                            and math.isfinite(raw_max)
                            else None
                        )
                        if pause_val is not None or max_val is not None:
                            vad.update_timing(pause_ms=pause_val, max_segment_ms=max_val)
                    continue

                if isinstance(message, (bytes, bytearray)):
                    try:
                        captured_at_ms, pcm_bytes = decode_pcm_frame(bytes(message))
                    except ValueError:
                        continue

                    if not pending_pcm:
                        pending_ts = captured_at_ms
                    pending_pcm.extend(pcm_bytes)

                    offset = 0
                    frame_idx = 0
                    while len(pending_pcm) - offset >= FRAME_BYTES:
                        chunk = bytes(pending_pcm[offset : offset + FRAME_BYTES])
                        offset += FRAME_BYTES
                        frame_ts = pending_ts + frame_idx * 20
                        frame_idx += 1
                        seg = vad.push_frame(chunk, frame_ts)
                        if seg is not None:
                            last_interim_duration_ms = 0
                            enqueue_oldest_drop(seg, is_interim=False)
                        else:
                            snapshot = vad.get_active_speech_snapshot(
                                min_duration_ms=INTERIM_SNAPSHOT_INTERVAL_MS
                            )
                            if snapshot is None:
                                last_interim_duration_ms = 0
                            elif (
                                not worker_busy
                                and work_queue.empty()
                                and snapshot.duration_ms - last_interim_duration_ms
                                >= INTERIM_SNAPSHOT_INTERVAL_MS
                            ):
                                last_interim_duration_ms = snapshot.duration_ms
                                enqueue_oldest_drop(snapshot, is_interim=True)

                    if offset > 0:
                        del pending_pcm[:offset]
                        pending_ts += frame_idx * 20
        except websockets.exceptions.ConnectionClosed:
            pass
        finally:
            worker_task.cancel()
            try:
                await worker_task
            except asyncio.CancelledError:
                pass

    server = await serve(
        handle_client,
        host=host,
        port=port,
        process_request=process_request,
        max_size=2 * 1024 * 1024,
    )

    bound_port = port
    if server.sockets:
        bound_port = int(server.sockets[0].getsockname()[1])

    return CompanionServerHandle(server=server, host=host, port=bound_port)
