import type {
  KeySignature,
  MusicalityInterpretation,
  NotatedDuration,
  PitchAlter,
  PitchStep,
  ScoreDocument,
  ScoreMeasure,
  ScoreRest,
  SpelledPitch,
  StaffNumber,
  TimeSignature,
  VoiceNumber,
} from '@rubato/schema';
import { spelledPitchToMidi } from './linkageIndex';

export interface KeySignatureOption {
  value: string;
  label: string;
  keySignature: KeySignature;
}

export interface TimeSignatureOption {
  value: string;
  label: string;
  timeSignature: TimeSignature;
}

export const MAJOR_KEY_OPTIONS: readonly KeySignatureOption[] = [
  { value: '0:major', label: 'C Major', keySignature: { fifths: 0, mode: 'major' } },
  { value: '1:major', label: 'G Major', keySignature: { fifths: 1, mode: 'major' } },
  { value: '2:major', label: 'D Major', keySignature: { fifths: 2, mode: 'major' } },
  { value: '3:major', label: 'A Major', keySignature: { fifths: 3, mode: 'major' } },
  { value: '4:major', label: 'E Major', keySignature: { fifths: 4, mode: 'major' } },
  { value: '5:major', label: 'B Major', keySignature: { fifths: 5, mode: 'major' } },
  { value: '6:major', label: 'F♯ Major', keySignature: { fifths: 6, mode: 'major' } },
  { value: '7:major', label: 'C♯ Major', keySignature: { fifths: 7, mode: 'major' } },
  { value: '-1:major', label: 'F Major', keySignature: { fifths: -1, mode: 'major' } },
  { value: '-2:major', label: 'B♭ Major', keySignature: { fifths: -2, mode: 'major' } },
  { value: '-3:major', label: 'E♭ Major', keySignature: { fifths: -3, mode: 'major' } },
  { value: '-4:major', label: 'A♭ Major', keySignature: { fifths: -4, mode: 'major' } },
  { value: '-5:major', label: 'D♭ Major', keySignature: { fifths: -5, mode: 'major' } },
  { value: '-6:major', label: 'G♭ Major', keySignature: { fifths: -6, mode: 'major' } },
  { value: '-7:major', label: 'C♭ Major', keySignature: { fifths: -7, mode: 'major' } },
] as const;

export const MINOR_KEY_OPTIONS: readonly KeySignatureOption[] = [
  { value: '0:minor', label: 'A Minor', keySignature: { fifths: 0, mode: 'minor' } },
  { value: '1:minor', label: 'E Minor', keySignature: { fifths: 1, mode: 'minor' } },
  { value: '2:minor', label: 'B Minor', keySignature: { fifths: 2, mode: 'minor' } },
  { value: '3:minor', label: 'F♯ Minor', keySignature: { fifths: 3, mode: 'minor' } },
  { value: '4:minor', label: 'C♯ Minor', keySignature: { fifths: 4, mode: 'minor' } },
  { value: '5:minor', label: 'G♯ Minor', keySignature: { fifths: 5, mode: 'minor' } },
  { value: '6:minor', label: 'D♯ Minor', keySignature: { fifths: 6, mode: 'minor' } },
  { value: '7:minor', label: 'A♯ Minor', keySignature: { fifths: 7, mode: 'minor' } },
  { value: '-1:minor', label: 'D Minor', keySignature: { fifths: -1, mode: 'minor' } },
  { value: '-2:minor', label: 'G Minor', keySignature: { fifths: -2, mode: 'minor' } },
  { value: '-3:minor', label: 'C Minor', keySignature: { fifths: -3, mode: 'minor' } },
  { value: '-4:minor', label: 'F Minor', keySignature: { fifths: -4, mode: 'minor' } },
  { value: '-5:minor', label: 'B♭ Minor', keySignature: { fifths: -5, mode: 'minor' } },
  { value: '-6:minor', label: 'E♭ Minor', keySignature: { fifths: -6, mode: 'minor' } },
  { value: '-7:minor', label: 'A♭ Minor', keySignature: { fifths: -7, mode: 'minor' } },
] as const;

export const TIME_SIGNATURE_DENOMINATORS: readonly TimeSignature['denominator'][] = [
  1, 2, 4, 8, 16, 32,
] as const;

