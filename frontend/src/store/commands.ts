import type {
  ArticulationType,
  BeatAnchor,
  DynamicMarking,
  KeySignature,
  MusicalityParams,
  NotatedDuration,
  PitchAlter,
  PitchStep,
  ProjectBundle,
  ScoreMetadata,
  ScoreNote,
  ScoreSpanner,
  SpelledPitch,
  StaffNumber,
  TimeSignature,
  VoiceNumber,
} from '@rubato/schema';
import { formatKeySignature, spelledPitchToMidi } from './linkageIndex';
import {
  adjustMeasureNotesAndRestsForDuration,
  clampBpm,
  computeMeasureDurationTicks,
  getActiveKeySignatureAtMeasure,
  getActiveTimeSignatureAtMeasure,
  respellPitchForKeySignature,
} from './musicalityPresets';

export type StudioCommandType =
  | 'change_note_pitch'
  | 'move_note_staff'
  | 'flip_enharmonic'
  | 'toggle_tie'
  | 'delete_note'
  | 'insert_note'
  | 'change_duration'
  | 'update_metadata'
  | 'toggle_pin_measure'
  | 'toggle_measure_break'
  | 'edit_beat_anchor'
  | 'update_musicality_params'
  | 'set_measure_key_signature'
  | 'set_measure_time_signature'
  | 'set_measure_pedal'
  | 'set_note_dynamic'
  | 'toggle_note_articulation'
  | 'toggle_note_slur'
  | 'insert_measure'
  | 'delete_measure'
  | 'set_tempo'
  | 'apply_copilot_patch';

export interface StudioCommand {
  id: string;
  type: StudioCommandType;
  description: string;
  timestampIso: string;
  apply: (bundle: ProjectBundle) => void;
  invert: (bundle: ProjectBundle) => void;
}

const DURATION_TICKS_MAP: Record<NotatedDuration, number> = {
  whole: 3840,
  half: 1920,
  quarter: 960,
  eighth: 480,
  '16th': 240,
  '32nd': 120,
  '64th': 60,
};

export function computeDurationTicks(dur: NotatedDuration, dots: 0 | 1 | 2): number {
  const base = DURATION_TICKS_MAP[dur];
  if (dots === 1) return Math.round(base * 1.5);
  if (dots === 2) return Math.round(base * 1.75);
  return base;
}

const MIDI_SHARP_SPELLING: Array<{ step: PitchStep; alter: PitchAlter }> = [
  { step: 'C', alter: 0 },
  { step: 'C', alter: 1 },
  { step: 'D', alter: 0 },
  { step: 'D', alter: 1 },
  { step: 'E', alter: 0 },
  { step: 'F', alter: 0 },
  { step: 'F', alter: 1 },
  { step: 'G', alter: 0 },
  { step: 'G', alter: 1 },
  { step: 'A', alter: 0 },
  { step: 'A', alter: 1 },
  { step: 'B', alter: 0 },
];

const MIDI_FLAT_SPELLING: Array<{ step: PitchStep; alter: PitchAlter }> = [
  { step: 'C', alter: 0 },
  { step: 'D', alter: -1 },
  { step: 'D', alter: 0 },
  { step: 'E', alter: -1 },
  { step: 'E', alter: 0 },
  { step: 'F', alter: 0 },
  { step: 'G', alter: -1 },
  { step: 'G', alter: 0 },
  { step: 'A', alter: -1 },
  { step: 'A', alter: 0 },
  { step: 'B', alter: -1 },
  { step: 'B', alter: 0 },
];

export function midiToSpelledPitch(midi: number, preferFlats = true): SpelledPitch {
  const clamped = Math.max(21, Math.min(108, Math.round(midi)));
  const octave = Math.floor(clamped / 12) - 1;
  const pc = ((clamped % 12) + 12) % 12;
  const table = preferFlats ? MIDI_FLAT_SPELLING : MIDI_SHARP_SPELLING;
  return { step: table[pc].step, alter: table[pc].alter, octave };
}

export function flipEnharmonicPitch(pitch: SpelledPitch): SpelledPitch {
  const midi = spelledPitchToMidi(pitch);
  const pc = ((midi % 12) + 12) % 12;
  const octave = Math.floor(midi / 12) - 1;

  // Toggle sharp <-> flat for black keys, or B#/C, E#/F, Cb/B, Fb/E
  if (pitch.alter === 1) {
    const flat = MIDI_FLAT_SPELLING[pc];
    return { step: flat.step, alter: flat.alter, octave };
  }
  if (pitch.alter === -1) {
    const sharp = MIDI_SHARP_SPELLING[pc];
    return { step: sharp.step, alter: sharp.alter, octave };
  }
  // Natural pitch: flip E->Fb, F->E#, B->Cb, C->B#
  if (pitch.step === 'E') return { step: 'F', alter: -1, octave: pitch.octave };
  if (pitch.step === 'F') return { step: 'E', alter: 1, octave: pitch.octave };
  if (pitch.step === 'B') return { step: 'C', alter: -1, octave: pitch.octave + 1 };
  if (pitch.step === 'C') return { step: 'B', alter: 1, octave: pitch.octave - 1 };
  return pitch;
}

function makeId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

export function findNoteInBundle(
  bundle: ProjectBundle,
  noteId: string,
): { measureIdx: number; noteIdx: number; note: ScoreNote } | null {
  for (let mIdx = 0; mIdx < bundle.score.measures.length; mIdx++) {
    const notes = bundle.score.measures[mIdx].notes;
    for (let nIdx = 0; nIdx < notes.length; nIdx++) {
      if (notes[nIdx].noteId === noteId) {
        return { measureIdx: mIdx, noteIdx: nIdx, note: notes[nIdx] };
      }
    }
  }
  return null;
}

function syncPinnedOverride(bundle: ProjectBundle, measureNumber: number, pinned: boolean): void {
  const set = new Set(bundle.pinnedOverrides.pinnedMeasureNumbers);
  if (pinned) set.add(measureNumber);
  else set.delete(measureNumber);
  bundle.pinnedOverrides.pinnedMeasureNumbers = [...set].sort((a, b) => a - b);
}

export function createChangeNotePitchCommand(
  bundle: ProjectBundle,
  noteId: string,
  newPitch: SpelledPitch,
  label?: string,
): StudioCommand | null {
  const found = findNoteInBundle(bundle, noteId);
  if (!found) return null;
  const oldPitch = structuredClone(found.note.pitch);
  const oldNotePinned = found.note.userPinned;
  const oldMeasurePinned = bundle.score.measures[found.measureIdx].userPinned;
  const measureNumber = bundle.score.measures[found.measureIdx].measureNumber;

  return {
    id: makeId('cmd'),
    type: 'change_note_pitch',
    description: label ?? `Change ${noteId} pitch to ${newPitch.step}${newPitch.octave}`,
    timestampIso: new Date().toISOString(),
    apply(b) {
      const f = findNoteInBundle(b, noteId);
      if (!f) return;
      f.note.pitch = structuredClone(newPitch);
      f.note.userPinned = true;
      b.score.measures[f.measureIdx].userPinned = true;
      syncPinnedOverride(b, measureNumber, true);
    },
    invert(b) {
      const f = findNoteInBundle(b, noteId);
      if (!f) return;
      f.note.pitch = structuredClone(oldPitch);
      f.note.userPinned = oldNotePinned;
      b.score.measures[f.measureIdx].userPinned = oldMeasurePinned;
      syncPinnedOverride(b, measureNumber, oldMeasurePinned);
    },
  };
}

export function createMoveNoteStaffCommand(
  bundle: ProjectBundle,
  noteId: string,
  targetStaff: StaffNumber,
): StudioCommand | null {
  const found = findNoteInBundle(bundle, noteId);
  if (!found || found.note.staff === targetStaff) return null;
  const oldStaff = found.note.staff;
  const oldPinned = found.note.userPinned;
  const measureNumber = bundle.score.measures[found.measureIdx].measureNumber;
  const oldMeasurePinned = bundle.score.measures[found.measureIdx].userPinned;

  return {
    id: makeId('cmd'),
    type: 'move_note_staff',
    description: `Move ${noteId} to ${targetStaff === 1 ? 'RH (Treble)' : 'LH (Bass)'}`,
    timestampIso: new Date().toISOString(),
    apply(b) {
      const f = findNoteInBundle(b, noteId);
      if (!f) return;
      f.note.staff = targetStaff;
      f.note.userPinned = true;
      b.score.measures[f.measureIdx].userPinned = true;
      syncPinnedOverride(b, measureNumber, true);
    },
    invert(b) {
      const f = findNoteInBundle(b, noteId);
      if (!f) return;
      f.note.staff = oldStaff;
      f.note.userPinned = oldPinned;
      b.score.measures[f.measureIdx].userPinned = oldMeasurePinned;
      syncPinnedOverride(b, measureNumber, oldMeasurePinned);
    },
  };
}

export function createFlipEnharmonicCommand(
  bundle: ProjectBundle,
  noteId: string,
): StudioCommand | null {
  const found = findNoteInBundle(bundle, noteId);
  if (!found) return null;
  const flipped = flipEnharmonicPitch(found.note.pitch);
  if (
    flipped.step === found.note.pitch.step &&
    flipped.alter === found.note.pitch.alter &&
    flipped.octave === found.note.pitch.octave
  ) {
    return null;
  }
  const cmd = createChangeNotePitchCommand(
    bundle,
    noteId,
    flipped,
    `Respell ${noteId} enharmonically`,
  );
  if (cmd) cmd.type = 'flip_enharmonic';
  return cmd;
}

export function createToggleTieCommand(
  bundle: ProjectBundle,
  noteId: string,
): StudioCommand | null {
  const found = findNoteInBundle(bundle, noteId);
  if (!found) return null;
  const oldTieStart = found.note.tieStart;
  const nextTieStart = !oldTieStart;

  return {
    id: makeId('cmd'),
    type: 'toggle_tie',
    description: `${nextTieStart ? 'Add' : 'Remove'} tie on ${noteId}`,
    timestampIso: new Date().toISOString(),
    apply(b) {
      const f = findNoteInBundle(b, noteId);
      if (f) f.note.tieStart = nextTieStart;
    },
    invert(b) {
      const f = findNoteInBundle(b, noteId);
      if (f) f.note.tieStart = oldTieStart;
    },
  };
}

