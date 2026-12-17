import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  AudioWaveform,
  Crosshair,
  Music,
  Pause,
  Pencil,
  Play,
  Redo2,
  Repeat,
  SlidersHorizontal,
  Square,
  Undo2,
  Volume2,
} from 'lucide-react';
import type { TimeMap } from '@/audio-player/timeMap';
import { useStudioStore } from '@/store/useStudioStore';

export interface TransportBarProps {
  timeMap: TimeMap;
  totalMeasures: number;
  detectedA4Hz: number;
  getPlayheadMs?: () => number;
  onTogglePlay: () => void;
  onStop: () => void;
  onJumpToMeasure?: (measureNumber: number) => void;
}

const SPEED_OPTIONS = [0.5, 0.75, 1.0, 1.25, 1.5];

function formatTimecode(ms: number): string {
  const safe = Math.max(0, ms);
  const mins = Math.floor(safe / 60000);
  const secs = Math.floor((safe % 60000) / 1000);
  const tenths = Math.floor((safe % 1000) / 100);
  return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}.${tenths}`;
}

/**
 * Self-contained timecode LCD: updates DOM textContent via ref at ~15 Hz during playback
 * so TransportBar and RubatoStudioApp trigger ZERO React re-renders while playing.
 * Clicking the Bar readout opens a quick "Jump to Bar #" input (Enter to jump & scroll).
 */
const TransportTimecodeDisplay: React.FC<{
  isPlaying: boolean;
  timeMap: TimeMap;
  totalMeasures: number;
  getPlayheadMs?: () => number;
  onJumpToMeasure?: (measureNumber: number) => void;
}> = React.memo(({ isPlaying, timeMap, totalMeasures, getPlayheadMs, onJumpToMeasure }) => {
  const staticTimeMs = useStudioStore((s) => s.currentTimeMs);
  const timecodeRef = useRef<HTMLSpanElement | null>(null);
  const barBeatRef = useRef<HTMLSpanElement | null>(null);
  const bpmRef = useRef<HTMLSpanElement | null>(null);
  const [isEditingBar, setIsEditingBar] = useState(false);
  const [barDraft, setBarDraft] = useState('');

  const staticMb = timeMap.audioMsToMeasureBeat(staticTimeMs);
  const staticTcText = formatTimecode(staticTimeMs);
  const staticBarText = `Bar ${staticMb.measureNumber}:${staticMb.beat.toFixed(1)}`;
  const staticBpmText = `♩=${Math.round(timeMap.getTempoAtMs(staticTimeMs))}`;

  // Keep DOM refs synchronized whenever paused/seeked state changes
  useEffect(() => {
    if (isPlaying) return;
    if (timecodeRef.current && timecodeRef.current.textContent !== staticTcText) {
      timecodeRef.current.textContent = staticTcText;
    }
    if (barBeatRef.current && barBeatRef.current.textContent !== staticBarText) {
      barBeatRef.current.textContent = staticBarText;
    }
    if (bpmRef.current && bpmRef.current.textContent !== staticBpmText) {
      bpmRef.current.textContent = staticBpmText;
    }
  }, [isPlaying, isEditingBar, staticTcText, staticBarText, staticBpmText]);

  // Imperative ~15 Hz rAF readout while playing — zero React state updates
  useEffect(() => {
    if (!isPlaying || !getPlayheadMs) return;
    let rafId = 0;
    let lastDrawAt = -100;

    const updateReadout = () => {
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (now - lastDrawAt >= 60) {
        lastDrawAt = now;
        const ms = getPlayheadMs();
        const tc = formatTimecode(ms);
        if (timecodeRef.current && timecodeRef.current.textContent !== tc) {
          timecodeRef.current.textContent = tc;
        }
        const mb = timeMap.audioMsToMeasureBeat(ms);
        const bar = `Bar ${mb.measureNumber}:${mb.beat.toFixed(1)}`;
        if (barBeatRef.current && barBeatRef.current.textContent !== bar) {
          barBeatRef.current.textContent = bar;
        }
        const bpm = `♩=${Math.round(timeMap.getTempoAtMs(ms))}`;
        if (bpmRef.current && bpmRef.current.textContent !== bpm) {
          bpmRef.current.textContent = bpm;
        }
      }
      rafId = requestAnimationFrame(updateReadout);
    };

    rafId = requestAnimationFrame(updateReadout);
    return () => cancelAnimationFrame(rafId);
  }, [isPlaying, timeMap, getPlayheadMs]);

  const commitBarJump = () => {
    const parsed = Math.round(Number(barDraft));
    setIsEditingBar(false);
    if (Number.isFinite(parsed) && parsed >= 1 && onJumpToMeasure) {
      const clamped = Math.max(1, Math.min(Math.max(1, totalMeasures), parsed));
      onJumpToMeasure(clamped);
    }
  };

  return (
    <div
      className="flex items-center gap-2 rounded-md border border-[#2A2F3D] bg-[#0B0D11] px-2.5 py-1 font-mono-tabular text-[11px]"
      data-testid="transport-readout"
    >
      <span ref={timecodeRef} className="text-[#FCFBF7]" data-testid="transport-timecode">
        {staticTcText}
      </span>
      <span className="text-[#2A2F3D]">|</span>
      {isEditingBar ? (
        <form
          className="inline-flex items-center gap-1"
          onSubmit={(e) => {
            e.preventDefault();
            commitBarJump();
          }}
        >
          <span className="text-[#E5A93C]">Bar</span>
          <input
            autoFocus
            type="number"
            min={1}
            max={Math.max(1, totalMeasures)}
            data-testid="jump-to-bar-input"
            aria-label="Jump to bar number"
            value={barDraft}
            onChange={(e) => setBarDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.stopPropagation();
                setIsEditingBar(false);
              }
            }}
            onBlur={() => setIsEditingBar(false)}
            className="w-12 rounded border border-[#E5A93C] bg-[#171A21] px-1 py-0 text-center font-mono-tabular text-[11px] text-[#FCFBF7] focus:outline-none"
          />
        </form>
      ) : (
        <button
          type="button"
          data-testid="transport-bar-beat"
          title={`Click to jump to any bar (1–${Math.max(1, totalMeasures)})`}
          onClick={() => {
            const curMs = getPlayheadMs ? getPlayheadMs() : staticTimeMs;
            const curBar = timeMap.audioMsToMeasureBeat(curMs).measureNumber;
            setBarDraft(String(curBar));
            setIsEditingBar(true);
          }}
          className="text-[#E5A93C] hover:underline cursor-pointer"
        >
          <span ref={barBeatRef}>{staticBarText}</span>
        </button>
      )}
      <span className="hidden xl:inline text-[#2A2F3D]">|</span>
      <span ref={bpmRef} className="hidden xl:inline text-[#8E96AA]">
        {staticBpmText}
      </span>
    </div>
  );
});

TransportTimecodeDisplay.displayName = 'TransportTimecodeDisplay';

export const TransportBar: React.FC<TransportBarProps> = React.memo(({
  timeMap,
  totalMeasures,
  detectedA4Hz,
  getPlayheadMs,
  onTogglePlay,
  onStop,
  onJumpToMeasure,
}) => {
  const isPlaying = useStudioStore((s) => s.isPlaying);
  const playbackRate = useStudioStore((s) => s.playbackRate);
  const setPlaybackRate = useStudioStore((s) => s.setPlaybackRate);
  const abBlend = useStudioStore((s) => s.abBlend);
  const setAbBlend = useStudioStore((s) => s.setAbBlend);
  const synthVolume = useStudioStore((s) => s.synthVolume);
  const setSynthVolume = useStudioStore((s) => s.setSynthVolume);
  const flipAbBlend = useStudioStore((s) => s.flipAbBlend);
  const loopEnabled = useStudioStore((s) => s.loopEnabled);
  const setLoopEnabled = useStudioStore((s) => s.setLoopEnabled);
  const rhSolo = useStudioStore((s) => s.rhSolo);
  const toggleRhSolo = useStudioStore((s) => s.toggleRhSolo);
  const lhSolo = useStudioStore((s) => s.lhSolo);
  const toggleLhSolo = useStudioStore((s) => s.toggleLhSolo);
  const a4SyncEnabled = useStudioStore((s) => s.a4SyncEnabled);
  const toggleA4Sync = useStudioStore((s) => s.toggleA4Sync);
  const followPlayhead = useStudioStore((s) => s.followPlayhead);
  const toggleFollowPlayhead = useStudioStore((s) => s.toggleFollowPlayhead);

  const showPianoRoll = useStudioStore((s) => s.showPianoRoll);
  const togglePianoRoll = useStudioStore((s) => s.togglePianoRoll);
  const showSpectrogram = useStudioStore((s) => s.showSpectrogram);
  const toggleSpectrogram = useStudioStore((s) => s.toggleSpectrogram);
  const beatWarpMode = useStudioStore((s) => s.beatWarpMode);
  const toggleBeatWarpMode = useStudioStore((s) => s.toggleBeatWarpMode);
  const noteInputMode = useStudioStore((s) => s.noteInputMode);
  const toggleNoteInputMode = useStudioStore((s) => s.toggleNoteInputMode);

  const undoCount = useStudioStore((s) => s.undoStack.length);
  const redoCount = useStudioStore((s) => s.redoStack.length);
  const undo = useStudioStore((s) => s.undo);
  const redo = useStudioStore((s) => s.redo);

  return (
    <div
      className="no-print flex h-11 shrink-0 items-center justify-between gap-3 border-b border-[#2A2F3D] bg-[#14171E] px-4 text-xs select-none"
      data-testid="transport-bar"
    >
      {/* Left: Transport Controls + Timecode */}
      <div className="flex items-center gap-2">
        <div className="flex items-center gap-1 rounded-md border border-[#2A2F3D] bg-[#101217] p-0.5">
          <button
            type="button"
            data-testid="transport-play-btn"
            data-playing={isPlaying ? 'true' : 'false'}
            aria-label={isPlaying ? 'Pause' : 'Play'}
            aria-pressed={isPlaying}
            onClick={onTogglePlay}
            title="Play / Pause (Space)"
            className={`flex h-7 w-8 items-center justify-center rounded transition-colors cursor-pointer ${
              isPlaying
                ? 'bg-[#E5A93C] text-[#101217]'
                : 'text-[#FCFBF7] hover:bg-[#212530]'
            }`}
          >
            {isPlaying ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
          </button>
          <button
            type="button"
            data-testid="transport-stop-btn"
            onClick={onStop}
            title="Stop & Rewind"
            className="flex h-7 w-7 items-center justify-center rounded text-[#8E96AA] hover:bg-[#212530] hover:text-[#FCFBF7] cursor-pointer"
          >
            <Square className="h-3 w-3" />
          </button>
          <button
            type="button"
            data-testid="transport-loop-btn"
            onClick={() => setLoopEnabled(!loopEnabled)}
            title="Toggle Loop Region (Cmd/Ctrl+L)"
            className={`flex h-7 w-7 items-center justify-center rounded transition-colors cursor-pointer ${
              loopEnabled
                ? 'bg-[#3DB8A8]/20 text-[#3DB8A8]'
                : 'text-[#8E96AA] hover:bg-[#212530] hover:text-[#FCFBF7]'
            }`}
          >
            <Repeat className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            data-testid="follow-playhead-btn"
            data-active={followPlayhead ? 'true' : 'false'}
            aria-pressed={followPlayhead}
            onClick={toggleFollowPlayhead}
            title="Auto-Scroll Follow Playhead across multi-page scores"
            className={`flex h-7 items-center gap-1 rounded px-1.5 text-[10px] font-medium transition-colors cursor-pointer ${
              followPlayhead
                ? 'bg-[#E5A93C]/20 text-[#E5A93C]'
                : 'text-[#8E96AA] hover:bg-[#212530] hover:text-[#FCFBF7]'
            }`}
          >
            <Crosshair className="h-3 w-3" />
            <span className="hidden xl:inline">Follow</span>
          </button>
        </div>

        {/* Tabular Timecode & Bar:Beat LCD (isolated imperative 15 Hz updater + Jump to Bar #) */}
        <TransportTimecodeDisplay
          isPlaying={isPlaying}
          timeMap={timeMap}
          totalMeasures={totalMeasures}
          getPlayheadMs={getPlayheadMs}
          onJumpToMeasure={onJumpToMeasure}
        />

        {/* Speed Selector */}
        <select
          aria-label="Playback Speed"
          data-testid="transport-speed-select"
          value={playbackRate}
          onChange={(e) => setPlaybackRate(Number(e.target.value))}
          title="Pitch-preserving playback speed ([ / ])"
          className="rounded-md border border-[#2A2F3D] bg-[#101217] px-2 py-1 font-mono-tabular text-[11px] text-[#FCFBF7] focus:border-[#E5A93C] focus:outline-none cursor-pointer"
        >
          {SPEED_OPTIONS.map((sp) => (
            <option key={sp} value={sp} className="bg-[#171A21]">
              {Math.round(sp * 100)}%
            </option>
          ))}
        </select>
      </div>

      {/* Center: Constant-Power A/B Mic <-> Synth Blend + Hand Isolation + A4 Lock */}
      <div className="hidden lg:flex items-center gap-2.5">
        <div className="flex items-center gap-2 rounded-md border border-[#2A2F3D] bg-[#101217] px-2.5 py-1">
          <span className="text-[10px] font-medium text-[#8E96AA]">Mic</span>
          <input
            type="range"
            aria-label="A/B Audio Blend Crossfader"
            data-testid="ab-blend-slider"
            min={0}
            max={1}
            step={0.05}
            value={abBlend}
            onChange={(e) => setAbBlend(Number(e.target.value))}
            className="h-1 w-20 accent-[#E5A93C] cursor-pointer"
          />
          <span className="text-[10px] font-medium text-[#E5A93C]">Synth</span>
          <button
            type="button"
            data-testid="ab-flip-btn"
            onClick={flipAbBlend}
            title="Instant A/B Flip (B)"
            className="ml-0.5 rounded border border-[#2A2F3D] bg-[#212530] px-1.5 py-0.5 font-mono-tabular text-[10px] font-semibold text-[#FCFBF7] hover:border-[#E5A93C]/50 cursor-pointer"
          >
            B
          </button>
        </div>

        {/* Grand Piano Synth Volume Boost (0%-200%) */}
        <div
          className="flex items-center gap-1.5 rounded-md border border-[#2A2F3D] bg-[#101217] px-2 py-1"
          title="Grand Piano Synth Volume (0%–200%)"
        >
          <Volume2 className="h-3 w-3 text-[#E5A93C]" />
          <input
            type="range"
            aria-label="Synth Volume"
            data-testid="synth-volume-slider"
            min={0}
            max={2}
            step={0.05}
            value={synthVolume}
            onChange={(e) => setSynthVolume(Number(e.target.value))}
            className="h-1 w-16 accent-[#E5A93C] cursor-pointer"
          />
          <span className="w-8 text-right font-mono-tabular text-[10px] text-[#D5D9E4]">
            {Math.round(synthVolume * 100)}%
          </span>
        </div>

        {/* RH / LH Solo Toggles */}
        <div className="flex items-center gap-1 rounded-md border border-[#2A2F3D] bg-[#101217] p-0.5 text-[10px] font-semibold">
          <button
            type="button"
            onClick={toggleRhSolo}
            title="Solo Right Hand Synth"
            className={`rounded px-1.5 py-0.5 cursor-pointer ${
              rhSolo ? 'bg-[#3DB8A8]/25 text-[#3DB8A8]' : 'text-[#8E96AA] hover:text-[#FCFBF7]'
            }`}
          >
            RH
          </button>
          <button
            type="button"
            onClick={toggleLhSolo}
            title="Solo Left Hand Synth"
            className={`rounded px-1.5 py-0.5 cursor-pointer ${
              lhSolo ? 'bg-[#8B7CF6]/25 text-[#8B7CF6]' : 'text-[#8E96AA] hover:text-[#FCFBF7]'
            }`}
          >
            LH
          </button>
        </div>

        {/* A4 Tuning Sync Lock */}
        <button
          type="button"
          onClick={toggleA4Sync}
          title="Lock Grand Piano Synth to Recording A4 Tuning vs Standard 440 Hz"
          className={`rounded-md border px-2 py-1 font-mono-tabular text-[10px] transition-colors cursor-pointer ${
            a4SyncEnabled
              ? 'border-[#E5A93C]/40 bg-[#E5A93C]/12 text-[#E5A93C]'
              : 'border-[#2A2F3D] bg-[#101217] text-[#8E96AA]'
          }`}
        >
          A4 {a4SyncEnabled ? detectedA4Hz.toFixed(1) : '440.0'}Hz
        </button>
      </div>

      {/* Right: Tri-Linked View Toggles + Note Input + Undo/Redo */}
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          data-testid="toggle-pianoroll-btn"
          onClick={togglePianoRoll}
          title="Toggle Piano Roll Drawer (P)"
          className={`flex items-center gap-1 rounded border px-2 py-1 text-[11px] font-medium cursor-pointer ${
            showPianoRoll
              ? 'border-[#3DB8A8]/45 bg-[#3DB8A8]/12 text-[#3DB8A8]'
              : 'border-[#2A2F3D] bg-[#101217] text-[#8E96AA] hover:text-[#FCFBF7]'
          }`}
        >
          <Music className="h-3 w-3" />
          <span className="hidden md:inline">Roll</span>
        </button>

        <button
          type="button"
          data-testid="toggle-spectrogram-btn"
          onClick={toggleSpectrogram}
          title="Toggle CQT Spectrogram Underlay (Shift+S)"
          className={`flex items-center gap-1 rounded border px-2 py-1 text-[11px] font-medium cursor-pointer ${
            showSpectrogram
              ? 'border-[#E5A93C]/50 bg-[#E5A93C]/15 text-[#E5A93C]'
              : 'border-[#2A2F3D] bg-[#101217] text-[#8E96AA] hover:text-[#FCFBF7]'
          }`}
        >
          <Activity className="h-3 w-3" />
          <span className="hidden xl:inline">Spectro</span>
        </button>

        <button
          type="button"
          data-testid="toggle-beatwarp-btn"
          onClick={toggleBeatWarpMode}
          title="Toggle Beat-Warp Barline Dragging (W)"
          className={`flex items-center gap-1 rounded border px-2 py-1 text-[11px] font-medium cursor-pointer ${
            beatWarpMode
              ? 'border-[#E05263]/55 bg-[#E05263]/15 text-[#F4A1AC]'
              : 'border-[#2A2F3D] bg-[#101217] text-[#8E96AA] hover:text-[#FCFBF7]'
          }`}
        >
          <AudioWaveform className="h-3 w-3" />
          <span className="hidden xl:inline">Warp</span>
        </button>

        <button
          type="button"
          data-testid="toggle-noteinput-btn"
          onClick={toggleNoteInputMode}
          title="Toggle Note Input Mode (N — press A-G to insert notes)"
          className={`flex items-center gap-1 rounded border px-2 py-1 text-[11px] font-medium cursor-pointer ${
            noteInputMode
              ? 'border-[#E5A93C] bg-[#E5A93C] text-[#101217]'
              : 'border-[#2A2F3D] bg-[#101217] text-[#8E96AA] hover:text-[#FCFBF7]'
          }`}
        >
          <Pencil className="h-3 w-3" />
          <span className="hidden xl:inline">Input</span>
        </button>

        <div className="ml-1 flex items-center gap-0.5 rounded-md border border-[#2A2F3D] bg-[#101217] p-0.5">
          <button
            type="button"
            data-testid="undo-btn"
            disabled={undoCount === 0}
            onClick={undo}
            title={`Undo (Ctrl/Cmd+Z) — ${undoCount} steps`}
            className="flex h-6 w-6 items-center justify-center rounded text-[#D5D9E4] hover:bg-[#212530] disabled:opacity-35 cursor-pointer disabled:cursor-not-allowed"
          >
            <Undo2 className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            data-testid="redo-btn"
            disabled={redoCount === 0}
            onClick={redo}
            title={`Redo (Ctrl/Cmd+Shift+Z) — ${redoCount} steps`}
            className="flex h-6 w-6 items-center justify-center rounded text-[#D5D9E4] hover:bg-[#212530] disabled:opacity-35 cursor-pointer disabled:cursor-not-allowed"
          >
            <Redo2 className="h-3.5 w-3.5" />
          </button>
        </div>

        <SlidersHorizontal className="hidden" />
      </div>
    </div>
  );
});

TransportBar.displayName = 'TransportBar';
