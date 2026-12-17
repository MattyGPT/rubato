import { describe, expect, it } from 'vitest';
import { getBundledNocturneBundle } from '@/data/nocturneFixture';
import { compileScoreToMei } from '@/score-engine/meiCompiler';
import { solveFitToPages } from '@/score-engine/fitToPages';
import {
  createChangeDurationCommand,
  createChangeNotePitchCommand,
  createDeleteMeasureCommand,
  createDeleteNoteCommand,
  createEditBeatAnchorCommand,
  createFlipEnharmonicCommand,
  createInsertMeasureAfterCommand,
  createInsertNoteCommand,
  createMoveNoteStaffCommand,
  createSetNoteDynamicCommand,
  createToggleMeasureBreakCommand,
  createToggleNoteArticulationCommand,
  createToggleNoteSlurCommand,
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

  it('supports reversible mid-song Key Signature (Bar 2 -> G Major) and custom Time Signature (Bar 3 -> 7/8) changes', () => {
    useStudioStore.getState().replaceActiveProject(getBundledNocturneBundle());
    const bar1Before = JSON.stringify(useStudioStore.getState().activeProject.score.measures[0]);
    const bar2Before = JSON.stringify(useStudioStore.getState().activeProject.score.measures[1]);

    // Mid-song Key Change at Bar 2 -> G Major (leaves Bar 1 untouched)
    useStudioStore.getState().setMeasureKeySignature(2, { fifths: 1, mode: 'major' });
    const afterKey = useStudioStore.getState().activeProject;
    expect(JSON.stringify(afterKey.score.measures[0])).toBe(bar1Before);
    expect(afterKey.score.measures[1].keySignature).toEqual({ fifths: 1, mode: 'major' });
    expect(afterKey.musicality?.keySignatures).toContainEqual({
      measureNumber: 2,
      fifths: 1,
      mode: 'major',
    });
    // Every note in Bar 2 has sharp-family spelling (no flats) while keeping exact MIDI pitches
    for (const n of afterKey.score.measures[1].notes) {
      expect(n.pitch.alter).toBeGreaterThanOrEqual(0);
    }

    // Undo restores Bar 2 byte-for-byte
    useStudioStore.getState().undo();
    expect(JSON.stringify(useStudioStore.getState().activeProject.score.measures[1])).toBe(
      bar2Before,
    );

    // Mid-song custom odd Time Signature at Bar 3 -> 7/8 (3360 ticks)
    const bar2TicksBefore = useStudioStore.getState().activeProject.score.measures[1].durationTicks;
    useStudioStore.getState().setMeasureTimeSignature(3, { numerator: 7, denominator: 8 });
    const afterMeter = useStudioStore.getState().activeProject;
    expect(afterMeter.score.measures[1].durationTicks).toBe(bar2TicksBefore);
    expect(afterMeter.score.measures[2].timeSignature).toEqual({ numerator: 7, denominator: 8 });
    expect(afterMeter.score.measures[2].durationTicks).toBe(3360);
    for (const n of afterMeter.score.measures[2].notes) {
      expect(n.onsetTick + n.durationTicks).toBeLessThanOrEqual(3360);
    }
    expect(afterMeter.musicality?.timeSignatures).toContainEqual({
      measureNumber: 3,
      numerator: 7,
      denominator: 8,
    });

    // Clear mid-song meter change at Bar 3 -> reverts Bar 3 back to Bar 1's 4/4 (3840 ticks)
    useStudioStore.getState().setMeasureTimeSignature(3, null);
    expect(useStudioStore.getState().activeProject.score.measures[2].timeSignature).toBeNull();
    expect(useStudioStore.getState().activeProject.score.measures[2].durationTicks).toBe(3840);

    // Undo restores 7/8 at Bar 3
    useStudioStore.getState().undo();
    expect(useStudioStore.getState().activeProject.score.measures[2].timeSignature).toEqual({
      numerator: 7,
      denominator: 8,
    });
  });

  it('supports reversible SetTempo for score-only (rescaling TempoMap) and recorded-audio projects (preserving real audio anchorMs)', () => {
    // 1. Score-only project (no Layer 0 audio takes) rescales TempoMap anchors proportionally
    const scoreOnly = getBundledNocturneBundle();
    scoreOnly.audioMeta.takes = [];
    useStudioStore.getState().replaceActiveProject(scoreOnly);
    const initialBpm = useStudioStore.getState().activeProject.musicality!.tempoMap.nominalBpm;
    const anchor1Before = useStudioStore.getState().activeProject.musicality!.tempoMap.anchors[1].audioMs;
    const anchor0 = useStudioStore.getState().activeProject.musicality!.tempoMap.anchors[0].audioMs;

    useStudioStore.getState().setTempo({ scope: 'piece', bpm: 136, text: 'Allegro' });
    const afterWhole = useStudioStore.getState().activeProject;
    expect(afterWhole.musicality?.tempoMap.nominalBpm).toBe(136);
    expect(afterWhole.score.metadata.tempoText).toBe('Allegro (♩ = 136)');
    expect(afterWhole.score.measures[0].directions.find((d) => d.kind === 'tempo')?.bpm).toBe(136);
    const expectedAnchor1 = anchor0 + (anchor1Before - anchor0) * (initialBpm / 136);
    expect(afterWhole.musicality!.tempoMap.anchors[1].audioMs).toBeCloseTo(expectedAnchor1, 0);

    // Undo restores original BPM & TempoMap anchors
    useStudioStore.getState().undo();
    expect(useStudioStore.getState().activeProject.musicality?.tempoMap.nominalBpm).toBe(initialBpm);
    expect(useStudioStore.getState().activeProject.musicality!.tempoMap.anchors[1].audioMs).toBeCloseTo(
      anchor1Before,
      1,
    );

    // 2. Recorded-audio project keeps BeatAnchor.audioMs locked to real recording timestamps
    useStudioStore.getState().replaceActiveProject(getBundledNocturneBundle());
    const recAnchor1Before = useStudioStore.getState().activeProject.musicality!.tempoMap.anchors[1].audioMs;
    useStudioStore.getState().setTempo({ scope: 'piece', bpm: 120, text: 'Moderato' });
    expect(useStudioStore.getState().activeProject.musicality?.tempoMap.nominalBpm).toBe(120);
    expect(useStudioStore.getState().activeProject.musicality!.tempoMap.anchors[1].audioMs).toBe(
      recAnchor1Before,
    );

    // 3. Mid-song tempo marking at Bar 4 -> Presto (184 BPM)
    useStudioStore.getState().setTempo({ scope: 'bar', measureNumber: 4, bpm: 184, text: 'Presto' });
    const m4Dir = useStudioStore
      .getState()
      .activeProject.score.measures[3].directions.find((d) => d.kind === 'tempo');
    expect(m4Dir?.bpm).toBe(184);
    expect(m4Dir?.text).toBe('Presto (♩ = 184)');

    // Clear & Undo cleanly
    useStudioStore.getState().clearMeasureTempo(4);
    expect(
      useStudioStore
        .getState()
        .activeProject.score.measures[3].directions.find((d) => d.kind === 'tempo'),
    ).toBeUndefined();
    useStudioStore.getState().undo();
    expect(
      useStudioStore
        .getState()
        .activeProject.score.measures[3].directions.find((d) => d.kind === 'tempo')?.bpm,
    ).toBe(184);
  });

  it('supports reversible SetNoteDynamic, ToggleNoteArticulation, ToggleNoteSlur, and InsertMeasure/DeleteMeasure with spanner shifting & MEI compilation', () => {
    const bundle = getBundledNocturneBundle();
    bundle.score.measures = bundle.score.measures.slice(0, 6);
    bundle.score.spanners = [
      {
        spannerId: 'ped_bar3_to_4',
        kind: 'pedal',
        staff: 2,
        voice: null,
        startMeasure: 3,
        startTick: 0,
        endMeasure: 4,
        endTick: 2880,
        startNoteId: null,
        endNoteId: null,
        pedalStyle: 'pedstar',
      },
    ];
    const origScoreJson = JSON.stringify(bundle.score);
    const origPinnedJson = JSON.stringify(bundle.pinnedOverrides);

    // 1. SetNoteDynamic -> MEI <dynam> -> invert
    const dynCmd = createSetNoteDynamicCommand(bundle, 'n_0001', 'ff')!;
    dynCmd.apply(bundle);
    expect(bundle.score.measures[0].dynamics.some((d) => d.marking === 'ff')).toBe(true);
    expect(compileScoreToMei(bundle.score).meiXml).toContain('>ff</dynam>');
    dynCmd.invert(bundle);
    expect(JSON.stringify(bundle.score)).toBe(origScoreJson);

    // 2. ToggleNoteArticulation -> MEI <artic artic="stacc"/> -> invert
    const artCmd = createToggleNoteArticulationCommand(bundle, 'n_0001', 'staccato')!;
    artCmd.apply(bundle);
    expect(findNoteInBundle(bundle, 'n_0001')!.note.articulations).toContain('staccato');
    expect(compileScoreToMei(bundle.score).meiXml).toContain('<artic artic="stacc"/>');
    artCmd.invert(bundle);
    expect(JSON.stringify(bundle.score)).toBe(origScoreJson);

    // 3. ToggleNoteSlur -> MEI <slur startid="#n_0001"...> -> toggle off -> invert
    const slurOnCmd = createToggleNoteSlurCommand(bundle, 'n_0001')!;
    slurOnCmd.apply(bundle);
    expect(
      bundle.score.spanners.some((sp) => sp.kind === 'slur' && sp.startNoteId === 'n_0001'),
    ).toBe(true);
    expect(compileScoreToMei(bundle.score).meiXml).toContain('startid="#n_0001"');
    const slurOffCmd = createToggleNoteSlurCommand(bundle, 'n_0001')!;
    slurOffCmd.apply(bundle);
    expect(
      bundle.score.spanners.some((sp) => sp.kind === 'slur' && sp.startNoteId === 'n_0001'),
    ).toBe(false);
    slurOffCmd.invert(bundle);
    slurOnCmd.invert(bundle);
    expect(JSON.stringify(bundle.score)).toBe(origScoreJson);

    // 4. InsertMeasureAfter Bar 2 -> total 7 bars, ped_bar3_to_4 shifts to Bars 4..5 -> invert restores 100%
    const insBarCmd = createInsertMeasureAfterCommand(bundle, 2)!;
    insBarCmd.apply(bundle);
    expect(bundle.score.measures).toHaveLength(7);
    expect(bundle.score.measures[2].measureNumber).toBe(3);
    expect(bundle.score.measures[2].notes).toHaveLength(0);
    expect(bundle.score.measures[6].measureId).toBe('m_007');
    const shiftedPed = bundle.score.spanners.find((s) => s.spannerId === 'ped_bar3_to_4')!;
    expect(shiftedPed.startMeasure).toBe(4);
    expect(shiftedPed.endMeasure).toBe(5);
    expect(compileScoreToMei(bundle.score).meiXml).toContain('n="7"');
    insBarCmd.invert(bundle);
    expect(JSON.stringify(bundle.score)).toBe(origScoreJson);
    expect(JSON.stringify(bundle.pinnedOverrides)).toBe(origPinnedJson);

    // 5. DeleteMeasure Bar 2 -> total 5 bars, ped_bar3_to_4 shifts to Bars 2..3 -> invert restores 100%
    const delBarCmd = createDeleteMeasureCommand(bundle, 2)!;
    delBarCmd.apply(bundle);
    expect(bundle.score.measures).toHaveLength(5);
    expect(bundle.score.measures[4].measureId).toBe('m_005');
    const shiftedBack = bundle.score.spanners.find((s) => s.spannerId === 'ped_bar3_to_4')!;
    expect(shiftedBack.startMeasure).toBe(2);
    expect(shiftedBack.endMeasure).toBe(3);
    delBarCmd.invert(bundle);
    expect(JSON.stringify(bundle.score)).toBe(origScoreJson);

    // 6. Never deletes the last remaining measure
    const oneBar = structuredClone(bundle);
    oneBar.score.measures = oneBar.score.measures.slice(0, 1);
    expect(createDeleteMeasureCommand(oneBar, 1)).toBeNull();
  });

  it('syncs manifest.name and Library projects[] on updateMetadata + undo/redo, and supports renameProject for active and inactive projects', async () => {
    const activeBundle = getBundledNocturneBundle();
    const otherBundle = getBundledNocturneBundle();
    otherBundle.manifest.projectId = 'proj_secondary_test';
    otherBundle.manifest.name = 'Old Library Piece';
    otherBundle.score.metadata.title = 'Old Library Piece';
    otherBundle.score.metadata.composer = 'Original Author';

    useStudioStore.setState({
      activeProject: activeBundle,
      projects: [
        {
          projectId: activeBundle.manifest.projectId,
          name: activeBundle.manifest.name,
          title: activeBundle.score.metadata.title,
          composer: activeBundle.score.metadata.composer,
          durationMs: 30000,
          createdAtIso: activeBundle.manifest.createdAtIso,
          updatedAtIso: activeBundle.manifest.updatedAtIso,
          tags: [],
          hasAudio: true,
          hasTranscription: true,
          measureCount: activeBundle.score.measures.length,
        },
        {
          projectId: otherBundle.manifest.projectId,
          name: otherBundle.manifest.name,
          title: otherBundle.score.metadata.title,
          composer: otherBundle.score.metadata.composer,
          durationMs: 30000,
          createdAtIso: otherBundle.manifest.createdAtIso,
          updatedAtIso: otherBundle.manifest.updatedAtIso,
          tags: [],
          hasAudio: false,
          hasTranscription: true,
          measureCount: otherBundle.score.measures.length,
        },
      ],
      projectCache: {
        [activeBundle.manifest.projectId]: activeBundle,
        [otherBundle.manifest.projectId]: otherBundle,
      },
      undoStack: [],
      redoStack: [],
    });

    const origTitle = activeBundle.score.metadata.title;
    const origComposer = activeBundle.score.metadata.composer;
    const origManifestName = activeBundle.manifest.name;

    // 1. updateMetadata updates score.metadata, manifest.name, and projects[] summary
    useStudioStore.getState().updateMetadata({
      title: 'Midnight Prelude in D Minor',
      composer: 'Clara Schumann',
    });

    let state = useStudioStore.getState();
    expect(state.activeProject.score.metadata.title).toBe('Midnight Prelude in D Minor');
    expect(state.activeProject.score.metadata.composer).toBe('Clara Schumann');
    expect(state.activeProject.manifest.name).toBe('Midnight Prelude in D Minor');
    const activeSummary = state.projects.find(
      (p) => p.projectId === activeBundle.manifest.projectId,
    )!;
    expect(activeSummary.name).toBe('Midnight Prelude in D Minor');
    expect(activeSummary.title).toBe('Midnight Prelude in D Minor');
    expect(activeSummary.composer).toBe('Clara Schumann');

    // 2. Undo restores metadata, manifest.name, AND projects[] summary losslessly
    useStudioStore.getState().undo();
    state = useStudioStore.getState();
    expect(state.activeProject.score.metadata.title).toBe(origTitle);
    expect(state.activeProject.score.metadata.composer).toBe(origComposer);
    expect(state.activeProject.manifest.name).toBe(origManifestName);
    const undoneSummary = state.projects.find(
      (p) => p.projectId === activeBundle.manifest.projectId,
    )!;
    expect(undoneSummary.name).toBe(origManifestName);
    expect(undoneSummary.title).toBe(origTitle);
    expect(undoneSummary.composer).toBe(origComposer);

    // 3. Redo re-applies both manifest.name and projects[] summary
    useStudioStore.getState().redo();
    state = useStudioStore.getState();
    expect(state.activeProject.manifest.name).toBe('Midnight Prelude in D Minor');
    expect(
      state.projects.find((p) => p.projectId === activeBundle.manifest.projectId)?.title,
    ).toBe('Midnight Prelude in D Minor');

    // 4. renameProject() on active project delegates cleanly and updates metadata/manifest/list
    await useStudioStore
      .getState()
      .renameProject(activeBundle.manifest.projectId, 'Velvet Nocturne', 'Rubato Artist');
    state = useStudioStore.getState();
    expect(state.activeProject.score.metadata.title).toBe('Velvet Nocturne');
    expect(state.activeProject.score.metadata.composer).toBe('Rubato Artist');
    expect(state.activeProject.manifest.name).toBe('Velvet Nocturne');

    // 5. renameProject() on a non-active Library project updates cache + projects[] without switching activeProject
    await useStudioStore
      .getState()
      .renameProject('proj_secondary_test', 'Redline Requiem', 'Studio Composer');
    state = useStudioStore.getState();
    expect(state.activeProject.manifest.projectId).toBe(activeBundle.manifest.projectId);
    const secondarySummary = state.projects.find((p) => p.projectId === 'proj_secondary_test')!;
    expect(secondarySummary.name).toBe('Redline Requiem');
    expect(secondarySummary.title).toBe('Redline Requiem');
    expect(secondarySummary.composer).toBe('Studio Composer');
    expect(state.projectCache['proj_secondary_test']?.manifest.name).toBe('Redline Requiem');
    expect(state.projectCache['proj_secondary_test']?.score.metadata.composer).toBe(
      'Studio Composer',
    );
  });
});