export function createChangeDurationCommand(
  bundle: ProjectBundle,
  noteId: string,
  notatedDuration: NotatedDuration,
  dots: 0 | 1 | 2,
): StudioCommand | null {
  const found = findNoteInBundle(bundle, noteId);
  if (!found) return null;
  const oldDur = found.note.notatedDuration;
  const oldDots = found.note.dots;
  const oldTicks = found.note.durationTicks;
  const newTicks = computeDurationTicks(notatedDuration, dots);

  return {
    id: makeId('cmd'),
    type: 'change_duration',
    description: `Set ${noteId} duration to ${notatedDuration}${dots > 0 ? ` (${dots} dot)` : ''}`,
    timestampIso: new Date().toISOString(),
    apply(b) {
      const f = findNoteInBundle(b, noteId);
      if (!f) return;
      f.note.notatedDuration = notatedDuration;
      f.note.dots = dots;
      f.note.durationTicks = newTicks;
      f.note.userPinned = true;
    },
    invert(b) {
      const f = findNoteInBundle(b, noteId);
      if (!f) return;
      f.note.notatedDuration = oldDur;
      f.note.dots = oldDots;
      f.note.durationTicks = oldTicks;
    },
  };
}

export function createDeleteNoteCommand(
  bundle: ProjectBundle,
  noteId: string,
): StudioCommand | null {
  const found = findNoteInBundle(bundle, noteId);
  if (!found) return null;
  const { measureIdx, noteIdx } = found;
  const deletedNote = structuredClone(found.note);

  return {
    id: makeId('cmd'),
    type: 'delete_note',
    description: `Delete note ${noteId} in bar ${bundle.score.measures[measureIdx].measureNumber}`,
    timestampIso: new Date().toISOString(),
    apply(b) {
      const m = b.score.measures[measureIdx];
      if (!m) return;
      const idx = m.notes.findIndex((n) => n.noteId === noteId);
      if (idx >= 0) m.notes.splice(idx, 1);
    },
    invert(b) {
      const m = b.score.measures[measureIdx];
      if (!m) return;
      m.notes.splice(Math.min(noteIdx, m.notes.length), 0, structuredClone(deletedNote));
    },
  };
}

export function createInsertNoteCommand(
  measureNumber: number,
  newNote: ScoreNote,
): StudioCommand {
  const noteCopy = structuredClone(newNote);
  return {
    id: makeId('cmd'),
    type: 'insert_note',
    description: `Insert ${newNote.pitch.step}${newNote.pitch.octave} in bar ${measureNumber}`,
    timestampIso: new Date().toISOString(),
    apply(b) {
      const m = b.score.measures.find((mm) => mm.measureNumber === measureNumber);
      if (!m) return;
      m.notes.push(structuredClone(noteCopy));
      m.notes.sort((a, bNote) => a.onsetTick - bNote.onsetTick);
      m.userPinned = true;
      syncPinnedOverride(b, measureNumber, true);
    },
    invert(b) {
      const m = b.score.measures.find((mm) => mm.measureNumber === measureNumber);
      if (!m) return;
      const idx = m.notes.findIndex((n) => n.noteId === noteCopy.noteId);
      if (idx >= 0) m.notes.splice(idx, 1);
    },
  };
}

export function createUpdateMetadataCommand(
  bundle: ProjectBundle,
  patch: Partial<ScoreMetadata>,
): StudioCommand {
  const before = structuredClone(bundle.score.metadata);
  const after = { ...before, ...patch };
  const beforeName = bundle.manifest.name;
  const trimmedTitle = typeof patch.title === 'string' ? patch.title.trim() : '';
  const afterName = trimmedTitle ? trimmedTitle : beforeName;
  const changedKeys = Object.keys(patch).join(', ');

  return {
    id: makeId('cmd'),
    type: 'update_metadata',
    description: `Update metadata (${changedKeys})`,
    timestampIso: new Date().toISOString(),
    apply(b) {
      b.score.metadata = structuredClone(after);
      b.manifest.name = afterName;
    },
    invert(b) {
      b.score.metadata = structuredClone(before);
      b.manifest.name = beforeName;
    },
  };
}

export function createTogglePinMeasureCommand(
  bundle: ProjectBundle,
  measureNumber: number,
): StudioCommand | null {
  const measure = bundle.score.measures.find((m) => m.measureNumber === measureNumber);
  if (!measure) return null;
  const oldPinned = measure.userPinned;
  const nextPinned = !oldPinned;

  return {
    id: makeId('cmd'),
    type: 'toggle_pin_measure',
    description: `${nextPinned ? 'Lock / pin' : 'Unlock'} bar ${measureNumber}`,
    timestampIso: new Date().toISOString(),
    apply(b) {
      const m = b.score.measures.find((mm) => mm.measureNumber === measureNumber);
      if (!m) return;
      m.userPinned = nextPinned;
      syncPinnedOverride(b, measureNumber, nextPinned);
    },
    invert(b) {
      const m = b.score.measures.find((mm) => mm.measureNumber === measureNumber);
      if (!m) return;
      m.userPinned = oldPinned;
      syncPinnedOverride(b, measureNumber, oldPinned);
    },
  };
}

export function createToggleMeasureBreakCommand(
  bundle: ProjectBundle,
  measureNumber: number,
  breakKind: 'system' | 'page',
): StudioCommand | null {
  const measure = bundle.score.measures.find((m) => m.measureNumber === measureNumber);
  if (!measure) return null;
  const prevSys = measure.systemBreakBefore;
  const prevPage = measure.pageBreakBefore;

  return {
    id: makeId('cmd'),
    type: 'toggle_measure_break',
    description: `Toggle ${breakKind} break before bar ${measureNumber}`,
    timestampIso: new Date().toISOString(),
    apply(b) {
      const m = b.score.measures.find((mm) => mm.measureNumber === measureNumber);
      if (!m) return;
      if (breakKind === 'page') {
        m.pageBreakBefore = !prevPage;
        if (m.pageBreakBefore) m.systemBreakBefore = false;
      } else {
        m.systemBreakBefore = !prevSys;
        if (m.systemBreakBefore) m.pageBreakBefore = false;
      }
    },
    invert(b) {
      const m = b.score.measures.find((mm) => mm.measureNumber === measureNumber);
      if (!m) return;
      m.systemBreakBefore = prevSys;
      m.pageBreakBefore = prevPage;
    },
  };
}

export function createEditBeatAnchorCommand(
  bundle: ProjectBundle,
  anchorIndex: number,
  newAudioMs: number,
): StudioCommand | null {
  const anchors = bundle.musicality?.tempoMap.anchors;
  if (!anchors || anchorIndex < 0 || anchorIndex >= anchors.length) return null;
  const prevAnchor: BeatAnchor = structuredClone(anchors[anchorIndex]);
  // Maintain strict monotonicity against neighbor anchors
  const minMs = anchorIndex > 0 ? anchors[anchorIndex - 1].audioMs + 40 : 0;
  const maxMs =
    anchorIndex < anchors.length - 1 ? anchors[anchorIndex + 1].audioMs - 40 : newAudioMs + 10000;
  const clampedMs = Math.max(minMs, Math.min(maxMs, Math.round(newAudioMs * 10) / 10));

  return {
    id: makeId('cmd'),
    type: 'edit_beat_anchor',
    description: `Beat-warp bar ${prevAnchor.measureNumber} to ${clampedMs.toFixed(0)} ms`,
    timestampIso: new Date().toISOString(),
    apply(b) {
      const a = b.musicality?.tempoMap.anchors[anchorIndex];
      if (!a) return;
      a.audioMs = clampedMs;
      a.lockedByUser = true;
    },
    invert(b) {
      const a = b.musicality?.tempoMap.anchors[anchorIndex];
      if (!a) return;
      a.audioMs = prevAnchor.audioMs;
      a.lockedByUser = prevAnchor.lockedByUser;
    },
  };
}

export function createUpdateMusicalityParamsCommand(
  bundle: ProjectBundle,
  patch: Partial<MusicalityParams>,
): StudioCommand | null {
  if (!bundle.musicality) return null;
  const before = structuredClone(bundle.musicality.params);
  const after: MusicalityParams = { ...before, ...patch };
  return {
    id: makeId('cmd'),
    type: 'update_musicality_params',
    description: `Update musicality settings`,
    timestampIso: new Date().toISOString(),
    apply(b) {
      if (b.musicality) b.musicality.params = structuredClone(after);
    },
    invert(b) {
      if (b.musicality) b.musicality.params = structuredClone(before);
    },
  };
}

export function applyMeasureKeySignatureInPlace(
  bundle: ProjectBundle,
  measureNumber: number,
  keySignature: KeySignature | null,
): boolean {
  const idx = bundle.score.measures.findIndex((m) => m.measureNumber === measureNumber);
  if (idx < 0) return false;
  if (measureNumber === 1 && keySignature === null) return false;

  bundle.score.measures[idx].keySignature = keySignature ? { ...keySignature } : null;

  // Losslessly re-spell notes from measureNumber forward until the next explicit key change
  const effectiveKey = getActiveKeySignatureAtMeasure(bundle.score.measures, measureNumber);
  for (let i = idx; i < bundle.score.measures.length; i++) {
    if (i > idx && bundle.score.measures[i].keySignature != null) break;
    for (const n of bundle.score.measures[i].notes) {
      n.pitch = respellPitchForKeySignature(n.pitch, effectiveKey.fifths);
    }
  }

  // Keep Layer 2 musicality.keySignatures synchronized
  if (bundle.musicality) {
    bundle.musicality.keySignatures = bundle.score.measures
      .filter((m) => m.keySignature != null)
      .map((m) => ({
        measureNumber: m.measureNumber,
        fifths: m.keySignature!.fifths,
        mode: m.keySignature!.mode,
      }));
  }
  return true;
}

