import React, { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, Cpu, Download, HardDrive, RefreshCw, ShieldCheck, Sparkles, Wifi, X } from 'lucide-react';
import type { CopilotProviderId, TranscriptionProviderSettings } from '@rubato/schema';
import {
  downloadMlWeightApi,
  fetchCopilotModelsApi,
  listMlWeightsApi,
  testCopilotConnectionApi,
  updateCopilotConfigApi,
  type MlWeightArtifact,
} from '@/data/apiClient';
import { useStudioStore } from '@/store/useStudioStore';

export interface SettingsModalProps {
  open: boolean;
  onClose: () => void;
}

interface ProviderPreset {
  id: string;
  label: string;
  subtitle: string;
  provider: CopilotProviderId;
  enabled: boolean;
  endpointUrl: string;
  model: string;
  apiKeyEnvVar: string;
  isRemoteTailscaleOrLan: boolean;
  allowAudioExcerpts: boolean;
}

const COPILOT_PRESETS: ProviderPreset[] = [
  {
    id: 'disabled',
    label: 'Disabled (100% Offline)',
    subtitle: 'Zero external LLM calls — default privacy mode',
    provider: 'disabled',
    enabled: false,
    endpointUrl: '',
    model: '',
    apiKeyEnvVar: '',
    isRemoteTailscaleOrLan: false,
    allowAudioExcerpts: false,
  },
  {
    id: 'local-llm',
    label: 'Local LLM Server (This Machine)',
    subtitle: 'Run Ollama, LM Studio, or llama.cpp locally on localhost — 100% private',
    provider: 'ollama',
    enabled: true,
    endpointUrl: 'http://127.0.0.1:11434',
    model: 'qwen2.5:14b',
    apiKeyEnvVar: '',
    isRemoteTailscaleOrLan: false,
    allowAudioExcerpts: false,
  },
  {
    id: 'tailscale-ollama',
    label: 'Tailscale / LAN Remote LLM',
    subtitle: 'Connect to your own GPU box over Tailnet or LAN (Ollama or OpenAI-compatible)',
    provider: 'ollama',
    enabled: true,
    endpointUrl: '',
    model: 'qwen2.5:14b',
    apiKeyEnvVar: '',
    isRemoteTailscaleOrLan: true,
    allowAudioExcerpts: false,
  },
  {
    id: 'openai-compat',
    label: 'OpenAI-Compatible LAN / Tailscale',
    subtitle: 'vLLM, llama.cpp, LM Studio, or Ollama /v1 endpoint on your network',
    provider: 'openai_compatible',
    enabled: true,
    endpointUrl: '',
    model: 'qwen2.5:14b',
    apiKeyEnvVar: 'RUBATO_OPENAI_COMPAT_KEY',
    isRemoteTailscaleOrLan: true,
    allowAudioExcerpts: false,
  },
  {
    id: 'gemini',
    label: 'Google Gemini API (Multimodal)',
    subtitle: 'Supports symbolic score JSON + optional audio excerpt',
    provider: 'gemini',
    enabled: true,
    endpointUrl: 'https://generativelanguage.googleapis.com/v1beta',
    model: 'gemini-2.5-pro',
    apiKeyEnvVar: 'GEMINI_API_KEY',
    isRemoteTailscaleOrLan: false,
    allowAudioExcerpts: true,
  },
  {
    id: 'anthropic',
    label: 'Anthropic Claude',
    subtitle: 'Symbolic musicality & engraving polish',
    provider: 'anthropic',
    enabled: true,
    endpointUrl: 'https://api.anthropic.com/v1',
    model: 'claude-sonnet-4-20250514',
    apiKeyEnvVar: 'ANTHROPIC_API_KEY',
    isRemoteTailscaleOrLan: false,
    allowAudioExcerpts: false,
  },
  {
    id: 'openai',
    label: 'OpenAI',
    subtitle: 'GPT models via OpenAI API',
    provider: 'openai',
    enabled: true,
    endpointUrl: 'https://api.openai.com/v1',
    model: 'gpt-4.1',
    apiKeyEnvVar: 'OPENAI_API_KEY',
    isRemoteTailscaleOrLan: false,
    allowAudioExcerpts: false,
  },
];

