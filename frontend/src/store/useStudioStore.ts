import { create } from 'zustand';
import { immer } from 'zustand/middleware/immer';
import type {
  ArticulationType,
  CopilotSettings,
  CopilotSuggestion,
  DynamicMarking,
  KeySignature,
  MusicalityParams,
  NotatedDuration,
  PageMarginsMm,
  PaperSizePreset,
  ProjectBundle,
  ProjectSummary,
  ScoreMetadata,
  ScoreTextFontName,
  SmuflFontName,
  SpelledPitch,
  StaffNumber,
  TimeSignature,
  TranscriptionProviderSettings,
} from '@rubato/schema';
import {
  copilotAskApi,
  copilotPolishApi,
  createProjectApi,
  deleteProjectApi,
  getCopilotConfigApi,
  getProjectApi,
  listProjectsApi,
  requantizeProjectApi,
  updateCopilotConfigApi,
  updateProjectApi,
  type ArrangementMode,
} from '@/data/apiClient';
import { buildSummaryFromBundle, getBundledNocturneBundle } from '@/data/nocturneFixture';
import { PAPER_PRESETS, type PaperSurfaceTheme } from '@/score-engine/presets';
import {
  applyCopilotCommandsToBundle,
  computeDurationTicks,
  createChangeDurationCommand,
  createChangeNotePitchCommand,
  createClearMeasureTempoCommand,
  createCopilotPatchCommand,
  createDeleteMeasureCommand,
  createDeleteNoteCommand,
  createEditBeatAnchorCommand,
  createFlipEnharmonicCommand,
  createInsertMeasureAfterCommand,
  createInsertNoteCommand,
  createMoveNoteStaffCommand,
  createSetMeasureKeySignatureCommand,
  createSetMeasurePedalCommand,
  createSetMeasureTimeSignatureCommand,
  createSetNoteDynamicCommand,
  createSetTempoCommand,
  createToggleMeasureBreakCommand,
  createToggleNoteArticulationCommand,
  createToggleNoteSlurCommand,
  createTogglePinMeasureCommand,
  createToggleTieCommand,
  createUpdateMetadataCommand,
  createUpdateMusicalityParamsCommand,
  findNoteInBundle,
  midiToSpelledPitch,
  type PedalStyleKind,
  type SetTempoCommandOptions,
  type StudioCommand,
} from './commands';
import { buildLinkageIndex, formatKeySignature, spelledPitchToMidi } from './linkageIndex';
import {
  computeMeasureDurationTicks,
  respellPitchForKeySignature,
} from './musicalityPresets';
import { parseOfflineCopilotCommand } from './offlineCopilot';

export type StudioMode = 'library' | 'studio' | 'score' | 'engrave';
export type InspectorTab = 'note' | 'musicality' | 'engraving' | 'copilot';

export interface ToastNotice {
  id: number;
  kind: 'success' | 'info' | 'error';
  message: string;
  detail?: string;
}

interface StudioState {
  mode: StudioMode;
  inspectorTab: InspectorTab;
  projects: ProjectSummary[];
  projectCache: Record<string, ProjectBundle>;
  activeProject: ProjectBundle;
  backendConnected: boolean;
  backendStatusText: string;
  isSaving: boolean;
  lastSavedIso: string | null;

  // Selection & visual canvas state
  selectedNoteId: string | null;
  hoveredNoteId: string | null;
  paperSurface: PaperSurfaceTheme;
  zoom: number;
  showConfidenceOverlay: boolean;

  // M2/M3 Tri-linked workspace & playback state
  showPianoRoll: boolean;
  showSpectrogram: boolean;
  beatWarpMode: boolean;
  isPlaying: boolean;
  currentTimeMs: number;
  playbackRate: number;
  abBlend: number;
  synthVolume: number;
  loopEnabled: boolean;
  loopStartMs: number;
  loopEndMs: number;
  rhSolo: boolean;
  rhMute: boolean;
  lhSolo: boolean;
  lhMute: boolean;
  a4SyncEnabled: boolean;
  followPlayhead: boolean;

  // M3 Note input & Undo/Redo Command Stack
  noteInputMode: boolean;
  activeDuration: NotatedDuration;
  activeDots: 0 | 1 | 2;
  undoStack: StudioCommand[];
  redoStack: StudioCommand[];

  // M4/M5/M8 Modals, Library Search & Optional Copilot / Provider Settings
  exportHubOpen: boolean;
  settingsModalOpen: boolean;
  snapshotsModalOpen: boolean;
  shortcutsModalOpen: boolean;
  setupWizardOpen: boolean;
  hasUnsavedChanges: boolean;
  librarySearch: string;
  libraryTagFilter: string | null;
  isRequantizing: boolean;
  copilotSettings: CopilotSettings;
  copilotRuntimeApiKey: string;
  copilotPreservePlayedPitches: boolean;
  copilotTargetStartMeasure: number | null;
  copilotTargetEndMeasure: number | null;
  copilotRejectedReasons: string[];
  copilotError: string | null;
  transcriptionSettings: TranscriptionProviderSettings;
  arrangementMode: ArrangementMode;
  copilotSuggestions: CopilotSuggestion[];
  isCopilotBusy: boolean;
  toast: ToastNotice | null;

  // Mode & UI setters
  setMode: (mode: StudioMode) => void;
  setInspectorTab: (tab: InspectorTab) => void;
  setSelectedNoteId: (noteId: string | null) => void;
  setHoveredNoteId: (noteId: string | null) => void;
  setPaperSurface: (surface: PaperSurfaceTheme) => void;
  setZoom: (zoom: number) => void;
  toggleConfidenceOverlay: () => void;
  setExportHubOpen: (open: boolean) => void;
  setSettingsModalOpen: (open: boolean) => void;
  setSnapshotsModalOpen: (open: boolean) => void;
  setShortcutsModalOpen: (open: boolean) => void;
  setSetupWizardOpen: (open: boolean) => void;
  setLibrarySearch: (q: string) => void;
  setLibraryTagFilter: (tag: string | null) => void;
  pushToast: (kind: ToastNotice['kind'], message: string, detail?: string) => void;
  dismissToast: () => void;

  // Playback & linked panel toggles
  togglePianoRoll: () => void;
  toggleSpectrogram: () => void;
  toggleBeatWarpMode: () => void;
  setIsPlaying: (playing: boolean) => void;
  setCurrentTimeMs: (ms: number) => void;
  setPlaybackRate: (rate: number) => void;
  setAbBlend: (blend: number) => void;
  setSynthVolume: (vol: number) => void;
  flipAbBlend: () => void;
  setLoopEnabled: (enabled: boolean) => void;
  setLoopRange: (startMs: number, endMs: number) => void;
  toggleRhSolo: () => void;
  toggleRhMute: () => void;
  toggleLhSolo: () => void;
  toggleLhMute: () => void;
  toggleA4Sync: () => void;
  toggleFollowPlayhead: () => void;

  // Note input & Command-pattern editing
  toggleNoteInputMode: () => void;
  setActiveDuration: (dur: NotatedDuration) => void;
  toggleActiveDot: () => void;
  executeCommand: (cmd: StudioCommand | null) => boolean;
  undo: () => void;
  redo: () => void;
  nudgeSelectedNotePitch: (semitones: number) => number | null;
  setNotePitch: (noteId: string, newPitch: SpelledPitch) => void;
  setNotePitchMidi: (noteId: string, midi: number) => void;
  moveSelectedNoteStaff: (targetStaff: StaffNumber) => void;
  flipSelectedNoteEnharmonic: () => void;
  toggleSelectedNoteTie: () => void;
  setSelectedNoteDynamic: (marking: DynamicMarking | null) => void;
  toggleSelectedNoteArticulation: (articulation: ArticulationType) => void;
  toggleSelectedNoteSlur: () => void;
  insertMeasureAfter: (measureNumber: number) => void;
  deleteMeasure: (measureNumber: number) => void;
  changeSelectedNoteDuration: (dur: NotatedDuration, dots?: 0 | 1 | 2) => void;
  deleteSelectedNote: () => void;
  insertNoteAtCursor: (step: SpelledPitch['step']) => void;
  toggleMeasurePin: (measureNumber: number) => void;
  toggleMeasureBreak: (measureNumber: number, breakKind: 'system' | 'page') => void;
  moveBeatAnchor: (anchorIndex: number, newAudioMs: number) => void;
  selectNextUncertainNote: (direction?: 1 | -1) => void;

  // Engraving & Metadata
  setMusicFont: (font: SmuflFontName) => void;
  setTextFont: (font: ScoreTextFontName) => void;
  setPaperPreset: (preset: Exclude<PaperSizePreset, 'custom'>) => void;
  setRastralUnit: (unit: number) => void;
  setFitToPages: (targetPages: number | null) => void;
  setFacingPages: (facing: boolean) => void;
  updateMargins: (partial: Partial<PageMarginsMm>) => void;
  updateMetadata: (partial: Partial<ScoreMetadata>) => void;

