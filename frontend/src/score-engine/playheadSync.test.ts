import { describe, expect, it } from 'vitest';
import type { PerformanceNote, ScoreDocument, ScoreNote } from '@rubato/schema';
import { TimeMap } from '@/audio-player/timeMap';
import { getBundledNocturneBundle } from '@/data/nocturneFixture';
import {
  buildMeasurePlayheadAnchors,
  buildMeasureTimeSpans,
  findActiveMeasureForTimeMs,
  findMeasureBoxAtPoint,
  interpolateMeasurePlayheadX,
  type SpatialMeasureBox,
  type SpatialNoteBox,
} from './playheadSync';

function makeScoreNote(
  noteId: string,
  onsetTick: number,
  durationTicks: number,
  perfNoteId?: string,
): ScoreNote {
  return {
    noteId,
    sourcePerfNoteIds: perfNoteId ? [perfNoteId] : [],
    pitch: { step: 'C', alter: 0, octave: 4 },
    accidentalDisplay: 'auto',
    onsetTick,
    durationTicks,
    notatedDuration: 'quarter',
    dots: 0,
    tupletId: null,
    grace: null,
    staff: 1,
    voice: 1,
    chordGroupId: null,
    tieStart: false,
    tieStop: false,
    stemDirection: 'auto',
    articulations: [],
    fingering: null,
    playbackVelocity: 80,
    userPinned: false,
  };
}

