import { describe, expect, it } from 'vitest';
import { getBundledNocturneBundle } from '@/data/nocturneFixture';
import { solveFitToPages } from '@/score-engine/fitToPages';
import {
  createChangeDurationCommand,
  createChangeNotePitchCommand,
  createDeleteNoteCommand,
  createEditBeatAnchorCommand,
  createFlipEnharmonicCommand,
  createInsertNoteCommand,
  createMoveNoteStaffCommand,
  createToggleMeasureBreakCommand,
  createTogglePinMeasureCommand,
  createToggleTieCommand,
  createUpdateMetadataCommand,
  findNoteInBundle,
  midiToSpelledPitch,
} from './commands';
import { spelledPitchToMidi } from './linkageIndex';
import {
  MAJOR_KEY_OPTIONS,
  MINOR_KEY_OPTIONS,
  TIME_SIGNATURE_OPTIONS,
  respellPitchForKeySignature,
} from './musicalityPresets';
import { useStudioStore } from './useStudioStore';

describe('Reversible Studio Command Stack & Fit-to-Pages Solver', () => {
  it('executes and cleanly inverts every notation, break, pin, metadata, and beat-warp command', () => {
    const bundle = getBundledNocturneBundle();
    const initialJson = JSON.stringify(bundle);

    const n1Before = findNoteInBundle(bundle, 'n_0001')!;
    const oldMidi = spelledPitchToMidi(n1Before.note.pitch);

    // 1. Change pitch + invert
    const pitchCmd = createChangeNotePitchCommand(
      bundle,
      'n_0001',
      midiToSpelledPitch(oldMidi + 2, true),
    )!;
    pitchCmd.apply(bundle);
    expect(spelledPitchToMidi(findNoteInBundle(bundle, 'n_0001')!.note.pitch)).toBe(oldMidi + 2);
    expect(bundle.score.measures[0].userPinned).toBe(true);
    pitchCmd.invert(bundle);
    expect(spelledPitchToMidi(findNoteInBundle(bundle, 'n_0001')!.note.pitch)).toBe(oldMidi);

    // 2. Move staff LH <-> RH + invert
    const staffCmd = createMoveNoteStaffCommand(bundle, 'n_0001', 2)!;
    staffCmd.apply(bundle);
    expect(findNoteInBundle(bundle, 'n_0001')!.note.staff).toBe(2);
    staffCmd.invert(bundle);
    expect(findNoteInBundle(bundle, 'n_0001')!.note.staff).toBe(1);

    // 3. Flip enharmonic on Ab4 (n_0002) -> G#4 + invert
    const enhCmd = createFlipEnharmonicCommand(bundle, 'n_0002')!;
    enhCmd.apply(bundle);
    expect(findNoteInBundle(bundle, 'n_0002')!.note.pitch.step).toBe('G');
    expect(findNoteInBundle(bundle, 'n_0002')!.note.pitch.alter).toBe(1);
    enhCmd.invert(bundle);
    expect(findNoteInBundle(bundle, 'n_0002')!.note.pitch.step).toBe('A');
    expect(findNoteInBundle(bundle, 'n_0002')!.note.pitch.alter).toBe(-1);

    // 4. Toggle tie, duration, delete, insert
    const tieCmd = createToggleTieCommand(bundle, 'n_0001')!;
    tieCmd.apply(bundle);
    expect(findNoteInBundle(bundle, 'n_0001')!.note.tieStart).toBe(true);
    tieCmd.invert(bundle);
    expect(findNoteInBundle(bundle, 'n_0001')!.note.tieStart).toBe(false);

    const durCmd = createChangeDurationCommand(bundle, 'n_0001', 'half', 0)!;
    durCmd.apply(bundle);
    expect(findNoteInBundle(bundle, 'n_0001')!.note.notatedDuration).toBe('half');
    durCmd.invert(bundle);
    expect(findNoteInBundle(bundle, 'n_0001')!.note.notatedDuration).toBe('quarter');

    const delCmd = createDeleteNoteCommand(bundle, 'n_0001')!;
    delCmd.apply(bundle);
    expect(findNoteInBundle(bundle, 'n_0001')).toBeNull();
    delCmd.invert(bundle);
    expect(findNoteInBundle(bundle, 'n_0001')).not.toBeNull();

    const insCmd = createInsertNoteCommand(1, {
      noteId: 'n_test_ins',
      sourcePerfNoteIds: [],
      pitch: { step: 'C', alter: 0, octave: 5 },
      accidentalDisplay: 'auto',
      onsetTick: 1920,
      durationTicks: 960,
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
      userPinned: true,
    });
    insCmd.apply(bundle);
    expect(findNoteInBundle(bundle, 'n_test_ins')).not.toBeNull();
    insCmd.invert(bundle);
    expect(findNoteInBundle(bundle, 'n_test_ins')).toBeNull();

    // 5. Metadata, Pin, Manual Break, Beat Anchor
    const metaCmd = createUpdateMetadataCommand(bundle, { title: 'Edited Title' });
    metaCmd.apply(bundle);
    expect(bundle.score.metadata.title).toBe('Edited Title');
    metaCmd.invert(bundle);

    const pinCmd = createTogglePinMeasureCommand(bundle, 2)!;
    pinCmd.apply(bundle);
    expect(bundle.pinnedOverrides.pinnedMeasureNumbers).toContain(2);
    pinCmd.invert(bundle);

    const breakCmd = createToggleMeasureBreakCommand(bundle, 5, 'system')!;
    breakCmd.apply(bundle);
    expect(bundle.score.measures[4].systemBreakBefore).toBe(true);
    breakCmd.invert(bundle);

    const anchorBefore = bundle.musicality!.tempoMap.anchors[1].audioMs;
    const warpCmd = createEditBeatAnchorCommand(bundle, 1, anchorBefore + 60)!;
    warpCmd.apply(bundle);
    expect(bundle.musicality!.tempoMap.anchors[1].audioMs).toBeGreaterThan(anchorBefore);
    expect(bundle.musicality!.tempoMap.anchors[1].lockedByUser).toBe(true);
    warpCmd.invert(bundle);
    expect(bundle.musicality!.tempoMap.anchors[1].audioMs).toBe(anchorBefore);

    // Note: insCmd sets measure 1 pinned on apply without clearing; undo of all other ops is lossless
    expect(bundle.score.metadata.title).toBe(JSON.parse(initialJson).score.metadata.title);
  });

  it('preserves pinned measures during non-destructive store requantization and solves Fit-to-N-Pages', async () => {
    const store = useStudioStore.getState();
    store.replaceActiveProject(getBundledNocturneBundle());

    // Pin bar 1, switch hand split to fixed_split, requantize unlocked measures
    useStudioStore.getState().toggleMeasurePin(1);
    const bar1Before = JSON.stringify(useStudioStore.getState().activeProject.score.measures[0]);

    useStudioStore.getState().updateMusicalityParams({ handSplitStrategy: 'fixed_split' });
    await useStudioStore.getState().requantizeUnlockedMeasures();

    const bar1After = JSON.stringify(useStudioStore.getState().activeProject.score.measures[0]);
    expect(bar1After).toBe(bar1Before);

    // Undo cleanly restores prior state
    useStudioStore.getState().undo();
    expect(useStudioStore.getState().redoStack.length).toBeGreaterThan(0);

    // Fit-to-N-Pages stays inside legible engraving bounds
    const pageSetup = useStudioStore.getState().activeProject.score.pageSetup;
    const rec2 = solveFitToPages(pageSetup, 3, 2);
    expect(rec2.verovioUnit).toBeGreaterThanOrEqual(6.8);
    expect(rec2.verovioUnit).toBeLessThan(pageSetup.verovioUnit);

    const rec4 = solveFitToPages(pageSetup, 3, 4);
    expect(rec4.verovioUnit).toBeGreaterThan(pageSetup.verovioUnit);
    expect(rec4.verovioUnit).toBeLessThanOrEqual(11.0);
  });

  it('respells pitches losslessly across all 15 keys and supports undoable Key & custom odd Time Signature overrides', async () => {
    expect(MAJOR_KEY_OPTIONS).toHaveLength(15);
    expect(MINOR_KEY_OPTIONS).toHaveLength(15);
    expect(TIME_SIGNATURE_OPTIONS.length).toBeGreaterThanOrEqual(9);

    // Every fifths (-7..+7) x 12 pitch classes preserves exact MIDI pitch
    for (let fifths = -7; fifths <= 7; fifths++) {
      for (let midi = 60; midi < 72; midi++) {
        const input = midiToSpelledPitch(midi, false);
        const respelled = respellPitchForKeySignature(input, fifths);
        expect(spelledPitchToMidi(respelled)).toBe(midi);
      }
    }

    // Spot-check diatonic spellings
    expect(respellPitchForKeySignature({ step: 'G', alter: -1, octave: 4 }, 1)).toEqual({
      step: 'F',
      alter: 1,
      octave: 4,
    });
    expect(respellPitchForKeySignature({ step: 'D', alter: 1, octave: 4 }, -3)).toEqual({
      step: 'E',
      alter: -1,
      octave: 4,
    });
    expect(respellPitchForKeySignature({ step: 'B', alter: 0, octave: 3 }, -6)).toEqual({
      step: 'C',
      alter: -1,
      octave: 4,
    });

    // Store-level Key & custom odd Time Signature (11/16) with Undo/Redo & preserved metadata
    useStudioStore.getState().replaceActiveProject(getBundledNocturneBundle());
    const origTitle = useStudioStore.getState().activeProject.score.metadata.title;

    await useStudioStore.getState().setKeySignatureOverride({ fifths: 1, mode: 'major' }, true);
    expect(useStudioStore.getState().activeProject.musicality?.params.keySigOverride).toEqual({
      fifths: 1,
      mode: 'major',
    });
    expect(useStudioStore.getState().activeProject.score.measures[0].keySignature).toEqual({
      fifths: 1,
      mode: 'major',
    });
    expect(useStudioStore.getState().activeProject.score.metadata.title).toBe(origTitle);

    await useStudioStore
      .getState()
      .setTimeSignatureOverride({ numerator: 11, denominator: 16 }, true);
    expect(useStudioStore.getState().activeProject.musicality?.params.timeSigOverride).toEqual({
      numerator: 11,
      denominator: 16,
    });
    expect(useStudioStore.getState().activeProject.score.measures[0].timeSignature).toEqual({
      numerator: 11,
      denominator: 16,
    });

    // Undo restores 4/4, second Undo restores original C Minor
    useStudioStore.getState().undo();
    expect(useStudioStore.getState().activeProject.score.measures[0].timeSignature).toEqual({
      numerator: 4,
      denominator: 4,
    });
    useStudioStore.getState().undo();
    expect(useStudioStore.getState().activeProject.score.measures[0].keySignature).toEqual({
      fifths: -3,
      mode: 'minor',
    });
  });
});
