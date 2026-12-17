import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, X } from 'lucide-react';
import type { NotatedDuration, PitchStep } from '@rubato/schema';
import { PlaybackEngine, TimeMap, buildMeasureStartTickMap } from '@/audio-player';
import {
  buildProjectAudioUrl,
  fetchProjectPeaksApi,
  getPlatformBridge,
  getSystemDependenciesApi,
  saveBlobViaBridgeOrBrowser,
  type DependencyStatus,
} from '@/data/apiClient';
import { PianoRollCanvas } from '@/piano-roll';
import { InteractiveScoreView } from '@/score-engine/InteractiveScoreView';
import { useVerovio } from '@/score-engine/useVerovio';
import { exportSvgsToVectorPdf } from '@/score-engine/vectorPdfExport';
import {
  buildLinkageIndex,
  getActiveAudioTake,
  inspectNote,
  type NoteInspectionDetail,
} from '@/store/linkageIndex';
import { useStudioStore } from '@/store/useStudioStore';
import { WaveformCanvas } from '@/waveform';
import { CanvasToolbar } from './CanvasToolbar';
import { ExportHubModal } from './ExportHubModal';
import { LibraryView } from './LibraryView';
import { PrintScoreModal } from './PrintScoreModal';
import { RightInspector } from './RightInspector';
import { SettingsModal } from './SettingsModal';
import { SetupWizardModal, SKIP_DEP_PROMPT_KEY } from './SetupWizardModal';
import { ShortcutsModal } from './ShortcutsModal';
import { SnapshotsModal } from './SnapshotsModal';
import { StudioRecordView } from './StudioRecordView';
import { TopStudioBar } from './TopStudioBar';
import { TransportBar } from './TransportBar';

const DIGIT_TO_DURATION: Record<string, NotatedDuration> = {
  '1': '64th',
  '2': '32nd',
  '3': '16th',
  '4': 'eighth',
  '5': 'quarter',
  '6': 'half',
  '7': 'whole',
};

