import type { Hand } from '@rubato/schema';
import { DEFAULT_A4_HZ, a4HzToCentsOffset, midiToFrequencyHz } from './timeMap';

export interface HandMixSettings {
  rhMuted?: boolean;
  lhMuted?: boolean;
  rhSolo?: boolean;
  lhSolo?: boolean;
  rhGain?: number;
  lhGain?: number;
}

interface ActiveVoice {
  voiceKey: string;
  pitchMidi: number;
  hand: Hand;
  startedAtSec: number;
  scheduledReleaseSec: number | null;
  released: boolean;
  sustained: boolean;
  isPedaled: boolean;
  stolen: boolean;
  cleanedUp: boolean;
  oscA: OscillatorNode;
  oscB?: OscillatorNode;
  detuneSpreadCents: number;
  ampGain: GainNode;
  brightGain?: GainNode;
  duckGain: GainNode;
  duckLevel: number;
  lastDuckedAtSec: number;
  cleanupTimer: ReturnType<typeof setTimeout> | null;
}

export const MAX_POLYPHONY = 24;
const VOICE_STEAL_FADE_SEC = 0.025;
const SUSTAIN_THRESHOLD = 64;
const BRIGHT_OSC_VOICE_LIMIT = 14;
const DUCK_CHORD_WINDOW_SEC = 0.04;
const DUCK_GLIDE_TIME_CONSTANT_SEC = 0.065;
const DUCK_FLOOR = 0.1;

/**
 * High-musicality, ultra-low-CPU pure SIMD Web Audio polyphonic grand piano synthesizer:
 * - Zero per-voice automated BiquadFilterNode (eliminates Chromium Blink scalar trig overhead)
 * - Pitch-zoned custom PeriodicWave body oscillator + optional fast-decaying bright shimmer oscillator
 *   (pure SIMD GainNode timbral evolution: bright hammer strike -> warm sustained body)
 * - Warm stereo soundboard body EQ + lightweight dual-tap early-reflection delay + master limiter on master bus
 * - True CC64 sustain pedal damper retention + strict 24-voice polyphony cap with 25ms soft stealing
 * - Independent RH / LH gain, solo, and mute buses
 * - Exact A4 micro-tuning lock via 1200 * log2(a4Hz / 440) cents applied live & to new voices
 */
export class PianoSynth {
  private ctx: AudioContext | null;
  private ownsContext: boolean;
  private outputNode: GainNode | null = null;
  private rhGainNode: GainNode | null = null;
  private lhGainNode: GainNode | null = null;
  private zoneWaves: PeriodicWave[] = [];
  private brightWaves: PeriodicWave[] = [];

  private voices = new Map<string, ActiveVoice>();
  private referenceA4Hz: number = DEFAULT_A4_HZ;
  private centsOffset: number = 0;
  private sustainValue: number = 0;

  private rhMuted = false;
  private lhMuted = false;
  private rhSolo = false;
  private lhSolo = false;
  private rhBaseGain = 1.0;
  private lhBaseGain = 1.0;
  private masterGain = 1.0;
  private auditionCounter = 0;
  private disposed = false;

  constructor(audioContext?: AudioContext | null) {
    if (audioContext) {
      this.ctx = audioContext;
      this.ownsContext = false;
      this.initAudioGraph();
    } else {
      this.ctx = null;
      this.ownsContext = true;
    }
  }

  /**
   * Ensure the AudioContext and synth graph are initialized (safe in headless/Node Vitest).
   */
  private ensureAudioGraph(): AudioContext | null {
    if (this.disposed) return null;
    if (!this.ctx) {
      const AudioCtx =
        typeof globalThis !== 'undefined'
          ? (globalThis.AudioContext ??
            (globalThis as unknown as { webkitAudioContext?: typeof AudioContext })
              .webkitAudioContext)
          : undefined;
      if (!AudioCtx) {
        return null;
      }
      try {
        this.ctx = new AudioCtx({ latencyHint: 'playback' });
      } catch {
        this.ctx = new AudioCtx();
      }
      this.ownsContext = true;
      this.initAudioGraph();
    }
    return this.ctx;
  }

