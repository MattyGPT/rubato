import type {
  Hand,
  MeasureBeatPos,
  PedalControlEvent,
  ProjectBundle,
  ScoreDocument,
  ScoreNote,
} from '@rubato/schema';
import { PianoSynth } from './PianoSynth';
import {
  DEFAULT_A4_HZ,
  TimeMap,
  buildMeasureStartTickMap,
  computeConstantPowerGains,
  spelledPitchToMidi,
} from './timeMap';
import {
  MAX_PLAYBACK_RATE,
  MIN_PLAYBACK_RATE,
  TimeStretchPlayer,
} from './TimeStretchPlayer';

export interface PedalSpanMs {
  startMs: number;
  endMs: number;
}

export const MAX_PEDAL_SUSTAIN_MS = 2600;
const RE_STRIKE_GAP_MS = 15;
const CC64_DOWN_THRESHOLD = 64;

/**
 * Compute the exact sounding release timestamp (ms) of a piano note given active
 * sustain pedal spans and optional next re-strike of the same MIDI pitch.
 *
 * If the key release (`offsetMs`) occurs while a sustain pedal span is depressed
 * (`span.startMs <= offsetMs && offsetMs < span.endMs`), the dampers stay lifted
 * until `span.endMs` (clamped just before `nextSamePitchOnsetMs - 15` on key re-strike,
 * and capped at `onsetMs + 2600` so pedaled harmonies fade cleanly without mud).
 */
export function computePedalSustainedOffsetMs(
  onsetMs: number,
  offsetMs: number,
  pedalSpans: ReadonlyArray<PedalSpanMs>,
  nextSamePitchOnsetMs?: number | null,
): number {
  const dryOffMs = Math.max(onsetMs + 30, offsetMs);
  let sustainedEndMs = dryOffMs;

  for (const span of pedalSpans) {
    if (span.endMs <= span.startMs) continue;
    if (span.startMs <= dryOffMs && dryOffMs < span.endMs) {
      sustainedEndMs = Math.max(sustainedEndMs, span.endMs);
    }
  }

  if (sustainedEndMs <= dryOffMs) {
    return dryOffMs;
  }

  sustainedEndMs = Math.min(sustainedEndMs, onsetMs + MAX_PEDAL_SUSTAIN_MS);

  if (
    typeof nextSamePitchOnsetMs === 'number' &&
    Number.isFinite(nextSamePitchOnsetMs) &&
    nextSamePitchOnsetMs > onsetMs
  ) {
    const reStrikeCap = Math.max(onsetMs + 30, nextSamePitchOnsetMs - RE_STRIKE_GAP_MS);
    sustainedEndMs = Math.min(sustainedEndMs, reStrikeCap);
  }

  return Math.max(onsetMs + 30, sustainedEndMs);
}

function derivePedalSpansFromEvents(
  pedalEvents: ReadonlyArray<PedalControlEvent>,
  fallbackEndMs: number,
): PedalSpanMs[] {
  const spans: PedalSpanMs[] = [];
  let downAtMs: number | null = null;
  for (const ev of pedalEvents) {
    if (ev.pedalType !== 'sustain') continue;
    if (ev.value >= CC64_DOWN_THRESHOLD) {
      if (downAtMs === null) {
        downAtMs = ev.timeMs;
      }
    } else if (downAtMs !== null) {
      if (ev.timeMs > downAtMs) {
        spans.push({ startMs: downAtMs, endMs: ev.timeMs });
      }
      downAtMs = null;
    }
  }
  if (downAtMs !== null && fallbackEndMs > downAtMs) {
    spans.push({ startMs: downAtMs, endMs: fallbackEndMs });
  }
  return spans;
}

export interface ScheduledPlaybackNote {
  id: string;
  perfNoteId: string | null;
  scoreNoteIds: string[];
  onsetMs: number;
  offsetMs: number;
  effectiveOffsetMs: number;
  pitchMidi: number;
  velocity: number;
  hand: Hand;
}

export interface ActivePlaybackNote {
  id: string;
  perfNoteId: string | null;
  scoreNoteIds: string[];
  pitchMidi: number;
  velocity: number;
  hand: Hand;
}

export interface PlaybackState {
  isPlaying: boolean;
  currentTimeMs: number;
  durationMs: number;
  playbackRate: number;
  abBlend: number;
  loopEnabled: boolean;
  loopStartMs: number;
  loopEndMs: number;
  rhMuted: boolean;
  lhMuted: boolean;
  rhSolo: boolean;
  lhSolo: boolean;
  tuneToRecording: boolean;
  detectedA4Hz: number;
  activeA4Hz: number;
  hasOriginalAudio: boolean;
  latencyMs: number;
}

export type PlaybackStateListener = (state: PlaybackState) => void;

const SCHEDULER_INTERVAL_MS = 45;
const LOOKAHEAD_SEC = 0.5;

/**
 * Single-AudioContext master clock synchronizing Layer 0 Original Audio (TimeStretchPlayer)
 * and Synthesized Grand Piano (PianoSynth) within < 5 ms drift:
 * - Constant-power A/B crossfader (cos/sin law + flipAB())
 * - Pitch-preserving playback rate (0.25x-2.0x) with live seamless re-anchoring
 * - Explicit algorithmic latency compensation between TimeStretchPlayer and PianoSynth
 * - Exact A4 micro-tuning lock (sync to recording detectedA4Hz or toggle back to 440 Hz)
 * - RH / LH solo & mute, loop region, instant note auditioning, and jitter-free 60fps getCurrentTimeMs()
 */
export class PlaybackEngine {
  private ctx: AudioContext | null = null;
  private synth: PianoSynth;
  private stretchPlayer: TimeStretchPlayer;
  private originalGainNode: GainNode | null = null;
  private synthGainNode: GainNode | null = null;
  private masterGainNode: GainNode | null = null;

  private timeMap: TimeMap = new TimeMap();
  private scheduledNotes: ScheduledPlaybackNote[] = [];
  private prefixMaxOffsetMs: number[] = [];
  private pedalSpansMs: PedalSpanMs[] = [];
  private pedalEvents: PedalControlEvent[] = [];
  private scorePedalProjects = new Set<string>();

