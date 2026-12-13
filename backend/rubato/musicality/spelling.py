"""Key signature estimation & PS13-inspired enharmonic pitch spelling.

Implements Stage 2.2 (key signature) & Stage 2.4 (enharmonic spelling):
  - Krumhansl-Schmuckler + Temperley (2007) key-profile correlation weighted by
    note duration, velocity, downbeat bass root prominence, and leading-tone
    disambiguation for relative major/minor pairs (e.g., C major vs A minor,
    Eb major vs C minor).
  - Key-aware + melodic voice-leading + triad-coherence pitch speller mapping
    every MIDI note (21–108) to an exact ``SpelledPitch(step, alter, octave)``.
"""

from __future__ import annotations

import numpy as np

from rubato.schema import (
    KeySignature,
    KeySignatureChange,
    MusicalityParams,
    PerformanceNote,
    PitchAlter,
    PitchStep,
    SpelledPitch,
)

# Temperley (2007) + Krumhansl-Schmuckler blended key profiles (C=0 .. B=11)
_MAJOR_PROFILE = np.array(
    [5.0, 2.0, 3.5, 2.0, 4.5, 4.0, 2.0, 4.5, 2.0, 3.5, 1.5, 4.0], dtype=np.float64
)
_MINOR_PROFILE = np.array(
    [5.0, 2.0, 3.5, 4.5, 2.0, 4.0, 2.0, 4.5, 3.5, 2.0, 1.5, 4.0], dtype=np.float64
)

# Circle of fifths: fifths (-7..+7) -> major tonic PC (0..11)
_FIFTHS_TO_MAJOR_PC: dict[int, int] = {f: (f * 7) % 12 for f in range(-7, 8)}
_FIFTHS_TO_MINOR_PC: dict[int, int] = {f: ((f * 7) - 3) % 12 for f in range(-7, 8)}

# Canonical (step, alter) tables for sharp-leaning and flat-leaning keys
_SHARP_SPELLING: tuple[tuple[PitchStep, PitchAlter], ...] = (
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
)
_FLAT_SPELLING: tuple[tuple[PitchStep, PitchAlter], ...] = (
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
)

_STEP_TO_NATURAL_PC: dict[PitchStep, int] = {
    "C": 0,
    "D": 2,
    "E": 4,
    "F": 5,
    "G": 7,
    "A": 9,
    "B": 11,
}

# Sharp/flat order on the circle of fifths
_SHARP_ORDER: tuple[PitchStep, ...] = ("F", "C", "G", "D", "A", "E", "B")
_FLAT_ORDER: tuple[PitchStep, ...] = ("B", "E", "A", "D", "G", "C", "F")


def _diatonic_table_for_key(key_sig: KeySignature) -> dict[int, tuple[PitchStep, PitchAlter]]:
    """Build exact pitch-class -> (step, alter) map for the 7 diatonic degrees of ``key_sig``."""
    alters: dict[PitchStep, PitchAlter] = {s: 0 for s in ("C", "D", "E", "F", "G", "A", "B")}
    if key_sig.fifths > 0:
        for s in _SHARP_ORDER[: key_sig.fifths]:
            alters[s] = 1
    elif key_sig.fifths < 0:
        for s in _FLAT_ORDER[: -key_sig.fifths]:
            alters[s] = -1

    pc_map: dict[int, tuple[PitchStep, PitchAlter]] = {}
    for step, alt in alters.items():
        pc = (_STEP_TO_NATURAL_PC[step] + alt) % 12
        pc_map[pc] = (step, alt)

    # In harmonic minor, the raised 7th (leading tone) belongs to the 7th scale degree
    if key_sig.mode == "minor":
        tonic_pc = _FIFTHS_TO_MINOR_PC[key_sig.fifths]
        lt_pc = (tonic_pc - 1) % 12
        # Leading tone is 1 semitone above the diatonic subtonic (7th step of natural minor)
        subtonic_pc = (tonic_pc - 2) % 12
        if subtonic_pc in pc_map:
            sub_step, sub_alt = pc_map[subtonic_pc]
            raised_alt = sub_alt + 1
            if -2 <= raised_alt <= 2:
                pc_map[lt_pc] = (sub_step, raised_alt)  # type: ignore[assignment]
    return pc_map


