"""Canonical Rubato Pydantic v2 schema models (Layers 0-3, History, Copilot, API).

Single source of truth for JSON Schema export (`shared/schema/json/`) and aligned 1:1
with TypeScript definitions in `shared/schema/ts/index.ts`.

All models accept both snake_case (Pythonic) and camelCase (JSON/TS wire format) on input
and serialize to canonical camelCase by default (`serialize_by_alias=True`).
"""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field
from pydantic.alias_generators import to_camel

SCHEMA_VERSION: Literal["1.0.0"] = "1.0.0"
PPQ: Literal[960] = 960

PitchStep = Literal["A", "B", "C", "D", "E", "F", "G"]
PitchAlter = Literal[-2, -1, 0, 1, 2]
Hand = Literal["RH", "LH"]
StaffNumber = Literal[1, 2]
VoiceNumber = Literal[1, 2, 3, 4]
NotatedDuration = Literal["whole", "half", "quarter", "eighth", "16th", "32nd", "64th"]
DynamicMarking = Literal[
    "ppp", "pp", "p", "mp", "mf", "f", "ff", "fff", "sfz", "fp", "rfz"
]
ArticulationType = Literal[
    "staccato",
    "tenuto",
    "accent",
    "marcato",
    "fermata",
    "arpeggiate",
    "staccatissimo",
    "trill",
    "mordent",
    "turn",
]
ClefType = Literal["treble", "bass", "treble_8va", "treble_8vb", "bass_8vb", "alto"]
MusicalityNoteFlag = Literal["low_confidence", "hand_split_ambiguous", "rubato_stretched"]
ProjectCommandType = Literal[
    "modify_note_pitch",
    "modify_note_timing",
    "insert_note",
    "delete_note",
    "move_note_staff",
    "toggle_pin_measure",
    "toggle_pin_note",
    "update_spanner",
    "add_spanner",
    "delete_spanner",
    "update_metadata",
    "update_page_setup",
    "update_musicality_params",
    "move_beat_anchor",
    "set_measure_key_signature",
    "set_measure_time_signature",
    "apply_copilot_patch",
    "snapshot",
]


class RubatoModel(BaseModel):
    """Base model with camelCase wire serialization and snake_case/camelCase input."""

    model_config = ConfigDict(
        alias_generator=to_camel,
        populate_by_name=True,
        serialize_by_alias=True,
        extra="forbid",
    )


# ---------------------------------------------------------------------------
# Shared Musical Primitives
# ---------------------------------------------------------------------------


class SpelledPitch(RubatoModel):
    step: PitchStep
    alter: PitchAlter = 0
    octave: int = Field(ge=0, le=9)


class TimeRangeMs(RubatoModel):
    start_ms: float = Field(ge=0.0)
    end_ms: float = Field(ge=0.0)
    reason: str | None = None
    mean_confidence: float | None = Field(default=None, ge=0.0, le=1.0)


class KeySignature(RubatoModel):
    fifths: int = Field(ge=-7, le=7)
    mode: Literal["major", "minor"] = "major"


class TimeSignature(RubatoModel):
    numerator: int = Field(ge=1, le=32)
    denominator: Literal[1, 2, 4, 8, 16, 32] = 4


class MeasureBeatPos(RubatoModel):
    measure_number: int = Field(ge=0)
    beat: float = Field(ge=1.0)


class TupletRatio(RubatoModel):
    actual: int = Field(ge=2, le=16)
    normal: int = Field(ge=2, le=16)


# ---------------------------------------------------------------------------
# Manifest (manifest.json)
# ---------------------------------------------------------------------------


class ProjectManifest(RubatoModel):
    schema_version: Literal["1.0.0"] = SCHEMA_VERSION
    project_id: str = Field(min_length=1)
    name: str = Field(min_length=1)
    created_at_iso: str
    updated_at_iso: str
    active_take_id: str | None = None
    active_run_id: str | None = None
    app_version: str = "0.1.0"
    checksums: dict[str, str] = Field(default_factory=dict)