  private isPlaying = false;
  private durationMs = 0;
  private playbackRate = 1.0;
  private abBlend = 1.0; // Default 100% synth until original audio is loaded
  private synthMasterGain = 1.0;
  private loopEnabled = false;
  private loopStartMs = 0;
  private loopEndMs = 0;

  private rhMuted = false;
  private lhMuted = false;
  private rhSolo = false;
  private lhSolo = false;

  private tuneToRecording = true;
  private detectedA4Hz = DEFAULT_A4_HZ;
  private customA4Hz: number | null = null;

  private anchorTimeSec = 0;
  private anchorWallSec = 0;
  private anchorPosMs = 0;
  private clockMode: 'audio' | 'wall' = 'wall';
  private playGeneration = 0;
  private loadedProjectId: string | null = null;
  private loadedTakeId: string | null = null;
  private schedulerTimer: ReturnType<typeof setInterval> | null = null;
  private lastScheduledMs = -1;
  private nextNoteCursor = 0;
  private nextPedalCursor = 0;
  private scheduledVoiceKeys = new Set<string>();

  private listeners = new Set<PlaybackStateListener>();
  private disposed = false;

  constructor(audioContext?: AudioContext | null) {
    this.ctx = audioContext === undefined ? this.tryCreateAudioContext() : audioContext;
    this.synth = new PianoSynth(this.ctx);
    this.stretchPlayer = new TimeStretchPlayer(this.ctx);
    this.connectMixerGraph();
    this.applyCrossfadeGains();
    this.applyTuning();
  }

  public isDisposed(): boolean {
    return this.disposed;
  }

