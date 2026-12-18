import asyncio
import json
import math
import struct
import pytest
import websockets
from websockets.exceptions import InvalidStatus

from subpulse_companion.engine import FakeTranscriptionEngine
from subpulse_companion.server import (
    _has_ngram_repetition_loop,
    _is_likely_hallucination,
    start_companion_server,
)


def make_pcm_frame(amplitude: float, freq_hz: float, samples: int = 320) -> bytes:
    vals = [
        int(round(math.sin((2.0 * math.pi * freq_hz * i) / 16000) * amplitude * 32767))
        for i in range(samples)
    ]
    return struct.pack(f"<{samples}h", *vals)


def pack_stream_frame(captured_at_ms: int, pcm_bytes: bytes) -> bytes:
    return struct.pack("<Q", captured_at_ms) + pcm_bytes


@pytest.mark.asyncio
async def test_companion_enforces_token_and_origin_and_streams_transcripts():
    engine = FakeTranscriptionEngine(reply_text="Door is open now.")
    handle = await start_companion_server(
        host="127.0.0.1",
        port=0,
        token="secret-companion-token",
        engine=engine,
    )

    try:
        base_url = f"ws://127.0.0.1:{handle.port}/ws/stream"

        # 1. Missing / wrong token rejected
        with pytest.raises(InvalidStatus) as missing_err:
            async with websockets.connect(
                base_url,
                origin="chrome-extension://abcdefghijklmnop",
            ):
                pass
        assert missing_err.value.response.status_code in (401, 403)

        with pytest.raises(InvalidStatus) as wrong_err:
            async with websockets.connect(
                f"{base_url}?token=wrong",
                origin="chrome-extension://abcdefghijklmnop",
            ):
                pass
        assert wrong_err.value.response.status_code in (401, 403)

        # 2. Malicious web Origin rejected EVEN with valid token
        with pytest.raises(InvalidStatus) as evil_origin_err:
            async with websockets.connect(
                f"{base_url}?token=secret-companion-token",
                origin="https://evil.example",
            ):
                pass
        assert evil_origin_err.value.response.status_code == 403

        # 3. Null Origin rejected EVEN with valid token
        with pytest.raises(InvalidStatus) as null_origin_err:
            async with websockets.connect(
                f"{base_url}?token=secret-companion-token",
                origin="null",
            ):
                pass
        assert null_origin_err.value.response.status_code == 403

        # 4. Extension Origin + valid token succeeds and streams transcript
        async with websockets.connect(
            f"{base_url}?token=secret-companion-token",
            origin="chrome-extension://abcdefghijklmnop",
        ) as ws:
            ready_raw = await asyncio.wait_for(ws.recv(), timeout=2.0)
            ready = json.loads(ready_raw)
            assert ready["kind"] == "ready"

            await ws.send(json.dumps({"type": "config", "sourceLang": "en", "targetLang": "vi"}))

            # Send 500ms voiced PCM + 360ms silence
            for i in range(25):
                await ws.send(pack_stream_frame(5000 + i * 20, make_pcm_frame(0.3, 350.0)))
            for i in range(18):
                await ws.send(pack_stream_frame(5500 + i * 20, make_pcm_frame(0.001, 60.0)))

            final_raw = await asyncio.wait_for(ws.recv(), timeout=3.0)
            final_ev = json.loads(final_raw)
            assert final_ev["kind"] == "final"
            assert final_ev["originalText"] == "Door is open now."
            assert final_ev["capturedAtMs"] <= 5040
            assert isinstance(final_ev["inferenceMs"], int)
    finally:
        await handle.close()


@pytest.mark.asyncio
async def test_companion_filters_whisper_hallucinations():
    engine = FakeTranscriptionEngine(reply_text="Thank you for watching!")
    handle = await start_companion_server(
        host="127.0.0.1",
        port=0,
        token="secret-hallucination-token",
        engine=engine,
    )
    try:
        url = f"ws://127.0.0.1:{handle.port}/ws/stream?token=secret-hallucination-token"
        async with websockets.connect(
            url, origin="chrome-extension://abcdefghijklmnop"
        ) as ws:
            _ = await asyncio.wait_for(ws.recv(), timeout=2.0)  # ready
            for i in range(25):
                await ws.send(pack_stream_frame(1000 + i * 20, make_pcm_frame(0.3, 350.0)))
            for i in range(18):
                await ws.send(pack_stream_frame(1500 + i * 20, make_pcm_frame(0.001, 60.0)))

            with pytest.raises(asyncio.TimeoutError):
                await asyncio.wait_for(ws.recv(), timeout=0.35)
    finally:
        await handle.close()


