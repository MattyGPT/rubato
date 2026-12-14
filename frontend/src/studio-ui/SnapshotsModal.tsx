import React, { useCallback, useEffect, useState } from 'react';
import { History, Plus, RotateCcw, Trash2, X } from 'lucide-react';
import type { ProjectBundle } from '@rubato/schema';
import {
  createSnapshotApi,
  deleteSnapshotApi,
  listSnapshotsApi,
  restoreSnapshotApi,
  type SnapshotSummary,
} from '@/data/apiClient';
import { useStudioStore } from '@/store/useStudioStore';

export interface SnapshotsModalProps {
  open: boolean;
  onClose: () => void;
}

interface LocalSnapshotRecord {
  summary: SnapshotSummary;
  bundle: ProjectBundle;
}

function formatSnapshotTime(iso: string): string {
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

export const SnapshotsModal: React.FC<SnapshotsModalProps> = ({ open, onClose }) => {
  const activeProject = useStudioStore((s) => s.activeProject);
  const backendConnected = useStudioStore((s) => s.backendConnected);
  const replaceActiveProject = useStudioStore((s) => s.replaceActiveProject);
  const saveActiveProjectToBackend = useStudioStore((s) => s.saveActiveProjectToBackend);
  const pushToast = useStudioStore((s) => s.pushToast);

  const [label, setLabel] = useState('');
  const [snapshots, setSnapshots] = useState<SnapshotSummary[]>([]);
  const [localSnapshots, setLocalSnapshots] = useState<Record<string, LocalSnapshotRecord[]>>({});
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const projectId = activeProject.manifest.projectId;

  const refreshSnapshots = useCallback(async () => {
    if (!backendConnected) {
      setSnapshots((localSnapshots[projectId] ?? []).map((r) => r.summary));
      return;
    }
    setLoading(true);
    try {
      const list = await listSnapshotsApi(projectId);
      setSnapshots(list);
    } catch {
      setSnapshots((localSnapshots[projectId] ?? []).map((r) => r.summary));
    } finally {
      setLoading(false);
    }
  }, [backendConnected, projectId, localSnapshots]);

  useEffect(() => {
    if (open) {
      void refreshSnapshots();
    }
  }, [open, refreshSnapshots]);

  if (!open) return null;

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanLabel =
      label.trim() || `Milestone (${activeProject.score.measures.length} bars)`;
    setBusyId('__create__');
    try {
      if (backendConnected) {
        await saveActiveProjectToBackend();
        const created = await createSnapshotApi(projectId, cleanLabel);
        setSnapshots((prev) => [created, ...prev.filter((s) => s.snapshotId !== created.snapshotId)]);
        setLabel('');
        pushToast('success', `Snapshot saved: ${created.label}`);
        return;
      }
    } catch (err) {
      pushToast('error', 'Backend snapshot failed — saved locally', String(err));
    } finally {
      setBusyId(null);
    }

    const summary: SnapshotSummary = {
      snapshotId: `snap_local_${Date.now().toString(36)}`,
      label: cleanLabel,
      createdAtIso: new Date().toISOString(),
      measureCount: activeProject.score.measures.length,
    };
    const record: LocalSnapshotRecord = {
      summary,
      bundle: structuredClone(activeProject),
    };
    setLocalSnapshots((prev) => ({
      ...prev,
      [projectId]: [record, ...(prev[projectId] ?? [])],
    }));
    setSnapshots((prev) => [summary, ...prev]);
    setLabel('');
    pushToast('success', `Snapshot saved: ${cleanLabel}`, 'Stored in local session');
  };

  const handleRestore = async (snap: SnapshotSummary) => {
    setBusyId(snap.snapshotId);
    try {
      if (backendConnected && !snap.snapshotId.startsWith('snap_local_')) {
        const restored = await restoreSnapshotApi(projectId, snap.snapshotId);
        replaceActiveProject(restored);
        pushToast('success', `Restored snapshot: ${snap.label}`);
        onClose();
        return;
      }
      const localMatch = (localSnapshots[projectId] ?? []).find(
        (r) => r.summary.snapshotId === snap.snapshotId,
      );
      if (localMatch) {
        replaceActiveProject(structuredClone(localMatch.bundle));
        pushToast('success', `Restored snapshot: ${snap.label}`);
        onClose();
      }
    } catch (err) {
      pushToast('error', 'Failed to restore snapshot', String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (snap: SnapshotSummary) => {
    setBusyId(snap.snapshotId);
    try {
      if (backendConnected && !snap.snapshotId.startsWith('snap_local_')) {
        await deleteSnapshotApi(projectId, snap.snapshotId);
      }
      setLocalSnapshots((prev) => ({
        ...prev,
        [projectId]: (prev[projectId] ?? []).filter(
          (r) => r.summary.snapshotId !== snap.snapshotId,
        ),
      }));
      setSnapshots((prev) => prev.filter((s) => s.snapshotId !== snap.snapshotId));
      pushToast('info', `Deleted snapshot: ${snap.label}`);
    } catch (err) {
      pushToast('error', 'Failed to delete snapshot', String(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs"
      data-testid="snapshots-modal"
    >
      <div className="w-full max-w-lg rounded-xl border border-[#2A2F3D] bg-[#171A21] shadow-2xl overflow-hidden">
        <div className="flex items-center justify-between border-b border-[#2A2F3D] bg-[#14171E] px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <History className="h-4 w-4 text-[#E5A93C]" />
            <div>
              <h2 className="font-score-serif text-lg font-bold text-[#FCFBF7]">
                Version Snapshots
              </h2>
              <p className="text-[11px] text-[#8E96AA]">
                Named milestones inside {activeProject.score.metadata.title} · Restore any point in
                1 click
              </p>
            </div>
          </div>
          <button
            type="button"
            aria-label="Close Snapshots"
            onClick={onClose}
            className="rounded p-1 text-[#8E96AA] hover:bg-[#212530] hover:text-[#FCFBF7] cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          <form onSubmit={(e) => void handleCreate(e)} className="flex items-center gap-2">
            <input
              type="text"
              data-testid="snapshot-label-input"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder='e.g. "Before re-barring chorus" or "Concert Draft v1"'
              className="flex-1 rounded-md border border-[#2A2F3D] bg-[#101217] px-3 py-2 text-xs text-[#FCFBF7] placeholder:text-[#666F84] focus:border-[#E5A93C] focus:outline-none"
            />
            <button
              type="submit"
              data-testid="create-snapshot-btn"
              disabled={busyId === '__create__'}
              className="flex shrink-0 items-center gap-1.5 rounded-md bg-[#E5A93C] px-3.5 py-2 text-xs font-semibold text-[#101217] hover:bg-[#EEB752] disabled:opacity-50 cursor-pointer"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>Save Snapshot</span>
            </button>
          </form>

          <div className="max-h-72 overflow-y-auto space-y-2">
            {loading ? (
              <div className="rounded-lg border border-[#2A2F3D] bg-[#101217] p-6 text-center text-xs text-[#8E96AA]">
                Loading version snapshots…
              </div>
            ) : snapshots.length === 0 ? (
              <div className="rounded-lg border border-dashed border-[#2A2F3D] bg-[#101217] p-6 text-center">
                <History className="mx-auto h-5 w-5 text-[#6E768A]" />
                <div className="mt-2 text-xs font-medium text-[#D5D9E4]">
                  No snapshots saved yet
                </div>
                <p className="mt-1 text-[11px] text-[#7D8599]">
                  Save a named checkpoint before major re-quantization, AI polish, or layout
                  changes.
                </p>
              </div>
            ) : (
              snapshots.map((snap) => (
                <div
                  key={snap.snapshotId}
                  data-testid="snapshot-item"
                  className="flex items-center justify-between gap-3 rounded-lg border border-[#2A2F3D] bg-[#101217] px-3.5 py-2.5"
                >
                  <div className="min-w-0">
                    <div className="truncate text-xs font-semibold text-[#FCFBF7]">
                      {snap.label}
                    </div>
                    <div className="mt-0.5 flex items-center gap-2 font-mono-tabular text-[10px] text-[#8E96AA]">
                      <span>{formatSnapshotTime(snap.createdAtIso)}</span>
                      {typeof snap.measureCount === 'number' && (
                        <>
                          <span>·</span>
                          <span>{snap.measureCount} bars</span>
                        </>
                      )}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      data-testid="restore-snapshot-btn"
                      disabled={busyId === snap.snapshotId}
                      onClick={() => void handleRestore(snap)}
                      className="flex items-center gap-1 rounded border border-[#3DB8A8]/50 bg-[#3DB8A8]/12 px-2.5 py-1 text-[11px] font-medium text-[#3DB8A8] hover:bg-[#3DB8A8]/22 cursor-pointer"
                    >
                      <RotateCcw className="h-3 w-3" />
                      <span>Restore</span>
                    </button>
                    <button
                      type="button"
                      data-testid="delete-snapshot-btn"
                      disabled={busyId === snap.snapshotId}
                      onClick={() => void handleDelete(snap)}
                      title="Delete snapshot"
                      className="rounded border border-[#E05263]/40 bg-[#E05263]/10 p-1.5 text-[#F4A1AC] hover:bg-[#E05263]/20 cursor-pointer"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
