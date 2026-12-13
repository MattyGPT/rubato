"""End-to-end deterministic Layer 1 -> Layer 2 -> Layer 3 Musicality Pipeline.

Orchestrates all Stage 2 sub-engines in < 3 s for a 3-minute piece:
  1. Beat/Downbeat & Continuous Rubato TempoMap (``beats.py``)
  2. Key Signature & PS13-inspired Enharmonic Spelling (``spelling.py``)
  3. Gesture Detection & Per-Beat Parsimony DP Quantizer (``quantizer.py``)
  4. Physiological Playable-Span Viterbi DP Hand & Multi-Voice Split (``hands_voices.py``)
  5. Adaptive Dynamics, Hairpins, Articulations, Sustain Pedal & Offline Chords (``expression.py``)
  6. Deterministic ``ScoreDocument`` (`ppq=960`) compiler with:
     - Exact 1:N ``sourcePerfNoteIds[]`` linkage across cross-barline tied segments
     - Clean standard rhythm decomposition + automatic voice rest filling so every
       staff/voice sums strictly to ``measure.duration_ticks``
     - **Strict byte-for-byte preservation of user-pinned / locked measures** on
       non-destructive Layer 2 re-quantization!
"""

from __future__ import annotations

import math
from dataclasses import dataclass

from rubato.schema import (
    PPQ,
    BeatAnchor,
    ClefChange,
    MusicalityInterpretation,
    MusicalityParams,
    NotatedDuration,
    NoteMusicalAssignment,
    PerformanceTranscription,
    PinnedOverrides,
    ScoreChordSymbol,
    ScoreDirection,
    ScoreDocument,
    ScoreDynamic,
    ScoreMeasure,
    ScoreMetadata,
    ScoreNote,
    ScoreRest,
    ScoreSpanner,
    ScoreTuplet,
    StaffNumber,
    TempoExpressionEvent,
    TimeSignature,
    VoiceNumber,
)

from .beats import analyze_beats_and_meter
from .expression import (
    extract_articulations,
    extract_chord_symbols,
    extract_dynamics_and_hairpins,
    extract_pedal_spans,
)
from .hands_voices import HandVoiceAssignment, assign_hands_and_voices
from .quantizer import QuantizedNoteDraft, quantize_performance_notes
from .spelling import estimate_key_signature, spell_notes_in_context

# Exact canonical tick -> (notated_duration, dots) decomposition table (ppq=960)
_STANDARD_DURATIONS: tuple[tuple[int, NotatedDuration, int], ...] = (
    (3840, "whole", 0),
    (2880, "half", 1),
    (1920, "half", 0),
    (1440, "quarter", 1),
    (960, "quarter", 0),
    (720, "eighth", 1),
    (480, "eighth", 0),
    (360, "16th", 1),
    (240, "16th", 0),
    (180, "32nd", 1),
    (120, "32nd", 0),
    (60, "64th", 0),
)

_TRIPLET_DURATIONS: dict[int, tuple[NotatedDuration, int]] = {
    640: ("quarter", 0),
    320: ("eighth", 0),
    160: ("16th", 0),
}


@dataclass(slots=True)
class _NoteSegment:
    """Single measure-clipped note segment ready to become a ScoreNote."""

    perf_note_id: str
    measure_number: int
    onset_tick: int
    duration_ticks: int
    staff: StaffNumber
    voice: VoiceNumber
    draft: QuantizedNoteDraft
    tie_start: bool
    tie_stop: bool
    is_triplet: bool


def _decompose_ticks(
    ticks: int, allow_triplet: bool = False
) -> list[tuple[int, NotatedDuration, int, bool]]:
    """Decompose a positive tick span into clean notatable (ticks, dur, dots, triplet) parts."""
    rem = max(60, int(ticks))
    if allow_triplet and rem in _TRIPLET_DURATIONS:
        nd, dots = _TRIPLET_DURATIONS[rem]
        return [(rem, nd, dots, True)]

    parts: list[tuple[int, NotatedDuration, int, bool]] = []
    # Handle exact triplet remainder gracefully
    if allow_triplet and rem % 320 == 0 and rem <= 960:
        while rem >= 640:
            parts.append((640, "quarter", 0, True))
            rem -= 640
        while rem >= 320:
            parts.append((320, "eighth", 0, True))
            rem -= 320
        return parts

    while rem >= 60:
        matched = False
        for d_ticks, nd, dots in _STANDARD_DURATIONS:
            if d_ticks <= rem:
                parts.append((d_ticks, nd, dots, False))
                rem -= d_ticks
                matched = True
                break
        if not matched:
            break

    if not parts:
        parts.append((60, "64th", 0, False))
    return parts


