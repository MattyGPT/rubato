import React, { useMemo, useState } from 'react';
import {
  Clock,
  Copy,
  Music2,
  Pencil,
  Plus,
  Printer,
  Search,
  Sparkles,
  Tag,
  Trash2,
  Upload,
} from 'lucide-react';
import { formatKeySignature } from '@/store/linkageIndex';
import { useStudioStore } from '@/store/useStudioStore';

export const LibraryView: React.FC = () => {
  const projects = useStudioStore((s) => s.projects);
  const activeProject = useStudioStore((s) => s.activeProject);
  const librarySearch = useStudioStore((s) => s.librarySearch);
  const libraryTagFilter = useStudioStore((s) => s.libraryTagFilter);

  const selectProject = useStudioStore((s) => s.selectProject);
  const setMode = useStudioStore((s) => s.setMode);
  const setLibrarySearch = useStudioStore((s) => s.setLibrarySearch);
  const setLibraryTagFilter = useStudioStore((s) => s.setLibraryTagFilter);
  const createNewProject = useStudioStore((s) => s.createNewProject);
  const renameProject = useStudioStore((s) => s.renameProject);
  const duplicateProject = useStudioStore((s) => s.duplicateProject);
  const deleteProject = useStudioStore((s) => s.deleteProject);
  const setExportHubOpen = useStudioStore((s) => s.setExportHubOpen);

  const [showCreateForm, setShowCreateForm] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newComposer, setNewComposer] = useState('');
  const [editingProjectId, setEditingProjectId] = useState<string | null>(null);
  const [editTitleDraft, setEditTitleDraft] = useState('');
  const [editComposerDraft, setEditComposerDraft] = useState('');

  const allTags = useMemo(() => {
    const set = new Set<string>();
    for (const p of projects) {
      for (const t of p.tags) set.add(t);
    }
    return [...set].sort();
  }, [projects]);

  const filteredProjects = useMemo(() => {
    const q = librarySearch.trim().toLowerCase();
    return projects.filter((p) => {
      if (libraryTagFilter && !p.tags.includes(libraryTagFilter)) return false;
      if (!q) return true;
      return (
        p.title.toLowerCase().includes(q) ||
        (p.composer ?? '').toLowerCase().includes(q) ||
        p.tags.some((t) => t.toLowerCase().includes(q))
      );
    });
  }, [projects, librarySearch, libraryTagFilter]);

  const formatDuration = (ms: number) => {
    if (!ms) return '—';
    const totalSec = Math.round(ms / 1000);
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    return `${mins}:${secs.toString().padStart(2, '0')}`;
  };

  return (
    <div className="mx-auto max-w-5xl px-8 py-9 space-y-6" data-testid="library-view">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#2A2F3D] pb-5">
        <div>
          <p className="text-[11px] font-semibold tracking-[0.14em] text-[#E5A93C] uppercase">
            Local-First .pscribe Archive
          </p>
          <h1 className="mt-1 font-score-serif text-3xl font-bold text-[#FCFBF7]">
            Studio Library
          </h1>
          <p className="mt-1 text-xs text-[#8E96AA]">
            Play freely. Engrave faithfully. Every project binds lossless 48 kHz audio to your
            canonical score.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setExportHubOpen(true)}
            className="flex items-center gap-1.5 rounded-md border border-[#2A2F3D] bg-[#212530] px-3 py-2 text-xs font-medium text-[#FCFBF7] hover:bg-[#2B3040] cursor-pointer"
          >
            <Upload className="h-3.5 w-3.5 text-[#3DB8A8]" />
            <span>Import</span>
          </button>
          <button
            type="button"
            data-testid="library-new-project-btn"
            onClick={() => setShowCreateForm((v) => !v)}
            className="flex items-center gap-1.5 rounded-md border border-[#E5A93C]/50 bg-[#E5A93C]/12 px-3 py-2 text-xs font-semibold text-[#E5A93C] hover:bg-[#E5A93C]/22 cursor-pointer"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>New Score</span>
          </button>
          <button
            type="button"
            onClick={() => setMode('studio')}
            className="flex items-center gap-1.5 rounded-md bg-[#E5A93C] px-3.5 py-2 text-xs font-semibold text-[#101217] hover:bg-[#EEB752] cursor-pointer"
          >
            <Sparkles className="h-3.5 w-3.5" />
            <span>Record Studio</span>
          </button>
        </div>
      </div>

      {/* Inline New Project Form */}
      {showCreateForm && (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (!newTitle.trim()) return;
            await createNewProject(newTitle.trim(), newComposer.trim());
            setNewTitle('');
            setNewComposer('');
            setShowCreateForm(false);
          }}
          className="flex flex-wrap items-end gap-3 rounded-xl border border-[#E5A93C]/40 bg-[#171A21] p-4"
        >
          <label className="flex-1 min-w-[200px] space-y-1">
            <span className="text-[11px] text-[#8E96AA]">Piece Title</span>
            <input
              type="text"
              required
              data-testid="new-project-title-input"
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
              placeholder="Autumn Prelude in D Minor"
              className="w-full rounded border border-[#2A2F3D] bg-[#101217] px-2.5 py-1.5 text-xs text-[#FCFBF7] focus:border-[#E5A93C] focus:outline-none"
            />
          </label>
          <label className="flex-1 min-w-[180px] space-y-1">
            <span className="text-[11px] text-[#8E96AA]">Composer</span>
            <input
              type="text"
              value={newComposer}
              onChange={(e) => setNewComposer(e.target.value)}
              placeholder="Your Name"
              className="w-full rounded border border-[#2A2F3D] bg-[#101217] px-2.5 py-1.5 text-xs text-[#FCFBF7] focus:border-[#E5A93C] focus:outline-none"
            />
          </label>
          <button
            type="submit"
            data-testid="create-project-submit"
            className="rounded-md bg-[#E5A93C] px-4 py-1.5 text-xs font-semibold text-[#101217] cursor-pointer"
          >
            Create
          </button>
        </form>
      )}

      {/* Search & Tag Filter Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="relative flex-1 min-w-[220px] max-w-sm">
          <Search className="pointer-events-none absolute top-2 left-2.5 h-3.5 w-3.5 text-[#7D8599]" />
          <input
            type="text"
            data-testid="library-search-input"
            value={librarySearch}
            onChange={(e) => setLibrarySearch(e.target.value)}
            placeholder="Search by title, composer, or tag…"
            className="w-full rounded-md border border-[#2A2F3D] bg-[#14171E] py-1.5 pr-3 pl-8 text-xs text-[#FCFBF7] placeholder:text-[#6E768A] focus:border-[#E5A93C] focus:outline-none"
          />
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setLibraryTagFilter(null)}
            className={`rounded-full px-2.5 py-0.5 text-[11px] cursor-pointer ${
              libraryTagFilter === null
                ? 'bg-[#E5A93C] font-semibold text-[#101217]'
                : 'border border-[#2A2F3D] bg-[#14171E] text-[#8E96AA]'
            }`}
          >
            All ({projects.length})
          </button>
          {allTags.slice(0, 6).map((tag) => (
            <button
              key={tag}
              type="button"
              onClick={() => setLibraryTagFilter(libraryTagFilter === tag ? null : tag)}
              className={`rounded-full px-2.5 py-0.5 text-[11px] cursor-pointer ${
                libraryTagFilter === tag
                  ? 'bg-[#3DB8A8] font-semibold text-[#101217]'
                  : 'border border-[#2A2F3D] bg-[#14171E] text-[#8E96AA] hover:text-[#FCFBF7]'
              }`}
            >
              #{tag}
            </button>
          ))}
        </div>
      </div>

      {/* Project Cards */}
      <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
        {filteredProjects.map((p) => {
          const isCurrent = p.projectId === activeProject.manifest.projectId;
          const keyLabel = p.keySignature
            ? formatKeySignature(p.keySignature.fifths, p.keySignature.mode)
            : 'C Major';
          const meterLabel = p.timeSignature
            ? `${p.timeSignature.numerator}/${p.timeSignature.denominator}`
            : '4/4';

          return (
            <div
              key={p.projectId}
              className={`rounded-xl border p-5 transition-colors ${
                isCurrent
                  ? 'border-[#E5A93C]/50 bg-[#171A21]'
                  : 'border-[#2A2F3D] bg-[#14171E] hover:border-[#3A4154]'
              }`}
            >
              {editingProjectId === p.projectId ? (
                <form
                  onSubmit={async (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    if (!editTitleDraft.trim()) return;
                    await renameProject(
                      p.projectId,
                      editTitleDraft.trim(),
                      editComposerDraft.trim() || null,
                    );
                    setEditingProjectId(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.stopPropagation();
                      setEditingProjectId(null);
                    }
                  }}
                  className="space-y-2 rounded-lg border border-[#E5A93C]/40 bg-[#101217] p-3"
                >
                  <label className="block space-y-1">
                    <span className="text-[10px] text-[#8E96AA]">Song Title</span>
                    <input
                      autoFocus
                      type="text"
                      required
                      data-testid={`library-edit-title-${p.projectId}`}
                      value={editTitleDraft}
                      onChange={(e) => setEditTitleDraft(e.target.value)}
                      className="w-full rounded border border-[#2A2F3D] bg-[#171A21] px-2 py-1 text-xs text-[#FCFBF7] focus:border-[#E5A93C] focus:outline-none"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-[10px] text-[#8E96AA]">Composer</span>
                    <input
                      type="text"
                      data-testid={`library-edit-composer-${p.projectId}`}
                      value={editComposerDraft}
                      onChange={(e) => setEditComposerDraft(e.target.value)}
                      placeholder="Composer or Artist"
                      className="w-full rounded border border-[#2A2F3D] bg-[#171A21] px-2 py-1 text-xs text-[#FCFBF7] placeholder:text-[#5B6378] focus:border-[#E5A93C] focus:outline-none"
                    />
                  </label>
                  <div className="flex items-center justify-end gap-1.5 pt-1">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setEditingProjectId(null);
                      }}
                      className="rounded border border-[#2A2F3D] bg-[#212530] px-2.5 py-1 text-[11px] text-[#C8CDD9] hover:text-[#FCFBF7] cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      data-testid={`library-edit-save-${p.projectId}`}
                      disabled={!editTitleDraft.trim()}
                      className="rounded bg-[#E5A93C] px-3 py-1 text-[11px] font-semibold text-[#101217] hover:bg-[#EEB752] disabled:opacity-45 cursor-pointer"
                    >
                      Save
                    </button>
                  </div>
                </form>
              ) : (
                <div className="flex items-start justify-between">
                  <div>
                    <h2 className="font-score-serif text-xl font-bold text-[#FCFBF7]">{p.title}</h2>
                    <p className="mt-0.5 text-xs text-[#8E96AA]">{p.composer ?? 'Rubato Studio'}</p>
                  </div>
                  <span className="rounded bg-[#212530] px-2 py-0.5 font-mono-tabular text-[11px] text-[#E5A93C]">
                    {keyLabel} · {meterLabel}
                  </span>
                </div>
              )}

              <div className="mt-4 flex items-center gap-4 font-mono-tabular text-[11px] text-[#8E96AA]">
                <span className="flex items-center gap-1">
                  <Music2 className="h-3.5 w-3.5 text-[#3DB8A8]" />
                  {p.measureCount} measures
                </span>
                <span className="flex items-center gap-1">
                  <Clock className="h-3.5 w-3.5 text-[#8B7CF6]" />
                  {formatDuration(p.durationMs)}
                </span>
              </div>

              {p.tags.length > 0 && (
                <div className="mt-3 flex flex-wrap gap-1.5">
                  {p.tags.map((tag) => (
                    <span
                      key={tag}
                      className="flex items-center gap-1 rounded bg-[#101217] px-2 py-0.5 text-[10px] text-[#8E96AA]"
                    >
                      <Tag className="h-2.5 w-2.5" />
                      {tag}
                    </span>
                  ))}
                </div>
              )}

              <div className="mt-5 flex items-center gap-2 border-t border-[#212530] pt-4">
                <button
                  type="button"
                  onClick={async () => {
                    await selectProject(p.projectId);
                    setMode('score');
                  }}
                  className="flex flex-1 items-center justify-center gap-1.5 rounded-md bg-[#E5A93C] py-2 text-xs font-semibold text-[#101217] hover:bg-[#EEB752] cursor-pointer"
                >
                  <Music2 className="h-3.5 w-3.5" />
                  <span>Open in Score & Edit</span>
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    await selectProject(p.projectId);
                    setMode('engrave');
                  }}
                  className="flex items-center justify-center gap-1 rounded-md border border-[#2A2F3D] bg-[#212530] px-2.5 py-2 text-xs font-medium text-[#FCFBF7] hover:bg-[#2B3040] cursor-pointer"
                >
                  <Printer className="h-3.5 w-3.5" />
                  <span>Engrave</span>
                </button>
                <button
                  type="button"
                  data-testid={`library-edit-${p.projectId}`}
                  title="Edit Song Title & Composer"
                  onClick={(e) => {
                    e.stopPropagation();
                    setEditingProjectId(p.projectId);
                    setEditTitleDraft(p.title);
                    setEditComposerDraft(p.composer ?? '');
                  }}
                  className="rounded-md border border-[#2A2F3D] bg-[#101217] p-2 text-[#8E96AA] hover:border-[#E5A93C]/50 hover:text-[#E5A93C] cursor-pointer"
                >
                  <Pencil className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  title="Duplicate project"
                  onClick={() => duplicateProject(p.projectId)}
                  className="rounded-md border border-[#2A2F3D] bg-[#101217] p-2 text-[#8E96AA] hover:text-[#FCFBF7] cursor-pointer"
                >
                  <Copy className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  title="Delete project"
                  onClick={() => deleteProject(p.projectId)}
                  className="rounded-md border border-[#2A2F3D] bg-[#101217] p-2 text-[#8E96AA] hover:text-[#E05263] cursor-pointer"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
