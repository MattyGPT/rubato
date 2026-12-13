import {
  PPQ,
  type BeatAnchor,
  type MeasureBeatPos,
  type ScoreDocument,
  type SpelledPitch,
  type TempoMap,
} from '@rubato/schema';

export const DEFAULT_A4_HZ = 440;
export const DEFAULT_NOMINAL_BPM = 100;

const STEP_TO_SEMITONE: Record<SpelledPitch['step'], number> = {
  C: 0,
  D: 2,
  E: 4,
  F: 5,
  G: 7,
  A: 9,
  B: 11,
};

/**
 * Convert a spelled pitch (step, alter, octave) to a standard MIDI note number (C4 = 60).
 */
export function spelledPitchToMidi(pitch: SpelledPitch): number {
  return (pitch.octave + 1) * 12 + STEP_TO_SEMITONE[pitch.step] + pitch.alter;
}

/**
 * Compute exact cents offset of a reference A4 frequency relative to A4 = 440 Hz.
 * Formula: 1200 * log2(a4Hz / 440).
 */
export function a4HzToCentsOffset(a4Hz: number): number {
  if (!Number.isFinite(a4Hz) || a4Hz <= 0) {
    return 0;
  }
  return 1200 * Math.log2(a4Hz / DEFAULT_A4_HZ);
}

/**
 * Convert a cents deviation to a multiplicative pitch frequency ratio.
 */
export function centsOffsetToRatio(cents: number): number {
  if (!Number.isFinite(cents)) {
    return 1;
  }
  return Math.pow(2, cents / 1200);
}

/**
 * Compute frequency in Hz for a MIDI note number given an A4 tuning reference (default 440 Hz).
 */
export function midiToFrequencyHz(
  pitchMidi: number,
  referenceA4Hz: number = DEFAULT_A4_HZ,
): number {
  const safeA4 = Number.isFinite(referenceA4Hz) && referenceA4Hz > 0 ? referenceA4Hz : DEFAULT_A4_HZ;
  return safeA4 * Math.pow(2, (pitchMidi - 69) / 12);
}

/**
 * Constant-power equal-energy A/B crossfade law.
 * - abBlend = 0.0 -> 100% Original Mic (originalGain = 1, synthGain = 0)
 * - abBlend = 0.5 -> 50/50 equal power (originalGain = sqrt(0.5), synthGain = sqrt(0.5))
 * - abBlend = 1.0 -> 100% Grand Piano Synth (originalGain = 0, synthGain = 1)
 * Guarantees originalGain^2 + synthGain^2 === 1 for all abBlend in [0, 1].
 */
export function computeConstantPowerGains(abBlend: number): {
  originalGain: number;
  synthGain: number;
} {
  const clamped = Number.isFinite(abBlend) ? Math.max(0, Math.min(1, abBlend)) : 1;
  if (clamped <= 0) {
    return { originalGain: 1, synthGain: 0 };
  }
  if (clamped >= 1) {
    return { originalGain: 0, synthGain: 1 };
  }
  const angle = clamped * (Math.PI / 2);
  return {
    originalGain: Math.cos(angle),
    synthGain: Math.sin(angle),
  };
}

/**
 * Build a map of measureNumber -> cumulative global start tick across a ScoreDocument.
 */
export function buildMeasureStartTickMap(score: ScoreDocument): Map<number, number> {
  const map = new Map<number, number>();
  let runningTick = 0;
  for (const measure of score.measures) {
    map.set(measure.measureNumber, runningTick);
    runningTick += Math.max(1, measure.durationTicks);
  }
  return map;
}

/**
 * Piecewise-monotonic TimeMap mapping canonical score ticks (ppq = 960) <-> audio milliseconds.
 * Smoothly handles expressive rubato via BeatAnchor[] linear segments with exact invertibility.
 */
export class TimeMap {
  public readonly ppq: number;
  public readonly nominalBpm: number;
  private readonly anchors: BeatAnchor[];
  private readonly ticks: number[];
  private readonly timesMs: number[];

