import { describe, expect, it } from 'vitest';
import type { CopilotSuggestion, ProjectCommand } from '@rubato/schema';
import { getAuthToken } from '@/data/apiClient';
import { getBundledNocturneBundle } from '@/data/nocturneFixture';
import { compileScoreToMei } from '@/score-engine/meiCompiler';
import { findNoteInBundle } from './commands';
import { spelledPitchToMidi } from './linkageIndex';
import { parseOfflineCopilotCommand } from './offlineCopilot';
import { useStudioStore } from './useStudioStore';

function makeCommand(
  commandType: string,
  payload: Record<string, unknown>,
  description = commandType,
): ProjectCommand {
  return {
    commandId: `cmd_test_${Math.random().toString(36).slice(2, 7)}`,
    commandType: commandType as ProjectCommand['commandType'],
    timestampIso: '2026-12-13T00:00:00Z',
    description,
    payload,
    inversePayload: {},
    source: 'copilot',
  };
}

describe('Wave 5 Copilot Patch Application, MEI Compilation & Lossless Undo', () => {
  it('applies EVERY Copilot Accept op cleanly in one reversible command, compiles valid MEI 5.1, and reverts 100% on undo()', () => {
    const initialBundle = getBundledNocturneBundle();
    useStudioStore.getState().replaceActiveProject(initialBundle);

    const beforeScoreJson = JSON.stringify(useStudioStore.getState().activeProject.score);
    const beforeMusicalityJson = JSON.stringify(useStudioStore.getState().activeProject.musicality);
    const beforePinnedJson = JSON.stringify(useStudioStore.getState().activeProject.pinnedOverrides);

    // Inspect target notes before patch
    const note1 = findNoteInBundle(initialBundle, 'n_0001')!;
    const note2 = findNoteInBundle(initialBundle, 'n_0002')!; // Ab4 -> enharmonic G#4
    const note3 = findNoteInBundle(initialBundle, 'n_0003')!;
    expect(note1.note.staff).toBe(1);
    const note2OrigMidi = spelledPitchToMidi(note2.note.pitch);

    const suggestion: CopilotSuggestion = {
      suggestionId: 'sug_wave5_all_ops',
      scope: 'expression',
      title: 'Full Wave 5 musicality & engraving polish',
      rationale: 'Applies metadata, chords, dynamics, articulations, slurs, spanners, hand split, enharmonic respell, pitch edit, and mid-song key/meter.',
      startMeasure: 1,
      endMeasure: 4,
      status: 'pending',
      commands: [
        // 1. update_metadata
        makeCommand('update_metadata', {
          title: 'Nocturne in C Minor (Polished)',
          subtitle: 'Rubato Concert Edition',
          tempoText: 'Andante espressivo (♩ = 66)',
        }),
        // 2. apply_copilot_patch: set_tempo_text (mid-song Bar 4)
        makeCommand('apply_copilot_patch', {
          op: 'set_tempo_text',
          measureNumber: 4,
          text: 'Poco più mosso (♩ = 76)',
          bpm: 76,
        }),
        // 3. apply_copilot_patch: set_character_direction
        makeCommand('apply_copilot_patch', {
          op: 'set_character_direction',
          measureNumber: 2,
          onsetTick: 0,
          text: 'dolce e cantabile',
          staff: 1,
          placement: 'above',
        }),
        // 4. apply_copilot_patch: set_chord_symbol & refine_chord_symbol
        makeCommand('apply_copilot_patch', {
          op: 'set_chord_symbol',
          measureNumber: 2,
          onsetTick: 0,
          symbol: 'Fm9',
        }),
        makeCommand('apply_copilot_patch', {
          op: 'refine_chord_symbol',
          measureNumber: 2,
          onsetTick: 0,
          symbol: 'Fm11',
        }),
        // 5. apply_copilot_patch: add_dynamic
        makeCommand('apply_copilot_patch', {
          op: 'add_dynamic',
          measureNumber: 2,
          onsetTick: 960,
          marking: 'mp',
          staff: 1,
          placement: 'between',
        }),
        // 6. apply_copilot_patch: add_articulation
        makeCommand('apply_copilot_patch', {
          op: 'add_articulation',
          noteId: 'n_0001',
          articulation: 'tenuto',
        }),
        // 7. apply_copilot_patch: add_slur
        makeCommand('apply_copilot_patch', {
          op: 'add_slur',
          startNoteId: 'n_0001',
          endNoteId: 'n_0003',
          curvedir: 'above',
        }),
        // 8. add_spanner: slur, hairpin, pedal, octave_shift
        makeCommand('add_spanner', {
          kind: 'slur',
          startMeasure: 2,
          startTick: 0,
          endMeasure: 2,
          endTick: 1920,
          staff: 1,
        }),
        makeCommand('add_spanner', {
          kind: 'hairpin',
          hairpinForm: 'cres',
          startMeasure: 1,
          startTick: 960,
          endMeasure: 2,
          endTick: 960,
          staff: 1,
        }),
        makeCommand('add_spanner', {
          kind: 'pedal',
          pedalStyle: 'line',
          startMeasure: 2,
          startTick: 0,
          endMeasure: 2,
          endTick: 2880,
          staff: 2,
        }),
        makeCommand('add_spanner', {
          kind: 'octave_shift',
          octaveDis: 8,
          octaveDisPlace: 'above',
          startMeasure: 3,
          startTick: 0,
          endMeasure: 3,
          endTick: 1920,
          staff: 1,
        }),
        // 9. move_note_staff (RH -> LH)
        makeCommand('move_note_staff', {
          noteId: 'n_0001',
          staff: 2,
        }),
        // 10. modify_note_pitch (enharmonic respell Ab4 -> G#4 preserving MIDI pitch)
        makeCommand('modify_note_pitch', {
          noteId: 'n_0002',
          pitch: { step: 'G', alter: 1, octave: 4 },
        }),
        // 11. modify_note_pitch (explicit pitch update when user opts out of preserve_played_pitches)
        makeCommand('modify_note_pitch', {
          noteId: 'n_0003',
          pitch: { step: 'A', alter: 0, octave: note3.note.pitch.octave },
        }),
        // 12. set_measure_key_signature (mid-song Bar 2 -> D Major, 2 sharps)
        makeCommand('set_measure_key_signature', {
          measureNumber: 2,
          fifths: 2,
          mode: 'major',
        }),
        // 13. set_measure_time_signature (mid-song Bar 3 -> 7/8)
        makeCommand('set_measure_time_signature', {
          measureNumber: 3,
          numerator: 7,
          denominator: 8,
        }),
      ],
    };

    useStudioStore.setState({ copilotSuggestions: [suggestion] });
    useStudioStore.getState().acceptCopilotSuggestion('sug_wave5_all_ops');

    const after = useStudioStore.getState().activeProject;
    expect(
      useStudioStore
        .getState()
        .copilotSuggestions.find((s) => s.suggestionId === 'sug_wave5_all_ops')?.status,
    ).toBe('accepted');

    // Verify metadata
    expect(after.score.metadata.title).toBe('Nocturne in C Minor (Polished)');
    expect(after.score.metadata.subtitle).toBe('Rubato Concert Edition');
    expect(after.score.metadata.tempoText).toBe('Andante espressivo (♩ = 66)');

    // Verify mid-song tempo & character direction
    const bar4Tempo = after.score.measures[3].directions.find((d) => d.kind === 'tempo');
    expect(bar4Tempo?.text).toBe('Poco più mosso (♩ = 76)');
    expect(bar4Tempo?.bpm).toBe(76);
    expect(
      after.score.measures[1].directions.some(
        (d) => d.kind === 'expression' && d.text === 'dolce e cantabile',
      ),
    ).toBe(true);

    // Verify chord symbol refined Fm9 -> Fm11
    expect(after.score.measures[1].chordSymbols.some((c) => c.text === 'Fm11')).toBe(true);
    expect(after.score.measures[1].chordSymbols.some((c) => c.text === 'Fm9')).toBe(false);

    // Verify dynamic mp at bar 2 tick 960
    expect(
      after.score.measures[1].dynamics.some((d) => d.marking === 'mp' && d.onsetTick === 960),
    ).toBe(true);

    // Verify articulation & move_note_staff on n_0001
    const n1After = findNoteInBundle(after, 'n_0001')!;
    expect(n1After.note.articulations).toContain('tenuto');
    expect(n1After.note.staff).toBe(2);

    // Verify enharmonic respell on n_0002 preserved exact MIDI pitch
    const n2After = findNoteInBundle(after, 'n_0002')!;
    expect(n2After.note.pitch).toEqual({ step: 'G', alter: 1, octave: 4 });
    expect(spelledPitchToMidi(n2After.note.pitch)).toBe(note2OrigMidi);

    // Verify pitch update on n_0003
    const n3After = findNoteInBundle(after, 'n_0003')!;
    expect(n3After.note.pitch.step).toBe('A');
    expect(n3After.note.pitch.alter).toBe(0);

    // Verify spanners added (add_slur + 4 add_spanner ops)
    expect(after.score.spanners.length).toBeGreaterThanOrEqual(
      initialBundle.score.spanners.length + 5,
    );
    expect(
      after.score.spanners.some(
        (sp) => sp.kind === 'slur' && sp.startNoteId === 'n_0001' && sp.endNoteId === 'n_0003',
      ),
    ).toBe(true);
    expect(
      after.score.spanners.some(
        (sp) => sp.kind === 'hairpin' && sp.hairpinForm === 'cres' && sp.startMeasure === 1,
      ),
    ).toBe(true);
    expect(
      after.score.spanners.some((sp) => sp.kind === 'pedal' && sp.startMeasure === 2),
    ).toBe(true);
    expect(
      after.score.spanners.some(
        (sp) => sp.kind === 'octave_shift' && sp.octaveDis === 8 && sp.startMeasure === 3,
      ),
    ).toBe(true);

    // Verify mid-song Key (Bar 2 -> D Major) & Time Signature (Bar 3 -> 7/8)
    expect(after.score.measures[1].keySignature).toEqual({ fifths: 2, mode: 'major' });
    expect(after.score.measures[2].timeSignature).toEqual({ numerator: 7, denominator: 8 });
    expect(after.score.measures[2].durationTicks).toBe(3360);

    // Verify ScoreDocument compiles to valid MEI 5.1 XML with all newly applied engravings
    const mei = compileScoreToMei(after.score).meiXml;
    expect(mei).toContain('meiversion="5.1"');
    expect(mei).toContain('Nocturne in C Minor (Polished)');
    expect(mei).toContain('Fm11');
    expect(mei).toContain('<dynam ');
    expect(mei).toContain('>mp</dynam>');
    expect(mei).toContain('<artic artic="ten"/>');
    expect(mei).toContain('startid="#n_0001" endid="#n_0003"');
    expect(mei).toContain('<hairpin ');
    expect(mei).toContain('<pedal ');
    expect(mei).toContain('<octave ');
    expect(mei).toContain('dolce e cantabile');
    expect(mei).toContain('key.sig="2s" key.mode="major"');
    expect(mei).toContain('meter.count="7" meter.unit="8"');

    // Verify ONE undo() reverts ScoreDocument, Musicality, AND PinnedOverrides 100% cleanly!
    useStudioStore.getState().undo();
    const reverted = useStudioStore.getState().activeProject;
    expect(JSON.stringify(reverted.score)).toBe(beforeScoreJson);
    expect(JSON.stringify(reverted.musicality)).toBe(beforeMusicalityJson);
    expect(JSON.stringify(reverted.pinnedOverrides)).toBe(beforePinnedJson);
  });

  it('defaults copilotPreservePlayedPitches to true and reads window.__RUBATO_TOKEN__ in standalone app mode', () => {
    expect(useStudioStore.getState().copilotPreservePlayedPitches).toBe(true);
    useStudioStore.getState().setCopilotPreservePlayedPitches(false);
    expect(useStudioStore.getState().copilotPreservePlayedPitches).toBe(false);
    useStudioStore.getState().setCopilotPreservePlayedPitches(true);
    expect(useStudioStore.getState().copilotPreservePlayedPitches).toBe(true);

    // Verify standalone app injected token resolution in apiClient.getAuthToken()
    const g = globalThis as unknown as { window?: { __RUBATO_TOKEN__?: string } };
    const hadWindow = 'window' in g;
    const prevWindow = g.window;
    const prevToken = prevWindow?.__RUBATO_TOKEN__;
    try {
      if (!g.window) {
        g.window = {};
      }
      g.window.__RUBATO_TOKEN__ = 'standalone_ephemeral_token_wave5';
      expect(getAuthToken()).toBe('standalone_ephemeral_token_wave5');
    } finally {
      if (!hadWindow) {
        delete g.window;
      } else if (prevWindow) {
        if (prevToken === undefined) delete prevWindow.__RUBATO_TOKEN__;
        else prevWindow.__RUBATO_TOKEN__ = prevToken;
      }
    }
  });

  it('runs Built-In 100% Offline Musical Command Mode (pedal symbol at beginning, dynamics, key, 7/8 meter, chords, tempo) with Accept + Undo round-trip', async () => {
    const bundle = getBundledNocturneBundle();
    // Pre-seed a bracket pedal at Bar 1 (mirroring user Velvet Pitch recording) to prove update-without-duplication
    bundle.score.spanners = [
      {
        spannerId: 'sp_existing_bar1',
        kind: 'pedal',
        staff: 2,
        voice: null,
        startMeasure: 1,
        startTick: 0,
        endMeasure: 1,
        endTick: 2880,
        startNoteId: null,
        endNoteId: null,
        pedalStyle: 'line',
      },
    ];
    useStudioStore.getState().replaceActiveProject(bundle);
    useStudioStore.getState().updateCopilotSettings({ enabled: false, provider: 'disabled' });
    useStudioStore.setState({ copilotSuggestions: [], copilotError: null });

    const beforeScoreJson = JSON.stringify(useStudioStore.getState().activeProject.score);

    // 1. Exact user phrasing: "make there be a pedal symbol at the beginning"
    await useStudioStore
      .getState()
      .askCopilot('make there be a pedal symbol at the beginning');
    const pedSugs = useStudioStore.getState().copilotSuggestions;
    expect(pedSugs.length).toBe(1);
    expect(pedSugs[0].status).toBe('pending');
    expect(pedSugs[0].commands[0].payload.op).toBe('add_pedal');
    expect(pedSugs[0].commands[0].payload.pedalStyle).toBe('pedstar');

    // Accept updates existing bar-1 pedal in-place to pedstar (no duplicate!)
    useStudioStore.getState().acceptCopilotSuggestion(pedSugs[0].suggestionId);
    const bar1Pedals = useStudioStore
      .getState()
      .activeProject.score.spanners.filter((s) => s.kind === 'pedal' && s.startMeasure === 1);
    expect(bar1Pedals).toHaveLength(1);
    expect(bar1Pedals[0].pedalStyle).toBe('pedstar');
    expect(compileScoreToMei(useStudioStore.getState().activeProject.score).meiXml).toContain(
      'dir="down" form="pedstar"',
    );

    // Undo restores exact prior bracket state
    useStudioStore.getState().undo();
    expect(JSON.stringify(useStudioStore.getState().activeProject.score)).toBe(beforeScoreJson);

    // 2. "change time signature to 7/8 at bar 3" -> Accept + Undo
    await useStudioStore.getState().askCopilot('change time signature to 7/8 at bar 3');
    const meterSug = useStudioStore.getState().copilotSuggestions[0];
    expect(meterSug.commands[0].commandType).toBe('set_measure_time_signature');
    useStudioStore.getState().acceptCopilotSuggestion(meterSug.suggestionId);
    expect(useStudioStore.getState().activeProject.score.measures[2].timeSignature).toEqual({
      numerator: 7,
      denominator: 8,
    });
    expect(useStudioStore.getState().activeProject.score.measures[2].durationTicks).toBe(3360);
    useStudioStore.getState().undo();
    expect(useStudioStore.getState().activeProject.score.measures[2].timeSignature).toBeNull();

    // 3. "add mf at bar 2" -> Accept + Undo
    await useStudioStore.getState().askCopilot('add mf at bar 2');
    const dynSug = useStudioStore.getState().copilotSuggestions[0];
    expect(dynSug.commands[0].payload.op).toBe('add_dynamic');
    useStudioStore.getState().acceptCopilotSuggestion(dynSug.suggestionId);
    expect(
      useStudioStore
        .getState()
        .activeProject.score.measures[1].dynamics.some((d) => d.marking === 'mf'),
    ).toBe(true);
    useStudioStore.getState().undo();
    expect(JSON.stringify(useStudioStore.getState().activeProject.score)).toBe(beforeScoreJson);

    // 4. Verify remaining offline command parsers directly (key, chord, hairpin, tempo, style switch, remove)
    const proj = useStudioStore.getState().activeProject;
    expect(parseOfflineCopilotCommand('change key to G major at bar 5', proj)[0].commands[0].payload).toMatchObject({
      measureNumber: 5,
      fifths: 1,
      mode: 'major',
    });
    expect(parseOfflineCopilotCommand('add chord Cm9 at bar 1', proj)[0].commands[0].payload).toMatchObject({
      op: 'set_chord_symbol',
      measureNumber: 1,
      symbol: 'Cm9',
    });
    expect(parseOfflineCopilotCommand('add cresc from bar 1 to bar 4', proj)[0].commands[0].payload).toMatchObject({
      kind: 'hairpin',
      hairpinForm: 'cres',
      startMeasure: 1,
      endMeasure: 4,
    });
    expect(parseOfflineCopilotCommand('set tempo to 84 bpm', proj)[0].commands[0].payload).toMatchObject({
      op: 'set_tempo_text',
      measureNumber: 1,
      bpm: 84,
    });
    expect(parseOfflineCopilotCommand('use Ped. symbol for all pedals', proj)[0].commands[0].payload).toMatchObject({
      op: 'set_pedal_style',
      pedalStyle: 'pedstar',
      applyToAll: true,
    });
    expect(parseOfflineCopilotCommand('remove pedal at bar 1', proj)[0].commands[0].payload).toMatchObject({
      op: 'remove_pedal',
      measureNumber: 1,
    });

    // 5. Direct 1-click Measure Pedal button command + Undo
    useStudioStore.getState().setMeasurePedal(2, 'altpedstar');
    expect(
      useStudioStore
        .getState()
        .activeProject.score.spanners.some(
          (s) => s.kind === 'pedal' && s.startMeasure === 2 && s.pedalStyle === 'altpedstar',
        ),
    ).toBe(true);
    useStudioStore.getState().setMeasurePedal(2, null);
    expect(
      useStudioStore
        .getState()
        .activeProject.score.spanners.some((s) => s.kind === 'pedal' && s.startMeasure === 2),
    ).toBe(false);
    useStudioStore.getState().undo();
    expect(
      useStudioStore
        .getState()
        .activeProject.score.spanners.some(
          (s) => s.kind === 'pedal' && s.startMeasure === 2 && s.pedalStyle === 'altpedstar',
        ),
    ).toBe(true);
  });

  it('splits multi-bar pedal spans with "add pedal pause marks" every measure (even with irregular chords), supports chord-boundary split, reverts cleanly on undo(), and supports cancelCopilotRequest()', () => {
    const bundle = getBundledNocturneBundle();
    bundle.score.measures = bundle.score.measures.slice(0, 8);
    // Seed irregular chord symbols (like offline chord detection on Velvet Pitch) AND one giant Bar 1..8 pedal
    for (const m of bundle.score.measures) {
      m.chordSymbols = [];
    }
    bundle.score.measures[0].chordSymbols = [{ id: 'c1', onsetTick: 0, text: 'Cm', staff: 1 }];
    bundle.score.measures[2].chordSymbols = [{ id: 'c3', onsetTick: 1920, text: 'Fm', staff: 1 }];
    bundle.score.measures[5].chordSymbols = [{ id: 'c6', onsetTick: 0, text: 'G7', staff: 1 }];
    bundle.score.spanners = [
      {
        spannerId: 'sp_giant_1_to_8',
        kind: 'pedal',
        staff: 2,
        voice: null,
        startMeasure: 1,
        startTick: 0,
        endMeasure: 8,
        endTick: 3600,
        startNoteId: null,
        endNoteId: null,
        pedalStyle: 'line',
      },
    ];
    useStudioStore.getState().replaceActiveProject(bundle);
    // Even with Gemini enabled, Run Instant Offline must work instantaneously (0 ms, zero network!)
    useStudioStore.getState().updateCopilotSettings({ enabled: true, provider: 'gemini' });
    useStudioStore.setState({ copilotSuggestions: [], copilotError: null });

    const beforeScoreJson = JSON.stringify(useStudioStore.getState().activeProject.score);

    // 1. Default "add pedal pause marks" produces regular every-measure Ped. * spans despite irregular chord symbols!
    useStudioStore.getState().runOfflineCopilotCommand('add pedal pause marks');
    const pauseSugs = useStudioStore.getState().copilotSuggestions;
    expect(pauseSugs.length).toBe(1);
    expect(pauseSugs[0].commands[0].payload.op).toBe('split_pedal_pauses');
    expect(pauseSugs[0].commands[0].payload.splitMode).toBe('every_measure');

    useStudioStore.getState().acceptCopilotSuggestion(pauseSugs[0].suggestionId);
    const afterPedals = useStudioStore
      .getState()
      .activeProject.score.spanners.filter((s) => s.kind === 'pedal');
    expect(afterPedals).toHaveLength(8);
    for (let i = 0; i < 8; i++) {
      expect(afterPedals[i].startMeasure).toBe(i + 1);
      expect(afterPedals[i].startTick).toBe(0);
      expect(afterPedals[i].endMeasure).toBe(i + 1);
      expect(afterPedals[i].pedalStyle).toBe('pedstar');
      expect(afterPedals[i].endTick).toBeLessThan(bundle.score.measures[i].durationTicks);
    }

    const mei = compileScoreToMei(useStudioStore.getState().activeProject.score).meiXml;
    expect((mei.match(/dir="down" form="pedstar"/g) ?? []).length).toBe(8);
    expect((mei.match(/dir="up" form="pedstar"/g) ?? []).length).toBe(8);

    // Undo restores the single giant Bar 1..8 pedal byte-for-byte
    useStudioStore.getState().undo();
    expect(JSON.stringify(useStudioStore.getState().activeProject.score)).toBe(beforeScoreJson);

    // 2. Explicit "break pedal at chord changes" uses splitMode='chord_changes' and splits at chord boundaries
    const chordBundle = structuredClone(bundle);
    chordBundle.score.measures[2].chordSymbols = [{ id: 'c3', onsetTick: 0, text: 'Fm', staff: 1 }];
    useStudioStore.getState().replaceActiveProject(chordBundle);
    useStudioStore.setState({ copilotSuggestions: [] });
    useStudioStore.getState().runOfflineCopilotCommand('break pedal at chord changes');
    const chordSug = useStudioStore.getState().copilotSuggestions[0];
    expect(chordSug.commands[0].payload.splitMode).toBe('chord_changes');
    useStudioStore.getState().acceptCopilotSuggestion(chordSug.suggestionId);
    const chordPedals = useStudioStore
      .getState()
      .activeProject.score.spanners.filter((s) => s.kind === 'pedal');
    expect(chordPedals).toHaveLength(3);
    expect(chordPedals[0]).toMatchObject({ startMeasure: 1, endMeasure: 2, pedalStyle: 'pedstar' });
    expect(chordPedals[1]).toMatchObject({ startMeasure: 3, endMeasure: 5, pedalStyle: 'pedstar' });
    expect(chordPedals[2]).toMatchObject({ startMeasure: 6, endMeasure: 8, pedalStyle: 'pedstar' });

    // 3. Verify cancelCopilotRequest() immediately clears isCopilotBusy & notifies user
    useStudioStore.setState({ isCopilotBusy: true });
    expect(useStudioStore.getState().isCopilotBusy).toBe(true);
    useStudioStore.getState().cancelCopilotRequest();
    expect(useStudioStore.getState().isCopilotBusy).toBe(false);
    expect(useStudioStore.getState().toast?.message).toBe('Copilot request cancelled');
  });

  it('applies a multi-suggestion batch via acceptAllCopilotSuggestions() in ONE single reversible Undo step and supports target range + clearCopilotSuggestions()', () => {
    const initialBundle = getBundledNocturneBundle();
    useStudioStore.getState().replaceActiveProject(initialBundle);

    const beforeScoreJson = JSON.stringify(useStudioStore.getState().activeProject.score);
    const beforeUndoLen = useStudioStore.getState().undoStack.length;

    // Target bar range state setter
    useStudioStore.getState().setCopilotTargetRange(160, 259);
    expect(useStudioStore.getState().copilotTargetStartMeasure).toBe(160);
    expect(useStudioStore.getState().copilotTargetEndMeasure).toBe(259);
    useStudioStore.getState().setCopilotTargetRange(null, null);
    expect(useStudioStore.getState().copilotTargetStartMeasure).toBeNull();
    expect(useStudioStore.getState().copilotTargetEndMeasure).toBeNull();

    const batch: CopilotSuggestion[] = [
      {
        suggestionId: 'batch_1',
        scope: 'expression',
        title: 'Add mp at Bar 2',
        rationale: 'Soften Bar 2 entry.',
        startMeasure: 2,
        endMeasure: 2,
        status: 'pending',
        commands: [
          makeCommand('apply_copilot_patch', {
            op: 'add_dynamic',
            measureNumber: 2,
            onsetTick: 0,
            marking: 'mp',
            staff: 1,
          }),
        ],
      },
      {
        suggestionId: 'batch_2',
        scope: 'chords',
        title: 'Add Fm7 chord at Bar 3',
        rationale: 'Clarify subdominant harmony.',
        startMeasure: 3,
        endMeasure: 3,
        status: 'pending',
        commands: [
          makeCommand('apply_copilot_patch', {
            op: 'set_chord_symbol',
            measureNumber: 3,
            onsetTick: 0,
            symbol: 'Fm7',
          }),
        ],
      },
      {
        suggestionId: 'batch_3',
        scope: 'expression',
        title: 'Add espressivo at Bar 4',
        rationale: 'Phrase peak direction.',
        startMeasure: 4,
        endMeasure: 4,
        status: 'pending',
        commands: [
          makeCommand('apply_copilot_patch', {
            op: 'set_character_direction',
            measureNumber: 4,
            onsetTick: 0,
            text: 'espressivo',
            staff: 1,
          }),
        ],
      },
      {
        suggestionId: 'batch_rejected',
        scope: 'expression',
        title: 'Already rejected dynamic',
        rationale: 'Should NOT be applied by Accept All.',
        startMeasure: 5,
        endMeasure: 5,
        status: 'rejected',
        commands: [
          makeCommand('apply_copilot_patch', {
            op: 'add_dynamic',
            measureNumber: 5,
            onsetTick: 0,
            marking: 'fff',
            staff: 1,
          }),
        ],
      },
    ];

    useStudioStore.setState({
      copilotSuggestions: batch,
      copilotRejectedReasons: ['Bar 1 out of target range 160..259'],
    });

    // Apply all 3 pending suggestions in ONE Undo step
    useStudioStore.getState().acceptAllCopilotSuggestions();

    const afterState = useStudioStore.getState();
    expect(afterState.undoStack.length).toBe(beforeUndoLen + 1);
    expect(afterState.copilotSuggestions.find((s) => s.suggestionId === 'batch_1')?.status).toBe(
      'accepted',
    );
    expect(afterState.copilotSuggestions.find((s) => s.suggestionId === 'batch_2')?.status).toBe(
      'accepted',
    );
    expect(afterState.copilotSuggestions.find((s) => s.suggestionId === 'batch_3')?.status).toBe(
      'accepted',
    );
    expect(
      afterState.copilotSuggestions.find((s) => s.suggestionId === 'batch_rejected')?.status,
    ).toBe('rejected');

    const afterScore = afterState.activeProject.score;
    expect(afterScore.measures[1].dynamics.some((d) => d.marking === 'mp')).toBe(true);
    expect(afterScore.measures[2].chordSymbols.some((c) => c.text === 'Fm7')).toBe(true);
    expect(afterScore.measures[3].directions.some((d) => d.text === 'espressivo')).toBe(true);
    // Rejected suggestion must remain unapplied
    expect(afterScore.measures[4].dynamics.some((d) => d.marking === 'fff')).toBe(false);

    // Valid MEI 5.1 compilation after batch accept
    const mei = compileScoreToMei(afterScore).meiXml;
    expect(mei).toContain('Fm7');
    expect(mei).toContain('espressivo');

    // ONE single undo() reverts all 3 accepted suggestions cleanly byte-for-byte
    useStudioStore.getState().undo();
    expect(JSON.stringify(useStudioStore.getState().activeProject.score)).toBe(beforeScoreJson);

    // clearCopilotSuggestions() clears both suggestions and validator rejectedReasons
    useStudioStore.getState().clearCopilotSuggestions();
    expect(useStudioStore.getState().copilotSuggestions).toHaveLength(0);
    expect(useStudioStore.getState().copilotRejectedReasons).toHaveLength(0);
  });

  it('removes overlapping sustain pedals across a range via remove_pedal(startMeasure: 2, endMeasure: 4) and reverts cleanly on undo()', () => {
    const bundle = getBundledNocturneBundle();
    bundle.score.spanners = [
      {
        spannerId: 'ped_bar1',
        kind: 'pedal',
        staff: 2,
        voice: null,
        startMeasure: 1,
        startTick: 0,
        endMeasure: 1,
        endTick: 3600,
        startNoteId: null,
        endNoteId: null,
        pedalStyle: 'pedstar',
      },
      {
        spannerId: 'ped_bar2_3',
        kind: 'pedal',
        staff: 2,
        voice: null,
        startMeasure: 2,
        startTick: 0,
        endMeasure: 3,
        endTick: 3600,
        startNoteId: null,
        endNoteId: null,
        pedalStyle: 'pedstar',
      },
      {
        spannerId: 'ped_bar4_5',
        kind: 'pedal',
        staff: 2,
        voice: null,
        startMeasure: 4,
        startTick: 0,
        endMeasure: 5,
        endTick: 3600,
        startNoteId: null,
        endNoteId: null,
        pedalStyle: 'line',
      },
      {
        spannerId: 'ped_bar6',
        kind: 'pedal',
        staff: 2,
        voice: null,
        startMeasure: 6,
        startTick: 0,
        endMeasure: 6,
        endTick: 3600,
        startNoteId: null,
        endNoteId: null,
        pedalStyle: 'pedstar',
      },
    ];
    useStudioStore.getState().replaceActiveProject(bundle);
    const beforeScoreJson = JSON.stringify(useStudioStore.getState().activeProject.score);

    const removeSug: CopilotSuggestion = {
      suggestionId: 'sug_remove_ped_2_4',
      scope: 'expression',
      title: 'Play dry in Bars 2–4',
      rationale: 'Clear sustain pedal across Bars 2–4.',
      startMeasure: 2,
      endMeasure: 4,
      status: 'pending',
      commands: [
        makeCommand('apply_copilot_patch', {
          op: 'remove_pedal',
          startMeasure: 2,
          endMeasure: 4,
        }),
      ],
    };

    useStudioStore.setState({ copilotSuggestions: [removeSug] });
    useStudioStore.getState().acceptCopilotSuggestion('sug_remove_ped_2_4');

    const remainingIds = useStudioStore
      .getState()
      .activeProject.score.spanners.filter((s) => s.kind === 'pedal')
      .map((s) => s.spannerId);
    // Removes ped_bar2_3 and ped_bar4_5 (both overlap [2, 4]), keeps ped_bar1 and ped_bar6 untouched
    expect(remainingIds).toEqual(['ped_bar1', 'ped_bar6']);

    useStudioStore.getState().undo();
    expect(JSON.stringify(useStudioStore.getState().activeProject.score)).toBe(beforeScoreJson);
  });
});
