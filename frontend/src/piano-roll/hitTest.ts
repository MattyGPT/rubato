import type {
  Hand,
  MusicalityInterpretation,
  PedalControlEvent,
  PerformanceTranscription,
  ScoreDocument,
} from '@rubato/schema';
import { TimeMap, buildMeasureStartTickMap, spelledPitchToMidi } from '@/audio-player/timeMap';

export const MIN_MIDI = 21; // A0
export const MAX_MIDI = 108; // C8
export const TOTAL_KEYS = MAX_MIDI - MIN_MIDI + 1; // 88 keys

export const DEFAULT_KEYBOARD_WIDTH = 54;
export const DEFAULT_RULER_HEIGHT = 24;
export const DEFAULT_LANE_HEIGHT = 64;

const NOTE_NAMES = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'] as const;
const BLACK_KEY_PITCH_CLASSES = new Set([1, 3, 6, 8, 10]);

export function isBlackKey(midi: number): boolean {
  const pc = ((Math.round(midi) % 12) + 12) % 12;
  return BLACK_KEY_PITCH_CLASSES.has(pc);
}

export function midiToNoteName(midi: number): string {
  const rounded = Math.round(midi);
  const pc = ((rounded % 12) + 12) % 12;
  const octave = Math.floor(rounded / 12) - 1;
  return `${NOTE_NAMES[pc]}${octave}`;
}

export interface PianoRollViewport {
  width: number;
  height: number;
  keyboardWidth: number;
  rulerHeight: number;
  laneHeight: number;
  scrollMs: number;
  pxPerSec: number;
  /** Highest MIDI pitch visible at the top row of the grid (e.g., 88 = E6). */
  topMidi: number;
  /** Pixel height of a single semitone row. */
  rowHeight: number;
}

export interface PianoRollNoteItem {
  id: string;
  perfNoteId: string | null;
  scoreNoteId: string | null;
  onsetMs: number;
  offsetMs: number;
  effectiveOffsetMs: number;
  pitchMidi: number;
  velocity: number;
  confidence: number;
  hand: Hand;
  isLowConfidence: boolean;
}

export interface NoteRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CqtSpectrogramData {
  startMs: number;
  endMs: number;
  minMidi: number;
  numBins: number;
  numFrames: number;
  /** Row-major Float32Array of length numFrames * numBins, normalized [0, 1]. */
  magnitudes: Float32Array;
}

/**
 * Convert audio time in milliseconds to canvas X coordinate.
 */
export function msToX(ms: number, viewport: PianoRollViewport): number {
  return viewport.keyboardWidth + ((ms - viewport.scrollMs) / 1000) * viewport.pxPerSec;
}

/**
 * Convert canvas X coordinate to audio time in milliseconds.
 */
export function xToMs(x: number, viewport: PianoRollViewport): number {
  if (viewport.pxPerSec <= 0) return viewport.scrollMs;
  return viewport.scrollMs + ((x - viewport.keyboardWidth) / viewport.pxPerSec) * 1000;
}

/**
 * Convert MIDI pitch number to the TOP Y pixel of that pitch's row.
 */
export function midiToY(midi: number, viewport: PianoRollViewport): number {
  return viewport.rulerHeight + (viewport.topMidi - midi) * viewport.rowHeight;
}

/**
 * Convert canvas Y pixel to MIDI pitch number (exact inverse of midiToY row spans).
 */
export function yToMidi(y: number, viewport: PianoRollViewport): number {
  if (viewport.rowHeight <= 0) return viewport.topMidi;
  const rowIndex = Math.floor((y - viewport.rulerHeight) / viewport.rowHeight);
  return viewport.topMidi - rowIndex;
}

/**
 * Compute bounding rectangle of a note bar in canvas coordinates.
 */