  private tryCreateAudioContext(): AudioContext | null {
    if (typeof globalThis === 'undefined') return null;
    const AudioCtx =
      globalThis.AudioContext ??
      (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return null;
    try {
      // Use 'playback' buffer sizing (40-80ms on Linux PipeWire) to prevent 2.6ms interactive xruns
      return new AudioCtx({ latencyHint: 'playback' });
    } catch {
      try {
        return new AudioCtx();
      } catch {
        return null;
      }
    }
  }

  private connectMixerGraph(): void {
    const ctx = this.ctx;
    if (!ctx) return;

    this.originalGainNode = ctx.createGain();
    this.synthGainNode = ctx.createGain();
    this.masterGainNode = ctx.createGain();
    this.masterGainNode.gain.value = 1.0;

    const stretchOut = this.stretchPlayer.getOutputNode();
    const synthOut = this.synth.getOutputNode();

    if (stretchOut) {
      stretchOut.connect(this.originalGainNode);
    }
    if (synthOut) {
      synthOut.connect(this.synthGainNode);
    }

    this.originalGainNode.connect(this.masterGainNode);
    this.synthGainNode.connect(this.masterGainNode);
    this.masterGainNode.connect(ctx.destination);
  }

  /**
   * Load a full ProjectBundle (Layers 0-3): updates TimeMap, scheduled notes, pedal curve,
   * detected A4 tuning, and duration cleanly without interrupting user settings.
   */
  public loadProject(bundle: ProjectBundle): void {
    if (this.disposed) return;
    const wasPlaying = this.isPlaying;
    const prevTimeMs = this.getCurrentTimeMs();
    if (wasPlaying) {
      this.pause();
    }

    const nextProjectId = bundle.manifest.projectId;
    const activeTake =
      bundle.audioMeta.takes.find((t) => t.takeId === bundle.audioMeta.activeTakeId) ??
      bundle.audioMeta.takes[0] ??
      null;
    const nextTakeId = activeTake?.takeId ?? null;

    // Clear stale Layer 0 audio buffer when switching to a different project or take
    if (
      (this.loadedProjectId !== null && this.loadedProjectId !== nextProjectId) ||
      (this.loadedTakeId !== null && this.loadedTakeId !== nextTakeId)
    ) {
      this.stretchPlayer.clearAudio();
    }
    this.loadedProjectId = nextProjectId;
    this.loadedTakeId = nextTakeId;

    this.timeMap = TimeMap.fromScore(bundle.score, bundle.musicality?.tempoMap ?? null);

    // Extract detected A4 tuning from active take or performance run
    const takeA4 =
      activeTake?.tuningAnalysis.userOverrideA4Hz ?? activeTake?.tuningAnalysis.detectedA4Hz;
    const perfA4 = bundle.performance?.a4HzUsed;
    this.detectedA4Hz =
      typeof takeA4 === 'number' && takeA4 >= 380 && takeA4 <= 500
        ? takeA4
        : typeof perfA4 === 'number' && perfA4 >= 380 && perfA4 <= 500
          ? perfA4
          : DEFAULT_A4_HZ;
    this.applyTuning();

    // Build bidirectional score-note linkage map by perfNoteId so playback reflects user edits
    // (edited pitch, moved RH/LH staff, and deleted score notes) while preserving exact Layer 1 audio ms!
    const scoreNotesByPerfId = new Map<string, ScoreNote[]>();
    let totalScoreNotes = 0;
    for (const measure of bundle.score.measures) {
      for (const note of measure.notes) {
        totalScoreNotes++;
        for (const pid of note.sourcePerfNoteIds) {
          let list = scoreNotesByPerfId.get(pid);
          if (!list) {
            list = [];
            scoreNotesByPerfId.set(pid, list);
          }
          list.push(note);
        }
      }
    }

    const events: ScheduledPlaybackNote[] = [];
    const assignments = bundle.musicality?.noteAssignments ?? {};
    const hasLinkedScore = totalScoreNotes > 0 && scoreNotesByPerfId.size > 0;

    if (bundle.performance && bundle.performance.notes.length > 0) {
      for (const pn of bundle.performance.notes) {
        const assignment = assignments[pn.perfNoteId];
        const linkedScoreNotes = scoreNotesByPerfId.get(pn.perfNoteId) ?? [];

        // If this Layer 1 note was quantized into the score and later deleted by the user, skip it
        if (hasLinkedScore && assignment && linkedScoreNotes.length === 0) {
          continue;
        }

        const primaryScoreNote = linkedScoreNotes[0];
        const pitchMidi = primaryScoreNote
          ? spelledPitchToMidi(primaryScoreNote.pitch)
          : pn.pitchMidi;
        const hand: Hand = primaryScoreNote
          ? primaryScoreNote.staff === 1
            ? 'RH'
            : 'LH'
          : (assignment?.hand ?? (pitchMidi >= 60 ? 'RH' : 'LH'));

        events.push({
          id: pn.perfNoteId,
          perfNoteId: pn.perfNoteId,
          scoreNoteIds: linkedScoreNotes.map((n) => n.noteId),
          onsetMs: pn.onsetMs,
          offsetMs: Math.max(pn.onsetMs + 30, pn.offsetMs),
          effectiveOffsetMs: Math.max(pn.offsetMs, pn.effectiveOffsetMs),
          pitchMidi,
          velocity: pn.velocity,
          hand,
        });
      }

      // Also include user-entered score notes that have no Layer 1 sourcePerfNoteIds
      this.appendScoreOnlyNotes(bundle.score, events, true);
    } else {
      // Score-only playback synthesized via TimeMap
      this.appendScoreOnlyNotes(bundle.score, events, false);
    }

    events.sort((a, b) => a.onsetMs - b.onsetMs || a.pitchMidi - b.pitchMidi);

    // Build authoritative sustain pedal spans:
    // Layer 3 ScoreSpanner(kind === 'pedal') takes full precedence so adding/editing/clearing
    // Ped. markings in the score immediately changes what PianoSynth sustains!
    const measureStartMap = buildMeasureStartTickMap(bundle.score);
    const scorePedalSpanners = bundle.score.spanners.filter((s) => s.kind === 'pedal');
    const fallbackEndMs = Math.max(
      activeTake?.durationMs ?? 0,
      this.timeMap.getDurationMs(),
      events.reduce((max, ev) => Math.max(max, ev.offsetMs), 0),
    );

    if (scorePedalSpanners.length > 0) {
      this.scorePedalProjects.add(nextProjectId);
      const spans: PedalSpanMs[] = [];
      for (const sp of scorePedalSpanners) {
        const mStartTick = measureStartMap.get(sp.startMeasure) ?? 0;
        const mEndTick = measureStartMap.get(sp.endMeasure) ?? mStartTick;
        const startMs = this.timeMap.tickToAudioMs(mStartTick + Math.max(0, sp.startTick));
        const endMs = this.timeMap.tickToAudioMs(mEndTick + Math.max(0, sp.endTick));
        if (endMs > startMs) {
          spans.push({ startMs, endMs });
        }
      }
      spans.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
      this.pedalSpansMs = spans;
      this.pedalEvents = spans
        .flatMap((span, idx): PedalControlEvent[] => [
          {
            eventId: `score_ped_dn_${idx}`,
            pedalType: 'sustain',
            timeMs: span.startMs,
            value: 127,
            confidence: 1,
          },
          {
            eventId: `score_ped_up_${idx}`,
            pedalType: 'sustain',
            timeMs: span.endMs,
            value: 0,
            confidence: 1,
          },
        ])
        .sort((a, b) => a.timeMs - b.timeMs || a.value - b.value);
    } else {
      const scoreClearedPedals =
        bundle.score.measures.length > 0 &&
        (this.scorePedalProjects.has(nextProjectId) ||
          (bundle.musicality?.pedalSpans.length ?? 0) > 0 ||
          bundle.musicality?.params.pedalNotationStyle === 'hidden');
      const perfPedals = [...(bundle.performance?.pedalEvents ?? [])]
        .filter((e) => e.pedalType === 'sustain')
        .sort((a, b) => a.timeMs - b.timeMs);

      if (!scoreClearedPedals && perfPedals.length > 0) {
        this.pedalEvents = perfPedals;
        this.pedalSpansMs = derivePedalSpansFromEvents(perfPedals, fallbackEndMs);
      } else {
        this.pedalEvents = [];
        this.pedalSpansMs = [];
      }
    }

    // Compute exact pedal-sustained sounding release per note in O(N log P) time:
    // 1) Reverse pass computes exact next strictly-greater same-pitch onset in O(N)
    const nextSamePitchOnsets = new Float64Array(events.length);
    nextSamePitchOnsets.fill(-1);
    const lastOnsetByPitch = new Float64Array(128).fill(-1);
    const prevDistinctOnsetByPitch = new Float64Array(128).fill(-1);
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i];
      const p = ev.pitchMidi >= 0 && ev.pitchMidi < 128 ? ev.pitchMidi : -1;
      if (p >= 0) {
        const lastOn = lastOnsetByPitch[p];
        if (lastOn >= 0) {
          if (lastOn > ev.onsetMs) {
            nextSamePitchOnsets[i] = lastOn;
            prevDistinctOnsetByPitch[p] = lastOn;
            lastOnsetByPitch[p] = ev.onsetMs;
          } else {
            // Simultaneous same-pitch onset: use previously recorded strictly-greater onset
            nextSamePitchOnsets[i] = prevDistinctOnsetByPitch[p];
          }
        } else {
          lastOnsetByPitch[p] = ev.onsetMs;
        }
      }
    }