# ---------------------------------------------------------------------------
# Layer 0 — Raw Audio Recordings & Session Metadata (audio/audio_meta.json)
# ---------------------------------------------------------------------------


class TuningAnalysis(RubatoModel):
    detected_a4_hz: float = Field(default=440.0, gt=380.0, lt=500.0)
    cents_offset_from_440: float = 0.0
    confidence: float = Field(default=1.0, ge=0.0, le=1.0)
    user_override_a4_hz: float | None = Field(default=None, gt=380.0, lt=500.0)


class AcousticProfile(RubatoModel):
    noise_floor_dbfs: float = -70.0
    estimated_rt60_sec: float | None = Field(default=None, ge=0.0)
    clipping_sample_count: int = Field(default=0, ge=0)


class AudioTake(RubatoModel):
    take_id: str = Field(min_length=1)
    label: str | None = None
    file_path: str
    recorded_at_iso: str
    duration_ms: float = Field(ge=0.0)
    sample_rate_hz: int = Field(default=48000, gt=0)
    bit_depth: Literal[16, 24, 32] = 24
    channels: Literal[1, 2] = 1
    device_name: str = "Unknown"
    round_trip_latency_ms: float = Field(default=0.0, ge=0.0)
    tuning_analysis: TuningAnalysis = Field(default_factory=TuningAnalysis)
    acoustic_profile: AcousticProfile = Field(default_factory=AcousticProfile)
    paired_midi_take_path: str | None = None
    peaks_path: str | None = None


class CompRegion(RubatoModel):
    region_id: str = Field(min_length=1)
    take_id: str = Field(min_length=1)
    source_start_ms: float = Field(ge=0.0)
    source_end_ms: float = Field(ge=0.0)
    timeline_start_ms: float = Field(ge=0.0)
    crossfade_ms: float = Field(default=15.0, ge=0.0)


class AudioMetadata(RubatoModel):
    schema_version: Literal["1.0.0"] = SCHEMA_VERSION
    takes: list[AudioTake] = Field(default_factory=list)
    comp_regions: list[CompRegion] = Field(default_factory=list)
    active_take_id: str | None = None


# ---------------------------------------------------------------------------
# Layer 1 — Raw ML Performance Transcription (transcriptions/run_*.json)
# ---------------------------------------------------------------------------


class PerformanceNote(RubatoModel):
    perf_note_id: str = Field(min_length=1)
    onset_ms: float = Field(ge=0.0)
    offset_ms: float = Field(ge=0.0)
    effective_offset_ms: float = Field(ge=0.0)
    pitch_midi: int = Field(ge=0, le=127)
    velocity: int = Field(ge=1, le=127)
    onset_confidence: float = Field(ge=0.0, le=1.0)
    frame_confidence: float = Field(ge=0.0, le=1.0)
    pitch_deviation_cents: float | None = None
    source: Literal["ml_amt", "hardware_midi", "user_piano_roll"] = "ml_amt"


class PedalControlEvent(RubatoModel):
    event_id: str = Field(min_length=1)
    pedal_type: Literal["sustain", "soft", "sostenuto"] = "sustain"
    time_ms: float = Field(ge=0.0)
    value: int = Field(ge=0, le=127)
    confidence: float = Field(default=1.0, ge=0.0, le=1.0)


class RawBeatDetection(RubatoModel):
    time_ms: float = Field(ge=0.0)
    beat_probability: float = Field(ge=0.0, le=1.0)
    downbeat_probability: float = Field(ge=0.0, le=1.0)
    estimated_local_bpm: float = Field(gt=0.0)