  private initAudioGraph(): void {
    const ctx = this.ctx;
    if (!ctx || this.outputNode) return;

    this.rhGainNode = ctx.createGain();
    this.lhGainNode = ctx.createGain();

    // Gentle stereo panning: LH slightly left (bass strings), RH slightly right (treble strings)
    const lhPan = typeof ctx.createStereoPanner === 'function' ? ctx.createStereoPanner() : null;
    const rhPan = typeof ctx.createStereoPanner === 'function' ? ctx.createStereoPanner() : null;

    // Warm soundboard body bus
    const bodyLow = ctx.createBiquadFilter();
    bodyLow.type = 'peaking';
    bodyLow.frequency.value = 185;
    bodyLow.Q.value = 0.9;
    bodyLow.gain.value = 2.4;

    const bodyMid = ctx.createBiquadFilter();
    bodyMid.type = 'peaking';
    bodyMid.frequency.value = 430;
    bodyMid.Q.value = 1.1;
    bodyMid.gain.value = 1.3;

    const airShelf = ctx.createBiquadFilter();
    airShelf.type = 'highshelf';
    airShelf.frequency.value = 4600;
    airShelf.gain.value = -2.2;

    // Protective master limiter/compressor prevents clipping on dense fortissimo chords
    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = -6;
    compressor.knee.value = 10;
    compressor.ratio.value = 6;
    compressor.attack.value = 0.002;
    compressor.release.value = 0.12;

    this.outputNode = ctx.createGain();
    this.outputNode.gain.value = 1.45 * this.masterGain;

    // Connect RH / LH -> Pan -> Body EQ
    if (lhPan && rhPan) {
      lhPan.pan.value = -0.14;
      rhPan.pan.value = 0.14;
      this.lhGainNode.connect(lhPan);
      this.rhGainNode.connect(rhPan);
      lhPan.connect(bodyLow);
      rhPan.connect(bodyLow);
    } else {
      this.lhGainNode.connect(bodyLow);
      this.rhGainNode.connect(bodyLow);
    }

    bodyLow.connect(bodyMid);
    bodyMid.connect(airShelf);

    // Dry path -> compressor
    const dryGain = ctx.createGain();
    dryGain.gain.value = 0.88;
    airShelf.connect(dryGain);
    dryGain.connect(compressor);

    // Lightweight dual-tap early-reflection warmth bus (0.01x CPU cost of stereo FFT ConvolverNode,
    // preventing PipeWire/PulseAudio real-time audio-thread xruns on dense 250+ bar pieces).
    try {
      if (typeof ctx.createDelay === 'function') {
        const tapA = ctx.createDelay(0.1);
        tapA.delayTime.value = 0.023;
        const tapB = ctx.createDelay(0.1);
        tapB.delayTime.value = 0.037;

        const warmthFilter = ctx.createBiquadFilter();
        warmthFilter.type = 'lowpass';
        warmthFilter.frequency.value = 1850;
        warmthFilter.Q.value = 0.7;

        const tapAGain = ctx.createGain();
        tapAGain.gain.value = 0.09;
        const tapBGain = ctx.createGain();
        tapBGain.gain.value = 0.07;

        airShelf.connect(tapA);
        airShelf.connect(tapB);
        tapA.connect(tapAGain);
        tapB.connect(tapBGain);
        tapAGain.connect(warmthFilter);
        tapBGain.connect(warmthFilter);
        warmthFilter.connect(compressor);
      }
    } catch {
      // Fallback cleanly without delay warmth bus if unsupported in mock AudioContext
    }

    compressor.connect(this.outputNode);

    if (this.ownsContext) {
      this.outputNode.connect(ctx.destination);
    }

    this.zoneWaves = this.createPianoPeriodicWaves(ctx);
    this.brightWaves = this.createBrightPeriodicWaves(ctx);
    this.applyHandMixGains();
  }

