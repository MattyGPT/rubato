"""Deterministic MusicXML 4.0 emitter & importer (`.musicxml` and compressed `.mxl`)."""

from __future__ import annotations

import io
import re
import stat
import xml.etree.ElementTree as ET
import zipfile
from datetime import UTC, datetime
from pathlib import Path

from rubato.schema import (
    PPQ,
    ClefChange,
    KeySignature,
    PageMarginsMm,
    PageSetup,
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
    SpelledPitch,
    TimeSignature,
)

MUSICXML_DOCTYPE = (
    '<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 Partwise//EN" '
    '"http://www.musicxml.org/dtds/partwise.dtd">'
)

VALID_DYNAMIC_MARKINGS = frozenset(
    {"ppp", "pp", "p", "mp", "mf", "f", "ff", "fff", "sfz", "fp", "rfz"}
)

ALTER_TO_ACCIDENTAL: dict[int, str] = {
    -2: "flat-flat",
    -1: "flat",
    0: "natural",
    1: "sharp",
    2: "double-sharp",
}

DURATION_TO_TICKS: dict[str, int] = {
    "whole": 3840,
    "half": 1920,
    "quarter": 960,
    "eighth": 480,
    "16th": 240,
    "32nd": 120,
    "64th": 60,
}

CLEF_TO_XML: dict[str, tuple[str, int, int | None]] = {
    "treble": ("G", 2, None),
    "bass": ("F", 4, None),
    "treble_8va": ("G", 2, 1),
    "treble_8vb": ("G", 2, -1),
    "bass_8vb": ("F", 4, -1),
    "alto": ("C", 3, None),
}

XML_TO_CLEF: dict[tuple[str, int, int | None], str] = {v: k for k, v in CLEF_TO_XML.items()}

BARLINE_TO_XML: dict[str, str] = {
    "single": "regular",
    "double": "light-light",
    "final": "light-heavy",
    "repeat_end": "light-heavy",
    "dashed": "dashed",
}

CHORD_RE = re.compile(r"^([A-G])([#b]?)(.*?)(?:/([A-G])([#b]?))?$")


class MusicXmlError(ValueError):
    """Raised when a MusicXML or MXL document is malformed."""


def _parse_chord_symbol(text: str) -> tuple[str, int, str, str | None, int]:
    """Parse chord text like 'Abmaj7/C' or 'Dø7' into root, alter, quality, bass."""
    match = CHORD_RE.match(text.strip())
    if not match:
        return ("C", 0, text.strip(), None, 0)
    root_step, root_acc, quality, bass_step, bass_acc = match.groups()
    root_alter = 1 if root_acc == "#" else (-1 if root_acc == "b" else 0)
    bass_alter = 1 if bass_acc == "#" else (-1 if bass_acc == "b" else 0)
    return (root_step, root_alter, quality or "", bass_step, bass_alter)


def _quality_to_musicxml_kind(quality: str) -> str:
    q = quality.strip()
    mapping = {
        "": "major",
        "m": "minor",
        "min": "minor",
        "7": "dominant",
        "maj7": "major-seventh",
        "m7": "minor-seventh",
        "dim": "diminished",
        "dim7": "diminished-seventh",
        "ø7": "half-diminished",
        "m7b5": "half-diminished",
        "aug": "augmented",
        "sus4": "suspended-fourth",
        "sus2": "suspended-second",
        "6": "major-sixth",
        "m6": "minor-sixth",
        "9": "dominant-ninth",
        "m9": "minor-ninth",
        "maj9": "major-ninth",
    }
    return mapping.get(q, "other")


def _ticks_to_notated(ticks: int) -> tuple[str, int]:
    """Fallback conversion from integer ticks (ppq=960) to (notated_duration, dots)."""
    exact: dict[int, tuple[str, int]] = {
        3840: ("whole", 0),
        2880: ("half", 1),
        1920: ("half", 0),
        1440: ("quarter", 1),
        960: ("quarter", 0),
        720: ("eighth", 1),
        480: ("eighth", 0),
        360: ("16th", 1),
        320: ("eighth", 0),
        240: ("16th", 0),
        160: ("16th", 0),
        120: ("32nd", 0),
        60: ("64th", 0),
    }
    if ticks in exact:
        return exact[ticks]
    best = min(exact.items(), key=lambda kv: abs(kv[0] - ticks))
    return best[1]


def _append_text(parent: ET.Element, tag: str, value: str, **attrib: str) -> ET.Element:
    elem = ET.SubElement(parent, tag, attrib)
    elem.text = value
    return elem


def _emit_harmony(parent: ET.Element, chord: ScoreChordSymbol) -> None:
    root_step, root_alter, quality, bass_step, bass_alter = _parse_chord_symbol(chord.text)
    harm = ET.SubElement(parent, "harmony")
    root = ET.SubElement(harm, "root")
    _append_text(root, "root-step", root_step)
    if root_alter != 0:
        _append_text(root, "root-alter", str(root_alter))
    kind_val = _quality_to_musicxml_kind(quality)
    _append_text(harm, "kind", kind_val, text=chord.text)
    if bass_step:
        bass = ET.SubElement(harm, "bass")
        _append_text(bass, "bass-step", bass_step)
        if bass_alter != 0:
            _append_text(bass, "bass-alter", str(bass_alter))
    _append_text(harm, "staff", str(chord.staff))


def _emit_direction_words(parent: ET.Element, direction: ScoreDirection) -> None:
    placement = direction.placement if direction.placement in ("above", "below") else "above"
    dir_el = ET.SubElement(parent, "direction", placement=placement)
    dt = ET.SubElement(dir_el, "direction-type")
    attrs = {"font-weight": "bold"} if direction.kind == "tempo" else {"font-style": "italic"}
    _append_text(dt, "words", direction.text, **attrs)
    _append_text(dir_el, "staff", str(direction.staff))
    if direction.bpm is not None:
        ET.SubElement(dir_el, "sound", tempo=f"{direction.bpm:g}")