export function getNoteRect(note: PianoRollNoteItem, viewport: PianoRollViewport): NoteRect {
  const x = msToX(note.onsetMs, viewport);
  const endX = msToX(Math.max(note.onsetMs + 20, note.offsetMs), viewport);
  const width = Math.max(4, endX - x);
  const padY = viewport.rowHeight >= 8 ? 1 : 0.5;
  const y = midiToY(note.pitchMidi, viewport) + padY;
  const height = Math.max(2, viewport.rowHeight - padY * 2);
  return { x, y, width, height };
}

/**
 * Hit-test canvas pointer (x, y) against rendered note bars.
 * Returns the topmost matching note, or null if outside grid or no note hit.
 */
export function hitTestNote(
  x: number,
  y: number,
  notes: readonly PianoRollNoteItem[],
  viewport: PianoRollViewport,
  tolerancePx: number = 2,
): PianoRollNoteItem | null {
  const gridBottom = viewport.height - viewport.laneHeight;
  if (x < viewport.keyboardWidth || y < viewport.rulerHeight || y >= gridBottom) {
    return null;
  }

  // Iterate in reverse order so later-drawn notes win on overlap
  for (let i = notes.length - 1; i >= 0; i--) {
    const note = notes[i];
    const rect = getNoteRect(note, viewport);
    if (
      x >= rect.x - tolerancePx &&
      x <= rect.x + rect.width + tolerancePx &&
      y >= rect.y - tolerancePx &&
      y <= rect.y + rect.height + tolerancePx
    ) {
      return note;
    }
  }
  return null;
}

/**
 * Hit-test the left 88-key piano keyboard gutter. Returns MIDI note (21..108) or null.
 */
export function hitTestKeyboard(
  x: number,
  y: number,
  viewport: PianoRollViewport,
): number | null {
  const gridBottom = viewport.height - viewport.laneHeight;
  if (x < 0 || x >= viewport.keyboardWidth || y < viewport.rulerHeight || y >= gridBottom) {
    return null;
  }
  const midi = yToMidi(y, viewport);
  if (midi < MIN_MIDI || midi > MAX_MIDI) return null;
  return midi;
}

/**
 * Hit-test the top timeline ruler for playhead scrubbing. Returns clamped audioMs >= 0 or null.
 */
export function hitTestRuler(
  x: number,
  y: number,
  viewport: PianoRollViewport,
): number | null {
  if (x < viewport.keyboardWidth || y < 0 || y >= viewport.rulerHeight) {
    return null;
  }
  return Math.max(0, xToMs(x, viewport));
}

export interface BuildPianoRollNotesOptions {
  performance?: PerformanceTranscription | null;
  musicality?: MusicalityInterpretation | null;
  score?: ScoreDocument | null;
  timeMap?: TimeMap | null;
  confidenceThreshold?: number;
}

/**
 * Build unified PianoRollNoteItem[] from Layer 1 PerformanceNotes (enriched with Layer 2 hand
 * assignments and Layer 3 ScoreNote IDs), or synthesize directly from Layer 3 ScoreDocument + TimeMap.
 */
