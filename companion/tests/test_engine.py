import sys
from types import SimpleNamespace

from subpulse_companion.engine import FasterWhisperEngine, filter_whisper_segments


def test_filter_whisper_segments_drops_low_quality_and_joins_clean():
    segments = [
        SimpleNamespace(
            text="  Hello world.  ",
            no_speech_prob=0.10,
            avg_logprob=-0.20,
            compression_ratio=1.20,
        ),
        SimpleNamespace(
            text="Noise",
            no_speech_prob=0.72,
            avg_logprob=-0.20,
            compression_ratio=1.10,
        ),
        SimpleNamespace(
            text="Low confidence",
            no_speech_prob=0.10,
            avg_logprob=-1.40,
            compression_ratio=1.10,
        ),
        SimpleNamespace(
            text="Repetitive compression loop",
            no_speech_prob=0.10,
            avg_logprob=-0.30,
            compression_ratio=2.90,
        ),
        SimpleNamespace(
            text="   ",
            no_speech_prob=0.0,
            avg_logprob=0.0,
            compression_ratio=1.0,
        ),
        SimpleNamespace(
            text=" Next sentence. ",
            no_speech_prob=0.45,
            avg_logprob=-1.00,
            compression_ratio=2.40,
        ),
    ]

    assert filter_whisper_segments(segments) == "Hello world. Next sentence."


def test_filter_whisper_segments_handles_missing_and_none_metrics():
    segments = [
        SimpleNamespace(text="Duck typed segment"),
        SimpleNamespace(
            text="With None metrics",
            no_speech_prob=None,
            avg_logprob=None,
            compression_ratio=None,
        ),
        SimpleNamespace(text=None, no_speech_prob=0.0),
    ]

    assert filter_whisper_segments(segments) == "Duck typed segment With None metrics"


def test_faster_whisper_engine_passes_quality_thresholds_and_filters_segments(monkeypatch):
    recorded_calls = []

    class FakeFloatArray:
        def __init__(self, data):
            self.data = data

        def __truediv__(self, other):
            return FakeFloatArray([v / other for v in self.data])

    class FakeIntArray:
        def __init__(self, count):
            self.count = count

        def astype(self, _dtype):
            return FakeFloatArray([0.0] * self.count)

    fake_np = SimpleNamespace(
        int16="int16",
        float32="float32",
        frombuffer=lambda buf, dtype=None: FakeIntArray(len(buf) // 2),
    )

    class FakeWhisperModel:
        def __init__(self, model_name, device, compute_type):
            self.model_name = model_name
            self.device = device
            self.compute_type = compute_type

        def transcribe(self, audio, **kwargs):
            recorded_calls.append((audio, kwargs))
            return [
                SimpleNamespace(
                    text="Clean speech",
                    no_speech_prob=0.05,
                    avg_logprob=-0.25,
                    compression_ratio=1.1,
                ),
                SimpleNamespace(
                    text="Ghost subtitle",
                    no_speech_prob=0.72,
                    avg_logprob=-0.25,
                    compression_ratio=1.1,
                ),
            ], SimpleNamespace(language="en")

    fake_fw = SimpleNamespace(WhisperModel=FakeWhisperModel)
    monkeypatch.setitem(sys.modules, "numpy", fake_np)
    monkeypatch.setitem(sys.modules, "faster_whisper", fake_fw)

    engine = FasterWhisperEngine(model_name="tiny", device="cpu")
    result = engine.transcribe(b"\x01\x00" * 160, source_lang="en", initial_prompt="prev")

    assert result == "Clean speech"
    assert len(recorded_calls) == 1
    kwargs = recorded_calls[0][1]
    assert kwargs["beam_size"] == 1
    assert kwargs["best_of"] == 1
    assert kwargs["temperature"] == 0.0
    assert kwargs["without_timestamps"] is True
    assert kwargs["max_new_tokens"] == 128
    assert kwargs["vad_filter"] is True
    assert kwargs["vad_parameters"] == {"min_silence_duration_ms": 300, "speech_pad_ms": 120}
    assert kwargs["no_speech_threshold"] == 0.45
    assert kwargs["log_prob_threshold"] == -1.0
    assert kwargs["compression_ratio_threshold"] == 2.4
    assert kwargs["condition_on_previous_text"] is False
    assert kwargs["initial_prompt"] == "prev"


def test_faster_whisper_engine_falls_back_to_cpu_when_cuda_dll_missing_in_auto_mode(monkeypatch):
    import subpulse_companion.engine as engine_mod

    attempted = []
    fake_np = SimpleNamespace(int16="int16", float32="float32")

    class FlakyCudaWhisperModel:
        def __init__(self, model_name, device, compute_type):
            attempted.append((model_name, device, compute_type))
            if device == "cuda":
                raise RuntimeError("Library cublas64_12.dll is not found or cannot be loaded")

    monkeypatch.setitem(sys.modules, "numpy", fake_np)
    monkeypatch.setitem(
        sys.modules,
        "faster_whisper",
        SimpleNamespace(WhisperModel=FlakyCudaWhisperModel),
    )
    monkeypatch.setattr(engine_mod, "_detect_cuda_available", lambda: True)

    eng = FasterWhisperEngine(model_name="small", device="auto")
    assert eng.device == "cpu"
    assert eng.compute_type == "int8"
    assert attempted == [
        ("small", "cuda", "int8_float16"),
        ("small", "cpu", "int8"),
    ]
