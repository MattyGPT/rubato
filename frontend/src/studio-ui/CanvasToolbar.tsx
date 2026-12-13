import React from 'react';
import {
  AlertTriangle,
  Columns2,
  Eye,
  EyeOff,
  File,
  Gauge,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { formatKeySignature, getActiveAudioTake } from '@/store/linkageIndex';
import { useStudioStore } from '@/store/useStudioStore';

export interface CanvasToolbarProps {
  pageCount: number;
  renderTimeMs: number;
  compileMs: number;
  verovioVersion: string;
  isRendering: boolean;
  uncertainCount: number;
}

export const CanvasToolbar: React.FC<CanvasToolbarProps> = ({
  pageCount,
  renderTimeMs,
  compileMs,
  verovioVersion,
  isRendering,
  uncertainCount,
}) => {
  const activeProject = useStudioStore((s) => s.activeProject);
  const zoom = useStudioStore((s) => s.zoom);
  const setZoom = useStudioStore((s) => s.setZoom);
  const showConfidenceOverlay = useStudioStore((s) => s.showConfidenceOverlay);
  const toggleConfidenceOverlay = useStudioStore((s) => s.toggleConfidenceOverlay);
  const selectNextUncertainNote = useStudioStore((s) => s.selectNextUncertainNote);
  const setFacingPages = useStudioStore((s) => s.setFacingPages);

  const score = activeProject.score;
  const firstMeasure = score.measures[0];
  const keyLabel = firstMeasure?.keySignature
    ? formatKeySignature(firstMeasure.keySignature.fifths, firstMeasure.keySignature.mode)
    : 'C Major';
  const meterLabel = firstMeasure?.timeSignature
    ? `${firstMeasure.timeSignature.numerator}/${firstMeasure.timeSignature.denominator}`
    : '4/4';
  const nominalBpm = Math.round(activeProject.musicality?.tempoMap.nominalBpm ?? 68);
  const activeTake = getActiveAudioTake(activeProject.audioMeta);
  const detectedA4 =
    activeTake?.tuningAnalysis.detectedA4Hz ?? activeProject.performance?.a4HzUsed ?? 440;
  const facingPages = score.pageSetup.facingPagePreview;

  return (
    <div
      className="no-print flex h-10 shrink-0 items-center justify-between border-b border-[#2A2F3D] bg-[#14171E] px-4 text-xs"
      data-testid="canvas-toolbar"
    >
      {/* Left: Musical Telemetry Pills */}
      <div className="flex items-center gap-3">
        <div className="flex items-center gap-2 font-mono-tabular text-[11px] text-[#C8CDD9]">
          <span className="rounded bg-[#212530] px-2 py-0.5 text-[#FCFBF7]">{keyLabel}</span>
          <span className="rounded bg-[#212530] px-1.5 py-0.5">{meterLabel}</span>
          <span className="rounded bg-[#212530] px-2 py-0.5">♩ = {nominalBpm} Rubato</span>
          <span className="hidden md:inline text-[#7D8599]">
            {score.measures.length} bars · A4 {detectedA4.toFixed(1)} Hz
          </span>
        </div>

        {/* Confidence Audit Trigger */}
        {uncertainCount > 0 && (
          <button
            type="button"
            data-testid="audit-uncertain-button"
            onClick={() => selectNextUncertainNote(1)}
            className="flex items-center gap-1.5 rounded border border-[#F0A84B]/35 bg-[#F0A84B]/10 px-2 py-0.5 text-[11px] font-medium text-[#F0A84B] hover:bg-[#F0A84B]/20 transition-colors cursor-pointer"
            title="Jump to next uncertain note (Tab)"
          >
            <AlertTriangle className="h-3 w-3" />
            <span className="font-mono-tabular">Audit: {uncertainCount}</span>
          </button>
        )}
      </div>

      {/* Right: Verovio Telemetry + View Mode + Zoom */}
      <div className="flex items-center gap-2.5">
        <div
          className="hidden sm:flex items-center gap-1.5 rounded border border-[#2A2F3D] bg-[#101217] px-2 py-0.5 text-[11px] font-mono-tabular text-[#8E96AA]"
          data-testid="verovio-telemetry"
          title={`MEI compile: ${compileMs}ms · Verovio WASM engrave: ${renderTimeMs}ms`}
        >
          <Gauge className={`h-3 w-3 ${isRendering ? 'text-[#E5A93C] animate-pulse' : 'text-[#3DB8A8]'}`} />
          <span>
            Verovio {verovioVersion ? verovioVersion.split('-')[0] : '6.x'}
          </span>
          <span className="text-[#2A2F3D]">|</span>
          <span className="text-[#E8EAF0]">{pageCount}p</span>
          <span className="text-[#2A2F3D]">|</span>
          <span className={renderTimeMs <= 100 ? 'text-[#3DB8A8]' : 'text-[#F0A84B]'}>
            {renderTimeMs.toFixed(1)} ms
          </span>
        </div>

        {/* Confidence Overlay Toggle */}
        <button
          type="button"
          onClick={toggleConfidenceOverlay}
          title="Toggle low-confidence amber halos"
          className={`flex items-center gap-1 rounded border px-2 py-0.5 text-[11px] transition-colors cursor-pointer ${
            showConfidenceOverlay
              ? 'border-[#F0A84B]/40 bg-[#F0A84B]/12 text-[#F0A84B]'
              : 'border-[#2A2F3D] bg-[#101217] text-[#7D8599] hover:text-[#D5D9E4]'
          }`}
        >
          {showConfidenceOverlay ? <Eye className="h-3 w-3" /> : <EyeOff className="h-3 w-3" />}
          <span className="hidden lg:inline">Halos</span>
        </button>

        {/* Single Page vs Facing Spread */}
        <div className="flex items-center rounded border border-[#2A2F3D] bg-[#101217] p-0.5">
          <button
            type="button"
            data-testid="view-single-page"
            onClick={() => setFacingPages(false)}
            title="Single Page View"
            className={`rounded px-1.5 py-0.5 transition-colors cursor-pointer ${
              !facingPages ? 'bg-[#212530] text-[#E5A93C]' : 'text-[#7D8599] hover:text-[#D5D9E4]'
            }`}
          >
            <File className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            data-testid="view-facing-spread"
            onClick={() => setFacingPages(true)}
            title="2-Page Facing Spread"
            className={`rounded px-1.5 py-0.5 transition-colors cursor-pointer ${
              facingPages ? 'bg-[#212530] text-[#E5A93C]' : 'text-[#7D8599] hover:text-[#D5D9E4]'
            }`}
          >
            <Columns2 className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* Zoom Controls */}
        <div className="flex items-center gap-1 rounded border border-[#2A2F3D] bg-[#101217] px-1.5 py-0.5">
          <button
            type="button"
            aria-label="Zoom Out"
            onClick={() => setZoom(zoom - 0.1)}
            className="text-[#8E96AA] hover:text-[#FCFBF7] cursor-pointer"
          >
            <ZoomOut className="h-3.5 w-3.5" />
          </button>
          <span className="w-10 text-center font-mono-tabular text-[11px] text-[#E8EAF0]">
            {Math.round(zoom * 100)}%
          </span>
          <button
            type="button"
            aria-label="Zoom In"
            onClick={() => setZoom(zoom + 0.1)}
            className="text-[#8E96AA] hover:text-[#FCFBF7] cursor-pointer"
          >
            <ZoomIn className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
};
