import React, { useEffect, useState } from 'react';
import {
  Activity,
  AlertCircle,
  ArrowDown,
  ArrowUp,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  Download,
  Link2,
  Lock,
  Play,
  Plus,
  Printer,
  RefreshCw,
  Settings,
  Sliders,
  Sparkles,
  Trash2,
  Unlock,
  Wand2,
  X,
} from 'lucide-react';
import type {
  ArticulationType,
  DynamicMarking,
  MusicalityParams,
  NotatedDuration,
  PaperSizePreset,
  ScoreTextFontName,
  SmuflFontName,
  TimeSignature,
} from '@rubato/schema';
import { solveFitToPages } from '@/score-engine/fitToPages';
import {
  PAPER_PRESETS,
  PAPER_SURFACES,
  RASTRAL_PRESETS,
  SMUFL_FONTS,
  type PaperSurfaceTheme,
} from '@/score-engine/presets';
import { getActiveAudioTake, type NoteInspectionDetail } from '@/store/linkageIndex';
import {
  MAJOR_KEY_OPTIONS,
  MINOR_KEY_OPTIONS,
  TIME_SIGNATURE_DENOMINATORS,
  TIME_SIGNATURE_OPTIONS,
  clampTimeSigNumerator,
  decodeKeySigValue,
  decodeTimeSigValue,
  encodeKeySigValue,
  encodeTimeSigValue,
  getActiveKeySignatureAtMeasure,
  getActiveTimeSignatureAtMeasure,
} from '@/store/musicalityPresets';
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
  onAuditionPitch?: (midi: number, hand: 'RH' | 'LH') => void;
  onPlayFromNote?: (detail: NoteInspectionDetail) => void;
}

const MINI_PIANO_KEYS = Array.from({ length: 88 }, (_, i) => {
  const midi = 21 + i;
  const pc = midi % 12;
  const isBlack = [1, 3, 6, 8, 10].includes(pc);
  return { midi, isBlack };
});

const DURATION_BUTTONS: Array<{ id: NotatedDuration; label: string }> = [
  { id: '16th', label: '1/16' },
  { id: 'eighth', label: '1/8' },
  { id: 'quarter', label: '1/4' },
  { id: 'half', label: '1/2' },
  { id: 'whole', label: '1' },
];

const QUICK_DYNAMICS: DynamicMarking[] = ['pp', 'p', 'mp', 'mf', 'f', 'ff', 'sfz'];
const QUICK_ARTICULATIONS: Array<{ id: ArticulationType; label: string }> = [
  { id: 'staccato', label: 'Staccato' },
  { id: 'accent', label: 'Accent' },
  { id: 'tenuto', label: 'Tenuto' },
  { id: 'marcato', label: 'Marcato' },
];

