import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { GripVertical, Repeat } from 'lucide-react';
import type { BeatAnchor, PerformanceTranscription, TempoMap } from '@rubato/schema';

export interface WaveformCanvasProps {
  /** Normalized [0..1] amplitude peaks (or interleaved min/max pairs if negative values exist) */
  peaks?: Float32Array | number[] | null;
  audioBuffer?: AudioBuffer | null;
  performance?: PerformanceTranscription | null;
  tempoMap?: TempoMap | null;
  /** Full timeline duration (ms), including trailing measure padding */
  durationMs?: number;
  /** Exact Layer 0 FLAC audio duration (ms) spanned by `peaks` so real waveform peaks never stretch */
  audioDurationMs?: number;
  currentTimeMs?: number;
  /** Optional 60fps synchronous getter from PlaybackEngine.getCurrentTimeMs() */
  getPlayheadMs?: () => number;
  isPlaying?: boolean;
  beatWarpMode?: boolean;
  loopEnabled?: boolean;
  loopStartMs?: number;
  loopEndMs?: number;
  scrollMs?: number;
  /** If omitted, auto-fits entire durationMs across the canvas width */
  pxPerSec?: number;
  height?: number;
  className?: string;
  onSeekMs?: (audioMs: number) => void;
  onMoveBeatAnchor?: (anchorIndex: number, newAudioMs: number, anchorId: string) => void;
  onChangeLoop?: (startMs: number, endMs: number) => void;
}

const RULER_HEIGHT = 20;
const HANDLE_HIT_RADIUS_PX = 8;
const MIN_ANCHOR_GAP_MS = 40;
const MIN_LOOP_SPAN_MS = 100;

/**
 * Downsample an AudioBuffer into normalized [0..1] peak amplitude buckets.
 */
export function extractPeaksFromAudioBuffer(
  buffer: AudioBuffer,
  numBuckets: number = 900,
): Float32Array {
  const safeBuckets = Math.max(32, Math.min(4096, Math.floor(numBuckets)));
  const peaks = new Float32Array(safeBuckets);
  const totalSamples = buffer.length;
  if (totalSamples === 0) return peaks;

  const ch0 = buffer.getChannelData(0);
  const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : null;
  const samplesPerBucket = totalSamples / safeBuckets;
  let globalMax = 1e-6;

  for (let b = 0; b < safeBuckets; b++) {
    const start = Math.floor(b * samplesPerBucket);
    const end = Math.min(totalSamples, Math.max(start + 1, Math.floor((b + 1) * samplesPerBucket)));
    const step = Math.max(1, Math.floor((end - start) / 64));
    let localPeak = 0;
    for (let i = start; i < end; i += step) {
      const v0 = Math.abs(ch0[i]);
      const v1 = ch1 ? Math.abs(ch1[i]) : 0;
      const v = v0 > v1 ? v0 : v1;
      if (v > localPeak) localPeak = v;
    }
    peaks[b] = localPeak;
    if (localPeak > globalMax) globalMax = localPeak;
  }

  for (let b = 0; b < safeBuckets; b++) {
    peaks[b] = Math.min(1, peaks[b] / globalMax);
  }
  return peaks;
}

/**
 * Synthesize a realistic acoustic piano waveform peak envelope from Layer 1 PerformanceNotes
 * and CC64 sustain events when running on a fixture without a decoded raw FLAC buffer.
 */
