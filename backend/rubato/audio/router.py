"""FastAPI sub-router for Rubato Stage 0 Audio Capture, Live Monitor, Import, Calibration & Peaks.

Designed to be mounted cleanly into ``rubato.api.app`` via
``app.include_router(audio_router)`` without coupling to app startup internals.
"""

from __future__ import annotations

import asyncio
import math
import os
import tempfile
import threading
import time
import uuid
from pathlib import Path
from typing import Any

import numpy as np
import soxr
from fastapi import (
    APIRouter,
    File,
    Form,
    HTTPException,
    Query,
    Request,
    UploadFile,
    WebSocket,
    WebSocketDisconnect,
)
from pydantic import BaseModel, ConfigDict, Field
from pydantic.alias_generators import to_camel

from rubato.schema import AudioMetadata, ProjectUpdateRequest
from rubato.storage import InvalidProjectIdError, ProjectNotFoundError

from .devices import get_input_device, list_input_devices, negotiate_input_stream_params
from .importer import import_audio_file, load_audio_file
from .live_dsp import LiveTelemetryFrame, analyze_calibration_capture
from .peaks import query_peaks_for_viewport, read_peak_pyramid
from .recorder import RingBufferedFlacRecorder
from .tuning import estimate_a4_tuning

router = APIRouter(prefix="/api/audio", tags=["audio"])

_recorder_instance: RingBufferedFlacRecorder | None = None
_active_project_id: str | None = None
_sim_stop_event: threading.Event | None = None
_sim_thread: threading.Thread | None = None


def get_recorder() -> RingBufferedFlacRecorder:
    global _recorder_instance
    if _recorder_instance is None:
        _recorder_instance = RingBufferedFlacRecorder()
    return _recorder_instance


class _CamelRequest(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True)


class StartMonitorRequest(_CamelRequest):
    device_id: int | None = None
    sample_rate_hz: int = Field(default=48000, ge=8000, le=192000)
    channels: int = Field(default=1, ge=1, le=2)
    simulated: bool = False


class StartRecordingRequest(_CamelRequest):
    project_id: str | None = None
    output_dir: str | None = None
    take_id: str | None = None
    device_id: int | None = None
    sample_rate_hz: int = Field(default=48000, ge=8000, le=192000)
    channels: int = Field(default=1, ge=1, le=2)
    simulated: bool = False


class LiveCalibrationRequest(_CamelRequest):
    device_id: int | None = None
    duration_sec: float = Field(default=2.0, ge=0.4, le=8.0)
    simulated: bool = False


def _stop_sim_feeder() -> None:
    global _sim_stop_event, _sim_thread
    ev = _sim_stop_event
    th = _sim_thread
    _sim_stop_event = None
    _sim_thread = None
    if ev is not None:
        ev.set()
    if th is not None and th.is_alive():
        th.join(timeout=2.0)


def _start_sim_feeder(rec: RingBufferedFlacRecorder, *, mode: str) -> None:
    """Drive realistic synthetic piano notes into a simulated recorder/monitor at ~30 fps."""
    global _sim_stop_event, _sim_thread
    _stop_sim_feeder()
    stop_ev = threading.Event()
    _sim_stop_event = stop_ev

    sr = rec.sample_rate_hz
    hop = max(256, int(round(sr / 30.0)))
    # Musical C-major arpeggio + triad (C4, E4, G4, C5)
    notes_hz = [261.63, 329.63, 392.00, 523.25]

    def _run() -> None:
        sample_idx = 0
        while not stop_ev.is_set() and (rec.is_recording or rec.is_monitoring):
            t = (np.arange(hop, dtype=np.float64) + sample_idx) / float(sr)
            sec = sample_idx / float(sr)
            note_idx = int(sec / 0.45) % len(notes_hz)
            local_t = sec - math.floor(sec / 0.45) * 0.45
            f0 = notes_hz[note_idx]
            env = math.exp(-3.2 * local_t) * min(1.0, local_t / 0.01 + 0.05)
            wave = (
                0.22 * env * np.sin(2.0 * math.pi * f0 * t)
                + 0.08 * env * np.sin(4.0 * math.pi * f0 * t)
                + 0.03 * env * np.sin(6.0 * math.pi * f0 * t)
            )
            if mode == "record":
                # Add a sustained C3 bass companion note so grand-staff transcription gets LH + RH
                bass_env = math.exp(-1.1 * (sec % 1.8))
                wave += 0.16 * bass_env * np.sin(2.0 * math.pi * 130.81 * t)
            block = wave.astype(np.float32)
            try:
                rec.feed_frames(block)
            except RuntimeError:
                break
            sample_idx += hop
            stop_ev.wait(hop / float(sr))

    th = threading.Thread(target=_run, name=f"rubato-sim-{mode}", daemon=True)
    _sim_thread = th
    th.start()


