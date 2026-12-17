import json
import struct
from typing import Optional, Tuple


HEADER_FORMAT = "<Q"
HEADER_SIZE = struct.calcsize(HEADER_FORMAT)


def decode_pcm_frame(frame: bytes) -> Tuple[int, bytes]:
    """Decode a binary WS frame containing [uint64_le capturedAtMs][Int16 PCM bytes]."""
    if len(frame) < HEADER_SIZE:
        raise ValueError(
            f"Binary frame too short: expected >= {HEADER_SIZE} bytes, got {len(frame)}"
        )
    pcm_bytes = frame[HEADER_SIZE:]
    if len(pcm_bytes) % 2 != 0:
        raise ValueError(
            f"PCM payload byte length must be even Int16 samples, got {len(pcm_bytes)}"
        )
    (captured_at_ms,) = struct.unpack_from(HEADER_FORMAT, frame, 0)
    return int(captured_at_ms), pcm_bytes


def encode_event(
    *,
    kind: str,
    original_text: str,
    translated_text: str = "",
    inference_ms: Optional[int] = None,
    captured_at_ms: Optional[int] = None,
) -> str:
    payload = {
        "kind": kind,
        "originalText": original_text,
        "translatedText": translated_text,
        "inferenceMs": inference_ms,
        "capturedAtMs": captured_at_ms,
    }
    return json.dumps(payload, ensure_ascii=False)