export function applyMeasureTimeSignatureInPlace(
  bundle: ProjectBundle,
  measureNumber: number,
  timeSignature: TimeSignature | null,
): boolean {
  const idx = bundle.score.measures.findIndex((m) => m.measureNumber === measureNumber);
  if (idx < 0) return false;
  if (measureNumber === 1 && timeSignature === null) return false;

  bundle.score.measures[idx].timeSignature = timeSignature ? { ...timeSignature } : null;

  // Update durationTicks and maintain valid notes/rests until next explicit meter change
  const effectiveTs = getActiveTimeSignatureAtMeasure(bundle.score.measures, measureNumber);
  const targetTicks = computeMeasureDurationTicks(effectiveTs, bundle.score.ppq);
  for (let i = idx; i < bundle.score.measures.length; i++) {
    if (i > idx && bundle.score.measures[i].timeSignature != null) break;
    adjustMeasureNotesAndRestsForDuration(bundle.score.measures[i], targetTicks);
  }

  // Keep Layer 2 musicality.timeSignatures synchronized
  if (bundle.musicality) {
    bundle.musicality.timeSignatures = bundle.score.measures
      .filter((m) => m.timeSignature != null)
      .map((m) => ({
        measureNumber: m.measureNumber,
        numerator: m.timeSignature!.numerator,
        denominator: m.timeSignature!.denominator,
      }));
  }
  return true;
}

export function createSetMeasureKeySignatureCommand(
  bundle: ProjectBundle,
  measureNumber: number,
  keySignature: KeySignature | null,
): StudioCommand | null {
  const targetIdx = bundle.score.measures.findIndex((m) => m.measureNumber === measureNumber);
  if (targetIdx < 0) return null;
  if (measureNumber === 1 && keySignature === null) return null;

  const beforeScore = structuredClone(bundle.score);
  const beforeMusicality = structuredClone(bundle.musicality);
  const label = keySignature
    ? `Set key signature at bar ${measureNumber} to ${formatKeySignature(keySignature.fifths, keySignature.mode)}`
    : `Clear key signature change at bar ${measureNumber}`;

  return {
    id: makeId('cmd'),
    type: 'set_measure_key_signature',
    description: label,
    timestampIso: new Date().toISOString(),
    apply(b) {
      applyMeasureKeySignatureInPlace(b, measureNumber, keySignature);
    },
    invert(b) {
      b.score = structuredClone(beforeScore);
      b.musicality = structuredClone(beforeMusicality);
    },
  };
}

export function createSetMeasureTimeSignatureCommand(
  bundle: ProjectBundle,
  measureNumber: number,
  timeSignature: TimeSignature | null,
): StudioCommand | null {
  const targetIdx = bundle.score.measures.findIndex((m) => m.measureNumber === measureNumber);
  if (targetIdx < 0) return null;
  if (measureNumber === 1 && timeSignature === null) return null;

  const beforeScore = structuredClone(bundle.score);
  const beforeMusicality = structuredClone(bundle.musicality);
  const label = timeSignature
    ? `Set time signature at bar ${measureNumber} to ${timeSignature.numerator}/${timeSignature.denominator}`
    : `Clear time signature change at bar ${measureNumber}`;

  return {
    id: makeId('cmd'),
    type: 'set_measure_time_signature',
    description: label,
    timestampIso: new Date().toISOString(),
    apply(b) {
      applyMeasureTimeSignatureInPlace(b, measureNumber, timeSignature);
    },
    invert(b) {
      b.score = structuredClone(beforeScore);
      b.musicality = structuredClone(beforeMusicality);
    },
  };
}

export interface SetTempoCommandOptions {
  scope: 'piece' | 'bar';
  measureNumber?: number;
  bpm: number;
  text?: string;
  tempoScaleMultiplier?: 0.5 | 1 | 2;
}

export function createSetTempoCommand(
  bundle: ProjectBundle,
  options: SetTempoCommandOptions,
): StudioCommand | null {
  const safeBpm = clampBpm(options.bpm);
  const targetBar = Math.max(
    1,
    Math.min(bundle.score.measures.length, Math.round(options.measureNumber ?? 1)),
  );
  if (bundle.score.measures.length === 0) return null;

  const trimmedText = (options.text ?? '').trim();
  const formattedText = trimmedText
    ? trimmedText.includes('♩') || /\b\d{2,3}\b/.test(trimmedText)
      ? trimmedText
      : `${trimmedText} (♩ = ${safeBpm})`
    : `♩ = ${safeBpm}`;

  const beforeScore = structuredClone(bundle.score);
  const beforeMusicality = structuredClone(bundle.musicality);
  const desc =
    options.scope === 'piece'
      ? `Set tempo to ${formattedText}`
      : `Set tempo at bar ${targetBar} to ${formattedText}`;

  return {
    id: makeId('cmd'),
    type: 'set_tempo',
    description: desc,
    timestampIso: new Date().toISOString(),
    apply(b) {
      if (options.scope === 'piece') {
        if (b.musicality) {
          const prevBpm = clampBpm(b.musicality.tempoMap.nominalBpm || 68);
          const ratio = prevBpm / safeBpm;
          b.musicality.tempoMap.nominalBpm = safeBpm;
          // Only rescale BeatAnchor.audioMs on score-only projects without a recorded Layer 0 audio take;
          // for real audio recordings, keep beat anchors locked to actual recording timestamps!
          const hasRecordedAudio = b.audioMeta.takes.some(
            (t) => Boolean(t.filePath) && t.durationMs > 0,
          );
          if (
            !hasRecordedAudio &&
            b.musicality.tempoMap.anchors.length > 1 &&
            Math.abs(ratio - 1) > 1e-4
          ) {
            const t0 = b.musicality.tempoMap.anchors[0].audioMs;
            for (let i = 1; i < b.musicality.tempoMap.anchors.length; i++) {
              const a = b.musicality.tempoMap.anchors[i];
              a.audioMs = Math.round((t0 + (a.audioMs - t0) * ratio) * 10) / 10;
            }
          }
          if (options.tempoScaleMultiplier !== undefined) {
            b.musicality.params.tempoScaleMultiplier = options.tempoScaleMultiplier;
          }
        }
        b.score.metadata.tempoText = formattedText;
        const m1 = b.score.measures[0];
        if (m1) {
          const existingIdx = m1.directions.findIndex((d) => d.kind === 'tempo');
          const nextDir = {
            id: existingIdx >= 0 ? m1.directions[existingIdx].id : 'dir_tempo_01',
            onsetTick: 0,
            text: formattedText,
            kind: 'tempo' as const,
            bpm: safeBpm,
            staff: 1 as const,
            placement: 'above' as const,
          };
          if (existingIdx >= 0) m1.directions[existingIdx] = nextDir;
          else m1.directions.unshift(nextDir);
        }
      } else {
        const m = b.score.measures.find((mm) => mm.measureNumber === targetBar);
        if (!m) return;
        const existingIdx = m.directions.findIndex((d) => d.kind === 'tempo');
        const nextDir = {
          id: existingIdx >= 0 ? m.directions[existingIdx].id : `dir_tempo_bar_${targetBar}`,
          onsetTick: 0,
          text: formattedText,
          kind: 'tempo' as const,
          bpm: safeBpm,
          staff: 1 as const,
          placement: 'above' as const,
        };
        if (existingIdx >= 0) m.directions[existingIdx] = nextDir;
        else m.directions.unshift(nextDir);

        if (b.musicality) {
          b.musicality.tempoTexts = b.musicality.tempoTexts.filter(
            (t) => !(t.measureNumber === targetBar && t.kind === 'tempo'),
          );
          b.musicality.tempoTexts.push({
            id: nextDir.id,
            measureNumber: targetBar,
            beat: 1,
            text: formattedText,
            bpm: safeBpm,
            kind: 'tempo',
          });
          b.musicality.tempoTexts.sort((a, c) => a.measureNumber - c.measureNumber);
        }
      }
    },
    invert(b) {
      b.score = structuredClone(beforeScore);
      b.musicality = structuredClone(beforeMusicality);
    },
  };
}

export type PedalStyleKind = 'pedstar' | 'line' | 'altpedstar';

export function normalizePedalStyle(raw: unknown, fallback: PedalStyleKind = 'pedstar'): PedalStyleKind {
  if (typeof raw !== 'string') return fallback;
  const s = raw.trim().toLowerCase();
  if (s === 'pedstar' || s === 'ped_star' || s === 'ped' || s === 'symbol' || s === 'star') {
    return 'pedstar';
  }
  if (s === 'altpedstar' || s === 'pedline' || s === 'ped_line' || s === 'ped_bracket') {
    return 'altpedstar';
  }
  if (s === 'line' || s === 'bracket' || s === 'brackets') {
    return 'line';
  }
  return fallback;
}

export function createSetMeasurePedalCommand(
  bundle: ProjectBundle,
  measureNumber: number,
  pedalStyle: PedalStyleKind | null,
): StudioCommand | null {
  const m = bundle.score.measures.find((mm) => mm.measureNumber === measureNumber);
  if (!m) return null;

  const beforeScore = structuredClone(bundle.score);
  const beforeMusicality = structuredClone(bundle.musicality);
  const styleLabel =
    pedalStyle === 'pedstar'
      ? 'Ped. *'
      : pedalStyle === 'altpedstar'
        ? 'Ped. Line'
        : pedalStyle === 'line'
          ? 'Bracket'
          : 'Clear';
  const desc =
    pedalStyle === null
      ? `Remove pedal at bar ${measureNumber}`
      : `Set pedal at bar ${measureNumber} to ${styleLabel}`;

  return {
    id: makeId('cmd'),
    type: 'set_measure_pedal',
    description: desc,
    timestampIso: new Date().toISOString(),
    apply(b) {
      const targetM = b.score.measures.find((mm) => mm.measureNumber === measureNumber);
      if (!targetM) return;
      if (pedalStyle === null) {
        b.score.spanners = b.score.spanners.filter(
          (sp) => !(sp.kind === 'pedal' && sp.startMeasure === measureNumber),
        );
        return;
      }
      const existing = b.score.spanners.find(
        (sp) => sp.kind === 'pedal' && sp.startMeasure === measureNumber,
      );
      if (existing) {
        existing.pedalStyle = pedalStyle;
      } else {
        b.score.spanners.push({
          spannerId: makeId('sp_pedal'),
          kind: 'pedal',
          staff: 2,
          voice: null,
          startMeasure: measureNumber,
          startTick: 0,
          endMeasure: measureNumber,
          endTick: Math.max(0, targetM.durationTicks - 480),
          startNoteId: null,
          endNoteId: null,
          pedalStyle,
        });
      }
      if (b.musicality && b.musicality.params.pedalNotationStyle === 'hidden') {
        b.musicality.params.pedalNotationStyle = pedalStyle === 'pedstar' ? 'ped_star' : 'bracket';
      }
    },
    invert(b) {
      b.score = structuredClone(beforeScore);
      b.musicality = structuredClone(beforeMusicality);
    },
  };
}

