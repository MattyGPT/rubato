import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ChevronDown,
  ChevronUp,
  Maximize2,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type {
  Hand,
  MusicalityInterpretation,
  PerformanceTranscription,
  ScoreDocument,
} from '@rubato/schema';
import { TimeMap } from '@/audio-player/timeMap';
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
  type CqtSpectrogramData,
  type PianoRollNoteItem,
  type PianoRollViewport,
} from './hitTest';

export interface PianoRollNoteSelection {
  id: string;
  perfNoteId: string | null;
  scoreNoteId: string | null;
  pitchMidi: number;
}

export interface PianoRollPitchChange {
  id: string;
  perfNoteId: string | null;
  scoreNoteId: string | null;
  oldPitchMidi: number;
  newPitchMidi: number;
}

export interface PianoRollCanvasProps {
  performance?: PerformanceTranscription | null;
  musicality?: MusicalityInterpretation | null;
  score?: ScoreDocument | null;
  timeMap?: TimeMap | null;
  durationMs?: number;
  currentTimeMs?: number;
  /** Optional 60fps synchronous getter from PlaybackEngine.getCurrentTimeMs() */
  getPlayheadMs?: () => number;
  isPlaying?: boolean;
  selectedNoteId?: string | null;
  selectedPerfNoteId?: string | null;
  confidenceThreshold?: number;
  showSpectrogram?: boolean;
  cqtData?: CqtSpectrogramData | null;
  showVelocityLane?: boolean;
  loopEnabled?: boolean;
  loopStartMs?: number;
  loopEndMs?: number;
  scrollMs?: number;
  pxPerSec?: number;
  height?: number;
  className?: string;
  onSelectNote?: (selection: PianoRollNoteSelection) => void;
  onChangeNotePitch?: (change: PianoRollPitchChange) => void;
  onSeekMs?: (audioMs: number) => void;
  onAuditionNote?: (pitchMidi: number, velocity: number, hand: Hand) => void;
  onToggleSpectrogram?: (show: boolean) => void;
  onViewportChange?: (viewport: { scrollMs: number; pxPerSec: number }) => void;
}

type DragMode =
  | { kind: 'none' }
  | { kind: 'scrub' }
  | {
      kind: 'pitch';
      note: PianoRollNoteItem;
      startY: number;
      currentMidi: number;
      moved: boolean;
    };

/**
 * Magma-inspired warm dark-studio color ramp for CQT spectrogram rendering (RGBA).
 */
function cqtColorRamp(val: number): [number, number, number, number] {
  const v = Math.max(0, Math.min(1, val));
  if (v < 0.04) return [0, 0, 0, 0];
  if (v < 0.35) {
    const t = v / 0.35;
    return [
      Math.round(30 + t * 72),
      Math.round(22 + t * 26),
      Math.round(68 + t * 74),
      Math.round(40 + t * 110),
    ];
  }
  if (v < 0.7) {
    const t = (v - 0.35) / 0.35;
    return [
      Math.round(102 + t * 118),
      Math.round(48 + t * 70),
      Math.round(142 - t * 68),
      Math.round(150 + t * 55),
    ];
  }
  const t = (v - 0.7) / 0.3;
  return [
    Math.round(220 + t * 32),
    Math.round(118 + t * 112),
    Math.round(74 + t * 90),
    Math.round(205 + t * 35),
  ];
}