  /**
   * Four acoustic piano body harmonic zones (warm sustained string timbre):
   * 0: Sub-bass (strong 2nd-6th harmonics like short-scaled bass strings)
   * 1: Warm bass / tenor
   * 2: Singing midrange
   * 3: Bell-like treble
   */
  private createPianoPeriodicWaves(ctx: AudioContext): PeriodicWave[] {
    const profiles: number[][] = [
      // Zone 0: A0..C2
      [0, 0.58, 0.85, 0.62, 0.44, 0.28, 0.17, 0.10, 0.05],
      // Zone 1: C#2..B3
      [0, 0.90, 0.68, 0.36, 0.19, 0.10, 0.05, 0.025],
      // Zone 2: C4..B5
      [0, 1.0, 0.44, 0.19, 0.085, 0.04, 0.018],
      // Zone 3: C6..C8
      [0, 1.0, 0.22, 0.06, 0.018],
    ];

    return profiles.map((harmonics) => {
      const real = new Float32Array(harmonics.length);
      const imag = new Float32Array(harmonics);
      return ctx.createPeriodicWave(real, imag, { disableNormalization: false });
    });
  }

  /**
   * Brighter upper-harmonic spectra for the optional fast-decaying attack shimmer oscillator.
   * Replaces per-voice automated BiquadFilterNode with pure SIMD GainNode cross-fading.
   */
  private createBrightPeriodicWaves(ctx: AudioContext): PeriodicWave[] {
    const profiles: number[][] = [
      // Zone 0: A0..C2
      [0, 0.20, 0.45, 0.72, 0.88, 0.78, 0.62, 0.46, 0.34, 0.24, 0.16, 0.10, 0.06],
      // Zone 1: C#2..B3
      [0, 0.35, 0.65, 0.82, 0.64, 0.46, 0.32, 0.20, 0.12, 0.07, 0.04],
      // Zone 2: C4..B5
      [0, 0.45, 0.85, 0.68, 0.44, 0.26, 0.14, 0.07, 0.03],
      // Zone 3: C6..C8
      [0, 0.65, 0.62, 0.30, 0.12, 0.04],
    ];

    return profiles.map((harmonics) => {
      const real = new Float32Array(harmonics.length);
      const imag = new Float32Array(harmonics);
      return ctx.createPeriodicWave(real, imag, { disableNormalization: false });
    });
  }

  private getWaveForPitch(pitchMidi: number): PeriodicWave | null {
    if (this.zoneWaves.length < 4) return null;
    if (pitchMidi <= 36) return this.zoneWaves[0];
    if (pitchMidi <= 59) return this.zoneWaves[1];
    if (pitchMidi <= 83) return this.zoneWaves[2];
    return this.zoneWaves[3];
  }

  private getBrightWaveForPitch(pitchMidi: number): PeriodicWave | null {
    if (this.brightWaves.length < 4) return null;
    if (pitchMidi <= 36) return this.brightWaves[0];
    if (pitchMidi <= 59) return this.brightWaves[1];
    if (pitchMidi <= 83) return this.brightWaves[2];
    return this.brightWaves[3];
  }

  public getOutputNode(): GainNode | null {
    return this.outputNode;
  }

  /**
   * Adjust post-compressor synth output volume multiplier (0.0 .. 2.5; default 1.0 = 100%).
   */
  public setMasterGain(gain: number): void {
    const clamped = Number.isFinite(gain) ? Math.max(0, Math.min(2.5, gain)) : 1.0;
    this.masterGain = clamped;
    if (this.ctx && this.outputNode) {
      this.outputNode.gain.setTargetAtTime(1.45 * clamped, this.ctx.currentTime, 0.012);
    }
  }

  public getMasterGain(): number {
    return this.masterGain;
  }

  /**
   * Set exact A4 tuning reference in Hz (e.g., 439.2 Hz for an acoustic piano recording or 440 Hz standard).
   * Immediately retunes all active voices via `1200 * log2(a4Hz / 440)` cents.
   */
  public setReferenceA4Hz(a4Hz: number): void {
    const safeHz = Number.isFinite(a4Hz) && a4Hz >= 380 && a4Hz <= 500 ? a4Hz : DEFAULT_A4_HZ;
    this.referenceA4Hz = safeHz;
    this.centsOffset = a4HzToCentsOffset(safeHz);

    const ctx = this.ctx;
    if (!ctx) return;
    const now = ctx.currentTime;
    for (const voice of this.voices.values()) {
      try {
        voice.oscA.detune.setTargetAtTime(
          this.centsOffset - voice.detuneSpreadCents,
          now,
          0.012,
        );
        if (voice.oscB) {
          voice.oscB.detune.setTargetAtTime(
            this.centsOffset + voice.detuneSpreadCents,
            now,
            0.012,
          );
        }
      } catch {
        // Ignore voices already stopped
      }
    }
  }

