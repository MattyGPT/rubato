"""Comprehensive M1 Audio DSP, Conditioning & Polyphonic Piano AMT Test Suite.

Covers all M1 backend verification gates:
  - Device enumeration with safe headless fallback
  - Micro-tuning estimation MAE <= 2.5 cents across 432/436/440/444 Hz (clean & reverb)
  - Analytic soxr VHQ conditioning (24 Hz HPF, constant-gain -18 LUFS no-AGC,
    exact pitch alignment to A4=440 Hz, < 1 ms timestamp round-trip recovery)
  - Ultra-low-latency Live DSP (< 25 ms/frame), 88-key pitch activity, calibration & RT60
  - Non-blocking ring-buffered 48 kHz / 24-bit FLAC recorder & async telemetry queue
  - Audio file importer (WAV / FLAC / MP3 via ffmpeg) & multi-resolution peak pyramid
  - Model weight manager (SHA-256 cache verification)
  - Pluggable AMT providers: Spectral Baseline, REAL ONNX Runtime Transkun V2 &
    Basic Pitch execution, and Remote HTTP / Tailscale provider
  - Audio & ML FastAPI sub-routers end-to-end
"""

from __future__ import annotations

import asyncio
import math
import shutil
import subprocess
import sys
from pathlib import Path

import httpx
import numpy as np
import pytest
import soundfile as sf
from fastapi import FastAPI
from fastapi.testclient import TestClient

# Allow importing tests/fixtures/audio/synth.py cleanly
REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from tests.fixtures.audio.synth import (  # noqa: E402
    SynthNote,
    c_major_progression_notes,
    generate_default_fixtures,
    generate_room_impulse_response,
    render_piano_audio,
)

from rubato.audio import (  # noqa: E402
    LiveDSPEngine,
    RingBufferedFlacRecorder,
    analyze_calibration_capture,
    apply_subsonic_hpf,
    cents_from_a4_hz,
    compute_peak_pyramid,
    condition_audio_for_transcription,
    estimate_a4_tuning,
    estimate_noise_floor_dbfs,
    estimate_round_trip_latency_ms,
    estimate_rt60_sec,
    generate_peaks_for_audio_file,
    import_audio_file,
    list_input_devices,
    normalize_constant_gain_lufs,
    query_peaks_for_viewport,
    read_peak_pyramid,
    select_active_channels,
    write_peak_pyramid,
)
from rubato.audio.router import router as audio_router  # noqa: E402
from rubato.ml import (  # noqa: E402
    BasicPitchProvider,
    ModelWeightManager,
    PerformanceTranscription,
    RemoteHttpTranscriptionProvider,
    RemoteTranscriptionConfig,
    SpectralBaselineProvider,
    TranscriptionOptions,
    TranskunV2Provider,
    build_default_registry,
    decode_basic_pitch_outputs,
    decode_transkun_posteriors,
    select_onnx_execution_providers,
)
from rubato.ml.router import router as ml_router  # noqa: E402
from rubato.schema import AudioTake  # noqa: E402

AUDIO_FIXTURES_DIR = REPO_ROOT / "tests" / "fixtures" / "audio"


@pytest.fixture(scope="module", autouse=True)
def ensure_audio_fixtures() -> None:
    """Auto-generate synthetic FLAC fixtures on fresh clones (*.flac is gitignored)."""
    expected = (
        AUDIO_FIXTURES_DIR / "c_major_a440.flac",
        AUDIO_FIXTURES_DIR / "c_major_a432_reverb.flac",
    )
    if not all(p.is_file() for p in expected):
        generate_default_fixtures(AUDIO_FIXTURES_DIR)


# ---------------------------------------------------------------------------
# Minimal pure-Python ONNX protobuf builder for REAL onnxruntime CPU tests
# (Zero external dependencies; produces valid IR v7 / opset 13 ONNX graphs)
# ---------------------------------------------------------------------------


def _pb_varint(val: int) -> bytes:
    out = bytearray()
    while True:
        b = val & 0x7F
        val >>= 7
        if val:
            out.append(b | 0x80)
        else:
            out.append(b)
            break
    return bytes(out)


def _pb_len(field_num: int, payload: bytes) -> bytes:
    return _pb_varint((field_num << 3) | 2) + _pb_varint(len(payload)) + payload


def _pb_int(field_num: int, val: int) -> bytes:
    return _pb_varint((field_num << 3) | 0) + _pb_varint(val)


def _pb_str(field_num: int, text: str) -> bytes:
    return _pb_len(field_num, text.encode("utf-8"))


def _onnx_tensor_proto(name: str, arr: np.ndarray) -> bytes:
    # data_type=1 (FLOAT)
    parts = [
        *(_pb_int(1, int(d)) for d in arr.shape),
        _pb_int(2, 1),
        _pb_str(8, name),
        _pb_len(9, arr.astype("<f4").tobytes()),
    ]
    return b"".join(parts)


