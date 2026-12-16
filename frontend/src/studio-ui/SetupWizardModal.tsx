import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cpu,
  Download,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Terminal,
  X,
} from 'lucide-react';
import {
  getDependencyInstallJobApi,
  getSystemDependenciesApi,
  startDependencyInstallApi,
  type DependencyInstallJob,
  type DependencyStatus,
} from '@/data/apiClient';
import { useStudioStore } from '@/store/useStudioStore';

export const SKIP_DEP_PROMPT_KEY = 'rubato_skip_dep_prompt';

export interface SetupWizardModalProps {
  open: boolean;
  onClose: () => void;
  initialDependencies?: DependencyStatus[];
}

export const SetupWizardModal: React.FC<SetupWizardModalProps> = ({
  open,
  onClose,
  initialDependencies,
}) => {
  const backendConnected = useStudioStore((s) => s.backendConnected);
  const pushToast = useStudioStore((s) => s.pushToast);

  const [dependencies, setDependencies] = useState<DependencyStatus[]>(initialDependencies ?? []);
  const [allRecommendedReady, setAllRecommendedReady] = useState<boolean>(true);
  const [loading, setLoading] = useState(false);
  const [activeJob, setActiveJob] = useState<DependencyInstallJob | null>(null);
  const [showLogs, setShowLogs] = useState(false);
  const [ollamaModelName, setOllamaModelName] = useState('qwen2.5:14b');
  const [installingAll, setInstallingAll] = useState(false);
  const pollTimerRef = useRef<number | null>(null);

  const clearPoll = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const refreshDependencies = useCallback(async () => {
    if (!backendConnected) return;
    setLoading(true);
    try {
      const res = await getSystemDependenciesApi();
      setDependencies(res.dependencies);
      setAllRecommendedReady(res.allRecommendedReady);
    } catch {
      // Keep current list on transient error
    } finally {
      setLoading(false);
    }
  }, [backendConnected]);

  useEffect(() => {
    if (initialDependencies) {
      setDependencies(initialDependencies);
      setAllRecommendedReady(
        initialDependencies.filter((d) => d.recommended).every((d) => d.installed),
      );
    }
  }, [initialDependencies]);

  useEffect(() => {
    if (open && backendConnected && !initialDependencies) {
      void refreshDependencies();
    }
    return () => {
      if (!open) clearPoll();
    };
  }, [open, backendConnected, initialDependencies, refreshDependencies, clearPoll]);

  useEffect(() => clearPoll, [clearPoll]);

  const pollJobUntilDone = useCallback(
    (jobId: string): Promise<DependencyInstallJob> => {
      return new Promise((resolve) => {
        const step = async () => {
          try {
            const job = await getDependencyInstallJobApi(jobId);
            setActiveJob(job);
            if (job.status === 'succeeded' || job.status === 'failed') {
              resolve(job);
              return;
            }
          } catch (err) {
            const failJob: DependencyInstallJob = {
              jobId,
              dependencyId: '',
              status: 'failed',
              progressPct: 0,
              stage: 'Error polling job',
              logs: [String(err)],
              error: String(err),
            };
            setActiveJob(failJob);
            resolve(failJob);
            return;
          }
          pollTimerRef.current = window.setTimeout(() => void step(), 650);
        };
        void step();
      });
    },
    [],
  );

  const handleInstallOne = useCallback(
    async (dep: DependencyStatus) => {
      const installId: 'transkun_v2' | 'basic_pitch_onnx' | 'ollama_model' | 'demucs_stems' | null =
        dep.id === 'transkun_v2'
          ? 'transkun_v2'
          : dep.id === 'basic_pitch_onnx'
            ? 'basic_pitch_onnx'
            : dep.id === 'demucs_stems'
              ? 'demucs_stems'
              : dep.id === 'ollama_llm' || dep.id === 'ollama_model'
                ? 'ollama_model'
                : null;
      if (!installId) return;

      try {
        const started = await startDependencyInstallApi({
          dependencyId: installId,
          ...(installId === 'ollama_model' ? { modelName: ollamaModelName.trim() || 'qwen2.5:14b' } : {}),
          approve: true,
        });
        setActiveJob(started);
        const finalJob = await pollJobUntilDone(started.jobId);
        await refreshDependencies();
        if (finalJob.status === 'succeeded') {
          pushToast('success', `Installed ${dep.name}`, 'Ready immediately — no restart needed');
        } else {
          pushToast('error', `Install failed for ${dep.name}`, finalJob.error || 'See install logs');
        }
      } catch (err) {
        pushToast('error', `Could not start install for ${dep.name}`, String(err));
      }
    },
    [ollamaModelName, pollJobUntilDone, refreshDependencies, pushToast],
  );

  const missingAutoRecommended = dependencies.filter(
    (d) => d.recommended && !d.installed && d.canAutoInstall,
  );

  const handleInstallAllRecommended = async () => {
    setInstallingAll(true);
    try {
      for (const dep of missingAutoRecommended) {
        await handleInstallOne(dep);
      }
    } finally {
      setInstallingAll(false);
    }
  };

  const handleDontRemind = () => {
    try {
      window.localStorage?.setItem(SKIP_DEP_PROMPT_KEY, '1');
    } catch {
      // Ignore storage error
    }
    onClose();
  };

  if (!open) return null;

  const jobRunning =
    activeJob !== null && (activeJob.status === 'queued' || activeJob.status === 'running');

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
      data-testid="setup-wizard-modal"
    >
      <div className="w-full max-w-2xl rounded-xl border border-[#2A2F3D] bg-[#171A21] shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[#2A2F3D] bg-[#14171E] px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-[#E5A93C]/40 bg-[#E5A93C]/12 text-[#E5A93C]">
              <Cpu className="h-4 w-4" />
            </div>
            <div>
              <h2 className="font-score-serif text-lg font-bold text-[#FCFBF7]">
                Rubato Engine &amp; Local AI Setup
              </h2>
              <p className="text-[11px] text-[#8E96AA]">
                All installations require your explicit approval and stay strictly inside Rubato&apos;s
                sandboxed environment.
              </p>
            </div>
          </div>
          <button
            type="button"
            aria-label="Close Setup Wizard"
            onClick={onClose}
            className="rounded p-1 text-[#8E96AA] hover:bg-[#212530] hover:text-[#FCFBF7] cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="max-h-[70vh] overflow-y-auto p-5 space-y-4">
          <div className="flex items-center justify-between rounded-lg border border-[#2A2F3D] bg-[#101217] px-3.5 py-2.5 text-xs">
            <div className="flex items-center gap-2">
              {allRecommendedReady ? (
                <CheckCircle2 className="h-4 w-4 text-[#3DB8A8]" />
              ) : (
                <Sparkles className="h-4 w-4 text-[#E5A93C]" />
              )}
              <span className="font-medium text-[#FCFBF7]">
                {allRecommendedReady
                  ? 'All recommended local transcription engines & audio codecs are ready.'
                  : `${missingAutoRecommended.length || 1} recommended component(s) available to install.`}
              </span>
            </div>
            <button
              type="button"
              data-testid="setup-refresh-btn"
              disabled={loading || jobRunning}
              onClick={() => void refreshDependencies()}
              className="flex items-center gap-1 rounded border border-[#2A2F3D] bg-[#171A21] px-2 py-1 text-[10px] text-[#D5D9E4] hover:border-[#3DB8A8] cursor-pointer"
            >
              <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
              <span>Re-check</span>
            </button>
          </div>

          {/* Dependency Cards */}
          <div className="space-y-2.5">
            {dependencies.map((dep) => {
              const isOllama = dep.id === 'ollama_llm';
              return (
                <div
                  key={dep.id}
                  data-testid={`dep-row-${dep.id}`}
                  className="rounded-lg border border-[#2A2F3D] bg-[#101217] p-3.5 space-y-2"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-xs font-semibold text-[#FCFBF7]">{dep.name}</span>
                        <span className="rounded bg-[#212530] px-1.5 py-0.5 text-[9px] font-semibold uppercase text-[#8E96AA]">
                          {dep.category}
                        </span>
                        {dep.recommended && (
                          <span className="rounded bg-[#E5A93C]/15 px-1.5 py-0.5 text-[9px] font-semibold uppercase text-[#E5A93C]">
                            Recommended
                          </span>
                        )}
                        {dep.approxSizeMb > 0 && (
                          <span className="font-mono-tabular text-[10px] text-[#7D8599]">
                            ~{dep.approxSizeMb} MB
                          </span>
                        )}
                        {dep.license && (
                          <span className="rounded bg-[#171A21] px-1.5 py-0.5 font-mono-tabular text-[9px] text-[#8E96AA]">
                            {dep.license}
                          </span>
                        )}
                      </div>
                      <p className="mt-1 text-[11px] leading-relaxed text-[#8E96AA]">
                        {dep.description}
                      </p>
                      <div className="mt-1 font-mono-tabular text-[10px] text-[#C8CDD9]">
                        Status: {dep.statusText}
                      </div>
                      {dep.manualHint && !dep.installed && (
                        <div className="mt-1.5 rounded border border-[#2A2F3D] bg-[#171A21] px-2.5 py-1 font-mono-tabular text-[10px] text-[#E5A93C]">
                          {dep.manualHint}
                        </div>
                      )}
                    </div>

                    <div className="shrink-0">
                      {dep.installed && !isOllama ? (
                        <span
                          data-testid={`dep-ready-${dep.id}`}
                          className="inline-flex items-center gap-1 rounded bg-[#3DB8A8]/18 px-2.5 py-1 text-[10px] font-semibold text-[#3DB8A8]"
                        >
                          <ShieldCheck className="h-3.5 w-3.5" />
                          <span>Ready</span>
                        </span>
                      ) : dep.canAutoInstall ? (
                        <button
                          type="button"
                          data-testid={`dep-install-${dep.id}-btn`}
                          disabled={jobRunning || installingAll}
                          onClick={() => void handleInstallOne(dep)}
                          className="flex items-center gap-1.5 rounded-md bg-[#E5A93C] px-3 py-1.5 text-[11px] font-semibold text-[#101217] hover:bg-[#EEB752] disabled:opacity-45 cursor-pointer"
                        >
                          <Download className="h-3.5 w-3.5" />
                          <span>
                            {isOllama
                              ? 'Approve & Pull Model'
                              : 'Approve & Install Automatically'}
                          </span>
                        </button>
                      ) : (
                        <span className="rounded border border-[#2A2F3D] bg-[#171A21] px-2.5 py-1 text-[10px] text-[#8E96AA]">
                          Manual Install
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Optional Local Ollama Model Selector when Ollama is reachable */}
                  {isOllama && dep.canAutoInstall && (
                    <div className="flex flex-wrap items-center gap-2 border-t border-[#212530] pt-2 text-[11px]">
                      <span className="text-[#8E96AA]">Model to pull:</span>
                      <input
                        type="text"
                        data-testid="setup-ollama-model-input"
                        value={ollamaModelName}
                        onChange={(e) => setOllamaModelName(e.target.value)}
                        className="w-36 rounded border border-[#2A2F3D] bg-[#171A21] px-2 py-0.5 font-mono-tabular text-[11px] text-[#FCFBF7] focus:border-[#E5A93C] focus:outline-none"
                      />
                      {['qwen2.5:7b', 'qwen2.5:14b'].map((m) => (
                        <button
                          key={m}
                          type="button"
                          onClick={() => setOllamaModelName(m)}
                          className={`rounded-full border px-2 py-0.5 font-mono-tabular text-[10px] cursor-pointer ${
                            ollamaModelName === m
                              ? 'border-[#E5A93C] bg-[#E5A93C]/18 text-[#E5A93C]'
                              : 'border-[#2A2F3D] bg-[#171A21] text-[#8E96AA] hover:text-[#FCFBF7]'
                          }`}
                        >
                          {m}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/* Live Async Job Progress Bar & Expandable Log Viewer */}
          {activeJob && (
            <div
              data-testid="dep-install-progress"
              className="rounded-lg border border-[#2A2F3D] bg-[#101217] p-3.5 space-y-2"
            >
              <div className="flex items-center justify-between text-xs">
                <div className="flex items-center gap-2 font-semibold text-[#FCFBF7]">
                  {activeJob.status === 'failed' ? (
                    <AlertCircle className="h-4 w-4 text-[#E05263]" />
                  ) : activeJob.status === 'succeeded' ? (
                    <CheckCircle2 className="h-4 w-4 text-[#3DB8A8]" />
                  ) : (
                    <RefreshCw className="h-3.5 w-3.5 animate-spin text-[#E5A93C]" />
                  )}
                  <span>{activeJob.stage || activeJob.status}</span>
                </div>
                <span className="font-mono-tabular text-[11px] text-[#E5A93C]">
                  {Math.round(activeJob.progressPct)}%
                </span>
              </div>

              <div className="h-2 w-full overflow-hidden rounded-full bg-[#212530]">
                <div
                  className={`h-full rounded-full transition-all duration-300 ${
                    activeJob.status === 'failed'
                      ? 'bg-[#E05263]'
                      : activeJob.status === 'succeeded'
                        ? 'bg-[#3DB8A8]'
                        : 'bg-[#E5A93C]'
                  }`}
                  style={{ width: `${Math.max(4, Math.min(100, activeJob.progressPct))}%` }}
                />
              </div>

              {activeJob.error && (
                <div className="text-[11px] text-[#F8B4BD]">{activeJob.error}</div>
              )}

              <button
                type="button"
                onClick={() => setShowLogs((v) => !v)}
                className="flex items-center gap-1 text-[10px] font-medium text-[#8E96AA] hover:text-[#FCFBF7] cursor-pointer"
              >
                {showLogs ? (
                  <ChevronDown className="h-3 w-3" />
                ) : (
                  <ChevronRight className="h-3 w-3" />
                )}
                <Terminal className="h-3 w-3" />
                <span>Install Logs ({activeJob.logs.length} lines)</span>
              </button>

              {showLogs && (
                <pre
                  data-testid="dep-install-logs"
                  className="max-h-36 overflow-y-auto rounded border border-[#212530] bg-[#0B0D11] p-2.5 font-mono-tabular text-[10px] text-[#C8CDD9] whitespace-pre-wrap"
                >
                  {activeJob.logs.join('\n') || 'Waiting for output…'}
                </pre>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#2A2F3D] bg-[#14171E] px-5 py-3">
          <button
            type="button"
            data-testid="setup-dont-remind-btn"
            onClick={handleDontRemind}
            className="text-[11px] text-[#8E96AA] hover:text-[#FCFBF7] cursor-pointer"
          >
            Don&apos;t Remind Me
          </button>

          <div className="flex items-center gap-2">
            {missingAutoRecommended.length > 0 && (
              <button
                type="button"
                data-testid="dep-install-all-btn"
                disabled={jobRunning || installingAll}
                onClick={() => void handleInstallAllRecommended()}
                className="flex items-center gap-1.5 rounded-md bg-[#3DB8A8] px-3.5 py-1.5 text-xs font-semibold text-[#101217] hover:bg-[#4CC9B8] disabled:opacity-45 cursor-pointer"
              >
                <Download className="h-3.5 w-3.5" />
                <span>Install All Recommended ({missingAutoRecommended.length})</span>
              </button>
            )}
            <button
              type="button"
              data-testid="setup-close-btn"
              onClick={onClose}
              className="rounded-md border border-[#2A2F3D] bg-[#212530] px-4 py-1.5 text-xs font-medium text-[#FCFBF7] hover:bg-[#2B3040] cursor-pointer"
            >
              {allRecommendedReady ? 'Done' : 'Skip for Now'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
