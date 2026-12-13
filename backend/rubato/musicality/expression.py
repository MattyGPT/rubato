"""Dynamics, hairpins, articulations, sustain pedal & offline chord-symbol engine.

Implements Stage 2.7 (Dynamics, Articulations & Sustain Pedal Notation) and
Stage 2.8 (100% Offline Beat-Windowed Harmonic Chord-Symbol HMM):
  - Adaptive piece-quantile velocity -> terraced ``pp``..``ff`` markings + linear-trend
    crescendo/decrescendo hairpin wedges (controlled by ``dynamic_density`` &
    ``dynamics_sensitivity``).
  - Pre-pedal duration ratio & velocity-spike articulations (``staccato``, ``accent``,
    ``marcato``).
  - Schmitt-trigger hysteresis sustain pedal spans (CC64 press >= 76, release <= 45,
    min hold >= 120 ms, syncopated re-pedal notch detection < 220 ms).
  - Offline symbolic chord-symbol extraction: beat-windowed pitch-class + bass-inversion
    template matching with diatonic key priors, Viterbi harmonic-rhythm smoothing,
    key-aligned spelling, and ``standard`` / ``jazz`` / ``roman`` formatting.
"""

from __future__ import annotations

import math

import numpy as np

from rubato.schema import (
    ArticulationType,
    ChordSymbolEvent,
    DynamicMarking,
    DynamicSpan,
    KeySignature,
    MeasureBeatPos,
    MusicalityParams,
    PedalControlEvent,
    PedalNotationSpan,
    PerformanceNote,
    TempoMap,
    TimeSignature,
)

from .beats import audio_ms_to_beat, beat_to_measure_and_beat
from .quantizer import QuantizedNoteDraft
from .spelling import spell_pitch_class_name

_DYNAMIC_TIERS: tuple[DynamicMarking, ...] = ("pp", "p", "mp", "mf", "f", "ff")

# Chord templates: (quality_key, pitch-class intervals, standard_suffix, jazz_suffix, prior_bonus)
_CHORD_TEMPLATES: tuple[tuple[str, tuple[int, ...], str, str, float], ...] = (
    ("maj", (0, 4, 7), "", "", 0.14),
    ("min", (0, 3, 7), "m", "m", 0.13),
    ("dim", (0, 3, 6), "dim", "°", 0.04),
    ("aug", (0, 4, 8), "aug", "+", 0.01),
    ("sus4", (0, 5, 7), "sus4", "sus4", 0.03),
    ("sus2", (0, 2, 7), "sus2", "sus2", 0.02),
    ("7", (0, 4, 7, 10), "7", "7", 0.09),
    ("maj7", (0, 4, 7, 11), "maj7", "Δ7", 0.07),
    ("m7", (0, 3, 7, 10), "m7", "m7", 0.08),
    ("m7b5", (0, 3, 6, 10), "m7b5", "ø7", 0.04),
    ("dim7", (0, 3, 6, 9), "dim7", "°7", 0.03),
    ("add9", (0, 2, 4, 7), "add9", "add9", 0.02),
)

_ROMAN_DEGREES_MAJ = ("I", "bII", "II", "bIII", "III", "IV", "#IV", "V", "bVI", "VI", "bVII", "VII")
_ROMAN_DEGREES_MIN = ("i", "bII", "ii", "III", "bIV", "iv", "#iv", "v", "VI", "vi", "VII", "vii")


def extract_articulations(
    drafts: list[QuantizedNoteDraft],
    tempo_map: TempoMap,
) -> dict[str, list[ArticulationType]]:
    """Detect staccato, accent, and marcato articulations from timing & velocity."""
    if not drafts:
        return {}

    ordered = sorted(drafts, key=lambda d: (d.onset_beat, d.perf_note.pitch_midi))
    vels = np.array([d.perf_note.velocity for d in ordered], dtype=np.float64)

    result: dict[str, list[ArticulationType]] = {}
    for idx, d in enumerate(ordered):
        arts = list(d.articulations)
        if not d.is_grace_note:
            # 1. Pre-pedal sounding ratio -> staccato
            perf_start_b = audio_ms_to_beat(d.perf_note.onset_ms, tempo_map)
            perf_end_b = audio_ms_to_beat(d.perf_note.offset_ms, tempo_map)
            perf_dur_b = max(0.01, perf_end_b - perf_start_b)
            ratio = perf_dur_b / max(d.duration_beats, 0.125)
            if ratio < 0.42 and d.duration_beats <= 1.0 and "staccato" not in arts:
                arts.append("staccato")

            # 2. Local velocity spike -> accent / marcato
            lo = max(0, idx - 4)
            hi = min(len(ordered), idx + 5)
            local_med = float(np.median(vels[lo:hi]))
            spike = d.perf_note.velocity - local_med
            if spike >= 32.0 and "marcato" not in arts:
                arts.append("marcato")
            elif spike >= 20.0 and "accent" not in arts:
                arts.append("accent")

        result[d.perf_note.perf_note_id] = arts
    return result


