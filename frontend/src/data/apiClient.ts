import type {
  AudioTake,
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
export interface RubatoFileFilter {
  name: string;
  extensions: string[];
}

export interface PrinterInfo {
  name: string;
  displayName: string;
  description: string;
  status: number;
  isDefault: boolean;
}

export interface PrintPdfDocumentOptions {
  base64Data: string;
  title?: string;
  printerName?: string;
  copies?: number;
  pageRange?: string;
  duplex?: 'none' | 'long-edge' | 'short-edge';
}

export interface PrintPdfDocumentResult {
  ok: boolean;
  jobInfo?: string;
  printerName?: string;
  error?: string;
}

export interface RubatoPlatformBridge {
  isDesktop?: boolean | (() => boolean);
  platform?: string;
  getApiBaseUrl?: () => string | null;
  getAuthToken?: () => string | null | undefined;
  printToPDF?: (options?: Record<string, unknown>) => Promise<unknown>;
  printToPdf?: (options?: Record<string, unknown>) => Promise<unknown>;
  getPrinters?: () => Promise<PrinterInfo[]>;
  printPdfDocument?: (opts: PrintPdfDocumentOptions) => Promise<PrintPdfDocumentResult>;
  printNative?: () => Promise<{ ok: boolean; error?: string }>;
  saveBinaryFile?: (opts: {
    defaultFilename: string;
    filters?: RubatoFileFilter[];
    base64Data: string;
  }) => Promise<{ canceled?: boolean; saved?: boolean; filePath?: string } | null>;
  openFileDialog?: (opts?: {
    filters?: RubatoFileFilter[];
  }) => Promise<
    | { canceled?: boolean; path?: string; filename?: string; base64Data?: string }
    | string
    | null
  >;
  saveFileDialog?: (opts?: Record<string, unknown>) => Promise<string | null>;
  onMenuAction?: (cb: (action: string) => void) => () => void;
  onOpenFile?: (
    cb: (payload: string | { path?: string; filename?: string; base64Data?: string }) => void,
  ) => () => void;
}

declare global {
  interface Window {
    __RUBATO_BRIDGE__?: RubatoPlatformBridge;
    __RUBATO_TOKEN__?: string;
  }
}

export function getPlatformBridge(): RubatoPlatformBridge | undefined {
  return typeof window !== 'undefined' ? window.__RUBATO_BRIDGE__ : undefined;
}

export function isDesktopApp(): boolean {
  const b = getPlatformBridge();
  if (!b) return false;
  return typeof b.isDesktop === 'function' ? Boolean(b.isDesktop()) : Boolean(b.isDesktop);
}

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  return uint8ArrayToBase64(bytes);
}

