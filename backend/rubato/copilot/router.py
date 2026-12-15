"""FastAPI sub-router for Optional Stage 3 LLM / Multimodal Musicality Copilot.

Endpoints (mounted under ``/api`` by ``rubato.api.app``):
  - ``GET  /api/copilot/config``
  - ``PUT  /api/copilot/config``
  - ``POST /api/copilot/test-connection``
  - ``POST /api/projects/{project_id}/copilot/polish``
  - ``POST /api/projects/{project_id}/copilot/ask``
"""

from __future__ import annotations

import asyncio
import os
import tempfile
from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import Field

from rubato.schema import CopilotSettings, RubatoModel
from rubato.storage import InvalidProjectIdError, ProjectLibrary, ProjectNotFoundError

from .patch_validator import ALLOWED_SCOPES, normalize_scope
from .providers import CopilotDisabledError, get_copilot_client

router = APIRouter(prefix="/api", tags=["copilot"])

COPILOT_SETTINGS_FILENAME = ".rubato-copilot-settings.json"


def load_persisted_copilot_settings(data_dir: Path) -> CopilotSettings | None:
    """Load persisted non-secret Copilot settings from `data_dir`, if present."""
    path = Path(data_dir) / COPILOT_SETTINGS_FILENAME
    if not path.is_file():
        return None
    try:
        return CopilotSettings.model_validate_json(path.read_text(encoding="utf-8"))
    except Exception:
        return None


def save_persisted_copilot_settings(data_dir: Path, settings: CopilotSettings) -> None:
    """Atomically persist non-secret Copilot settings (never stores runtime API keys)."""
    target_dir = Path(data_dir)
    target_dir.mkdir(parents=True, exist_ok=True)
    dst = target_dir / COPILOT_SETTINGS_FILENAME
    payload = settings.model_dump_json(by_alias=True, indent=2) + "\n"
    fd, tmp_name = tempfile.mkstemp(prefix=".copilot_cfg_", suffix=".tmp", dir=str(target_dir))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(payload)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_name, dst)
    except Exception:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)
        raise


class CopilotConfigUpdateRequest(RubatoModel):
    settings: CopilotSettings
    api_key: str | None = Field(
        default=None, description="Optional runtime API key (stored in memory only, never echoed)."
    )


class CopilotPolishRequest(RubatoModel):
    allowed_scopes: list[str] | None = None
    include_audio_excerpt: bool = False
    preserve_played_pitches: bool = True
    start_measure: int | None = Field(default=None, ge=1)
    end_measure: int | None = Field(default=None, ge=1)


class CopilotAskRequest(RubatoModel):
    prompt: str = Field(min_length=1, max_length=2000)
    allowed_scopes: list[str] | None = None
    include_audio_excerpt: bool = False
    preserve_played_pitches: bool = True
    start_measure: int | None = Field(default=None, ge=1)
    end_measure: int | None = Field(default=None, ge=1)


def _resolve_allowed_scopes(requested: list[str] | None) -> set[str]:
    if not requested:
        return set(ALLOWED_SCOPES)
    normalized = {s for item in requested if (s := normalize_scope(item)) in ALLOWED_SCOPES}
    return normalized if normalized else set(ALLOWED_SCOPES)


def _get_library(request: Request) -> ProjectLibrary:
    lib = getattr(request.app.state, "library", None)
    if lib is None:
        raise HTTPException(
            status_code=500, detail="ProjectLibrary is not configured on app state."
        )
    return lib


def _resolve_audio_excerpt(project_dir: Path, bundle: Any) -> Path | None:
    if not bundle.audio_meta.takes:
        return None
    active_id = bundle.audio_meta.active_take_id
    take = next((t for t in bundle.audio_meta.takes if t.take_id == active_id), None)
    if take is None:
        take = bundle.audio_meta.takes[-1]
    p = Path(take.file_path)
    resolved = p if p.is_absolute() else (project_dir / p)
    return resolved if resolved.is_file() else None


@router.get("/copilot/config")
def get_copilot_config() -> dict[str, Any]:
    """Return current Copilot configuration (strictly disabled by default; never echoes API key)."""
    return get_copilot_client().state.to_public_dict()


