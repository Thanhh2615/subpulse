import time
from typing import Iterable, List, Optional, Protocol


def _coerce_segment_metric(seg: object, attr: str, default: float = 0.0) -> float:
    raw = getattr(seg, attr, default)
    return default if raw is None else float(raw)


def filter_whisper_segments(
    segments: Iterable[object],
    *,
    max_no_speech_prob: float = 0.45,
    min_avg_logprob: float = -1.0,
    max_compression_ratio: float = 2.4,
) -> str:
    """Drop Whisper segments failing confidence/silence/compression gates and join clean text."""
    parts: List[str] = []
    for seg in segments:
        raw_text = getattr(seg, "text", "")
        text = raw_text.strip() if isinstance(raw_text, str) else ""
        if not text:
            continue
        if _coerce_segment_metric(seg, "no_speech_prob") > max_no_speech_prob:
            continue
        if _coerce_segment_metric(seg, "avg_logprob") < min_avg_logprob:
            continue
        if _coerce_segment_metric(seg, "compression_ratio") > max_compression_ratio:
            continue
        parts.append(text)
    return " ".join(parts)


class TranscriptionEngine(Protocol):
    device: str
    compute_type: str
    model_name: str

    def transcribe(
        self,
        pcm_bytes: bytes,
        *,
        source_lang: str,
        initial_prompt: str = "",
    ) -> str:
        ...


class FakeTranscriptionEngine:
    """Deterministic engine for offline tests without downloading Whisper weights."""

    def __init__(self, reply_text: str = "Test subtitle line.") -> None:
        self.device = "cpu-mock"
        self.compute_type = "int8"
        self.model_name = "mock-tiny"
        self._reply_text = reply_text

    def transcribe(
        self,
        pcm_bytes: bytes,
        *,
        source_lang: str,
        initial_prompt: str = "",
    ) -> str:
        if not pcm_bytes:
            return ""
        return self._reply_text


def _detect_cuda_available() -> bool:
    try:
        import ctranslate2  # type: ignore

        return ctranslate2.get_cuda_device_count() > 0
    except Exception:
        return False


class FasterWhisperEngine:
    """Preloaded Faster-Whisper inference engine tuned for sub-second streaming segments."""

    def __init__(self, model_name: str = "small", device: str = "auto") -> None:
        try:
            import numpy as np  # type: ignore
            from faster_whisper import WhisperModel  # type: ignore
        except ImportError as exc:
            raise RuntimeError(
                "[SubPulse:Companion] faster-whisper and numpy are required. Install extra [whisper] or run start-companion.ps1."
            ) from exc

        self._np = np
        resolved_device = (
            "cuda" if (device == "auto" and _detect_cuda_available()) else ("cpu" if device == "auto" else device)
        )
        compute = "int8_float16" if resolved_device == "cuda" else "int8"

        self.device = resolved_device
        self.compute_type = compute
        self.model_name = model_name

        print(
            f"[SubPulse:Companion] Loading Whisper model '{model_name}' on {resolved_device}/{compute} "
            "(first run downloads weights from HuggingFace)...",
            flush=True,
        )
        t0 = time.monotonic()
        try:
            self._model = WhisperModel(model_name, device=resolved_device, compute_type=compute)
        except Exception as exc:
            if device == "auto" and resolved_device == "cuda":
                print(
                    f"[SubPulse:Companion] CUDA initialization failed ({exc}); falling back to CPU (int8)...",
                    flush=True,
                )
                self.device = "cpu"
                self.compute_type = "int8"
                self._model = WhisperModel(model_name, device="cpu", compute_type="int8")
            else:
                raise
        elapsed_ms = int((time.monotonic() - t0) * 1000)
        print(
            f"[SubPulse:Companion] Model ready ({model_name} on {self.device}/{self.compute_type}) in {elapsed_ms}ms",
            flush=True,
        )

    def transcribe(
        self,
        pcm_bytes: bytes,
        *,
        source_lang: str,
        initial_prompt: str = "",
    ) -> str:
        if not pcm_bytes:
            return ""
        audio_i16 = self._np.frombuffer(pcm_bytes, dtype=self._np.int16)
        audio_f32 = audio_i16.astype(self._np.float32) / 32768.0
        lang_arg: Optional[str] = None if (not source_lang or source_lang == "auto") else source_lang

        segments, _info = self._model.transcribe(
            audio_f32,
            language=lang_arg,
            beam_size=1,
            best_of=1,
            temperature=0.0,
            without_timestamps=True,
            max_new_tokens=128,
            vad_filter=True,
            vad_parameters={"min_silence_duration_ms": 300, "speech_pad_ms": 120},
            no_speech_threshold=0.45,
            log_prob_threshold=-1.0,
            compression_ratio_threshold=2.4,
            condition_on_previous_text=False,
            initial_prompt=initial_prompt or None,
        )
        return filter_whisper_segments(segments)
