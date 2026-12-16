import type { PerformanceNote, ScoreDocument, ScoreNote } from '@rubato/schema';
import type { TimeMap } from '@/audio-player/timeMap';
import { buildMeasureStartTickMap } from '@/audio-player/timeMap';

export interface SpatialNoteBox {
  noteId: string;
  measureNumber: number;
  headCx: number;
}

export interface SpatialMeasureBox {
  measureNumber: number;
  x: number;
  y: number;
  w: number;
  h: number;
  beatsPerMeasure: number;
}

export interface MeasurePlayheadAnchor {
  timeMs: number;
  x: number;
}

export interface MeasureTimeSpan {
  measureNumber: number;
  startTick: number;
  endTick: number;
  startMs: number;
  endMs: number;
}

/**
 * Compute exact audio millisecond boundaries [startMs, endMs] for each measure in a ScoreDocument.
 */
export function buildMeasureTimeSpans(
  score: ScoreDocument,
  timeMap: TimeMap,
): Map<number, MeasureTimeSpan> {
  const startTickMap = buildMeasureStartTickMap(score);
  const spans = new Map<number, MeasureTimeSpan>();
  for (const m of score.measures) {
    const startTick = startTickMap.get(m.measureNumber) ?? 0;
    const endTick = startTick + Math.max(60, m.durationTicks || score.ppq * 4);
    const startMs = timeMap.tickToAudioMs(startTick);
    const endMs = Math.max(startMs + 10, timeMap.tickToAudioMs(endTick));
    spans.set(m.measureNumber, {
      measureNumber: m.measureNumber,
      startTick,
      endTick,
      startMs,
      endMs,
    });
  }
  return spans;
}

/**
 * Resolve a ScoreNote's exact audio onset millisecond:
 * - Prefers linked Layer 1 PerformanceNote.onsetMs (exact acoustic recording time)
 * - Falls back to TimeMap tick->ms for hand-entered editorial notes
 */
export function resolveNoteOnsetMs(
  note: ScoreNote,
  measureStartTick: number,
  perfNoteLookup: Map<string, PerformanceNote>,
  timeMap: TimeMap,
): number {
  if (note.sourcePerfNoteIds.length > 0) {
    let earliest: number | null = null;
    for (const pid of note.sourcePerfNoteIds) {
      const pn = perfNoteLookup.get(pid);
      if (pn && Number.isFinite(pn.onsetMs)) {
        earliest = earliest === null ? pn.onsetMs : Math.min(earliest, pn.onsetMs);
      }
    }
    if (earliest !== null) {
      return earliest;
    }
  }
  return timeMap.tickToAudioMs(measureStartTick + note.onsetTick);
}

/**
 * Build a strictly time-sorted, monotonic spatial-temporal anchor chain for a single measure
 * directly from its rendered SVG notehead centers (`headCx`) and exact audio onset timestamps.
 *
 * Guarantees that at the exact millisecond each note/chord sounds, the playhead crosses
 * dead-center on its rendered notehead regardless of Clef/Key/TimeSig width or optical spacing.
 */
export function buildMeasurePlayheadAnchors(
  mBox: SpatialMeasureBox,
  measureHitBoxes: readonly SpatialNoteBox[],
  measureSpan: MeasureTimeSpan | undefined,
  noteLookup: Map<string, ScoreNote>,
  perfNoteLookup: Map<string, PerformanceNote>,
  timeMap: TimeMap,
): MeasurePlayheadAnchor[] {
  if (!measureSpan || measureHitBoxes.length === 0) {
    return [];
  }

  const rawPoints: Array<{ timeMs: number; x: number; onsetTick: number; hasPerf: boolean }> = [];
  for (const hb of measureHitBoxes) {
    const scoreNote = noteLookup.get(hb.noteId);
    if (!scoreNote) continue;
    const timeMs = resolveNoteOnsetMs(scoreNote, measureSpan.startTick, perfNoteLookup, timeMap);
    rawPoints.push({
      timeMs,
      x: hb.headCx,
      onsetTick: scoreNote.onsetTick,
      hasPerf: scoreNote.sourcePerfNoteIds.length > 0,
    });
  }

  if (rawPoints.length === 0) {
    return [];
  }

  // Sort by exact onset time, then by optical x-coordinate
  rawPoints.sort((a, b) => a.timeMs - b.timeMs || a.x - b.x);

  // Group simultaneous chord notes (within <= 4 ms, or same onsetTick when unlinked)
  const grouped: Array<{ sumTimeMs: number; sumX: number; count: number; onsetTick: number }> = [];
  for (const pt of rawPoints) {
    const last = grouped[grouped.length - 1];
    const lastAvgMs = last ? last.sumTimeMs / last.count : Number.NEGATIVE_INFINITY;
    const sameChord =
      last !== undefined &&
      (Math.abs(pt.timeMs - lastAvgMs) <= 4 || (!pt.hasPerf && pt.onsetTick === last.onsetTick));
    if (sameChord && last) {
      last.sumTimeMs += pt.timeMs;
      last.sumX += pt.x;
      last.count += 1;
    } else {
      grouped.push({
        sumTimeMs: pt.timeMs,
        sumX: pt.x,
        count: 1,
        onsetTick: pt.onsetTick,
      });
    }
  }

  const anchors: MeasurePlayheadAnchor[] = [];
  let maxXSoFar = mBox.x + 2;
  for (const g of grouped) {
    const timeMs = g.sumTimeMs / g.count;
    const avgX = g.sumX / g.count;
    // Enforce non-decreasing X so tiny micro-timing jitter in chords never jumps backwards
    const clampedX = Math.max(maxXSoFar, Math.min(mBox.x + mBox.w - 3, avgX));
    maxXSoFar = clampedX;
    anchors.push({ timeMs, x: clampedX });
  }

  // Lead-in anchor before Note 1 if audio measure start precedes first note onset
  const first = anchors[0];
  if (first && measureSpan.startMs < first.timeMs - 5) {
    const leadInX = Math.max(mBox.x + 4, first.x - Math.min(18, (first.x - mBox.x) * 0.25));
    anchors.unshift({ timeMs: measureSpan.startMs, x: leadInX });
  }

  // Right barline boundary anchor so playhead smoothly finishes the measure after the last note
  const last = anchors[anchors.length - 1];
  const rightEdgeX = Math.max(last.x, mBox.x + mBox.w - 4);
  const rightEdgeMs = Math.max(measureSpan.endMs, last.timeMs + 25);
  anchors.push({ timeMs: rightEdgeMs, x: rightEdgeX });

  return anchors;
}