  public getReferenceA4Hz(): number {
    return this.referenceA4Hz;
  }

  public getCentsOffset(): number {
    return this.centsOffset;
  }

  public setHandMix(settings: HandMixSettings): void {
    if (settings.rhMuted !== undefined) this.rhMuted = settings.rhMuted;
    if (settings.lhMuted !== undefined) this.lhMuted = settings.lhMuted;
    if (settings.rhSolo !== undefined) this.rhSolo = settings.rhSolo;
    if (settings.lhSolo !== undefined) this.lhSolo = settings.lhSolo;
    if (settings.rhGain !== undefined) {
      this.rhBaseGain = Math.max(0, Math.min(2, settings.rhGain));
    }
    if (settings.lhGain !== undefined) {
      this.lhBaseGain = Math.max(0, Math.min(2, settings.lhGain));
    }
    this.applyHandMixGains();
  }

  public getEffectiveHandGains(): { rhGain: number; lhGain: number } {
    const anySolo = this.rhSolo || this.lhSolo;
    const rhActive = anySolo ? this.rhSolo && !this.rhMuted : !this.rhMuted;
    const lhActive = anySolo ? this.lhSolo && !this.lhMuted : !this.lhMuted;
    return {
      rhGain: rhActive ? this.rhBaseGain : 0,
      lhGain: lhActive ? this.lhBaseGain : 0,
    };
  }

  private applyHandMixGains(): void {
    const ctx = this.ctx;
    if (!ctx || !this.rhGainNode || !this.lhGainNode) return;
    const { rhGain, lhGain } = this.getEffectiveHandGains();
    const now = ctx.currentTime;
    this.rhGainNode.gain.setTargetAtTime(rhGain, now, 0.01);
    this.lhGainNode.gain.setTargetAtTime(lhGain, now, 0.01);
  }

  /**
   * Update CC64 sustain pedal state (0..127; >= 64 engages dampers up).
   */
  public setSustainPedal(value: number, atTimeSec?: number): void {
    const clamped = Math.max(0, Math.min(127, value));
    const wasDown = this.sustainValue >= SUSTAIN_THRESHOLD;
    const isDown = clamped >= SUSTAIN_THRESHOLD;
    this.sustainValue = clamped;

    if (wasDown && !isDown) {
      const releaseTime = atTimeSec ?? this.ctx?.currentTime ?? 0;
      for (const [key, voice] of this.voices.entries()) {
        if (voice.sustained && !voice.released) {
          this.releaseVoice(key, voice, releaseTime);
        }
      }
    }
  }

  public isSustainDown(): boolean {
    return this.sustainValue >= SUSTAIN_THRESHOLD;
  }

  public getSustainValue(): number {
    return this.sustainValue;
  }

  public getActiveVoiceCount(): number {
    return this.voices.size;
  }

  /**
   * Current recency wave-ducking gain multiplier (0.10..1.0) for an active voice, or null if inactive.
   */
  public getVoiceDuckLevel(voiceKey: string): number | null {
    return this.voices.get(voiceKey)?.duckLevel ?? null;
  }

  /**
   * Instant zero-latency audition for score / piano-roll click or vertical pitch drag.
   */
  public auditionNote(
    pitchMidi: number,
    velocity: number = 84,
    durationSec: number = 0.45,
    hand: Hand = pitchMidi >= 60 ? 'RH' : 'LH',
  ): void {
    const ctx = this.ensureAudioGraph();
    if (!ctx) return;

    const trigger = () => {
      if (this.disposed || !this.ctx || this.ctx.state === 'closed') return;
      const clampedDur = Math.max(0.06, Math.min(4.0, durationSec));
      const key = `audition_${++this.auditionCounter}_${pitchMidi}`;
      const startSec = this.ctx.currentTime + 0.002;
      this.noteOn(key, pitchMidi, velocity, hand, startSec);
      // Audition release bypasses sustain pedal so dragging notes never sticks
      this.noteOff(key, startSec + clampedDur, true);
    };

    if (ctx.state === 'suspended') {
      void ctx
        .resume()
        .then(() => {
          trigger();
        })
        .catch(() => {
          // Autoplay restriction handled gracefully
        });
      return;
    }

    trigger();
  }