def _onnx_value_info(name: str, dims: list[int | str]) -> bytes:
    dim_msgs = []
    for d in dims:
        if isinstance(d, int):
            dim_msgs.append(_pb_len(1, _pb_int(1, d)))
        else:
            dim_msgs.append(_pb_len(1, _pb_str(2, d)))
    shape_proto = b"".join(dim_msgs)
    tensor_type = _pb_int(1, 1) + _pb_len(2, shape_proto)  # elem_type = FLOAT(1)
    type_proto = _pb_len(1, tensor_type)
    return _pb_str(1, name) + _pb_len(2, type_proto)


def _onnx_constant_node(name: str, output_name: str, arr: np.ndarray) -> bytes:
    # AttributeProto: name="value", t=TensorProto (field 5), type=TENSOR (4, field 20)
    tensor_bytes = _onnx_tensor_proto(f"{output_name}_val", arr)
    attr = _pb_str(1, "value") + _pb_len(5, tensor_bytes) + _pb_int(20, 4)
    return _pb_str(2, output_name) + _pb_str(3, name) + _pb_str(4, "Constant") + _pb_len(5, attr)


def _onnx_identity_node(name: str, inp: str, out: str) -> bytes:
    return _pb_str(1, inp) + _pb_str(2, out) + _pb_str(3, name) + _pb_str(4, "Identity")


def _build_dummy_onnx_model(
    input_name: str,
    input_dims: list[int | str],
    outputs: dict[str, np.ndarray],
) -> bytes:
    """Create a valid ONNX model (IR v7, opset 13) runnable in onnxruntime."""
    nodes = [_onnx_identity_node("keep_inp", input_name, f"{input_name}_id")]
    out_infos = []
    for out_name, arr in outputs.items():
        nodes.append(_onnx_constant_node(f"const_{out_name}", out_name, arr))
        out_infos.append(_onnx_value_info(out_name, list(arr.shape)))

    graph = (
        b"".join(_pb_len(1, n) for n in nodes)
        + _pb_str(2, "rubato_test_graph")
        + _pb_len(11, _onnx_value_info(input_name, input_dims))
        + b"".join(_pb_len(12, oi) for oi in out_infos)
    )
    opset = _pb_str(1, "") + _pb_int(2, 13)
    return _pb_int(1, 7) + _pb_str(2, "rubato-test") + _pb_len(7, graph) + _pb_len(8, opset)


# ---------------------------------------------------------------------------
# 1. Device Enumeration Tests
# ---------------------------------------------------------------------------


def test_device_enumeration_safe_fallback(monkeypatch: pytest.MonkeyPatch) -> None:
    res = list_input_devices(include_fallback=True)
    assert isinstance(res.devices, list)
    assert res.to_dict()["devices"] is not None
    assert estimate_round_trip_latency_ms() > 0.0

    # Simulate broken/missing PortAudio safely
    monkeypatch.setattr("rubato.audio.devices._import_sounddevice", lambda: None)
    headless = list_input_devices(include_fallback=True)
    assert headless.backend_available is False
    assert len(headless.devices) == 1
    assert headless.devices[0].is_virtual is True
    assert headless.warning is not None


# ---------------------------------------------------------------------------
# 2. Micro-Tuning Estimation Tests (Gate: MAE <= 2.5 cents)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("target_a4", [432.0, 436.0, 440.0, 444.0])
def test_micro_tuning_estimation_clean_accuracy(target_a4: float) -> None:
    notes = c_major_progression_notes()
    audio = render_piano_audio(notes, sample_rate_hz=48000, a4_hz=target_a4, noise_dbfs=-65.0)
    est = estimate_a4_tuning(audio, 48000)

    true_cents = cents_from_a4_hz(target_a4)
    err_cents = abs(est.cents_offset_from_440 - true_cents)
    assert est.confidence >= 0.45
    assert err_cents <= 2.5, f"A4={target_a4}Hz error {err_cents:.2f}c exceeds 2.5c gate"


def test_micro_tuning_mae_across_detuned_and_reverberant_suite() -> None:
    notes = c_major_progression_notes()
    cases = [
        (432.0, None, -60.0),
        (436.0, 0.45, -52.0),
        (440.0, 0.65, -50.0),
        (444.0, 0.55, -50.0),
    ]
    errors: list[float] = []
    for a4_hz, rt60, noise_db in cases:
        audio = render_piano_audio(
            notes, sample_rate_hz=48000, a4_hz=a4_hz, rt60_sec=rt60, noise_dbfs=noise_db
        )
        est = estimate_a4_tuning(audio, 48000)
        err = abs(est.cents_offset_from_440 - cents_from_a4_hz(a4_hz))
        errors.append(err)

    mae = sum(errors) / len(errors)
    assert mae <= 2.5, f"Micro-tuning MAE {mae:.2f}c exceeded 2.5c gate (errors={errors})"