def _emit_dynamic(parent: ET.Element, dyn: ScoreDynamic) -> None:
    placement = "below" if dyn.placement in ("below", "between") else "above"
    dir_el = ET.SubElement(parent, "direction", placement=placement)
    dt = ET.SubElement(dir_el, "direction-type")
    dyns = ET.SubElement(dt, "dynamics")
    ET.SubElement(dyns, dyn.marking)
    _append_text(dir_el, "staff", str(dyn.staff))


def _emit_wedge(parent: ET.Element, wedge_type: str, number: int, staff: int) -> None:
    dir_el = ET.SubElement(parent, "direction", placement="below")
    dt = ET.SubElement(dir_el, "direction-type")
    ET.SubElement(dt, "wedge", type=wedge_type, number=str(number))
    _append_text(dir_el, "staff", str(staff))


def _emit_pedal(parent: ET.Element, ped_type: str, style: str | None, staff: int) -> None:
    dir_el = ET.SubElement(parent, "direction", placement="below")
    dt = ET.SubElement(dir_el, "direction-type")
    line_attr = "yes" if (style in (None, "line", "altpedstar")) else "no"
    sign_attr = "yes" if (style in ("pedstar", "altpedstar")) else "no"
    ET.SubElement(dt, "pedal", type=ped_type, line=line_attr, sign=sign_attr)
    _append_text(dir_el, "staff", str(staff))