class PerformanceTranscription(RubatoModel):
    schema_version: Literal["1.0.0"] = SCHEMA_VERSION
    run_id: str = Field(min_length=1)
    provider_id: str = Field(min_length=1)
    provider_version: str = "1.0.0"
    created_at_iso: str
    audio_timeline_hash: str
    a4_hz_used: float = Field(default=440.0, gt=380.0, lt=500.0)
    notes: list[PerformanceNote] = Field(default_factory=list)
    pedal_events: list[PedalControlEvent] = Field(default_factory=list)
    raw_beats: list[RawBeatDetection] = Field(default_factory=list)
    low_confidence_regions: list[TimeRangeMs] = Field(default_factory=list)


# ---------------------------------------------------------------------------
# Layer 2 — Musicality & Quantization Interpretation (musicality.json)
# ---------------------------------------------------------------------------


class MusicalityParams(RubatoModel):
    confidence_threshold: float = Field(default=0.45, ge=0.0, le=1.0)
    min_grid_division: Literal["auto", 4, 8, 16, 32] = "auto"
    allow_triplets: bool = True
    allow_quintuplets: bool = False
    swing_feel: Literal["auto"] | float = "auto"
    grace_note_max_ms: float = Field(default=75.0, ge=0.0)
    chord_cluster_max_ms: float = Field(default=35.0, ge=0.0)
    arpeggio_max_spread_ms: float = Field(default=160.0, ge=0.0)
    legato_overlap_cleanup_ms: float = Field(default=60.0, ge=0.0)
    rubato_tracking_strength: float = Field(default=0.7, ge=0.0, le=1.0)
    tempo_scale_multiplier: Literal[0.5, 1, 2] = 1
    auto_tempo_text_threshold_pct: float = Field(default=12.0, ge=0.0)
    hand_split_strategy: Literal["auto_smart", "fixed_split", "manual"] = "auto_smart"
    hand_split_center_midi: int = Field(default=60, ge=21, le=108)
    hand_split_bias: float = Field(default=0.0, ge=-1.0, le=1.0)
    cross_staff_beaming: bool = True
    max_voices_per_staff: Literal[1, 2, 3, 4] = 2
    dynamic_density: Literal["off", "minimal", "standard", "detailed"] = "standard"
    dynamics_sensitivity: float = Field(default=0.65, ge=0.0, le=1.0)
    pedal_notation_style: Literal["bracket", "ped_star", "hidden"] = "bracket"
    show_chord_symbols: bool = True
    chord_symbol_style: Literal["standard", "jazz", "roman"] = "standard"
    key_sig_override: KeySignature | None = None
    time_sig_override: TimeSignature | None = None
    pickup_beat_duration: float | None = Field(default=None, gt=0.0)


class BeatAnchor(RubatoModel):
    anchor_id: str = Field(min_length=1)
    musical_beat: float = Field(ge=0.0)
    audio_ms: float = Field(ge=0.0)
    measure_number: int = Field(ge=0)
    beat_in_measure: float = Field(ge=1.0)
    is_downbeat: bool = False
    locked_by_user: bool = False


class TempoMap(RubatoModel):
    anchors: list[BeatAnchor] = Field(default_factory=list)
    nominal_bpm: float = Field(default=92.0, gt=0.0)


class TimeSignatureChange(RubatoModel):
    measure_number: int = Field(ge=0)
    numerator: int = Field(ge=1, le=32)
    denominator: Literal[1, 2, 4, 8, 16, 32] = 4


class KeySignatureChange(RubatoModel):
    measure_number: int = Field(ge=0)
    fifths: int = Field(ge=-7, le=7)
    mode: Literal["major", "minor"] = "major"


class NoteMusicalAssignment(RubatoModel):
    perf_note_id: str = Field(min_length=1)
    staff: StaffNumber
    hand: Hand
    voice: VoiceNumber = 1
    quantized_onset_beat: float = Field(ge=0.0)
    quantized_duration_beats: float = Field(gt=0.0)
    spelled_pitch: SpelledPitch
    is_grace_note: bool = False
    tuplet_ratio: TupletRatio | None = None
    articulations: list[ArticulationType] = Field(default_factory=list)
    flags: list[MusicalityNoteFlag] = Field(default_factory=list)