/**
 * Piecewise-linearly interpolate playhead X coordinate at `currentTimeMs` using
 * rendered notehead anchors (falling back to exact quarter-note beat fraction for empty bars).
 */
export function interpolateMeasurePlayheadX(
  currentTimeMs: number,
  mBox: SpatialMeasureBox,
  anchors: readonly MeasurePlayheadAnchor[],
  fallbackBeat?: number,
): number {
  if (anchors.length === 0) {
    const beat = fallbackBeat ?? 1;
    const frac = Math.max(0, Math.min(1, (beat - 1) / Math.max(0.25, mBox.beatsPerMeasure)));
    const insetLeft = Math.min(mBox.w * 0.14, 18);
    return mBox.x + insetLeft + frac * Math.max(10, mBox.w - insetLeft - 4);
  }

  if (currentTimeMs <= anchors[0].timeMs) {
    return anchors[0].x;
  }
  const lastIdx = anchors.length - 1;
  if (currentTimeMs >= anchors[lastIdx].timeMs) {
    return anchors[lastIdx].x;
  }

  for (let i = 0; i < lastIdx; i++) {
    const a = anchors[i];
    const b = anchors[i + 1];
    if (currentTimeMs >= a.timeMs && currentTimeMs <= b.timeMs) {
      const span = b.timeMs - a.timeMs;
      if (span <= 1e-6) return b.x;
      const frac = (currentTimeMs - a.timeMs) / span;
      return a.x + frac * (b.x - a.x);
    }
  }

  return anchors[lastIdx].x;
}

/**
 * Determine which measure box on the current page owns `currentTimeMs`, preferring actual
 * rendered note anchor intervals (handling slight early pickups) and falling back to TimeMap spans.
 */
export function findActiveMeasureForTimeMs<T extends SpatialMeasureBox>(
  currentTimeMs: number,
  measureBoxes: readonly T[],
  measureSpans: Map<number, MeasureTimeSpan>,
  anchorsByMeasure: Map<number, MeasurePlayheadAnchor[]>,
  fallbackMeasureNumber?: number,
): T | null {
  if (measureBoxes.length === 0) return null;

  for (const mBox of measureBoxes) {
    const anchors = anchorsByMeasure.get(mBox.measureNumber);
    const span = measureSpans.get(mBox.measureNumber);
    const startMs =
      anchors && anchors.length > 0
        ? Math.min(anchors[0].timeMs, span?.startMs ?? anchors[0].timeMs)
        : (span?.startMs ?? Number.POSITIVE_INFINITY);
    const endMs =
      anchors && anchors.length > 0
        ? Math.max(anchors[anchors.length - 1].timeMs, span?.endMs ?? 0)
        : (span?.endMs ?? Number.NEGATIVE_INFINITY);
    if (currentTimeMs >= startMs && currentTimeMs < endMs) {
      return mBox;
    }
  }

  if (fallbackMeasureNumber !== undefined) {
    const direct = measureBoxes.find((m) => m.measureNumber === fallbackMeasureNumber);
    if (direct) return direct;
  }

  return null;
}

/**
 * Resolve which rendered MeasureBox contains a pointer coordinate `(overlayX, overlayY)`
 * in the page's normalized overlay space (`0..1000` x `0..overlayHeight`).
 * Allows gentle vertical tolerance (`padY`) so clicks on measure numbers or ledger lines
 * just above/below a grand staff still jump cleanly to that measure.
 */
export function findMeasureBoxAtPoint<T extends SpatialMeasureBox>(
  overlayX: number,
  overlayY: number,
  measureBoxes: readonly T[],
  padY: number = 14,
): T | null {
  let best: T | null = null;
  let bestDistSq = Number.POSITIVE_INFINITY;

  for (const mBox of measureBoxes) {
    if (
      overlayX >= mBox.x &&
      overlayX <= mBox.x + mBox.w &&
      overlayY >= mBox.y - padY &&
      overlayY <= mBox.y + mBox.h + padY
    ) {
      const cx = mBox.x + mBox.w * 0.5;
      const cy = mBox.y + mBox.h * 0.5;
      const distSq = (overlayX - cx) * (overlayX - cx) + (overlayY - cy) * (overlayY - cy);
      if (distSq < bestDistSq) {
        bestDistSq = distSq;
        best = mBox;
      }
    }
  }

  return best;
}