export function createSetNoteDynamicCommand(
  bundle: ProjectBundle,
  noteId: string,
  marking: DynamicMarking | null,
): StudioCommand | null {
  const found = findNoteInBundle(bundle, noteId);
  if (!found) return null;
  const measureNumber = bundle.score.measures[found.measureIdx].measureNumber;
  const onsetTick = found.note.onsetTick;
  const staff = found.note.staff;
  const beforeScore = structuredClone(bundle.score);

  return {
    id: makeId('cmd'),
    type: 'set_note_dynamic',
    description: marking
      ? `Set dynamic "${marking}" at bar ${measureNumber}`
      : `Clear dynamic at bar ${measureNumber}`,
    timestampIso: new Date().toISOString(),
    apply(b) {
      const m = b.score.measures.find((mm) => mm.measureNumber === measureNumber);
      if (!m) return;
      if (marking === null) {
        m.dynamics = m.dynamics.filter((d) => Math.abs(d.onsetTick - onsetTick) > 10);
        return;
      }
      const existingIdx = m.dynamics.findIndex((d) => Math.abs(d.onsetTick - onsetTick) <= 10);
      if (existingIdx >= 0) {
        m.dynamics[existingIdx] = {
          ...m.dynamics[existingIdx],
          marking,
          placement: 'between',
        };
      } else {
        m.dynamics.push({
          id: makeId('dyn'),
          marking,
          onsetTick,
          staff,
          placement: 'between',
        });
        m.dynamics.sort((a, c) => a.onsetTick - c.onsetTick);
      }
    },
    invert(b) {
      b.score = structuredClone(beforeScore);
    },
  };
}

export function createToggleNoteArticulationCommand(
  bundle: ProjectBundle,
  noteId: string,
  articulation: ArticulationType,
): StudioCommand | null {
  const found = findNoteInBundle(bundle, noteId);
  if (!found) return null;
  const hadArt = found.note.articulations.includes(articulation);
  const beforeScore = structuredClone(bundle.score);

  return {
    id: makeId('cmd'),
    type: 'toggle_note_articulation',
    description: `${hadArt ? 'Remove' : 'Add'} ${articulation} on ${noteId}`,
    timestampIso: new Date().toISOString(),
    apply(b) {
      const f = findNoteInBundle(b, noteId);
      if (!f) return;
      const idx = f.note.articulations.indexOf(articulation);
      if (idx >= 0) {
        f.note.articulations.splice(idx, 1);
      } else {
        f.note.articulations.push(articulation);
      }
    },
    invert(b) {
      b.score = structuredClone(beforeScore);
    },
  };
}

export function createToggleNoteSlurCommand(
  bundle: ProjectBundle,
  noteId: string,
): StudioCommand | null {
  const found = findNoteInBundle(bundle, noteId);
  if (!found) return null;

  const existingIdx = bundle.score.spanners.findIndex(
    (sp) => sp.kind === 'slur' && sp.startNoteId === noteId,
  );
  const beforeScore = structuredClone(bundle.score);

  if (existingIdx >= 0) {
    return {
      id: makeId('cmd'),
      type: 'toggle_note_slur',
      description: `Remove slur starting at ${noteId}`,
      timestampIso: new Date().toISOString(),
      apply(b) {
        b.score.spanners = b.score.spanners.filter(
          (sp) => !(sp.kind === 'slur' && sp.startNoteId === noteId),
        );
      },
      invert(b) {
        b.score = structuredClone(beforeScore);
      },
    };
  }

  // Locate next note in the same staff+voice (fallback: same staff) across this and following measures
  const startMeasureObj = bundle.score.measures[found.measureIdx];
  const startStaff = found.note.staff;
  const startVoice = found.note.voice;
  const startTick = found.note.onsetTick;

  let nextTarget: { measureNumber: number; note: ScoreNote } | null = null;
  for (const strictVoice of [true, false]) {
    if (nextTarget) break;
    for (let mIdx = found.measureIdx; mIdx < bundle.score.measures.length; mIdx++) {
      const m = bundle.score.measures[mIdx];
      const candidates = m.notes
        .filter((n) => {
          if (n.noteId === noteId) return false;
          if (n.staff !== startStaff) return false;
          if (strictVoice && n.voice !== startVoice) return false;
          if (mIdx === found.measureIdx && n.onsetTick <= startTick) return false;
          return true;
        })
        .sort((a, b) => a.onsetTick - b.onsetTick);
      if (candidates.length > 0) {
        nextTarget = { measureNumber: m.measureNumber, note: candidates[0] };
        break;
      }
    }
  }

  if (!nextTarget) return null;

  const endMeasureNum = nextTarget.measureNumber;
  const endNoteId = nextTarget.note.noteId;
  const endTick = nextTarget.note.onsetTick;
  const startMeasureNum = startMeasureObj.measureNumber;

  return {
    id: makeId('cmd'),
    type: 'toggle_note_slur',
    description: `Add slur from ${noteId} to ${endNoteId}`,
    timestampIso: new Date().toISOString(),
    apply(b) {
      b.score.spanners.push({
        spannerId: makeId('sp_slur'),
        kind: 'slur',
        staff: startStaff,
        voice: startVoice,
        startMeasure: startMeasureNum,
        startTick,
        endMeasure: endMeasureNum,
        endTick,
        startNoteId: noteId,
        endNoteId,
        curvedir: 'auto',
      });
    },
    invert(b) {
      b.score = structuredClone(beforeScore);
    },
  };
}

function formatMeasureId(measureNumber: number): string {
  return `m_${String(measureNumber).padStart(3, '0')}`;
}

export function createInsertMeasureAfterCommand(
  bundle: ProjectBundle,
  afterMeasureNumber: number,
): StudioCommand | null {
  const idx = bundle.score.measures.findIndex((m) => m.measureNumber === afterMeasureNumber);
  if (idx < 0) return null;

  const beforeScore = structuredClone(bundle.score);
  const beforeMusicality = structuredClone(bundle.musicality);
  const beforePinnedOverrides = structuredClone(bundle.pinnedOverrides);

  return {
    id: makeId('cmd'),
    type: 'insert_measure',
    description: `Insert bar after Bar ${afterMeasureNumber}`,
    timestampIso: new Date().toISOString(),
    apply(b) {
      const insertAfterIdx = b.score.measures.findIndex(
        (m) => m.measureNumber === afterMeasureNumber,
      );
      if (insertAfterIdx < 0) return;

      const activeTs = getActiveTimeSignatureAtMeasure(b.score.measures, afterMeasureNumber);
      const durTicks = computeMeasureDurationTicks(activeTs, b.score.ppq);
      const prevBar = b.score.measures[insertAfterIdx];
      const wasLast = insertAfterIdx === b.score.measures.length - 1;
      const newBarline = wasLast && prevBar.barlineRight === 'final' ? 'final' : 'single';
      if (wasLast && prevBar.barlineRight === 'final') {
        prevBar.barlineRight = 'single';
      }

      const newBarNum = afterMeasureNumber + 1;
      const newMeasure = {
        measureId: formatMeasureId(newBarNum),
        measureNumber: newBarNum,
        durationTicks: durTicks,
        timeSignature: null,
        keySignature: null,
        clefChanges: [],
        notes: [],
        rests: [
          {
            restId: makeId('r_rh'),
            onsetTick: 0,
            durationTicks: durTicks,
            notatedDuration: 'measure' as const,
            dots: 0 as const,
            tupletId: null,
            staff: 1 as const,
            voice: 1 as const,
          },
          {
            restId: makeId('r_lh'),
            onsetTick: 0,
            durationTicks: durTicks,
            notatedDuration: 'measure' as const,
            dots: 0 as const,
            tupletId: null,
            staff: 2 as const,
            voice: 1 as const,
          },
        ],
        tuplets: [],
        dynamics: [],
        chordSymbols: [],
        directions: [],
        barlineRight: newBarline as 'single' | 'final',
        systemBreakBefore: false,
        pageBreakBefore: false,
        userPinned: false,
      };

      b.score.measures.splice(insertAfterIdx + 1, 0, newMeasure);

      // Renumber all measures & measureIds cleanly
      for (let i = 0; i < b.score.measures.length; i++) {
        const num = i + 1;
        b.score.measures[i].measureNumber = num;
        b.score.measures[i].measureId = formatMeasureId(num);
      }

      // Shift spanner start/end measure references strictly after the insertion point
      for (const sp of b.score.spanners) {
        if (sp.startMeasure > afterMeasureNumber) sp.startMeasure += 1;
        if (sp.endMeasure > afterMeasureNumber) sp.endMeasure += 1;
      }

      // Shift pinned measure numbers & musicality measure-indexed arrays
      b.pinnedOverrides.pinnedMeasureNumbers = b.pinnedOverrides.pinnedMeasureNumbers.map((n) =>
        n > afterMeasureNumber ? n + 1 : n,
      );
      if (b.musicality) {
        for (const ks of b.musicality.keySignatures) {
          if (ks.measureNumber > afterMeasureNumber) ks.measureNumber += 1;
        }
        for (const ts of b.musicality.timeSignatures) {
          if (ts.measureNumber > afterMeasureNumber) ts.measureNumber += 1;
        }
        for (const tt of b.musicality.tempoTexts) {
          if (tt.measureNumber > afterMeasureNumber) tt.measureNumber += 1;
        }
      }
    },
    invert(b) {
      b.score = structuredClone(beforeScore);
      b.musicality = structuredClone(beforeMusicality);
      b.pinnedOverrides = structuredClone(beforePinnedOverrides);
    },
  };
}