  /**
   * Trigger a polyphonic grand piano voice at a precise AudioContext timestamp.
   */
  public noteOn(
    voiceKey: string,
    pitchMidi: number,
    velocity: number,
    hand: Hand = pitchMidi >= 60 ? 'RH' : 'LH',
    atTimeSec?: number,
    pedaledDurationSec?: number,
  ): void {
    const ctx = this.ensureAudioGraph();
    if (!ctx || !this.rhGainNode || !this.lhGainNode) return;

    const clampedMidi = Math.max(21, Math.min(108, Math.round(pitchMidi)));
    const velNorm = Math.max(0.04, Math.min(1, velocity / 127));
    const startSec = Math.max(ctx.currentTime, atTimeSec ?? ctx.currentTime);

    // Re-trigger same key cleanly if already sounding
    const existing = this.voices.get(voiceKey);
    if (existing) {
      this.stealVoice(voiceKey, existing, startSec, VOICE_STEAL_FADE_SEC);
    }

    // Enforce strict MAX_POLYPHONY (24) cap via soft voice stealing:
    // prefer already-released / sustained voices first, then oldest active voice,
    // fading out over 25 ms and immediately freeing the slot so dense pedaled passages
    // never accumulate unbounded Web Audio nodes.
    while (this.voices.size >= MAX_POLYPHONY) {
      let victimKey: string | null = null;
      let victimVoice: ActiveVoice | null = null;
      let victimPriority = -1; // 1 = released/sustained, 0 = active
      let victimSortTime = Number.POSITIVE_INFINITY;

      for (const [k, v] of this.voices.entries()) {
        const priority = v.released || v.sustained ? 1 : 0;
        const sortTime =
          v.released && v.scheduledReleaseSec !== null ? v.scheduledReleaseSec : v.startedAtSec;
        if (
          priority > victimPriority ||
          (priority === victimPriority && sortTime < victimSortTime)
        ) {
          victimPriority = priority;
          victimSortTime = sortTime;
          victimKey = k;
          victimVoice = v;
        }
      }

      if (!victimKey || !victimVoice) break;
      this.stealVoice(victimKey, victimVoice, startSec, VOICE_STEAL_FADE_SEC);
    }

    // Recency-Weighted Wave Ducking: smoothly attenuate older sustaining/pedaled voices so
    // newly struck notes always sing cleanly out in front while older harmonies recede like a wave.
    // Simultaneous chord tones (within 40 ms) never duck each other, and an incoming multi-note chord
    // ducks each older voice at most once per 40 ms beat slice.
    for (const prevVoice of this.voices.values()) {
      if (prevVoice.stolen || prevVoice.cleanedUp) continue;
      if (prevVoice.startedAtSec >= startSec - DUCK_CHORD_WINDOW_SEC) continue;
      if (startSec - prevVoice.lastDuckedAtSec < DUCK_CHORD_WINDOW_SEC) continue;

      const isPedaledOrSustained = prevVoice.isPedaled || prevVoice.sustained;
      const isStillSounding =
        !prevVoice.released ||
        prevVoice.sustained ||
        (prevVoice.scheduledReleaseSec !== null && prevVoice.scheduledReleaseSec > startSec + 0.02);
      if (!isPedaledOrSustained && !isStillSounding) continue;

      const isBassAnchor = prevVoice.pitchMidi < 48;
      const isFirstStep = prevVoice.duckLevel >= 0.99;
      let nextDuck: number;
      if (isPedaledOrSustained) {
        // 100% -> 72% -> 56.2% -> 43.8% -> ... -> 10% (treble/mid)
        // 100% -> 80% -> 65.6% -> 53.8% -> ... -> 10% (bass anchor < 48)
        if (isBassAnchor) {
          nextDuck = isFirstStep ? 0.8 : prevVoice.duckLevel * 0.82;
        } else {
          nextDuck = isFirstStep ? 0.72 : prevVoice.duckLevel * 0.78;
        }
      } else {
        const heldFactor = isBassAnchor ? 0.88 : 0.82;
        nextDuck = prevVoice.duckLevel * heldFactor;
      }
      nextDuck = Math.max(DUCK_FLOOR, nextDuck);
      prevVoice.duckLevel = nextDuck;
      prevVoice.lastDuckedAtSec = startSec;
      try {
        prevVoice.duckGain.gain.setTargetAtTime(nextDuck, startSec, DUCK_GLIDE_TIME_CONSTANT_SEC);
      } catch {
        // Ignore already-stopped AudioParams
      }
    }

    // Compute exact frequency at A4=440 and apply A4 micro-tuning via detune cents
    const baseFreq = midiToFrequencyHz(clampedMidi, DEFAULT_A4_HZ);
    const detuneSpreadCents = clampedMidi < 40 ? 0.55 : clampedMidi < 76 ? 1.35 : 1.8;
    const includeBrightOsc = this.voices.size < BRIGHT_OSC_VOICE_LIMIT;
    const targetBus = hand === 'RH' ? this.rhGainNode : this.lhGainNode;

    // 1. Warm Body Oscillator (pure SIMD PeriodicWave -> ampGain -> duckGain -> hand bus; ZERO per-voice BiquadFilter!)
    const oscA = ctx.createOscillator();
    const bodyWave = this.getWaveForPitch(clampedMidi);
    if (bodyWave) {
      oscA.setPeriodicWave(bodyWave);
    } else {
      oscA.type = 'triangle';
    }
    oscA.frequency.setValueAtTime(baseFreq, startSec);
    oscA.detune.setValueAtTime(
      includeBrightOsc ? this.centsOffset - detuneSpreadCents : this.centsOffset,
      startSec,
    );

    // Piano amplitude envelope: crisp hammer attack + natural two-stage string decay
    const ampGain = ctx.createGain();
    const duckGain = ctx.createGain();
    duckGain.gain.value = 1.0;
    const peakGain =
      (0.14 + Math.pow(velNorm, 1.25) * 0.54) *
      (clampedMidi < 44 ? 1.12 : clampedMidi > 80 ? 0.88 : 1.0);
    const attackSec = 0.003 + (1 - velNorm) * 0.006;
    // Crisp, clean acoustic fade across registers (2.8s bass down to 0.7s treble)
    const baseRingDecaySec = Math.max(0.7, 2.8 - ((clampedMidi - 21) / 87) * 2.1);
    const hasPedalTail =
      typeof pedaledDurationSec === 'number' &&
      Number.isFinite(pedaledDurationSec) &&
      pedaledDurationSec > 0.15;
    const isPedaled = hasPedalTail || this.sustainValue >= SUSTAIN_THRESHOLD;
    const ringDecaySec = hasPedalTail
      ? Math.max(baseRingDecaySec, Math.min(3.2, pedaledDurationSec + 0.35))
      : baseRingDecaySec;

    const bodyPeak = includeBrightOsc ? peakGain * 0.82 : peakGain;
    ampGain.gain.setValueAtTime(0.0001, startSec);
    ampGain.gain.linearRampToValueAtTime(bodyPeak, startSec + attackSec);
    const singingStartSec = startSec + attackSec + Math.min(0.18, ringDecaySec * 0.14);
    ampGain.gain.exponentialRampToValueAtTime(
      Math.max(0.0002, bodyPeak * 0.44),
      singingStartSec,
    );
    if (hasPedalTail && startSec + pedaledDurationSec > singingStartSec + 0.05) {
      // Fade sustained pedal tails smoothly down to 5% so held chords never muddy the next phrase
      ampGain.gain.exponentialRampToValueAtTime(
        Math.max(0.0002, bodyPeak * 0.05),
        startSec + pedaledDurationSec,
      );
    }
    ampGain.gain.exponentialRampToValueAtTime(0.0001, startSec + ringDecaySec);

    oscA.connect(ampGain);
    ampGain.connect(duckGain);
    duckGain.connect(targetBus);

    const naturalStopSec = startSec + ringDecaySec + 0.08;
    oscA.start(startSec);
    oscA.stop(naturalStopSec);

    // 2. Optional fast-decaying brightness/shimmer oscillator (pure SIMD GainNode decay,
    //    creating bright hammer strike -> warm sustained body evolution with 0 automated filters!)
    let oscB: OscillatorNode | undefined;
    let brightGain: GainNode | undefined;
    if (includeBrightOsc) {
      oscB = ctx.createOscillator();
      const brightWave = this.getBrightWaveForPitch(clampedMidi);
      if (brightWave) {
        oscB.setPeriodicWave(brightWave);
      } else {
        oscB.type = 'triangle';
      }
      oscB.frequency.setValueAtTime(baseFreq, startSec);
      oscB.detune.setValueAtTime(this.centsOffset + detuneSpreadCents, startSec);

      brightGain = ctx.createGain();
      const brightPeak = Math.max(0.0002, peakGain * (0.14 + Math.pow(velNorm, 1.4) * 0.34));
      const brightDecaySec = Math.max(0.18, Math.min(0.45, 0.45 - ((clampedMidi - 21) / 87) * 0.27));
      const brightStopSec = Math.min(naturalStopSec, startSec + attackSec + brightDecaySec + 0.04);

      brightGain.gain.setValueAtTime(0.0001, startSec);
      brightGain.gain.linearRampToValueAtTime(brightPeak, startSec + attackSec);
      brightGain.gain.exponentialRampToValueAtTime(0.0001, startSec + attackSec + brightDecaySec);

      oscB.connect(brightGain);
      brightGain.connect(duckGain);
      oscB.start(startSec);
      oscB.stop(brightStopSec);
    }

    const voice: ActiveVoice = {
      voiceKey,
      pitchMidi: clampedMidi,
      hand,
      startedAtSec: startSec,
      scheduledReleaseSec: null,
      released: false,
      sustained: false,
      isPedaled,
      stolen: false,
      cleanedUp: false,
      oscA,
      oscB,
      detuneSpreadCents,
      ampGain,
      brightGain,
      duckGain,
      duckLevel: 1.0,
      lastDuckedAtSec: Number.NEGATIVE_INFINITY,
      cleanupTimer: null,
    };

    const finalizeVoice = () => {
      if (voice.cleanupTimer) {
        clearTimeout(voice.cleanupTimer);
        voice.cleanupTimer = null;
      }
      if (this.voices.get(voiceKey) === voice) {
        this.voices.delete(voiceKey);
      }
      this.disconnectVoiceNodes(voice);
    };

    // Promptly clean up voices as soon as Web Audio finishes playback
    try {
      oscA.onended = finalizeVoice;
    } catch {
      // Mock oscillator without onended property
    }

    const delayMs = Math.max(100, (naturalStopSec - ctx.currentTime) * 1000 + 80);
    voice.cleanupTimer = setTimeout(finalizeVoice, delayMs);

    this.voices.set(voiceKey, voice);
  }