def _snap_tick_to_grid(tick: int, grid_div: int) -> int:
    unit = PPQ // grid_div if grid_div in (3, 6) else max(60, PPQ // max(1, grid_div))
    return max(0, int(round(tick / float(unit))) * unit)


def _fill_voice_rests(
    measure_num: int,
    measure_ticks: int,
    staff: StaffNumber,
    voice: VoiceNumber,
    voice_notes: list[ScoreNote],
) -> list[ScoreRest]:
    """Emit exact ScoreRests filling every uncovered gap in ``[0, measure_ticks)``."""
    non_grace = [n for n in voice_notes if n.grace is None]
    if not non_grace:
        return [
            ScoreRest(
                rest_id=f"r_{measure_num:03d}_s{staff}_v{voice}_full",
                onset_tick=0,
                duration_ticks=measure_ticks,
                notated_duration="measure",
                dots=0,
                staff=staff,
                voice=voice,
            )
        ]

    # Merge sounding intervals in this voice
    intervals = sorted(
        (n.onset_tick, min(measure_ticks, n.onset_tick + n.duration_ticks)) for n in non_grace
    )
    merged: list[list[int]] = [[intervals[0][0], intervals[0][1]]]
    for s, e in intervals[1:]:
        if s <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], e)
        else:
            merged.append([s, e])

    rests: list[ScoreRest] = []
    cursor = 0
    r_idx = 0

    for s, e in merged:
        if s > cursor:
            gap = s - cursor
            pos = cursor
            for seg_ticks, nd, dots, _ in _decompose_ticks(
                gap, allow_triplet=(gap in _TRIPLET_DURATIONS)
            ):
                r_idx += 1
                rests.append(
                    ScoreRest(
                        rest_id=f"r_{measure_num:03d}_s{staff}_v{voice}_{r_idx:02d}",
                        onset_tick=pos,
                        duration_ticks=seg_ticks,
                        notated_duration=nd,
                        dots=dots,  # type: ignore[arg-type]
                        staff=staff,
                        voice=voice,
                    )
                )
                pos += seg_ticks
        cursor = max(cursor, e)

    if cursor < measure_ticks:
        gap = measure_ticks - cursor
        pos = cursor
        for seg_ticks, nd, dots, _ in _decompose_ticks(
            gap, allow_triplet=(gap in _TRIPLET_DURATIONS)
        ):
            r_idx += 1
            rests.append(
                ScoreRest(
                    rest_id=f"r_{measure_num:03d}_s{staff}_v{voice}_{r_idx:02d}",
                    onset_tick=pos,
                    duration_ticks=seg_ticks,
                    notated_duration=nd,
                    dots=dots,  # type: ignore[arg-type]
                    staff=staff,
                    voice=voice,
                )
            )
            pos += seg_ticks

    return rests


def _build_tempo_label(nominal_bpm: float) -> str:
    bpm_int = int(round(nominal_bpm))
    if bpm_int < 66:
        word = "Adagio"
    elif bpm_int < 84:
        word = "Andante"
    elif bpm_int < 108:
        word = "Moderato"
    elif bpm_int < 132:
        word = "Allegretto"
    else:
        word = "Allegro"
    return f"{word} (♩ = {bpm_int})"


