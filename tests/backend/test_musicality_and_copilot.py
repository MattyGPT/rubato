"""Comprehensive M2 Musicality Engine & M5 Optional Stage 3 Copilot Test Suite.

Verifies:
  - Beat/downbeat tracking, continuous rubato TempoMap, 4/4 & 3/4 meter, ×2/÷2 scaling,
    and strict preservation of user-locked Beat-Warp anchors
  - Key signature estimation (C minor, D major) & PS13-inspired enharmonic pitch spelling
  - Pre-quantization gestures (chord clustering, grace notes, rolled arpeggios),
    DP parsimony grid competition (binary vs triplets), and swing feel de-swinging
  - Physiological playable-span Viterbi DP LH/RH hand separation & multi-voice splitting
  - Adaptive dynamics/hairpins, articulations, hysteresis sustain pedal retakes, and
    offline Stage-2 symbolic chord-symbol HMM (standard, jazz, roman + slash bass)
  - Full pipeline speed (< 3 s on a dense 3-minute, 1,600-note performance)
  - Byte-for-byte pinned-measure invariance during non-destructive re-quantization
  - Optional Stage 3 Copilot: zero-network offline default guarantee, strict adversarial
    patch rejection, and mocked Tailscale/LAN Ollama, OpenAI-compatible, and multimodal
    Google Gemini (with base64 audio excerpt) integration
  - FastAPI sub-routers: /requantize, /transcribe-and-engrave, and /copilot/*
"""

from __future__ import annotations

import json
import math
import sys
import time
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from tests.fixtures.audio.synth import c_major_progression_notes, render_piano_audio  # noqa: E402

from rubato.copilot import (  # noqa: E402
    CopilotDisabledError,
    CopilotRuntimeState,
    MusicalityCopilotClient,
    generate_offline_mock_suggestions,
    validate_copilot_response,
)
from rubato.copilot.router import router as copilot_router  # noqa: E402
from rubato.musicality import (  # noqa: E402
    analyze_and_quantize,
    analyze_beats_and_meter,
    assign_hands_and_voices,
    audio_ms_to_beat,
    beat_to_audio_ms,
    estimate_key_signature,
    extract_chord_symbols,
    extract_dynamics_and_hairpins,
    extract_pedal_spans,
    quantize_performance_notes,
    spell_notes_in_context,
)
from rubato.musicality.router import router as musicality_router  # noqa: E402
from rubato.schema import (  # noqa: E402
    BeatAnchor,
    CopilotSettings,
    KeySignature,
    MusicalityParams,
    PedalControlEvent,
    PerformanceNote,
    PerformanceTranscription,
    PinnedOverrides,
    ProjectBundle,
    ProjectCreateRequest,
    ScoreDocument,
    ScoreMeasure,
    ScoreNote,
    SpelledPitch,
    TempoMap,
    TimeSignature,
)
from rubato.storage import ProjectLibrary  # noqa: E402

NOCTURNE_PERF_PATH = (
    REPO_ROOT
    / "tests"
    / "fixtures"
    / "nocturne_sample.pscribe"
    / "transcriptions"
    / "run_01_transkun.json"
)


def _make_note(
    idx: int,
    pitch: int,
    onset_ms: float,
    offset_ms: float,
    vel: int = 84,
    conf: float = 0.94,
) -> PerformanceNote:
    return PerformanceNote(
        perf_note_id=f"pn_{idx:05d}",
        onset_ms=onset_ms,
        offset_ms=offset_ms,
        effective_offset_ms=offset_ms,
        pitch_midi=pitch,
        velocity=vel,
        onset_confidence=conf,
        frame_confidence=conf,
        source="ml_amt",
    )


def _make_perf(
    notes: list[PerformanceNote],
    pedal_events: list[PedalControlEvent] | None = None,
) -> PerformanceTranscription:
    return PerformanceTranscription(
        run_id="run_test_01",
        provider_id="local_transkun_v2",
        provider_version="2.0.0",
        created_at_iso="2026-12-13T12:00:00+00:00",
        audio_timeline_hash="test_hash_001",
        a4_hz_used=440.0,
        notes=notes,
        pedal_events=pedal_events or [],
        raw_beats=[],
        low_confidence_regions=[],
    )


# ---------------------------------------------------------------------------
# 1. Beat Tracking, Continuous Rubato TempoMap, Meter & Locked Beat Anchors
# ---------------------------------------------------------------------------


