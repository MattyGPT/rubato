import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PerformanceNote, ScoreDocument, ScoreMetadata, ScoreNote } from '@rubato/schema';
import type { TimeMap } from '@/audio-player/timeMap';
import { midiToSpelledPitch } from '@/store/commands';
import { formatSpelledPitch, spelledPitchToMidi } from '@/store/linkageIndex';
import {
  buildMeasurePlayheadAnchors,
  buildMeasureTimeSpans,
  findActiveMeasureForTimeMs,
  findMeasureBoxAtPoint,
  interpolateMeasurePlayheadX,
  resolveNoteOnsetMs,
  type MeasurePlayheadAnchor,
  type MeasureTimeSpan,
} from './playheadSync';
import { PAPER_SURFACES, type PaperSurfaceTheme } from './presets';

const MAX_ACTIVE_GLOWS = 16;
const GLOW_POOL_INDICES = Array.from({ length: MAX_ACTIVE_GLOWS }, (_, i) => i);
const EMPTY_ACTIVE_IDS: readonly string[] = [];

type PagePlayheadUpdater = (
  tMs: number,
  activeIds: readonly string[],
  activeKey: string,
) => void;

export interface NoteHitBox {
  noteId: string;
  measureNumber: number;
  midi: number;
  hitX: number;
  hitY: number;
  hitW: number;
  hitH: number;
  headX: number;
  headY: number;
  headW: number;
  headH: number;
  headCx: number;
  headCy: number;
  staff: 1 | 2;
  lowConfidence: boolean;
  userPinned: boolean;
}

export interface MeasureBox {
  measureId: string;
  measureNumber: number;
  x: number;
  y: number;
  w: number;
  h: number;
  beatsPerMeasure: number;
  userPinned: boolean;
  hasBreak: boolean;
}

export interface PlayheadMeasurePos {
  measureNumber: number;
  /** 1-based beat inside the measure */
  beat: number;
}

export interface InteractiveScoreViewProps {
  score: ScoreDocument;
  pages: string[];
  isRendering: boolean;
  paperSurface: PaperSurfaceTheme;
  zoom: number;
  facingPages: boolean;
  showConfidenceOverlay: boolean;
  inlineMetadataEditing?: boolean;
  selectedNoteId: string | null;
  hoveredNoteId: string | null;
  playheadPos?: PlayheadMeasurePos | null;
  currentTimeMs?: number;
  showPlayhead?: boolean;
  getPlayheadMs?: () => number;
  getActiveScoreNoteIds?: (atMs?: number) => readonly string[];
  timeMap?: TimeMap;
  isPlaying?: boolean;
  followPlayhead?: boolean;
  scrollToMeasureRequest?: { measureNumber: number; seq: number } | null;
  noteLookup: Map<string, ScoreNote>;
  perfNoteLookup: Map<string, PerformanceNote>;
  linkedPartnerNoteIds: Set<string>;
  onSelectNote: (noteId: string | null) => void;
  onHoverNote: (noteId: string | null) => void;
  onSeekMs?: (audioMs: number) => void;
  onPlayFromMs?: (audioMs: number) => void;
  onCommitNotePitch?: (noteId: string, newMidi: number) => void;
  onAuditionPitch?: (midi: number, hand: 'RH' | 'LH') => void;
  onUpdateMetadata?: (patch: Partial<ScoreMetadata>) => void;
}

interface SingleScorePageProps {
  pageIndex: number;
  pageNumber: number;
  totalPages: number;
  score: ScoreDocument;
  svgMarkup: string;
  paperSurface: PaperSurfaceTheme;
  zoom: number;
  showConfidenceOverlay: boolean;
  inlineMetadataEditing: boolean;
  selectedNoteId: string | null;
  hoveredNoteId: string | null;
  playheadPos?: PlayheadMeasurePos | null;
  currentTimeMs?: number;
  showPlayhead: boolean;
  measureTimeSpans: Map<number, MeasureTimeSpan> | null;
  timeMap?: TimeMap;
  isPlaying: boolean;
  followPlayhead: boolean;
  registerPageUpdater: (pageIndex: number, updater: PagePlayheadUpdater | null) => void;
  noteLookup: Map<string, ScoreNote>;
  perfNoteLookup: Map<string, PerformanceNote>;
  linkedPartnerNoteIds: Set<string>;
  onSelectNote: (noteId: string | null) => void;
  onHoverNote: (noteId: string | null) => void;
  onSeekMs?: (audioMs: number) => void;
  onPlayFromMs?: (audioMs: number) => void;
  onCommitNotePitch?: (noteId: string, newMidi: number) => void;
  onAuditionPitch?: (midi: number, hand: 'RH' | 'LH') => void;
  onUpdateMetadata?: (patch: Partial<ScoreMetadata>) => void;
}

interface DragPitchState {
  noteId: string;
  startClientY: number;
  baseMidi: number;
  currentMidi: number;
  deltaOverlayY: number;
  headCx: number;
  headCy: number;
  headW: number;
  headH: number;
  staff: 1 | 2;
  hasMoved: boolean;
}

const OVERLAY_WIDTH = 1000;

