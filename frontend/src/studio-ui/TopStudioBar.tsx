import React from 'react';
import {
  BookOpen,
  Download,
  FileText,
  HelpCircle,
  History,
  Library,
  Loader2,
  Mic,
  Moon,
  Music2,
  Printer,
  Save,
  Settings,
  Share2,
  Sun,
} from 'lucide-react';
import type { PaperSizePreset, SmuflFontName } from '@rubato/schema';
import {
  PAPER_PRESETS,
  RASTRAL_PRESETS,
  SMUFL_FONTS,
  type PaperSurfaceTheme,
} from '@/score-engine/presets';
import { useStudioStore, type StudioMode } from '@/store/useStudioStore';

export interface TopStudioBarProps {
  isExportingPdf: boolean;
  canExportPdf: boolean;
  onExportPdf: () => void;
}

const MODE_TABS: Array<{ id: StudioMode; label: string; icon: React.ReactNode }> = [
  { id: 'library', label: 'Library', icon: <Library className="h-3.5 w-3.5" /> },
  { id: 'studio', label: 'Studio', icon: <Mic className="h-3.5 w-3.5" /> },
  { id: 'score', label: 'Score & Edit', icon: <Music2 className="h-3.5 w-3.5" /> },
  { id: 'engrave', label: 'Engrave & Print', icon: <Printer className="h-3.5 w-3.5" /> },
];