def test_rubato_beat_tracking_and_locked_anchors() -> None:
    # 16-beat performance starting at 100 BPM (600 ms/beat) and ritarding to 75 BPM (800 ms/beat)
    notes: list[PerformanceNote] = []
    t_ms = 0.0
    nid = 0
    for b in range(16):
        period = 600.0 + 200.0 * (b / 15.0)
        bass = 48 if b % 4 == 0 else 55
        mel = 60 + (b % 5) * 2
        nid += 1
        notes.append(
            _make_note(nid, bass, t_ms, t_ms + period * 0.85, vel=98 if b % 4 == 0 else 76)
        )
        nid += 1
        notes.append(_make_note(nid, mel, t_ms, t_ms + period * 0.8, vel=88))
        t_ms += period

    perf = _make_perf(notes)
    res = analyze_beats_and_meter(perf, MusicalityParams(rubato_tracking_strength=0.9))
    assert 65.0 <= res.nominal_bpm <= 115.0
    assert res.time_signature.numerator in (2, 3, 4)

    # Monotonic round-trip across rubato TempoMap
    anchors = res.tempo_map.anchors
    assert len(anchors) >= 16
    for i in range(1, len(anchors)):
        assert anchors[i].audio_ms > anchors[i - 1].audio_ms
        assert anchors[i].musical_beat > anchors[i - 1].musical_beat

    for probe_ms in (250.0, 1800.0, 5200.0, 9100.0):
        b = audio_ms_to_beat(probe_ms, res.tempo_map)
        recovered = beat_to_audio_ms(b, res.tempo_map)
        assert abs(recovered - probe_ms) < 0.05

    # Verify ×2 tempo multiplier doubles nominal BPM
    res_2x = analyze_beats_and_meter(perf, MusicalityParams(tempo_scale_multiplier=2))
    assert abs(res_2x.nominal_bpm - res.nominal_bpm * 2.0) <= 1.0

    # Verify user-locked Beat-Warp anchor survives re-tracking verbatim
    locked = [
        BeatAnchor(
            anchor_id="ba_user_pin",
            musical_beat=4.0,
            audio_ms=2650.0,
            measure_number=2,
            beat_in_measure=1.0,
            is_downbeat=True,
            locked_by_user=True,
        )
    ]
    res_locked = analyze_beats_and_meter(perf, MusicalityParams(), locked_anchors=locked)
    pinned = next(a for a in res_locked.tempo_map.anchors if a.anchor_id == "ba_user_pin")
    assert pinned.locked_by_user is True
    assert abs(pinned.audio_ms - 2650.0) < 0.01


def test_waltz_3_4_meter_detection() -> None:
    # Clear 3/4 waltz: strong bass beat 1, lighter upper chords beats 2 & 3
    notes: list[PerformanceNote] = []
    nid = 0
    for bar in range(8):
        base = bar * 1800.0
        nid += 1
        notes.append(_make_note(nid, 48, base, base + 550.0, vel=108))
        for sub in (1, 2):
            t = base + sub * 600.0
            for p in (60, 64, 67):
                nid += 1
                notes.append(_make_note(nid, p, t, t + 450.0, vel=72))
    res = analyze_beats_and_meter(_make_perf(notes), MusicalityParams())
    assert res.time_signature == TimeSignature(numerator=3, denominator=4)


# ---------------------------------------------------------------------------
# 2. Key Signature Estimation & PS13-Inspired Enharmonic Spelling
# ---------------------------------------------------------------------------


def test_key_signature_and_enharmonic_spelling() -> None:
    # C minor progression: Cm (C-Eb-G), Fm (F-Ab-C), G7 (G-B-D-F), Cm (C-Eb-G)
    chords = [
        (0.0, [48, 60, 63, 67]),
        (1000.0, [41, 60, 65, 68]),
        (2000.0, [43, 59, 62, 65, 67]),
        (3000.0, [48, 60, 63, 67]),
    ]
    notes: list[PerformanceNote] = []
    nid = 0
    for start, pitches in chords:
        for p in pitches:
            nid += 1
            notes.append(_make_note(nid, p, start, start + 900.0, vel=88))

    key_sig, _ = estimate_key_signature(notes, MusicalityParams())
    assert key_sig == KeySignature(fifths=-3, mode="minor")

    spelled = spell_notes_in_context(notes, key_sig)
    eb_notes = [spelled[n.perf_note_id] for n in notes if n.pitch_midi == 63]
    ab_notes = [spelled[n.perf_note_id] for n in notes if n.pitch_midi == 68]
    assert all(sp.step == "E" and sp.alter == -1 for sp in eb_notes)
    assert all(sp.step == "A" and sp.alter == -1 for sp in ab_notes)

    # Voice-leading chromatic passing tones in C major:
    # Ascending C4 -> C#4 -> D4, Descending D4 -> Db4 -> C4
    vl_notes = [
        _make_note(1, 60, 0.0, 350.0),
        _make_note(2, 61, 400.0, 750.0),  # Ascending -> C#4
        _make_note(3, 62, 800.0, 1150.0),
        _make_note(4, 62, 1600.0, 1950.0),
        _make_note(5, 61, 2000.0, 2350.0),  # Descending -> Db4
        _make_note(6, 60, 2400.0, 2750.0),
    ]
    vl_spelled = spell_notes_in_context(vl_notes, KeySignature(fifths=0, mode="major"))
    assert vl_spelled["pn_00002"] == SpelledPitch(step="C", alter=1, octave=4)
    assert vl_spelled["pn_00005"] == SpelledPitch(step="D", alter=-1, octave=4)