  constructor(tempoMap?: TempoMap | null, ppq: number = PPQ) {
    this.ppq = Number.isFinite(ppq) && ppq > 0 ? ppq : PPQ;
    const rawBpm = tempoMap?.nominalBpm ?? DEFAULT_NOMINAL_BPM;
    this.nominalBpm = Number.isFinite(rawBpm) && rawBpm > 10 ? rawBpm : DEFAULT_NOMINAL_BPM;

    const rawAnchors = tempoMap?.anchors ?? [];
    if (rawAnchors.length === 0) {
      const synthetic: BeatAnchor = {
        anchorId: 'ba_synthetic_0',
        musicalBeat: 0,
        audioMs: 0,
        measureNumber: 1,
        beatInMeasure: 1,
        isDownbeat: true,
        lockedByUser: false,
      };
      this.anchors = [synthetic];
      this.ticks = [0];
      this.timesMs = [0];
      return;
    }

    // Sort primarily by musicalBeat, breaking ties by audioMs, and enforce strict monotonicity
    const sorted = [...rawAnchors].sort((a, b) => {
      if (a.musicalBeat !== b.musicalBeat) {
        return a.musicalBeat - b.musicalBeat;
      }
      return a.audioMs - b.audioMs;
    });

    const monotonic: BeatAnchor[] = [];
    const minDeltaBeat = 1e-4;
    const minDeltaMs = 1e-3;

    for (const anchor of sorted) {
      if (monotonic.length === 0) {
        monotonic.push({ ...anchor });
        continue;
      }
      const prev = monotonic[monotonic.length - 1];
      const nextBeat =
        anchor.musicalBeat > prev.musicalBeat + minDeltaBeat
          ? anchor.musicalBeat
          : prev.musicalBeat + minDeltaBeat;
      const nextMs =
        anchor.audioMs > prev.audioMs + minDeltaMs ? anchor.audioMs : prev.audioMs + minDeltaMs;
      monotonic.push({
        ...anchor,
        musicalBeat: nextBeat,
        audioMs: nextMs,
      });
    }

    this.anchors = monotonic;
    this.ticks = monotonic.map((a) => a.musicalBeat * this.ppq);
    this.timesMs = monotonic.map((a) => a.audioMs);
  }

  /**
   * Construct a TimeMap from a TempoMap if present, or synthesize beat anchors from ScoreDocument.
   */
  public static fromScore(
    score?: ScoreDocument | null,
    tempoMap?: TempoMap | null,
    fallbackBpm: number = DEFAULT_NOMINAL_BPM,
  ): TimeMap {
    const ppq = score?.ppq ?? PPQ;
    if (tempoMap && tempoMap.anchors.length > 0) {
      return new TimeMap(tempoMap, ppq);
    }

    // Derive nominal BPM from score directions or metadata tempoText if present
    let bpm = fallbackBpm;
    if (score) {
      const dirWithBpm = score.measures
        .flatMap((m) => m.directions)
        .find((d) => typeof d.bpm === 'number' && d.bpm > 10);
      if (dirWithBpm?.bpm) {
        bpm = dirWithBpm.bpm;
      } else if (score.metadata.tempoText) {
        const match = score.metadata.tempoText.match(/=\s*(\d+(?:\.\d+)?)/);
        if (match) {
          const parsed = Number.parseFloat(match[1]);
          if (Number.isFinite(parsed) && parsed >= 20 && parsed <= 300) {
            bpm = parsed;
          }
        }
      }
    }

    const anchors: BeatAnchor[] = [];
    if (score && score.measures.length > 0) {
      const msPerBeat = 60000 / bpm;
      let runningBeat = 0;
      let activeNumerator = 4;
      let activeDenominator = 4;

      for (const measure of score.measures) {
        if (measure.timeSignature) {
          activeNumerator = measure.timeSignature.numerator;
          activeDenominator = measure.timeSignature.denominator;
        }
        const measureBeats = measure.durationTicks / ppq;
        const beatStep = activeDenominator === 8 && activeNumerator % 3 === 0 ? 1.5 : 4 / activeDenominator;
        const beatsInBar = Math.max(1, Math.round(measureBeats / beatStep));

        for (let i = 0; i < beatsInBar; i++) {
          const beatPos = runningBeat + i * beatStep;
          anchors.push({
            anchorId: `ba_m${measure.measureNumber}_b${i + 1}`,
            musicalBeat: beatPos,
            audioMs: beatPos * msPerBeat,
            measureNumber: measure.measureNumber,
            beatInMeasure: i + 1,
            isDownbeat: i === 0,
            lockedByUser: false,
          });
        }
        runningBeat += measureBeats;
      }

      // Add terminal anchor at exact end of last measure
      anchors.push({
        anchorId: 'ba_end',
        musicalBeat: runningBeat,
        audioMs: runningBeat * msPerBeat,
        measureNumber: score.measures[score.measures.length - 1].measureNumber + 1,
        beatInMeasure: 1,
        isDownbeat: true,
        lockedByUser: false,
      });
    }

    return new TimeMap({ anchors, nominalBpm: bpm }, ppq);
  }

  public getAnchors(): readonly BeatAnchor[] {
    return this.anchors;
  }

  public getDurationMs(): number {
    if (this.timesMs.length === 0) return 0;
    return this.timesMs[this.timesMs.length - 1];
  }

