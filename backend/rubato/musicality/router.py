"""FastAPI sub-router for Stage 2 Musicality Re-Quantization & Transcribe-and-Engrave.

Endpoints (mounted under ``/api`` by ``rubato.api.app``):
  - ``POST /api/projects/{project_id}/requantize``
  - ``POST /api/projects/{project_id}/transcribe-and-engrave``
"""

from __future__ import annotations

import asyncio
import os
import tempfile
import time
import uuid
from pathlib import Path
from typing import Any

from fastapi import APIRouter, File, Form, HTTPException, Request, UploadFile
from pydantic import Field

from rubato.audio.importer import import_audio_file
from rubato.ml import TranscriptionOptions, get_provider_registry
from rubato.schema import (
    AudioMetadata,
    BeatAnchor,
    MusicalityParams,
    PinnedOverrides,
    ProjectBundle,
    ProjectUpdateRequest,
    RubatoModel,
)
from rubato.storage import InvalidProjectIdError, ProjectLibrary, ProjectNotFoundError

from .pipeline import analyze_and_quantize

router = APIRouter(prefix="/api", tags=["musicality"])


class RequantizeRequest(RubatoModel):
    """Parameters & optional Beat-Warp anchors for non-destructive Layer 2 re-quantization."""

    params: MusicalityParams = Field(default_factory=MusicalityParams)
    beat_anchors: list[BeatAnchor] | None = None
    pinned_overrides: PinnedOverrides | None = None


def _get_library(request: Request) -> ProjectLibrary:
    lib = getattr(request.app.state, "library", None)
    if lib is None:
        raise HTTPException(
            status_code=500, detail="ProjectLibrary is not configured on app state."
        )
    return lib


async def _broadcast_update(
    request: Request, project_id: str, event: str, data: dict[str, Any]
) -> None:
    ws_hub = getattr(request.app.state, "ws_hub", None)
    if ws_hub is not None:
        await ws_hub.broadcast(project_id, event, data)


@router.post("/projects/{project_id}/requantize", response_model=ProjectBundle)
async def requantize_project(
    project_id: str,
    req: RequantizeRequest,
    request: Request,
) -> ProjectBundle:
    """Re-compute Layer 2 & Layer 3 non-destructively while preserving pinned measures."""
    library = _get_library(request)
    try:
        bundle = library.get_project(project_id)
    except InvalidProjectIdError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except ProjectNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc

    if bundle.performance is None:
        raise HTTPException(
            status_code=400,
            detail="Project has no Layer 1 performance transcription to quantize.",
        )

    pins = req.pinned_overrides if req.pinned_overrides is not None else bundle.pinned_overrides
    locked_anchors: list[BeatAnchor] = []
    if req.beat_anchors is not None:
        locked_anchors = [a for a in req.beat_anchors if a.locked_by_user]
    elif bundle.musicality is not None:
        locked_anchors = [a for a in bundle.musicality.tempo_map.anchors if a.locked_by_user]

    musicality, score = await asyncio.to_thread(
        analyze_and_quantize,
        bundle.performance,
        req.params,
        existing_score=bundle.score,
        pinned_overrides=pins,
        locked_anchors=locked_anchors,
    )

    updated = library.update_project(
        project_id,
        ProjectUpdateRequest(
            musicality=musicality,
            score=score,
            pinned_overrides=pins,
        ),
    )
    await _broadcast_update(
        request,
        project_id,
        "project_updated",
        {"reason": "requantized", "updatedAtIso": updated.manifest.updated_at_iso},
    )
    return updated


