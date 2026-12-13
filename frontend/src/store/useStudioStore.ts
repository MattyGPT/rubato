import { create } from 'zustand';
import { immer } from 'zustand/middleware/immer';
import type {
  PageMarginsMm,
  PaperSizePreset,
  ProjectBundle,
  ProjectSummary,
  ScoreMetadata,
  ScoreTextFontName,
  SmuflFontName,
} from '@rubato/schema';
import { buildSummaryFromBundle, getBundledNocturneBundle } from '@/data/nocturneFixture';
import { PAPER_PRESETS, type PaperSurfaceTheme } from '@/score-engine/presets';
import { buildLinkageIndex } from './linkageIndex';

export type StudioMode = 'library' | 'studio' | 'score' | 'engrave';
export type InspectorTab = 'note' | 'engraving' | 'metadata';

interface StudioState {
  mode: StudioMode;
  inspectorTab: InspectorTab;
  projects: ProjectSummary[];
  activeProject: ProjectBundle;
  backendConnected: boolean;
  backendStatusText: string;

  selectedNoteId: string | null;
  hoveredNoteId: string | null;
  paperSurface: PaperSurfaceTheme;
  zoom: number;
  showConfidenceOverlay: boolean;

  setMode: (mode: StudioMode) => void;
  setInspectorTab: (tab: InspectorTab) => void;
  setSelectedNoteId: (noteId: string | null) => void;
  setHoveredNoteId: (noteId: string | null) => void;
  setPaperSurface: (surface: PaperSurfaceTheme) => void;
  setZoom: (zoom: number) => void;
  toggleConfidenceOverlay: () => void;

  setMusicFont: (font: SmuflFontName) => void;
  setTextFont: (font: ScoreTextFontName) => void;
  setPaperPreset: (preset: Exclude<PaperSizePreset, 'custom'>) => void;
  setRastralUnit: (unit: number) => void;
  setFacingPages: (facing: boolean) => void;
  updateMargins: (partial: Partial<PageMarginsMm>) => void;
  updateMetadata: (partial: Partial<ScoreMetadata>) => void;
  toggleMeasurePin: (measureNumber: number) => void;
  selectNextUncertainNote: (direction?: 1 | -1) => void;

  fetchProjectsFromBackend: () => Promise<void>;
  selectProject: (projectId: string) => Promise<void>;
}

const initialBundle = getBundledNocturneBundle();
const initialSummary = buildSummaryFromBundle(initialBundle);
const firstNoteId = initialBundle.score.measures[0]?.notes[0]?.noteId ?? null;

export const useStudioStore = create<StudioState>()(
  immer((set, get) => ({
    mode: 'score',
    inspectorTab: 'note',
    projects: [initialSummary],
    activeProject: initialBundle,
    backendConnected: false,
    backendStatusText: 'Local Studio Fixture',

    selectedNoteId: firstNoteId,
    hoveredNoteId: null,
    paperSurface: 'ivory',
    zoom: 1.0,
    showConfidenceOverlay: true,

    setMode: (mode) =>
      set((s) => {
        s.mode = mode;
        if (mode === 'engrave' && s.inspectorTab === 'note') {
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
        if (noteId && s.mode === 'score') {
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
        s.activeProject.score.pageSetup.verovioUnit = unit;
      }),

    setFacingPages: (facing) =>
      set((s) => {
        s.activeProject.score.pageSetup.facingPagePreview = facing;
      }),

    updateMargins: (partial) =>
      set((s) => {
        Object.assign(s.activeProject.score.pageSetup.marginsMm, partial);
      }),

    updateMetadata: (partial) =>
      set((s) => {
        Object.assign(s.activeProject.score.metadata, partial);
        const proj = s.projects.find(
          (p) => p.projectId === s.activeProject.manifest.projectId,
        );
        if (proj && partial.title !== undefined) {
          proj.title = partial.title;
        }
        if (proj && partial.composer !== undefined) {
          proj.composer = partial.composer;
        }
      }),

    toggleMeasurePin: (measureNumber) =>
      set((s) => {
        const measure = s.activeProject.score.measures.find(
          (m) => m.measureNumber === measureNumber,
        );
        if (!measure) return;
        measure.userPinned = !measure.userPinned;
        const pinnedSet = new Set(s.activeProject.pinnedOverrides.pinnedMeasureNumbers);
        if (measure.userPinned) {
          pinnedSet.add(measureNumber);
        } else {
          pinnedSet.delete(measureNumber);
        }
        s.activeProject.pinnedOverrides.pinnedMeasureNumbers = [...pinnedSet].sort(
          (a, b) => a - b,
        );
      }),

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
      set((s) => {
        s.selectedNoteId = idx.uncertainNoteIds[nextPos];
        s.inspectorTab = 'note';
      });
    },

    fetchProjectsFromBackend: async () => {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 1800);
        const res = await fetch('/api/projects', {
          signal: controller.signal,
          headers: { Accept: 'application/json' },
        });
        clearTimeout(timer);
        if (!res.ok) return;
        const data = (await res.json()) as ProjectSummary[] | { projects?: ProjectSummary[] };
        const list = Array.isArray(data) ? data : data.projects ?? [];
        if (list.length > 0) {
          set((s) => {
            s.projects = list;
            s.backendConnected = true;
            s.backendStatusText = 'Local Engine Connected';
          });
        }
      } catch {
        // Graceful offline fallback: keep bundled Nocturne sample active
      }
    },

    selectProject: async (projectId) => {
      const state = get();
      if (projectId === state.activeProject.manifest.projectId) return;

      if (state.backendConnected) {
        try {
          const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}`, {
            headers: { Accept: 'application/json' },
          });
          if (res.ok) {
            const bundle = (await res.json()) as ProjectBundle;
            set((s) => {
              s.activeProject = bundle;
              s.selectedNoteId = bundle.score.measures[0]?.notes[0]?.noteId ?? null;
              s.hoveredNoteId = null;
            });
            return;
          }
        } catch {
          // Fallback silently
        }
      }
    },
  })),
);