export function createDeleteMeasureCommand(
  bundle: ProjectBundle,
  measureNumber: number,
): StudioCommand | null {
  if (bundle.score.measures.length <= 1) return null;
  const idx = bundle.score.measures.findIndex((m) => m.measureNumber === measureNumber);
  if (idx < 0) return null;

  const beforeScore = structuredClone(bundle.score);
  const beforeMusicality = structuredClone(bundle.musicality);
  const beforePinnedOverrides = structuredClone(bundle.pinnedOverrides);

  return {
    id: makeId('cmd'),
    type: 'delete_measure',
    description: `Delete Bar ${measureNumber}`,
    timestampIso: new Date().toISOString(),
    apply(b) {
      if (b.score.measures.length <= 1) return;
      const delIdx = b.score.measures.findIndex((m) => m.measureNumber === measureNumber);
      if (delIdx < 0) return;

      const removed = b.score.measures[delIdx];
      const removedNoteIds = new Set(removed.notes.map((n) => n.noteId));
      const wasLast = delIdx === b.score.measures.length - 1;

      // Preserve initial key/time signature on new Bar 1 if deleting Bar 1
      if (delIdx === 0 && b.score.measures.length > 1) {
        const nextFirst = b.score.measures[1];
        if (!nextFirst.keySignature && removed.keySignature) {
          nextFirst.keySignature = { ...removed.keySignature };
        }
        if (!nextFirst.timeSignature && removed.timeSignature) {
          nextFirst.timeSignature = { ...removed.timeSignature };
        }
      }

      b.score.measures.splice(delIdx, 1);

      if (wasLast && removed.barlineRight === 'final' && b.score.measures.length > 0) {
        b.score.measures[b.score.measures.length - 1].barlineRight = 'final';
      }

      // Renumber remaining measures cleanly
      const newCount = b.score.measures.length;
      for (let i = 0; i < newCount; i++) {
        const num = i + 1;
        b.score.measures[i].measureNumber = num;
        b.score.measures[i].measureId = formatMeasureId(num);
      }

      // Drop spanners strictly inside the deleted bar or anchored to deleted notes; shift others
      b.score.spanners = b.score.spanners
        .filter((sp) => {
          if (sp.startMeasure === measureNumber && sp.endMeasure === measureNumber) return false;
          if (sp.startNoteId && removedNoteIds.has(sp.startNoteId)) return false;
          if (sp.endNoteId && removedNoteIds.has(sp.endNoteId)) return false;
          return true;
        })
        .map((sp) => {
          const nextStart =
            sp.startMeasure > measureNumber
              ? sp.startMeasure - 1
              : Math.min(sp.startMeasure, newCount);
          const nextEnd =
            sp.endMeasure >= measureNumber
              ? Math.max(nextStart, sp.endMeasure - 1)
              : sp.endMeasure;
          return {
            ...sp,
            startMeasure: Math.max(1, Math.min(newCount, nextStart)),
            endMeasure: Math.max(1, Math.min(newCount, nextEnd)),
          };
        });

      // Shift pinned measure numbers & musicality measure-indexed arrays
      b.pinnedOverrides.pinnedMeasureNumbers = b.pinnedOverrides.pinnedMeasureNumbers
        .filter((n) => n !== measureNumber)
        .map((n) => (n > measureNumber ? n - 1 : n));
      if (b.musicality) {
        b.musicality.keySignatures = b.musicality.keySignatures
          .filter((ks) => ks.measureNumber !== measureNumber)
          .map((ks) =>
            ks.measureNumber > measureNumber ? { ...ks, measureNumber: ks.measureNumber - 1 } : ks,
          );
        b.musicality.timeSignatures = b.musicality.timeSignatures
          .filter((ts) => ts.measureNumber !== measureNumber)
          .map((ts) =>
            ts.measureNumber > measureNumber ? { ...ts, measureNumber: ts.measureNumber - 1 } : ts,
          );
        b.musicality.tempoTexts = b.musicality.tempoTexts
          .filter((tt) => tt.measureNumber !== measureNumber)
          .map((tt) =>
            tt.measureNumber > measureNumber ? { ...tt, measureNumber: tt.measureNumber - 1 } : tt,
          );
      }
    },
    invert(b) {
      b.score = structuredClone(beforeScore);
      b.musicality = structuredClone(beforeMusicality);
      b.pinnedOverrides = structuredClone(beforePinnedOverrides);
    },
  };
}

export function createClearMeasureTempoCommand(
  bundle: ProjectBundle,
  measureNumber: number,
): StudioCommand | null {
  if (measureNumber <= 1) return null;
  const m = bundle.score.measures.find((mm) => mm.measureNumber === measureNumber);
  if (!m || !m.directions.some((d) => d.kind === 'tempo')) return null;

  const beforeScore = structuredClone(bundle.score);
  const beforeMusicality = structuredClone(bundle.musicality);

  return {
    id: makeId('cmd'),
    type: 'set_tempo',
    description: `Remove tempo change at bar ${measureNumber}`,
    timestampIso: new Date().toISOString(),
    apply(b) {
      const target = b.score.measures.find((mm) => mm.measureNumber === measureNumber);
      if (target) {
        target.directions = target.directions.filter((d) => d.kind !== 'tempo');
      }
      if (b.musicality) {
        b.musicality.tempoTexts = b.musicality.tempoTexts.filter(
          (t) => !(t.measureNumber === measureNumber && t.kind === 'tempo'),
        );
      }
    },
    invert(b) {
      b.score = structuredClone(beforeScore);
      b.musicality = structuredClone(beforeMusicality);
    },
  };
}

const VALID_DYNAMIC_MARKINGS = new Set<DynamicMarking>([
  'ppp',
  'pp',
  'p',
  'mp',
  'mf',
  'f',
  'ff',
  'fff',
  'sfz',
  'fp',
  'rfz',
]);

const VALID_PITCH_STEPS = new Set<PitchStep>(['A', 'B', 'C', 'D', 'E', 'F', 'G']);
const VALID_TIME_DENOMINATORS = new Set<TimeSignature['denominator']>([1, 2, 4, 8, 16, 32]);

function readNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function readStaff(value: unknown, fallback: StaffNumber = 1): StaffNumber {
  if (value === 2 || value === '2' || value === 'LH') return 2;
  if (value === 1 || value === '1' || value === 'RH') return 1;
  return fallback;
}

function resolveOnsetTickFromPayload(
  payload: Record<string, unknown>,
  measureDurationTicks: number,
  ppq: number,
): number {
  const direct = readNumber(payload.onsetTick ?? payload.onset_tick ?? payload.tick);
  if (direct !== null) {
    return Math.max(0, Math.min(Math.max(0, measureDurationTicks - 1), Math.round(direct)));
  }
  const beat = readNumber(payload.beat);
  if (beat !== null) {
    const fromBeat = Math.round((Math.max(1, beat) - 1) * ppq);
    return Math.max(0, Math.min(Math.max(0, measureDurationTicks - 1), fromBeat));
  }
  return 0;
}

export interface CopilotCommandLike {
  commandId?: string;
  commandType: string;
  payload: Record<string, unknown>;
}

/**
 * Applies EVERY validated backend Copilot command op cleanly into the canonical
 * ScoreDocument (+ synchronized Layer 2 musicality & pinnedOverrides).
 * Designed to execute inside a single reversible `createCopilotPatchCommand`.
 */