  /**
   * Release a note; if CC64 sustain pedal is depressed and ignoreSustain is false,
   * dampers remain lifted until the pedal is released.
   */
  public noteOff(
    voiceKey: string,
    atTimeSec?: number,
    ignoreSustain: boolean = false,
  ): void {
    const voice = this.voices.get(voiceKey);
    if (!voice || voice.released) return;

    if (!ignoreSustain && this.sustainValue >= SUSTAIN_THRESHOLD) {
      voice.sustained = true;
      return;
    }

    const releaseTime = Math.max(
      voice.startedAtSec + 0.015,
      atTimeSec ?? this.ctx?.currentTime ?? 0,
    );
    this.releaseVoice(voiceKey, voice, releaseTime);
  }

  private releaseVoice(
    voiceKey: string,
    voice: ActiveVoice,
    releaseTimeSec: number,
    releaseDurationSec?: number,
  ): void {
    if (voice.released || voice.stolen) return;
    voice.released = true;
    voice.sustained = false;
    voice.scheduledReleaseSec = releaseTimeSec;

    const ctx = this.ctx;
    if (!ctx) {
      if (this.voices.get(voiceKey) === voice) {
        this.voices.delete(voiceKey);
      }
      return;
    }

    // Crisp 85 ms damper drop on noteOff / pedal lift so phrases never bleed into the next measure
    const damperSec = releaseDurationSec ?? 0.085;
    const stopSec = releaseTimeSec + damperSec + 0.02;

    try {
      voice.ampGain.gain.cancelScheduledValues(releaseTimeSec);
      voice.ampGain.gain.setTargetAtTime(0.0001, releaseTimeSec, damperSec / 3.5);
      voice.oscA.stop(stopSec);
      if (voice.brightGain) {
        voice.brightGain.gain.cancelScheduledValues(releaseTimeSec);
        voice.brightGain.gain.setTargetAtTime(0.0001, releaseTimeSec, damperSec / 3.5);
      }
      voice.oscB?.stop(stopSec);
    } catch {
      // Already stopped
    }

    if (voice.cleanupTimer) {
      clearTimeout(voice.cleanupTimer);
    }
    const msUntilClean = Math.max(30, (stopSec - ctx.currentTime) * 1000 + 40);
    voice.cleanupTimer = setTimeout(() => {
      if (this.voices.get(voiceKey) === voice) {
        this.voices.delete(voiceKey);
      }
      this.disconnectVoiceNodes(voice);
    }, msUntilClean);
  }

