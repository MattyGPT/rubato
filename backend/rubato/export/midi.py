"""SMF Type 1 MIDI Exporter & Importer (`mido`) in Expressive Human and Score-Quantized modes."""

from __future__ import annotations

import hashlib
import io
import math
import uuid
from typing import Literal

import mido

from rubato.schema import (
    PPQ,
    AudioMetadata,
    KeySignature,
    PedalControlEvent,
    PerformanceNote,
    PerformanceTranscription,
    PinnedOverrides,
    ProjectBundle,
    ProjectManifest,
    ScoreDocument,
    ScoreMeasure,
    ScoreMetadata,
    ScoreNote,
    ScoreRest,
    SpelledPitch,
    TimeSignature,
)
from rubato.storage.pscribe import utc_now_iso

STEP_TO_SEMITONE = {"C": 0, "D": 2, "E": 4, "F": 5, "G": 7, "A": 9, "B": 11}
PEDAL_CC = {"sustain": 64, "sostenuto": 66, "soft": 67}
CC_TO_PEDAL = {64: "sustain", 66: "sostenuto", 67: "soft"}

DYNAMIC_VELOCITIES: dict[str, int] = {
    "ppp": 24,
    "pp": 38,
    "p": 52,
    "mp": 66,
    "mf": 80,
    "f": 96,
    "ff": 112,
    "fff": 124,
    "sfz": 116,
    "fp": 92,
    "rfz": 106,
}

# Circle of fifths -> mido key_signature string
FIFTHS_MAJOR: dict[int, str] = {
    -7: "Cb",
    -6: "Gb",
    -5: "Db",
    -4: "Ab",
    -3: "Eb",
    -2: "Bb",
    -1: "F",
    0: "C",
    1: "G",
    2: "D",
    3: "A",
    4: "E",
    5: "B",
    6: "F#",
    7: "C#",
}
FIFTHS_MINOR: dict[int, str] = {
    -7: "Abm",
    -6: "Ebm",
    -5: "Bbm",
    -4: "Fm",
    -3: "Cm",
    -2: "Gm",
    -1: "Dm",
    0: "Am",
    1: "Em",
    2: "Bm",
    3: "F#m",
    4: "C#m",
    5: "G#m",
    6: "D#m",
    7: "A#m",
}
MIDO_KEY_TO_SIG: dict[str, tuple[int, str]] = {
    **{v: (k, "major") for k, v in FIFTHS_MAJOR.items()},
    **{v: (k, "minor") for k, v in FIFTHS_MINOR.items()},
}

SHARP_SPELLING = [
    ("C", 0),
    ("C", 1),
    ("D", 0),
    ("D", 1),
    ("E", 0),
    ("F", 0),
    ("F", 1),
    ("G", 0),
    ("G", 1),
    ("A", 0),
    ("A", 1),
    ("B", 0),
]
FLAT_SPELLING = [
    ("C", 0),
    ("D", -1),
    ("D", 0),
    ("E", -1),
    ("E", 0),
    ("F", 0),
    ("G", -1),
    ("G", 0),
    ("A", -1),
    ("A", 0),
    ("B", -1),
    ("B", 0),
]


class MidiExportError(ValueError):
    """Raised when MIDI import or export fails."""


def spelled_pitch_to_midi(p: SpelledPitch) -> int:
    midi = (p.octave + 1) * 12 + STEP_TO_SEMITONE[p.step] + p.alter
    return max(0, min(127, midi))


