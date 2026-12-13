"""FastAPI router for MusicXML 4.0, `.mxl`, SMF Type 1 MIDI, and Audio Mixdown export/import."""

from __future__ import annotations

import uuid
from typing import Annotated, Literal

from fastapi import APIRouter, File, HTTPException, Query, Request, Response, UploadFile, status

from rubato.schema import (
    AudioMetadata,
    PinnedOverrides,
    ProjectBundle,
    ProjectManifest,
)
from rubato.storage import (
    InvalidProjectIdError,
    ProjectLibrary,
    ProjectNotFoundError,
    utc_now_iso,
    write_pscribe_dir,
)

from .audio_mix import AudioMixError, AudioMixOptions, export_audio_mixdown
from .midi import MidiExportError, export_midi, import_midi
from .musicxml import MusicXmlError, export_musicxml, export_mxl, import_musicxml, import_mxl

router = APIRouter(prefix="/api/projects", tags=["export"])


def _get_library(request: Request) -> ProjectLibrary:
    return request.app.state.library


def _load_bundle(request: Request, project_id: str) -> ProjectBundle:
    lib = _get_library(request)
    try:
        return lib.get_project(project_id)
    except InvalidProjectIdError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except ProjectNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc


@router.get("/{project_id}/export/musicxml")
def export_project_musicxml(project_id: str, request: Request) -> Response:
    bundle = _load_bundle(request, project_id)
    xml_str = export_musicxml(bundle.score)
    return Response(
        content=xml_str.encode("utf-8"),
        media_type="application/vnd.recordare.musicxml+xml",
        headers={"Content-Disposition": f'attachment; filename="{project_id}.musicxml"'},
    )


@router.get("/{project_id}/export/mxl")
def export_project_mxl(project_id: str, request: Request) -> Response:
    bundle = _load_bundle(request, project_id)
    mxl_bytes = export_mxl(bundle.score)
    return Response(
        content=mxl_bytes,
        media_type="application/vnd.recordare.musicxml",
        headers={"Content-Disposition": f'attachment; filename="{project_id}.mxl"'},
    )


@router.get("/{project_id}/export/midi")
def export_project_midi(
    project_id: str,
    request: Request,
    mode: Annotated[Literal["quantized", "expressive"], Query()] = "quantized",
) -> Response:
    bundle = _load_bundle(request, project_id)
    midi_bytes = export_midi(bundle, mode=mode)
    suffix = "expressive" if mode == "expressive" else "quantized"
    return Response(
        content=midi_bytes,
        media_type="audio/midi",
        headers={"Content-Disposition": f'attachment; filename="{project_id}-{suffix}.mid"'},
    )


@router.get("/{project_id}/export/audio")
def export_project_audio_get(
    project_id: str,
    request: Request,
    format: Annotated[Literal["wav", "flac", "mp3"], Query()] = "wav",
    stem_mode: Annotated[Literal["original", "synth", "blend"], Query(alias="stemMode")] = "synth",
    ab_blend: Annotated[float, Query(alias="abBlend", ge=0.0, le=1.0)] = 0.5,
    playback_rate: Annotated[float, Query(alias="playbackRate", ge=0.25, le=2.0)] = 1.0,
    a4_hz: Annotated[float | None, Query(alias="a4Hz")] = None,
) -> Response:
    opts = AudioMixOptions(
        format=format,
        stem_mode=stem_mode,
        ab_blend=ab_blend,
        playback_rate=playback_rate,
        a4_hz=a4_hz,
    )
    return _render_audio_response(project_id, request, opts)


@router.post("/{project_id}/export/audio")
def export_project_audio_post(
    project_id: str,
    request: Request,
    options: AudioMixOptions | None = None,
) -> Response:
    return _render_audio_response(project_id, request, options or AudioMixOptions())


def _render_audio_response(
    project_id: str,
    request: Request,
    opts: AudioMixOptions,
) -> Response:
    lib = _get_library(request)
    bundle = _load_bundle(request, project_id)
    pdir = lib.get_project_dir(project_id)
    try:
        audio_bytes, media_type, ext = export_audio_mixdown(
            bundle,
            project_dir=pdir,
            options=opts,
        )
    except AudioMixError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc

    return Response(
        content=audio_bytes,
        media_type=media_type,
        headers={"Content-Disposition": f'attachment; filename="{project_id}.{ext}"'},
    )


@router.post(
    "/import/musicxml",
    response_model=ProjectBundle,
    status_code=status.HTTP_201_CREATED,
)
async def import_project_musicxml(
    request: Request,
    file: UploadFile = File(...),
) -> ProjectBundle:
    raw = await file.read()
    if not raw:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Uploaded MusicXML file is empty.",
        )

    filename = (file.filename or "").lower()
    try:
        if filename.endswith(".mxl") or raw[:2] == b"PK":
            score = import_mxl(raw)
        else:
            score = import_musicxml(raw)
    except MusicXmlError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc

    lib = _get_library(request)
    now = utc_now_iso()
    title = score.metadata.title or "Imported MusicXML"
    project_id = f"mxml-{uuid.uuid4().hex[:8]}"
    manifest = ProjectManifest(
        project_id=project_id,
        name=title,
        created_at_iso=now,
        updated_at_iso=now,
    )
    bundle = ProjectBundle(
        manifest=manifest,
        audio_meta=AudioMetadata(),
        performance=None,
        musicality=None,
        score=score,
        pinned_overrides=PinnedOverrides(),
    )
    pdir = lib.get_project_dir(project_id)
    new_manifest = write_pscribe_dir(pdir, bundle)
    return bundle.model_copy(update={"manifest": new_manifest})


@router.post(
    "/import/midi",
    response_model=ProjectBundle,
    status_code=status.HTTP_201_CREATED,
)
async def import_project_midi(
    request: Request,
    file: UploadFile = File(...),
) -> ProjectBundle:
    raw = await file.read()
    if not raw:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Uploaded MIDI file is empty.",
        )
    stem = (file.filename or "Imported MIDI").rsplit(".", 1)[0]
    try:
        bundle = import_midi(raw, title=stem)
    except MidiExportError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc

    lib = _get_library(request)
    pdir = lib.get_project_dir(bundle.manifest.project_id)
    new_manifest = write_pscribe_dir(pdir, bundle)
    return bundle.model_copy(update={"manifest": new_manifest})