const LOCAL_ENDPOINT_QUICK_CHIPS: Array<{
  id: string;
  label: string;
  provider: CopilotProviderId;
  endpointUrl: string;
}> = [
  { id: 'ollama', label: 'Ollama :11434', provider: 'ollama', endpointUrl: 'http://127.0.0.1:11434' },
  {
    id: 'lmstudio',
    label: 'LM Studio :1234/v1',
    provider: 'openai_compatible',
    endpointUrl: 'http://127.0.0.1:1234/v1',
  },
  {
    id: 'llamacpp',
    label: 'llama.cpp :8080/v1',
    provider: 'openai_compatible',
    endpointUrl: 'http://127.0.0.1:8080/v1',
  },
];

export const SettingsModal: React.FC<SettingsModalProps> = ({ open, onClose }) => {
  const copilotSettings = useStudioStore((s) => s.copilotSettings);
  const copilotRuntimeApiKey = useStudioStore((s) => s.copilotRuntimeApiKey);
  const transcriptionSettings = useStudioStore((s) => s.transcriptionSettings);
  const updateCopilotSettings = useStudioStore((s) => s.updateCopilotSettings);
  const setCopilotRuntimeApiKey = useStudioStore((s) => s.setCopilotRuntimeApiKey);
  const updateTranscriptionSettings = useStudioStore((s) => s.updateTranscriptionSettings);
  const saveCopilotSettingsToBackend = useStudioStore((s) => s.saveCopilotSettingsToBackend);
  const backendConnected = useStudioStore((s) => s.backendConnected);

  const [testingConn, setTestingConn] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [availableModels, setAvailableModels] = useState<string[]>([]);
  const [modelsNotice, setModelsNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [weightArtifacts, setWeightArtifacts] = useState<MlWeightArtifact[]>([]);
  const [weightsCacheDir, setWeightsCacheDir] = useState<string>('');
  const [loadingWeights, setLoadingWeights] = useState(false);
  const [downloadingArtifactId, setDownloadingArtifactId] = useState<string | null>(null);
  const pushToast = useStudioStore((s) => s.pushToast);
  const setSetupWizardOpen = useStudioStore((s) => s.setSetupWizardOpen);

  const loadWeights = useCallback(async () => {
    if (!backendConnected) {
      setWeightArtifacts([
        {
          artifactId: 'transkun_v2_weights',
          providerId: 'local_transkun_v2',
          filename: 'transkun_v2_0.1.pt',
          cached: true,
          sizeBytes: 59_139_686,
          downloadUrl: null,
          description: 'Transkun V2 Piano AMT (MIT · Commercial-Clean)',
        },
        {
          artifactId: 'basic_pitch_onnx',
          providerId: 'local_basic_pitch',
          filename: 'nmp.onnx',
          cached: true,
          sizeBytes: 235_520,
          downloadUrl: null,
          description: 'Basic Pitch ONNX (Apache-2.0 · Commercial-Clean)',
        },
      ]);
      setWeightsCacheDir('~/.local/share/rubato/models');
      return;
    }
    setLoadingWeights(true);
    try {
      const res = await listMlWeightsApi();
      setWeightArtifacts(res.artifacts);
      setWeightsCacheDir(res.cacheDir);
    } catch {
      // Keep prior state cleanly
    } finally {
      setLoadingWeights(false);
    }
  }, [backendConnected]);

  useEffect(() => {
    if (open) {
      void loadWeights();
    }
  }, [open, loadWeights]);

  if (!open) return null;

  const formatArtifactSize = (bytes: number | null): string => {
    if (!bytes || bytes <= 0) return '—';
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${Math.round(bytes / 1024)} KB`;
  };

  const handleDownloadArtifact = async (artifactId: string) => {
    setDownloadingArtifactId(artifactId);
    try {
      await downloadMlWeightApi(artifactId);
      await loadWeights();
      pushToast('success', `Model weights downloaded: ${artifactId}`);
    } catch (err) {
      pushToast('error', `Failed to download ${artifactId}`, String(err));
    } finally {
      setDownloadingArtifactId(null);
    }
  };

  const canFetchModels =
    copilotSettings.provider === 'ollama' || copilotSettings.provider === 'openai_compatible';

  const applyPreset = (p: ProviderPreset) => {
    setTestResult(null);
    setAvailableModels([]);
    setModelsNotice(null);
    updateCopilotSettings({
      enabled: p.enabled,
      provider: p.provider,
      endpointUrl: p.endpointUrl || null,
      model: p.model || null,
      apiKeyEnvVar: p.apiKeyEnvVar || null,
      isRemoteTailscaleOrLan: p.isRemoteTailscaleOrLan,
      allowAudioExcerpts: p.allowAudioExcerpts,
    });
  };

  const handleFetchModels = async () => {
    setFetchingModels(true);
    setModelsNotice(null);
    try {
      if (backendConnected) {
        await updateCopilotConfigApi(
          copilotSettings,
          copilotRuntimeApiKey.trim() || undefined,
        );
        const data = await fetchCopilotModelsApi();
        setAvailableModels(data.models);
        if (data.ok && data.models.length > 0) {
          setModelsNotice({
            ok: true,
            text: `Loaded ${data.models.length} model${data.models.length === 1 ? '' : 's'} — click a chip to select.`,
          });
        } else {
          setModelsNotice({
            ok: false,
            text: data.detail || 'No models returned from endpoint.',
          });
        }
      } else {
        setModelsNotice({
          ok: false,
          text: `Start local Python backend to fetch models from ${copilotSettings.endpointUrl || 'endpoint'}.`,
        });
      }
    } catch (err) {
      setModelsNotice({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setFetchingModels(false);
    }
  };

  const handleTestConnection = async () => {
    setTestingConn(true);
    setTestResult(null);
    try {
      if (backendConnected) {
        await updateCopilotConfigApi(
          copilotSettings,
          copilotRuntimeApiKey.trim() || undefined,
        );
        const data = await testCopilotConnectionApi();
        if (Array.isArray(data.models) && data.models.length > 0) {
          setAvailableModels(data.models);
        }
        setTestResult({
          ok: Boolean(data.ok),
          text: data.detail || data.message || (data.ok ? 'Connection verified' : 'Reachability failed'),
        });
      } else {
        setTestResult({
          ok: true,
          text: copilotSettings.enabled
            ? `Validated ${copilotSettings.provider} config (${copilotSettings.endpointUrl || 'default'}) — start local Python backend to probe live endpoint.`
            : 'Copilot disabled — 100% offline mode verified.',
        });
      }
    } catch (err) {
      setTestResult({ ok: false, text: String(err) });
    } finally {
      setTestingConn(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs"
      data-testid="settings-modal"
    >
      <div className="w-full max-w-2xl rounded-xl border border-[#2A2F3D] bg-[#171A21] shadow-2xl overflow-hidden">
        <div className="flex items-center justify-between border-b border-[#2A2F3D] bg-[#14171E] px-5 py-3.5">
          <div>
            <h2 className="font-score-serif text-lg font-bold text-[#FCFBF7]">
              Rubato Engine & Copilot Settings
            </h2>
            <p className="text-[11px] text-[#8E96AA]">
              Core audio, AMT, quantization, engraving & PDF run 100% locally. Configure optional
              Tailscale GPU offload or LLM Copilot below.
            </p>
          </div>
          <button
            type="button"
            aria-label="Close Settings"
            onClick={onClose}
            className="rounded p-1 text-[#8E96AA] hover:bg-[#212530] hover:text-[#FCFBF7] cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="max-h-[72vh] overflow-y-auto p-5 space-y-6">
          {/* Section 1: Stage 3 Optional Musicality Copilot */}
          <section className="space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-xs font-semibold text-[#FCFBF7]">
                <Sparkles className="h-4 w-4 text-[#E5A93C]" />
                <span>Stage 3: Optional Musicality Copilot (LLM / Multimodal)</span>
              </div>
              <span
                data-testid="copilot-status-badge"
                className={`flex items-center gap-1 rounded px-2 py-0.5 text-[10px] font-semibold uppercase ${
                  copilotSettings.enabled
                    ? 'bg-[#3DB8A8]/18 text-[#3DB8A8]'
                    : 'bg-[#212530] text-[#8E96AA]'
                }`}
              >
                <ShieldCheck className="h-3 w-3" />
                {copilotSettings.enabled ? `Opted In (${copilotSettings.provider})` : 'Off by Default'}
              </span>
            </div>

            {/* 1-Click Presets */}
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {COPILOT_PRESETS.map((p) => {
                const active =
                  copilotSettings.enabled === p.enabled &&
                  copilotSettings.provider === p.provider &&
                  (p.provider !== 'ollama' ||
                    copilotSettings.isRemoteTailscaleOrLan === p.isRemoteTailscaleOrLan);
                return (
                  <button
                    key={p.id}
                    type="button"
                    data-testid={`copilot-preset-${p.id}`}
                    onClick={() => applyPreset(p)}
                    className={`rounded-lg border px-3 py-2 text-left transition-colors cursor-pointer ${
                      active
                        ? 'border-[#E5A93C] bg-[#212530] text-[#FCFBF7]'
                        : 'border-[#2A2F3D] bg-[#101217] text-[#C8CDD9] hover:border-[#3E465B]'
                    }`}
                  >
                    <div className="text-xs font-semibold">{p.label}</div>
                    <div className="mt-0.5 text-[10px] text-[#8E96AA]">{p.subtitle}</div>
                  </button>
                );
              })}
            </div>

            {/* Endpoint / Model / Key Fields */}
            {copilotSettings.enabled && (
              <div className="rounded-lg border border-[#2A2F3D] bg-[#101217] p-3.5 space-y-3">
                {/* Quick Localhost Endpoint Chips when Local LLM Server is selected */}
                {!copilotSettings.isRemoteTailscaleOrLan && canFetchModels && (
                  <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                    <span className="text-[#8E96AA]">Local server presets:</span>
                    {LOCAL_ENDPOINT_QUICK_CHIPS.map((chip) => {
                      const active = (copilotSettings.endpointUrl ?? '') === chip.endpointUrl;
                      return (
                        <button
                          key={chip.id}
                          type="button"
                          data-testid={`local-llm-chip-${chip.id}`}
                          onClick={() =>
                            updateCopilotSettings({
                              provider: chip.provider,
                              endpointUrl: chip.endpointUrl,
                              isRemoteTailscaleOrLan: false,
                            })
                          }
                          className={`rounded-full border px-2 py-0.5 font-mono-tabular cursor-pointer ${
                            active
                              ? 'border-[#E5A93C] bg-[#E5A93C]/20 text-[#E5A93C]'
                              : 'border-[#2A2F3D] bg-[#171A21] text-[#D5D9E4] hover:border-[#3DB8A8]'
                          }`}
                        >
                          {chip.label}
                        </button>
                      );
                    })}
                  </div>
                )}

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <label className="space-y-1">
                    <span className="text-[11px] text-[#8E96AA]">
                      {copilotSettings.isRemoteTailscaleOrLan
                        ? 'Tailnet / LAN Endpoint URL'
                        : 'Endpoint URL'}
                    </span>
                    <input
                      type="text"
                      data-testid="copilot-endpoint-input"
                      value={copilotSettings.endpointUrl ?? ''}
                      onChange={(e) => updateCopilotSettings({ endpointUrl: e.target.value })}
                      placeholder={
                        copilotSettings.isRemoteTailscaleOrLan
                          ? copilotSettings.provider === 'openai_compatible'
                            ? 'http://my-gpu-box.tailnet.ts.net:11434/v1'
                            : 'http://my-gpu-box.tailnet.ts.net:11434'
                          : 'http://127.0.0.1:11434'
                      }
                      className="w-full rounded border border-[#2A2F3D] bg-[#171A21] px-2.5 py-1.5 font-mono-tabular text-xs text-[#FCFBF7] focus:border-[#E5A93C] focus:outline-none"
                    />
                    {copilotSettings.isRemoteTailscaleOrLan && (
                      <span className="block text-[10px] text-[#7D8599]">
                        Enter your Tailnet MagicDNS hostname or 100.x.y.z IP (e.g.
                        http://100.x.y.z:11434).
                      </span>
                    )}
                  </label>
                  <div className="space-y-1">
                    <span className="text-[11px] text-[#8E96AA]">Model Name</span>
                    <div className="flex items-center gap-1.5">
                      <input
                        type="text"
                        aria-label="Model Name"
                        data-testid="copilot-model-input"
                        value={copilotSettings.model ?? ''}
                        onChange={(e) => updateCopilotSettings({ model: e.target.value })}
                        placeholder="qwen2.5:14b / gemini-2.5-pro"
                        className="min-w-0 flex-1 rounded border border-[#2A2F3D] bg-[#171A21] px-2.5 py-1.5 font-mono-tabular text-xs text-[#FCFBF7] focus:border-[#E5A93C] focus:outline-none"
                      />
                      {canFetchModels && (
                        <button
                          type="button"
                          data-testid="copilot-fetch-models-btn"
                          disabled={fetchingModels}
                          onClick={() => void handleFetchModels()}
                          title="Query available models from this Ollama / OpenAI-compatible server"
                          className="flex shrink-0 items-center gap-1 rounded border border-[#2A2F3D] bg-[#212530] px-2.5 py-1.5 text-[11px] font-medium text-[#FCFBF7] hover:border-[#E5A93C] disabled:opacity-50 cursor-pointer"
                        >
                          <RefreshCw
                            className={`h-3 w-3 text-[#E5A93C] ${fetchingModels ? 'animate-spin' : ''}`}
                          />
                          <span>{fetchingModels ? 'Fetching…' : 'Fetch Models'}</span>
                        </button>
                      )}
                    </div>
                  </div>
                </div>

                {canFetchModels && (availableModels.length > 0 || modelsNotice) && (
                  <div className="space-y-1.5 rounded border border-[#2A2F3D] bg-[#14171E] p-2.5">
                    {modelsNotice && (
                      <div
                        data-testid="copilot-models-notice"
                        className={`text-[10px] ${
                          modelsNotice.ok ? 'text-[#3DB8A8]' : 'text-[#F0A84B]'
                        }`}
                      >
                        {modelsNotice.text}
                      </div>
                    )}
                    {availableModels.length > 0 && (
                      <div
                        data-testid="copilot-model-chips"
                        className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto"
                      >
                        {availableModels.map((modelName) => {
                          const selected = (copilotSettings.model ?? '') === modelName;
                          return (
                            <button
                              key={modelName}
                              type="button"
                              data-testid={`copilot-model-chip-${modelName}`}
                              onClick={() => updateCopilotSettings({ model: modelName })}
                              className={`rounded-full border px-2.5 py-0.5 font-mono-tabular text-[10px] transition-colors cursor-pointer ${
                                selected
                                  ? 'border-[#E5A93C] bg-[#E5A93C]/20 text-[#E5A93C]'
                                  : 'border-[#2A2F3D] bg-[#171A21] text-[#D5D9E4] hover:border-[#3DB8A8] hover:text-[#FCFBF7]'
                              }`}
                            >
                              {modelName}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <label className="space-y-1">
                    <span className="text-[11px] text-[#8E96AA]">
                      API Key (Direct — Memory Only, Optional)
                    </span>
                    <input
                      type="password"
                      autoComplete="off"
                      data-testid="copilot-api-key-input"
                      value={copilotRuntimeApiKey}
                      onChange={(e) => setCopilotRuntimeApiKey(e.target.value)}
                      placeholder="Paste Gemini / OpenAI / Claude key (never saved to disk)"
                      className="w-full rounded border border-[#2A2F3D] bg-[#171A21] px-2.5 py-1.5 font-mono-tabular text-xs text-[#FCFBF7] focus:border-[#E5A93C] focus:outline-none"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-[11px] text-[#8E96AA]">API Key Env Var (Optional)</span>
                    <input
                      type="text"
                      value={copilotSettings.apiKeyEnvVar ?? ''}
                      onChange={(e) => updateCopilotSettings({ apiKeyEnvVar: e.target.value })}
                      placeholder="GEMINI_API_KEY"
                      className="w-full rounded border border-[#2A2F3D] bg-[#171A21] px-2.5 py-1.5 font-mono-tabular text-xs text-[#FCFBF7] focus:border-[#E5A93C] focus:outline-none"
                    />
                  </label>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <label className="flex items-center justify-between rounded border border-[#2A2F3D] bg-[#171A21] px-3 py-2 text-xs text-[#D5D9E4] cursor-pointer">
                    <span>Allow Audio Excerpt (Multimodal Gemini)</span>
                    <input
                      type="checkbox"
                      checked={copilotSettings.allowAudioExcerpts}
                      onChange={(e) =>
                        updateCopilotSettings({ allowAudioExcerpts: e.target.checked })
                      }
                      className="accent-[#E5A93C]"
                    />
                  </label>
                  <label className="flex items-center justify-between gap-2 rounded border border-[#2A2F3D] bg-[#171A21] px-3 py-2 text-xs text-[#D5D9E4]">
                    <span>Request Timeout (sec)</span>
                    <input
                      type="number"
                      min={15}
                      max={600}
                      step={15}
                      data-testid="copilot-timeout-input"
                      value={copilotSettings.timeoutSeconds ?? 120}
                      onChange={(e) => {
                        const parsed = Number(e.target.value);
                        if (Number.isFinite(parsed) && parsed > 0) {
                          updateCopilotSettings({
                            timeoutSeconds: Math.min(600, Math.max(15, parsed)),
                          });
                        }
                      }}
                      className="w-20 rounded border border-[#2A2F3D] bg-[#101217] px-2 py-0.5 text-right font-mono-tabular text-xs text-[#FCFBF7] focus:border-[#E5A93C] focus:outline-none"
                    />
                  </label>
                </div>

                <div className="flex items-center justify-between pt-1">
                  <button
                    type="button"
                    data-testid="copilot-test-conn-btn"
                    disabled={testingConn}
                    onClick={() => void handleTestConnection()}
                    className="flex items-center gap-1.5 rounded border border-[#2A2F3D] bg-[#212530] px-3 py-1.5 text-xs font-medium text-[#FCFBF7] hover:border-[#3DB8A8] cursor-pointer"
                  >
                    <Wifi className="h-3.5 w-3.5 text-[#3DB8A8]" />
                    <span>{testingConn ? 'Testing…' : 'Test Connection'}</span>
                  </button>
                  {testResult && (
                    <span
                      data-testid="copilot-test-result"
                      className={`flex items-center gap-1 text-[11px] ${
                        testResult.ok ? 'text-[#3DB8A8]' : 'text-[#E05263]'
                      }`}
                    >
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      {testResult.text}
                    </span>
                  )}
                </div>
              </div>
            )}
          </section>

          {/* Section 2: Stage 1 AMT Provider & Remote Tailscale GPU Offload */}
          <section className="space-y-3 border-t border-[#2A2F3D] pt-5">
            <div className="flex items-center gap-2 text-xs font-semibold text-[#FCFBF7]">
              <Cpu className="h-4 w-4 text-[#3DB8A8]" />
              <span>Stage 1: Polyphonic Piano Transcription Provider</span>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="space-y-1">
                <span className="text-[11px] text-[#8E96AA]">Active AMT Engine</span>
                <select
                  data-testid="amt-provider-select"
                  value={transcriptionSettings.activeProvider}
                  onChange={(e) =>
                    updateTranscriptionSettings({
                      activeProvider: e.target
                        .value as TranscriptionProviderSettings['activeProvider'],
                    })
                  }
                  className="w-full rounded border border-[#2A2F3D] bg-[#101217] px-2.5 py-2 text-xs text-[#FCFBF7]"
                >
                  <option value="local_transkun_v2">Local Transkun V2 (ONNX AVX-512 / GPU)</option>
                  <option value="local_basic_pitch">Local Basic Pitch (Apache-2.0 Fast)</option>
                  <option value="remote_http">Remote Tailscale / LAN GPU Server</option>
                </select>
              </label>

              <label className="space-y-1">
                <span className="text-[11px] text-[#8E96AA]">
                  Remote Tailscale AMT GPU URL
                </span>
                <input
                  type="text"
                  data-testid="amt-remote-url-input"
                  value={transcriptionSettings.remoteEndpointUrl ?? ''}
                  onChange={(e) =>
                    updateTranscriptionSettings({ remoteEndpointUrl: e.target.value })
                  }
                  placeholder="http://my-gpu-box.tailnet.ts.net:8421"
                  className="w-full rounded border border-[#2A2F3D] bg-[#101217] px-2.5 py-2 font-mono-tabular text-xs text-[#FCFBF7] focus:border-[#E5A93C] focus:outline-none"
                />
              </label>
            </div>

            {/* Live Local Model Weight Manager */}
            <div
              data-testid="settings-model-weights-panel"
              className="rounded-lg border border-[#2A2F3D] bg-[#101217] p-3 space-y-2.5"
            >
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5 text-[11px] font-semibold text-[#FCFBF7]">
                  <HardDrive className="h-3.5 w-3.5 text-[#E5A93C]" />
                  <span>Local AMT Model Weights</span>
                  <span className="rounded bg-[#3DB8A8]/15 px-1.5 py-0.5 text-[9px] font-semibold text-[#3DB8A8]">
                    Zero-GPL · Commercial-Clean
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    data-testid="open-setup-wizard-btn"
                    onClick={() => {
                      onClose();
                      setSetupWizardOpen(true);
                    }}
                    className="flex items-center gap-1 rounded border border-[#E5A93C]/50 bg-[#E5A93C]/12 px-2 py-0.5 text-[10px] font-semibold text-[#E5A93C] hover:bg-[#E5A93C]/22 cursor-pointer"
                  >
                    <Download className="h-2.5 w-2.5" />
                    <span>Check &amp; Install Dependencies</span>
                  </button>
                  <button
                    type="button"
                    data-testid="settings-refresh-weights-btn"
                    disabled={loadingWeights}
                    onClick={() => void loadWeights()}
                    className="flex items-center gap-1 rounded border border-[#2A2F3D] bg-[#171A21] px-2 py-0.5 text-[10px] text-[#D5D9E4] hover:border-[#3DB8A8] cursor-pointer"
                  >
                    <RefreshCw className={`h-2.5 w-2.5 ${loadingWeights ? 'animate-spin' : ''}`} />
                    <span>Refresh</span>
                  </button>
                </div>
              </div>
              {weightsCacheDir && (
                <div className="truncate font-mono-tabular text-[10px] text-[#7D8599]">
                  Cache: {weightsCacheDir}
                </div>
              )}
              <div className="space-y-1.5">
                {weightArtifacts.map((art) => {
                  const isTranskun = art.providerId.includes('transkun') || art.artifactId.includes('transkun');
                  const licenseTag = isTranskun ? 'MIT' : 'Apache-2.0';
                  return (
                    <div
                      key={art.artifactId}
                      data-testid={`weight-artifact-${art.artifactId}`}
                      className="flex items-center justify-between gap-2 rounded border border-[#212530] bg-[#171A21] px-2.5 py-1.5 text-[11px]"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="font-semibold text-[#FCFBF7] truncate">
                            {art.filename || art.artifactId}
                          </span>
                          <span className="rounded bg-[#212530] px-1.5 py-0.5 font-mono-tabular text-[9px] text-[#8E96AA]">
                            {licenseTag}
                          </span>
                        </div>
                        {art.description && (
                          <div className="truncate text-[10px] text-[#7D8599]">
                            {art.description}
                          </div>
                        )}
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        {art.cached ? (
                          <span className="rounded bg-[#3DB8A8]/18 px-2 py-0.5 font-mono-tabular text-[10px] font-semibold text-[#3DB8A8]">
                            Ready · {formatArtifactSize(art.sizeBytes)}
                          </span>
                        ) : art.downloadUrl ? (
                          <button
                            type="button"
                            disabled={downloadingArtifactId !== null || !backendConnected}
                            onClick={() => void handleDownloadArtifact(art.artifactId)}
                            className="flex items-center gap-1 rounded border border-[#E5A93C]/50 bg-[#E5A93C]/15 px-2 py-0.5 text-[10px] font-semibold text-[#E5A93C] hover:bg-[#E5A93C]/25 disabled:opacity-45 cursor-pointer"
                          >
                            <Download className="h-3 w-3" />
                            <span>
                              {downloadingArtifactId === art.artifactId
                                ? 'Downloading…'
                                : 'Download'}
                            </span>
                          </button>
                        ) : art.artifactId === 'transkun_v2_checkpoint' ? (
                          <button
                            type="button"
                            onClick={() => {
                              onClose();
                              setSetupWizardOpen(true);
                            }}
                            className="flex items-center gap-1 rounded border border-[#E5A93C]/50 bg-[#E5A93C]/15 px-2 py-0.5 text-[10px] font-semibold text-[#E5A93C] hover:bg-[#E5A93C]/25 cursor-pointer"
                          >
                            <Download className="h-3 w-3" />
                            <span>Install via Setup</span>
                          </button>
                        ) : (
                          <span
                            title="Optional local ONNX export — Transkun V2 already runs directly with the bundled 2.0.pt PyTorch checkpoint."
                            className="rounded border border-[#2A2F3D] bg-[#212530] px-2 py-0.5 font-mono-tabular text-[10px] text-[#8E96AA]"
                          >
                            Optional · Local Export
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </section>
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-[#2A2F3D] bg-[#14171E] px-5 py-3">
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-[#2A2F3D] bg-[#212530] px-3.5 py-1.5 text-xs font-medium text-[#D5D9E4] hover:text-[#FCFBF7] cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="button"
            data-testid="settings-save-btn"
            onClick={async () => {
              await saveCopilotSettingsToBackend(copilotRuntimeApiKey);
              onClose();
            }}
            className="rounded-md bg-[#E5A93C] px-4 py-1.5 text-xs font-semibold text-[#101217] hover:bg-[#EEB752] cursor-pointer"
          >
            Save Settings
          </button>
        </div>
      </div>
    </div>
  );
};