def extract_dynamics_and_hairpins(
    drafts: list[QuantizedNoteDraft],
    time_sig: TimeSignature,
    params: MusicalityParams,
    pickup_beats: float = 0.0,
) -> list[DynamicSpan]:
    """Map adaptive piece velocities to terraced dynamics (pp..ff) and hairpins."""
    if params.dynamic_density == "off" or not drafts:
        return []

    max_beat = max(d.onset_beat + d.duration_beats for d in drafts)
    n_beats = max(1, int(math.ceil(max_beat)))

    # Collect per-beat representative velocity (75th percentile captures melody dynamics cleanly)
    beat_vels = np.full(n_beats, np.nan, dtype=np.float64)
    by_beat: dict[int, list[int]] = {}
    for d in drafts:
        bi = max(0, min(n_beats - 1, int(math.floor(d.onset_beat))))
        by_beat.setdefault(bi, []).append(d.perf_note.velocity)

    all_vels = np.array([d.perf_note.velocity for d in drafts], dtype=np.float64)
    p05 = float(np.percentile(all_vels, 5.0))
    p95 = float(np.percentile(all_vels, 95.0))
    spread = max(18.0, p95 - p05)
    sens = max(0.0, min(1.0, float(params.dynamics_sensitivity)))

    last_v = float(np.median(all_vels))
    for bi in range(n_beats):
        if bi in by_beat:
            last_v = float(np.percentile(by_beat[bi], 75.0))
        beat_vels[bi] = last_v

    # Smooth beat envelope with 3-beat moving average
    if n_beats >= 3:
        kernel = np.array([0.25, 0.50, 0.25], dtype=np.float64)
        smooth_v = np.convolve(np.pad(beat_vels, 1, mode="edge"), kernel, mode="valid")
    else:
        smooth_v = beat_vels

    def _vel_to_tier(v: float) -> int:
        # Blend absolute MIDI velocity scale with piece-adaptive quantile scale
        abs_norm = (v - 25.0) / 92.0
        rel_norm = (v - p05) / spread
        blended = (1.0 - sens * 0.6) * abs_norm + (sens * 0.6) * rel_norm
        tier = int(round(max(0.0, min(1.0, blended)) * (len(_DYNAMIC_TIERS) - 1)))
        return max(0, min(len(_DYNAMIC_TIERS) - 1, tier))

    min_hold_beats = {"minimal": 6, "standard": 3, "detailed": 2}.get(params.dynamic_density, 3)

    spans: list[DynamicSpan] = []
    dyn_idx = 0

    # Always emit an initial dynamic at beat 0
    cur_tier = _vel_to_tier(float(smooth_v[0]))
    m0, b0 = beat_to_measure_and_beat(0.0, time_sig, pickup_beats)
    dyn_idx += 1
    spans.append(
        DynamicSpan(
            id=f"dyn_{dyn_idx:03d}",
            kind="point",
            marking=_DYNAMIC_TIERS[cur_tier],
            start_measure=m0,
            start_beat=b0,
            staff=1,
            placement="between",
        )
    )

    last_change_beat = 0
    for bi in range(1, n_beats):
        if bi - last_change_beat < min_hold_beats:
            continue
        cand_tier = _vel_to_tier(float(smooth_v[bi]))
        if abs(cand_tier - cur_tier) >= 1:
            # Confirm sustained shift over the next 2 beats (or end of piece)
            look = smooth_v[bi : min(n_beats, bi + 2)]
            if all(abs(_vel_to_tier(float(x)) - cur_tier) >= 1 for x in look):
                cur_tier = cand_tier
                last_change_beat = bi
                m, b = beat_to_measure_and_beat(float(bi), time_sig, pickup_beats)
                dyn_idx += 1
                spans.append(
                    DynamicSpan(
                        id=f"dyn_{dyn_idx:03d}",
                        kind="point",
                        marking=_DYNAMIC_TIERS[cur_tier],
                        start_measure=m,
                        start_beat=b,
                        staff=1,
                        placement="between",
                    )
                )

    # Hairpin detection (crescendo / decrescendo) over 4-beat windows
    win = 4
    bi = 0
    while bi + win <= n_beats:
        seg = smooth_v[bi : bi + win]
        t = np.arange(win, dtype=np.float64)
        t_m = float(np.mean(t))
        y_m = float(np.mean(seg))
        slope = float(np.sum((t - t_m) * (seg - y_m)) / max(float(np.sum((t - t_m) ** 2)), 1e-9))
        delta = slope * (win - 1)
        pred = y_m + slope * (t - t_m)
        ss_res = float(np.sum((seg - pred) ** 2))
        ss_tot = float(np.sum((seg - y_m) ** 2))
        r2 = 1.0 - ss_res / max(ss_tot, 1e-9)

        min_delta = 18.0 if params.dynamic_density == "minimal" else 13.0
        if abs(delta) >= min_delta and r2 >= 0.68:
            sm, sb = beat_to_measure_and_beat(float(bi), time_sig, pickup_beats)
            em, eb = beat_to_measure_and_beat(float(bi + win - 1), time_sig, pickup_beats)
            dyn_idx += 1
            spans.append(
                DynamicSpan(
                    id=f"dyn_{dyn_idx:03d}",
                    kind="crescendo" if delta > 0 else "decrescendo",
                    marking=None,
                    start_measure=sm,
                    start_beat=sb,
                    end_measure=em,
                    end_beat=eb,
                    staff=1,
                    placement="between",
                )
            )
            bi += win
        else:
            bi += 2

    return spans


