import React from 'react';
import {
  Activity,
  Download,
  FileText,
  Link2,
  Lock,
  Printer,
  Sliders,
  Sparkles,
  Unlock,
} from 'lucide-react';
import type { PaperSizePreset, ScoreTextFontName, SmuflFontName } from '@rubato/schema';
import {
  PAPER_PRESETS,
  PAPER_SURFACES,
  RASTRAL_PRESETS,
  SMUFL_FONTS,
  type PaperSurfaceTheme,
} from '@/score-engine/presets';
import type { NoteInspectionDetail } from '@/store/linkageIndex';
import { useStudioStore, type InspectorTab } from '@/store/useStudioStore';

export interface RightInspectorProps {
  selectedDetail: NoteInspectionDetail | null;
  totalScoreNotes: number;
  totalPerfNotes: number;
  pageCount: number;
  renderTimeMs: number;
  isExportingPdf: boolean;
  onExportPdf: () => void;
  onPrintPreview: () => void;
}

const MINI_PIANO_KEYS = Array.from({ length: 88 }, (_, i) => {
  const midi = 21 + i;
  const pc = midi % 12;
  const isBlack = [1, 3, 6, 8, 10].includes(pc);
  return { midi, isBlack };
});

export const RightInspector: React.FC<RightInspectorProps> = ({
  selectedDetail,
  totalScoreNotes,
  totalPerfNotes,
  pageCount,
  renderTimeMs,
  isExportingPdf,
  onExportPdf,
  onPrintPreview,
}) => {
  const inspectorTab = useStudioStore((s) => s.inspectorTab);
  const setInspectorTab = useStudioStore((s) => s.setInspectorTab);
  const activeProject = useStudioStore((s) => s.activeProject);
  const paperSurface = useStudioStore((s) => s.paperSurface);
  const setPaperSurface = useStudioStore((s) => s.setPaperSurface);
  const setSelectedNoteId = useStudioStore((s) => s.setSelectedNoteId);

  const setMusicFont = useStudioStore((s) => s.setMusicFont);
  const setTextFont = useStudioStore((s) => s.setTextFont);
  const setPaperPreset = useStudioStore((s) => s.setPaperPreset);
  const setRastralUnit = useStudioStore((s) => s.setRastralUnit);
  const setFacingPages = useStudioStore((s) => s.setFacingPages);
  const updateMargins = useStudioStore((s) => s.updateMargins);
  const updateMetadata = useStudioStore((s) => s.updateMetadata);
  const toggleMeasurePin = useStudioStore((s) => s.toggleMeasurePin);

  const score = activeProject.score;
  const pageSetup = score.pageSetup;
  const metadata = score.metadata;
  const take = activeProject.audioMeta.takes[0];

  const tabs: Array<{ id: InspectorTab; label: string; icon: React.ReactNode }> = [
    { id: 'note', label: 'Note Link', icon: <Link2 className="h-3.5 w-3.5" /> },
    { id: 'engraving', label: 'Engraving', icon: <Sliders className="h-3.5 w-3.5" /> },
    { id: 'metadata', label: 'Metadata', icon: <FileText className="h-3.5 w-3.5" /> },
  ];

  return (
    <aside
      className="no-print flex w-[336px] shrink-0 flex-col border-l border-[#2A2F3D] bg-[#171A21]"
      data-testid="right-inspector"
    >
      {/* Inspector Tab Bar */}
      <div className="flex border-b border-[#2A2F3D] bg-[#14171E] px-2 pt-2">
        {tabs.map((t) => {
          const active = inspectorTab === t.id;
          return (
            <button
              key={t.id}
              type="button"
              data-testid={`inspector-tab-${t.id}`}
              onClick={() => setInspectorTab(t.id)}
              className={`flex flex-1 items-center justify-center gap-1.5 border-b-2 pb-2 text-xs font-medium transition-colors cursor-pointer ${
                active
                  ? 'border-[#E5A93C] text-[#FCFBF7]'
                  : 'border-transparent text-[#8E96AA] hover:text-[#D5D9E4]'
              }`}
            >
              <span className={active ? 'text-[#E5A93C]' : 'text-[#6E768A]'}>{t.icon}</span>
              <span>{t.label}</span>
            </button>
          );
        })}
      </div>

      {/* Inspector Scrollable Body */}
      <div className="flex-1 overflow-y-auto p-4 space-y-4">
        {inspectorTab === 'note' && (
          <div className="space-y-4" data-testid="note-inspector-panel">
            {selectedDetail ? (
              <>
                {/* Selected Canonical ScoreNote Hero */}
                <div className="rounded-lg border border-[#2A2F3D] bg-[#101217] p-3.5">
                  <div className="flex items-start justify-between">
                    <div>
                      <div className="flex items-center gap-2">
                        <span
                          className="font-score-serif text-2xl font-bold text-[#FCFBF7]"
                          data-testid="inspected-pitch"
                        >
                          {selectedDetail.formattedPitch}
                        </span>
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] font-semibold tracking-wider uppercase ${
                            selectedDetail.hand === 'RH'
                              ? 'bg-[#3DB8A8]/18 text-[#3DB8A8] ring-1 ring-[#3DB8A8]/35'
                              : 'bg-[#8B7CF6]/18 text-[#8B7CF6] ring-1 ring-[#8B7CF6]/35'
                          }`}
                          data-testid="inspected-hand"
                        >
                          {selectedDetail.hand} · Staff {selectedDetail.note.staff}
                        </span>
                      </div>
                      <div className="mt-1 flex items-center gap-2 font-mono-tabular text-[11px] text-[#8E96AA]">
                        <span>MIDI {selectedDetail.midiNumber}</span>
                        <span>·</span>
                        <span>Voice {selectedDetail.note.voice}</span>
                        <span>·</span>
                        <span>Bar {selectedDetail.measure.measureNumber}</span>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => toggleMeasurePin(selectedDetail.measure.measureNumber)}
                      title={
                        selectedDetail.measure.userPinned
                          ? 'Measure pinned (protected during re-quantization)'
                          : 'Pin measure to protect edits during Layer 2 re-quantization'
                      }
                      className={`flex items-center gap-1 rounded border px-2 py-1 text-[10px] font-medium transition-colors cursor-pointer ${
                        selectedDetail.measure.userPinned
                          ? 'border-[#E5A93C]/50 bg-[#E5A93C]/15 text-[#E5A93C]'
                          : 'border-[#2A2F3D] bg-[#171A21] text-[#8E96AA] hover:text-[#FCFBF7]'
                      }`}
                    >
                      {selectedDetail.measure.userPinned ? (
                        <Lock className="h-3 w-3" />
                      ) : (
                        <Unlock className="h-3 w-3" />
                      )}
                      <span>{selectedDetail.measure.userPinned ? 'Pinned' : 'Pin Bar'}</span>
                    </button>
                  </div>

                  {/* Canonical xml:id & Score DOM Properties */}
                  <div className="mt-3 grid grid-cols-2 gap-2 border-t border-[#212530] pt-3 text-[11px]">
                    <div className="rounded bg-[#171A21] px-2.5 py-1.5">
                      <div className="text-[10px] text-[#7D8599] uppercase tracking-wider">
                        Canonical ID
                      </div>
                      <div
                        className="mt-0.5 font-mono-tabular font-semibold text-[#E5A93C]"
                        data-testid="inspected-note-id"
                      >
                        {selectedDetail.note.noteId}
                      </div>
                    </div>
                    <div className="rounded bg-[#171A21] px-2.5 py-1.5">
                      <div className="text-[10px] text-[#7D8599] uppercase tracking-wider">
                        Notated Value
                      </div>
                      <div className="mt-0.5 font-mono-tabular text-[#FCFBF7] capitalize">
                        {selectedDetail.note.notatedDuration}
                        {selectedDetail.note.dots > 0 ? ` · ${selectedDetail.note.dots} dot` : ''}
                      </div>
                    </div>
                    <div className="rounded bg-[#171A21] px-2.5 py-1.5">
                      <div className="text-[10px] text-[#7D8599] uppercase tracking-wider">
                        Measure Tick
                      </div>
                      <div className="mt-0.5 font-mono-tabular text-[#D5D9E4]">
                        {selectedDetail.note.onsetTick} / {selectedDetail.measure.durationTicks}
                      </div>
                    </div>
                    <div className="rounded bg-[#171A21] px-2.5 py-1.5">
                      <div className="text-[10px] text-[#7D8599] uppercase tracking-wider">
                        Duration Ticks
                      </div>
                      <div className="mt-0.5 font-mono-tabular text-[#D5D9E4]">
                        {selectedDetail.note.durationTicks} (ppq 960)
                      </div>
                    </div>
                  </div>

                  {/* 88-Key Piano Key Echo */}
                  <div className="mt-3 border-t border-[#212530] pt-2.5">
                    <div className="mb-1.5 flex items-center justify-between text-[10px] text-[#7D8599]">
                      <span className="uppercase tracking-wider">88-Key Pitch Echo</span>
                      <span className="font-mono-tabular">A0 — C8</span>
                    </div>
                    <div className="flex h-6 items-end overflow-hidden rounded border border-[#2A2F3D] bg-[#0B0D11] p-0.5">
                      {MINI_PIANO_KEYS.map((k) => {
                        const isActive = k.midi === selectedDetail.midiNumber;
                        return (
                          <div
                            key={k.midi}
                            className="flex-1"
                            style={{
                              height: k.isBlack ? '65%' : '100%',
                              backgroundColor: isActive
                                ? selectedDetail.hand === 'RH'
                                  ? '#3DB8A8'
                                  : '#8B7CF6'
                                : k.isBlack
                                  ? '#252A36'
                                  : '#464E63',
                              marginRight: '0.5px',
                            }}
                          />
                        );
                      })}
                    </div>
                  </div>
                </div>

                {/* Bi-Directional Layer 1 Acoustic Performance Card */}
                <div className="rounded-lg border border-[#2A2F3D] bg-[#101217] p-3.5">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-1.5 text-[11px] font-semibold text-[#FCFBF7]">
                      <Activity className="h-3.5 w-3.5 text-[#E5A93C]" />
                      <span>Layer 1 Performance Link</span>
                    </div>
                    {selectedDetail.primaryPerfNote && (
                      <span
                        className="font-mono-tabular text-[10px] text-[#8E96AA]"
                        data-testid="inspected-perf-id"
                      >
                        {selectedDetail.primaryPerfNote.perfNoteId}
                      </span>
                    )}
                  </div>

                  {selectedDetail.primaryPerfNote ? (
                    <div className="mt-3 space-y-3">
                      <div className="grid grid-cols-2 gap-2 text-[11px]">
                        <div className="rounded bg-[#171A21] px-2.5 py-1.5">
                          <div className="text-[10px] text-[#7D8599]">Audio Onset</div>
                          <div
                            className="mt-0.5 font-mono-tabular font-medium text-[#FCFBF7]"
                            data-testid="inspected-onset-ms"
                          >
                            {selectedDetail.primaryPerfNote.onsetMs.toFixed(1)} ms
                          </div>
                        </div>
                        <div className="rounded bg-[#171A21] px-2.5 py-1.5">
                          <div className="text-[10px] text-[#7D8599]">Pedal Release</div>
                          <div className="mt-0.5 font-mono-tabular font-medium text-[#D5D9E4]">
                            {selectedDetail.primaryPerfNote.effectiveOffsetMs.toFixed(1)} ms
                          </div>
                        </div>
                      </div>

                      {/* Velocity Bar */}
                      <div>
                        <div className="flex items-center justify-between text-[11px]">
                          <span className="text-[#8E96AA]">MIDI Velocity</span>
                          <span
                            className="font-mono-tabular font-semibold text-[#FCFBF7]"
                            data-testid="inspected-velocity"
                          >
                            {selectedDetail.primaryPerfNote.velocity} / 127
                          </span>
                        </div>
                        <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-[#212530]">
                          <div
                            className="h-full rounded-full bg-gradient-to-r from-[#3DB8A8] to-[#E5A93C]"
                            style={{
                              width: `${Math.round((selectedDetail.primaryPerfNote.velocity / 127) * 100)}%`,
                            }}
                          />
                        </div>
                      </div>

                      {/* Confidence Badge & Meter */}
                      <div>
                        <div className="flex items-center justify-between text-[11px]">
                          <span className="text-[#8E96AA]">AMT Onset Confidence</span>
                          <span
                            data-testid="inspected-confidence"
                            className={`rounded px-1.5 py-0.5 font-mono-tabular text-[10px] font-semibold ${
                              selectedDetail.primaryPerfNote.onsetConfidence >= 0.85
                                ? 'bg-[#3DB8A8]/15 text-[#3DB8A8]'
                                : selectedDetail.primaryPerfNote.onsetConfidence >= 0.78
                                  ? 'bg-[#E5A93C]/15 text-[#E5A93C]'
                                  : 'bg-[#F0A84B]/20 text-[#F0A84B] ring-1 ring-[#F0A84B]/40'
                            }`}
                          >
                            {Math.round(selectedDetail.primaryPerfNote.onsetConfidence * 100)}%
                          </span>
                        </div>
                        <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-[#212530]">
                          <div
                            className="h-full rounded-full transition-all"
                            style={{
                              width: `${Math.round(selectedDetail.primaryPerfNote.onsetConfidence * 100)}%`,
                              backgroundColor:
                                selectedDetail.primaryPerfNote.onsetConfidence >= 0.78
                                  ? '#3DB8A8'
                                  : '#F0A84B',
                            }}
                          />
                        </div>
                      </div>

                      {/* Tied Partners */}
                      {selectedDetail.tiedPartnerNoteIds.length > 0 && (
                        <div className="border-t border-[#212530] pt-2.5">
                          <div className="text-[10px] text-[#7D8599] uppercase tracking-wider">
                            Tied Score Segments (1:N Linkage)
                          </div>
                          <div className="mt-1.5 flex flex-wrap gap-1.5">
                            {selectedDetail.tiedPartnerNoteIds.map((pid) => (
                              <button
                                key={pid}
                                type="button"
                                onClick={() => setSelectedNoteId(pid)}
                                className="rounded border border-[#3DB8A8]/40 bg-[#3DB8A8]/12 px-2 py-0.5 font-mono-tabular text-[11px] text-[#3DB8A8] hover:bg-[#3DB8A8]/22 cursor-pointer"
                              >
                                {pid}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  ) : (
                    <p className="mt-2 text-[11px] text-[#7D8599]">
                      Hand-entered notation event (synthesized via TempoMap during A/B playback).
                    </p>
                  )}
                </div>
              </>
            ) : (
              <div className="rounded-lg border border-dashed border-[#2A2F3D] bg-[#101217] p-5 text-center">
                <Sparkles className="mx-auto h-5 w-5 text-[#E5A93C]" />
                <p className="mt-2 text-xs font-medium text-[#FCFBF7]">
                  Click any engraved note on the grand staff
                </p>
                <p className="mt-1 text-[11px] text-[#7D8599]">
                  Inspect its canonical Score DOM xml:id, exact Layer 1 audio millisecond onset,
                  MIDI velocity, and confidence score.
                </p>
              </div>
            )}

            {/* Layer 0 Acoustic & Dual-Truth Summary */}
            <div className="rounded-lg border border-[#2A2F3D] bg-[#101217] p-3.5 text-[11px]">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-[#7D8599]">
                Dual-Truth Session Summary
              </div>
              <div className="mt-2.5 space-y-1.5 font-mono-tabular text-[#C8CDD9]">
                <div className="flex justify-between">
                  <span className="text-[#7D8599]">Engraved Score Notes</span>
                  <span>{totalScoreNotes}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-[#7D8599]">Layer 1 ML Events</span>
                  <span>{totalPerfNotes}</span>
                </div>
                {take && (
                  <>
                    <div className="flex justify-between">
                      <span className="text-[#7D8599]">Detected Piano A4</span>
                      <span className="text-[#E5A93C]">
                        {take.tuningAnalysis.detectedA4Hz.toFixed(1)} Hz (
                        {take.tuningAnalysis.centsOffsetFrom440 >= 0 ? '+' : ''}
                        {take.tuningAnalysis.centsOffsetFrom440.toFixed(1)}¢)
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-[#7D8599]">Capture Format</span>
                      <span>
                        {(take.sampleRateHz / 1000).toFixed(0)} kHz / {take.bitDepth}-bit FLAC
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-[#7D8599]">Noise / RT60</span>
                      <span>
                        {take.acousticProfile.noiseFloorDbfs.toFixed(0)} dBFS ·{' '}
                        {take.acousticProfile.estimatedRt60Sec?.toFixed(2) ?? '—'}s
                      </span>
                    </div>
                  </>
                )}
              </div>
            </div>
          </div>
        )}

        {inspectorTab === 'engraving' && (
          <div className="space-y-4" data-testid="engraving-inspector-panel">
            {/* SMuFL Typography */}
            <div className="space-y-2">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-[#8E96AA]">
                SMuFL Engraving Font
              </div>
              <div className="space-y-1.5">
                {SMUFL_FONTS.map((f) => {
                  const active = pageSetup.musicFont === f.id;
                  return (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => setMusicFont(f.id as SmuflFontName)}
                      className={`w-full rounded-md border px-3 py-2 text-left transition-colors cursor-pointer ${
                        active
                          ? 'border-[#E5A93C]/60 bg-[#212530] text-[#FCFBF7]'
                          : 'border-[#2A2F3D] bg-[#101217] text-[#C8CDD9] hover:border-[#3A4154]'
                      }`}
                    >
                      <div className="flex items-center justify-between text-xs font-semibold">
                        <span>{f.label}</span>
                        {active && (
                          <span className="rounded bg-[#E5A93C]/20 px-1.5 py-0.5 text-[9px] text-[#E5A93C] uppercase">
                            Active
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 text-[11px] text-[#7D8599]">{f.tagline}</div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Physical Rastral Gauge */}
            <div className="space-y-2">
              <div className="flex items-center justify-between text-[10px] font-semibold uppercase tracking-wider text-[#8E96AA]">
                <span>Rastral Staff Gauge</span>
                <span className="font-mono-tabular text-[#E5A93C]">
                  unit {pageSetup.verovioUnit}
                </span>
              </div>
              <div className="grid grid-cols-3 gap-1.5">
                {RASTRAL_PRESETS.map((r) => {
                  const active = Math.abs(pageSetup.verovioUnit - r.verovioUnit) < 0.05;
                  return (
                    <button
                      key={r.id}
                      type="button"
                      onClick={() => setRastralUnit(r.verovioUnit)}
                      className={`rounded-md border px-2 py-2 text-center transition-colors cursor-pointer ${
                        active
                          ? 'border-[#E5A93C]/60 bg-[#212530] text-[#FCFBF7]'
                          : 'border-[#2A2F3D] bg-[#101217] text-[#8E96AA] hover:text-[#E8EAF0]'
                      }`}
                    >
                      <div className="text-[11px] font-semibold capitalize">{r.id}</div>
                      <div className="mt-0.5 font-mono-tabular text-[10px] text-[#E5A93C]">
                        {r.staffHeightMm.toFixed(1)} mm
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Paper Preset & Facing Spread */}
            <div className="space-y-2">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-[#8E96AA]">
                Paper Format & View
              </div>
              <select
                value={pageSetup.paperSize === 'custom' ? 'letter' : pageSetup.paperSize}
                onChange={(e) =>
                  setPaperPreset(e.target.value as Exclude<PaperSizePreset, 'custom'>)
                }
                className="w-full rounded-md border border-[#2A2F3D] bg-[#101217] px-2.5 py-2 text-xs text-[#FCFBF7] focus:border-[#E5A93C] focus:outline-none"
              >
                {Object.values(PAPER_PRESETS).map((p) => (
                  <option key={p.id} value={p.id} className="bg-[#171A21]">
                    {p.label}
                  </option>
                ))}
              </select>

              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={() => setFacingPages(false)}
                  className={`rounded-md border py-1.5 text-xs font-medium cursor-pointer ${
                    !pageSetup.facingPagePreview
                      ? 'border-[#E5A93C]/60 bg-[#212530] text-[#FCFBF7]'
                      : 'border-[#2A2F3D] bg-[#101217] text-[#8E96AA]'
                  }`}
                >
                  Single Page
                </button>
                <button
                  type="button"
                  onClick={() => setFacingPages(true)}
                  className={`rounded-md border py-1.5 text-xs font-medium cursor-pointer ${
                    pageSetup.facingPagePreview
                      ? 'border-[#E5A93C]/60 bg-[#212530] text-[#FCFBF7]'
                      : 'border-[#2A2F3D] bg-[#101217] text-[#8E96AA]'
                  }`}
                >
                  Facing Spread
                </button>
              </div>
            </div>

            {/* Paper Surface Theme */}
            <div className="space-y-2">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-[#8E96AA]">
                Sheet Surface
              </div>
              <div className="grid grid-cols-3 gap-1.5">
                {(Object.keys(PAPER_SURFACES) as PaperSurfaceTheme[]).map((key) => {
                  const surf = PAPER_SURFACES[key];
                  const active = paperSurface === key;
                  return (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setPaperSurface(key)}
                      className={`flex flex-col items-center gap-1 rounded-md border py-2 text-[11px] cursor-pointer ${
                        active
                          ? 'border-[#E5A93C] bg-[#212530] text-[#FCFBF7]'
                          : 'border-[#2A2F3D] bg-[#101217] text-[#8E96AA]'
                      }`}
                    >
                      <span
                        className="h-4 w-6 rounded-sm border border-[#454D62]"
                        style={{ backgroundColor: surf.bg }}
                      />
                      <span className="capitalize">{key}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Editorial Text Font & Margins */}
            <div className="space-y-2">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-[#8E96AA]">
                Score Typography & Margins (mm)
              </div>
              <select
                value={pageSetup.textFont}
                onChange={(e) => setTextFont(e.target.value as ScoreTextFontName)}
                className="w-full rounded-md border border-[#2A2F3D] bg-[#101217] px-2.5 py-1.5 text-xs text-[#FCFBF7] focus:border-[#E5A93C] focus:outline-none"
              >
                <option value="Edwin">Edwin (Classic Publishing Serif)</option>
                <option value="EB Garamond">EB Garamond (Editorial Serif)</option>
                <option value="Noto Serif">Noto Serif (Archival)</option>
                <option value="Inter">Inter (Modern Lead-Sheet Sans)</option>
              </select>

              <div className="grid grid-cols-2 gap-2 pt-1">
                {(['top', 'bottom', 'left', 'right'] as const).map((side) => (
                  <label
                    key={side}
                    className="flex items-center justify-between rounded border border-[#2A2F3D] bg-[#101217] px-2 py-1 text-[11px]"
                  >
                    <span className="capitalize text-[#8E96AA]">{side}</span>
                    <input
                      type="number"
                      min={6}
                      max={35}
                      step={1}
                      value={pageSetup.marginsMm[side]}
                      onChange={(e) => updateMargins({ [side]: Number(e.target.value) || 14 })}
                      className="w-12 bg-transparent text-right font-mono-tabular text-[#FCFBF7] focus:outline-none"
                    />
                  </label>
                ))}
              </div>
            </div>

            {/* Print & Export Actions */}
            <div className="rounded-lg border border-[#2A2F3D] bg-[#101217] p-3 space-y-2">
              <div className="flex items-center justify-between text-[11px] font-mono-tabular text-[#8E96AA]">
                <span>
                  {pageSetup.widthMm} × {pageSetup.heightMm} mm · {pageCount} pages
                </span>
                <span className="text-[#3DB8A8]">{renderTimeMs.toFixed(1)} ms</span>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={onPrintPreview}
                  className="flex items-center justify-center gap-1.5 rounded-md border border-[#2A2F3D] bg-[#212530] py-2 text-xs font-medium text-[#FCFBF7] hover:bg-[#2B3040] cursor-pointer"
                >
                  <Printer className="h-3.5 w-3.5" />
                  <span>Print</span>
                </button>
                <button
                  type="button"
                  disabled={isExportingPdf}
                  onClick={onExportPdf}
                  className="flex items-center justify-center gap-1.5 rounded-md bg-[#E5A93C] py-2 text-xs font-semibold text-[#101217] hover:bg-[#EEB752] disabled:opacity-50 cursor-pointer"
                >
                  <Download className="h-3.5 w-3.5" />
                  <span>Vector PDF</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {inspectorTab === 'metadata' && (
          <div className="space-y-3" data-testid="metadata-inspector-panel">
            <div className="text-[10px] font-semibold uppercase tracking-wider text-[#8E96AA]">
              Publishing Header & Credits
            </div>

            {(
              [
                { key: 'title', label: 'Title', value: metadata.title },
                { key: 'subtitle', label: 'Subtitle / Movement', value: metadata.subtitle ?? '' },
                { key: 'composer', label: 'Composer', value: metadata.composer ?? '' },
                { key: 'opus', label: 'Opus / Catalog #', value: metadata.opus ?? '' },
                { key: 'tempoText', label: 'Tempo & Character', value: metadata.tempoText ?? '' },
                { key: 'copyright', label: 'Copyright Footer', value: metadata.copyright ?? '' },
              ] as const
            ).map((field) => (
              <label key={field.key} className="block space-y-1">
                <span className="text-[11px] text-[#8E96AA]">{field.label}</span>
                <input
                  type="text"
                  data-testid={`metadata-${field.key}`}
                  value={field.value}
                  onChange={(e) => updateMetadata({ [field.key]: e.target.value })}
                  className="w-full rounded-md border border-[#2A2F3D] bg-[#101217] px-2.5 py-1.5 text-xs text-[#FCFBF7] focus:border-[#E5A93C] focus:outline-none"
                />
              </label>
            ))}

            <label className="flex items-center justify-between rounded-md border border-[#2A2F3D] bg-[#101217] px-3 py-2 text-xs text-[#D5D9E4] cursor-pointer">
              <span>Show Recording Provenance</span>
              <input
                type="checkbox"
                checked={metadata.showRecordingProvenance}
                onChange={(e) => updateMetadata({ showRecordingProvenance: e.target.checked })}
                className="accent-[#E5A93C]"
              />
            </label>
          </div>
        )}
      </div>
    </aside>
  );
};