export async function saveBlobViaBridgeOrBrowser(
  blob: Blob,
  filename: string,
  filters?: RubatoFileFilter[],
): Promise<{ saved: boolean; canceled?: boolean; filePath?: string }> {
  const bridge = getPlatformBridge();
  if (isDesktopApp() && typeof bridge?.saveBinaryFile === 'function') {
    const base64Data = await blobToBase64(blob);
    const res = await bridge.saveBinaryFile({
      defaultFilename: filename,
      filters,
      base64Data,
    });
    if (res?.canceled) return { saved: false, canceled: true };
    return { saved: res?.saved !== false, filePath: res?.filePath };
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  return { saved: true };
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
  const fromWindow =
    typeof window !== 'undefined' && typeof window.__RUBATO_TOKEN__ === 'string'
      ? window.__RUBATO_TOKEN__
      : '';
  if (fromWindow.trim()) return fromWindow.trim();
  const fromEnv = (import.meta.env?.VITE_RUBATO_TOKEN as string | undefined) ?? '';
  if (fromEnv.trim()) return fromEnv.trim();
  return null;
}

export function buildApiUrl(path: string): string {
  const base = getApiBaseUrl();
  const normalized = path.startsWith('/') ? path : `/${path}`;
  return `${base}${normalized}`;
}

export function buildAuthenticatedUrl(path: string): string {
  const url = buildApiUrl(path);
  const token = getAuthToken();
  if (!token) return url;
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}token=${encodeURIComponent(token)}`;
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

/**
 * Format FastAPI / Pydantic error `detail` payloads cleanly for users
 * (handles plain strings, HTTP 422 `[{ loc, msg }]` arrays, and object errors).
 */
export function formatApiErrorDetail(detail: unknown): string | null {
  if (typeof detail === 'string') {
    const trimmed = detail.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (Array.isArray(detail)) {
    const parts = detail
      .map((item) => {
        if (typeof item === 'string') return item.trim();
        if (item && typeof item === 'object') {
          const obj = item as { loc?: unknown; msg?: unknown; message?: unknown };
          const msg =
            typeof obj.msg === 'string'
              ? obj.msg
              : typeof obj.message === 'string'
                ? obj.message
                : null;
          if (msg) {
            if (Array.isArray(obj.loc) && obj.loc.length > 0) {
              const locParts = obj.loc.map((seg) => String(seg));
              const displayLoc =
                locParts.length > 1 && locParts[0] === 'body'
                  ? locParts.slice(1).join('.')
                  : locParts.join('.');
              return `${displayLoc}: ${msg}`;
            }
            return msg;
          }
        }
        try {
          return JSON.stringify(item);
        } catch {
          return String(item);
        }
      })
      .filter((p) => p.length > 0);
    return parts.length > 0 ? parts.join('; ') : null;
  }
  if (detail && typeof detail === 'object') {
    const obj = detail as { message?: unknown; error?: unknown };
    if (typeof obj.message === 'string' && obj.message.trim()) return obj.message.trim();
    if (typeof obj.error === 'string' && obj.error.trim()) return obj.error.trim();
    try {
      return JSON.stringify(detail);
    } catch {
      return String(detail);
    }
  }
  return null;
}

async function extractErrorDetail(res: Response): Promise<string> {
  try {
    const text = await res.text();
    try {
      const parsed = JSON.parse(text) as { detail?: unknown; message?: unknown };
      const formatted = formatApiErrorDetail(parsed.detail ?? parsed.message);
      if (formatted) return formatted;
    } catch {
      // Plain text error body
    }
    return text || res.statusText;
  } catch {
    return res.statusText;
  }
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
    const detail = await extractErrorDetail(res);
    throw new Error(`${detail} (HTTP ${res.status})`);
  }
  return (await res.json()) as T;
}

export async function apiBlob(path: string, init: RequestInit = {}): Promise<Blob> {
  const res = await apiFetch(path, init);
  if (!res.ok) {
    const detail = await extractErrorDetail(res);
    throw new Error(`${detail} (HTTP ${res.status})`);
  }
  return res.blob();
}

// ---------------------------------------------------------------------------
// Projects CRUD & Re-Quantization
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

// ---------------------------------------------------------------------------
// Multi-Take Management & Named Version Snapshots
// ---------------------------------------------------------------------------

export interface SnapshotSummary {
  snapshotId: string;
  label: string;
  createdAtIso: string;
  measureCount?: number | null;
}

function normalizeSnapshotSummary(raw: Record<string, unknown>): SnapshotSummary {
  const scoreObj = raw.score as { measures?: unknown[] } | undefined;
  const rawCount = raw.measureCount ?? raw.measure_count ?? scoreObj?.measures?.length;
  return {
    snapshotId: String(raw.snapshotId ?? raw.snapshot_id ?? raw.id ?? ''),
    label: String(raw.name ?? raw.label ?? 'Snapshot'),
    createdAtIso: String(
      raw.createdAtIso ?? raw.created_at_iso ?? raw.timestampIso ?? new Date().toISOString(),
    ),
    measureCount: typeof rawCount === 'number' ? rawCount : null,
  };
}

export async function listSnapshotsApi(projectId: string): Promise<SnapshotSummary[]> {
  const raw = await apiJson<unknown>(
    `/api/projects/${encodeURIComponent(projectId)}/snapshots`,
  );
  const arr = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as Record<string, unknown>).snapshots)
      ? ((raw as Record<string, unknown>).snapshots as unknown[])
      : [];
  return arr
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map(normalizeSnapshotSummary);
}

export async function createSnapshotApi(
  projectId: string,
  label: string,
  description?: string,
): Promise<SnapshotSummary> {
  const raw = await apiJson<Record<string, unknown>>(
    `/api/projects/${encodeURIComponent(projectId)}/snapshots`,
    {
      method: 'POST',
      body: JSON.stringify({ name: label, ...(description ? { description } : {}) }),
    },
  );
  const target =
    raw.snapshot && typeof raw.snapshot === 'object'
      ? (raw.snapshot as Record<string, unknown>)
      : raw;
  return normalizeSnapshotSummary(target);
}

export async function restoreSnapshotApi(
  projectId: string,
  snapshotId: string,
): Promise<ProjectBundle> {
  const raw = await apiJson<Record<string, unknown>>(
    `/api/projects/${encodeURIComponent(projectId)}/snapshots/${encodeURIComponent(snapshotId)}/restore`,
    { method: 'POST' },
  );
  if (raw.project && typeof raw.project === 'object') {
    return raw.project as ProjectBundle;
  }
  return raw as unknown as ProjectBundle;
}

export async function deleteSnapshotApi(projectId: string, snapshotId: string): Promise<void> {
  const res = await apiFetch(
    `/api/projects/${encodeURIComponent(projectId)}/snapshots/${encodeURIComponent(snapshotId)}`,
    { method: 'DELETE' },
  );
  if (!res.ok && res.status !== 204) {
    throw new Error(`Delete snapshot failed (${res.status})`);
  }
}

export async function activateProjectTakeApi(
  projectId: string,
  takeId: string,
): Promise<ProjectBundle> {
  return apiJson<ProjectBundle>(
    `/api/projects/${encodeURIComponent(projectId)}/takes/${encodeURIComponent(takeId)}/activate`,
    { method: 'PUT' },
  );
}

export async function updateProjectTakeApi(
  projectId: string,
  takeId: string,
  patch: { label?: string; deviceName?: string },
): Promise<ProjectBundle> {
  return apiJson<ProjectBundle>(
    `/api/projects/${encodeURIComponent(projectId)}/takes/${encodeURIComponent(takeId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(patch),
    },
  );
}