    // 2) Prefix-max endMs over sorted pedalSpansMs allows O(log P) lookup per note
    const spans = this.pedalSpansMs;
    const spanPrefixMaxEnd = new Float64Array(spans.length);
    let maxSpanEnd = Number.NEGATIVE_INFINITY;
    for (let s = 0; s < spans.length; s++) {
      if (spans[s].endMs > maxSpanEnd) maxSpanEnd = spans[s].endMs;
      spanPrefixMaxEnd[s] = maxSpanEnd;
    }

    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      const nextOn = nextSamePitchOnsets[i] >= 0 ? nextSamePitchOnsets[i] : null;
      if (spans.length === 0) {
        ev.effectiveOffsetMs = Math.max(ev.onsetMs + 30, ev.offsetMs);
        continue;
      }
      const dryOffMs = Math.max(ev.onsetMs + 30, ev.offsetMs);
      // Binary search rightmost span with startMs <= dryOffMs
      let lo = 0;
      let hi = spans.length - 1;
      let rightIdx = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        if (spans[mid].startMs <= dryOffMs) {
          rightIdx = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      let sustainedEndMs = dryOffMs;
      for (let s = rightIdx; s >= 0; s--) {
        if (spanPrefixMaxEnd[s] <= dryOffMs) break;
        const sp = spans[s];
        if (sp.endMs > sp.startMs && sp.startMs <= dryOffMs && dryOffMs < sp.endMs) {
          if (sp.endMs > sustainedEndMs) sustainedEndMs = sp.endMs;
        }
      }
      if (sustainedEndMs > dryOffMs) {
        sustainedEndMs = Math.min(sustainedEndMs, ev.onsetMs + MAX_PEDAL_SUSTAIN_MS);
        if (nextOn !== null && nextOn > ev.onsetMs) {
          const reStrikeCap = Math.max(ev.onsetMs + 30, nextOn - RE_STRIKE_GAP_MS);
          sustainedEndMs = Math.min(sustainedEndMs, reStrikeCap);
        }
        ev.effectiveOffsetMs = Math.max(ev.onsetMs + 30, sustainedEndMs);
      } else {
        ev.effectiveOffsetMs = dryOffMs;
      }
    }