const SingleScorePage: React.FC<SingleScorePageProps> = React.memo(
  ({
    pageIndex,
    pageNumber,
    totalPages,
    score,
    svgMarkup,
    paperSurface,
    zoom,
    showConfidenceOverlay,
    inlineMetadataEditing,
    selectedNoteId,
    hoveredNoteId,
    playheadPos,
    currentTimeMs,
    showPlayhead,
    measureTimeSpans,
    timeMap,
    isPlaying,
    followPlayhead,
    registerPageUpdater,
    noteLookup,
    perfNoteLookup,
    linkedPartnerNoteIds,
    onSelectNote,
    onHoverNote,
    onSeekMs,
    onPlayFromMs,
    onCommitNotePitch,
    onAuditionPitch,
    onUpdateMetadata,
  }) => {
    const svgHostRef = useRef<HTMLDivElement | null>(null);
    const pageBoxRef = useRef<HTMLDivElement | null>(null);
    const playheadDivRef = useRef<HTMLDivElement | null>(null);
    const pageCssSizeRef = useRef<{ width: number; height: number }>({ width: 760, height: 983 });
    const activeGlowDivRefs = useRef<Array<HTMLDivElement | null>>([]);
    const [overlayHeight, setOverlayHeight] = useState<number>(1294);
    const [layoutExtracted, setLayoutExtracted] = useState<boolean>(false);
    const [hitBoxes, setHitBoxes] = useState<NoteHitBox[]>([]);
    const [measureBoxes, setMeasureBoxes] = useState<MeasureBox[]>([]);
    const [hoveredMeasureId, setHoveredMeasureId] = useState<string | null>(null);
    const [dragState, setDragState] = useState<DragPitchState | null>(null);
    const [editingField, setEditingField] = useState<'title' | 'subtitle' | 'composer' | null>(
      null,
    );
    const [draftValue, setDraftValue] = useState('');

    const memoizedSvgHtml = useMemo(() => ({ __html: svgMarkup }), [svgMarkup]);

    const measureById = useMemo(() => {
      const m = new Map<string, ScoreDocument['measures'][number]>();
      for (const meas of score.measures) m.set(meas.measureId, meas);
      return m;
    }, [score.measures]);

    useEffect(() => {
      setLayoutExtracted(false);
    }, [svgMarkup, zoom]);

    useEffect(() => {
      const host = svgHostRef.current;
      if (!host) return;

      const rafId = requestAnimationFrame(() => {
        const outerSvg = host.querySelector('svg');
        if (!outerSvg) return;

        const svgRect = outerSvg.getBoundingClientRect();
        if (svgRect.width <= 0 || svgRect.height <= 0) return;

        const aspectHeight = (svgRect.height / svgRect.width) * OVERLAY_WIDTH;
        pageCssSizeRef.current = { width: svgRect.width, height: svgRect.height };
        setOverlayHeight(aspectHeight);

        const scaleX = OVERLAY_WIDTH / svgRect.width;
        const scaleY = aspectHeight / svgRect.height;

        // Extract measure bounding boxes for 60fps playhead interpolation & pin badges
        const extractedMeasures: MeasureBox[] = [];
        const measureNodes = outerSvg.querySelectorAll<SVGGElement>('g.measure[id]');
        const ppq = score.ppq || 960;
        measureNodes.forEach((mEl) => {
          const mId = mEl.id;
          const mData = measureById.get(mId);
          // Exact quarter-note beats from canonical durationTicks (fixes 6/8, 7/8, 11/16, etc.)
          const beatsPerMeasure = (mData?.durationTicks || ppq * 4) / ppq;
          const mRect = mEl.getBoundingClientRect();
          if (mRect.width <= 0 || mRect.height <= 0) return;
          extractedMeasures.push({
            measureId: mId,
            measureNumber: mData?.measureNumber ?? 0,
            x: (mRect.left - svgRect.left) * scaleX,
            y: (mRect.top - svgRect.top) * scaleY,
            w: mRect.width * scaleX,
            h: mRect.height * scaleY,
            beatsPerMeasure,
            userPinned: Boolean(mData?.userPinned),
            hasBreak: Boolean(mData?.systemBreakBefore || mData?.pageBreakBefore),
          });
        });
        setMeasureBoxes(extractedMeasures);

        // Extract notehead & hit-target boxes
        const extracted: NoteHitBox[] = [];
        const noteNodes = outerSvg.querySelectorAll<SVGGElement>('g.note[id]');

        noteNodes.forEach((el) => {
          const noteId = el.id;
          if (!noteId) return;

          const fullRect = el.getBoundingClientRect();
          if (fullRect.width <= 0 && fullRect.height <= 0) return;

          const headEl = el.querySelector<SVGGElement>('.notehead') ?? el;
          const headRect = headEl.getBoundingClientRect();
          const useRect = headRect.width > 0 && headRect.height > 0 ? headRect : fullRect;

          const hitX = (fullRect.left - svgRect.left) * scaleX;
          const hitY = (fullRect.top - svgRect.top) * scaleY;
          const hitW = Math.max(fullRect.width * scaleX, 12);
          const hitH = Math.max(fullRect.height * scaleY, 12);

          const headX = (useRect.left - svgRect.left) * scaleX;
          const headY = (useRect.top - svgRect.top) * scaleY;
          const headW = Math.max(useRect.width * scaleX, 8);
          const headH = Math.max(useRect.height * scaleY, 7);

          const scoreNote = noteLookup.get(noteId);
          const parentMeas = el.closest('g.measure[id]');
          const measData = parentMeas ? measureById.get(parentMeas.id) : undefined;

          let lowConfidence = false;
          if (scoreNote && scoreNote.sourcePerfNoteIds.length > 0) {
            const perf = perfNoteLookup.get(scoreNote.sourcePerfNoteIds[0]);
            if (perf && perf.onsetConfidence < 0.78) {
              lowConfidence = true;
            }
          }

          extracted.push({
            noteId,
            measureNumber: measData?.measureNumber ?? 1,
            midi: scoreNote ? spelledPitchToMidi(scoreNote.pitch) : 60,
            hitX,
            hitY,
            hitW,
            hitH,
            headX,
            headY,
            headW,
            headH,
            headCx: headX + headW / 2,
            headCy: headY + headH / 2,
            staff: scoreNote?.staff ?? 1,
            lowConfidence,
            userPinned: Boolean(scoreNote?.userPinned),
          });
        });

        setHitBoxes(extracted);
        setLayoutExtracted(true);
      });

      return () => cancelAnimationFrame(rafId);
    }, [svgMarkup, zoom, noteLookup, perfNoteLookup, measureById, score.measures]);

    const hitBoxMap = useMemo(() => {
      const m = new Map<string, NoteHitBox>();
      for (const hb of hitBoxes) m.set(hb.noteId, hb);
      return m;
    }, [hitBoxes]);

    const resolveNoteIdFromTarget = (target: EventTarget | null): string | null => {
      if (!(target instanceof Element)) return null;
      const overlayHit = target.closest('[data-note-id]');
      if (overlayHit) return overlayHit.getAttribute('data-note-id');
      const noteGroup = target.closest('g.note[id]');
      if (noteGroup?.id) return noteGroup.id;
      return null;
    };

    const handlePointerDown = useCallback(
      (e: React.PointerEvent<HTMLDivElement>) => {
        if (e.button !== 0) return;
        const id = resolveNoteIdFromTarget(e.target);
        if (!id) return;
        const hb = hitBoxMap.get(id);
        if (!hb) return;

        onSelectNote(id);
        onAuditionPitch?.(hb.midi, hb.staff === 1 ? 'RH' : 'LH');

        setDragState({
          noteId: id,
          startClientY: e.clientY,
          baseMidi: hb.midi,
          currentMidi: hb.midi,
          deltaOverlayY: 0,
          headCx: hb.headCx,
          headCy: hb.headCy,
          headW: hb.headW,
          headH: hb.headH,
          staff: hb.staff,
          hasMoved: false,
        });
      },
      [hitBoxMap, onSelectNote, onAuditionPitch],
    );

    const resolveMeasureAtClientPoint = useCallback(
      (clientX: number, clientY: number): MeasureBox | null => {
        if (measureBoxes.length === 0) return null;
        const outerSvg = svgHostRef.current?.querySelector('svg');
        const svgRect = outerSvg?.getBoundingClientRect();
        if (!svgRect || svgRect.width <= 0 || svgRect.height <= 0) return null;
        const overlayX = ((clientX - svgRect.left) / svgRect.width) * OVERLAY_WIDTH;
        const overlayY = ((clientY - svgRect.top) / svgRect.height) * overlayHeight;
        return findMeasureBoxAtPoint(overlayX, overlayY, measureBoxes);
      },
      [measureBoxes, overlayHeight],
    );

    const resolveMeasureStartMs = useCallback(
      (measureNumber: number): number | null => {
        const span = measureTimeSpans?.get(measureNumber);
        if (span && Number.isFinite(span.startMs)) {
          return span.startMs;
        }
        if (timeMap) {
          return timeMap.measureBeatToAudioMs(measureNumber, 1);
        }
        return null;
      },
      [measureTimeSpans, timeMap],
    );

    const handlePointerMove = useCallback(
      (e: React.PointerEvent<HTMLDivElement>) => {
        if (dragState) {
          const dyPx = e.clientY - dragState.startClientY;
          const moved = dragState.hasMoved || Math.abs(dyPx) > 5;
          if (!moved) return;

          // ~6px vertical drag per semitone for tactile pitch dragging
          const semitoneDelta = Math.round(-dyPx / 6);
          const nextMidi = Math.max(21, Math.min(108, dragState.baseMidi + semitoneDelta));
          const svgRect = pageBoxRef.current?.getBoundingClientRect();
          const scaleY = svgRect && svgRect.height > 0 ? overlayHeight / svgRect.height : 1.5;

          if (nextMidi !== dragState.currentMidi) {
            onAuditionPitch?.(nextMidi, dragState.staff === 1 ? 'RH' : 'LH');
          }

          setDragState((prev) =>
            prev
              ? {
                  ...prev,
                  hasMoved: true,
                  currentMidi: nextMidi,
                  deltaOverlayY: dyPx * scaleY,
                }
              : null,
          );
          return;
        }

        const id = resolveNoteIdFromTarget(e.target);
        if (id !== hoveredNoteId) {
          onHoverNote(id);
        }

        if (id || (e.target instanceof Element && e.target.closest('[data-inline-meta]'))) {
          if (hoveredMeasureId !== null) setHoveredMeasureId(null);
        } else {
          const mBox = resolveMeasureAtClientPoint(e.clientX, e.clientY);
          const nextMeasId = mBox?.measureId ?? null;
          if (nextMeasId !== hoveredMeasureId) {
            setHoveredMeasureId(nextMeasId);
          }
        }
      },
      [
        dragState,
        hoveredNoteId,
        hoveredMeasureId,
        onHoverNote,
        onAuditionPitch,
        overlayHeight,
        resolveMeasureAtClientPoint,
      ],
    );

    const handlePointerUp = useCallback(() => {
      if (!dragState) return;
      if (dragState.hasMoved && dragState.currentMidi !== dragState.baseMidi) {
        onCommitNotePitch?.(dragState.noteId, dragState.currentMidi);
      }
      setDragState(null);
    }, [dragState, onCommitNotePitch]);

    const handlePointerLeave = useCallback(() => {
      onHoverNote(null);
      setHoveredMeasureId(null);
      if (dragState) {
        if (dragState.hasMoved && dragState.currentMidi !== dragState.baseMidi) {
          onCommitNotePitch?.(dragState.noteId, dragState.currentMidi);
        }
        setDragState(null);
      }
    }, [onHoverNote, dragState, onCommitNotePitch]);

    const handleClick = useCallback(
      (e: React.MouseEvent<HTMLDivElement>) => {
        if (dragState?.hasMoved) return;
        if (e.target instanceof Element && e.target.closest('[data-inline-meta]')) return;

        const id = resolveNoteIdFromTarget(e.target);
        if (id) {
          onSelectNote(id);
          if ((onSeekMs || onPlayFromMs) && timeMap) {
            const note = noteLookup.get(id);
            const hb = hitBoxMap.get(id);
            if (note && hb) {
              const span = measureTimeSpans?.get(hb.measureNumber);
              const onsetMs = resolveNoteOnsetMs(
                note,
                span?.startTick ?? 0,
                perfNoteLookup,
                timeMap,
              );
              if (e.altKey && onPlayFromMs) {
                onPlayFromMs(onsetMs);
              } else {
                onSeekMs?.(onsetMs);
              }
            }
          }
          return;
        }

        // Clicking anywhere inside a measure box seeks playback cleanly to Bar N, Beat 1
        onSelectNote(null);
        if (onSeekMs || onPlayFromMs) {
          const mBox = resolveMeasureAtClientPoint(e.clientX, e.clientY);
          if (mBox) {
            const startMs = resolveMeasureStartMs(mBox.measureNumber);
            if (startMs !== null) {
              if (e.altKey && onPlayFromMs) {
                onPlayFromMs(startMs);
              } else {
                onSeekMs?.(startMs);
              }
            }
          }
        }
      },
      [
        dragState,
        onSelectNote,
        onSeekMs,
        onPlayFromMs,
        timeMap,
        measureTimeSpans,
        noteLookup,
        hitBoxMap,
        perfNoteLookup,
        resolveMeasureAtClientPoint,
        resolveMeasureStartMs,
      ],
    );

    const handleDoubleClick = useCallback(
      (e: React.MouseEvent<HTMLDivElement>) => {
        if (!onPlayFromMs) return;
        if (e.target instanceof Element && e.target.closest('[data-inline-meta]')) return;

        const id = resolveNoteIdFromTarget(e.target);
        if (id && timeMap) {
          const note = noteLookup.get(id);
          const hb = hitBoxMap.get(id);
          if (note && hb) {
            const span = measureTimeSpans?.get(hb.measureNumber);
            const onsetMs = resolveNoteOnsetMs(
              note,
              span?.startTick ?? 0,
              perfNoteLookup,
              timeMap,
            );
            onPlayFromMs(onsetMs);
            return;
          }
        }

        const mBox = resolveMeasureAtClientPoint(e.clientX, e.clientY);
        if (mBox) {
          const startMs = resolveMeasureStartMs(mBox.measureNumber);
          if (startMs !== null) {
            onPlayFromMs(startMs);
          }
        }
      },
      [
        onPlayFromMs,
        timeMap,
        noteLookup,
        hitBoxMap,
        measureTimeSpans,
        perfNoteLookup,
        resolveMeasureAtClientPoint,
        resolveMeasureStartMs,
      ],
    );

    const startInlineEdit = (field: 'title' | 'subtitle' | 'composer') => {
      if (!onUpdateMetadata) return;
      setEditingField(field);
      setDraftValue(
        field === 'title'
          ? score.metadata.title
          : field === 'subtitle'
            ? score.metadata.subtitle ?? ''
            : score.metadata.composer ?? '',
      );
    };

    const commitInlineEdit = () => {
      if (!editingField || !onUpdateMetadata) return;
      onUpdateMetadata({ [editingField]: draftValue.trim() });
      setEditingField(null);
    };

    const surface = PAPER_SURFACES[paperSurface];
    const basePageWidthPx = 760;
    const scaledWidthPx = Math.round(basePageWidthPx * zoom);

    const selectedBox = selectedNoteId ? hitBoxMap.get(selectedNoteId) : undefined;
    const hoveredBox =
      hoveredNoteId && hoveredNoteId !== selectedNoteId ? hitBoxMap.get(hoveredNoteId) : undefined;

    // Precompute spatial-temporal notehead anchors per measure so playhead crosses dead-center
    // on each rendered notehead at its exact audio millisecond (unaffected by Clef/Key/TimeSig width)
    const anchorsByMeasure = useMemo(() => {
      const map = new Map<number, MeasurePlayheadAnchor[]>();
      if (!timeMap || !measureTimeSpans) return map;
      const byMeasure = new Map<number, NoteHitBox[]>();
      for (const hb of hitBoxes) {
        let arr = byMeasure.get(hb.measureNumber);
        if (!arr) {
          arr = [];
          byMeasure.set(hb.measureNumber, arr);
        }
        arr.push(hb);
      }
      for (const mBox of measureBoxes) {
        const mNotes = byMeasure.get(mBox.measureNumber) ?? [];
        const span = measureTimeSpans.get(mBox.measureNumber);
        map.set(
          mBox.measureNumber,
          buildMeasurePlayheadAnchors(mBox, mNotes, span, noteLookup, perfNoteLookup, timeMap),
        );
      }
      return map;
    }, [measureBoxes, hitBoxes, measureTimeSpans, noteLookup, perfNoteLookup, timeMap]);

    // Precompute this page's exact audio millisecond span [minMs, maxMs] once per layout
    // so the 60fps imperative ticker skips off-screen pages in O(1) time.
    const pageTimeBounds = useMemo(() => {
      if (!measureTimeSpans || measureBoxes.length === 0) return null;
      let minMs = Number.POSITIVE_INFINITY;
      let maxMs = Number.NEGATIVE_INFINITY;
      for (const mBox of measureBoxes) {
        const anchors = anchorsByMeasure.get(mBox.measureNumber);
        const span = measureTimeSpans.get(mBox.measureNumber);
        const s =
          anchors && anchors.length > 0
            ? Math.min(anchors[0].timeMs, span?.startMs ?? anchors[0].timeMs)
            : (span?.startMs ?? Number.POSITIVE_INFINITY);
        const e =
          anchors && anchors.length > 0
            ? Math.max(anchors[anchors.length - 1].timeMs, span?.endMs ?? 0)
            : (span?.endMs ?? Number.NEGATIVE_INFINITY);
        if (s < minMs) minMs = s;
        if (e > maxMs) maxMs = e;
      }
      if (!Number.isFinite(minMs) || !Number.isFinite(maxMs)) return null;
      return { minMs, maxMs };
    }, [measureBoxes, measureTimeSpans, anchorsByMeasure]);

    // Static playhead coordinates when paused / seeking (not re-computed during playback)
    const staticPlayheadCoords = useMemo(() => {
      if (!showPlayhead || (!playheadPos && currentTimeMs === undefined)) return null;
      if (currentTimeMs !== undefined && measureTimeSpans) {
        const mBox = findActiveMeasureForTimeMs(
          currentTimeMs,
          measureBoxes,
          measureTimeSpans,
          anchorsByMeasure,
          playheadPos?.measureNumber,
        );
        if (!mBox) return null;
        const anchors = anchorsByMeasure.get(mBox.measureNumber) ?? [];
        const x = interpolateMeasurePlayheadX(
          currentTimeMs,
          mBox,
          anchors,
          playheadPos?.beat,
        );
        return {
          x,
          y1: mBox.y - 8,
          y2: mBox.y + mBox.h + 8,
        };
      }
      if (!playheadPos) return null;
      const mBox = measureBoxes.find((m) => m.measureNumber === playheadPos.measureNumber);
      if (!mBox) return null;
      const x = interpolateMeasurePlayheadX(0, mBox, [], playheadPos.beat);
      return {
        x,
        y1: mBox.y - 8,
        y2: mBox.y + mBox.h + 8,
      };
    }, [showPlayhead, playheadPos, currentTimeMs, measureBoxes, measureTimeSpans, anchorsByMeasure]);

    // Latest layout data ref for zero-React-render 60fps imperative updates
    const liveDataRef = useRef({
      showPlayhead,
      followPlayhead,
      pageNumber,
      overlayHeight,
      measureBoxes,
      measureTimeSpans,
      anchorsByMeasure,
      pageTimeBounds,
      hitBoxMap,
    });
    liveDataRef.current = {
      showPlayhead,
      followPlayhead,
      pageNumber,
      overlayHeight,
      measureBoxes,
      measureTimeSpans,
      anchorsByMeasure,
      pageTimeBounds,
      hitBoxMap,
    };

    const wasVisibleRef = useRef(false);
    const lastGlowKeyRef = useRef('');
    const lastScrolledKeyRef = useRef('');
    const lastScrollAtRef = useRef(0);

    // Sync GPU-composited HTML playhead & clear active glows whenever paused or seeking
    useEffect(() => {
      if (isPlaying) return;
      lastScrolledKeyRef.current = '';
      if (lastGlowKeyRef.current !== '') {
        lastGlowKeyRef.current = '';
        for (let i = 0; i < MAX_ACTIVE_GLOWS; i++) {
          const glow = activeGlowDivRefs.current[i];
          if (glow) glow.style.opacity = '0';
        }
      }
      const el = playheadDivRef.current;
      if (staticPlayheadCoords && el) {
        wasVisibleRef.current = true;
        const cssW = pageCssSizeRef.current.width || scaledWidthPx;
        const cssH = pageCssSizeRef.current.height || (cssW * overlayHeight) / OVERLAY_WIDTH;
        const xPx = (staticPlayheadCoords.x / OVERLAY_WIDTH) * cssW;
        const y1Px = (staticPlayheadCoords.y1 / overlayHeight) * cssH;
        const hPx = Math.max(8, ((staticPlayheadCoords.y2 - staticPlayheadCoords.y1) / overlayHeight) * cssH);
        el.style.transform = `translate3d(${(xPx - 1.25).toFixed(1)}px, ${y1Px.toFixed(1)}px, 0)`;
        el.style.height = `${hPx.toFixed(1)}px`;
        el.style.opacity = '0.68';
      } else if (el) {
        wasVisibleRef.current = false;
        el.style.opacity = '0';
      }
    }, [isPlaying, staticPlayheadCoords, scaledWidthPx, overlayHeight]);

    // Register O(1) imperative 60fps updater with InteractiveScoreView's single shared rAF loop
    useEffect(() => {
      const updater: PagePlayheadUpdater = (tMs, activeIds, activeKey) => {
        const data = liveDataRef.current;
        const bounds = data.pageTimeBounds;
        const el = playheadDivRef.current;

        // O(1) fast-path skip for off-screen pages
        if (
          !data.showPlayhead ||
          !bounds ||
          !data.measureTimeSpans ||
          tMs < bounds.minMs - 200 ||
          tMs > bounds.maxMs + 200
        ) {
          if (wasVisibleRef.current) {
            wasVisibleRef.current = false;
            if (el) el.style.opacity = '0';
            if (lastGlowKeyRef.current !== '') {
              lastGlowKeyRef.current = '';
              for (let i = 0; i < MAX_ACTIVE_GLOWS; i++) {
                const glow = activeGlowDivRefs.current[i];
                if (glow) glow.style.opacity = '0';
              }
            }
          }
          return;
        }

        const mBox = findActiveMeasureForTimeMs(
          tMs,
          data.measureBoxes,
          data.measureTimeSpans,
          data.anchorsByMeasure,
        );
        if (!mBox) {
          if (wasVisibleRef.current) {
            wasVisibleRef.current = false;
            if (el) el.style.opacity = '0';
            if (lastGlowKeyRef.current !== '') {
              lastGlowKeyRef.current = '';
              for (let i = 0; i < MAX_ACTIVE_GLOWS; i++) {
                const glow = activeGlowDivRefs.current[i];
                if (glow) glow.style.opacity = '0';
              }
            }
          }
          return;
        }

        const anchors = data.anchorsByMeasure.get(mBox.measureNumber) ?? [];
        const x = interpolateMeasurePlayheadX(tMs, mBox, anchors);
        const y1 = mBox.y - 8;
        const y2 = mBox.y + mBox.h + 8;

        const cssW = pageCssSizeRef.current.width || 760;
        const cssH =
          pageCssSizeRef.current.height || (cssW * data.overlayHeight) / OVERLAY_WIDTH;

        wasVisibleRef.current = true;
        if (el) {
          const xPx = (x / OVERLAY_WIDTH) * cssW;
          const y1Px = (y1 / data.overlayHeight) * cssH;
          const hPx = Math.max(8, ((y2 - y1) / data.overlayHeight) * cssH);
          el.style.transform = `translate3d(${(xPx - 1.25).toFixed(1)}px, ${y1Px.toFixed(1)}px, 0)`;
          el.style.height = `${hPx.toFixed(1)}px`;
          el.style.opacity = '0.96';
        }

        // Update pre-allocated GPU-composited HTML glow divs ONLY when sounding notes change
        // (ZERO <svg> DOM attribute mutations during playback!)
        if (activeKey !== lastGlowKeyRef.current) {
          lastGlowKeyRef.current = activeKey;
          const pad = 5.5;
          const scaleX = cssW / OVERLAY_WIDTH;
          const scaleY = cssH / data.overlayHeight;
          let slot = 0;
          for (let i = 0; i < activeIds.length && slot < MAX_ACTIVE_GLOWS; i++) {
            const hb = data.hitBoxMap.get(activeIds[i]);
            if (!hb) continue;
            const glow = activeGlowDivRefs.current[slot];
            if (glow) {
              const accent = hb.staff === 1 ? '#3DB8A8' : '#E5A93C';
              const fill =
                hb.staff === 1 ? 'rgba(61, 184, 168, 0.34)' : 'rgba(229, 169, 60, 0.34)';
              const gx = (hb.headX - pad) * scaleX;
              const gy = (hb.headY - pad) * scaleY;
              const gw = Math.max(10, (hb.headW + pad * 2) * scaleX);
              const gh = Math.max(10, (hb.headH + pad * 2) * scaleY);
              glow.style.transform = `translate3d(${gx.toFixed(1)}px, ${gy.toFixed(1)}px, 0)`;
              glow.style.width = `${gw.toFixed(1)}px`;
              glow.style.height = `${gh.toFixed(1)}px`;
              glow.style.backgroundColor = fill;
              glow.style.borderColor = accent;
              glow.style.opacity = '1';
              glow.setAttribute('data-note-id', hb.noteId);
            }
            slot++;
          }
          for (let i = slot; i < MAX_ACTIVE_GLOWS; i++) {
            const glow = activeGlowDivRefs.current[i];
            if (glow) glow.style.opacity = '0';
          }
        }

        // Throttled follow-playhead auto-scroll: only triggers when entering a new system line
        if (data.followPlayhead) {
          const systemBand = Math.round(mBox.y / 60);
          const scrollKey = `${data.pageNumber}:${systemBand}`;
          if (scrollKey !== lastScrolledKeyRef.current) {
            const now = performance.now();
            if (now - lastScrollAtRef.current >= 400) {
              lastScrolledKeyRef.current = scrollKey;
              lastScrollAtRef.current = now;
              const host = svgHostRef.current;
              const measEl = host?.querySelector<Element>(
                `g.measure[id="${CSS.escape(mBox.measureId)}"]`,
              );
              const targetEl = measEl ?? pageBoxRef.current;
              if (targetEl && typeof targetEl.scrollIntoView === 'function') {
                const rect = targetEl.getBoundingClientRect();
                const viewportH = window.innerHeight || 900;
                const comfortablyVisible = rect.top >= 120 && rect.bottom <= viewportH - 140;
                if (!comfortablyVisible) {
                  targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
                }
              }
            }
          }
        }
      };

      registerPageUpdater(pageIndex, updater);
      return () => registerPageUpdater(pageIndex, null);
    }, [pageIndex, registerPageUpdater]);

    const dragLabel = dragState
      ? formatSpelledPitch(
          midiToSpelledPitch(
            dragState.currentMidi,
            (score.measures[0]?.keySignature?.fifths ?? -3) <= 0,
          ),
        )
      : '';

    const hoveredMeasureBox = useMemo(
      () =>
        hoveredMeasureId
          ? measureBoxes.find((m) => m.measureId === hoveredMeasureId) ?? null
          : null,
      [hoveredMeasureId, measureBoxes],
    );

    const estimatedPageHeightPx = Math.round((scaledWidthPx * overlayHeight) / OVERLAY_WIDTH);

    return (
      <div
        className="rubato-score-page-wrapper flex flex-col items-center shrink-0"
        data-testid={`score-page-${pageNumber}`}
        style={
          layoutExtracted
            ? {
                contentVisibility: 'auto',
                containIntrinsicSize: `${scaledWidthPx}px ${estimatedPageHeightPx + 32}px`,
              }
            : undefined
        }
      >
        <div
          ref={pageBoxRef}
          className="rubato-score-page relative rounded-[3px] transition-colors duration-200"
          data-surface={paperSurface}
          style={{
            width: `${scaledWidthPx}px`,
            backgroundColor: surface.bg,
            border: `1px solid ${surface.border}`,
            contain: 'layout style paint',
            cursor: dragState ? 'ns-resize' : hoveredMeasureBox ? 'pointer' : undefined,
            boxShadow:
              paperSurface === 'midnight'
                ? '0 22px 50px rgba(0,0,0,0.6), 0 4px 14px rgba(0,0,0,0.4)'
                : '0 22px 54px rgba(0,0,0,0.52), 0 3px 12px rgba(0,0,0,0.28)',
          }}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerLeave={handlePointerLeave}
          onClick={handleClick}
          onDoubleClick={handleDoubleClick}
        >
          {/* Optional Inline Click-to-Edit Metadata Bar on Page 1 in Engrave & Print Mode */}
          {pageNumber === 1 && inlineMetadataEditing && onUpdateMetadata && (
            <div
              data-inline-meta="true"
              data-testid="inline-metadata-bar"
              className="no-print absolute top-2.5 right-3 left-3 z-20 flex flex-wrap items-center justify-between gap-2 rounded-md border border-[#E5A93C]/35 bg-[#171A21]/92 px-3 py-1.5 text-[11px] text-[#E8EAF0] shadow-lg backdrop-blur-sm"
            >
              <span className="text-[10px] font-semibold uppercase tracking-wider text-[#E5A93C]">
                Inline Header Edit
              </span>
              {editingField ? (
                <div className="flex flex-1 items-center gap-1.5">
                  <input
                    autoFocus
                    data-testid="inline-metadata-input"
                    value={draftValue}
                    onChange={(e) => setDraftValue(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') commitInlineEdit();
                      if (e.key === 'Escape') setEditingField(null);
                    }}
                    className="flex-1 rounded border border-[#E5A93C] bg-[#101217] px-2 py-0.5 text-xs text-[#FCFBF7] focus:outline-none"
                  />
                  <button
                    type="button"
                    data-testid="inline-metadata-save"
                    onClick={commitInlineEdit}
                    className="rounded bg-[#E5A93C] px-2 py-0.5 text-[11px] font-semibold text-[#101217] cursor-pointer"
                  >
                    Save
                  </button>
                </div>
              ) : (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    data-testid="inline-edit-title-btn"
                    onClick={() => startInlineEdit('title')}
                    className="rounded border border-[#2A2F3D] bg-[#212530] px-2 py-0.5 hover:border-[#E5A93C]/60 cursor-pointer"
                  >
                    Title: {score.metadata.title}
                  </button>
                  <button
                    type="button"
                    data-testid="inline-edit-composer-btn"
                    onClick={() => startInlineEdit('composer')}
                    className="rounded border border-[#2A2F3D] bg-[#212530] px-2 py-0.5 hover:border-[#E5A93C]/60 cursor-pointer"
                  >
                    Composer: {score.metadata.composer || '—'}
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Layer A: Engraved Verovio 6.x Semantic SVG (GPU-isolated static bitmap layer) */}
          <div
            ref={svgHostRef}
            style={{ contain: 'layout style paint', transform: 'translateZ(0)' }}
            dangerouslySetInnerHTML={memoizedSvgHtml}
          />

          {/* Layer B1: Standalone GPU-Composited 60fps Playhead (zero SVG re-rasterization!) */}
          <div
            ref={playheadDivRef}
            className="playback-playhead pointer-events-none absolute top-0 left-0 z-10"
            data-testid="score-playhead"
            style={{
              width: '2.5px',
              height: '0px',
              backgroundColor: '#E5A93C',
              willChange: 'transform',
              transform: 'translate3d(-9999px, 0, 0)',
              opacity: 0,
            }}
          >
            <div
              style={{
                position: 'absolute',
                top: '-5px',
                left: '-3.75px',
                width: 0,
                height: 0,
                borderLeft: '5px solid transparent',
                borderRight: '5px solid transparent',
                borderTop: '7px solid #E5A93C',
              }}
            />
          </div>

          {/* Layer B1b: Pre-allocated GPU-Composited Active-Note Glow Pool (zero SVG mutations!) */}
          <div className="active-playing-notes-pool pointer-events-none absolute inset-0 z-10 overflow-hidden">
            {GLOW_POOL_INDICES.map((slot) => (
              <div
                key={`glow-slot-${slot}`}
                ref={(node) => {
                  activeGlowDivRefs.current[slot] = node;
                }}
                className="active-playing-note pointer-events-none absolute top-0 left-0 rounded-[6px] border-2"
                data-testid="active-playing-note"
                style={{
                  willChange: 'transform, opacity',
                  transform: 'translate3d(-9999px, 0, 0)',
                  opacity: 0,
                }}
              />
            ))}
          </div>

          {/* Layer B2: Static Interactive Studio Overlay (<g class="studio-overlay">) */}
          <svg
            className="pointer-events-none absolute inset-0 h-full w-full"
            style={{ transform: 'translateZ(0)' }}
            viewBox={`0 0 ${OVERLAY_WIDTH} ${overlayHeight}`}
            preserveAspectRatio="none"
          >
            <g className="studio-overlay">
              {/* Subtle Click-to-Seek Measure Hover Tint */}
              {hoveredMeasureBox && !dragState && showPlayhead && (
                <rect
                  className="measure-hover-tint"
                  data-hovered-measure={hoveredMeasureBox.measureNumber}
                  x={hoveredMeasureBox.x}
                  y={hoveredMeasureBox.y - 4}
                  width={hoveredMeasureBox.w}
                  height={hoveredMeasureBox.h + 8}
                  rx={4}
                  fill={
                    paperSurface === 'midnight'
                      ? 'rgba(229, 169, 60, 0.10)'
                      : 'rgba(229, 169, 60, 0.08)'
                  }
                  stroke="rgba(229, 169, 60, 0.28)"
                  strokeWidth={1}
                />
              )}

              {/* Pinned Measure Indicators (subtle top-left brass dot on locked bars) */}
              {measureBoxes
                .filter((m) => m.userPinned || m.hasBreak)
                .map((m) => (
                  <g key={`pin-${m.measureId}`}>
                    {m.userPinned && (
                      <circle
                        cx={m.x + 6}
                        cy={m.y - 7}
                        r={3.2}
                        fill="#E5A93C"
                        opacity={0.9}
                      />
                    )}
                    {m.hasBreak && (
                      <rect
                        x={m.x - 1}
                        y={m.y - 10}
                        width={14}
                        height={5}
                        rx={2}
                        fill="#3DB8A8"
                        opacity={0.85}
                      />
                    )}
                  </g>
                ))}

              {/* Confidence Audit Halos (amber ring on borderline detections) */}
              {showConfidenceOverlay &&
                hitBoxes
                  .filter((hb) => hb.lowConfidence)
                  .map((hb) => {
                    const pad = 4.5;
                    return (
                      <rect
                        key={`conf-${hb.noteId}`}
                        x={hb.headX - pad}
                        y={hb.headY - pad}
                        width={hb.headW + pad * 2}
                        height={hb.headH + pad * 2}
                        rx={6}
                        fill="rgba(240, 168, 75, 0.24)"
                        stroke="#F0A84B"
                        strokeWidth={1.6}
                      />
                    );
                  })}

              {/* Tied / Shared Performance Partner Highlight */}
              {[...linkedPartnerNoteIds]
                .filter((id) => id !== selectedNoteId)
                .map((partnerId) => {
                  const pb = hitBoxMap.get(partnerId);
                  if (!pb) return null;
                  const pad = 5;
                  return (
                    <rect
                      key={`partner-${partnerId}`}
                      x={pb.headX - pad}
                      y={pb.headY - pad}
                      width={pb.headW + pad * 2}
                      height={pb.headH + pad * 2}
                      rx={6}
                      fill="rgba(61, 184, 168, 0.22)"
                      stroke="#3DB8A8"
                      strokeWidth={1.8}
                      strokeDasharray="3.5 2"
                    />
                  );
                })}

              {/* 60fps Hover Halo */}
              {hoveredBox && !dragState && (
                <g className="hover-halo">
                  <rect
                    x={hoveredBox.headX - 5}
                    y={hoveredBox.headY - 5}
                    width={hoveredBox.headW + 10}
                    height={hoveredBox.headH + 10}
                    rx={6.5}
                    fill="rgba(229, 169, 60, 0.22)"
                    stroke="#E5A93C"
                    strokeWidth={1.7}
                  />
                </g>
              )}

              {/* Active Canonical Note Selection Ring */}
              {selectedBox && (
                <g className="selection-halo" data-selected-note={selectedBox.noteId}>
                  <rect
                    x={selectedBox.headX - 6}
                    y={selectedBox.headY - 6}
                    width={selectedBox.headW + 12}
                    height={selectedBox.headH + 12}
                    rx={7.5}
                    fill="rgba(229, 169, 60, 0.28)"
                    stroke="#E5A93C"
                    strokeWidth={2.2}
                  />
                  <circle
                    cx={selectedBox.headCx}
                    cy={selectedBox.headY - 10}
                    r={3.2}
                    fill={selectedBox.staff === 1 ? '#3DB8A8' : '#8B7CF6'}
                    stroke={surface.bg}
                    strokeWidth={1.1}
                  />
                </g>
              )}

              {/* 60fps Optimistic Pitch-Drag Ghost Notehead + Pitch Badge */}
              {dragState && dragState.hasMoved && (
                <g className="pitch-drag-ghost" data-testid="pitch-drag-ghost">
                  <ellipse
                    cx={dragState.headCx}
                    cy={dragState.headCy + dragState.deltaOverlayY}
                    rx={Math.max(6, dragState.headW * 0.6)}
                    ry={Math.max(4.5, dragState.headH * 0.55)}
                    fill="rgba(229, 169, 60, 0.55)"
                    stroke="#E5A93C"
                    strokeWidth={2}
                  />
                  <rect
                    x={dragState.headCx + 14}
                    y={dragState.headCy + dragState.deltaOverlayY - 11}
                    width={36}
                    height={19}
                    rx={4}
                    fill="#171A21"
                    stroke="#E5A93C"
                    strokeWidth={1.2}
                  />
                  <text
                    x={dragState.headCx + 32}
                    y={dragState.headCy + dragState.deltaOverlayY + 2}
                    textAnchor="middle"
                    fill="#FCFBF7"
                    fontSize={10.5}
                    fontWeight="bold"
                    fontFamily="monospace"
                  >
                    {dragLabel}
                  </text>
                </g>
              )}

              {/* Transparent Hit Targets over Engraved Noteheads */}
              {hitBoxes.map((hb) => (
                <rect
                  key={`hit-${hb.noteId}`}
                  data-note-id={hb.noteId}
                  x={hb.headX - 2}
                  y={hb.headY - 2}
                  width={hb.headW + 4}
                  height={hb.headH + 4}
                  fill="transparent"
                  style={{ pointerEvents: 'auto', cursor: dragState ? 'ns-resize' : 'pointer' }}
                />
              ))}
            </g>
          </svg>
        </div>

        {/* Subtle Folio Caption Below Page (UI-only, excluded from print) */}
        <div className="no-print mt-2.5 flex items-center gap-3 text-[11px] text-[#7D8599] font-mono-tabular">
          <span>
            Page {pageNumber} / {totalPages}
          </span>
          <span className="text-[#2A2F3D]">•</span>
          <span>{hitBoxes.length} engraved notes</span>
        </div>
      </div>
    );
  },
);

SingleScorePage.displayName = 'SingleScorePage';

export const InteractiveScoreView: React.FC<InteractiveScoreViewProps> = React.memo(({
  score,
  pages,
  isRendering,
  paperSurface,
  zoom,
  facingPages,
  showConfidenceOverlay,
  inlineMetadataEditing = false,
  selectedNoteId,
  hoveredNoteId,
  playheadPos,
  currentTimeMs,
  showPlayhead = true,
  getPlayheadMs,
  getActiveScoreNoteIds,
  timeMap,
  isPlaying = false,
  followPlayhead = true,
  scrollToMeasureRequest = null,
  noteLookup,
  perfNoteLookup,
  linkedPartnerNoteIds,
  onSelectNote,
  onHoverNote,
  onSeekMs,
  onPlayFromMs,
  onCommitNotePitch,
  onAuditionPitch,
  onUpdateMetadata,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);

  // Smoothly scroll requested measure into view (e.g. from Transport "Jump to Bar #" input)
  useEffect(() => {
    if (!scrollToMeasureRequest) return;
    const container = containerRef.current;
    if (!container) return;
    const targetMeasure = score.measures.find(
      (m) => m.measureNumber === scrollToMeasureRequest.measureNumber,
    );
    if (!targetMeasure) return;
    const measEl = container.querySelector<Element>(
      `g.measure[id="${CSS.escape(targetMeasure.measureId)}"]`,
    );
    if (measEl && typeof measEl.scrollIntoView === 'function') {
      measEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [scrollToMeasureRequest, score.measures]);

  // Compute measure time spans ONCE across the whole score instead of once per page
  const measureTimeSpans = useMemo(
    () => (timeMap ? buildMeasureTimeSpans(score, timeMap) : null),
    [score, timeMap],
  );

  // Single shared 60fps rAF ticker driving all pages imperatively with ZERO React re-renders
  const pageUpdatersRef = useRef<Map<number, PagePlayheadUpdater>>(new Map());
  const registerPageUpdater = useCallback(
    (pageIndex: number, updater: PagePlayheadUpdater | null) => {
      if (updater) {
        pageUpdatersRef.current.set(pageIndex, updater);
      } else {
        pageUpdatersRef.current.delete(pageIndex);
      }
    },
    [],
  );

  useEffect(() => {
    if (!isPlaying || !showPlayhead || !getPlayheadMs) return;
    let rafId = 0;
    const tick = () => {
      const tMs = getPlayheadMs();
      const activeIds = getActiveScoreNoteIds ? getActiveScoreNoteIds(tMs) : EMPTY_ACTIVE_IDS;
      const activeKey = activeIds.length > 0 ? activeIds.join(',') : '';
      for (const updater of pageUpdatersRef.current.values()) {
        updater(tMs, activeIds, activeKey);
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [isPlaying, showPlayhead, getPlayheadMs, getActiveScoreNoteIds]);

  const pageGroups = useMemo(() => {
    if (!facingPages) {
      return pages.map((svg, idx) => [{ svg, idx }]);
    }
    const spreads: Array<Array<{ svg: string; idx: number }>> = [];
    for (let i = 0; i < pages.length; i += 2) {
      const pair = [{ svg: pages[i], idx: i }];
      if (i + 1 < pages.length) {
        pair.push({ svg: pages[i + 1], idx: i + 1 });
      }
      spreads.push(pair);
    }
    return spreads;
  }, [pages, facingPages]);

  if (pages.length === 0) {
    return (
      <div className="flex h-full min-h-[420px] flex-col items-center justify-center gap-3 text-[#8E96AA]">
        <div className="h-7 w-7 animate-spin rounded-full border-2 border-[#2A2F3D] border-t-[#E5A93C]" />
        <p className="text-xs tracking-wide uppercase font-mono-tabular">
          {isRendering ? 'Engraving grand staff with Verovio 6.x WASM…' : 'Preparing score…'}
        </p>
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className="rubato-print-unclip relative flex flex-col items-center gap-8 px-6 py-6"
      data-testid="interactive-score-canvas"
    >
      {pageGroups.map((group, gIdx) => (
        <div
          key={`group-${gIdx}`}
          className={
            facingPages
              ? 'rubato-score-page-group rubato-print-unclip flex flex-wrap items-start justify-center gap-5'
              : 'rubato-score-page-group rubato-print-unclip flex flex-col items-center'
          }
        >
          {group.map(({ svg, idx }) => (
            <SingleScorePage
              key={`page-${idx + 1}`}
              pageIndex={idx}
              pageNumber={idx + 1}
              totalPages={pages.length}
              score={score}
              svgMarkup={svg}
              paperSurface={paperSurface}
              zoom={facingPages ? Math.min(zoom, 0.78) : zoom}
              showConfidenceOverlay={showConfidenceOverlay}
              inlineMetadataEditing={inlineMetadataEditing}
              selectedNoteId={selectedNoteId}
              hoveredNoteId={hoveredNoteId}
              playheadPos={playheadPos}
              currentTimeMs={currentTimeMs}
              showPlayhead={showPlayhead}
              measureTimeSpans={measureTimeSpans}
              timeMap={timeMap}
              isPlaying={isPlaying}
              followPlayhead={followPlayhead}
              registerPageUpdater={registerPageUpdater}
              noteLookup={noteLookup}
              perfNoteLookup={perfNoteLookup}
              linkedPartnerNoteIds={linkedPartnerNoteIds}
              onSelectNote={onSelectNote}
              onHoverNote={onHoverNote}
              onSeekMs={onSeekMs}
              onPlayFromMs={onPlayFromMs}
              onCommitNotePitch={onCommitNotePitch}
              onAuditionPitch={onAuditionPitch}
              onUpdateMetadata={onUpdateMetadata}
            />
          ))}
        </div>
      ))}
    </div>
  );
});

InteractiveScoreView.displayName = 'InteractiveScoreView';