export function synthesizePeaksFromPerformance(
  performance: PerformanceTranscription,
  durationMs: number,
  numBuckets: number = 900,
): Float32Array {
  const safeBuckets = Math.max(32, Math.min(4096, Math.floor(numBuckets)));
  const peaks = new Float32Array(safeBuckets);
  const safeDuration = Math.max(1000, durationMs);
  const msPerBucket = safeDuration / safeBuckets;

  for (const note of performance.notes) {
    const velNorm = Math.max(0.12, Math.min(1, note.velocity / 127));
    const endMs = Math.max(note.offsetMs, note.effectiveOffsetMs);
    const startB = Math.max(0, Math.floor(note.onsetMs / msPerBucket));
    const endB = Math.min(safeBuckets - 1, Math.ceil(endMs / msPerBucket));
    const decayTauMs = Math.max(180, (endMs - note.onsetMs) * 0.55);

    for (let b = startB; b <= endB; b++) {
      const tMs = (b + 0.5) * msPerBucket;
      const elapsed = Math.max(0, tMs - note.onsetMs);
      // Crisp percussive hammer attack followed by exponential string ring
      const attack = elapsed < 25 ? 0.5 + 0.5 * (elapsed / 25) : 1.0;
      const decay = Math.exp(-elapsed / decayTauMs);
      // Subtle deterministic micro-ripple so waveform looks naturally acoustic
      const ripple = 0.88 + 0.12 * Math.sin(b * 1.7 + note.pitchMidi * 0.53);
      const energy = Math.pow(velNorm, 1.25) * attack * decay * ripple;
      // RMS-like energy accumulation across simultaneous polyphonic voices
      peaks[b] = Math.sqrt(peaks[b] * peaks[b] + energy * energy);
    }
  }

  // Normalize to [0, 0.96] with subtle ambient room floor
  let maxVal = 0.001;
  for (let b = 0; b < safeBuckets; b++) {
    if (peaks[b] > maxVal) maxVal = peaks[b];
  }
  for (let b = 0; b < safeBuckets; b++) {
    const norm = (peaks[b] / maxVal) * 0.94;
    const floor = 0.018 + 0.01 * Math.abs(Math.sin(b * 2.31));
    peaks[b] = Math.min(0.96, Math.max(floor, norm));
  }
  return peaks;
}

type DragAction =
  | { kind: 'none' }
  | { kind: 'scrub' }
  | {
      kind: 'beat_anchor';
      anchorIndex: number;
      anchorId: string;
      minMs: number;
      maxMs: number;
      originalMs: number;
      currentMs: number;
    }
  | {
      kind: 'loop_start';
      fixedEndMs: number;
    }
  | {
      kind: 'loop_end';
      fixedStartMs: number;
    };