  public getTotalTicks(): number {
    if (this.ticks.length === 0) return 0;
    return this.ticks[this.ticks.length - 1];
  }

  /**
   * Map a canonical score tick (quarter note = ppq = 960) to audio milliseconds.
   */
  public tickToAudioMs(tick: number): number {
    const n = this.ticks.length;
    if (n === 0) {
      return (tick / this.ppq) * (60000 / this.nominalBpm);
    }
    if (n === 1) {
      const deltaBeats = (tick - this.ticks[0]) / this.ppq;
      return this.timesMs[0] + deltaBeats * (60000 / this.nominalBpm);
    }

    // Extrapolate before first anchor using first segment tempo
    if (tick <= this.ticks[0]) {
      const slope = (this.timesMs[1] - this.timesMs[0]) / (this.ticks[1] - this.ticks[0]);
      return this.timesMs[0] + (tick - this.ticks[0]) * slope;
    }

    // Extrapolate after last anchor using last segment tempo
    if (tick >= this.ticks[n - 1]) {
      const slope =
        (this.timesMs[n - 1] - this.timesMs[n - 2]) / (this.ticks[n - 1] - this.ticks[n - 2]);
      return this.timesMs[n - 1] + (tick - this.ticks[n - 1]) * slope;
    }

    const idx = this.findSegmentIndex(this.ticks, tick);
    const t0 = this.ticks[idx];
    const t1 = this.ticks[idx + 1];
    const ms0 = this.timesMs[idx];
    const ms1 = this.timesMs[idx + 1];
    const frac = (tick - t0) / (t1 - t0);
    return ms0 + frac * (ms1 - ms0);
  }

  /**
   * Map audio milliseconds to canonical score ticks (exact inverse of tickToAudioMs).
   */
  public audioMsToTick(audioMs: number): number {
    const n = this.timesMs.length;
    if (n === 0) {
      return (audioMs / (60000 / this.nominalBpm)) * this.ppq;
    }
    if (n === 1) {
      const deltaMs = audioMs - this.timesMs[0];
      return this.ticks[0] + (deltaMs / (60000 / this.nominalBpm)) * this.ppq;
    }

    // Extrapolate before first anchor
    if (audioMs <= this.timesMs[0]) {
      const invSlope = (this.ticks[1] - this.ticks[0]) / (this.timesMs[1] - this.timesMs[0]);
      return this.ticks[0] + (audioMs - this.timesMs[0]) * invSlope;
    }

    // Extrapolate after last anchor
    if (audioMs >= this.timesMs[n - 1]) {
      const invSlope =
        (this.ticks[n - 1] - this.ticks[n - 2]) / (this.timesMs[n - 1] - this.timesMs[n - 2]);
      return this.ticks[n - 1] + (audioMs - this.timesMs[n - 1]) * invSlope;
    }

    const idx = this.findSegmentIndex(this.timesMs, audioMs);
    const ms0 = this.timesMs[idx];
    const ms1 = this.timesMs[idx + 1];
    const t0 = this.ticks[idx];
    const t1 = this.ticks[idx + 1];
    const frac = (audioMs - ms0) / (ms1 - ms0);
    return t0 + frac * (t1 - t0);
  }

  /**
   * Map audio milliseconds to a 1-indexed { measureNumber, beat } position.
   */
  public audioMsToMeasureBeat(audioMs: number): MeasureBeatPos {
    const n = this.anchors.length;
    if (n === 0) {
      const beats = Math.max(0, audioMs / (60000 / this.nominalBpm));
      return {
        measureNumber: Math.floor(beats / 4) + 1,
        beat: (beats % 4) + 1,
      };
    }

    if (audioMs <= this.timesMs[0]) {
      return {
        measureNumber: this.anchors[0].measureNumber,
        beat: this.anchors[0].beatInMeasure,
      };
    }

    if (n === 1 || audioMs >= this.timesMs[n - 1]) {
      const last = this.anchors[n - 1];
      const extraTick = this.audioMsToTick(audioMs) - this.ticks[n - 1];
      const extraBeats = Math.max(0, extraTick / this.ppq);
      // Assume 4 beats per measure beyond the final anchor unless a previous measure span is known
      const beatsPerMeasure = this.estimateBeatsPerMeasureAtEnd();
      const totalBeatOffset = last.beatInMeasure - 1 + extraBeats;
      const extraMeasures = Math.floor(totalBeatOffset / beatsPerMeasure);
      const beatInMeasure = (totalBeatOffset % beatsPerMeasure) + 1;
      return {
        measureNumber: last.measureNumber + extraMeasures,
        beat: beatInMeasure,
      };
    }

    const idx = this.findSegmentIndex(this.timesMs, audioMs);
    const a0 = this.anchors[idx];
    const a1 = this.anchors[idx + 1];
    const frac = (audioMs - a0.audioMs) / (a1.audioMs - a0.audioMs);

    if (a1.measureNumber === a0.measureNumber) {
      return {
        measureNumber: a0.measureNumber,
        beat: a0.beatInMeasure + frac * (a1.beatInMeasure - a0.beatInMeasure),
      };
    }

    // Crossing barline: interpolate across the beats remaining in a0's measure
    const deltaMusicalBeats = a1.musicalBeat - a0.musicalBeat;
    return {
      measureNumber: a0.measureNumber,
      beat: a0.beatInMeasure + frac * deltaMusicalBeats,
    };
  }