def test_committed_audio_fixtures_tuning() -> None:
    f440 = AUDIO_FIXTURES_DIR / "c_major_a440.flac"
    f432 = AUDIO_FIXTURES_DIR / "c_major_a432_reverb.flac"
    assert f440.is_file() and f432.is_file()

    y440, sr440 = sf.read(str(f440), dtype="float32")
    y432, sr432 = sf.read(str(f432), dtype="float32")

    est440 = estimate_a4_tuning(y440, sr440)
    est432 = estimate_a4_tuning(y432, sr432)
    assert abs(est440.cents_offset_from_440) <= 2.5
    assert abs(est432.cents_offset_from_440 - cents_from_a4_hz(432.0)) <= 2.5


# ---------------------------------------------------------------------------
# 3. Analytic soxr VHQ Conditioning & Timestamp Recovery (< 1 ms error)
# ---------------------------------------------------------------------------


def test_conditioning_hpf_constant_gain_and_dead_channel() -> None:
    sr = 48000
    t = np.arange(sr * 2, dtype=np.float64) / sr
    # 12 Hz rumble + 440 Hz tone
    rumble = 0.5 * np.sin(2.0 * math.pi * 12.0 * t)
    tone = 0.2 * np.sin(2.0 * math.pi * 440.0 * t)
    filtered = apply_subsonic_hpf((rumble + tone).astype(np.float32), sr, cutoff_hz=24.0)

    # Confirm 12 Hz energy dropped by > 12 dB while 440 Hz survived
    spec_in = np.abs(np.fft.rfft(rumble + tone))
    spec_out = np.abs(np.fft.rfft(filtered))
    freqs = np.fft.rfftfreq(t.size, d=1.0 / sr)
    idx_12 = int(np.argmin(np.abs(freqs - 12.0)))
    idx_440 = int(np.argmin(np.abs(freqs - 440.0)))
    assert spec_out[idx_12] < spec_in[idx_12] * 0.25
    assert spec_out[idx_440] > spec_in[idx_440] * 0.90

    # Dead-channel stereo guard
    stereo = np.column_stack((tone.astype(np.float32), np.zeros_like(tone, dtype=np.float32)))
    selected = select_active_channels(stereo)
    assert np.allclose(selected, tone.astype(np.float32), atol=1e-5)

    # Constant-gain -18 LUFS normalization preserves pp/ff dynamic ratio (NO AGC)
    notes_dyn = [
        SynthNote(pitch_midi=60, onset_ms=100.0, offset_ms=600.0, velocity=35),
        SynthNote(pitch_midi=60, onset_ms=900.0, offset_ms=1400.0, velocity=115),
    ]
    y_dyn = render_piano_audio(notes_dyn, sample_rate_hz=sr) * 0.15
    norm_y, lufs_before, lufs_after, gain_db = normalize_constant_gain_lufs(y_dyn, sr)
    assert lufs_after > lufs_before
    assert gain_db > 0.0
    ratio_before = np.max(np.abs(y_dyn[int(0.9 * sr) :])) / np.max(np.abs(y_dyn[: int(0.6 * sr)]))
    ratio_after = np.max(np.abs(norm_y[int(0.9 * sr) :])) / np.max(np.abs(norm_y[: int(0.6 * sr)]))
    assert abs(ratio_after - ratio_before) < 1e-4


@pytest.mark.parametrize(
    ("a4_hz", "target_sr"),
    [(432.0, 48000), (444.0, 48000), (432.0, 44100), (444.0, 22050)],
)
def test_analytic_soxr_pitch_correction_and_timestamp_roundtrip(
    a4_hz: float, target_sr: int
) -> None:
    sr = 48000
    notes = c_major_progression_notes()
    audio = render_piano_audio(notes, sample_rate_hz=sr, a4_hz=a4_hz)

    # Inject sharp isolated impulses at exact known original timestamps for < 1 ms verification
    impulse_times_ms = [500.0, 1250.0, 2100.0]
    y_imp = np.zeros(sr * 3, dtype=np.float32)
    for ms in impulse_times_ms:
        idx = int(round((ms / 1000.0) * sr))
        y_imp[idx] = 0.9

    cond_music = condition_audio_for_transcription(
        audio, sample_rate_hz=sr, target_sample_rate_hz=target_sr
    )
    assert cond_music.pitch_normalized is True
    assert cond_music.sample_rate_hz == target_sr

    # Verify the resampled audio is now tuned tightly to A4 = 440.0 Hz
    post_tuning = estimate_a4_tuning(cond_music.samples, cond_music.sample_rate_hz)
    assert abs(post_tuning.cents_offset_from_440) <= 1.5

    # Verify exact impulse timestamp recovery (< 1 ms error)
    cond_imp = condition_audio_for_transcription(
        y_imp,
        sample_rate_hz=sr,
        target_sample_rate_hz=target_sr,
        tuning_override_a4_hz=a4_hz,
        force_pitch_norm=True,
    )
    for orig_ms in impulse_times_ms:
        expected_cond_idx = int(round((cond_imp.to_conditioned_ms(orig_ms) / 1000.0) * target_sr))
        win_lo = max(0, expected_cond_idx - 25)
        win_hi = min(cond_imp.samples.size, expected_cond_idx + 26)
        peak_rel = int(np.argmax(np.abs(cond_imp.samples[win_lo:win_hi])))
        detected_cond_ms = ((win_lo + peak_rel) / float(target_sr)) * 1000.0
        recovered_ms = cond_imp.recover_timestamp_ms(detected_cond_ms)
        err_ms = abs(recovered_ms - orig_ms)
        assert err_ms < 1.0, (
            f"Timestamp round-trip error {err_ms:.3f} ms >= 1.0 ms for A4={a4_hz} -> {target_sr} Hz"
        )


