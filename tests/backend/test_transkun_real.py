"""Real Local Transkun V2 & Basic Pitch ONNX Accuracy & CPU Speed Benchmarks.

Exercises the actual installed Transkun V2 (ISMIR 2024) PyTorch CPU checkpoint
(`pretrained/2.0.pt`) and Spotify Basic Pitch ONNX (`basic-pitch-nmp.onnx`)
end-to-end on clean, detuned/reverberant, and two-hand polyphonic piano audio.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest
import soundfile as sf

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from tests.fixtures.audio.synth import (  # noqa: E402
    SynthNote,
    c_major_progression_notes,
    generate_default_fixtures,
    render_piano_audio,
)

from rubato.ml import (  # noqa: E402
    PerformanceTranscription,
    TranscriptionOptions,
    TranscriptionProgress,
    get_provider_registry,
    get_weight_manager,
)

AUDIO_FIXTURES_DIR = REPO_ROOT / "tests" / "fixtures" / "audio"


@pytest.fixture(scope="module", autouse=True)
def ensure_fixtures() -> None:
    expected = (
        AUDIO_FIXTURES_DIR / "c_major_a440.flac",
        AUDIO_FIXTURES_DIR / "c_major_a432_reverb.flac",
    )
    if not all(p.is_file() for p in expected):
        generate_default_fixtures(AUDIO_FIXTURES_DIR)


def _match_notes_onset_pitch(
    gt_notes: list[SynthNote],
    est_notes: list,
    onset_tol_ms: float = 60.0,
) -> tuple[float, float, float, float]:
    """Compute (precision, recall, f1, mean_onset_err_ms) for exact-pitch onset matching."""
    used: set[int] = set()
    onset_errors: list[float] = []

    for gt in gt_notes:
        best_idx: int | None = None
        best_err = onset_tol_ms + 1.0
        for idx, est in enumerate(est_notes):
            if idx in used or est.pitch_midi != gt.pitch_midi:
                continue
            err = abs(est.onset_ms - gt.onset_ms)
            if err <= onset_tol_ms and err < best_err:
                best_err = err
                best_idx = idx
        if best_idx is not None:
            used.add(best_idx)
            onset_errors.append(best_err)

    matched = len(onset_errors)
    precision = matched / max(1, len(est_notes))
    recall = matched / max(1, len(gt_notes))
    f1 = (2.0 * precision * recall) / max(1e-9, precision + recall)
    mae_ms = sum(onset_errors) / max(1, matched)
    return precision, recall, f1, mae_ms


def test_weights_and_registry_prefer_real_transkun_v2() -> None:
    wm = get_weight_manager()
    statuses = {s.artifact_id: s for s in wm.list_statuses()}

    assert "transkun_v2_checkpoint" in statuses
    tk_ckpt = statuses["transkun_v2_checkpoint"]
    assert tk_ckpt.cached is True
    assert tk_ckpt.verified is True
    assert tk_ckpt.size_bytes > 50_000_000
    assert Path(tk_ckpt.local_path).is_file()

    assert "basic_pitch_onnx" in statuses
    bp_art = statuses["basic_pitch_onnx"]
    assert bp_art.cached is True
    assert bp_art.verified is True
    assert bp_art.size_bytes > 100_000
    assert Path(bp_art.local_path).is_file()

    # Ensure no dead placeholder HuggingFace URLs remain
    for s in statuses.values():
        if s.download_url is not None:
            assert "Yujia-Yan/transkun-v2-onnx" not in s.download_url

    reg = get_provider_registry()
    info_by_id = {p.id: p for p in reg.list_providers()}
    assert info_by_id["local_transkun_v2"].available is True
    assert info_by_id["local_transkun_v2"].weights_cached is True
    assert info_by_id["local_basic_pitch"].available is True
    assert info_by_id["local_basic_pitch"].weights_cached is True

    assert reg.resolve_provider().id == "local_transkun_v2"
    assert reg.resolve_provider("auto").id == "local_transkun_v2"
    assert reg.resolve_provider(None).id == "local_transkun_v2"


def test_real_transkun_v2_c_major_a440_and_detuned_a432_reverb() -> None:
    reg = get_provider_registry()
    gt = c_major_progression_notes()

    # --- 1. Clean A4 = 440 Hz fixture ---
    progress_events: list[TranscriptionProgress] = []
    run_440 = reg.transcribe(
        AUDIO_FIXTURES_DIR / "c_major_a440.flac",
        provider_id="local_transkun_v2",
        options=TranscriptionOptions(allow_fallback=False),
        progress_cb=progress_events.append,
    )
    assert run_440.actual_provider_id == "local_transkun_v2"
    assert run_440.pitch_normalized is False
    assert abs(run_440.detected_a4_hz - 440.0) <= 1.5
    assert len(progress_events) >= 4
    assert progress_events[-1].stage == "complete"
    assert progress_events[-1].progress_0_1 == 1.0

    perf_440 = PerformanceTranscription.model_validate(
        run_440.performance.model_dump(by_alias=True, exclude_none=True)
    )
    p440, r440, f1_440, mae_440 = _match_notes_onset_pitch(gt, perf_440.notes, onset_tol_ms=50.0)
    assert p440 >= 0.85, f"A440 precision {p440:.3f} < 0.85"
    assert r440 >= 0.80, f"A440 recall {r440:.3f} < 0.80"
    assert f1_440 >= 0.85, f"A440 F1 {f1_440:.3f} < 0.85"
    assert mae_440 <= 25.0, f"A440 onset MAE {mae_440:.1f} ms > 25 ms"

    # Confidences must be genuine per-note Semi-CRF values (not identical hardcoded constants)
    confs_440 = {n.onset_confidence for n in perf_440.notes}
    assert len(confs_440) >= 3
    assert all(0.5 <= n.onset_confidence <= 1.0 for n in perf_440.notes)
    assert all(1 <= n.velocity <= 127 for n in perf_440.notes)

    # --- 2. Detuned A4 = 432 Hz + room reverb fixture ---
    run_432 = reg.transcribe(
        AUDIO_FIXTURES_DIR / "c_major_a432_reverb.flac",
        provider_id="local_transkun_v2",
        options=TranscriptionOptions(allow_fallback=False),
    )
    assert run_432.actual_provider_id == "local_transkun_v2"
    assert run_432.pitch_normalized is True
    assert 430.0 <= run_432.detected_a4_hz <= 434.5

    perf_432 = run_432.performance
    p432, r432, f1_432, mae_432 = _match_notes_onset_pitch(gt, perf_432.notes, onset_tol_ms=50.0)
    assert {48, 60, 64, 67, 72} <= {n.pitch_midi for n in perf_432.notes}
    assert f1_432 >= 0.90, f"A432+reverb F1 {f1_432:.3f} < 0.90 (P={p432:.3f}, R={r432:.3f})"
    assert mae_432 <= 25.0, f"A432+reverb onset MAE {mae_432:.1f} ms > 25 ms"

    # Verify real CC64 sustain pedal extraction & effective_offset_ms extension
    assert all(21 <= n.pitch_midi <= 108 for n in perf_432.notes)
    assert all(n.effective_offset_ms >= n.offset_ms for n in perf_432.notes)
    sustain_evs = [e for e in perf_432.pedal_events if e.pedal_type == "sustain"]
    assert len(sustain_evs) >= 2
    assert any(e.value >= 100 for e in sustain_evs)
    assert any(e.value == 0 for e in sustain_evs)


def test_real_transkun_v2_two_hand_polyphonic_accuracy_and_rtf(tmp_path: Path) -> None:
    """Benchmark real Transkun V2 on a 12s two-hand C-Am-F-G polyphonic piano piece."""
    notes_gt: list[SynthNote] = []
    progression = [
        (48, [55, 60, 64], [72, 74, 76, 79]),  # C major
        (45, [52, 57, 60], [76, 74, 72, 69]),  # A minor
        (41, [48, 53, 57], [69, 72, 74, 77]),  # F major
        (43, [50, 55, 59], [79, 76, 74, 72]),  # G major
    ]
    t_ms = 200.0
    for bass, lh_chord, rh_melody in progression:
        notes_gt.append(SynthNote(bass, t_ms, t_ms + 2400.0, velocity=86))
        for p in lh_chord:
            notes_gt.append(SynthNote(p, t_ms + 40.0, t_ms + 1800.0, velocity=76))
        for idx, m in enumerate(rh_melody):
            notes_gt.append(
                SynthNote(m, t_ms + idx * 650.0, t_ms + idx * 650.0 + 550.0, velocity=92)
            )
        t_ms += 2800.0

    audio = render_piano_audio(
        notes_gt, sample_rate_hz=48000, a4_hz=440.0, rt60_sec=0.45, noise_dbfs=-60.0
    )
    clip_path = tmp_path / "two_hand_polyphonic.flac"
    sf.write(str(clip_path), audio, 48000, format="FLAC", subtype="PCM_24")

    reg = get_provider_registry()
    run = reg.transcribe(
        clip_path,
        provider_id="local_transkun_v2",
        options=TranscriptionOptions(allow_fallback=False),
    )

    assert run.actual_provider_id == "local_transkun_v2"
    assert run.audio_duration_ms > 11_000.0
    # Must run faster than real time on this Intel i9-10920X CPU (6 threads)
    assert run.real_time_factor < 1.0, (
        f"Expected faster-than-realtime CPU RTF < 1.0, got {run.real_time_factor:.3f} "
        f"({run.elapsed_sec:.2f}s for {run.audio_duration_ms / 1000:.2f}s)"
    )

    prec, rec, f1, mae_ms = _match_notes_onset_pitch(
        notes_gt, run.performance.notes, onset_tol_ms=60.0
    )
    assert rec >= 0.90, f"Two-hand polyphonic recall {rec:.3f} < 0.90"
    assert f1 >= 0.80, f"Two-hand polyphonic F1 {f1:.3f} < 0.80 (P={prec:.3f}, R={rec:.3f})"
    assert mae_ms <= 25.0, f"Two-hand onset MAE {mae_ms:.1f} ms > 25 ms"


def test_real_basic_pitch_onnx_fallback_end_to_end() -> None:
    """Verify real Spotify Basic Pitch ONNX fallback runs fast and recovers C-major pitches."""
    reg = get_provider_registry()
    run = reg.transcribe(
        AUDIO_FIXTURES_DIR / "c_major_a440.flac",
        provider_id="local_basic_pitch",
        options=TranscriptionOptions(allow_fallback=False),
    )
    assert run.actual_provider_id == "local_basic_pitch"
    assert run.real_time_factor < 0.25
    detected_pitches = {n.pitch_midi for n in run.performance.notes}
    assert {48, 60, 64, 67, 72} <= detected_pitches