@router.post("/projects/{project_id}/transcribe-and-engrave")
async def transcribe_and_engrave_project(
    project_id: str,
    request: Request,
    file: UploadFile | None = File(default=None),
    take_id: str | None = Form(default=None),
    provider_id: str = Form(default="local_transkun_v2"),
    allow_fallback: bool = Form(default=True),
    a4_hz_override: float | None = Form(default=None),
) -> dict[str, Any]:
    """Chain Stage 0 (audio take) -> Stage 1 (AMT) -> Stage 2 (Musicality) -> Layer 3 Score."""
    library = _get_library(request)
    try:
        bundle = library.get_project(project_id)
        project_dir = library.get_project_dir(project_id)
    except InvalidProjectIdError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except ProjectNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc

    t0 = time.perf_counter()
    audio_meta = bundle.audio_meta
    audio_path: Path | None = None

    if file is not None:
        # Import uploaded audio file directly into the project's Layer 0 audio/takes/
        tid = take_id or f"take_{uuid.uuid4().hex[:6]}"
        suffix = Path(file.filename or "audio.flac").suffix or ".flac"
        out_flac = project_dir / "audio" / "takes" / f"{tid}.flac"
        out_peaks = project_dir / "audio" / "peaks" / f"{tid}.peaks.bin"

        fd, tmp_in = tempfile.mkstemp(prefix="rubato_te_", suffix=suffix)
        try:
            with os.fdopen(fd, "wb") as f:
                while True:
                    chunk = await file.read(1024 * 256)
                    if not chunk:
                        break
                    f.write(chunk)
            imported, _ = await asyncio.to_thread(
                import_audio_file, Path(tmp_in), out_flac, out_peaks
            )
        finally:
            if os.path.exists(tmp_in):
                os.unlink(tmp_in)

        take = imported.to_audio_take(take_id=tid, relative_file_path=f"audio/takes/{tid}.flac")
        take.peaks_path = f"audio/peaks/{tid}.peaks.bin"
        takes = [t for t in audio_meta.takes if t.take_id != tid]
        takes.append(take)
        audio_meta = AudioMetadata(
            takes=takes,
            comp_regions=audio_meta.comp_regions,
            active_take_id=tid,
        )
        audio_path = out_flac
    else:
        # Resolve existing project audio take
        target_tid = take_id or audio_meta.active_take_id
        selected = next((t for t in audio_meta.takes if t.take_id == target_tid), None)
        if selected is None and audio_meta.takes:
            selected = audio_meta.takes[-1]
        if selected is None:
            raise HTTPException(
                status_code=400,
                detail="No audio take found on project and no audio file was uploaded.",
            )
        cand_path = Path(selected.file_path)
        audio_path = cand_path if cand_path.is_absolute() else (project_dir / cand_path)
        if not audio_path.is_file():
            raise HTTPException(
                status_code=404, detail=f"Audio take file not found on disk: {selected.file_path}"
            )

    # Stage 1: Polyphonic Piano AMT
    reg = get_provider_registry()
    opts = TranscriptionOptions(
        a4_hz_override=a4_hz_override,
        allow_fallback=allow_fallback,
    )
    run_result = await asyncio.to_thread(reg.transcribe, audio_path, provider_id, opts)

    # Stage 2: Offline Musicality & Quantization -> Layer 2 + Layer 3
    params = bundle.musicality.params if bundle.musicality is not None else MusicalityParams()
    locked_anchors = (
        [a for a in bundle.musicality.tempo_map.anchors if a.locked_by_user]
        if bundle.musicality is not None
        else []
    )
    t_stage2 = time.perf_counter()
    musicality, score = await asyncio.to_thread(
        analyze_and_quantize,
        run_result.performance,
        params,
        existing_score=bundle.score,
        pinned_overrides=bundle.pinned_overrides,
        locked_anchors=locked_anchors,
        title=bundle.score.metadata.title or bundle.manifest.name,
    )
    stage2_sec = time.perf_counter() - t_stage2

    updated = library.update_project(
        project_id,
        ProjectUpdateRequest(
            audio_meta=audio_meta,
            performance=run_result.performance,
            musicality=musicality,
            score=score,
        ),
    )
    await _broadcast_update(
        request,
        project_id,
        "project_updated",
        {
            "reason": "transcribed_and_engraved",
            "providerId": run_result.actual_provider_id,
            "updatedAtIso": updated.manifest.updated_at_iso,
        },
    )

    return {
        "project": updated.model_dump(by_alias=True, exclude_none=True),
        "metrics": {
            "stage1ElapsedSec": round(run_result.elapsed_sec, 4),
            "stage1Rtf": round(run_result.real_time_factor, 4),
            "stage2ElapsedSec": round(stage2_sec, 4),
            "totalElapsedSec": round(time.perf_counter() - t0, 4),
            "actualProviderId": run_result.actual_provider_id,
            "detectedA4Hz": run_result.detected_a4_hz,
            "noteCount": len(run_result.performance.notes),
            "measureCount": len(score.measures),
        },
    }