  /**
   * Soft-steal a sounding, sustained, or future-scheduled voice with a fast 25 ms fade-out
   * and immediately remove it from `this.voices` so active polyphony strictly stays <= MAX_POLYPHONY.
   */
  private stealVoice(
    voiceKey: string,
    voice: ActiveVoice,
    atTimeSec: number,
    fadeSec: number = VOICE_STEAL_FADE_SEC,
  ): void {
    if (this.voices.get(voiceKey) === voice) {
      this.voices.delete(voiceKey);
    }
    if (voice.stolen) return;
    voice.stolen = true;
    voice.released = true;
    voice.sustained = false;

    const ctx = this.ctx;
    if (!ctx) {
      this.disconnectVoiceNodes(voice);
      return;
    }

    const fadeStart = Math.max(ctx.currentTime, atTimeSec);
    const stopSec = fadeStart + fadeSec + 0.01;

    try {
      voice.ampGain.gain.cancelScheduledValues(fadeStart);
      voice.ampGain.gain.setTargetAtTime(0.0001, fadeStart, fadeSec / 3.2);
      voice.oscA.stop(stopSec);
      if (voice.brightGain) {
        voice.brightGain.gain.cancelScheduledValues(fadeStart);
        voice.brightGain.gain.setTargetAtTime(0.0001, fadeStart, fadeSec / 3.2);
      }
      voice.oscB?.stop(stopSec);
    } catch {
      // Already stopped
    }

    if (voice.cleanupTimer) {
      clearTimeout(voice.cleanupTimer);
    }
    const msUntilClean = Math.max(25, (stopSec - ctx.currentTime) * 1000 + 35);
    voice.cleanupTimer = setTimeout(() => {
      voice.cleanupTimer = null;
      this.disconnectVoiceNodes(voice);
    }, msUntilClean);
  }

