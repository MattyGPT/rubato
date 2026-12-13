import { describe, expect, it } from 'vitest';
import type { TempoMap } from '@rubato/schema';
import { getBundledNocturneBundle } from '@/data/nocturneFixture';
import {
  PianoSynth,
  PlaybackEngine,
  TimeMap,
  TimeStretchPlayer,
  a4HzToCentsOffset,
  centsOffsetToRatio,
  computeConstantPowerGains,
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
});