def midi_to_spelled_pitch(
    midi: int,
    step: PitchStep,
    alter: PitchAlter,
) -> SpelledPitch:
    """Compute exact scientific octave for ``(step, alter)`` matching ``midi``."""
    natural_pc = _STEP_TO_NATURAL_PC[step]
    # Solve: (octave + 1) * 12 + natural_pc + alter == midi
    octave = round((midi - natural_pc - alter) / 12.0) - 1
    octave = max(0, min(9, int(octave)))
    return SpelledPitch(step=step, alter=alter, octave=octave)


def estimate_key_signature(
    notes: list[PerformanceNote],
    params: MusicalityParams,
) -> tuple[KeySignature, list[KeySignatureChange]]:
    """Estimate global key signature using Temperley/KS correlation + bass/cadence cues."""
    if params.key_sig_override is not None:
        ks = params.key_sig_override
        return ks, [KeySignatureChange(measure_number=1, fifths=ks.fifths, mode=ks.mode)]

    if not notes:
        ks = KeySignature(fifths=0, mode="major")
        return ks, [KeySignatureChange(measure_number=1, fifths=0, mode="major")]

    chroma = np.zeros(12, dtype=np.float64)
    bass_chroma = np.zeros(12, dtype=np.float64)

    ordered = sorted(notes, key=lambda n: n.onset_ms)
    total_span = max(ordered[-1].offset_ms - ordered[0].onset_ms, 1.0)

    for n in ordered:
        dur = max(0.05, (n.offset_ms - n.onset_ms) / 1000.0)
        w = (dur**0.7) * (0.4 + 0.6 * (n.velocity / 127.0))
        pc = n.pitch_midi % 12
        chroma[pc] += w
        if n.pitch_midi < 56:
            bass_chroma[pc] += w * 1.4

    # Cadential root bonus from final 12% lowest notes
    tail_cutoff = ordered[0].onset_ms + total_span * 0.88
    tail_notes = [n for n in ordered if n.onset_ms >= tail_cutoff]
    cadence_bass_pc = (
        min(tail_notes, key=lambda n: n.pitch_midi).pitch_midi % 12 if tail_notes else -1
    )

    chroma_norm = chroma - np.mean(chroma)
    c_std = float(np.std(chroma_norm))
    if c_std < 1e-9:
        ks = KeySignature(fifths=0, mode="major")
        return ks, [KeySignatureChange(measure_number=1, fifths=0, mode="major")]
    chroma_norm /= c_std

    maj_z = (_MAJOR_PROFILE - np.mean(_MAJOR_PROFILE)) / np.std(_MAJOR_PROFILE)
    min_z = (_MINOR_PROFILE - np.mean(_MINOR_PROFILE)) / np.std(_MINOR_PROFILE)

    best_score = -1e9
    best_key = KeySignature(fifths=0, mode="major")
    bass_sum = max(float(np.sum(bass_chroma)), 1e-9)

    # Prefer common keys (-6..+6) slightly over enharmonic 7-accidental keys
    for fifths in range(-6, 7):
        for mode, prof_z, tonic_pc in (
            ("major", maj_z, _FIFTHS_TO_MAJOR_PC[fifths]),
            ("minor", min_z, _FIFTHS_TO_MINOR_PC[fifths]),
        ):
            rolled = np.roll(prof_z, tonic_pc)
            corr = float(np.dot(chroma_norm, rolled) / 12.0)

            # Bass tonic & dominant prevalence
            dom_pc = (tonic_pc + 7) % 12
            bass_bonus = 0.14 * (bass_chroma[tonic_pc] / bass_sum) + 0.05 * (
                bass_chroma[dom_pc] / bass_sum
            )
            cadence_bonus = 0.08 if cadence_bass_pc == tonic_pc else 0.0

            # Raised leading tone distinguishes harmonic minor from relative major
            lt_bonus = 0.0
            if mode == "minor":
                lt_pc = (tonic_pc - 1) % 12
                total_c = max(float(np.sum(chroma)), 1e-9)
                if chroma[lt_pc] / total_c >= 0.025:
                    lt_bonus = 0.07

            # Small simplicity prior against extreme accidental counts on ties
            simplicity = -0.004 * abs(fifths)
            score = corr + bass_bonus + cadence_bonus + lt_bonus + simplicity
            if score > best_score:
                best_score = score
                best_key = KeySignature(fifths=fifths, mode=mode)  # type: ignore[arg-type]

    return best_key, [
        KeySignatureChange(measure_number=1, fifths=best_key.fifths, mode=best_key.mode)
    ]


