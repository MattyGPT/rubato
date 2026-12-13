import type {
  BeatAnchor,
  CopilotSettings,
  CopilotSuggestion,
  MusicalityParams,
  PinnedOverrides,
  ProjectBundle,
  ProjectCreateRequest,
  ProjectSummary,
  ProjectUpdateRequest,
} from '@rubato/schema';

/**
 * Thin shell isolation boundary implemented by Electron's `desktop/src/preload.ts`
 * (and omitted cleanly when running as a local-first web app in Chromium).
 */
export interface RubatoPlatformBridge {
  isDesktop?: boolean;
  getApiBaseUrl?: () => string;
  getAuthToken?: () => string | null | undefined;
  printToPdf?: (options?: Record<string, unknown>) => Promise<Uint8Array | null>;
  openFileDialog?: (filters?: Array<{ name: string; extensions: string[] }>) => Promise<string | null>;
  saveFileDialog?: (defaultName?: string) => Promise<string | null>;
}

declare global {
  interface Window {
    __RUBATO_BRIDGE__?: RubatoPlatformBridge;
  }
}

export function getPlatformBridge(): RubatoPlatformBridge | undefined {
  return typeof window !== 'undefined' ? window.__RUBATO_BRIDGE__ : undefined;
}

export function getApiBaseUrl(): string {
  const fromBridge = getPlatformBridge()?.getApiBaseUrl?.();
  if (fromBridge) return fromBridge.replace(/\/+$/, '');
  const fromEnv = (import.meta.env?.VITE_API_BASE_URL as string | undefined) ?? '';
  return fromEnv.replace(/\/+$/, '');
}

export function getAuthToken(): string | null {
  const fromBridge = getPlatformBridge()?.getAuthToken?.();
  if (fromBridge && fromBridge.trim()) return fromBridge.trim();
  const fromEnv = (import.meta.env?.VITE_RUBATO_TOKEN as string | undefined) ?? '';
  if (fromEnv.trim()) return fromEnv.trim();
  return null;
}

export function buildApiUrl(path: string): string {
  const base = getApiBaseUrl();
  const normalized = path.startsWith('/') ? path : `/${path}`;
  return `${base}${normalized}`;
}

export function buildAuthHeaders(extra?: HeadersInit): Headers {
  const headers = new Headers(extra);
  const token = getAuthToken();
  if (token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  return headers;
}

export function buildWebSocketUrl(path: string): string {
  const normalized = path.startsWith('/') ? path : `/${path}`;
  const base = getApiBaseUrl();
  const token = getAuthToken();
  const sep = normalized.includes('?') ? '&' : '?';
  const qs = token ? `${sep}token=${encodeURIComponent(token)}` : '';

  if (base) {
    return `${base.replace(/^http/, 'ws')}${normalized}${qs}`;
  }
  if (typeof window !== 'undefined') {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${window.location.host}${normalized}${qs}`;
  }
  return `ws://127.0.0.1:8765${normalized}${qs}`;
}

export async function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = buildAuthHeaders(init.headers);
  return fetch(buildApiUrl(path), {
    ...init,
    headers,
  });
}

export async function apiJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = buildAuthHeaders(init.headers);
  if (init.body && !(init.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (!headers.has('Accept')) {
    headers.set('Accept', 'application/json');
  }
  const res = await fetch(buildApiUrl(path), { ...init, headers });
  if (!res.ok) {
    const detail = await res.text().catch(() => res.statusText);
    throw new Error(`API ${res.status} ${path}: ${detail}`);
  }
  return (await res.json()) as T;
}

export async function apiBlob(path: string, init: RequestInit = {}): Promise<Blob> {
  const res = await apiFetch(path, init);
  if (!res.ok) {
    const detail = await res.text().catch(() => res.statusText);
    throw new Error(`API ${res.status} ${path}: ${detail}`);
  }
  return res.blob();
}

// ---------------------------------------------------------------------------
// Typed Rubato Backend API Calls
// ---------------------------------------------------------------------------

export async function fetchHealth(): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1600);
    const res = await fetch(buildApiUrl('/api/health'), { signal: controller.signal });
    clearTimeout(timer);
    return res.ok;
  } catch {
    return false;
  }
}

export async function listProjectsApi(): Promise<ProjectSummary[]> {
  return apiJson<ProjectSummary[]>('/api/projects');
}

