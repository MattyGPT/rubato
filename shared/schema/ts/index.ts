/**
 * Rubato — Canonical TypeScript Schema Definitions (v1.0.0)
 *
 * Mirrors `backend/rubato/schema/models.py` and `shared/schema/json/*.schema.json` 1:1.
 * Wire format is strictly camelCase; ScoreDocument uses exact integer ticks (`ppq = 960`).
 */

export const SCHEMA_VERSION = "1.0.0" as const;
export const PPQ = 960 as const;

export type SchemaVersion = typeof SCHEMA_VERSION;

export type PitchStep = "A" | "B" | "C" | "D" | "E" | "F" | "G";
export type PitchAlter = -2 | -1 | 0 | 1 | 2;
export type Hand = "RH" | "LH";
export type StaffNumber = 1 | 2;
export type VoiceNumber = 1 | 2 | 3 | 4;
export type NotatedDuration =
  | "whole"
  | "half"
  | "quarter"
  | "eighth"
  | "16th"
  | "32nd"
  | "64th";
export type DynamicMarking =
  | "ppp"
  | "pp"
  | "p"
  | "mp"
  | "mf"
  | "f"
  | "ff"
  | "fff"
  | "sfz"
  | "fp"
  | "rfz";
export type ArticulationType =
  | "staccato"
  | "tenuto"
  | "accent"
  | "marcato"
  | "fermata"
  | "arpeggiate"
  | "staccatissimo"
  | "trill"
  | "mordent"
  | "turn";
export type ClefType =
  | "treble"
  | "bass"
  | "treble_8va"
  | "treble_8vb"
  | "bass_8vb"
  | "alto";
export type MusicalityNoteFlag =
  | "low_confidence"
  | "hand_split_ambiguous"
  | "rubato_stretched";
export type ProjectCommandType =
  | "modify_note_pitch"
  | "modify_note_timing"
  | "insert_note"
  | "delete_note"
  | "move_note_staff"
  | "toggle_pin_measure"
  | "toggle_pin_note"
  | "update_spanner"
  | "add_spanner"
  | "delete_spanner"
  | "update_metadata"
  | "update_page_setup"
  | "update_musicality_params"
  | "move_beat_anchor"
  | "set_measure_key_signature"
  | "set_measure_time_signature"
  | "apply_copilot_patch"
  | "snapshot";

// ---------------------------------------------------------------------------
// Shared Musical Primitives
// ---------------------------------------------------------------------------

export interface SpelledPitch {
  step: PitchStep;
  alter: PitchAlter;
  octave: number;
}

export interface TimeRangeMs {
  startMs: number;
  endMs: number;
  reason?: string | null;
  meanConfidence?: number | null;
}

export interface KeySignature {
  /** Circle of fifths: -7 (Cb/Abm) .. 0 (C/Am) .. +7 (C#/A#m) */
  fifths: number;
  mode: "major" | "minor";
}

export interface TimeSignature {
  numerator: number;
  denominator: 1 | 2 | 4 | 8 | 16 | 32;
}

export interface MeasureBeatPos {
  measureNumber: number;
  beat: number;
}

export interface TupletRatio {
  actual: number;
  normal: number;
}

// ---------------------------------------------------------------------------
// Manifest (manifest.json)
// ---------------------------------------------------------------------------