export async function deleteProjectTakeApi(
  projectId: string,
  takeId: string,
): Promise<ProjectBundle> {
  return apiJson<ProjectBundle>(
    `/api/projects/${encodeURIComponent(projectId)}/takes/${encodeURIComponent(takeId)}`,
    { method: 'DELETE' },
  );
}

// ---------------------------------------------------------------------------
// Stage 0 Audio Devices, Live Input Monitor, Recording, Calibration & Streaming
// ---------------------------------------------------------------------------

export interface NormalizedAudioDevice {
  deviceId: number;
  name: string;
  hostApi: string;
  maxInputChannels: number;
  defaultSampleRate: number;
  isDefaultInput: boolean;
  isVirtual: boolean;
}

export interface AudioDeviceListResult {
  devices: NormalizedAudioDevice[];
  defaultInputDeviceId: number | null;
  backendAvailable: boolean;
  warning: string | null;
}

export async function listAudioDevicesApi(): Promise<AudioDeviceListResult> {
  const raw = await apiJson<Record<string, unknown>>('/api/audio/devices?include_fallback=true');
  const rawDevices = Array.isArray(raw.devices) ? (raw.devices as Record<string, unknown>[]) : [];
  const devices: NormalizedAudioDevice[] = rawDevices.map((d, idx) => ({
    deviceId: Number(d.device_id ?? d.deviceId ?? d.index ?? idx),
    name: String(d.name ?? `Input Device ${idx}`),
    hostApi: String(d.host_api ?? d.hostApi ?? 'system'),
    maxInputChannels: Number(d.max_input_channels ?? d.maxInputChannels ?? 1),
    defaultSampleRate: Number(d.default_sample_rate ?? d.defaultSampleRate ?? 48000),
    isDefaultInput: Boolean(d.is_default_input ?? d.isDefaultInput ?? d.isDefault ?? false),
    isVirtual: Boolean(d.is_virtual ?? d.isVirtual ?? false),
  }));
  const defaultIdRaw = raw.default_input_device_id ?? raw.defaultInputDeviceId;
  return {
    devices,
    defaultInputDeviceId:
      typeof defaultIdRaw === 'number'
        ? defaultIdRaw
        : (devices.find((d) => d.isDefaultInput)?.deviceId ?? devices[0]?.deviceId ?? null),
    backendAvailable: Boolean(raw.backend_available ?? raw.backendAvailable ?? devices.length > 0),
    warning: typeof raw.warning === 'string' ? raw.warning : null,
  };
}

