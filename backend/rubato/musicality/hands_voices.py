"""Physiological playable-span Viterbi DP LH/RH hand splitter & voice separator.

Implements Stage 2.5 (Grand-Staff LH/RH Separation) & Stage 2.6 (Intra-Hand
Multi-Voice Separation):
  - ``auto_smart``: Viterbi DP over simultaneous onset slices jointly optimizing:
      1. Physiological hand-span limits (<= 12 semitones comfortable, quadratic
         penalty > 12, near-infinite > 15 semitones unless rolled/arpeggiated).
      2. Register prior shifted by ``params.hand_split_center_midi`` and
         ``params.hand_split_bias`` (-1.0 favors LH .. +1.0 favors RH).
      3. Hand-centroid continuity across consecutive slices (prevents single
         melody/accompaniment notes from flickering across middle C).
      4. Voice crossover penalty when LH centroid exceeds RH centroid.
  - ``fixed_split`` & ``manual`` strategies supported cleanly.
  - Intra-hand multi-voice separation (1..4 voices/staff) grouping identical
    onset+duration notes into chords and separating sustained vs moving lines
    into Voice 1 (upper, stems-up) through Voice N (lower, stems-down).
"""

from __future__ import annotations

import math
from dataclasses import dataclass

from rubato.schema import Hand, MusicalityParams, StaffNumber, VoiceNumber

from .quantizer import QuantizedNoteDraft


@dataclass(slots=True)
class HandVoiceAssignment:
    """Assigned staff, hand, and polyphonic voice for a quantized note."""

    perf_note_id: str
    staff: StaffNumber
    hand: Hand
    voice: VoiceNumber
    ambiguous_hand_split: bool = False


def _span_penalty(pitches: list[int], is_rolled: bool = False) -> float:
    """Physiological piano hand-span cost (semitones)."""
    if len(pitches) <= 1:
        return 0.0
    span = max(pitches) - min(pitches)
    if is_rolled:
        # Rolled/arpeggiated chords can comfortably span up to ~16 semitones
        if span <= 16:
            return 0.0
        return ((span - 16) ** 2) * 2.5
    if span <= 8:
        return 0.0
    if span <= 12:
        return (span - 8) * 0.65
    if span <= 15:
        return 2.6 + ((span - 12) ** 2) * 3.5
    return 40.0 + ((span - 15) ** 2) * 12.0


def _register_cost(pitch: int, hand: Hand, center_midi: float) -> float:
    """Soft register preference centered around ``center_midi`` (default ~60)."""
    diff = pitch - center_midi
    if hand == "RH":
        # Penalize RH going far below center
        return max(0.0, -diff) * 0.18 + (max(0.0, -diff - 8.0) ** 2) * 0.06
    # Penalize LH going far above center
    return max(0.0, diff) * 0.18 + (max(0.0, diff - 8.0) ** 2) * 0.06