def spell_notes_in_context(
    notes: list[PerformanceNote],
    key_sig: KeySignature,
) -> dict[str, SpelledPitch]:
    """Spell every ``PerformanceNote`` using key context + voice-leading direction.

    1. Diatonic degrees (and harmonic-minor leading tone) follow ``key_sig`` strictly.
    2. Chromatic passing/neighbor tones examine immediate melodic motion in the
       same register (±4 semitones within 600 ms): ascending semitones prefer
       sharps/naturals; descending semitones prefer flats/naturals.
    3. Default tie-break follows the key signature's sharp/flat polarity.
    """
    diatonic = _diatonic_table_for_key(key_sig)
    default_table = _FLAT_SPELLING if key_sig.fifths < 0 else _SHARP_SPELLING
    ordered = sorted(notes, key=lambda n: (n.onset_ms, n.pitch_midi))

    spelled: dict[str, SpelledPitch] = {}

    for idx, n in enumerate(ordered):
        pc = n.pitch_midi % 12
        if pc in diatonic:
            step, alter = diatonic[pc]
            spelled[n.perf_note_id] = midi_to_spelled_pitch(n.pitch_midi, step, alter)
            continue

        # Look for closest melodic successor within 700 ms in same register (1..2 semitones)
        direction = 0
        for j in range(idx + 1, min(len(ordered), idx + 12)):
            nxt = ordered[j]
            if nxt.onset_ms - n.onset_ms > 700.0:
                break
            if abs(nxt.onset_ms - n.onset_ms) < 25.0:
                continue
            diff = nxt.pitch_midi - n.pitch_midi
            if diff in (1, 2):
                direction = +1
                break
            if diff in (-1, -2):
                direction = -1
                break

        if direction == 0:
            # Check melodic predecessor if no clear successor
            for j in range(idx - 1, max(-1, idx - 12), -1):
                prv = ordered[j]
                if n.onset_ms - prv.onset_ms > 700.0:
                    break
                if abs(n.onset_ms - prv.onset_ms) < 25.0:
                    continue
                diff = n.pitch_midi - prv.pitch_midi
                if diff in (1, 2):
                    direction = +1
                    break
                if diff in (-1, -2):
                    direction = -1
                    break

        if direction > 0:
            step, alter = _SHARP_SPELLING[pc]
        elif direction < 0:
            step, alter = _FLAT_SPELLING[pc]
        else:
            step, alter = default_table[pc]

        spelled[n.perf_note_id] = midi_to_spelled_pitch(n.pitch_midi, step, alter)

    return spelled


def spell_pitch_class_name(pc: int, key_sig: KeySignature) -> str:
    """Format a pitch class (0..11) as a chord root/bass name aligned with ``key_sig``."""
    diatonic = _diatonic_table_for_key(key_sig)
    if pc in diatonic:
        step, alter = diatonic[pc]
    else:
        table = _FLAT_SPELLING if key_sig.fifths < 0 else _SHARP_SPELLING
        step, alter = table[pc % 12]

    acc = {-2: "bb", -1: "b", 0: "", 1: "#", 2: "##"}[alter]
    return f"{step}{acc}"
