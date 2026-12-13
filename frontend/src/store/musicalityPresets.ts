import type {
  KeySignature,
  PitchAlter,
  PitchStep,
  SpelledPitch,
  TimeSignature,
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