export interface RecorderStatusResponse {
  isRecording: boolean;
  isMonitoring: boolean;
  elapsedSec: number;
  durationMs: number;
  deviceId: number | null;
  deviceName: string | null;
  takeId: string | null;
  projectId: string | null;
}

export async function getRecorderStatusApi(): Promise<RecorderStatusResponse> {
  const raw = await apiJson<Record<string, unknown>>('/api/audio/recorder/status');
  const durationMsRaw = raw.durationMs ?? raw.duration_ms;
  const durationMs =
    typeof durationMsRaw === 'number' && Number.isFinite(durationMsRaw) ? durationMsRaw : 0;
  const elapsedRaw = raw.elapsedSec ?? raw.elapsed_sec;
  const elapsedSec =
    typeof elapsedRaw === 'number' && Number.isFinite(elapsedRaw)
      ? elapsedRaw
      : durationMs / 1000;
  const deviceIdRaw = raw.deviceId ?? raw.device_id;
  return {
    isRecording: Boolean(raw.isRecording ?? raw.is_recording ?? false),
    isMonitoring: Boolean(raw.isMonitoring ?? raw.is_monitoring ?? false),
    elapsedSec,
    durationMs,
    deviceId: typeof deviceIdRaw === 'number' ? deviceIdRaw : null,
    deviceName:
      typeof (raw.deviceName ?? raw.device_name) === 'string'
        ? String(raw.deviceName ?? raw.device_name)
        : null,
    takeId:
      typeof (raw.takeId ?? raw.take_id) === 'string'
        ? String(raw.takeId ?? raw.take_id)
        : null,
    projectId: typeof raw.projectId === 'string' ? raw.projectId : null,
  };
}

export async function startAudioMonitorApi(options: {
  deviceId?: number | null;
  simulated?: boolean;
} = {}): Promise<Record<string, unknown>> {
  return apiJson('/api/audio/monitor/start', {
    method: 'POST',
    body: JSON.stringify({
      deviceId: options.deviceId ?? null,
      simulated: Boolean(options.simulated),
    }),
  });
}

export async function stopAudioMonitorApi(): Promise<Record<string, unknown>> {
  return apiJson('/api/audio/monitor/stop', {
    method: 'POST',
  });
}

export async function startRecordingApi(options: {
  projectId?: string | null;
  deviceId?: number | null;
  simulated?: boolean;
}): Promise<Record<string, unknown>> {
  return apiJson('/api/audio/recorder/start', {
    method: 'POST',
    body: JSON.stringify({
      projectId: options.projectId ?? null,
      deviceId: options.deviceId ?? null,
      simulated: Boolean(options.simulated),
    }),
  });
}

export interface StopRecordingResponse {
  recording?: Record<string, unknown>;
  audioTake?: AudioTake;
  projectId?: string | null;
  takeId?: string | null;
  flacPath?: string | null;
  peaksPath?: string | null;
  audioUrl?: string | null;
  peaksUrl?: string | null;
}

export async function stopRecordingApi(): Promise<StopRecordingResponse> {
  return apiJson<StopRecordingResponse>('/api/audio/recorder/stop', {
    method: 'POST',
  });
}

export interface LiveCalibrationResult {
  noiseFloorDbfs: number;
  estimatedSnrDb: number | null;
  estimatedRt60Sec: number | null;
  peakDbfs: number;
  clippingSampleCount: number;
  detectedA4Hz: number | null;
  centsOffsetFrom440: number | null;
  readiness: string;
  recommendation: string;
}

