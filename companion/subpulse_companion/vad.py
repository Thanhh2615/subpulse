from dataclasses import dataclass
import math
import struct
from typing import Callable, List, Optional, Tuple


FRAME_SAMPLES = 320
FRAME_BYTES = FRAME_SAMPLES * 2


@dataclass(frozen=True)
class VadSegment:
    pcm_bytes: bytes
    duration_ms: int
    captured_at_ms: int
    reason: str


@dataclass(frozen=True)
class _BufferedFrame:
    pcm_bytes: bytes
    rms: float
    captured_at_ms: int


def _measure_pcm(pcm_bytes: bytes) -> Tuple[float, float]:
    count = len(pcm_bytes) // 2
    if count == 0:
        return 0.0, 0.0
    samples = struct.unpack_from(f"<{count}h", pcm_bytes, 0)
    sum_sq = 0.0
    crossings = 0
    prev_sign = samples[0] >= 0
    for idx, val in enumerate(samples):
        norm = val / 32768.0
        sum_sq += norm * norm
        sign = val >= 0
        if idx > 0 and sign != prev_sign:
            crossings += 1
        prev_sign = sign
    zcr = crossings / (count - 1) if count > 1 else 0.0
    return math.sqrt(sum_sq / count), zcr


class StreamingEnergyVad:
    """Streaming 16kHz Int16 energy VAD with pre-roll and low-energy valley splitting."""

    def __init__(
        self,
        *,
        frame_ms: int = 20,
        pre_roll_ms: int = 120,
        pause_ms: int = 320,
        max_segment_ms: int = 2400,
        min_speech_ms: int = 220,
        overlap_ms: int = 200,
        onset_frames: int = 2,
    ) -> None:
        self._frame_ms = max(10, frame_ms)
        self._pre_roll_frames = max(0, round(pre_roll_ms / self._frame_ms))
        self._pause_frames_limit = max(3, round(pause_ms / self._frame_ms))
        self._max_segment_frames = max(20, round(max_segment_ms / self._frame_ms))
        self._min_speech_frames = max(2, round(min_speech_ms / self._frame_ms))
        self._overlap_frames = max(0, round(overlap_ms / self._frame_ms))
        self._onset_target = max(1, onset_frames)

        self._noise_floor_rms = 0.008
        self._pre_roll: List[_BufferedFrame] = []
        self._onset_buffer: List[_BufferedFrame] = []
        self._active_frames: List[_BufferedFrame] = []
        self._in_speech = False
        self._silence_frames = 0
        self._active_voiced_frames = 0
        self._continued_from_split = False

    def _clear_speech(self) -> None:
        self._onset_buffer.clear()
        self._active_frames.clear()
        self._in_speech = False
        self._silence_frames = 0
        self._active_voiced_frames = 0
        self._continued_from_split = False

    def _is_voiced(self, rms: float, zcr: float) -> bool:
        threshold = max(0.016, self._noise_floor_rms * 2.5)
        if rms < threshold:
            return False
        if zcr < 0.01 and rms < threshold * 1.8:
            return False
        return True

    def _build_segment(self, frames: List[_BufferedFrame], reason: str) -> VadSegment:
        pcm_bytes = b"".join(f.pcm_bytes for f in frames)
        captured_at_ms = frames[0].captured_at_ms if frames else 0
        return VadSegment(
            pcm_bytes=pcm_bytes,
            duration_ms=len(frames) * self._frame_ms,
            captured_at_ms=captured_at_ms,
            reason=reason,
        )

    def _emit_valley_split(self) -> VadSegment:
        total = len(self._active_frames)
        min_idx = min(total - 1, max(int(total * 0.65), self._min_speech_frames))
        max_idx = max(min_idx, total - max(2, self._overlap_frames // 2))

        valley_idx = max_idx
        lowest_rms = float("inf")
        for idx in range(min_idx, max_idx + 1):
            rms = self._active_frames[idx].rms
            if rms < lowest_rms:
                lowest_rms = rms
                valley_idx = idx

        head = self._active_frames[: valley_idx + 1]
        overlap_start = max(0, valley_idx + 1 - self._overlap_frames)
        carried = list(self._active_frames[overlap_start:])

        segment = self._build_segment(head, "max-valley")
        self._active_frames = carried
        self._silence_frames = 0
        self._active_voiced_frames = len(carried)
        self._continued_from_split = True
        return segment

    def push_frame(self, pcm_bytes: bytes, captured_at_ms: int) -> Optional[VadSegment]:
        rms, zcr = _measure_pcm(pcm_bytes)
        frame = _BufferedFrame(pcm_bytes=pcm_bytes, rms=rms, captured_at_ms=captured_at_ms)
        voiced = self._is_voiced(rms, zcr)

        if not self._in_speech:
            if not voiced:
                self._noise_floor_rms = min(
                    0.035,
                    max(0.004, self._noise_floor_rms * 0.96 + min(rms, 0.04) * 0.04),
                )
                if self._onset_buffer:
                    self._pre_roll.extend(self._onset_buffer)
                    self._onset_buffer.clear()
                self._pre_roll.append(frame)
                if self._pre_roll_frames <= 0:
                    self._pre_roll.clear()
                elif len(self._pre_roll) > self._pre_roll_frames:
                    self._pre_roll = self._pre_roll[-self._pre_roll_frames :]
                return None

            self._onset_buffer.append(frame)
            if len(self._onset_buffer) < self._onset_target:
                return None

            self._in_speech = True
            self._silence_frames = 0
            self._continued_from_split = False
            self._active_frames = [*self._pre_roll, *self._onset_buffer]
            self._active_voiced_frames = len(self._onset_buffer)
            self._pre_roll.clear()
            self._onset_buffer.clear()
            return None

        self._active_frames.append(frame)
        if voiced:
            self._silence_frames = 0
            self._active_voiced_frames += 1
        else:
            self._silence_frames += 1

        if self._silence_frames >= self._pause_frames_limit:
            trim_count = max(0, self._silence_frames - 2)
            end_idx = max(0, len(self._active_frames) - trim_count)
            speech_frames = self._active_frames[:end_idx]
            enough = self._active_voiced_frames >= self._min_speech_frames or (
                self._continued_from_split
                and len(speech_frames) >= max(2, self._overlap_frames)
            )
            tail = (
                self._active_frames[-self._pre_roll_frames :]
                if self._pre_roll_frames > 0
                else []
            )
            self._clear_speech()
            self._pre_roll = list(tail)
            if not enough or not speech_frames:
                return None
            return self._build_segment(speech_frames, "pause")

        if len(self._active_frames) >= self._max_segment_frames:
            return self._emit_valley_split()

        return None

    def update_timing(
        self,
        *,
        pause_ms: Optional[int] = None,
        max_segment_ms: Optional[int] = None,
    ) -> None:
        if pause_ms is not None:
            clamped_pause = max(180, min(1200, int(pause_ms)))
            self._pause_frames_limit = max(3, round(clamped_pause / self._frame_ms))
        if max_segment_ms is not None:
            clamped_max = max(1200, min(4500, int(max_segment_ms)))
            self._max_segment_frames = max(20, round(clamped_max / self._frame_ms))

    def get_active_speech_snapshot(self, min_duration_ms: int = 650) -> Optional[VadSegment]:
        if not self._in_speech or not self._active_frames:
            return None
        if self._active_voiced_frames < self._min_speech_frames:
            return None
        duration_ms = len(self._active_frames) * self._frame_ms
        if duration_ms < max(200, min_duration_ms):
            return None
        return self._build_segment(list(self._active_frames), "interim")

    def reset(self) -> None:
        self._pre_roll.clear()
        self._clear_speech()
        self._noise_floor_rms = 0.008


_silero_fallback_logged = False


def _log_energy_vad_fallback_once() -> None:
    global _silero_fallback_logged
    if not _silero_fallback_logged:
        _silero_fallback_logged = True
        print(
            "[SubPulse:Companion] Using energy VAD (silero-vad optional package not installed)"
        )


def _build_silero_verifier() -> Optional[Callable[[bytes], float]]:
    try:
        import numpy as np  # type: ignore
        from silero_vad import load_silero_vad  # type: ignore
    except ImportError:
        return None

    try:
        import torch  # type: ignore
    except ImportError:
        torch = None

    try:
        model = load_silero_vad(onnx=True)
    except Exception:
        return None

    window_samples = 512

    def verify(pcm_bytes: bytes) -> float:
        if not pcm_bytes:
            return 0.0
        audio_f32 = np.frombuffer(pcm_bytes, dtype=np.int16).astype(np.float32) / 32768.0
        if audio_f32.size == 0:
            return 0.0
        if hasattr(model, "reset_states"):
            model.reset_states()
        max_prob = 0.0
        for start in range(0, audio_f32.size, window_samples):
            chunk = audio_f32[start : start + window_samples]
            if chunk.size < window_samples:
                chunk = np.pad(chunk, (0, window_samples - chunk.size))
            model_input = torch.from_numpy(chunk) if torch is not None else chunk
            raw = model(model_input, 16000)
            prob = float(raw.item()) if hasattr(raw, "item") else float(raw)
            if prob > max_prob:
                max_prob = prob
        return max_prob

    return verify


class SileroVerifiedVad(StreamingEnergyVad):
    """Energy VAD gated by an optional Silero ONNX (or custom) speech verifier."""

    def __init__(
        self,
        *,
        speech_verifier: Optional[Callable[[bytes], float]] = None,
        speech_prob_threshold: float = 0.35,
        frame_ms: int = 20,
        pre_roll_ms: int = 120,
        pause_ms: int = 320,
        max_segment_ms: int = 2400,
        min_speech_ms: int = 220,
        overlap_ms: int = 200,
        onset_frames: int = 2,
    ) -> None:
        super().__init__(
            frame_ms=frame_ms,
            pre_roll_ms=pre_roll_ms,
            pause_ms=pause_ms,
            max_segment_ms=max_segment_ms,
            min_speech_ms=min_speech_ms,
            overlap_ms=overlap_ms,
            onset_frames=onset_frames,
        )
        self._speech_prob_threshold = speech_prob_threshold
        self._speech_verifier = (
            speech_verifier if speech_verifier is not None else _build_silero_verifier()
        )

    def push_frame(self, pcm_bytes: bytes, captured_at_ms: int) -> Optional[VadSegment]:
        segment = super().push_frame(pcm_bytes, captured_at_ms)
        if segment is None or self._speech_verifier is None:
            return segment
        if self._speech_verifier(segment.pcm_bytes) < self._speech_prob_threshold:
            return None
        return segment

    def get_active_speech_snapshot(self, min_duration_ms: int = 650) -> Optional[VadSegment]:
        snapshot = super().get_active_speech_snapshot(min_duration_ms=min_duration_ms)
        if snapshot is None or self._speech_verifier is None:
            return snapshot
        if self._speech_verifier(snapshot.pcm_bytes) < self._speech_prob_threshold:
            return None
        return snapshot


def create_streaming_vad(*, prefer_silero: bool = True, **kwargs) -> StreamingEnergyVad:
    """Create a streaming VAD, falling back to energy VAD if silero-vad is unavailable."""
    speech_verifier = kwargs.pop("speech_verifier", None)
    speech_prob_threshold = kwargs.pop("speech_prob_threshold", 0.35)

    if not prefer_silero:
        return StreamingEnergyVad(**kwargs)

    if speech_verifier is not None:
        return SileroVerifiedVad(
            speech_verifier=speech_verifier,
            speech_prob_threshold=speech_prob_threshold,
            **kwargs,
        )

    try:
        import silero_vad  # noqa: F401
    except ImportError:
        _log_energy_vad_fallback_once()
        return StreamingEnergyVad(**kwargs)

    verifier = _build_silero_verifier()
    if verifier is None:
        _log_energy_vad_fallback_once()
        return StreamingEnergyVad(**kwargs)

    return SileroVerifiedVad(
        speech_verifier=verifier,
        speech_prob_threshold=speech_prob_threshold,
        **kwargs,
    )