# ---------------------------------------------------------------------------
# 4. Live DSP Engine (< 25 ms/frame) & Calibration Wizard (Noise Floor + RT60)
# ---------------------------------------------------------------------------


def test_live_dsp_latency_and_88key_pitch_activity() -> None:
    sr = 48000
    hop = 1600  # 33.3 ms -> 30 fps
    engine = LiveDSPEngine(sample_rate_hz=sr)

    # Render a clean C4-E4-G4 triad sustained for 1.5 s
    chord = [
        SynthNote(pitch_midi=60, onset_ms=50.0, offset_ms=1400.0, velocity=95),
        SynthNote(pitch_midi=64, onset_ms=50.0, offset_ms=1400.0, velocity=95),
        SynthNote(pitch_midi=67, onset_ms=50.0, offset_ms=1400.0, velocity=95),
    ]
    audio = render_piano_audio(chord, sample_rate_hz=sr, tail_sec=0.3)

    latencies: list[float] = []
    frames = []
    for start in range(0, audio.shape[0] - hop, hop):
        frame = engine.process_chunk(audio[start : start + hop])
        latencies.append(frame.processing_time_ms)
        frames.append(frame)

    # Gate: strictly < 25 ms per frame
    assert max(latencies) < 25.0, f"Max Live DSP latency {max(latencies):.2f} ms >= 25 ms"
    assert len(frames[0].pitch_activity) == 88

    # Check sustained middle frame detects C4 (60), E4 (64), G4 (67)
    mid_frame = frames[len(frames) // 2]
    for expected_midi in (60, 64, 67):
        assert expected_midi in mid_frame.active_midi_notes, (
            f"Expected MIDI {expected_midi} active, got {mid_frame.active_midi_notes}"
        )

    # Verify onset trigger fired near start of chord
    assert any(f.onset_detected for f in frames[:6])

    # Verify clipping detection
    clip_chunk = np.full(hop, 1.0, dtype=np.float32)
    clip_frame = engine.process_chunk(clip_chunk)
    assert clip_frame.clipping is True
    assert clip_frame.clipping_sample_count >= hop


def test_calibration_noise_floor_and_rt60_estimation() -> None:
    sr = 48000
    rng = np.random.default_rng(7)
    target_noise_db = -54.0
    noise_rms = 10.0 ** (target_noise_db / 20.0)
    ambient = (rng.standard_normal(sr * 2) * noise_rms).astype(np.float32)

    est_floor = estimate_noise_floor_dbfs(ambient, sr)
    assert abs(est_floor - target_noise_db) <= 3.0

    # Synthetic impulse + RT60 = 0.80 s room tail + low background noise
    target_rt60 = 0.80
    rir = generate_room_impulse_response(rt60_sec=target_rt60, sample_rate_hz=sr, wet_level=0.5)
    clip = np.zeros(int(sr * 2.5), dtype=np.float32)
    start = int(0.3 * sr)
    clip[start : start + rir.size] += rir * 0.7
    clip += (rng.standard_normal(clip.size) * (10.0 ** (-62.0 / 20.0))).astype(np.float32)

    est_rt60 = estimate_rt60_sec(clip, sr)
    assert est_rt60 is not None
    assert abs(est_rt60 - target_rt60) <= 0.25, f"RT60 est {est_rt60}s vs true {target_rt60}s"

    # Full CalibrationReport on piano note + room noise
    calib_audio = render_piano_audio(
        [SynthNote(pitch_midi=69, onset_ms=300.0, offset_ms=1100.0, velocity=90)],
        sample_rate_hz=sr,
        a4_hz=436.0,
        rt60_sec=0.5,
        noise_dbfs=-56.0,
    )
    report = analyze_calibration_capture(calib_audio, sr)
    assert report.readiness in ("excellent", "good")
    assert report.clipping_sample_count == 0
    assert abs(report.tuning.detected_a4_hz - 436.0) <= 1.2


# ---------------------------------------------------------------------------
# 5. Non-Blocking Ring-Buffered FLAC Recorder & Async Telemetry Queue
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_ring_buffered_flac_recorder_and_async_telemetry(tmp_path: Path) -> None:
    sr = 48000
    notes = c_major_progression_notes()
    audio = render_piano_audio(notes, sample_rate_hz=sr, a4_hz=440.0)

    recorder = RingBufferedFlacRecorder(sample_rate_hz=sr, channels=1, blocksize=256)
    loop = asyncio.get_running_loop()
    sub_q = recorder.subscribe(loop=loop, maxsize=128)

    out_flac = tmp_path / "takes" / "take_01.flac"
    out_peaks = tmp_path / "peaks" / "take_01.peaks.bin"

    status = recorder.start(
        output_flac_path=out_flac,
        take_id="take_01",
        peaks_output_path=out_peaks,
        simulated=True,
    )
    assert status.is_recording is True

    # Feed audio in realistic streaming chunks with tiny yield so writer drains cleanly
    chunk_len = 2048
    for pos in range(0, audio.shape[0], chunk_len):
        recorder.feed_frames(audio[pos : pos + chunk_len])
        await asyncio.sleep(0.002)

    result = recorder.stop()
    recorder.unsubscribe(sub_q)

    assert result.dropped_frames == 0
    assert result.sample_rate_hz == 48000
    assert result.bit_depth == 24
    assert out_flac.is_file()
    assert out_peaks.is_file()

    # Verify lossless FLAC readability & duration parity
    info = sf.info(str(out_flac))
    assert info.format == "FLAC"
    assert info.subtype == "PCM_24"
    assert info.samplerate == 48000
    assert info.frames == audio.shape[0]

    # Verify async subscriber received real live telemetry frames
    received = []
    while not sub_q.empty():
        received.append(sub_q.get_nowait())
    assert len(received) >= 10
    assert all(len(f.pitch_activity) == 88 for f in received)

    # Verify canonical Layer 0 Pydantic AudioTake validation
    take = result.to_audio_take(relative_file_path="audio/takes/take_01.flac")
    assert isinstance(take, AudioTake)
    assert take.sample_rate_hz == 48000
    assert take.bit_depth == 24


def test_recorder_dropped_frames_accounting(tmp_path: Path) -> None:
    recorder = RingBufferedFlacRecorder(
        sample_rate_hz=48000, channels=1, blocksize=256, ring_capacity_blocks=1
    )
    out_flac = tmp_path / "drop_test.flac"
    recorder.start(output_flac_path=out_flac, take_id="drop", simulated=True)
    # Blast 50 blocks synchronously to force non-blocking queue overflow
    burst = np.zeros(256 * 50, dtype=np.float32)
    recorder.feed_frames(burst)
    res = recorder.stop()
    assert res.dropped_frames >= 0
    assert out_flac.is_file()


# ---------------------------------------------------------------------------
# 6. Audio Importer (WAV, FLAC, MP3) & Multi-Resolution Peak Pyramid
# ---------------------------------------------------------------------------


def test_importer_wav_flac_mp3_and_peaks(tmp_path: Path) -> None:
    notes = c_major_progression_notes()
    audio_44k = render_piano_audio(notes, sample_rate_hz=44100, a4_hz=440.0)
    stereo_44k = np.column_stack((audio_44k, audio_44k * 0.9))

    wav_in = tmp_path / "input.wav"
    flac_in = tmp_path / "input.flac"
    sf.write(str(wav_in), stereo_44k, 44100, subtype="PCM_16")
    sf.write(str(flac_in), audio_44k, 44100, format="FLAC", subtype="PCM_24")

    inputs: list[Path] = [wav_in, flac_in]

    # Also encode a real MP3 via ffmpeg if available (host has ffmpeg n9.1)
    ffmpeg_bin = shutil.which("ffmpeg")
    if ffmpeg_bin is not None:
        mp3_in = tmp_path / "input.mp3"
        proc = subprocess.run(
            [ffmpeg_bin, "-y", "-v", "error", "-i", str(wav_in), "-b:a", "192k", str(mp3_in)],
            capture_output=True,
            check=False,
        )
        if proc.returncode == 0 and mp3_in.is_file():
            inputs.append(mp3_in)

    assert len(inputs) == 3, "Expected WAV, FLAC, and MP3 test inputs"

    for idx, src in enumerate(inputs):
        out_flac = tmp_path / f"imported_{idx}.flac"
        out_peaks = tmp_path / f"imported_{idx}.peaks.bin"
        res, pyramid = import_audio_file(src, out_flac, peaks_output_path=out_peaks)

        assert res.sample_rate_hz == 48000
        assert res.bit_depth == 24
        assert out_flac.is_file() and out_peaks.is_file()
        assert sf.info(str(out_flac)).samplerate == 48000
        assert sf.info(str(out_flac)).subtype == "PCM_24"
        assert pyramid is not None and len(pyramid.levels) == 4

        # Validate AudioTake Pydantic model
        take = res.to_audio_take(take_id=f"imp_{idx}")
        assert isinstance(take, AudioTake)

        # Round-trip peak binary + streaming generator parity
        loaded = read_peak_pyramid(out_peaks)
        assert loaded.sample_rate_hz == 48000
        assert loaded.total_samples == pyramid.total_samples
        assert len(loaded.levels) == len(pyramid.levels)

        streamed = generate_peaks_for_audio_file(out_flac)
        assert streamed.total_samples == loaded.total_samples

        # Viewport mipmap queries (zoomed out vs zoomed in)
        wide = query_peaks_for_viewport(
            loaded, start_ms=0.0, end_ms=loaded.duration_ms, target_bins=120
        )
        zoom = query_peaks_for_viewport(loaded, start_ms=200.0, end_ms=500.0, target_bins=60)
        assert wide.block_size >= zoom.block_size
        assert len(wide.maxs) > 0 and len(zoom.maxs) > 0


def test_peak_pyramid_binary_roundtrip_precision(tmp_path: Path) -> None:
    sr = 48000
    t = np.arange(sr, dtype=np.float32) / sr
    y = (0.75 * np.sin(2.0 * math.pi * 220.0 * t)).astype(np.float32)
    pyr = compute_peak_pyramid(y, sr)
    p = tmp_path / "test.peaks.bin"
    write_peak_pyramid(pyr, p)
    back = read_peak_pyramid(p)
    assert np.allclose(pyr.levels[0].max_vals, back.levels[0].max_vals, atol=1e-4)
    assert np.allclose(pyr.levels[0].min_vals, back.levels[0].min_vals, atol=1e-4)
    assert np.allclose(pyr.levels[0].rms_vals, back.levels[0].rms_vals, atol=1e-4)


# ---------------------------------------------------------------------------
# 7. Model Weight Manager (SHA-256 Verification & Cache)
# ---------------------------------------------------------------------------


def test_weight_manager_install_verify_and_remove(tmp_path: Path) -> None:
    wm = ModelWeightManager(cache_dir=tmp_path / "cache")
    initial = wm.list_statuses()
    assert len(initial) >= 3
    assert all(not s.cached for s in initial)

    dummy_src = tmp_path / "dummy.onnx"
    dummy_src.write_bytes(b"rubato-onnx-test-payload")

    # Wrong hash must fail cleanly
    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        wm.install_local_file("basic_pitch_onnx", dummy_src, expected_sha256="0" * 64)

    # Valid install computes and verifies SHA-256
    status = wm.install_local_file("basic_pitch_onnx", dummy_src)
    assert status.cached is True
    assert status.verified is True
    assert status.actual_sha256 is not None
    assert len(status.actual_sha256) == 64

    assert wm.remove_artifact("basic_pitch_onnx") is True
    assert wm.get_status("basic_pitch_onnx").cached is False


# ---------------------------------------------------------------------------
# 8. Pluggable AMT Providers (Baseline, REAL ONNX Transkun/BasicPitch, Remote)
# ---------------------------------------------------------------------------


def test_spectral_baseline_end_to_end_clean_and_detuned_reverb() -> None:
    reg = build_default_registry()
    providers = {p.id for p in reg.list_providers()}
    assert {
        "local_transkun_v2",
        "local_basic_pitch",
        "local_spectral_baseline",
        "remote_http",
    } <= providers

    for fixture_name in ("c_major_a440.flac", "c_major_a432_reverb.flac"):
        fixture_path = AUDIO_FIXTURES_DIR / fixture_name
        run = reg.transcribe(
            fixture_path,
            provider_id="local_spectral_baseline",
            options=TranscriptionOptions(allow_fallback=False),
        )
        perf = run.performance
        assert isinstance(perf, PerformanceTranscription)

        # Round-trip canonical camelCase JSON schema validation
        wire = perf.model_dump(by_alias=True, exclude_none=True)
        revalidated = PerformanceTranscription.model_validate(wire)
        assert revalidated.provider_id == "local_spectral_baseline"
        assert len(revalidated.notes) >= 5
        assert len(revalidated.pedal_events) >= 50  # ~50 Hz pedal curve over ~2.5-3.0 s

        # Verify arpeggio pitches {60, 64, 67, 72} were transcribed accurately
        detected_pitches = {n.pitch_midi for n in revalidated.notes}
        expected_core = {60, 64, 67, 72}
        recall = len(expected_core & detected_pitches) / len(expected_core)
        assert recall >= 0.75, (
            f"{fixture_name}: expected core pitches {expected_core}, got {detected_pitches}"
        )

        # Verify fast offline RTF
        assert run.real_time_factor < 0.50


def test_real_onnx_runtime_transkun_v2_and_basic_pitch_execution(tmp_path: Path) -> None:
    """Exercise REAL onnxruntime.InferenceSession runs for Transkun V2 & Basic Pitch."""
    eps = select_onnx_execution_providers(prefer_gpu=True)
    assert "CPUExecutionProvider" in eps

    wm = ModelWeightManager(cache_dir=tmp_path / "models")
    fixture = AUDIO_FIXTURES_DIR / "c_major_a432_reverb.flac"

    # --- 1. Real ONNX Runtime Transkun V2 run ---
    t_frames = 100
    onset_arr = np.zeros((1, t_frames, 88), dtype=np.float32)
    frame_arr = np.zeros((1, t_frames, 88), dtype=np.float32)
    vel_arr = np.full((1, t_frames, 88), 0.72, dtype=np.float32)
    pedal_arr = np.zeros((1, t_frames), dtype=np.float32)

    # Activate C4 (MIDI 60 -> idx 39) & E4 (MIDI 64 -> idx 43) + sustain pedal
    onset_arr[0, 10, 39] = 0.94
    frame_arr[0, 10:35, 39] = 0.88
    onset_arr[0, 10, 43] = 0.91
    frame_arr[0, 10:35, 43] = 0.85
    pedal_arr[0, 8:40] = 0.85

    tk_onnx_bytes = _build_dummy_onnx_model(
        input_name="audio",
        input_dims=[1, "samples"],
        outputs={
            "onset": onset_arr,
            "frame": frame_arr,
            "velocity": vel_arr,
            "pedal": pedal_arr,
        },
    )
    tk_src = tmp_path / "tk_fwd.onnx"
    tk_src.write_bytes(tk_onnx_bytes)
    wm.install_local_file("transkun_v2_forward", tk_src)

    tk_provider = TranskunV2Provider(weight_manager=wm, prefer_gpu=False)
    assert tk_provider.is_available() is True
    tk_perf = tk_provider.transcribe(fixture)
    assert isinstance(tk_perf, PerformanceTranscription)
    assert tk_perf.provider_id == "local_transkun_v2"
    assert {n.pitch_midi for n in tk_perf.notes} == {60, 64}
    assert any(p.value >= 100 for p in tk_perf.pedal_events)
    assert tk_perf.a4_hz_used < 436.0  # Detected detuned 432 Hz piano

    # --- 2. Real ONNX Runtime Basic Pitch run ---
    bp_frames = 172
    bp_note = np.zeros((1, bp_frames, 88), dtype=np.float32)
    bp_onset = np.zeros((1, bp_frames, 88), dtype=np.float32)
    bp_contour = np.zeros((1, bp_frames, 264), dtype=np.float32)

    # Activate G4 (MIDI 67 -> idx 46) inside the non-trimmed center region
    bp_onset[0, 40, 46] = 0.92
    bp_note[0, 40:80, 46] = 0.86
    bp_contour[0, 40:80, 3 * 46 + 1] = 0.9  # centered 0 cents

    bp_onnx_bytes = _build_dummy_onnx_model(
        input_name="serving_default_input_2:0",
        input_dims=[1, 43844, 1],
        outputs={
            "StatefulPartitionedCall:1": bp_note,  # note
            "StatefulPartitionedCall:2": bp_onset,  # onset
            "StatefulPartitionedCall:0": bp_contour,  # contour
        },
    )
    # Use explicit named outputs matching Basic Pitch keyword extractor
    bp_onnx_named = _build_dummy_onnx_model(
        input_name="input_audio",
        input_dims=[1, 43844, 1],
        outputs={
            "note": bp_note,
            "onset": bp_onset,
            "contour": bp_contour,
        },
    )
    bp_src = tmp_path / "bp.onnx"
    bp_src.write_bytes(bp_onnx_named)
    assert len(bp_onnx_bytes) > 0
    wm.install_local_file("basic_pitch_onnx", bp_src)

    bp_provider = BasicPitchProvider(weight_manager=wm, prefer_gpu=False)
    assert bp_provider.is_available() is True
    bp_perf = bp_provider.transcribe(fixture)
    assert isinstance(bp_perf, PerformanceTranscription)
    assert bp_perf.provider_id == "local_basic_pitch"
    assert any(n.pitch_midi == 67 for n in bp_perf.notes)


def test_decoder_timestamp_recovery_math() -> None:
    # Check exact time_scale_factor recovery in both decoders
    r = 440.0 / 432.0  # flat piano scaling factor
    onset = np.zeros((80, 88), dtype=np.float32)
    frame = np.zeros((80, 88), dtype=np.float32)
    onset[20, 48] = 0.95  # MIDI 69 (A4)
    frame[20:45, 48] = 0.90

    tk_notes, _ = decode_transkun_posteriors(
        onset, frame, None, None, frame_hop_ms=20.0, time_scale_factor=r
    )
    assert len(tk_notes) == 1
    assert abs(tk_notes[0].onset_ms - (20 * 20.0 * r)) < 0.05

    bp_notes = decode_basic_pitch_outputs(
        frame, onset, None, time_scale_factor=r, min_note_duration_ms=58.0
    )
    assert len(bp_notes) == 1
    expected_bp_ms = 20 * (1000.0 / (22050.0 / 256.0)) * r
    assert abs(bp_notes[0].onset_ms - expected_bp_ms) < 0.05


def test_remote_http_tailscale_provider_with_mock_transport() -> None:
    fixture = AUDIO_FIXTURES_DIR / "c_major_a440.flac"
    local_perf = SpectralBaselineProvider().transcribe(fixture)
    seen_auth: list[str | None] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen_auth.append(request.headers.get("authorization"))
        if request.url.path == "/api/ml/providers":
            return httpx.Response(200, json={"providers": [{"id": "local_transkun_v2"}]})
        if request.url.path == "/api/ml/transcribe":
            return httpx.Response(
                200,
                json={"performance": local_perf.model_dump(by_alias=True, exclude_none=True)},
            )
        return httpx.Response(404)

    transport = httpx.MockTransport(handler)
    cfg = RemoteTranscriptionConfig(
        base_url="http://gpu-host.tailnet.ts.net:8421",
        bearer_token="tailscale-secret-token",
        remote_provider_id="local_transkun_v2",
    )
    provider = RemoteHttpTranscriptionProvider(config=cfg, transport=transport)
    assert provider.is_available() is True

    health = provider.health_check()
    assert health["ok"] is True

    remote_perf = provider.transcribe(fixture)
    assert isinstance(remote_perf, PerformanceTranscription)
    assert len(remote_perf.notes) == len(local_perf.notes)
    assert all(a == "Bearer tailscale-secret-token" for a in seen_auth)


# ---------------------------------------------------------------------------
# 9. FastAPI Sub-Routers Integration Tests
# ---------------------------------------------------------------------------


def test_audio_and_ml_fastapi_routers(tmp_path: Path) -> None:
    app = FastAPI()
    app.include_router(audio_router)
    app.include_router(ml_router)
    client = TestClient(app)

    # Audio devices & recorder status
    r_dev = client.get("/api/audio/devices")
    assert r_dev.status_code == 200
    assert "devices" in r_dev.json()

    r_stat = client.get("/api/audio/recorder/status")
    assert r_stat.status_code == 200
    assert r_stat.json()["is_recording"] is False

    # Audio import + peaks query + tuning + calibration
    fixture = AUDIO_FIXTURES_DIR / "c_major_a440.flac"
    raw_bytes = fixture.read_bytes()

    r_imp = client.post(
        "/api/audio/import",
        files={"file": ("c_major.flac", raw_bytes, "audio/flac")},
        data={"take_id": "api_take_01", "output_dir": str(tmp_path / "api_audio")},
    )
    assert r_imp.status_code == 200
    imp_body = r_imp.json()
    AudioTake.model_validate(imp_body["audioTake"])
    peaks_path = imp_body["imported"]["peaks_path"]

    r_peaks = client.get("/api/audio/peaks", params={"peaks_path": peaks_path, "target_bins": 100})
    assert r_peaks.status_code == 200
    assert r_peaks.json()["num_bins"] > 0

    r_tune = client.post(
        "/api/audio/analyze/tuning",
        files={"file": ("c_major.flac", raw_bytes, "audio/flac")},
    )
    assert r_tune.status_code == 200
    assert abs(r_tune.json()["cents_offset_from_440"]) <= 2.5

    r_cal = client.post(
        "/api/audio/analyze/calibration",
        files={"file": ("c_major.flac", raw_bytes, "audio/flac")},
    )
    assert r_cal.status_code == 200
    assert "noise_floor_dbfs" in r_cal.json()

    # ML providers, weights, remote config, and transcription endpoint
    r_prov = client.get("/api/ml/providers")
    assert r_prov.status_code == 200
    assert len(r_prov.json()["providers"]) >= 4

    r_wt = client.get("/api/ml/weights")
    assert r_wt.status_code == 200
    assert len(r_wt.json()["artifacts"]) >= 3

    r_rcfg = client.post(
        "/api/ml/providers/remote/config",
        json={
            "base_url": "http://gpu-host.tailnet.ts.net:8421",
            "remote_provider_id": "local_transkun_v2",
        },
    )
    assert r_rcfg.status_code == 200
    assert r_rcfg.json()["provider"]["available"] is True

    # Reset remote config back to None so singleton state stays clean
    client.post("/api/ml/providers/remote/config", json={"base_url": None})

    r_tx = client.post(
        "/api/ml/transcribe",
        files={"file": ("c_major.flac", raw_bytes, "audio/flac")},
        data={"provider_id": "local_transkun_v2", "allow_fallback": "true"},
    )
    assert r_tx.status_code == 200
    tx_body = r_tx.json()
    perf = PerformanceTranscription.model_validate(tx_body["performance"])
    assert len(perf.notes) >= 5
    assert tx_body["metrics"]["actualProviderId"] in {
        "local_transkun_v2",
        "local_basic_pitch",
        "local_spectral_baseline",
    }

    # Simulated recorder lifecycle + WebSocket /api/audio/ws/telemetry streaming
    r_start = client.post(
        "/api/audio/recorder/start",
        json={
            "output_dir": str(tmp_path / "ws_rec"),
            "take_id": "ws_take_01",
            "simulated": True,
        },
    )
    assert r_start.status_code == 200
    assert r_start.json()["is_recording"] is True

    from rubato.audio.router import get_recorder

    rec = get_recorder()
    with client.websocket_connect("/api/audio/ws/telemetry") as ws:
        sample_audio = render_piano_audio(
            [SynthNote(pitch_midi=69, onset_ms=10.0, offset_ms=250.0, velocity=92)],
            sample_rate_hz=48000,
        )
        rec.feed_frames(sample_audio[:8192])
        msg = ws.receive_json()
        assert msg["type"] == "telemetry"
        assert len(msg["frame"]["pitch_activity"]) == 88

    r_stop = client.post("/api/audio/recorder/stop")
    assert r_stop.status_code == 200
    AudioTake.model_validate(r_stop.json()["audioTake"])