    this.scheduledNotes = events;
    const prefixMax = new Array<number>(events.length);
    let runningMaxOffset = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < events.length; i++) {
      if (events[i].offsetMs > runningMaxOffset) {
        runningMaxOffset = events[i].offsetMs;
      }
      prefixMax[i] = runningMaxOffset;
    }
    this.prefixMaxOffsetMs = prefixMax;
    this.nextNoteCursor = 0;
    this.nextPedalCursor = 0;

    // Derive total duration from take, TimeMap, and last note release
    const lastNoteEndMs = events.reduce(
      (max, ev) => Math.max(max, ev.effectiveOffsetMs, ev.offsetMs),
      0,
    );
    const takeDurationMs = activeTake?.durationMs ?? 0;
    const mapDurationMs = this.timeMap.getDurationMs();
    const audioBufDurationMs = this.stretchPlayer.getDurationMs();
    this.durationMs = Math.max(takeDurationMs, mapDurationMs, lastNoteEndMs, audioBufDurationMs);

    // Clamp loop range & playhead to valid bounds
    if (this.loopEndMs <= this.loopStartMs || this.loopEndMs > this.durationMs) {
      this.loopStartMs = 0;
      this.loopEndMs = Math.min(this.durationMs, 8000);
    }
    this.anchorPosMs = Math.min(prevTimeMs, this.durationMs);
    this.applyCrossfadeGains();
    this.emitState();
  }

  private appendScoreOnlyNotes(
    score: ScoreDocument,
    out: ScheduledPlaybackNote[],
    onlyUnlinked: boolean,
  ): void {
    const measureStartMap = buildMeasureStartTickMap(score);
    for (const measure of score.measures) {
      const mStartTick = measureStartMap.get(measure.measureNumber) ?? 0;
      for (const note of measure.notes) {
        if (onlyUnlinked && note.sourcePerfNoteIds.length > 0) continue;
        if (note.tieStop) continue; // Tie continuations are sustained by the tie-start note

        const startTick = mStartTick + note.onsetTick;
        const endTick = startTick + Math.max(60, note.durationTicks);
        const onsetMs = this.timeMap.tickToAudioMs(startTick);
        const offsetMs = Math.max(onsetMs + 40, this.timeMap.tickToAudioMs(endTick));
        const pitchMidi = spelledPitchToMidi(note.pitch);
        const hand: Hand = note.staff === 1 ? 'RH' : 'LH';
        out.push({
          id: `score_${note.noteId}`,
          perfNoteId: null,
          scoreNoteIds: [note.noteId],
          onsetMs,
          offsetMs,
          effectiveOffsetMs: offsetMs,
          pitchMidi,
          velocity: note.playbackVelocity ?? 76,
          hand,
        });
      }
    }
  }

  public async loadAudioBuffer(buffer: AudioBuffer): Promise<void> {
    if (this.disposed) return;
    await this.stretchPlayer.loadAudioBuffer(buffer);
    if (this.disposed) return;
    this.durationMs = Math.max(this.durationMs, this.stretchPlayer.getDurationMs());
    this.applyCrossfadeGains();
    if (this.isPlaying && (!this.ctx || this.ctx.state === 'running')) {
      this.stretchPlayer.setPlaybackRate(this.playbackRate);
      this.stretchPlayer.setLoop(this.loopEnabled, this.loopStartMs, this.loopEndMs);
      this.stretchPlayer.start(this.getCurrentTimeMs(), this.ctx ? this.ctx.currentTime : undefined);
    }
    this.emitState();
  }

  public async loadAudioUrl(url: string, headers?: Record<string, string>): Promise<void> {
    if (this.disposed) return;
    try {
      await this.stretchPlayer.loadFromUrl(url, headers);
    } catch (err) {
      if (!this.disposed) {
        console.warn('[PlaybackEngine] Failed to load/decode original audio; using Grand Piano Synth:', err);
        this.applyCrossfadeGains();
        this.emitState();
      }
      throw err;
    }
    if (this.disposed) return;
    this.durationMs = Math.max(this.durationMs, this.stretchPlayer.getDurationMs());
    this.applyCrossfadeGains();
    if (this.isPlaying && (!this.ctx || this.ctx.state === 'running')) {
      this.stretchPlayer.setPlaybackRate(this.playbackRate);
      this.stretchPlayer.setLoop(this.loopEnabled, this.loopStartMs, this.loopEndMs);
      this.stretchPlayer.start(this.getCurrentTimeMs(), this.ctx ? this.ctx.currentTime : undefined);
    }
    this.emitState();
  }

  public getTimeMap(): TimeMap {
    return this.timeMap;
  }

  public getPianoSynth(): PianoSynth {
    return this.synth;
  }

  public getTimeStretchPlayer(): TimeStretchPlayer {
    return this.stretchPlayer;
  }

  public getScheduledNotes(): readonly ScheduledPlaybackNote[] {
    return this.scheduledNotes;
  }

  /**
   * Instant zero-latency piano auditioning for interactive editing.
   */
  public auditionNote(
    pitchMidi: number,
    velocity: number = 84,
    durationSec: number = 0.45,
    hand: Hand = pitchMidi >= 60 ? 'RH' : 'LH',
  ): void {
    this.resumeContextIfNeeded();
    this.synth.auditionNote(pitchMidi, velocity, durationSec, hand);
  }

  public play(): void {
    if (this.disposed || this.isPlaying) return;
    const gen = ++this.playGeneration;

    if (this.durationMs > 0 && this.anchorPosMs >= this.durationMs - 20) {
      this.anchorPosMs = this.loopEnabled ? this.loopStartMs : 0;
    }

    this.isPlaying = true;
    this.lastScheduledMs = this.anchorPosMs - 0.001;
    this.resetCursorsForMs(this.lastScheduledMs);
    this.scheduledVoiceKeys.clear();
    this.anchorWallSec = this.wallNowSec();
    this.applyCrossfadeGains();

    if (this.ctx && this.ctx.state === 'suspended') {
      // Browser autoplay policy starts new AudioContexts suspended until a user gesture calls resume().
      // Immediately reflect playing state and re-anchor on hardware AudioContext clock once resumed.
      this.clockMode = 'wall';
      this.anchorTimeSec = this.ctx.currentTime;
      this.startSchedulerLoop();
      this.emitState();

      void this.ctx
        .resume()
        .then(() => {
          if (
            this.disposed ||
            !this.isPlaying ||
            this.playGeneration !== gen ||
            !this.ctx ||
            this.ctx.state !== 'running'
          ) {
            return;
          }
          const wallElapsedSec = Math.max(0, this.wallNowSec() - this.anchorWallSec);
          if (wallElapsedSec >= 0.15) {
            this.anchorPosMs = this.getCurrentTimeMs();
          }
          const resumedSec = this.ctx.currentTime;
          this.anchorTimeSec = resumedSec;
          this.anchorWallSec = this.wallNowSec();
          this.clockMode = 'audio';
          this.lastScheduledMs = this.anchorPosMs - 0.001;
          this.resetCursorsForMs(this.lastScheduledMs);
          this.scheduledVoiceKeys.clear();
          this.applyCrossfadeGains();

          const pedalVal = this.getSustainValueAtMs(this.anchorPosMs);
          this.synth.setSustainPedal(pedalVal, resumedSec);

          if (this.stretchPlayer.hasAudio()) {
            this.stretchPlayer.setPlaybackRate(this.playbackRate);
            this.stretchPlayer.setLoop(this.loopEnabled, this.loopStartMs, this.loopEndMs);
            this.stretchPlayer.start(this.anchorPosMs, resumedSec);
          }

          this.runSchedulerTick();
          this.emitState();
        })
        .catch((err) => {
          console.warn('[PlaybackEngine] AudioContext.resume() blocked or failed:', err);
        });
      return;
    }

    const useAudioClock = Boolean(this.ctx && this.ctx.state === 'running');
    this.clockMode = useAudioClock ? 'audio' : 'wall';
    const startSec = useAudioClock && this.ctx ? this.ctx.currentTime : this.anchorWallSec;
    this.anchorTimeSec = startSec;

    // Restore current CC64 sustain state at playhead
    const pedalVal = this.getSustainValueAtMs(this.anchorPosMs);
    this.synth.setSustainPedal(pedalVal, startSec);

    if (this.stretchPlayer.hasAudio()) {
      this.stretchPlayer.setPlaybackRate(this.playbackRate);
      this.stretchPlayer.setLoop(this.loopEnabled, this.loopStartMs, this.loopEndMs);
      this.stretchPlayer.start(this.anchorPosMs, startSec);
    }

    this.runSchedulerTick();
    this.startSchedulerLoop();
    this.emitState();
  }

  public pause(): void {
    if (!this.isPlaying) return;
    this.playGeneration++;
    const pos = this.getCurrentTimeMs();
    this.isPlaying = false;
    this.anchorPosMs = pos;
    this.anchorTimeSec = this.nowSec();
    this.anchorWallSec = this.wallNowSec();

    this.stopSchedulerLoop();
    this.stretchPlayer.stop();
    this.synth.setSustainPedal(0);
    this.synth.allNotesOff(false);
    this.scheduledVoiceKeys.clear();
    this.emitState();
  }

  public stop(): void {
    this.playGeneration++;
    this.isPlaying = false;
    this.anchorPosMs = this.loopEnabled ? this.loopStartMs : 0;
    this.anchorTimeSec = this.nowSec();
    this.anchorWallSec = this.wallNowSec();

    this.stopSchedulerLoop();
    this.stretchPlayer.stop();
    this.synth.setSustainPedal(0);
    this.synth.allNotesOff(true);
    this.scheduledVoiceKeys.clear();
    this.emitState();
  }

  public togglePlay(): void {
    if (this.isPlaying) {
      this.pause();
    } else {
      this.play();
    }
  }

  public seekMs(ms: number): void {
    const clamped = Math.max(0, this.durationMs > 0 ? Math.min(this.durationMs, ms) : ms);
    const now = this.nowSec();
    this.anchorPosMs = clamped;
    this.anchorTimeSec = now;
    this.anchorWallSec = this.wallNowSec();
    this.lastScheduledMs = clamped - 0.001;
    this.resetCursorsForMs(this.lastScheduledMs);

    if (this.isPlaying) {
      this.synth.setSustainPedal(0, now);
      this.synth.allNotesOff(true);
      this.scheduledVoiceKeys.clear();
      const pedalVal = this.getSustainValueAtMs(clamped);
      this.synth.setSustainPedal(pedalVal, now + 0.005);
      if (this.stretchPlayer.hasAudio() && (!this.ctx || this.ctx.state === 'running')) {
        this.stretchPlayer.seek(clamped);
      }
      this.runSchedulerTick();
    }

    this.emitState();
  }

  public seekTick(tick: number): void {
    const ms = this.timeMap.tickToAudioMs(tick);
    this.seekMs(ms);
  }

  public setPlaybackRate(rate: number): void {
    const clamped = Math.max(MIN_PLAYBACK_RATE, Math.min(MAX_PLAYBACK_RATE, rate));
    if (Math.abs(clamped - this.playbackRate) < 1e-6) return;

    const currentMs = this.getCurrentTimeMs();
    const now = this.nowSec();
    this.anchorPosMs = currentMs;
    this.anchorTimeSec = now;
    this.anchorWallSec = this.wallNowSec();
    this.playbackRate = clamped;

    this.stretchPlayer.setPlaybackRate(clamped);

    if (this.isPlaying) {
      // Clear already-scheduled future notes so their timing re-aligns cleanly to new rate
      this.synth.allNotesOff(false);
      this.scheduledVoiceKeys.clear();
      this.lastScheduledMs = currentMs - 0.001;
      this.resetCursorsForMs(this.lastScheduledMs);
      this.runSchedulerTick();
    }

    this.emitState();
  }

  private isSynthAudible(): boolean {
    const { synthGain } = this.getEffectiveGains();
    return synthGain >= 0.005 && this.synthMasterGain >= 0.005;
  }

  /**
   * Constant-power A/B crossfader:
   * 0.0 = 100% Original Mic, 1.0 = 100% Grand Piano Synth.
   */
  public setAbBlend(blend: number): void {
    const clamped = Number.isFinite(blend) ? Math.max(0, Math.min(1, blend)) : 1;
    if (Math.abs(clamped - this.abBlend) < 1e-6) return;
    const wasAudible = this.isSynthAudible();
    this.abBlend = clamped;
    this.applyCrossfadeGains();
    const nowAudible = this.isSynthAudible();

    if (this.isPlaying) {
      if (wasAudible && !nowAudible) {
        this.synth.allNotesOff(false);
        this.scheduledVoiceKeys.clear();
      } else if (!wasAudible && nowAudible) {
        const currentMs = this.getCurrentTimeMs();
        this.lastScheduledMs = currentMs - 1;
        this.scheduledVoiceKeys.clear();
        this.resetCursorsForMs(this.lastScheduledMs);
        this.runSchedulerTick();
      }
    }
    this.emitState();
  }

  /**
   * Instant A/B flip (shortcut `B`): flips between 100% Original Mic (0.0) and 100% Synth (1.0).
   */
  public flipAB(): number {
    const next = this.abBlend < 0.5 ? 1.0 : 0.0;
    this.setAbBlend(next);
    return next;
  }

  /**
   * Adjust Grand Piano Synth volume boost (0.0 .. 2.5; 1.0 = 100%, 2.0 = 200%).
   */
  public setSynthGain(gain: number): void {
    const clamped = Number.isFinite(gain) ? Math.max(0, Math.min(2.5, gain)) : 1.0;
    if (Math.abs(clamped - this.synthMasterGain) < 1e-6) return;
    const wasAudible = this.isSynthAudible();
    this.synthMasterGain = clamped;
    this.synth.setMasterGain(clamped);
    const nowAudible = this.isSynthAudible();

    if (this.isPlaying) {
      if (wasAudible && !nowAudible) {
        this.synth.allNotesOff(false);
        this.scheduledVoiceKeys.clear();
      } else if (!wasAudible && nowAudible) {
        const currentMs = this.getCurrentTimeMs();
        this.lastScheduledMs = currentMs - 1;
        this.scheduledVoiceKeys.clear();
        this.resetCursorsForMs(this.lastScheduledMs);
        this.runSchedulerTick();
      }
    }
    this.emitState();
  }

  public getSynthGain(): number {
    return this.synthMasterGain;
  }

  public setLoop(enabled: boolean, startMs?: number, endMs?: number): void {
    this.loopEnabled = enabled;
    if (startMs !== undefined) {
      this.loopStartMs = Math.max(0, startMs);
    }
    if (endMs !== undefined) {
      this.loopEndMs = Math.max(this.loopStartMs, endMs);
    }
    this.stretchPlayer.setLoop(this.loopEnabled, this.loopStartMs, this.loopEndMs);
    this.emitState();
  }

  public setRhMuted(muted: boolean): void {
    this.rhMuted = muted;
    this.synth.setHandMix({ rhMuted: muted });
    this.emitState();
  }

  public setLhMuted(muted: boolean): void {
    this.lhMuted = muted;
    this.synth.setHandMix({ lhMuted: muted });
    this.emitState();
  }

  public setRhSolo(solo: boolean): void {
    this.rhSolo = solo;
    this.synth.setHandMix({ rhSolo: solo });
    this.emitState();
  }

  public setLhSolo(solo: boolean): void {
    this.lhSolo = solo;
    this.synth.setHandMix({ lhSolo: solo });
    this.emitState();
  }

  /**
   * Toggle A4 micro-tuning lock:
   * - true: lock synth to Layer 0 recording's detectedA4Hz (zero beating in A/B blend)
   * - false: revert synth to concert A4 = 440.0 Hz
   */
  public setTuneToRecording(enabled: boolean): void {
    this.tuneToRecording = enabled;
    this.customA4Hz = null;
    this.applyTuning();
    this.emitState();
  }

  public setCustomA4Hz(a4Hz: number): void {
    this.customA4Hz = a4Hz;
    this.applyTuning();
    this.emitState();
  }

  public getActiveA4Hz(): number {
    if (this.customA4Hz !== null) return this.customA4Hz;
    return this.tuneToRecording ? this.detectedA4Hz : DEFAULT_A4_HZ;
  }

  /**
   * Synchronous jitter-free playhead position in audio milliseconds (safe to call at 60 fps in rAF).
   */
  public getCurrentTimeMs(): number {
    if (!this.isPlaying) {
      return this.anchorPosMs;
    }
    const elapsedSec = this.getElapsedPlaySec();
    let pos = this.anchorPosMs + elapsedSec * 1000 * this.playbackRate;

    if (this.loopEnabled && this.loopEndMs > this.loopStartMs + 50 && pos >= this.loopEndMs) {
      const span = this.loopEndMs - this.loopStartMs;
      pos = this.loopStartMs + ((pos - this.loopStartMs) % span);
    }

    if (this.durationMs > 0 && pos > this.durationMs) {
      return this.durationMs;
    }
    return pos;
  }

  public getCurrentTick(): number {
    return this.timeMap.audioMsToTick(this.getCurrentTimeMs());
  }

  public getCurrentMeasureBeat(): MeasureBeatPos {
    return this.timeMap.audioMsToMeasureBeat(this.getCurrentTimeMs());
  }

  /**
   * Return notes actively sounding at `atMs` (defaulting to current playhead)
   * for live 88-key keyboard highlight & score note glow in O(log N + K) time.
   */
  public getActiveNotes(atMs?: number): ActivePlaybackNote[] {
    const t = atMs ?? this.getCurrentTimeMs();
    const notes = this.scheduledNotes;
    if (notes.length === 0) return [];

    // Binary search for rightmost index where onsetMs <= t
    let lo = 0;
    let hi = notes.length - 1;
    let upperIdx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (notes[mid].onsetMs <= t) {
        upperIdx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (upperIdx < 0) return [];

    const active: ActivePlaybackNote[] = [];
    for (let i = upperIdx; i >= 0; i--) {
      // Stop immediately once no earlier note can still be sounding at time t
      if (this.prefixMaxOffsetMs[i] < t) break;
      const note = notes[i];
      if (note.offsetMs >= t) {
        active.push({
          id: note.id,
          perfNoteId: note.perfNoteId,
          scoreNoteIds: note.scoreNoteIds,
          pitchMidi: note.pitchMidi,
          velocity: note.velocity,
          hand: note.hand,
        });
      }
    }
    if (active.length > 1) {
      active.reverse();
    }
    return active;
  }

  public getPedalSpansMs(): ReadonlyArray<PedalSpanMs> {
    return this.pedalSpansMs;
  }

  public getState(): PlaybackState {
    return {
      isPlaying: this.isPlaying,
      currentTimeMs: this.getCurrentTimeMs(),
      durationMs: this.durationMs,
      playbackRate: this.playbackRate,
      abBlend: this.abBlend,
      loopEnabled: this.loopEnabled,
      loopStartMs: this.loopStartMs,
      loopEndMs: this.loopEndMs,
      rhMuted: this.rhMuted,
      lhMuted: this.lhMuted,
      rhSolo: this.rhSolo,
      lhSolo: this.lhSolo,
      tuneToRecording: this.tuneToRecording,
      detectedA4Hz: this.detectedA4Hz,
      activeA4Hz: this.getActiveA4Hz(),
      hasOriginalAudio: this.stretchPlayer.hasAudio(),
      latencyMs: this.stretchPlayer.getLatencyMs(),
    };
  }

  public subscribe(listener: PlaybackStateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitState(): void {
    const snapshot = this.getState();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }

  /**
   * Effective mixer gains applied to Original Audio and Grand Piano Synth buses.
   * When no Layer 0 original audio buffer is loaded, keeps Synth audible even at abBlend = 0.0
   * so pressing B or sliding to Mic never produces silent playback.
   */
  public getEffectiveGains(): { originalGain: number; synthGain: number } {
    if (!this.stretchPlayer.hasAudio()) {
      return { originalGain: 0, synthGain: 1 };
    }
    return computeConstantPowerGains(this.abBlend);
  }

  private applyCrossfadeGains(): void {
    const { originalGain, synthGain } = this.getEffectiveGains();
    const ctx = this.ctx;
    if (!ctx || !this.originalGainNode || !this.synthGainNode) return;
    const now = ctx.currentTime;
    this.originalGainNode.gain.setTargetAtTime(originalGain, now, 0.012);
    this.synthGainNode.gain.setTargetAtTime(synthGain, now, 0.012);
  }

  private applyTuning(): void {
    this.synth.setReferenceA4Hz(this.getActiveA4Hz());
  }

  private resumeContextIfNeeded(): void {
    if (this.ctx && this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {
        // Ignore browser autoplay block
      });
    }
  }

  private startSchedulerLoop(): void {
    this.stopSchedulerLoop();
    this.schedulerTimer = setInterval(() => {
      this.runSchedulerTick();
    }, SCHEDULER_INTERVAL_MS);
  }

  private stopSchedulerLoop(): void {
    if (this.schedulerTimer !== null) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
  }

  /**
   * Synchronously run a single scheduler lookahead tick (used internally and by perf benchmarks).
   */
  public stepSchedulerTick(): void {
    this.runSchedulerTick();
  }

  private resetCursorsForMs(afterMs: number): void {
    const notes = this.scheduledNotes;
    let lo = 0;
    let hi = notes.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (notes[mid].onsetMs <= afterMs) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    this.nextNoteCursor = lo;

    const pedals = this.pedalEvents;
    let pLo = 0;
    let pHi = pedals.length;
    while (pLo < pHi) {
      const mid = (pLo + pHi) >>> 1;
      if (pedals[mid].timeMs <= afterMs) {
        pLo = mid + 1;
      } else {
        pHi = mid;
      }
    }
    this.nextPedalCursor = pLo;
  }

  private runSchedulerTick(): void {
    if (!this.isPlaying || this.disposed) return;

    const nowSec = this.nowSec();
    const rawPosMs = this.anchorPosMs + this.getElapsedPlaySec() * 1000 * this.playbackRate;

    // Handle loop wrap cleanly
    if (this.loopEnabled && this.loopEndMs > this.loopStartMs + 50 && rawPosMs >= this.loopEndMs) {
      const span = this.loopEndMs - this.loopStartMs;
      const wrappedMs = this.loopStartMs + ((rawPosMs - this.loopStartMs) % span);
      this.anchorPosMs = wrappedMs;
      this.anchorTimeSec = nowSec;
      this.anchorWallSec = this.wallNowSec();
      this.lastScheduledMs = wrappedMs - 0.001;
      this.resetCursorsForMs(this.lastScheduledMs);
      this.synth.setSustainPedal(0, nowSec);
      this.synth.allNotesOff(false);
      this.scheduledVoiceKeys.clear();
      if (this.stretchPlayer.hasAudio() && (!this.ctx || this.ctx.state === 'running')) {
        this.stretchPlayer.seek(wrappedMs);
      }
      this.emitState();
    }

    // Handle end-of-piece stop
    if (!this.loopEnabled && this.durationMs > 0 && rawPosMs >= this.durationMs + 200) {
      this.pause();
      this.anchorPosMs = this.durationMs;
      this.emitState();
      return;
    }

    // Wait for AudioContext.resume() before scheduling Web Audio synth nodes so initial notes don't pile up at t=0
    if (this.ctx && this.ctx.state === 'suspended') {
      return;
    }

    const currentMs = this.getCurrentTimeMs();
    const windowEndMs = currentMs + LOOKAHEAD_SEC * 1000 * this.playbackRate;
    const effectiveEndMs =
      this.loopEnabled && this.loopEndMs > this.loopStartMs + 50
        ? Math.min(windowEndMs, this.loopEndMs)
        : windowEndMs;

    // Algorithmic latency compensation: delay synth events by TimeStretchPlayer WSOLA latency
    const latencyCompSec = this.stretchPlayer.getLatencyMs() / 1000;
    const audioNowSec = this.ctx ? this.ctx.currentTime : nowSec;

    // Advance pedal cursor monotonically in O(1) amortized time
    const pedals = this.pedalEvents;
    while (this.nextPedalCursor < pedals.length && pedals[this.nextPedalCursor].timeMs <= effectiveEndMs) {
      this.nextPedalCursor++;
    }

    // Bypass PianoSynth completely when synth is silent (e.g. 100% Original Audio / Mic mode -> 0.0% synth CPU!)
    const synthSilent = !this.isSynthAudible();
    const notes = this.scheduledNotes;
    if (synthSilent) {
      while (this.nextNoteCursor < notes.length && notes[this.nextNoteCursor].onsetMs <= effectiveEndMs) {
        this.nextNoteCursor++;
      }
      this.lastScheduledMs = Math.max(this.lastScheduledMs, effectiveEndMs);
      return;
    }

    // Schedule PianoSynth note-on & sample-accurate pedal-sustained note-off in O(1) amortized time
    while (this.nextNoteCursor < notes.length) {
      const note = notes[this.nextNoteCursor];
      if (note.onsetMs <= this.lastScheduledMs) {
        this.nextNoteCursor++;
        continue;
      }
      if (note.onsetMs > effectiveEndMs) {
        break;
      }
      this.nextNoteCursor++;

      const onSec =
        audioNowSec +
        (note.onsetMs - currentMs) / (1000 * this.playbackRate) +
        latencyCompSec;
      const soundingOffMs =
        this.loopEnabled && this.loopEndMs > this.loopStartMs + 50
          ? Math.min(note.effectiveOffsetMs, this.loopEndMs)
          : note.effectiveOffsetMs;
      const offSec =
        audioNowSec +
        (soundingOffMs - currentMs) / (1000 * this.playbackRate) +
        latencyCompSec;

      const voiceKey = `${note.id}_${Math.round(note.onsetMs)}`;
      if (!this.scheduledVoiceKeys.has(voiceKey)) {
        this.scheduledVoiceKeys.add(voiceKey);
        const safeOnSec = Math.max(audioNowSec, onSec);
        const safeOffSec = Math.max(safeOnSec + 0.03, offSec);
        const pedaledDurationSec =
          note.effectiveOffsetMs > note.offsetMs + 10 ? safeOffSec - safeOnSec : undefined;
        this.synth.noteOn(
          voiceKey,
          note.pitchMidi,
          note.velocity,
          note.hand,
          safeOnSec,
          pedaledDurationSec,
        );
        // Pass ignoreSustain=true because soundingOffMs already reflects the exact sample-accurate
        // sustain pedal release (avoiding any JS lookahead race with synchronous sustainValue!).
        this.synth.noteOff(voiceKey, safeOffSec, true);
      }
    }

    this.lastScheduledMs = Math.max(this.lastScheduledMs, effectiveEndMs);
  }

  private getSustainValueAtMs(ms: number): number {
    const pedals = this.pedalEvents;
    if (pedals.length === 0) return 0;
    let lo = 0;
    let hi = pedals.length - 1;
    let idx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (pedals[mid].timeMs <= ms) {
        idx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return idx >= 0 ? pedals[idx].value : 0;
  }

  private wallNowSec(): number {
    return typeof performance !== 'undefined' ? performance.now() / 1000 : Date.now() / 1000;
  }

  private getElapsedPlaySec(): number {
    if (this.ctx && this.ctx.state === 'running' && this.clockMode === 'audio') {
      const ctxDelta = Math.max(0, this.ctx.currentTime - this.anchorTimeSec);
      if (ctxDelta > 0) {
        return ctxDelta;
      }
      // Headless browser / null audio device fallback when ctx.currentTime stays frozen at 0
      const wallDelta = Math.max(0, this.wallNowSec() - this.anchorWallSec);
      return wallDelta > 0.15 ? wallDelta : 0;
    }
    return Math.max(0, this.wallNowSec() - this.anchorWallSec);
  }

  private nowSec(): number {
    if (this.ctx && this.ctx.state === 'running') {
      return this.ctx.currentTime;
    }
    return this.wallNowSec();
  }

  public dispose(): void {
    this.disposed = true;
    this.playGeneration++;
    this.isPlaying = false;
    this.stopSchedulerLoop();
    this.stretchPlayer.dispose();
    this.synth.dispose();
    this.listeners.clear();

    try {
      this.originalGainNode?.disconnect();
      this.synthGainNode?.disconnect();
      this.masterGainNode?.disconnect();
    } catch {
      // Safe cleanup
    }

    if (this.ctx && this.ctx.state !== 'closed') {
      void this.ctx.close().catch(() => {
        // Safe cleanup
      });
    }
    this.ctx = null;
  }
}