def _format_telemetry_payload(
    frame: LiveTelemetryFrame,
    rec: RingBufferedFlacRecorder,
) -> dict[str, Any]:
    peak_lin = float(min(1.0, max(0.0, 10.0 ** (frame.peak_dbfs / 20.0))))
    return {
        "type": "telemetry",
        "rmsDbfs": frame.rms_dbfs,
        "peakDbfs": frame.peak_dbfs,
        "clipping": frame.clipping,
        "detectedA4Hz": frame.detected_a4_hz,
        "centsOffset": frame.tuning_offset_cents,
        "tuningConfidence": frame.tuning_confidence,
        "pitchActivity": frame.pitch_activity,
        "activeMidiNotes": frame.active_midi_notes,
        "onsetStrength": frame.onset_strength,
        "onsetDetected": frame.onset_detected,
        "elapsedSec": round(rec.elapsed_sec, 3),
        "isRecording": rec.is_recording,
        "isMonitoring": rec.is_monitoring,
        "waveformSample": round(peak_lin, 4),
        "frame": frame.to_dict(),
    }


def _status_response(rec: RingBufferedFlacRecorder) -> dict[str, Any]:
    st = rec.status().to_dict()
    st.update(
        {
            "isRecording": st["is_recording"],
            "isMonitoring": st["is_monitoring"],
            "takeId": st["take_id"],
            "deviceId": st["device_id"],
            "deviceName": st["device_name"],
            "sampleRateHz": st["sample_rate_hz"],
            "hardwareSampleRateHz": st["hardware_sample_rate_hz"],
            "hardwareChannels": st["hardware_channels"],
            "durationMs": st["duration_ms"],
            "droppedFrames": st["dropped_frames"],
            "clippingSampleCount": st["clipping_sample_count"],
            "projectId": _active_project_id,
        }
    )
    return st


@router.get("/devices")
def get_audio_devices(include_fallback: bool = Query(default=True)) -> dict[str, Any]:
    """Enumerate available host capture devices (PipeWire/ALSA/CoreAudio/WASAPI)."""
    return list_input_devices(include_fallback=include_fallback).to_dict()


@router.get("/recorder/status")
def get_recorder_status() -> dict[str, Any]:
    """Return live capture & monitor state, duration, dropped-frame count, and active take."""
    return _status_response(get_recorder())


@router.post("/monitor/start")
def start_monitoring(req: StartMonitorRequest | None = None) -> dict[str, Any]:
    """Start Live Input Monitor mode (telemetry only, zero disk writes)."""
    global _recorder_instance
    body = req or StartMonitorRequest()
    rec = get_recorder()
    if rec.is_recording:
        return _status_response(rec)

    _stop_sim_feeder()
    if rec.sample_rate_hz != body.sample_rate_hz or rec.channels != body.channels:
        if rec.is_monitoring:
            rec.stop_monitoring()
        _recorder_instance = RingBufferedFlacRecorder(
            sample_rate_hz=body.sample_rate_hz,
            channels=body.channels,
        )
        rec = _recorder_instance

    try:
        rec.start_monitoring(device_id=body.device_id, simulated=body.simulated)
    except Exception as exc:
        raise HTTPException(
            status_code=400,
            detail=f"Failed to start live mic monitor: {exc}",
        ) from exc

    if body.simulated:
        _start_sim_feeder(rec, mode="monitor")

    return _status_response(rec)


@router.post("/monitor/stop")
def stop_monitoring() -> dict[str, Any]:
    """Stop Live Input Monitor mode cleanly."""
    _stop_sim_feeder()
    rec = get_recorder()
    if rec.is_monitoring:
        rec.stop_monitoring()
    return _status_response(rec)