def extract_pedal_spans(
    pedal_events: list[PedalControlEvent],
    tempo_map: TempoMap,
    time_sig: TimeSignature,
    params: MusicalityParams,
    pickup_beats: float = 0.0,
) -> list[PedalNotationSpan]:
    """Decode continuous CC64 sustain events with Schmitt-trigger hysteresis & retake notches."""
    if params.pedal_notation_style == "hidden":
        return []

    sustain = sorted(
        (e for e in pedal_events if e.pedal_type == "sustain"),
        key=lambda e: e.time_ms,
    )
    if not sustain:
        return []

    press_thresh = 76  # ~0.60
    release_thresh = 45  # ~0.35
    min_hold_ms = 120.0
    retake_gap_ms = 220.0

    raw_intervals: list[tuple[float, float]] = []
    pressed = False
    start_ms = 0.0

    for ev in sustain:
        if not pressed and ev.value >= press_thresh:
            pressed = True
            start_ms = ev.time_ms
        elif pressed and ev.value <= release_thresh:
            if ev.time_ms - start_ms >= min_hold_ms:
                raw_intervals.append((start_ms, ev.time_ms))
            pressed = False

    if pressed and sustain[-1].time_ms - start_ms >= min_hold_ms:
        raw_intervals.append((start_ms, sustain[-1].time_ms))

    if not raw_intervals:
        return []

    # Merge adjacent intervals separated by a quick syncopated re-pedal (< 220 ms)
    merged: list[tuple[float, float, list[float]]] = [
        (raw_intervals[0][0], raw_intervals[0][1], [])
    ]
    for s_ms, e_ms in raw_intervals[1:]:
        prev_s, prev_e, retakes = merged[-1]
        if s_ms - prev_e <= retake_gap_ms:
            retakes.append(round((prev_e + s_ms) * 0.5, 2))
            merged[-1] = (prev_s, e_ms, retakes)
        else:
            merged.append((s_ms, e_ms, []))

    style = "ped_star" if params.pedal_notation_style == "ped_star" else "bracket"
    spans: list[PedalNotationSpan] = []
    for idx, (s_ms, e_ms, retakes_ms) in enumerate(merged, start=1):
        sb_cont = round(audio_ms_to_beat(s_ms, tempo_map) * 2.0) / 2.0
        eb_cont = max(sb_cont + 0.5, round(audio_ms_to_beat(e_ms, tempo_map) * 2.0) / 2.0)
        sm, sb = beat_to_measure_and_beat(sb_cont, time_sig, pickup_beats)
        em, eb = beat_to_measure_and_beat(eb_cont, time_sig, pickup_beats)

        retake_pos: list[MeasureBeatPos] = []
        for rms in retakes_ms:
            rb_cont = round(audio_ms_to_beat(rms, tempo_map) * 2.0) / 2.0
            rm, rb = beat_to_measure_and_beat(rb_cont, time_sig, pickup_beats)
            retake_pos.append(MeasureBeatPos(measure_number=rm, beat=rb))

        spans.append(
            PedalNotationSpan(
                id=f"ped_span_{idx:03d}",
                pedal_type="sustain",
                start_measure=sm,
                start_beat=sb,
                end_measure=em,
                end_beat=eb,
                retake_positions=retake_pos,
                style=style,  # type: ignore[arg-type]
            )
        )
    return spans


