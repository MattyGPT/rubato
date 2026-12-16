"""FastAPI sub-router for Rubato Stage 1 Polyphonic Piano AMT & Model Weights.

Designed to be mounted cleanly into ``rubato.api.app`` via
``app.include_router(ml_router)``. Also exposes the exact ``/api/ml/transcribe``
contract consumed by ``RemoteHttpTranscriptionProvider`` when offloading GPU
inference to a LAN/Tailscale peer (e.g., ``gpu-host.tailnet.ts.net``).
"""

from __future__ import annotations

import asyncio
import os
import tempfile
from pathlib import Path
from typing import Any

from fastapi import APIRouter, File, Form, HTTPException, Query, UploadFile
from pydantic import BaseModel, Field

from . import get_provider_registry
from .base import (
    TranscriptionOptions,
    select_onnx_execution_providers,
)
from .providers.remote_http import RemoteHttpTranscriptionProvider
from .weights import get_weight_manager

router = APIRouter(prefix="/api/ml", tags=["ml"])


class RemoteProviderConfigRequest(BaseModel):
    base_url: str | None = Field(
        default=None,
        description="Remote LAN/Tailscale base URL, e.g. http://gpu-host.tailnet.ts.net:8421",
    )
    bearer_token: str | None = Field(default=None)
    remote_provider_id: str = Field(default="local_transkun_v2")
    timeout_sec: float = Field(default=300.0, gt=1.0, le=3600.0)
    verify_tls: bool = True


@router.get("/providers")
def list_transcription_providers() -> dict[str, Any]:
    """List all registered local & remote AMT providers and ONNX runtime EPs."""
    reg = get_provider_registry()
    return {
        "providers": [p.to_dict() for p in reg.list_providers()],
        "onnxExecutionProviders": select_onnx_execution_providers(prefer_gpu=True),
    }


@router.get("/weights")
def list_model_weights(
    provider_id: str | None = Query(default=None),
    verify: bool = Query(default=False),
) -> dict[str, Any]:
    """Inspect local ~/.cache/rubato/models/ weight cache & SHA-256 verification status."""
    wm = get_weight_manager()
    return {
        "cacheDir": str(wm.cache_dir),
        "artifacts": [
            s.to_dict() for s in wm.list_statuses(provider_id=provider_id, compute_hash=verify)
        ],
    }


@router.post("/weights/{artifact_id}/download")
async def download_model_weight(
    artifact_id: str,
    force: bool = Query(default=False),
) -> dict[str, Any]:
    """Download and SHA-256 verify a model weight artifact into the local cache."""
    wm = get_weight_manager()
    try:
        status = await asyncio.to_thread(wm.download_artifact, artifact_id, None, force)
        return {"artifact": status.to_dict()}
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Weight download failed: {exc}") from exc


@router.delete("/weights/{artifact_id}")
def delete_model_weight(artifact_id: str) -> dict[str, Any]:
    """Remove a cached model artifact from disk."""
    wm = get_weight_manager()
    try:
        removed = wm.remove_artifact(artifact_id)
        return {"artifactId": artifact_id, "removed": removed}
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@router.post("/providers/remote/config")
def configure_remote_provider(req: RemoteProviderConfigRequest) -> dict[str, Any]:
    """Configure optional LAN/Tailscale remote HTTP transcription server."""
    reg = get_provider_registry()
    provider = reg.get("remote_http")
    if not isinstance(provider, RemoteHttpTranscriptionProvider):
        raise HTTPException(status_code=500, detail="remote_http provider misconfigured")
    cfg = provider.configure(
        base_url=req.base_url,
        bearer_token=req.bearer_token,
        remote_provider_id=req.remote_provider_id,
        timeout_sec=req.timeout_sec,
        verify_tls=req.verify_tls,
    )
    return {
        "config": cfg.to_public_dict(),
        "provider": provider.get_info().to_dict(),
    }


@router.get("/providers/remote/health")
async def check_remote_provider_health() -> dict[str, Any]:
    """Probe the configured remote LAN/Tailscale AMT server."""
    reg = get_provider_registry()
    provider = reg.get("remote_http")
    if not isinstance(provider, RemoteHttpTranscriptionProvider):
        raise HTTPException(status_code=500, detail="remote_http provider misconfigured")
    return await asyncio.to_thread(provider.health_check)


@router.post("/transcribe")
async def transcribe_audio_endpoint(
    file: UploadFile = File(...),
    provider_id: str = Form(default="local_transkun_v2"),
    run_id: str | None = Form(default=None),
    a4_hz_override: float | None = Form(default=None),
    pitch_norm_threshold_cents: float = Form(default=8.0),
    onset_threshold: float = Form(default=0.5),
    frame_threshold: float = Form(default=0.3),
    min_note_duration_ms: float = Form(default=40.0),
    allow_fallback: bool = Form(default=True),
    arrangement_mode: str | None = Form(default=None),
    arrangement_mode_camel: str | None = Form(default=None, alias="arrangementMode"),
) -> dict[str, Any]:
    """Transcribe an uploaded audio recording into canonical Layer 1 PerformanceTranscription."""
    effective_mode = (arrangement_mode or arrangement_mode_camel or "solo_piano").strip().lower()
    if effective_mode not in ("solo_piano", "band_piano_reduction"):
        raise HTTPException(
            status_code=400,
            detail=(
                f"Invalid arrangement_mode {effective_mode!r}. "
                f"Must be 'solo_piano' or 'band_piano_reduction'."
            ),
        )

    suffix = Path(file.filename or "audio.flac").suffix or ".flac"
    fd, tmp_in = tempfile.mkstemp(prefix="rubato_amt_", suffix=suffix)
    try:
        with os.fdopen(fd, "wb") as f:
            while True:
                chunk = await file.read(1024 * 256)
                if not chunk:
                    break
                f.write(chunk)

        opts = TranscriptionOptions(
            run_id=run_id,
            a4_hz_override=a4_hz_override,
            pitch_norm_threshold_cents=pitch_norm_threshold_cents,
            onset_threshold=onset_threshold,
            frame_threshold=frame_threshold,
            min_note_duration_ms=min_note_duration_ms,
            allow_fallback=allow_fallback,
            arrangement_mode=effective_mode,
        )
        reg = get_provider_registry()
        result = await asyncio.to_thread(
            reg.transcribe,
            Path(tmp_in),
            provider_id,
            opts,
        )
        return result.to_dict()
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Transcription failed: {exc}") from exc
    finally:
        if os.path.exists(tmp_in):
            os.unlink(tmp_in)