export interface ProjectManifest {
  schemaVersion: SchemaVersion;
  projectId: string;
  name: string;
  createdAtIso: string;
  updatedAtIso: string;
  activeTakeId?: string | null;
  activeRunId?: string | null;
  appVersion: string;
  checksums: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Layer 0 — Raw Audio Recordings & Session Metadata (audio/audio_meta.json)
// ---------------------------------------------------------------------------

export interface TuningAnalysis {
  detectedA4Hz: number;
  centsOffsetFrom440: number;
  confidence: number;
  userOverrideA4Hz?: number | null;
}

export interface AcousticProfile {
  noiseFloorDbfs: number;
  estimatedRt60Sec?: number | null;
  clippingSampleCount: number;
}

export interface AudioTake {
  takeId: string;
  label?: string | null;
  filePath: string;
  recordedAtIso: string;
  durationMs: number;
  sampleRateHz: number;
  bitDepth: 16 | 24 | 32;
  channels: 1 | 2;
  deviceName: string;
  roundTripLatencyMs: number;
  tuningAnalysis: TuningAnalysis;
  acousticProfile: AcousticProfile;
  pairedMidiTakePath?: string | null;
  peaksPath?: string | null;
}

export interface CompRegion {
  regionId: string;
  takeId: string;
  sourceStartMs: number;
  sourceEndMs: number;
  timelineStartMs: number;
  crossfadeMs: number;
}

export interface AudioMetadata {
  schemaVersion: SchemaVersion;
  takes: AudioTake[];
  compRegions: CompRegion[];
  activeTakeId?: string | null;
}

// ---------------------------------------------------------------------------
// Layer 1 — Raw ML Performance Transcription (transcriptions/run_*.json)
// ---------------------------------------------------------------------------

export interface PerformanceNote {
  perfNoteId: string;
  onsetMs: number;
  offsetMs: number;
  effectiveOffsetMs: number;
  pitchMidi: number;
  velocity: number;
  onsetConfidence: number;
  frameConfidence: number;
  pitchDeviationCents?: number | null;
  source: "ml_amt" | "hardware_midi" | "user_piano_roll";
}

export interface PedalControlEvent {
  eventId: string;
  pedalType: "sustain" | "soft" | "sostenuto";
  timeMs: number;
  value: number;
  confidence: number;
}

export interface RawBeatDetection {
  timeMs: number;
  beatProbability: number;
  downbeatProbability: number;
  estimatedLocalBpm: number;
}

export interface PerformanceTranscription {
  schemaVersion: SchemaVersion;
  runId: string;
  providerId: string;
  providerVersion: string;
  createdAtIso: string;
  audioTimelineHash: string;
  a4HzUsed: number;
  notes: PerformanceNote[];
  pedalEvents: PedalControlEvent[];
  rawBeats: RawBeatDetection[];
  lowConfidenceRegions: TimeRangeMs[];
}

// ---------------------------------------------------------------------------
// Layer 2 — Musicality & Quantization Interpretation (musicality.json)
// ---------------------------------------------------------------------------

export interface MusicalityParams {
  confidenceThreshold: number;
  minGridDivision: "auto" | 4 | 8 | 16 | 32;
  allowTriplets: boolean;
  allowQuintuplets: boolean;
  swingFeel: "auto" | number;
  graceNoteMaxMs: number;
  chordClusterMaxMs: number;
  arpeggioMaxSpreadMs: number;
  legatoOverlapCleanupMs: number;
  rubatoTrackingStrength: number;
  tempoScaleMultiplier: 0.5 | 1 | 2;
  autoTempoTextThresholdPct: number;
  handSplitStrategy: "auto_smart" | "fixed_split" | "manual";
  handSplitCenterMidi: number;
  handSplitBias: number;
  crossStaffBeaming: boolean;
  maxVoicesPerStaff: 1 | 2 | 3 | 4;
  dynamicDensity: "off" | "minimal" | "standard" | "detailed";
  dynamicsSensitivity: number;
  pedalNotationStyle: "bracket" | "ped_star" | "hidden";
  showChordSymbols: boolean;
  chordSymbolStyle: "standard" | "jazz" | "roman";
  keySigOverride?: KeySignature | null;
  timeSigOverride?: TimeSignature | null;
  pickupBeatDuration?: number | null;
}

export interface BeatAnchor {
  anchorId: string;
  musicalBeat: number;
  audioMs: number;
  measureNumber: number;
  beatInMeasure: number;
  isDownbeat: boolean;
  lockedByUser: boolean;
}

export interface TempoMap {
  anchors: BeatAnchor[];
  nominalBpm: number;
}

export interface TimeSignatureChange {
  measureNumber: number;
  numerator: number;
  denominator: 1 | 2 | 4 | 8 | 16 | 32;
}

export interface KeySignatureChange {
  measureNumber: number;
  fifths: number;
  mode: "major" | "minor";
}

export interface NoteMusicalAssignment {
  perfNoteId: string;
  staff: StaffNumber;
  hand: Hand;
  voice: VoiceNumber;
  quantizedOnsetBeat: number;
  quantizedDurationBeats: number;
  spelledPitch: SpelledPitch;
  isGraceNote: boolean;
  tupletRatio?: TupletRatio | null;
  articulations: ArticulationType[];
  flags: MusicalityNoteFlag[];
}

export interface DynamicSpan {
  id: string;
  kind: "point" | "crescendo" | "decrescendo";
  marking?: DynamicMarking | null;
  startMeasure: number;
  startBeat: number;
  endMeasure?: number | null;
  endBeat?: number | null;
  staff: StaffNumber;
  placement: "between" | "above" | "below";
}

export interface PedalNotationSpan {
  id: string;
  pedalType: "sustain" | "soft" | "sostenuto";
  startMeasure: number;
  startBeat: number;
  endMeasure: number;
  endBeat: number;
  retakePositions: MeasureBeatPos[];
  style: "bracket" | "ped_star";
}

export interface ChordSymbolEvent {
  id: string;
  measureNumber: number;
  beat: number;
  symbol: string;
  root?: string | null;
  quality?: string | null;
  bass?: string | null;
  confidence: number;
}

export interface PhraseSlurSpan {
  id: string;
  startPerfNoteId?: string | null;
  endPerfNoteId?: string | null;
  startMeasure: number;
  startBeat: number;
  endMeasure: number;
  endBeat: number;
  staff: StaffNumber;
  voice: VoiceNumber;
}

export interface TempoExpressionEvent {
  id: string;
  measureNumber: number;
  beat: number;
  text: string;
  bpm?: number | null;
  kind: "tempo" | "character" | "ritardando" | "accelerando" | "a_tempo";
}

export interface MusicalityInterpretation {
  schemaVersion: SchemaVersion;
  sourceRunId: string;
  params: MusicalityParams;
  tempoMap: TempoMap;
  timeSignatures: TimeSignatureChange[];
  keySignatures: KeySignatureChange[];
  noteAssignments: Record<string, NoteMusicalAssignment>;
  dynamics: DynamicSpan[];
  pedalSpans: PedalNotationSpan[];
  chordSymbols: ChordSymbolEvent[];
  phraseSlurs: PhraseSlurSpan[];
  tempoTexts: TempoExpressionEvent[];
}

// ---------------------------------------------------------------------------
// Layer 3 — Canonical Score & Engraving DOM (score.json)
// ---------------------------------------------------------------------------

export interface ScoreMetadata {
  title: string;
  subtitle?: string | null;
  composer?: string | null;
  arranger?: string | null;
  lyricist?: string | null;
  dedication?: string | null;
  opus?: string | null;
  copyright?: string | null;
  tempoText?: string | null;
  showRecordingProvenance: boolean;
  recordedDateIso?: string | null;
  tags: string[];
}

export interface PageMarginsMm {
  top: number;
  bottom: number;
  left: number;
  right: number;
  mirrorGutterMm?: number | null;
}

export type PaperSizePreset =
  | "letter"
  | "a4"
  | "a5"
  | "concert_9x12"
  | "tablet"
  | "custom";

export type SmuflFontName = "Leland" | "Bravura" | "Petaluma";
export type ScoreTextFontName = "Edwin" | "EB Garamond" | "Noto Serif" | "Inter";

export interface PageSetup {
  paperSize: PaperSizePreset;
  orientation: "portrait" | "landscape";
  widthMm: number;
  heightMm: number;
  marginsMm: PageMarginsMm;
  /** Physical rastral size (mm = 8 * unit / 10): 7.75 Compact, 9.0 Standard, 10.5 Large */
  verovioUnit: number;
  fitToPages?: number | null;
  musicFont: SmuflFontName;
  textFont: ScoreTextFontName;
  showMeasureNumbers: "system" | "every_5" | "every_measure" | "none";
  showHeaderOnFirstPageOnly: boolean;
  facingPagePreview: boolean;
  footerTemplate: string;
}

export interface ClefChange {
  staff: StaffNumber;
  clef: ClefType;
  onsetTick: number;
}

export interface ScoreNote {
  /** Becomes xml:id in MEI 5.1 & SVG DOM */
  noteId: string;
  /** Bi-directional link -> Layer 1 PerformanceNote(s) */
  sourcePerfNoteIds: string[];
  pitch: SpelledPitch;
  accidentalDisplay: "auto" | "force" | "cautionary" | "hidden";
  onsetTick: number;
  durationTicks: number;
  notatedDuration: NotatedDuration;
  dots: 0 | 1 | 2;
  tupletId?: string | null;
  grace?: "acciaccatura" | "appoggiatura" | null;
  staff: StaffNumber;
  voice: VoiceNumber;
  chordGroupId?: string | null;
  tieStart: boolean;
  tieStop: boolean;
  stemDirection: "auto" | "up" | "down";
  articulations: string[];
  fingering?: 1 | 2 | 3 | 4 | 5 | null;
  playbackVelocity?: number | null;
  userPinned: boolean;
}

export interface ScoreRest {
  restId: string;
  onsetTick: number;
  durationTicks: number;
  notatedDuration: NotatedDuration | "measure";
  dots: 0 | 1 | 2;
  tupletId?: string | null;
  staff: StaffNumber;
  voice: VoiceNumber;
}

export interface ScoreTuplet {
  tupletId: string;
  actual: number;
  normal: number;
  staff: StaffNumber;
  voice: VoiceNumber;
  bracketVisible: boolean;
  numberVisible: boolean;
}

export interface ScoreDynamic {
  id: string;
  marking: DynamicMarking;
  onsetTick: number;
  staff: StaffNumber;
  placement: "between" | "above" | "below";
}

export interface ScoreChordSymbol {
  id: string;
  onsetTick: number;
  text: string;
  staff: StaffNumber;
}

export interface ScoreDirection {
  id: string;
  onsetTick: number;
  text: string;
  kind: "tempo" | "expression" | "rehearsal";
  bpm?: number | null;
  staff: StaffNumber;
  placement: "above" | "below" | "between";
}

export interface ScoreMeasure {
  measureId: string;
  measureNumber: number;
  durationTicks: number;
  timeSignature?: TimeSignature | null;
  keySignature?: KeySignature | null;
  clefChanges: ClefChange[];
  notes: ScoreNote[];
  rests: ScoreRest[];
  tuplets: ScoreTuplet[];
  dynamics: ScoreDynamic[];
  chordSymbols: ScoreChordSymbol[];
  directions: ScoreDirection[];
  barlineRight: "single" | "double" | "final" | "repeat_end" | "dashed";
  systemBreakBefore: boolean;
  pageBreakBefore: boolean;
  userPinned: boolean;
}

export interface ScoreSpanner {
  spannerId: string;
  kind: "slur" | "hairpin" | "pedal" | "tie" | "octave_shift";
  staff: StaffNumber;
  voice?: VoiceNumber | null;
  startMeasure: number;
  startTick: number;
  endMeasure: number;
  endTick: number;
  startNoteId?: string | null;
  endNoteId?: string | null;
  hairpinForm?: "cres" | "dim" | null;
  pedalStyle?: "line" | "pedstar" | "altpedstar" | null;
  octaveDis?: 8 | 15 | null;
  octaveDisPlace?: "above" | "below" | null;
  curvedir?: "above" | "below" | "auto" | null;
}

export interface ScoreDocument {
  schemaVersion: SchemaVersion;
  ppq: typeof PPQ;
  metadata: ScoreMetadata;
  pageSetup: PageSetup;
  measures: ScoreMeasure[];
  spanners: ScoreSpanner[];
}

// ---------------------------------------------------------------------------
// History, Pinning, Commands & Optional Copilot / Provider Settings
// ---------------------------------------------------------------------------

export interface PinnedOverrides {
  schemaVersion: SchemaVersion;
  pinnedMeasureNumbers: number[];
  pinnedNoteIds: string[];
  lockedBeatAnchorIds: string[];
}

export interface ProjectCommand {
  commandId: string;
  commandType: ProjectCommandType;
  timestampIso: string;
  description: string;
  payload: Record<string, unknown>;
  inversePayload: Record<string, unknown>;
  source: "user" | "requantize" | "copilot" | "system";
}

export interface CopilotSuggestion {
  suggestionId: string;
  scope:
    | "expression"
    | "chords"
    | "slurs"
    | "hand_split"
    | "cleanup"
    | "tempo_text"
    | "meter_key";
  title: string;
  rationale: string;
  startMeasure: number;
  endMeasure: number;
  commands: ProjectCommand[];
  status: "pending" | "accepted" | "rejected";
}

export type CopilotProviderId =
  | "disabled"
  | "ollama"
  | "openai_compatible"
  | "gemini"
  | "anthropic"
  | "openai";

export interface CopilotSettings {
  /** Strictly disabled by default for 100% local-first privacy. */
  enabled: boolean;
  provider: CopilotProviderId;
  /** Local or remote LAN/Tailscale Ollama / OpenAI-compatible URL (e.g. http://127.0.0.1:11434 or http://gpu-host.tailnet.ts.net:11434) */
  endpointUrl?: string | null;
  model?: string | null;
  apiKeyEnvVar?: string | null;
  allowAudioExcerpts: boolean;
  timeoutSeconds: number;
  isRemoteTailscaleOrLan: boolean;
}

export interface TranscriptionProviderSettings {
  activeProvider: "local_transkun_v2" | "local_basic_pitch" | "remote_http";
  fallbackProvider: "local_basic_pitch" | "spectral_baseline";
  /** Optional future remote GPU offload URL (e.g. Tailscale host) */
  remoteEndpointUrl?: string | null;
  remoteAuthTokenEnvVar?: string | null;
  executionDevice: "auto" | "cpu" | "cuda" | "coreml" | "directml";
}

// ---------------------------------------------------------------------------
// Aggregate Project Bundle & API Wire Envelopes
// ---------------------------------------------------------------------------

export interface ProjectBundle {
  manifest: ProjectManifest;
  audioMeta: AudioMetadata;
  performance?: PerformanceTranscription | null;
  musicality?: MusicalityInterpretation | null;
  score: ScoreDocument;
  pinnedOverrides: PinnedOverrides;
}

export interface ProjectSummary {
  projectId: string;
  name: string;
  title: string;
  composer?: string | null;
  keySignature?: KeySignature | null;
  timeSignature?: TimeSignature | null;
  measureCount: number;
  durationMs: number;
  createdAtIso: string;
  updatedAtIso: string;
  tags: string[];
  hasAudio: boolean;
  hasTranscription: boolean;
}

export interface ProjectCreateRequest {
  name: string;
  title?: string | null;
  composer?: string | null;
  keySignature?: KeySignature | null;
  timeSignature?: TimeSignature | null;
  tempoBpm?: number;
}

export interface ProjectUpdateRequest {
  name?: string | null;
  audioMeta?: AudioMetadata | null;
  performance?: PerformanceTranscription | null;
  musicality?: MusicalityInterpretation | null;
  score?: ScoreDocument | null;
  pinnedOverrides?: PinnedOverrides | null;
}

export interface HealthResponse {
  status: "ok";
  app: string;
  tagline: string;
  version: string;
  schemaVersion: SchemaVersion;
}

export interface SystemInfoResponse {
  app: string;
  version: string;
  pythonVersion: string;
  platform: string;
  cpuCount: number;
  dataDir: string;
  authEnabled: boolean;
  copilot: CopilotSettings;
  transcription: TranscriptionProviderSettings;
  mountedRouters: string[];
}

export interface WsEventEnvelope {
  event: string;
  projectId: string;
  timestampIso: string;
  data: Record<string, unknown>;
}
