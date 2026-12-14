"""Rubato FastAPI application factory, REST endpoints, WebSocket hub, and router mounts."""

from __future__ import annotations

import importlib
import json
import os
import platform
import secrets
import sys
from pathlib import Path
from typing import Annotated, Any

from fastapi import (
    APIRouter,
    Depends,
    FastAPI,
    File,
    Header,
    HTTPException,
    Query,
    Response,
    UploadFile,
    WebSocket,
    WebSocketDisconnect,
    status,
)
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse
from fastapi.staticfiles import StaticFiles

from rubato import __version__
from rubato.schema import (
    HealthResponse,
    PinnedOverrides,
    ProjectBundle,
    ProjectCommand,
    ProjectCreateRequest,
    ProjectSummary,
    ProjectUpdateRequest,
    RubatoModel,
    SystemInfoResponse,
)
from rubato.storage import (
    InvalidProjectIdError,
    ProjectLibrary,
    ProjectNotFoundError,
    PscribeFormatError,
    TakeNotFoundError,
)
from rubato.storage.history import (
    PinsUpdateRequest,
    SnapshotCreateRequest,
    SnapshotNotFoundError,
    SnapshotSummary,
    VersionSnapshot,
    apply_pins_update,
    create_snapshot,
    delete_snapshot,
    list_snapshots,
    restore_snapshot,
)

from .config import RubatoSettings
from .dependencies import (
    DependencyInstallerManager,
    DependencyInstallError,
    DependencyInstallJob,
    DependencyInstallRequest,
    DependencyJobNotFoundError,
    DependencyProbeResponse,
)
from .ws import ProjectEventHub


def _extract_bearer_token(authorization: str | None) -> str | None:
    if not authorization:
        return None
    parts = authorization.split(" ", 1)
    if len(parts) == 2 and parts[0].lower() == "bearer":
        return parts[1].strip()
    return None


class TakeUpdateRequest(RubatoModel):
    label: str | None = None
    device_name: str | None = None


def _mount_optional_router(
    app: FastAPI,
    module_path: str,
    fallback_prefix: str,
    auth_dependency: list[Depends],
    mounted: list[str],
) -> None:
    """Optionally mount sibling sub-routers (`rubato.audio.router`, `rubato.ml.router`)."""
    try:
        mod = importlib.import_module(module_path)
    except ImportError:
        return

    router = getattr(mod, "router", None)
    if not isinstance(router, APIRouter):
        return

    if router.prefix.startswith("/api"):
        app.include_router(router, dependencies=auth_dependency)
    else:
        app.include_router(router, prefix=fallback_prefix, dependencies=auth_dependency)
    mounted.append(module_path)