class DynamicSpan(RubatoModel):
    id: str = Field(min_length=1)
    kind: Literal["point", "crescendo", "decrescendo"]
    marking: DynamicMarking | None = None
    start_measure: int = Field(ge=0)
    start_beat: float = Field(ge=1.0)
    end_measure: int | None = Field(default=None, ge=0)
    end_beat: float | None = Field(default=None, ge=1.0)
    staff: StaffNumber = 1
    placement: Literal["between", "above", "below"] = "between"


class PedalNotationSpan(RubatoModel):
    id: str = Field(min_length=1)
    pedal_type: Literal["sustain", "soft", "sostenuto"] = "sustain"
    start_measure: int = Field(ge=0)
    start_beat: float = Field(ge=1.0)
    end_measure: int = Field(ge=0)
    end_beat: float = Field(ge=1.0)
    retake_positions: list[MeasureBeatPos] = Field(default_factory=list)
    style: Literal["bracket", "ped_star"] = "bracket"


class ChordSymbolEvent(RubatoModel):
    id: str = Field(min_length=1)
    measure_number: int = Field(ge=0)
    beat: float = Field(ge=1.0)
    symbol: str = Field(min_length=1)
    root: str | None = None
    quality: str | None = None
    bass: str | None = None
    confidence: float = Field(default=1.0, ge=0.0, le=1.0)


class PhraseSlurSpan(RubatoModel):
    id: str = Field(min_length=1)
    start_perf_note_id: str | None = None
    end_perf_note_id: str | None = None
    start_measure: int = Field(ge=0)
    start_beat: float = Field(ge=1.0)
    end_measure: int = Field(ge=0)
    end_beat: float = Field(ge=1.0)
    staff: StaffNumber = 1
    voice: VoiceNumber = 1


class TempoExpressionEvent(RubatoModel):
    id: str = Field(min_length=1)
    measure_number: int = Field(ge=0)
    beat: float = Field(ge=1.0)
    text: str = Field(min_length=1)
    bpm: float | None = Field(default=None, gt=0.0)
    kind: Literal["tempo", "character", "ritardando", "accelerando", "a_tempo"] = "tempo"


class MusicalityInterpretation(RubatoModel):
    schema_version: Literal["1.0.0"] = SCHEMA_VERSION
    source_run_id: str = Field(min_length=1)
    params: MusicalityParams = Field(default_factory=MusicalityParams)
    tempo_map: TempoMap = Field(default_factory=TempoMap)
    time_signatures: list[TimeSignatureChange] = Field(default_factory=list)
    key_signatures: list[KeySignatureChange] = Field(default_factory=list)
    note_assignments: dict[str, NoteMusicalAssignment] = Field(default_factory=dict)
    dynamics: list[DynamicSpan] = Field(default_factory=list)
    pedal_spans: list[PedalNotationSpan] = Field(default_factory=list)
    chord_symbols: list[ChordSymbolEvent] = Field(default_factory=list)
    phrase_slurs: list[PhraseSlurSpan] = Field(default_factory=list)
    tempo_texts: list[TempoExpressionEvent] = Field(default_factory=list)


# ---------------------------------------------------------------------------
# Layer 3 — Canonical Score & Engraving DOM (score.json)
# ---------------------------------------------------------------------------


class ScoreMetadata(RubatoModel):
    title: str = "Untitled Piece"
    subtitle: str | None = None
    composer: str | None = None
    arranger: str | None = None
    lyricist: str | None = None
    dedication: str | None = None
    opus: str | None = None
    copyright: str | None = None
    tempo_text: str | None = None
    show_recording_provenance: bool = False
    recorded_date_iso: str | None = None
    tags: list[str] = Field(default_factory=list)