export async function calibrateLiveMicApi(options: {
  deviceId?: number | null;
  durationSec?: number;
  simulated?: boolean;
} = {}): Promise<LiveCalibrationResult> {
  const raw = await apiJson<Record<string, unknown>>('/api/audio/calibrate/live', {
    method: 'POST',
    body: JSON.stringify({
      deviceId: options.deviceId ?? null,
      durationSec: options.durationSec ?? 2.0,
      simulated: Boolean(options.simulated),
    }),
  });

  const tuning = (raw.tuning ?? raw.tuningAnalysis ?? {}) as Record<string, unknown>;
  const noiseFloor = Number(raw.noiseFloorDbfs ?? raw.noise_floor_dbfs ?? -60);
  const snrRaw = raw.estimatedSnrDb ?? raw.estimated_snr_db;
  const rt60Raw = raw.estimatedRt60Sec ?? raw.estimated_rt60_sec;
  const rt60 = typeof rt60Raw === 'number' ? rt60Raw : null;
  const peak = Number(raw.peakDbfs ?? raw.peak_dbfs ?? -18);
  const clipped = Number(raw.clippingSampleCount ?? raw.clipping_sample_count ?? 0);
  const a4Raw = raw.detectedA4Hz ?? raw.detected_a4_hz ?? tuning.detectedA4Hz ?? tuning.detected_a4_hz;
  const centsRaw =
    raw.centsOffset ??
    raw.centsOffsetFrom440 ??
    raw.cents_offset_from_440 ??
    tuning.centsOffsetFrom440 ??
    tuning.cents_offset_from_440;
  const recs = raw.recommendations;
  const advice = Array.isArray(recs) && recs.length > 0
    ? recs.map(String).join(' ')
    : typeof raw.recommendation === 'string'
      ? raw.recommendation
      : `Floor ${noiseFloor.toFixed(1)} dBFS${rt60 ? ` · RT60 ${rt60.toFixed(2)}s` : ''}`;

  return {
    noiseFloorDbfs: noiseFloor,
    estimatedSnrDb: typeof snrRaw === 'number' ? snrRaw : null,
    estimatedRt60Sec: rt60,
    peakDbfs: peak,
    clippingSampleCount: clipped,
    detectedA4Hz: typeof a4Raw === 'number' ? a4Raw : null,
    centsOffsetFrom440: typeof centsRaw === 'number' ? centsRaw : null,
    readiness: typeof raw.readiness === 'string' ? raw.readiness : 'ready',
    recommendation: advice,
  };
}

export function buildProjectAudioUrl(projectId: string, takeId: string): string {
  return buildAuthenticatedUrl(
    `/api/projects/${encodeURIComponent(projectId)}/audio/${encodeURIComponent(takeId)}`,
  );
}