export function applyCopilotCommandsToBundle(
  bundle: ProjectBundle,
  commands: CopilotCommandLike[],
): number {
  let appliedCount = 0;
  const maxMeasure = bundle.score.measures.length;
  if (maxMeasure === 0) return 0;

  for (const cmd of commands) {
    const cmdType = String(cmd.commandType ?? '');
    const payload = cmd.payload ?? {};

    // 1. update_metadata
    if (cmdType === 'update_metadata') {
      let touched = false;
      if (typeof payload.title === 'string' && payload.title.trim()) {
        bundle.score.metadata.title = payload.title.trim();
        touched = true;
      }
      if ('subtitle' in payload && (typeof payload.subtitle === 'string' || payload.subtitle === null)) {
        bundle.score.metadata.subtitle = payload.subtitle;
        touched = true;
      }
      const tempoText = readString(payload.tempoText ?? payload.tempo_text);
      if (tempoText) {
        bundle.score.metadata.tempoText = tempoText;
        const m1 = bundle.score.measures[0];
        if (m1) {
          const tempoDir = m1.directions.find((d) => d.kind === 'tempo');
          if (tempoDir) {
            tempoDir.text = tempoText;
          } else {
            m1.directions.unshift({
              id: makeId('dir_tempo_cp'),
              onsetTick: 0,
              text: tempoText,
              kind: 'tempo',
              bpm: bundle.musicality?.tempoMap.nominalBpm ?? null,
              staff: 1,
              placement: 'above',
            });
          }
        }
        touched = true;
      }
      if (Array.isArray(payload.tags)) {
        bundle.score.metadata.tags = payload.tags
          .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
          .map((t) => t.trim());
        touched = true;
      }
      if (touched) appliedCount++;
      continue;
    }

    // 2. move_note_staff
    if (cmdType === 'move_note_staff') {
      const noteId = readString(payload.noteId ?? payload.note_id);
      const rawStaff = payload.staff ?? payload.targetStaff ?? payload.target_staff;
      const targetStaff: StaffNumber | null = rawStaff === 1 ? 1 : rawStaff === 2 ? 2 : null;
      if (!noteId || !targetStaff) continue;
      const found = findNoteInBundle(bundle, noteId);
      if (!found) continue;
      found.note.staff = targetStaff;
      found.note.userPinned = true;
      const measure = bundle.score.measures[found.measureIdx];
      measure.userPinned = true;
      syncPinnedOverride(bundle, measure.measureNumber, true);
      appliedCount++;
      continue;
    }

    // 3. modify_note_pitch (supports enharmonic respell & pitch updates)
    if (cmdType === 'modify_note_pitch') {
      const noteId = readString(payload.noteId ?? payload.note_id);
      const rawPitch = payload.pitch as Record<string, unknown> | undefined;
      if (!noteId || !rawPitch || typeof rawPitch !== 'object') continue;
      const step = rawPitch.step as PitchStep;
      const alter = (rawPitch.alter ?? 0) as PitchAlter;
      const octave = readNumber(rawPitch.octave);
      if (
        !VALID_PITCH_STEPS.has(step) ||
        ![-2, -1, 0, 1, 2].includes(alter) ||
        octave === null ||
        octave < 0 ||
        octave > 8
      ) {
        continue;
      }
      const found = findNoteInBundle(bundle, noteId);
      if (!found) continue;
      found.note.pitch = { step, alter, octave: Math.round(octave) };
      found.note.userPinned = true;
      const measure = bundle.score.measures[found.measureIdx];
      measure.userPinned = true;
      syncPinnedOverride(bundle, measure.measureNumber, true);
      appliedCount++;
      continue;
    }

    // 4. add_spanner / update_spanner (slur, hairpin, pedal, octave_shift)
    if (cmdType === 'add_spanner' || cmdType === 'update_spanner') {
      const kindRaw = readString(payload.kind);
      if (
        kindRaw !== 'slur' &&
        kindRaw !== 'hairpin' &&
        kindRaw !== 'pedal' &&
        kindRaw !== 'octave_shift'
      ) {
        continue;
      }

      const startNoteId = readString(payload.startNoteId ?? payload.start_note);
      const endNoteId = readString(payload.endNoteId ?? payload.end_note);
      const startFound = startNoteId ? findNoteInBundle(bundle, startNoteId) : null;
      const endFound = endNoteId ? findNoteInBundle(bundle, endNoteId) : null;

      const rawSm = readNumber(payload.startMeasure ?? payload.start_measure ?? payload.measure);
      const rawEm = readNumber(payload.endMeasure ?? payload.end_measure);
      const sm = Math.max(
        1,
        Math.min(
          maxMeasure,
          Math.round(
            rawSm ?? (startFound ? bundle.score.measures[startFound.measureIdx].measureNumber : 1),
          ),
        ),
      );
      const em = Math.max(
        sm,
        Math.min(
          maxMeasure,
          Math.round(
            rawEm ?? (endFound ? bundle.score.measures[endFound.measureIdx].measureNumber : sm),
          ),
        ),
      );

      const startMeasureObj = bundle.score.measures.find((m) => m.measureNumber === sm);
      const endMeasureObj = bundle.score.measures.find((m) => m.measureNumber === em);

      const startTick =
        readNumber(payload.startTick ?? payload.start_tick) ??
        startFound?.note.onsetTick ??
        0;
      const endTick =
        readNumber(payload.endTick ?? payload.end_tick) ??
        endFound?.note.onsetTick ??
        Math.max(0, (endMeasureObj?.durationTicks ?? bundle.score.ppq * 4) - 480);

      const defaultStaff: StaffNumber =
        kindRaw === 'pedal' ? 2 : (startFound?.note.staff ?? 1);
      const staff = readStaff(payload.staff, defaultStaff);
      const voiceRaw = readNumber(payload.voice);
      const voice: VoiceNumber | null =
        voiceRaw && [1, 2, 3, 4].includes(voiceRaw)
          ? (voiceRaw as VoiceNumber)
          : (startFound?.note.voice ?? null);

      const rawForm = readString(
        payload.hairpinForm ?? payload.hairpin_form ?? payload.form ?? payload.direction,
      )?.toLowerCase();
      const hairpinForm: ScoreSpanner['hairpinForm'] =
        kindRaw === 'hairpin'
          ? rawForm && (rawForm.startsWith('dim') || rawForm.startsWith('dec'))
            ? 'dim'
            : 'cres'
          : null;

      const rawPedal = readString(payload.pedalStyle ?? payload.pedal_style ?? payload.style);
      const pedalStyle: ScoreSpanner['pedalStyle'] =
        kindRaw === 'pedal'
          ? rawPedal === 'pedstar' || rawPedal === 'altpedstar' || rawPedal === 'line'
            ? rawPedal
            : 'line'
          : null;

      const octaveDisRaw = readNumber(payload.octaveDis ?? payload.octave_dis ?? payload.dis);
      const octaveDis: ScoreSpanner['octaveDis'] =
        kindRaw === 'octave_shift' ? (octaveDisRaw === 15 ? 15 : 8) : null;

      const octavePlaceRaw = readString(
        payload.octaveDisPlace ?? payload.octave_dis_place ?? payload.place,
      );
      const octaveDisPlace: ScoreSpanner['octaveDisPlace'] =
        kindRaw === 'octave_shift'
          ? octavePlaceRaw === 'below'
            ? 'below'
            : 'above'
          : null;

      const curveRaw = readString(payload.curvedir);
      const curvedir: ScoreSpanner['curvedir'] =
        curveRaw === 'above' || curveRaw === 'below' || curveRaw === 'auto' ? curveRaw : null;

      const existingId = readString(payload.spannerId ?? payload.spanner_id);
      const newSpanner: ScoreSpanner = {
        spannerId: existingId ?? makeId(`sp_${kindRaw}`),
        kind: kindRaw,
        staff,
        voice,
        startMeasure: sm,
        startTick: Math.max(0, Math.min(startMeasureObj?.durationTicks ?? 3840, Math.round(startTick))),
        endMeasure: em,
        endTick: Math.max(0, Math.min(endMeasureObj?.durationTicks ?? 3840, Math.round(endTick))),
        startNoteId: startFound ? startFound.note.noteId : null,
        endNoteId: endFound ? endFound.note.noteId : null,
        hairpinForm,
        pedalStyle,
        octaveDis,
        octaveDisPlace,
        curvedir,
      };

      if (cmdType === 'update_spanner' && existingId) {
        const idx = bundle.score.spanners.findIndex((s) => s.spannerId === existingId);
        if (idx >= 0) {
          bundle.score.spanners[idx] = newSpanner;
        } else {
          bundle.score.spanners.push(newSpanner);
        }
      } else {
        bundle.score.spanners.push(newSpanner);
      }
      appliedCount++;
      continue;
    }

    // 5. set_measure_key_signature
    if (cmdType === 'set_measure_key_signature') {
      const mNum = readNumber(payload.measureNumber ?? payload.measure_number ?? payload.measure);
      if (mNum === null) continue;
      const ksObj = (payload.keySignature ?? payload.key_signature) as
        | Record<string, unknown>
        | null
        | undefined;
      if (ksObj === null && mNum > 1) {
        if (applyMeasureKeySignatureInPlace(bundle, Math.round(mNum), null)) appliedCount++;
        continue;
      }
      const fifths = readNumber(ksObj ? ksObj.fifths : payload.fifths);
      const modeRaw = readString(ksObj ? ksObj.mode : payload.mode)?.toLowerCase() ?? 'major';
      const mode: KeySignature['mode'] = modeRaw === 'minor' ? 'minor' : 'major';
      if (fifths === null || fifths < -7 || fifths > 7) continue;
      if (
        applyMeasureKeySignatureInPlace(bundle, Math.round(mNum), {
          fifths: Math.round(fifths),
          mode,
        })
      ) {
        appliedCount++;
      }
      continue;
    }

    // 6. set_measure_time_signature
    if (cmdType === 'set_measure_time_signature') {
      const mNum = readNumber(payload.measureNumber ?? payload.measure_number ?? payload.measure);
      if (mNum === null) continue;
      const tsObj = (payload.timeSignature ?? payload.time_signature) as
        | Record<string, unknown>
        | null
        | undefined;
      if (tsObj === null && mNum > 1) {
        if (applyMeasureTimeSignatureInPlace(bundle, Math.round(mNum), null)) appliedCount++;
        continue;
      }
      const numerator = readNumber(tsObj ? tsObj.numerator : payload.numerator);
      const denominator = readNumber(tsObj ? tsObj.denominator : payload.denominator) as
        | TimeSignature['denominator']
        | null;
      if (
        numerator === null ||
        numerator < 1 ||
        numerator > 32 ||
        denominator === null ||
        !VALID_TIME_DENOMINATORS.has(denominator)
      ) {
        continue;
      }
      if (
        applyMeasureTimeSignatureInPlace(bundle, Math.round(mNum), {
          numerator: Math.round(numerator),
          denominator,
        })
      ) {
        appliedCount++;
      }
      continue;
    }

    // 7. apply_copilot_patch ops
    if (cmdType === 'apply_copilot_patch') {
      const op = readString(payload.op) ?? '';

      if (op === 'set_tempo_text') {
        const mNum = Math.round(readNumber(payload.measureNumber ?? payload.measure) ?? 1);
        const text = readString(payload.text ?? payload.tempoText ?? payload.tempo_text ?? payload.value);
        if (!text) continue;
        const targetM = bundle.score.measures.find((m) => m.measureNumber === mNum);
        if (!targetM) continue;
        const bpmRaw = readNumber(payload.bpm);
        const bpm = bpmRaw !== null ? clampBpm(bpmRaw) : null;
        const onsetTick = resolveOnsetTickFromPayload(payload, targetM.durationTicks, bundle.score.ppq);

        if (mNum === 1) {
          bundle.score.metadata.tempoText = text;
          if (bpm !== null && bundle.musicality) {
            bundle.musicality.tempoMap.nominalBpm = bpm;
          }
        }
        const existingIdx = targetM.directions.findIndex((d) => d.kind === 'tempo');
        const nextDir = {
          id: existingIdx >= 0 ? targetM.directions[existingIdx].id : makeId('dir_tempo_cp'),
          onsetTick,
          text,
          kind: 'tempo' as const,
          bpm: bpm ?? (existingIdx >= 0 ? targetM.directions[existingIdx].bpm ?? null : null),
          staff: 1 as const,
          placement: 'above' as const,
        };
        if (existingIdx >= 0) targetM.directions[existingIdx] = nextDir;
        else targetM.directions.unshift(nextDir);

        if (bundle.musicality) {
          bundle.musicality.tempoTexts = bundle.musicality.tempoTexts.filter(
            (t) => !(t.measureNumber === mNum && t.kind === 'tempo'),
          );
          bundle.musicality.tempoTexts.push({
            id: nextDir.id,
            measureNumber: mNum,
            beat: 1 + onsetTick / bundle.score.ppq,
            text,
            bpm: nextDir.bpm ?? null,
            kind: 'tempo',
          });
          bundle.musicality.tempoTexts.sort((a, c) => a.measureNumber - c.measureNumber);
        }
        appliedCount++;
        continue;
      }

      if (op === 'set_chord_symbol' || op === 'refine_chord_symbol') {
        const mNum = Math.round(readNumber(payload.measureNumber ?? payload.measure) ?? 1);
        const text = readString(payload.symbol ?? payload.text ?? payload.chord ?? payload.value);
        if (!text) continue;
        const targetM = bundle.score.measures.find((m) => m.measureNumber === mNum);
        if (!targetM) continue;
        const onsetTick = resolveOnsetTickFromPayload(payload, targetM.durationTicks, bundle.score.ppq);
        const staff = readStaff(payload.staff, 1);
        const oldSym = readString(payload.oldSymbol ?? payload.previousSymbol ?? payload.from);
        const chordId = readString(payload.id);

        const existingIdx = targetM.chordSymbols.findIndex(
          (c) =>
            (chordId && c.id === chordId) ||
            (oldSym && c.text === oldSym) ||
            Math.abs(c.onsetTick - onsetTick) <= 10,
        );
        if (existingIdx >= 0) {
          targetM.chordSymbols[existingIdx] = {
            ...targetM.chordSymbols[existingIdx],
            text,
            onsetTick,
            staff,
          };
        } else {
          targetM.chordSymbols.push({
            id: chordId ?? makeId('harm_cp'),
            onsetTick,
            text,
            staff,
          });
          targetM.chordSymbols.sort((a, b) => a.onsetTick - b.onsetTick);
        }
        if (bundle.musicality) {
          bundle.musicality.params.showChordSymbols = true;
        }
        appliedCount++;
        continue;
      }

      if (op === 'add_dynamic') {
        const mNum = Math.round(readNumber(payload.measureNumber ?? payload.measure) ?? 1);
        const markingRaw = readString(payload.marking ?? payload.value ?? payload.dynamic);
        if (!markingRaw || !VALID_DYNAMIC_MARKINGS.has(markingRaw as DynamicMarking)) continue;
        const marking = markingRaw as DynamicMarking;
        const targetM = bundle.score.measures.find((m) => m.measureNumber === mNum);
        if (!targetM) continue;
        const onsetTick = resolveOnsetTickFromPayload(payload, targetM.durationTicks, bundle.score.ppq);
        const staff = readStaff(payload.staff, 1);
        const placeRaw = readString(payload.placement ?? payload.place);
        const placement: 'between' | 'above' | 'below' =
          placeRaw === 'above' || placeRaw === 'below' || placeRaw === 'between'
            ? placeRaw
            : 'between';

        const existingIdx = targetM.dynamics.findIndex(
          (d) => d.staff === staff && Math.abs(d.onsetTick - onsetTick) <= 10,
        );
        if (existingIdx >= 0) {
          targetM.dynamics[existingIdx] = {
            ...targetM.dynamics[existingIdx],
            marking,
            placement,
          };
        } else {
          targetM.dynamics.push({
            id: makeId('dyn_cp'),
            marking,
            onsetTick,
            staff,
            placement,
          });
          targetM.dynamics.sort((a, b) => a.onsetTick - b.onsetTick);
        }
        appliedCount++;
        continue;
      }

      if (op === 'add_articulation') {
        const noteId = readString(payload.noteId ?? payload.note_id);
        const articulation = readString(payload.articulation ?? payload.value ?? payload.type);
        if (!noteId || !articulation) continue;
        const found = findNoteInBundle(bundle, noteId);
        if (!found) continue;
        if (!found.note.articulations.includes(articulation)) {
          found.note.articulations.push(articulation);
        }
        appliedCount++;
        continue;
      }

      if (op === 'add_slur') {
        const startNoteId = readString(payload.startNoteId ?? payload.start_note ?? payload.startNote);
        const endNoteId = readString(payload.endNoteId ?? payload.end_note ?? payload.endNote);
        const startFound = startNoteId ? findNoteInBundle(bundle, startNoteId) : null;
        const endFound = endNoteId ? findNoteInBundle(bundle, endNoteId) : null;

        const sm = Math.max(
          1,
          Math.min(
            maxMeasure,
            Math.round(
              readNumber(payload.startMeasure ?? payload.start_measure ?? payload.measure) ??
                (startFound ? bundle.score.measures[startFound.measureIdx].measureNumber : 1),
            ),
          ),
        );
        const em = Math.max(
          sm,
          Math.min(
            maxMeasure,
            Math.round(
              readNumber(payload.endMeasure ?? payload.end_measure) ??
                (endFound ? bundle.score.measures[endFound.measureIdx].measureNumber : sm),
            ),
          ),
        );
        const endM = bundle.score.measures.find((m) => m.measureNumber === em);
        const startTick =
          readNumber(payload.startTick ?? payload.start_tick) ?? startFound?.note.onsetTick ?? 0;
        const endTick =
          readNumber(payload.endTick ?? payload.end_tick) ??
          endFound?.note.onsetTick ??
          Math.max(0, (endM?.durationTicks ?? bundle.score.ppq * 4) - 480);
        const staff = readStaff(payload.staff, startFound?.note.staff ?? 1);
        const curveRaw = readString(payload.curvedir);
        const curvedir: ScoreSpanner['curvedir'] =
          curveRaw === 'above' || curveRaw === 'below' || curveRaw === 'auto' ? curveRaw : 'auto';

        bundle.score.spanners.push({
          spannerId: makeId('sp_slur_cp'),
          kind: 'slur',
          staff,
          voice: startFound?.note.voice ?? null,
          startMeasure: sm,
          startTick: Math.max(0, Math.round(startTick)),
          endMeasure: em,
          endTick: Math.max(0, Math.round(endTick)),
          startNoteId: startFound ? startFound.note.noteId : null,
          endNoteId: endFound ? endFound.note.noteId : null,
          curvedir,
        });
        appliedCount++;
        continue;
      }

      if (op === 'add_pedal') {
        const sm = Math.max(
          1,
          Math.min(
            maxMeasure,
            Math.round(
              readNumber(
                payload.startMeasure ??
                  payload.start_measure ??
                  payload.measureNumber ??
                  payload.measure,
              ) ?? 1,
            ),
          ),
        );
        const explicitEm = readNumber(payload.endMeasure ?? payload.end_measure);
        const em = Math.max(sm, Math.min(maxMeasure, Math.round(explicitEm ?? sm)));
        const pedalStyle = normalizePedalStyle(
          payload.pedalStyle ?? payload.pedal_style ?? payload.style,
          'pedstar',
        );
        const endM = bundle.score.measures.find((m) => m.measureNumber === em);
        const startM = bundle.score.measures.find((m) => m.measureNumber === sm);
        const startTick =
          readNumber(payload.startTick ?? payload.start_tick) ?? 0;
        const endTick =
          readNumber(payload.endTick ?? payload.end_tick) ??
          Math.max(0, (endM?.durationTicks ?? bundle.score.ppq * 4) - 480);

        const existing = bundle.score.spanners.find(
          (sp) => sp.kind === 'pedal' && sp.startMeasure === sm,
        );
        if (existing) {
          existing.pedalStyle = pedalStyle;
          if (explicitEm !== null) {
            existing.endMeasure = em;
            existing.endTick = Math.max(
              0,
              Math.min(endM?.durationTicks ?? 3840, Math.round(endTick)),
            );
          }
        } else {
          bundle.score.spanners.push({
            spannerId: makeId('sp_pedal_cp'),
            kind: 'pedal',
            staff: 2,
            voice: null,
            startMeasure: sm,
            startTick: Math.max(
              0,
              Math.min(startM?.durationTicks ?? 3840, Math.round(startTick)),
            ),
            endMeasure: em,
            endTick: Math.max(0, Math.min(endM?.durationTicks ?? 3840, Math.round(endTick))),
            startNoteId: null,
            endNoteId: null,
            pedalStyle,
          });
        }
        if (bundle.musicality && bundle.musicality.params.pedalNotationStyle === 'hidden') {
          bundle.musicality.params.pedalNotationStyle =
            pedalStyle === 'pedstar' ? 'ped_star' : 'bracket';
        }
        appliedCount++;
        continue;
      }

      if (op === 'set_pedal_style') {
        const pedalStyle = normalizePedalStyle(
          payload.pedalStyle ?? payload.pedal_style ?? payload.style,
          'pedstar',
        );
        const applyToAll = Boolean(payload.applyToAll ?? payload.apply_to_all ?? false);
        const targetBar = readNumber(
          payload.measureNumber ?? payload.measure ?? payload.startMeasure ?? payload.start_measure,
        );

        if (applyToAll || targetBar === null) {
          let updatedAny = false;
          for (const sp of bundle.score.spanners) {
            if (sp.kind === 'pedal') {
              sp.pedalStyle = pedalStyle;
              updatedAny = true;
            }
          }
          if (!updatedAny && bundle.score.measures.length > 0) {
            const m1 = bundle.score.measures[0];
            bundle.score.spanners.push({
              spannerId: makeId('sp_pedal_cp'),
              kind: 'pedal',
              staff: 2,
              voice: null,
              startMeasure: 1,
              startTick: 0,
              endMeasure: 1,
              endTick: Math.max(0, m1.durationTicks - 480),
              startNoteId: null,
              endNoteId: null,
              pedalStyle,
            });
          }
          if (bundle.musicality) {
            bundle.musicality.params.pedalNotationStyle =
              pedalStyle === 'pedstar' ? 'ped_star' : 'bracket';
          }
          appliedCount++;
          continue;
        }

        const clampedBar = Math.max(1, Math.min(maxMeasure, Math.round(targetBar)));
        const existingAtBar = bundle.score.spanners.filter(
          (sp) => sp.kind === 'pedal' && sp.startMeasure === clampedBar,
        );
        if (existingAtBar.length > 0) {
          for (const sp of existingAtBar) sp.pedalStyle = pedalStyle;
        } else {
          const m = bundle.score.measures.find((mm) => mm.measureNumber === clampedBar);
          if (m) {
            bundle.score.spanners.push({
              spannerId: makeId('sp_pedal_cp'),
              kind: 'pedal',
              staff: 2,
              voice: null,
              startMeasure: clampedBar,
              startTick: 0,
              endMeasure: clampedBar,
              endTick: Math.max(0, m.durationTicks - 480),
              startNoteId: null,
              endNoteId: null,
              pedalStyle,
            });
          }
        }
        appliedCount++;
        continue;
      }

      if (op === 'split_pedal_pauses') {
        const rangeStart = Math.max(
          1,
          Math.min(
            maxMeasure,
            Math.round(readNumber(payload.startMeasure ?? payload.start_measure) ?? 1),
          ),
        );
        const rangeEnd = Math.max(
          rangeStart,
          Math.min(
            maxMeasure,
            Math.round(readNumber(payload.endMeasure ?? payload.end_measure) ?? maxMeasure),
          ),
        );
        const pedalStyle = normalizePedalStyle(
          payload.pedalStyle ?? payload.pedal_style ?? payload.style,
          'pedstar',
        );
        const splitEveryBars = Math.max(
          1,
          Math.min(8, Math.round(readNumber(payload.splitEveryBars ?? payload.split_every_bars) ?? 1)),
        );
        const splitModeRaw = readString(payload.splitMode ?? payload.split_mode);
        const splitMode: 'every_measure' | 'chord_changes' =
          splitModeRaw === 'chord_changes' ? 'chord_changes' : 'every_measure';

        const measureByNum = new Map(bundle.score.measures.map((m) => [m.measureNumber, m]));
        const getMeasureEndLiftTick = (mNum: number, fallbackTick?: number): number => {
          const m = measureByNum.get(mNum);
          const dur = m?.durationTicks ?? bundle.score.ppq * 4;
          const liftGap = Math.min(240, Math.floor(dur * 0.12));
          const maxLift = Math.max(120, dur - liftGap);
          if (fallbackTick !== undefined) {
            return Math.max(120, Math.min(maxLift, Math.round(fallbackTick)));
          }
          return maxLift;
        };

        // Default mode ('every_measure'): replace pedal spanners intersecting [rangeStart..rangeEnd]
        // with clean, regular per-measure (or every-N-bars) Ped. on beat 1 -> * lift before barline.
        if (splitMode === 'every_measure') {
          const preserved = bundle.score.spanners.filter(
            (sp) =>
              sp.kind !== 'pedal' ||
              sp.endMeasure < rangeStart ||
              sp.startMeasure > rangeEnd,
          );
          const regularPedals: ScoreSpanner[] = [];
          for (let b = rangeStart; b <= rangeEnd; b += splitEveryBars) {
            const chunkEnd = Math.min(rangeEnd, b + splitEveryBars - 1);
            regularPedals.push({
              spannerId: makeId('sp_ped_pause'),
              kind: 'pedal',
              staff: 2,
              voice: null,
              startMeasure: b,
              startTick: 0,
              endMeasure: chunkEnd,
              endTick: getMeasureEndLiftTick(chunkEnd),
              startNoteId: null,
              endNoteId: null,
              pedalStyle,
            });
          }
          bundle.score.spanners = [...preserved, ...regularPedals];
          if (bundle.musicality) {
            bundle.musicality.params.pedalNotationStyle =
              pedalStyle === 'pedstar' ? 'ped_star' : 'bracket';
          }
          appliedCount++;
          continue;
        }

        const existingPedalsInRange = bundle.score.spanners.filter(
          (sp) =>
            sp.kind === 'pedal' &&
            sp.endMeasure >= rangeStart &&
            sp.startMeasure <= rangeEnd,
        );

        const nextSpanners: ScoreSpanner[] = [];
        for (const sp of bundle.score.spanners) {
          if (sp.kind !== 'pedal' || sp.endMeasure < rangeStart || sp.startMeasure > rangeEnd) {
            nextSpanners.push(sp);
            continue;
          }

          // Collect chord-change split points strictly inside [sp.startMeasure..sp.endMeasure]
          const chordPoints: Array<{ measureNumber: number; onsetTick: number }> = [];
          for (let b = sp.startMeasure; b <= sp.endMeasure; b++) {
            const m = measureByNum.get(b);
            if (!m || m.chordSymbols.length === 0) continue;
            for (const ch of m.chordSymbols) {
              const afterStart =
                b > sp.startMeasure || (b === sp.startMeasure && ch.onsetTick > sp.startTick + 120);
              const beforeEnd =
                b < sp.endMeasure || (b === sp.endMeasure && ch.onsetTick + 120 < sp.endTick);
              if (afterStart && beforeEnd) {
                chordPoints.push({ measureNumber: b, onsetTick: ch.onsetTick });
              }
            }
          }

          if (chordPoints.length > 0) {
            // Split cleanly right before each chord change (creating crisp * lift before next Ped. retake)
            let curStartM = sp.startMeasure;
            let curStartTick = sp.startTick;

            for (const pt of chordPoints) {
              let segEndM = pt.measureNumber;
              let segEndTick = Math.max(120, pt.onsetTick - 120);
              if (pt.onsetTick < 120 && pt.measureNumber > curStartM) {
                segEndM = pt.measureNumber - 1;
                segEndTick = getMeasureEndLiftTick(segEndM);
              }
              if (segEndM > curStartM || (segEndM === curStartM && segEndTick > curStartTick + 60)) {
                nextSpanners.push({
                  spannerId: makeId('sp_ped_pause'),
                  kind: 'pedal',
                  staff: 2,
                  voice: null,
                  startMeasure: curStartM,
                  startTick: curStartTick,
                  endMeasure: segEndM,
                  endTick: segEndTick,
                  startNoteId: null,
                  endNoteId: null,
                  pedalStyle,
                });
              }
              curStartM = pt.measureNumber;
              curStartTick = pt.onsetTick;
            }

            // Final tail segment up to sp.endMeasure
            const finalEndTick = getMeasureEndLiftTick(sp.endMeasure, sp.endTick);
            if (
              sp.endMeasure > curStartM ||
              (sp.endMeasure === curStartM && finalEndTick > curStartTick + 60)
            ) {
              nextSpanners.push({
                spannerId: makeId('sp_ped_pause'),
                kind: 'pedal',
                staff: 2,
                voice: null,
                startMeasure: curStartM,
                startTick: curStartTick,
                endMeasure: sp.endMeasure,
                endTick: finalEndTick,
                startNoteId: null,
                endNoteId: null,
                pedalStyle,
              });
            }
          } else if (sp.endMeasure - sp.startMeasure >= splitEveryBars) {
            // No chord symbols in span: split into clean phrase/measure chunks with crisp * lift before each retake
            for (let b = sp.startMeasure; b <= sp.endMeasure; b += splitEveryBars) {
              const chunkEnd = Math.min(sp.endMeasure, b + splitEveryBars - 1);
              const segStartTick = b === sp.startMeasure ? sp.startTick : 0;
              const segEndTick =
                chunkEnd === sp.endMeasure
                  ? getMeasureEndLiftTick(chunkEnd, sp.endTick)
                  : getMeasureEndLiftTick(chunkEnd);
              nextSpanners.push({
                spannerId: makeId('sp_ped_pause'),
                kind: 'pedal',
                staff: 2,
                voice: null,
                startMeasure: b,
                startTick: segStartTick,
                endMeasure: chunkEnd,
                endTick: segEndTick,
                startNoteId: null,
                endNoteId: null,
                pedalStyle,
              });
            }
          } else {
            // Already a short 1-bar span: ensure pedstar style and clear lift gap before barline
            nextSpanners.push({
              ...sp,
              pedalStyle,
              endTick: getMeasureEndLiftTick(sp.endMeasure, sp.endTick),
            });
          }
        }

        // If no pedals existed in range at all, generate crisp per-bar Ped. * spans with lifts
        if (existingPedalsInRange.length === 0) {
          const explicitRange =
            payload.startMeasure !== undefined ||
            payload.start_measure !== undefined ||
            payload.endMeasure !== undefined ||
            payload.end_measure !== undefined;
          const genEnd = explicitRange ? rangeEnd : Math.min(rangeEnd, rangeStart + 7);
          for (let b = rangeStart; b <= genEnd; b += splitEveryBars) {
            const chunkEnd = Math.min(genEnd, b + splitEveryBars - 1);
            nextSpanners.push({
              spannerId: makeId('sp_ped_pause'),
              kind: 'pedal',
              staff: 2,
              voice: null,
              startMeasure: b,
              startTick: 0,
              endMeasure: chunkEnd,
              endTick: getMeasureEndLiftTick(chunkEnd),
              startNoteId: null,
              endNoteId: null,
              pedalStyle,
            });
          }
        }

        bundle.score.spanners = nextSpanners;
        if (bundle.musicality) {
          bundle.musicality.params.pedalNotationStyle =
            pedalStyle === 'pedstar' ? 'ped_star' : 'bracket';
        }
        appliedCount++;
        continue;
      }

      if (op === 'remove_pedal' || op === 'clear_pedal') {
        const applyToAll = Boolean(payload.applyToAll ?? payload.apply_to_all ?? false);
        const startRaw = readNumber(
          payload.startMeasure ?? payload.start_measure ?? payload.measureNumber ?? payload.measure,
        );
        const endRaw = readNumber(payload.endMeasure ?? payload.end_measure);
        const beforeLen = bundle.score.spanners.length;
        if (applyToAll) {
          bundle.score.spanners = bundle.score.spanners.filter((sp) => sp.kind !== 'pedal');
        } else if (startRaw !== null) {
          let startBar = Math.round(startRaw);
          let endBar = endRaw !== null ? Math.round(endRaw) : startBar;
          if (startBar > endBar) {
            [startBar, endBar] = [endBar, startBar];
          }
          bundle.score.spanners = bundle.score.spanners.filter(
            (sp) => !(sp.kind === 'pedal' && sp.startMeasure <= endBar && sp.endMeasure >= startBar),
          );
        }
        if (bundle.score.spanners.length !== beforeLen) {
          appliedCount++;
        }
        continue;
      }

      if (op === 'set_character_direction' || (!op && readString(payload.text))) {
        const mNum = Math.round(readNumber(payload.measureNumber ?? payload.measure) ?? 1);
        const text = readString(payload.text ?? payload.value);
        if (!text) continue;
        const targetM = bundle.score.measures.find((m) => m.measureNumber === mNum);
        if (!targetM) continue;
        const onsetTick = resolveOnsetTickFromPayload(payload, targetM.durationTicks, bundle.score.ppq);
        const staff = readStaff(payload.staff, 1);
        const placeRaw = readString(payload.placement ?? payload.place);
        const placement: 'above' | 'below' | 'between' =
          placeRaw === 'below' || placeRaw === 'between' || placeRaw === 'above'
            ? placeRaw
            : 'above';
        targetM.directions.push({
          id: makeId('dir_cp'),
          onsetTick,
          text,
          kind: 'expression',
          bpm: null,
          staff,
          placement,
        });
        appliedCount++;
      }
    }
  }

  return appliedCount;
}

export function createCopilotPatchCommand(
  description: string,
  mutator: (bundle: ProjectBundle) => void,
  bundleSnapshot: ProjectBundle,
): StudioCommand {
  const beforeScore = structuredClone(bundleSnapshot.score);
  const beforeMusicality = structuredClone(bundleSnapshot.musicality);
  const beforePinnedOverrides = structuredClone(bundleSnapshot.pinnedOverrides);

  return {
    id: makeId('cmd'),
    type: 'apply_copilot_patch',
    description,
    timestampIso: new Date().toISOString(),
    apply(b) {
      mutator(b);
    },
    invert(b) {
      b.score = structuredClone(beforeScore);
      b.musicality = structuredClone(beforeMusicality);
      b.pinnedOverrides = structuredClone(beforePinnedOverrides);
    },
  };
}