class PageMarginsMm(RubatoModel):
    top: float = Field(default=14.0, ge=0.0)
    bottom: float = Field(default=14.0, ge=0.0)
    left: float = Field(default=14.0, ge=0.0)
    right: float = Field(default=14.0, ge=0.0)
    mirror_gutter_mm: float | None = Field(default=None, ge=0.0)


class PageSetup(RubatoModel):
    paper_size: Literal["letter", "a4", "a5", "concert_9x12", "tablet", "custom"] = "letter"
    orientation: Literal["portrait", "landscape"] = "portrait"
    width_mm: float = Field(default=215.9, gt=0.0)
    height_mm: float = Field(default=279.4, gt=0.0)
    margins_mm: PageMarginsMm = Field(default_factory=PageMarginsMm)
    verovio_unit: float = Field(default=9.0, gt=0.0)
    fit_to_pages: int | None = Field(default=None, ge=1)
    music_font: Literal["Leland", "Bravura", "Petaluma"] = "Leland"
    text_font: Literal["Edwin", "EB Garamond", "Noto Serif", "Inter"] = "Edwin"
    show_measure_numbers: Literal["system", "every_5", "every_measure", "none"] = "system"
    show_header_on_first_page_only: bool = True
    facing_page_preview: bool = False
    footer_template: str = "{copyright} — Page {page} of {pages}"


class ClefChange(RubatoModel):
    staff: StaffNumber
    clef: ClefType
    onset_tick: int = Field(default=0, ge=0)


class ScoreNote(RubatoModel):
    note_id: str = Field(min_length=1)
    source_perf_note_ids: list[str] = Field(default_factory=list)
    pitch: SpelledPitch
    accidental_display: Literal["auto", "force", "cautionary", "hidden"] = "auto"
    onset_tick: int = Field(ge=0)
    duration_ticks: int = Field(gt=0)
    notated_duration: NotatedDuration
    dots: Literal[0, 1, 2] = 0
    tuplet_id: str | None = None
    grace: Literal["acciaccatura", "appoggiatura"] | None = None
    staff: StaffNumber
    voice: VoiceNumber = 1
    chord_group_id: str | None = None
    tie_start: bool = False
    tie_stop: bool = False
    stem_direction: Literal["auto", "up", "down"] = "auto"
    articulations: list[str] = Field(default_factory=list)
    fingering: Literal[1, 2, 3, 4, 5] | None = None
    playback_velocity: int | None = Field(default=None, ge=1, le=127)
    user_pinned: bool = False


class ScoreRest(RubatoModel):
    rest_id: str = Field(min_length=1)
    onset_tick: int = Field(ge=0)
    duration_ticks: int = Field(gt=0)
    notated_duration: NotatedDuration | Literal["measure"]
    dots: Literal[0, 1, 2] = 0
    tuplet_id: str | None = None
    staff: StaffNumber
    voice: VoiceNumber = 1


class ScoreTuplet(RubatoModel):
    tuplet_id: str = Field(min_length=1)
    actual: int = Field(ge=2, le=16)
    normal: int = Field(ge=2, le=16)
    staff: StaffNumber
    voice: VoiceNumber = 1
    bracket_visible: bool = True
    number_visible: bool = True


class ScoreDynamic(RubatoModel):
    id: str = Field(min_length=1)
    marking: DynamicMarking
    onset_tick: int = Field(ge=0)
    staff: StaffNumber = 1
    placement: Literal["between", "above", "below"] = "between"


class ScoreChordSymbol(RubatoModel):
    id: str = Field(min_length=1)
    onset_tick: int = Field(ge=0)
    text: str = Field(min_length=1)
    staff: StaffNumber = 1


class ScoreDirection(RubatoModel):
    id: str = Field(min_length=1)
    onset_tick: int = Field(ge=0)
    text: str = Field(min_length=1)
    kind: Literal["tempo", "expression", "rehearsal"] = "expression"
    bpm: float | None = Field(default=None, gt=0.0)
    staff: StaffNumber = 1
    placement: Literal["above", "below", "between"] = "above"


