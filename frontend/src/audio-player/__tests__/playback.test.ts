import { describe, expect, it } from 'vitest';
import type { TempoMap } from '@rubato/schema';
import { getBundledNocturneBundle } from '@/data/nocturneFixture';
import {
  MAX_PEDAL_SUSTAIN_MS,
  MAX_POLYPHONY,
  PianoSynth,
  PlaybackEngine,
  TimeMap,
  TimeStretchPlayer,
  a4HzToCentsOffset,
  centsOffsetToRatio,
  computeConstantPowerGains,
  computePedalSustainedOffsetMs,
  computeWsolaLatencyMs,
  midiToFrequencyHz,
} from '@/audio-player';
import { synthesizePeaksFromPerformance } from '@/waveform';

describe('A4 micro-tuning & constant-power A/B crossfade math', () => {
  it('computes exact cents offset for 432 Hz, 440 Hz, and 444 Hz', () => {
    expect(a4HzToCentsOffset(440)).toBeCloseTo(0, 10);

    const cents432 = a4HzToCentsOffset(432);
    expect(cents432).toBeCloseTo(1200 * Math.log2(432 / 440), 10);
    expect(cents432).toBeCloseTo(-31.7666536334, 6);
    expect(centsOffsetToRatio(cents432) * 440).toBeCloseTo(432, 8);

    const cents444 = a4HzToCentsOffset(444);
    expect(cents444).toBeCloseTo(1200 * Math.log2(444 / 440), 10);
    expect(cents444).toBeCloseTo(15.667383391, 6);
    expect(centsOffsetToRatio(cents444) * 440).toBeCloseTo(444, 8);
  });

  it('computes exact MIDI pitch frequencies under custom A4 references', () => {
    expect(midiToFrequencyHz(69, 440)).toBeCloseTo(440, 10);
    expect(midiToFrequencyHz(69, 432)).toBeCloseTo(432, 10);
    expect(midiToFrequencyHz(69, 444)).toBeCloseTo(444, 10);
    expect(midiToFrequencyHz(60, 440)).toBeCloseTo(261.6255653, 5);
    expect(midiToFrequencyHz(81, 432)).toBeCloseTo(864, 8);
  });

  it('obeys constant-power equal-energy law across [0, 1] and clamps out-of-range inputs', () => {
    expect(computeConstantPowerGains(0)).toEqual({ originalGain: 1, synthGain: 0 });
    expect(computeConstantPowerGains(1)).toEqual({ originalGain: 0, synthGain: 1 });
    expect(computeConstantPowerGains(-0.5)).toEqual({ originalGain: 1, synthGain: 0 });
    expect(computeConstantPowerGains(1.8)).toEqual({ originalGain: 0, synthGain: 1 });

    const mid = computeConstantPowerGains(0.5);
    expect(mid.originalGain).toBeCloseTo(Math.SQRT1_2, 10);
    expect(mid.synthGain).toBeCloseTo(Math.SQRT1_2, 10);

    for (let i = 0; i <= 20; i++) {
      const blend = i / 20;
      const { originalGain, synthGain } = computeConstantPowerGains(blend);
      expect(originalGain * originalGain + synthGain * synthGain).toBeCloseTo(1.0, 10);
    }
  });
});

describe('TimeMap piecewise-monotonic rubato mapping', () => {
  const rubatoTempoMap: TempoMap = {
    nominalBpm: 72,
    anchors: [
      {
        anchorId: 'b0',
        musicalBeat: 0,
        audioMs: 500,
        measureNumber: 1,
        beatInMeasure: 1,
        isDownbeat: true,
        lockedByUser: true,
      },
      {
        anchorId: 'b1',
        musicalBeat: 1,
        audioMs: 1400, // 900 ms beat (~66.67 BPM)
        measureNumber: 1,
        beatInMeasure: 2,
        isDownbeat: false,
        lockedByUser: false,
      },
      {
        anchorId: 'b2',
        musicalBeat: 2,
        audioMs: 2150, // 750 ms beat (80 BPM accelerando)
        measureNumber: 1,
        beatInMeasure: 3,
        isDownbeat: false,
        lockedByUser: false,
      },
      {
        anchorId: 'b3',
        musicalBeat: 3,
        audioMs: 3150, // 1000 ms beat (60 BPM ritardando)
        measureNumber: 1,
        beatInMeasure: 4,
        isDownbeat: false,
        lockedByUser: false,
      },
      {
        anchorId: 'b4',
        musicalBeat: 4,
        audioMs: 4150, // Bar 2 downbeat
        measureNumber: 2,
        beatInMeasure: 1,
        isDownbeat: true,
        lockedByUser: false,
      },
    ],
  };

  it('round-trips tick <-> audioMs accurately across expressive rubato segments', () => {
    const tm = new TimeMap(rubatoTempoMap, 960);

    // Exact anchor positions
    expect(tm.tickToAudioMs(0)).toBeCloseTo(500, 6);
    expect(tm.tickToAudioMs(960)).toBeCloseTo(1400, 6);
    expect(tm.tickToAudioMs(1920)).toBeCloseTo(2150, 6);
    expect(tm.tickToAudioMs(2880)).toBeCloseTo(3150, 6);
    expect(tm.tickToAudioMs(3840)).toBeCloseTo(4150, 6);

    // Mid-segment and extrapolated round-trips
    const testTicks = [-480, 0, 240, 480, 960, 1440, 2400, 3360, 3840, 4800];
    for (const tick of testTicks) {
      const ms = tm.tickToAudioMs(tick);
      const backTick = tm.audioMsToTick(ms);
      expect(backTick).toBeCloseTo(tick, 6);
    }

    // Strict monotonicity check
    let prevMs = Number.NEGATIVE_INFINITY;
    for (let tick = 0; tick <= 4800; tick += 120) {
      const ms = tm.tickToAudioMs(tick);
      expect(ms).toBeGreaterThan(prevMs);
      prevMs = ms;
    }
  });

  it('computes accurate instantaneous tempo and measure/beat positions', () => {
    const tm = new TimeMap(rubatoTempoMap, 960);

    expect(tm.getTempoAtMs(950)).toBeCloseTo(60000 / 900, 4); // ~66.67 BPM
    expect(tm.getTempoAtMs(1800)).toBeCloseTo(80, 4); // 750 ms/beat = 80 BPM
    expect(tm.getTempoAtMs(2650)).toBeCloseTo(60, 4); // 1000 ms/beat = 60 BPM

    const mb1 = tm.audioMsToMeasureBeat(1775); // midpoint of beat 2..3 (1400..2150)
    expect(mb1.measureNumber).toBe(1);
    expect(mb1.beat).toBeCloseTo(2.5, 4);

    const mb2 = tm.audioMsToMeasureBeat(4150);
    expect(mb2.measureNumber).toBe(2);
    expect(mb2.beat).toBeCloseTo(1.0, 4);

    expect(tm.measureBeatToAudioMs(1, 2.5)).toBeCloseTo(1775, 4);
    expect(tm.measureBeatToAudioMs(2, 1)).toBeCloseTo(4150, 4);
  });

  it('round-trips cleanly on the real bundled Nocturne fixture TempoMap', () => {
    const bundle = getBundledNocturneBundle();
    const tm = TimeMap.fromScore(bundle.score, bundle.musicality?.tempoMap);
    expect(tm.getAnchors().length).toBeGreaterThan(16);

    const totalTicks = tm.getTotalTicks();
    for (let frac = 0; frac <= 1; frac += 0.05) {
      const tick = totalTicks * frac;
      const ms = tm.tickToAudioMs(tick);
      expect(tm.audioMsToTick(ms)).toBeCloseTo(tick, 5);
    }
  });

  it('synthesizes a valid TimeMap from ScoreDocument alone when TempoMap is missing', () => {
    const bundle = getBundledNocturneBundle();
    const tm = TimeMap.fromScore(bundle.score, null);
    expect(tm.getDurationMs()).toBeGreaterThan(10000);
    // Nocturne metadata tempoText contains "(♩ = 68)"
    expect(tm.nominalBpm).toBeCloseTo(68, 2);
    expect(tm.tickToAudioMs(960)).toBeCloseTo(60000 / 68, 3);
  });
});

