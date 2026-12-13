import type {
  AudioMetadata,
  AudioTake,
  NoteMusicalAssignment,
  PerformanceNote,
  ProjectBundle,
  ScoreMeasure,
  ScoreNote,
  SpelledPitch,
} from '@rubato/schema';

export function getActiveAudioTake(audioMeta: AudioMetadata): AudioTake | undefined {
  if (!audioMeta.takes.length) return undefined;
  if (audioMeta.activeTakeId) {
    const found = audioMeta.takes.find((t) => t.takeId === audioMeta.activeTakeId);
    if (found) return found;
  }
  return audioMeta.takes[audioMeta.takes.length - 1];
}

export interface LinkageIndex {
  noteById: Map<string, ScoreNote>;
  measureByNoteId: Map<string, ScoreMeasure>;
  perfById: Map<string, PerformanceNote>;
  assignmentByPerfId: Map<string, NoteMusicalAssignment>;
  scoreNotesByPerfId: Map<string, string[]>;
  uncertainNoteIds: string[];
  totalScoreNotes: number;
  totalPerfNotes: number;
}

export interface NoteInspectionDetail {
  note: ScoreNote;
  measure: ScoreMeasure;
  linkedPerfNotes: PerformanceNote[];
  primaryPerfNote: PerformanceNote | null;
  assignment: NoteMusicalAssignment | null;
  tiedPartnerNoteIds: string[];
  formattedPitch: string;
  midiNumber: number;
  hand: 'RH' | 'LH';
}

const STEP_TO_SEMITONE: Record<SpelledPitch['step'], number> = {
  C: 0,
  D: 2,
  E: 4,
  F: 5,
  G: 7,
  A: 9,
  B: 11,
};

export function spelledPitchToMidi(pitch: SpelledPitch): number {
  return (pitch.octave + 1) * 12 + STEP_TO_SEMITONE[pitch.step] + pitch.alter;
}

export function formatSpelledPitch(pitch: SpelledPitch): string {
  const acc =
    pitch.alter === -2
      ? '𝄫'
      : pitch.alter === -1
        ? '♭'
        : pitch.alter === 1
          ? '♯'
          : pitch.alter === 2
            ? '𝄪'
            : '';
  return `${pitch.step}${acc}${pitch.octave}`;
}

export function formatKeySignature(fifths: number, mode: 'major' | 'minor'): string {
  const majorNames: Record<number, string> = {
    [-7]: 'C♭ Major',
    [-6]: 'G♭ Major',
    [-5]: 'D♭ Major',
    [-4]: 'A♭ Major',
    [-3]: 'E♭ Major',
    [-2]: 'B♭ Major',
    [-1]: 'F Major',
    0: 'C Major',
    1: 'G Major',
    2: 'D Major',
    3: 'A Major',
    4: 'E Major',
    5: 'B Major',
    6: 'F♯ Major',
    7: 'C♯ Major',
  };
  const minorNames: Record<number, string> = {
    [-7]: 'A♭ Minor',
    [-6]: 'E♭ Minor',
    [-5]: 'B♭ Minor',
    [-4]: 'F Minor',
    [-3]: 'C Minor',
    [-2]: 'G Minor',
    [-1]: 'D Minor',
    0: 'A Minor',
    1: 'E Minor',
    2: 'B Minor',
    3: 'F♯ Minor',
    4: 'C♯ Minor',
    5: 'G♯ Minor',
    6: 'D♯ Minor',
    7: 'A♯ Minor',
  };
  return (mode === 'minor' ? minorNames[fifths] : majorNames[fifths]) ?? 'C Major';
}

export function buildLinkageIndex(bundle: ProjectBundle): LinkageIndex {
  const noteById = new Map<string, ScoreNote>();
  const measureByNoteId = new Map<string, ScoreMeasure>();
  const perfById = new Map<string, PerformanceNote>();
  const assignmentByPerfId = new Map<string, NoteMusicalAssignment>();
  const scoreNotesByPerfId = new Map<string, string[]>();
  const uncertainNoteIds: string[] = [];

  if (bundle.performance) {
    for (const pn of bundle.performance.notes) {
      perfById.set(pn.perfNoteId, pn);
    }
  }

  if (bundle.musicality) {
    for (const [perfId, assign] of Object.entries(bundle.musicality.noteAssignments)) {
      assignmentByPerfId.set(perfId, assign);
    }
  }

  let totalScoreNotes = 0;
  for (const measure of bundle.score.measures) {
    for (const note of measure.notes) {
      totalScoreNotes++;
      noteById.set(note.noteId, note);
      measureByNoteId.set(note.noteId, measure);

      let isUncertain = false;
      for (const pid of note.sourcePerfNoteIds) {
        let list = scoreNotesByPerfId.get(pid);
        if (!list) {
          list = [];
          scoreNotesByPerfId.set(pid, list);
        }
        list.push(note.noteId);

        const pn = perfById.get(pid);
        if (pn && pn.onsetConfidence < 0.78) {
          isUncertain = true;
        }
      }
      if (isUncertain) {
        uncertainNoteIds.push(note.noteId);
      }
    }
  }

  return {
    noteById,
    measureByNoteId,
    perfById,
    assignmentByPerfId,
    scoreNotesByPerfId,
    uncertainNoteIds,
    totalScoreNotes,
    totalPerfNotes: perfById.size,
  };
}

export function inspectNote(index: LinkageIndex, noteId: string | null): NoteInspectionDetail | null {
  if (!noteId) return null;
  const note = index.noteById.get(noteId);
  const measure = index.measureByNoteId.get(noteId);
  if (!note || !measure) return null;

  const linkedPerfNotes: PerformanceNote[] = [];
  const partnerSet = new Set<string>();

  for (const pid of note.sourcePerfNoteIds) {
    const pn = index.perfById.get(pid);
    if (pn) linkedPerfNotes.push(pn);
    const siblings = index.scoreNotesByPerfId.get(pid) ?? [];
    for (const sid of siblings) {
      if (sid !== noteId) partnerSet.add(sid);
    }
  }

  const primaryPerfNote = linkedPerfNotes[0] ?? null;
  const assignment = primaryPerfNote
    ? index.assignmentByPerfId.get(primaryPerfNote.perfNoteId) ?? null
    : null;

  return {
    note,
    measure,
    linkedPerfNotes,
    primaryPerfNote,
    assignment,
    tiedPartnerNoteIds: [...partnerSet],
    formattedPitch: formatSpelledPitch(note.pitch),
    midiNumber: primaryPerfNote?.pitchMidi ?? spelledPitchToMidi(note.pitch),
    hand: assignment?.hand ?? (note.staff === 1 ? 'RH' : 'LH'),
  };
}
