"""Wave 14 tests: Band / Game-OST -> Playable Piano Arrangement Mode."""

from __future__ import annotations

from pathlib import Path

import numpy as np
import soundfile as sf
from fastapi.testclient import TestClient

from rubato.api import create_app
from rubato.ml.arrangement import reduce_to_playable_piano
from rubato.ml.stems import separate_band_stems
from rubato.schema import PerformanceNote, ProjectBundle, ProjectCreateRequest


def _make_perf_note(
    idx: int,
    pitch: int,
    onset_ms: float,
    offset_ms: float,
    *,
    vel: int = 90,
    onset_conf: float = 0.85,
    frame_conf: float = 0.85,
) -> PerformanceNote:
    return PerformanceNote(
        perf_note_id=f"raw_{idx}",
        pitch_midi=pitch,
        onset_ms=onset_ms,
        offset_ms=offset_ms,
        effective_offset_ms=offset_ms,
        velocity=vel,
        onset_confidence=onset_conf,
        frame_confidence=frame_conf,
    )


def _synthesize_band_clip(sr: int = 44100, duration_sec: float = 2.4) -> np.ndarray:
    """Synthesize a clean band mix: 110 Hz bass + 659.25 Hz lead + broadband drum bursts."""
    n = int(sr * duration_sec)
    t = np.arange(n, dtype=np.float64) / float(sr)

    # Sustained harmonic bass (A2 = 110 Hz, plus gentle 2nd harmonic)
    bass = 0.32 * np.sin(2.0 * np.pi * 110.0 * t) + 0.08 * np.sin(2.0 * np.pi * 220.0 * t)
    # Sustained harmonic lead melody (E5 = 659.25 Hz, stepping to G5 = 783.99 Hz at t=1.2s)
    lead_freq = np.where(t < 1.2, 659.25, 783.99)
    lead_phase = 2.0 * np.pi * np.cumsum(lead_freq) / float(sr)
    lead = 0.28 * np.sin(lead_phase)

    # Sharp percussive broadband snare/click bursts (10 ms each at 0.6s, 1.2s, 1.8s)
    rng = np.random.default_rng(42)
    drums = np.zeros(n, dtype=np.float64)
    burst_len = int(0.010 * sr)
    burst_env = np.exp(-np.linspace(0.0, 5.0, burst_len))
    for hit_sec in (0.6, 1.2, 1.8):
        start = int(hit_sec * sr)
        end = min(n, start + burst_len)
        drums[start:end] += 0.75 * rng.standard_normal(end - start) * burst_env[: end - start]

    mix = bass + lead + drums
    peak = float(np.max(np.abs(mix)))
    if peak > 0.95:
        mix = mix * (0.95 / peak)
    return mix.astype(np.float32)


def _band_power(sig: np.ndarray, sr: int, lo_hz: float, hi_hz: float) -> float:
    freqs = np.fft.rfftfreq(sig.shape[0], d=1.0 / float(sr))
    spec = np.abs(np.fft.rfft(sig.astype(np.float64))) ** 2
    mask = (freqs >= lo_hz) & (freqs <= hi_hz)
    return float(np.sum(spec[mask]))


def test_hpss_fallback_attenuates_drums_and_splits_bass_and_lead(tmp_path: Path) -> None:
    sr = 44100
    mix = _synthesize_band_clip(sr=sr, duration_sec=2.4)
    in_wav = tmp_path / "band_mix.wav"
    sf.write(str(in_wav), mix, sr, subtype="PCM_16")

    stems = separate_band_stems(in_wav, tmp_path / "stems", prefer_demucs=False)
    assert stems.separator_name == "hpss_fallback"
    assert stems.bass_path.is_file()
    assert stems.lead_path.is_file()
    assert stems.elapsed_ms >= 0.0

    bass_sig, bass_sr = sf.read(str(stems.bass_path), dtype="float32")
    lead_sig, lead_sr = sf.read(str(stems.lead_path), dtype="float32")
    assert bass_sr == sr
    assert lead_sr == sr
    assert bass_sig.shape[0] == mix.shape[0]
    assert lead_sig.shape[0] == mix.shape[0]

    # 1. Percussive drum hit at t=0.6s (10 ms window) is strongly attenuated in harmonic stems
    hit_start = int(0.598 * sr)
    hit_end = int(0.614 * sr)
    recombined = bass_sig + lead_sig
    orig_hit_peak = float(np.max(np.abs(mix[hit_start:hit_end])))
    harm_hit_peak = float(np.max(np.abs(recombined[hit_start:hit_end])))
    assert harm_hit_peak < orig_hit_peak * 0.72

    # 2. Crossover separation: bass_stem keeps 110 Hz and rejects 659 Hz; lead_stem does the reverse
    bass_low = _band_power(bass_sig, sr, 80.0, 150.0)
    bass_high = _band_power(bass_sig, sr, 600.0, 850.0)
    assert bass_low > bass_high * 20.0

    lead_low = _band_power(lead_sig, sr, 80.0, 150.0)
    lead_high = _band_power(lead_sig, sr, 600.0, 850.0)
    assert lead_high > lead_low * 20.0