export async function fetchProjectPeaksApi(
  projectId: string,
  takeId: string,
  targetBins = 900,
): Promise<Float32Array | null> {
  try {
    const raw = await apiJson<Record<string, unknown>>(
      `/api/projects/${encodeURIComponent(projectId)}/peaks/${encodeURIComponent(takeId)}?target_bins=${targetBins}`,
    );
    const maxs = Array.isArray(raw.maxs) ? (raw.maxs as number[]) : null;
    const mins = Array.isArray(raw.mins) ? (raw.mins as number[]) : null;
    const directPeaks = Array.isArray(raw.peaks) ? (raw.peaks as number[]) : null;

    if (maxs && maxs.length > 0) {
      const out = new Float32Array(maxs.length);
      for (let i = 0; i < maxs.length; i++) {
        const hi = Math.abs(maxs[i] ?? 0);
        const lo = mins ? Math.abs(mins[i] ?? 0) : 0;
        out[i] = Math.min(1, Math.max(hi, lo));
      }
      return out;
    }
    if (directPeaks && directPeaks.length > 0) {
      return Float32Array.from(directPeaks);
    }
    return null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Stage 1 AMT Providers, Weights & Transcribe-and-Engrave
// ---------------------------------------------------------------------------

export interface MlProviderSummary {
  id: string;
  displayName: string;
  version: string;
  available: boolean;
  weightsCached: boolean;
  statusReason: string | null;
  isRemote: boolean;
  commercialClean: boolean;
}

export interface MlWeightArtifact {
  artifactId: string;
  providerId: string;
  filename: string;
  cached: boolean;
  sizeBytes: number | null;
  downloadUrl: string | null;
  description: string | null;
}

export async function listMlProvidersApi(): Promise<{
  providers: MlProviderSummary[];
  onnxExecutionProviders: string[];
}> {
  const raw = await apiJson<Record<string, unknown>>('/api/ml/providers');
  const list = Array.isArray(raw.providers) ? (raw.providers as Record<string, unknown>[]) : [];
  return {
    providers: list.map((p) => ({
      id: String(p.id ?? ''),
      displayName: String(p.display_name ?? p.displayName ?? p.id ?? ''),
      version: String(p.version ?? ''),
      available: Boolean(p.available),
      weightsCached: Boolean(p.weights_cached ?? p.weightsCached),
      statusReason: typeof (p.status_reason ?? p.statusReason) === 'string'
        ? String(p.status_reason ?? p.statusReason)
        : null,
      isRemote: Boolean(p.is_remote ?? p.isRemote),
      commercialClean: Boolean(p.commercial_clean ?? p.commercialClean),
    })),
    onnxExecutionProviders: Array.isArray(raw.onnxExecutionProviders)
      ? (raw.onnxExecutionProviders as string[])
      : [],
  };
}

export async function listMlWeightsApi(): Promise<{
  cacheDir: string;
  artifacts: MlWeightArtifact[];
}> {
  const raw = await apiJson<Record<string, unknown>>('/api/ml/weights');
  const list = Array.isArray(raw.artifacts) ? (raw.artifacts as Record<string, unknown>[]) : [];
  return {
    cacheDir: String(raw.cacheDir ?? ''),
    artifacts: list.map((a) => ({
      artifactId: String(a.artifact_id ?? a.artifactId ?? a.id ?? ''),
      providerId: String(a.provider_id ?? a.providerId ?? ''),
      filename: String(a.filename ?? ''),
      cached: Boolean(a.cached ?? a.exists ?? a.installed),
      sizeBytes: typeof (a.size_bytes ?? a.sizeBytes) === 'number'
        ? Number(a.size_bytes ?? a.sizeBytes)
        : null,
      downloadUrl: typeof (a.download_url ?? a.downloadUrl) === 'string' && String(a.download_url ?? a.downloadUrl).trim().length > 0
        ? String(a.download_url ?? a.downloadUrl)
        : null,
      description: typeof a.description === 'string' ? a.description : null,
    })),
  };
}

export async function downloadMlWeightApi(artifactId: string): Promise<Record<string, unknown>> {
  return apiJson(`/api/ml/weights/${encodeURIComponent(artifactId)}/download`, {
    method: 'POST',
  });
}

// ---------------------------------------------------------------------------
// Safe Allowlisted System Dependency & Local AI Model Auto-Installer
// ---------------------------------------------------------------------------

export type ArrangementMode = 'solo_piano' | 'band_piano_reduction';

export interface DependencyStatus {
  id: string;
  name: string;
  category: 'transcription' | 'audio' | 'llm' | 'stems' | string;
  recommended: boolean;
  installed: boolean;
  canAutoInstall: boolean;
  approxSizeMb: number;
  license: string;
  description: string;
  statusText: string;
  manualHint?: string | null;
}

export interface SystemDependenciesResponse {
  allRecommendedReady: boolean;
  dependencies: DependencyStatus[];
}

export interface DependencyInstallJob {
  jobId: string;
  dependencyId: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  progressPct: number;
  stage: string;
  logs: string[];
  error?: string | null;
}

export async function getSystemDependenciesApi(): Promise<SystemDependenciesResponse> {
  const raw = await apiJson<Record<string, unknown>>('/api/system/dependencies');
  const rawDeps = Array.isArray(raw.dependencies)
    ? (raw.dependencies as Record<string, unknown>[])
    : [];
  const dependencies: DependencyStatus[] = rawDeps.map((d) => ({
    id: String(d.id ?? ''),
    name: String(d.name ?? d.id ?? ''),
    category:
      typeof d.category === 'string' && d.category.trim() ? d.category.trim() : 'transcription',
    recommended: Boolean(d.recommended),
    installed: Boolean(d.installed),
    canAutoInstall: Boolean(d.canAutoInstall ?? d.can_auto_install),
    approxSizeMb: Number(d.approxSizeMb ?? d.approx_size_mb ?? 0),
    license: String(d.license ?? ''),
    description: String(d.description ?? ''),
    statusText: String(d.statusText ?? d.status_text ?? ''),
    manualHint:
      typeof (d.manualHint ?? d.manual_hint) === 'string'
        ? String(d.manualHint ?? d.manual_hint)
        : null,
  }));
  return {
    allRecommendedReady: Boolean(raw.allRecommendedReady ?? raw.all_recommended_ready ?? true),
    dependencies,
  };
}

export type InstallableDependencyId =
  | 'transkun_v2'
  | 'basic_pitch_onnx'
  | 'ollama_model'
  | 'demucs_stems';

export async function startDependencyInstallApi(payload: {
  dependencyId: InstallableDependencyId;
  modelName?: string;
  approve: true;
}): Promise<DependencyInstallJob> {
  return apiJson<DependencyInstallJob>('/api/system/dependencies/install', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function getDependencyInstallJobApi(jobId: string): Promise<DependencyInstallJob> {
  return apiJson<DependencyInstallJob>(
    `/api/system/dependencies/jobs/${encodeURIComponent(jobId)}`,
  );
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
    takeId?: string | null;
    audioPath?: string | null;
    providerId?: string | null;
    allowFallback?: boolean;
    arrangementMode?: ArrangementMode;
  } = {},
): Promise<TranscribeAndEngraveResponse> {
  const arrangementMode: ArrangementMode = options.arrangementMode ?? 'solo_piano';
  const endpoint = `/api/projects/${encodeURIComponent(projectId)}/transcribe-and-engrave`;

  if (options.file) {
    const form = new FormData();
    form.append('file', options.file);
    if (options.takeId) {
      form.append('take_id', options.takeId);
    }
    if (options.audioPath) {
      form.append('audio_path', options.audioPath);
    }
    if (options.providerId && options.providerId !== 'auto') {
      form.append('provider_id', options.providerId);
    }
    form.append('allow_fallback', String(options.allowFallback ?? true));
    form.append('arrangement_mode', arrangementMode);

    return apiJson<TranscribeAndEngraveResponse>(endpoint, {
      method: 'POST',
      body: form,
    });
  }

  const body: Record<string, unknown> = {
    allowFallback: options.allowFallback ?? true,
    arrangementMode,
  };
  if (options.takeId) {
    body.takeId = options.takeId;
  }
  if (options.audioPath) {
    body.audioPath = options.audioPath;
  }
  if (options.providerId && options.providerId !== 'auto') {
    body.providerId = options.providerId;
  }

  return apiJson<TranscribeAndEngraveResponse>(endpoint, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export const transcribeAndEngraveProjectApi = transcribeAndEngraveApi;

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

// ---------------------------------------------------------------------------
// Stage 3 Optional Copilot
// ---------------------------------------------------------------------------

export interface CopilotRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  startMeasure?: number | null;
  endMeasure?: number | null;
}

const DEFAULT_COPILOT_TIMEOUT_MS = 360_000;

async function copilotJsonWithTimeout<T>(
  path: string,
  init: RequestInit,
  options?: CopilotRequestOptions,
): Promise<T> {
  const timeoutMs = Math.max(5_000, options?.timeoutMs ?? DEFAULT_COPILOT_TIMEOUT_MS);
  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => {
    controller.abort(options?.signal?.reason);
  };
  if (options?.signal) {
    if (options.signal.aborted) {
      const err = new Error('Copilot request cancelled');
      err.name = 'AbortError';
      throw err;
    }
    options.signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    return await apiJson<T>(path, {
      ...init,
      signal: controller.signal,
    });
  } catch (err) {
    if (timedOut) {
      throw new Error(
        `Copilot request timed out after ${Math.round(timeoutMs / 1000)}s — check your Ollama/Gemini endpoint or use Run Instant Offline.`,
      );
    }
    if (options?.signal?.aborted) {
      const cancelErr = new Error('Copilot request cancelled');
      cancelErr.name = 'AbortError';
      throw cancelErr;
    }
    throw err;
  } finally {
    clearTimeout(timer);
    options?.signal?.removeEventListener('abort', onExternalAbort);
  }
}

export async function getCopilotConfigApi(): Promise<{
  settings: CopilotSettings;
  hasApiKey: boolean;
}> {
  return apiJson<{ settings: CopilotSettings; hasApiKey: boolean }>('/api/copilot/config');
}

export async function updateCopilotConfigApi(
  settings: CopilotSettings,
  apiKey?: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  return apiJson<Record<string, unknown>>('/api/copilot/config', {
    method: 'PUT',
    body: JSON.stringify({ settings, ...(apiKey ? { apiKey } : {}) }),
    signal,
  });
}

export async function testCopilotConnectionApi(): Promise<{
  ok: boolean;
  detail?: string;
  message?: string;
  models?: string[];
}> {
  return apiJson('/api/copilot/test-connection', { method: 'POST' });
}

export interface CopilotModelsResponse {
  ok: boolean;
  models: string[];
  detail?: string;
}

export async function fetchCopilotModelsApi(): Promise<CopilotModelsResponse> {
  const raw = await apiJson<Record<string, unknown>>('/api/copilot/models');
  const models = Array.isArray(raw.models)
    ? raw.models.filter((m): m is string => typeof m === 'string' && m.trim().length > 0)
    : [];
  return {
    ok: Boolean(raw.ok),
    models,
    detail:
      typeof raw.detail === 'string'
        ? raw.detail
        : typeof raw.message === 'string'
          ? raw.message
          : undefined,
  };
}

export async function copilotPolishApi(
  projectId: string,
  includeAudioExcerpt = false,
  preservePlayedPitches = true,
  options?: CopilotRequestOptions,
): Promise<{ suggestions: CopilotSuggestion[]; rejectedReasons?: string[] }> {
  const payload: Record<string, unknown> = {
    includeAudioExcerpt,
    preservePlayedPitches,
  };
  if (typeof options?.startMeasure === 'number' && Number.isFinite(options.startMeasure)) {
    payload.startMeasure = Math.max(1, Math.round(options.startMeasure));
  }
  if (typeof options?.endMeasure === 'number' && Number.isFinite(options.endMeasure)) {
    payload.endMeasure = Math.max(1, Math.round(options.endMeasure));
  }
  return copilotJsonWithTimeout(
    `/api/projects/${encodeURIComponent(projectId)}/copilot/polish`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    options,
  );
}

export async function copilotAskApi(
  projectId: string,
  prompt: string,
  includeAudioExcerpt = false,
  preservePlayedPitches = true,
  options?: CopilotRequestOptions,
): Promise<{ suggestions: CopilotSuggestion[]; rejectedReasons?: string[] }> {
  const payload: Record<string, unknown> = {
    prompt,
    includeAudioExcerpt,
    preservePlayedPitches,
  };
  if (typeof options?.startMeasure === 'number' && Number.isFinite(options.startMeasure)) {
    payload.startMeasure = Math.max(1, Math.round(options.startMeasure));
  }
  if (typeof options?.endMeasure === 'number' && Number.isFinite(options.endMeasure)) {
    payload.endMeasure = Math.max(1, Math.round(options.endMeasure));
  }
  return copilotJsonWithTimeout(
    `/api/projects/${encodeURIComponent(projectId)}/copilot/ask`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    options,
  );
}
