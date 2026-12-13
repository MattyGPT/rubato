import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { CheckCircle2, X } from 'lucide-react';
import { InteractiveScoreView } from '@/score-engine/InteractiveScoreView';
import { useVerovio } from '@/score-engine/useVerovio';
import { exportSvgsToVectorPdf, triggerPdfDownload } from '@/score-engine/vectorPdfExport';
import { buildLinkageIndex, inspectNote } from '@/store/linkageIndex';
import { useStudioStore } from '@/store/useStudioStore';
import { CanvasToolbar } from './CanvasToolbar';
import { LibraryView } from './LibraryView';
import { RightInspector } from './RightInspector';
import { StudioRecordView } from './StudioRecordView';
import { TopStudioBar } from './TopStudioBar';

interface ExportToast {
  message: string;
  detail: string;
  kind: 'success' | 'error';
}

export const RubatoStudioApp: React.FC = () => {
  const mode = useStudioStore((s) => s.mode);
  const activeProject = useStudioStore((s) => s.activeProject);
  const selectedNoteId = useStudioStore((s) => s.selectedNoteId);
  const hoveredNoteId = useStudioStore((s) => s.hoveredNoteId);
  const paperSurface = useStudioStore((s) => s.paperSurface);
  const zoom = useStudioStore((s) => s.zoom);
  const showConfidenceOverlay = useStudioStore((s) => s.showConfidenceOverlay);

  const setSelectedNoteId = useStudioStore((s) => s.setSelectedNoteId);
  const setHoveredNoteId = useStudioStore((s) => s.setHoveredNoteId);
  const selectNextUncertainNote = useStudioStore((s) => s.selectNextUncertainNote);
  const fetchProjectsFromBackend = useStudioStore((s) => s.fetchProjectsFromBackend);

  const [isExportingPdf, setIsExportingPdf] = useState(false);
  const [toast, setToast] = useState<ExportToast | null>(null);

  // Non-blocking sync with local FastAPI backend if running
  useEffect(() => {
    void fetchProjectsFromBackend();
  }, [fetchProjectsFromBackend]);

  // Keyboard shortcuts (Tab = Confidence Audit, Escape = Deselect)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }

      if (e.key === 'Tab' && (mode === 'score' || mode === 'engrave')) {
        e.preventDefault();
        selectNextUncertainNote(e.shiftKey ? -1 : 1);
      } else if (e.key === 'Escape') {
        setSelectedNoteId(null);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mode, selectNextUncertainNote, setSelectedNoteId]);

  const linkageIndex = useMemo(() => buildLinkageIndex(activeProject), [activeProject]);

  const selectedDetail = useMemo(
    () => inspectNote(linkageIndex, selectedNoteId),
    [linkageIndex, selectedNoteId],
  );

  const linkedPartnerNoteIds = useMemo(
    () => new Set(selectedDetail?.tiedPartnerNoteIds ?? []),
    [selectedDetail],
  );

  // Live Verovio 6.x WASM Web Worker engraving
  const verovio = useVerovio(activeProject.score);

  const handleExportPdf = useCallback(async () => {
    if (verovio.pages.length === 0 || isExportingPdf) return;
    setIsExportingPdf(true);
    setToast(null);
    try {
      const result = await exportSvgsToVectorPdf({
        svgPages: verovio.pages,
        pageSetup: activeProject.score.pageSetup,
        metadata: activeProject.score.metadata,
      });

      const slug = (activeProject.score.metadata.title || 'rubato-score')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '');
      triggerPdfDownload(result.bytes, `${slug}.pdf`);

      const kb = Math.round(result.bytes.byteLength / 1024);
      setToast({
        kind: 'success',
        message: `Vector PDF exported (${result.pageCount} pages, ${kb} KB)`,
        detail: `${result.widthMm} × ${result.heightMm} mm · ${activeProject.score.pageSetup.musicFont} SMuFL · ${result.exportTimeMs} ms`,
      });
    } catch (err) {
      setToast({
        kind: 'error',
        message: 'Vector PDF export failed',
        detail: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setIsExportingPdf(false);
    }
  }, [
    verovio.pages,
    isExportingPdf,
    activeProject.score.pageSetup,
    activeProject.score.metadata,
  ]);

  const handlePrintPreview = useCallback(() => {
    window.print();
  }, []);

  const showScoreWorkspace = mode === 'score' || mode === 'engrave';

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-[#101217] text-[#E8EAF0]">
      <TopStudioBar
        isExportingPdf={isExportingPdf}
        canExportPdf={verovio.pages.length > 0}
        onExportPdf={handleExportPdf}
      />

      {mode === 'library' && (
        <main className="flex-1 overflow-y-auto">
          <LibraryView />
        </main>
      )}

      {mode === 'studio' && (
        <main className="flex-1 overflow-y-auto">
          <StudioRecordView />
        </main>
      )}

      {showScoreWorkspace && (
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {/* Primary Engraving Canvas Column */}
          <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
            <CanvasToolbar
              pageCount={verovio.pageCount}
              renderTimeMs={verovio.renderTimeMs}
              compileMs={verovio.compileMs}
              verovioVersion={verovio.verovioVersion}
              isRendering={verovio.isRendering}
              uncertainCount={linkageIndex.uncertainNoteIds.length}
            />

            {verovio.error && (
              <div className="mx-6 mt-4 rounded-md border border-[#E05263]/40 bg-[#E05263]/10 px-4 py-2.5 text-xs text-[#F4A1AC]">
                Engraving error: {verovio.error}
              </div>
            )}

            <main className="flex-1 overflow-auto bg-[#0D0F14]">
              <InteractiveScoreView
                score={activeProject.score}
                pages={verovio.pages}
                isRendering={verovio.isRendering}
                paperSurface={paperSurface}
                zoom={zoom}
                facingPages={activeProject.score.pageSetup.facingPagePreview}
                showConfidenceOverlay={showConfidenceOverlay}
                selectedNoteId={selectedNoteId}
                hoveredNoteId={hoveredNoteId}
                noteLookup={linkageIndex.noteById}
                perfNoteLookup={linkageIndex.perfById}
                linkedPartnerNoteIds={linkedPartnerNoteIds}
                onSelectNote={setSelectedNoteId}
                onHoverNote={setHoveredNoteId}
              />
            </main>
          </div>

          {/* Right Canonical Inspector & Engraving Controls */}
          <RightInspector
            selectedDetail={selectedDetail}
            totalScoreNotes={linkageIndex.totalScoreNotes}
            totalPerfNotes={linkageIndex.totalPerfNotes}
            pageCount={verovio.pageCount}
            renderTimeMs={verovio.renderTimeMs}
            isExportingPdf={isExportingPdf}
            onExportPdf={handleExportPdf}
            onPrintPreview={handlePrintPreview}
          />
        </div>
      )}

      {/* Subtle Studio Toast */}
      {toast && (
        <div
          data-testid="export-toast"
          className={`no-print fixed bottom-4 left-4 z-50 flex items-start gap-2.5 rounded-lg border px-3.5 py-2.5 shadow-xl ${
            toast.kind === 'success'
              ? 'border-[#3DB8A8]/45 bg-[#171A21] text-[#FCFBF7]'
              : 'border-[#E05263]/50 bg-[#1F1519] text-[#F8B4BD]'
          }`}
        >
          <CheckCircle2
            className={`mt-0.5 h-4 w-4 shrink-0 ${
              toast.kind === 'success' ? 'text-[#3DB8A8]' : 'text-[#E05263]'
            }`}
          />
          <div className="text-xs">
            <div className="font-semibold">{toast.message}</div>
            <div className="mt-0.5 font-mono-tabular text-[11px] text-[#8E96AA]">
              {toast.detail}
            </div>
          </div>
          <button
            type="button"
            aria-label="Dismiss notification"
            onClick={() => setToast(null)}
            className="ml-2 text-[#7D8599] hover:text-[#FCFBF7] cursor-pointer"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </div>
  );
};
