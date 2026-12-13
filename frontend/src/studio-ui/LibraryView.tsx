import React from 'react';
import { Clock, Music2, Printer, Sparkles, Tag } from 'lucide-react';
import { formatKeySignature } from '@/store/linkageIndex';
import { useStudioStore } from '@/store/useStudioStore';

export const LibraryView: React.FC = () => {
  const projects = useStudioStore((s) => s.projects);
  const activeProject = useStudioStore((s) => s.activeProject);
  const selectProject = useStudioStore((s) => s.selectProject);
  const setMode = useStudioStore((s) => s.setMode);

  const formatDuration = (ms: number) => {
    if (!ms) return '—';
    const totalSec = Math.round(ms / 1000);
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    return `${mins}:${secs.toString().padStart(2, '0')}`;
  };

  return (
    <div className="mx-auto max-w-5xl px-8 py-10" data-testid="library-view">
      <div className="flex items-end justify-between border-b border-[#2A2F3D] pb-5">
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
        <button
          type="button"
          onClick={() => setMode('studio')}
          className="flex items-center gap-2 rounded-md border border-[#E5A93C]/50 bg-[#E5A93C]/12 px-4 py-2 text-xs font-semibold text-[#E5A93C] hover:bg-[#E5A93C]/22 transition-colors cursor-pointer"
        >
          <Sparkles className="h-3.5 w-3.5" />
          <span>Open Capture Studio</span>
        </button>
      </div>

      <div className="mt-7 grid grid-cols-1 gap-5 md:grid-cols-2">
        {projects.map((p) => {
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
              <div className="flex items-start justify-between">
                <div>
                  <h2 className="font-score-serif text-xl font-bold text-[#FCFBF7]">{p.title}</h2>
                  <p className="mt-0.5 text-xs text-[#8E96AA]">{p.composer ?? 'Rubato Studio'}</p>
                </div>
                <span className="rounded bg-[#212530] px-2 py-0.5 font-mono-tabular text-[11px] text-[#E5A93C]">
                  {keyLabel} · {meterLabel}
                </span>
              </div>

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
                  className="flex items-center justify-center gap-1.5 rounded-md border border-[#2A2F3D] bg-[#212530] px-3 py-2 text-xs font-medium text-[#FCFBF7] hover:bg-[#2B3040] cursor-pointer"
                >
                  <Printer className="h-3.5 w-3.5" />
                  <span>Engrave</span>
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