describe('Spatial-Temporal Score Playhead Sync', () => {
  it('lands dead-center (±0.5 px) on every rendered notehead at its exact audio onsetMs despite wide Clef+Key+TimeSig inset and non-linear optical spacing', () => {
    const baseScore = getBundledNocturneBundle().score;
    const score: ScoreDocument = {
      schemaVersion: '1.0.0',
      ppq: 960,
      metadata: { ...baseScore.metadata, title: 'Sync Test' },
      pageSetup: baseScore.pageSetup,
      measures: [
        {
          measureId: 'm_001',
          measureNumber: 1,
          durationTicks: 3840,
          timeSignature: { numerator: 4, denominator: 4 },
          keySignature: { fifths: -3, mode: 'minor' },
          clefChanges: [],
          notes: [
            makeScoreNote('n1_rh', 0, 960, 'p1'),
            makeScoreNote('n1_lh', 0, 960, 'p1b'),
            makeScoreNote('n2', 960, 480, 'p2'),
            makeScoreNote('n3', 1440, 480, 'p3'),
            makeScoreNote('n4', 2880, 960, 'p4'),
          ],
          rests: [],
          tuplets: [],
          dynamics: [],
          chordSymbols: [],
          directions: [],
          barlineRight: 'single',
          systemBreakBefore: false,
          pageBreakBefore: false,
          userPinned: false,
        },
        {
          measureId: 'm_002',
          measureNumber: 2,
          durationTicks: 3360, // 7/8 = 3.5 quarter-note beats
          timeSignature: { numerator: 7, denominator: 8 },
          keySignature: null,
          clefChanges: [],
          notes: [],
          rests: [],
          tuplets: [],
          dynamics: [],
          chordSymbols: [],
          directions: [],
          barlineRight: 'final',
          systemBreakBefore: false,
          pageBreakBefore: false,
          userPinned: false,
        },
      ],
      spanners: [],
    };

    const timeMap = new TimeMap(
      {
        nominalBpm: 60,
        anchors: [
          {
            anchorId: 'a0',
            musicalBeat: 0,
            audioMs: 500, // 500 ms lead-in silence
            measureNumber: 1,
            beatInMeasure: 1,
            isDownbeat: true,
            lockedByUser: false,
          },
          {
            anchorId: 'a4',
            musicalBeat: 4,
            audioMs: 4500,
            measureNumber: 2,
            beatInMeasure: 1,
            isDownbeat: true,
            lockedByUser: false,
          },
          {
            anchorId: 'a75',
            musicalBeat: 7.5,
            audioMs: 8000,
            measureNumber: 3,
            beatInMeasure: 1,
            isDownbeat: true,
            lockedByUser: false,
          },
        ],
      },
      960,
    );

    const perfNotes: PerformanceNote[] = [
      {
        perfNoteId: 'p1',
        onsetMs: 620,
        offsetMs: 1400,
        effectiveOffsetMs: 1400,
        pitchMidi: 60,
        velocity: 84,
        onsetConfidence: 0.95,
        frameConfidence: 0.95,
        source: 'ml_amt',
      },
      {
        perfNoteId: 'p1b',
        onsetMs: 622, // Simultaneous LH chord note (within 2 ms)
        offsetMs: 1400,
        effectiveOffsetMs: 1400,
        pitchMidi: 48,
        velocity: 80,
        onsetConfidence: 0.95,
        frameConfidence: 0.95,
        source: 'ml_amt',
      },
      {
        perfNoteId: 'p2',
        onsetMs: 1580,
        offsetMs: 2050,
        effectiveOffsetMs: 2050,
        pitchMidi: 63,
        velocity: 82,
        onsetConfidence: 0.95,
        frameConfidence: 0.95,
        source: 'ml_amt',
      },
      {
        perfNoteId: 'p3',
        onsetMs: 2110,
        offsetMs: 2950,
        effectiveOffsetMs: 2950,
        pitchMidi: 67,
        velocity: 86,
        onsetConfidence: 0.95,
        frameConfidence: 0.95,
        source: 'ml_amt',
      },
      {
        perfNoteId: 'p4',
        onsetMs: 3640,
        offsetMs: 4400,
        effectiveOffsetMs: 4400,
        pitchMidi: 72,
        velocity: 90,
        onsetConfidence: 0.95,
        frameConfidence: 0.95,
        source: 'ml_amt',
      },
    ];

    const noteLookup = new Map<string, ScoreNote>();
    for (const m of score.measures) {
      for (const n of m.notes) noteLookup.set(n.noteId, n);
    }
    const perfLookup = new Map<string, PerformanceNote>();
    for (const p of perfNotes) perfLookup.set(p.perfNoteId, p);

    // Simulate Bar 1 where Clef + 3-flat Key Sig + 4/4 Time Sig consume ~42% of measure width (x=60..228!)
    // and optical spacing between beats is strongly non-linear!
    const m1Box: SpatialMeasureBox = {
      measureNumber: 1,
      x: 60,
      y: 120,
      w: 400,
      h: 110,
      beatsPerMeasure: 4,
    };
    const m2Box: SpatialMeasureBox = {
      measureNumber: 2,
      x: 460,
      y: 120,
      w: 350,
      h: 110,
      beatsPerMeasure: 3.5, // Exact quarter-note beats for 7/8
    };

    const m1HitBoxes: SpatialNoteBox[] = [
      { noteId: 'n1_rh', measureNumber: 1, headCx: 228.0 },
      { noteId: 'n1_lh', measureNumber: 1, headCx: 228.4 },
      { noteId: 'n2', measureNumber: 1, headCx: 294.5 },
      { noteId: 'n3', measureNumber: 1, headCx: 331.0 },
      { noteId: 'n4', measureNumber: 1, headCx: 412.2 },
    ];

    const spans = buildMeasureTimeSpans(score, timeMap);
    const m1Anchors = buildMeasurePlayheadAnchors(
      m1Box,
      m1HitBoxes,
      spans.get(1),
      noteLookup,
      perfLookup,
      timeMap,
    );

    // At each note's exact Layer 1 acoustic onsetMs, playhead lands dead-center (±0.5 px) on its notehead!
    expect(Math.abs(interpolateMeasurePlayheadX(621, m1Box, m1Anchors) - 228.2)).toBeLessThanOrEqual(
      0.5,
    );
    expect(Math.abs(interpolateMeasurePlayheadX(1580, m1Box, m1Anchors) - 294.5)).toBeLessThanOrEqual(
      0.5,
    );
    expect(Math.abs(interpolateMeasurePlayheadX(2110, m1Box, m1Anchors) - 331.0)).toBeLessThanOrEqual(
      0.5,
    );
    expect(Math.abs(interpolateMeasurePlayheadX(3640, m1Box, m1Anchors) - 412.2)).toBeLessThanOrEqual(
      0.5,
    );

    // Midpoint interpolation between n2 (1580ms @ 294.5) and n3 (2110ms @ 331.0) is smooth & monotonic
    const midX = interpolateMeasurePlayheadX((1580 + 2110) / 2, m1Box, m1Anchors);
    expect(midX).toBeCloseTo((294.5 + 331.0) / 2, 2);

    // Empty 7/8 measure uses exact quarter-note beats (3.5) rather than numerator (7), spanning full bar width
    const m2EndX = interpolateMeasurePlayheadX(7990, m2Box, [], 4.5);
    expect(m2EndX).toBeGreaterThan(m2Box.x + m2Box.w * 0.9);

    // Active measure finder selects Bar 1 during Bar 1 notes and Bar 2 after Bar 1 ends
    const anchorsByMeasure = new Map([[1, m1Anchors], [2, []]]);
    expect(findActiveMeasureForTimeMs(1580, [m1Box, m2Box], spans, anchorsByMeasure)?.measureNumber).toBe(1);
    expect(findActiveMeasureForTimeMs(5200, [m1Box, m2Box], spans, anchorsByMeasure)?.measureNumber).toBe(2);
  });

  it('resolves clicked MeasureBox coordinates cleanly across systems and margins', () => {
    const boxes: SpatialMeasureBox[] = [
      { measureNumber: 1, x: 60, y: 120, w: 300, h: 110, beatsPerMeasure: 4 },
      { measureNumber: 2, x: 360, y: 120, w: 280, h: 110, beatsPerMeasure: 4 },
      { measureNumber: 3, x: 640, y: 120, w: 300, h: 110, beatsPerMeasure: 4 },
      { measureNumber: 4, x: 60, y: 310, w: 300, h: 110, beatsPerMeasure: 4 },
    ];

    // Direct interior clicks
    expect(findMeasureBoxAtPoint(200, 175, boxes)?.measureNumber).toBe(1);
    expect(findMeasureBoxAtPoint(500, 150, boxes)?.measureNumber).toBe(2);
    expect(findMeasureBoxAtPoint(780, 210, boxes)?.measureNumber).toBe(3);
    expect(findMeasureBoxAtPoint(180, 360, boxes)?.measureNumber).toBe(4);

    // Clicking slightly above staff on measure number / ledger line (within 14px padY)
    expect(findMeasureBoxAtPoint(420, 110, boxes)?.measureNumber).toBe(2);

    // Clicking outside page margins or in empty whitespace between systems returns null
    expect(findMeasureBoxAtPoint(20, 175, boxes)).toBeNull();
    expect(findMeasureBoxAtPoint(200, 270, boxes)).toBeNull();
  });
});