export const TIME_SIGNATURE_OPTIONS: readonly TimeSignatureOption[] = [
  { value: '4/4', label: '4/4', timeSignature: { numerator: 4, denominator: 4 } },
  { value: '3/4', label: '3/4', timeSignature: { numerator: 3, denominator: 4 } },
  { value: '2/4', label: '2/4', timeSignature: { numerator: 2, denominator: 4 } },
  { value: '6/8', label: '6/8', timeSignature: { numerator: 6, denominator: 8 } },
  { value: '9/8', label: '9/8', timeSignature: { numerator: 9, denominator: 8 } },
  { value: '12/8', label: '12/8', timeSignature: { numerator: 12, denominator: 8 } },
  { value: '5/4', label: '5/4', timeSignature: { numerator: 5, denominator: 4 } },
  { value: '7/8', label: '7/8', timeSignature: { numerator: 7, denominator: 8 } },
  { value: '3/8', label: '3/8', timeSignature: { numerator: 3, denominator: 8 } },
  { value: '2/2', label: '2/2', timeSignature: { numerator: 2, denominator: 2 } },
] as const;

export interface TempoMarkingPreset {
  id: string;
  label: string;
  bpm: number;
}

export const TEMPO_MARKING_PRESETS: readonly TempoMarkingPreset[] = [
  { id: 'largo', label: 'Largo', bpm: 48 },
  { id: 'adagio', label: 'Adagio', bpm: 64 },
  { id: 'andante', label: 'Andante', bpm: 84 },
  { id: 'moderato', label: 'Moderato', bpm: 108 },
  { id: 'allegro', label: 'Allegro', bpm: 132 },
  { id: 'vivace', label: 'Vivace', bpm: 160 },
  { id: 'presto', label: 'Presto', bpm: 184 },
] as const;

export function clampBpm(bpm: number): number {
  if (!Number.isFinite(bpm)) return 68;
  return Math.max(20, Math.min(300, Math.round(bpm)));
}

export function getActiveTempoAtMeasure(
  score: ScoreDocument,
  musicality: MusicalityInterpretation | null | undefined,
  measureNumber: number,
): { bpm: number; text: string; hasExplicitDirection: boolean } {
  let bpm = clampBpm(musicality?.tempoMap.nominalBpm ?? 68);
  let text = score.metadata.tempoText ?? `♩ = ${bpm}`;
  let hasExplicitDirection = false;

  for (const m of score.measures) {
    const dir = m.directions.find((d) => d.kind === 'tempo');
    if (dir) {
      if (typeof dir.bpm === 'number' && Number.isFinite(dir.bpm)) {
        bpm = clampBpm(dir.bpm);
      }
      if (dir.text) {
        text = dir.text;
      }
      if (m.measureNumber === measureNumber) {
        hasExplicitDirection = true;
      }
    }
    if (m.measureNumber >= measureNumber) break;
  }

  return { bpm, text, hasExplicitDirection };
}

export function clampTimeSigNumerator(n: number): number {
  if (!Number.isFinite(n)) return 4;
  return Math.max(1, Math.min(32, Math.round(n)));
}

export function encodeKeySigValue(ks: KeySignature | null | undefined): string {
  if (!ks) return 'auto';
  return `${ks.fifths}:${ks.mode}`;
}

export function decodeKeySigValue(val: string): KeySignature | null {
  if (!val || val === 'auto') return null;
  const [fifthsStr, mode] = val.split(':');
  const fifths = Number(fifthsStr);
  if (!Number.isInteger(fifths) || fifths < -7 || fifths > 7) return null;
  if (mode !== 'major' && mode !== 'minor') return null;
  return { fifths, mode };
}

export function encodeTimeSigValue(ts: TimeSignature | null | undefined): string {
  if (!ts) return 'auto';
  return `${ts.numerator}/${ts.denominator}`;
}

export function decodeTimeSigValue(val: string): TimeSignature | null {
  if (!val || val === 'auto') return null;
  const [numStr, denStr] = val.split('/');
  const numerator = Number(numStr);
  const denominator = Number(denStr);
  if (
    !Number.isInteger(numerator) ||
    numerator < 1 ||
    numerator > 32 ||
    ![1, 2, 4, 8, 16, 32].includes(denominator)
  ) {
    return null;
  }
  return {
    numerator,
    denominator: denominator as TimeSignature['denominator'],
  };
}

export function computeMeasureDurationTicks(ts: TimeSignature, ppq = 960): number {
  return Math.round((ppq * 4 * ts.numerator) / ts.denominator);
}