def export_musicxml(score: ScoreDocument) -> str:
    """Deterministically compile a canonical `ScoreDocument` (`ppq=960`) to MusicXML 4.0."""
    root = ET.Element("score-partwise", version="4.0")

    # Work & Identification
    work = ET.SubElement(root, "work")
    if score.metadata.opus:
        _append_text(work, "work-number", score.metadata.opus)
    _append_text(work, "work-title", score.metadata.title)

    ident = ET.SubElement(root, "identification")
    if score.metadata.composer:
        _append_text(ident, "creator", score.metadata.composer, type="composer")
    if score.metadata.arranger:
        _append_text(ident, "creator", score.metadata.arranger, type="arranger")
    if score.metadata.lyricist:
        _append_text(ident, "creator", score.metadata.lyricist, type="lyricist")
    if score.metadata.copyright:
        _append_text(ident, "rights", score.metadata.copyright)
    enc = ET.SubElement(ident, "encoding")
    _append_text(enc, "software", "Rubato Studio")
    _append_text(enc, "encoding-date", datetime.now(UTC).strftime("%Y-%m-%d"))

    # Defaults & Physical Page Layout
    ps = score.page_setup
    rastral_mm = max(3.0, 0.8 * ps.verovio_unit)
    mm_to_tenths = 40.0 / rastral_mm
    defaults = ET.SubElement(root, "defaults")
    scaling = ET.SubElement(defaults, "scaling")
    _append_text(scaling, "millimeters", f"{rastral_mm:.2f}")
    _append_text(scaling, "tenths", "40")
    page_layout = ET.SubElement(defaults, "page-layout")
    _append_text(page_layout, "page-height", f"{ps.height_mm * mm_to_tenths:.2f}")
    _append_text(page_layout, "page-width", f"{ps.width_mm * mm_to_tenths:.2f}")
    margins = ET.SubElement(page_layout, "page-margins", type="both")
    _append_text(margins, "left-margin", f"{ps.margins_mm.left * mm_to_tenths:.2f}")
    _append_text(margins, "right-margin", f"{ps.margins_mm.right * mm_to_tenths:.2f}")
    _append_text(margins, "top-margin", f"{ps.margins_mm.top * mm_to_tenths:.2f}")
    _append_text(margins, "bottom-margin", f"{ps.margins_mm.bottom * mm_to_tenths:.2f}")
    ET.SubElement(defaults, "music-font", **{"font-family": ps.music_font})
    ET.SubElement(defaults, "word-font", **{"font-family": ps.text_font})

    # Credits (Page 1 title/subtitle/composer/copyright)
    def _add_credit(ctype: str, text: str) -> None:
        cr = ET.SubElement(root, "credit", page="1")
        _append_text(cr, "credit-type", ctype)
        _append_text(cr, "credit-words", text)

    _add_credit("title", score.metadata.title)
    if score.metadata.subtitle:
        _add_credit("subtitle", score.metadata.subtitle)
    if score.metadata.composer:
        _add_credit("composer", score.metadata.composer)
    if score.metadata.copyright:
        _add_credit("rights", score.metadata.copyright)

    # Part List (Piano Grand Staff)
    part_list = ET.SubElement(root, "part-list")
    score_part = ET.SubElement(part_list, "score-part", id="P1")
    _append_text(score_part, "part-name", "Piano")
    _append_text(score_part, "part-abbreviation", "Pno.")
    score_inst = ET.SubElement(score_part, "score-instrument", id="P1-I1")
    _append_text(score_inst, "instrument-name", "Grand Piano")
    _append_text(score_inst, "instrument-sound", "keyboard.piano.grand")
    midi_inst = ET.SubElement(score_part, "midi-instrument", id="P1-I1")
    _append_text(midi_inst, "midi-channel", "1")
    _append_text(midi_inst, "midi-program", "1")

    # Index spanners by start/end positions and note IDs
    slur_starts: dict[str, list[int]] = {}
    slur_stops: dict[str, list[int]] = {}
    wedge_starts: dict[tuple[int, int, int], list[tuple[str, int]]] = {}
    wedge_stops: dict[tuple[int, int, int], list[int]] = {}
    pedal_starts: dict[tuple[int, int, int], list[str | None]] = {}
    pedal_stops: dict[tuple[int, int, int], list[str | None]] = {}

    slur_num = 1
    wedge_num = 1
    for sp in score.spanners:
        if sp.kind == "slur" and sp.start_note_id and sp.end_note_id:
            num = ((slur_num - 1) % 6) + 1
            slur_num += 1
            slur_starts.setdefault(sp.start_note_id, []).append(num)
            slur_stops.setdefault(sp.end_note_id, []).append(num)
        elif sp.kind == "hairpin":
            num = ((wedge_num - 1) % 6) + 1
            wedge_num += 1
            wtype = "crescendo" if sp.hairpin_form != "dim" else "diminuendo"
            wedge_starts.setdefault((sp.start_measure, sp.staff, sp.start_tick), []).append(
                (wtype, num)
            )
            wedge_stops.setdefault((sp.end_measure, sp.staff, sp.end_tick), []).append(num)
        elif sp.kind == "pedal":
            pedal_starts.setdefault((sp.start_measure, sp.staff, sp.start_tick), []).append(
                sp.pedal_style
            )
            pedal_stops.setdefault((sp.end_measure, sp.staff, sp.end_tick), []).append(
                sp.pedal_style
            )

    part_el = ET.SubElement(root, "part", id="P1")

    for idx, measure in enumerate(score.measures):
        m_num = measure.measure_number
        m_el = ET.SubElement(part_el, "measure", number=str(m_num))

        # Manual system / page breaks
        if measure.system_break_before or measure.page_break_before:
            p_attrs: dict[str, str] = {}
            if measure.system_break_before:
                p_attrs["new-system"] = "yes"
            if measure.page_break_before:
                p_attrs["new-page"] = "yes"
            ET.SubElement(m_el, "print", p_attrs)

        # Attributes (m.1 or key/time/clef changes)
        is_first = idx == 0
        if (
            is_first
            or measure.key_signature is not None
            or measure.time_signature is not None
            or measure.clef_changes
        ):
            attrs_el = ET.SubElement(m_el, "attributes")
            if is_first:
                _append_text(attrs_el, "divisions", str(PPQ))
            if measure.key_signature is not None:
                key_el = ET.SubElement(attrs_el, "key")
                _append_text(key_el, "fifths", str(measure.key_signature.fifths))
                _append_text(key_el, "mode", measure.key_signature.mode)
            if measure.time_signature is not None:
                time_el = ET.SubElement(attrs_el, "time")
                _append_text(time_el, "beats", str(measure.time_signature.numerator))
                _append_text(time_el, "beat-type", str(measure.time_signature.denominator))
            if is_first:
                _append_text(attrs_el, "staves", "2")
                c1 = ET.SubElement(attrs_el, "clef", number="1")
                _append_text(c1, "sign", "G")
                _append_text(c1, "line", "2")
                c2 = ET.SubElement(attrs_el, "clef", number="2")
                _append_text(c2, "sign", "F")
                _append_text(c2, "line", "4")
            for cc in measure.clef_changes:
                sign, line, oct_chg = CLEF_TO_XML.get(cc.clef, ("G", 2, None))
                c_el = ET.SubElement(attrs_el, "clef", number=str(cc.staff))
                _append_text(c_el, "sign", sign)
                _append_text(c_el, "line", str(line))
                if oct_chg is not None:
                    _append_text(c_el, "clef-octave-change", str(oct_chg))

        # Tuplet lookup + first/last note in each tuplet
        tuplet_by_id: dict[str, ScoreTuplet] = {t.tuplet_id: t for t in measure.tuplets}
        tuplet_members: dict[str, list[str]] = {}
        for n in sorted(measure.notes, key=lambda x: (x.onset_tick, x.note_id)):
            if n.tuplet_id:
                tuplet_members.setdefault(n.tuplet_id, []).append(n.note_id)
        tuplet_first = {tid: nids[0] for tid, nids in tuplet_members.items() if nids}
        tuplet_last = {tid: nids[-1] for tid, nids in tuplet_members.items() if nids}

        # Group events by (staff, voice)
        stream_keys: set[tuple[int, int]] = set()
        for n in measure.notes:
            stream_keys.add((n.staff, n.voice))
        for r in measure.rests:
            stream_keys.add((r.staff, r.voice))
        if not stream_keys:
            stream_keys = {(1, 1), (2, 1)}

        ordered_streams = sorted(stream_keys)
        emitted_staff_events: set[int] = set()
        cursor = 0

        for s_idx, (staff, voice) in enumerate(ordered_streams):
            if s_idx > 0 and cursor > 0:
                bk = ET.SubElement(m_el, "backup")
                _append_text(bk, "duration", str(cursor))
                cursor = 0

            # Unique MusicXML voice ID across staves (staff 1 -> 1..4, staff 2 -> 5..8)
            xml_voice = voice if staff == 1 else (4 + voice)

            # Collect tick events for this (staff, voice)
            s_notes = [n for n in measure.notes if n.staff == staff and n.voice == voice]
            s_rests = [r for r in measure.rests if r.staff == staff and r.voice == voice]

            emit_staff_annotations = staff not in emitted_staff_events
            if emit_staff_annotations:
                emitted_staff_events.add(staff)

            # Gather all ticks where anything happens in this stream
            ticks: set[int] = {n.onset_tick for n in s_notes} | {r.onset_tick for r in s_rests}
            if emit_staff_annotations:
                ticks |= {d.onset_tick for d in measure.dynamics if d.staff == staff}
                ticks |= {c.onset_tick for c in measure.chord_symbols if c.staff == staff}
                ticks |= {dr.onset_tick for dr in measure.directions if dr.staff == staff}
                ticks |= {
                    tk for (mm, st, tk) in wedge_starts if mm == m_num and st == staff
                }
                ticks |= {
                    tk for (mm, st, tk) in wedge_stops if mm == m_num and st == staff
                }
                ticks |= {
                    tk for (mm, st, tk) in pedal_starts if mm == m_num and st == staff
                }
                ticks |= {
                    tk for (mm, st, tk) in pedal_stops if mm == m_num and st == staff
                }

            for tick in sorted(ticks):
                if tick > cursor:
                    fwd = ET.SubElement(m_el, "forward")
                    _append_text(fwd, "duration", str(tick - cursor))
                    _append_text(fwd, "voice", str(xml_voice))
                    _append_text(fwd, "staff", str(staff))
                    cursor = tick

                if emit_staff_annotations:
                    for ch in measure.chord_symbols:
                        if ch.staff == staff and ch.onset_tick == tick:
                            _emit_harmony(m_el, ch)
                    for dr in measure.directions:
                        if dr.staff == staff and dr.onset_tick == tick:
                            _emit_direction_words(m_el, dr)
                    for dy in measure.dynamics:
                        if dy.staff == staff and dy.onset_tick == tick:
                            _emit_dynamic(m_el, dy)
                    for wtype, wnum in wedge_starts.get((m_num, staff, tick), ()):
                        _emit_wedge(m_el, wtype, wnum, staff)
                    for wnum in wedge_stops.get((m_num, staff, tick), ()):
                        _emit_wedge(m_el, "stop", wnum, staff)
                    for pstyle in pedal_starts.get((m_num, staff, tick), ()):
                        _emit_pedal(m_el, "start", pstyle, staff)
                    for pstyle in pedal_stops.get((m_num, staff, tick), ()):
                        _emit_pedal(m_el, "stop", pstyle, staff)

                # Grace notes at this tick first (consume 0 rhythmic duration)
                grace_notes = [n for n in s_notes if n.onset_tick == tick and n.grace is not None]
                for gn in grace_notes:
                    _emit_note_element(
                        m_el,
                        gn,
                        xml_voice=xml_voice,
                        is_chord_member=False,
                        tuplet_by_id=tuplet_by_id,
                        tuplet_first=tuplet_first,
                        tuplet_last=tuplet_last,
                        slur_starts=slur_starts,
                        slur_stops=slur_stops,
                    )

                # Main notes at this tick (grouped as chord if multiple)
                main_notes = [n for n in s_notes if n.onset_tick == tick and n.grace is None]
                if main_notes:
                    max_dur = 0
                    for n_idx, note in enumerate(main_notes):
                        _emit_note_element(
                            m_el,
                            note,
                            xml_voice=xml_voice,
                            is_chord_member=(n_idx > 0),
                            tuplet_by_id=tuplet_by_id,
                            tuplet_first=tuplet_first,
                            tuplet_last=tuplet_last,
                            slur_starts=slur_starts,
                            slur_stops=slur_stops,
                        )
                        if note.duration_ticks > max_dur:
                            max_dur = note.duration_ticks
                    cursor = tick + max_dur

                # Rests at this tick
                tick_rests = [r for r in s_rests if r.onset_tick == tick]
                for rest in tick_rests:
                    r_el = ET.SubElement(m_el, "note")
                    if rest.notated_duration == "measure":
                        ET.SubElement(r_el, "rest", measure="yes")
                    else:
                        ET.SubElement(r_el, "rest")
                    _append_text(r_el, "duration", str(rest.duration_ticks))
                    _append_text(r_el, "voice", str(xml_voice))
                    if rest.notated_duration != "measure":
                        _append_text(r_el, "type", rest.notated_duration)
                        for _ in range(rest.dots):
                            ET.SubElement(r_el, "dot")
                    _append_text(r_el, "staff", str(staff))
                    cursor = max(cursor, tick + rest.duration_ticks)

        # Right barline (when non-single)
        if measure.barline_right != "single":
            bl = ET.SubElement(m_el, "barline", location="right")
            _append_text(bl, "bar-style", BARLINE_TO_XML.get(measure.barline_right, "light-heavy"))
            if measure.barline_right == "repeat_end":
                ET.SubElement(bl, "repeat", direction="backward")

    ET.indent(root, space="  ")
    xml_body = ET.tostring(root, encoding="unicode")
    return f'<?xml version="1.0" encoding="UTF-8"?>\n{MUSICXML_DOCTYPE}\n{xml_body}\n'


