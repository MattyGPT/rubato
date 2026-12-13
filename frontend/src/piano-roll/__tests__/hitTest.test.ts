import { describe, expect, it } from 'vitest';
import { getBundledNocturneBundle } from '@/data/nocturneFixture';
import { TimeMap } from '@/audio-player';
import {
  DEFAULT_KEYBOARD_WIDTH,
  DEFAULT_LANE_HEIGHT,
  DEFAULT_RULER_HEIGHT,
  MAX_MIDI,
  MIN_MIDI,
  buildPianoRollNotes,
  getNoteRect,
  hitTestKeyboard,
  hitTestNote,
  hitTestRuler,
  isBlackKey,
  midiToNoteName,
  midiToY,
  msToX,
  synthesizeCqtBackdrop,
  xToMs,
  yToMidi,
  type PianoRollNoteItem,
  type PianoRollViewport,
} from '@/piano-roll';

const TEST_VIEWPORT: PianoRollViewport = {
  width: 900,
  height: 300,
  keyboardWidth: DEFAULT_KEYBOARD_WIDTH,
  rulerHeight: DEFAULT_RULER_HEIGHT,
  laneHeight: DEFAULT_LANE_HEIGHT,
  scrollMs: 1000,
  pxPerSec: 100,
  topMidi: 78, // F#5 at top
  rowHeight: 10,
};

describe('Piano Roll coordinate transforms & keyboard utilities', () => {
  it('identifies black/white piano keys and formats 88-key note names accurately', () => {
    expect(isBlackKey(60)).toBe(false); // C4
    expect(isBlackKey(61)).toBe(true); // C#4
    expect(isBlackKey(64)).toBe(false); // E4
    expect(isBlackKey(65)).toBe(false); // F4
    expect(isBlackKey(66)).toBe(true); // F#4
    expect(isBlackKey(21)).toBe(false); // A0
    expect(isBlackKey(108)).toBe(false); // C8

    expect(midiToNoteName(21)).toBe('A0');
    expect(midiToNoteName(60)).toBe('C4');
    expect(midiToNoteName(69)).toBe('A4');
    expect(midiToNoteName(108)).toBe('C8');
  });

  it('round-trips ms <-> X and midi <-> Y across viewport', () => {
    for (const ms of [1000, 1500, 3250, 7800]) {
      const x = msToX(ms, TEST_VIEWPORT);
      expect(xToMs(x, TEST_VIEWPORT)).toBeCloseTo(ms, 8);
    }

    // Center of each semitone row must invert exactly to the same MIDI pitch
    for (let midi = 60; midi <= 78; midi++) {
      const topY = midiToY(midi, TEST_VIEWPORT);
      expect(yToMidi(topY + 0.1, TEST_VIEWPORT)).toBe(midi);
      expect(yToMidi(topY + TEST_VIEWPORT.rowHeight * 0.5, TEST_VIEWPORT)).toBe(midi);
      expect(yToMidi(topY + TEST_VIEWPORT.rowHeight - 0.1, TEST_VIEWPORT)).toBe(midi);
    }
  });
});

