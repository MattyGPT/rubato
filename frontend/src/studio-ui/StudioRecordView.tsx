import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertCircle,
  Check,
  CheckCircle2,
  Cpu,
  Download,
  Ear,
  Mic,
  Pencil,
  Play,
  Radio,
  Sparkles,
  Square,
  Timer,
  Trash2,
  Upload,
  Volume2,
  VolumeX,
  Waves,
  X,
} from 'lucide-react';
import {
  activateProjectTakeApi,
  buildAuthenticatedUrl,
  buildProjectAudioUrl,
  buildWebSocketUrl,
  calibrateLiveMicApi,
  deleteProjectTakeApi,
  downloadMlWeightApi,
  getRecorderStatusApi,
  importAudioFileApi,
  listAudioDevicesApi,
  listMlProvidersApi,
  listMlWeightsApi,
  startAudioMonitorApi,
  startRecordingApi,
  stopAudioMonitorApi,
  stopRecordingApi,
  transcribeAndEngraveApi,
  updateProjectTakeApi,
  type MlProviderSummary,
  type MlWeightArtifact,
  type NormalizedAudioDevice,
} from '@/data/apiClient';
import { getActiveAudioTake } from '@/store/linkageIndex';
import { useStudioStore } from '@/store/useStudioStore';

interface LiveTelemetryFrame {
  rmsDbfs: number;
  peakDbfs: number;
  clipping: boolean;
  detectedA4Hz: number;
  centsOffset: number;
  pitchActivity: number[]; // 88 keys (0..1)
  onsetStrength: number;
}

let monitorOpQueue: Promise<unknown> = Promise.resolve();

function enqueueMonitorOp<T>(fn: () => Promise<T>): Promise<T> {
  const next = monitorOpQueue.then(fn, fn);
  monitorOpQueue = next.catch(() => {});
  return next;
}

const VIRTUAL_TEST_DEVICE: NormalizedAudioDevice = {
  deviceId: -99,
  name: 'Virtual Test Piano (Simulated C Major)',
  hostApi: 'virtual',
  maxInputChannels: 1,
  defaultSampleRate: 48000,
  isDefaultInput: false,
  isVirtual: true,
};

const FALLBACK_DEVICES: NormalizedAudioDevice[] = [
  {
    deviceId: -1,
    name: 'PipeWire Stereo Condenser (Offline Preview)',
    hostApi: 'pipewire',
    maxInputChannels: 2,
    defaultSampleRate: 48000,
    isDefaultInput: true,
    isVirtual: true,
  },
];

const KEY_88_IS_BLACK = Array.from({ length: 88 }, (_, i) => {
  const pc = (21 + i) % 12;
  return [1, 3, 6, 8, 10].includes(pc);
});

function parseTelemetryMessage(raw: Record<string, unknown>, prev: LiveTelemetryFrame): {
  next: LiveTelemetryFrame;
  waveLevel: number | null;
  elapsedSec: number | null;
  isRecording: boolean | null;
  isMonitoring: boolean | null;
} {
  const frame =
    raw.frame && typeof raw.frame === 'object'
      ? (raw.frame as Record<string, unknown>)
      : raw;

  const rmsRaw = raw.rmsDbfs ?? frame.rms_dbfs ?? frame.rmsDbfs;
  const peakRaw = raw.peakDbfs ?? frame.peak_dbfs ?? frame.peakDbfs;
  const clipRaw = raw.clipping ?? frame.clipping;
  const a4Raw = raw.detectedA4Hz ?? frame.detected_a4_hz ?? frame.detectedA4Hz;
  const centsRaw = raw.centsOffset ?? frame.cents_offset ?? frame.centsOffset;
  const pitchRaw =
    raw.pitchActivity ??
    frame.pitch_activity_88 ??
    frame.pitchActivity ??
    frame.pitch_activity;
  const onsetRaw =
    raw.onsetStrength ?? frame.spectral_flux ?? frame.onset_strength ?? frame.onsetStrength;

  const rmsDbfs = typeof rmsRaw === 'number' && Number.isFinite(rmsRaw) ? rmsRaw : prev.rmsDbfs;
  const peakDbfs =
    typeof peakRaw === 'number' && Number.isFinite(peakRaw) ? peakRaw : prev.peakDbfs;

  let pitchActivity = prev.pitchActivity;
  if (Array.isArray(pitchRaw) && pitchRaw.length === 88) {
    pitchActivity = pitchRaw.map((v) => (typeof v === 'number' ? Math.max(0, Math.min(1, v)) : 0));
  }

  const waveRaw = raw.waveformSample ?? frame.waveform_sample;
  const normalizedRms = Math.max(0.05, Math.min(1, (rmsDbfs + 64) / 52));
  const waveLevel =
    typeof waveRaw === 'number' && Number.isFinite(waveRaw) && Math.abs(waveRaw) > 0.02
      ? Math.max(normalizedRms, Math.min(1, Math.abs(waveRaw) * 2.2))
      : typeof rmsRaw === 'number'
        ? normalizedRms
        : null;

  const elapsedRaw = raw.elapsedSec ?? frame.elapsed_sec ?? frame.timestamp_sec;
  const isRecRaw = raw.isRecording ?? raw.is_recording;
  const isMonRaw = raw.isMonitoring ?? raw.is_monitoring;

  return {
    next: {
      rmsDbfs,
      peakDbfs,
      clipping: typeof clipRaw === 'boolean' ? clipRaw : prev.clipping,
      detectedA4Hz:
        typeof a4Raw === 'number' && a4Raw > 400 && a4Raw < 480 ? a4Raw : prev.detectedA4Hz,
      centsOffset:
        typeof centsRaw === 'number' && Number.isFinite(centsRaw) ? centsRaw : prev.centsOffset,
      pitchActivity,
      onsetStrength:
        typeof onsetRaw === 'number' && Number.isFinite(onsetRaw) ? onsetRaw : prev.onsetStrength,
    },
    waveLevel,
    elapsedSec: typeof elapsedRaw === 'number' && Number.isFinite(elapsedRaw) ? elapsedRaw : null,
    isRecording: typeof isRecRaw === 'boolean' ? isRecRaw : null,
    isMonitoring: typeof isMonRaw === 'boolean' ? isMonRaw : null,
  };
}