def _emit_note_element(
    m_el: ET.Element,
    note: ScoreNote,
    *,
    xml_voice: int,
    is_chord_member: bool,
    tuplet_by_id: dict[str, ScoreTuplet],
    tuplet_first: dict[str, str],
    tuplet_last: dict[str, str],
    slur_starts: dict[str, list[int]],
    slur_stops: dict[str, list[int]],
) -> None:
    n_el = ET.SubElement(m_el, "note", id=note.note_id)
    if note.grace is not None:
        if note.grace == "acciaccatura":
            ET.SubElement(n_el, "grace", slash="yes")
        else:
            ET.SubElement(n_el, "grace")
    if is_chord_member:
        ET.SubElement(n_el, "chord")

    pitch_el = ET.SubElement(n_el, "pitch")
    _append_text(pitch_el, "step", note.pitch.step)
    if note.pitch.alter != 0:
        _append_text(pitch_el, "alter", str(note.pitch.alter))
    _append_text(pitch_el, "octave", str(note.pitch.octave))

    if note.grace is None:
        _append_text(n_el, "duration", str(note.duration_ticks))

    if note.tie_stop:
        ET.SubElement(n_el, "tie", type="stop")
    if note.tie_start:
        ET.SubElement(n_el, "tie", type="start")

    _append_text(n_el, "voice", str(xml_voice))
    _append_text(n_el, "type", note.notated_duration)
    for _ in range(note.dots):
        ET.SubElement(n_el, "dot")

    if note.accidental_display in ("force", "cautionary"):
        acc_text = ALTER_TO_ACCIDENTAL.get(note.pitch.alter, "natural")
        acc_attrs = {"cautionary": "yes"} if note.accidental_display == "cautionary" else {}
        _append_text(n_el, "accidental", acc_text, **acc_attrs)

    tup = tuplet_by_id.get(note.tuplet_id) if note.tuplet_id else None
    if tup is not None:
        tm = ET.SubElement(n_el, "time-modification")
        _append_text(tm, "actual-notes", str(tup.actual))
        _append_text(tm, "normal-notes", str(tup.normal))

    if note.stem_direction in ("up", "down"):
        _append_text(n_el, "stem", note.stem_direction)

    _append_text(n_el, "staff", str(note.staff))

    # Notations block
    has_notations = (
        note.tie_start
        or note.tie_stop
        or note.note_id in slur_starts
        or note.note_id in slur_stops
        or (
            tup is not None
            and note.note_id in (tuplet_first.get(tup.tuplet_id), tuplet_last.get(tup.tuplet_id))
        )
        or bool(note.articulations)
        or note.fingering is not None
    )
    if has_notations:
        notations = ET.SubElement(n_el, "notations")
        if note.tie_stop:
            ET.SubElement(notations, "tied", type="stop")
        if note.tie_start:
            ET.SubElement(notations, "tied", type="start")
        for snum in slur_stops.get(note.note_id, ()):
            ET.SubElement(notations, "slur", type="stop", number=str(snum))
        for snum in slur_starts.get(note.note_id, ()):
            ET.SubElement(notations, "slur", type="start", number=str(snum))
        if tup is not None:
            if tuplet_first.get(tup.tuplet_id) == note.note_id:
                ET.SubElement(
                    notations,
                    "tuplet",
                    type="start",
                    bracket="yes" if tup.bracket_visible else "no",
                )
            if tuplet_last.get(tup.tuplet_id) == note.note_id:
                ET.SubElement(notations, "tuplet", type="stop")

        std_arts = [
            a
            for a in note.articulations
            if a in ("staccato", "tenuto", "accent", "marcato", "staccatissimo")
        ]
        if std_arts:
            arts_el = ET.SubElement(notations, "articulations")
            for a in std_arts:
                tag = "strong-accent" if a == "marcato" else a
                ET.SubElement(arts_el, tag)
        if "fermata" in note.articulations:
            ET.SubElement(notations, "fermata")
        if "arpeggiate" in note.articulations:
            ET.SubElement(notations, "arpeggiate")
        if note.fingering is not None:
            tech = ET.SubElement(notations, "technical")
            _append_text(tech, "fingering", str(note.fingering))


