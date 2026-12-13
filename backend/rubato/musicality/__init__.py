"""Rubato Stage 2 Offline Musicality & Non-Destructive Quantization Engine."""

from .beats import (
    BeatAnalysisResult,
    analyze_beats_and_meter,
    audio_ms_to_beat,
    beat_to_audio_ms,
    beat_to_measure_and_beat,
)
from .expression import (
    extract_articulations,
    extract_chord_symbols,
    extract_dynamics_and_hairpins,
    extract_pedal_spans,
)
from .hands_voices import HandVoiceAssignment, assign_hands_and_voices
from .pipeline import analyze_and_quantize
from .quantizer import QuantizedNoteDraft, quantize_performance_notes
from .spelling import (
    estimate_key_signature,
    midi_to_spelled_pitch,
    spell_notes_in_context,
    spell_pitch_class_name,
)

__all__ = [
    "BeatAnalysisResult",
    "HandVoiceAssignment",
    "QuantizedNoteDraft",
    "analyze_and_quantize",
    "analyze_beats_and_meter",
    "assign_hands_and_voices",
    "audio_ms_to_beat",
    "beat_to_audio_ms",
    "beat_to_measure_and_beat",
    "estimate_key_signature",
    "extract_articulations",
    "extract_chord_symbols",
    "extract_dynamics_and_hairpins",
    "extract_pedal_spans",
    "midi_to_spelled_pitch",
    "quantize_performance_notes",
    "spell_notes_in_context",
    "spell_pitch_class_name",
]