describe('PianoSynth, TimeStretchPlayer & PlaybackEngine headless behavior', () => {
  it('tracks PianoSynth A4 tuning cents, CC64 sustain, and RH/LH solo/mute mix', () => {
    const synth = new PianoSynth(null);
    expect(synth.getReferenceA4Hz()).toBe(440);
    expect(synth.getCentsOffset()).toBeCloseTo(0, 8);

    synth.setReferenceA4Hz(439.2);
    expect(synth.getReferenceA4Hz()).toBeCloseTo(439.2, 6);
    expect(synth.getCentsOffset()).toBeCloseTo(a4HzToCentsOffset(439.2), 8);

    synth.setSustainPedal(100);
    expect(synth.isSustainDown()).toBe(true);
    synth.setSustainPedal(20);
    expect(synth.isSustainDown()).toBe(false);

    // RH/LH mix matrix
    expect(synth.getEffectiveHandGains()).toEqual({ rhGain: 1, lhGain: 1 });
    synth.setHandMix({ lhMuted: true });
    expect(synth.getEffectiveHandGains()).toEqual({ rhGain: 1, lhGain: 0 });
    synth.setHandMix({ lhMuted: false, rhSolo: true });
    expect(synth.getEffectiveHandGains()).toEqual({ rhGain: 1, lhGain: 0 });
    synth.setHandMix({ rhSolo: false, lhSolo: true });
    expect(synth.getEffectiveHandGains()).toEqual({ rhGain: 0, lhGain: 1 });

    // Synth master volume boost (0.0 .. 2.5)
    expect(synth.getMasterGain()).toBe(1.0);
    synth.setMasterGain(1.75);
    expect(synth.getMasterGain()).toBeCloseTo(1.75, 6);
    synth.setMasterGain(5.0);
    expect(synth.getMasterGain()).toBe(2.5);
    synth.setMasterGain(-1.0);
    expect(synth.getMasterGain()).toBe(0);

    synth.dispose();
  });

  it('computes explicit WSOLA algorithmic latency and clamps playback rates', () => {
    expect(computeWsolaLatencyMs(48000, 2048)).toBeCloseTo((1024 / 48000) * 1000, 6);
    expect(computeWsolaLatencyMs(44100, 2048)).toBeCloseTo((1024 / 44100) * 1000, 6);

    const stretcher = new TimeStretchPlayer(null);
    stretcher.setPlaybackRate(0.1);
    expect(stretcher.getPlaybackRate()).toBe(0.25);
    stretcher.setPlaybackRate(5.0);
    expect(stretcher.getPlaybackRate()).toBe(2.0);
    stretcher.setPlaybackRate(0.75);
    expect(stretcher.getPlaybackRate()).toBe(0.75);
    expect(stretcher.hasAudio()).toBe(false);
    expect(stretcher.getLatencyMs()).toBe(0);
    stretcher.dispose();
  });

  it('loads the Nocturne bundle, synchronizes transport/A4/AB/seek/activeNotes, and notifies subscribers', () => {
    const bundle = getBundledNocturneBundle();
    const engine = new PlaybackEngine(null);
    const states: ReturnType<PlaybackEngine['getState']>[] = [];
    const unsubscribe = engine.subscribe((s) => states.push(s));

    engine.loadProject(bundle);
    const initial = engine.getState();

    expect(initial.durationMs).toBeGreaterThan(20000);
    expect(initial.detectedA4Hz).toBeCloseTo(439.2, 2);
    expect(initial.activeA4Hz).toBeCloseTo(439.2, 2);
    expect(engine.getScheduledNotes().length).toBeGreaterThan(50);

    // Toggle A4 tuning sync off -> 440 Hz, back on -> 439.2 Hz
    engine.setTuneToRecording(false);
    expect(engine.getState().activeA4Hz).toBe(440);
    engine.setTuneToRecording(true);
    expect(engine.getState().activeA4Hz).toBeCloseTo(439.2, 2);

    // Constant-power A/B flip
    expect(engine.getState().abBlend).toBe(1.0);
    expect(engine.flipAB()).toBe(0.0);
    expect(engine.getState().abBlend).toBe(0.0);
    expect(engine.flipAB()).toBe(1.0);

    // Seek by score tick & inspect active notes at Bar 1 Beat 1
    engine.seekTick(0);
    const firstBarMs = engine.getTimeMap().tickToAudioMs(0);
    expect(engine.getCurrentTimeMs()).toBeCloseTo(firstBarMs, 3);
    expect(engine.getCurrentMeasureBeat().measureNumber).toBe(1);

    // Active notes right after first note onset (~600ms)
    const active = engine.getActiveNotes(600);
    expect(active.length).toBeGreaterThan(0);

    // Loop & playback rate controls
    engine.setLoop(true, 1000, 5000);
    engine.setPlaybackRate(0.75);
    expect(engine.getState().loopEnabled).toBe(true);
    expect(engine.getState().loopStartMs).toBe(1000);
    expect(engine.getState().loopEndMs).toBe(5000);
    expect(engine.getState().playbackRate).toBe(0.75);

    // Start & stop cleanly in headless mode
    engine.play();
    expect(engine.getState().isPlaying).toBe(true);
    engine.stop();
    expect(engine.getState().isPlaying).toBe(false);
    expect(engine.getCurrentTimeMs()).toBe(1000); // stops to loopStartMs when loop enabled

    expect(states.length).toBeGreaterThan(5);
    unsubscribe();
    engine.dispose();
  });

  it('synthesizes normalized waveform peaks from Layer 1 performance notes', () => {
    const bundle = getBundledNocturneBundle();
    expect(bundle.performance).toBeTruthy();
    const peaks = synthesizePeaksFromPerformance(
      bundle.performance!,
      bundle.audioMeta.takes[0]?.durationMs ?? 30000,
      400,
    );
    expect(peaks.length).toBe(400);
    let maxPeak = 0;
    for (let i = 0; i < peaks.length; i++) {
      expect(peaks[i]).toBeGreaterThanOrEqual(0);
      expect(peaks[i]).toBeLessThanOrEqual(1);
      if (peaks[i] > maxPeak) maxPeak = peaks[i];
    }
    expect(maxPeak).toBeGreaterThan(0.8);
  });

  it('recovers cleanly across React 19 StrictMode mount -> unmount (dispose) -> remount lifecycle', async () => {
    const bundle = getBundledNocturneBundle();
    let engineRef: PlaybackEngine | null = null;
    let observedPlaying = false;

    const mountEffect = () => {
      const engine = new PlaybackEngine(null);
      engineRef = engine;
      engine.loadProject(bundle);
      const unsub = engine.subscribe((st) => {
        observedPlaying = st.isPlaying;
      });
      return () => {
        unsub();
        engine.dispose();
        if (engineRef === engine) {
          engineRef = null;
        }
      };
    };

    // Simulated StrictMode mount #1 -> unmount #1
    const cleanup1 = mountEffect();
    const firstEngine = engineRef!;
    expect(firstEngine.isDisposed()).toBe(false);
    cleanup1();
    expect(firstEngine.isDisposed()).toBe(true);
    expect(engineRef).toBeNull();

    // Disposed engine must ignore play()
    firstEngine.play();
    expect(firstEngine.getState().isPlaying).toBe(false);

    // Simulated StrictMode remount #2
    const cleanup2 = mountEffect();
    const liveEngine = engineRef!;
    expect(liveEngine).not.toBe(firstEngine);
    expect(liveEngine.isDisposed()).toBe(false);

    liveEngine.play();
    expect(liveEngine.getState().isPlaying).toBe(true);
    expect(observedPlaying).toBe(true);

    await new Promise((r) => setTimeout(r, 80));
    expect(liveEngine.getCurrentTimeMs()).toBeGreaterThan(30);

    liveEngine.stop();
    expect(liveEngine.getState().isPlaying).toBe(false);
    expect(liveEngine.getCurrentTimeMs()).toBe(0);
    cleanup2();
  });

  it('resumes a suspended AudioContext on play(), re-anchors to hardware clock, and keeps synth audible without FLAC', async () => {
    const bundle = getBundledNocturneBundle();

    // Minimal mock AudioContext starting in browser autoplay-suspended state
    let ctxState: AudioContextState = 'suspended';
    let ctxTime = 0;
    let resumeResolve: (() => void) | null = null;
    let resumeCalls = 0;

    const makeParam = (initial = 1) => ({
      value: initial,
      setValueAtTime: () => {},
      setTargetAtTime: () => {},
      linearRampToValueAtTime: () => {},
      exponentialRampToValueAtTime: () => {},
      cancelScheduledValues: () => {},
    });
    const makeNode = () => ({
      connect: () => {},
      disconnect: () => {},
    });

    const mockCtx = {
      get state() {
        return ctxState;
      },
      get currentTime() {
        return ctxTime;
      },
      sampleRate: 48000,
      destination: makeNode(),
      resume: () => {
        resumeCalls++;
        return new Promise<void>((resolve) => {
          resumeResolve = () => {
            ctxState = 'running';
            ctxTime = 0.05;
            resolve();
          };
        });
      },
      close: () => {
        ctxState = 'closed';
        return Promise.resolve();
      },
      createGain: () => ({ ...makeNode(), gain: makeParam(1) }),
      createBiquadFilter: () => ({
        ...makeNode(),
        type: 'lowpass',
        frequency: makeParam(1000),
        Q: makeParam(1),
        gain: makeParam(0),
      }),
      createDynamicsCompressor: () => ({
        ...makeNode(),
        threshold: makeParam(-10),
        knee: makeParam(14),
        ratio: makeParam(3.5),
        attack: makeParam(0.004),
        release: makeParam(0.14),
      }),
      createStereoPanner: () => ({ ...makeNode(), pan: makeParam(0) }),
      createDelay: () => ({ ...makeNode(), delayTime: makeParam(0) }),
      createConvolver: () => ({ ...makeNode(), buffer: null }),
      createPeriodicWave: () => ({}),
      createBuffer: (ch: number, len: number, sr: number) => ({
        numberOfChannels: ch,
        length: len,
        sampleRate: sr,
        duration: len / sr,
        getChannelData: () => new Float32Array(len),
      }),
      createBufferSource: () => ({
        ...makeNode(),
        buffer: null,
        playbackRate: makeParam(1),
        loop: false,
        loopStart: 0,
        loopEnd: 0,
        start: () => {},
        stop: () => {},
      }),
      createOscillator: () => ({
        ...makeNode(),
        type: 'sine',
        frequency: makeParam(440),
        detune: makeParam(0),
        setPeriodicWave: () => {},
        start: () => {},
        stop: () => {},
      }),
    } as unknown as AudioContext;

    const engine = new PlaybackEngine(mockCtx);
    engine.loadProject(bundle);

    // Without original FLAC loaded, flipping A/B to 0.0 must still keep Synth audible
    engine.setAbBlend(0.0);
    expect(engine.getState().hasOriginalAudio).toBe(false);
    expect(engine.getEffectiveGains()).toEqual({ originalGain: 0, synthGain: 1 });

    // Play while AudioContext is suspended
    engine.play();
    expect(resumeCalls).toBe(1);
    expect(engine.getState().isPlaying).toBe(true);

    // Simulate browser resolving AudioContext.resume() and hardware clock advancing 0.6s
    resumeResolve!();
    await Promise.resolve();
    await Promise.resolve();
    ctxTime = 0.65;

    expect(engine.getCurrentTimeMs()).toBeCloseTo(600, 0);

    engine.stop();
    expect(engine.getState().isPlaying).toBe(false);
    expect(engine.getCurrentTimeMs()).toBe(0);
    engine.dispose();
  });

  it('reflects edited ScoreNote pitch/hand and skips deleted ScoreNotes while keeping exact Layer 1 audio onsetMs', () => {
    const bundle = structuredClone(getBundledNocturneBundle());
    const firstNote = bundle.score.measures[0].notes[0];
    const secondNote = bundle.score.measures[0].notes[1];
    const firstPerfId = firstNote.sourcePerfNoteIds[0];
    const secondPerfId = secondNote.sourcePerfNoteIds[0];
    const origPerf = bundle.performance!.notes.find((n) => n.perfNoteId === firstPerfId)!;

    // Edit first note pitch to C6 (MIDI 84) & move to LH (staff 2), and delete second note from score
    firstNote.pitch = { step: 'C', alter: 0, octave: 6 };
    firstNote.staff = 2;
    bundle.score.measures[0].notes.splice(1, 1);

    const engine = new PlaybackEngine(null);
    engine.loadProject(bundle);
    const scheduled = engine.getScheduledNotes();

    const firstScheduled = scheduled.find((n) => n.perfNoteId === firstPerfId);
    expect(firstScheduled).toBeDefined();
    expect(firstScheduled!.pitchMidi).toBe(84);
    expect(firstScheduled!.hand).toBe('LH');
    expect(firstScheduled!.onsetMs).toBe(origPerf.onsetMs);

    // Deleted score note is skipped from synth scheduling
    expect(scheduled.find((n) => n.perfNoteId === secondPerfId)).toBeUndefined();
    engine.dispose();
  });

  it('sustains synth notes across ScoreSpanner(kind="pedal"), restores dry release on removal, and clamps same-pitch re-strike', () => {
    // 1. Pure computePedalSustainedOffsetMs math
    expect(MAX_PEDAL_SUSTAIN_MS).toBe(2600);
    const spans = [{ startMs: 0, endMs: 2200 }];
    // Quarter note 0..500ms sustained to 2200ms lift
    expect(computePedalSustainedOffsetMs(0, 500, spans)).toBe(2200);
    // Clean pedal sustain cap at onsetMs + 2600ms prevents muddy harmonies
    expect(
      computePedalSustainedOffsetMs(100, 600, [{ startMs: 0, endMs: 20_000 }]),
    ).toBe(100 + MAX_PEDAL_SUSTAIN_MS);
    // Re-striking the same pitch at 1500ms trims the previous sustained voice to 1485ms
    expect(computePedalSustainedOffsetMs(0, 500, spans, 1500)).toBe(1485);
    // Note releasing outside any pedal span stays crisp dry
    expect(computePedalSustainedOffsetMs(2300, 2700, spans)).toBe(2700);

    // 2. End-to-end PlaybackEngine score-authoritative pedal spans (Bar 1 -> Bar 2 lift)
    const bundle = structuredClone(getBundledNocturneBundle());
    bundle.performance = null; // Score-only synthetic playback via TimeMap
    bundle.score.measures = bundle.score.measures.slice(0, 2);
    // Place two notes in Bar 1: C4 quarter at beat 1 (tick 0..960), and re-struck C4 at beat 3 (tick 1920..2880), plus G4 at beat 1 (tick 0..960)
    bundle.score.measures[0].notes = [
      {
        noteId: 'n_c4_1',
        sourcePerfNoteIds: [],
        pitch: { step: 'C', alter: 0, octave: 4 },
        accidentalDisplay: 'auto',
        onsetTick: 0,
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
        playbackVelocity: 84,
        userPinned: false,
      },
      {
        noteId: 'n_g4_1',
        sourcePerfNoteIds: [],
        pitch: { step: 'G', alter: 0, octave: 4 },
        accidentalDisplay: 'auto',
        onsetTick: 0,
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
        playbackVelocity: 84,
        userPinned: false,
      },
      {
        noteId: 'n_c4_2',
        sourcePerfNoteIds: [],
        pitch: { step: 'C', alter: 0, octave: 4 },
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
        playbackVelocity: 84,
        userPinned: false,
      },
    ];
    bundle.score.measures[1].notes = [];
    bundle.score.spanners = [
      {
        spannerId: 'ped_bar1_to_bar2',
        kind: 'pedal',
        staff: 2,
        voice: null,
        startMeasure: 1,
        startTick: 0,
        endMeasure: 2,
        endTick: 1920,
        startNoteId: null,
        endNoteId: null,
        pedalStyle: 'pedstar',
      },
    ];

    const engine = new PlaybackEngine(null);
    engine.loadProject(bundle);

    const pedalSpans = engine.getPedalSpansMs();
    expect(pedalSpans).toHaveLength(1);
    const liftMs = pedalSpans[0].endMs;
    expect(liftMs).toBeGreaterThan(2000);

    const schedWithPedal = engine.getScheduledNotes();
    const g4Pedaled = schedWithPedal.find((n) => n.scoreNoteIds.includes('n_g4_1'))!;
    const c4First = schedWithPedal.find((n) => n.scoreNoteIds.includes('n_c4_1'))!;
    const c4Second = schedWithPedal.find((n) => n.scoreNoteIds.includes('n_c4_2'))!;

    // G4 (not re-struck) sustains up to min(liftMs, onsetMs + MAX_PEDAL_SUSTAIN_MS)
    expect(g4Pedaled.effectiveOffsetMs).toBeCloseTo(
      Math.min(liftMs, g4Pedaled.onsetMs + MAX_PEDAL_SUSTAIN_MS),
      1,
    );
    expect(g4Pedaled.effectiveOffsetMs).toBeGreaterThan(g4Pedaled.offsetMs + 1000);

    // First C4 is cleanly trimmed 15 ms before the second C4 re-strike while pedal is down
    expect(c4First.effectiveOffsetMs).toBeCloseTo(c4Second.onsetMs - 15, 1);
    // Second C4 sustains up to min(liftMs, onsetMs + MAX_PEDAL_SUSTAIN_MS)
    expect(c4Second.effectiveOffsetMs).toBeCloseTo(
      Math.min(liftMs, c4Second.onsetMs + MAX_PEDAL_SUSTAIN_MS),
      1,
    );

    // 3. Removing the ScoreSpanner returns every note immediately to its crisp dry offsetMs
    bundle.score.spanners = [];
    engine.loadProject(bundle);
    expect(engine.getPedalSpansMs()).toHaveLength(0);
    const schedDry = engine.getScheduledNotes();
    const g4Dry = schedDry.find((n) => n.scoreNoteIds.includes('n_g4_1'))!;
    const c4FirstDry = schedDry.find((n) => n.scoreNoteIds.includes('n_c4_1'))!;
    const c4SecondDry = schedDry.find((n) => n.scoreNoteIds.includes('n_c4_2'))!;
    expect(g4Dry.effectiveOffsetMs).toBeCloseTo(g4Dry.offsetMs, 1);
    expect(c4FirstDry.effectiveOffsetMs).toBeCloseTo(c4FirstDry.offsetMs, 1);
    expect(c4SecondDry.effectiveOffsetMs).toBeCloseTo(c4SecondDry.offsetMs, 1);

    engine.dispose();
  });

  it('handles a 260-measure / 2,600-note dense pedaled score in < 50 ms across 200 scheduler ticks and enforces <= 24 active voices with zero per-voice biquads', () => {
    // Reusable running mock AudioContext with controllable hardware clock
    let ctxTime = 0;
    let biquadCount = 0;
    const makeParam = (initial = 1) => ({
      value: initial,
      setValueAtTime: () => {},
      setTargetAtTime: () => {},
      linearRampToValueAtTime: () => {},
      exponentialRampToValueAtTime: () => {},
      cancelScheduledValues: () => {},
    });
    const makeNode = () => ({
      connect: () => {},
      disconnect: () => {},
    });
    const mockCtx = {
      state: 'running' as AudioContextState,
      get currentTime() {
        return ctxTime;
      },
      sampleRate: 48000,
      destination: makeNode(),
      resume: () => Promise.resolve(),
      close: () => Promise.resolve(),
      createGain: () => ({ ...makeNode(), gain: makeParam(1) }),
      createBiquadFilter: () => {
        biquadCount++;
        return {
          ...makeNode(),
          type: 'lowpass',
          frequency: makeParam(1000),
          Q: makeParam(1),
          gain: makeParam(0),
        };
      },
      createDynamicsCompressor: () => ({
        ...makeNode(),
        threshold: makeParam(-6),
        knee: makeParam(10),
        ratio: makeParam(6),
        attack: makeParam(0.002),
        release: makeParam(0.12),
      }),
      createStereoPanner: () => ({ ...makeNode(), pan: makeParam(0) }),
      createDelay: () => ({ ...makeNode(), delayTime: makeParam(0) }),
      createConvolver: () => ({ ...makeNode(), buffer: null }),
      createPeriodicWave: () => ({}),
      createBuffer: (ch: number, len: number, sr: number) => ({
        numberOfChannels: ch,
        length: len,
        sampleRate: sr,
        duration: len / sr,
        getChannelData: () => new Float32Array(len),
      }),
      createBufferSource: () => ({
        ...makeNode(),
        buffer: null,
        playbackRate: makeParam(1),
        loop: false,
        loopStart: 0,
        loopEnd: 0,
        start: () => {},
        stop: () => {},
      }),
      createOscillator: () => ({
        ...makeNode(),
        type: 'sine',
        frequency: makeParam(440),
        detune: makeParam(0),
        onended: null as (() => void) | null,
        setPeriodicWave: () => {},
        start: () => {},
        stop: () => {},
      }),
    } as unknown as AudioContext;

    // 1. Direct PianoSynth polyphony cap test: 200 sustained notes under active pedal + 200 future-released notes
    const synth = new PianoSynth(mockCtx);
    const masterBusBiquads = biquadCount;
    synth.setSustainPedal(127, 0);
    let maxObservedVoices = 0;
    for (let i = 0; i < 200; i++) {
      const key = `sustained_${i}`;
      const startSec = i * 0.015;
      ctxTime = startSec;
      synth.noteOn(key, 36 + (i % 60), 86, i % 2 === 0 ? 'RH' : 'LH', startSec, 5.5);
      synth.noteOff(key, startSec + 0.12, false); // Held by CC64 pedal
      maxObservedVoices = Math.max(maxObservedVoices, synth.getActiveVoiceCount());
    }
    expect(maxObservedVoices).toBeLessThanOrEqual(MAX_POLYPHONY);
    expect(synth.getActiveVoiceCount()).toBeLessThanOrEqual(24);
    // Zero per-voice BiquadFilterNode allocations across 200 notes (only static master-bus soundboard EQ)
    expect(biquadCount).toBe(masterBusBiquads);

    // Also test PlaybackEngine's exact scheduling pattern: noteOn + future ignoreSustain=true noteOff
    synth.allNotesOff(true);
    ctxTime = 10;
    for (let i = 0; i < 200; i++) {
      const key = `sched_${i}`;
      const startSec = 10 + i * 0.01;
      synth.noteOn(key, 36 + (i % 60), 90, i % 2 === 0 ? 'RH' : 'LH', startSec, 6.0);
      synth.noteOff(key, startSec + 6.0, true);
      expect(synth.getActiveVoiceCount()).toBeLessThanOrEqual(24);
    }
    expect(biquadCount).toBe(masterBusBiquads);
    synth.dispose();

    // Verify allNotesOff() cancels future gain automation & stops oscillators even when
    // a voice already had a future pre-scheduled noteOff(key, futureSec, true)
    let cancelCalls = 0;
    const stopTimes: number[] = [];
    const trackingCtx = {
      ...mockCtx,
      get currentTime() {
        return ctxTime;
      },
      createGain: () => ({
        ...makeNode(),
        gain: {
          ...makeParam(1),
          cancelScheduledValues: () => {
            cancelCalls++;
          },
        },
      }),
      createOscillator: () => ({
        ...makeNode(),
        type: 'sine',
        frequency: makeParam(440),
        detune: makeParam(0),
        onended: null as (() => void) | null,
        setPeriodicWave: () => {},
        start: () => {},
        stop: (when?: number) => {
          if (typeof when === 'number') stopTimes.push(when);
        },
      }),
    } as unknown as AudioContext;
    ctxTime = 2.0;
    const stopSynth = new PianoSynth(trackingCtx);
    stopSynth.noteOn('pedaled_note', 60, 88, 'RH', 2.0, 6.0);
    stopSynth.noteOff('pedaled_note', 8.0, true); // pre-scheduled 6s in the future
    const cancelsBeforeStop = cancelCalls;
    const stopsBeforeStop = stopTimes.length;
    ctxTime = 2.5;
    stopSynth.allNotesOff(false);
    expect(stopSynth.getActiveVoiceCount()).toBe(0);
    // Must cancel the future 8.0s gain ramp and re-stop all active voice oscillators (body + shimmer = 2) near 2.5s
    expect(cancelCalls).toBeGreaterThan(cancelsBeforeStop);
    expect(stopTimes.length).toBeGreaterThanOrEqual(stopsBeforeStop + 2);
    const recentStops = stopTimes.slice(stopsBeforeStop);
    for (const st of recentStops) {
      expect(st).toBeLessThan(3.0);
    }
    stopSynth.dispose();

    // 2. Synthesize a 260-measure / 2,600-note dense pedaled ProjectBundle (like Velvet Pitch)
    const baseBundle = structuredClone(getBundledNocturneBundle());
    const ppq = 960;
    const measureTicks = ppq * 4;
    const numMeasures = 260;
    const notesPerMeasure = 10; // 2,600 total notes
    const pitches: Array<{ step: 'C' | 'D' | 'E' | 'F' | 'G' | 'A' | 'B'; alter: 0 | -1; octave: number }> = [
      { step: 'C', alter: 0, octave: 3 },
      { step: 'G', alter: 0, octave: 3 },
      { step: 'E', alter: -1, octave: 4 },
      { step: 'G', alter: 0, octave: 4 },
      { step: 'C', alter: 0, octave: 5 },
      { step: 'D', alter: 0, octave: 5 },
      { step: 'E', alter: -1, octave: 5 },
      { step: 'F', alter: 0, octave: 5 },
      { step: 'G', alter: 0, octave: 5 },
      { step: 'B', alter: -1, octave: 4 },
    ];

    baseBundle.performance = null;
    baseBundle.musicality = null;
    baseBundle.score.ppq = ppq;
    baseBundle.score.measures = [];
    baseBundle.score.spanners = [];

    for (let m = 1; m <= numMeasures; m++) {
      const notes = [];
      for (let k = 0; k < notesPerMeasure; k++) {
        const onsetTick = Math.floor((k / notesPerMeasure) * measureTicks);
        const pitch = pitches[(m + k) % pitches.length];
        notes.push({
          noteId: `m${m}_n${k}`,
          sourcePerfNoteIds: [],
          pitch,
          accidentalDisplay: 'auto' as const,
          onsetTick,
          durationTicks: 480,
          notatedDuration: 'eighth' as const,
          dots: 0 as const,
          tupletId: null,
          grace: null,
          staff: (k < 3 ? 2 : 1) as 1 | 2,
          voice: 1 as const,
          chordGroupId: null,
          tieStart: false,
          tieStop: false,
          stemDirection: 'auto' as const,
          articulations: [],
          fingering: null,
          playbackVelocity: 82,
          userPinned: false,
        });
      }
      baseBundle.score.measures.push({
        measureId: `meas_${m}`,
        measureNumber: m,
        durationTicks: measureTicks,
        timeSignature: m === 1 ? { numerator: 4, denominator: 4 } : null,
        keySignature: m === 1 ? { fifths: -3, mode: 'minor' } : null,
        clefChanges: [],
        notes,
        rests: [],
        tuplets: [],
        dynamics: [],
        directions: [],
        chordSymbols: [],
        barlineRight: 'single',
        systemBreakBefore: false,
        pageBreakBefore: false,
        userPinned: false,
      });

      // Continuous long sustain pedal spans every 2 bars (overlapping dense pedaling)
      if (m % 2 === 1 && m + 1 <= numMeasures) {
        baseBundle.score.spanners.push({
          spannerId: `ped_${m}`,
          kind: 'pedal',
          staff: 2,
          voice: null,
          startMeasure: m,
          startTick: 0,
          endMeasure: m + 1,
          endTick: measureTicks - 120,
          startNoteId: null,
          endNoteId: null,
          pedalStyle: 'pedstar',
        });
      }
    }

    ctxTime = 0;
    const engine = new PlaybackEngine(mockCtx);
    const t0 = performance.now();
    engine.loadProject(baseBundle);
    expect(engine.getScheduledNotes().length).toBe(numMeasures * notesPerMeasure);

    engine.play();
    // Drive 200 scheduler ticks across 40 seconds of dense pedaled music
    let maxEngineVoices = 0;
    for (let tick = 1; tick <= 200; tick++) {
      ctxTime = tick * 0.2;
      engine.stepSchedulerTick();
      maxEngineVoices = Math.max(maxEngineVoices, engine.getPianoSynth().getActiveVoiceCount());
    }
    const elapsedMs = performance.now() - t0;
    console.log(
      `[PlaybackEngine Benchmark] ${numMeasures} bars / ${numMeasures * notesPerMeasure} notes + 200 scheduler ticks = ${elapsedMs.toFixed(2)}ms | maxVoices=${maxEngineVoices}/${MAX_POLYPHONY}`,
    );

    // Prove O(1) cursor scheduler & O(N log P) loadProject stay well under 50 ms total
    expect(elapsedMs).toBeLessThan(50);
    // Prove PianoSynth voice count never exceeds MAX_POLYPHONY (24) during dense pedaled playback
    expect(maxEngineVoices).toBeLessThanOrEqual(24);

    // Verify O(log N + K) getActiveNotes() returns accurate sounding notes mid-song
    const midSongMs = engine.getScheduledNotes()[1300].onsetMs + 10;
    const activeMid = engine.getActiveNotes(midSongMs);
    expect(activeMid.length).toBeGreaterThan(0);
    expect(activeMid.some((n) => n.id === engine.getScheduledNotes()[1300].id)).toBe(true);

    engine.stop();
    engine.dispose();
  });

  it('requests latencyHint:"playback" on AudioContext creation and bypasses PianoSynth scheduling when muted or 100% Original Audio', async () => {
    // 1. Verify AudioContext constructor receives { latencyHint: 'playback' }
    const origAudioCtx = globalThis.AudioContext;
    const ctorCalls: Array<AudioContextOptions | undefined> = [];
    const makeParam = (initial = 1) => ({
      value: initial,
      setValueAtTime: () => {},
      setTargetAtTime: () => {},
      linearRampToValueAtTime: () => {},
      exponentialRampToValueAtTime: () => {},
      cancelScheduledValues: () => {},
    });
    const makeNode = () => ({ connect: () => {}, disconnect: () => {} });
    let ctxTime = 0;
    const buildStubCtx = () =>
      ({
        state: 'running' as AudioContextState,
        get currentTime() {
          return ctxTime;
        },
        sampleRate: 48000,
        destination: makeNode(),
        resume: () => Promise.resolve(),
        close: () => Promise.resolve(),
        createGain: () => ({ ...makeNode(), gain: makeParam(1) }),
        createBiquadFilter: () => ({
          ...makeNode(),
          type: 'lowpass',
          frequency: makeParam(1000),
          Q: makeParam(1),
          gain: makeParam(0),
        }),
        createDynamicsCompressor: () => ({
          ...makeNode(),
          threshold: makeParam(-10),
          knee: makeParam(14),
          ratio: makeParam(3.5),
          attack: makeParam(0.004),
          release: makeParam(0.14),
        }),
        createStereoPanner: () => ({ ...makeNode(), pan: makeParam(0) }),
        createDelay: () => ({ ...makeNode(), delayTime: makeParam(0) }),
        createPeriodicWave: () => ({}),
        createBuffer: (ch: number, len: number, sr: number) => ({
          numberOfChannels: ch,
          length: len,
          sampleRate: sr,
          duration: len / sr,
          getChannelData: () => new Float32Array(len),
        }),
        createBufferSource: () => ({
          ...makeNode(),
          buffer: null,
          playbackRate: makeParam(1),
          loop: false,
          loopStart: 0,
          loopEnd: 0,
          start: () => {},
          stop: () => {},
        }),
        createOscillator: () => ({
          ...makeNode(),
          type: 'sine',
          frequency: makeParam(440),
          detune: makeParam(0),
          onended: null as (() => void) | null,
          setPeriodicWave: () => {},
          start: () => {},
          stop: () => {},
        }),
      }) as unknown as AudioContext;

    try {
      class SpyAudioContext {
        constructor(options?: AudioContextOptions) {
          ctorCalls.push(options);
          return buildStubCtx() as unknown as SpyAudioContext;
        }
      }
      (globalThis as unknown as { AudioContext: unknown }).AudioContext = SpyAudioContext;
      const autoEngine = new PlaybackEngine();
      expect(ctorCalls[0]).toEqual({ latencyHint: 'playback' });
      autoEngine.dispose();
    } finally {
      (globalThis as unknown as { AudioContext: unknown }).AudioContext = origAudioCtx;
    }

    // 2. Muted-synth bypass: when FLAC is loaded and abBlend === 0 (100% Original Audio),
    // scheduler advances cursors without creating any PianoSynth voices, and flipAB() resumes immediately.
    const mockCtx = buildStubCtx();
    const engine = new PlaybackEngine(mockCtx);
    const bundle = getBundledNocturneBundle();
    engine.loadProject(bundle);
    const fakeAudioBuffer = mockCtx.createBuffer(2, 48000 * 30, 48000);
    await engine.loadAudioBuffer(fakeAudioBuffer);

    engine.setAbBlend(0.0);
    expect(engine.getState().hasOriginalAudio).toBe(true);
    expect(engine.getEffectiveGains()).toEqual({ originalGain: 1, synthGain: 0 });

    ctxTime = 0;
    engine.play();
    for (let step = 1; step <= 8; step++) {
      ctxTime = step * 0.25;
      engine.stepSchedulerTick();
    }
    // Zero synth voices allocated while in 100% Original Audio mode
    expect(engine.getPianoSynth().getActiveVoiceCount()).toBe(0);

    // Flipping A/B to 100% Synth mid-playback resumes voice scheduling immediately
    engine.flipAB();
    expect(engine.getState().abBlend).toBe(1.0);
    ctxTime = 2.6;
    engine.stepSchedulerTick();
    ctxTime = 3.2;
    engine.stepSchedulerTick();
    expect(engine.getPianoSynth().getActiveVoiceCount()).toBeGreaterThan(0);

    // Muting synth master gain silences and bypasses synth scheduling
    engine.setSynthGain(0);
    expect(engine.getPianoSynth().getActiveVoiceCount()).toBe(0);
    ctxTime = 4.0;
    engine.stepSchedulerTick();
    expect(engine.getPianoSynth().getActiveVoiceCount()).toBe(0);

    engine.stop();
    engine.dispose();
  });

  it('applies recency-weighted wave ducking to older pedaled voices without ducking simultaneous chord tones or double-ducking chords', () => {
    let ctxTime = 0;
    const duckTargets: Array<{ target: number; startTime: number; timeConstant: number }> = [];
    const makeParam = (initial = 1) => ({
      value: initial,
      setValueAtTime: () => {},
      setTargetAtTime: (target: number, startTime: number, timeConstant: number) => {
        duckTargets.push({ target, startTime, timeConstant });
      },
      linearRampToValueAtTime: () => {},
      exponentialRampToValueAtTime: () => {},
      cancelScheduledValues: () => {},
    });
    const makeNode = () => ({ connect: () => {}, disconnect: () => {} });
    const mockCtx = {
      state: 'running' as AudioContextState,
      get currentTime() {
        return ctxTime;
      },
      sampleRate: 48000,
      destination: makeNode(),
      resume: () => Promise.resolve(),
      close: () => Promise.resolve(),
      createGain: () => ({ ...makeNode(), gain: makeParam(1) }),
      createBiquadFilter: () => ({
        ...makeNode(),
        type: 'lowpass',
        frequency: makeParam(1000),
        Q: makeParam(1),
        gain: makeParam(0),
      }),
      createDynamicsCompressor: () => ({
        ...makeNode(),
        threshold: makeParam(-10),
        knee: makeParam(14),
        ratio: makeParam(3.5),
        attack: makeParam(0.004),
        release: makeParam(0.14),
      }),
      createStereoPanner: () => ({ ...makeNode(), pan: makeParam(0) }),
      createDelay: () => ({ ...makeNode(), delayTime: makeParam(0) }),
      createPeriodicWave: () => ({}),
      createOscillator: () => ({
        ...makeNode(),
        type: 'sine',
        frequency: makeParam(440),
        detune: makeParam(0),
        onended: null as (() => void) | null,
        setPeriodicWave: () => {},
        start: () => {},
        stop: () => {},
      }),
    } as unknown as AudioContext;

    const synth = new PianoSynth(mockCtx);

    // 1. Simultaneous chord tones struck within 40 ms NEVER duck each other
    ctxTime = 1.0;
    synth.noteOn('chord1_bass', 36, 84, 'LH', 1.0, 2.4); // bass anchor (< 48)
    synth.noteOn('chord1_mid', 60, 84, 'RH', 1.015, 2.4); // treble/mid (>= 48)
    synth.noteOn('chord1_top', 67, 84, 'RH', 1.03, 2.4);
    expect(synth.getVoiceDuckLevel('chord1_bass')).toBe(1.0);
    expect(synth.getVoiceDuckLevel('chord1_mid')).toBe(1.0);
    expect(synth.getVoiceDuckLevel('chord1_top')).toBe(1.0);

    // 2. Subsequent note arriving >40ms later smoothly ducks older voices (0.76 treble/mid, 0.84 bass)
    //    while the newest note stays at 1.0
    ctxTime = 1.4;
    synth.noteOn('melody_1', 72, 88, 'RH', 1.4, 2.0);
    expect(synth.getVoiceDuckLevel('melody_1')).toBe(1.0);
    expect(synth.getVoiceDuckLevel('chord1_mid')).toBeCloseTo(0.76, 6);
    expect(synth.getVoiceDuckLevel('chord1_top')).toBeCloseTo(0.76, 6);
    expect(synth.getVoiceDuckLevel('chord1_bass')).toBeCloseTo(0.84, 6);
    // Verify 65ms smooth wave glide time constant was scheduled
    expect(duckTargets.some((d) => Math.abs(d.target - 0.76) < 1e-6 && d.timeConstant === 0.065)).toBe(
      true,
    );

    // 3. A simultaneous 3-note chord arriving at t=1.8s ducks each older voice ONLY ONCE (not 3x!)
    ctxTime = 1.8;
    synth.noteOn('chord2_a', 64, 86, 'RH', 1.8, 2.0);
    synth.noteOn('chord2_b', 68, 86, 'RH', 1.81, 2.0);
    synth.noteOn('chord2_c', 71, 86, 'RH', 1.825, 2.0);
    expect(synth.getVoiceDuckLevel('chord2_a')).toBe(1.0);
    expect(synth.getVoiceDuckLevel('chord2_b')).toBe(1.0);
    expect(synth.getVoiceDuckLevel('chord2_c')).toBe(1.0);
    expect(synth.getVoiceDuckLevel('melody_1')).toBeCloseTo(0.76, 6);
    expect(synth.getVoiceDuckLevel('chord1_mid')).toBeCloseTo(0.76 * 0.76, 6);
    expect(synth.getVoiceDuckLevel('chord1_bass')).toBeCloseTo(0.84 * 0.84, 6);

    // 4. Many sequential notes monotonically duck older voices down to the 0.12 floor (never below)
    for (let i = 0; i < 12; i++) {
      const t = 2.2 + i * 0.15;
      ctxTime = t;
      synth.noteOn(`run_${i}`, 60 + (i % 12), 85, 'RH', t, 1.5);
    }
    const oldestMidDuck = synth.getVoiceDuckLevel('chord1_mid');
    expect(oldestMidDuck).toBeCloseTo(0.12, 6);
    expect(synth.getVoiceDuckLevel('run_11')).toBe(1.0);

    synth.dispose();
  });
});