def _format_chord_symbol(
    root_pc: int,
    quality: str,
    bass_pc: int | None,
    key_sig: KeySignature,
    style: str,
) -> tuple[str, str, str | None]:
    """Format chord symbol according to ``standard``, ``jazz``, or ``roman`` style."""
    root_name = spell_pitch_class_name(root_pc, key_sig)
    bass_name = (
        spell_pitch_class_name(bass_pc, key_sig)
        if bass_pc is not None and bass_pc != root_pc
        else None
    )

    if style == "roman":
        tonic_pc = (
            (key_sig.fifths * 7) % 12
            if key_sig.mode == "major"
            else ((key_sig.fifths * 7) - 3) % 12
        )
        rel = (root_pc - tonic_pc) % 12
        base_deg = _ROMAN_DEGREES_MAJ[rel] if key_sig.mode == "major" else _ROMAN_DEGREES_MIN[rel]
        if quality in ("min", "m7", "m7b5", "dim", "dim7"):
            base_deg = base_deg.lower()
        else:
            base_deg = base_deg.upper()
        q_ext = {
            "maj": "",
            "min": "",
            "dim": "°",
            "aug": "+",
            "7": "7",
            "maj7": "maj7",
            "m7": "7",
            "m7b5": "ø7",
            "dim7": "°7",
            "sus4": "sus4",
            "sus2": "sus2",
            "add9": "add9",
        }.get(quality, "")
        sym = f"{base_deg}{q_ext}"
        return sym, root_name, bass_name

    tpl = next((t for t in _CHORD_TEMPLATES if t[0] == quality), _CHORD_TEMPLATES[0])
    suffix = tpl[3] if style == "jazz" else tpl[2]
    sym = f"{root_name}{suffix}"
    if bass_name is not None:
        sym = f"{sym}/{bass_name}"
    return sym, root_name, bass_name