  // Non-destructive Layer 2 Musicality
  updateMusicalityParams: (patch: Partial<MusicalityParams>) => void;
  setKeySignatureOverride: (
    override: KeySignature | null,
    applyImmediately?: boolean,
  ) => Promise<void>;
  setTimeSignatureOverride: (
    override: TimeSignature | null,
    applyImmediately?: boolean,
  ) => Promise<void>;
  setMeasureKeySignature: (measureNumber: number, keySignature: KeySignature | null) => void;
  setMeasureTimeSignature: (measureNumber: number, timeSignature: TimeSignature | null) => void;
  setMeasurePedal: (measureNumber: number, pedalStyle: PedalStyleKind | null) => void;
  setTempo: (options: SetTempoCommandOptions) => void;
  clearMeasureTempo: (measureNumber: number) => void;
  requantizeUnlockedMeasures: () => Promise<void>;

  // M5 Copilot & Settings
  updateCopilotSettings: (patch: Partial<CopilotSettings>) => void;
  setCopilotRuntimeApiKey: (apiKey: string) => void;
  setCopilotPreservePlayedPitches: (preserve: boolean) => void;
  setCopilotTargetRange: (startMeasure: number | null, endMeasure: number | null) => void;
  clearCopilotError: () => void;
  updateTranscriptionSettings: (patch: Partial<TranscriptionProviderSettings>) => void;
  setArrangementMode: (mode: ArrangementMode) => void;
  saveCopilotSettingsToBackend: (apiKeyOverride?: string) => Promise<boolean>;
  runCopilotPolish: () => Promise<void>;
  askCopilot: (prompt: string) => Promise<void>;
  runOfflineCopilotCommand: (prompt: string) => void;
  cancelCopilotRequest: () => void;
  acceptCopilotSuggestion: (suggestionId: string) => void;
  acceptAllCopilotSuggestions: () => void;
  rejectCopilotSuggestion: (suggestionId: string) => void;
  clearCopilotSuggestions: () => void;

  // Library & Backend sync
  fetchProjectsFromBackend: () => Promise<void>;
  saveActiveProjectToBackend: () => Promise<boolean>;
  selectProject: (projectId: string) => Promise<void>;
  createNewProject: (title: string, composer: string) => Promise<void>;
  renameProject: (projectId: string, title: string, composer: string | null) => Promise<void>;
  duplicateProject: (projectId: string) => void;
  deleteProject: (projectId: string) => void;
  replaceActiveProject: (bundle: ProjectBundle) => void;
}

const initialBundle = getBundledNocturneBundle();
const initialSummary = buildSummaryFromBundle(initialBundle);
const firstNoteId = initialBundle.score.measures[0]?.notes[0]?.noteId ?? null;
const initialDurationMs = initialBundle.audioMeta.takes[0]?.durationMs ?? 120_000;

const DEFAULT_COPILOT_SETTINGS: CopilotSettings = {
  enabled: false,
  provider: 'disabled',
  endpointUrl: 'http://127.0.0.1:11434',
  model: 'qwen2.5:14b',
  apiKeyEnvVar: 'GEMINI_API_KEY',
  allowAudioExcerpts: false,
  timeoutSeconds: 120,
  isRemoteTailscaleOrLan: false,
};

const DEFAULT_TRANSCRIPTION_SETTINGS: TranscriptionProviderSettings = {
  activeProvider: 'local_transkun_v2',
  fallbackProvider: 'local_basic_pitch',
  remoteEndpointUrl: '',
  remoteAuthTokenEnvVar: 'RUBATO_REMOTE_AMT_TOKEN',
  executionDevice: 'auto',
};

const ACTIVE_PROJECT_STORAGE_KEY = 'rubato_active_project_id';

function readRememberedProjectId(): string | null {
  try {
    if (typeof window !== 'undefined' && typeof window.localStorage?.getItem === 'function') {
      return window.localStorage.getItem(ACTIVE_PROJECT_STORAGE_KEY);
    }
  } catch {
    // Ignore storage restriction
  }
  return null;
}

function writeRememberedProjectId(projectId: string): void {
  try {
    if (typeof window !== 'undefined' && typeof window.localStorage?.setItem === 'function') {
      window.localStorage.setItem(ACTIVE_PROJECT_STORAGE_KEY, projectId);
    }
  } catch {
    // Ignore storage restriction
  }
}

let toastCounter = 0;
let activeCopilotAbortController: AbortController | null = null;
let autoSaveTimer: ReturnType<typeof setTimeout> | null = null;
const AUTO_SAVE_DEBOUNCE_MS = 1500;

function cancelPendingAutoSave(): void {
  if (autoSaveTimer !== null) {
    clearTimeout(autoSaveTimer);
    autoSaveTimer = null;
  }
}

function isAbortError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === 'AbortError' || err.message.toLowerCase().includes('cancelled'))
  );
}