export const RubatoStudioApp: React.FC = () => {
  const mode = useStudioStore((s) => s.mode);
  const activeProject = useStudioStore((s) => s.activeProject);
  const backendConnected = useStudioStore((s) => s.backendConnected);
  const selectedNoteId = useStudioStore((s) => s.selectedNoteId);
  const hoveredNoteId = useStudioStore((s) => s.hoveredNoteId);
  const paperSurface = useStudioStore((s) => s.paperSurface);
  const zoom = useStudioStore((s) => s.zoom);
  const showConfidenceOverlay = useStudioStore((s) => s.showConfidenceOverlay);

  const showPianoRoll = useStudioStore((s) => s.showPianoRoll);
  const showSpectrogram = useStudioStore((s) => s.showSpectrogram);
  const beatWarpMode = useStudioStore((s) => s.beatWarpMode);
  const isPlaying = useStudioStore((s) => s.isPlaying);
  const currentTimeMs = useStudioStore((s) => s.currentTimeMs);
  const playbackRate = useStudioStore((s) => s.playbackRate);
  const abBlend = useStudioStore((s) => s.abBlend);
  const synthVolume = useStudioStore((s) => s.synthVolume);
  const loopEnabled = useStudioStore((s) => s.loopEnabled);
  const loopStartMs = useStudioStore((s) => s.loopStartMs);
  const loopEndMs = useStudioStore((s) => s.loopEndMs);
  const rhSolo = useStudioStore((s) => s.rhSolo);
  const rhMute = useStudioStore((s) => s.rhMute);
  const lhSolo = useStudioStore((s) => s.lhSolo);
  const lhMute = useStudioStore((s) => s.lhMute);
  const a4SyncEnabled = useStudioStore((s) => s.a4SyncEnabled);
  const followPlayhead = useStudioStore((s) => s.followPlayhead);
  const noteInputMode = useStudioStore((s) => s.noteInputMode);

  const exportHubOpen = useStudioStore((s) => s.exportHubOpen);
  const settingsModalOpen = useStudioStore((s) => s.settingsModalOpen);
  const snapshotsModalOpen = useStudioStore((s) => s.snapshotsModalOpen);
  const shortcutsModalOpen = useStudioStore((s) => s.shortcutsModalOpen);
  const setupWizardOpen = useStudioStore((s) => s.setupWizardOpen);
  const toast = useStudioStore((s) => s.toast);

  const setMode = useStudioStore((s) => s.setMode);
  const setZoom = useStudioStore((s) => s.setZoom);
  const setSelectedNoteId = useStudioStore((s) => s.setSelectedNoteId);
  const setHoveredNoteId = useStudioStore((s) => s.setHoveredNoteId);
  const setIsPlaying = useStudioStore((s) => s.setIsPlaying);
  const setCurrentTimeMs = useStudioStore((s) => s.setCurrentTimeMs);
  const setPlaybackRate = useStudioStore((s) => s.setPlaybackRate);
  const flipAbBlend = useStudioStore((s) => s.flipAbBlend);
  const setLoopEnabled = useStudioStore((s) => s.setLoopEnabled);
  const setLoopRange = useStudioStore((s) => s.setLoopRange);
  const togglePianoRoll = useStudioStore((s) => s.togglePianoRoll);
  const toggleSpectrogram = useStudioStore((s) => s.toggleSpectrogram);
  const toggleBeatWarpMode = useStudioStore((s) => s.toggleBeatWarpMode);
  const toggleNoteInputMode = useStudioStore((s) => s.toggleNoteInputMode);
  const setActiveDuration = useStudioStore((s) => s.setActiveDuration);
  const toggleActiveDot = useStudioStore((s) => s.toggleActiveDot);

  const nudgeSelectedNotePitch = useStudioStore((s) => s.nudgeSelectedNotePitch);
  const setNotePitchMidi = useStudioStore((s) => s.setNotePitchMidi);
  const moveSelectedNoteStaff = useStudioStore((s) => s.moveSelectedNoteStaff);
  const flipSelectedNoteEnharmonic = useStudioStore((s) => s.flipSelectedNoteEnharmonic);
  const toggleSelectedNoteTie = useStudioStore((s) => s.toggleSelectedNoteTie);
  const toggleSelectedNoteSlur = useStudioStore((s) => s.toggleSelectedNoteSlur);
  const deleteSelectedNote = useStudioStore((s) => s.deleteSelectedNote);
  const insertNoteAtCursor = useStudioStore((s) => s.insertNoteAtCursor);
  const toggleMeasurePin = useStudioStore((s) => s.toggleMeasurePin);
  const moveBeatAnchor = useStudioStore((s) => s.moveBeatAnchor);
  const updateMetadata = useStudioStore((s) => s.updateMetadata);
  const selectNextUncertainNote = useStudioStore((s) => s.selectNextUncertainNote);
  const undo = useStudioStore((s) => s.undo);
  const redo = useStudioStore((s) => s.redo);

  const setExportHubOpen = useStudioStore((s) => s.setExportHubOpen);
  const setSettingsModalOpen = useStudioStore((s) => s.setSettingsModalOpen);
  const setSnapshotsModalOpen = useStudioStore((s) => s.setSnapshotsModalOpen);
  const setShortcutsModalOpen = useStudioStore((s) => s.setShortcutsModalOpen);
  const setSetupWizardOpen = useStudioStore((s) => s.setSetupWizardOpen);
  const createNewProject = useStudioStore((s) => s.createNewProject);
  const saveActiveProjectToBackend = useStudioStore((s) => s.saveActiveProjectToBackend);
  const pushToast = useStudioStore((s) => s.pushToast);
  const dismissToast = useStudioStore((s) => s.dismissToast);
  const fetchProjectsFromBackend = useStudioStore((s) => s.fetchProjectsFromBackend);

  const [isExportingPdf, setIsExportingPdf] = useState(false);
  const [printModalOpen, setPrintModalOpen] = useState(false);
  const [realPeaks, setRealPeaks] = useState<Float32Array | null>(null);
  const [initialDepSnapshot, setInitialDepSnapshot] = useState<DependencyStatus[] | undefined>(
    undefined,
  );
  const depCheckRanRef = useRef(false);
  const [sharedViewport, setSharedViewport] = useState<{ scrollMs: number; pxPerSec: number }>({
    scrollMs: 0,
    pxPerSec: 96,
  });
  const [scrollToMeasureRequest, setScrollToMeasureRequest] = useState<{
    measureNumber: number;
    seq: number;
  } | null>(null);

  // Single hardware-clock PlaybackEngine synchronizing Original Audio + Grand Piano Synth.
  // Created & disposed inside useEffect (before dependent effects) so React 19 <StrictMode>
  // mount -> unmount -> remount always leaves engineRef.current pointing at a live engine.
  const engineRef = useRef<PlaybackEngine | null>(null);

  useEffect(() => {
    const engine = new PlaybackEngine();
    engineRef.current = engine;
    return () => {
      engine.dispose();
      if (engineRef.current === engine) {
        engineRef.current = null;
      }
    };
  }, []);

  // Non-blocking sync with local FastAPI backend if running
  useEffect(() => {
    void fetchProjectsFromBackend();
  }, [fetchProjectsFromBackend]);

  // First-run dependency check: only prompts if recommended engines are missing & user hasn't opted out
  useEffect(() => {
    if (!backendConnected || depCheckRanRef.current) return;
    depCheckRanRef.current = true;
    let skip = false;
    try {
      skip = window.localStorage?.getItem(SKIP_DEP_PROMPT_KEY) === '1';
    } catch {
      skip = false;
    }
    if (skip) return;
    void getSystemDependenciesApi()
      .then((res) => {
        if (!res.allRecommendedReady) {
          setInitialDepSnapshot(res.dependencies);
          setSetupWizardOpen(true);
        }
      })
      .catch(() => {
        // Silent if older backend doesn't expose /api/system/dependencies
      });
  }, [backendConnected, setSetupWizardOpen]);

  const activeTake = getActiveAudioTake(activeProject.audioMeta);
  const activeTakeId = activeTake?.takeId ?? null;

  // Reload PlaybackEngine whenever canonical project changes
  useEffect(() => {
    const engine = engineRef.current;
    if (!engine || engine.isDisposed()) return;
    engine.loadProject(activeProject);
  }, [activeProject]);

  // Stream real Layer 0 FLAC audio & RBPK peak pyramid from local backend into PlaybackEngine & WaveformCanvas
  useEffect(() => {
    if (!backendConnected || !activeTakeId) {
      setRealPeaks(null);
      return;
    }
    const engine = engineRef.current;
    if (!engine || engine.isDisposed()) return;

    let cancelled = false;
    const projectId = activeProject.manifest.projectId;
    const audioUrl = buildProjectAudioUrl(projectId, activeTakeId);

    void engine.loadAudioUrl(audioUrl).catch(() => {
      // Metadata-only fixtures without raw FLAC (or decode fallback) stay in Synth playback mode
    });

    fetchProjectPeaksApi(projectId, activeTakeId, 900)
      .then((peaks) => {
        if (!cancelled) setRealPeaks(peaks);
      })
      .catch(() => {
        if (!cancelled) setRealPeaks(null);
      });

    return () => {
      cancelled = true;
    };
  }, [backendConnected, activeProject.manifest.projectId, activeTakeId]);

  // Push transport / mixer settings to PlaybackEngine
  useEffect(() => {
    const engine = engineRef.current;
    if (!engine || engine.isDisposed()) return;
    engine.setPlaybackRate(playbackRate);
    engine.setAbBlend(abBlend);
    engine.setSynthGain(synthVolume);
    engine.setLoop(loopEnabled, loopStartMs, loopEndMs);
    engine.setRhSolo(rhSolo);
    engine.setRhMuted(rhMute);
    engine.setLhSolo(lhSolo);
    engine.setLhMuted(lhMute);
    engine.setTuneToRecording(a4SyncEnabled);
  }, [
    playbackRate,
    abBlend,
    synthVolume,
    loopEnabled,
    loopStartMs,
    loopEndMs,
    rhSolo,
    rhMute,
    lhSolo,
    lhMute,
    a4SyncEnabled,
  ]);

  const currentTimeMsRef = useRef(currentTimeMs);
  currentTimeMsRef.current = currentTimeMs;
  const wasPlayingRef = useRef(false);

  // Subscribe to PlaybackEngine play/pause/stop state.
  // ZERO 60 Hz Zustand updates during playback: playhead rendering runs imperatively via
  // stable getPlayheadMs() / getActiveScoreNoteIds() refs across Score, Transport, Waveform & Piano Roll.
  // Zustand currentTimeMs is only synced on pause, stop, seek, or playback end.
  useEffect(() => {
    const engine = engineRef.current;
    if (!engine || engine.isDisposed()) return;
    const unsub = engine.subscribe((st) => {
      const prevPlaying = wasPlayingRef.current;
      wasPlayingRef.current = st.isPlaying;
      setIsPlaying(st.isPlaying);
      if (prevPlaying && !st.isPlaying) {
        setCurrentTimeMs(st.currentTimeMs);
      }
    });
    return unsub;
  }, [setIsPlaying, setCurrentTimeMs]);

  const getPlayheadMs = useCallback(
    () => engineRef.current?.getCurrentTimeMs() ?? currentTimeMsRef.current,
    [],
  );

  const getActiveScoreNoteIds = useCallback((atMs?: number): readonly string[] => {
    const engine = engineRef.current;
    if (!engine || engine.isDisposed()) return [];
    const activeNotes = engine.getActiveNotes(atMs);
    if (activeNotes.length === 0) return [];
    const ids: string[] = [];
    for (const active of activeNotes) {
      for (const sid of active.scoreNoteIds) {
        ids.push(sid);
      }
    }
    return ids;
  }, []);

  const timeMap = useMemo(
    () =>
      TimeMap.fromScore(
        activeProject.score,
        activeProject.musicality?.tempoMap,
        activeProject.musicality?.tempoMap.nominalBpm ?? 68,
      ),
    [activeProject.score, activeProject.musicality?.tempoMap],
  );

  const playheadMeasureBeat = useMemo(
    () => timeMap.audioMsToMeasureBeat(currentTimeMs),
    [timeMap, currentTimeMs],
  );

  const scorePlayheadPos = useMemo(
    () =>
      mode === 'score'
        ? {
            measureNumber: playheadMeasureBeat.measureNumber,
            beat: playheadMeasureBeat.beat,
          }
        : null,
    [mode, playheadMeasureBeat.measureNumber, playheadMeasureBeat.beat],
  );

  const linkageIndex = useMemo(() => buildLinkageIndex(activeProject), [activeProject]);

  const selectedDetail = useMemo(
    () => inspectNote(linkageIndex, selectedNoteId),
    [linkageIndex, selectedNoteId],
  );

  const linkedPartnerNoteIds = useMemo(
    () => new Set(selectedDetail?.tiedPartnerNoteIds ?? []),
    [selectedDetail],
  );

  const handleAuditionPitch = useCallback((midi: number, hand: 'RH' | 'LH') => {
    engineRef.current?.auditionNote(midi, 82, 0.38, hand);
  }, []);

  const handleTogglePlay = useCallback(() => {
    const engine = engineRef.current;
    if (!engine) return;
    engine.togglePlay();
  }, []);

  const handleStop = useCallback(() => {
    const engine = engineRef.current;
    if (!engine) return;
    engine.stop();
    setCurrentTimeMs(0);
  }, [setCurrentTimeMs]);

  const handleSeekMs = useCallback(
    (ms: number) => {
      engineRef.current?.seekMs(ms);
      setCurrentTimeMs(ms);
    },
    [setCurrentTimeMs],
  );

  const handleJumpToMeasure = useCallback(
    (measureNumber: number) => {
      const total = Math.max(1, activeProject.score.measures.length);
      const clampedBar = Math.max(1, Math.min(total, Math.round(measureNumber)));
      const startTicks = buildMeasureStartTickMap(activeProject.score);
      const startTick = startTicks.get(clampedBar);
      const targetMs =
        startTick !== undefined
          ? timeMap.tickToAudioMs(startTick)
          : timeMap.measureBeatToAudioMs(clampedBar, 1);
      handleSeekMs(targetMs);
      setScrollToMeasureRequest((prev) => ({
        measureNumber: clampedBar,
        seq: (prev?.seq ?? 0) + 1,
      }));
    },
    [activeProject.score, timeMap, handleSeekMs],
  );

  const handlePlayFromMs = useCallback(
    (ms: number) => {
      const engine = engineRef.current;
      if (!engine) return;
      engine.seekMs(ms);
      setCurrentTimeMs(ms);
      engine.play();
    },
    [setCurrentTimeMs],
  );

  const handlePlayFromNote = useCallback(
    (detail: NoteInspectionDetail) => {
      const onsetMs =
        detail.primaryPerfNote?.onsetMs ??
        timeMap.measureBeatToAudioMs(
          detail.measure.measureNumber,
          1 + detail.note.onsetTick / (activeProject.score.ppq || 960),
        );
      handlePlayFromMs(onsetMs);
    },
    [timeMap, activeProject.score.ppq, handlePlayFromMs],
  );

  const handleSelectScoreNote = useCallback(
    (noteId: string | null) => {
      setSelectedNoteId(noteId);
      if (!noteId) return;
      const detail = inspectNote(linkageIndex, noteId);
      if (detail?.primaryPerfNote) {
        engineRef.current?.seekMs(detail.primaryPerfNote.onsetMs);
        setCurrentTimeMs(detail.primaryPerfNote.onsetMs);
      }
    },
    [linkageIndex, setSelectedNoteId, setCurrentTimeMs],
  );

  // Unified Studio Keyboard Shortcuts (MuseScore / Dorico / DAW muscle memory)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      // Only suppress shortcuts inside text-editing controls — never block Space / B
      // when focus lingers on a range slider (Mic/Synth crossfader, Volume) or checkbox.
      const isNonTextInput =
        target?.tagName === 'INPUT' &&
        ['range', 'checkbox', 'radio', 'button', 'color'].includes(
          ((target as HTMLInputElement).type || '').toLowerCase(),
        );
      if (
        target &&
        !isNonTextInput &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }

      const mod = e.metaKey || e.ctrlKey;

      // Help / Keyboard Shortcuts Cheat Sheet (?)
      if (e.key === '?' && !mod && !e.altKey) {
        e.preventDefault();
        setShortcutsModalOpen(!shortcutsModalOpen);
        return;
      }

      // Immediate Save (Ctrl/Cmd + S)
      if (mod && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void saveActiveProjectToBackend().then((ok) => {
          if (ok) pushToast('success', 'Saved project to .pscribe storage');
        });
        return;
      }

      // Print Score Dialog (Ctrl/Cmd + P)
      if (mod && !e.altKey && e.key.toLowerCase() === 'p') {
        e.preventDefault();
        setPrintModalOpen(true);
        return;
      }

      // Close open modals on Escape first
      if (e.key === 'Escape') {
        if (printModalOpen) {
          setPrintModalOpen(false);
          return;
        }
        if (shortcutsModalOpen) {
          setShortcutsModalOpen(false);
          return;
        }
        if (snapshotsModalOpen) {
          setSnapshotsModalOpen(false);
          return;
        }
        if (exportHubOpen) {
          setExportHubOpen(false);
          return;
        }
        if (settingsModalOpen) {
          setSettingsModalOpen(false);
          return;
        }
      }

      // Undo / Redo
      if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
        return;
      }

      // Loop toggle (Cmd/Ctrl + L)
      if (mod && e.key.toLowerCase() === 'l') {
        e.preventDefault();
        setLoopEnabled(!loopEnabled);
        return;
      }

      // Transport Play/Pause (Space)
      if (e.code === 'Space' && (mode === 'score' || mode === 'engrave')) {
        e.preventDefault();
        handleTogglePlay();
        return;
      }

      if (mode !== 'score' && mode !== 'engrave') return;

      // Guided Confidence Audit (Tab / Shift+Tab)
      if (e.key === 'Tab') {
        e.preventDefault();
        selectNextUncertainNote(e.shiftKey ? -1 : 1);
        return;
      }

      if (e.key === 'Escape') {
        if (noteInputMode) {
          toggleNoteInputMode();
          return;
        }
        setSelectedNoteId(null);
        return;
      }

      // Pitch nudge / Octave shift / Move Staff LH<->RH
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        if (!selectedNoteId) return;
        e.preventDefault();
        const dir = e.key === 'ArrowUp' ? 1 : -1;
        if (e.altKey) {
          moveSelectedNoteStaff(dir > 0 ? 1 : 2);
        } else {
          const delta = mod ? dir * 12 : dir;
          const nextMidi = nudgeSelectedNotePitch(delta);
          if (nextMidi !== null) {
            handleAuditionPitch(nextMidi, selectedDetail?.hand ?? 'RH');
          }
        }
        return;
      }

      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (selectedNoteId) {
          e.preventDefault();
          deleteSelectedNote();
        }
        return;
      }

      // Speed controls [ / ]
      if (e.key === '[') {
        setPlaybackRate(playbackRate - 0.1);
        return;
      }
      if (e.key === ']') {
        setPlaybackRate(playbackRate + 0.1);
        return;
      }

      // Spectrogram (Shift+S)
      if (e.shiftKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        toggleSpectrogram();
        return;
      }

      // Ctrl/Cmd + B always flips Mic/Synth A/B blend (even when Note Input Mode is ON)
      if (mod && !e.altKey && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        flipAbBlend();
        return;
      }

      if (mod || e.altKey) return;

      const key = e.key.toLowerCase();

      // Note Input Mode pitch entry (A-G)
      if (noteInputMode && /^[a-g]$/.test(key)) {
        e.preventDefault();
        insertNoteAtCursor(key.toUpperCase() as PitchStep);
        return;
      }

      if (DIGIT_TO_DURATION[e.key]) {
        setActiveDuration(DIGIT_TO_DURATION[e.key]);
        return;
      }
      if (e.key === '.') {
        toggleActiveDot();
        return;
      }

      switch (key) {
        case 'b':
          flipAbBlend();
          break;
        case 'p':
          togglePianoRoll();
          break;
        case 'w':
          toggleBeatWarpMode();
          break;
        case 'n':
          toggleNoteInputMode();
          break;
        case 'j':
          flipSelectedNoteEnharmonic();
          break;
        case 't':
          toggleSelectedNoteTie();
          break;
        case 's':
          toggleSelectedNoteSlur();
          break;
        case 'l':
          if (selectedDetail) toggleMeasurePin(selectedDetail.measure.measureNumber);
          break;
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    mode,
    loopEnabled,
    playbackRate,
    selectedNoteId,
    selectedDetail,
    noteInputMode,
    printModalOpen,
    shortcutsModalOpen,
    snapshotsModalOpen,
    exportHubOpen,
    settingsModalOpen,
    setShortcutsModalOpen,
    setSnapshotsModalOpen,
    setExportHubOpen,
    setSettingsModalOpen,
    saveActiveProjectToBackend,
    pushToast,
    undo,
    redo,
    setLoopEnabled,
    handleTogglePlay,
    selectNextUncertainNote,
    setSelectedNoteId,
    moveSelectedNoteStaff,
    nudgeSelectedNotePitch,
    handleAuditionPitch,
    deleteSelectedNote,
    setPlaybackRate,
    toggleSpectrogram,
    insertNoteAtCursor,
    setActiveDuration,
    toggleActiveDot,
    flipAbBlend,
    togglePianoRoll,
    toggleBeatWarpMode,
    toggleNoteInputMode,
    flipSelectedNoteEnharmonic,
    toggleSelectedNoteTie,
    toggleSelectedNoteSlur,
    toggleMeasurePin,
  ]);

  // Live Verovio 6.x WASM Web Worker engraving
  const verovio = useVerovio(activeProject.score);

  const handleExportPdf = useCallback(async () => {
    if (verovio.pages.length === 0 || isExportingPdf) return;
    setIsExportingPdf(true);
    dismissToast();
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
      const pdfBlob = new Blob([new Uint8Array(result.bytes)], { type: 'application/pdf' });
      const saved = await saveBlobViaBridgeOrBrowser(pdfBlob, `${slug}.pdf`, [
        { name: 'Vector PDF', extensions: ['pdf'] },
      ]);
      if (saved.canceled) return;

      const kb = Math.round(result.bytes.byteLength / 1024);
      pushToast(
        'success',
        `Vector PDF exported (${result.pageCount} pages, ${kb} KB)`,
        saved.filePath ||
          `${result.widthMm} × ${result.heightMm} mm · ${activeProject.score.pageSetup.musicFont} SMuFL · ${result.exportTimeMs} ms`,
      );
    } catch (err) {
      pushToast(
        'error',
        'Vector PDF export failed',
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      setIsExportingPdf(false);
    }
  }, [
    verovio.pages,
    isExportingPdf,
    activeProject.score.pageSetup,
    activeProject.score.metadata,
    dismissToast,
    pushToast,
  ]);

  const handlePrintPreview = useCallback(() => {
    setPrintModalOpen(true);
  }, []);

  // Electron Desktop Native OS Menu & File-Open Bridge Subscription
  useEffect(() => {
    const bridge = getPlatformBridge();
    if (!bridge) return;

    const unsubMenu = bridge.onMenuAction?.((action) => {
      switch (action) {
        case 'new-song':
          void createNewProject('Untitled Piano Piece', 'Rubato Studio');
          break;
        case 'save':
          void saveActiveProjectToBackend().then((ok) => {
            if (ok) pushToast('success', 'Saved project to .pscribe storage');
          });
          break;
        case 'snapshots':
          setSnapshotsModalOpen(true);
          break;
        case 'export-pdf':
          void handleExportPdf();
          break;
        case 'print':
          handlePrintPreview();
          break;
        case 'shortcuts':
          setShortcutsModalOpen(true);
          break;
        case 'toggle-play':
          handleTogglePlay();
          break;
        case 'record':
          setMode('studio');
          break;
        case 'flip-ab':
          flipAbBlend();
          break;
        case 'toggle-roll':
          togglePianoRoll();
          break;
        case 'undo':
          undo();
          break;
        case 'redo':
          redo();
          break;
        case 'zoom-in':
          setZoom(zoom + 0.1);
          break;
        case 'zoom-out':
          setZoom(zoom - 0.1);
          break;
        case 'zoom-reset':
          setZoom(1.0);
          break;
      }
    });

    const unsubOpen = bridge.onOpenFile?.((payload) => {
      const fname = typeof payload === 'string' ? payload : payload.filename ?? payload.path ?? 'file';
      setExportHubOpen(true);
      pushToast('info', `Opened "${fname}"`, 'Ready to import via Export & Interop Hub');
    });

    return () => {
      unsubMenu?.();
      unsubOpen?.();
    };
  }, [
    createNewProject,
    saveActiveProjectToBackend,
    setSnapshotsModalOpen,
    handleExportPdf,
    handlePrintPreview,
    setShortcutsModalOpen,
    handleTogglePlay,
    setMode,
    flipAbBlend,
    togglePianoRoll,
    undo,
    redo,
    setZoom,
    zoom,
    setExportHubOpen,
    pushToast,
  ]);

  const showScoreWorkspace = mode === 'score' || mode === 'engrave';
  const detectedA4Hz =
    activeTake?.tuningAnalysis.detectedA4Hz ?? activeProject.performance?.a4HzUsed ?? 440;
  const totalDurationMs = activeTake?.durationMs ?? timeMap.getDurationMs();

  return (
    <div className="rubato-print-unclip flex h-screen w-screen flex-col overflow-hidden bg-[#101217] text-[#E8EAF0]">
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
        <div className="rubato-print-unclip flex min-h-0 flex-1 flex-col overflow-hidden">
          {/* M2/M3 Studio Transport Bar in Score & Edit Mode */}
          {mode === 'score' && (
            <TransportBar
              timeMap={timeMap}
              totalMeasures={activeProject.score.measures.length}
              detectedA4Hz={detectedA4Hz}
              getPlayheadMs={getPlayheadMs}
              onTogglePlay={handleTogglePlay}
              onStop={handleStop}
              onJumpToMeasure={handleJumpToMeasure}
            />
          )}

          <div className="rubato-print-unclip flex min-h-0 flex-1 overflow-hidden">
            {/* Primary Tri-Linked Canvas Column */}
            <div className="rubato-print-unclip flex min-w-0 flex-1 flex-col overflow-hidden">
              <CanvasToolbar
                pageCount={verovio.pageCount}
                renderTimeMs={verovio.renderTimeMs}
                compileMs={verovio.compileMs}
                verovioVersion={verovio.verovioVersion}
                isRendering={verovio.isRendering}
                uncertainCount={linkageIndex.uncertainNoteIds.length}
                focusedMeasureNumber={
                  selectedDetail?.measure.measureNumber ??
                  playheadMeasureBeat.measureNumber ??
                  1
                }
              />

              {/* Clear Amber Status Banner when Note Input Mode is active */}
              {noteInputMode && (
                <div
                  data-testid="note-input-banner"
                  className="no-print flex shrink-0 items-center justify-between gap-3 border-b border-amber-500/30 bg-amber-500/12 px-4 py-1.5 text-[11px] font-medium text-amber-200"
                >
                  <div className="flex items-center gap-2">
                    <span className="inline-block h-2 w-2 rounded-full bg-amber-400" />
                    <span>
                      Note Input ON — A–G insert notes · Press Esc or N to exit · Ctrl+B flips
                      Mic/Synth
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={toggleNoteInputMode}
                    data-testid="note-input-exit-btn"
                    className="rounded border border-amber-400/40 bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-100 transition hover:bg-amber-500/25"
                  >
                    Exit (Esc)
                  </button>
                </div>
              )}

              {/* Tri-Linked Waveform & Beat-Warp Strip (Score & Edit Mode) */}
              {mode === 'score' && (
                <div
                  className="no-print shrink-0 border-b border-[#2A2F3D] bg-[#0D0F14]"
                  data-testid="waveform-strip"
                >
                  <WaveformCanvas
                    peaks={realPeaks}
                    performance={activeProject.performance}
                    tempoMap={activeProject.musicality?.tempoMap}
                    durationMs={totalDurationMs}
                    audioDurationMs={activeTake?.durationMs}
                    currentTimeMs={currentTimeMs}
                    getPlayheadMs={getPlayheadMs}
                    isPlaying={isPlaying}
                    beatWarpMode={beatWarpMode}
                    loopEnabled={loopEnabled}
                    loopStartMs={loopStartMs}
                    loopEndMs={loopEndMs}
                    scrollMs={sharedViewport.scrollMs}
                    pxPerSec={sharedViewport.pxPerSec}
                    height={74}
                    onSeekMs={handleSeekMs}
                    onMoveBeatAnchor={(anchorIndex, newMs) => moveBeatAnchor(anchorIndex, newMs)}
                    onChangeLoop={(startMs, endMs) => setLoopRange(startMs, endMs)}
                  />
                </div>
              )}

              {verovio.error && (
                <div className="mx-6 mt-3 rounded-md border border-[#E05263]/40 bg-[#E05263]/10 px-4 py-2 text-xs text-[#F4A1AC]">
                  Engraving error: {verovio.error}
                </div>
              )}

              {/* Primary Engraved Sheet Music Viewport */}
              <main className="rubato-print-unclip min-h-0 flex-1 overflow-auto bg-[#0D0F14]">
                <InteractiveScoreView
                  score={activeProject.score}
                  pages={verovio.pages}
                  isRendering={verovio.isRendering}
                  paperSurface={paperSurface}
                  zoom={zoom}
                  facingPages={activeProject.score.pageSetup.facingPagePreview}
                  showConfidenceOverlay={showConfidenceOverlay}
                  inlineMetadataEditing={mode === 'engrave'}
                  selectedNoteId={selectedNoteId}
                  hoveredNoteId={hoveredNoteId}
                  playheadPos={scorePlayheadPos}
                  currentTimeMs={mode === 'score' ? currentTimeMs : undefined}
                  showPlayhead={mode === 'score'}
                  getPlayheadMs={getPlayheadMs}
                  getActiveScoreNoteIds={getActiveScoreNoteIds}
                  timeMap={timeMap}
                  isPlaying={isPlaying}
                  followPlayhead={followPlayhead}
                  scrollToMeasureRequest={scrollToMeasureRequest}
                  noteLookup={linkageIndex.noteById}
                  perfNoteLookup={linkageIndex.perfById}
                  linkedPartnerNoteIds={linkedPartnerNoteIds}
                  onSelectNote={handleSelectScoreNote}
                  onHoverNote={setHoveredNoteId}
                  onSeekMs={handleSeekMs}
                  onPlayFromMs={handlePlayFromMs}
                  onCommitNotePitch={setNotePitchMidi}
                  onAuditionPitch={handleAuditionPitch}
                  onUpdateMetadata={updateMetadata}
                />
              </main>

              {/* Collapsible Tri-Linked Piano Roll & Spectrogram Drawer */}
              {mode === 'score' && showPianoRoll && (
                <div
                  className="no-print shrink-0 border-t border-[#2A2F3D] bg-[#0D0F14]"
                  data-testid="piano-roll-drawer"
                >
                  <PianoRollCanvas
                    performance={activeProject.performance}
                    musicality={activeProject.musicality}
                    score={activeProject.score}
                    timeMap={timeMap}
                    durationMs={totalDurationMs}
                    currentTimeMs={currentTimeMs}
                    getPlayheadMs={getPlayheadMs}
                    isPlaying={isPlaying}
                    selectedNoteId={selectedNoteId}
                    selectedPerfNoteId={selectedDetail?.primaryPerfNote?.perfNoteId ?? null}
                    confidenceThreshold={
                      activeProject.musicality?.params.confidenceThreshold ?? 0.78
                    }
                    showSpectrogram={showSpectrogram}
                    showVelocityLane={true}
                    loopEnabled={loopEnabled}
                    loopStartMs={loopStartMs}
                    loopEndMs={loopEndMs}
                    scrollMs={sharedViewport.scrollMs}
                    pxPerSec={sharedViewport.pxPerSec}
                    height={216}
                    onSelectNote={(sel) => {
                      const mappedScoreId =
                        sel.scoreNoteId ??
                        (sel.perfNoteId
                          ? linkageIndex.scoreNotesByPerfId.get(sel.perfNoteId)?.[0] ?? null
                          : null);
                      if (mappedScoreId) {
                        setSelectedNoteId(mappedScoreId);
                      }
                    }}
                    onChangeNotePitch={(chg) => {
                      const targetScoreId =
                        chg.scoreNoteId ??
                        (chg.perfNoteId
                          ? linkageIndex.scoreNotesByPerfId.get(chg.perfNoteId)?.[0] ?? null
                          : null);
                      if (targetScoreId) {
                        setNotePitchMidi(targetScoreId, chg.newPitchMidi);
                      }
                    }}
                    onSeekMs={handleSeekMs}
                    onAuditionNote={(midi, vel, hand) =>
                      engineRef.current?.auditionNote(midi, vel, 0.35, hand)
                    }
                    onToggleSpectrogram={() => toggleSpectrogram()}
                    onViewportChange={setSharedViewport}
                  />
                </div>
              )}
            </div>

            {/* Right Canonical Inspector, Musicality, Engraving & Copilot Panel */}
            <RightInspector
              selectedDetail={selectedDetail}
              totalScoreNotes={linkageIndex.totalScoreNotes}
              totalPerfNotes={linkageIndex.totalPerfNotes}
              pageCount={verovio.pageCount}
              renderTimeMs={verovio.renderTimeMs}
              isExportingPdf={isExportingPdf}
              onExportPdf={handleExportPdf}
              onPrintPreview={handlePrintPreview}
              onAuditionPitch={handleAuditionPitch}
              onPlayFromNote={handlePlayFromNote}
            />
          </div>
        </div>
      )}

      {/* Wave 18 Real Print Score Dialog (Direct Vector PDF Printing + Save as PDF) */}
      <PrintScoreModal
        open={printModalOpen}
        svgPages={verovio.pages}
        pageSetup={activeProject.score.pageSetup}
        metadata={activeProject.score.metadata}
        onClose={() => setPrintModalOpen(false)}
        onNotify={pushToast}
      />

      {/* M4 Unified Export & Import Hub Modal */}
      <ExportHubModal
        open={exportHubOpen}
        isExportingPdf={isExportingPdf}
        onClose={() => setExportHubOpen(false)}
        onExportPdf={handleExportPdf}
      />

      {/* M5 Engine, Tailscale GPU & Optional LLM Copilot Settings Modal */}
      <SettingsModal open={settingsModalOpen} onClose={() => setSettingsModalOpen(false)} />

      {/* Wave 8 Named Version Snapshots Modal */}
      <SnapshotsModal open={snapshotsModalOpen} onClose={() => setSnapshotsModalOpen(false)} />

      {/* Wave 8 Keyboard Shortcuts Cheat Sheet Modal (?) */}
      <ShortcutsModal open={shortcutsModalOpen} onClose={() => setShortcutsModalOpen(false)} />

      {/* Wave 8 Safe Allowlisted Dependency & Local AI Model Setup Wizard */}
      <SetupWizardModal
        open={setupWizardOpen}
        onClose={() => {
          setSetupWizardOpen(false);
          setInitialDepSnapshot(undefined);
        }}
        initialDependencies={initialDepSnapshot}
      />

      {/* Studio Notification Toast (bottom-center, non-blocking, clear of Piano Roll gutter & Inspector buttons) */}
      {toast && (
        <div
          data-testid="export-toast"
          className={`no-print pointer-events-none fixed bottom-4 left-1/2 -translate-x-1/2 z-50 flex items-start gap-2.5 rounded-lg border px-3.5 py-2.5 shadow-xl ${
            toast.kind === 'error'
              ? 'border-[#E05263]/50 bg-[#1F1519] text-[#F8B4BD]'
              : 'border-[#3DB8A8]/45 bg-[#171A21] text-[#FCFBF7]'
          }`}
        >
          <CheckCircle2
            className={`mt-0.5 h-4 w-4 shrink-0 ${
              toast.kind === 'error' ? 'text-[#E05263]' : 'text-[#3DB8A8]'
            }`}
          />
          <div className="text-xs">
            <div className="font-semibold">{toast.message}</div>
            {toast.detail && (
              <div className="mt-0.5 font-mono-tabular text-[11px] text-[#8E96AA]">
                {toast.detail}
              </div>
            )}
          </div>
          <button
            type="button"
            aria-label="Dismiss notification"
            onClick={dismissToast}
            className="pointer-events-auto ml-2 text-[#7D8599] hover:text-[#FCFBF7] cursor-pointer"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </div>
  );
};