def midi_to_spelled_pitch(midi_pitch: int, prefer_flats: bool = False) -> SpelledPitch:
    pc = midi_pitch % 12
    octave = (midi_pitch // 12) - 1
    step, alter = (FLAT_SPELLING if prefer_flats else SHARP_SPELLING)[pc]
    return SpelledPitch(step=step, alter=alter, octave=max(0, min(9, octave)))  # type: ignore[arg-type]


def _events_to_track(
    name: str,
    channel: int | None,
    events: list[tuple[int, int, mido.Message | mido.MetaMessage]],
) -> mido.MidiTrack:
    """Convert `(abs_tick, sort_order, msg)` tuples into a delta-timed `mido.MidiTrack`."""
    track = mido.MidiTrack()
    track.append(mido.MetaMessage("track_name", name=name, time=0))
    if channel is not None:
        track.append(mido.Message("program_change", program=0, channel=channel, time=0))

    events.sort(key=lambda item: (item[0], item[1]))
    prev_tick = 0
    for abs_tick, _order, msg in events:
        delta = max(0, abs_tick - prev_tick)
        track.append(msg.copy(time=delta))
        prev_tick = abs_tick

    track.append(mido.MetaMessage("end_of_track", time=0))
    return track


def _nominal_bpm(bundle: ProjectBundle) -> float:
    if bundle.musicality and bundle.musicality.tempo_map.nominal_bpm > 0:
        return bundle.musicality.tempo_map.nominal_bpm
    for m in bundle.score.measures:
        for d in m.directions:
            if d.bpm and d.bpm > 0:
                return d.bpm
    return 92.0


def _export_quantized(bundle: ProjectBundle) -> mido.MidiFile:
    mid = mido.MidiFile(type=1, ticks_per_beat=PPQ)
    conductor_events: list[tuple[int, int, mido.Message | mido.MetaMessage]] = []
    rh_events: list[tuple[int, int, mido.Message | mido.MetaMessage]] = []
    lh_events: list[tuple[int, int, mido.Message | mido.MetaMessage]] = []

    perf_by_id: dict[str, PerformanceNote] = {}
    if bundle.performance:
        perf_by_id = {n.perf_note_id: n for n in bundle.performance.notes}

    # Build measure -> absolute start tick index
    measure_start_ticks: dict[int, int] = {}
    abs_cursor = 0
    for m in bundle.score.measures:
        measure_start_ticks[m.measure_number] = abs_cursor
        abs_cursor += m.duration_ticks

    # Conductor track: rubato tempo map (if present) or nominal BPM
    if bundle.musicality and len(bundle.musicality.tempo_map.anchors) >= 2:
        anchors = bundle.musicality.tempo_map.anchors
        for i in range(len(anchors) - 1):
            a0, a1 = anchors[i], anchors[i + 1]
            d_beats = a1.musical_beat - a0.musical_beat
            d_ms = a1.audio_ms - a0.audio_ms
            if d_beats > 0 and d_ms > 0:
                bpm = max(20.0, min(300.0, (d_beats * 60000.0) / d_ms))
                tick = int(round(a0.musical_beat * PPQ))
                conductor_events.append(
                    (tick, 1, mido.MetaMessage("set_tempo", tempo=mido.bpm2tempo(bpm)))
                )
    else:
        conductor_events.append(
            (0, 1, mido.MetaMessage("set_tempo", tempo=mido.bpm2tempo(_nominal_bpm(bundle))))
        )

    # Track active velocity per staff from dynamics
    cur_vel = 76
    # Track pending tie starts keyed by (staff, voice, midi_pitch) -> (start_tick, vel)
    pending_ties: dict[tuple[int, int, int], tuple[int, int]] = {}

    for m in bundle.score.measures:
        m_start = measure_start_ticks[m.measure_number]
        if m.time_signature is not None:
            conductor_events.append(
                (
                    m_start,
                    0,
                    mido.MetaMessage(
                        "time_signature",
                        numerator=m.time_signature.numerator,
                        denominator=m.time_signature.denominator,
                    ),
                )
            )
        if m.key_signature is not None:
            kmap = FIFTHS_MINOR if m.key_signature.mode == "minor" else FIFTHS_MAJOR
            kname = kmap.get(m.key_signature.fifths, "C")
            conductor_events.append(
                (m_start, 0, mido.MetaMessage("key_signature", key=kname))
            )
        for dr in m.directions:
            conductor_events.append(
                (m_start + dr.onset_tick, 2, mido.MetaMessage("marker", text=dr.text))
            )

        dyn_by_tick = {d.onset_tick: DYNAMIC_VELOCITIES.get(d.marking, 76) for d in m.dynamics}

        for note in sorted(m.notes, key=lambda n: (n.onset_tick, n.staff, n.voice)):
            if note.onset_tick in dyn_by_tick:
                cur_vel = dyn_by_tick[note.onset_tick]

            midi_pitch = spelled_pitch_to_midi(note.pitch)
            vel = cur_vel
            if note.source_perf_note_ids and note.source_perf_note_ids[0] in perf_by_id:
                vel = perf_by_id[note.source_perf_note_ids[0]].velocity
            elif note.playback_velocity is not None:
                vel = note.playback_velocity
            vel = max(1, min(127, vel))

            if note.grace is not None:
                start_t = max(0, m_start + note.onset_tick - 90)
                end_t = start_t + 80
            else:
                start_t = m_start + note.onset_tick
                end_t = start_t + max(1, note.duration_ticks)

            tie_key = (note.staff, note.voice, midi_pitch)
            if note.tie_stop and tie_key in pending_ties:
                orig_start, orig_vel = pending_ties.pop(tie_key)
                if note.tie_start:
                    pending_ties[tie_key] = (orig_start, orig_vel)
                    continue
                start_t, vel = orig_start, orig_vel
            elif note.tie_start:
                pending_ties[tie_key] = (start_t, vel)
                continue

            target = rh_events if note.staff == 1 else lh_events
            ch = 0 if note.staff == 1 else 1
            target.append(
                (start_t, 5, mido.Message("note_on", note=midi_pitch, velocity=vel, channel=ch))
            )
            target.append(
                (end_t, 3, mido.Message("note_off", note=midi_pitch, velocity=0, channel=ch))
            )

    # Flush any dangling ties
    for (staff, _voice, midi_pitch), (start_t, vel) in pending_ties.items():
        target = rh_events if staff == 1 else lh_events
        ch = 0 if staff == 1 else 1
        target.append(
            (start_t, 5, mido.Message("note_on", note=midi_pitch, velocity=vel, channel=ch))
        )
        target.append(
            (start_t + PPQ, 3, mido.Message("note_off", note=midi_pitch, velocity=0, channel=ch))
        )

    # Sustain pedal spanners -> CC64 on LH channel 1
    for sp in bundle.score.spanners:
        if (
            sp.kind == "pedal"
            and sp.start_measure in measure_start_ticks
            and sp.end_measure in measure_start_ticks
        ):
            s_t = measure_start_ticks[sp.start_measure] + sp.start_tick
            e_t = measure_start_ticks[sp.end_measure] + sp.end_tick
            lh_events.append(
                (s_t, 4, mido.Message("control_change", control=64, value=127, channel=1))
            )
            lh_events.append(
                (e_t, 2, mido.Message("control_change", control=64, value=0, channel=1))
            )

    title_name = bundle.score.metadata.title or "Conductor"
    mid.tracks.append(_events_to_track(title_name, None, conductor_events))
    mid.tracks.append(_events_to_track("Piano RH", 0, rh_events))
    mid.tracks.append(_events_to_track("Piano LH", 1, lh_events))
    return mid


def _export_expressive(bundle: ProjectBundle) -> mido.MidiFile:
    """Export raw Layer 1 human timing (ms), velocities, and continuous CC64 pedal events."""
    if bundle.performance is None or not bundle.performance.notes:
        return _export_quantized(bundle)

    # Fixed 120 BPM conductor (500,000 us/beat) at ppq=960 => 1.92 ticks/ms (0.52 ms precision)
    ticks_per_ms = PPQ / 500.0
    mid = mido.MidiFile(type=1, ticks_per_beat=PPQ)
    conductor_events: list[tuple[int, int, mido.Message | mido.MetaMessage]] = [
        (0, 0, mido.MetaMessage("set_tempo", tempo=500000)),
    ]
    if bundle.score.measures:
        m0 = bundle.score.measures[0]
        if m0.time_signature:
            conductor_events.append(
                (
                    0,
                    0,
                    mido.MetaMessage(
                        "time_signature",
                        numerator=m0.time_signature.numerator,
                        denominator=m0.time_signature.denominator,
                    ),
                )
            )
        if m0.key_signature:
            kmap = FIFTHS_MINOR if m0.key_signature.mode == "minor" else FIFTHS_MAJOR
            key_name = kmap.get(m0.key_signature.fifths, "C")
            conductor_events.append((0, 0, mido.MetaMessage("key_signature", key=key_name)))

    assignments = bundle.musicality.note_assignments if bundle.musicality else {}
    rh_events: list[tuple[int, int, mido.Message | mido.MetaMessage]] = []
    lh_events: list[tuple[int, int, mido.Message | mido.MetaMessage]] = []

    for note in bundle.performance.notes:
        assign = assignments.get(note.perf_note_id)
        is_rh = (assign.hand == "RH") if assign is not None else (note.pitch_midi >= 60)
        target = rh_events if is_rh else lh_events
        ch = 0 if is_rh else 1
        on_t = max(0, int(round(note.onset_ms * ticks_per_ms)))
        off_t = max(on_t + 1, int(round(note.offset_ms * ticks_per_ms)))
        target.append(
            (
                on_t,
                5,
                mido.Message("note_on", note=note.pitch_midi, velocity=note.velocity, channel=ch),
            )
        )
        target.append(
            (off_t, 3, mido.Message("note_off", note=note.pitch_midi, velocity=0, channel=ch))
        )

    for ped in bundle.performance.pedal_events:
        cc = PEDAL_CC.get(ped.pedal_type, 64)
        t_tick = max(0, int(round(ped.time_ms * ticks_per_ms)))
        lh_events.append(
            (t_tick, 4, mido.Message("control_change", control=cc, value=ped.value, channel=1))
        )

    mid.tracks.append(
        _events_to_track(f"{bundle.score.metadata.title} (Expressive)", None, conductor_events)
    )
    mid.tracks.append(_events_to_track("Piano RH (Human)", 0, rh_events))
    mid.tracks.append(_events_to_track("Piano LH (Human)", 1, lh_events))
    return mid


def export_midi(
    bundle: ProjectBundle,
    *,
    mode: Literal["quantized", "expressive"] = "quantized",
) -> bytes:
    """Export a Rubato project to SMF Type 1 `.mid` bytes."""
    mid = _export_expressive(bundle) if mode == "expressive" else _export_quantized(bundle)
    buf = io.BytesIO()
    mid.save(file=buf)
    return buf.getvalue()


def _quantize_ticks_to_notated(ticks: int) -> tuple[int, str, int]:
    """Snap a tick duration to the nearest clean notation value."""
    table = [
        (3840, "whole", 0),
        (2880, "half", 1),
        (1920, "half", 0),
        (1440, "quarter", 1),
        (960, "quarter", 0),
        (720, "eighth", 1),
        (480, "eighth", 0),
        (240, "16th", 0),
    ]
    best = min(table, key=lambda row: abs(row[0] - ticks))
    return best


def import_midi(midi_bytes: bytes, *, title: str | None = None) -> ProjectBundle:
    """Import an SMF Type 0/1 `.mid` file into a hydrated Rubato `ProjectBundle`."""
    try:
        mid = mido.MidiFile(file=io.BytesIO(midi_bytes))
    except Exception as exc:
        raise MidiExportError(f"Invalid MIDI file: {exc}") from exc

    tpb = max(1, mid.ticks_per_beat)
    tempo_segments: list[tuple[int, int]] = [(0, 500000)]  # (abs_tick, tempo_us_per_beat)
    time_sig = TimeSignature(numerator=4, denominator=4)
    key_sig = KeySignature(fifths=0, mode="major")
    detected_title = title

    # First pass: collect meta events (tempo, key, time sig, track name) across all tracks
    for track in mid.tracks:
        t_tick = 0
        for msg in track:
            t_tick += msg.time
            if msg.type == "set_tempo":
                tempo_segments.append((t_tick, msg.tempo))
            elif msg.type == "time_signature" and t_tick == 0:
                denom = msg.denominator if msg.denominator in (1, 2, 4, 8, 16, 32) else 4
                time_sig = TimeSignature(
                    numerator=max(1, min(32, msg.numerator)),
                    denominator=denom,  # type: ignore[arg-type]
                )
            elif msg.type == "key_signature" and t_tick == 0:
                fifths, mode = MIDO_KEY_TO_SIG.get(msg.key, (0, "major"))
                key_sig = KeySignature(fifths=fifths, mode=mode)  # type: ignore[arg-type]
            elif msg.type == "track_name" and detected_title is None and msg.name.strip():
                detected_title = msg.name.strip()

    tempo_segments.sort(key=lambda x: x[0])
    # Deduplicate same-tick tempos keeping latest
    dedup_tempos: list[tuple[int, int]] = []
    for tk, us in tempo_segments:
        if dedup_tempos and dedup_tempos[-1][0] == tk:
            dedup_tempos[-1] = (tk, us)
        else:
            dedup_tempos.append((tk, us))

    def tick_to_ms(target_tick: int) -> float:
        ms = 0.0
        for idx, (seg_tick, us_per_beat) in enumerate(dedup_tempos):
            next_tick = dedup_tempos[idx + 1][0] if idx + 1 < len(dedup_tempos) else target_tick
            if target_tick <= seg_tick:
                break
            span = min(target_tick, next_tick) - seg_tick
            if span > 0:
                ms += (span / tpb) * (us_per_beat / 1000.0)
        return ms

    # Second pass: extract note-on/off pairs and CC64/66/67 pedal events
    perf_notes: list[PerformanceNote] = []
    pedal_events: list[PedalControlEvent] = []
    raw_score_entries: list[tuple[int, int, int, int, str, int]] = []
    # (scaled_onset_tick, scaled_dur_tick, pitch, velocity, perf_id, staff_hint)

    perf_seq = 1
    pedal_seq = 1
    note_tracks = [tr for tr in mid.tracks if any(m.type == "note_on" for m in tr)]
    multi_hand_tracks = len(note_tracks) == 2

    for tr_idx, track in enumerate(note_tracks):
        t_tick = 0
        active: dict[tuple[int, int], list[tuple[int, int]]] = {}
        for msg in track:
            t_tick += msg.time
            if msg.type == "note_on" and msg.velocity > 0:
                active.setdefault((msg.channel, msg.note), []).append((t_tick, msg.velocity))
            elif msg.type == "note_off" or (msg.type == "note_on" and msg.velocity == 0):
                stack = active.get((msg.channel, msg.note))
                if stack:
                    on_tick, vel = stack.pop(0)
                    on_ms = tick_to_ms(on_tick)
                    off_ms = max(on_ms + 25.0, tick_to_ms(t_tick))
                    pid = f"pn_{perf_seq:04d}"
                    perf_seq += 1
                    perf_notes.append(
                        PerformanceNote(
                            perf_note_id=pid,
                            onset_ms=round(on_ms, 2),
                            offset_ms=round(off_ms, 2),
                            effective_offset_ms=round(off_ms, 2),
                            pitch_midi=msg.note,
                            velocity=max(1, min(127, vel)),
                            onset_confidence=1.0,
                            frame_confidence=1.0,
                            source="hardware_midi",
                        )
                    )
                    s_on = int(round(on_tick * PPQ / tpb))
                    s_dur = max(120, int(round((t_tick - on_tick) * PPQ / tpb)))
                    staff = (
                        (1 if tr_idx == 0 else 2)
                        if multi_hand_tracks
                        else (1 if msg.note >= 60 else 2)
                    )
                    raw_score_entries.append((s_on, s_dur, msg.note, vel, pid, staff))
            elif msg.type == "control_change" and msg.control in CC_TO_PEDAL:
                pedal_events.append(
                    PedalControlEvent(
                        event_id=f"cc_{pedal_seq:04d}",
                        pedal_type=CC_TO_PEDAL[msg.control],  # type: ignore[arg-type]
                        time_ms=round(tick_to_ms(t_tick), 2),
                        value=msg.value,
                        confidence=1.0,
                    )
                )
                pedal_seq += 1

    perf_notes.sort(key=lambda n: (n.onset_ms, n.pitch_midi))
    pedal_events.sort(key=lambda p: p.time_ms)

    # Build clean initial Layer 3 ScoreDocument measures
    measure_ticks = int(PPQ * time_sig.numerator * (4 / time_sig.denominator))
    max_tick = max((on + dur for on, dur, *_ in raw_score_entries), default=measure_ticks * 4)
    num_measures = max(1, math.ceil(max_tick / measure_ticks))
    prefer_flats = key_sig.fifths < 0

    measures: list[ScoreMeasure] = []
    note_seq = 1
    rest_seq = 1
    by_measure: dict[int, list[tuple[int, int, int, int, str, int]]] = {}
    for entry in raw_score_entries:
        m_num = (entry[0] // measure_ticks) + 1
        by_measure.setdefault(m_num, []).append(entry)

    for m_num in range(1, num_measures + 1):
        m_start = (m_num - 1) * measure_ticks
        m_notes: list[ScoreNote] = []
        m_rests: list[ScoreRest] = []
        entries = by_measure.get(m_num, [])

        for staff in (1, 2):
            st_entries = [e for e in entries if e[5] == staff]
            if not st_entries:
                m_rests.append(
                    ScoreRest(
                        rest_id=f"r_{rest_seq:04d}",
                        onset_tick=0,
                        duration_ticks=measure_ticks,
                        notated_duration="measure",
                        staff=staff,  # type: ignore[arg-type]
                        voice=1,
                    )
                )
                rest_seq += 1
                continue

            # Snap onsets to 16th-note grid (240 ticks) inside measure
            grouped: dict[int, list[tuple[int, int, int, str]]] = {}
            for s_on, s_dur, pitch, vel, pid, _st in st_entries:
                rel_on = max(0, min(measure_ticks - 240, int(round((s_on - m_start) / 240)) * 240))
                grouped.setdefault(rel_on, []).append((s_dur, pitch, vel, pid))

            for rel_on in sorted(grouped):
                chord_items = grouped[rel_on]
                cg_id = f"cg_{m_num}_{staff}_{rel_on}" if len(chord_items) > 1 else None
                for s_dur, pitch, vel, pid in chord_items:
                    avail = max(240, measure_ticks - rel_on)
                    q_ticks, notated, dots = _quantize_ticks_to_notated(min(s_dur, avail))
                    m_notes.append(
                        ScoreNote(
                            note_id=f"n_{note_seq:04d}",
                            source_perf_note_ids=[pid],
                            pitch=midi_to_spelled_pitch(pitch, prefer_flats=prefer_flats),
                            onset_tick=rel_on,
                            duration_ticks=q_ticks,
                            notated_duration=notated,  # type: ignore[arg-type]
                            dots=dots,  # type: ignore[arg-type]
                            staff=staff,  # type: ignore[arg-type]
                            voice=1,
                            chord_group_id=cg_id,
                            playback_velocity=vel,
                        )
                    )
                    note_seq += 1

        measures.append(
            ScoreMeasure(
                measure_id=f"m_{m_num:02d}",
                measure_number=m_num,
                duration_ticks=measure_ticks,
                time_signature=time_sig if m_num == 1 else None,
                key_signature=key_sig if m_num == 1 else None,
                notes=m_notes,
                rests=m_rests,
                barline_right="final" if m_num == num_measures else "single",
            )
        )

    now = utc_now_iso()
    final_title = detected_title or "Imported MIDI Piece"
    proj_id = f"midi-{uuid.uuid4().hex[:8]}"
    init_bpm = round(mido.tempo2bpm(dedup_tempos[0][1]), 1)

    perf = PerformanceTranscription(
        run_id="run_01_midi_import",
        provider_id="hardware_midi_import",
        provider_version="1.0.0",
        created_at_iso=now,
        audio_timeline_hash=hashlib.sha256(midi_bytes).hexdigest()[:16],
        a4_hz_used=440.0,
        notes=perf_notes,
        pedal_events=pedal_events,
    )
    score = ScoreDocument(
        metadata=ScoreMetadata(
            title=final_title,
            tempo_text=f"Moderato (♩ = {int(round(init_bpm))})",
            tags=["midi-import"],
        ),
        measures=measures,
    )
    manifest = ProjectManifest(
        project_id=proj_id,
        name=final_title,
        created_at_iso=now,
        updated_at_iso=now,
        active_run_id=perf.run_id,
    )
    return ProjectBundle(
        manifest=manifest,
        audio_meta=AudioMetadata(),
        performance=perf,
        musicality=None,
        score=score,
        pinned_overrides=PinnedOverrides(),
    )
