import React, { useEffect, useRef, useState } from 'react';
import type { TimeSignature } from '@rubato/schema';
import {
  AlertTriangle,
  ChevronDown,
  Columns2,
  Eye,
  EyeOff,
  File,
  Gauge,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { formatKeySignature, getActiveAudioTake } from '@/store/linkageIndex';
import {
  MAJOR_KEY_OPTIONS,
  MINOR_KEY_OPTIONS,
  TIME_SIGNATURE_DENOMINATORS,
  TIME_SIGNATURE_OPTIONS,
  clampTimeSigNumerator,
  decodeKeySigValue,
  encodeKeySigValue,
  encodeTimeSigValue,
} from '@/store/musicalityPresets';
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
  const setKeySignatureOverride = useStudioStore((s) => s.setKeySignatureOverride);
  const setTimeSignatureOverride = useStudioStore((s) => s.setTimeSignatureOverride);
  const isRequantizing = useStudioStore((s) => s.isRequantizing);

  const score = activeProject.score;
  const firstMeasure = score.measures[0];
  const keySigOverride = activeProject.musicality?.params.keySigOverride ?? null;
  const timeSigOverride = activeProject.musicality?.params.timeSigOverride ?? null;
  const currentTimeSig: TimeSignature = timeSigOverride ??
    firstMeasure?.timeSignature ?? { numerator: 4, denominator: 4 };
  const keyLabel = firstMeasure?.keySignature
    ? formatKeySignature(firstMeasure.keySignature.fifths, firstMeasure.keySignature.mode)
    : 'C Major';
  const meterLabel = firstMeasure?.timeSignature
    ? `${firstMeasure.timeSignature.numerator}/${firstMeasure.timeSignature.denominator}`
    : '4/4';
  const selectedKeyValue = encodeKeySigValue(keySigOverride);
  const selectedMeterValue = encodeTimeSigValue(timeSigOverride);
  const nominalBpm = Math.round(activeProject.musicality?.tempoMap.nominalBpm ?? 68);
  const activeTake = getActiveAudioTake(activeProject.audioMeta);
  const detectedA4 =
    activeTake?.tuningAnalysis.detectedA4Hz ?? activeProject.performance?.a4HzUsed ?? 440;
  const facingPages = score.pageSetup.facingPagePreview;

  // Compact Time Signature popover state (presets + independent custom numerator / denominator)
  const [meterPopoverOpen, setMeterPopoverOpen] = useState(false);
  const [customNum, setCustomNum] = useState<string>(String(currentTimeSig.numerator));
  const [customDen, setCustomDen] = useState<TimeSignature['denominator']>(
    currentTimeSig.denominator,
  );
  const meterPopoverRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setCustomNum(String(currentTimeSig.numerator));
    setCustomDen(currentTimeSig.denominator);
  }, [currentTimeSig.numerator, currentTimeSig.denominator]);

  useEffect(() => {
    if (!meterPopoverOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (meterPopoverRef.current && !meterPopoverRef.current.contains(e.target as Node)) {
        setMeterPopoverOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMeterPopoverOpen(false);
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [meterPopoverOpen]);

  const applyCustomMeter = () => {
    const num = clampTimeSigNumerator(Number(customNum));
    setCustomNum(String(num));
    setMeterPopoverOpen(false);
    void setTimeSignatureOverride({ numerator: num, denominator: customDen }, true);
  };

  return (
    <div
      className="no-print flex h-10 shrink-0 items-center justify-between border-b border-[#2A2F3D] bg-[#14171E] px-4 text-xs"
      data-testid="canvas-toolbar"
    >
      {/* Left: Musical Telemetry Pills (Interactive Key & Time Signature Pickers) */}
      <div className="flex items-center gap-3">
        <div className="flex items-center gap-2 font-mono-tabular text-[11px] text-[#C8CDD9]">
          <div className="relative inline-flex items-center">
            <select
              data-testid="toolbar-key-select"
              aria-label="Key Signature"
              title="Change Key Signature"
              disabled={isRequantizing}
              value={selectedKeyValue}
              onChange={(e) => {
                void setKeySignatureOverride(decodeKeySigValue(e.target.value), true);
              }}
              className={`appearance-none rounded border bg-[#212530] py-0.5 pl-2 pr-5 font-mono-tabular text-[11px] text-[#FCFBF7] transition-colors focus:border-[#E5A93C] focus:outline-none cursor-pointer disabled:opacity-60 ${
                keySigOverride
                  ? 'border-[#E5A93C]/50 hover:border-[#E5A93C]'
                  : 'border-[#2A2F3D] hover:border-[#E5A93C]/45'
              }`}
            >
              <option value="auto" className="bg-[#171A21] text-[#FCFBF7]">
                {keySigOverride ? 'Auto-Detect' : `${keyLabel} · Auto`}
              </option>
              <optgroup label="Major Keys" className="bg-[#171A21] text-[#8E96AA]">
                {MAJOR_KEY_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value} className="bg-[#171A21] text-[#FCFBF7]">
                    {opt.label}
                  </option>
                ))}
              </optgroup>
              <optgroup label="Minor Keys" className="bg-[#171A21] text-[#8E96AA]">
                {MINOR_KEY_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value} className="bg-[#171A21] text-[#FCFBF7]">
                    {opt.label}
                  </option>
                ))}
              </optgroup>
            </select>
            <ChevronDown className="pointer-events-none absolute right-1.5 h-3 w-3 text-[#8E96AA]" />
          </div>

          <div ref={meterPopoverRef} className="relative inline-flex items-center">
            <button
              type="button"
              data-testid="toolbar-meter-select"
              aria-label="Time Signature"
              aria-expanded={meterPopoverOpen}
              title="Change Time Signature (presets or custom top/bottom)"
              disabled={isRequantizing}
              onClick={() => setMeterPopoverOpen((o) => !o)}
              className={`inline-flex items-center gap-1 rounded border bg-[#212530] py-0.5 pl-2 pr-1.5 font-mono-tabular text-[11px] text-[#FCFBF7] transition-colors focus:border-[#E5A93C] focus:outline-none cursor-pointer disabled:opacity-60 ${
                timeSigOverride || meterPopoverOpen
                  ? 'border-[#E5A93C]/50 hover:border-[#E5A93C]'
                  : 'border-[#2A2F3D] hover:border-[#E5A93C]/45'
              }`}
            >
              <span>{timeSigOverride ? meterLabel : `${meterLabel} · Auto`}</span>
              <ChevronDown
                className={`h-3 w-3 text-[#8E96AA] transition-transform ${
                  meterPopoverOpen ? 'rotate-180' : ''
                }`}
              />
            </button>

            {meterPopoverOpen && (
              <div
                data-testid="toolbar-meter-popover"
                className="absolute top-full left-0 z-50 mt-1.5 w-64 rounded-lg border border-[#2A2F3D] bg-[#171A21] p-3 shadow-2xl"
              >
                <div className="flex items-center justify-between">
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-[#8E96AA]">
                    Time Signature
                  </span>
                  <button
                    type="button"
                    data-testid="toolbar-meter-preset-auto"
                    onClick={() => {
                      setMeterPopoverOpen(false);
                      void setTimeSignatureOverride(null, true);
                    }}
                    className={`rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors cursor-pointer ${
                      selectedMeterValue === 'auto'
                        ? 'bg-[#E5A93C]/20 text-[#E5A93C]'
                        : 'text-[#8E96AA] hover:bg-[#212530] hover:text-[#FCFBF7]'
                    }`}
                  >
                    Auto-Detect
                  </button>
                </div>

                {/* Quick Presets */}
                <div className="mt-2 grid grid-cols-5 gap-1">
                  {TIME_SIGNATURE_OPTIONS.map((opt) => {
                    const active = selectedMeterValue === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        data-testid={`toolbar-meter-preset-${opt.value.replace('/', '-')}`}
                        onClick={() => {
                          setMeterPopoverOpen(false);
                          void setTimeSignatureOverride(opt.timeSignature, true);
                        }}
                        className={`rounded border py-1 text-center font-mono-tabular text-[11px] font-medium transition-colors cursor-pointer ${
                          active
                            ? 'border-[#E5A93C] bg-[#E5A93C]/20 text-[#E5A93C]'
                            : 'border-[#2A2F3D] bg-[#101217] text-[#D5D9E4] hover:border-[#E5A93C]/45 hover:text-[#FCFBF7]'
                        }`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>

                {/* Independent Custom Numerator & Denominator */}
                <div className="mt-3 border-t border-[#2A2F3D] pt-2.5">
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-[#8E96AA]">
                    Custom (Any Odd / Compound Meter)
                  </div>
                  <div className="mt-1.5 flex items-center gap-1.5">
                    <input
                      type="number"
                      min={1}
                      max={32}
                      step={1}
                      aria-label="Custom Time Signature Numerator"
                      data-testid="toolbar-meter-num-input"
                      value={customNum}
                      onChange={(e) => setCustomNum(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          applyCustomMeter();
                        }
                      }}
                      className="w-16 rounded border border-[#2A2F3D] bg-[#101217] px-2 py-1 text-center font-mono-tabular text-xs text-[#FCFBF7] focus:border-[#E5A93C] focus:outline-none"
                    />
                    <span className="font-mono-tabular text-sm font-semibold text-[#7D8599]">/</span>
                    <select
                      aria-label="Custom Time Signature Denominator"
                      data-testid="toolbar-meter-den-select"
                      value={customDen}
                      onChange={(e) =>
                        setCustomDen(Number(e.target.value) as TimeSignature['denominator'])
                      }
                      className="w-16 rounded border border-[#2A2F3D] bg-[#101217] px-2 py-1 text-center font-mono-tabular text-xs text-[#FCFBF7] focus:border-[#E5A93C] focus:outline-none cursor-pointer"
                    >
                      {TIME_SIGNATURE_DENOMINATORS.map((d) => (
                        <option key={d} value={d} className="bg-[#171A21]">
                          {d}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      data-testid="toolbar-meter-apply-btn"
                      onClick={applyCustomMeter}
                      className="ml-auto rounded bg-[#E5A93C] px-2.5 py-1 text-[11px] font-semibold text-[#101217] hover:bg-[#EEB752] cursor-pointer"
                    >
                      Apply
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>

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