describe('Piano Roll hit-testing (notes, keyboard gutter, timeline ruler)', () => {
  const sampleNotes: PianoRollNoteItem[] = [
    {
      id: 'n1',
      perfNoteId: 'pn_1',
      scoreNoteId: 'sn_1',
      onsetMs: 1500,
      offsetMs: 2500,
      effectiveOffsetMs: 2700,
      pitchMidi: 67,
      velocity: 80,
      confidence: 0.95,
      hand: 'RH',
      isLowConfidence: false,
    },
    {
      id: 'n2',
      perfNoteId: 'pn_2',
      scoreNoteId: 'sn_2',
      onsetMs: 2200,
      offsetMs: 3200,
      effectiveOffsetMs: 3200,
      pitchMidi: 67, // Overlaps n1 on same pitch between 2200..2500
      velocity: 92,
      confidence: 0.62,
      hand: 'RH',
      isLowConfidence: true,
    },
    {
      id: 'n3',
      perfNoteId: 'pn_3',
      scoreNoteId: 'sn_3',
      onsetMs: 2000,
      offsetMs: 2400,
      effectiveOffsetMs: 2400,
      pitchMidi: 60,
      velocity: 60,
      confidence: 0.91,
      hand: 'LH',
      isLowConfidence: false,
    },
  ];

  it('hits exact note interior, prioritizes topmost overlapping note, and ignores non-grid regions', () => {
    const r1 = getNoteRect(sampleNotes[0], TEST_VIEWPORT);
    // Non-overlapping section of n1
    const hit1 = hitTestNote(r1.x + 15, r1.y + r1.height / 2, sampleNotes, TEST_VIEWPORT);
    expect(hit1?.id).toBe('n1');

    // Overlapping section of n1 & n2 -> later-drawn n2 wins
    const overlapX = msToX(2350, TEST_VIEWPORT);
    const hitOverlap = hitTestNote(overlapX, r1.y + r1.height / 2, sampleNotes, TEST_VIEWPORT);
    expect(hitOverlap?.id).toBe('n2');

    // Empty pitch row returns null
    const emptyY = midiToY(72, TEST_VIEWPORT) + 5;
    expect(hitTestNote(overlapX, emptyY, sampleNotes, TEST_VIEWPORT)).toBeNull();

    // Pointer inside keyboard gutter or ruler or velocity lane returns null for note hit-test
    expect(hitTestNote(10, r1.y + 4, sampleNotes, TEST_VIEWPORT)).toBeNull();
    expect(hitTestNote(r1.x + 10, 10, sampleNotes, TEST_VIEWPORT)).toBeNull();
    expect(
      hitTestNote(r1.x + 10, TEST_VIEWPORT.height - 10, sampleNotes, TEST_VIEWPORT),
    ).toBeNull();
  });

  it('hit-tests left 88-key keyboard gutter and top timeline ruler cleanly', () => {
    const c5Y = midiToY(72, TEST_VIEWPORT) + 4;
    expect(hitTestKeyboard(20, c5Y, TEST_VIEWPORT)).toBe(72);
    expect(hitTestKeyboard(TEST_VIEWPORT.keyboardWidth + 10, c5Y, TEST_VIEWPORT)).toBeNull();
    expect(hitTestKeyboard(20, 5, TEST_VIEWPORT)).toBeNull();

    const msAt2500 = msToX(2500, TEST_VIEWPORT);
    expect(hitTestRuler(msAt2500, 12, TEST_VIEWPORT)).toBeCloseTo(2500, 5);
    expect(hitTestRuler(10, 12, TEST_VIEWPORT)).toBeNull();
    expect(hitTestRuler(msAt2500, TEST_VIEWPORT.rulerHeight + 10, TEST_VIEWPORT)).toBeNull();
  });
});

describe('buildPianoRollNotes & harmonic CQT spectrogram backdrop', () => {
  it('builds linked RH/LH notes with low-confidence flags from the Nocturne fixture', () => {
    const bundle = getBundledNocturneBundle();
    const tm = TimeMap.fromScore(bundle.score, bundle.musicality?.tempoMap);
    const notes = buildPianoRollNotes({
      performance: bundle.performance,
      musicality: bundle.musicality,
      score: bundle.score,
      timeMap: tm,
      confidenceThreshold: 0.78,
    });

    expect(notes.length).toBeGreaterThan(50);
    expect(notes.some((n) => n.hand === 'RH')).toBe(true);
    expect(notes.some((n) => n.hand === 'LH')).toBe(true);
    expect(notes.some((n) => n.scoreNoteId !== null && n.perfNoteId !== null)).toBe(true);

    // Also verifies fallback synthesis directly from ScoreDocument when performance is null
    const scoreOnly = buildPianoRollNotes({
      performance: null,
      musicality: bundle.musicality,
      score: bundle.score,
      timeMap: tm,
    });
    expect(scoreOnly.length).toBeGreaterThan(40);
    expect(scoreOnly.every((n) => n.scoreNoteId !== null)).toBe(true);
  });

  it('synthesizes normalized harmonic CQT spectrogram energy at fundamental and octave overtones', () => {
    const singleNote: PianoRollNoteItem[] = [
      {
        id: 'c4',
        perfNoteId: 'c4',
        scoreNoteId: null,
        onsetMs: 500,
        offsetMs: 1500,
        effectiveOffsetMs: 1500,
        pitchMidi: 60, // C4 -> bin 60 - 21 = 39
        velocity: 100,
        confidence: 0.99,
        hand: 'RH',
        isLowConfidence: false,
      },
    ];

    const cqt = synthesizeCqtBackdrop(singleNote, [], 0, 2000, MAX_MIDI - MIN_MIDI + 1, 80);
    expect(cqt.numBins).toBe(88);
    expect(cqt.numFrames).toBe(80);
    expect(cqt.magnitudes.length).toBe(88 * 80);

    // Frame near t = 750 ms (frame 30 of 80 across 2000ms)
    const midFrame = 30;
    const fundBin = 60 - MIN_MIDI;
    const octBin = 72 - MIN_MIDI;
    const silentBin = 24 - MIN_MIDI;

    const fundVal = cqt.magnitudes[midFrame * 88 + fundBin];
    const octVal = cqt.magnitudes[midFrame * 88 + octBin];
    const silentVal = cqt.magnitudes[midFrame * 88 + silentBin];

    expect(fundVal).toBeGreaterThan(0.5);
    expect(octVal).toBeGreaterThan(0.15);
    expect(fundVal).toBeGreaterThan(octVal);
    expect(silentVal).toBe(0);

    // Frame before onset (t = 100 ms -> frame 4) should be silent
    expect(cqt.magnitudes[4 * 88 + fundBin]).toBe(0);
  });
});