class ScoreMeasure(RubatoModel):
    measure_id: str = Field(min_length=1)
    measure_number: int = Field(ge=0)
    duration_ticks: int = Field(gt=0)
    time_signature: TimeSignature | None = None
    key_signature: KeySignature | None = None
    clef_changes: list[ClefChange] = Field(default_factory=list)
    notes: list[ScoreNote] = Field(default_factory=list)
    rests: list[ScoreRest] = Field(default_factory=list)
    tuplets: list[ScoreTuplet] = Field(default_factory=list)
    dynamics: list[ScoreDynamic] = Field(default_factory=list)
    chord_symbols: list[ScoreChordSymbol] = Field(default_factory=list)
    directions: list[ScoreDirection] = Field(default_factory=list)
    barline_right: Literal["single", "double", "final", "repeat_end", "dashed"] = "single"
    system_break_before: bool = False
    page_break_before: bool = False
    user_pinned: bool = False


class ScoreSpanner(RubatoModel):
    spanner_id: str = Field(min_length=1)
    kind: Literal["slur", "hairpin", "pedal", "tie", "octave_shift"]
    staff: StaffNumber = 1
    voice: VoiceNumber | None = None
    start_measure: int = Field(ge=0)
    start_tick: int = Field(ge=0)
    end_measure: int = Field(ge=0)
    end_tick: int = Field(ge=0)
    start_note_id: str | None = None
    end_note_id: str | None = None
    hairpin_form: Literal["cres", "dim"] | None = None
    pedal_style: Literal["line", "pedstar", "altpedstar"] | None = None
    octave_dis: Literal[8, 15] | None = None
    octave_dis_place: Literal["above", "below"] | None = None
    curvedir: Literal["above", "below", "auto"] | None = None


class ScoreDocument(RubatoModel):
    schema_version: Literal["1.0.0"] = SCHEMA_VERSION
    ppq: Literal[960] = PPQ
    metadata: ScoreMetadata = Field(default_factory=ScoreMetadata)
    page_setup: PageSetup = Field(default_factory=PageSetup)
    measures: list[ScoreMeasure] = Field(default_factory=list)
    spanners: list[ScoreSpanner] = Field(default_factory=list)


# ---------------------------------------------------------------------------
# History, Pinning, Commands & Optional Copilot Settings
# ---------------------------------------------------------------------------


class PinnedOverrides(RubatoModel):
    schema_version: Literal["1.0.0"] = SCHEMA_VERSION
    pinned_measure_numbers: list[int] = Field(default_factory=list)
    pinned_note_ids: list[str] = Field(default_factory=list)
    locked_beat_anchor_ids: list[str] = Field(default_factory=list)


class ProjectCommand(RubatoModel):
    command_id: str = Field(min_length=1)
    command_type: ProjectCommandType
    timestamp_iso: str
    description: str
    payload: dict[str, Any] = Field(default_factory=dict)
    inverse_payload: dict[str, Any] = Field(default_factory=dict)
    source: Literal["user", "requantize", "copilot", "system"] = "user"


class CopilotSuggestion(RubatoModel):
    suggestion_id: str = Field(min_length=1)
    scope: Literal[
        "expression", "chords", "slurs", "hand_split", "cleanup", "tempo_text", "meter_key"
    ]
    title: str
    rationale: str
    start_measure: int = Field(ge=0)
    end_measure: int = Field(ge=0)
    commands: list[ProjectCommand] = Field(default_factory=list)
    status: Literal["pending", "accepted", "rejected"] = "pending"


