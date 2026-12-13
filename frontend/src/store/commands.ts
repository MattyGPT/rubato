import type {
  BeatAnchor,
  KeySignature,
  MusicalityParams,
  NotatedDuration,
  PitchAlter,
  PitchStep,
  ProjectBundle,
  ScoreMetadata,
  ScoreNote,
  SpelledPitch,
  StaffNumber,
  TimeSignature,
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

export interface StudioCommand {
  id: string;
  type:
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
    | 'set_tempo'
    | 'apply_copilot_patch';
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
  const changedKeys = Object.keys(patch).join(', ');

  return {
    id: makeId('cmd'),
    type: 'update_metadata',
    description: `Update metadata (${changedKeys})`,
    timestampIso: new Date().toISOString(),
    apply(b) {
      b.score.metadata = structuredClone(after);
    },
    invert(b) {
      b.score.metadata = structuredClone(before);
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
      const idx = b.score.measures.findIndex((m) => m.measureNumber === measureNumber);
      if (idx < 0) return;
      b.score.measures[idx].keySignature = keySignature ? { ...keySignature } : null;

      // Losslessly re-spell notes from measureNumber forward until the next explicit key change
      const effectiveKey = getActiveKeySignatureAtMeasure(b.score.measures, measureNumber);
      for (let i = idx; i < b.score.measures.length; i++) {
        if (i > idx && b.score.measures[i].keySignature != null) break;
        for (const n of b.score.measures[i].notes) {
          n.pitch = respellPitchForKeySignature(n.pitch, effectiveKey.fifths);
        }
      }

      // Keep Layer 2 musicality.keySignatures synchronized
      if (b.musicality) {
        b.musicality.keySignatures = b.score.measures
          .filter((m) => m.keySignature != null)
          .map((m) => ({
            measureNumber: m.measureNumber,
            fifths: m.keySignature!.fifths,
            mode: m.keySignature!.mode,
          }));
      }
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
      const idx = b.score.measures.findIndex((m) => m.measureNumber === measureNumber);
      if (idx < 0) return;
      b.score.measures[idx].timeSignature = timeSignature ? { ...timeSignature } : null;

      // Update durationTicks and maintain valid notes/rests until next explicit meter change
      const effectiveTs = getActiveTimeSignatureAtMeasure(b.score.measures, measureNumber);
      const targetTicks = computeMeasureDurationTicks(effectiveTs, b.score.ppq);
      for (let i = idx; i < b.score.measures.length; i++) {
        if (i > idx && b.score.measures[i].timeSignature != null) break;
        adjustMeasureNotesAndRestsForDuration(b.score.measures[i], targetTicks);
      }

      // Keep Layer 2 musicality.timeSignatures synchronized
      if (b.musicality) {
        b.musicality.timeSignatures = b.score.measures
          .filter((m) => m.timeSignature != null)
          .map((m) => ({
            measureNumber: m.measureNumber,
            numerator: m.timeSignature!.numerator,
            denominator: m.timeSignature!.denominator,
          }));
      }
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

export function createCopilotPatchCommand(
  description: string,
  mutator: (bundle: ProjectBundle) => void,
  bundleSnapshot: ProjectBundle,
): StudioCommand {
  const beforeScore = structuredClone(bundleSnapshot.score);
  const beforeMusicality = structuredClone(bundleSnapshot.musicality);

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
    },
  };
}