export const WaveformCanvas: React.FC<WaveformCanvasProps> = ({
  peaks: externalPeaks = null,
  audioBuffer = null,
  performance = null,
  tempoMap = null,
  durationMs: externalDurationMs,
  audioDurationMs: externalAudioDurationMs,
  currentTimeMs = 0,
  getPlayheadMs,
  isPlaying = false,
  beatWarpMode = false,
  loopEnabled = false,
  loopStartMs = 0,
  loopEndMs = 0,
  scrollMs = 0,
  pxPerSec: externalPxPerSec,
  height = 96,
  className = '',
  onSeekMs,
  onMoveBeatAnchor,
  onChangeLoop,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [canvasWidth, setCanvasWidth] = useState<number>(840);
  const [hoveredTarget, setHoveredTarget] = useState<
    'none' | 'anchor' | 'loop_edge'
  >('none');
  const [dragAnchorPreview, setDragAnchorPreview] = useState<{
    anchorIndex: number;
    audioMs: number;
    deltaMs: number;
  } | null>(null);

  const dragRef = useRef<DragAction>({ kind: 'none' });

  const anchors: readonly BeatAnchor[] = useMemo(
    () => tempoMap?.anchors ?? [],
    [tempoMap?.anchors],
  );

  const totalDurationMs = useMemo(() => {
    const bufMs = audioBuffer ? (audioBuffer.length / audioBuffer.sampleRate) * 1000 : 0;
    const anchorEnd = anchors.length > 0 ? anchors[anchors.length - 1].audioMs : 0;
    const perfEnd = performance?.notes.reduce(
      (max, n) => Math.max(max, n.effectiveOffsetMs, n.offsetMs),
      0,
    ) ?? 0;
    return Math.max(externalDurationMs ?? 0, bufMs, anchorEnd, perfEnd, 4000);
  }, [externalDurationMs, audioBuffer, anchors, performance]);

  // Normalized peak envelope array [0..1]
  const normalizedPeaks = useMemo(() => {
    if (externalPeaks && externalPeaks.length > 0) {
      const out = new Float32Array(externalPeaks.length);
      let maxAbs = 1e-6;
      for (let i = 0; i < externalPeaks.length; i++) {
        const a = Math.abs(externalPeaks[i]);
        if (a > maxAbs) maxAbs = a;
      }
      const scale = maxAbs > 1 ? 1 / maxAbs : 1;
      for (let i = 0; i < externalPeaks.length; i++) {
        out[i] = Math.min(1, Math.abs(externalPeaks[i]) * scale);
      }
      return out;
    }
    if (audioBuffer) {
      return extractPeaksFromAudioBuffer(audioBuffer, 960);
    }
    if (performance && performance.notes.length > 0) {
      return synthesizePeaksFromPerformance(performance, totalDurationMs, 960);
    }
    // Gentle idle floor waveform
    const empty = new Float32Array(256);
    empty.fill(0.03);
    return empty;
  }, [externalPeaks, audioBuffer, performance, totalDurationMs]);

  // Exact duration (ms) represented by `normalizedPeaks`:
  // Real FLAC peaks / AudioBuffer span [0, activeTake.durationMs] without stretching to padded measure end!
  const peaksDurationMs = useMemo(() => {
    if (externalPeaks && externalPeaks.length > 0) {
      if (externalAudioDurationMs && externalAudioDurationMs > 0) {
        return externalAudioDurationMs;
      }
      if (audioBuffer && audioBuffer.sampleRate > 0) {
        return (audioBuffer.length / audioBuffer.sampleRate) * 1000;
      }
    }
    if (audioBuffer && audioBuffer.sampleRate > 0) {
      return (audioBuffer.length / audioBuffer.sampleRate) * 1000;
    }
    return totalDurationMs;
  }, [externalPeaks, externalAudioDurationMs, audioBuffer, totalDurationMs]);

  const effectivePxPerSec = useMemo(() => {
    if (externalPxPerSec !== undefined && externalPxPerSec > 0) {
      return externalPxPerSec;
    }
    return (canvasWidth / Math.max(1000, totalDurationMs)) * 1000;
  }, [externalPxPerSec, canvasWidth, totalDurationMs]);

  const effectiveScrollMs = externalPxPerSec !== undefined ? scrollMs : 0;

  const msToX = useCallback(
    (ms: number) => ((ms - effectiveScrollMs) / 1000) * effectivePxPerSec,
    [effectiveScrollMs, effectivePxPerSec],
  );

  const xToMs = useCallback(
    (x: number) => effectiveScrollMs + (x / effectivePxPerSec) * 1000,
    [effectiveScrollMs, effectivePxPerSec],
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

  const renderRef = useRef({
    canvasWidth,
    height,
    normalizedPeaks,
    anchors,
    totalDurationMs,
    peaksDurationMs,
    currentTimeMs,
    getPlayheadMs,
    isPlaying,
    beatWarpMode,
    loopEnabled,
    loopStartMs,
    loopEndMs,
    dragAnchorPreview,
    msToX,
    xToMs,
  });

  renderRef.current = {
    canvasWidth,
    height,
    normalizedPeaks,
    anchors,
    totalDurationMs,
    peaksDurationMs,
    currentTimeMs,
    getPlayheadMs,
    isPlaying,
    beatWarpMode,
    loopEnabled,
    loopStartMs,
    loopEndMs,
    dragAnchorPreview,
    msToX,
    xToMs,
  };

  // Offscreen static background canvas cache so 60fps playback only blits bgCanvas + playhead (~0.1 ms)
  const bgCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const bgDirtyRef = useRef(true);
  const lastDrawnPlayXRef = useRef<number>(Number.NaN);

  const rebuildStaticBackground = useCallback((w: number, h: number, dpr: number) => {
    if (typeof document === 'undefined') return null;
    let bg = bgCanvasRef.current;
    if (!bg) {
      bg = document.createElement('canvas');
      bgCanvasRef.current = bg;
    }
    const targetW = Math.floor(w * dpr);
    const targetH = Math.floor(h * dpr);
    if (bg.width !== targetW || bg.height !== targetH) {
      bg.width = targetW;
      bg.height = targetH;
    }
    const ctx = bg.getContext('2d');
    if (!ctx) return null;

    const p = renderRef.current;
    ctx.save();
    ctx.scale(dpr, dpr);

    const waveTop = RULER_HEIGHT;
    const waveHeight = Math.max(24, h - waveTop);
    const centerY = waveTop + waveHeight * 0.5;
    const halfAmp = waveHeight * 0.43;

    // 1. Background
    ctx.fillStyle = '#12151C';
    ctx.fillRect(0, 0, w, h);

    // Top measure ruler strip
    ctx.fillStyle = '#171A21';
    ctx.fillRect(0, 0, w, waveTop);
    ctx.strokeStyle = '#2A2F3D';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, waveTop);
    ctx.lineTo(w, waveTop);
    ctx.stroke();

    // 2. Loop Region Shaded Overlay
    if (p.loopEnabled && p.loopEndMs > p.loopStartMs) {
      const lx0 = p.msToX(p.loopStartMs);
      const lx1 = p.msToX(p.loopEndMs);
      ctx.fillStyle = 'rgba(61, 184, 168, 0.14)';
      ctx.fillRect(lx0, waveTop, lx1 - lx0, waveHeight);

      // Top loop bar highlight
      ctx.fillStyle = 'rgba(61, 184, 168, 0.42)';
      ctx.fillRect(lx0, 0, lx1 - lx0, 3);
    }

    // 3. Center Zero-Crossing Line
    ctx.strokeStyle = 'rgba(130, 142, 168, 0.18)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, centerY);
    ctx.lineTo(w, centerY);
    ctx.stroke();

    // 4. Multi-Resolution Symmetric Waveform Silhouette (cached static layer)
    const peaks = p.normalizedPeaks;
    const numPeaks = peaks.length;
    if (numPeaks > 0 && p.peaksDurationMs > 0) {
      const barStep = Math.max(1, Math.floor(w / 600));
      for (let x = 0; x < w; x += barStep) {
        const ms = p.xToMs(x);
        if (ms < 0 || ms > p.peaksDurationMs) continue;
        const frac = ms / p.peaksDurationMs;
        const idx = Math.min(numPeaks - 1, Math.max(0, Math.floor(frac * numPeaks)));
        const amp = peaks[idx];
        const barHalfH = Math.max(1, amp * halfAmp);

        const inLoop = p.loopEnabled && ms >= p.loopStartMs && ms <= p.loopEndMs;
        ctx.fillStyle = inLoop ? 'rgba(61, 184, 168, 0.68)' : 'rgba(126, 152, 198, 0.54)';
        ctx.fillRect(x, centerY - barHalfH, Math.max(1, barStep - 0.5), barHalfH * 2);
      }
    }

    // 5. Measure numbers, beat gridlines, & Beat-Warp draggable handles
    let lastLabelX = -100;
    for (let i = 0; i < p.anchors.length; i++) {
      const anchor = p.anchors[i];
      const anchorMs =
        p.dragAnchorPreview && p.dragAnchorPreview.anchorIndex === i
          ? p.dragAnchorPreview.audioMs
          : anchor.audioMs;
      const x = p.msToX(anchorMs);
      if (x < -12 || x > w + 12) continue;

      if (anchor.isDownbeat) {
        const isDragging = p.dragAnchorPreview?.anchorIndex === i;
        ctx.strokeStyle = p.beatWarpMode
          ? isDragging
            ? '#FFF4D6'
            : anchor.lockedByUser
              ? 'rgba(229, 169, 60, 0.85)'
              : 'rgba(61, 184, 168, 0.75)'
          : 'rgba(232, 234, 240, 0.24)';
        ctx.lineWidth = p.beatWarpMode ? (isDragging ? 2 : 1.4) : 1;
        ctx.beginPath();
        ctx.moveTo(x, waveTop);
        ctx.lineTo(x, h);
        ctx.stroke();

        // Measure number label in ruler
        if (x - lastLabelX >= 28) {
          ctx.fillStyle = p.beatWarpMode ? '#E8EAF0' : '#9AA2B4';
          ctx.font = '600 10px "JetBrains Mono", monospace';
          ctx.fillText(`M${anchor.measureNumber}`, x + 4, 14);
          lastLabelX = x;
        }

        // Draggable Beat-Warp diamond handle on downbeats
        if (p.beatWarpMode) {
          const hy = waveTop + 7;
          ctx.fillStyle = isDragging
            ? '#FFF4D6'
            : anchor.lockedByUser
              ? '#E5A93C'
              : '#3DB8A8';
          ctx.beginPath();
          ctx.moveTo(x, hy - 5);
          ctx.lineTo(x + 5, hy);
          ctx.lineTo(x, hy + 5);
          ctx.lineTo(x - 5, hy);
          ctx.closePath();
          ctx.fill();

          if (isDragging && p.dragAnchorPreview) {
            const sign = p.dragAnchorPreview.deltaMs >= 0 ? '+' : '';
            const label = `${sign}${Math.round(p.dragAnchorPreview.deltaMs)}ms`;
            ctx.fillStyle = '#101217';
            ctx.fillRect(x + 8, waveTop + 1, 52, 15);
            ctx.strokeStyle = '#E5A93C';
            ctx.lineWidth = 1;
            ctx.strokeRect(x + 8, waveTop + 1, 52, 15);
            ctx.fillStyle = '#FCE9B8';
            ctx.font = '600 9px "JetBrains Mono", monospace';
            ctx.fillText(label, x + 12, waveTop + 11);
          }
        }
      } else {
        // Subtle inner beat gridline
        ctx.strokeStyle = 'rgba(130, 142, 168, 0.11)';
        ctx.lineWidth = 0.75;
        ctx.beginPath();
        ctx.moveTo(x, waveTop);
        ctx.lineTo(x, h);
        ctx.stroke();
      }
    }

    // 6. Draggable Loop Start / End Handles
    if (p.loopEnabled && p.loopEndMs > p.loopStartMs) {
      const lx0 = p.msToX(p.loopStartMs);
      const lx1 = p.msToX(p.loopEndMs);
      ctx.strokeStyle = '#3DB8A8';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(lx0, 0);
      ctx.lineTo(lx0, h);
      ctx.moveTo(lx1, 0);
      ctx.lineTo(lx1, h);
      ctx.stroke();

      // Bracket tabs on top corners
      ctx.fillStyle = '#3DB8A8';
      ctx.fillRect(lx0, 0, 7, 10);
      ctx.fillRect(lx1 - 7, 0, 7, 10);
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

      const p = renderRef.current;
      const w = p.canvasWidth;
      const h = p.height;
      const playheadMs = p.getPlayheadMs ? p.getPlayheadMs() : p.currentTimeMs;
      const playX = p.msToX(playheadMs);

      // Skip redundant playback canvas blits when playhead moved < 0.5 px and bg is clean
      if (
        !force &&
        !bgDirtyRef.current &&
        Math.abs(playX - lastDrawnPlayXRef.current) < 0.5
      ) {
        return;
      }

      const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
      const targetW = Math.floor(w * dpr);
      const targetH = Math.floor(h * dpr);
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
        bgDirtyRef.current = true;
      }

      let bg = bgCanvasRef.current;
      if (bgDirtyRef.current || !bg || bg.width !== targetW || bg.height !== targetH) {
        bg = rebuildStaticBackground(w, h, dpr);
      }

      lastDrawnPlayXRef.current = playX;

      ctx.save();
      ctx.scale(dpr, dpr);

      // 1. O(1) GPU blit of cached static waveform + ruler + beat grid (~0.08 ms)
      if (bg) {
        ctx.drawImage(bg, 0, 0, w, h);
      } else {
        ctx.fillStyle = '#12151C';
        ctx.fillRect(0, 0, w, h);
      }

      // 2. Subtle played-region tint + 60fps Playhead Line + Scrubber Cap
      if (playX > 0) {
        ctx.fillStyle = 'rgba(229, 169, 60, 0.11)';
        ctx.fillRect(0, RULER_HEIGHT, Math.min(w, playX), Math.max(0, h - RULER_HEIGHT));
      }
      if (playX >= 0 && playX <= w) {
        ctx.strokeStyle = '#E5A93C';
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        ctx.moveTo(playX, 0);
        ctx.lineTo(playX, h);
        ctx.stroke();

        ctx.fillStyle = '#E5A93C';
        ctx.beginPath();
        ctx.moveTo(playX - 5, 0);
        ctx.lineTo(playX + 5, 0);
        ctx.lineTo(playX, 7);
        ctx.closePath();
        ctx.fill();
      }

      ctx.restore();
    },
    [rebuildStaticBackground],
  );

  // Mark static offscreen background dirty ONLY when static data/viewport/controls change
  useEffect(() => {
    bgDirtyRef.current = true;
    drawFrame(true);
  }, [
    drawFrame,
    canvasWidth,
    height,
    normalizedPeaks,
    anchors,
    beatWarpMode,
    loopEnabled,
    loopStartMs,
    loopEndMs,
    dragAnchorPreview,
    effectivePxPerSec,
    effectiveScrollMs,
  ]);

  // Redraw playhead overlay when static currentTimeMs changes (without rebuilding static bg!)
  useEffect(() => {
    drawFrame(true);
  }, [drawFrame, currentTimeMs]);

  // Smooth 60 fps rAF loop during playback (skips sub-pixel no-op frames)
  useEffect(() => {
    if (!isPlaying) return;
    let rafId = 0;
    const tick = () => {
      drawFrame(false);
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [isPlaying, drawFrame]);

  const findHitDownbeatAnchor = (x: number): number | null => {
    if (!beatWarpMode) return null;
    let bestIdx: number | null = null;
    let bestDist = HANDLE_HIT_RADIUS_PX;
    for (let i = 0; i < anchors.length; i++) {
      if (!anchors[i].isDownbeat) continue;
      const ax = msToX(anchors[i].audioMs);
      const dist = Math.abs(x - ax);
      if (dist <= bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
    return bestIdx;
  };

  const findHitLoopEdge = (x: number): 'loop_start' | 'loop_end' | null => {
    if (!loopEnabled || loopEndMs <= loopStartMs) return null;
    const dStart = Math.abs(x - msToX(loopStartMs));
    const dEnd = Math.abs(x - msToX(loopEndMs));
    if (dStart <= HANDLE_HIT_RADIUS_PX && dStart <= dEnd) return 'loop_start';
    if (dEnd <= HANDLE_HIT_RADIUS_PX) return 'loop_end';
    return null;
  };

  const getLocalX = (e: React.PointerEvent<HTMLCanvasElement>): number => {
    const rect = e.currentTarget.getBoundingClientRect();
    return e.clientX - rect.left;
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const x = getLocalX(e);
    e.currentTarget.setPointerCapture(e.pointerId);

    // 1. Beat-Warp handle priority when beatWarpMode is active
    const hitAnchorIdx = findHitDownbeatAnchor(x);
    if (hitAnchorIdx !== null) {
      const anchor = anchors[hitAnchorIdx];
      const prevMs = hitAnchorIdx > 0 ? anchors[hitAnchorIdx - 1].audioMs + MIN_ANCHOR_GAP_MS : 0;
      const nextMs =
        hitAnchorIdx + 1 < anchors.length
          ? anchors[hitAnchorIdx + 1].audioMs - MIN_ANCHOR_GAP_MS
          : totalDurationMs;
      dragRef.current = {
        kind: 'beat_anchor',
        anchorIndex: hitAnchorIdx,
        anchorId: anchor.anchorId,
        minMs: prevMs,
        maxMs: Math.max(prevMs, nextMs),
        originalMs: anchor.audioMs,
        currentMs: anchor.audioMs,
      };
      setDragAnchorPreview({
        anchorIndex: hitAnchorIdx,
        audioMs: anchor.audioMs,
        deltaMs: 0,
      });
      return;
    }

    // 2. Loop edge handle drag
    const loopEdge = findHitLoopEdge(x);
    if (loopEdge === 'loop_start') {
      dragRef.current = { kind: 'loop_start', fixedEndMs: loopEndMs };
      return;
    }
    if (loopEdge === 'loop_end') {
      dragRef.current = { kind: 'loop_end', fixedStartMs: loopStartMs };
      return;
    }

    // 3. Playhead scrub
    dragRef.current = { kind: 'scrub' };
    const ms = Math.max(0, Math.min(totalDurationMs, xToMs(x)));
    onSeekMs?.(ms);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const x = getLocalX(e);
    const drag = dragRef.current;

    if (drag.kind === 'beat_anchor') {
      const targetMs = Math.max(drag.minMs, Math.min(drag.maxMs, xToMs(x)));
      drag.currentMs = targetMs;
      setDragAnchorPreview({
        anchorIndex: drag.anchorIndex,
        audioMs: targetMs,
        deltaMs: targetMs - drag.originalMs,
      });
      return;
    }

    if (drag.kind === 'loop_start') {
      const nextStart = Math.max(0, Math.min(drag.fixedEndMs - MIN_LOOP_SPAN_MS, xToMs(x)));
      onChangeLoop?.(Math.round(nextStart), Math.round(drag.fixedEndMs));
      return;
    }

    if (drag.kind === 'loop_end') {
      const nextEnd = Math.min(
        totalDurationMs,
        Math.max(drag.fixedStartMs + MIN_LOOP_SPAN_MS, xToMs(x)),
      );
      onChangeLoop?.(Math.round(drag.fixedStartMs), Math.round(nextEnd));
      return;
    }

    if (drag.kind === 'scrub') {
      const ms = Math.max(0, Math.min(totalDurationMs, xToMs(x)));
      onSeekMs?.(ms);
      return;
    }

    // Hover cursor detection
    if (findHitDownbeatAnchor(x) !== null) {
      if (hoveredTarget !== 'anchor') setHoveredTarget('anchor');
    } else if (findHitLoopEdge(x) !== null) {
      if (hoveredTarget !== 'loop_edge') setHoveredTarget('loop_edge');
    } else if (hoveredTarget !== 'none') {
      setHoveredTarget('none');
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current;
    if (drag.kind === 'beat_anchor' && Math.abs(drag.currentMs - drag.originalMs) >= 1) {
      onMoveBeatAnchor?.(
        drag.anchorIndex,
        Math.round(drag.currentMs * 100) / 100,
        drag.anchorId,
      );
    }
    dragRef.current = { kind: 'none' };
    setDragAnchorPreview(null);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  return (
    <div
      ref={containerRef}
      data-testid="waveform-canvas-container"
      className={`relative bg-[#12151C] border-t border-[#2A2F3D] select-none overflow-hidden ${className}`}
      style={{ height }}
    >
      {/* Subtle floating status badges (top-right corner of ruler) */}
      {(beatWarpMode || loopEnabled) && (
        <div className="pointer-events-none absolute top-0.5 right-2 z-10 flex items-center gap-1.5">
          {beatWarpMode && (
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#E5A93C]/20 border border-[#E5A93C]/45 text-[9px] font-semibold text-[#F5C563]">
              <GripVertical className="w-2.5 h-2.5" />
              BEAT-WARP
            </span>
          )}
          {loopEnabled && (
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#3DB8A8]/20 border border-[#3DB8A8]/45 text-[9px] font-semibold text-[#66D4C5]">
              <Repeat className="w-2.5 h-2.5" />
              LOOP
            </span>
          )}
        </div>
      )}

      <canvas
        ref={canvasRef}
        data-testid="waveform-canvas"
        style={{ width: canvasWidth, height, display: 'block' }}
        className={
          hoveredTarget === 'anchor' || hoveredTarget === 'loop_edge'
            ? 'cursor-ew-resize'
            : 'cursor-pointer'
        }
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerLeave={() => setHoveredTarget('none')}
      />
    </div>
  );
};
