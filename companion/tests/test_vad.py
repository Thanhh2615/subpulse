import math
import struct
import sys

import subpulse_companion.vad as vad_module
from subpulse_companion.vad import (
    SileroVerifiedVad,
    StreamingEnergyVad,
    create_streaming_vad,
)


def make_pcm_frame(amplitude: float, freq_hz: float, sample_rate: int = 16000, samples: int = 320) -> bytes:
    vals = [
        int(round(math.sin((2.0 * math.pi * freq_hz * i) / sample_rate) * amplitude * 32767))
        for i in range(samples)
    ]
    return struct.pack(f"<{samples}h", *vals)


def test_vad_suppresses_steady_noise_and_flushes_speech_on_pause():
    vad = StreamingEnergyVad(pause_ms=320, max_segment_ms=2400, pre_roll_ms=120, min_speech_ms=220)

    # 800ms low background hum
    for i in range(40):
        assert vad.push_frame(make_pcm_frame(0.006, 60.0), i * 20) is None

    # 500ms speech
    for i in range(25):
        assert vad.push_frame(make_pcm_frame(0.3, 350.0), 800 + i * 20) is None

    # 320ms silence flush
    seg = None
    for i in range(16):
        seg = vad.push_frame(make_pcm_frame(0.001, 60.0), 1300 + i * 20)
        if seg is not None:
            break

    assert seg is not None
    assert seg.reason == "pause"
    assert seg.duration_ms >= 580
    assert seg.captured_at_ms <= 800


def test_vad_splits_continuous_speech_near_energy_valley():
    vad = StreamingEnergyVad(pause_ms=320, max_segment_ms=2400, overlap_ms=200)

    split_seg = None
    for i in range(140):
        amp = 0.015 if 102 <= i <= 106 else 0.3
        seg = vad.push_frame(make_pcm_frame(amp, 350.0), i * 20)
        if seg is not None:
            split_seg = seg
            break

    assert split_seg is not None
    assert split_seg.reason == "max-valley"
    assert 1800 <= split_seg.duration_ms <= 2440


def test_create_streaming_vad_falls_back_to_energy_vad_when_silero_missing(
    monkeypatch, capsys
):
    monkeypatch.setitem(sys.modules, "silero_vad", None)
    monkeypatch.setattr(vad_module, "_silero_fallback_logged", False)

    vad1 = create_streaming_vad(pause_ms=320)
    vad2 = create_streaming_vad(prefer_silero=True, max_segment_ms=2000)
    vad3 = create_streaming_vad(prefer_silero=False)

    assert type(vad1) is StreamingEnergyVad
    assert type(vad2) is StreamingEnergyVad
    assert type(vad3) is StreamingEnergyVad
    assert not isinstance(vad1, SileroVerifiedVad)

    out = capsys.readouterr().out
    expected_msg = "[SubPulse:Companion] Using energy VAD (silero-vad optional package not installed)"
    assert out.count(expected_msg) == 1


def test_silero_verified_vad_rejects_non_speech_music_and_keeps_speech():
    probs = iter([0.12, 0.88])
    calls = []

    def mock_verifier(pcm_bytes: bytes) -> float:
        calls.append(len(pcm_bytes))
        return next(probs)

    vad = SileroVerifiedVad(
        speech_verifier=mock_verifier,
        speech_prob_threshold=0.35,
        pause_ms=320,
        min_speech_ms=220,
    )

    # 1. Non-speech music segment (500ms high energy + 320ms silence) -> rejected (prob=0.12)
    emitted_music = None
    for i in range(25):
        assert vad.push_frame(make_pcm_frame(0.3, 440.0), i * 20) is None
    for i in range(16):
        seg = vad.push_frame(make_pcm_frame(0.001, 60.0), 500 + i * 20)
        if seg is not None:
            emitted_music = seg
            break
    assert emitted_music is None
    assert len(calls) == 1

    # 2. Real speech segment after music -> accepted (prob=0.88)
    emitted_speech = None
    for i in range(25):
        assert vad.push_frame(make_pcm_frame(0.3, 350.0), 2000 + i * 20) is None
    for i in range(16):
        seg = vad.push_frame(make_pcm_frame(0.001, 60.0), 2500 + i * 20)
        if seg is not None:
            emitted_speech = seg
            break
    assert emitted_speech is not None
    assert emitted_speech.reason == "pause"
    assert len(calls) == 2