@router.put("/copilot/config")
def update_copilot_config(req: CopilotConfigUpdateRequest, request: Request) -> dict[str, Any]:
    """Update optional Copilot provider settings (Tailscale Ollama, Gemini, Claude, OpenAI)."""
    client = get_copilot_client()
    client.state.settings = req.settings
    if req.api_key is not None:
        client.state.runtime_api_key = req.api_key or None

    # Keep app.state.settings.copilot in sync if present
    app_settings = getattr(request.app.state, "settings", None)
    if app_settings is not None:
        app_settings.copilot = req.settings

    # Persist non-secret settings into the active library data_dir so they survive restarts
    lib = getattr(request.app.state, "library", None)
    if lib is not None:
        save_persisted_copilot_settings(lib.data_dir, req.settings)

    return client.state.to_public_dict()


@router.post("/copilot/test-connection")
async def test_copilot_connection() -> dict[str, Any]:
    """Probe the configured Copilot LLM endpoint (makes zero network calls if disabled)."""
    client = get_copilot_client()
    return await asyncio.to_thread(client.test_connection)


@router.get("/copilot/models")
async def list_copilot_models(
    provider: str | None = Query(default=None),
    endpoint_url: str | None = Query(default=None, alias="endpointUrl"),
) -> dict[str, Any]:
    """List models from LAN/Tailscale Ollama or OpenAI-compatible hosts (0 calls if disabled)."""
    client = get_copilot_client()
    return await asyncio.to_thread(
        client.list_models,
        provider_override=provider,
        endpoint_override=endpoint_url,
    )


@router.post("/projects/{project_id}/copilot/polish")
async def copilot_polish_project(
    project_id: str,
    req: CopilotPolishRequest,
    request: Request,
) -> dict[str, Any]:
    """Request reviewable musicality polish diff patches for a project."""
    library = _get_library(request)
    try:
        bundle = library.get_project(project_id)
        project_dir = library.get_project_dir(project_id)
    except InvalidProjectIdError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except ProjectNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc

    scopes = _resolve_allowed_scopes(req.allowed_scopes)
    client = get_copilot_client()
    audio_path = (
        _resolve_audio_excerpt(project_dir, bundle)
        if (req.include_audio_excerpt and client.state.settings.allow_audio_excerpts)
        else None
    )

    try:
        res = await asyncio.to_thread(
            client.suggest_refinements,
            bundle.score,
            bundle.musicality,
            user_prompt=None,
            audio_excerpt_path=audio_path,
            allowed_scopes=scopes,
            preserve_played_pitches=req.preserve_played_pitches,
            start_measure=req.start_measure,
            end_measure=req.end_measure,
        )
    except CopilotDisabledError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Copilot provider error: {exc}") from exc

    return {
        "suggestions": [s.model_dump(by_alias=True, exclude_none=True) for s in res.suggestions],
        "rejectedReasons": res.rejected_reasons,
    }


@router.post("/projects/{project_id}/copilot/ask")
async def copilot_ask_project(
    project_id: str,
    req: CopilotAskRequest,
    request: Request,
) -> dict[str, Any]:
    """Execute a natural-language musicality edit request emitting reviewable diff patches only."""
    library = _get_library(request)
    try:
        bundle = library.get_project(project_id)
        project_dir = library.get_project_dir(project_id)
    except InvalidProjectIdError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except ProjectNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc

    scopes = _resolve_allowed_scopes(req.allowed_scopes)
    client = get_copilot_client()
    audio_path = (
        _resolve_audio_excerpt(project_dir, bundle)
        if (req.include_audio_excerpt and client.state.settings.allow_audio_excerpts)
        else None
    )

    try:
        res = await asyncio.to_thread(
            client.suggest_refinements,
            bundle.score,
            bundle.musicality,
            user_prompt=req.prompt,
            audio_excerpt_path=audio_path,
            allowed_scopes=scopes,
            preserve_played_pitches=req.preserve_played_pitches,
            start_measure=req.start_measure,
            end_measure=req.end_measure,
        )
    except CopilotDisabledError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Copilot provider error: {exc}") from exc

    return {
        "suggestions": [s.model_dump(by_alias=True, exclude_none=True) for s in res.suggestions],
        "rejectedReasons": res.rejected_reasons,
    }