export const TopStudioBar: React.FC<TopStudioBarProps> = ({
  isExportingPdf,
  canExportPdf,
  onExportPdf,
}) => {
  const mode = useStudioStore((s) => s.mode);
  const setMode = useStudioStore((s) => s.setMode);
  const projects = useStudioStore((s) => s.projects);
  const activeProject = useStudioStore((s) => s.activeProject);
  const backendConnected = useStudioStore((s) => s.backendConnected);
  const isSaving = useStudioStore((s) => s.isSaving);
  const hasUnsavedChanges = useStudioStore((s) => s.hasUnsavedChanges);
  const saveActiveProjectToBackend = useStudioStore((s) => s.saveActiveProjectToBackend);
  const pushToast = useStudioStore((s) => s.pushToast);
  const selectProject = useStudioStore((s) => s.selectProject);

  const paperSurface = useStudioStore((s) => s.paperSurface);
  const setPaperSurface = useStudioStore((s) => s.setPaperSurface);
  const setMusicFont = useStudioStore((s) => s.setMusicFont);
  const setPaperPreset = useStudioStore((s) => s.setPaperPreset);
  const setRastralUnit = useStudioStore((s) => s.setRastralUnit);
  const setExportHubOpen = useStudioStore((s) => s.setExportHubOpen);
  const setSettingsModalOpen = useStudioStore((s) => s.setSettingsModalOpen);
  const setSnapshotsModalOpen = useStudioStore((s) => s.setSnapshotsModalOpen);
  const setShortcutsModalOpen = useStudioStore((s) => s.setShortcutsModalOpen);

  const pageSetup = activeProject.score.pageSetup;

  const cycleSurface = () => {
    const order: PaperSurfaceTheme[] = ['ivory', 'white', 'midnight'];
    const next = order[(order.indexOf(paperSurface) + 1) % order.length];
    setPaperSurface(next);
  };

  return (
    <header
      className="no-print flex h-12 shrink-0 items-center justify-between border-b border-[#2A2F3D] bg-[#171A21] px-4 select-none"
      data-testid="top-studio-bar"
    >
      {/* Left: Brand + 4-Mode Navigation */}
      <div className="flex items-center gap-2.5 min-w-0">
        <div className="flex items-center gap-2 pr-0.5 shrink-0">
          <div className="flex h-7 w-7 items-center justify-center rounded-md border border-[#E5A93C]/35 bg-[#E5A93C]/12 text-[#E5A93C]">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path
                d="M6 19V7.5C6 5.5 7.5 4 9.5 4H14.5C16.5 4 18 5.5 18 7.5C18 9.5 16.5 11 14.5 11H10L17.5 19"
                stroke="currentColor"
                strokeWidth="2.1"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              <circle cx="6.2" cy="19" r="2.1" fill="currentColor" />
            </svg>
          </div>
          <div className="leading-none">
            <div className="font-score-serif text-[15px] font-bold tracking-wide text-[#FCFBF7]">
              Rubato
            </div>
            <div className="mt-0.5 text-[9px] tracking-[0.12em] text-[#8A92A6] uppercase">
              Piano Studio
            </div>
          </div>
        </div>

        <nav
          className="flex items-center rounded-md border border-[#2A2F3D] bg-[#101217] p-0.5"
          aria-label="Studio Workspace Modes"
        >
          {MODE_TABS.map((tab) => {
            const active = mode === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                data-testid={`mode-tab-${tab.id}`}
                onClick={() => setMode(tab.id)}
                className={`flex items-center gap-1.5 whitespace-nowrap rounded px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer ${
                  active
                    ? 'bg-[#212530] text-[#FCFBF7] shadow-sm ring-1 ring-[#E5A93C]/40'
                    : 'text-[#8E96AA] hover:text-[#D5D9E4]'
                }`}
              >
                <span className={active ? 'text-[#E5A93C]' : 'text-[#6E768A]'}>{tab.icon}</span>
                <span>{tab.label}</span>
              </button>
            );
          })}
        </nav>

        {/* Project Selector */}
        <div className="hidden xl:flex items-center gap-1.5 rounded-md border border-[#2A2F3D] bg-[#101217] px-2 py-1">
          <span
            className={`h-1.5 w-1.5 rounded-full ${
              backendConnected ? 'bg-[#3DB8A8]' : 'bg-[#E5A93C]'
            }`}
            title={backendConnected ? 'Connected to local Python engine' : 'Local Studio Fixture'}
          />
          <FileText className="h-3.5 w-3.5 text-[#7D8599]" />
          <select
            aria-label="Active Project"
            data-testid="project-selector"
            value={activeProject.manifest.projectId}
            onChange={(e) => void selectProject(e.target.value)}
            className="max-w-[132px] truncate bg-transparent text-xs font-medium text-[#E8EAF0] focus:outline-none cursor-pointer"
          >
            {projects.map((p) => (
              <option key={p.projectId} value={p.projectId} className="bg-[#171A21] text-[#E8EAF0]">
                {p.title}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Right: Quick Engraving Controls + Export Hub + Settings + Export Vector PDF */}
      <div className="flex items-center gap-1.5">
        <label className="flex items-center gap-1 rounded-md border border-[#2A2F3D] bg-[#101217] px-2 py-1 text-[11px] text-[#8E96AA]">
          <span className="hidden 2xl:inline">SMuFL</span>
          <select
            aria-label="SMuFL Music Font"
            data-testid="smufl-font-select"
            value={pageSetup.musicFont}
            onChange={(e) => setMusicFont(e.target.value as SmuflFontName)}
            className="bg-transparent font-medium text-[#FCFBF7] focus:outline-none cursor-pointer"
          >
            {SMUFL_FONTS.map((f) => (
              <option key={f.id} value={f.id} className="bg-[#171A21] text-[#E8EAF0]">
                {f.label}
              </option>
            ))}
          </select>
        </label>

        <label className="flex items-center gap-1 rounded-md border border-[#2A2F3D] bg-[#101217] px-2 py-1 text-[11px] text-[#8E96AA]">
          <span className="hidden 2xl:inline">Paper</span>
          <select
            aria-label="Paper Size"
            data-testid="paper-size-select"
            value={pageSetup.paperSize === 'custom' ? 'letter' : pageSetup.paperSize}
            onChange={(e) =>
              setPaperPreset(e.target.value as Exclude<PaperSizePreset, 'custom'>)
            }
            className="bg-transparent font-medium text-[#FCFBF7] focus:outline-none cursor-pointer"
          >
            {Object.values(PAPER_PRESETS).map((preset) => (
              <option
                key={preset.id}
                value={preset.id}
                className="bg-[#171A21] text-[#E8EAF0]"
              >
                {preset.shortLabel}
              </option>
            ))}
          </select>
        </label>

        <label className="hidden lg:flex items-center gap-1 rounded-md border border-[#2A2F3D] bg-[#101217] px-2 py-1 text-[11px] text-[#8E96AA]">
          <select
            aria-label="Rastral Size"
            data-testid="rastral-select"
            value={
              RASTRAL_PRESETS.some((r) => Math.abs(r.verovioUnit - pageSetup.verovioUnit) < 0.05)
                ? pageSetup.verovioUnit
                : 9.0
            }
            onChange={(e) => setRastralUnit(Number(e.target.value))}
            className="bg-transparent font-mono-tabular font-medium text-[#FCFBF7] focus:outline-none cursor-pointer"
          >
            {RASTRAL_PRESETS.map((r) => (
              <option
                key={r.id}
                value={r.verovioUnit}
                className="bg-[#171A21] text-[#E8EAF0]"
              >
                {r.staffHeightMm.toFixed(1)}mm
              </option>
            ))}
          </select>
        </label>

        <button
          type="button"
          data-testid="paper-surface-toggle"
          onClick={cycleSurface}
          title={`Paper surface: ${paperSurface}`}
          className="flex items-center gap-1 rounded-md border border-[#2A2F3D] bg-[#101217] px-2 py-1 text-[11px] font-medium text-[#D5D9E4] hover:border-[#3E465B] hover:bg-[#212530] transition-colors cursor-pointer"
        >
          {paperSurface === 'midnight' ? (
            <Moon className="h-3.5 w-3.5 text-[#8B7CF6]" />
          ) : paperSurface === 'white' ? (
            <Sun className="h-3.5 w-3.5 text-[#FCFBF7]" />
          ) : (
            <BookOpen className="h-3.5 w-3.5 text-[#E5A93C]" />
          )}
          <span className="hidden xl:inline capitalize">{paperSurface}</span>
        </button>

        {/* Live Backend Save Button (visible when connected to FastAPI engine) */}
        {backendConnected && (
          <button
            type="button"
            data-testid="save-project-btn"
            disabled={isSaving}
            onClick={async () => {
              const ok = await saveActiveProjectToBackend();
              if (ok) pushToast('success', 'Saved project to .pscribe storage');
            }}
            title="Persist active project to local .pscribe workspace (Ctrl/Cmd+S)"
            className="flex items-center gap-1 whitespace-nowrap rounded-md border border-[#3DB8A8]/40 bg-[#3DB8A8]/12 px-2 py-1 text-[11px] font-medium text-[#3DB8A8] hover:bg-[#3DB8A8]/22 transition-colors cursor-pointer"
          >
            <Save className="h-3.5 w-3.5" />
            <span className="hidden xl:inline">
              {isSaving ? 'Saving…' : hasUnsavedChanges ? 'Saving…' : 'Saved'}
            </span>
          </button>
        )}

        {/* Named Version Snapshots Button */}
        <button
          type="button"
          data-testid="open-snapshots-btn"
          onClick={() => setSnapshotsModalOpen(true)}
          title="Named Version Snapshots & 1-Click Restore"
          className="flex h-7 w-7 items-center justify-center rounded-md border border-[#2A2F3D] bg-[#101217] text-[#8E96AA] hover:border-[#E5A93C]/50 hover:text-[#FCFBF7] transition-colors cursor-pointer"
        >
          <History className="h-3.5 w-3.5" />
        </button>

        {/* Export / Import Hub Button */}
        <button
          type="button"
          data-testid="open-export-hub-btn"
          onClick={() => setExportHubOpen(true)}
          title="Export & Import Hub (PDF, MusicXML 4.0, MIDI, Audio, .pscribe)"
          className="flex items-center gap-1 whitespace-nowrap rounded-md border border-[#2A2F3D] bg-[#212530] px-2 py-1 text-[11px] font-medium text-[#FCFBF7] hover:border-[#3E465B] hover:bg-[#2A2F3D] transition-colors cursor-pointer"
        >
          <Share2 className="h-3.5 w-3.5 text-[#3DB8A8]" />
          <span className="hidden 2xl:inline">Export Hub</span>
        </button>

        {/* Keyboard Shortcuts Help (?) Button */}
        <button
          type="button"
          data-testid="open-shortcuts-btn"
          onClick={() => setShortcutsModalOpen(true)}
          title="Keyboard Shortcuts (?)"
          className="flex h-7 w-7 items-center justify-center rounded-md border border-[#2A2F3D] bg-[#101217] text-[#8E96AA] hover:border-[#3E465B] hover:text-[#FCFBF7] transition-colors cursor-pointer"
        >
          <HelpCircle className="h-3.5 w-3.5" />
        </button>

        {/* Settings Button (Copilot + Tailscale GPU) */}
        <button
          type="button"
          data-testid="open-settings-btn"
          onClick={() => setSettingsModalOpen(true)}
          title="Engine & Optional Copilot Settings"
          className="flex h-7 w-7 items-center justify-center rounded-md border border-[#2A2F3D] bg-[#101217] text-[#8E96AA] hover:border-[#3E465B] hover:text-[#FCFBF7] transition-colors cursor-pointer"
        >
          <Settings className="h-3.5 w-3.5" />
        </button>

        {/* Primary Export Vector PDF Button */}
        <button
          type="button"
          data-testid="export-pdf-button"
          disabled={!canExportPdf || isExportingPdf}
          onClick={onExportPdf}
          className="flex items-center gap-1.5 whitespace-nowrap rounded-md bg-[#E5A93C] px-2.5 py-1.5 text-xs font-semibold text-[#101217] shadow-sm hover:bg-[#EEB752] disabled:opacity-50 disabled:cursor-not-allowed transition-colors cursor-pointer"
        >
          {isExportingPdf ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Download className="h-3.5 w-3.5" />
          )}
          <span>{isExportingPdf ? 'Exporting…' : 'Export Vector PDF'}</span>
        </button>
      </div>
    </header>
  );
};