export const StudioRecordView: React.FC = () => {
  const activeProject = useStudioStore((s) => s.activeProject);
  const backendConnected = useStudioStore((s) => s.backendConnected);
  const arrangementMode = useStudioStore((s) => s.arrangementMode);
  const setArrangementMode = useStudioStore((s) => s.setArrangementMode);
  const setMode = useStudioStore((s) => s.setMode);
  const pushToast = useStudioStore((s) => s.pushToast);
  const replaceActiveProject = useStudioStore((s) => s.replaceActiveProject);

  const take = getActiveAudioTake(activeProject.audioMeta);

  const [devices, setDevices] = useState<NormalizedAudioDevice[]>(FALLBACK_DEVICES);
  const [selectedDeviceId, setSelectedDeviceId] = useState<number>(-1);
  const [deviceWarning, setDeviceWarning] = useState<string | null>(null);

  const [monitorEnabled, setMonitorEnabled] = useState<boolean>(true);
  const [isMonitoringLive, setIsMonitoringLive] = useState<boolean>(false);
  const [wsConnected, setWsConnected] = useState<boolean>(false);
  const [telemetryCount, setTelemetryCount] = useState<number>(0);

  const [recordingMode, setRecordingMode] = useState<'rubato' | 'metronome'>('rubato');
  const [countdownPreset, setCountdownPreset] = useState<'off' | '3s' | '5s' | '10s'>('off');
  const [countdownSecLeft, setCountdownSecLeft] = useState<number | null>(null);
  const [countInBars, setCountInBars] = useState<0 | 1 | 2>(0);
  const [audibleClick, setAudibleClick] = useState(false);
  const [autoTranscribeOnStop, setAutoTranscribeOnStop] = useState(true);
  const [countInBeat, setCountInBeat] = useState<number | null>(null);
  const [isRecording, setIsRecording] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const [isCalibrating, setIsCalibrating] = useState(false);
  const [calibrationNote, setCalibrationNote] = useState<string | null>(null);
  const [noiseFloorDbfs, setNoiseFloorDbfs] = useState(
    take?.acousticProfile.noiseFloorDbfs ?? -64.0,
  );
  const [rt60Sec, setRt60Sec] = useState(take?.acousticProfile.estimatedRt60Sec ?? 0.68);

  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const [importedFileName, setImportedFileName] = useState<string | null>(null);
  const [stagedFile, setStagedFile] = useState<File | null>(null);
  const [lastCapturedTakeId, setLastCapturedTakeId] = useState<string | null>(null);
  const [lastCapturedAudioUrl, setLastCapturedAudioUrl] = useState<string | null>(null);
  const [lastCapturedSummary, setLastCapturedSummary] = useState<string | null>(null);
  const [isTranscribing, setIsTranscribing] = useState(false);

  // Stage 1 AMT Provider & Weights state
  const [mlProviders, setMlProviders] = useState<MlProviderSummary[]>([]);
  const [mlWeights, setMlWeights] = useState<MlWeightArtifact[]>([]);
  const [selectedProviderId, setSelectedProviderId] = useState<string>('auto');
  const [downloadingArtifactId, setDownloadingArtifactId] = useState<string | null>(null);
  const [playingTakeId, setPlayingTakeId] = useState<string | null>(null);
  const [renamingTakeId, setRenamingTakeId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState<string>('');
  const [busyTakeId, setBusyTakeId] = useState<string | null>(null);
  const takeAudioRef = useRef<HTMLAudioElement | null>(null);

  useEffect(() => {
    return () => {
      if (takeAudioRef.current) {
        takeAudioRef.current.pause();
        takeAudioRef.current = null;
      }
    };
  }, []);

  const [telemetry, setTelemetry] = useState<LiveTelemetryFrame>(() => ({
    rmsDbfs: -48.0,
    peakDbfs: -36.0,
    clipping: false,
    detectedA4Hz: take?.tuningAnalysis.detectedA4Hz ?? 440.0,
    centsOffset: take?.tuningAnalysis.centsOffsetFrom440 ?? 0.0,
    pitchActivity: Array.from({ length: 88 }, () => 0),
    onsetStrength: 0,
  }));

  const [waveHistory, setWaveHistory] = useState<number[]>(() =>
    Array.from({ length: 72 }, () => 0.06),
  );

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const countdownTimerRef = useRef<number | null>(null);
  const userSelectedDeviceRef = useRef<boolean>(false);
  const isRecordingRef = useRef<boolean>(false);
  isRecordingRef.current = isRecording;

  const cancelCountdown = useCallback(() => {
    if (countdownTimerRef.current !== null) {
      window.clearInterval(countdownTimerRef.current);
      countdownTimerRef.current = null;
    }
    setCountdownSecLeft(null);
    setCountInBeat(null);
  }, []);

  useEffect(() => {
    return () => {
      if (countdownTimerRef.current !== null) {
        window.clearInterval(countdownTimerRef.current);
        countdownTimerRef.current = null;
      }
    };
  }, []);

  const cycleCountdownPreset = useCallback(() => {
    const order: Array<'off' | '3s' | '5s' | '10s'> = ['off', '3s', '5s', '10s'];
    setCountdownPreset((prev) => {
      const next = order[(order.indexOf(prev) + 1) % order.length];
      if (next !== 'off') setCountInBars(0);
      return next;
    });
  }, []);

  const activeDevice = useMemo(
    () => devices.find((d) => d.deviceId === selectedDeviceId) ?? devices[0],
    [devices, selectedDeviceId],
  );
  const shouldSimulate = Boolean(activeDevice?.isVirtual || selectedDeviceId < 0);
  const [devicesLoaded, setDevicesLoaded] = useState<boolean>(false);
  const [recorderStatusChecked, setRecorderStatusChecked] = useState<boolean>(false);

  // 1. Check active backend recorder status & enumerate devices atomically (survives reload/HMR with zero race)
  useEffect(() => {
    if (!backendConnected) return;
    let cancelled = false;

    Promise.all([
      getRecorderStatusApi().catch(() => null),
      listAudioDevicesApi().catch((err) => {
        if (!cancelled) {
          setDeviceWarning(err instanceof Error ? err.message : String(err));
        }
        return null;
      }),
    ]).then(([st, res]) => {
      if (cancelled) return;
      if (st?.isRecording) {
        isRecordingRef.current = true;
        setIsRecording(true);
        setElapsedSec(st.elapsedSec);
        pushToast(
          'info',
          'Reconnected to active recording',
          'Click Stop when finished to save FLAC & transcribe.',
        );
      }
      if (res && res.devices.length > 0) {
        const withSim = res.devices.some((d) => d.isVirtual)
          ? res.devices
          : [...res.devices, VIRTUAL_TEST_DEVICE];
        setDevices(withSim);
        if (!userSelectedDeviceRef.current) {
          setSelectedDeviceId(res.defaultInputDeviceId ?? res.devices[0].deviceId);
        }
        setDeviceWarning(res.warning);
      }
      setRecorderStatusChecked(true);
      setDevicesLoaded(true);
    });

    Promise.all([listMlProvidersApi(), listMlWeightsApi()])
      .then(([provRes, weightRes]) => {
        if (cancelled) return;
        setMlProviders(provRes.providers);
        setMlWeights(weightRes.artifacts);
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [backendConnected, pushToast]);

  // 2. Live Mic Input Monitor (starts automatically when entering Studio after checking recorder status)
  useEffect(() => {
    if (
      !backendConnected ||
      !monitorEnabled ||
      !devicesLoaded ||
      !recorderStatusChecked ||
      isRecording ||
      isRecordingRef.current ||
      isTranscribing
    ) {
      return;
    }

    let cancelled = false;
    setErrorBanner(null);

    void enqueueMonitorOp(() =>
      startAudioMonitorApi({
        deviceId: shouldSimulate ? null : selectedDeviceId,
        simulated: shouldSimulate,
      }),
    )
      .then(() => {
        if (!cancelled) setIsMonitoringLive(true);
      })
      .catch((err) => {
        if (!cancelled) {
          setIsMonitoringLive(false);
          setErrorBanner(
            `Mic monitor failed on "${activeDevice?.name ?? 'device'}": ${
              err instanceof Error ? err.message : String(err)
            }. Try selecting another PipeWire/ALSA input.`,
          );
        }
      });

    return () => {
      cancelled = true;
      setIsMonitoringLive(false);
      if (!isRecordingRef.current) {
        void enqueueMonitorOp(() => stopAudioMonitorApi().catch(() => ({})));
      }
    };
  }, [
    backendConnected,
    monitorEnabled,
    devicesLoaded,
    recorderStatusChecked,
    selectedDeviceId,
    shouldSimulate,
    isRecording,
    isTranscribing,
    activeDevice?.name,
  ]);

  // 3. Persistent ~30 fps WebSocket telemetry stream whenever live monitor OR recording is active
  const wantsTelemetryWs = backendConnected && (isMonitoringLive || isRecording);
  useEffect(() => {
    if (!wantsTelemetryWs) {
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
      setWsConnected(false);
      return;
    }

    if (typeof WebSocket === 'undefined') return;
    let closedByCleanup = false;
    let reconnectTimer: number | null = null;
    let currentWs: WebSocket | null = null;

    const connect = () => {
      if (closedByCleanup) return;
      const ws = new WebSocket(buildWebSocketUrl('/api/audio/ws/telemetry'));
      currentWs = ws;
      wsRef.current = ws;

      ws.onopen = () => {
        if (!closedByCleanup) setWsConnected(true);
      };
      ws.onclose = () => {
        if (closedByCleanup) return;
        setWsConnected(false);
        reconnectTimer = window.setTimeout(connect, 350);
      };
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data) as Record<string, unknown>;
          if (msg.type === 'heartbeat') {
            if (typeof msg.is_recording === 'boolean') setIsRecording(msg.is_recording);
            return;
          }
          setTelemetryCount((c) => c + 1);
          setTelemetry((prev) => {
            const parsed = parseTelemetryMessage(msg, prev);
            if (parsed.waveLevel !== null) {
              setWaveHistory((hist) => [...hist.slice(1), parsed.waveLevel!]);
            }
            if (parsed.elapsedSec !== null && isRecordingRef.current) {
              setElapsedSec(parsed.elapsedSec);
            }
            return parsed.next;
          });
        } catch {
          // Ignore malformed frame
        }
      };
    };

    // Defer initial WebSocket open by 0ms so React 19 <StrictMode> mount -> unmount -> remount
    // cancels the first timer cleanly instead of opening & immediately aborting a WebSocket upgrade
    // through Vite's WS proxy.
    reconnectTimer = window.setTimeout(connect, 0);

    return () => {
      closedByCleanup = true;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
      }
      currentWs?.close();
      wsRef.current = null;
    };
  }, [wantsTelemetryWs]);

  // Local elapsed clock while recording (and offline animated preview when backend is disconnected)
  useEffect(() => {
    if (!isRecording) return;
    const startedAt = performance.now();
    const timer = window.setInterval(() => {
      const elapsed = (performance.now() - startedAt) / 1000;
      setElapsedSec(elapsed);
      if (!backendConnected) {
        const phase = elapsed * 2.4;
        const activeKeys = [
          27 + (Math.floor(phase) % 5),
          39 + (Math.floor(phase * 1.3) % 7),
          46 + (Math.floor(phase * 0.8) % 5),
        ];
        const pitchActivity = Array.from({ length: 88 }, (_, i) =>
          activeKeys.includes(i) ? 0.55 + 0.4 * Math.abs(Math.sin(phase + i)) : 0,
        );
        const level = 0.28 + 0.48 * Math.abs(Math.sin(phase * 1.7));
        const rms = -42 + level * 26;
        setTelemetry((prev) => ({
          ...prev,
          rmsDbfs: rms,
          peakDbfs: Math.min(-3, rms + 7.5),
          clipping: false,
          pitchActivity,
          onsetStrength: level,
        }));
        setWaveHistory((prev) => [...prev.slice(1), level]);
      }
    }, 50);
    return () => window.clearInterval(timer);
  }, [isRecording, backendConnected]);

  const playClickTone = useCallback((accent: boolean) => {
    try {
      const ctx = new AudioContext();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = accent ? 1180 : 880;
      gain.gain.setValueAtTime(0.14, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.05);
      osc.connect(gain).connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.06);
      setTimeout(() => void ctx.close(), 120);
    } catch {
      // Headless browser without audio device
    }
  }, []);

  const runTranscriptionPipeline = useCallback(
    async (opts: { file?: File | null; takeId?: string | null }) => {
      setIsTranscribing(true);
      setErrorBanner(null);
      try {
        if (backendConnected) {
          const res = await transcribeAndEngraveApi(activeProject.manifest.projectId, {
            file: opts.file ?? null,
            takeId: opts.takeId ?? null,
            providerId: selectedProviderId === 'auto' ? null : selectedProviderId,
            allowFallback: true,
            arrangementMode,
          });
          replaceActiveProject(res.project);
          setIsTranscribing(false);
          setMode('score');
          pushToast(
            'success',
            `Transcribed & engraved (${res.metrics.noteCount} notes · ${res.metrics.measureCount} bars)`,
            `${arrangementMode === 'band_piano_reduction' ? 'Band / OST → Piano · ' : ''}Engine: ${res.metrics.actualProviderId} · A4 ${res.metrics.detectedA4Hz.toFixed(1)} Hz`,
          );
          return;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setIsTranscribing(false);
        setErrorBanner(`Transcription failed: ${msg}`);
        pushToast('error', 'Transcription failed', msg);
        return;
      }

      await new Promise((r) => setTimeout(r, 350));
      setIsTranscribing(false);
      setMode('score');
      pushToast(
        'success',
        'Transcribed & engraved grand staff ready',
        `${activeProject.score.measures.length} measures linked to Layer 1 performance`,
      );
    },
    [
      backendConnected,
      activeProject.manifest.projectId,
      activeProject.score.measures.length,
      selectedProviderId,
      arrangementMode,
      replaceActiveProject,
      setMode,
      pushToast,
    ],
  );

  const beginCaptureNow = useCallback(async () => {
    setErrorBanner(null);
    setElapsedSec(0);
    if (backendConnected) {
      isRecordingRef.current = true;
      try {
        await enqueueMonitorOp(() =>
          startRecordingApi({
            projectId: activeProject.manifest.projectId,
            deviceId: shouldSimulate ? null : selectedDeviceId,
            simulated: shouldSimulate,
          }),
        );
        setIsRecording(true);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        isRecordingRef.current = false;
        setIsRecording(false);
        setErrorBanner(
          `Could not start recording on "${activeDevice?.name ?? 'selected device'}": ${msg}`,
        );
        pushToast('error', 'Recording failed to start', msg);
        return;
      }
    } else {
      setIsRecording(true);
    }
  }, [
    backendConnected,
    activeProject.manifest.projectId,
    selectedDeviceId,
    shouldSimulate,
    activeDevice?.name,
    pushToast,
  ]);

  const handleToggleRecord = useCallback(async () => {
    // Clicking Record during an active countdown cancels it cleanly (never starts a duplicate timer)
    if (countdownSecLeft !== null || countInBeat !== null) {
      cancelCountdown();
      return;
    }

    if (isRecording) {
      setErrorBanner(null);
      if (backendConnected) {
        try {
          if (autoTranscribeOnStop) setIsTranscribing(true);
          const stopped = await enqueueMonitorOp(() => stopRecordingApi());
          isRecordingRef.current = false;
          setIsRecording(false);
          const capturedTakeId = stopped.takeId ?? stopped.audioTake?.takeId ?? null;
          const durMs = stopped.audioTake?.durationMs ?? elapsedSec * 1000;
          const a4 = stopped.audioTake?.tuningAnalysis?.detectedA4Hz;
          setLastCapturedTakeId(capturedTakeId);
          setLastCapturedAudioUrl(
            stopped.audioUrl ? buildAuthenticatedUrl(stopped.audioUrl) : null,
          );
          setLastCapturedSummary(
            `Take ${capturedTakeId ?? 'captured'} · ${(durMs / 1000).toFixed(1)}s${
              typeof a4 === 'number' ? ` · A4 ${a4.toFixed(1)} Hz` : ''
            }`,
          );
          pushToast(
            'success',
            `Captured lossless FLAC (${(durMs / 1000).toFixed(1)}s)`,
            autoTranscribeOnStop
              ? 'Running polyphonic transcription & grand-staff engraving…'
              : 'Saved to Layer 0 · Click Transcribe & Engrave when ready',
          );

          if (autoTranscribeOnStop && capturedTakeId) {
            await runTranscriptionPipeline({ takeId: capturedTakeId });
          } else {
            setIsTranscribing(false);
          }
          return;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          isRecordingRef.current = false;
          setIsRecording(false);
          setIsTranscribing(false);
          setErrorBanner(`Failed to finalize recording: ${msg}`);
          pushToast('error', 'Stop recording failed', msg);
          return;
        }
      }
      isRecordingRef.current = false;
      setIsRecording(false);
      pushToast(
        'success',
        `Captured preview take (${elapsedSec.toFixed(1)}s)`,
        'Connect local backend for lossless 48 kHz FLAC capture & Transkun V2 AMT',
      );
      return;
    }

    if (countdownPreset !== 'off') {
      const totalSec = countdownPreset === '3s' ? 3 : countdownPreset === '5s' ? 5 : 10;
      let remaining = totalSec;
      setCountdownSecLeft(remaining);
      if (audibleClick) playClickTone(true);
      countdownTimerRef.current = window.setInterval(() => {
        remaining -= 1;
        if (remaining <= 0) {
          if (countdownTimerRef.current !== null) {
            window.clearInterval(countdownTimerRef.current);
            countdownTimerRef.current = null;
          }
          setCountdownSecLeft(null);
          if (audibleClick) playClickTone(true);
          void beginCaptureNow();
        } else {
          setCountdownSecLeft(remaining);
          if (audibleClick) playClickTone(false);
        }
      }, 1000);
    } else if (countInBars > 0) {
      const totalBeats = countInBars * 4;
      let beat = 1;
      setCountInBeat(1);
      if (audibleClick) playClickTone(true);
      countdownTimerRef.current = window.setInterval(() => {
        beat += 1;
        if (beat > totalBeats) {
          if (countdownTimerRef.current !== null) {
            window.clearInterval(countdownTimerRef.current);
            countdownTimerRef.current = null;
          }
          setCountInBeat(null);
          void beginCaptureNow();
        } else {
          setCountInBeat(beat);
          if (audibleClick) playClickTone((beat - 1) % 4 === 0);
        }
      }, 420);
    } else {
      await beginCaptureNow();
    }
  }, [
    countdownSecLeft,
    countInBeat,
    cancelCountdown,
    isRecording,
    backendConnected,
    elapsedSec,
    autoTranscribeOnStop,
    countdownPreset,
    countInBars,
    audibleClick,
    playClickTone,
    beginCaptureNow,
    runTranscriptionPipeline,
    pushToast,
  ]);

  const handleRunCalibration = useCallback(async () => {
    setIsCalibrating(true);
    setCalibrationNote(null);
    setErrorBanner(null);

    if (backendConnected) {
      try {
        const res = await calibrateLiveMicApi({
          deviceId: shouldSimulate ? null : selectedDeviceId,
          durationSec: 1.5,
          simulated: shouldSimulate,
        });
        setNoiseFloorDbfs(res.noiseFloorDbfs);
        if (res.estimatedRt60Sec !== null) setRt60Sec(res.estimatedRt60Sec);
        if (res.detectedA4Hz !== null) {
          setTelemetry((prev) => ({
            ...prev,
            detectedA4Hz: res.detectedA4Hz!,
            centsOffset: res.centsOffsetFrom440 ?? prev.centsOffset,
          }));
        }
        setCalibrationNote(res.recommendation);
        setIsCalibrating(false);
        pushToast(
          'success',
          'Live mic calibration complete',
          `Floor ${res.noiseFloorDbfs.toFixed(1)} dBFS${
            res.detectedA4Hz ? ` · A4 ${res.detectedA4Hz.toFixed(1)} Hz` : ''
          }`,
        );
        return;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setIsCalibrating(false);
        setErrorBanner(`Live calibration failed: ${msg}`);
        pushToast('error', 'Calibration failed', msg);
        return;
      }
    }

    await new Promise((r) => setTimeout(r, 350));
    setNoiseFloorDbfs(-63.4);
    setRt60Sec(0.64);
    setCalibrationNote(
      'Offline preview: -63.4 dBFS floor, RT60 0.64 s, A4 = 439.2 Hz (-3.1¢).',
    );
    setIsCalibrating(false);
    pushToast('success', 'Room & A4 calibration complete', 'A4 = 439.2 Hz · RT60 = 0.64 s');
  }, [backendConnected, selectedDeviceId, shouldSimulate, pushToast]);

  const handleAudioImport = useCallback(
    async (file: File) => {
      setImportedFileName(file.name);
      setStagedFile(file);
      setErrorBanner(null);
      if (backendConnected) {
        try {
          const res = await importAudioFileApi(file);
          const a4 = res.audioTake?.tuningAnalysis?.detectedA4Hz;
          const cents = res.audioTake?.tuningAnalysis?.centsOffsetFrom440;
          const floor = res.audioTake?.acousticProfile?.noiseFloorDbfs;
          const rt60 = res.audioTake?.acousticProfile?.estimatedRt60Sec;
          if (typeof a4 === 'number') {
            setTelemetry((prev) => ({
              ...prev,
              detectedA4Hz: a4,
              centsOffset: typeof cents === 'number' ? cents : prev.centsOffset,
            }));
          }
          if (typeof floor === 'number') setNoiseFloorDbfs(floor);
          if (typeof rt60 === 'number') setRt60Sec(rt60);
          pushToast(
            'success',
            `Imported ${file.name}`,
            `48 kHz FLAC · Detected A4 = ${typeof a4 === 'number' ? a4.toFixed(1) : '440.0'} Hz`,
          );
          return;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          setErrorBanner(`Audio import failed: ${msg}`);
          pushToast('error', 'Audio import failed', msg);
          return;
        }
      }
      pushToast(
        'success',
        `Staged "${file.name}" for local transcription`,
        'Supported formats: WAV / FLAC / MP3 / M4A / OGG',
      );
    },
    [backendConnected, pushToast],
  );

  const handleListenTake = useCallback(
    (takeId: string) => {
      if (playingTakeId === takeId && takeAudioRef.current) {
        takeAudioRef.current.pause();
        takeAudioRef.current = null;
        setPlayingTakeId(null);
        return;
      }
      if (takeAudioRef.current) {
        takeAudioRef.current.pause();
        takeAudioRef.current = null;
      }
      const url = buildProjectAudioUrl(activeProject.manifest.projectId, takeId);
      const audio = new Audio(url);
      takeAudioRef.current = audio;
      setPlayingTakeId(takeId);
      audio.onended = () => {
        if (takeAudioRef.current === audio) {
          takeAudioRef.current = null;
          setPlayingTakeId(null);
        }
      };
      audio.onerror = () => {
        if (takeAudioRef.current === audio) {
          takeAudioRef.current = null;
          setPlayingTakeId(null);
        }
        pushToast('info', 'No audio file available for preview on this take');
      };
      void audio.play().catch(() => {
        setPlayingTakeId(null);
      });
    },
    [playingTakeId, activeProject.manifest.projectId, pushToast],
  );

  const handleActivateTake = useCallback(
    async (takeId: string) => {
      if (!backendConnected) {
        const next = structuredClone(activeProject);
        next.audioMeta.activeTakeId = takeId;
        replaceActiveProject(next);
        pushToast('success', `Active take switched to ${takeId}`);
        return;
      }
      setBusyTakeId(takeId);
      try {
        const updated = await activateProjectTakeApi(activeProject.manifest.projectId, takeId);
        replaceActiveProject(updated);
        pushToast('success', `Active take switched to ${takeId}`);
      } catch (err) {
        pushToast('error', 'Failed to activate take', String(err));
      } finally {
        setBusyTakeId(null);
      }
    },
    [backendConnected, activeProject, replaceActiveProject, pushToast],
  );

  const handleCommitRenameTake = useCallback(
    async (takeId: string) => {
      const clean = renameDraft.trim();
      setRenamingTakeId(null);
      if (!clean) return;
      if (!backendConnected) {
        const next = structuredClone(activeProject);
        const t = next.audioMeta.takes.find((x) => x.takeId === takeId);
        if (t) t.label = clean;
        replaceActiveProject(next);
        pushToast('success', `Renamed take to "${clean}"`);
        return;
      }
      setBusyTakeId(takeId);
      try {
        const updated = await updateProjectTakeApi(activeProject.manifest.projectId, takeId, {
          label: clean,
        });
        replaceActiveProject(updated);
        pushToast('success', `Renamed take to "${clean}"`);
      } catch (err) {
        pushToast('error', 'Failed to rename take', String(err));
      } finally {
        setBusyTakeId(null);
      }
    },
    [renameDraft, backendConnected, activeProject, replaceActiveProject, pushToast],
  );

  const handleDeleteTake = useCallback(
    async (takeId: string) => {
      if (playingTakeId === takeId && takeAudioRef.current) {
        takeAudioRef.current.pause();
        takeAudioRef.current = null;
        setPlayingTakeId(null);
      }
      if (!backendConnected) {
        const next = structuredClone(activeProject);
        next.audioMeta.takes = next.audioMeta.takes.filter((x) => x.takeId !== takeId);
        if (next.audioMeta.activeTakeId === takeId) {
          next.audioMeta.activeTakeId = next.audioMeta.takes[0]?.takeId ?? null;
        }
        replaceActiveProject(next);
        pushToast('info', `Deleted take ${takeId}`);
        return;
      }
      setBusyTakeId(takeId);
      try {
        const updated = await deleteProjectTakeApi(activeProject.manifest.projectId, takeId);
        replaceActiveProject(updated);
        pushToast('info', `Deleted take ${takeId}`);
      } catch (err) {
        pushToast('error', 'Failed to delete take', String(err));
      } finally {
        setBusyTakeId(null);
      }
    },
    [playingTakeId, backendConnected, activeProject, replaceActiveProject, pushToast],
  );

  const handleDownloadWeight = useCallback(
    async (artifactId: string) => {
      setDownloadingArtifactId(artifactId);
      try {
        await downloadMlWeightApi(artifactId);
        const [provRes, weightRes] = await Promise.all([
          listMlProvidersApi(),
          listMlWeightsApi(),
        ]);
        setMlProviders(provRes.providers);
        setMlWeights(weightRes.artifacts);
        pushToast('success', `Downloaded model artifact ${artifactId}`);
      } catch (err) {
        pushToast(
          'error',
          `Model download failed`,
          err instanceof Error ? err.message : String(err),
        );
      } finally {
        setDownloadingArtifactId(null);
      }
    },
    [pushToast],
  );

  const activeProviderSummary = useMemo(() => {
    if (mlProviders.length === 0) return null;
    if (selectedProviderId !== 'auto') {
      return mlProviders.find((p) => p.id === selectedProviderId) ?? mlProviders[0];
    }
    return (
      mlProviders.find((p) => p.id === 'local_transkun_v2' && p.available) ??
      mlProviders.find((p) => p.id === 'local_basic_pitch' && p.available) ??
      mlProviders.find((p) => p.available) ??
      mlProviders[0]
    );
  }, [mlProviders, selectedProviderId]);

  const missingArtifacts = useMemo(
    () => mlWeights.filter((w) => !w.cached),
    [mlWeights],
  );

  const rmsPercent = Math.max(2, Math.min(100, ((telemetry.rmsDbfs + 72) / 72) * 100));
  const peakPercent = Math.max(2, Math.min(100, ((telemetry.peakDbfs + 72) / 72) * 100));

  return (
    <div
      className={`relative mx-auto max-w-6xl px-8 py-7 space-y-5 transition-all ${
        countInBeat !== null || countdownSecLeft !== null
          ? 'ring-4 ring-inset ring-[#E5A93C] bg-[#E5A93C]/[0.05]'
          : ''
      }`}
      data-testid="studio-record-view"
    >
      {/* Prominent Pianist Countdown Banner (3s / 5s / 10s -> Auto-Record) */}
      {countdownSecLeft !== null && (
        <div
          data-testid="visual-countdown-banner"
          className="flex flex-wrap items-center justify-between gap-4 rounded-xl border-2 border-[#E5A93C] bg-[#E5A93C]/18 px-6 py-4 text-[#FCFBF7] shadow-lg"
        >
          <div>
            <div className="text-xs font-semibold uppercase tracking-widest text-[#E5A93C]">
              Get Ready at the Piano · Recording Starts Automatically
            </div>
            <div className="mt-0.5 text-[11px] text-[#D5D9E4]">
              {audibleClick
                ? 'Audible cue beep ON (headphones recommended)'
                : 'Acoustic-safe silent visual countdown (zero mic bleed)'}
            </div>
          </div>
          <div className="flex items-center gap-4">
            <span
              data-testid="visual-countdown-number"
              className="font-mono-tabular text-4xl font-extrabold text-[#E5A93C]"
            >
              {countdownSecLeft}…
            </span>
            <button
              type="button"
              onClick={() => setAudibleClick((v) => !v)}
              title={audibleClick ? 'Mute countdown beep' : 'Enable countdown beep'}
              className={`rounded-md border p-2 cursor-pointer ${
                audibleClick
                  ? 'border-[#3DB8A8] bg-[#3DB8A8]/15 text-[#3DB8A8]'
                  : 'border-[#2A2F3D] bg-[#101217] text-[#8E96AA] hover:text-[#FCFBF7]'
              }`}
            >
              {audibleClick ? <Volume2 className="h-4 w-4" /> : <VolumeX className="h-4 w-4" />}
            </button>
            <button
              type="button"
              data-testid="studio-countdown-cancel-btn"
              onClick={cancelCountdown}
              className="flex items-center gap-1 rounded-md border border-[#E05263]/60 bg-[#171A21] px-3 py-1.5 text-xs font-semibold text-[#F4A1AC] hover:bg-[#E05263]/20 cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
              <span>Cancel</span>
            </button>
          </div>
        </div>
      )}

      {/* Acoustic-Safe Visual Flash Count-In Banner */}
      {countInBeat !== null && (
        <div
          data-testid="visual-countin-flash"
          className="flex items-center justify-between rounded-xl border-2 border-[#E5A93C] bg-[#E5A93C]/15 px-6 py-3 text-[#FCFBF7]"
        >
          <span className="text-xs font-semibold uppercase tracking-widest text-[#E5A93C]">
            Acoustic-Safe Visual Count-In (Zero Mic Bleed)
          </span>
          <div className="flex items-center gap-3">
            <span className="font-mono-tabular text-3xl font-bold text-[#E5A93C]">
              Beat {((countInBeat - 1) % 4) + 1}
            </span>
            <button
              type="button"
              onClick={cancelCountdown}
              className="rounded border border-[#E05263]/60 bg-[#171A21] px-2.5 py-1 text-xs font-medium text-[#F4A1AC] cursor-pointer"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Actionable Error Banner (never swallow capture/device errors) */}
      {errorBanner && (
        <div
          data-testid="studio-error-banner"
          className="flex items-start gap-2.5 rounded-lg border border-[#E05263]/55 bg-[#E05263]/12 px-4 py-3 text-xs text-[#F8B4BD]"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[#E05263]" />
          <span>{errorBanner}</span>
        </div>
      )}

      {/* Header + Primary Record & Transcribe Actions */}
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#2A2F3D] pb-4">
        <div>
          <p className="text-[11px] font-semibold tracking-[0.14em] text-[#E05263] uppercase">
            Stage 0 & 1 · Live Acoustic Capture & Polyphonic Piano AMT
          </p>
          <h1 className="mt-1 font-score-serif text-3xl font-bold text-[#FCFBF7]">
            Live Listening Studio
          </h1>
          <p className="mt-1 text-xs text-[#8E96AA]">
            Play into your mic, watch live dBFS & 88-key pitch activity, press Record → Stop, and
            Rubato automatically transcribes & engraves your grand-staff score.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <label className="flex items-center gap-1.5 rounded-md border border-[#2A2F3D] bg-[#14171E] px-2.5 py-2 text-[11px] text-[#D5D9E4] cursor-pointer">
            <input
              type="checkbox"
              data-testid="auto-transcribe-toggle"
              checked={autoTranscribeOnStop}
              onChange={(e) => setAutoTranscribeOnStop(e.target.checked)}
              className="accent-[#E5A93C]"
            />
            <span>Auto-Transcribe on Stop</span>
          </label>

          {/* Prominent Countdown Button right next to Record (Off / 3s / 5s / 10s) */}
          <button
            type="button"
            data-testid="studio-countdown-btn"
            disabled={isRecording || isTranscribing || countdownSecLeft !== null}
            onClick={cycleCountdownPreset}
            title="Cycle pre-record countdown delay (Off / 3s / 5s / 10s) to walk to your piano bench"
            className={`flex items-center gap-1.5 rounded-md border px-3 py-2 font-mono-tabular text-xs font-medium transition-colors cursor-pointer disabled:opacity-50 ${
              countdownPreset !== 'off'
                ? 'border-[#E5A93C]/65 bg-[#E5A93C]/15 text-[#E5A93C] hover:bg-[#E5A93C]/25'
                : 'border-[#2A2F3D] bg-[#14171E] text-[#D5D9E4] hover:border-[#E5A93C]/45 hover:text-[#FCFBF7]'
            }`}
          >
            <Timer className="h-3.5 w-3.5" />
            <span>
              Countdown: {countdownPreset === 'off' ? 'Off' : countdownPreset}
            </span>
          </button>

          <button
            type="button"
            data-testid="studio-record-button"
            disabled={isTranscribing}
            onClick={() => void handleToggleRecord()}
            className={`flex items-center gap-2 rounded-md px-4 py-2 text-xs font-semibold shadow-sm transition-colors cursor-pointer disabled:opacity-50 ${
              isRecording
                ? 'bg-[#E05263] text-white hover:bg-[#EB6575]'
                : countdownSecLeft !== null || countInBeat !== null
                  ? 'border border-[#E5A93C] bg-[#E5A93C]/20 text-[#E5A93C] hover:bg-[#E5A93C]/30'
                  : 'border border-[#E05263]/65 bg-[#E05263]/18 text-[#FCFBF7] hover:bg-[#E05263]/30'
            }`}
          >
            {isRecording ? (
              <Square className="h-3.5 w-3.5 fill-current" />
            ) : countdownSecLeft !== null || countInBeat !== null ? (
              <X className="h-3.5 w-3.5" />
            ) : (
              <Mic className="h-3.5 w-3.5 text-[#E05263]" />
            )}
            <span>
              {isRecording
                ? `Stop & ${autoTranscribeOnStop ? 'Transcribe' : 'Save'} (${elapsedSec.toFixed(1)}s)`
                : countdownSecLeft !== null
                  ? `Cancel Countdown (${countdownSecLeft}s)`
                  : countInBeat !== null
                    ? 'Cancel Count-In'
                    : 'Start Recording'}
            </span>
          </button>

          <button
            type="button"
            data-testid="transcribe-engrave-button"
            disabled={isTranscribing || isRecording}
            onClick={() =>
              void runTranscriptionPipeline({
                file: stagedFile,
                takeId: lastCapturedTakeId,
              })
            }
            className="flex items-center gap-1.5 rounded-md bg-[#E5A93C] px-4 py-2 text-xs font-semibold text-[#101217] hover:bg-[#EEB752] disabled:opacity-50 cursor-pointer"
          >
            <Sparkles className="h-3.5 w-3.5" />
            <span>{isTranscribing ? 'Transcribing…' : 'Transcribe & Engrave'}</span>
          </button>
        </div>
      </div>

      {/* Row 1: PipeWire Mic + Monitor, A4 Tuner + Live Calibration, AMT Engine & Audio Import */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        {/* Mic Input, Live Monitor & Count-In */}
        <div className="rounded-xl border border-[#2A2F3D] bg-[#171A21] p-4 space-y-3">
          <div className="flex items-center justify-between text-xs font-semibold text-[#FCFBF7]">
            <span>Audio Input & Live Monitor</span>
            <button
              type="button"
              data-testid="live-monitor-toggle"
              onClick={() => setMonitorEnabled((v) => !v)}
              className={`flex items-center gap-1 rounded border px-2 py-0.5 text-[10px] font-medium cursor-pointer ${
                monitorEnabled
                  ? 'border-[#3DB8A8]/50 bg-[#3DB8A8]/15 text-[#3DB8A8]'
                  : 'border-[#2A2F3D] bg-[#101217] text-[#8E96AA]'
              }`}
            >
              <Ear className="h-3 w-3" />
              <span>{monitorEnabled ? 'Monitor ON' : 'Monitor OFF'}</span>
            </button>
          </div>

          <select
            aria-label="Microphone Input Device"
            data-testid="mic-device-select"
            data-devices-loaded={devicesLoaded ? 'true' : 'false'}
            disabled={backendConnected && !devicesLoaded}
            value={selectedDeviceId}
            onChange={(e) => {
              userSelectedDeviceRef.current = true;
              setSelectedDeviceId(Number(e.target.value));
            }}
            className="w-full rounded-md border border-[#2A2F3D] bg-[#101217] px-2.5 py-1.5 text-xs text-[#FCFBF7] focus:border-[#E5A93C] focus:outline-none disabled:opacity-60"
          >
            {devices.map((d) => (
              <option key={`${d.deviceId}-${d.name}`} value={d.deviceId} className="bg-[#171A21]">
                {d.name} ({d.maxInputChannels}ch · {(d.defaultSampleRate / 1000).toFixed(1)} kHz)
                {d.isDefaultInput ? ' ★' : ''}
              </option>
            ))}
          </select>

          {deviceWarning && (
            <p className="text-[10px] text-[#F0A84B]">{deviceWarning}</p>
          )}

          <div className="grid grid-cols-2 gap-1.5 text-[11px]">
            <button
              type="button"
              onClick={() => setRecordingMode('rubato')}
              className={`rounded border py-1 font-medium cursor-pointer ${
                recordingMode === 'rubato'
                  ? 'border-[#E5A93C]/60 bg-[#212530] text-[#FCFBF7]'
                  : 'border-[#2A2F3D] bg-[#101217] text-[#8E96AA]'
              }`}
            >
              Free Rubato
            </button>
            <button
              type="button"
              onClick={() => setRecordingMode('metronome')}
              className={`rounded border py-1 font-medium cursor-pointer ${
                recordingMode === 'metronome'
                  ? 'border-[#E5A93C]/60 bg-[#212530] text-[#FCFBF7]'
                  : 'border-[#2A2F3D] bg-[#101217] text-[#8E96AA]'
              }`}
            >
              Steady Pulse
            </button>
          </div>

          <div className="flex items-center justify-between text-[11px] text-[#8E96AA]">
            <span>Visual Count-In</span>
            <div className="flex items-center gap-1">
              {([0, 1, 2] as const).map((bars) => (
                <button
                  key={bars}
                  type="button"
                  onClick={() => {
                    setCountInBars(bars);
                    if (bars > 0) setCountdownPreset('off');
                  }}
                  className={`rounded border px-2 py-0.5 font-mono-tabular cursor-pointer ${
                    countInBars === bars && countdownPreset === 'off'
                      ? 'border-[#E5A93C] bg-[#212530] text-[#E5A93C]'
                      : 'border-[#2A2F3D] bg-[#101217] text-[#8E96AA]'
                  }`}
                >
                  {bars === 0 ? 'Off' : `${bars}b`}
                </button>
              ))}
              <button
                type="button"
                onClick={() => setAudibleClick((v) => !v)}
                title={audibleClick ? 'Headphone click ON' : 'Silent visual flash only'}
                className={`rounded border p-1 cursor-pointer ${
                  audibleClick
                    ? 'border-[#3DB8A8] text-[#3DB8A8]'
                    : 'border-[#2A2F3D] text-[#7D8599]'
                }`}
              >
                {audibleClick ? (
                  <Volume2 className="h-3.5 w-3.5" />
                ) : (
                  <VolumeX className="h-3.5 w-3.5" />
                )}
              </button>
            </div>
          </div>

          {lastCapturedSummary && (
            <div className="flex items-center justify-between gap-2 rounded bg-[#101217] px-2.5 py-1.5 font-mono-tabular text-[10px] text-[#3DB8A8]">
              <span className="truncate">Latest: {lastCapturedSummary}</span>
              {lastCapturedAudioUrl && (
                <button
                  type="button"
                  data-testid="listen-take-btn"
                  onClick={() => {
                    if (!previewAudioRef.current) {
                      previewAudioRef.current = new Audio();
                    }
                    previewAudioRef.current.src = lastCapturedAudioUrl;
                    void previewAudioRef.current.play().catch(() => {});
                  }}
                  className="flex shrink-0 items-center gap-1 rounded border border-[#3DB8A8]/45 bg-[#3DB8A8]/15 px-1.5 py-0.5 font-sans text-[10px] font-medium text-[#3DB8A8] hover:bg-[#3DB8A8]/25 cursor-pointer"
                >
                  <Play className="h-2.5 w-2.5" />
                  <span>Listen</span>
                </button>
              )}
            </div>
          )}
        </div>

        {/* Live Level Meter + A4 Tuner + Room Calibration */}
        <div className="rounded-xl border border-[#2A2F3D] bg-[#171A21] p-4 space-y-3">
          <div className="flex items-center justify-between text-xs font-semibold text-[#FCFBF7]">
            <span className="flex items-center gap-1.5">
              <Radio className="h-3.5 w-3.5 text-[#E5A93C]" />
              A4 Tuner & Headroom Guard
            </span>
            <span
              className={`rounded px-1.5 py-0.5 font-mono-tabular text-[10px] ${
                telemetry.clipping
                  ? 'bg-[#E05263]/25 text-[#E05263]'
                  : 'bg-[#3DB8A8]/15 text-[#3DB8A8]'
              }`}
            >
              {telemetry.clipping ? 'CLIP' : 'CLEAN'}
            </span>
          </div>

          <div className="flex items-baseline justify-between">
            <span className="font-mono-tabular text-2xl font-semibold text-[#FCFBF7]">
              {telemetry.detectedA4Hz.toFixed(1)} Hz
            </span>
            <span className="font-mono-tabular text-xs text-[#E5A93C]">
              {telemetry.centsOffset >= 0 ? '+' : ''}
              {telemetry.centsOffset.toFixed(1)} cents
            </span>
          </div>

          <div className="space-y-1.5">
            <div className="flex justify-between font-mono-tabular text-[10px] text-[#8E96AA]">
              <span>RMS {telemetry.rmsDbfs.toFixed(1)} dBFS</span>
              <span>Peak {telemetry.peakDbfs.toFixed(1)} dBFS</span>
            </div>
            <div className="relative h-2.5 w-full overflow-hidden rounded-full bg-[#101217] border border-[#2A2F3D]">
              <div
                className="h-full rounded-full bg-gradient-to-r from-[#3DB8A8] via-[#E5A93C] to-[#E05263] transition-all duration-75"
                style={{ width: `${rmsPercent}%` }}
              />
              <div
                className="absolute top-0 bottom-0 w-0.5 bg-[#FCFBF7]"
                style={{ left: `${peakPercent}%` }}
              />
            </div>
          </div>

          <div className="flex items-center justify-between pt-0.5 text-[11px] font-mono-tabular text-[#8E96AA]">
            <span>Floor {noiseFloorDbfs.toFixed(1)} dBFS</span>
            <span>RT60 {rt60Sec.toFixed(2)} s</span>
            <button
              type="button"
              data-testid="calibrate-room-button"
              disabled={isCalibrating || isRecording}
              onClick={() => void handleRunCalibration()}
              className="rounded border border-[#2A2F3D] bg-[#212530] px-2 py-0.5 text-[10px] font-sans font-medium text-[#FCFBF7] hover:border-[#E5A93C]/50 cursor-pointer disabled:opacity-40"
            >
              {isCalibrating ? 'Listening…' : 'Calibrate'}
            </button>
          </div>
          {calibrationNote && (
            <div className="flex items-start gap-1.5 rounded bg-[#101217] p-2 text-[10px] text-[#3DB8A8]">
              <CheckCircle2 className="mt-0.5 h-3 w-3 shrink-0" />
              <span>{calibrationNote}</span>
            </div>
          )}
        </div>

        {/* Stage 1 AMT Engine Status + Drag-and-Drop Audio File Import */}
        <div className="flex flex-col gap-3">
          {/* Active AMT Engine Selector & Weights Status */}
          <div
            className="rounded-xl border border-[#2A2F3D] bg-[#171A21] p-3.5 space-y-2"
            data-testid="amt-engine-card"
          >
            <div className="flex items-center justify-between text-xs font-semibold text-[#FCFBF7]">
              <span className="flex items-center gap-1.5">
                <Cpu className="h-3.5 w-3.5 text-[#3DB8A8]" />
                AMT Transcription Engine
              </span>
              {activeProviderSummary && (
                <span
                  data-testid="amt-engine-status-badge"
                  className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                    activeProviderSummary.available
                      ? 'bg-[#3DB8A8]/18 text-[#3DB8A8]'
                      : 'bg-[#F0A84B]/20 text-[#F0A84B]'
                  }`}
                >
                  {activeProviderSummary.available ? 'Ready' : 'Weights Needed'}
                </span>
              )}
            </div>

            <select
              aria-label="Active AMT Engine"
              data-testid="studio-amt-select"
              value={selectedProviderId}
              onChange={(e) => setSelectedProviderId(e.target.value)}
              className="w-full rounded border border-[#2A2F3D] bg-[#101217] px-2 py-1 text-[11px] text-[#FCFBF7] focus:border-[#E5A93C] focus:outline-none"
            >
              <option value="auto" className="bg-[#171A21]">
                Auto — Best Local ({activeProviderSummary?.displayName ?? 'Transkun V2 / Fallback'})
              </option>
              {mlProviders.map((p) => (
                <option key={p.id} value={p.id} className="bg-[#171A21]">
                  {p.displayName} {p.available ? '✓' : '(download needed)'}
                </option>
              ))}
            </select>

            {/* Compact Source Mode Toggle: Solo Piano vs Band / OST -> Playable Piano */}
            <div
              className="flex items-center justify-between gap-2 pt-0.5"
              title="Strips drums & separates bass/melody into a playable 2-hand piano arrangement (great for rock/game OSTs)"
            >
              <span className="text-[10px] font-semibold uppercase tracking-wider text-[#8E96AA]">
                Source Mode
              </span>
              <div className="inline-flex items-center rounded-md border border-[#2A2F3D] bg-[#101217] p-0.5 text-[10px]">
                <button
                  type="button"
                  data-testid="source-mode-solo-btn"
                  onClick={() => setArrangementMode('solo_piano')}
                  className={`rounded px-2 py-0.5 font-medium transition-colors cursor-pointer ${
                    arrangementMode === 'solo_piano'
                      ? 'bg-[#E5A93C] text-[#101217] font-semibold'
                      : 'text-[#8E96AA] hover:text-[#FCFBF7]'
                  }`}
                >
                  Solo Piano
                </button>
                <button
                  type="button"
                  data-testid="source-mode-band-btn"
                  title="Strips drums & separates bass/melody into a playable 2-hand piano arrangement (great for rock/game OSTs)"
                  onClick={() => setArrangementMode('band_piano_reduction')}
                  className={`rounded px-2 py-0.5 font-medium transition-colors cursor-pointer ${
                    arrangementMode === 'band_piano_reduction'
                      ? 'bg-[#3DB8A8] text-[#101217] font-semibold'
                      : 'text-[#8E96AA] hover:text-[#FCFBF7]'
                  }`}
                >
                  Band / OST → Piano
                </button>
              </div>
            </div>

            {!activeProviderSummary?.available && missingArtifacts.length > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
                <span className="text-[10px] text-[#8E96AA]">
                  {missingArtifacts[0].filename} not cached
                </span>
                <button
                  type="button"
                  disabled={downloadingArtifactId !== null}
                  onClick={() => void handleDownloadWeight(missingArtifacts[0].artifactId)}
                  className="flex items-center gap-1 rounded border border-[#E5A93C]/50 bg-[#E5A93C]/12 px-2 py-0.5 text-[10px] font-medium text-[#E5A93C] hover:bg-[#E5A93C]/22 cursor-pointer"
                >
                  <Download className="h-3 w-3" />
                  <span>
                    {downloadingArtifactId ? 'Downloading…' : 'Download Weights'}
                  </span>
                </button>
              </div>
            )}
            {activeProviderSummary?.available && (
              <div className="flex items-center justify-between text-[10px] text-[#8E96AA]">
                <span>Local CPU AVX-512 · 100% offline neural AMT</span>
                <span className="font-mono-tabular text-[#3DB8A8]">
                  {mlProviders.filter((p) => p.available).length} engines ready
                </span>
              </div>
            )}
          </div>

          {/* Drag-and-Drop Audio File Import */}
          <div
            data-testid="audio-dropzone"
            onDragOver={(e) => {
              e.preventDefault();
              setIsDraggingFile(true);
            }}
            onDragLeave={() => setIsDraggingFile(false)}
            onDrop={(e) => {
              e.preventDefault();
              setIsDraggingFile(false);
              const file = e.dataTransfer.files?.[0];
              if (file) void handleAudioImport(file);
            }}
            className={`flex flex-1 flex-col items-center justify-center rounded-xl border-2 border-dashed px-4 py-3.5 text-center transition-colors ${
              isDraggingFile
                ? 'border-[#E5A93C] bg-[#E5A93C]/10'
                : 'border-[#2A2F3D] bg-[#14171E] hover:border-[#3E465B]'
            }`}
          >
            <div className="flex items-center gap-2 text-xs font-semibold text-[#FCFBF7]">
              <Upload className="h-4 w-4 text-[#E5A93C]" />
              <span>Or Import Piano Recording</span>
            </div>
            <p className="mt-0.5 text-[10px] text-[#8E96AA]">
              WAV · FLAC · MP3 · M4A · OGG → 48 kHz Layer 0
            </p>
            {importedFileName && (
              <div className="mt-1.5 rounded bg-[#3DB8A8]/15 px-2 py-0.5 font-mono-tabular text-[10px] text-[#3DB8A8]">
                Staged: {importedFileName}
              </div>
            )}
            <input
              ref={fileInputRef}
              data-testid="audio-file-input"
              type="file"
              accept=".wav,.flac,.mp3,.m4a,.ogg,audio/*"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void handleAudioImport(f);
              }}
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="mt-2 rounded-md border border-[#2A2F3D] bg-[#212530] px-3 py-1 text-[11px] font-medium text-[#FCFBF7] hover:bg-[#2B3040] cursor-pointer"
            >
              Choose Audio File…
            </button>
          </div>
        </div>
      </div>

      {/* Live Scrolling Waveform + 88-Key Pitch Activity HUD */}
      <div className="rounded-xl border border-[#2A2F3D] bg-[#14171E] p-5 space-y-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-xs font-semibold text-[#FCFBF7]">
            <Activity className="h-4 w-4 text-[#E5A93C]" />
            <span>Live 88-Key CQT Pitch Activity & Waveform HUD (~30 fps)</span>
          </div>
          <span
            data-testid="live-hud-status"
            className="flex items-center gap-1.5 rounded-full border border-[#2A2F3D] bg-[#101217] px-3 py-1 font-mono-tabular text-[11px] text-[#8E96AA]"
          >
            <span
              className={`h-2 w-2 rounded-full ${
                isRecording
                  ? 'bg-[#E05263] animate-pulse'
                  : isMonitoringLive && wsConnected
                    ? 'bg-[#3DB8A8]'
                    : 'bg-[#E5A93C]'
              }`}
            />
            {isRecording
              ? `RECORDING · ${elapsedSec.toFixed(1)}s`
              : isMonitoringLive && wsConnected
                ? `LIVE INPUT MONITOR · ${telemetryCount} frames`
                : backendConnected
                  ? 'Audio Engine Ready'
                  : 'Offline Studio Preview'}
          </span>
        </div>

        {/* Live Scrolling Waveform Bars */}
        <div className="flex h-16 items-center gap-[3px] rounded-lg border border-[#2A2F3D] bg-[#0B0D11] px-3">
          <Waves className="mr-2 h-4 w-4 shrink-0 text-[#3DB8A8]/70" />
          {waveHistory.map((v, i) => (
            <div
              key={i}
              className="flex-1 rounded-full bg-gradient-to-t from-[#3DB8A8]/70 to-[#E5A93C]"
              style={{ height: `${Math.max(6, Math.round(v * 94))}%` }}
            />
          ))}
        </div>

        {/* Live 88-Key Piano Activity Strip */}
        <div className="flex h-20 items-end gap-[1px] rounded-lg border border-[#2A2F3D] bg-[#0B0D11] p-2">
          {telemetry.pitchActivity.map((energy, i) => {
            const isBlack = KEY_88_IS_BLACK[i];
            const active = energy > 0.08;
            const isRh = 21 + i >= 60;
            return (
              <div
                key={i}
                className="flex-1 rounded-b-[2px] transition-colors duration-75"
                style={{
                  height: isBlack ? '64%' : '100%',
                  backgroundColor: active
                    ? isRh
                      ? '#E5A93C'
                      : '#8B7CF6'
                    : isBlack
                      ? '#1D212B'
                      : '#D9D6CE',
                  opacity: active ? 0.98 : isBlack ? 0.95 : 0.8,
                }}
              />
            );
          })}
        </div>
      </div>

      {/* Multi-Take Manager (Layer 0 Recorded / Imported Takes) */}
      {activeProject.audioMeta.takes.length > 0 && (
        <div
          data-testid="multi-take-panel"
          className="rounded-xl border border-[#2A2F3D] bg-[#14171E] p-5 space-y-3"
        >
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-xs font-semibold text-[#FCFBF7]">
              <Mic className="h-4 w-4 text-[#3DB8A8]" />
              <span>Project Audio Takes ({activeProject.audioMeta.takes.length})</span>
            </div>
            <span className="text-[10px] text-[#8E96AA]">
              Non-destructive Layer 0 · Switch, audition, transcribe, rename, or remove takes
            </span>
          </div>

          <div className="space-y-2">
            {activeProject.audioMeta.takes.map((take) => {
              const isActive = activeProject.audioMeta.activeTakeId === take.takeId;
              const isPlayingThis = playingTakeId === take.takeId;
              const isRenaming = renamingTakeId === take.takeId;
              const displayLabel = take.label || take.takeId;
              return (
                <div
                  key={take.takeId}
                  data-testid={`take-row-${take.takeId}`}
                  className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3.5 py-2.5 ${
                    isActive
                      ? 'border-[#3DB8A8]/55 bg-[#101217]'
                      : 'border-[#2A2F3D] bg-[#101217]/75'
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    {isRenaming ? (
                      <div className="flex items-center gap-1.5">
                        <input
                          autoFocus
                          type="text"
                          data-testid="take-rename-input"
                          value={renameDraft}
                          onChange={(e) => setRenameDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') void handleCommitRenameTake(take.takeId);
                            if (e.key === 'Escape') setRenamingTakeId(null);
                          }}
                          className="w-48 rounded border border-[#E5A93C] bg-[#171A21] px-2 py-0.5 text-xs text-[#FCFBF7] focus:outline-none"
                        />
                        <button
                          type="button"
                          onClick={() => void handleCommitRenameTake(take.takeId)}
                          className="rounded bg-[#E5A93C] p-1 text-[#101217] cursor-pointer"
                        >
                          <Check className="h-3 w-3" />
                        </button>
                      </div>
                    ) : (
                      <div className="flex items-center gap-2">
                        <span className="truncate text-xs font-semibold text-[#FCFBF7]">
                          {displayLabel}
                        </span>
                        {isActive && (
                          <span className="rounded bg-[#3DB8A8]/18 px-1.5 py-0.5 text-[9px] font-semibold uppercase text-[#3DB8A8]">
                            Active
                          </span>
                        )}
                      </div>
                    )}
                    <div className="mt-0.5 flex items-center gap-2 font-mono-tabular text-[10px] text-[#8E96AA]">
                      <span>{(take.durationMs / 1000).toFixed(1)}s</span>
                      <span>·</span>
                      <span>A4 {take.tuningAnalysis.detectedA4Hz.toFixed(1)} Hz</span>
                      <span>·</span>
                      <span className="truncate">{take.deviceName}</span>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      data-testid={`take-listen-${take.takeId}`}
                      onClick={() => handleListenTake(take.takeId)}
                      className={`flex items-center gap-1 rounded border px-2 py-1 text-[10px] font-medium cursor-pointer ${
                        isPlayingThis
                          ? 'border-[#E5A93C] bg-[#E5A93C]/20 text-[#E5A93C]'
                          : 'border-[#2A2F3D] bg-[#171A21] text-[#D5D9E4] hover:border-[#3E465B]'
                      }`}
                    >
                      {isPlayingThis ? <Square className="h-2.5 w-2.5" /> : <Play className="h-2.5 w-2.5" />}
                      <span>{isPlayingThis ? 'Stop' : 'Listen'}</span>
                    </button>

                    {!isActive && (
                      <button
                        type="button"
                        data-testid={`take-activate-${take.takeId}`}
                        disabled={busyTakeId === take.takeId}
                        onClick={() => void handleActivateTake(take.takeId)}
                        className="rounded border border-[#3DB8A8]/45 bg-[#3DB8A8]/12 px-2 py-1 text-[10px] font-medium text-[#3DB8A8] hover:bg-[#3DB8A8]/22 cursor-pointer"
                      >
                        Set Active
                      </button>
                    )}

                    <button
                      type="button"
                      data-testid={`take-transcribe-${take.takeId}`}
                      disabled={isTranscribing}
                      onClick={() => void runTranscriptionPipeline({ takeId: take.takeId })}
                      className="flex items-center gap-1 rounded border border-[#E5A93C]/45 bg-[#E5A93C]/12 px-2 py-1 text-[10px] font-medium text-[#E5A93C] hover:bg-[#E5A93C]/22 disabled:opacity-45 cursor-pointer"
                    >
                      <Sparkles className="h-2.5 w-2.5" />
                      <span>Transcribe</span>
                    </button>

                    <button
                      type="button"
                      data-testid={`take-rename-${take.takeId}`}
                      title="Rename take"
                      onClick={() => {
                        setRenamingTakeId(take.takeId);
                        setRenameDraft(displayLabel);
                      }}
                      className="rounded border border-[#2A2F3D] bg-[#171A21] p-1 text-[#8E96AA] hover:text-[#FCFBF7] cursor-pointer"
                    >
                      <Pencil className="h-3 w-3" />
                    </button>

                    <button
                      type="button"
                      data-testid={`take-delete-${take.takeId}`}
                      disabled={busyTakeId === take.takeId}
                      title="Delete take"
                      onClick={() => void handleDeleteTake(take.takeId)}
                      className="rounded border border-[#E05263]/40 bg-[#E05263]/10 p-1 text-[#F4A1AC] hover:bg-[#E05263]/20 cursor-pointer"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};