def _split_hands_viterbi(
    slices: list[list[QuantizedNoteDraft]],
    center_midi: float,
) -> dict[str, tuple[Hand, bool]]:
    """Run Viterbi DP over onset slices to separate LH and RH smoothly."""
    if not slices:
        return {}

    # Each state at slice t is a split index k in 0..len(slice), where
    # slice[:k] -> LH and slice[k:] -> RH (slice is sorted ascending by pitch).
    # We also track (lh_centroid, rh_centroid) along the winning path to each state.
    init_lh = center_midi - 12.0
    init_rh = center_midi + 10.0

    # dp[t][k] = (total_cost, lh_centroid, rh_centroid, prev_k)
    dp: list[list[tuple[float, float, float, int]]] = []

    for t, sl in enumerate(slices):
        pitches = [d.perf_note.pitch_midi for d in sl]
        is_rolled = any("arpeggiate" in d.articulations for d in sl)
        n = len(sl)
        row: list[tuple[float, float, float, int]] = []

        for k in range(n + 1):
            lh_p = pitches[:k]
            rh_p = pitches[k:]

            emit = _span_penalty(lh_p, is_rolled) + _span_penalty(rh_p, is_rolled)
            for p in lh_p:
                emit += _register_cost(p, "LH", center_midi)
            for p in rh_p:
                emit += _register_cost(p, "RH", center_midi)

            # Penalize stretching one hand >= 10 semitones when the other hand is left idle
            if n >= 2 and (k == 0 or k == n) and (max(pitches) - min(pitches)) >= 10:
                emit += 1.8

            if t == 0:
                new_lh = sum(lh_p) / len(lh_p) if lh_p else init_lh
                new_rh = sum(rh_p) / len(rh_p) if rh_p else init_rh
                cross_pen = max(0.0, new_lh - new_rh) * 0.6
                row.append((emit + cross_pen, new_lh, new_rh, -1))
            else:
                best_cost = 1e18
                best_lh = init_lh
                best_rh = init_rh
                best_prev = 0
                prev_row = dp[t - 1]
                dt_beats = max(0.125, sl[0].onset_beat - slices[t - 1][0].onset_beat)
                # Decay continuity pull across long rests (> 4 beats)
                cont_scale = 0.22 * math.exp(-max(0.0, dt_beats - 1.0) / 6.0)

                for pk, (p_cost, p_lh, p_rh, _) in enumerate(prev_row):
                    trans = 0.0
                    if lh_p:
                        cur_lh_m = sum(lh_p) / len(lh_p)
                        trans += abs(cur_lh_m - p_lh) * cont_scale
                        cand_lh = 0.65 * cur_lh_m + 0.35 * p_lh
                    else:
                        cand_lh = p_lh
                    if rh_p:
                        cur_rh_m = sum(rh_p) / len(rh_p)
                        trans += abs(cur_rh_m - p_rh) * cont_scale
                        cand_rh = 0.65 * cur_rh_m + 0.35 * p_rh
                    else:
                        cand_rh = p_rh

                    # Soft crossover penalty when LH centroid rises above RH centroid
                    if cand_lh > cand_rh:
                        trans += (cand_lh - cand_rh) * 0.35

                    tot = p_cost + emit + trans
                    if tot < best_cost:
                        best_cost = tot
                        best_lh = cand_lh
                        best_rh = cand_rh
                        best_prev = pk

                row.append((best_cost, best_lh, best_rh, best_prev))
        dp.append(row)

    # Backtrack optimal split indices
    best_k = min(range(len(dp[-1])), key=lambda k: dp[-1][k][0])
    chosen_ks = [0] * len(slices)
    cur = best_k
    for t in range(len(slices) - 1, -1, -1):
        chosen_ks[t] = cur
        cur = dp[t][cur][3]

    # Mark boundary ambiguity if runner-up split was very close in cost
    result: dict[str, tuple[Hand, bool]] = {}
    for t, sl in enumerate(slices):
        k = chosen_ks[t]
        costs = sorted(r[0] for r in dp[t])
        ambiguous_slice = len(costs) >= 2 and (costs[1] - costs[0]) < 0.35
        for idx, d in enumerate(sl):
            hand: Hand = "LH" if idx < k else "RH"
            is_ambig = ambiguous_slice and abs(d.perf_note.pitch_midi - center_midi) <= 4
            result[d.perf_note.perf_note_id] = (hand, is_ambig)
    return result