def test_reduce_to_playable_piano_ghosts_overtones_and_ergonomic_caps() -> None:
    bass_notes = [
        # Ultra-short low-confidence ghost (< 65ms & conf < 0.58) -> MUST drop
        _make_perf_note(1, 36, 100.0, 140.0, vel=60, onset_conf=0.40, frame_conf=0.45),
        # Out-of-register bass notes (< 24 and > 64) -> MUST drop
        _make_perf_note(2, 22, 200.0, 600.0, vel=100),
        _make_perf_note(3, 72, 200.0, 600.0, vel=100),
        # Slice at t=500ms: 5 dense bass notes spanning 24 semitones (36..60)
        # Includes a weak octave overtone (48) and weak twelfth overtone (55)
        _make_perf_note(4, 36, 500.0, 950.0, vel=112, onset_conf=0.95, frame_conf=0.94),  # C2 root
        _make_perf_note(5, 43, 505.0, 940.0, vel=96, onset_conf=0.88, frame_conf=0.88),  # G2 5th
        _make_perf_note(6, 48, 508.0, 920.0, vel=68, onset_conf=0.55, frame_conf=0.58),  # weak +12
        _make_perf_note(7, 55, 510.0, 900.0, vel=62, onset_conf=0.52, frame_conf=0.55),  # weak +19
        _make_perf_note(8, 60, 512.0, 900.0, vel=95, onset_conf=0.90, frame_conf=0.90),  # >16 span
    ]

    lead_notes = [
        # Ultra-short low-confidence ghost -> MUST drop
        _make_perf_note(10, 72, 100.0, 135.0, vel=55, onset_conf=0.35, frame_conf=0.40),
        # Out-of-register lead notes (< 45 and > 98) -> MUST drop
        _make_perf_note(11, 38, 200.0, 600.0, vel=90),
        _make_perf_note(12, 104, 200.0, 600.0, vel=90),
        # Slice at t=500ms: 7 dense lead/guitar notes spanning 28 semitones (56..84)
        # Highest strong melody pitch is C6 (84) — even though it's +12 above C5 (72),
        # it MUST be preserved as the top melody line!
        _make_perf_note(13, 84, 502.0, 980.0, vel=96, onset_conf=0.86, frame_conf=0.86),  # C6 top
        _make_perf_note(14, 79, 504.0, 960.0, vel=92, onset_conf=0.88, frame_conf=0.88),  # G5
        _make_perf_note(15, 76, 506.0, 960.0, vel=90, onset_conf=0.86, frame_conf=0.86),  # E5
        _make_perf_note(16, 72, 508.0, 960.0, vel=108, onset_conf=0.94, frame_conf=0.94),  # C5
        _make_perf_note(17, 74, 510.0, 960.0, vel=78, onset_conf=0.75, frame_conf=0.75),  # D5 (5th)
        _make_perf_note(18, 69, 512.0, 960.0, vel=84, onset_conf=0.82, frame_conf=0.82),  # A4
        _make_perf_note(19, 56, 515.0, 960.0, vel=98, onset_conf=0.90, frame_conf=0.90),  # >16 span
    ]

    reduced = reduce_to_playable_piano(
        bass_notes,
        lead_notes,
        max_rh_polyphony=4,
        max_lh_polyphony=2,
        max_hand_span=16,
    )

    # Sequential IDs & sorted order
    assert [n.perf_note_id for n in reduced] == [f"pn_{i:05d}" for i in range(1, len(reduced) + 1)]
    assert all(n.onset_ms >= 500.0 for n in reduced)  # Ghosts at 100ms & out-of-range at 200ms gone

    pitches = [n.pitch_midi for n in reduced]
    lh_pitches = [p for p in pitches if p <= 60]
    rh_pitches = [p for p in pitches if p >= 68]

    # LH: <= 2 notes within 16 semitones, anchored on C2 (36) + G2 (43); weak overtones dropped
    assert len(lh_pitches) <= 2
    assert 36 in lh_pitches
    assert 43 in lh_pitches
    assert 48 not in lh_pitches
    assert 55 not in lh_pitches
    assert max(lh_pitches) - min(lh_pitches) <= 16

    # RH: <= 4 notes within 16 semitones, ALWAYS preserving top melody pitch C6 (84)!
    assert len(rh_pitches) <= 4
    assert 84 in rh_pitches
    assert max(rh_pitches) - min(rh_pitches) <= 16
    assert 56 not in pitches  # > 16 semitones below top melody 84