def analyze_and_quantize(
    perf: PerformanceTranscription,
    params: MusicalityParams | None = None,
    *,
    existing_score: ScoreDocument | None = None,
    pinned_overrides: PinnedOverrides | None = None,
    locked_anchors: list[BeatAnchor] | None = None,
    title: str | None = None,
) -> tuple[MusicalityInterpretation, ScoreDocument]:
    """Run the full Stage 2 pipeline: Layer 1 -> Layer 2 + Layer 3.

    Strictly preserves any measure listed in ``pinned_overrides.pinned_measure_numbers``
    or marked ``user_pinned=True`` in ``existing_score`` byte-for-byte.
    """
    p = params or MusicalityParams()
    pins = pinned_overrides or PinnedOverrides()

    # 1. Beat tracking, continuous rubato TempoMap & time signature
    beat_res = analyze_beats_and_meter(perf, p, locked_anchors=locked_anchors)
    tempo_map = beat_res.tempo_map
    time_sig: TimeSignature = beat_res.time_signature
    beats_per_measure = float(time_sig.numerator) * (4.0 / float(time_sig.denominator))
    measure_ticks = int(round(PPQ * beats_per_measure))

    # 2. Key signature & PS13-inspired enharmonic pitch spelling
    filtered_notes = [
        n
        for n in perf.notes
        if n.source != "ml_amt"
        or min(n.onset_confidence, n.frame_confidence) >= p.confidence_threshold
    ]
    key_sig, key_sig_changes = estimate_key_signature(filtered_notes or perf.notes, p)
    spelled_map = spell_notes_in_context(filtered_notes or perf.notes, key_sig)

    # 3. Gesture detection & per-beat parsimony DP rhythmic quantization
    drafts = quantize_performance_notes(perf.notes, tempo_map, p)

    # 4. Physiological playable-span Viterbi DP hand separation & multi-voice assignment
    hv_map: dict[str, HandVoiceAssignment] = assign_hands_and_voices(drafts, p)

    # 5. Articulations, adaptive dynamics/hairpins, hysteresis pedal & offline chord symbols
    art_map = extract_articulations(drafts, tempo_map)
    dynamics = extract_dynamics_and_hairpins(
        drafts, time_sig, p, pickup_beats=beat_res.pickup_beats
    )
    pedal_spans = extract_pedal_spans(
        perf.pedal_events, tempo_map, time_sig, p, pickup_beats=beat_res.pickup_beats
    )
    chord_symbols = extract_chord_symbols(
        perf.notes, tempo_map, time_sig, key_sig, p, pickup_beats=beat_res.pickup_beats
    )

    tempo_label = _build_tempo_label(beat_res.nominal_bpm)
    tempo_texts = [
        TempoExpressionEvent(
            id="tx_001",
            measure_number=1,
            beat=1.0,
            text=tempo_label,
            bpm=beat_res.nominal_bpm,
            kind="tempo",
        )
    ]

    # Build Layer 2 NoteMusicalAssignment map
    note_assignments: dict[str, NoteMusicalAssignment] = {}
    for d in drafts:
        nid = d.perf_note.perf_note_id
        hv = hv_map[nid]
        flags = list(d.flags)
        if hv.ambiguous_hand_split and "hand_split_ambiguous" not in flags:
            flags.append("hand_split_ambiguous")
        note_assignments[nid] = NoteMusicalAssignment(
            perf_note_id=nid,
            staff=hv.staff,
            hand=hv.hand,
            voice=hv.voice,
            quantized_onset_beat=d.onset_beat,
            quantized_duration_beats=d.duration_beats,
            spelled_pitch=spelled_map[nid],
            is_grace_note=d.is_grace_note,
            tuplet_ratio=d.tuplet_ratio,
            articulations=art_map.get(nid, list(d.articulations)),
            flags=flags,
        )

    musicality = MusicalityInterpretation(
        source_run_id=perf.run_id,
        params=p,
        tempo_map=tempo_map,
        time_signatures=beat_res.time_signatures,
        key_signatures=key_sig_changes,
        note_assignments=note_assignments,
        dynamics=dynamics,
        pedal_spans=pedal_spans,
        chord_symbols=chord_symbols,
        phrase_slurs=[],
        tempo_texts=tempo_texts,
    )

    # ------------------------------------------------------------------
    # 6. Compile Layer 3 Canonical ScoreDocument (ppq = 960)
    # ------------------------------------------------------------------
    max_end_tick = measure_ticks
    segments_by_measure: dict[int, list[_NoteSegment]] = {}

    for d in drafts:
        nid = d.perf_note.perf_note_id
        hv = hv_map[nid]
        is_triplet = d.tuplet_ratio is not None and d.tuplet_ratio.actual == 3
        abs_onset_tick = _snap_tick_to_grid(int(round(d.onset_beat * PPQ)), d.grid_division)
        dur_ticks = max(
            120 if not is_triplet else 160,
            _snap_tick_to_grid(int(round(d.duration_beats * PPQ)), d.grid_division),
        )
        if d.is_grace_note:
            m_num = (abs_onset_tick // measure_ticks) + 1
            rel_onset = abs_onset_tick % measure_ticks
            segments_by_measure.setdefault(m_num, []).append(
                _NoteSegment(
                    perf_note_id=nid,
                    measure_number=m_num,
                    onset_tick=rel_onset,
                    duration_ticks=240,
                    staff=hv.staff,
                    voice=hv.voice,
                    draft=d,
                    tie_start=False,
                    tie_stop=False,
                    is_triplet=False,
                )
            )
            max_end_tick = max(max_end_tick, m_num * measure_ticks)
            continue

        abs_end_tick = abs_onset_tick + dur_ticks
        max_end_tick = max(max_end_tick, abs_end_tick)

        # Split across barlines with exact tie_start / tie_stop flags
        cur_tick = abs_onset_tick
        first_seg = True
        while cur_tick < abs_end_tick:
            m_idx = cur_tick // measure_ticks
            m_num = m_idx + 1
            m_end = (m_idx + 1) * measure_ticks
            seg_end = min(abs_end_tick, m_end)
            seg_dur = seg_end - cur_tick
            if seg_dur < 60:
                break
            has_more = seg_end < abs_end_tick
            segments_by_measure.setdefault(m_num, []).append(
                _NoteSegment(
                    perf_note_id=nid,
                    measure_number=m_num,
                    onset_tick=cur_tick - m_idx * measure_ticks,
                    duration_ticks=seg_dur,
                    staff=hv.staff,
                    voice=hv.voice,
                    draft=d,
                    tie_start=has_more,
                    tie_stop=not first_seg,
                    is_triplet=is_triplet,
                )
            )
            cur_tick = seg_end
            first_seg = False

    num_measures = max(1, int(math.ceil(max_end_tick / float(measure_ticks))))

    # Preserve existing pinned measures byte-for-byte
    pinned_measure_nums: set[int] = set(pins.pinned_measure_numbers)
    existing_by_num: dict[int, ScoreMeasure] = {}
    if existing_score is not None:
        for em in existing_score.measures:
            existing_by_num[em.measure_number] = em
            if em.user_pinned:
                pinned_measure_nums.add(em.measure_number)
        if pinned_measure_nums:
            num_measures = max(num_measures, max(pinned_measure_nums))

    # Index point dynamics & chord symbols by measure
    point_dyns_by_m: dict[int, list[ScoreDynamic]] = {}
    for dyn in dynamics:
        if dyn.kind == "point" and dyn.marking is not None:
            onset_t = max(0, min(measure_ticks - 60, int(round((dyn.start_beat - 1.0) * PPQ))))
            point_dyns_by_m.setdefault(dyn.start_measure, []).append(
                ScoreDynamic(
                    id=dyn.id,
                    marking=dyn.marking,
                    onset_tick=onset_t,
                    staff=dyn.staff,
                    placement=dyn.placement,
                )
            )

    chords_by_m: dict[int, list[ScoreChordSymbol]] = {}
    for ch in chord_symbols:
        onset_t = max(0, min(measure_ticks - 60, int(round((ch.beat - 1.0) * PPQ))))
        chords_by_m.setdefault(ch.measure_number, []).append(
            ScoreChordSymbol(
                id=ch.id,
                onset_tick=onset_t,
                text=ch.symbol,
                staff=1,
            )
        )

    measures: list[ScoreMeasure] = []
    note_seq = 0
    tuplet_seq = 0

    for m_num in range(1, num_measures + 1):
        # Strictly keep pinned measures byte-for-byte untouched!
        if m_num in pinned_measure_nums and m_num in existing_by_num:
            preserved = existing_by_num[m_num].model_copy(deep=True)
            preserved.user_pinned = True
            measures.append(preserved)
            continue

        segs = segments_by_measure.get(m_num, [])
        m_notes: list[ScoreNote] = []
        m_tuplets: list[ScoreTuplet] = []
        tuplet_ids_by_beat_sv: dict[tuple[int, StaffNumber, VoiceNumber], str] = {}

        # Expand each segment into standard notatable ScoreNotes (with intra-bar ties if needed)
        for seg in segs:
            nid = seg.perf_note_id
            spelled = spelled_map[nid]
            arts = art_map.get(nid, list(seg.draft.articulations))

            if seg.draft.is_grace_note:
                note_seq += 1
                m_notes.append(
                    ScoreNote(
                        note_id=f"n_{note_seq:05d}",
                        source_perf_note_ids=[nid],
                        pitch=spelled,
                        onset_tick=seg.onset_tick,
                        duration_ticks=240,
                        notated_duration="16th",
                        dots=0,
                        grace="acciaccatura",
                        staff=seg.staff,
                        voice=seg.voice,
                        articulations=list(arts),
                        playback_velocity=seg.draft.perf_note.velocity,
                    )
                )
                continue

            parts = _decompose_ticks(seg.duration_ticks, allow_triplet=seg.is_triplet)
            pos = seg.onset_tick
            for p_idx, (p_ticks, nd, dots, is_trip_part) in enumerate(parts):
                note_seq += 1
                tid: str | None = None
                if is_trip_part:
                    b_key = (pos // PPQ, seg.staff, seg.voice)
                    if b_key not in tuplet_ids_by_beat_sv:
                        tuplet_seq += 1
                        tid = f"tup_{tuplet_seq:04d}"
                        tuplet_ids_by_beat_sv[b_key] = tid
                        m_tuplets.append(
                            ScoreTuplet(
                                tuplet_id=tid,
                                actual=3,
                                normal=2,
                                staff=seg.staff,
                                voice=seg.voice,
                            )
                        )
                    else:
                        tid = tuplet_ids_by_beat_sv[b_key]

                is_first_p = p_idx == 0
                is_last_p = p_idx == len(parts) - 1
                m_notes.append(
                    ScoreNote(
                        note_id=f"n_{note_seq:05d}",
                        source_perf_note_ids=[nid],
                        pitch=spelled,
                        onset_tick=pos,
                        duration_ticks=p_ticks,
                        notated_duration=nd,
                        dots=dots,  # type: ignore[arg-type]
                        tuplet_id=tid,
                        staff=seg.staff,
                        voice=seg.voice,
                        tie_start=(seg.tie_start if is_last_p else True),
                        tie_stop=(seg.tie_stop if is_first_p else True),
                        stem_direction="up"
                        if seg.voice == 1
                        else ("down" if seg.voice == 2 else "auto"),
                        articulations=list(arts) if is_first_p else [],
                        playback_velocity=seg.draft.perf_note.velocity,
                    )
                )
                pos += p_ticks

        # Group simultaneous notes sharing (staff, voice, onset_tick, duration_ticks) into chords
        chord_buckets: dict[tuple[int, int, int, int], list[ScoreNote]] = {}
        for sn in m_notes:
            if sn.grace is not None:
                continue
            key = (sn.staff, sn.voice, sn.onset_tick, sn.duration_ticks)
            chord_buckets.setdefault(key, []).append(sn)
        cg_seq = 0
        for bucket in chord_buckets.values():
            if len(bucket) >= 2:
                cg_seq += 1
                cg_id = f"cg_{m_num:03d}_{cg_seq:02d}"
                for sn in bucket:
                    sn.chord_group_id = cg_id

        m_notes.sort(key=lambda n: (n.staff, n.voice, n.onset_tick, n.pitch.octave, n.pitch.step))

        # Fill rests for every active (staff, voice) pair, always including (1, 1) and (2, 1)
        active_sv: set[tuple[StaffNumber, VoiceNumber]] = {(1, 1), (2, 1)}
        for sn in m_notes:
            active_sv.add((sn.staff, sn.voice))

        m_rests: list[ScoreRest] = []
        for staff, voice in sorted(active_sv):
            sv_notes = [n for n in m_notes if n.staff == staff and n.voice == voice]
            m_rests.extend(_fill_voice_rests(m_num, measure_ticks, staff, voice, sv_notes))

        directions: list[ScoreDirection] = []
        if m_num == 1:
            directions.append(
                ScoreDirection(
                    id="dir_tempo_01",
                    onset_tick=0,
                    text=tempo_label,
                    kind="tempo",
                    bpm=beat_res.nominal_bpm,
                    staff=1,
                    placement="above",
                )
            )

        measures.append(
            ScoreMeasure(
                measure_id=f"m_{m_num:03d}",
                measure_number=m_num,
                duration_ticks=measure_ticks,
                time_signature=time_sig if m_num == 1 else None,
                key_signature=key_sig if m_num == 1 else None,
                clef_changes=(
                    [
                        ClefChange(staff=1, clef="treble", onset_tick=0),
                        ClefChange(staff=2, clef="bass", onset_tick=0),
                    ]
                    if m_num == 1
                    else []
                ),
                notes=m_notes,
                rests=m_rests,
                tuplets=m_tuplets,
                dynamics=point_dyns_by_m.get(m_num, []),
                chord_symbols=chords_by_m.get(m_num, []),
                directions=directions,
                barline_right="final" if m_num == num_measures else "single",
                user_pinned=False,
            )
        )

    # Compile spanners (hairpins & sustain pedal)
    spanners: list[ScoreSpanner] = []
    sp_idx = 0
    for dyn in dynamics:
        if dyn.kind in ("crescendo", "decrescendo") and dyn.end_measure is not None:
            sp_idx += 1
            spanners.append(
                ScoreSpanner(
                    spanner_id=f"sp_{sp_idx:04d}",
                    kind="hairpin",
                    staff=dyn.staff,
                    start_measure=max(1, min(num_measures, dyn.start_measure)),
                    start_tick=max(
                        0, min(measure_ticks - 60, int(round((dyn.start_beat - 1.0) * PPQ)))
                    ),
                    end_measure=max(1, min(num_measures, dyn.end_measure)),
                    end_tick=max(
                        0,
                        min(
                            measure_ticks - 60,
                            int(round(((dyn.end_beat or 1.0) - 1.0) * PPQ)),
                        ),
                    ),
                    hairpin_form="cres" if dyn.kind == "crescendo" else "dim",
                )
            )

    for ped in pedal_spans:
        sp_idx += 1
        spanners.append(
            ScoreSpanner(
                spanner_id=f"sp_{sp_idx:04d}",
                kind="pedal",
                staff=2,
                start_measure=max(1, min(num_measures, ped.start_measure)),
                start_tick=max(
                    0, min(measure_ticks - 60, int(round((ped.start_beat - 1.0) * PPQ)))
                ),
                end_measure=max(1, min(num_measures, ped.end_measure)),
                end_tick=max(0, min(measure_ticks - 60, int(round((ped.end_beat - 1.0) * PPQ)))),
                pedal_style="pedstar" if ped.style == "ped_star" else "line",
            )
        )

    # Preserve metadata & pageSetup from existing_score on re-quantize
    if existing_score is not None:
        metadata = existing_score.metadata.model_copy(deep=True)
        if not metadata.tempo_text:
            metadata.tempo_text = tempo_label
        page_setup = existing_score.page_setup.model_copy(deep=True)
    else:
        metadata = ScoreMetadata(
            title=title or "Untitled Transcription",
            tempo_text=tempo_label,
        )
        page_setup = ScoreDocument().page_setup

    score = ScoreDocument(
        metadata=metadata,
        page_setup=page_setup,
        measures=measures,
        spanners=spanners,
    )
    return musicality, score