export const RightInspector: React.FC<RightInspectorProps> = ({
  selectedDetail,
  totalScoreNotes,
  totalPerfNotes,
  pageCount,
  renderTimeMs,
  isExportingPdf,
  onExportPdf,
  onPrintPreview,
  onAuditionPitch,
  onPlayFromNote,
}) => {
  const inspectorTab = useStudioStore((s) => s.inspectorTab);
  const setInspectorTab = useStudioStore((s) => s.setInspectorTab);
  const activeProject = useStudioStore((s) => s.activeProject);
  const paperSurface = useStudioStore((s) => s.paperSurface);
  const setPaperSurface = useStudioStore((s) => s.setPaperSurface);
  const setSelectedNoteId = useStudioStore((s) => s.setSelectedNoteId);

  const nudgeSelectedNotePitch = useStudioStore((s) => s.nudgeSelectedNotePitch);
  const moveSelectedNoteStaff = useStudioStore((s) => s.moveSelectedNoteStaff);
  const flipSelectedNoteEnharmonic = useStudioStore((s) => s.flipSelectedNoteEnharmonic);
  const toggleSelectedNoteTie = useStudioStore((s) => s.toggleSelectedNoteTie);
  const setSelectedNoteDynamic = useStudioStore((s) => s.setSelectedNoteDynamic);
  const toggleSelectedNoteArticulation = useStudioStore((s) => s.toggleSelectedNoteArticulation);
  const toggleSelectedNoteSlur = useStudioStore((s) => s.toggleSelectedNoteSlur);
  const insertMeasureAfter = useStudioStore((s) => s.insertMeasureAfter);
  const deleteMeasure = useStudioStore((s) => s.deleteMeasure);
  const changeSelectedNoteDuration = useStudioStore((s) => s.changeSelectedNoteDuration);
  const deleteSelectedNote = useStudioStore((s) => s.deleteSelectedNote);
  const toggleMeasurePin = useStudioStore((s) => s.toggleMeasurePin);
  const toggleMeasureBreak = useStudioStore((s) => s.toggleMeasureBreak);

  const setMusicFont = useStudioStore((s) => s.setMusicFont);
  const setTextFont = useStudioStore((s) => s.setTextFont);
  const setPaperPreset = useStudioStore((s) => s.setPaperPreset);
  const setRastralUnit = useStudioStore((s) => s.setRastralUnit);
  const setFitToPages = useStudioStore((s) => s.setFitToPages);
  const setFacingPages = useStudioStore((s) => s.setFacingPages);
  const updateMargins = useStudioStore((s) => s.updateMargins);
  const updateMetadata = useStudioStore((s) => s.updateMetadata);
  const pushToast = useStudioStore((s) => s.pushToast);

  const updateMusicalityParams = useStudioStore((s) => s.updateMusicalityParams);
  const setKeySignatureOverride = useStudioStore((s) => s.setKeySignatureOverride);
  const setTimeSignatureOverride = useStudioStore((s) => s.setTimeSignatureOverride);
  const setMeasureKeySignature = useStudioStore((s) => s.setMeasureKeySignature);
  const setMeasureTimeSignature = useStudioStore((s) => s.setMeasureTimeSignature);
  const setMeasurePedal = useStudioStore((s) => s.setMeasurePedal);
  const requantizeUnlockedMeasures = useStudioStore((s) => s.requantizeUnlockedMeasures);
  const isRequantizing = useStudioStore((s) => s.isRequantizing);

  const copilotSettings = useStudioStore((s) => s.copilotSettings);
  const copilotPreservePlayedPitches = useStudioStore((s) => s.copilotPreservePlayedPitches);
  const setCopilotPreservePlayedPitches = useStudioStore((s) => s.setCopilotPreservePlayedPitches);
  const copilotError = useStudioStore((s) => s.copilotError);
  const clearCopilotError = useStudioStore((s) => s.clearCopilotError);
  const copilotSuggestions = useStudioStore((s) => s.copilotSuggestions);
  const copilotTargetStartMeasure = useStudioStore((s) => s.copilotTargetStartMeasure);
  const copilotTargetEndMeasure = useStudioStore((s) => s.copilotTargetEndMeasure);
  const copilotRejectedReasons = useStudioStore((s) => s.copilotRejectedReasons);
  const isCopilotBusy = useStudioStore((s) => s.isCopilotBusy);
  const setCopilotTargetRange = useStudioStore((s) => s.setCopilotTargetRange);
  const runCopilotPolish = useStudioStore((s) => s.runCopilotPolish);
  const askCopilot = useStudioStore((s) => s.askCopilot);
  const runOfflineCopilotCommand = useStudioStore((s) => s.runOfflineCopilotCommand);
  const cancelCopilotRequest = useStudioStore((s) => s.cancelCopilotRequest);
  const acceptCopilotSuggestion = useStudioStore((s) => s.acceptCopilotSuggestion);
  const acceptAllCopilotSuggestions = useStudioStore((s) => s.acceptAllCopilotSuggestions);
  const rejectCopilotSuggestion = useStudioStore((s) => s.rejectCopilotSuggestion);
  const clearCopilotSuggestions = useStudioStore((s) => s.clearCopilotSuggestions);
  const setSettingsModalOpen = useStudioStore((s) => s.setSettingsModalOpen);

  const [copilotPrompt, setCopilotPrompt] = useState('');
  const [copilotElapsedSec, setCopilotElapsedSec] = useState(0);
  const [showRejectedDetails, setShowRejectedDetails] = useState(false);

  useEffect(() => {
    if (!isCopilotBusy) {
      setCopilotElapsedSec(0);
      return;
    }
    const startedAt = Date.now();
    const timer = setInterval(() => {
      setCopilotElapsedSec(Math.floor((Date.now() - startedAt) / 1000));
    }, 500);
    return () => clearInterval(timer);
  }, [isCopilotBusy]);

  const score = activeProject.score;
  const pageSetup = score.pageSetup;
  const metadata = score.metadata;
  const take = getActiveAudioTake(activeProject.audioMeta);
  const mParams = activeProject.musicality?.params;
  const pinnedBarCount = activeProject.pinnedOverrides.pinnedMeasureNumbers.length;

  const activeMeter: TimeSignature = mParams?.timeSigOverride ??
    score.measures[0]?.timeSignature ?? { numerator: 4, denominator: 4 };
  const [customMeterNum, setCustomMeterNum] = useState<string>(String(activeMeter.numerator));
  const [customMeterDen, setCustomMeterDen] = useState<TimeSignature['denominator']>(
    activeMeter.denominator,
  );
  useEffect(() => {
    setCustomMeterNum(String(activeMeter.numerator));
    setCustomMeterDen(activeMeter.denominator);
  }, [activeMeter.numerator, activeMeter.denominator]);

  const encodedMeterOverride = encodeTimeSigValue(mParams?.timeSigOverride);
  const isCustomMeterOverride =
    mParams?.timeSigOverride != null &&
    !TIME_SIGNATURE_OPTIONS.some((o) => o.value === encodedMeterOverride);

  // Per-measure mid-song Key & Meter controls in the Note tab
  const totalMeasures = Math.max(1, score.measures.length);
  const [fallbackBarNumber, setFallbackBarNumber] = useState<number>(1);
  const activeBarNumber = Math.max(
    1,
    Math.min(totalMeasures, selectedDetail?.measure.measureNumber ?? fallbackBarNumber),
  );
  const activeBarMeasure =
    score.measures.find((m) => m.measureNumber === activeBarNumber) ?? score.measures[0];
  const barEffectiveKey = getActiveKeySignatureAtMeasure(score.measures, activeBarNumber);
  const barEffectiveMeter = getActiveTimeSignatureAtMeasure(score.measures, activeBarNumber);
  const barHasKeyChange = Boolean(activeBarNumber > 1 && activeBarMeasure?.keySignature != null);
  const barHasMeterChange = Boolean(activeBarNumber > 1 && activeBarMeasure?.timeSignature != null);
  const barPedalSpanner = score.spanners.find(
    (sp) => sp.kind === 'pedal' && sp.startMeasure === activeBarNumber,
  );
  const activeBarPedalStyle = barPedalSpanner ? (barPedalSpanner.pedalStyle ?? 'line') : null;

  const [barMeterNum, setBarMeterNum] = useState<string>(String(barEffectiveMeter.numerator));
  const [barMeterDen, setBarMeterDen] = useState<TimeSignature['denominator']>(
    barEffectiveMeter.denominator,
  );
  useEffect(() => {
    setBarMeterNum(String(barEffectiveMeter.numerator));
    setBarMeterDen(barEffectiveMeter.denominator);
  }, [activeBarNumber, barEffectiveMeter.numerator, barEffectiveMeter.denominator]);

  const tabs: Array<{ id: InspectorTab; label: string; icon: React.ReactNode }> = [
    { id: 'note', label: 'Note', icon: <Link2 className="h-3.5 w-3.5" /> },
    { id: 'musicality', label: 'Musicality', icon: <Wand2 className="h-3.5 w-3.5" /> },
    { id: 'engraving', label: 'Engrave', icon: <Sliders className="h-3.5 w-3.5" /> },
    { id: 'copilot', label: 'Copilot', icon: <Sparkles className="h-3.5 w-3.5" /> },
  ];

  const handleFitPages = (target: number) => {
    const rec = solveFitToPages(pageSetup, pageCount || 3, target);
    setRastralUnit(rec.verovioUnit);
    updateMargins(rec.marginsMm);
    setFitToPages(target);
    pushToast(
      'info',
      `Fit-to-${target}-pages solver applied`,
      `Rastral unit ${rec.verovioUnit} (${((8 * rec.verovioUnit) / 10).toFixed(1)} mm)`,
    );
  };

  return (
    <aside
      className="no-print flex w-[340px] shrink-0 flex-col border-l border-[#2A2F3D] bg-[#171A21]"
      data-testid="right-inspector"
    >
      {/* Inspector Tab Bar */}
      <div className="flex border-b border-[#2A2F3D] bg-[#14171E] px-1.5 pt-2">
        {tabs.map((t) => {
          const active = inspectorTab === t.id;
          return (
            <button
              key={t.id}
              type="button"
              data-testid={`inspector-tab-${t.id}`}
              onClick={() => setInspectorTab(t.id)}
              className={`flex flex-1 items-center justify-center gap-1 border-b-2 pb-2 text-[11px] font-medium transition-colors cursor-pointer ${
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
        {/* TAB 1: CANONICAL NOTE LINKAGE & DIRECT EDITING */}
        {inspectorTab === 'note' && (
          <div className="space-y-3.5" data-testid="note-inspector-panel">
            {selectedDetail ? (
              <>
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

                    <div className="flex flex-col items-end gap-1">
                      <button
                        type="button"
                        data-testid="pin-measure-btn"
                        onClick={() => toggleMeasurePin(selectedDetail.measure.measureNumber)}
                        title="Pin / lock measure (L) to protect edits during Layer 2 re-quantization"
                        className={`flex items-center gap-1 rounded border px-2 py-1 text-[10px] font-medium transition-colors cursor-pointer ${
                          selectedDetail.measure.userPinned
                            ? 'border-[#E5A93C]/60 bg-[#E5A93C]/18 text-[#E5A93C]'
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
                      {onPlayFromNote && (
                        <button
                          type="button"
                          data-testid="play-from-note-btn"
                          onClick={() => onPlayFromNote(selectedDetail)}
                          title="Seek to this note's exact onset and start playback (Alt+Click note)"
                          className="flex items-center gap-1 rounded border border-[#3DB8A8]/45 bg-[#3DB8A8]/14 px-2 py-0.5 text-[10px] font-semibold text-[#3DB8A8] hover:bg-[#3DB8A8]/24 cursor-pointer"
                        >
                          <Play className="h-2.5 w-2.5" />
                          <span>Play from Here</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Direct Note Manipulation Actions (M3 Undoable Commands) */}
                  <div className="mt-3 space-y-2 border-t border-[#212530] pt-3">
                    <div className="text-[10px] font-semibold uppercase tracking-wider text-[#7D8599]">
                      Direct Note Edit (Undoable)
                    </div>
                    <div className="grid grid-cols-4 gap-1 text-[11px]">
                      <button
                        type="button"
                        data-testid="edit-pitch-down-btn"
                        onClick={() => {
                          const m = nudgeSelectedNotePitch(-1);
                          if (m !== null) onAuditionPitch?.(m, selectedDetail.hand);
                        }}
                        title="Nudge down 1 semitone (↓)"
                        className="flex items-center justify-center gap-0.5 rounded border border-[#2A2F3D] bg-[#171A21] py-1 text-[#FCFBF7] hover:border-[#E5A93C]/60 cursor-pointer"
                      >
                        <ArrowDown className="h-3 w-3" />
                        <span>-1</span>
                      </button>
                      <button
                        type="button"
                        data-testid="edit-pitch-up-btn"
                        onClick={() => {
                          const m = nudgeSelectedNotePitch(1);
                          if (m !== null) onAuditionPitch?.(m, selectedDetail.hand);
                        }}
                        title="Nudge up 1 semitone (↑)"
                        className="flex items-center justify-center gap-0.5 rounded border border-[#2A2F3D] bg-[#171A21] py-1 text-[#FCFBF7] hover:border-[#E5A93C]/60 cursor-pointer"
                      >
                        <ArrowUp className="h-3 w-3" />
                        <span>+1</span>
                      </button>
                      <button
                        type="button"
                        data-testid="edit-staff-toggle-btn"
                        onClick={() =>
                          moveSelectedNoteStaff(selectedDetail.note.staff === 1 ? 2 : 1)
                        }
                        title="Move note across grand staff (Alt+↑ / Alt+↓)"
                        className="rounded border border-[#2A2F3D] bg-[#171A21] py-1 text-[#3DB8A8] hover:border-[#3DB8A8]/60 cursor-pointer"
                      >
                        → {selectedDetail.note.staff === 1 ? 'LH' : 'RH'}
                      </button>
                      <button
                        type="button"
                        data-testid="edit-enharmonic-btn"
                        onClick={flipSelectedNoteEnharmonic}
                        title="Flip enharmonic spelling (J)"
                        className="rounded border border-[#2A2F3D] bg-[#171A21] py-1 text-[#E5A93C] hover:border-[#E5A93C]/60 cursor-pointer"
                      >
                        ♯/♭
                      </button>
                    </div>

                    <div className="flex items-center gap-1">
                      {DURATION_BUTTONS.map((d) => (
                        <button
                          key={d.id}
                          type="button"
                          onClick={() => changeSelectedNoteDuration(d.id, selectedDetail.note.dots)}
                          className={`flex-1 rounded border py-1 font-mono-tabular text-[10px] cursor-pointer ${
                            selectedDetail.note.notatedDuration === d.id
                              ? 'border-[#E5A93C] bg-[#212530] text-[#E5A93C]'
                              : 'border-[#2A2F3D] bg-[#171A21] text-[#8E96AA] hover:text-[#FCFBF7]'
                          }`}
                        >
                          {d.label}
                        </button>
                      ))}
                      <button
                        type="button"
                        onClick={toggleSelectedNoteTie}
                        title="Toggle tie (T)"
                        className={`rounded border px-2 py-1 text-[10px] cursor-pointer ${
                          selectedDetail.note.tieStart
                            ? 'border-[#3DB8A8] bg-[#3DB8A8]/18 text-[#3DB8A8]'
                            : 'border-[#2A2F3D] bg-[#171A21] text-[#8E96AA]'
                        }`}
                      >
                        Tie
                      </button>
                      <button
                        type="button"
                        data-testid="edit-delete-note-btn"
                        onClick={deleteSelectedNote}
                        title="Delete note (Delete)"
                        className="rounded border border-[#E05263]/40 bg-[#171A21] p-1 text-[#E05263] hover:bg-[#E05263]/15 cursor-pointer"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>

                    {/* 1-Click Dynamics at Selected Note Onset */}
                    {(() => {
                      const activeDyn = selectedDetail.measure.dynamics.find(
                        (d) => Math.abs(d.onsetTick - selectedDetail.note.onsetTick) <= 10,
                      )?.marking;
                      const hasSlur = score.spanners.some(
                        (sp) => sp.kind === 'slur' && sp.startNoteId === selectedDetail.note.noteId,
                      );
                      return (
                        <div className="space-y-1.5 pt-1.5 border-t border-[#212530]">
                          <div className="flex items-center justify-between text-[10px] text-[#7D8599]">
                            <span className="uppercase tracking-wider">Dynamics</span>
                            {activeDyn && (
                              <span className="font-score-serif italic font-semibold text-[#E5A93C]">
                                {activeDyn}
                              </span>
                            )}
                          </div>
                          <div className="grid grid-cols-8 gap-1">
                            {QUICK_DYNAMICS.map((dyn) => (
                              <button
                                key={dyn}
                                type="button"
                                data-testid={`note-dynamic-${dyn}-btn`}
                                onClick={() => setSelectedNoteDynamic(dyn)}
                                className={`rounded border py-0.5 font-score-serif italic text-[10px] font-semibold cursor-pointer ${
                                  activeDyn === dyn
                                    ? 'border-[#E5A93C] bg-[#E5A93C]/20 text-[#E5A93C]'
                                    : 'border-[#2A2F3D] bg-[#171A21] text-[#D5D9E4] hover:border-[#3E465B]'
                                }`}
                              >
                                {dyn}
                              </button>
                            ))}
                            <button
                              type="button"
                              data-testid="note-dynamic-clear-btn"
                              disabled={!activeDyn}
                              onClick={() => setSelectedNoteDynamic(null)}
                              title="Clear dynamic at this beat"
                              className="rounded border border-[#E05263]/40 bg-[#E05263]/10 py-0.5 text-[9px] text-[#F4A1AC] hover:bg-[#E05263]/20 disabled:opacity-35 cursor-pointer"
                            >
                              ×
                            </button>
                          </div>

                          {/* 1-Click Articulations + Slur (S) */}
                          <div className="text-[10px] uppercase tracking-wider text-[#7D8599] pt-0.5">
                            Articulations &amp; Slur
                          </div>
                          <div className="grid grid-cols-5 gap-1">
                            {QUICK_ARTICULATIONS.map((art) => {
                              const active = selectedDetail.note.articulations.includes(art.id);
                              return (
                                <button
                                  key={art.id}
                                  type="button"
                                  data-testid={`note-artic-${art.id}-btn`}
                                  onClick={() => toggleSelectedNoteArticulation(art.id)}
                                  className={`rounded border py-1 text-[9px] font-medium cursor-pointer ${
                                    active
                                      ? 'border-[#3DB8A8] bg-[#3DB8A8]/18 text-[#3DB8A8]'
                                      : 'border-[#2A2F3D] bg-[#171A21] text-[#D5D9E4] hover:border-[#3E465B]'
                                  }`}
                                >
                                  {art.label}
                                </button>
                              );
                            })}
                            <button
                              type="button"
                              data-testid="note-slur-btn"
                              onClick={toggleSelectedNoteSlur}
                              title="Toggle slur to next note (S)"
                              className={`rounded border py-1 text-[9px] font-semibold cursor-pointer ${
                                hasSlur
                                  ? 'border-[#E5A93C] bg-[#E5A93C]/20 text-[#E5A93C]'
                                  : 'border-[#2A2F3D] bg-[#171A21] text-[#D5D9E4] hover:border-[#E5A93C]/60'
                              }`}
                            >
                              Slur (S)
                            </button>
                          </div>
                        </div>
                      );
                    })()}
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
                  </div>

                  {/* 88-Key Piano Key Echo */}
                  <div className="mt-3 border-t border-[#212530] pt-2.5">
                    <div className="mb-1 flex items-center justify-between text-[10px] text-[#7D8599]">
                      <span className="uppercase tracking-wider">88-Key Pitch Echo</span>
                      <span className="font-mono-tabular">A0 — C8</span>
                    </div>
                    <div className="flex h-5 items-end overflow-hidden rounded border border-[#2A2F3D] bg-[#0B0D11] p-0.5">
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
                    <div className="mt-2.5 space-y-2.5">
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

                      {selectedDetail.tiedPartnerNoteIds.length > 0 && (
                        <div className="border-t border-[#212530] pt-2">
                          <div className="text-[10px] text-[#7D8599] uppercase tracking-wider">
                            Tied Segments (1:N Linkage)
                          </div>
                          <div className="mt-1 flex flex-wrap gap-1.5">
                            {selectedDetail.tiedPartnerNoteIds.map((pid) => (
                              <button
                                key={pid}
                                type="button"
                                onClick={() => setSelectedNoteId(pid)}
                                className="rounded border border-[#3DB8A8]/40 bg-[#3DB8A8]/12 px-2 py-0.5 font-mono-tabular text-[11px] text-[#3DB8A8] cursor-pointer"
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
                      Hand-entered editorial note (synthesized via TempoMap during A/B playback).
                    </p>
                  )}
                </div>
              </>
            ) : (
              <div className="rounded-lg border border-dashed border-[#2A2F3D] bg-[#101217] p-5 text-center">
                <Sparkles className="mx-auto h-5 w-5 text-[#E5A93C]" />
                <p className="mt-2 text-xs font-medium text-[#FCFBF7]">
                  Click or drag any engraved note
                </p>
                <p className="mt-1 text-[11px] text-[#7D8599]">
                  Drag vertically to change pitch with instant grand-piano audition, or use arrows,
                  Alt+↑/↓, J, T, and L shortcuts.
                </p>
              </div>
            )}

            {/* Mid-Song Measure Key & Meter Card */}
            <div
              className="rounded-lg border border-[#2A2F3D] bg-[#101217] p-3 space-y-2.5"
              data-testid="measure-key-meter-card"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-[#8E96AA]">
                  <span>Measure {activeBarNumber} Key & Meter</span>
                  {(barHasKeyChange || barHasMeterChange) && (
                    <span
                      data-testid="measure-midchange-badge"
                      className="rounded bg-[#E5A93C]/18 px-1.5 py-0.5 text-[9px] font-semibold text-[#E5A93C]"
                    >
                      Change
                    </span>
                  )}
                </div>
                {!selectedDetail && (
                  <div className="flex items-center gap-1 text-[10px] text-[#8E96AA]">
                    <span>Bar</span>
                    <input
                      type="number"
                      min={1}
                      max={totalMeasures}
                      step={1}
                      aria-label="Target Measure Number"
                      data-testid="measure-bar-input"
                      value={activeBarNumber}
                      onChange={(e) =>
                        setFallbackBarNumber(
                          Math.max(1, Math.min(totalMeasures, Number(e.target.value) || 1)),
                        )
                      }
                      className="w-12 rounded border border-[#2A2F3D] bg-[#171A21] px-1 py-0.5 text-center font-mono-tabular text-[11px] text-[#FCFBF7]"
                    />
                  </div>
                )}
              </div>

              {/* Per-measure Key Signature */}
              <div className="flex items-center gap-1.5">
                <select
                  data-testid="measure-key-select"
                  aria-label={`Key Signature at Bar ${activeBarNumber}`}
                  value={encodeKeySigValue(barEffectiveKey)}
                  onChange={(e) => {
                    const ks = decodeKeySigValue(e.target.value);
                    if (!ks) return;
                    if (activeBarNumber === 1) {
                      void setKeySignatureOverride(ks, true);
                    } else {
                      setMeasureKeySignature(activeBarNumber, ks);
                    }
                  }}
                  className="flex-1 rounded border border-[#2A2F3D] bg-[#171A21] px-2 py-1 font-mono-tabular text-[11px] text-[#FCFBF7] focus:border-[#E5A93C] focus:outline-none cursor-pointer"
                >
                  <optgroup label="Major Keys">
                    {MAJOR_KEY_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </optgroup>
                  <optgroup label="Minor Keys">
                    {MINOR_KEY_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </optgroup>
                </select>
                {barHasKeyChange && (
                  <button
                    type="button"
                    data-testid="measure-key-clear-btn"
                    title={`Remove key change at Bar ${activeBarNumber}`}
                    onClick={() => setMeasureKeySignature(activeBarNumber, null)}
                    className="rounded border border-[#E05263]/40 bg-[#E05263]/10 px-2 py-1 text-[10px] font-medium text-[#F4A1AC] hover:bg-[#E05263]/20 cursor-pointer"
                  >
                    Clear
                  </button>
                )}
              </div>

              {/* Per-measure Time Signature (Preset + Independent Custom Top/Bottom) */}
              <div className="flex items-center gap-1.5">
                <input
                  type="number"
                  min={1}
                  max={32}
                  step={1}
                  aria-label={`Time Signature Numerator at Bar ${activeBarNumber}`}
                  data-testid="measure-meter-num-input"
                  value={barMeterNum}
                  onChange={(e) => setBarMeterNum(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      const num = clampTimeSigNumerator(Number(barMeterNum));
                      setBarMeterNum(String(num));
                      if (activeBarNumber === 1) {
                        void setTimeSignatureOverride(
                          { numerator: num, denominator: barMeterDen },
                          true,
                        );
                      } else {
                        setMeasureTimeSignature(activeBarNumber, {
                          numerator: num,
                          denominator: barMeterDen,
                        });
                      }
                    }
                  }}
                  className="w-14 rounded border border-[#2A2F3D] bg-[#171A21] px-1.5 py-1 text-center font-mono-tabular text-[11px] text-[#FCFBF7] focus:border-[#E5A93C] focus:outline-none"
                />
                <span className="font-mono-tabular text-xs font-semibold text-[#7D8599]">/</span>
                <select
                  aria-label={`Time Signature Denominator at Bar ${activeBarNumber}`}
                  data-testid="measure-meter-den-select"
                  value={barMeterDen}
                  onChange={(e) =>
                    setBarMeterDen(Number(e.target.value) as TimeSignature['denominator'])
                  }
                  className="w-14 rounded border border-[#2A2F3D] bg-[#171A21] px-1.5 py-1 text-center font-mono-tabular text-[11px] text-[#FCFBF7] focus:border-[#E5A93C] focus:outline-none cursor-pointer"
                >
                  {TIME_SIGNATURE_DENOMINATORS.map((d) => (
                    <option key={d} value={d}>
                      {d}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  data-testid="measure-meter-apply-btn"
                  onClick={() => {
                    const num = clampTimeSigNumerator(Number(barMeterNum));
                    setBarMeterNum(String(num));
                    if (activeBarNumber === 1) {
                      void setTimeSignatureOverride(
                        { numerator: num, denominator: barMeterDen },
                        true,
                      );
                    } else {
                      setMeasureTimeSignature(activeBarNumber, {
                        numerator: num,
                        denominator: barMeterDen,
                      });
                    }
                  }}
                  className="rounded border border-[#E5A93C]/45 bg-[#E5A93C]/15 px-2.5 py-1 text-[10px] font-semibold text-[#E5A93C] hover:bg-[#E5A93C]/25 cursor-pointer"
                >
                  Set
                </button>
                {barHasMeterChange && (
                  <button
                    type="button"
                    data-testid="measure-meter-clear-btn"
                    title={`Remove meter change at Bar ${activeBarNumber}`}
                    onClick={() => setMeasureTimeSignature(activeBarNumber, null)}
                    className="rounded border border-[#E05263]/40 bg-[#E05263]/10 px-2 py-1 text-[10px] font-medium text-[#F4A1AC] hover:bg-[#E05263]/20 cursor-pointer"
                  >
                    Clear
                  </button>
                )}
              </div>
              {/* Per-measure 1-Click Sustain Pedal Controls */}
              <div className="space-y-1.5 border-t border-[#212530] pt-2">
                <div className="flex items-center justify-between text-[10px] font-semibold uppercase tracking-wider text-[#8E96AA]">
                  <span>Pedal at Bar {activeBarNumber}</span>
                  {activeBarPedalStyle && (
                    <span className="font-mono-tabular text-[9px] text-[#3DB8A8]">
                      {activeBarPedalStyle === 'pedstar'
                        ? 'Ped. *'
                        : activeBarPedalStyle === 'altpedstar'
                          ? 'Ped. Line'
                          : 'Bracket'}
                    </span>
                  )}
                </div>
                <div className="grid grid-cols-4 gap-1">
                  {(
                    [
                      { id: 'pedstar', label: 'Ped. *' },
                      { id: 'line', label: 'Bracket' },
                      { id: 'altpedstar', label: 'Ped. Line' },
                    ] as const
                  ).map((opt) => {
                    const active = activeBarPedalStyle === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        data-testid={`measure-pedal-${opt.id}-btn`}
                        onClick={() => setMeasurePedal(activeBarNumber, opt.id)}
                        className={`rounded border py-1 text-[10px] font-medium transition-colors cursor-pointer ${
                          active
                            ? 'border-[#E5A93C] bg-[#E5A93C]/20 text-[#E5A93C]'
                            : 'border-[#2A2F3D] bg-[#171A21] text-[#D5D9E4] hover:border-[#3E465B] hover:text-[#FCFBF7]'
                        }`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                  <button
                    type="button"
                    data-testid="measure-pedal-clear-btn"
                    disabled={!activeBarPedalStyle}
                    onClick={() => setMeasurePedal(activeBarNumber, null)}
                    className="rounded border border-[#E05263]/40 bg-[#E05263]/10 py-1 text-[10px] font-medium text-[#F4A1AC] hover:bg-[#E05263]/20 disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer"
                  >
                    Clear
                  </button>
                </div>
              </div>

              {/* Insert / Delete Measure Controls */}
              <div className="grid grid-cols-2 gap-1.5 border-t border-[#212530] pt-2">
                <button
                  type="button"
                  data-testid="measure-insert-after-btn"
                  onClick={() => insertMeasureAfter(activeBarNumber)}
                  title={`Insert empty measure after Bar ${activeBarNumber}`}
                  className="flex items-center justify-center gap-1 rounded border border-[#2A2F3D] bg-[#171A21] py-1 text-[10px] font-medium text-[#D5D9E4] hover:border-[#3DB8A8] hover:text-[#3DB8A8] cursor-pointer"
                >
                  <Plus className="h-3 w-3" />
                  <span>+ Bar After {activeBarNumber}</span>
                </button>
                <button
                  type="button"
                  data-testid="measure-delete-btn"
                  disabled={totalMeasures <= 1}
                  onClick={() => deleteMeasure(activeBarNumber)}
                  title={`Delete Bar ${activeBarNumber}`}
                  className="flex items-center justify-center gap-1 rounded border border-[#E05263]/40 bg-[#E05263]/10 py-1 text-[10px] font-medium text-[#F4A1AC] hover:bg-[#E05263]/20 disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer"
                >
                  <Trash2 className="h-3 w-3" />
                  <span>Delete Bar {activeBarNumber}</span>
                </button>
              </div>
            </div>

            {/* Dual-Truth Summary */}
            <div className="rounded-lg border border-[#2A2F3D] bg-[#101217] p-3 text-[11px] font-mono-tabular text-[#C8CDD9] space-y-1">
              <div className="flex justify-between">
                <span className="text-[#7D8599]">Score / ML Events</span>
                <span>
                  {totalScoreNotes} / {totalPerfNotes}
                </span>
              </div>
              {take && (
                <div className="flex justify-between">
                  <span className="text-[#7D8599]">Detected Piano A4</span>
                  <span className="text-[#E5A93C]">
                    {take.tuningAnalysis.detectedA4Hz.toFixed(1)} Hz (
                    {take.tuningAnalysis.centsOffsetFrom440.toFixed(1)}¢)
                  </span>
                </div>
              )}
              <div className="flex justify-between">
                <span className="text-[#7D8599]">Pinned Bars Protected</span>
                <span className="text-[#3DB8A8]">{pinnedBarCount}</span>
              </div>
            </div>
          </div>
        )}

        {/* TAB 2: NON-DESTRUCTIVE LAYER 2 MUSICALITY INSPECTOR */}
        {inspectorTab === 'musicality' && mParams && (
          <div className="space-y-4" data-testid="musicality-inspector-panel">
            <div className="rounded-lg border border-[#3DB8A8]/30 bg-[#3DB8A8]/8 p-3 text-[11px] text-[#C8CDD9]">
              <div className="font-semibold text-[#3DB8A8]">
                Non-Destructive Layer 2 Interpretation
              </div>
              <p className="mt-0.5 text-[#8E96AA]">
                Layer 0 audio & Layer 1 ML events stay untouched. {pinnedBarCount} pinned bar(s)
                survive re-quantization byte-for-byte.
              </p>
            </div>

            {/* Key Signature & Time Signature (Presets + Independent Custom Numerator/Denominator) */}
            <div className="space-y-2.5 rounded-lg border border-[#2A2F3D] bg-[#101217] p-3">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-[#8E96AA]">
                Key & Time Signature
              </div>

              <div className="grid grid-cols-2 gap-2">
                <label className="space-y-1">
                  <span className="text-[11px] text-[#8E96AA]">Key Signature</span>
                  <select
                    data-testid="inspector-key-select"
                    aria-label="Musicality Key Signature"
                    value={encodeKeySigValue(mParams.keySigOverride)}
                    onChange={(e) => {
                      void setKeySignatureOverride(decodeKeySigValue(e.target.value), false);
                    }}
                    className="w-full rounded border border-[#2A2F3D] bg-[#171A21] px-2 py-1.5 text-xs text-[#FCFBF7]"
                  >
                    <option value="auto">Auto-Detect</option>
                    <optgroup label="Major Keys">
                      {MAJOR_KEY_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </optgroup>
                    <optgroup label="Minor Keys">
                      {MINOR_KEY_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </optgroup>
                  </select>
                </label>

                <label className="space-y-1">
                  <span className="text-[11px] text-[#8E96AA]">Time Signature</span>
                  <select
                    data-testid="inspector-meter-select"
                    aria-label="Musicality Time Signature"
                    value={encodedMeterOverride}
                    onChange={(e) => {
                      void setTimeSignatureOverride(decodeTimeSigValue(e.target.value), false);
                    }}
                    className="w-full rounded border border-[#2A2F3D] bg-[#171A21] px-2 py-1.5 font-mono-tabular text-xs text-[#FCFBF7]"
                  >
                    <option value="auto">Auto-Detect</option>
                    {TIME_SIGNATURE_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                    {isCustomMeterOverride && mParams.timeSigOverride && (
                      <option value={encodedMeterOverride}>
                        Custom ({mParams.timeSigOverride.numerator}/
                        {mParams.timeSigOverride.denominator})
                      </option>
                    )}
                  </select>
                </label>
              </div>

              {/* Independent Custom Meter (Top 1-32 / Bottom 1,2,4,8,16,32) */}
              <div className="space-y-1 pt-0.5">
                <div className="flex items-center justify-between text-[10px] text-[#8E96AA]">
                  <span>Custom Meter (Top 1–32 / Bottom)</span>
                </div>
                <div className="flex items-center gap-1.5">
                  <input
                    type="number"
                    min={1}
                    max={32}
                    step={1}
                    aria-label="Inspector Custom Meter Numerator"
                    data-testid="inspector-meter-num-input"
                    value={customMeterNum}
                    onChange={(e) => setCustomMeterNum(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        const num = clampTimeSigNumerator(Number(customMeterNum));
                        setCustomMeterNum(String(num));
                        void setTimeSignatureOverride(
                          { numerator: num, denominator: customMeterDen },
                          false,
                        );
                      }
                    }}
                    className="w-16 rounded border border-[#2A2F3D] bg-[#171A21] px-2 py-1 text-center font-mono-tabular text-xs text-[#FCFBF7] focus:border-[#E5A93C] focus:outline-none"
                  />
                  <span className="font-mono-tabular text-xs font-semibold text-[#7D8599]">/</span>
                  <select
                    aria-label="Inspector Custom Meter Denominator"
                    data-testid="inspector-meter-den-select"
                    value={customMeterDen}
                    onChange={(e) => {
                      const nextDen = Number(e.target.value) as TimeSignature['denominator'];
                      setCustomMeterDen(nextDen);
                      const num = clampTimeSigNumerator(Number(customMeterNum));
                      void setTimeSignatureOverride({ numerator: num, denominator: nextDen }, false);
                    }}
                    className="w-16 rounded border border-[#2A2F3D] bg-[#171A21] px-2 py-1 text-center font-mono-tabular text-xs text-[#FCFBF7] focus:border-[#E5A93C] focus:outline-none cursor-pointer"
                  >
                    {TIME_SIGNATURE_DENOMINATORS.map((d) => (
                      <option key={d} value={d}>
                        {d}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    data-testid="inspector-meter-apply-btn"
                    onClick={() => {
                      const num = clampTimeSigNumerator(Number(customMeterNum));
                      setCustomMeterNum(String(num));
                      void setTimeSignatureOverride(
                        { numerator: num, denominator: customMeterDen },
                        false,
                      );
                    }}
                    className="ml-auto rounded border border-[#E5A93C]/45 bg-[#E5A93C]/15 px-2.5 py-1 text-[11px] font-medium text-[#E5A93C] hover:bg-[#E5A93C]/25 cursor-pointer"
                  >
                    Set
                  </button>
                </div>
              </div>

              <p className="text-[10px] leading-relaxed text-[#7D8599]">
                Changing key or meter on the Canvas Toolbar applies immediately; here, click{' '}
                <span className="text-[#C8CDD9]">Apply to Unlocked Bars</span> to re-spell & re-bar
                while keeping pinned bars protected.
              </p>
            </div>

            {/* Confidence Sensitivity Slider */}
            <label className="block space-y-1.5">
              <div className="flex justify-between text-[11px]">
                <span className="text-[#8E96AA]">Ghost-Note Sensitivity</span>
                <span className="font-mono-tabular text-[#E5A93C]">
                  {Math.round(mParams.confidenceThreshold * 100)}%
                </span>
              </div>
              <input
                type="range"
                min={0.1}
                max={0.95}
                step={0.05}
                value={mParams.confidenceThreshold}
                onChange={(e) =>
                  updateMusicalityParams({ confidenceThreshold: Number(e.target.value) })
                }
                className="w-full accent-[#E5A93C]"
              />
            </label>

            {/* Quantization Grid & Rubato */}
            <div className="grid grid-cols-2 gap-2.5">
              <label className="space-y-1">
                <span className="text-[11px] text-[#8E96AA]">Quantize Grid</span>
                <select
                  value={String(mParams.minGridDivision)}
                  onChange={(e) =>
                    updateMusicalityParams({
                      minGridDivision:
                        e.target.value === 'auto'
                          ? 'auto'
                          : (Number(e.target.value) as 4 | 8 | 16 | 32),
                    })
                  }
                  className="w-full rounded border border-[#2A2F3D] bg-[#101217] px-2 py-1.5 text-xs text-[#FCFBF7]"
                >
                  <option value="auto">Auto Adaptive</option>
                  <option value="8">1/8 Grid</option>
                  <option value="16">1/16 Grid</option>
                  <option value="32">1/32 Grid</option>
                </select>
              </label>

              <label className="space-y-1">
                <span className="text-[11px] text-[#8E96AA]">Tempo Scale</span>
                <select
                  value={String(mParams.tempoScaleMultiplier)}
                  onChange={(e) =>
                    updateMusicalityParams({
                      tempoScaleMultiplier: Number(e.target.value) as 0.5 | 1 | 2,
                    })
                  }
                  className="w-full rounded border border-[#2A2F3D] bg-[#101217] px-2 py-1.5 font-mono-tabular text-xs text-[#FCFBF7]"
                >
                  <option value="0.5">÷2 Half-Time</option>
                  <option value="1">1× Normal</option>
                  <option value="2">×2 Double-Time</option>
                </select>
              </label>
            </div>

            <div className="grid grid-cols-2 gap-2 text-[11px]">
              <label className="flex items-center justify-between rounded border border-[#2A2F3D] bg-[#101217] px-2.5 py-1.5 cursor-pointer">
                <span>Triplets (3)</span>
                <input
                  type="checkbox"
                  checked={mParams.allowTriplets}
                  onChange={(e) => updateMusicalityParams({ allowTriplets: e.target.checked })}
                  className="accent-[#E5A93C]"
                />
              </label>
              <label className="flex items-center justify-between rounded border border-[#2A2F3D] bg-[#101217] px-2.5 py-1.5 cursor-pointer">
                <span>Cross-Staff</span>
                <input
                  type="checkbox"
                  checked={mParams.crossStaffBeaming}
                  onChange={(e) =>
                    updateMusicalityParams({ crossStaffBeaming: e.target.checked })
                  }
                  className="accent-[#E5A93C]"
                />
              </label>
            </div>

            {/* Hand Split Strategy + Bias */}
            <div className="space-y-2 rounded-lg border border-[#2A2F3D] bg-[#101217] p-3">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-[#8E96AA]">
                Hand Separation (LH / RH)
              </div>
              <select
                value={mParams.handSplitStrategy}
                onChange={(e) =>
                  updateMusicalityParams({
                    handSplitStrategy: e.target.value as MusicalityParams['handSplitStrategy'],
                  })
                }
                className="w-full rounded border border-[#2A2F3D] bg-[#171A21] px-2 py-1.5 text-xs text-[#FCFBF7]"
              >
                <option value="auto_smart">Smart Playable-Span Viterbi DP</option>
                <option value="fixed_split">Fixed Split Point (MIDI {mParams.handSplitCenterMidi})</option>
                <option value="manual">Manual Assignments Only</option>
              </select>

              <label className="block space-y-1">
                <div className="flex justify-between text-[10px] text-[#8E96AA]">
                  <span>Favor LH</span>
                  <span className="font-mono-tabular text-[#FCFBF7]">
                    Bias {mParams.handSplitBias.toFixed(2)}
                  </span>
                  <span>Favor RH</span>
                </div>
                <input
                  type="range"
                  min={-1}
                  max={1}
                  step={0.1}
                  value={mParams.handSplitBias}
                  onChange={(e) =>
                    updateMusicalityParams({ handSplitBias: Number(e.target.value) })
                  }
                  className="w-full accent-[#E5A93C]"
                />
              </label>
            </div>

            {/* Dynamics, Pedal & Chords */}
            <div className="grid grid-cols-2 gap-2.5">
              <label className="space-y-1">
                <span className="text-[11px] text-[#8E96AA]">Dynamics</span>
                <select
                  value={mParams.dynamicDensity}
                  onChange={(e) =>
                    updateMusicalityParams({
                      dynamicDensity: e.target.value as MusicalityParams['dynamicDensity'],
                    })
                  }
                  className="w-full rounded border border-[#2A2F3D] bg-[#101217] px-2 py-1.5 text-xs text-[#FCFBF7]"
                >
                  <option value="off">Off</option>
                  <option value="minimal">Minimal</option>
                  <option value="standard">Standard</option>
                  <option value="detailed">Detailed</option>
                </select>
              </label>

              <label className="space-y-1">
                <span className="text-[11px] text-[#8E96AA]">Pedal Style</span>
                <select
                  value={mParams.pedalNotationStyle}
                  onChange={(e) =>
                    updateMusicalityParams({
                      pedalNotationStyle: e.target.value as MusicalityParams['pedalNotationStyle'],
                    })
                  }
                  className="w-full rounded border border-[#2A2F3D] bg-[#101217] px-2 py-1.5 text-xs text-[#FCFBF7]"
                >
                  <option value="bracket">Modern Brackets</option>
                  <option value="ped_star">Classic Ped. *</option>
                  <option value="hidden">Hidden</option>
                </select>
              </label>
            </div>

            <label className="flex items-center justify-between rounded border border-[#2A2F3D] bg-[#101217] px-3 py-2 text-xs text-[#D5D9E4] cursor-pointer">
              <span>Show Offline Chord Symbols</span>
              <input
                type="checkbox"
                checked={mParams.showChordSymbols}
                onChange={(e) => updateMusicalityParams({ showChordSymbols: e.target.checked })}
                className="accent-[#E5A93C]"
              />
            </label>

            <button
              type="button"
              data-testid="requantize-unlocked-btn"
              disabled={isRequantizing}
              onClick={() => void requantizeUnlockedMeasures()}
              className="flex w-full items-center justify-center gap-2 rounded-md bg-[#E5A93C] py-2 text-xs font-semibold text-[#101217] hover:bg-[#EEB752] disabled:opacity-50 cursor-pointer"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${isRequantizing ? 'animate-spin' : ''}`} />
              <span>
                {isRequantizing
                  ? 'Re-quantizing…'
                  : `Apply to Unlocked Bars (Preserve ${pinnedBarCount} Pinned)`}
              </span>
            </button>
          </div>
        )}

        {/* TAB 3: ENGRAVING, FIT-TO-N-PAGES, BREAKS & METADATA */}
        {inspectorTab === 'engraving' && (
          <div className="space-y-4" data-testid="engraving-inspector-panel">
            {/* SMuFL Font */}
            <div className="space-y-1.5">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-[#8E96AA]">
                SMuFL Engraving Font
              </div>
              <div className="grid grid-cols-3 gap-1.5">
                {SMUFL_FONTS.map((f) => {
                  const active = pageSetup.musicFont === f.id;
                  return (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => setMusicFont(f.id as SmuflFontName)}
                      className={`rounded-md border py-1.5 text-xs font-semibold cursor-pointer ${
                        active
                          ? 'border-[#E5A93C] bg-[#212530] text-[#FCFBF7]'
                          : 'border-[#2A2F3D] bg-[#101217] text-[#8E96AA]'
                      }`}
                    >
                      {f.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Rastral & Fit to N Pages */}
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
                      className={`rounded-md border px-2 py-1.5 text-center cursor-pointer ${
                        active
                          ? 'border-[#E5A93C]/60 bg-[#212530] text-[#FCFBF7]'
                          : 'border-[#2A2F3D] bg-[#101217] text-[#8E96AA]'
                      }`}
                    >
                      <div className="text-[11px] font-semibold capitalize">{r.id}</div>
                      <div className="font-mono-tabular text-[10px] text-[#E5A93C]">
                        {r.staffHeightMm.toFixed(1)} mm
                      </div>
                    </button>
                  );
                })}
              </div>

              <div className="rounded-lg border border-[#2A2F3D] bg-[#101217] p-2.5 space-y-1.5">
                <div className="flex items-center justify-between text-[10px] text-[#8E96AA] uppercase tracking-wider">
                  <span>Fit to N Pages Solver</span>
                  <span className="font-mono-tabular text-[#FCFBF7]">Now {pageCount}p</span>
                </div>
                <div className="grid grid-cols-4 gap-1">
                  {[2, 3, 4, 5].map((n) => (
                    <button
                      key={n}
                      type="button"
                      data-testid={`fit-pages-${n}`}
                      onClick={() => handleFitPages(n)}
                      className={`rounded border py-1 font-mono-tabular text-[11px] cursor-pointer ${
                        pageSetup.fitToPages === n
                          ? 'border-[#E5A93C] bg-[#212530] text-[#E5A93C]'
                          : 'border-[#2A2F3D] bg-[#171A21] text-[#D5D9E4] hover:border-[#3E465B]'
                      }`}
                    >
                      {n}p
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* Paper, Spread & Surface */}
            <div className="space-y-2">
              <select
                value={pageSetup.paperSize === 'custom' ? 'letter' : pageSetup.paperSize}
                onChange={(e) =>
                  setPaperPreset(e.target.value as Exclude<PaperSizePreset, 'custom'>)
                }
                className="w-full rounded-md border border-[#2A2F3D] bg-[#101217] px-2.5 py-1.5 text-xs text-[#FCFBF7]"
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
                  className={`rounded border py-1 text-xs cursor-pointer ${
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
                  className={`rounded border py-1 text-xs cursor-pointer ${
                    pageSetup.facingPagePreview
                      ? 'border-[#E5A93C]/60 bg-[#212530] text-[#FCFBF7]'
                      : 'border-[#2A2F3D] bg-[#101217] text-[#8E96AA]'
                  }`}
                >
                  Facing Spread
                </button>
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
                      className={`flex items-center justify-center gap-1.5 rounded border py-1.5 text-[11px] cursor-pointer ${
                        active
                          ? 'border-[#E5A93C] bg-[#212530] text-[#FCFBF7]'
                          : 'border-[#2A2F3D] bg-[#101217] text-[#8E96AA]'
                      }`}
                    >
                      <span
                        className="h-3 w-3 rounded-xs border border-[#454D62]"
                        style={{ backgroundColor: surf.bg }}
                      />
                      <span className="capitalize">{key}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Manual System / Page Break Toggles for Active Measure */}
            {selectedDetail && selectedDetail.measure.measureNumber > 1 && (
              <div className="rounded-lg border border-[#2A2F3D] bg-[#101217] p-2.5 space-y-1.5">
                <div className="text-[10px] font-semibold uppercase tracking-wider text-[#8E96AA]">
                  Manual Breaks · Bar {selectedDetail.measure.measureNumber}
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  <button
                    type="button"
                    onClick={() =>
                      toggleMeasureBreak(selectedDetail.measure.measureNumber, 'system')
                    }
                    className={`rounded border py-1 text-[11px] cursor-pointer ${
                      selectedDetail.measure.systemBreakBefore
                        ? 'border-[#3DB8A8] bg-[#3DB8A8]/18 text-[#3DB8A8]'
                        : 'border-[#2A2F3D] bg-[#171A21] text-[#D5D9E4]'
                    }`}
                  >
                    System Break
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      toggleMeasureBreak(selectedDetail.measure.measureNumber, 'page')
                    }
                    className={`rounded border py-1 text-[11px] cursor-pointer ${
                      selectedDetail.measure.pageBreakBefore
                        ? 'border-[#3DB8A8] bg-[#3DB8A8]/18 text-[#3DB8A8]'
                        : 'border-[#2A2F3D] bg-[#171A21] text-[#D5D9E4]'
                    }`}
                  >
                    Page Break
                  </button>
                </div>
              </div>
            )}

            {/* Metadata Fields & Margins */}
            <div className="space-y-2 border-t border-[#212530] pt-3">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-[#8E96AA]">
                Publishing Metadata & Typography
              </div>
              <select
                value={pageSetup.textFont}
                onChange={(e) => setTextFont(e.target.value as ScoreTextFontName)}
                className="w-full rounded border border-[#2A2F3D] bg-[#101217] px-2.5 py-1.5 text-xs text-[#FCFBF7]"
              >
                <option value="Edwin">Edwin (Classic Publishing Serif)</option>
                <option value="EB Garamond">EB Garamond (Editorial Serif)</option>
                <option value="Noto Serif">Noto Serif (Archival)</option>
                <option value="Inter">Inter (Modern Lead-Sheet Sans)</option>
              </select>

              {(
                [
                  { key: 'title', label: 'Title', value: metadata.title },
                  { key: 'composer', label: 'Composer', value: metadata.composer ?? '' },
                  { key: 'tempoText', label: 'Tempo Text', value: metadata.tempoText ?? '' },
                  { key: 'copyright', label: 'Copyright', value: metadata.copyright ?? '' },
                ] as const
              ).map((field) => (
                <label key={field.key} className="block space-y-0.5">
                  <span className="text-[10px] text-[#8E96AA]">{field.label}</span>
                  <input
                    type="text"
                    data-testid={`metadata-${field.key}`}
                    value={field.value}
                    onChange={(e) => updateMetadata({ [field.key]: e.target.value })}
                    className="w-full rounded border border-[#2A2F3D] bg-[#101217] px-2 py-1 text-xs text-[#FCFBF7] focus:border-[#E5A93C] focus:outline-none"
                  />
                </label>
              ))}

              <div className="grid grid-cols-2 gap-1.5 pt-1">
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
                      value={pageSetup.marginsMm[side]}
                      onChange={(e) => updateMargins({ [side]: Number(e.target.value) || 14 })}
                      className="w-10 bg-transparent text-right font-mono-tabular text-[#FCFBF7] focus:outline-none"
                    />
                  </label>
                ))}
              </div>
            </div>

            <div className="rounded-lg border border-[#2A2F3D] bg-[#101217] p-3 space-y-2">
              <div className="flex items-center justify-between text-[11px] font-mono-tabular text-[#8E96AA]">
                <span>
                  {pageSetup.widthMm} × {pageSetup.heightMm} mm · {pageCount}p
                </span>
                <span className="text-[#3DB8A8]">{renderTimeMs.toFixed(1)} ms</span>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={onPrintPreview}
                  className="flex items-center justify-center gap-1.5 rounded-md border border-[#2A2F3D] bg-[#212530] py-1.5 text-xs font-medium text-[#FCFBF7] hover:bg-[#2B3040] cursor-pointer"
                >
                  <Printer className="h-3.5 w-3.5" />
                  <span>Print</span>
                </button>
                <button
                  type="button"
                  disabled={isExportingPdf}
                  onClick={onExportPdf}
                  className="flex items-center justify-center gap-1.5 rounded-md bg-[#E5A93C] py-1.5 text-xs font-semibold text-[#101217] hover:bg-[#EEB752] cursor-pointer"
                >
                  <Download className="h-3.5 w-3.5" />
                  <span>Vector PDF</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {/* TAB 4: OPTIONAL STAGE 3 LLM MUSICALITY COPILOT */}
        {inspectorTab === 'copilot' && (
          <div className="space-y-4" data-testid="copilot-inspector-panel">
            <div className="rounded-lg border border-[#2A2F3D] bg-[#101217] p-3.5 space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-1.5 text-xs font-semibold text-[#FCFBF7]">
                  <Sparkles className="h-3.5 w-3.5 text-[#E5A93C]" />
                  Musicality Copilot
                </span>
                <span
                  className={`rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase ${
                    copilotSettings.enabled
                      ? 'bg-[#3DB8A8]/18 text-[#3DB8A8]'
                      : 'bg-[#212530] text-[#8E96AA]'
                  }`}
                >
                  {copilotSettings.enabled ? copilotSettings.provider : 'Offline'}
                </span>
              </div>
              <p className="text-[11px] leading-relaxed text-[#8E96AA]">
                {copilotSettings.enabled
                  ? `Connected provider: ${copilotSettings.provider} (${copilotSettings.model || 'default'}). All edits arrive as reviewable Undo/Redo diff patches.`
                  : 'Use Offline Command Mode below at 0 ms, connect a Local LLM Server (Ollama / LM Studio / llama.cpp) or your own Tailscale GPU node, or paste a Gemini API key in Settings.'}
              </p>
              <button
                type="button"
                data-testid="copilot-configure-btn"
                onClick={() => setSettingsModalOpen(true)}
                className={`flex w-full items-center justify-center gap-1.5 rounded py-2 text-xs font-semibold transition-colors cursor-pointer ${
                  copilotSettings.enabled
                    ? 'border border-[#2A2F3D] bg-[#212530] text-[#FCFBF7] hover:border-[#E5A93C]/50'
                    : 'bg-[#E5A93C] text-[#101217] hover:bg-[#EEB752]'
                }`}
              >
                <Settings
                  className={`h-3.5 w-3.5 ${copilotSettings.enabled ? 'text-[#E5A93C]' : 'text-[#101217]'}`}
                />
                <span>
                  {copilotSettings.enabled
                    ? 'Configure Copilot & Tailscale GPU'
                    : 'Configure & Enable AI Refinement'}
                </span>
              </button>
            </div>

            {/* Preserve Played Pitches Guard (ON by default) */}
            <label className="flex items-start justify-between gap-2.5 rounded-lg border border-[#2A2F3D] bg-[#101217] p-3 cursor-pointer hover:border-[#3E465B]">
              <div className="space-y-0.5">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-[#FCFBF7]">
                  <span>Preserve Played Pitches</span>
                  {copilotPreservePlayedPitches && (
                    <span className="rounded bg-[#3DB8A8]/18 px-1.5 py-0.5 text-[9px] font-semibold uppercase text-[#3DB8A8]">
                      Locked
                    </span>
                  )}
                </div>
                <p className="text-[10px] leading-relaxed text-[#8E96AA]">
                  Keeps every played piano key untouched; allows enharmonic respelling, chords,
                  dynamics, slurs, hand splits &amp; mid-song key/meter.
                </p>
              </div>
              <input
                type="checkbox"
                data-testid="copilot-preserve-pitches-toggle"
                checked={copilotPreservePlayedPitches}
                onChange={(e) => setCopilotPreservePlayedPitches(e.target.checked)}
                className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[#E5A93C] cursor-pointer"
              />
            </label>

            {/* Target Measure Range Controls (leave blank for Auto from prompt / full song) */}
            <div
              data-testid="copilot-range-controls"
              className="rounded-lg border border-[#2A2F3D] bg-[#101217] p-2.5 space-y-2"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-[#8E96AA]">
                  Target Bars
                </span>
                {copilotTargetStartMeasure !== null || copilotTargetEndMeasure !== null ? (
                  <button
                    type="button"
                    data-testid="copilot-range-reset-btn"
                    onClick={() => setCopilotTargetRange(null, null)}
                    className="text-[10px] font-medium text-[#E5A93C] hover:underline cursor-pointer"
                  >
                    Reset to Auto
                  </button>
                ) : (
                  <span className="text-[10px] text-[#3DB8A8]">Auto (prompt / full song)</span>
                )}
              </div>
              <div className="flex items-center gap-1.5 text-[11px]">
                <label className="flex flex-1 items-center gap-1.5 rounded border border-[#2A2F3D] bg-[#171A21] px-2 py-1">
                  <span className="text-[10px] text-[#7D8599]">From</span>
                  <input
                    type="number"
                    min={1}
                    max={totalMeasures}
                    placeholder="1"
                    aria-label="Target start bar"
                    data-testid="copilot-start-measure-input"
                    value={copilotTargetStartMeasure ?? ''}
                    onChange={(e) => {
                      const raw = e.target.value.trim();
                      setCopilotTargetRange(
                        raw === '' ? null : Math.max(1, Math.min(totalMeasures, Number(raw))),
                        copilotTargetEndMeasure,
                      );
                    }}
                    className="w-full bg-transparent text-right font-mono-tabular text-xs text-[#FCFBF7] placeholder:text-[#4E566A] focus:outline-none"
                  />
                </label>
                <span className="text-[#666F84]">to</span>
                <label className="flex flex-1 items-center gap-1.5 rounded border border-[#2A2F3D] bg-[#171A21] px-2 py-1">
                  <span className="text-[10px] text-[#7D8599]">To</span>
                  <input
                    type="number"
                    min={1}
                    max={totalMeasures}
                    placeholder={String(totalMeasures)}
                    aria-label="Target end bar"
                    data-testid="copilot-end-measure-input"
                    value={copilotTargetEndMeasure ?? ''}
                    onChange={(e) => {
                      const raw = e.target.value.trim();
                      setCopilotTargetRange(
                        copilotTargetStartMeasure,
                        raw === '' ? null : Math.max(1, Math.min(totalMeasures, Number(raw))),
                      );
                    }}
                    className="w-full bg-transparent text-right font-mono-tabular text-xs text-[#FCFBF7] placeholder:text-[#4E566A] focus:outline-none"
                  />
                </label>
              </div>
              {totalMeasures > 20 && (
                <div className="flex items-center gap-1 text-[10px]">
                  <button
                    type="button"
                    onClick={() =>
                      setCopilotTargetRange(Math.max(1, totalMeasures - 99), totalMeasures)
                    }
                    className="rounded border border-[#2A2F3D] bg-[#171A21] px-1.5 py-0.5 text-[#8E96AA] hover:border-[#E5A93C]/50 hover:text-[#FCFBF7] cursor-pointer"
                  >
                    Last {Math.min(100, totalMeasures)} bars
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setCopilotTargetRange(Math.floor(totalMeasures / 2) + 1, totalMeasures)
                    }
                    className="rounded border border-[#2A2F3D] bg-[#171A21] px-1.5 py-0.5 text-[#8E96AA] hover:border-[#E5A93C]/50 hover:text-[#FCFBF7] cursor-pointer"
                  >
                    2nd Half
                  </button>
                </div>
              )}
            </div>

            {copilotError && (
              <div
                data-testid="copilot-error-banner"
                className="flex items-start gap-2 rounded-lg border border-[#E05263]/45 bg-[#E05263]/10 p-2.5 text-[11px] text-[#F8B4BD]"
              >
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#E05263]" />
                <div className="min-w-0 flex-1 break-words">{copilotError}</div>
                <button
                  type="button"
                  aria-label="Dismiss copilot error"
                  onClick={clearCopilotError}
                  className="text-[#F4A1AC] hover:text-[#FCFBF7] cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            )}

            {isCopilotBusy && (
              <div
                data-testid="copilot-busy-banner"
                className="space-y-1 rounded-lg border border-[#F0A84B]/45 bg-[#F0A84B]/10 px-3 py-2 text-[11px] text-[#F9D89C]"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <RefreshCw className="h-3.5 w-3.5 shrink-0 animate-spin text-[#E5A93C]" />
                    <span className="truncate font-mono-tabular">
                      Streaming from {copilotSettings.provider} ({copilotElapsedSec}s)…
                    </span>
                  </div>
                  <button
                    type="button"
                    data-testid="copilot-cancel-btn"
                    onClick={cancelCopilotRequest}
                    className="shrink-0 rounded border border-[#E05263]/60 bg-[#E05263]/20 px-2.5 py-0.5 text-[10px] font-semibold text-[#FCA5AF] hover:bg-[#E05263]/35 cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>
                <p className="text-[10px] leading-snug text-[#D8BE86]">
                  Local/reasoning models may take a moment on large scores; Cancel works anytime.
                </p>
              </div>
            )}

            <button
              type="button"
              data-testid="copilot-polish-btn"
              disabled={isCopilotBusy}
              onClick={() => void runCopilotPolish()}
              className="flex w-full items-center justify-center gap-2 rounded-md bg-[#E5A93C] py-2 text-xs font-semibold text-[#101217] hover:bg-[#EEB752] disabled:opacity-50 cursor-pointer"
            >
              <Sparkles className="h-3.5 w-3.5" />
              <span>
                {isCopilotBusy ? `Analyzing Phrase (${copilotElapsedSec}s)…` : 'Polish Musicality'}
              </span>
            </button>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                void askCopilot(copilotPrompt);
                setCopilotPrompt('');
              }}
              className="space-y-2"
            >
              <div className="flex items-center justify-between text-[10px]">
                <span
                  data-testid="copilot-mode-label"
                  className={`font-semibold uppercase tracking-wider ${
                    copilotSettings.enabled ? 'text-[#3DB8A8]' : 'text-[#E5A93C]'
                  }`}
                >
                  {copilotSettings.enabled
                    ? `Ask ${copilotSettings.provider} Copilot`
                    : 'Offline Command Mode (Instant · Zero LLM)'}
                </span>
              </div>
              <textarea
                rows={2}
                data-testid="copilot-prompt-input"
                value={copilotPrompt}
                onChange={(e) => setCopilotPrompt(e.target.value)}
                placeholder={
                  copilotSettings.enabled
                    ? 'Ask e.g. "Add pedal pause marks" or "Suggest jazz chord extensions"'
                    : 'Try e.g. "Add pedal pause marks", "Add a pedal symbol at the beginning", "Add mf at bar 2"'
                }
                className="w-full rounded-md border border-[#2A2F3D] bg-[#101217] p-2.5 text-xs text-[#FCFBF7] placeholder:text-[#666F84] focus:border-[#E5A93C] focus:outline-none"
              />
              {copilotSettings.enabled ? (
                <div className="flex items-center gap-1.5">
                  <button
                    type="submit"
                    data-testid="copilot-ask-submit-btn"
                    disabled={isCopilotBusy || !copilotPrompt.trim()}
                    className="flex-1 rounded-md border border-[#2A2F3D] bg-[#212530] py-1.5 text-xs font-medium text-[#FCFBF7] hover:bg-[#2B3040] disabled:opacity-40 cursor-pointer"
                  >
                    Generate Reviewable Diff Patch
                  </button>
                  <button
                    type="button"
                    data-testid="copilot-run-offline-btn"
                    disabled={!copilotPrompt.trim()}
                    onClick={() => {
                      runOfflineCopilotCommand(copilotPrompt);
                      setCopilotPrompt('');
                    }}
                    title="Execute pedal, dynamic, key, meter, tempo, or chord edits instantaneously (0 ms, no LLM)"
                    className="shrink-0 rounded-md border border-[#E5A93C]/45 bg-[#E5A93C]/12 px-2.5 py-1.5 text-[11px] font-semibold text-[#E5A93C] hover:bg-[#E5A93C]/22 disabled:opacity-40 cursor-pointer"
                  >
                    Run Instant Offline
                  </button>
                </div>
              ) : (
                <button
                  type="submit"
                  data-testid="copilot-ask-submit-btn"
                  disabled={isCopilotBusy || !copilotPrompt.trim()}
                  className="w-full rounded-md border border-[#2A2F3D] bg-[#212530] py-1.5 text-xs font-medium text-[#FCFBF7] hover:bg-[#2B3040] disabled:opacity-40 cursor-pointer"
                >
                  Run Offline Command (Reviewable Patch)
                </button>
              )}
            </form>

            {/* Safety Validator Skipped-Suggestions Transparency Line */}
            {copilotRejectedReasons.length > 0 && (
              <div
                data-testid="copilot-rejected-info"
                className="rounded-lg border border-[#F0A84B]/30 bg-[#F0A84B]/8 px-2.5 py-2 text-[11px] text-[#E6C78A]"
              >
                <button
                  type="button"
                  onClick={() => setShowRejectedDetails((v) => !v)}
                  className="flex w-full items-center justify-between gap-1.5 text-left cursor-pointer"
                >
                  <span>
                    {copilotSuggestions.length} suggestion
                    {copilotSuggestions.length === 1 ? '' : 's'} ready ({copilotRejectedReasons.length}{' '}
                    skipped by safety validator)
                  </span>
                  {showRejectedDetails ? (
                    <ChevronDown className="h-3.5 w-3.5 shrink-0" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5 shrink-0" />
                  )}
                </button>
                {showRejectedDetails && (
                  <ul className="mt-1.5 space-y-1 border-t border-[#F0A84B]/20 pt-1.5 font-mono-tabular text-[10px] text-[#C8CDD9]">
                    {copilotRejectedReasons.map((reason, idx) => (
                      <li key={`rej-${idx}`} className="break-words">
                        • {reason}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {/* Reviewable Diff Suggestion Cards */}
            {copilotSuggestions.length > 0 && (() => {
              const pendingCount = copilotSuggestions.filter((s) => s.status === 'pending').length;
              return (
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="text-[10px] font-semibold uppercase tracking-wider text-[#8E96AA]">
                      Proposed Score Diffs ({copilotSuggestions.length})
                    </div>
                    <div className="flex items-center gap-1">
                      {pendingCount > 1 && (
                        <button
                          type="button"
                          data-testid="copilot-accept-all-btn"
                          onClick={acceptAllCopilotSuggestions}
                          title={`Apply all ${pendingCount} pending suggestions in one reversible Undo step`}
                          className="flex items-center gap-1 rounded bg-[#3DB8A8] px-2 py-0.5 text-[10px] font-semibold text-[#101217] hover:bg-[#49C8B7] cursor-pointer"
                        >
                          <CheckCheck className="h-3 w-3" />
                          <span>Accept All ({pendingCount})</span>
                        </button>
                      )}
                      <button
                        type="button"
                        data-testid="copilot-clear-all-btn"
                        onClick={clearCopilotSuggestions}
                        title="Clear Copilot suggestions list"
                        className="rounded border border-[#2A2F3D] bg-[#212530] px-2 py-0.5 text-[10px] font-medium text-[#C8CDD9] hover:border-[#E05263]/50 hover:text-[#FCFBF7] cursor-pointer"
                      >
                        Clear
                      </button>
                    </div>
                  </div>
                  {copilotSuggestions.map((sug) => (
                    <div
                      key={sug.suggestionId}
                      data-testid={`copilot-suggestion-${sug.status}`}
                      className="rounded-lg border border-[#2A2F3D] bg-[#101217] p-3 space-y-2"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="text-xs font-semibold text-[#FCFBF7]">{sug.title}</div>
                        <span className="shrink-0 rounded bg-[#212530] px-1.5 py-0.5 font-mono-tabular text-[10px] text-[#E5A93C]">
                          Bars {sug.startMeasure}–{sug.endMeasure}
                        </span>
                      </div>
                      <p className="text-[11px] text-[#8E96AA]">{sug.rationale}</p>

                      {sug.status === 'pending' ? (
                        <div className="flex items-center gap-1.5 pt-1">
                          <button
                            type="button"
                            data-testid="copilot-accept-btn"
                            onClick={() => acceptCopilotSuggestion(sug.suggestionId)}
                            className="flex flex-1 items-center justify-center gap-1 rounded bg-[#3DB8A8] py-1 text-[11px] font-semibold text-[#101217] cursor-pointer"
                          >
                            <Check className="h-3 w-3" />
                            <span>Accept</span>
                          </button>
                          <button
                            type="button"
                            data-testid="copilot-reject-btn"
                            onClick={() => rejectCopilotSuggestion(sug.suggestionId)}
                            className="flex flex-1 items-center justify-center gap-1 rounded border border-[#2A2F3D] bg-[#212530] py-1 text-[11px] text-[#D5D9E4] cursor-pointer"
                          >
                            <X className="h-3 w-3" />
                            <span>Reject</span>
                          </button>
                        </div>
                      ) : (
                        <div className="text-[10px] font-semibold uppercase tracking-wider text-[#3DB8A8]">
                          {sug.status}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              );
            })()}
          </div>
        )}
      </div>
    </aside>
  );
};
