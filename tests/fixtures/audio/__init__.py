"""Synthetic piano audio test fixture generator and small deterministic clips."""

from .synth import (
    SynthNote,
    apply_room_reverb,
    c_major_progression_notes,
    generate_room_impulse_response,
    make_bass_to_treble_notes,
    render_piano_audio,
)

__all__ = [
    "SynthNote",
    "apply_room_reverb",
    "c_major_progression_notes",
    "generate_room_impulse_response",
    "make_bass_to_treble_notes",
    "render_piano_audio",
]
