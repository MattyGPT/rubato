"""Pre-quantization gesture detector & per-beat parsimony DP rhythmic quantizer.

Implements Stage 2.3 ("Anti-64th-Note Soup" Engine):
  1. Confidence filtering (respecting ``params.confidence_threshold``).
  2. Pre-quantization expressive gesture detection:
     - Grace notes (acciaccaturas <= ``grace_note_max_ms`` before a principal note)
     - Rolled chords / arpeggios (monotonic >= 3 notes within ``arpeggio_max_spread_ms``)
     - Chord micro-asynchrony clustering (simultaneous notes within ``chord_cluster_max_ms``)
  3. Swing feel detection & de-swinging (``params.swing_feel``).
  4. Per-beat parsimony DP grid competition (binary 8ths/16ths/32nds vs triplet-3/6
     vs quintuplet-5) with notation-complexity penalties & beat-to-beat hysteresis.
  5. Pedal-aware note duration quantization & legato overlap cleanup.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field

import numpy as np

from rubato.schema import (
    ArticulationType,
    MusicalityNoteFlag,
    MusicalityParams,
    PerformanceNote,
    TempoMap,
    TupletRatio,
)

from .beats import audio_ms_to_beat


@dataclass(slots=True)
class QuantizedNoteDraft:
    """Intermediate quantized note prior to hand/voice & ScoreMeasure compilation."""

    perf_note: PerformanceNote
    onset_beat: float
    duration_beats: float
    grid_division: int
    is_grace_note: bool = False
    tuplet_ratio: TupletRatio | None = None
    articulations: list[ArticulationType] = field(default_factory=list)
    flags: list[MusicalityNoteFlag] = field(default_factory=list)


# Candidate subdivisions per quarter-note beat: (division, complexity_penalty)
_GRID_PENALTIES: dict[int, float] = {
    1: 0.000,
    2: 0.004,
    4: 0.022,
    3: 0.045,  # Triplet eighths
    6: 0.085,  # Sextuplets
    5: 0.095,  # Quintuplets
    8: 0.110,  # 32nd notes
}


def _allowed_grids(params: MusicalityParams) -> list[int]:
    """Return allowed per-beat rational grid divisions for the current MusicalityParams."""
    if params.min_grid_division == 4:
        grids = [1, 2]
    elif params.min_grid_division == 8:
        grids = [2]
        if params.allow_triplets:
            grids.append(3)
    elif params.min_grid_division == 16:
        grids = [2, 4]
        if params.allow_triplets:
            grids.append(3)
        if params.allow_quintuplets:
            grids.append(5)
    elif params.min_grid_division == 32:
        grids = [2, 4, 8]
        if params.allow_triplets:
            grids.extend([3, 6])
        if params.allow_quintuplets:
            grids.append(5)
    else:  # "auto"
        grids = [2, 4]
        if params.allow_triplets:
            grids.append(3)
        if params.allow_quintuplets:
            grids.append(5)
        grids.append(8)
    return sorted(set(grids))


def _detect_swing_ratio(raw_beats: list[float]) -> float:
    """Estimate swing feel in [0.0 (straight) .. 1.0 (triplet swing)] from offbeat onsets."""
    offbeats = [b - math.floor(b) for b in raw_beats if 0.42 <= (b - math.floor(b)) <= 0.74]
    if len(offbeats) < 6:
        return 0.0
    med = float(np.median(offbeats))
    if med <= 0.54:
        return 0.0
    # 0.50 -> 0.0 (straight), 0.667 -> 1.0 (triplet swing)
    return max(0.0, min(1.0, (med - 0.50) / (1.0 / 6.0)))


def _deswing_beat(b: float, swing_feel: float) -> float:
    """Map swung offbeat eighth (e.g. ~0.64) smoothly back to straight 0.50 for clean notation."""
    if swing_feel <= 0.08:
        return b
    whole = math.floor(b)
    frac = b - whole
    swung_mid = 0.50 + swing_feel * (1.0 / 6.0)
    if 0.35 <= frac <= 0.80 and abs(frac - swung_mid) <= 0.14:
        return whole + 0.50 + (frac - swung_mid) * 0.45
    return b


def _detect_gestures(
    notes: list[PerformanceNote],
    params: MusicalityParams,
) -> tuple[set[str], dict[str, float], set[str]]:
    """Detect grace notes, rolled arpeggios, and chord micro-asynchrony clusters.

    Returns ``(grace_ids, anchor_ms_override_by_id, arpeggio_ids)``.
    """
    ordered = sorted(notes, key=lambda n: (n.onset_ms, n.pitch_midi))
    grace_ids: set[str] = set()
    anchor_override: dict[str, float] = {}
    arpeggio_ids: set[str] = set()

    # 1. Grace notes: very short, softer notes preceding a principal note by 1-2 semitones
    for i, n in enumerate(ordered):
        dur_ms = n.offset_ms - n.onset_ms
        if dur_ms > params.grace_note_max_ms or params.grace_note_max_ms <= 0.0:
            continue
        for j in range(i + 1, min(len(ordered), i + 6)):
            nxt = ordered[j]
            gap = nxt.onset_ms - n.onset_ms
            if gap > max(95.0, params.grace_note_max_ms * 1.3):
                break
            if gap < 12.0:
                continue
            if (
                abs(nxt.pitch_midi - n.pitch_midi) in (1, 2)
                and nxt.velocity >= n.velocity - 8
                and (nxt.offset_ms - nxt.onset_ms) >= dur_ms * 1.4
            ):
                grace_ids.add(n.perf_note_id)
                anchor_override[n.perf_note_id] = nxt.onset_ms
                break

    # 2. Rolled chords / arpeggios: >= 3 distinct pitches ascending/descending monotonically
    non_grace = [n for n in ordered if n.perf_note_id not in grace_ids]
    i = 0
    while i < len(non_grace):
        run = [non_grace[i]]
        j = i + 1
        while j < len(non_grace):
            prev = run[-1]
            cand = non_grace[j]
            step_ms = cand.onset_ms - prev.onset_ms
            spread_ms = cand.onset_ms - run[0].onset_ms
            if (
                12.0 <= step_ms <= 55.0
                and spread_ms <= params.arpeggio_max_spread_ms
                and cand.pitch_midi != prev.pitch_midi
                and prev.offset_ms > cand.onset_ms  # Overlapping sustain
            ):
                if len(run) == 1:
                    run.append(cand)
                    j += 1
                    continue
                prev_dir = 1 if run[-1].pitch_midi > run[-2].pitch_midi else -1
                cur_dir = 1 if cand.pitch_midi > prev.pitch_midi else -1
                if cur_dir == prev_dir:
                    run.append(cand)
                    j += 1
                    continue
            break

        if len(run) >= 3 and (run[-1].onset_ms - run[0].onset_ms) > params.chord_cluster_max_ms:
            # Collapse rolled arpeggio onto its anchor beat (top or first note depending on spread)
            anchor_ms = run[0].onset_ms
            for rn in run:
                arpeggio_ids.add(rn.perf_note_id)
                anchor_override[rn.perf_note_id] = anchor_ms
            i = j
        else:
            i += 1

    # 3. Chord micro-asynchrony clustering (within chord_cluster_max_ms)
    remaining = [n for n in non_grace if n.perf_note_id not in arpeggio_ids]
    i = 0
    while i < len(remaining):
        grp = [remaining[i]]
        pitches = {remaining[i].pitch_midi}
        j = i + 1
        while j < len(remaining):
            cand = remaining[j]
            if (
                cand.onset_ms - grp[0].onset_ms <= params.chord_cluster_max_ms
                and cand.pitch_midi not in pitches
            ):
                grp.append(cand)
                pitches.add(cand.pitch_midi)
                j += 1
            else:
                break
        if len(grp) >= 2:
            w_sum = sum(n.velocity for n in grp)
            med_ms = sum(n.onset_ms * n.velocity for n in grp) / max(w_sum, 1)
            for gn in grp:
                anchor_override[gn.perf_note_id] = med_ms
        i = j

    return grace_ids, anchor_override, arpeggio_ids


def _dp_select_beat_grids(
    beat_onsets: dict[int, list[tuple[float, float]]],
    allowed_grids: list[int],
    switch_penalty: float = 0.018,
) -> dict[int, int]:
    """Choose optimal rational subdivision grid per beat via Viterbi DP."""
    if not beat_onsets:
        return {}
    max_b = max(beat_onsets.keys())
    num_g = len(allowed_grids)

    dp = np.full((max_b + 1, num_g), 1e9, dtype=np.float64)
    back = np.zeros((max_b + 1, num_g), dtype=np.int32)

    for b_idx in range(max_b + 1):
        items = beat_onsets.get(b_idx, [])
        for gi, g in enumerate(allowed_grids):
            if items:
                err_sum = 0.0
                w_sum = 0.0
                for frac, w in items:
                    snapped = round(frac * g) / float(g)
                    # Quadratic error scaled so 1/16th mismatch outweighs complexity penalty
                    err_sum += w * ((frac - snapped) ** 2) * 14.0
                    w_sum += w
                fit_cost = err_sum / max(w_sum, 1e-6)
                comp_cost = _GRID_PENALTIES.get(g, 0.08)
            else:
                fit_cost = 0.0
                comp_cost = _GRID_PENALTIES.get(g, 0.08) * 0.2

            if b_idx == 0:
                dp[0, gi] = fit_cost + comp_cost
            else:
                prev_costs = dp[b_idx - 1] + np.where(np.arange(num_g) == gi, 0.0, switch_penalty)
                best_prev = int(np.argmin(prev_costs))
                dp[b_idx, gi] = float(prev_costs[best_prev]) + fit_cost + comp_cost
                back[b_idx, gi] = best_prev

    # Backtrack optimal grid sequence
    chosen: dict[int, int] = {}
    cur_g = int(np.argmin(dp[max_b]))
    for b_idx in range(max_b, -1, -1):
        chosen[b_idx] = allowed_grids[cur_g]
        cur_g = int(back[b_idx, cur_g])
    return chosen


def _snap_duration_beats(
    raw_dur_beats: float,
    grid_div: int,
    onset_beat: float,
) -> float:
    """Snap a note duration to a clean musical rational value compatible with ``grid_div``."""
    min_unit = 1.0 / float(max(grid_div, 2))
    dur = max(min_unit, float(raw_dur_beats))

    if grid_div in (3, 6):
        # Triplet / sextuplet grid: snap to exact multiples of 1/grid_div
        steps = max(1, round(dur * grid_div))
        return steps / float(grid_div)

    if grid_div == 5:
        steps = max(1, round(dur * 5))
        return steps / 5.0

    # Standard binary musical durations in beats (from 32nd to 4-beat whole note)
    candidates = [
        0.125,
        0.25,
        0.375,
        0.5,
        0.75,
        1.0,
        1.5,
        2.0,
        3.0,
        4.0,
    ]
    if grid_div <= 2:
        candidates = [c for c in candidates if c >= 0.5]
    elif grid_div <= 4:
        candidates = [c for c in candidates if c >= 0.25]

    if dur <= 4.0:
        best = min(candidates, key=lambda c: abs(c - dur) / max(c, 0.25))
        return best

    # Multi-bar sustained notes: snap to nearest half-beat
    return max(0.5, round(dur * 2.0) / 2.0)


def quantize_performance_notes(
    notes: list[PerformanceNote],
    tempo_map: TempoMap,
    params: MusicalityParams,
) -> list[QuantizedNoteDraft]:
    """Quantize Layer 1 performance notes into beat-relative ``QuantizedNoteDraft``s."""
    # Filter low-confidence ML ghost notes while keeping hardware MIDI / user edits
    filtered = [
        n
        for n in notes
        if n.source != "ml_amt"
        or min(n.onset_confidence, n.frame_confidence) >= params.confidence_threshold
    ]
    if not filtered:
        return []

    grace_ids, anchor_override, arpeggio_ids = _detect_gestures(filtered, params)

    # Project all notes into continuous beat space
    raw_onsets_beat: dict[str, float] = {}
    for n in filtered:
        eff_ms = anchor_override.get(n.perf_note_id, n.onset_ms)
        raw_onsets_beat[n.perf_note_id] = max(0.0, audio_ms_to_beat(eff_ms, tempo_map))

    # Resolve swing feel
    if params.swing_feel == "auto":
        swing_amt = _detect_swing_ratio(
            [raw_onsets_beat[n.perf_note_id] for n in filtered if n.perf_note_id not in grace_ids]
        )
    else:
        swing_amt = max(0.0, min(1.0, float(params.swing_feel)))

    deswung_onsets: dict[str, float] = {
        nid: _deswing_beat(b, swing_amt) for nid, b in raw_onsets_beat.items()
    }

    # Build per-beat onset observations for DP grid competition
    beat_onsets: dict[int, list[tuple[float, float]]] = {}
    for n in filtered:
        if n.perf_note_id in grace_ids:
            continue
        b = deswung_onsets[n.perf_note_id]
        bi = int(math.floor(b))
        frac = b - bi
        w = 0.5 + 0.5 * (n.velocity / 127.0)
        beat_onsets.setdefault(bi, []).append((frac, w))

    allowed = _allowed_grids(params)
    beat_grids = _dp_select_beat_grids(beat_onsets, allowed)

    # Legato overlap cleanup map: find next onset per identical MIDI pitch
    ordered = sorted(filtered, key=lambda n: (n.onset_ms, n.pitch_midi))
    next_same_pitch_ms: dict[str, float] = {}
    last_by_pitch: dict[int, PerformanceNote] = {}
    for n in ordered:
        prev = last_by_pitch.get(n.pitch_midi)
        if prev is not None:
            next_same_pitch_ms[prev.perf_note_id] = n.onset_ms
        last_by_pitch[n.pitch_midi] = n

    drafts: list[QuantizedNoteDraft] = []
    for n in ordered:
        nid = n.perf_note_id
        is_grace = nid in grace_ids
        b_raw = deswung_onsets[nid]
        bi = int(math.floor(b_raw))
        g = beat_grids.get(bi, 4)

        q_onset = round(b_raw * g) / float(g)

        # Compute key-hold duration (preferring key offset over long sustain wash)
        end_ms = n.offset_ms
        nxt_ms = next_same_pitch_ms.get(nid)
        if (
            nxt_ms is not None
            and end_ms > nxt_ms
            and (end_ms - nxt_ms) <= params.legato_overlap_cleanup_ms * 2.5
            or nxt_ms is not None
            and end_ms > nxt_ms
        ):
            end_ms = nxt_ms

        raw_end_beat = audio_ms_to_beat(max(end_ms, n.onset_ms + 30.0), tempo_map)
        raw_dur_beats = max(0.0625, raw_end_beat - b_raw)

        if is_grace:
            q_dur = 0.25  # Symbolic grace-note eighth/sixteenth stem display
            tuplet_ratio = None
        else:
            q_dur = _snap_duration_beats(raw_dur_beats, g, q_onset)
            tuplet_ratio = (
                TupletRatio(actual=3, normal=2)
                if g in (3, 6)
                else (TupletRatio(actual=5, normal=4) if g == 5 else None)
            )

        arts: list[ArticulationType] = []
        if nid in arpeggio_ids:
            arts.append("arpeggiate")

        flags: list[MusicalityNoteFlag] = []
        if min(n.onset_confidence, n.frame_confidence) < 0.65:
            flags.append("low_confidence")

        drafts.append(
            QuantizedNoteDraft(
                perf_note=n,
                onset_beat=round(q_onset, 6),
                duration_beats=round(q_dur, 6),
                grid_division=g,
                is_grace_note=is_grace,
                tuplet_ratio=tuplet_ratio,
                articulations=arts,
                flags=flags,
            )
        )

    drafts.sort(key=lambda d: (d.onset_beat, d.perf_note.pitch_midi))
    return drafts