# ---------------------------------------------------------------------------
# 3. Gestures, DP Parsimony Quantizer (Triplets & Swing)
# ---------------------------------------------------------------------------


def test_quantizer_gestures_triplets_and_swing() -> None:
    tempo_map = TempoMap(
        anchors=[
            BeatAnchor(
                anchor_id=f"ba_{i}",
                musical_beat=float(i),
                audio_ms=float(i * 600.0),
                measure_number=(i // 4) + 1,
                beat_in_measure=float((i % 4) + 1),
                is_downbeat=(i % 4 == 0),
            )
            for i in range(13)
        ],
        nominal_bpm=100.0,
    )

    # Beat 0: grace note B3 (45 ms) -> C4 principal + clustered chord E4 (+18 ms), G4 (+26 ms)
    # Beat 2: triplet 8ths (0, 200, 400 ms within 600 ms beat)
    # Beat 4: rolled arpeggio (4 notes spaced 35 ms apart with overlapping sustain)
    notes = [
        _make_note(1, 59, 0.0, 45.0, vel=64),  # Grace note
        _make_note(2, 60, 50.0, 560.0, vel=92),
        _make_note(3, 64, 68.0, 560.0, vel=88),
        _make_note(4, 67, 76.0, 560.0, vel=86),
        # Triplet 8ths on beat 2 (1200, 1400, 1600 ms)
        _make_note(5, 69, 1200.0, 1390.0, vel=85),
        _make_note(6, 71, 1400.0, 1590.0, vel=85),
        _make_note(7, 72, 1600.0, 1790.0, vel=85),
        # Rolled arpeggio on beat 4 (2400, 2435, 2470, 2505 ms)
        _make_note(8, 48, 2400.0, 2950.0, vel=80),
        _make_note(9, 55, 2435.0, 2950.0, vel=82),
        _make_note(10, 60, 2470.0, 2950.0, vel=84),
        _make_note(11, 64, 2505.0, 2950.0, vel=86),
    ]

    drafts = quantize_performance_notes(notes, tempo_map, MusicalityParams(allow_triplets=True))
    by_id = {d.perf_note.perf_note_id: d for d in drafts}

    assert by_id["pn_00001"].is_grace_note is True
    # Clustered chord aligns onto identical onset beat
    assert (
        by_id["pn_00002"].onset_beat == by_id["pn_00003"].onset_beat == by_id["pn_00004"].onset_beat
    )
    # Triplets detected on beat 2
    assert by_id["pn_00005"].tuplet_ratio is not None
    assert by_id["pn_00005"].tuplet_ratio.actual == 3
    # Rolled arpeggio tagged with arpeggiate articulation & aligned onset
    assert "arpeggiate" in by_id["pn_00008"].articulations
    assert by_id["pn_00008"].onset_beat == by_id["pn_00011"].onset_beat

    # Swing feel de-swinging: offbeat at 0.65 beats straightens to 0.50 beats
    swung_notes = [
        _make_note(20, 60, 0.0, 350.0),
        _make_note(21, 62, 390.0, 580.0),  # 0.65 beats
        _make_note(22, 64, 600.0, 950.0),
        _make_note(23, 65, 990.0, 1180.0),  # 1.65 beats
    ]
    swung_drafts = quantize_performance_notes(
        swung_notes, tempo_map, MusicalityParams(swing_feel=0.85, min_grid_division=8)
    )
    sw_by_id = {d.perf_note.perf_note_id: d for d in swung_drafts}
    assert abs(sw_by_id["pn_00021"].onset_beat - 0.5) < 1e-4
    assert abs(sw_by_id["pn_00023"].onset_beat - 1.5) < 1e-4


# ---------------------------------------------------------------------------
# 4. Viterbi DP Hand Separation & Multi-Voice Polyphony
# ---------------------------------------------------------------------------


def test_viterbi_hand_split_and_multivoice_separation() -> None:
    tempo_map = TempoMap(
        anchors=[
            BeatAnchor(
                anchor_id=f"ba_{i}",
                musical_beat=float(i),
                audio_ms=float(i * 500.0),
                measure_number=(i // 4) + 1,
                beat_in_measure=float((i % 4) + 1),
                is_downbeat=(i % 4 == 0),
            )
            for i in range(9)
        ],
        nominal_bpm=120.0,
    )

    # LH holds sustained C3 (48, 2 beats) while playing moving G3/A3 eighths (voice 2!)
    # RH plays melody E4 -> C4 -> B3 (dips below C4!) -> C4 while LH stays around C3
    notes = [
        _make_note(1, 48, 0.0, 1000.0),  # LH sustained bass
        _make_note(2, 55, 250.0, 480.0),  # LH inner moving voice
        _make_note(3, 57, 500.0, 730.0),  # LH inner moving voice
        _make_note(4, 64, 0.0, 480.0),  # RH melody E4
        _make_note(5, 60, 500.0, 980.0),  # RH melody C4
        _make_note(6, 59, 1000.0, 1480.0),  # RH melody dips to B3 (continuity keeps in RH!)
        _make_note(7, 48, 1000.0, 1980.0),  # LH bass C3 at beat 2
        _make_note(8, 62, 1500.0, 1980.0),  # RH melody D4
    ]
    drafts = quantize_performance_notes(notes, tempo_map, MusicalityParams())
    hv = assign_hands_and_voices(
        drafts, MusicalityParams(hand_split_strategy="auto_smart", max_voices_per_staff=2)
    )

    # Bass C3 is LH, upper melody E4/C4/B3/D4 is RH (B3 kept smoothly in RH by continuity + span!)
    assert hv["pn_00001"].hand == "LH"
    assert hv["pn_00007"].hand == "LH"
    assert hv["pn_00004"].hand == "RH"
    assert (
        hv["pn_00006"].hand == "RH"
    )  # B3 stays in RH rather than stretching LH C3->B3 (11 semi) + jumping!

    # Sustained LH bass (pn_00001) + overlapping moving inner note (pn_00002) separate into 2 voices
    assert hv["pn_00001"].voice != hv["pn_00002"].voice


# ---------------------------------------------------------------------------
# 5. Dynamics, Hairpins, Hysteresis Pedal & Offline Chord Symbols
# ---------------------------------------------------------------------------


def test_dynamics_pedal_hysteresis_and_offline_chords() -> None:
    tempo_map = TempoMap(
        anchors=[
            BeatAnchor(
                anchor_id=f"ba_{i}",
                musical_beat=float(i),
                audio_ms=float(i * 500.0),
                measure_number=(i // 4) + 1,
                beat_in_measure=float((i % 4) + 1),
                is_downbeat=(i % 4 == 0),
            )
            for i in range(17)
        ],
        nominal_bpm=120.0,
    )
    time_sig = TimeSignature(numerator=4, denominator=4)
    key_sig = KeySignature(fifths=0, mode="major")

    # Bar 1: C major (pp/p), Bar 2: Am (mp), Bar 3: F major (mf), Bar 4: G7 -> C (f/ff crescendo)
    progression = [
        (0.0, [48, 60, 64, 67], 40),  # C
        (2000.0, [45, 60, 64, 69], 62),  # Am
        (4000.0, [41, 60, 65, 69], 86),  # F
        (6000.0, [43, 59, 62, 65, 67], 112),  # G7
    ]
    notes: list[PerformanceNote] = []
    nid = 0
    for start, pitches, vel in progression:
        for beat_off in (0.0, 500.0, 1000.0, 1500.0):
            for p in pitches:
                nid += 1
                notes.append(
                    _make_note(nid, p, start + beat_off, start + beat_off + 450.0, vel=vel)
                )

    params = MusicalityParams(show_chord_symbols=True, chord_symbol_style="standard")
    drafts = quantize_performance_notes(notes, tempo_map, params)
    dyns = extract_dynamics_and_hairpins(drafts, time_sig, params)
    assert any(d.kind == "point" for d in dyns)
    assert any(d.kind == "crescendo" for d in dyns)

    chords = extract_chord_symbols(notes, tempo_map, time_sig, key_sig, params)
    symbols = [c.symbol for c in chords]
    assert "C" in symbols
    assert "Am" in symbols
    assert "F" in symbols
    assert any(s.startswith("G") for s in symbols)

    # Roman numeral style formatting check
    roman_chords = extract_chord_symbols(
        notes, tempo_map, time_sig, key_sig, MusicalityParams(chord_symbol_style="roman")
    )
    assert any(c.symbol == "I" for c in roman_chords)

    # Continuous 50 Hz CC64 sustain curve with a quick syncopated re-pedal retake at 2000 ms
    pedal_events: list[PedalControlEvent] = []
    for idx in range(200):  # 0 .. 4000 ms at 20 ms hop
        t = idx * 20.0
        val = 115 if (100.0 <= t <= 1940.0 or 2060.0 <= t <= 3800.0) else 10
        pedal_events.append(
            PedalControlEvent(event_id=f"pe_{idx}", pedal_type="sustain", time_ms=t, value=val)
        )
    ped_spans = extract_pedal_spans(pedal_events, tempo_map, time_sig, params)
    assert len(ped_spans) == 1
    assert len(ped_spans[0].retake_positions) == 1


# ---------------------------------------------------------------------------
# 6. Full Pipeline: Nocturne Fixture, < 3 s 3-Min Benchmark & Pinned Invariance
# ---------------------------------------------------------------------------


def test_full_pipeline_nocturne_and_pinned_measure_invariance() -> None:
    raw = json.loads(NOCTURNE_PERF_PATH.read_text(encoding="utf-8"))
    perf = PerformanceTranscription.model_validate(raw)

    t0 = time.perf_counter()
    mus1, score1 = analyze_and_quantize(perf, MusicalityParams(), title="Nocturne Test")
    elapsed = time.perf_counter() - t0
    assert elapsed < 3.0
    assert isinstance(score1, ScoreDocument)
    assert len(score1.measures) >= 10
    assert len(mus1.note_assignments) > 400

    # Verify every score note traces back to Layer 1 sourcePerfNoteIds and valid measure ticks
    for m in score1.measures:
        for sn in m.notes:
            assert len(sn.source_perf_note_ids) >= 1
            assert 0 <= sn.onset_tick < m.duration_ticks
            assert sn.onset_tick + sn.duration_ticks <= m.duration_ticks

    # Manually edit & pin Measure 2, then re-quantize with totally different parameters
    pinned_m2 = score1.measures[1].model_copy(deep=True)
    pinned_m2.user_pinned = True
    sentinel_note = ScoreNote(
        note_id="n_user_pinned_sentinel",
        source_perf_note_ids=[],
        pitch=SpelledPitch(step="G", alter=1, octave=5),
        onset_tick=0,
        duration_ticks=960,
        notated_duration="quarter",
        staff=1,
        voice=1,
        user_pinned=True,
    )
    pinned_m2.notes.append(sentinel_note)
    modified_score = score1.model_copy(deep=True)
    modified_score.measures[1] = pinned_m2
    pinned_json_before = pinned_m2.model_dump_json(by_alias=True)

    pins = PinnedOverrides(pinned_measure_numbers=[2], pinned_note_ids=["n_user_pinned_sentinel"])
    alt_params = MusicalityParams(
        hand_split_strategy="fixed_split",
        hand_split_center_midi=64,
        min_grid_division=8,
        key_sig_override=KeySignature(fifths=2, mode="major"),
        show_chord_symbols=False,
    )
    _, score2 = analyze_and_quantize(
        perf,
        alt_params,
        existing_score=modified_score,
        pinned_overrides=pins,
    )

    # Measure 2 MUST be byte-for-byte identical!
    assert score2.measures[1].model_dump_json(by_alias=True) == pinned_json_before
    # Measure 1 (unlocked) updated to D major override!
    assert score2.measures[0].key_signature == KeySignature(fifths=2, mode="major")


def test_stage2_speed_gate_3_minute_dense_performance() -> None:
    """Gate: full Stage 2 pipeline runs in < 3.0 s on a 3-minute (~1,600-note) piece."""
    notes: list[PerformanceNote] = []
    nid = 0
    # 180 seconds at 100 BPM = 300 beats, ~5.3 notes/beat -> 1,600 notes
    for b in range(300):
        t_base = b * 600.0 + 18.0 * math.sin(b * 0.15)  # Expressive rubato wave
        # LH arpeggio + bass
        for sub, p in ((0.0, 48 + (b % 4) * 2), (200.0, 55), (400.0, 60)):
            nid += 1
            notes.append(_make_note(nid, p, t_base + sub, t_base + sub + 320.0, vel=76))
        # RH dyad/melody
        for p in (67 + (b % 7), 72 + (b % 5)):
            nid += 1
            notes.append(_make_note(nid, p, t_base, t_base + 520.0, vel=92))

    # 3 minutes of ~50 Hz pedal curve (9,000 samples)
    pedals = [
        PedalControlEvent(
            event_id=f"p_{i}",
            pedal_type="sustain",
            time_ms=i * 20.0,
            value=110 if (i % 120) < 105 else 15,
        )
        for i in range(9000)
    ]

    perf = _make_perf(notes, pedal_events=pedals)
    t0 = time.perf_counter()
    mus, score = analyze_and_quantize(perf, MusicalityParams())
    elapsed = time.perf_counter() - t0

    assert elapsed < 3.0, f"Stage 2 took {elapsed:.3f}s on 3-min dense piece (gate < 3.0s)"
    assert len(score.measures) >= 60
    assert len(mus.chord_symbols) >= 1


# ---------------------------------------------------------------------------
# 7. Stage 3 Optional Copilot: Offline Default, Strict Validator & Mocked LLMs
# ---------------------------------------------------------------------------


def _sample_score() -> ScoreDocument:
    return ScoreDocument(
        measures=[
            ScoreMeasure(
                measure_id="m_001",
                measure_number=1,
                duration_ticks=3840,
                time_signature=TimeSignature(numerator=4, denominator=4),
                key_signature=KeySignature(fifths=-3, mode="minor"),
                notes=[
                    ScoreNote(
                        note_id="n_00001",
                        pitch=SpelledPitch(step="C", alter=0, octave=4),
                        onset_tick=0,
                        duration_ticks=960,
                        notated_duration="quarter",
                        staff=1,
                        voice=1,
                    ),
                    ScoreNote(
                        note_id="n_00002",
                        pitch=SpelledPitch(step="E", alter=-1, octave=4),
                        onset_tick=960,
                        duration_ticks=960,
                        notated_duration="quarter",
                        staff=1,
                        voice=1,
                    ),
                ],
            ),
            ScoreMeasure(
                measure_id="m_002",
                measure_number=2,
                duration_ticks=3840,
                notes=[
                    ScoreNote(
                        note_id="n_00003",
                        pitch=SpelledPitch(step="G", alter=0, octave=4),
                        onset_tick=0,
                        duration_ticks=1920,
                        notated_duration="half",
                        staff=1,
                        voice=1,
                    )
                ],
            ),
        ]
    )


def test_copilot_zero_network_offline_default() -> None:
    calls: list[httpx.Request] = []

    def fail_on_network(req: httpx.Request) -> httpx.Response:
        calls.append(req)
        raise AssertionError("Copilot must NEVER make network calls when disabled!")

    client = MusicalityCopilotClient(
        state=CopilotRuntimeState(settings=CopilotSettings()),  # enabled=False by default
        transport=httpx.MockTransport(fail_on_network),
    )
    assert client.state.settings.enabled is False
    assert client.state.settings.provider == "disabled"

    conn = client.test_connection()
    assert conn["ok"] is False
    with pytest.raises(CopilotDisabledError):
        client.suggest_refinements(_sample_score())
    assert calls == []

    # Offline mock helper still works with zero network
    mock_sugs = generate_offline_mock_suggestions(_sample_score(), "Make it allegro")
    assert len(mock_sugs) == 1
    assert "Allegro" in mock_sugs[0].title


def test_copilot_patch_validator_accepts_valid_and_rejects_adversarial() -> None:
    score = _sample_score()

    # Valid fenced JSON mixed with malicious/hallucinated suggestions
    raw = """Here are my suggestions:
```json
{
  "suggestions": [
    {
      "scope": "tempo_text",
      "title": "Expressive tempo header",
      "rationale": "Lyrical minor opening",
      "startMeasure": 1,
      "endMeasure": 2,
      "commands": [
        {
          "commandType": "update_metadata",
          "description": "Set tempo text",
          "payload": {"tempoText": "Andante espressivo"}
        },
        {
          "commandType": "move_note_staff",
          "description": "Move n_00002 to LH",
          "payload": {"noteId": "n_00002", "staff": 2}
        }
      ]
    },
    {
      "scope": "hand_split",
      "title": "Hallucinated note ID",
      "rationale": "Should be rejected",
      "startMeasure": 1,
      "endMeasure": 1,
      "commands": [
        {
          "commandType": "move_note_staff",
          "description": "Fake note",
          "payload": {"noteId": "n_99999_fake", "staff": 2}
        }
      ]
    },
    {
      "scope": "cleanup",
      "title": "Disallowed destructive delete",
      "rationale": "Should be rejected",
      "startMeasure": 1,
      "endMeasure": 1,
      "commands": [
        {
          "commandType": "delete_note",
          "description": "Delete everything",
          "payload": {"noteId": "n_00001"}
        }
      ]
    },
    {
      "scope": "expression",
      "title": "Out of bounds measure",
      "rationale": "Should be rejected",
      "startMeasure": 1,
      "endMeasure": 99,
      "commands": [
        {
          "commandType": "apply_copilot_patch",
          "description": "Add dynamic",
          "payload": {"op": "add_dynamic", "measure": 1, "marking": "mf"}
        }
      ]
    }
  ]
}
```
"""
    res = validate_copilot_response(raw, score)
    assert len(res.suggestions) == 1
    assert len(res.suggestions[0].commands) == 2
    assert len(res.rejected_reasons) >= 3

    # Completely malformed text rejected cleanly without crashing
    bad = validate_copilot_response("not json at all {{{", score)
    assert bad.suggestions == []
    assert len(bad.rejected_reasons) == 1


def test_copilot_tailscale_ollama_openai_compat_and_multimodal_gemini(tmp_path: Path) -> None:
    score = _sample_score()
    valid_reply_json = json.dumps(
        {
            "suggestions": [
                {
                    "scope": "chords",
                    "title": "Refine Cm9 harmony",
                    "rationale": "Matches extended nocturne voicing",
                    "startMeasure": 1,
                    "endMeasure": 2,
                    "commands": [
                        {
                            "commandType": "apply_copilot_patch",
                            "description": "Set Cm9 on bar 1",
                            "payload": {
                                "op": "refine_chord_symbol",
                                "measure": 1,
                                "beat": 1.0,
                                "symbol": "Cm9",
                            },
                        }
                    ],
                }
            ]
        }
    )

    # 1. Tailscale / LAN Ollama (http://gpu-host.tailnet.ts.net:11434)
    ollama_reqs: list[httpx.Request] = []

    def ollama_handler(req: httpx.Request) -> httpx.Response:
        ollama_reqs.append(req)
        if req.url.path == "/api/tags":
            return httpx.Response(200, json={"models": [{"name": "qwen2.5:14b"}]})
        if req.url.path == "/api/chat":
            return httpx.Response(200, json={"message": {"content": valid_reply_json}})
        return httpx.Response(404)

    ollama_client = MusicalityCopilotClient(
        state=CopilotRuntimeState(
            settings=CopilotSettings(
                enabled=True,
                provider="ollama",
                endpoint_url="http://gpu-host.tailnet.ts.net:11434",
                model="qwen2.5:14b",
                is_remote_tailscale_or_lan=True,
            )
        ),
        transport=httpx.MockTransport(ollama_handler),
    )
    assert ollama_client.test_connection()["ok"] is True
    ol_res = ollama_client.suggest_refinements(score, user_prompt="Polish chords")
    assert len(ol_res.suggestions) == 1
    assert any(
        r.url.host == "gpu-host.tailnet.ts.net" and r.url.path == "/api/chat" for r in ollama_reqs
    )

    # 2. Tailscale / LAN OpenAI-compatible (http://gpu-host.tailnet.ts.net:11434/v1)
    oai_reqs: list[httpx.Request] = []

    def oai_handler(req: httpx.Request) -> httpx.Response:
        oai_reqs.append(req)
        if req.url.path.endswith("/models"):
            return httpx.Response(200, json={"data": [{"id": "qwen2.5:14b"}]})
        if req.url.path.endswith("/chat/completions"):
            return httpx.Response(
                200,
                json={"choices": [{"message": {"content": valid_reply_json}}]},
            )
        return httpx.Response(404)

    oai_client = MusicalityCopilotClient(
        state=CopilotRuntimeState(
            settings=CopilotSettings(
                enabled=True,
                provider="openai_compatible",
                endpoint_url="http://gpu-host.tailnet.ts.net:11434/v1",
                model="qwen2.5:14b",
                is_remote_tailscale_or_lan=True,
            ),
            runtime_api_key="lan-token",
        ),
        transport=httpx.MockTransport(oai_handler),
    )
    assert oai_client.test_connection()["ok"] is True
    oai_res = oai_client.suggest_refinements(score)
    assert len(oai_res.suggestions) == 1
    assert any(r.headers.get("authorization") == "Bearer lan-token" for r in oai_reqs)

    # 3. Google Gemini API with multimodal base64 audio excerpt
    gem_bodies: list[dict[str, Any]] = []

    def gemini_handler(req: httpx.Request) -> httpx.Response:
        if req.method == "GET":
            return httpx.Response(200, json={"name": "models/gemini-2.5-flash"})
        gem_bodies.append(json.loads(req.content.decode("utf-8")))
        return httpx.Response(
            200,
            json={"candidates": [{"content": {"parts": [{"text": valid_reply_json}]}}]},
        )

    audio_clip = tmp_path / "excerpt.flac"
    audio_clip.write_bytes(b"fLaC_mock_excerpt_bytes")

    gem_client = MusicalityCopilotClient(
        state=CopilotRuntimeState(
            settings=CopilotSettings(
                enabled=True,
                provider="gemini",
                model="gemini-2.5-flash",
                allow_audio_excerpts=True,
            ),
            runtime_api_key="test-gemini-key",
        ),
        transport=httpx.MockTransport(gemini_handler),
    )
    assert gem_client.test_connection()["ok"] is True
    gem_res = gem_client.suggest_refinements(score, audio_excerpt_path=audio_clip)
    assert len(gem_res.suggestions) == 1
    assert len(gem_bodies) == 1
    parts = gem_bodies[0]["contents"][0]["parts"]
    assert any("inlineData" in p and p["inlineData"]["mimeType"] == "audio/flac" for p in parts)


# ---------------------------------------------------------------------------
# 8. FastAPI Sub-Routers: /requantize, /transcribe-and-engrave, /copilot/*
# ---------------------------------------------------------------------------


def test_musicality_and_copilot_fastapi_routers(tmp_path: Path) -> None:
    import soundfile as sf

    from rubato.copilot.providers import get_copilot_client

    app = FastAPI()
    lib = ProjectLibrary(data_dir=tmp_path / "projects", seed_sample=True)
    app.state.library = lib
    app.include_router(musicality_router)
    app.include_router(copilot_router)
    client = TestClient(app)

    # 1. Requantize seeded Nocturne sample project with pinned Measure 1
    r_req = client.post(
        "/api/projects/nocturne-c-minor-sample/requantize",
        json={
            "params": {"minGridDivision": 8, "showChordSymbols": True},
            "pinnedOverrides": {"pinnedMeasureNumbers": [1]},
        },
    )
    assert r_req.status_code == 200
    bundle = ProjectBundle.model_validate(r_req.json())
    assert bundle.score.measures[0].user_pinned is True
    assert bundle.musicality is not None
    assert bundle.musicality.params.min_grid_division == 8

    # 2. Transcribe-and-engrave end-to-end on a brand-new project with uploaded piano FLAC
    created = lib.create_project(ProjectCreateRequest(name="Live Piano Test"))
    pid = created.manifest.project_id

    piano_audio = render_piano_audio(c_major_progression_notes(), sample_rate_hz=48000, a4_hz=440.0)
    wav_tmp = tmp_path / "take.flac"
    sf.write(str(wav_tmp), piano_audio, 48000, format="FLAC", subtype="PCM_24")

    r_te = client.post(
        f"/api/projects/{pid}/transcribe-and-engrave",
        files={"file": ("take.flac", wav_tmp.read_bytes(), "audio/flac")},
        data={"provider_id": "local_spectral_baseline", "allow_fallback": "true"},
    )
    assert r_te.status_code == 200
    te_json = r_te.json()
    te_bundle = ProjectBundle.model_validate(te_json["project"])
    assert te_bundle.performance is not None
    assert len(te_bundle.performance.notes) >= 5
    assert te_bundle.musicality is not None
    assert len(te_bundle.score.measures) >= 1
    assert te_json["metrics"]["stage2ElapsedSec"] < 3.0

    # 3. Copilot endpoints (offline disabled by default -> 400; then enabled with mock transport)
    r_cfg = client.get("/api/copilot/config")
    assert r_cfg.status_code == 200
    assert r_cfg.json()["settings"]["enabled"] is False

    r_dis = client.post(f"/api/projects/{pid}/copilot/polish", json={})
    assert r_dis.status_code == 400

    # Inject mock transport on singleton client, enable Ollama, test polish + ask, then reset
    cop_client = get_copilot_client()
    prev_transport = cop_client._transport
    try:
        reply = json.dumps(
            {
                "suggestions": [
                    {
                        "scope": "tempo_text",
                        "title": "Set Andante cantabile",
                        "rationale": "Expressive piano arpeggio",
                        "startMeasure": 1,
                        "endMeasure": 1,
                        "commands": [
                            {
                                "commandType": "update_metadata",
                                "description": "Set tempoText",
                                "payload": {"tempoText": "Andante cantabile"},
                            }
                        ],
                    }
                ]
            }
        )
        cop_client._transport = httpx.MockTransport(
            lambda req: (
                httpx.Response(200, json={"models": [{"name": "qwen2.5:14b"}]})
                if req.url.path == "/api/tags"
                else httpx.Response(200, json={"message": {"content": reply}})
            )
        )

        r_put = client.put(
            "/api/copilot/config",
            json={
                "settings": {
                    "enabled": True,
                    "provider": "ollama",
                    "endpointUrl": "http://gpu-host.tailnet.ts.net:11434",
                    "model": "qwen2.5:14b",
                    "isRemoteTailscaleOrLan": True,
                }
            },
        )
        assert r_put.status_code == 200
        assert r_put.json()["settings"]["enabled"] is True

        r_test = client.post("/api/copilot/test-connection")
        assert r_test.status_code == 200
        assert r_test.json()["ok"] is True

        r_pol = client.post(f"/api/projects/{pid}/copilot/polish", json={})
        assert r_pol.status_code == 200
        assert len(r_pol.json()["suggestions"]) == 1

        r_ask = client.post(
            f"/api/projects/{pid}/copilot/ask",
            json={"prompt": "Add expressive tempo text"},
        )
        assert r_ask.status_code == 200
        assert len(r_ask.json()["suggestions"]) == 1
    finally:
        # Reset singleton Copilot strictly back to offline disabled default
        cop_client._transport = prev_transport
        cop_client.state.settings = CopilotSettings()
        cop_client.state.runtime_api_key = None