  private disconnectVoiceNodes(voice: ActiveVoice): void {
    if (voice.cleanedUp) return;
    voice.cleanedUp = true;
    try {
      voice.oscA.onended = null;
      voice.oscA.disconnect();
      voice.oscB?.disconnect();
      voice.brightGain?.disconnect();
      voice.ampGain.disconnect();
      voice.duckGain.disconnect();
    } catch {
      // Safe cleanup
    }
  }

  /**
   * Silence all currently sounding, sustained, or future-scheduled notes cleanly.
   * Uses `stealVoice` so voices that already have a future scheduled `noteOff`
   * (e.g. PlaybackEngine's pre-scheduled pedaled notes) still have their future gain
   * ramps cancelled and oscillators stopped immediately on Pause / Stop / Seek / Loop.
   */
  public allNotesOff(immediate: boolean = false): void {
    const now = this.ctx?.currentTime ?? 0;
    const releaseDur = immediate ? 0.015 : 0.065;
    for (const [key, voice] of [...this.voices.entries()]) {
      this.stealVoice(key, voice, now, releaseDur);
    }
    this.voices.clear();
  }

  public dispose(): void {
    this.disposed = true;
    this.allNotesOff(true);
    try {
      this.rhGainNode?.disconnect();
      this.lhGainNode?.disconnect();
      this.outputNode?.disconnect();
    } catch {
      // Ignore disconnect errors
    }
    if (this.ownsContext && this.ctx && this.ctx.state !== 'closed') {
      void this.ctx.close().catch(() => {
        // Ignore close error
      });
    }
    this.ctx = null;
    this.outputNode = null;
    this.rhGainNode = null;
    this.lhGainNode = null;
  }
}