export async function getProjectApi(projectId: string): Promise<ProjectBundle> {
  return apiJson<ProjectBundle>(`/api/projects/${encodeURIComponent(projectId)}`);
}

export async function createProjectApi(req: ProjectCreateRequest): Promise<ProjectBundle> {
  return apiJson<ProjectBundle>('/api/projects', {
    method: 'POST',
    body: JSON.stringify(req),
  });
}

export async function updateProjectApi(
  projectId: string,
  req: ProjectUpdateRequest,
): Promise<ProjectBundle> {
  return apiJson<ProjectBundle>(`/api/projects/${encodeURIComponent(projectId)}`, {
    method: 'PUT',
    body: JSON.stringify(req),
  });
}

export async function deleteProjectApi(projectId: string): Promise<void> {
  const res = await apiFetch(`/api/projects/${encodeURIComponent(projectId)}`, {
    method: 'DELETE',
  });
  if (!res.ok && res.status !== 204) {
    throw new Error(`Delete project failed (${res.status})`);
  }
}

export async function requantizeProjectApi(
  projectId: string,
  payload: {
    params: MusicalityParams;
    beatAnchors?: BeatAnchor[];
    pinnedOverrides?: PinnedOverrides;
  },
): Promise<ProjectBundle> {
  return apiJson<ProjectBundle>(`/api/projects/${encodeURIComponent(projectId)}/requantize`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export interface TranscribeAndEngraveResponse {
  project: ProjectBundle;
  metrics: {
    stage1ElapsedSec: number;
    stage1Rtf: number;
    stage2ElapsedSec: number;
    totalElapsedSec: number;
    actualProviderId: string;
    detectedA4Hz: number;
    noteCount: number;
    measureCount: number;
  };
}

export async function transcribeAndEngraveApi(
  projectId: string,
  options: {
    file?: File | null;
    providerId?: string;
    allowFallback?: boolean;
  } = {},
): Promise<TranscribeAndEngraveResponse> {
  const form = new FormData();
  if (options.file) {
    form.append('file', options.file);
  }
  form.append('provider_id', options.providerId ?? 'local_transkun_v2');
  form.append('allow_fallback', String(options.allowFallback ?? true));

  return apiJson<TranscribeAndEngraveResponse>(
    `/api/projects/${encodeURIComponent(projectId)}/transcribe-and-engrave`,
    {
      method: 'POST',
      body: form,
    },
  );
}

export interface ImportedAudioResponse {
  imported: Record<string, unknown>;
  audioTake: {
    takeId: string;
    durationMs: number;
    sampleRateHz: number;
    tuningAnalysis?: {
      detectedA4Hz: number;
      centsOffsetFrom440: number;
      confidence: number;
    };
    acousticProfile?: {
      noiseFloorDbfs: number;
      estimatedRt60Sec?: number | null;
      clippingSampleCount: number;
    };
  };
}

export async function importAudioFileApi(file: File): Promise<ImportedAudioResponse> {
  const form = new FormData();
  form.append('file', file);
  return apiJson<ImportedAudioResponse>('/api/audio/import', {
    method: 'POST',
    body: form,
  });
}

export async function updateCopilotConfigApi(
  settings: CopilotSettings,
  apiKey?: string,
): Promise<Record<string, unknown>> {
  return apiJson<Record<string, unknown>>('/api/copilot/config', {
    method: 'PUT',
    body: JSON.stringify({ settings, ...(apiKey ? { apiKey } : {}) }),
  });
}

export async function testCopilotConnectionApi(): Promise<{
  ok: boolean;
  detail?: string;
  message?: string;
}> {
  return apiJson('/api/copilot/test-connection', { method: 'POST' });
}

export async function copilotPolishApi(
  projectId: string,
  includeAudioExcerpt = false,
): Promise<{ suggestions: CopilotSuggestion[]; rejectedReasons?: string[] }> {
  return apiJson(`/api/projects/${encodeURIComponent(projectId)}/copilot/polish`, {
    method: 'POST',
    body: JSON.stringify({ includeAudioExcerpt }),
  });
}

export async function copilotAskApi(
  projectId: string,
  prompt: string,
  includeAudioExcerpt = false,
): Promise<{ suggestions: CopilotSuggestion[]; rejectedReasons?: string[] }> {
  return apiJson(`/api/projects/${encodeURIComponent(projectId)}/copilot/ask`, {
    method: 'POST',
    body: JSON.stringify({ prompt, includeAudioExcerpt }),
  });
}