def create_app(
    *,
    settings: RubatoSettings | None = None,
    data_dir: Path | None = None,
    auth_enabled: bool | None = None,
    auth_token: str | None = None,
    seed_sample: bool | None = None,
    sample_fixture_dir: Path | None = None,
    mount_extensions: bool = True,
    serve_static: bool | None = None,
    frontend_dist_dir: Path | None = None,
) -> FastAPI:
    """Create a configured Rubato FastAPI application."""
    cfg = settings or RubatoSettings.from_env()
    if data_dir is not None:
        cfg.data_dir = data_dir.resolve()
    if auth_enabled is not None:
        cfg.auth_enabled = auth_enabled
    if auth_token is not None:
        cfg.auth_token = auth_token
    if seed_sample is not None:
        cfg.seed_sample = seed_sample

    library = ProjectLibrary(
        data_dir=cfg.data_dir,
        seed_sample=cfg.seed_sample,
        sample_fixture_dir=sample_fixture_dir,
    )
    if mount_extensions:
        from rubato.copilot.providers import get_copilot_client
        from rubato.copilot.router import load_persisted_copilot_settings

        persisted_copilot = load_persisted_copilot_settings(library.data_dir)
        if persisted_copilot is not None:
            cfg.copilot = persisted_copilot
        get_copilot_client().state.settings = cfg.copilot

    ws_hub = ProjectEventHub()
    dep_manager = DependencyInstallerManager()

    app = FastAPI(
        title="Rubato Studio API",
        description="Local-first acoustic-to-engraved-score piano studio backend.",
        version=__version__,
    )

    app.add_middleware(
        CORSMiddleware,
        allow_origins=cfg.cors_origins,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
        expose_headers=["Content-Disposition"],
    )

    def require_auth(
        authorization: Annotated[str | None, Header()] = None,
        token: Annotated[str | None, Query()] = None,
    ) -> None:
        if not cfg.auth_enabled:
            return
        candidate = _extract_bearer_token(authorization) or token
        if not candidate or not secrets.compare_digest(candidate, cfg.auth_token):
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Missing or invalid Rubato bearer token.",
                headers={"WWW-Authenticate": "Bearer"},
            )

    auth_deps = [Depends(require_auth)]
    mounted_routers: list[str] = ["projects"]

    app.state.settings = cfg
    app.state.library = library
    app.state.ws_hub = ws_hub
    app.state.dep_manager = dep_manager
    app.state.auth_token = cfg.auth_token
    app.state.mounted_routers = mounted_routers

    # ------------------------------------------------------------------
    # Health & System Info
    # ------------------------------------------------------------------

    @app.get("/api/health", response_model=HealthResponse, tags=["system"])
    def health() -> HealthResponse:
        return HealthResponse(version=__version__)

    @app.get(
        "/api/system/info",
        response_model=SystemInfoResponse,
        dependencies=auth_deps,
        tags=["system"],
    )
    def system_info() -> SystemInfoResponse:
        return SystemInfoResponse(
            version=__version__,
            python_version=sys.version.split()[0],
            platform=f"{platform.system()} {platform.release()} ({platform.machine()})",
            cpu_count=os.cpu_count() or 1,
            data_dir=str(library.data_dir),
            auth_enabled=cfg.auth_enabled,
            copilot=cfg.copilot,
            transcription=cfg.transcription,
            mounted_routers=list(mounted_routers),
        )

    @app.get(
        "/api/system/dependencies",
        response_model=DependencyProbeResponse,
        dependencies=auth_deps,
        tags=["system"],
    )
    def get_system_dependencies() -> DependencyProbeResponse:
        """Probe host availability of local AMT engines, ffmpeg, and optional Ollama LLM."""
        mgr: DependencyInstallerManager = app.state.dep_manager
        return mgr.probe()

    @app.post(
        "/api/system/dependencies/install",
        response_model=DependencyInstallJob,
        status_code=status.HTTP_202_ACCEPTED,
        dependencies=auth_deps,
        tags=["system"],
    )
    def install_system_dependency(req: DependencyInstallRequest) -> DependencyInstallJob:
        """Start a strictly allowlisted background dependency install (requires approve=true)."""
        mgr: DependencyInstallerManager = app.state.dep_manager
        try:
            return mgr.start_install(req)
        except DependencyInstallError as exc:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc

    @app.get(
        "/api/system/dependencies/jobs/{job_id}",
        response_model=DependencyInstallJob,
        dependencies=auth_deps,
        tags=["system"],
    )
    def get_dependency_install_job(job_id: str) -> DependencyInstallJob:
        """Poll progress and live logs for a dependency installation job."""
        mgr: DependencyInstallerManager = app.state.dep_manager
        try:
            return mgr.get_job(job_id)
        except DependencyJobNotFoundError as exc:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc

    # ------------------------------------------------------------------
    # Projects CRUD, Commands & `.pscribe` Portable ZIP Import/Export
    # ------------------------------------------------------------------

    @app.get(
        "/api/projects",
        response_model=list[ProjectSummary],
        dependencies=auth_deps,
        tags=["projects"],
    )
    def list_projects() -> list[ProjectSummary]:
        return library.list_projects()

    @app.post(
        "/api/projects",
        response_model=ProjectBundle,
        status_code=status.HTTP_201_CREATED,
        dependencies=auth_deps,
        tags=["projects"],
    )
    def create_project(req: ProjectCreateRequest) -> ProjectBundle:
        try:
            return library.create_project(req)
        except InvalidProjectIdError as exc:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc

    @app.post(
        "/api/projects/import/pscribe",
        response_model=ProjectBundle,
        status_code=status.HTTP_201_CREATED,
        dependencies=auth_deps,
        tags=["projects"],
    )
    async def import_project_pscribe(file: UploadFile = File(...)) -> ProjectBundle:
        raw_bytes = await file.read()
        if not raw_bytes:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Uploaded .pscribe archive is empty.",
            )
        try:
            return library.import_project_zip(raw_bytes)
        except (PscribeFormatError, InvalidProjectIdError) as exc:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc

    @app.get(
        "/api/projects/{project_id}",
        response_model=ProjectBundle,
        dependencies=auth_deps,
        tags=["projects"],
    )
    def get_project(project_id: str) -> ProjectBundle:
        try:
            return library.get_project(project_id)
        except InvalidProjectIdError as exc:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
        except ProjectNotFoundError as exc:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc

    @app.put(
        "/api/projects/{project_id}",
        response_model=ProjectBundle,
        dependencies=auth_deps,
        tags=["projects"],
    )
    async def update_project(project_id: str, req: ProjectUpdateRequest) -> ProjectBundle:
        try:
            updated = library.update_project(project_id, req)
        except InvalidProjectIdError as exc:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
        except ProjectNotFoundError as exc:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc

        await ws_hub.broadcast(
            project_id,
            "project_updated",
            {"updatedAtIso": updated.manifest.updated_at_iso},
        )
        return updated

    @app.delete(
        "/api/projects/{project_id}",
        status_code=status.HTTP_204_NO_CONTENT,
        dependencies=auth_deps,
        tags=["projects"],
    )
    async def delete_project(project_id: str) -> Response:
        try:
            library.delete_project(project_id)
        except InvalidProjectIdError as exc:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
        except ProjectNotFoundError as exc:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc

        await ws_hub.broadcast(project_id, "project_deleted", {})
        return Response(status_code=status.HTTP_204_NO_CONTENT)

    @app.get(
        "/api/projects/{project_id}/export/pscribe",
        dependencies=auth_deps,
        tags=["projects"],
    )
    def export_project_pscribe(project_id: str) -> Response:
        try:
            filename, zip_bytes = library.export_project_zip(project_id)
        except InvalidProjectIdError as exc:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
        except ProjectNotFoundError as exc:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc

        return Response(
            content=zip_bytes,
            media_type="application/zip",
            headers={"Content-Disposition": f'attachment; filename="{filename}"'},
        )

    @app.get(
        "/api/projects/{project_id}/audio/{take_id}",
        dependencies=auth_deps,
        tags=["projects"],
    )
    def stream_project_take_audio(project_id: str, take_id: str) -> FileResponse:
        """Stream a project's Layer 0 FLAC audio take (supports HTTP Range & ?token=)."""
        try:
            bundle = library.get_project(project_id)
            project_dir = library.get_project_dir(project_id).resolve()
        except InvalidProjectIdError as exc:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
        except ProjectNotFoundError as exc:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc

        take = next((t for t in bundle.audio_meta.takes if t.take_id == take_id), None)
        if take is not None:
            raw_path = Path(take.file_path)
            cand = raw_path if raw_path.is_absolute() else (project_dir / raw_path)
        else:
            cand = project_dir / "audio" / "takes" / f"{take_id}.flac"

        resolved = cand.resolve()
        try:
            resolved.relative_to(project_dir)
        except ValueError as exc:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Unsafe audio take path.",
            ) from exc

        if not resolved.is_file():
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Audio file not found for take '{take_id}'.",
            )
        return FileResponse(
            path=resolved,
            media_type="audio/flac",
            filename=f"{take_id}.flac",
        )

    @app.get(
        "/api/projects/{project_id}/peaks/{take_id}",
        dependencies=auth_deps,
        tags=["projects"],
    )
    def get_project_take_peaks(
        project_id: str,
        take_id: str,
        start_ms: float = Query(default=0.0, ge=0.0),
        end_ms: float | None = Query(default=None, ge=0.0),
        target_bins: int = Query(default=800, ge=16, le=16384),
    ) -> dict[str, Any]:
        """Return viewport-resolution waveform peaks JSON for a project's Layer 0 take."""
        from rubato.audio.peaks import (
            generate_peaks_for_audio_file,
            query_peaks_for_viewport,
            read_peak_pyramid,
        )

        try:
            bundle = library.get_project(project_id)
            project_dir = library.get_project_dir(project_id).resolve()
        except InvalidProjectIdError as exc:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
        except ProjectNotFoundError as exc:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc

        take = next((t for t in bundle.audio_meta.takes if t.take_id == take_id), None)
        if take is not None and take.peaks_path:
            raw_peaks = Path(take.peaks_path)
            peaks_cand = raw_peaks if raw_peaks.is_absolute() else (project_dir / raw_peaks)
        else:
            peaks_cand = project_dir / "audio" / "peaks" / f"{take_id}.peaks.bin"

        peaks_resolved = peaks_cand.resolve()
        try:
            peaks_resolved.relative_to(project_dir)
        except ValueError as exc:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Unsafe peaks path.",
            ) from exc

        if not peaks_resolved.is_file():
            # Generate peaks on demand if the FLAC exists
            flac_rel = (
                Path(take.file_path)
                if take is not None
                else Path("audio") / "takes" / f"{take_id}.flac"
            )
            flac_cand = (
                flac_rel if flac_rel.is_absolute() else (project_dir / flac_rel)
            ).resolve()
            try:
                flac_cand.relative_to(project_dir)
            except ValueError as exc:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Unsafe audio take path.",
                ) from exc
            if not flac_cand.is_file():
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail=f"Peaks and audio file not found for take '{take_id}'.",
                )
            generate_peaks_for_audio_file(flac_cand, peaks_resolved)

        pyramid = read_peak_pyramid(peaks_resolved)
        vp = query_peaks_for_viewport(
            pyramid,
            start_ms=start_ms,
            end_ms=end_ms,
            target_bins=target_bins,
        )
        out = vp.to_dict()
        out.update(
            {
                "takeId": take_id,
                "startMs": vp.start_ms,
                "endMs": vp.end_ms,
                "durationMs": round(pyramid.duration_ms, 2),
                "sampleRateHz": vp.sample_rate_hz,
                "samplesPerBin": vp.block_size,
                "binCount": len(vp.maxs),
                "min": vp.mins,
                "max": vp.maxs,
            }
        )
        return out

    # ------------------------------------------------------------------
    # Multi-Take Management (Activate, Rename/Update, Delete)
    # ------------------------------------------------------------------

    @app.put(
        "/api/projects/{project_id}/takes/{take_id}/activate",
        response_model=ProjectBundle,
        dependencies=auth_deps,
        tags=["projects"],
    )
    async def activate_project_take(project_id: str, take_id: str) -> ProjectBundle:
        """Set `take_id` as the active Layer 0 audio take on the project."""
        try:
            updated = library.activate_take(project_id, take_id)
        except InvalidProjectIdError as exc:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
        except (ProjectNotFoundError, TakeNotFoundError) as exc:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc

        await ws_hub.broadcast(
            project_id,
            "take_activated",
            {"takeId": take_id, "updatedAtIso": updated.manifest.updated_at_iso},
        )
        return updated

    @app.patch(
        "/api/projects/{project_id}/takes/{take_id}",
        response_model=ProjectBundle,
        dependencies=auth_deps,
        tags=["projects"],
    )
    async def update_project_take(
        project_id: str,
        take_id: str,
        req: TakeUpdateRequest,
    ) -> ProjectBundle:
        """Update a Layer 0 take's display label or deviceName."""
        try:
            updated = library.update_take(
                project_id,
                take_id,
                label=req.label,
                label_provided="label" in req.model_fields_set,
                device_name=req.device_name,
            )
        except InvalidProjectIdError as exc:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
        except (ProjectNotFoundError, TakeNotFoundError) as exc:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc

        await ws_hub.broadcast(
            project_id,
            "take_updated",
            {"takeId": take_id, "updatedAtIso": updated.manifest.updated_at_iso},
        )
        return updated

    @app.delete(
        "/api/projects/{project_id}/takes/{take_id}",
        response_model=ProjectBundle,
        dependencies=auth_deps,
        tags=["projects"],
    )
    async def delete_project_take(project_id: str, take_id: str) -> ProjectBundle:
        """Remove a Layer 0 take, unlink its unreferenced FLAC/peaks, and select next active."""
        try:
            updated = library.delete_take(project_id, take_id)
        except InvalidProjectIdError as exc:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
        except (ProjectNotFoundError, TakeNotFoundError) as exc:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc

        await ws_hub.broadcast(
            project_id,
            "take_deleted",
            {
                "takeId": take_id,
                "activeTakeId": updated.audio_meta.active_take_id,
                "updatedAtIso": updated.manifest.updated_at_iso,
            },
        )
        return updated

    @app.get(
        "/api/projects/{project_id}/commands",
        response_model=list[ProjectCommand],
        dependencies=auth_deps,
        tags=["projects"],
    )
    def list_commands(project_id: str) -> list[ProjectCommand]:
        try:
            return library.list_commands(project_id)
        except InvalidProjectIdError as exc:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
        except ProjectNotFoundError as exc:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc

    @app.post(
        "/api/projects/{project_id}/commands",
        response_model=ProjectCommand,
        status_code=status.HTTP_201_CREATED,
        dependencies=auth_deps,
        tags=["projects"],
    )
    async def append_command(project_id: str, command: ProjectCommand) -> ProjectCommand:
        try:
            saved = library.append_command(project_id, command)
        except InvalidProjectIdError as exc:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
        except ProjectNotFoundError as exc:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc

        await ws_hub.broadcast(
            project_id,
            "command_appended",
            {"commandId": saved.command_id, "commandType": saved.command_type},
        )
        return saved

    # ------------------------------------------------------------------
    # Named Version Snapshots & Measure/Note Pinning
    # ------------------------------------------------------------------

    @app.get(
        "/api/projects/{project_id}/snapshots",
        response_model=list[SnapshotSummary],
        dependencies=auth_deps,
        tags=["history"],
    )
    def get_project_snapshots(project_id: str) -> list[SnapshotSummary]:
        try:
            library.get_project(project_id)
            return list_snapshots(library.get_project_dir(project_id))
        except InvalidProjectIdError as exc:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
        except ProjectNotFoundError as exc:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc

    @app.post(
        "/api/projects/{project_id}/snapshots",
        response_model=VersionSnapshot,
        status_code=status.HTTP_201_CREATED,
        dependencies=auth_deps,
        tags=["history"],
    )
    def create_project_snapshot(
        project_id: str,
        req: SnapshotCreateRequest,
    ) -> VersionSnapshot:
        try:
            bundle = library.get_project(project_id)
            return create_snapshot(
                library.get_project_dir(project_id),
                bundle,
                name=req.name,
                description=req.description,
            )
        except InvalidProjectIdError as exc:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
        except ProjectNotFoundError as exc:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc

    @app.post(
        "/api/projects/{project_id}/snapshots/{snapshot_id}/restore",
        response_model=ProjectBundle,
        dependencies=auth_deps,
        tags=["history"],
    )
    async def restore_project_snapshot(project_id: str, snapshot_id: str) -> ProjectBundle:
        try:
            bundle = library.get_project(project_id)
            restored = restore_snapshot(library.get_project_dir(project_id), bundle, snapshot_id)
        except (InvalidProjectIdError, PscribeFormatError) as exc:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
        except (ProjectNotFoundError, SnapshotNotFoundError) as exc:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc

        await ws_hub.broadcast(
            project_id,
            "snapshot_restored",
            {"snapshotId": snapshot_id, "updatedAtIso": restored.manifest.updated_at_iso},
        )
        return restored

    @app.delete(
        "/api/projects/{project_id}/snapshots/{snapshot_id}",
        status_code=status.HTTP_204_NO_CONTENT,
        dependencies=auth_deps,
        tags=["history"],
    )
    def delete_project_snapshot(project_id: str, snapshot_id: str) -> Response:
        try:
            library.get_project(project_id)
            delete_snapshot(library.get_project_dir(project_id), snapshot_id)
        except (InvalidProjectIdError, PscribeFormatError) as exc:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
        except (ProjectNotFoundError, SnapshotNotFoundError) as exc:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
        return Response(status_code=status.HTTP_204_NO_CONTENT)

    @app.get(
        "/api/projects/{project_id}/pins",
        response_model=PinnedOverrides,
        dependencies=auth_deps,
        tags=["history"],
    )
    def get_project_pins(project_id: str) -> PinnedOverrides:
        try:
            return library.get_project(project_id).pinned_overrides
        except InvalidProjectIdError as exc:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
        except ProjectNotFoundError as exc:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc

    @app.put(
        "/api/projects/{project_id}/pins",
        response_model=ProjectBundle,
        dependencies=auth_deps,
        tags=["history"],
    )
    async def update_project_pins(project_id: str, req: PinsUpdateRequest) -> ProjectBundle:
        try:
            bundle = library.get_project(project_id)
            updated = apply_pins_update(library.get_project_dir(project_id), bundle, req)
        except InvalidProjectIdError as exc:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
        except ProjectNotFoundError as exc:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc

        await ws_hub.broadcast(
            project_id,
            "pins_updated",
            {"pinnedMeasures": updated.pinned_overrides.pinned_measure_numbers},
        )
        return updated

    # ------------------------------------------------------------------
    # WebSocket Project Event Hub (/ws/{project_id})
    # ------------------------------------------------------------------

    @app.websocket("/ws/{project_id}")
    async def project_ws(
        websocket: WebSocket,
        project_id: str,
        token: Annotated[str | None, Query()] = None,
    ) -> None:
        if cfg.auth_enabled:
            header_tok = _extract_bearer_token(websocket.headers.get("authorization"))
            candidate = header_tok or token
            if not candidate or not secrets.compare_digest(candidate, cfg.auth_token):
                await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
                return

        await ws_hub.connect(project_id, websocket)
        await ws_hub.broadcast(project_id, "connected", {"projectId": project_id})
        try:
            while True:
                msg = await websocket.receive_json()
                msg_type = msg.get("type") if isinstance(msg, dict) else None
                if msg_type == "ping":
                    await websocket.send_json({"event": "pong", "projectId": project_id})
                else:
                    await ws_hub.broadcast(
                        project_id,
                        str(msg_type or "client_event"),
                        msg if isinstance(msg, dict) else {"value": msg},
                    )
        except WebSocketDisconnect:
            await ws_hub.disconnect(project_id, websocket)
        except Exception:
            await ws_hub.disconnect(project_id, websocket)

    # ------------------------------------------------------------------
    # Clean Router Extension Points for Audio & ML Sub-Modules
    # ------------------------------------------------------------------

    if mount_extensions:
        _mount_optional_router(app, "rubato.audio.router", "/api/audio", auth_deps, mounted_routers)
        _mount_optional_router(app, "rubato.ml.router", "/api/ml", auth_deps, mounted_routers)
        _mount_optional_router(
            app, "rubato.musicality.router", "/api/musicality", auth_deps, mounted_routers
        )
        _mount_optional_router(
            app, "rubato.export.router", "/api/projects", auth_deps, mounted_routers
        )
        _mount_optional_router(
            app, "rubato.copilot.router", "/api/copilot", auth_deps, mounted_routers
        )

    # ------------------------------------------------------------------
    # Standalone Zero-HMR Static Frontend Serving (RUBATO_SERVE_STATIC=1)
    # ------------------------------------------------------------------

    static_enabled = (
        serve_static
        if serve_static is not None
        else os.environ.get("RUBATO_SERVE_STATIC", "").strip().lower()
        in {"1", "true", "yes", "on"}
    )
    if static_enabled:
        dist_env = os.environ.get("RUBATO_FRONTEND_DIST")
        dist_dir = (
            frontend_dist_dir
            if frontend_dist_dir is not None
            else (
                Path(dist_env).expanduser()
                if dist_env
                else Path(__file__).resolve().parents[3] / "frontend" / "dist"
            )
        ).resolve()
        index_html_path = dist_dir / "index.html"
        if index_html_path.is_file():
            assets_dir = dist_dir / "assets"
            if assets_dir.is_dir():
                app.mount("/assets", StaticFiles(directory=str(assets_dir)), name="assets")

            def _render_index_with_token() -> HTMLResponse:
                html = index_html_path.read_text(encoding="utf-8")
                if cfg.auth_enabled:
                    tok_js = json.dumps(cfg.auth_token)
                    snippet = f"<script>window.__RUBATO_TOKEN__={tok_js};</script>"
                    if "</head>" in html:
                        html = html.replace("</head>", f"  {snippet}\n</head>", 1)
                    else:
                        html = f"{snippet}\n{html}"
                return HTMLResponse(
                    content=html,
                    headers={"Cache-Control": "no-store"},
                )

            @app.get("/", include_in_schema=False)
            def serve_index_root() -> HTMLResponse:
                return _render_index_with_token()

            @app.get("/{full_path:path}", include_in_schema=False)
            def serve_static_or_spa(full_path: str) -> Response:
                if (
                    full_path == "api"
                    or full_path.startswith("api/")
                    or full_path == "ws"
                    or full_path.startswith("ws/")
                ):
                    raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Not found")
                candidate = (dist_dir / full_path).resolve()
                try:
                    candidate.relative_to(dist_dir)
                except ValueError as exc:
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid static path."
                    ) from exc
                if candidate.is_file():
                    return FileResponse(candidate)
                return _render_index_with_token()

    return app


class _LazyASGIApp:
    """Lazy ASGI entrypoint for `uvicorn rubato.api.app:app` without import-time I/O."""

    def __init__(self) -> None:
        self._app: FastAPI | None = None

    def _ensure(self) -> FastAPI:
        if self._app is None:
            self._app = create_app()
        return self._app

    async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
        await self._ensure()(scope, receive, send)


app = _LazyASGIApp()