export const useStudioStore = create<StudioState>()(
  immer((set, get) => ({
    mode: 'score',
    inspectorTab: 'note',
    projects: [initialSummary],
    projectCache: { [initialBundle.manifest.projectId]: initialBundle },
    activeProject: initialBundle,
    backendConnected: false,
    backendStatusText: 'Local Studio Fixture',
    isSaving: false,
    lastSavedIso: null,

    selectedNoteId: firstNoteId,
    hoveredNoteId: null,
    paperSurface: 'ivory',
    zoom: 1.0,
    showConfidenceOverlay: true,

    showPianoRoll: true,
    showSpectrogram: false,
    beatWarpMode: false,
    isPlaying: false,
    currentTimeMs: 0,
    playbackRate: 1.0,
    abBlend: 0.75,
    synthVolume: 1.25,
    loopEnabled: false,
    loopStartMs: 0,
    loopEndMs: Math.min(14_000, initialDurationMs),
    rhSolo: false,
    rhMute: false,
    lhSolo: false,
    lhMute: false,
    a4SyncEnabled: true,
    followPlayhead: true,

    noteInputMode: false,
    activeDuration: 'quarter',
    activeDots: 0,
    undoStack: [],
    redoStack: [],

    exportHubOpen: false,
    settingsModalOpen: false,
    snapshotsModalOpen: false,
    shortcutsModalOpen: false,
    setupWizardOpen: false,
    hasUnsavedChanges: false,
    librarySearch: '',
    libraryTagFilter: null,
    isRequantizing: false,
    copilotSettings: DEFAULT_COPILOT_SETTINGS,
    copilotRuntimeApiKey: '',
    copilotPreservePlayedPitches: true,
    copilotTargetStartMeasure: null,
    copilotTargetEndMeasure: null,
    copilotRejectedReasons: [],
    copilotError: null,
    transcriptionSettings: DEFAULT_TRANSCRIPTION_SETTINGS,
    arrangementMode: 'solo_piano',
    copilotSuggestions: [],
    isCopilotBusy: false,
    toast: null,

    setMode: (mode) =>
      set((s) => {
        s.mode = mode;
        if (mode === 'engrave') {
          s.inspectorTab = 'engraving';
        }
      }),

    setInspectorTab: (tab) =>
      set((s) => {
        s.inspectorTab = tab;
      }),

    setSelectedNoteId: (noteId) =>
      set((s) => {
        s.selectedNoteId = noteId;
        if (noteId && s.mode === 'score' && s.inspectorTab === 'engraving') {
          s.inspectorTab = 'note';
        }
      }),

    setHoveredNoteId: (noteId) =>
      set((s) => {
        s.hoveredNoteId = noteId;
      }),

    setPaperSurface: (surface) =>
      set((s) => {
        s.paperSurface = surface;
      }),

    setZoom: (zoom) =>
      set((s) => {
        s.zoom = Math.max(0.55, Math.min(1.8, Math.round(zoom * 100) / 100));
      }),

    toggleConfidenceOverlay: () =>
      set((s) => {
        s.showConfidenceOverlay = !s.showConfidenceOverlay;
      }),

    setExportHubOpen: (open) =>
      set((s) => {
        s.exportHubOpen = open;
      }),

    setSettingsModalOpen: (open) =>
      set((s) => {
        s.settingsModalOpen = open;
      }),

    setSnapshotsModalOpen: (open) =>
      set((s) => {
        s.snapshotsModalOpen = open;
      }),

    setShortcutsModalOpen: (open) =>
      set((s) => {
        s.shortcutsModalOpen = open;
      }),

    setSetupWizardOpen: (open) =>
      set((s) => {
        s.setupWizardOpen = open;
      }),

    setLibrarySearch: (q) =>
      set((s) => {
        s.librarySearch = q;
      }),

    setLibraryTagFilter: (tag) =>
      set((s) => {
        s.libraryTagFilter = tag;
      }),

    pushToast: (kind, message, detail) =>
      set((s) => {
        s.toast = { id: ++toastCounter, kind, message, detail };
      }),

    dismissToast: () =>
      set((s) => {
        s.toast = null;
      }),

    togglePianoRoll: () =>
      set((s) => {
        s.showPianoRoll = !s.showPianoRoll;
      }),

    toggleSpectrogram: () =>
      set((s) => {
        s.showSpectrogram = !s.showSpectrogram;
        if (s.showSpectrogram) s.showPianoRoll = true;
      }),

    toggleBeatWarpMode: () =>
      set((s) => {
        s.beatWarpMode = !s.beatWarpMode;
      }),

    setIsPlaying: (playing) =>
      set((s) => {
        s.isPlaying = playing;
      }),

    setCurrentTimeMs: (ms) =>
      set((s) => {
        s.currentTimeMs = Math.max(0, ms);
      }),

    setPlaybackRate: (rate) =>
      set((s) => {
        s.playbackRate = Math.max(0.25, Math.min(1.5, Math.round(rate * 100) / 100));
      }),

    setAbBlend: (blend) =>
      set((s) => {
        s.abBlend = Math.max(0, Math.min(1, Math.round(blend * 100) / 100));
      }),

    setSynthVolume: (vol) =>
      set((s) => {
        s.synthVolume = Math.max(0, Math.min(2, Math.round((Number.isFinite(vol) ? vol : 1.25) * 100) / 100));
      }),

    flipAbBlend: () =>
      set((s) => {
        s.abBlend = s.abBlend >= 0.5 ? 0.0 : 1.0;
      }),

    setLoopEnabled: (enabled) =>
      set((s) => {
        s.loopEnabled = enabled;
      }),

    setLoopRange: (startMs, endMs) =>
      set((s) => {
        s.loopStartMs = Math.max(0, Math.min(startMs, endMs));
        s.loopEndMs = Math.max(s.loopStartMs + 250, endMs);
      }),

    toggleRhSolo: () =>
      set((s) => {
        s.rhSolo = !s.rhSolo;
      }),

    toggleRhMute: () =>
      set((s) => {
        s.rhMute = !s.rhMute;
      }),

    toggleLhSolo: () =>
      set((s) => {
        s.lhSolo = !s.lhSolo;
      }),

    toggleLhMute: () =>
      set((s) => {
        s.lhMute = !s.lhMute;
      }),

    toggleA4Sync: () =>
      set((s) => {
        s.a4SyncEnabled = !s.a4SyncEnabled;
      }),

    toggleFollowPlayhead: () =>
      set((s) => {
        s.followPlayhead = !s.followPlayhead;
      }),

    toggleNoteInputMode: () =>
      set((s) => {
        s.noteInputMode = !s.noteInputMode;
      }),

    setActiveDuration: (dur) =>
      set((s) => {
        s.activeDuration = dur;
      }),

    toggleActiveDot: () =>
      set((s) => {
        s.activeDots = s.activeDots === 0 ? 1 : 0;
      }),

    executeCommand: (cmd) => {
      if (!cmd) return false;
      set((s) => {
        cmd.apply(s.activeProject);
        s.undoStack.push(cmd);
        if (s.undoStack.length > 200) s.undoStack.shift();
        s.redoStack = [];
        s.hasUnsavedChanges = true;
        s.projectCache[s.activeProject.manifest.projectId] = s.activeProject;
        const proj = s.projects.find(
          (p) => p.projectId === s.activeProject.manifest.projectId,
        );
        if (proj) {
          proj.name = s.activeProject.manifest.name;
          proj.title = s.activeProject.score.metadata.title;
          proj.composer = s.activeProject.score.metadata.composer ?? null;
          proj.measureCount = s.activeProject.score.measures.length;
        }
      });
      if (get().backendConnected) {
        cancelPendingAutoSave();
        autoSaveTimer = setTimeout(() => {
          autoSaveTimer = null;
          if (get().backendConnected) {
            void get().saveActiveProjectToBackend();
          }
        }, AUTO_SAVE_DEBOUNCE_MS);
      }
      return true;
    },

    undo: () => {
      let didUndo = false;
      set((s) => {
        const cmd = s.undoStack.pop();
        if (!cmd) return;
        didUndo = true;
        cmd.invert(s.activeProject);
        s.redoStack.push(cmd);
        s.hasUnsavedChanges = true;
        if (
          !s.selectedNoteId ||
          !findNoteInBundle(s.activeProject, s.selectedNoteId)
        ) {
          s.selectedNoteId =
            s.activeProject.score.measures.find((m) => m.notes.length > 0)?.notes[0]?.noteId ??
            null;
        }
        s.projectCache[s.activeProject.manifest.projectId] = s.activeProject;
        const proj = s.projects.find(
          (p) => p.projectId === s.activeProject.manifest.projectId,
        );
        if (proj) {
          proj.name = s.activeProject.manifest.name;
          proj.title = s.activeProject.score.metadata.title;
          proj.composer = s.activeProject.score.metadata.composer ?? null;
          proj.measureCount = s.activeProject.score.measures.length;
        }
        s.toast = {
          id: ++toastCounter,
          kind: 'info',
          message: `Undid: ${cmd.description}`,
        };
      });
      if (didUndo && get().backendConnected) {
        cancelPendingAutoSave();
        autoSaveTimer = setTimeout(() => {
          autoSaveTimer = null;
          if (get().backendConnected) {
            void get().saveActiveProjectToBackend();
          }
        }, AUTO_SAVE_DEBOUNCE_MS);
      }
    },

    redo: () => {
      let didRedo = false;
      set((s) => {
        const cmd = s.redoStack.pop();
        if (!cmd) return;
        didRedo = true;
        cmd.apply(s.activeProject);
        s.undoStack.push(cmd);
        s.hasUnsavedChanges = true;
        s.projectCache[s.activeProject.manifest.projectId] = s.activeProject;
        const proj = s.projects.find(
          (p) => p.projectId === s.activeProject.manifest.projectId,
        );
        if (proj) {
          proj.name = s.activeProject.manifest.name;
          proj.title = s.activeProject.score.metadata.title;
          proj.composer = s.activeProject.score.metadata.composer ?? null;
          proj.measureCount = s.activeProject.score.measures.length;
        }
        s.toast = {
          id: ++toastCounter,
          kind: 'info',
          message: `Redid: ${cmd.description}`,
        };
      });
      if (didRedo && get().backendConnected) {
        cancelPendingAutoSave();
        autoSaveTimer = setTimeout(() => {
          autoSaveTimer = null;
          if (get().backendConnected) {
            void get().saveActiveProjectToBackend();
          }
        }, AUTO_SAVE_DEBOUNCE_MS);
      }
    },

    nudgeSelectedNotePitch: (semitones) => {
      const state = get();
      if (!state.selectedNoteId) return null;
      const found = findNoteInBundle(state.activeProject, state.selectedNoteId);
      if (!found) return null;
      const oldMidi = spelledPitchToMidi(found.note.pitch);
      const nextMidi = Math.max(21, Math.min(108, oldMidi + semitones));
      if (nextMidi === oldMidi) return oldMidi;
      const ksFifths = state.activeProject.score.measures[0]?.keySignature?.fifths ?? -3;
      const nextPitch = midiToSpelledPitch(nextMidi, ksFifths <= 0);
      const cmd = createChangeNotePitchCommand(
        state.activeProject,
        state.selectedNoteId,
        nextPitch,
        `Nudge ${state.selectedNoteId} ${semitones > 0 ? '+' : ''}${semitones} st`,
      );
      state.executeCommand(cmd);
      return nextMidi;
    },

    setNotePitch: (noteId, newPitch) => {
      const state = get();
      const cmd = createChangeNotePitchCommand(state.activeProject, noteId, newPitch);
      state.executeCommand(cmd);
    },

    setNotePitchMidi: (noteId, midi) => {
      const state = get();
      const ksFifths = state.activeProject.score.measures[0]?.keySignature?.fifths ?? -3;
      const nextPitch = midiToSpelledPitch(midi, ksFifths <= 0);
      const cmd = createChangeNotePitchCommand(state.activeProject, noteId, nextPitch);
      state.executeCommand(cmd);
    },

    moveSelectedNoteStaff: (targetStaff) => {
      const state = get();
      if (!state.selectedNoteId) return;
      const cmd = createMoveNoteStaffCommand(
        state.activeProject,
        state.selectedNoteId,
        targetStaff,
      );
      if (state.executeCommand(cmd)) {
        state.pushToast('info', cmd!.description);
      }
    },

    flipSelectedNoteEnharmonic: () => {
      const state = get();
      if (!state.selectedNoteId) return;
      const cmd = createFlipEnharmonicCommand(state.activeProject, state.selectedNoteId);
      if (state.executeCommand(cmd)) {
        state.pushToast('info', cmd!.description);
      }
    },

    toggleSelectedNoteTie: () => {
      const state = get();
      if (!state.selectedNoteId) return;
      const cmd = createToggleTieCommand(state.activeProject, state.selectedNoteId);
      if (state.executeCommand(cmd)) {
        state.pushToast('info', cmd!.description);
      }
    },

    setSelectedNoteDynamic: (marking) => {
      const state = get();
      if (!state.selectedNoteId) return;
      const cmd = createSetNoteDynamicCommand(state.activeProject, state.selectedNoteId, marking);
      if (state.executeCommand(cmd)) {
        state.pushToast('info', cmd!.description);
      }
    },

    toggleSelectedNoteArticulation: (articulation) => {
      const state = get();
      if (!state.selectedNoteId) return;
      const cmd = createToggleNoteArticulationCommand(
        state.activeProject,
        state.selectedNoteId,
        articulation,
      );
      if (state.executeCommand(cmd)) {
        state.pushToast('info', cmd!.description);
      }
    },

    toggleSelectedNoteSlur: () => {
      const state = get();
      if (!state.selectedNoteId) return;
      const cmd = createToggleNoteSlurCommand(state.activeProject, state.selectedNoteId);
      if (state.executeCommand(cmd)) {
        state.pushToast('info', cmd!.description);
      } else {
        state.pushToast('info', 'No following note on this staff to slur to');
      }
    },

    insertMeasureAfter: (measureNumber) => {
      const state = get();
      const cmd = createInsertMeasureAfterCommand(state.activeProject, measureNumber);
      if (state.executeCommand(cmd)) {
        state.pushToast('success', cmd!.description, 'Cmd/Ctrl+Z to undo');
      }
    },

    deleteMeasure: (measureNumber) => {
      const state = get();
      if (state.activeProject.score.measures.length <= 1) {
        state.pushToast('info', 'Cannot delete the only remaining measure');
        return;
      }
      const cmd = createDeleteMeasureCommand(state.activeProject, measureNumber);
      if (state.executeCommand(cmd)) {
        set((s) => {
          if (
            s.selectedNoteId &&
            !findNoteInBundle(s.activeProject, s.selectedNoteId)
          ) {
            s.selectedNoteId =
              s.activeProject.score.measures.find((m) => m.notes.length > 0)?.notes[0]?.noteId ??
              null;
          }
        });
        state.pushToast('success', cmd!.description, 'Cmd/Ctrl+Z to undo');
      }
    },

    changeSelectedNoteDuration: (dur, dots) => {
      const state = get();
      if (!state.selectedNoteId) return;
      const useDots = dots ?? state.activeDots;
      const cmd = createChangeDurationCommand(
        state.activeProject,
        state.selectedNoteId,
        dur,
        useDots,
      );
      state.executeCommand(cmd);
    },

    deleteSelectedNote: () => {
      const state = get();
      if (!state.selectedNoteId) return;
      const noteId = state.selectedNoteId;
      const cmd = createDeleteNoteCommand(state.activeProject, noteId);
      if (state.executeCommand(cmd)) {
        set((s) => {
          s.selectedNoteId = null;
        });
        state.pushToast('info', cmd!.description, 'Press Ctrl/Cmd+Z to undo');
      }
    },

    insertNoteAtCursor: (step) => {
      const state = get();
      const found = state.selectedNoteId
        ? findNoteInBundle(state.activeProject, state.selectedNoteId)
        : null;
      const targetMeasure = found
        ? state.activeProject.score.measures[found.measureIdx]
        : state.activeProject.score.measures[0];
      if (!targetMeasure) return;

      const durationTicks = computeDurationTicks(state.activeDuration, state.activeDots);
      const nextTick = found
        ? Math.min(
            targetMeasure.durationTicks - durationTicks,
            found.note.onsetTick + found.note.durationTicks,
          )
        : 0;
      const clampedTick = Math.max(0, nextTick);
      const newNoteId = `n_user_${Date.now().toString(36)}`;
      const octave = found ? found.note.pitch.octave : 4;
      const staff: StaffNumber = found ? found.note.staff : 1;

      const cmd = createInsertNoteCommand(targetMeasure.measureNumber, {
        noteId: newNoteId,
        sourcePerfNoteIds: [],
        pitch: { step, alter: 0, octave },
        accidentalDisplay: 'auto',
        onsetTick: clampedTick,
        durationTicks,
        notatedDuration: state.activeDuration,
        dots: state.activeDots,
        tupletId: null,
        grace: null,
        staff,
        voice: found ? found.note.voice : 1,
        chordGroupId: null,
        tieStart: false,
        tieStop: false,
        stemDirection: 'auto',
        articulations: [],
        fingering: null,
        playbackVelocity: 84,
        userPinned: true,
      });

      if (state.executeCommand(cmd)) {
        set((s) => {
          s.selectedNoteId = newNoteId;
        });
        state.pushToast('info', cmd.description);
      }
    },

    toggleMeasurePin: (measureNumber) => {
      const state = get();
      const cmd = createTogglePinMeasureCommand(state.activeProject, measureNumber);
      if (state.executeCommand(cmd)) {
        state.pushToast('info', cmd!.description);
      }
    },

    toggleMeasureBreak: (measureNumber, breakKind) => {
      const state = get();
      const cmd = createToggleMeasureBreakCommand(
        state.activeProject,
        measureNumber,
        breakKind,
      );
      if (state.executeCommand(cmd)) {
        state.pushToast('info', cmd!.description);
      }
    },

    moveBeatAnchor: (anchorIndex, newAudioMs) => {
      const state = get();
      const cmd = createEditBeatAnchorCommand(state.activeProject, anchorIndex, newAudioMs);
      state.executeCommand(cmd);
    },

    selectNextUncertainNote: (direction = 1) => {
      const state = get();
      const idx = buildLinkageIndex(state.activeProject);
      if (idx.uncertainNoteIds.length === 0) return;
      const currentPos = state.selectedNoteId
        ? idx.uncertainNoteIds.indexOf(state.selectedNoteId)
        : -1;
      const nextPos =
        currentPos === -1
          ? 0
          : (currentPos + direction + idx.uncertainNoteIds.length) %
            idx.uncertainNoteIds.length;
      const nextId = idx.uncertainNoteIds[nextPos];
      const nextNote = idx.noteById.get(nextId);
      const perf = nextNote?.sourcePerfNoteIds[0]
        ? idx.perfById.get(nextNote.sourcePerfNoteIds[0])
        : undefined;

      set((s) => {
        s.selectedNoteId = nextId;
        s.inspectorTab = 'note';
        if (perf) {
          s.currentTimeMs = perf.onsetMs;
        }
      });
    },

    setMusicFont: (font) =>
      set((s) => {
        s.activeProject.score.pageSetup.musicFont = font;
      }),

    setTextFont: (font) =>
      set((s) => {
        s.activeProject.score.pageSetup.textFont = font;
      }),

    setPaperPreset: (preset) =>
      set((s) => {
        const spec = PAPER_PRESETS[preset];
        s.activeProject.score.pageSetup.paperSize = preset;
        s.activeProject.score.pageSetup.widthMm = spec.widthMm;
        s.activeProject.score.pageSetup.heightMm = spec.heightMm;
      }),

    setRastralUnit: (unit) =>
      set((s) => {
        s.activeProject.score.pageSetup.verovioUnit = Math.round(unit * 100) / 100;
      }),

    setFitToPages: (targetPages) =>
      set((s) => {
        s.activeProject.score.pageSetup.fitToPages = targetPages;
      }),

    setFacingPages: (facing) =>
      set((s) => {
        s.activeProject.score.pageSetup.facingPagePreview = facing;
      }),

    updateMargins: (partial) =>
      set((s) => {
        Object.assign(s.activeProject.score.pageSetup.marginsMm, partial);
      }),

    updateMetadata: (partial) => {
      const state = get();
      const cmd = createUpdateMetadataCommand(state.activeProject, partial);
      state.executeCommand(cmd);
    },

    updateMusicalityParams: (patch) => {
      const state = get();
      const cmd = createUpdateMusicalityParamsCommand(state.activeProject, patch);
      state.executeCommand(cmd);
    },

    setKeySignatureOverride: async (override, applyImmediately = false) => {
      const state = get();
      const projectId = state.activeProject.manifest.projectId;
      const beforeScore = structuredClone(state.activeProject.score);
      const beforeMusicality = structuredClone(state.activeProject.musicality);
      const prevMetadata = structuredClone(state.activeProject.score.metadata);
      const keyLabel = override
        ? formatKeySignature(override.fifths, override.mode)
        : 'Auto-Detect';

      // Immediate responsive local update (Layer 2 param + Layer 3 key signature & enharmonic respelling)
      set((s) => {
        if (s.activeProject.musicality) {
          s.activeProject.musicality.params.keySigOverride = override ? { ...override } : null;
        }
        if (override && s.activeProject.score.measures.length > 0) {
          s.activeProject.score.measures[0].keySignature = { ...override };
          for (const m of s.activeProject.score.measures) {
            if (m.userPinned) continue;
            for (const n of m.notes) {
              if (n.userPinned) continue;
              n.pitch = respellPitchForKeySignature(n.pitch, override.fifths);
            }
          }
        }
        s.activeProject.manifest.updatedAtIso = new Date().toISOString();
        s.projectCache[projectId] = s.activeProject;
      });

      const canBackendRequantize =
        applyImmediately &&
        state.backendConnected &&
        state.activeProject.performance !== null &&
        get().activeProject.musicality !== null;

      if (canBackendRequantize) {
        const params = get().activeProject.musicality!.params;
        const pinnedCount = get().activeProject.pinnedOverrides.pinnedMeasureNumbers.length;
        set((s) => {
          s.isRequantizing = true;
        });
        try {
          const updated = await requantizeProjectApi(projectId, {
            params,
            beatAnchors: get().activeProject.musicality?.tempoMap.anchors ?? [],
            pinnedOverrides: get().activeProject.pinnedOverrides,
          });
          // Defensively preserve user-edited metadata fields across backend re-quantize
          updated.score.metadata = {
            ...updated.score.metadata,
            title: prevMetadata.title || updated.score.metadata.title,
            subtitle: prevMetadata.subtitle ?? updated.score.metadata.subtitle,
            composer: prevMetadata.composer ?? updated.score.metadata.composer,
            arranger: prevMetadata.arranger ?? updated.score.metadata.arranger,
            copyright: prevMetadata.copyright ?? updated.score.metadata.copyright,
          };
          const afterScore = structuredClone(updated.score);
          const afterMusicality = structuredClone(updated.musicality);
          const cmd: StudioCommand = {
            id: `cmd_keysig_${Date.now().toString(36)}`,
            type: 'update_musicality_params',
            description: `Set key signature to ${keyLabel}`,
            timestampIso: new Date().toISOString(),
            apply(b) {
              b.score = structuredClone(afterScore);
              b.musicality = structuredClone(afterMusicality);
            },
            invert(b) {
              b.score = structuredClone(beforeScore);
              b.musicality = structuredClone(beforeMusicality);
            },
          };
          set((s) => {
            s.activeProject = updated;
            s.projectCache[projectId] = updated;
            s.lastSavedIso = updated.manifest.updatedAtIso;
            s.isRequantizing = false;
            s.undoStack.push(cmd);
            if (s.undoStack.length > 100) s.undoStack.shift();
            s.redoStack = [];
          });
          get().pushToast(
            'success',
            `Key signature: ${keyLabel}`,
            `Re-spelled unlocked bars (${pinnedCount} pinned preserved)`,
          );
          return;
        } catch {
          set((s) => {
            s.isRequantizing = false;
          });
          // Keep the local responsive update below
        }
      }

      const afterScore = structuredClone(get().activeProject.score);
      const afterMusicality = structuredClone(get().activeProject.musicality);
      const cmd: StudioCommand = {
        id: `cmd_keysig_${Date.now().toString(36)}`,
        type: 'update_musicality_params',
        description: `Set key signature to ${keyLabel}`,
        timestampIso: new Date().toISOString(),
        apply(b) {
          b.score = structuredClone(afterScore);
          b.musicality = structuredClone(afterMusicality);
        },
        invert(b) {
          b.score = structuredClone(beforeScore);
          b.musicality = structuredClone(beforeMusicality);
        },
      };
      set((s) => {
        s.undoStack.push(cmd);
        if (s.undoStack.length > 100) s.undoStack.shift();
        s.redoStack = [];
      });
      if (get().backendConnected) {
        void get().saveActiveProjectToBackend();
      }
      if (applyImmediately) {
        get().pushToast('success', `Key signature: ${keyLabel}`);
      }
    },

    setTimeSignatureOverride: async (override, applyImmediately = false) => {
      const state = get();
      const projectId = state.activeProject.manifest.projectId;
      const beforeScore = structuredClone(state.activeProject.score);
      const beforeMusicality = structuredClone(state.activeProject.musicality);
      const prevMetadata = structuredClone(state.activeProject.score.metadata);
      const meterLabel = override ? `${override.numerator}/${override.denominator}` : 'Auto-Detect';

      // Immediate responsive local update (Layer 2 param + Layer 3 time signature)
      set((s) => {
        if (s.activeProject.musicality) {
          s.activeProject.musicality.params.timeSigOverride = override ? { ...override } : null;
        }
        if (override && s.activeProject.score.measures.length > 0) {
          s.activeProject.score.measures[0].timeSignature = { ...override };
          const targetTicks = computeMeasureDurationTicks(override, s.activeProject.score.ppq);
          for (const m of s.activeProject.score.measures) {
            if (m.userPinned) continue;
            const maxNoteEnd = m.notes.reduce(
              (acc, n) => Math.max(acc, n.onsetTick + n.durationTicks),
              0,
            );
            if (maxNoteEnd <= targetTicks) {
              m.durationTicks = targetTicks;
            }
          }
        }
        s.activeProject.manifest.updatedAtIso = new Date().toISOString();
        s.projectCache[projectId] = s.activeProject;
      });

      const canBackendRequantize =
        applyImmediately &&
        state.backendConnected &&
        state.activeProject.performance !== null &&
        get().activeProject.musicality !== null;

      if (canBackendRequantize) {
        const params = get().activeProject.musicality!.params;
        const pinnedCount = get().activeProject.pinnedOverrides.pinnedMeasureNumbers.length;
        set((s) => {
          s.isRequantizing = true;
        });
        try {
          const updated = await requantizeProjectApi(projectId, {
            params,
            beatAnchors: get().activeProject.musicality?.tempoMap.anchors ?? [],
            pinnedOverrides: get().activeProject.pinnedOverrides,
          });
          updated.score.metadata = {
            ...updated.score.metadata,
            title: prevMetadata.title || updated.score.metadata.title,
            subtitle: prevMetadata.subtitle ?? updated.score.metadata.subtitle,
            composer: prevMetadata.composer ?? updated.score.metadata.composer,
            arranger: prevMetadata.arranger ?? updated.score.metadata.arranger,
            copyright: prevMetadata.copyright ?? updated.score.metadata.copyright,
          };
          const afterScore = structuredClone(updated.score);
          const afterMusicality = structuredClone(updated.musicality);
          const cmd: StudioCommand = {
            id: `cmd_timesig_${Date.now().toString(36)}`,
            type: 'update_musicality_params',
            description: `Set time signature to ${meterLabel}`,
            timestampIso: new Date().toISOString(),
            apply(b) {
              b.score = structuredClone(afterScore);
              b.musicality = structuredClone(afterMusicality);
            },
            invert(b) {
              b.score = structuredClone(beforeScore);
              b.musicality = structuredClone(beforeMusicality);
            },
          };
          set((s) => {
            s.activeProject = updated;
            s.projectCache[projectId] = updated;
            s.lastSavedIso = updated.manifest.updatedAtIso;
            s.isRequantizing = false;
            s.undoStack.push(cmd);
            if (s.undoStack.length > 100) s.undoStack.shift();
            s.redoStack = [];
          });
          get().pushToast(
            'success',
            `Time signature: ${meterLabel}`,
            `Re-barred unlocked measures (${pinnedCount} pinned preserved)`,
          );
          return;
        } catch {
          set((s) => {
            s.isRequantizing = false;
          });
          // Keep local update below
        }
      }

      const afterScore = structuredClone(get().activeProject.score);
      const afterMusicality = structuredClone(get().activeProject.musicality);
      const cmd: StudioCommand = {
        id: `cmd_timesig_${Date.now().toString(36)}`,
        type: 'update_musicality_params',
        description: `Set time signature to ${meterLabel}`,
        timestampIso: new Date().toISOString(),
        apply(b) {
          b.score = structuredClone(afterScore);
          b.musicality = structuredClone(afterMusicality);
        },
        invert(b) {
          b.score = structuredClone(beforeScore);
          b.musicality = structuredClone(beforeMusicality);
        },
      };
      set((s) => {
        s.undoStack.push(cmd);
        if (s.undoStack.length > 100) s.undoStack.shift();
        s.redoStack = [];
      });
      if (get().backendConnected) {
        void get().saveActiveProjectToBackend();
      }
      if (applyImmediately) {
        get().pushToast('success', `Time signature: ${meterLabel}`);
      }
    },

    setMeasureKeySignature: (measureNumber, keySignature) => {
      const state = get();
      const cmd = createSetMeasureKeySignatureCommand(
        state.activeProject,
        measureNumber,
        keySignature,
      );
      if (!cmd) return;
      state.executeCommand(cmd);
      const label = keySignature
        ? `Key change at Bar ${measureNumber}: ${formatKeySignature(keySignature.fifths, keySignature.mode)}`
        : `Cleared key change at Bar ${measureNumber}`;
      state.pushToast('success', label, 'Re-spelled forward until next key change (Cmd/Ctrl+Z to undo)');
    },

    setMeasureTimeSignature: (measureNumber, timeSignature) => {
      const state = get();
      const cmd = createSetMeasureTimeSignatureCommand(
        state.activeProject,
        measureNumber,
        timeSignature,
      );
      if (!cmd) return;
      state.executeCommand(cmd);
      const label = timeSignature
        ? `Time signature at Bar ${measureNumber}: ${timeSignature.numerator}/${timeSignature.denominator}`
        : `Cleared time signature change at Bar ${measureNumber}`;
      state.pushToast('success', label, 'Applied forward until next meter change (Cmd/Ctrl+Z to undo)');
    },

    setMeasurePedal: (measureNumber, pedalStyle) => {
      const state = get();
      const cmd = createSetMeasurePedalCommand(state.activeProject, measureNumber, pedalStyle);
      if (!cmd) return;
      state.executeCommand(cmd);
      state.pushToast('success', cmd.description, 'Cmd/Ctrl+Z to undo');
    },

    setTempo: (options) => {
      const state = get();
      const cmd = createSetTempoCommand(state.activeProject, options);
      if (!cmd) return;
      state.executeCommand(cmd);
      state.pushToast('success', cmd.description, 'Cmd/Ctrl+Z to undo');
    },

    clearMeasureTempo: (measureNumber) => {
      const state = get();
      const cmd = createClearMeasureTempoCommand(state.activeProject, measureNumber);
      if (!cmd) return;
      state.executeCommand(cmd);
      state.pushToast('success', cmd.description, 'Cmd/Ctrl+Z to undo');
    },

    requantizeUnlockedMeasures: async () => {
      const state = get();
      const projectId = state.activeProject.manifest.projectId;
      const params = state.activeProject.musicality?.params;
      if (!params) return;

      const prevMetadata = structuredClone(state.activeProject.score.metadata);

      set((s) => {
        s.isRequantizing = true;
      });

      const pinnedCount = state.activeProject.pinnedOverrides.pinnedMeasureNumbers.length;

      try {
        if (state.backendConnected) {
          const updated = await requantizeProjectApi(projectId, {
            params,
            beatAnchors: state.activeProject.musicality?.tempoMap.anchors ?? [],
            pinnedOverrides: state.activeProject.pinnedOverrides,
          });
          updated.score.metadata = {
            ...updated.score.metadata,
            title: prevMetadata.title || updated.score.metadata.title,
            subtitle: prevMetadata.subtitle ?? updated.score.metadata.subtitle,
            composer: prevMetadata.composer ?? updated.score.metadata.composer,
            arranger: prevMetadata.arranger ?? updated.score.metadata.arranger,
            copyright: prevMetadata.copyright ?? updated.score.metadata.copyright,
          };
          set((s) => {
            s.activeProject = updated;
            s.projectCache[projectId] = updated;
            s.lastSavedIso = updated.manifest.updatedAtIso;
            s.isRequantizing = false;
          });
          state.pushToast(
            'success',
            `Re-quantized unlocked measures (${pinnedCount} pinned bars preserved)`,
            `Grid: ${params.minGridDivision} · Hand split: ${params.handSplitStrategy}`,
          );
          return;
        }
      } catch {
        // Offline graceful fallback below
      }

      // Deterministic non-destructive local preview update (respects pinned measures strictly!)
      const unlockedCount = state.activeProject.score.measures.filter(
        (m) => !m.userPinned,
      ).length;
      const snap = state.activeProject;
      const cmd = createCopilotPatchCommand(
        `Re-quantize ${unlockedCount} unlocked bars`,
        (bundle) => {
          const p = bundle.musicality?.params;
          if (!p) return;
          if (p.keySigOverride && bundle.score.measures.length > 0) {
            bundle.score.measures[0].keySignature = { ...p.keySigOverride };
          }
          if (p.timeSigOverride && bundle.score.measures.length > 0) {
            bundle.score.measures[0].timeSignature = { ...p.timeSigOverride };
          }
          for (const m of bundle.score.measures) {
            if (m.userPinned) continue;
            if (p.keySigOverride) {
              for (const n of m.notes) {
                if (n.userPinned) continue;
                n.pitch = respellPitchForKeySignature(n.pitch, p.keySigOverride.fifths);
              }
            }
            if (p.handSplitStrategy === 'fixed_split') {
              for (const n of m.notes) {
                if (n.userPinned) continue;
                const midi = spelledPitchToMidi(n.pitch);
                n.staff = midi >= p.handSplitCenterMidi ? 1 : 2;
              }
            }
            if (!p.showChordSymbols) {
              m.chordSymbols = [];
            }
          }
        },
        snap,
      );
      state.executeCommand(cmd);
      set((s) => {
        s.isRequantizing = false;
      });
      state.pushToast(
        'success',
        `Re-quantized ${unlockedCount} unlocked bars (${pinnedCount} pinned bars preserved)`,
        'Non-destructive Layer 2 update · Layer 0 & 1 untouched',
      );
    },

    updateCopilotSettings: (patch) =>
      set((s) => {
        Object.assign(s.copilotSettings, patch);
        s.copilotError = null;
      }),

    setCopilotRuntimeApiKey: (apiKey) =>
      set((s) => {
        s.copilotRuntimeApiKey = apiKey;
        s.copilotError = null;
      }),

    setCopilotPreservePlayedPitches: (preserve) =>
      set((s) => {
        s.copilotPreservePlayedPitches = preserve;
      }),

    setCopilotTargetRange: (startMeasure, endMeasure) =>
      set((s) => {
        const cleanStart =
          typeof startMeasure === 'number' && Number.isFinite(startMeasure) && startMeasure >= 1
            ? Math.round(startMeasure)
            : null;
        const cleanEnd =
          typeof endMeasure === 'number' && Number.isFinite(endMeasure) && endMeasure >= 1
            ? Math.round(endMeasure)
            : null;
        s.copilotTargetStartMeasure = cleanStart;
        s.copilotTargetEndMeasure = cleanEnd;
      }),

    clearCopilotError: () =>
      set((s) => {
        s.copilotError = null;
      }),

    updateTranscriptionSettings: (patch) =>
      set((s) => {
        Object.assign(s.transcriptionSettings, patch);
      }),

    setArrangementMode: (mode) =>
      set((s) => {
        s.arrangementMode = mode;
      }),

    saveCopilotSettingsToBackend: async (apiKeyOverride) => {
      const state = get();
      const effectiveApiKey = (apiKeyOverride ?? state.copilotRuntimeApiKey).trim();
      if (apiKeyOverride !== undefined && apiKeyOverride !== state.copilotRuntimeApiKey) {
        set((s) => {
          s.copilotRuntimeApiKey = apiKeyOverride;
        });
      }
      try {
        if (state.backendConnected) {
          await updateCopilotConfigApi(
            state.copilotSettings,
            effectiveApiKey || undefined,
          );
        }
        set((s) => {
          s.copilotError = null;
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        set((s) => {
          s.copilotError = msg;
        });
        state.pushToast('error', 'Failed to save Copilot settings', msg);
        return false;
      }
      const keyNote = effectiveApiKey ? ' · API key active in memory' : '';
      state.pushToast(
        'success',
        'Studio settings saved',
        state.copilotSettings.enabled
          ? `Copilot: ${state.copilotSettings.provider} (${state.copilotSettings.model || 'default'})${keyNote}`
          : 'Copilot disabled · 100% offline local mode',
      );
      return true;
    },

    cancelCopilotRequest: () => {
      if (activeCopilotAbortController) {
        activeCopilotAbortController.abort();
        activeCopilotAbortController = null;
      }
      set((s) => {
        s.isCopilotBusy = false;
        s.copilotError = null;
      });
      get().pushToast('info', 'Copilot request cancelled');
    },

    runOfflineCopilotCommand: (prompt) => {
      const state = get();
      if (!prompt.trim()) return;
      const offlineSuggestions = parseOfflineCopilotCommand(prompt, state.activeProject);
      if (offlineSuggestions.length > 0) {
        set((s) => {
          s.copilotSuggestions = [...offlineSuggestions, ...s.copilotSuggestions];
          s.copilotError = null;
        });
        state.pushToast(
          'success',
          `Instant offline command ready: ${offlineSuggestions[0].title}`,
          'Review & click Accept below (Undoable via Ctrl/Cmd+Z)',
        );
      } else {
        const hint =
          'Offline Command Mode understood no matching edit. Try: "add pedal pause marks", "add a pedal symbol at the beginning", "use Ped. symbol for all pedals", "add mf at bar 2", "add cresc from bar 1 to bar 4", "change key to G major at bar 5", "change time signature to 7/8 at bar 3".';
        set((s) => {
          s.copilotError = hint;
        });
        state.pushToast(
          'info',
          'Offline command not recognized',
          'Try pedal pause marks, dynamics, key, meter, tempo, or chords',
        );
      }
    },

    runCopilotPolish: async () => {
      const state = get();
      if (!state.copilotSettings.enabled) {
        state.pushToast(
          'info',
          'Musicality Copilot is disabled by default',
          'Enable Tailscale Ollama, Gemini, or another provider in Settings.',
        );
        return;
      }

      if (activeCopilotAbortController) {
        activeCopilotAbortController.abort();
      }
      const controller = new AbortController();
      activeCopilotAbortController = controller;
      const timeoutMs = Math.max(360_000, (state.copilotSettings.timeoutSeconds || 120) * 3000);
      const totalMeasures = Math.max(1, state.activeProject.score.measures.length);
      let reqStart =
        state.copilotTargetStartMeasure !== null
          ? Math.max(1, Math.min(totalMeasures, state.copilotTargetStartMeasure))
          : null;
      let reqEnd =
        state.copilotTargetEndMeasure !== null
          ? Math.max(1, Math.min(totalMeasures, state.copilotTargetEndMeasure))
          : null;
      if (reqStart !== null && reqEnd !== null && reqStart > reqEnd) {
        [reqStart, reqEnd] = [reqEnd, reqStart];
      }

      set((s) => {
        s.isCopilotBusy = true;
        s.copilotError = null;
        s.copilotRejectedReasons = [];
      });

      const projectId = state.activeProject.manifest.projectId;
      if (state.backendConnected) {
        try {
          await updateCopilotConfigApi(
            state.copilotSettings,
            state.copilotRuntimeApiKey.trim() || undefined,
            controller.signal,
          );
          const data = await copilotPolishApi(
            projectId,
            state.copilotSettings.allowAudioExcerpts,
            state.copilotPreservePlayedPitches,
            {
              signal: controller.signal,
              timeoutMs,
              startMeasure: reqStart,
              endMeasure: reqEnd,
            },
          );
          if (controller.signal.aborted) return;
          const suggestions = data.suggestions ?? [];
          const rejectedReasons = data.rejectedReasons ?? [];
          set((s) => {
            s.copilotSuggestions = suggestions;
            s.copilotRejectedReasons = rejectedReasons;
            s.isCopilotBusy = false;
            s.copilotError = null;
          });
          if (suggestions.length === 0) {
            state.pushToast(
              'info',
              'No polish patches suggested',
              rejectedReasons.length > 0
                ? `${rejectedReasons.length} suggestion(s) skipped by safety validator.`
                : 'Your score already looks clean to the active Copilot model.',
            );
          }
          return;
        } catch (err) {
          if (controller.signal.aborted || isAbortError(err)) {
            set((s) => {
              s.isCopilotBusy = false;
            });
            return;
          }
          const msg = err instanceof Error ? err.message : String(err);
          set((s) => {
            s.isCopilotBusy = false;
            s.copilotError = msg;
          });
          state.pushToast('error', 'Copilot polish failed', msg);
          return;
        } finally {
          if (activeCopilotAbortController === controller) {
            activeCopilotAbortController = null;
          }
        }
      }

      if (activeCopilotAbortController === controller) {
        activeCopilotAbortController = null;
      }

      // Deterministic offline preview suggestions (only when backend is offline)
      const previewSuggestions: CopilotSuggestion[] = [
        {
          suggestionId: `sug_expr_${Date.now()}`,
          scope: 'tempo_text',
          title: 'Add expressive character subtitle',
          rationale:
            'C minor 4/4 rubato contour with lyrical dotted-quarter theme suits "Andante cantabile, con rubato".',
          startMeasure: 1,
          endMeasure: 4,
          commands: [
            {
              commandId: 'cp_1',
              commandType: 'update_metadata',
              timestampIso: new Date().toISOString(),
              description: 'Set expressive tempo text',
              payload: { tempoText: 'Andante cantabile, con rubato (♩ = 68)' },
              inversePayload: {},
              source: 'copilot',
            },
          ],
          status: 'pending',
        },
        {
          suggestionId: `sug_dyn_${Date.now() + 1}`,
          scope: 'expression',
          title: 'Add dolce character marking at Bar 17',
          rationale: 'Soft melodic reprise in the middle section benefits from a clear "dolce" cue.',
          startMeasure: 17,
          endMeasure: 20,
          commands: [
            {
              commandId: 'cp_2',
              commandType: 'apply_copilot_patch',
              timestampIso: new Date().toISOString(),
              description: 'Insert dolce expression at bar 17',
              payload: { measureNumber: 17, text: 'dolce' },
              inversePayload: {},
              source: 'copilot',
            },
          ],
          status: 'pending',
        },
      ];

      set((s) => {
        s.copilotSuggestions = previewSuggestions;
        s.isCopilotBusy = false;
      });
    },

    askCopilot: async (prompt) => {
      const state = get();
      if (!prompt.trim()) return;

      // 100% Offline Built-In Musical Command Assistant (instant, zero LLM calls)
      if (!state.copilotSettings.enabled) {
        state.runOfflineCopilotCommand(prompt);
        return;
      }

      if (activeCopilotAbortController) {
        activeCopilotAbortController.abort();
      }
      const controller = new AbortController();
      activeCopilotAbortController = controller;
      const timeoutMs = Math.max(360_000, (state.copilotSettings.timeoutSeconds || 120) * 3000);
      const totalMeasures = Math.max(1, state.activeProject.score.measures.length);
      let reqStart =
        state.copilotTargetStartMeasure !== null
          ? Math.max(1, Math.min(totalMeasures, state.copilotTargetStartMeasure))
          : null;
      let reqEnd =
        state.copilotTargetEndMeasure !== null
          ? Math.max(1, Math.min(totalMeasures, state.copilotTargetEndMeasure))
          : null;
      if (reqStart !== null && reqEnd !== null && reqStart > reqEnd) {
        [reqStart, reqEnd] = [reqEnd, reqStart];
      }

      set((s) => {
        s.isCopilotBusy = true;
        s.copilotError = null;
        s.copilotRejectedReasons = [];
      });

      const projectId = state.activeProject.manifest.projectId;
      if (state.backendConnected) {
        try {
          await updateCopilotConfigApi(
            state.copilotSettings,
            state.copilotRuntimeApiKey.trim() || undefined,
            controller.signal,
          );
          const data = await copilotAskApi(
            projectId,
            prompt,
            state.copilotSettings.allowAudioExcerpts,
            state.copilotPreservePlayedPitches,
            {
              signal: controller.signal,
              timeoutMs,
              startMeasure: reqStart,
              endMeasure: reqEnd,
            },
          );
          if (controller.signal.aborted) return;
          const incoming = data.suggestions ?? [];
          const rejectedReasons = data.rejectedReasons ?? [];
          set((s) => {
            s.copilotSuggestions = [...incoming, ...s.copilotSuggestions];
            s.copilotRejectedReasons = rejectedReasons;
            s.isCopilotBusy = false;
            s.copilotError = null;
          });
          if (incoming.length === 0) {
            state.pushToast(
              'info',
              'Copilot returned no editable patches for that prompt',
              rejectedReasons.length > 0
                ? `${rejectedReasons.length} suggestion(s) skipped by safety validator.`
                : undefined,
            );
          }
          return;
        } catch (err) {
          if (controller.signal.aborted || isAbortError(err)) {
            set((s) => {
              s.isCopilotBusy = false;
            });
            return;
          }
          const msg = err instanceof Error ? err.message : String(err);
          const localFallback = parseOfflineCopilotCommand(prompt, state.activeProject);
          if (localFallback.length > 0) {
            set((s) => {
              s.copilotSuggestions = [...localFallback, ...s.copilotSuggestions];
              s.isCopilotBusy = false;
              s.copilotError = `LLM unavailable (${msg}) — generated instant offline patch instead.`;
            });
            state.pushToast('info', `Offline fallback ready: ${localFallback[0].title}`);
            return;
          }
          set((s) => {
            s.isCopilotBusy = false;
            s.copilotError = msg;
          });
          state.pushToast('error', 'Copilot request failed', msg);
          return;
        } finally {
          if (activeCopilotAbortController === controller) {
            activeCopilotAbortController = null;
          }
        }
      }

      if (activeCopilotAbortController === controller) {
        activeCopilotAbortController = null;
      }

      const offlineMatches = parseOfflineCopilotCommand(prompt, state.activeProject);
      if (offlineMatches.length > 0) {
        set((s) => {
          s.copilotSuggestions = [...offlineMatches, ...s.copilotSuggestions];
          s.isCopilotBusy = false;
          s.copilotError = null;
        });
        return;
      }

      const customSug: CopilotSuggestion = {
        suggestionId: `sug_ask_${Date.now()}`,
        scope: 'expression',
        title: `Apply: "${prompt.slice(0, 48)}"`,
        rationale: `Generated reviewable diff patch for prompt via ${state.copilotSettings.provider}.`,
        startMeasure: 1,
        endMeasure: 8,
        commands: [
          {
            commandId: `cp_ask_${Date.now()}`,
            commandType: 'apply_copilot_patch',
            timestampIso: new Date().toISOString(),
            description: prompt.slice(0, 60),
            payload: { op: 'set_character_direction', measureNumber: 1, text: prompt.slice(0, 32) },
            inversePayload: {},
            source: 'copilot',
          },
        ],
        status: 'pending',
      };

      set((s) => {
        s.copilotSuggestions = [customSug, ...s.copilotSuggestions];
        s.isCopilotBusy = false;
      });
    },

    acceptCopilotSuggestion: (suggestionId) => {
      const state = get();
      const sug = state.copilotSuggestions.find((x) => x.suggestionId === suggestionId);
      if (!sug || sug.status !== 'pending') return;

      const cmd = createCopilotPatchCommand(
        `Copilot: ${sug.title}`,
        (bundle) => {
          applyCopilotCommandsToBundle(bundle, sug.commands);
        },
        state.activeProject,
      );

      state.executeCommand(cmd);
      set((s) => {
        const target = s.copilotSuggestions.find((x) => x.suggestionId === suggestionId);
        if (target) target.status = 'accepted';
      });
      state.pushToast('success', `Accepted: ${sug.title}`, 'Undoable via Ctrl/Cmd+Z');
    },

    acceptAllCopilotSuggestions: () => {
      const state = get();
      const pending = state.copilotSuggestions.filter((x) => x.status === 'pending');
      if (pending.length === 0) return;

      const allCommands = pending.flatMap((sug) => sug.commands);
      const pendingIds = new Set(pending.map((sug) => sug.suggestionId));
      const cmd = createCopilotPatchCommand(
        `Copilot: Accept All (${pending.length} suggestions)`,
        (bundle) => {
          applyCopilotCommandsToBundle(bundle, allCommands);
        },
        state.activeProject,
      );

      state.executeCommand(cmd);
      set((s) => {
        for (const sug of s.copilotSuggestions) {
          if (pendingIds.has(sug.suggestionId)) {
            sug.status = 'accepted';
          }
        }
      });
      state.pushToast(
        'success',
        `Accepted all ${pending.length} Copilot suggestions`,
        'Undoable in 1 step via Ctrl/Cmd+Z',
      );
    },

    rejectCopilotSuggestion: (suggestionId) =>
      set((s) => {
        const target = s.copilotSuggestions.find((x) => x.suggestionId === suggestionId);
        if (target) target.status = 'rejected';
      }),

    clearCopilotSuggestions: () =>
      set((s) => {
        s.copilotSuggestions = [];
        s.copilotRejectedReasons = [];
      }),

    fetchProjectsFromBackend: async () => {
      try {
        const [list, copilotCfg] = await Promise.all([
          listProjectsApi(),
          getCopilotConfigApi().catch(() => null),
        ]);
        if (list.length > 0) {
          const rememberedId = readRememberedProjectId();
          const targetId =
            rememberedId && list.some((p) => p.projectId === rememberedId)
              ? rememberedId
              : list[0].projectId;

          const bundle = await getProjectApi(targetId);
          set((s) => {
            s.projects = list;
            s.activeProject = bundle;
            s.projectCache[bundle.manifest.projectId] = bundle;
            s.selectedNoteId = bundle.score.measures[0]?.notes[0]?.noteId ?? null;
            s.backendConnected = true;
            s.backendStatusText = 'Local Engine Connected';
            s.lastSavedIso = bundle.manifest.updatedAtIso;
            if (copilotCfg?.settings) {
              s.copilotSettings = { ...DEFAULT_COPILOT_SETTINGS, ...copilotCfg.settings };
            }
          });
        } else if (copilotCfg?.settings) {
          set((s) => {
            s.backendConnected = true;
            s.backendStatusText = 'Local Engine Connected';
            s.copilotSettings = { ...DEFAULT_COPILOT_SETTINGS, ...copilotCfg.settings };
          });
        }
      } catch {
        // Graceful offline fallback: keep bundled Nocturne sample active
      }
    },

    saveActiveProjectToBackend: async () => {
      cancelPendingAutoSave();
      const state = get();
      if (!state.backendConnected) return false;
      const proj = state.activeProject;
      set((s) => {
        s.isSaving = true;
      });
      try {
        const updated = await updateProjectApi(proj.manifest.projectId, {
          name: proj.manifest.name,
          audioMeta: proj.audioMeta,
          performance: proj.performance ?? null,
          musicality: proj.musicality ?? null,
          score: proj.score,
          pinnedOverrides: proj.pinnedOverrides,
        });
        set((s) => {
          s.isSaving = false;
          s.hasUnsavedChanges = false;
          s.lastSavedIso = updated.manifest.updatedAtIso;
          s.activeProject.manifest = updated.manifest;
          s.projectCache[updated.manifest.projectId] = s.activeProject;
        });
        return true;
      } catch {
        set((s) => {
          s.isSaving = false;
        });
        return false;
      }
    },

    selectProject: async (projectId) => {
      const state = get();
      writeRememberedProjectId(projectId);
      if (projectId === state.activeProject.manifest.projectId && !state.backendConnected) return;

      if (state.backendConnected) {
        try {
          const bundle = await getProjectApi(projectId);
          set((s) => {
            s.activeProject = bundle;
            s.projectCache[projectId] = bundle;
            s.selectedNoteId = bundle.score.measures[0]?.notes[0]?.noteId ?? null;
            s.undoStack = [];
            s.redoStack = [];
            s.copilotTargetStartMeasure = null;
            s.copilotTargetEndMeasure = null;
            s.copilotRejectedReasons = [];
            s.lastSavedIso = bundle.manifest.updatedAtIso;
          });
          return;
        } catch {
          // Fallback to cache below
        }
      }

      if (state.projectCache[projectId]) {
        set((s) => {
          s.activeProject = s.projectCache[projectId];
          s.selectedNoteId = s.activeProject.score.measures[0]?.notes[0]?.noteId ?? null;
          s.undoStack = [];
          s.redoStack = [];
          s.copilotTargetStartMeasure = null;
          s.copilotTargetEndMeasure = null;
          s.copilotRejectedReasons = [];
        });
      }
    },

    createNewProject: async (title, composer) => {
      const state = get();
      if (state.backendConnected) {
        try {
          const created = await createProjectApi({
            name: title,
            title,
            composer: composer || 'Rubato Studio',
          });
          const summary = buildSummaryFromBundle(created);
          writeRememberedProjectId(created.manifest.projectId);
          set((s) => {
            s.projectCache[created.manifest.projectId] = created;
            s.projects = [summary, ...s.projects.filter((p) => p.projectId !== created.manifest.projectId)];
            s.activeProject = created;
            s.selectedNoteId = created.score.measures[0]?.notes[0]?.noteId ?? null;
            s.undoStack = [];
            s.redoStack = [];
            s.copilotTargetStartMeasure = null;
            s.copilotTargetEndMeasure = null;
            s.copilotRejectedReasons = [];
            s.mode = 'score';
            s.lastSavedIso = created.manifest.updatedAtIso;
          });
          state.pushToast('success', `Created project "${title}"`);
          return;
        } catch {
          // Fall back to offline local project creation below
        }
      }

      const base = getBundledNocturneBundle();
      const newId = `proj_${Date.now().toString(36)}`;
      const nowIso = new Date().toISOString();
      base.manifest.projectId = newId;
      base.manifest.name = title;
      base.manifest.createdAtIso = nowIso;
      base.manifest.updatedAtIso = nowIso;
      base.score.metadata.title = title;
      base.score.metadata.composer = composer || 'Rubato Studio';
      base.score.metadata.subtitle = 'New Studio Session';
      base.score.measures = base.score.measures.slice(0, 8);
      const summary = buildSummaryFromBundle(base);

      set((s) => {
        s.projectCache[newId] = base;
        s.projects = [summary, ...s.projects];
        s.activeProject = base;
        s.selectedNoteId = base.score.measures[0]?.notes[0]?.noteId ?? null;
        s.undoStack = [];
        s.redoStack = [];
        s.mode = 'score';
      });
      state.pushToast('success', `Created project "${title}"`);
    },

    renameProject: async (projectId, title, composer) => {
      const cleanTitle = title.trim();
      if (!cleanTitle) return;
      const cleanComposer = composer && composer.trim() ? composer.trim() : null;
      const state = get();

      if (projectId === state.activeProject.manifest.projectId) {
        state.updateMetadata({ title: cleanTitle, composer: cleanComposer });
        if (state.backendConnected) {
          await get().saveActiveProjectToBackend();
        }
        get().pushToast(
          'success',
          `Updated "${cleanTitle}"`,
          cleanComposer ? `Composer: ${cleanComposer}` : undefined,
        );
        return;
      }

      if (state.backendConnected) {
        try {
          const target = await getProjectApi(projectId);
          target.manifest.name = cleanTitle;
          target.score.metadata.title = cleanTitle;
          target.score.metadata.composer = cleanComposer;
          const updated = await updateProjectApi(projectId, {
            name: cleanTitle,
            audioMeta: target.audioMeta,
            performance: target.performance ?? null,
            musicality: target.musicality ?? null,
            score: target.score,
            pinnedOverrides: target.pinnedOverrides,
          });
          set((s) => {
            s.projectCache[projectId] = updated;
            const summary = s.projects.find((p) => p.projectId === projectId);
            if (summary) {
              summary.name = cleanTitle;
              summary.title = cleanTitle;
              summary.composer = cleanComposer;
              summary.updatedAtIso = updated.manifest.updatedAtIso;
            }
          });
          get().pushToast(
            'success',
            `Updated "${cleanTitle}"`,
            cleanComposer ? `Composer: ${cleanComposer}` : undefined,
          );
          return;
        } catch (err) {
          get().pushToast('error', `Failed to rename project`, String(err));
          return;
        }
      }

      set((s) => {
        const cached = s.projectCache[projectId];
        if (cached) {
          cached.manifest.name = cleanTitle;
          cached.score.metadata.title = cleanTitle;
          cached.score.metadata.composer = cleanComposer;
        }
        const summary = s.projects.find((p) => p.projectId === projectId);
        if (summary) {
          summary.name = cleanTitle;
          summary.title = cleanTitle;
          summary.composer = cleanComposer;
        }
      });
      get().pushToast(
        'success',
        `Updated "${cleanTitle}"`,
        cleanComposer ? `Composer: ${cleanComposer}` : undefined,
      );
    },

    duplicateProject: (projectId) => {
      const state = get();
      const source = state.projectCache[projectId] ?? state.activeProject;
      const copy = structuredClone(source);
      const newId = `${projectId}_copy_${Date.now().toString(36).slice(-4)}`;
      copy.manifest.projectId = newId;
      copy.manifest.name = `${copy.manifest.name} (Copy)`;
      copy.score.metadata.title = `${copy.score.metadata.title} (Copy)`;
      copy.manifest.updatedAtIso = new Date().toISOString();
      const summary = buildSummaryFromBundle(copy);

      set((s) => {
        s.projectCache[newId] = copy;
        s.projects = [summary, ...s.projects];
      });
      state.pushToast('success', `Duplicated "${copy.score.metadata.title}"`);
    },

    deleteProject: (projectId) => {
      const state = get();
      if (state.projects.length <= 1) {
        state.pushToast('info', 'Keep at least one project in the library');
        return;
      }
      if (state.backendConnected) {
        void deleteProjectApi(projectId).catch(() => {});
      }
      set((s) => {
        s.projects = s.projects.filter((p) => p.projectId !== projectId);
        delete s.projectCache[projectId];
        if (s.activeProject.manifest.projectId === projectId) {
          const nextId = s.projects[0]?.projectId;
          if (nextId && s.projectCache[nextId]) {
            s.activeProject = s.projectCache[nextId];
          }
        }
      });
      state.pushToast('info', 'Removed project from library');
    },

    replaceActiveProject: (bundle) => {
      writeRememberedProjectId(bundle.manifest.projectId);
      set((s) => {
        const prevId = s.activeProject.manifest.projectId;
        const id = bundle.manifest.projectId;
        s.activeProject = bundle;
        s.projectCache[id] = bundle;
        const summary = buildSummaryFromBundle(bundle);
        const existingIdx = s.projects.findIndex((p) => p.projectId === id);
        if (existingIdx >= 0) s.projects[existingIdx] = summary;
        else s.projects.unshift(summary);
        s.selectedNoteId = bundle.score.measures[0]?.notes[0]?.noteId ?? null;
        s.undoStack = [];
        s.redoStack = [];
        if (prevId !== id) {
          s.copilotTargetStartMeasure = null;
          s.copilotTargetEndMeasure = null;
          s.copilotRejectedReasons = [];
        }
        s.lastSavedIso = bundle.manifest.updatedAtIso;
      });
    },
  })),
);