def _assign_voices_within_staff(
    staff_drafts: list[QuantizedNoteDraft],
    max_voices: int,
) -> dict[str, VoiceNumber]:
    """Separate overlapping non-chord lines into 1..``max_voices`` contrapuntal voices."""
    if not staff_drafts:
        return {}
    if max_voices <= 1:
        return {d.perf_note.perf_note_id: 1 for d in staff_drafts}

    # Group notes sharing identical (onset_beat, duration_beats) as atomic chords
    chord_groups: dict[tuple[float, float], list[QuantizedNoteDraft]] = {}
    for d in staff_drafts:
        key = (round(d.onset_beat, 4), round(d.duration_beats, 4))
        chord_groups.setdefault(key, []).append(d)

    # Process groups ordered by onset ascending, then highest pitch first (Voice 1 = melody)
    ordered_groups = sorted(
        chord_groups.items(),
        key=lambda item: (item[0][0], -max(d.perf_note.pitch_midi for d in item[1])),
    )

    # Track each voice's (end_beat, last_mean_pitch)
    voice_end: list[float] = [-1.0] * max_voices
    voice_pitch: list[float | None] = [None] * max_voices
    assigned: dict[str, VoiceNumber] = {}

    for (onset, dur), grp in ordered_groups:
        mean_pitch = sum(d.perf_note.pitch_midi for d in grp) / len(grp)
        end_beat = onset + dur

        # Find all free voices (ended at or before current onset)
        free_voices = [v for v in range(max_voices) if voice_end[v] <= onset + 1e-4]

        if free_voices:
            # Prefer Voice 0 (Voice 1 in 1-indexed) if no active lower voices or closest pitch
            best_v = free_voices[0]
            if len(free_voices) > 1:
                best_score = 1e9
                for v in free_voices:
                    vp = voice_pitch[v]
                    # Bias toward lower voice index (Voice 1) to keep notation clean
                    score = (abs(mean_pitch - vp) if vp is not None else 6.0 * v) + 2.5 * v
                    if score < best_score:
                        best_score = score
                        best_v = v
        else:
            # All voices currently sounding: assign to the voice finishing soonest
            # (or closest in pitch if tied)
            best_v = min(
                range(max_voices),
                key=lambda v: (
                    voice_end[v],
                    abs(mean_pitch - (voice_pitch[v] or mean_pitch)),
                ),
            )

        voice_end[best_v] = max(voice_end[best_v], end_beat)
        voice_pitch[best_v] = mean_pitch
        voice_num: VoiceNumber = best_v + 1  # type: ignore[assignment]
        for d in grp:
            assigned[d.perf_note.perf_note_id] = voice_num

    return assigned


def assign_hands_and_voices(
    drafts: list[QuantizedNoteDraft],
    params: MusicalityParams,
    existing_hands: dict[str, Hand] | None = None,
) -> dict[str, HandVoiceAssignment]:
    """Assign staff (1=RH, 2=LH), hand, and voice (1..4) to every quantized note."""
    if not drafts:
        return {}

    # Shift split point by hand_split_bias: +1 favors RH (lowers split point),
    # -1 favors LH (raises split point)
    effective_center = float(params.hand_split_center_midi) - float(params.hand_split_bias) * 6.0

    hand_map: dict[str, tuple[Hand, bool]] = {}

    if params.hand_split_strategy == "fixed_split":
        for d in drafts:
            h: Hand = "RH" if d.perf_note.pitch_midi >= effective_center else "LH"
            hand_map[d.perf_note.perf_note_id] = (h, False)
    elif params.hand_split_strategy == "manual" and existing_hands:
        for d in drafts:
            nid = d.perf_note.perf_note_id
            h = existing_hands.get(
                nid, "RH" if d.perf_note.pitch_midi >= effective_center else "LH"
            )
            hand_map[nid] = (h, False)
    else:
        # Group into simultaneous quantized onset slices sorted by pitch ascending
        by_onset: dict[float, list[QuantizedNoteDraft]] = {}
        for d in drafts:
            by_onset.setdefault(round(d.onset_beat, 4), []).append(d)
        slices = [
            sorted(by_onset[t], key=lambda x: x.perf_note.pitch_midi) for t in sorted(by_onset)
        ]
        hand_map = _split_hands_viterbi(slices, center_midi=effective_center)

    rh_drafts = [d for d in drafts if hand_map[d.perf_note.perf_note_id][0] == "RH"]
    lh_drafts = [d for d in drafts if hand_map[d.perf_note.perf_note_id][0] == "LH"]

    rh_voices = _assign_voices_within_staff(rh_drafts, max_voices=params.max_voices_per_staff)
    lh_voices = _assign_voices_within_staff(lh_drafts, max_voices=params.max_voices_per_staff)

    out: dict[str, HandVoiceAssignment] = {}
    for d in drafts:
        nid = d.perf_note.perf_note_id
        hand, ambig = hand_map[nid]
        staff: StaffNumber = 1 if hand == "RH" else 2
        voice: VoiceNumber = rh_voices[nid] if hand == "RH" else lh_voices[nid]
        out[nid] = HandVoiceAssignment(
            perf_note_id=nid,
            staff=staff,
            hand=hand,
            voice=voice,
            ambiguous_hand_split=ambig,
        )
    return out