@router.post("/recorder/start")
def start_recording(req: StartRecordingRequest, request: Request) -> dict[str, Any]:
    """Start non-blocking 48 kHz / 24-bit lossless FLAC capture.

    If ``project_id`` is provided, writes ``audio/takes/{take_id}.flac`` and
    ``audio/peaks/{take_id}.peaks.bin`` directly inside that project's `.pscribe`
    directory and attaches the take to Layer 0 on stop.
    """
    global _recorder_instance, _active_project_id
    rec = get_recorder()
    if rec.is_recording:
        raise HTTPException(status_code=409, detail="Recorder is already active.")

    _stop_sim_feeder()
    if rec.is_monitoring:
        rec.stop_monitoring()

    if rec.sample_rate_hz != req.sample_rate_hz or rec.channels != req.channels:
        _recorder_instance = RingBufferedFlacRecorder(
            sample_rate_hz=req.sample_rate_hz,
            channels=req.channels,
        )
        rec = _recorder_instance

    take_id = req.take_id or f"take_{uuid.uuid4().hex[:8]}"
    project_id = req.project_id
    base_dir: Path
    if project_id:
        library = getattr(request.app.state, "library", None)
        if library is None:
            raise HTTPException(status_code=500, detail="ProjectLibrary is not configured.")
        try:
            library.get_project(project_id)
            base_dir = library.get_project_dir(project_id) / "audio"
        except InvalidProjectIdError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except ProjectNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
    elif req.output_dir:
        base_dir = Path(req.output_dir)
    else:
        base_dir = Path(tempfile.gettempdir()) / "rubato_takes"

    out_flac = base_dir / "takes" / f"{take_id}.flac"
    out_peaks = base_dir / "peaks" / f"{take_id}.peaks.bin"

    try:
        rec.start(
            output_flac_path=out_flac,
            take_id=take_id,
            device_id=req.device_id,
            peaks_output_path=out_peaks,
            simulated=req.simulated,
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Failed to start recording: {exc}") from exc

    _active_project_id = project_id
    if req.simulated:
        _start_sim_feeder(rec, mode="record")

    return _status_response(rec)


@router.post("/recorder/stop")
async def stop_recording(request: Request) -> dict[str, Any]:
    """Stop active recording, flush FLAC + peak pyramid, and attach take to project Layer 0."""
    global _active_project_id
    rec = get_recorder()
    if not rec.is_recording:
        raise HTTPException(status_code=409, detail="Recorder is not currently active.")

    _stop_sim_feeder()
    result = await asyncio.to_thread(rec.stop)
    project_id = _active_project_id
    _active_project_id = None

    audio_url: str | None = None
    peaks_url: str | None = None
    rel_flac = f"audio/takes/{result.take_id}.flac"
    rel_peaks = f"audio/peaks/{result.take_id}.peaks.bin" if result.peaks_path else None

    if project_id:
        library = getattr(request.app.state, "library", None)
        if library is not None:
            try:
                bundle = library.get_project(project_id)
                audio_take = result.to_audio_take(relative_file_path=rel_flac)
                audio_take.peaks_path = rel_peaks
                takes = [t for t in bundle.audio_meta.takes if t.take_id != result.take_id]
                takes.append(audio_take)
                new_audio_meta = AudioMetadata(
                    takes=takes,
                    comp_regions=bundle.audio_meta.comp_regions,
                    active_take_id=result.take_id,
                )
                library.update_project(
                    project_id,
                    ProjectUpdateRequest(audio_meta=new_audio_meta),
                )
                audio_url = f"/api/projects/{project_id}/audio/{result.take_id}"
                peaks_url = f"/api/projects/{project_id}/peaks/{result.take_id}"
                ws_hub = getattr(request.app.state, "ws_hub", None)
                if ws_hub is not None:
                    await ws_hub.broadcast(
                        project_id,
                        "take_recorded",
                        {
                            "takeId": result.take_id,
                            "durationMs": result.duration_ms,
                            "audioUrl": audio_url,
                            "peaksUrl": peaks_url,
                        },
                    )
            except (InvalidProjectIdError, ProjectNotFoundError):
                project_id = None

    audio_take_dict = result.to_audio_take_dict(
        relative_file_path=rel_flac if project_id else None
    )
    if project_id and rel_peaks:
        audio_take_dict["peaksPath"] = rel_peaks

    return {
        "recording": result.to_dict(),
        "audioTake": audio_take_dict,
        "projectId": project_id,
        "takeId": result.take_id,
        "flacPath": result.output_flac_path,
        "peaksPath": result.peaks_path,
        "audioUrl": audio_url,
        "peaksUrl": peaks_url,
    }


def _capture_live_calibration_audio(
    device_id: int | None,
    duration_sec: float,
    simulated: bool,
) -> tuple[np.ndarray, int, str]:
    target_sr = 48000
    if simulated:
        n = int(round(duration_sec * target_sr))
        rng = np.random.default_rng(42)
        t = np.arange(n, dtype=np.float64) / float(target_sr)
        noise = rng.normal(0.0, 0.0008, size=n)
        # Brief A440 piano-like calibration probe in the middle
        probe = np.zeros(n, dtype=np.float64)
        s0 = int(0.35 * n)
        s1 = int(0.85 * n)
        tp = t[: s1 - s0]
        env = np.exp(-3.0 * tp) * np.minimum(1.0, tp / 0.008)
        probe[s0:s1] = 0.25 * env * (
            np.sin(2.0 * math.pi * 440.0 * tp) + 0.35 * np.sin(4.0 * math.pi * 440.0 * tp)
        )
        return (noise + probe).astype(np.float32), target_sr, "Simulated Calibration Input"

    import sounddevice as sd  # type: ignore[import-untyped]

    dev = get_input_device(device_id)
    dev_name = dev.name if dev is not None else f"Input Device {device_id}"
    hw_sr, hw_ch = negotiate_input_stream_params(
        device_id=device_id,
        target_sample_rate_hz=target_sr,
        target_channels=1,
    )
    chunks: list[np.ndarray] = []

    def _cb(indata: np.ndarray, _frames: int, _ti: Any, _flags: Any) -> None:
        chunks.append(indata.copy())

    with sd.InputStream(
        samplerate=hw_sr,
        channels=hw_ch,
        device=device_id,
        dtype="float32",
        callback=_cb,
    ):
        time.sleep(duration_sec)

    if not chunks:
        return np.zeros(int(duration_sec * target_sr), dtype=np.float32), target_sr, dev_name

    raw = np.concatenate(chunks, axis=0)
    mono = np.mean(raw, axis=1, dtype=np.float32) if raw.ndim == 2 else raw.astype(np.float32)
    if hw_sr != target_sr:
        mono = soxr.resample(mono, in_rate=float(hw_sr), out_rate=float(target_sr), quality="HQ")
    return mono.astype(np.float32), target_sr, dev_name


@router.post("/calibrate/live")
async def calibrate_live_mic(req: LiveCalibrationRequest | None = None) -> dict[str, Any]:
    """Capture ~2 s from the selected real microphone and compute noise floor, RT60 & A4 tuning."""
    body = req or LiveCalibrationRequest()
    rec = get_recorder()
    if rec.is_recording:
        raise HTTPException(
            status_code=409,
            detail="Cannot run live calibration while recording is active.",
        )

    was_monitoring = rec.is_monitoring
    prev_dev = rec.status().device_id
    if was_monitoring:
        _stop_sim_feeder()
        rec.stop_monitoring()

    try:
        samples, sr, dev_name = await asyncio.to_thread(
            _capture_live_calibration_audio,
            body.device_id,
            body.duration_sec,
            body.simulated,
        )
        report = await asyncio.to_thread(analyze_calibration_capture, samples, sr)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Live calibration failed: {exc}") from exc
    finally:
        if was_monitoring:
            try:
                rec.start_monitoring(device_id=prev_dev, simulated=body.simulated)
                if body.simulated:
                    _start_sim_feeder(rec, mode="monitor")
            except Exception:
                pass

    out = report.to_dict()
    out.update(
        {
            "deviceName": dev_name,
            "durationSec": body.duration_sec,
            "noiseFloorDbfs": report.noise_floor_dbfs,
            "peakDbfs": report.peak_dbfs,
            "estimatedSnrDb": report.estimated_snr_db,
            "estimatedRt60Sec": report.estimated_rt60_sec,
            "clippingSampleCount": report.clipping_sample_count,
            "detectedA4Hz": report.tuning.detected_a4_hz,
            "centsOffset": report.tuning.cents_offset_from_440,
            "tuningConfidence": report.tuning.confidence,
        }
    )
    return out


@router.post("/import")
async def import_audio_endpoint(
    file: UploadFile = File(...),
    take_id: str | None = Form(default=None),
    output_dir: str | None = Form(default=None),
) -> dict[str, Any]:
    """Import WAV/FLAC/MP3/M4A/OGG and normalize to 48 kHz / 24-bit Layer 0 FLAC."""
    suffix = Path(file.filename or "upload.wav").suffix or ".wav"
    tid = take_id or f"take_{uuid.uuid4().hex[:8]}"
    base_dir = Path(output_dir) if output_dir else Path(tempfile.gettempdir()) / "rubato_imports"
    out_flac = base_dir / "takes" / f"{tid}.flac"
    out_peaks = base_dir / "peaks" / f"{tid}.peaks.bin"

    fd, tmp_in = tempfile.mkstemp(prefix="rubato_upload_", suffix=suffix)
    try:
        with os.fdopen(fd, "wb") as f:
            while True:
                chunk = await file.read(1024 * 256)
                if not chunk:
                    break
                f.write(chunk)

        result, _ = await asyncio.to_thread(
            import_audio_file,
            Path(tmp_in),
            out_flac,
            out_peaks,
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Audio import failed: {exc}") from exc
    finally:
        if os.path.exists(tmp_in):
            os.unlink(tmp_in)

    return {
        "imported": result.to_dict(),
        "audioTake": result.to_audio_take_dict(take_id=tid),
    }


@router.post("/analyze/calibration")
async def analyze_calibration_endpoint(file: UploadFile = File(...)) -> dict[str, Any]:
    """Analyze a calibration clip for noise floor, RT60 reverb, clipping, and A4 tuning."""
    suffix = Path(file.filename or "calib.wav").suffix or ".wav"
    fd, tmp_in = tempfile.mkstemp(prefix="rubato_calib_", suffix=suffix)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(await file.read())
        samples, sr = await asyncio.to_thread(load_audio_file, Path(tmp_in))
        report = await asyncio.to_thread(analyze_calibration_capture, samples, sr)
        return report.to_dict()
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Calibration analysis failed: {exc}") from exc
    finally:
        if os.path.exists(tmp_in):
            os.unlink(tmp_in)


@router.post("/analyze/tuning")
async def analyze_tuning_endpoint(file: UploadFile = File(...)) -> dict[str, Any]:
    """Estimate acoustic piano A4 reference tuning from an uploaded audio clip."""
    suffix = Path(file.filename or "tune.wav").suffix or ".wav"
    fd, tmp_in = tempfile.mkstemp(prefix="rubato_tune_", suffix=suffix)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(await file.read())
        samples, sr = await asyncio.to_thread(load_audio_file, Path(tmp_in))
        estimate = await asyncio.to_thread(estimate_a4_tuning, samples, sr)
        return estimate.to_dict()
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Tuning estimation failed: {exc}") from exc
    finally:
        if os.path.exists(tmp_in):
            os.unlink(tmp_in)


@router.get("/peaks")
def get_waveform_peaks(
    peaks_path: str = Query(..., description="Path to .peaks.bin file"),
    start_ms: float = Query(default=0.0, ge=0.0),
    end_ms: float | None = Query(default=None, ge=0.0),
    target_bins: int = Query(default=800, ge=16, le=16384),
) -> dict[str, Any]:
    """Query viewport-resolution waveform peaks from a precomputed RBPK binary."""
    p = Path(peaks_path)
    if not p.is_file():
        raise HTTPException(status_code=404, detail=f"Peak file not found: {peaks_path}")
    try:
        pyramid = read_peak_pyramid(p)
        return query_peaks_for_viewport(
            pyramid, start_ms=start_ms, end_ms=end_ms, target_bins=target_bins
        ).to_dict()
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Invalid peak file: {exc}") from exc


@router.websocket("/ws/telemetry")
async def live_telemetry_websocket(websocket: WebSocket) -> None:
    """Stream ~30 fps LiveTelemetryFrame JSON payloads from the active monitor or recorder."""
    await websocket.accept()
    rec = get_recorder()
    loop = asyncio.get_running_loop()
    sub_queue = rec.subscribe(loop=loop, maxsize=32)
    try:
        while True:
            try:
                frame = await asyncio.wait_for(sub_queue.get(), timeout=1.0)
                await websocket.send_json(_format_telemetry_payload(frame, rec))
            except TimeoutError:
                await websocket.send_json(
                    {
                        "type": "heartbeat",
                        "is_recording": rec.is_recording,
                        "is_monitoring": rec.is_monitoring,
                        "isRecording": rec.is_recording,
                        "isMonitoring": rec.is_monitoring,
                        "elapsedSec": round(rec.elapsed_sec, 3),
                    }
                )
    except WebSocketDisconnect:
        pass
    finally:
        rec.unsubscribe(sub_queue)
