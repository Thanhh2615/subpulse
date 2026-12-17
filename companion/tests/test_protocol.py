import json
import struct
import pytest

from subpulse_companion.protocol import decode_pcm_frame, encode_event


def test_decode_pcm_frame_parses_uint64_timestamp_and_int16_payload():
    captured_ms = 1_765_432_100_123
    pcm = struct.pack("<4h", 0, 500, -500, 12000)
    packet = struct.pack("<Q", captured_ms) + pcm

    decoded_ts, decoded_pcm = decode_pcm_frame(packet)
    assert decoded_ts == captured_ms
    assert decoded_pcm == pcm


def test_decode_pcm_frame_rejects_short_or_odd_byte_frames():
    with pytest.raises(ValueError):
        decode_pcm_frame(b"\x01\x02\x03")

    with pytest.raises(ValueError):
        decode_pcm_frame(struct.pack("<Q", 1000) + b"\x01\x02\x03")


def test_encode_event_outputs_valid_json_payload():
    raw = encode_event(
        kind="final",
        original_text="Hold the line",
        translated_text="",
        inference_ms=145,
        captured_at_ms=9000,
    )
    parsed = json.loads(raw)
    assert parsed == {
        "kind": "final",
        "originalText": "Hold the line",
        "translatedText": "",
        "inferenceMs": 145,
        "capturedAtMs": 9000,
    }
