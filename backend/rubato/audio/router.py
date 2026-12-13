"""FastAPI sub-router for Rubato Stage 0 Audio Capture, Import, Calibration & Peaks.

Designed to be mounted cleanly into ``rubato.api.app`` via
``app.include_router(audio_router)`` without coupling to app startup internals.
"""

from __future__ import annotations

import asyncio
import os
import tempfile
import uuid
from pathlib import Path
from typing import Any

from fastapi import (
    APIRouter,
    File,
    Form,
    HTTPException,
    Query,
    UploadFile,
    WebSocket,
    WebSocketDisconnect,
)
from pydantic import BaseModel, Field

from .devices import list_input_devices
from .importer import import_audio_file, load_audio_file
from .live_dsp import analyze_calibration_capture
from .peaks import query_peaks_for_viewport, read_peak_pyramid
from .recorder import RingBufferedFlacRecorder
from .tuning import estimate_a4_tuning

router = APIRouter(prefix="/api/audio", tags=["audio"])

_recorder_instance: RingBufferedFlacRecorder | None = None


def get_recorder() -> RingBufferedFlacRecorder:
    global _recorder_instance
    if _recorder_instance is None:
        _recorder_instance = RingBufferedFlacRecorder()
    return _recorder_instance


class StartRecordingRequest(BaseModel):
    output_dir: str | None = None
    take_id: str | None = None
    device_id: int | None = None
    sample_rate_hz: int = Field(default=48000, ge=8000, le=192000)
    channels: int = Field(default=1, ge=1, le=2)
    simulated: bool = False


@router.get("/devices")
def get_audio_devices(include_fallback: bool = Query(default=True)) -> dict[str, Any]:
    """Enumerate available host capture devices (PipeWire/ALSA/CoreAudio/WASAPI)."""
    return list_input_devices(include_fallback=include_fallback).to_dict()


@router.get("/recorder/status")
def get_recorder_status() -> dict[str, Any]:
    """Return live capture state, duration, dropped-frame count, and active take."""
    return get_recorder().status().to_dict()


@router.post("/recorder/start")
def start_recording(req: StartRecordingRequest) -> dict[str, Any]:
    """Start non-blocking 48 kHz / 24-bit lossless FLAC capture."""
    global _recorder_instance
    rec = get_recorder()
    if rec.is_recording:
        raise HTTPException(status_code=409, detail="Recorder is already active.")

    if rec.sample_rate_hz != req.sample_rate_hz or rec.channels != req.channels:
        _recorder_instance = RingBufferedFlacRecorder(
            sample_rate_hz=req.sample_rate_hz,
            channels=req.channels,
        )
        rec = _recorder_instance

    take_id = req.take_id or f"take_{uuid.uuid4().hex[:8]}"
    base_dir = (
        Path(req.output_dir) if req.output_dir else Path(tempfile.gettempdir()) / "rubato_takes"
    )
    out_flac = base_dir / "takes" / f"{take_id}.flac"
    out_peaks = base_dir / "peaks" / f"{take_id}.peaks.bin"

    try:
        status = rec.start(
            output_flac_path=out_flac,
            take_id=take_id,
            device_id=req.device_id,
            peaks_output_path=out_peaks,
            simulated=req.simulated,
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Failed to start recording: {exc}") from exc

    return status.to_dict()


@router.post("/recorder/stop")
def stop_recording() -> dict[str, Any]:
    """Stop active recording, flush FLAC + peak pyramid, and return Layer 0 metadata."""
    rec = get_recorder()
    if not rec.is_recording:
        raise HTTPException(status_code=409, detail="Recorder is not currently active.")
    result = rec.stop()
    return {
        "recording": result.to_dict(),
        "audioTake": result.to_audio_take_dict(),
    }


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
    """Stream ~30 fps LiveTelemetryFrame JSON payloads from the active recorder."""
    await websocket.accept()
    rec = get_recorder()
    loop = asyncio.get_running_loop()
    sub_queue = rec.subscribe(loop=loop, maxsize=32)
    try:
        while True:
            try:
                frame = await asyncio.wait_for(sub_queue.get(), timeout=1.0)
                await websocket.send_json({"type": "telemetry", "frame": frame.to_dict()})
            except TimeoutError:
                await websocket.send_json({"type": "heartbeat", "is_recording": rec.is_recording})
    except WebSocketDisconnect:
        pass
    finally:
        rec.unsubscribe(sub_queue)