class CopilotSettings(RubatoModel):
    """Optional Stage 3 LLM Musicality Copilot settings (strictly disabled by default).

    Supports remote LAN / Tailscale Ollama and OpenAI-compatible GPU hosts
    (e.g. `http://127.0.0.1:11434`, `http://gpu-host.tailnet.ts.net:11434`, or `http://100.x.y.z:8000/v1`),
    as well as Gemini API, Anthropic Claude, and OpenAI.
    """

    enabled: bool = False
    provider: Literal[
        "disabled",
        "ollama",
        "openai_compatible",
        "gemini",
        "anthropic",
        "openai",
    ] = "disabled"
    endpoint_url: str | None = None
    model: str | None = None
    api_key_env_var: str | None = None
    allow_audio_excerpts: bool = False
    timeout_seconds: float = Field(default=120.0, gt=0.0)
    is_remote_tailscale_or_lan: bool = False


class TranscriptionProviderSettings(RubatoModel):
    """Pluggable Stage 1 AMT provider configuration (local CPU/GPU or remote Tailscale/HTTP)."""

    active_provider: Literal["local_transkun_v2", "local_basic_pitch", "remote_http"] = (
        "local_transkun_v2"
    )
    fallback_provider: Literal["local_basic_pitch", "spectral_baseline"] = "local_basic_pitch"
    remote_endpoint_url: str | None = None
    remote_auth_token_env_var: str | None = None
    execution_device: Literal["auto", "cpu", "cuda", "coreml", "directml"] = "auto"


# ---------------------------------------------------------------------------
# Aggregate Project Bundle & API Wire Envelopes
# ---------------------------------------------------------------------------


class ProjectBundle(RubatoModel):
    """Complete hydrated 4-layer Rubato project representation."""

    manifest: ProjectManifest
    audio_meta: AudioMetadata = Field(default_factory=AudioMetadata)
    performance: PerformanceTranscription | None = None
    musicality: MusicalityInterpretation | None = None
    score: ScoreDocument = Field(default_factory=ScoreDocument)
    pinned_overrides: PinnedOverrides = Field(default_factory=PinnedOverrides)


class ProjectSummary(RubatoModel):
    project_id: str
    name: str
    title: str
    composer: str | None = None
    key_signature: KeySignature | None = None
    time_signature: TimeSignature | None = None
    measure_count: int = 0
    duration_ms: float = 0.0
    created_at_iso: str
    updated_at_iso: str
    tags: list[str] = Field(default_factory=list)
    has_audio: bool = False
    has_transcription: bool = False


class ProjectCreateRequest(RubatoModel):
    name: str = Field(min_length=1)
    title: str | None = None
    composer: str | None = None
    key_signature: KeySignature | None = None
    time_signature: TimeSignature | None = None
    tempo_bpm: float = Field(default=92.0, gt=20.0, lt=300.0)


class ProjectUpdateRequest(RubatoModel):
    name: str | None = None
    audio_meta: AudioMetadata | None = None
    performance: PerformanceTranscription | None = None
    musicality: MusicalityInterpretation | None = None
    score: ScoreDocument | None = None
    pinned_overrides: PinnedOverrides | None = None


class HealthResponse(RubatoModel):
    status: Literal["ok"] = "ok"
    app: str = "Rubato"
    tagline: str = "Play freely. Engrave faithfully."
    version: str = "0.1.0"
    schema_version: Literal["1.0.0"] = SCHEMA_VERSION


class SystemInfoResponse(RubatoModel):
    app: str = "Rubato"
    version: str = "0.1.0"
    python_version: str
    platform: str
    cpu_count: int
    data_dir: str
    auth_enabled: bool
    copilot: CopilotSettings = Field(default_factory=CopilotSettings)
    transcription: TranscriptionProviderSettings = Field(
        default_factory=TranscriptionProviderSettings
    )
    mounted_routers: list[str] = Field(default_factory=list)


class WsEventEnvelope(RubatoModel):
    event: str
    project_id: str
    timestamp_iso: str
    data: dict[str, Any] = Field(default_factory=dict)