def extract_chord_symbols(
    notes: list[PerformanceNote],
    tempo_map: TempoMap,
    time_sig: TimeSignature,
    key_sig: KeySignature,
    params: MusicalityParams,
    pickup_beats: float = 0.0,
) -> list[ChordSymbolEvent]:
    """Offline beat/half-measure harmonic template matcher + Viterbi chord HMM."""
    if not params.show_chord_symbols or not notes:
        return []

    beats_per_measure = float(time_sig.numerator) * (4.0 / float(time_sig.denominator))
    # Harmonic window = half-measure in 4/4 (2 beats) or full measure in 3/4 / 2/4
    win_beats = 2.0 if beats_per_measure >= 4.0 else beats_per_measure

    note_spans: list[tuple[float, float, int, int]] = []
    max_beat = 0.0
    for n in notes:
        if (
            n.source == "ml_amt"
            and min(n.onset_confidence, n.frame_confidence) < params.confidence_threshold
        ):
            continue
        sb = max(0.0, audio_ms_to_beat(n.onset_ms, tempo_map))
        # Include pedal-extended acoustic resonance (effective_offset_ms) for harmonic context
        eb = max(sb + 0.25, audio_ms_to_beat(max(n.offset_ms, n.effective_offset_ms), tempo_map))
        note_spans.append((sb, eb, n.pitch_midi, n.velocity))
        max_beat = max(max_beat, eb)

    if not note_spans:
        return []

    n_windows = max(1, int(math.ceil(max_beat / win_beats)))

    # Build diatonic scale pitch classes for key-signature prior
    tonic_pc = (
        (key_sig.fifths * 7) % 12 if key_sig.mode == "major" else ((key_sig.fifths * 7) - 3) % 12
    )
    scale_intervals = (
        (0, 2, 4, 5, 7, 9, 11) if key_sig.mode == "major" else (0, 2, 3, 5, 7, 8, 10, 11)
    )
    diatonic_pcs = {(tonic_pc + iv) % 12 for iv in scale_intervals}

    # Build full chord vocabulary: 12 roots * len(_CHORD_TEMPLATES)
    vocab: list[tuple[int, str, np.ndarray, float]] = []
    for root in range(12):
        for q_name, intervals, _, _, prior in _CHORD_TEMPLATES:
            vec = np.zeros(12, dtype=np.float64)
            pcs = [(root + iv) % 12 for iv in intervals]
            for idx_iv, pc in enumerate(pcs):
                vec[pc] = 1.35 if idx_iv == 0 else 1.0
            vec /= np.linalg.norm(vec)
            diatonic_frac = sum(1 for pc in pcs if pc in diatonic_pcs) / len(pcs)
            vocab.append((root, q_name, vec, prior + 0.14 * diatonic_frac))

    n_chords = len(vocab)
    tpl_matrix = np.stack([v[2] for v in vocab], axis=0)  # (C, 12)
    priors = np.array([v[3] for v in vocab], dtype=np.float64)

    # Compute chroma & prominent bass pitch per window
    win_scores = np.full((n_windows, n_chords), -1e9, dtype=np.float64)
    win_bass_pc: list[int | None] = [None] * n_windows
    win_active: list[bool] = [False] * n_windows

    for w_idx in range(n_windows):
        w_start = w_idx * win_beats
        w_end = w_start + win_beats
        chroma = np.zeros(12, dtype=np.float64)
        bass_candidates: list[tuple[int, float]] = []

        for sb, eb, midi, vel in note_spans:
            ov = min(eb, w_end) - max(sb, w_start)
            if ov <= 0.02:
                continue
            weight = ov * (0.4 + 0.6 * (vel / 127.0))
            if midi < 56:
                weight *= 1.35
                bass_candidates.append((midi, weight))
            chroma[midi % 12] += weight

        c_norm = float(np.linalg.norm(chroma))
        if c_norm < 1e-6:
            win_scores[w_idx] = 0.0
            continue

        win_active[w_idx] = True
        chroma_u = chroma / c_norm
        sim = tpl_matrix @ chroma_u + priors

        if bass_candidates:
            # Lowest prominent bass note
            lowest_midi = min(m for m, _ in bass_candidates)
            b_pc = lowest_midi % 12
            win_bass_pc[w_idx] = b_pc
            for ci, (root, _, vec, _) in enumerate(vocab):
                if root == b_pc:
                    sim[ci] += 0.16
                elif vec[b_pc] > 0.0:
                    sim[ci] += 0.05

        win_scores[w_idx] = sim

    # Viterbi smoothing across windows (higher penalty to change chord on weak half-bar)
    dp = np.zeros((n_windows, n_chords), dtype=np.float64)
    back = np.zeros((n_windows, n_chords), dtype=np.int32)
    dp[0] = win_scores[0]

    for w_idx in range(1, n_windows):
        beat_pos = (w_idx * win_beats) % beats_per_measure
        is_barline = abs(beat_pos) < 1e-4
        change_pen = 0.10 if is_barline else 0.24

        prev = dp[w_idx - 1]
        best_prev_global = int(np.argmax(prev))
        best_prev_val = float(prev[best_prev_global])

        for ci in range(n_chords):
            stay_val = float(prev[ci])
            switch_val = best_prev_val - change_pen
            if stay_val >= switch_val:
                dp[w_idx, ci] = stay_val + float(win_scores[w_idx, ci])
                back[w_idx, ci] = ci
            else:
                dp[w_idx, ci] = switch_val + float(win_scores[w_idx, ci])
                back[w_idx, ci] = best_prev_global

    # Backtrack optimal chord sequence
    path = [0] * n_windows
    cur = int(np.argmax(dp[-1]))
    for w_idx in range(n_windows - 1, -1, -1):
        path[w_idx] = cur
        cur = int(back[w_idx, cur])

    # Emit chord symbols only when active and when chord changes (or at bar 1)
    events: list[ChordSymbolEvent] = []
    last_sym: str | None = None
    ch_idx = 0

    for w_idx, ci in enumerate(path):
        if not win_active[w_idx]:
            continue
        root_pc, quality, vec, _ = vocab[ci]
        bass_pc = win_bass_pc[w_idx]
        # Only show slash-bass if bass pitch is an actual chord tone (valid inversion)
        if bass_pc is not None and vec[bass_pc] <= 0.0:
            bass_pc = None
        sym, root_name, bass_name = _format_chord_symbol(
            root_pc, quality, bass_pc, key_sig, params.chord_symbol_style
        )
        if sym == last_sym:
            continue
        last_sym = sym
        ch_idx += 1
        m, b = beat_to_measure_and_beat(w_idx * win_beats, time_sig, pickup_beats)
        raw_conf = float(win_scores[w_idx, ci])
        conf = round(max(0.25, min(0.99, (raw_conf + 0.1) / 1.35)), 3)
        events.append(
            ChordSymbolEvent(
                id=f"ch_{ch_idx:03d}",
                measure_number=m,
                beat=b,
                symbol=sym,
                root=root_name,
                quality=quality,
                bass=bass_name,
                confidence=conf,
            )
        )
    return events