const SHARP_ORDER: readonly PitchStep[] = ['F', 'C', 'G', 'D', 'A', 'E', 'B'];
const FLAT_ORDER: readonly PitchStep[] = ['B', 'E', 'A', 'D', 'G', 'C', 'F'];
const ALL_STEPS: readonly PitchStep[] = ['C', 'D', 'E', 'F', 'G', 'A', 'B'];
const STEP_SEMITONES: Record<PitchStep, number> = {
  C: 0,
  D: 2,
  E: 4,
  F: 5,
  G: 7,
  A: 9,
  B: 11,
};

const CHROMATIC_SHARP: ReadonlyArray<{ step: PitchStep; alter: PitchAlter }> = [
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

const CHROMATIC_FLAT: ReadonlyArray<{ step: PitchStep; alter: PitchAlter }> = [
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

/**
 * Deterministically respell a pitch to match a target key signature's diatonic scale
 * and sharp/flat preference while strictly preserving its exact MIDI pitch.
 */
export function respellPitchForKeySignature(
  pitch: SpelledPitch,
  fifths: number,
): SpelledPitch {
  const midi = spelledPitchToMidi(pitch);
  const pc = ((midi % 12) + 12) % 12;

  const keyAlters: Record<PitchStep, PitchAlter> = {
    C: 0,
    D: 0,
    E: 0,
    F: 0,
    G: 0,
    A: 0,
    B: 0,
  };
  if (fifths > 0) {
    for (let i = 0; i < Math.min(7, fifths); i++) {
      keyAlters[SHARP_ORDER[i]] = 1;
    }
  } else if (fifths < 0) {
    for (let i = 0; i < Math.min(7, Math.abs(fifths)); i++) {
      keyAlters[FLAT_ORDER[i]] = -1;
    }
  }

  // First check if pc belongs directly to the key's 7-note diatonic scale (handles Cb, Fb, E#, B#)
  for (const step of ALL_STEPS) {
    const alter = keyAlters[step];
    const stepPc = (((STEP_SEMITONES[step] + alter) % 12) + 12) % 12;
    if (stepPc === pc) {
      const octave = Math.floor((midi - STEP_SEMITONES[step] - alter) / 12) - 1;
      return { step, alter, octave };
    }
  }

  // Non-diatonic chromatic tone: follow key signature's accidental family
  const table = fifths < 0 ? CHROMATIC_FLAT : CHROMATIC_SHARP;
  const chosen = table[pc];
  const octave = Math.floor((midi - STEP_SEMITONES[chosen.step] - chosen.alter) / 12) - 1;
  return { step: chosen.step, alter: chosen.alter, octave };
}

/**
 * Resolve the effective KeySignature active at `measureNumber` (scanning forward from Bar 1).
 */
export function getActiveKeySignatureAtMeasure(
  measures: readonly ScoreMeasure[],
  measureNumber: number,
): KeySignature {
  let active: KeySignature = { fifths: 0, mode: 'major' };
  for (const m of measures) {
    if (m.keySignature) {
      active = m.keySignature;
    }
    if (m.measureNumber >= measureNumber) break;
  }
  return active;
}

/**
 * Resolve the effective TimeSignature active at `measureNumber` (scanning forward from Bar 1).
 */
export function getActiveTimeSignatureAtMeasure(
  measures: readonly ScoreMeasure[],
  measureNumber: number,
): TimeSignature {
  let active: TimeSignature = { numerator: 4, denominator: 4 };
  for (const m of measures) {
    if (m.timeSignature) {
      active = m.timeSignature;
    }
    if (m.measureNumber >= measureNumber) break;
  }
  return active;
}

const STANDARD_TICK_PARTS: ReadonlyArray<{
  ticks: number;
  dur: NotatedDuration;
  dots: 0 | 1 | 2;
}> = [
  { ticks: 3840, dur: 'whole', dots: 0 },
  { ticks: 2880, dur: 'half', dots: 1 },
  { ticks: 1920, dur: 'half', dots: 0 },
  { ticks: 1440, dur: 'quarter', dots: 1 },
  { ticks: 960, dur: 'quarter', dots: 0 },
  { ticks: 720, dur: 'eighth', dots: 1 },
  { ticks: 480, dur: 'eighth', dots: 0 },
  { ticks: 360, dur: '16th', dots: 1 },
  { ticks: 240, dur: '16th', dots: 0 },
  { ticks: 180, dur: '32nd', dots: 1 },
  { ticks: 120, dur: '32nd', dots: 0 },
  { ticks: 60, dur: '64th', dots: 0 },
];

export function decomposeTicksToStandard(
  totalTicks: number,
): Array<{ durationTicks: number; notatedDuration: NotatedDuration; dots: 0 | 1 | 2 }> {
  const parts: Array<{ durationTicks: number; notatedDuration: NotatedDuration; dots: 0 | 1 | 2 }> =
    [];
  let rem = Math.max(0, Math.round(totalTicks));
  while (rem >= 60) {
    let matched = false;
    for (const p of STANDARD_TICK_PARTS) {
      if (p.ticks <= rem) {
        parts.push({ durationTicks: p.ticks, notatedDuration: p.dur, dots: p.dots });
        rem -= p.ticks;
        matched = true;
        break;
      }
    }
    if (!matched) break;
  }
  return parts;
}

/**
 * Clamp/trim notes and rebuild valid standard rests inside a measure so its content
 * stays strictly within `targetTicks` for clean MEI 5.1 compilation and Verovio engraving.
 */
export function adjustMeasureNotesAndRestsForDuration(
  measure: ScoreMeasure,
  targetTicks: number,
): void {
  const safeTarget = Math.max(120, Math.round(targetTicks));
  measure.durationTicks = safeTarget;

  // Keep notes starting inside the measure; clamp any note extending past the new barline
  const keptNotes = [];
  for (const n of measure.notes) {
    if (n.onsetTick >= safeTarget) continue;
    if (n.onsetTick + n.durationTicks > safeTarget) {
      const rem = safeTarget - n.onsetTick;
      const fitted = decomposeTicksToStandard(rem)[0];
      if (!fitted) continue;
      n.durationTicks = fitted.durationTicks;
      n.notatedDuration = fitted.notatedDuration;
      n.dots = fitted.dots;
      n.tupletId = null;
    }
    keptNotes.push(n);
  }
  measure.notes = keptNotes;

  // Prune orphaned tuplets whose notes were removed or trimmed
  const activeTupletIds = new Set(keptNotes.map((n) => n.tupletId).filter(Boolean));
  measure.tuplets = measure.tuplets.filter((t) => activeTupletIds.has(t.tupletId));

  // Rebuild clean gap-filling rests for every active (staff, voice)
  const newRests: ScoreRest[] = [];
  let restSeq = 1;
  for (const staffNum of [1, 2] as StaffNumber[]) {
    const staffNotes = measure.notes.filter((n) => n.staff === staffNum);
    const voices = [...new Set(staffNotes.map((n) => n.voice))].sort((a, b) => a - b) as VoiceNumber[];
    for (const voiceNum of voices) {
      const vNotes = staffNotes
        .filter((n) => n.voice === voiceNum && !n.grace)
        .sort((a, b) => a.onsetTick - b.onsetTick);

      // Merge overlapping / chord intervals in this voice
      const intervals: Array<[number, number]> = [];
      for (const n of vNotes) {
        const start = Math.max(0, n.onsetTick);
        const end = Math.min(safeTarget, start + Math.max(60, n.durationTicks));
        if (intervals.length > 0 && start <= intervals[intervals.length - 1][1]) {
          intervals[intervals.length - 1][1] = Math.max(intervals[intervals.length - 1][1], end);
        } else {
          intervals.push([start, end]);
        }
      }

      let cursor = 0;
      for (const [start, end] of intervals) {
        if (start > cursor + 59) {
          let rTick = cursor;
          for (const part of decomposeTicksToStandard(start - cursor)) {
            newRests.push({
              restId: `r_${measure.measureNumber}_${staffNum}_${voiceNum}_${restSeq++}`,
              onsetTick: rTick,
              durationTicks: part.durationTicks,
              notatedDuration: part.notatedDuration,
              dots: part.dots,
              tupletId: null,
              staff: staffNum,
              voice: voiceNum,
            });
            rTick += part.durationTicks;
          }
        }
        cursor = Math.max(cursor, end);
      }

      if (cursor < safeTarget - 59) {
        let rTick = cursor;
        for (const part of decomposeTicksToStandard(safeTarget - cursor)) {
          newRests.push({
            restId: `r_${measure.measureNumber}_${staffNum}_${voiceNum}_${restSeq++}`,
            onsetTick: rTick,
            durationTicks: part.durationTicks,
            notatedDuration: part.notatedDuration,
            dots: part.dots,
            tupletId: null,
            staff: staffNum,
            voice: voiceNum,
          });
          rTick += part.durationTicks;
        }
      }
    }
  }
  measure.rests = newRests;
}