export function buildPianoRollNotes(options: BuildPianoRollNotesOptions): PianoRollNoteItem[] {
  const {
    performance,
    musicality,
    score,
    confidenceThreshold = musicality?.params.confidenceThreshold ?? 0.78,
  } = options;
  const timeMap = options.timeMap ?? TimeMap.fromScore(score, musicality?.tempoMap ?? null);

  // Build perfNoteId -> first linked scoreNoteId map
  const scoreNoteByPerfId = new Map<string, { noteId: string; staff: 1 | 2 }>();
  if (score) {
    for (const measure of score.measures) {
      for (const sn of measure.notes) {
        for (const pid of sn.sourcePerfNoteIds) {
          if (!scoreNoteByPerfId.has(pid)) {
            scoreNoteByPerfId.set(pid, { noteId: sn.noteId, staff: sn.staff });
          }
        }
      }
    }
  }

  const assignments = musicality?.noteAssignments ?? {};
  const items: PianoRollNoteItem[] = [];

  if (performance && performance.notes.length > 0) {
    for (const pn of performance.notes) {
      const assign = assignments[pn.perfNoteId];
      const linkedScore = scoreNoteByPerfId.get(pn.perfNoteId);
      const hand: Hand =
        assign?.hand ??
        (linkedScore ? (linkedScore.staff === 1 ? 'RH' : 'LH') : pn.pitchMidi >= 60 ? 'RH' : 'LH');
      const confidence = Math.min(pn.onsetConfidence, pn.frameConfidence);
      const isLowConfidence =
        pn.onsetConfidence < confidenceThreshold ||
        Boolean(assign?.flags.includes('low_confidence'));

      items.push({
        id: pn.perfNoteId,
        perfNoteId: pn.perfNoteId,
        scoreNoteId: linkedScore?.noteId ?? null,
        onsetMs: pn.onsetMs,
        offsetMs: Math.max(pn.onsetMs + 25, pn.offsetMs),
        effectiveOffsetMs: Math.max(pn.offsetMs, pn.effectiveOffsetMs),
        pitchMidi: pn.pitchMidi,
        velocity: pn.velocity,
        confidence,
        hand,
        isLowConfidence,
      });
    }

    // Include manually added score notes that don't have a Layer 1 performance parent
    if (score) {
      const measureStartMap = buildMeasureStartTickMap(score);
      for (const measure of score.measures) {
        const mStart = measureStartMap.get(measure.measureNumber) ?? 0;
        for (const sn of measure.notes) {
          if (sn.sourcePerfNoteIds.length > 0 || sn.tieStop) continue;
          const onsetMs = timeMap.tickToAudioMs(mStart + sn.onsetTick);
          const offsetMs = Math.max(
            onsetMs + 40,
            timeMap.tickToAudioMs(mStart + sn.onsetTick + sn.durationTicks),
          );
          items.push({
            id: sn.noteId,
            perfNoteId: null,
            scoreNoteId: sn.noteId,
            onsetMs,
            offsetMs,
            effectiveOffsetMs: offsetMs,
            pitchMidi: spelledPitchToMidi(sn.pitch),
            velocity: sn.playbackVelocity ?? 76,
            confidence: 1.0,
            hand: sn.staff === 1 ? 'RH' : 'LH',
            isLowConfidence: false,
          });
        }
      }
    }
  } else if (score) {
    const measureStartMap = buildMeasureStartTickMap(score);
    for (const measure of score.measures) {
      const mStart = measureStartMap.get(measure.measureNumber) ?? 0;
      for (const sn of measure.notes) {
        if (sn.tieStop) continue;
        const onsetMs = timeMap.tickToAudioMs(mStart + sn.onsetTick);
        const offsetMs = Math.max(
          onsetMs + 40,
          timeMap.tickToAudioMs(mStart + sn.onsetTick + sn.durationTicks),
        );
        items.push({
          id: sn.noteId,
          perfNoteId: null,
          scoreNoteId: sn.noteId,
          onsetMs,
          offsetMs,
          effectiveOffsetMs: offsetMs,
          pitchMidi: spelledPitchToMidi(sn.pitch),
          velocity: sn.playbackVelocity ?? 76,
          confidence: 1.0,
          hand: sn.staff === 1 ? 'RH' : 'LH',
          isLowConfidence: false,
        });
      }
    }
  }

  items.sort((a, b) => a.onsetMs - b.onsetMs || a.pitchMidi - b.pitchMidi);
  return items;
}

/**
 * Synthesize a realistic harmonic-template CQT spectrogram backdrop from notes + pedal curve
 * when raw backend CQT frames are not yet loaded.
 */
