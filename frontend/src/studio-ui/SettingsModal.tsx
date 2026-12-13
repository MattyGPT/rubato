import React, { useState } from 'react';
import { CheckCircle2, Cpu, RefreshCw, ShieldCheck, Sparkles, Wifi, X } from 'lucide-react';
import type { CopilotProviderId, TranscriptionProviderSettings } from '@rubato/schema';
import {
  fetchCopilotModelsApi,
  testCopilotConnectionApi,
  updateCopilotConfigApi,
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
    id: 'tailscale-ollama',
    label: 'Tailscale / Remote Ollama (proartp16)',
    subtitle: 'Local LAN or Tailscale GPU workstation Ollama server',
    provider: 'ollama',
    enabled: true,
    endpointUrl: 'http://proartp16:11434',
    model: 'qwen2.5:14b',
    apiKeyEnvVar: '',
    isRemoteTailscaleOrLan: true,
    allowAudioExcerpts: false,
  },
  {
    id: 'openai-compat',
    label: 'OpenAI-Compatible LAN / Tailscale',
    subtitle: 'vLLM, llama.cpp, LM Studio, or Ollama /v1 endpoint',
    provider: 'openai_compatible',
    enabled: true,
    endpointUrl: 'http://proartp16:11434/v1',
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

  if (!open) return null;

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
                  copilotSettings.enabled === p.enabled && copilotSettings.provider === p.provider;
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
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <label className="space-y-1">
                    <span className="text-[11px] text-[#8E96AA]">Endpoint URL</span>
                    <input
                      type="text"
                      data-testid="copilot-endpoint-input"
                      value={copilotSettings.endpointUrl ?? ''}
                      onChange={(e) => updateCopilotSettings({ endpointUrl: e.target.value })}
                      placeholder="http://proartp16:11434"
                      className="w-full rounded border border-[#2A2F3D] bg-[#171A21] px-2.5 py-1.5 font-mono-tabular text-xs text-[#FCFBF7] focus:border-[#E5A93C] focus:outline-none"
                    />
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
                  placeholder="http://proartp16:8421"
                  className="w-full rounded border border-[#2A2F3D] bg-[#101217] px-2.5 py-2 font-mono-tabular text-xs text-[#FCFBF7] focus:border-[#E5A93C] focus:outline-none"
                />
              </label>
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