  /**
   * Map a 1-indexed (measureNumber, beat) position to audio milliseconds.
   */
  public measureBeatToAudioMs(measureNumber: number, beat: number = 1): number {
    if (this.anchors.length === 0) {
      const totalBeats = (measureNumber - 1) * 4 + (beat - 1);
      return totalBeats * (60000 / this.nominalBpm);
    }

    // Find best anchor in the requested measure with beatInMeasure <= beat
    let bestAnchor: BeatAnchor | null = null;
    for (const anchor of this.anchors) {
      if (anchor.measureNumber === measureNumber && anchor.beatInMeasure <= beat + 1e-6) {
        bestAnchor = anchor;
      } else if (anchor.measureNumber > measureNumber) {
        break;
      }
    }

    if (!bestAnchor) {
      // Fallback to first anchor of the measure if beat < first beatInMeasure
      bestAnchor = this.anchors.find((a) => a.measureNumber === measureNumber) ?? null;
    }

    if (bestAnchor) {
      const targetBeat = bestAnchor.musicalBeat + (beat - bestAnchor.beatInMeasure);
      return this.tickToAudioMs(targetBeat * this.ppq);
    }

    // Beyond known measures: extrapolate from last anchor
    const last = this.anchors[this.anchors.length - 1];
    const beatsPerMeasure = this.estimateBeatsPerMeasureAtEnd();
    const targetBeat =
      last.musicalBeat +
      (measureNumber - last.measureNumber) * beatsPerMeasure +
      (beat - last.beatInMeasure);
    return this.tickToAudioMs(targetBeat * this.ppq);
  }

  /**
   * Instantaneous local tempo in BPM at a given audio time in milliseconds.
   */
  public getTempoAtMs(audioMs: number): number {
    const n = this.anchors.length;
    if (n < 2) {
      return this.nominalBpm;
    }
    let idx: number;
    if (audioMs <= this.timesMs[0]) {
      idx = 0;
    } else if (audioMs >= this.timesMs[n - 1]) {
      idx = n - 2;
    } else {
      idx = this.findSegmentIndex(this.timesMs, audioMs);
    }
    const deltaBeats = this.anchors[idx + 1].musicalBeat - this.anchors[idx].musicalBeat;
    const deltaMs = this.timesMs[idx + 1] - this.timesMs[idx];
    if (deltaMs <= 0 || deltaBeats <= 0) {
      return this.nominalBpm;
    }
    return (deltaBeats * 60000) / deltaMs;
  }

  /**
   * Instantaneous local tempo in BPM at a given canonical score tick.
   */
  public getTempoAtTick(tick: number): number {
    return this.getTempoAtMs(this.tickToAudioMs(tick));
  }

  private findSegmentIndex(arr: readonly number[], value: number): number {
    let low = 0;
    let high = arr.length - 2;
    while (low <= high) {
      const mid = (low + high) >>> 1;
      if (value < arr[mid]) {
        high = mid - 1;
      } else if (value >= arr[mid + 1]) {
        low = mid + 1;
      } else {
        return mid;
      }
    }
    return Math.max(0, Math.min(arr.length - 2, low));
  }

  private estimateBeatsPerMeasureAtEnd(): number {
    // Look for the last two downbeats to infer beats per measure
    const downbeats: BeatAnchor[] = [];
    for (let i = this.anchors.length - 1; i >= 0 && downbeats.length < 2; i--) {
      if (this.anchors[i].isDownbeat) {
        downbeats.push(this.anchors[i]);
      }
    }
    if (downbeats.length === 2) {
      const measureDiff = downbeats[0].measureNumber - downbeats[1].measureNumber;
      const beatDiff = downbeats[0].musicalBeat - downbeats[1].musicalBeat;
      if (measureDiff > 0 && beatDiff > 0) {
        return beatDiff / measureDiff;
      }
    }
    return 4;
  }
}