export function synthesizeCqtBackdrop(
  notes: readonly PianoRollNoteItem[],
  pedalEvents: readonly PedalControlEvent[],
  startMs: number,
  endMs: number,
  numBins: number = TOTAL_KEYS,
  numFrames: number = 320,
): CqtSpectrogramData {
  const safeStart = Math.max(0, startMs);
  const safeEnd = Math.max(safeStart + 1000, endMs);
  const safeFrames = Math.max(16, Math.min(1024, Math.floor(numFrames)));
  const safeBins = Math.max(12, Math.min(TOTAL_KEYS, Math.floor(numBins)));
  const magnitudes = new Float32Array(safeFrames * safeBins);

  const durationMs = safeEnd - safeStart;
  const msPerFrame = durationMs / safeFrames;

  // Piano harmonic overtone template: [semitoneOffset, relativeAmplitude]
  const harmonics: readonly [number, number][] = [
    [0, 1.0],
    [12, 0.44],
    [19, 0.24],
    [24, 0.14],
    [28, 0.08],
    [31, 0.05],
  ];

  // Quick lookup for sustain pedal boost
  const hasPedal = pedalEvents.length > 0;

  for (const note of notes) {
    const noteEnd = Math.max(note.offsetMs, note.effectiveOffsetMs);
    if (noteEnd < safeStart || note.onsetMs > safeEnd) continue;

    const velNorm = Math.max(0.15, Math.min(1, note.velocity / 127));
    const fStart = Math.max(0, Math.floor((note.onsetMs - safeStart) / msPerFrame));
    const fEnd = Math.min(safeFrames - 1, Math.ceil((noteEnd - safeStart) / msPerFrame));
    const totalLenMs = Math.max(80, noteEnd - note.onsetMs);

    for (let f = fStart; f <= fEnd; f++) {
      const frameTimeMs = safeStart + (f + 0.5) * msPerFrame;
      const elapsed = Math.max(0, frameTimeMs - note.onsetMs);
      // Attack transient + exponential harmonic decay
      const attackBoost = elapsed < 45 ? 1.25 : 1.0;
      const decayFactor = Math.exp((-elapsed / (totalLenMs * 0.85)) * 2.1);
      const baseEnergy = velNorm * attackBoost * (0.28 + 0.72 * decayFactor);
      const rowOffset = f * safeBins;

      for (const [semiOffset, relAmp] of harmonics) {
        const targetMidi = note.pitchMidi + semiOffset;
        const bin = targetMidi - MIN_MIDI;
        if (bin < 0 || bin >= safeBins) continue;

        const contrib = baseEnergy * relAmp;
        magnitudes[rowOffset + bin] = Math.min(1, magnitudes[rowOffset + bin] + contrib);

        // Subtle CQT spectral leakage into adjacent ±1 semitone bins for smooth visual warmth
        if (bin > 0) {
          magnitudes[rowOffset + bin - 1] = Math.min(
            1,
            magnitudes[rowOffset + bin - 1] + contrib * 0.2,
          );
        }
        if (bin + 1 < safeBins) {
          magnitudes[rowOffset + bin + 1] = Math.min(
            1,
            magnitudes[rowOffset + bin + 1] + contrib * 0.2,
          );
        }
      }
    }
  }

  // Subtle sympathetic pedal shimmer floor in lower bins when sustain is down
  if (hasPedal) {
    let pIdx = 0;
    let pedalVal = 0;
    for (let f = 0; f < safeFrames; f++) {
      const t = safeStart + (f + 0.5) * msPerFrame;
      while (pIdx < pedalEvents.length && pedalEvents[pIdx].timeMs <= t) {
        if (pedalEvents[pIdx].pedalType === 'sustain') {
          pedalVal = pedalEvents[pIdx].value;
        }
        pIdx++;
      }
      if (pedalVal >= 64) {
        const shimmer = ((pedalVal - 64) / 63) * 0.05;
        const rowOffset = f * safeBins;
        for (let b = 0; b < Math.min(36, safeBins); b++) {
          magnitudes[rowOffset + b] = Math.min(1, magnitudes[rowOffset + b] + shimmer);
        }
      }
    }
  }

  return {
    startMs: safeStart,
    endMs: safeEnd,
    minMidi: MIN_MIDI,
    numBins: safeBins,
    numFrames: safeFrames,
    magnitudes,
  };
}