def export_mxl(score: ScoreDocument) -> bytes:
    """Export a compressed MusicXML 4.0 `.mxl` ZIP container with `META-INF/container.xml`."""
    xml_str = export_musicxml(score)
    container_xml = (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        "<container>\n"
        "  <rootfiles>\n"
        '    <rootfile full-path="score.musicxml" '
        'media-type="application/vnd.recordare.musicxml+xml"/>\n'
        "  </rootfiles>\n"
        "</container>\n"
    )
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, mode="w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("META-INF/container.xml", container_xml.encode("utf-8"))
        zf.writestr("score.musicxml", xml_str.encode("utf-8"))
    return buf.getvalue()


# ---------------------------------------------------------------------------
# MusicXML 4.0 Importer (`.musicxml` & `.mxl`)
# ---------------------------------------------------------------------------


def _local_tag(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def import_mxl(mxl_bytes: bytes) -> ScoreDocument:
    """Import a compressed `.mxl` MusicXML archive safely into `ScoreDocument`."""
    try:
        zf_ctx = zipfile.ZipFile(io.BytesIO(mxl_bytes), mode="r")
    except zipfile.BadZipFile as exc:
        raise MusicXmlError(f"Invalid .mxl archive: {exc}") from exc

    with zf_ctx as zf:
        names = zf.namelist()
        root_path: str | None = None
        if "META-INF/container.xml" in names:
            container_root = ET.fromstring(zf.read("META-INF/container.xml"))
            for elem in container_root.iter():
                if _local_tag(elem.tag) == "rootfile":
                    fp = elem.attrib.get("full-path")
                    if fp:
                        root_path = fp
                        break
        if root_path is None:
            xml_candidates = [
                n
                for n in names
                if n.endswith((".musicxml", ".xml")) and not n.startswith("META-INF/")
            ]
            if not xml_candidates:
                raise MusicXmlError("No MusicXML rootfile found inside .mxl archive")
            root_path = xml_candidates[0]

        if root_path.startswith("/") or ".." in Path(root_path).parts:
            raise MusicXmlError(f"Unsafe rootfile path in .mxl: {root_path}")
        info = zf.getinfo(root_path)
        if stat.S_ISLNK(info.external_attr >> 16):
            raise MusicXmlError("Symlink not allowed in .mxl archive")
        return import_musicxml(zf.read(root_path))


def import_musicxml(xml_data: str | bytes) -> ScoreDocument:
    """Parse MusicXML 4.0 `<score-partwise>` into a canonical `ScoreDocument` (`ppq=960`)."""
    try:
        root = ET.fromstring(xml_data)
    except ET.ParseError as exc:
        raise MusicXmlError(f"Malformed MusicXML XML: {exc}") from exc

    if _local_tag(root.tag) != "score-partwise":
        raise MusicXmlError(f"Expected <score-partwise>, got <{root.tag}>")

    # Extract metadata
    title = "Imported Score"
    subtitle: str | None = None
    composer: str | None = None
    arranger: str | None = None
    lyricist: str | None = None
    opus: str | None = None
    copyright_str: str | None = None

    work = root.find("work")
    if work is not None:
        wt = work.findtext("work-title")
        if wt:
            title = wt.strip()
        wn = work.findtext("work-number")
        if wn:
            opus = wn.strip()

    ident = root.find("identification")
    if ident is not None:
        for cr in ident.findall("creator"):
            ctype = cr.attrib.get("type", "")
            val = (cr.text or "").strip()
            if not val:
                continue
            if ctype == "composer":
                composer = val
            elif ctype == "arranger":
                arranger = val
            elif ctype == "lyricist":
                lyricist = val
        rights = ident.findtext("rights")
        if rights:
            copyright_str = rights.strip()

    for credit in root.findall("credit"):
        ctype = (credit.findtext("credit-type") or "").strip().lower()
        cwords = (credit.findtext("credit-words") or "").strip()
        if not cwords:
            continue
        if ctype == "subtitle" and subtitle is None:
            subtitle = cwords
        elif ctype == "title" and title == "Imported Score":
            title = cwords
        elif ctype == "composer" and composer is None:
            composer = cwords
        elif ctype == "rights" and copyright_str is None:
            copyright_str = cwords

    # Extract page setup if present
    page_setup = PageSetup()
    defaults = root.find("defaults")
    if defaults is not None:
        scaling = defaults.find("scaling")
        tenths_to_mm = 7.2 / 40.0
        if scaling is not None:
            mm_val = float(scaling.findtext("millimeters") or 7.2)
            t_val = float(scaling.findtext("tenths") or 40.0)
            if t_val > 0:
                tenths_to_mm = mm_val / t_val
            verovio_unit = round(mm_val / 0.8, 2)
            page_setup = page_setup.model_copy(update={"verovio_unit": max(4.0, verovio_unit)})
        pl = defaults.find("page-layout")
        if pl is not None:
            ph = pl.findtext("page-height")
            pw = pl.findtext("page-width")
            if ph and pw:
                page_setup = page_setup.model_copy(
                    update={
                        "height_mm": round(float(ph) * tenths_to_mm, 1),
                        "width_mm": round(float(pw) * tenths_to_mm, 1),
                    }
                )
            pm = pl.find("page-margins")
            if pm is not None:
                page_setup = page_setup.model_copy(
                    update={
                        "margins_mm": PageMarginsMm(
                            left=round(float(pm.findtext("left-margin") or 77.7) * tenths_to_mm, 1),
                            right=round(
                                float(pm.findtext("right-margin") or 77.7) * tenths_to_mm, 1
                            ),
                            top=round(float(pm.findtext("top-margin") or 77.7) * tenths_to_mm, 1),
                            bottom=round(
                                float(pm.findtext("bottom-margin") or 77.7) * tenths_to_mm, 1
                            ),
                        )
                    }
                )

    part_el = root.find("part")
    if part_el is None:
        raise MusicXmlError("MusicXML document contains no <part> element")

    divisions = PPQ
    current_time_sig = TimeSignature(numerator=4, denominator=4)
    measures: list[ScoreMeasure] = []
    spanners: list[ScoreSpanner] = []

    open_slurs: dict[int, tuple[int, int, int, int, str]] = {}
    open_wedges: dict[int, tuple[str, int, int, int]] = {}
    open_pedals: dict[int, tuple[int, int, str]] = {}

    note_counter = 1
    rest_counter = 1
    chord_counter = 1
    tuplet_counter = 1
    dyn_counter = 1
    harm_counter = 1
    dir_counter = 1
    spanner_counter = 1
    tempo_text_first: str | None = None

    for m_idx, m_el in enumerate(part_el.findall("measure"), start=1):
        raw_num = m_el.attrib.get("number", str(m_idx))
        try:
            m_num = int(re.sub(r"[^0-9]", "", raw_num) or m_idx)
        except ValueError:
            m_num = m_idx

        key_sig: KeySignature | None = None
        time_sig: TimeSignature | None = None
        clef_changes: list[ClefChange] = []
        m_notes: list[ScoreNote] = []
        m_rests: list[ScoreRest] = []
        m_tuplets: list[ScoreTuplet] = []
        m_dynamics: list[ScoreDynamic] = []
        m_chords: list[ScoreChordSymbol] = []
        m_dirs: list[ScoreDirection] = []
        sys_break = False
        page_break = False
        barline_right = "single"

        cursor = 0
        last_onset_tick = 0
        last_chord_group: str | None = None
        active_tuplet_id: str | None = None

        for child in m_el:
            tag = _local_tag(child.tag)
            if tag == "print":
                if child.attrib.get("new-system") == "yes":
                    sys_break = True
                if child.attrib.get("new-page") == "yes":
                    page_break = True
            elif tag == "attributes":
                div_txt = child.findtext("divisions")
                if div_txt:
                    divisions = max(1, int(round(float(div_txt))))
                k_el = child.find("key")
                if k_el is not None:
                    fifths = int(k_el.findtext("fifths") or 0)
                    mode_raw = (k_el.findtext("mode") or "major").lower()
                    mode = "minor" if mode_raw == "minor" else "major"
                    key_sig = KeySignature(fifths=max(-7, min(7, fifths)), mode=mode)
                t_el = child.find("time")
                if t_el is not None:
                    beats = int(t_el.findtext("beats") or 4)
                    btype = int(t_el.findtext("beat-type") or 4)
                    if btype not in (1, 2, 4, 8, 16, 32):
                        btype = 4
                    time_sig = TimeSignature(
                        numerator=max(1, min(32, beats)),
                        denominator=btype,  # type: ignore[arg-type]
                    )
                    current_time_sig = time_sig
                if m_idx > 1:
                    for c_el in child.findall("clef"):
                        st_num = 2 if c_el.attrib.get("number") == "2" else 1
                        sign = (c_el.findtext("sign") or "G").strip()
                        line = int(c_el.findtext("line") or (4 if sign == "F" else 2))
                        oct_txt = c_el.findtext("clef-octave-change")
                        oct_chg = int(oct_txt) if oct_txt else None
                        clef_name = XML_TO_CLEF.get(
                            (sign, line, oct_chg), "bass" if sign == "F" else "treble"
                        )
                        clef_changes.append(
                            ClefChange(
                                staff=st_num,  # type: ignore[arg-type]
                                clef=clef_name,  # type: ignore[arg-type]
                                onset_tick=cursor,
                            )
                        )
            elif tag == "backup":
                dur_raw = int(round(float(child.findtext("duration") or 0)))
                cursor = max(0, cursor - int(round(dur_raw * PPQ / divisions)))
            elif tag == "forward":
                dur_raw = int(round(float(child.findtext("duration") or 0)))
                cursor += int(round(dur_raw * PPQ / divisions))
            elif tag == "harmony":
                r_step = (child.findtext("root/root-step") or "C").strip()
                r_alt = int(child.findtext("root/root-alter") or 0)
                k_el = child.find("kind")
                k_text = k_el.attrib.get("text") if k_el is not None else None
                if k_text:
                    sym = k_text.strip()
                else:
                    acc = "#" if r_alt == 1 else ("b" if r_alt == -1 else "")
                    sym = f"{r_step}{acc}"
                st = 2 if child.findtext("staff") == "2" else 1
                m_chords.append(
                    ScoreChordSymbol(
                        id=f"cs_{harm_counter:04d}",
                        onset_tick=cursor,
                        text=sym,
                        staff=st,  # type: ignore[arg-type]
                    )
                )
                harm_counter += 1
            elif tag == "direction":
                st = 2 if child.findtext("staff") == "2" else 1
                sound_el = child.find("sound")
                bpm_val = (
                    float(sound_el.attrib["tempo"])
                    if sound_el is not None and "tempo" in sound_el.attrib
                    else None
                )
                for dt in child.findall("direction-type"):
                    dyn_el = dt.find("dynamics")
                    if dyn_el is not None and len(dyn_el) > 0:
                        mk = _local_tag(dyn_el[0].tag)
                        if mk in VALID_DYNAMIC_MARKINGS:
                            m_dynamics.append(
                                ScoreDynamic(
                                    id=f"dyn_{dyn_counter:04d}",
                                    marking=mk,  # type: ignore[arg-type]
                                    onset_tick=cursor,
                                    staff=st,  # type: ignore[arg-type]
                                    placement="between",
                                )
                            )
                            dyn_counter += 1
                    w_el = dt.find("wedge")
                    if w_el is not None:
                        wtype = w_el.attrib.get("type", "")
                        wnum = int(w_el.attrib.get("number", "1"))
                        if wtype in ("crescendo", "diminuendo"):
                            open_wedges[wnum] = (wtype, m_num, cursor, st)
                        elif wtype == "stop" and wnum in open_wedges:
                            start_type, sm, st_tick, start_staff = open_wedges.pop(wnum)
                            spanners.append(
                                ScoreSpanner(
                                    spanner_id=f"hp_{spanner_counter:04d}",
                                    kind="hairpin",
                                    staff=start_staff,  # type: ignore[arg-type]
                                    start_measure=sm,
                                    start_tick=st_tick,
                                    end_measure=m_num,
                                    end_tick=cursor,
                                    hairpin_form="cres" if start_type == "crescendo" else "dim",
                                )
                            )
                            spanner_counter += 1
                    p_el = dt.find("pedal")
                    if p_el is not None:
                        ptype = p_el.attrib.get("type", "")
                        pstyle = "line" if p_el.attrib.get("line") == "yes" else "pedstar"
                        if ptype == "start":
                            open_pedals[st] = (m_num, cursor, pstyle)
                        elif ptype == "stop" and st in open_pedals:
                            sm, st_tick, sp_style = open_pedals.pop(st)
                            spanners.append(
                                ScoreSpanner(
                                    spanner_id=f"ped_{spanner_counter:04d}",
                                    kind="pedal",
                                    staff=st,  # type: ignore[arg-type]
                                    start_measure=sm,
                                    start_tick=st_tick,
                                    end_measure=m_num,
                                    end_tick=cursor,
                                    pedal_style=sp_style,  # type: ignore[arg-type]
                                )
                            )
                            spanner_counter += 1
                    words_el = dt.find("words")
                    if words_el is not None and (words_el.text or "").strip():
                        wtxt = (words_el.text or "").strip()
                        kind = "tempo" if bpm_val is not None else "expression"
                        if kind == "tempo" and tempo_text_first is None:
                            tempo_text_first = (
                                f"{wtxt} (♩ = {int(round(bpm_val))})" if bpm_val else wtxt
                            )
                        m_dirs.append(
                            ScoreDirection(
                                id=f"dir_{dir_counter:04d}",
                                onset_tick=cursor,
                                text=wtxt,
                                kind=kind,  # type: ignore[arg-type]
                                bpm=bpm_val,
                                staff=st,  # type: ignore[arg-type]
                                placement="above",
                            )
                        )
                        dir_counter += 1
            elif tag == "note":
                st = 2 if child.findtext("staff") == "2" else 1
                raw_voice = int(child.findtext("voice") or 1)
                voice = ((raw_voice - 1) % 4) + 1
                is_chord = child.find("chord") is not None
                grace_el = child.find("grace")
                is_grace = grace_el is not None
                rest_el = child.find("rest")

                dur_txt = child.findtext("duration")
                dur_ticks = (
                    max(1, int(round(float(dur_txt) * PPQ / divisions)))
                    if dur_txt is not None
                    else 120
                )
                onset = last_onset_tick if is_chord else cursor

                if rest_el is not None:
                    is_measure_rest = rest_el.attrib.get("measure") == "yes"
                    type_txt = (child.findtext("type") or "").strip()
                    if is_measure_rest:
                        notated: str = "measure"
                        dots = 0
                    elif type_txt in DURATION_TO_TICKS:
                        notated = type_txt
                        dots = min(2, len(child.findall("dot")))
                    else:
                        notated, dots = _ticks_to_notated(dur_ticks)
                    m_rests.append(
                        ScoreRest(
                            rest_id=f"r_{rest_counter:04d}",
                            onset_tick=onset,
                            duration_ticks=dur_ticks,
                            notated_duration=notated,  # type: ignore[arg-type]
                            dots=dots,  # type: ignore[arg-type]
                            staff=st,  # type: ignore[arg-type]
                            voice=voice,  # type: ignore[arg-type]
                        )
                    )
                    rest_counter += 1
                    cursor = onset + dur_ticks
                    last_onset_tick = onset
                    last_chord_group = None
                    continue

                pitch_el = child.find("pitch")
                if pitch_el is None:
                    if not is_grace and not is_chord:
                        cursor = onset + dur_ticks
                    continue

                step = (pitch_el.findtext("step") or "C").strip().upper()
                alter = max(-2, min(2, int(round(float(pitch_el.findtext("alter") or 0)))))
                octave = max(0, min(9, int(pitch_el.findtext("octave") or 4)))
                sp_pitch = SpelledPitch(
                    step=step,  # type: ignore[arg-type]
                    alter=alter,  # type: ignore[arg-type]
                    octave=octave,
                )

                type_txt = (child.findtext("type") or "").strip()
                if type_txt in DURATION_TO_TICKS:
                    notated_dur = type_txt
                    dots = min(2, len(child.findall("dot")))
                else:
                    notated_dur, dots = _ticks_to_notated(dur_ticks)

                nid = child.attrib.get("id") or f"n_{note_counter:04d}"
                note_counter += 1

                # Ties
                tie_start = any(t.attrib.get("type") == "start" for t in child.findall("tie"))
                tie_stop = any(t.attrib.get("type") == "stop" for t in child.findall("tie"))

                # Chord group linkage
                if is_chord:
                    if last_chord_group is None and m_notes:
                        last_chord_group = f"cg_{chord_counter:04d}"
                        chord_counter += 1
                        m_notes[-1] = m_notes[-1].model_copy(
                            update={"chord_group_id": last_chord_group}
                        )
                    cg_id = last_chord_group
                else:
                    cg_id = None
                    last_chord_group = None

                # Accidental display
                acc_el = child.find("accidental")
                acc_disp = "auto"
                if acc_el is not None:
                    acc_disp = "cautionary" if acc_el.attrib.get("cautionary") == "yes" else "force"

                # Stem direction
                stem_txt = (child.findtext("stem") or "").strip().lower()
                stem_dir = stem_txt if stem_txt in ("up", "down") else "auto"

                # Tuplet & Notations
                tm_el = child.find("time-modification")
                notations_el = child.find("notations")
                tuplet_id_for_note: str | None = None
                arts: list[str] = []
                fingering: int | None = None

                if notations_el is not None:
                    for sl in notations_el.findall("slur"):
                        stype = sl.attrib.get("type", "")
                        snum = int(sl.attrib.get("number", "1"))
                        if stype == "start":
                            open_slurs[snum] = (m_num, onset, st, voice, nid)
                        elif stype == "stop" and snum in open_slurs:
                            sm, st_tick, s_st, s_v, s_nid = open_slurs.pop(snum)
                            spanners.append(
                                ScoreSpanner(
                                    spanner_id=f"slur_{spanner_counter:04d}",
                                    kind="slur",
                                    staff=s_st,  # type: ignore[arg-type]
                                    voice=s_v,  # type: ignore[arg-type]
                                    start_measure=sm,
                                    start_tick=st_tick,
                                    end_measure=m_num,
                                    end_tick=onset,
                                    start_note_id=s_nid,
                                    end_note_id=nid,
                                    curvedir="above" if s_st == 1 else "below",
                                )
                            )
                            spanner_counter += 1

                    for tup_el in notations_el.findall("tuplet"):
                        if tup_el.attrib.get("type") == "start":
                            actual = (
                                int(tm_el.findtext("actual-notes") or 3)
                                if tm_el is not None
                                else 3
                            )
                            normal = (
                                int(tm_el.findtext("normal-notes") or 2)
                                if tm_el is not None
                                else 2
                            )
                            tid = f"tup_{tuplet_counter:04d}"
                            tuplet_counter += 1
                            active_tuplet_id = tid
                            m_tuplets.append(
                                ScoreTuplet(
                                    tuplet_id=tid,
                                    actual=actual,
                                    normal=normal,
                                    staff=st,  # type: ignore[arg-type]
                                    voice=voice,  # type: ignore[arg-type]
                                )
                            )
                    if tm_el is not None:
                        tuplet_id_for_note = active_tuplet_id
                    for tup_el in notations_el.findall("tuplet"):
                        if tup_el.attrib.get("type") == "stop":
                            active_tuplet_id = None

                    arts_el = notations_el.find("articulations")
                    if arts_el is not None:
                        for a_child in arts_el:
                            atag = _local_tag(a_child.tag)
                            if atag == "strong-accent":
                                arts.append("marcato")
                            elif atag in ("staccato", "tenuto", "accent", "staccatissimo"):
                                arts.append(atag)
                    if notations_el.find("fermata") is not None:
                        arts.append("fermata")
                    if notations_el.find("arpeggiate") is not None:
                        arts.append("arpeggiate")
                    fing_txt = notations_el.findtext("technical/fingering")
                    if fing_txt and fing_txt.strip().isdigit():
                        f_val = int(fing_txt.strip())
                        if 1 <= f_val <= 5:
                            fingering = f_val

                grace_kind = None
                if is_grace and grace_el is not None:
                    grace_kind = (
                        "acciaccatura" if grace_el.attrib.get("slash") == "yes" else "appoggiatura"
                    )

                m_notes.append(
                    ScoreNote(
                        note_id=nid,
                        pitch=sp_pitch,
                        accidental_display=acc_disp,  # type: ignore[arg-type]
                        onset_tick=onset,
                        duration_ticks=dur_ticks,
                        notated_duration=notated_dur,  # type: ignore[arg-type]
                        dots=dots,  # type: ignore[arg-type]
                        tuplet_id=tuplet_id_for_note,
                        grace=grace_kind,  # type: ignore[arg-type]
                        staff=st,  # type: ignore[arg-type]
                        voice=voice,  # type: ignore[arg-type]
                        chord_group_id=cg_id,
                        tie_start=tie_start,
                        tie_stop=tie_stop,
                        stem_direction=stem_dir,  # type: ignore[arg-type]
                        articulations=arts,
                        fingering=fingering,  # type: ignore[arg-type]
                    )
                )

                if not is_grace and not is_chord:
                    cursor = onset + dur_ticks
                    last_onset_tick = onset
            elif tag == "barline" and child.attrib.get("location", "right") == "right":
                bstyle = (child.findtext("bar-style") or "").strip()
                if child.find("repeat") is not None:
                    barline_right = "repeat_end"
                elif bstyle == "light-heavy":
                    barline_right = "final"
                elif bstyle == "light-light":
                    barline_right = "double"
                elif bstyle == "dashed":
                    barline_right = "dashed"

        measure_ticks = int(PPQ * current_time_sig.numerator * (4 / current_time_sig.denominator))
        measures.append(
            ScoreMeasure(
                measure_id=f"m_{m_num:02d}",
                measure_number=m_num,
                duration_ticks=measure_ticks,
                time_signature=time_sig,
                key_signature=key_sig,
                clef_changes=clef_changes,
                notes=m_notes,
                rests=m_rests,
                tuplets=m_tuplets,
                dynamics=m_dynamics,
                chord_symbols=m_chords,
                directions=m_dirs,
                barline_right=barline_right,  # type: ignore[arg-type]
                system_break_before=sys_break,
                page_break_before=page_break,
            )
        )

    return ScoreDocument(
        metadata=ScoreMetadata(
            title=title,
            subtitle=subtitle,
            composer=composer,
            arranger=arranger,
            lyricist=lyricist,
            opus=opus,
            copyright=copyright_str,
            tempo_text=tempo_text_first,
        ),
        page_setup=page_setup,
        measures=measures,
        spanners=spanners,
    )
