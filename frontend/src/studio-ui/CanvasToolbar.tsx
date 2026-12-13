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
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { formatKeySignature, getActiveAudioTake } from '@/store/linkageIndex';
import {
  MAJOR_KEY_OPTIONS,
  MINOR_KEY_OPTIONS,
  TEMPO_MARKING_PRESETS,
  TIME_SIGNATURE_DENOMINATORS,
  TIME_SIGNATURE_OPTIONS,
  clampBpm,
  clampTimeSigNumerator,
  decodeKeySigValue,
  encodeKeySigValue,
  encodeTimeSigValue,
  getActiveKeySignatureAtMeasure,
  getActiveTempoAtMeasure,
  getActiveTimeSignatureAtMeasure,
} from '@/store/musicalityPresets';
import { useStudioStore } from '@/store/useStudioStore';

export interface CanvasToolbarProps {
  pageCount: number;
  renderTimeMs: number;
  compileMs: number;
  verovioVersion: string;
  isRendering: boolean;
  uncertainCount: number;
  focusedMeasureNumber?: number;
}

export const CanvasToolbar: React.FC<CanvasToolbarProps> = ({
  pageCount,
  renderTimeMs,
  compileMs,
  verovioVersion,
  isRendering,
  uncertainCount,
  focusedMeasureNumber = 1,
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
  const setMeasureKeySignature = useStudioStore((s) => s.setMeasureKeySignature);
  const setMeasureTimeSignature = useStudioStore((s) => s.setMeasureTimeSignature);
  const setTempo = useStudioStore((s) => s.setTempo);
  const clearMeasureTempo = useStudioStore((s) => s.clearMeasureTempo);
  const isRequantizing = useStudioStore((s) => s.isRequantizing);

  const score = activeProject.score;
  const totalMeasures = Math.max(1, score.measures.length);
  const clampedFocusedBar = Math.max(1, Math.min(totalMeasures, focusedMeasureNumber));
  const focusedMeasure =
    score.measures.find((m) => m.measureNumber === clampedFocusedBar) ?? score.measures[0];

  const keySigOverride = activeProject.musicality?.params.keySigOverride ?? null;
  const timeSigOverride = activeProject.musicality?.params.timeSigOverride ?? null;
  const activeKeyAtBar = getActiveKeySignatureAtMeasure(score.measures, clampedFocusedBar);
  const activeMeterAtBar = getActiveTimeSignatureAtMeasure(score.measures, clampedFocusedBar);

  const keyLabel = formatKeySignature(activeKeyAtBar.fifths, activeKeyAtBar.mode);
  const meterLabel = `${activeMeterAtBar.numerator}/${activeMeterAtBar.denominator}`;
  const hasMidKeyChangeHere = Boolean(
    clampedFocusedBar > 1 && focusedMeasure?.keySignature != null,
  );
  const hasMidMeterChangeHere = Boolean(
    clampedFocusedBar > 1 && focusedMeasure?.timeSignature != null,
  );

  const activeTempoAtBar = getActiveTempoAtMeasure(
    score,
    activeProject.musicality,
    clampedFocusedBar,
  );
  const tempoScaleMultiplier = activeProject.musicality?.params.tempoScaleMultiplier ?? 1;
  const activeTake = getActiveAudioTake(activeProject.audioMeta);
  const detectedA4 =
    activeTake?.tuningAnalysis.detectedA4Hz ?? activeProject.performance?.a4HzUsed ?? 440;
  const facingPages = score.pageSetup.facingPagePreview;

  // Compact Key Signature popover state (Whole Piece vs From Bar N)
  const [keyPopoverOpen, setKeyPopoverOpen] = useState(false);
  const [keyScope, setKeyScope] = useState<'piece' | 'bar'>('piece');
  const [keyTargetBar, setKeyTargetBar] = useState<number>(clampedFocusedBar);
  const keyPopoverRef = useRef<HTMLDivElement | null>(null);

  // Compact Time Signature popover state (Whole Piece vs From Bar N + presets + custom top/bottom)
  const [meterPopoverOpen, setMeterPopoverOpen] = useState(false);
  const [meterScope, setMeterScope] = useState<'piece' | 'bar'>('piece');
  const [meterTargetBar, setMeterTargetBar] = useState<number>(clampedFocusedBar);
  const [customNum, setCustomNum] = useState<string>(String(activeMeterAtBar.numerator));
  const [customDen, setCustomDen] = useState<TimeSignature['denominator']>(
    activeMeterAtBar.denominator,
  );
  const meterPopoverRef = useRef<HTMLDivElement | null>(null);

  // Compact Tempo popover state (BPM 20-300, steppers, Tap Tempo, Markings, Scale, Whole Piece vs From Bar N)
  const [tempoPopoverOpen, setTempoPopoverOpen] = useState(false);
  const [tempoScope, setTempoScope] = useState<'piece' | 'bar'>('piece');
  const [tempoTargetBar, setTempoTargetBar] = useState<number>(clampedFocusedBar);
  const [tempoBpmInput, setTempoBpmInput] = useState<string>(String(activeTempoAtBar.bpm));
  const [tempoTextInput, setTempoTextInput] = useState<string>('');
  const [tempoScaleDraft, setTempoScaleDraft] = useState<0.5 | 1 | 2>(tempoScaleMultiplier);
  const tapTimesRef = useRef<number[]>([]);
  const tempoPopoverRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setKeyTargetBar(clampedFocusedBar);
    setMeterTargetBar(clampedFocusedBar);
    setTempoTargetBar(clampedFocusedBar);
  }, [clampedFocusedBar]);

  useEffect(() => {
    setCustomNum(String(activeMeterAtBar.numerator));
    setCustomDen(activeMeterAtBar.denominator);
  }, [activeMeterAtBar.numerator, activeMeterAtBar.denominator]);

  useEffect(() => {
    setTempoBpmInput(String(activeTempoAtBar.bpm));
    setTempoScaleDraft(tempoScaleMultiplier);
  }, [activeTempoAtBar.bpm, tempoScaleMultiplier]);

  useEffect(() => {
    if (!keyPopoverOpen && !meterPopoverOpen && !tempoPopoverOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (
        keyPopoverOpen &&
        keyPopoverRef.current &&
        !keyPopoverRef.current.contains(e.target as Node)
      ) {
        setKeyPopoverOpen(false);
      }
      if (
        meterPopoverOpen &&
        meterPopoverRef.current &&
        !meterPopoverRef.current.contains(e.target as Node)
      ) {
        setMeterPopoverOpen(false);
      }
      if (
        tempoPopoverOpen &&
        tempoPopoverRef.current &&
        !tempoPopoverRef.current.contains(e.target as Node)
      ) {
        setTempoPopoverOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setKeyPopoverOpen(false);
        setMeterPopoverOpen(false);
        setTempoPopoverOpen(false);
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [keyPopoverOpen, meterPopoverOpen, tempoPopoverOpen]);

  const clampBar = (n: number) => Math.max(1, Math.min(totalMeasures, Math.round(n || 1)));
  const keyTargetMeasure = score.measures.find((m) => m.measureNumber === clampBar(keyTargetBar));
  const meterTargetMeasure = score.measures.find(
    (m) => m.measureNumber === clampBar(meterTargetBar),
  );
  const keySelectValue =
    keyScope === 'piece'
      ? encodeKeySigValue(keySigOverride)
      : encodeKeySigValue(getActiveKeySignatureAtMeasure(score.measures, clampBar(keyTargetBar)));
  const selectedMeterValue =
    meterScope === 'piece'
      ? encodeTimeSigValue(timeSigOverride)
      : encodeTimeSigValue(
          getActiveTimeSignatureAtMeasure(score.measures, clampBar(meterTargetBar)),
        );

  const applyMeterSelection = (ts: TimeSignature | null) => {
    setMeterPopoverOpen(false);
    if (meterScope === 'bar') {
      const bar = clampBar(meterTargetBar);
      if (bar === 1 && ts !== null) {
        void setTimeSignatureOverride(ts, true);
      } else {
        setMeasureTimeSignature(bar, ts);
      }
    } else {
      void setTimeSignatureOverride(ts, true);
    }
  };

  const applyCustomMeter = () => {
    const num = clampTimeSigNumerator(Number(customNum));
    setCustomNum(String(num));
    applyMeterSelection({ numerator: num, denominator: customDen });
  };

  const tempoTargetMeasure = score.measures.find(
    (m) => m.measureNumber === clampBar(tempoTargetBar),
  );
  const tempoTargetHasExplicit = Boolean(
    clampBar(tempoTargetBar) > 1 && tempoTargetMeasure?.directions.some((d) => d.kind === 'tempo'),
  );

  const handleTapTempo = () => {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const prev = tapTimesRef.current;
    // Reset tap window if gap > 2.5s
    const recent = prev.length > 0 && now - prev[prev.length - 1] > 2500 ? [] : prev.slice(-5);
    recent.push(now);
    tapTimesRef.current = recent;
    if (recent.length >= 2) {
      let sumDiff = 0;
      for (let i = 1; i < recent.length; i++) {
        sumDiff += recent[i] - recent[i - 1];
      }
      const avgMs = sumDiff / (recent.length - 1);
      if (avgMs > 0) {
        setTempoBpmInput(String(clampBpm(60000 / avgMs)));
      }
    }
  };

  const applyTempoSelection = (
    overrideBpm?: number,
    overrideText?: string,
    overrideScale?: 0.5 | 1 | 2,
  ) => {
    const safeBpm = clampBpm(overrideBpm ?? Number(tempoBpmInput));
    setTempoBpmInput(String(safeBpm));
    setTempoPopoverOpen(false);
    setTempo({
      scope: tempoScope,
      measureNumber: tempoScope === 'bar' ? clampBar(tempoTargetBar) : 1,
      bpm: safeBpm,
      text: overrideText !== undefined ? overrideText : tempoTextInput,
      tempoScaleMultiplier: tempoScope === 'piece' ? (overrideScale ?? tempoScaleDraft) : undefined,
    });
  };

  return (
    <div
      className="no-print flex h-10 shrink-0 items-center justify-between border-b border-[#2A2F3D] bg-[#14171E] px-4 text-xs"
      data-testid="canvas-toolbar"
    >
      {/* Left: Musical Telemetry Pills (Interactive Key & Time Signature Pickers) */}
      <div className="flex items-center gap-3">
        <div className="flex items-center gap-2 font-mono-tabular text-[11px] text-[#C8CDD9]">
          {/* Interactive Key Signature Pill + Popover (Whole Piece or Mid-Song From Bar N) */}
          <div ref={keyPopoverRef} className="relative inline-flex items-center">
            <button
              type="button"
              data-testid="toolbar-key-btn"
              aria-label="Key Signature"
              aria-expanded={keyPopoverOpen}
              title="Change Key Signature (whole piece or mid-song bar change)"
              disabled={isRequantizing}
              onClick={() => {
                setMeterPopoverOpen(false);
                setTempoPopoverOpen(false);
                setKeyPopoverOpen((o) => !o);
              }}
              className={`inline-flex items-center gap-1 rounded border bg-[#212530] py-0.5 pl-2 pr-1.5 font-mono-tabular text-[11px] text-[#FCFBF7] transition-colors focus:border-[#E5A93C] focus:outline-none cursor-pointer disabled:opacity-60 ${
                keySigOverride || hasMidKeyChangeHere || keyPopoverOpen
                  ? 'border-[#E5A93C]/50 hover:border-[#E5A93C]'
                  : 'border-[#2A2F3D] hover:border-[#E5A93C]/45'
              }`}
            >
              <span>
                {hasMidKeyChangeHere
                  ? `${keyLabel} · Bar ${clampedFocusedBar}`
                  : keySigOverride
                    ? keyLabel
                    : `${keyLabel} · Auto`}
              </span>
              <ChevronDown
                className={`h-3 w-3 text-[#8E96AA] transition-transform ${
                  keyPopoverOpen ? 'rotate-180' : ''
                }`}
              />
            </button>

            {keyPopoverOpen && (
              <div
                data-testid="toolbar-key-popover"
                className="absolute top-full left-0 z-50 mt-1.5 w-64 rounded-lg border border-[#2A2F3D] bg-[#171A21] p-3 shadow-2xl space-y-2.5"
              >
                <div className="text-[10px] font-semibold uppercase tracking-wider text-[#8E96AA]">
                  Key Signature
                </div>

                {/* Scope Toggle: Whole Piece vs From Bar N */}
                <div className="flex items-center gap-1.5">
                  <div className="grid flex-1 grid-cols-2 rounded border border-[#2A2F3D] bg-[#101217] p-0.5 text-[10px]">
                    <button
                      type="button"
                      data-testid="toolbar-key-scope-piece"
                      onClick={() => setKeyScope('piece')}
                      className={`rounded py-0.5 font-medium cursor-pointer ${
                        keyScope === 'piece'
                          ? 'bg-[#212530] text-[#E5A93C]'
                          : 'text-[#8E96AA] hover:text-[#FCFBF7]'
                      }`}
                    >
                      Whole Piece
                    </button>
                    <button
                      type="button"
                      data-testid="toolbar-key-scope-bar"
                      onClick={() => setKeyScope('bar')}
                      className={`rounded py-0.5 font-medium cursor-pointer ${
                        keyScope === 'bar'
                          ? 'bg-[#212530] text-[#E5A93C]'
                          : 'text-[#8E96AA] hover:text-[#FCFBF7]'
                      }`}
                    >
                      From Bar
                    </button>
                  </div>
                  {keyScope === 'bar' && (
                    <input
                      type="number"
                      min={1}
                      max={totalMeasures}
                      step={1}
                      aria-label="Key Change Target Bar"
                      data-testid="toolbar-key-bar-input"
                      value={keyTargetBar}
                      onChange={(e) => setKeyTargetBar(clampBar(Number(e.target.value)))}
                      className="w-14 rounded border border-[#2A2F3D] bg-[#101217] px-1.5 py-0.5 text-center font-mono-tabular text-[11px] text-[#FCFBF7] focus:border-[#E5A93C] focus:outline-none"
                    />
                  )}
                </div>

                <select
                  data-testid="toolbar-key-select"
                  aria-label="Select Key Signature"
                  value={keySelectValue}
                  onChange={(e) => {
                    const ks = decodeKeySigValue(e.target.value);
                    setKeyPopoverOpen(false);
                    if (keyScope === 'bar') {
                      const bar = clampBar(keyTargetBar);
                      if (bar === 1 && ks !== null) {
                        void setKeySignatureOverride(ks, true);
                      } else if (ks !== null) {
                        setMeasureKeySignature(bar, ks);
                      }
                    } else {
                      void setKeySignatureOverride(ks, true);
                    }
                  }}
                  className="w-full rounded border border-[#2A2F3D] bg-[#101217] px-2 py-1.5 font-mono-tabular text-xs text-[#FCFBF7] focus:border-[#E5A93C] focus:outline-none cursor-pointer"
                >
                  {keyScope === 'piece' && (
                    <option value="auto" className="bg-[#171A21] text-[#FCFBF7]">
                      Auto-Detect
                    </option>
                  )}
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

                {keyScope === 'bar' &&
                  clampBar(keyTargetBar) > 1 &&
                  keyTargetMeasure?.keySignature != null && (
                    <button
                      type="button"
                      data-testid="toolbar-key-clear-btn"
                      onClick={() => {
                        setKeyPopoverOpen(false);
                        setMeasureKeySignature(clampBar(keyTargetBar), null);
                      }}
                      className="flex w-full items-center justify-center gap-1 rounded border border-[#E05263]/40 bg-[#E05263]/10 py-1 text-[11px] font-medium text-[#F4A1AC] hover:bg-[#E05263]/20 cursor-pointer"
                    >
                      <X className="h-3 w-3" />
                      <span>Remove Change at Bar {clampBar(keyTargetBar)}</span>
                    </button>
                  )}
              </div>
            )}
          </div>

          {/* Interactive Time Signature Pill + Popover (Whole Piece or Mid-Song From Bar N + Custom Top/Bottom) */}
          <div ref={meterPopoverRef} className="relative inline-flex items-center">
            <button
              type="button"
              data-testid="toolbar-meter-select"
              aria-label="Time Signature"
              aria-expanded={meterPopoverOpen}
              title="Change Time Signature (whole piece or mid-song bar change, presets or custom top/bottom)"
              disabled={isRequantizing}
              onClick={() => {
                setKeyPopoverOpen(false);
                setTempoPopoverOpen(false);
                setMeterPopoverOpen((o) => !o);
              }}
              className={`inline-flex items-center gap-1 rounded border bg-[#212530] py-0.5 pl-2 pr-1.5 font-mono-tabular text-[11px] text-[#FCFBF7] transition-colors focus:border-[#E5A93C] focus:outline-none cursor-pointer disabled:opacity-60 ${
                timeSigOverride || hasMidMeterChangeHere || meterPopoverOpen
                  ? 'border-[#E5A93C]/50 hover:border-[#E5A93C]'
                  : 'border-[#2A2F3D] hover:border-[#E5A93C]/45'
              }`}
            >
              <span>
                {hasMidMeterChangeHere
                  ? `${meterLabel} · Bar ${clampedFocusedBar}`
                  : timeSigOverride
                    ? meterLabel
                    : `${meterLabel} · Auto`}
              </span>
              <ChevronDown
                className={`h-3 w-3 text-[#8E96AA] transition-transform ${
                  meterPopoverOpen ? 'rotate-180' : ''
                }`}
              />
            </button>

            {meterPopoverOpen && (
              <div
                data-testid="toolbar-meter-popover"
                className="absolute top-full left-0 z-50 mt-1.5 w-72 rounded-lg border border-[#2A2F3D] bg-[#171A21] p-3 shadow-2xl"
              >
                <div className="flex items-center justify-between">
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-[#8E96AA]">
                    Time Signature
                  </span>
                  {meterScope === 'piece' && (
                    <button
                      type="button"
                      data-testid="toolbar-meter-preset-auto"
                      onClick={() => applyMeterSelection(null)}
                      className={`rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors cursor-pointer ${
                        selectedMeterValue === 'auto'
                          ? 'bg-[#E5A93C]/20 text-[#E5A93C]'
                          : 'text-[#8E96AA] hover:bg-[#212530] hover:text-[#FCFBF7]'
                      }`}
                    >
                      Auto-Detect
                    </button>
                  )}
                </div>

                {/* Scope Toggle: Whole Piece vs From Bar N */}
                <div className="mt-2 flex items-center gap-1.5">
                  <div className="grid flex-1 grid-cols-2 rounded border border-[#2A2F3D] bg-[#101217] p-0.5 text-[10px]">
                    <button
                      type="button"
                      data-testid="toolbar-meter-scope-piece"
                      onClick={() => setMeterScope('piece')}
                      className={`rounded py-0.5 font-medium cursor-pointer ${
                        meterScope === 'piece'
                          ? 'bg-[#212530] text-[#E5A93C]'
                          : 'text-[#8E96AA] hover:text-[#FCFBF7]'
                      }`}
                    >
                      Whole Piece
                    </button>
                    <button
                      type="button"
                      data-testid="toolbar-meter-scope-bar"
                      onClick={() => setMeterScope('bar')}
                      className={`rounded py-0.5 font-medium cursor-pointer ${
                        meterScope === 'bar'
                          ? 'bg-[#212530] text-[#E5A93C]'
                          : 'text-[#8E96AA] hover:text-[#FCFBF7]'
                      }`}
                    >
                      From Bar
                    </button>
                  </div>
                  {meterScope === 'bar' && (
                    <input
                      type="number"
                      min={1}
                      max={totalMeasures}
                      step={1}
                      aria-label="Time Signature Target Bar"
                      data-testid="toolbar-meter-bar-input"
                      value={meterTargetBar}
                      onChange={(e) => setMeterTargetBar(clampBar(Number(e.target.value)))}
                      className="w-14 rounded border border-[#2A2F3D] bg-[#101217] px-1.5 py-0.5 text-center font-mono-tabular text-[11px] text-[#FCFBF7] focus:border-[#E5A93C] focus:outline-none"
                    />
                  )}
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
                        onClick={() => applyMeterSelection(opt.timeSignature)}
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

                {meterScope === 'bar' &&
                  clampBar(meterTargetBar) > 1 &&
                  meterTargetMeasure?.timeSignature != null && (
                    <button
                      type="button"
                      data-testid="toolbar-meter-clear-btn"
                      onClick={() => applyMeterSelection(null)}
                      className="mt-2.5 flex w-full items-center justify-center gap-1 rounded border border-[#E05263]/40 bg-[#E05263]/10 py-1 text-[11px] font-medium text-[#F4A1AC] hover:bg-[#E05263]/20 cursor-pointer"
                    >
                      <X className="h-3 w-3" />
                      <span>Remove Change at Bar {clampBar(meterTargetBar)}</span>
                    </button>
                  )}
              </div>
            )}
          </div>

          {/* Interactive Tempo Pill + Popover (BPM 20-300, Steppers, Tap Tempo, Markings, Scale, Scope) */}
          <div ref={tempoPopoverRef} className="relative inline-flex items-center">
            <button
              type="button"
              data-testid="toolbar-tempo-select"
              aria-label="Tempo"
              aria-expanded={tempoPopoverOpen}
              title="Change Tempo (BPM, Tap Tempo, Italian markings, or mid-song tempo change)"
              disabled={isRequantizing}
              onClick={() => {
                setKeyPopoverOpen(false);
                setMeterPopoverOpen(false);
                setTempoPopoverOpen((o) => !o);
              }}
              className={`inline-flex items-center gap-1 rounded border bg-[#212530] py-0.5 pl-2 pr-1.5 font-mono-tabular text-[11px] text-[#FCFBF7] transition-colors focus:border-[#E5A93C] focus:outline-none cursor-pointer disabled:opacity-60 ${
                tempoPopoverOpen || (clampedFocusedBar > 1 && activeTempoAtBar.hasExplicitDirection)
                  ? 'border-[#E5A93C]/50 hover:border-[#E5A93C]'
                  : 'border-[#2A2F3D] hover:border-[#E5A93C]/45'
              }`}
            >
              <span>
                ♩ = {activeTempoAtBar.bpm}
                {clampedFocusedBar > 1 && activeTempoAtBar.hasExplicitDirection
                  ? ` · Bar ${clampedFocusedBar}`
                  : ' Rubato'}
              </span>
              <ChevronDown
                className={`h-3 w-3 text-[#8E96AA] transition-transform ${
                  tempoPopoverOpen ? 'rotate-180' : ''
                }`}
              />
            </button>

            {tempoPopoverOpen && (
              <div
                data-testid="toolbar-tempo-popover"
                className="absolute top-full left-0 z-50 mt-1.5 w-76 rounded-lg border border-[#2A2F3D] bg-[#171A21] p-3 shadow-2xl space-y-2.5"
              >
                <div className="flex items-center justify-between">
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-[#8E96AA]">
                    Tempo (BPM)
                  </span>
                  <button
                    type="button"
                    data-testid="toolbar-tempo-tap-btn"
                    onClick={handleTapTempo}
                    className="rounded border border-[#3DB8A8]/45 bg-[#3DB8A8]/12 px-2 py-0.5 text-[10px] font-semibold text-[#3DB8A8] hover:bg-[#3DB8A8]/25 cursor-pointer"
                  >
                    Tap Tempo
                  </button>
                </div>

                {/* Scope Toggle: Whole Piece vs From Bar N */}
                <div className="flex items-center gap-1.5">
                  <div className="grid flex-1 grid-cols-2 rounded border border-[#2A2F3D] bg-[#101217] p-0.5 text-[10px]">
                    <button
                      type="button"
                      data-testid="toolbar-tempo-scope-piece"
                      onClick={() => setTempoScope('piece')}
                      className={`rounded py-0.5 font-medium cursor-pointer ${
                        tempoScope === 'piece'
                          ? 'bg-[#212530] text-[#E5A93C]'
                          : 'text-[#8E96AA] hover:text-[#FCFBF7]'
                      }`}
                    >
                      Whole Piece
                    </button>
                    <button
                      type="button"
                      data-testid="toolbar-tempo-scope-bar"
                      onClick={() => setTempoScope('bar')}
                      className={`rounded py-0.5 font-medium cursor-pointer ${
                        tempoScope === 'bar'
                          ? 'bg-[#212530] text-[#E5A93C]'
                          : 'text-[#8E96AA] hover:text-[#FCFBF7]'
                      }`}
                    >
                      From Bar
                    </button>
                  </div>
                  {tempoScope === 'bar' && (
                    <input
                      type="number"
                      min={1}
                      max={totalMeasures}
                      step={1}
                      aria-label="Tempo Change Target Bar"
                      data-testid="toolbar-tempo-bar-input"
                      value={tempoTargetBar}
                      onChange={(e) => setTempoTargetBar(clampBar(Number(e.target.value)))}
                      className="w-14 rounded border border-[#2A2F3D] bg-[#101217] px-1.5 py-0.5 text-center font-mono-tabular text-[11px] text-[#FCFBF7] focus:border-[#E5A93C] focus:outline-none"
                    />
                  )}
                </div>

                {/* BPM Input + Steppers (-5 / -1 / +1 / +5) */}
                <div className="flex items-center gap-1">
                  {([-5, -1] as const).map((delta) => (
                    <button
                      key={delta}
                      type="button"
                      onClick={() =>
                        setTempoBpmInput(String(clampBpm(Number(tempoBpmInput) + delta)))
                      }
                      className="rounded border border-[#2A2F3D] bg-[#101217] px-1.5 py-1 font-mono-tabular text-[10px] text-[#D5D9E4] hover:border-[#E5A93C]/50 cursor-pointer"
                    >
                      {delta}
                    </button>
                  ))}
                  <input
                    type="number"
                    min={20}
                    max={300}
                    step={1}
                    aria-label="Tempo BPM"
                    data-testid="toolbar-tempo-bpm-input"
                    value={tempoBpmInput}
                    onChange={(e) => setTempoBpmInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        applyTempoSelection();
                      }
                    }}
                    className="min-w-0 flex-1 rounded border border-[#2A2F3D] bg-[#101217] px-2 py-1 text-center font-mono-tabular text-xs font-semibold text-[#FCFBF7] focus:border-[#E5A93C] focus:outline-none"
                  />
                  {([1, 5] as const).map((delta) => (
                    <button
                      key={delta}
                      type="button"
                      onClick={() =>
                        setTempoBpmInput(String(clampBpm(Number(tempoBpmInput) + delta)))
                      }
                      className="rounded border border-[#2A2F3D] bg-[#101217] px-1.5 py-1 font-mono-tabular text-[10px] text-[#D5D9E4] hover:border-[#E5A93C]/50 cursor-pointer"
                    >
                      +{delta}
                    </button>
                  ))}
                </div>

                {/* Quick Italian Tempo Markings */}
                <div className="flex flex-wrap gap-1">
                  {TEMPO_MARKING_PRESETS.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      data-testid={`toolbar-tempo-marking-${preset.id}`}
                      onClick={() => {
                        setTempoBpmInput(String(preset.bpm));
                        setTempoTextInput(preset.label);
                      }}
                      className={`rounded border px-2 py-0.5 text-[10px] transition-colors cursor-pointer ${
                        tempoTextInput === preset.label
                          ? 'border-[#E5A93C] bg-[#E5A93C]/18 text-[#E5A93C]'
                          : 'border-[#2A2F3D] bg-[#101217] text-[#C8CDD9] hover:border-[#E5A93C]/45 hover:text-[#FCFBF7]'
                      }`}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>

                {/* Custom Marking Text */}
                <input
                  type="text"
                  aria-label="Tempo Marking Text"
                  data-testid="toolbar-tempo-text-input"
                  value={tempoTextInput}
                  onChange={(e) => setTempoTextInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      applyTempoSelection();
                    }
                  }}
                  placeholder="Optional text (e.g. Andante cantabile)"
                  className="w-full rounded border border-[#2A2F3D] bg-[#101217] px-2 py-1 text-[11px] text-[#FCFBF7] placeholder:text-[#666F84] focus:border-[#E5A93C] focus:outline-none"
                />

                {/* Tempo Scale (÷2 / 1x / x2) + Apply */}
                <div className="flex items-center justify-between gap-2 pt-0.5">
                  {tempoScope === 'piece' ? (
                    <div className="flex items-center gap-1 text-[10px]">
                      {([0.5, 1, 2] as const).map((mult) => (
                        <button
                          key={mult}
                          type="button"
                          data-testid={`toolbar-tempo-scale-${mult}`}
                          onClick={() => {
                            const prev = tempoScaleDraft;
                            setTempoScaleDraft(mult);
                            if (prev !== mult) {
                              const scaled = clampBpm((Number(tempoBpmInput) * mult) / prev);
                              setTempoBpmInput(String(scaled));
                            }
                          }}
                          className={`rounded border px-1.5 py-0.5 font-mono-tabular cursor-pointer ${
                            tempoScaleDraft === mult
                              ? 'border-[#E5A93C] bg-[#E5A93C]/18 text-[#E5A93C]'
                              : 'border-[#2A2F3D] bg-[#101217] text-[#8E96AA] hover:text-[#FCFBF7]'
                          }`}
                        >
                          {mult === 0.5 ? '÷2' : mult === 1 ? '1×' : '×2'}
                        </button>
                      ))}
                    </div>
                  ) : (
                    <span className="text-[10px] text-[#7D8599]">Bar {clampBar(tempoTargetBar)}</span>
                  )}
                  <button
                    type="button"
                    data-testid="toolbar-tempo-apply-btn"
                    onClick={() => applyTempoSelection()}
                    className="rounded bg-[#E5A93C] px-3 py-1 text-[11px] font-semibold text-[#101217] hover:bg-[#EEB752] cursor-pointer"
                  >
                    Apply
                  </button>
                </div>

                {tempoScope === 'bar' && tempoTargetHasExplicit && (
                  <button
                    type="button"
                    data-testid="toolbar-tempo-clear-btn"
                    onClick={() => {
                      setTempoPopoverOpen(false);
                      clearMeasureTempo(clampBar(tempoTargetBar));
                    }}
                    className="flex w-full items-center justify-center gap-1 rounded border border-[#E05263]/40 bg-[#E05263]/10 py-1 text-[11px] font-medium text-[#F4A1AC] hover:bg-[#E05263]/20 cursor-pointer"
                  >
                    <X className="h-3 w-3" />
                    <span>Remove Change at Bar {clampBar(tempoTargetBar)}</span>
                  </button>
                )}
              </div>
            )}
          </div>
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