export const PianoRollCanvas: React.FC<PianoRollCanvasProps> = ({
  performance = null,
  musicality = null,
  score = null,
  timeMap: externalTimeMap = null,
  durationMs: externalDurationMs,
  currentTimeMs = 0,
  getPlayheadMs,
  isPlaying = false,
  selectedNoteId = null,
  selectedPerfNoteId = null,
  confidenceThreshold,
  showSpectrogram: controlledSpectrogram,
  cqtData = null,
  showVelocityLane: controlledVelocityLane,
  loopEnabled = false,
  loopStartMs = 0,
  loopEndMs = 0,
  scrollMs: controlledScrollMs,
  pxPerSec: controlledPxPerSec,
  height = 280,
  className = '',
  onSelectNote,
  onChangeNotePitch,
  onSeekMs,
  onAuditionNote,
  onToggleSpectrogram,
  onViewportChange,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const [canvasWidth, setCanvasWidth] = useState<number>(840);
  const [internalSpectrogram, setInternalSpectrogram] = useState<boolean>(false);
  const [internalVelocityLane, setInternalVelocityLane] = useState<boolean>(true);
  const [internalScrollMs, setInternalScrollMs] = useState<number>(0);
  const [internalPxPerSec, setInternalPxPerSec] = useState<number>(92);
  const [topMidi, setTopMidi] = useState<number>(84); // C6 at top initially
  const [rowHeight] = useState<number>(9);
  const [hoveredNoteId, setHoveredNoteId] = useState<string | null>(null);
  const [hoveredKeyMidi, setHoveredKeyMidi] = useState<number | null>(null);

  const showSpectrogram = controlledSpectrogram ?? internalSpectrogram;
  const showVelocityLane = controlledVelocityLane ?? internalVelocityLane;
  const scrollMs = controlledScrollMs ?? internalScrollMs;
  const pxPerSec = controlledPxPerSec ?? internalPxPerSec;

  const dragRef = useRef<DragMode>({ kind: 'none' });
  const [dragPreview, setDragPreview] = useState<{
    noteId: string;
    pitchMidi: number;
  } | null>(null);

  // Derived TimeMap & notes
  const timeMap = useMemo(
    () => externalTimeMap ?? TimeMap.fromScore(score, musicality?.tempoMap ?? null),
    [externalTimeMap, score, musicality?.tempoMap],
  );

  const notes = useMemo(
    () =>
      buildPianoRollNotes({
        performance,
        musicality,
        score,
        timeMap,
        confidenceThreshold,
      }),
    [performance, musicality, score, timeMap, confidenceThreshold],
  );

  const pedalEvents = useMemo(
    () =>
      [...(performance?.pedalEvents ?? [])]
        .filter((e) => e.pedalType === 'sustain')
        .sort((a, b) => a.timeMs - b.timeMs),
    [performance?.pedalEvents],
  );

  const totalDurationMs = useMemo(() => {
    const lastNoteEnd = notes.reduce(
      (max, n) => Math.max(max, n.effectiveOffsetMs, n.offsetMs),
      0,
    );
    return Math.max(externalDurationMs ?? 0, timeMap.getDurationMs(), lastNoteEnd, 4000);
  }, [externalDurationMs, timeMap, notes]);

  // Center initial vertical scroll to note pitch range on project load
  const hasCenteredRef = useRef(false);
  useEffect(() => {
    if (notes.length === 0 || hasCenteredRef.current) return;
    let minP = MAX_MIDI;
    let maxP = MIN_MIDI;
    for (const n of notes) {
      if (n.pitchMidi < minP) minP = n.pitchMidi;
      if (n.pitchMidi > maxP) maxP = n.pitchMidi;
    }
    const laneH = showVelocityLane ? DEFAULT_LANE_HEIGHT : 0;
    const gridH = Math.max(80, height - 30 - DEFAULT_RULER_HEIGHT - laneH);
    const visibleSemitones = Math.max(12, Math.floor(gridH / rowHeight));
    const centerMidi = Math.round((minP + maxP) / 2);
    const nextTop = Math.max(
      MIN_MIDI + visibleSemitones,
      Math.min(MAX_MIDI, Math.round(centerMidi + visibleSemitones * 0.5)),
    );
    setTopMidi(nextTop);
    hasCenteredRef.current = true;
  }, [notes, height, rowHeight, showVelocityLane]);

  // Precompute CQT spectrogram image into offscreen canvas when spectrogram enabled
  const cqtOffscreen = useMemo(() => {
    if (!showSpectrogram || typeof document === 'undefined') return null;
    const data =
      cqtData ??
      synthesizeCqtBackdrop(notes, pedalEvents, 0, totalDurationMs, MAX_MIDI - MIN_MIDI + 1, 320);
    const off = document.createElement('canvas');
    off.width = data.numFrames;
    off.height = data.numBins;
    const octx = off.getContext('2d');
    if (!octx) return null;
    const img = octx.createImageData(data.numFrames, data.numBins);
    const buf = img.data;
    for (let f = 0; f < data.numFrames; f++) {
      for (let b = 0; b < data.numBins; b++) {
        const val = data.magnitudes[f * data.numBins + b];
        const [r, g, bl, a] = cqtColorRamp(val);
        // Flip Y so highest MIDI bin sits at y = 0
        const y = data.numBins - 1 - b;
        const pxIdx = (y * data.numFrames + f) * 4;
        buf[pxIdx] = r;
        buf[pxIdx + 1] = g;
        buf[pxIdx + 2] = bl;
        buf[pxIdx + 3] = a;
      }
    }
    octx.putImageData(img, 0, 0);
    return { canvas: off, data };
  }, [showSpectrogram, cqtData, notes, pedalEvents, totalDurationMs]);

  const headerHeight = 30;
  const canvasHeight = Math.max(140, height - headerHeight);
  const laneHeight = showVelocityLane ? DEFAULT_LANE_HEIGHT : 0;

  const viewport: PianoRollViewport = useMemo(
    () => ({
      width: canvasWidth,
      height: canvasHeight,
      keyboardWidth: DEFAULT_KEYBOARD_WIDTH,
      rulerHeight: DEFAULT_RULER_HEIGHT,
      laneHeight,
      scrollMs,
      pxPerSec,
      topMidi,
      rowHeight,
    }),
    [canvasWidth, canvasHeight, laneHeight, scrollMs, pxPerSec, topMidi, rowHeight],
  );

  // Responsive width observer
  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = Math.floor(entry.contentRect.width);
        if (w > 120) {
          setCanvasWidth(w);
        }
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const updateViewport = useCallback(
    (nextScrollMs: number, nextPxPerSec: number) => {
      const clampedZoom = Math.max(24, Math.min(360, nextPxPerSec));
      const clampedScroll = Math.max(0, Math.min(totalDurationMs, nextScrollMs));
      if (controlledScrollMs === undefined) {
        setInternalScrollMs(clampedScroll);
      }
      if (controlledPxPerSec === undefined) {
        setInternalPxPerSec(clampedZoom);
      }
      onViewportChange?.({ scrollMs: clampedScroll, pxPerSec: clampedZoom });
    },
    [controlledScrollMs, controlledPxPerSec, onViewportChange, totalDurationMs],
  );

  const fitPitchRange = useCallback(() => {
    if (notes.length === 0) {
      setTopMidi(84);
      return;
    }
    let minP = MAX_MIDI;
    let maxP = MIN_MIDI;
    for (const n of notes) {
      if (n.pitchMidi < minP) minP = n.pitchMidi;
      if (n.pitchMidi > maxP) maxP = n.pitchMidi;
    }
    const gridH = Math.max(60, canvasHeight - DEFAULT_RULER_HEIGHT - laneHeight);
    const visibleSemitones = Math.max(12, Math.floor(gridH / rowHeight));
    const center = Math.round((minP + maxP) / 2);
    setTopMidi(
      Math.max(
        MIN_MIDI + visibleSemitones,
        Math.min(MAX_MIDI, Math.round(center + visibleSemitones * 0.5)),
      ),
    );
  }, [notes, canvasHeight, laneHeight, rowHeight]);

  // Precompute onset-sorted note index + prefix-max offsetMs for O(log N + K) 60fps active-key lookup
  const noteSearchIndex = useMemo(() => {
    const sorted = [...notes].sort((a, b) => a.onsetMs - b.onsetMs);
    const prefixMaxOffset = new Float64Array(sorted.length);
    let maxOff = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < sorted.length; i++) {
      if (sorted[i].offsetMs > maxOff) maxOff = sorted[i].offsetMs;
      prefixMaxOffset[i] = maxOff;
    }
    return { sorted, prefixMaxOffset };
  }, [notes]);

  // Keep latest render parameters in a ref for smooth 60fps rAF loop
  const renderParamsRef = useRef({
    viewport,
    notes,
    noteSearchIndex,
    pedalEvents,
    timeMap,
    totalDurationMs,
    selectedNoteId,
    selectedPerfNoteId,
    hoveredNoteId,
    hoveredKeyMidi,
    showSpectrogram,
    cqtOffscreen,
    showVelocityLane,
    loopEnabled,
    loopStartMs,
    loopEndMs,
    dragPreview,
    currentTimeMs,
    getPlayheadMs,
    isPlaying,
  });

  renderParamsRef.current = {
    viewport,
    notes,
    noteSearchIndex,
    pedalEvents,
    timeMap,
    totalDurationMs,
    selectedNoteId,
    selectedPerfNoteId,
    hoveredNoteId,
    hoveredKeyMidi,
    showSpectrogram,
    cqtOffscreen,
    showVelocityLane,
    loopEnabled,
    loopStartMs,
    loopEndMs,
    dragPreview,
    currentTimeMs,
    getPlayheadMs,
    isPlaying,
  };

  // Offscreen static background canvas cache so 60fps playback only blits bgCanvas + active keys + playhead (~0.1 ms)
  const bgCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const bgDirtyRef = useRef(true);
  const lastDrawnPlayXRef = useRef<number>(Number.NaN);
  const lastActiveKeysSigRef = useRef<string>('');

  const rebuildStaticBackground = useCallback((dpr: number) => {
    if (typeof document === 'undefined') return null;
    const p = renderParamsRef.current;
    const vp = p.viewport;
    let bg = bgCanvasRef.current;
    if (!bg) {
      bg = document.createElement('canvas');
      bgCanvasRef.current = bg;
    }
    const targetW = Math.floor(vp.width * dpr);
    const targetH = Math.floor(vp.height * dpr);
    if (bg.width !== targetW || bg.height !== targetH) {
      bg.width = targetW;
      bg.height = targetH;
    }
    const ctx = bg.getContext('2d');
    if (!ctx) return null;

    ctx.save();
    ctx.scale(dpr, dpr);

    const gridTop = vp.rulerHeight;
    const gridBottom = vp.height - vp.laneHeight;
    const gridHeight = Math.max(0, gridBottom - gridTop);
    const gridLeft = vp.keyboardWidth;
    const gridWidth = Math.max(0, vp.width - gridLeft);

    // 1. Base background
    ctx.fillStyle = '#101217';
    ctx.fillRect(0, 0, vp.width, vp.height);

    // 2. Pitch lane background stripes (clip to grid)
    ctx.save();
    ctx.beginPath();
    ctx.rect(gridLeft, gridTop, gridWidth, gridHeight);
    ctx.clip();

    const visibleBottomMidi = Math.max(MIN_MIDI, yToMidi(gridBottom, vp) - 1);
    const visibleTopMidi = Math.min(MAX_MIDI, vp.topMidi + 1);

    for (let midi = visibleBottomMidi; midi <= visibleTopMidi; midi++) {
      const y = midiToY(midi, vp);
      const black = isBlackKey(midi);
      ctx.fillStyle = black ? '#12151C' : '#161A23';
      ctx.fillRect(gridLeft, y, gridWidth, vp.rowHeight);

      // Subtle pitch divider; stronger divider below C notes
      const pc = ((midi % 12) + 12) % 12;
      ctx.strokeStyle = pc === 0 ? 'rgba(229, 169, 60, 0.22)' : 'rgba(42, 47, 61, 0.45)';
      ctx.lineWidth = pc === 0 ? 1 : 0.5;
      ctx.beginPath();
      ctx.moveTo(gridLeft, y + vp.rowHeight);
      ctx.lineTo(vp.width, y + vp.rowHeight);
      ctx.stroke();
    }

    // 3. CQT Spectrogram backdrop
    if (p.showSpectrogram && p.cqtOffscreen) {
      const { canvas: off, data } = p.cqtOffscreen;
      const sx0 = msToX(data.startMs, vp);
      const sx1 = msToX(data.endMs, vp);
      const syTop = midiToY(data.minMidi + data.numBins - 1, vp);
      const syBottom = midiToY(data.minMidi - 1, vp);
      ctx.save();
      ctx.globalAlpha = 0.72;
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(off, sx0, syTop, Math.max(1, sx1 - sx0), Math.max(1, syBottom - syTop));
      ctx.restore();
    }

    // 4. Loop region highlight
    if (p.loopEnabled && p.loopEndMs > p.loopStartMs) {
      const lx0 = msToX(p.loopStartMs, vp);
      const lx1 = msToX(p.loopEndMs, vp);
      ctx.fillStyle = 'rgba(61, 184, 168, 0.10)';
      ctx.fillRect(lx0, gridTop, lx1 - lx0, gridHeight);
      ctx.strokeStyle = 'rgba(61, 184, 168, 0.55)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(lx0, gridTop);
      ctx.lineTo(lx0, gridBottom);
      ctx.moveTo(lx1, gridTop);
      ctx.lineTo(lx1, gridBottom);
      ctx.stroke();
    }

    // 5. Measure & beat gridlines from TimeMap
    const anchors = p.timeMap.getAnchors();
    for (const anchor of anchors) {
      const x = msToX(anchor.audioMs, vp);
      if (x < gridLeft - 4 || x > vp.width + 4) continue;
      ctx.strokeStyle = anchor.isDownbeat
        ? 'rgba(232, 234, 240, 0.22)'
        : 'rgba(130, 142, 168, 0.11)';
      ctx.lineWidth = anchor.isDownbeat ? 1 : 0.75;
      ctx.beginPath();
      ctx.moveTo(x, gridTop);
      ctx.lineTo(x, gridBottom);
      ctx.stroke();
    }

    // 6. Render Note Bars (cached into static offscreen layer)
    for (const note of p.notes) {
      const displayMidi =
        p.dragPreview && p.dragPreview.noteId === note.id
          ? p.dragPreview.pitchMidi
          : note.pitchMidi;

      const rect = getNoteRect({ ...note, pitchMidi: displayMidi }, vp);
      if (rect.x + rect.width < gridLeft - 10 || rect.x > vp.width + 10) continue;
      if (rect.y + rect.height < gridTop - 6 || rect.y > gridBottom + 6) continue;

      const isSelected =
        (p.selectedNoteId !== null && note.scoreNoteId === p.selectedNoteId) ||
        (p.selectedPerfNoteId !== null && note.perfNoteId === p.selectedPerfNoteId) ||
        (p.selectedNoteId !== null && note.id === p.selectedNoteId);
      const isHovered = p.hoveredNoteId === note.id;

      // Subtle sustain-pedal effectiveOffset tail
      if (note.effectiveOffsetMs > note.offsetMs + 30) {
        const tailEndX = msToX(note.effectiveOffsetMs, vp);
        const tailStartX = rect.x + rect.width;
        if (tailEndX > tailStartX) {
          ctx.fillStyle =
            note.hand === 'RH' ? 'rgba(229, 169, 60, 0.18)' : 'rgba(91, 141, 239, 0.18)';
          ctx.fillRect(
            tailStartX,
            rect.y + rect.height * 0.3,
            tailEndX - tailStartX,
            Math.max(1.5, rect.height * 0.4),
          );
        }
      }

      // Low-confidence amber halo
      if (note.isLowConfidence) {
        ctx.save();
        ctx.strokeStyle = 'rgba(240, 168, 75, 0.9)';
        ctx.lineWidth = 1.5;
        ctx.setLineDash([3, 2]);
        ctx.strokeRect(rect.x - 2, rect.y - 2, rect.width + 4, rect.height + 4);
        ctx.restore();
      }

      // Velocity-mapped RH (warm brass/amber) vs LH (cool sapphire/slate)
      const velNorm = Math.max(0.2, Math.min(1, note.velocity / 127));
      let fill: string;
      let stroke: string;
      if (note.hand === 'RH') {
        const light = Math.round(42 + velNorm * 24);
        fill = `hsl(38, 82%, ${light}%)`;
        stroke = 'rgba(255, 240, 198, 0.55)';
      } else {
        const light = Math.round(44 + velNorm * 22);
        fill = `hsl(218, 72%, ${light}%)`;
        stroke = 'rgba(204, 224, 255, 0.52)';
      }

      const radius = Math.min(2.5, rect.height * 0.35, rect.width * 0.3);
      ctx.fillStyle = fill;
      ctx.beginPath();
      ctx.roundRect(rect.x, rect.y, rect.width, rect.height, radius);
      ctx.fill();

      ctx.strokeStyle = isSelected
        ? '#FFF5D6'
        : isHovered
          ? 'rgba(255, 255, 255, 0.85)'
          : stroke;
      ctx.lineWidth = isSelected ? 1.8 : 0.8;
      ctx.stroke();

      // Pitch label tag while dragging vertically
      if (p.dragPreview && p.dragPreview.noteId === note.id) {
        const label = midiToNoteName(displayMidi);
        ctx.fillStyle = '#101217';
        ctx.fillRect(rect.x, rect.y - 16, 32, 14);
        ctx.strokeStyle = '#E5A93C';
        ctx.lineWidth = 1;
        ctx.strokeRect(rect.x, rect.y - 16, 32, 14);
        ctx.fillStyle = '#FCE9B8';
        ctx.font = '600 9px "JetBrains Mono", monospace';
        ctx.fillText(label, rect.x + 4, rect.y - 6);
      }
    }

    ctx.restore(); // End grid clip

    // 7. Top Timeline Ruler (measures + timecode)
    ctx.fillStyle = '#171A21';
    ctx.fillRect(0, 0, vp.width, gridTop);
    ctx.strokeStyle = '#2A2F3D';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, gridTop);
    ctx.lineTo(vp.width, gridTop);
    ctx.stroke();

    ctx.fillStyle = '#8F96A8';
    ctx.font = '600 10px "JetBrains Mono", monospace';
    ctx.fillText('88K', 14, 15);

    ctx.save();
    ctx.beginPath();
    ctx.rect(gridLeft, 0, gridWidth, gridTop);
    ctx.clip();

    if (p.loopEnabled && p.loopEndMs > p.loopStartMs) {
      const lx0 = msToX(p.loopStartMs, vp);
      const lx1 = msToX(p.loopEndMs, vp);
      ctx.fillStyle = 'rgba(61, 184, 168, 0.28)';
      ctx.fillRect(lx0, 0, lx1 - lx0, 4);
    }

    let lastLabelX = -100;
    for (const anchor of anchors) {
      if (!anchor.isDownbeat) continue;
      const x = msToX(anchor.audioMs, vp);
      if (x < gridLeft - 30 || x > vp.width + 20) continue;
      ctx.strokeStyle = '#4B5368';
      ctx.beginPath();
      ctx.moveTo(x, gridTop - 7);
      ctx.lineTo(x, gridTop);
      ctx.stroke();

      if (x - lastLabelX >= 34) {
        ctx.fillStyle = '#C7CDD9';
        ctx.font = '600 10px "JetBrains Mono", monospace';
        ctx.fillText(`M${anchor.measureNumber}`, x + 4, 15);
        lastLabelX = x;
      }
    }
    ctx.restore();

    // 8. Static Left 88-key Piano Keyboard Gutter
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, gridTop, gridLeft, gridHeight);
    ctx.clip();

    for (let midi = visibleBottomMidi; midi <= visibleTopMidi; midi++) {
      const y = midiToY(midi, vp);
      const black = isBlackKey(midi);
      const isHoveredKey = p.hoveredKeyMidi === midi;
      const keyW = black ? gridLeft * 0.64 : gridLeft - 1;
      if (black) {
        ctx.fillStyle = '#C5CBD7';
        ctx.fillRect(0, y, gridLeft - 1, vp.rowHeight);
        ctx.fillStyle = isHoveredKey ? '#434C61' : '#1B1F29';
        ctx.fillRect(0, y + 0.5, keyW, vp.rowHeight - 1);
      } else {
        ctx.fillStyle = isHoveredKey ? '#DCE0E8' : '#CFD4DF';
        ctx.fillRect(0, y, keyW, vp.rowHeight - 0.5);
      }

      const pc = ((midi % 12) + 12) % 12;
      if (pc === 0 && vp.rowHeight >= 7) {
        ctx.fillStyle = '#3A4050';
        ctx.font = '600 8px "JetBrains Mono", monospace';
        ctx.fillText(midiToNoteName(midi), gridLeft - 18, y + vp.rowHeight - 1.5);
      }
    }

    ctx.strokeStyle = '#2A2F3D';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(gridLeft, gridTop);
    ctx.lineTo(gridLeft, gridBottom);
    ctx.stroke();
    ctx.restore();

    // 9. Bottom Velocity Stem + CC64 Sustain Pedal Lane
    if (p.showVelocityLane && vp.laneHeight > 0) {
      const laneTop = gridBottom;
      ctx.fillStyle = '#13161E';
      ctx.fillRect(0, laneTop, vp.width, vp.laneHeight);

      ctx.strokeStyle = '#2A2F3D';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, laneTop);
      ctx.lineTo(vp.width, laneTop);
      ctx.stroke();

      // Gutter label
      ctx.fillStyle = '#7E869A';
      ctx.font = '600 8px "JetBrains Mono", monospace';
      ctx.fillText('VEL', 8, laneTop + 16);
      ctx.fillStyle = '#3DB8A8';
      ctx.fillText('CC64', 8, laneTop + 30);

      ctx.save();
      ctx.beginPath();
      ctx.rect(gridLeft, laneTop, gridWidth, vp.laneHeight);
      ctx.clip();

      // Dashed 64 sustain threshold line
      const halfY = laneTop + vp.laneHeight * 0.5;
      ctx.strokeStyle = 'rgba(61, 184, 168, 0.2)';
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(gridLeft, halfY);
      ctx.lineTo(vp.width, halfY);
      ctx.stroke();
      ctx.setLineDash([]);

      // CC64 Sustain Pedal curve
      if (p.pedalEvents.length > 0) {
        ctx.beginPath();
        let started = false;
        let lastX = gridLeft;
        let lastValY = vp.height - 2;
        for (const ev of p.pedalEvents) {
          const x = msToX(ev.timeMs, vp);
          const y = vp.height - 2 - (Math.max(0, Math.min(127, ev.value)) / 127) * (vp.laneHeight - 8);
          if (!started) {
            ctx.moveTo(x, vp.height - 2);
            ctx.lineTo(x, y);
            started = true;
          } else {
            ctx.lineTo(x, lastValY);
            ctx.lineTo(x, y);
          }
          lastX = x;
          lastValY = y;
        }
        ctx.lineTo(Math.max(lastX, vp.width), lastValY);
        ctx.lineTo(Math.max(lastX, vp.width), vp.height - 2);
        ctx.closePath();
        ctx.fillStyle = 'rgba(61, 184, 168, 0.17)';
        ctx.fill();

        ctx.strokeStyle = 'rgba(61, 184, 168, 0.8)';
        ctx.lineWidth = 1.25;
        ctx.stroke();
      }

      // Velocity stems per note onset
      for (const note of p.notes) {
        const x = msToX(note.onsetMs, vp);
        if (x < gridLeft - 4 || x > vp.width + 4) continue;
        const stemH = Math.max(4, (note.velocity / 127) * (vp.laneHeight - 10));
        const yTop = vp.height - 2 - stemH;
        const isSelected =
          (p.selectedNoteId !== null && note.scoreNoteId === p.selectedNoteId) ||
          (p.selectedPerfNoteId !== null && note.perfNoteId === p.selectedPerfNoteId);

        ctx.strokeStyle = isSelected
          ? '#FFF4D6'
          : note.hand === 'RH'
            ? 'rgba(229, 169, 60, 0.82)'
            : 'rgba(91, 141, 239, 0.82)';
        ctx.lineWidth = isSelected ? 2 : 1.3;
        ctx.beginPath();
        ctx.moveTo(x, vp.height - 2);
        ctx.lineTo(x, yTop);
        ctx.stroke();

        ctx.fillStyle = ctx.strokeStyle;
        ctx.beginPath();
        ctx.arc(x, yTop, isSelected ? 3 : 2.1, 0, Math.PI * 2);
        ctx.fill();
      }

      ctx.restore();
    }

    ctx.restore();
    bgDirtyRef.current = false;
    return bg;
  }, []);

  const drawFrame = useCallback(
    (force = true) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const p = renderParamsRef.current;
      const vp = p.viewport;
      const playheadMs = p.getPlayheadMs ? p.getPlayheadMs() : p.currentTimeMs;
      const playX = msToX(playheadMs, vp);

      // Compute actively sounding piano keys in O(log N + K) before deciding whether to blit
      let activePitchHands: Map<number, Hand> | null = null;
      let activeKeysSig = '';
      if (p.isPlaying || playheadMs > 0) {
        const { sorted, prefixMaxOffset } = p.noteSearchIndex;
        if (sorted.length > 0) {
          let lo = 0;
          let hi = sorted.length - 1;
          let upperIdx = -1;
          while (lo <= hi) {
            const mid = (lo + hi) >>> 1;
            if (sorted[mid].onsetMs <= playheadMs) {
              upperIdx = mid;
              lo = mid + 1;
            } else {
              hi = mid - 1;
            }
          }
          if (upperIdx >= 0) {
            for (let i = upperIdx; i >= 0; i--) {
              if (prefixMaxOffset[i] < playheadMs) break;
              const n = sorted[i];
              if (n.offsetMs >= playheadMs) {
                if (!activePitchHands) activePitchHands = new Map<number, Hand>();
                activePitchHands.set(n.pitchMidi, n.hand);
              }
            }
            if (activePitchHands && activePitchHands.size > 0) {
              const parts: string[] = [];
              for (const [m, h] of activePitchHands.entries()) {
                parts.push(`${m}:${h}`);
              }
              activeKeysSig = parts.join(',');
            }
          }
        }
      }

      // Skip redundant playback canvas blits if playhead moved < 0.5 px and active keys are unchanged
      if (
        !force &&
        !bgDirtyRef.current &&
        Math.abs(playX - lastDrawnPlayXRef.current) < 0.5 &&
        activeKeysSig === lastActiveKeysSigRef.current
      ) {
        return;
      }

      const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
      const targetW = Math.floor(vp.width * dpr);
      const targetH = Math.floor(vp.height * dpr);
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
        bgDirtyRef.current = true;
      }

      let bg = bgCanvasRef.current;
      if (bgDirtyRef.current || !bg || bg.width !== targetW || bg.height !== targetH) {
        bg = rebuildStaticBackground(dpr);
      }

      lastDrawnPlayXRef.current = playX;
      lastActiveKeysSigRef.current = activeKeysSig;

      ctx.save();
      ctx.scale(dpr, dpr);

      // 1. O(1) GPU blit of cached static grid + spectrogram + notes + velocity lane (~0.1 ms)
      if (bg) {
        ctx.drawImage(bg, 0, 0, vp.width, vp.height);
      } else {
        ctx.fillStyle = '#101217';
        ctx.fillRect(0, 0, vp.width, vp.height);
      }

      const gridTop = vp.rulerHeight;
      const gridBottom = vp.height - vp.laneHeight;
      const gridHeight = Math.max(0, gridBottom - gridTop);
      const gridLeft = vp.keyboardWidth;

      // 2. Highlight ONLY actively sounding keys on the 44px piano gutter
      if (activePitchHands && activePitchHands.size > 0) {
        const visibleBottomMidi = Math.max(MIN_MIDI, yToMidi(gridBottom, vp) - 1);
        const visibleTopMidi = Math.min(MAX_MIDI, vp.topMidi + 1);
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, gridTop, gridLeft, gridHeight);
        ctx.clip();
        for (const [midi, hand] of activePitchHands.entries()) {
          if (midi < visibleBottomMidi || midi > visibleTopMidi) continue;
          const y = midiToY(midi, vp);
          const black = isBlackKey(midi);
          const keyW = black ? gridLeft * 0.64 : gridLeft - 1;
          ctx.fillStyle = hand === 'RH' ? '#E5A93C' : '#5B8DEF';
          if (black) {
            ctx.fillRect(0, y + 0.5, keyW, vp.rowHeight - 1);
          } else {
            ctx.fillRect(0, y, keyW, vp.rowHeight - 0.5);
          }
          const pc = ((midi % 12) + 12) % 12;
          if (pc === 0 && vp.rowHeight >= 7) {
            ctx.fillStyle = '#101217';
            ctx.font = '600 8px "JetBrains Mono", monospace';
            ctx.fillText(midiToNoteName(midi), gridLeft - 18, y + vp.rowHeight - 1.5);
          }
        }
        ctx.restore();
      }

      // 3. Playhead vertical cursor + top triangular handle
      if (playX >= gridLeft && playX <= vp.width) {
        ctx.strokeStyle = '#E5A93C';
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(playX, 0);
        ctx.lineTo(playX, vp.height);
        ctx.stroke();

        ctx.fillStyle = '#E5A93C';
        ctx.beginPath();
        ctx.moveTo(playX - 5, 0);
        ctx.lineTo(playX + 5, 0);
        ctx.lineTo(playX, 8);
        ctx.closePath();
        ctx.fill();
      }

      ctx.restore();
    },
    [rebuildStaticBackground],
  );

  // Mark static offscreen background dirty ONLY when static data/viewport/selection changes
  useEffect(() => {
    bgDirtyRef.current = true;
    drawFrame(true);
  }, [
    drawFrame,
    viewport,
    notes,
    pedalEvents,
    selectedNoteId,
    selectedPerfNoteId,
    hoveredNoteId,
    hoveredKeyMidi,
    showSpectrogram,
    cqtOffscreen,
    showVelocityLane,
    loopEnabled,
    loopStartMs,
    loopEndMs,
    dragPreview,
  ]);

  // Redraw playhead/key overlay when static currentTimeMs changes (without rebuilding static bg!)
  useEffect(() => {
    drawFrame(true);
  }, [drawFrame, currentTimeMs]);

  // 60 fps rAF animation loop while playing + gentle auto-scroll follow (skips sub-pixel no-op frames)
  useEffect(() => {
    if (!isPlaying) return;
    let rafId = 0;
    const tick = () => {
      const p = renderParamsRef.current;
      const playMs = p.getPlayheadMs ? p.getPlayheadMs() : p.currentTimeMs;
      const vp = p.viewport;
      const playX = msToX(playMs, vp);
      if (controlledScrollMs === undefined && vp.width > vp.keyboardWidth + 80) {
        if (playX > vp.width - 60 || playX < vp.keyboardWidth) {
          const nextScroll = Math.max(0, playMs - ((vp.width - vp.keyboardWidth) * 0.25 / vp.pxPerSec) * 1000);
          setInternalScrollMs(nextScroll);
        }
      }
      drawFrame(false);
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [isPlaying, drawFrame, controlledScrollMs]);

  const getLocalPointer = (e: React.PointerEvent<HTMLCanvasElement>): { x: number; y: number } => {
    const rect = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const { x, y } = getLocalPointer(e);
    e.currentTarget.setPointerCapture(e.pointerId);

    // 1. Ruler click -> scrub playhead
    const rulerMs = hitTestRuler(x, y, viewport);
    if (rulerMs !== null) {
      dragRef.current = { kind: 'scrub' };
      onSeekMs?.(Math.min(totalDurationMs, rulerMs));
      return;
    }

    // 2. Left 88-key gutter -> audition key
    const keyMidi = hitTestKeyboard(x, y, viewport);
    if (keyMidi !== null) {
      onAuditionNote?.(keyMidi, 88, keyMidi >= 60 ? 'RH' : 'LH');
      return;
    }

    // 3. Note bar click / vertical pitch drag
    const hitNote = hitTestNote(x, y, notes, viewport);
    if (hitNote) {
      onSelectNote?.({
        id: hitNote.id,
        perfNoteId: hitNote.perfNoteId,
        scoreNoteId: hitNote.scoreNoteId,
        pitchMidi: hitNote.pitchMidi,
      });
      onAuditionNote?.(hitNote.pitchMidi, hitNote.velocity, hitNote.hand);
      dragRef.current = {
        kind: 'pitch',
        note: hitNote,
        startY: y,
        currentMidi: hitNote.pitchMidi,
        moved: false,
      };
      return;
    }

    // 4. Empty grid click -> seek timeline
    if (x >= viewport.keyboardWidth && y >= viewport.rulerHeight) {
      dragRef.current = { kind: 'scrub' };
      onSeekMs?.(Math.max(0, Math.min(totalDurationMs, xToMs(x, viewport))));
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const { x, y } = getLocalPointer(e);
    const drag = dragRef.current;

    if (drag.kind === 'scrub') {
      const ms = Math.max(0, Math.min(totalDurationMs, xToMs(x, viewport)));
      onSeekMs?.(ms);
      return;
    }

    if (drag.kind === 'pitch') {
      const deltaSemitones = Math.round((drag.startY - y) / viewport.rowHeight);
      const nextMidi = Math.max(MIN_MIDI, Math.min(MAX_MIDI, drag.note.pitchMidi + deltaSemitones));
      if (nextMidi !== drag.currentMidi) {
        drag.currentMidi = nextMidi;
        drag.moved = true;
        setDragPreview({ noteId: drag.note.id, pitchMidi: nextMidi });
        onAuditionNote?.(nextMidi, drag.note.velocity, drag.note.hand);
      }
      return;
    }

    // Hover states
    const keyMidi = hitTestKeyboard(x, y, viewport);
    if (keyMidi !== hoveredKeyMidi) {
      setHoveredKeyMidi(keyMidi);
    }
    const hit = hitTestNote(x, y, notes, viewport);
    const nextHoverId = hit?.id ?? null;
    if (nextHoverId !== hoveredNoteId) {
      setHoveredNoteId(nextHoverId);
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current;
    if (drag.kind === 'pitch' && drag.moved && drag.currentMidi !== drag.note.pitchMidi) {
      onChangeNotePitch?.({
        id: drag.note.id,
        perfNoteId: drag.note.perfNoteId,
        scoreNoteId: drag.note.scoreNoteId,
        oldPitchMidi: drag.note.pitchMidi,
        newPitchMidi: drag.currentMidi,
      });
    }
    dragRef.current = { kind: 'none' };
    setDragPreview(null);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    const rect = e.currentTarget.getBoundingClientRect();
    const localX = e.clientX - rect.left;

    if (e.ctrlKey || e.metaKey) {
      // Horizontal zoom anchored at cursor X
      const anchorMs = xToMs(localX, viewport);
      const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
      const nextZoom = Math.max(24, Math.min(360, pxPerSec * factor));
      const nextScroll = anchorMs - ((localX - viewport.keyboardWidth) / nextZoom) * 1000;
      updateViewport(nextScroll, nextZoom);
      return;
    }

    if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      // Horizontal pan
      const deltaPx = Math.abs(e.deltaX) > 0 ? e.deltaX : e.deltaY;
      const deltaMs = (deltaPx / pxPerSec) * 1000;
      updateViewport(scrollMs + deltaMs, pxPerSec);
      return;
    }

    // Vertical pitch scroll
    const semitoneStep = e.deltaY > 0 ? -3 : 3;
    const gridH = Math.max(60, canvasHeight - DEFAULT_RULER_HEIGHT - laneHeight);
    const visibleSemitones = Math.max(10, Math.floor(gridH / rowHeight));
    setTopMidi((prev) =>
      Math.max(MIN_MIDI + visibleSemitones, Math.min(MAX_MIDI, prev + semitoneStep)),
    );
  };

  const toggleSpec = () => {
    const next = !showSpectrogram;
    if (controlledSpectrogram === undefined) {
      setInternalSpectrogram(next);
    }
    onToggleSpectrogram?.(next);
  };

  const toggleLane = () => {
    if (controlledVelocityLane === undefined) {
      setInternalVelocityLane((prev) => !prev);
    }
  };

  const lowConfCount = useMemo(() => notes.filter((n) => n.isLowConfidence).length, [notes]);

  return (
    <div
      ref={containerRef}
      data-testid="piano-roll-canvas-container"
      className={`flex flex-col bg-[#101217] border-t border-[#2A2F3D] select-none overflow-hidden ${className}`}
      style={{ height }}
    >
      {/* Compact Piano Roll Header Strip */}
      <div className="flex items-center justify-between h-[30px] px-2.5 bg-[#171A21] border-b border-[#2A2F3D] text-[11px] text-[#B4BAC8]">
        <div className="flex items-center gap-2.5">
          <span className="font-semibold tracking-wide text-[#E8EAF0]">PIANO ROLL</span>
          <span className="flex items-center gap-1 text-[10px]">
            <span className="inline-block w-2 h-2 rounded-xs bg-[#E5A93C]" /> RH
          </span>
          <span className="flex items-center gap-1 text-[10px]">
            <span className="inline-block w-2 h-2 rounded-xs bg-[#5B8DEF]" /> LH
          </span>
          {lowConfCount > 0 && (
            <span className="text-[10px] text-[#F0A84B] font-mono-tabular">
              • {lowConfCount} uncertain
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={toggleSpec}
            title="Toggle CQT Spectrogram Backdrop (Shift+S)"
            className={`flex items-center gap-1 px-2 py-0.5 rounded text-[10px] transition-colors cursor-pointer ${
              showSpectrogram
                ? 'bg-[#E5A93C]/20 text-[#F5C563] border border-[#E5A93C]/45'
                : 'bg-[#212530] text-[#9AA2B4] hover:text-[#E8EAF0] border border-transparent'
            }`}
          >
            <Activity className="w-3 h-3" />
            CQT
          </button>

          {controlledVelocityLane === undefined && (
            <button
              type="button"
              onClick={toggleLane}
              title="Toggle Velocity & CC64 Sustain Pedal Lane"
              className="flex items-center gap-1 px-2 py-0.5 rounded text-[10px] bg-[#212530] text-[#9AA2B4] hover:text-[#E8EAF0] cursor-pointer"
            >
              {showVelocityLane ? (
                <ChevronDown className="w-3 h-3" />
              ) : (
                <ChevronUp className="w-3 h-3" />
              )}
              Vel/CC64
            </button>
          )}

          <div className="flex items-center border border-[#2A2F3D] rounded overflow-hidden ml-1">
            <button
              type="button"
              onClick={() => updateViewport(scrollMs, pxPerSec / 1.25)}
              title="Zoom Out Horizontally"
              className="p-1 bg-[#212530] hover:bg-[#2B3040] text-[#B4BAC8] cursor-pointer"
            >
              <ZoomOut className="w-3 h-3" />
            </button>
            <button
              type="button"
              onClick={() => updateViewport(scrollMs, pxPerSec * 1.25)}
              title="Zoom In Horizontally"
              className="p-1 bg-[#212530] hover:bg-[#2B3040] text-[#B4BAC8] border-l border-[#2A2F3D] cursor-pointer"
            >
              <ZoomIn className="w-3 h-3" />
            </button>
            <button
              type="button"
              onClick={fitPitchRange}
              title="Center Pitch Range"
              className="p-1 bg-[#212530] hover:bg-[#2B3040] text-[#B4BAC8] border-l border-[#2A2F3D] cursor-pointer"
            >
              <Maximize2 className="w-3 h-3" />
            </button>
          </div>
        </div>
      </div>

      {/* High-DPI 60fps Canvas */}
      <canvas
        ref={canvasRef}
        data-testid="piano-roll-canvas"
        style={{ width: canvasWidth, height: canvasHeight, display: 'block' }}
        className={hoveredNoteId ? 'cursor-ns-resize' : 'cursor-crosshair'}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerLeave={() => {
          setHoveredNoteId(null);
          setHoveredKeyMidi(null);
        }}
        onWheel={handleWheel}
      />
    </div>
  );
};
