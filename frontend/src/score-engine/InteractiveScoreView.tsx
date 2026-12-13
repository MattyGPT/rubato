import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PerformanceNote, ScoreDocument, ScoreNote } from '@rubato/schema';
import { PAPER_SURFACES, type PaperSurfaceTheme } from './presets';

export interface NoteHitBox {
  noteId: string;
  /** Full note group bounding box in normalized 1000-unit overlay space */
  hitX: number;
  hitY: number;
  hitW: number;
  hitH: number;
  /** Tight notehead bounding box in normalized 1000-unit overlay space */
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

export interface InteractiveScoreViewProps {
  score: ScoreDocument;
  pages: string[];
  isRendering: boolean;
  paperSurface: PaperSurfaceTheme;
  zoom: number;
  facingPages: boolean;
  showConfidenceOverlay: boolean;
  selectedNoteId: string | null;
  hoveredNoteId: string | null;
  noteLookup: Map<string, ScoreNote>;
  perfNoteLookup: Map<string, PerformanceNote>;
  linkedPartnerNoteIds: Set<string>;
  onSelectNote: (noteId: string | null) => void;
  onHoverNote: (noteId: string | null) => void;
}

interface SingleScorePageProps {
  pageIndex: number;
  pageNumber: number;
  totalPages: number;
  svgMarkup: string;
  paperSurface: PaperSurfaceTheme;
  zoom: number;
  showConfidenceOverlay: boolean;
  selectedNoteId: string | null;
  hoveredNoteId: string | null;
  noteLookup: Map<string, ScoreNote>;
  perfNoteLookup: Map<string, PerformanceNote>;
  linkedPartnerNoteIds: Set<string>;
  onSelectNote: (noteId: string | null) => void;
  onHoverNote: (noteId: string | null) => void;
}

const OVERLAY_WIDTH = 1000;

const SingleScorePage: React.FC<SingleScorePageProps> = React.memo(
  ({
    pageNumber,
    totalPages,
    svgMarkup,
    paperSurface,
    zoom,
    showConfidenceOverlay,
    selectedNoteId,
    hoveredNoteId,
    noteLookup,
    perfNoteLookup,
    linkedPartnerNoteIds,
    onSelectNote,
    onHoverNote,
  }) => {
    const svgHostRef = useRef<HTMLDivElement | null>(null);
    const [overlayHeight, setOverlayHeight] = useState<number>(1294);
    const [hitBoxes, setHitBoxes] = useState<NoteHitBox[]>([]);

    // Keep SVG DOM isolated from overlay re-renders so hover/selection runs at 60fps
    // without touching Verovio's engraved SVG nodes.
    const memoizedSvgHtml = useMemo(() => ({ __html: svgMarkup }), [svgMarkup]);

    // Extract pixel-accurate notehead & hit-target boxes mapped into normalized overlay space.
    // Using getBoundingClientRect() relative to the outer SVG automatically accounts for
    // Verovio's nested definition-scale SVG and page-margin translate transforms!
    useEffect(() => {
      const host = svgHostRef.current;
      if (!host) return;

      const rafId = requestAnimationFrame(() => {
        const outerSvg = host.querySelector('svg');
        if (!outerSvg) return;

        const svgRect = outerSvg.getBoundingClientRect();
        if (svgRect.width <= 0 || svgRect.height <= 0) return;

        const aspectHeight = (svgRect.height / svgRect.width) * OVERLAY_WIDTH;
        setOverlayHeight(aspectHeight);

        const scaleX = OVERLAY_WIDTH / svgRect.width;
        const scaleY = aspectHeight / svgRect.height;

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
          let lowConfidence = false;
          if (scoreNote && scoreNote.sourcePerfNoteIds.length > 0) {
            const perf = perfNoteLookup.get(scoreNote.sourcePerfNoteIds[0]);
            if (perf && perf.onsetConfidence < 0.78) {
              lowConfidence = true;
            }
          }

          extracted.push({
            noteId,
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
      });

      return () => cancelAnimationFrame(rafId);
    }, [svgMarkup, zoom, noteLookup, perfNoteLookup]);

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

    const handlePointerMove = useCallback(
      (e: React.PointerEvent<HTMLDivElement>) => {
        const id = resolveNoteIdFromTarget(e.target);
        if (id !== hoveredNoteId) {
          onHoverNote(id);
        }
      },
      [hoveredNoteId, onHoverNote],
    );

    const handlePointerLeave = useCallback(() => {
      onHoverNote(null);
    }, [onHoverNote]);

    const handleClick = useCallback(
      (e: React.MouseEvent<HTMLDivElement>) => {
        const id = resolveNoteIdFromTarget(e.target);
        if (id) {
          onSelectNote(id);
        } else {
          // Clicking empty paper margin deselects
          onSelectNote(null);
        }
      },
      [onSelectNote],
    );

    const surface = PAPER_SURFACES[paperSurface];
    const basePageWidthPx = 760;
    const scaledWidthPx = Math.round(basePageWidthPx * zoom);

    const selectedBox = selectedNoteId ? hitBoxMap.get(selectedNoteId) : undefined;
    const hoveredBox =
      hoveredNoteId && hoveredNoteId !== selectedNoteId ? hitBoxMap.get(hoveredNoteId) : undefined;

    return (
      <div
        className="flex flex-col items-center shrink-0"
        data-testid={`score-page-${pageNumber}`}
      >
        <div
          className="rubato-score-page relative rounded-[3px] transition-colors duration-200"
          data-surface={paperSurface}
          style={{
            width: `${scaledWidthPx}px`,
            backgroundColor: surface.bg,
            border: `1px solid ${surface.border}`,
            boxShadow:
              paperSurface === 'midnight'
                ? '0 22px 50px rgba(0,0,0,0.6), 0 4px 14px rgba(0,0,0,0.4)'
                : '0 22px 54px rgba(0,0,0,0.52), 0 3px 12px rgba(0,0,0,0.28)',
          }}
          onPointerMove={handlePointerMove}
          onPointerLeave={handlePointerLeave}
          onClick={handleClick}
        >
          {/* Layer A: Engraved Verovio 6.x Semantic SVG */}
          <div ref={svgHostRef} dangerouslySetInnerHTML={memoizedSvgHtml} />

          {/* Layer B: 60fps Interactive Studio Overlay (<g class="studio-overlay">) */}
          <svg
            className="pointer-events-none absolute inset-0 h-full w-full"
            viewBox={`0 0 ${OVERLAY_WIDTH} ${overlayHeight}`}
            preserveAspectRatio="none"
          >
            <g className="studio-overlay">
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
              {hoveredBox && (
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

              {/* Transparent Generous Hit Targets over Engraved Noteheads for 100% Reliable Click/Hover */}
              {hitBoxes.map((hb) => (
                <rect
                  key={`hit-${hb.noteId}`}
                  data-note-id={hb.noteId}
                  x={hb.headX - 4}
                  y={hb.headY - 4}
                  width={hb.headW + 8}
                  height={hb.headH + 8}
                  fill="transparent"
                  style={{ pointerEvents: 'auto', cursor: 'pointer' }}
                />
              ))}
            </g>
          </svg>
        </div>

        {/* Subtle Folio Caption Below Page */}
        <div className="mt-2.5 flex items-center gap-3 text-[11px] text-[#7D8599] font-mono-tabular">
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

export const InteractiveScoreView: React.FC<InteractiveScoreViewProps> = ({
  pages,
  isRendering,
  paperSurface,
  zoom,
  facingPages,
  showConfidenceOverlay,
  selectedNoteId,
  hoveredNoteId,
  noteLookup,
  perfNoteLookup,
  linkedPartnerNoteIds,
  onSelectNote,
  onHoverNote,
}) => {
  // Group pages into single-page or 2-up facing spreads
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
      className="relative flex flex-col items-center gap-8 px-6 py-8"
      data-testid="interactive-score-canvas"
    >
      {pageGroups.map((group, gIdx) => (
        <div
          key={`group-${gIdx}`}
          className={
            facingPages
              ? 'flex flex-wrap items-start justify-center gap-5'
              : 'flex flex-col items-center'
          }
        >
          {group.map(({ svg, idx }) => (
            <SingleScorePage
              key={`page-${idx + 1}`}
              pageIndex={idx}
              pageNumber={idx + 1}
              totalPages={pages.length}
              svgMarkup={svg}
              paperSurface={paperSurface}
              zoom={facingPages ? Math.min(zoom, 0.78) : zoom}
              showConfidenceOverlay={showConfidenceOverlay}
              selectedNoteId={selectedNoteId}
              hoveredNoteId={hoveredNoteId}
              noteLookup={noteLookup}
              perfNoteLookup={perfNoteLookup}
              linkedPartnerNoteIds={linkedPartnerNoteIds}
              onSelectNote={onSelectNote}
              onHoverNote={onHoverNote}
            />
          ))}
        </div>
      ))}
    </div>
  );
};