def test_transcribe_and_engrave_band_piano_reduction_end_to_end(tmp_path: Path) -> None:
    token = "wave14-band-token"
    headers = {"Authorization": f"Bearer {token}"}
    app = create_app(
        data_dir=tmp_path / "projects",
        auth_enabled=True,
        auth_token=token,
        seed_sample=False,
        mount_extensions=True,
    )
    created = app.state.library.create_project(ProjectCreateRequest(name="Redline Requiem Test"))
    pid = created.manifest.project_id

    sr = 44100
    mix = _synthesize_band_clip(sr=sr, duration_sec=2.2)
    in_wav = tmp_path / "ost_clip.wav"
    sf.write(str(in_wav), mix, sr, subtype="PCM_16")
    wav_bytes = in_wav.read_bytes()

    tc = TestClient(app)

    # 1. Multipart upload to /transcribe-and-engrave with arrangement_mode=band_piano_reduction
    r_te = tc.post(
        f"/api/projects/{pid}/transcribe-and-engrave",
        headers=headers,
        files={"file": ("ost_clip.wav", wav_bytes, "audio/wav")},
        data={
            "provider_id": "local_spectral_baseline",
            "arrangement_mode": "band_piano_reduction",
            "allow_fallback": "true",
        },
    )
    assert r_te.status_code == 200
    body = r_te.json()
    bundle = ProjectBundle.model_validate(body["project"])
    assert bundle.performance is not None
    assert bundle.musicality is not None
    assert len(bundle.score.measures) >= 1
    assert body["metrics"]["arrangementMode"] == "band_piano_reduction"
    assert body["metrics"]["stemSeparator"] in ("demucs_htdemucs", "hpss_fallback")
    assert "rawBassNotes" in body["metrics"]
    assert "rawLeadNotes" in body["metrics"]
    assert body["metrics"]["reducedNotes"] == len(bundle.performance.notes)

    # 2. JSON take-transcribe path with camelCase arrangementMode
    r_json = tc.post(
        f"/api/projects/{pid}/transcribe-and-engrave",
        headers=headers,
        json={
            "providerId": "local_spectral_baseline",
            "arrangementMode": "band_piano_reduction",
            "allowFallback": True,
        },
    )
    assert r_json.status_code == 200
    assert r_json.json()["metrics"]["arrangementMode"] == "band_piano_reduction"

    # 3. Direct /api/ml/transcribe with arrangement_mode=band_piano_reduction
    r_ml = tc.post(
        "/api/ml/transcribe",
        headers=headers,
        files={"file": ("ost_clip.wav", wav_bytes, "audio/wav")},
        data={
            "provider_id": "local_spectral_baseline",
            "arrangement_mode": "band_piano_reduction",
            "allow_fallback": "true",
        },
    )
    assert r_ml.status_code == 200
    ml_body = r_ml.json()
    assert ml_body["metrics"]["arrangementMode"] == "band_piano_reduction"
    assert ml_body["metrics"]["stemSeparator"] in ("demucs_htdemucs", "hpss_fallback")

    # 4. Invalid arrangement_mode returns HTTP 400
    r_bad = tc.post(
        f"/api/projects/{pid}/transcribe-and-engrave",
        headers=headers,
        json={"arrangementMode": "kazoo_orchestra"},
    )
    assert r_bad.status_code == 400