def test_has_ngram_repetition_loop_and_multilingual_hallucination_filters():
    # Multi-word repetition loops (2..6 grams repeated >= 3 times)
    assert _has_ngram_repetition_loop(["thank", "you", "thank", "you", "thank", "you"]) is True
    assert _has_ngram_repetition_loop(["thank", "you", "thank", "you"]) is False
    six_gram = ["one", "two", "three", "four", "five", "six"]
    assert _has_ngram_repetition_loop(six_gram * 3) is True
    seven_gram = ["one", "two", "three", "four", "five", "six", "seven"]
    assert _has_ngram_repetition_loop(seven_gram * 3) is False

    # Full hallucination filter: multi-word loops, CJK runs, and multilingual phrases
    assert _is_likely_hallucination("thank you thank you thank you") is True
    assert _is_likely_hallucination("Thank you, thank you, thank you.") is True
    assert _is_likely_hallucination("vâng đúng vâng đúng vâng đúng") is True
    assert _is_likely_hallucination("I said thank you thank you thank you") is True

    assert _is_likely_hallucination("あああああ") is True
    assert _is_likely_hallucination("はいはいはいはい") is True
    assert _is_likely_hallucination("谢谢谢谢") is True
    assert _is_likely_hallucination("はい、はい、はい、はい") is True

    assert _is_likely_hallucination("Hãy subscribe cho kênh của mình nhé") is True
    assert _is_likely_hallucination("Cảm ơn các bạn đã theo dõi video") is True
    assert _is_likely_hallucination("ご視聴ありがとうございました。") is True
    assert _is_likely_hallucination("字幕由Amara.org提供") is True
    assert _is_likely_hallucination("谢谢观看！") is True

    # Normal speech must be preserved without false positives
    assert _is_likely_hallucination("no no that is good") is False
    assert _is_likely_hallucination("No, no, that is good.") is False
    assert _is_likely_hallucination("Door is open now.") is False
    assert _is_likely_hallucination("I paid 10000 yen for this") is False
    assert _is_likely_hallucination("Wait.... what happened?") is False
    assert _is_likely_hallucination("Vâng, đúng rồi, cảm ơn bạn rất nhiều.") is False
    assert _is_likely_hallucination("谢谢你的帮助") is False


@pytest.mark.asyncio
async def test_companion_drops_repetition_loop_and_streams_following_normal_speech():
    class SequenceEngine:
        device = "cpu-mock"
        compute_type = "int8"
        model_name = "mock-seq"

        def __init__(self) -> None:
            self._replies = iter(
                [
                    "vâng đúng vâng đúng vâng đúng",
                    "No no that is good.",
                ]
            )
            self.prompts = []

        def transcribe(self, pcm_bytes: bytes, *, source_lang: str, initial_prompt: str = "") -> str:
            self.prompts.append(initial_prompt)
            return next(self._replies, "")

    engine = SequenceEngine()
    handle = await start_companion_server(
        host="127.0.0.1",
        port=0,
        token="secret-loop-token",
        engine=engine,
    )
    try:
        url = f"ws://127.0.0.1:{handle.port}/ws/stream?token=secret-loop-token"
        async with websockets.connect(
            url, origin="chrome-extension://abcdefghijklmnop"
        ) as ws:
            _ = await asyncio.wait_for(ws.recv(), timeout=2.0)  # ready

            # Utterance 1 -> repetition loop (should be dropped, not sent)
            for i in range(25):
                await ws.send(pack_stream_frame(1000 + i * 20, make_pcm_frame(0.3, 350.0)))
            for i in range(18):
                await ws.send(pack_stream_frame(1500 + i * 20, make_pcm_frame(0.001, 60.0)))

            # Utterance 2 -> normal speech (should stream and not inherit dropped loop prompt)
            for i in range(25):
                await ws.send(pack_stream_frame(3000 + i * 20, make_pcm_frame(0.3, 350.0)))
            for i in range(18):
                await ws.send(pack_stream_frame(3500 + i * 20, make_pcm_frame(0.001, 60.0)))

            final_raw = await asyncio.wait_for(ws.recv(), timeout=3.0)
            final_ev = json.loads(final_raw)
            assert final_ev["kind"] == "final"
            assert final_ev["originalText"] == "No no that is good."
            assert engine.prompts == ["", ""]
    finally:
        await handle.close()


@pytest.mark.asyncio
async def test_companion_health_endpoint_reports_model_and_device_without_leaking_token():
    import urllib.request

    engine = FakeTranscriptionEngine(reply_text="OK")
    secret_token = "super-secret-health-token-12345"
    handle = await start_companion_server(
        host="127.0.0.1",
        port=0,
        token=secret_token,
        engine=engine,
    )
    try:
        def _fetch_health():
            req = urllib.request.Request(
                f"http://127.0.0.1:{handle.port}/health",
                headers={"Origin": "chrome-extension://abcdefghijklmnop"},
            )
            with urllib.request.urlopen(req, timeout=2.0) as resp:
                return resp.status, resp.read().decode("utf-8")

        status, body = await asyncio.to_thread(_fetch_health)
        assert status == 200
        assert secret_token not in body
        payload = json.loads(body)
        assert payload["status"] == "ok"
        assert payload["model"] == "mock-tiny"
        assert payload["device"] == "cpu-mock"
        assert payload["computeType"] == "int8"
        assert payload["authRequired"] is True
    finally:
        await handle.close()
