"""Safe allowlisted dependency & local AI model probe + async auto-installer.

Strictly allowlisted to three approved targets (`transkun_v2`, `basic_pitch_onnx`,
`ollama_model`) and requires explicit user approval (`approve=True`) before any
network download or venv package installation runs. Never invokes arbitrary shell
commands and never modifies system Python outside Rubato's own virtual environment.
"""

from __future__ import annotations

import importlib
import importlib.util
import json
import platform
import re
import shutil
import subprocess
import sys
import threading
import uuid
from collections.abc import Callable
from pathlib import Path
from typing import Any, Literal

import httpx
from pydantic import Field

from rubato.schema import RubatoModel
from rubato.storage.pscribe import utc_now_iso

ALLOWED_INSTALL_IDS: frozenset[str] = frozenset(
    {"transkun_v2", "basic_pitch_onnx", "demucs_stems", "ollama_model"}
)
OLLAMA_MODEL_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,119}$")
MAX_LOG_LINES = 200
PYTORCH_CPU_INDEX_URL = "https://download.pytorch.org/whl/cpu"


class DependencyInstallError(ValueError):
    """Raised when an install request fails validation or approval checks."""


class DependencyJobNotFoundError(KeyError):
    """Raised when a requested install job ID does not exist."""


class DependencyStatus(RubatoModel):
    id: str
    name: str
    category: Literal["transcription", "audio", "llm"]
    recommended: bool
    installed: bool
    can_auto_install: bool
    approx_size_mb: float
    license: str
    description: str
    status_text: str
    manual_hint: str | None = None
    endpoint_url: str | None = None
    installed_models: list[str] = Field(default_factory=list)


class DependencyProbeResponse(RubatoModel):
    all_recommended_ready: bool
    dependencies: list[DependencyStatus]


class DependencyInstallRequest(RubatoModel):
    dependency_id: str
    approve: bool = False
    model_name: str | None = None
    endpoint_url: str | None = None


class DependencyInstallJob(RubatoModel):
    job_id: str
    dependency_id: str
    status: Literal["queued", "running", "succeeded", "failed"]
    progress_pct: float = Field(default=0.0, ge=0.0, le=100.0)
    stage: str = "Queued"
    logs: list[str] = Field(default_factory=list)
    error: str | None = None
    started_at_iso: str
    finished_at_iso: str | None = None


def _ffmpeg_manual_hint() -> str:
    sys_name = platform.system().lower()
    if sys_name == "darwin":
        return "brew install ffmpeg"
    if sys_name == "windows":
        return "winget install Gyan.FFmpeg"
    return "sudo pacman -S ffmpeg   # or: sudo apt install ffmpeg"


def _resolve_ollama_endpoint(override: str | None = None) -> tuple[str, bool]:
    """Return `(endpoint_url, is_explicitly_configured)` for Ollama probing."""
    if override and override.strip():
        return override.strip().rstrip("/"), True
    try:
        from rubato.copilot.providers import get_copilot_client

        cfg = get_copilot_client().state.settings
        if cfg.provider == "ollama" and cfg.endpoint_url:
            return cfg.endpoint_url.strip().rstrip("/"), True
    except Exception:
        pass
    return "http://127.0.0.1:11434", False


def _probe_ollama_tags(
    endpoint_url: str,
    transport: httpx.BaseTransport | None = None,
) -> tuple[bool, list[str], str]:
    """Fast 1.5s probe against Ollama `/api/tags`."""
    kwargs: dict[str, Any] = {
        "timeout": httpx.Timeout(connect=1.0, read=1.5, write=1.5, pool=1.0),
    }
    if transport is not None:
        kwargs["transport"] = transport
    try:
        with httpx.Client(**kwargs) as client:
            resp = client.get(f"{endpoint_url}/api/tags")
            resp.raise_for_status()
            raw = resp.json().get("models", [])
            models = [
                str(m.get("name")) for m in raw if isinstance(m, dict) and m.get("name")
            ]
            return True, models, f"Connected ({len(models)} model(s) ready)"
    except Exception:
        return False, [], "Not reachable locally"


class DependencyInstallerManager:
    """Probes host dependencies and executes strictly allowlisted background installs."""

    def __init__(
        self,
        *,
        http_transport: httpx.BaseTransport | None = None,
        subprocess_runner: Callable[[list[str], Callable[[str], None]], int] | None = None,
        basic_pitch_downloader: Callable[..., Path | Any] | None = None,
        transkun_available_fn: Callable[[], bool] | None = None,
        basic_pitch_available_fn: Callable[[], bool] | None = None,
        demucs_available_fn: Callable[[], bool] | None = None,
        ffmpeg_which_fn: Callable[[str], str | None] | None = None,
    ) -> None:
        self._lock = threading.Lock()
        self._jobs: dict[str, DependencyInstallJob] = {}
        self._http_transport = http_transport
        self._subprocess_runner = subprocess_runner
        self._basic_pitch_downloader = basic_pitch_downloader
        self._transkun_available_fn = transkun_available_fn
        self._basic_pitch_available_fn = basic_pitch_available_fn
        self._demucs_available_fn = demucs_available_fn
        self._ffmpeg_which_fn = ffmpeg_which_fn or shutil.which

    def _is_transkun_available(self) -> bool:
        if self._transkun_available_fn is not None:
            return self._transkun_available_fn()
        try:
            from rubato.ml.providers.transkun_v2 import TranskunV2Provider

            return bool(TranskunV2Provider().is_available())
        except Exception:
            return False

    def _is_basic_pitch_available(self) -> bool:
        if self._basic_pitch_available_fn is not None:
            return self._basic_pitch_available_fn()
        try:
            from rubato.ml.providers.basic_pitch import BasicPitchProvider

            return bool(BasicPitchProvider().is_available())
        except Exception:
            return False

    def _is_demucs_available(self) -> bool:
        if self._demucs_available_fn is not None:
            return self._demucs_available_fn()
        try:
            from rubato.ml.stems import is_demucs_available

            return bool(is_demucs_available())
        except Exception:
            return False

    def probe(self) -> DependencyProbeResponse:
        """Probe current availability of transcription engines, ffmpeg, and optional Ollama."""
        transkun_ok = self._is_transkun_available()
        bp_ok = self._is_basic_pitch_available()
        demucs_ok = self._is_demucs_available()
        ffmpeg_path = self._ffmpeg_which_fn("ffmpeg")
        ffmpeg_ok = bool(ffmpeg_path)

        ollama_url, _explicit = _resolve_ollama_endpoint()
        ollama_reachable, ollama_models, ollama_status = _probe_ollama_tags(
            ollama_url, transport=self._http_transport
        )

        deps: list[DependencyStatus] = [
            DependencyStatus(
                id="transkun_v2",
                name="Transkun V2 (SOTA Local Piano AMT)",
                category="transcription",
                recommended=True,
                installed=transkun_ok,
                can_auto_install=True,
                approx_size_mb=286.0,
                license="MIT code · MAESTRO CC BY-NC-SA 4.0 weights",
                description=(
                    "ISMIR 2024 polyphonic piano transcription engine with Semi-CRF decoding, "
                    "velocities, and sustain pedal detection (CPU-only PyTorch + 56 MB checkpoint)."
                ),
                status_text="Installed & ready" if transkun_ok else "Not installed",
                manual_hint=(
                    "uv pip install --extra-index-url https://download.pytorch.org/whl/cpu "
                    "torch torchaudio transkun"
                ),
            ),
            DependencyStatus(
                id="basic_pitch_onnx",
                name="Basic Pitch ONNX (Fast Fallback AMT)",
                category="transcription",
                recommended=True,
                installed=bp_ok,
                can_auto_install=True,
                approx_size_mb=1.9,
                license="Apache-2.0 (Commercial-Clean)",
                description=(
                    "Lightweight Spotify Basic Pitch ONNX neural model for fast commercial-clean "
                    "polyphonic piano transcription."
                ),
                status_text="Cached & verified" if bp_ok else "Not downloaded",
            ),
            DependencyStatus(
                id="ffmpeg",
                name="FFmpeg Audio Codec Toolkit",
                category="audio",
                recommended=True,
                installed=ffmpeg_ok,
                can_auto_install=False,
                approx_size_mb=35.0,
                license="LGPL / System Binary",
                description=(
                    "Enables MP3/M4A/OGG audio file import, 320 kbps MP3 mixdown export, and "
                    "pitch-preserving offline slowed practice bounce."
                ),
                status_text=f"Installed ({ffmpeg_path})" if ffmpeg_ok else "Not found on PATH",
                manual_hint=_ffmpeg_manual_hint(),
            ),
            DependencyStatus(
                id="demucs_stems",
                name="Demucs v4 Stem Separation (Band / OST → Piano)",
                category="audio",
                recommended=False,
                installed=demucs_ok,
                can_auto_install=True,
                approx_size_mb=95.0,
                license="MIT (Meta Research Demucs)",
                description=(
                    "Optional neural 4-stem separation (htdemucs) that strips drums and isolates "
                    "bass & lead stems before transcribing rock/game OSTs into playable piano "
                    "arrangements. Built-in HPSS fallback works without it."
                ),
                status_text=(
                    "Installed & ready"
                    if demucs_ok
                    else "Optional — using built-in HPSS fallback"
                ),
                manual_hint=(
                    "uv pip install --extra-index-url https://download.pytorch.org/whl/cpu demucs"
                ),
            ),
            DependencyStatus(
                id="ollama_llm",
                name="Local / Tailscale Ollama LLM (Optional Copilot)",
                category="llm",
                recommended=False,
                installed=ollama_reachable and len(ollama_models) > 0,
                can_auto_install=ollama_reachable,
                approx_size_mb=4700.0,
                license="MIT (Ollama) · Model-dependent",
                description=(
                    "Optional Stage 3 Musicality Copilot LLM for high-level phrasing, chords, "
                    "and natural-language edits. Core Studio works 100% offline without it."
                ),
                status_text=(
                    f"{ollama_status} at {ollama_url}"
                    if ollama_reachable
                    else f"Optional — Ollama not running at {ollama_url}"
                ),
                manual_hint=(
                    "Install Ollama from https://ollama.com or point Settings to a LAN/Tailscale "
                    "Ollama host (e.g. http://gpu-host.tailnet.ts.net:11434)."
                ),
                endpoint_url=ollama_url,
                installed_models=ollama_models[:20],
            ),
        ]

        all_recommended = all(d.installed for d in deps if d.recommended)
        return DependencyProbeResponse(
            all_recommended_ready=all_recommended,
            dependencies=deps,
        )

    def get_job(self, job_id: str) -> DependencyInstallJob:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                raise DependencyJobNotFoundError(f"Unknown install job: {job_id}")
            return job.model_copy(deep=True)

    def _update_job(
        self,
        job_id: str,
        *,
        status: Literal["queued", "running", "succeeded", "failed"] | None = None,
        progress_pct: float | None = None,
        stage: str | None = None,
        log_line: str | None = None,
        error: str | None = None,
        finished: bool = False,
    ) -> None:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                return
            logs = list(job.logs)
            if log_line:
                logs.append(log_line[:400])
                if len(logs) > MAX_LOG_LINES:
                    logs = logs[-MAX_LOG_LINES:]
            updates: dict[str, Any] = {"logs": logs}
            if status is not None:
                updates["status"] = status
            if progress_pct is not None:
                updates["progress_pct"] = round(max(0.0, min(100.0, progress_pct)), 1)
            if stage is not None:
                updates["stage"] = stage
            if error is not None:
                updates["error"] = error
            if finished:
                updates["finished_at_iso"] = utc_now_iso()
            self._jobs[job_id] = job.model_copy(update=updates)

    def start_install(self, req: DependencyInstallRequest) -> DependencyInstallJob:
        """Validate explicit user approval & allowlist, then start background installation."""
        if not req.approve:
            raise DependencyInstallError(
                "Explicit user approval (approve=true) is required before installing dependencies."
            )
        if req.dependency_id not in ALLOWED_INSTALL_IDS:
            raise DependencyInstallError(
                f"Dependency {req.dependency_id!r} is not in the safe auto-install allowlist "
                f"({sorted(ALLOWED_INSTALL_IDS)})."
            )

        model_name = (req.model_name or "qwen2.5:14b").strip()
        if req.dependency_id == "ollama_model" and not OLLAMA_MODEL_RE.match(model_name):
            raise DependencyInstallError(f"Invalid Ollama model tag: {model_name!r}")

        # Reuse already running job for the same dependency ID
        with self._lock:
            for existing in self._jobs.values():
                if (
                    existing.dependency_id == req.dependency_id
                    and existing.status in ("queued", "running")
                ):
                    return existing.model_copy(deep=True)

            job_id = f"dep_{uuid.uuid4().hex[:10]}"
            job = DependencyInstallJob(
                job_id=job_id,
                dependency_id=req.dependency_id,
                status="queued",
                progress_pct=0.0,
                stage="Queued for installation",
                logs=[f"Approved auto-install for {req.dependency_id}"],
                started_at_iso=utc_now_iso(),
            )
            self._jobs[job_id] = job

        thread = threading.Thread(
            target=self._run_job,
            args=(job_id, req.dependency_id, model_name, req.endpoint_url),
            name=f"rubato-dep-{job_id}",
            daemon=True,
        )
        thread.start()
        return job.model_copy(deep=True)

    def _run_job(
        self,
        job_id: str,
        dependency_id: str,
        model_name: str,
        endpoint_override: str | None,
    ) -> None:
        self._update_job(job_id, status="running", progress_pct=5.0, stage="Starting...")
        try:
            if dependency_id == "basic_pitch_onnx":
                self._install_basic_pitch(job_id)
            elif dependency_id == "transkun_v2":
                self._install_transkun_v2(job_id)
            elif dependency_id == "demucs_stems":
                self._install_demucs_stems(job_id)
            elif dependency_id == "ollama_model":
                self._install_ollama_model(job_id, model_name, endpoint_override)
            else:
                raise DependencyInstallError(f"Unsupported dependency: {dependency_id}")

            self._update_job(
                job_id,
                status="succeeded",
                progress_pct=100.0,
                stage="Installed and verified",
                log_line=f"{dependency_id} installation completed cleanly.",
                finished=True,
            )
        except Exception as exc:
            self._update_job(
                job_id,
                status="failed",
                stage="Installation failed",
                error=str(exc),
                log_line=f"ERROR: {exc}",
                finished=True,
            )

    def _install_basic_pitch(self, job_id: str) -> None:
        self._update_job(
            job_id,
            progress_pct=10.0,
            stage="Downloading Basic Pitch ONNX (Apache-2.0)",
            log_line="Fetching Spotify Basic Pitch ONNX weights into ~/.cache/rubato/models/...",
        )

        def _on_progress(
            downloaded: int,
            total: int | None = None,
            message: str = "",
        ) -> None:
            if total is not None and total > 0:
                pct = 10.0 + 82.0 * min(1.0, downloaded / float(total))
                self._update_job(
                    job_id,
                    progress_pct=pct,
                    stage=f"Downloading Basic Pitch ONNX ({downloaded // 1024} KB)",
                )
            elif message:
                self._update_job(
                    job_id,
                    stage=message,
                )

        if self._basic_pitch_downloader is not None:
            self._basic_pitch_downloader(_on_progress)
        else:
            from rubato.ml.weights import get_weight_manager

            wm = get_weight_manager()
            wm.download_artifact("basic_pitch_onnx", progress_cb=_on_progress)

        self._update_job(
            job_id,
            progress_pct=95.0,
            stage="Verifying SHA-256 & ONNX availability",
            log_line="Verified Basic Pitch ONNX artifact.",
        )

    def _run_subprocess(self, cmd: list[str], on_line: Callable[[str], None]) -> int:
        if self._subprocess_runner is not None:
            return self._subprocess_runner(cmd, on_line)

        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            bufsize=1,
        )
        assert proc.stdout is not None
        for raw_line in proc.stdout:
            line = raw_line.strip()
            if line:
                on_line(line)
        return proc.wait()

    def _install_transkun_v2(self, job_id: str) -> None:
        uv_bin = shutil.which("uv")
        if uv_bin:
            cmd = [
                uv_bin,
                "pip",
                "install",
                "--python",
                sys.executable,
                "--extra-index-url",
                PYTORCH_CPU_INDEX_URL,
                "torch",
                "torchaudio",
                "transkun",
            ]
        else:
            cmd = [
                sys.executable,
                "-m",
                "pip",
                "install",
                "--extra-index-url",
                PYTORCH_CPU_INDEX_URL,
                "torch",
                "torchaudio",
                "transkun",
            ]

        self._update_job(
            job_id,
            progress_pct=12.0,
            stage="Installing Transkun V2 & CPU-only PyTorch into Rubato venv",
            log_line=f"Running venv-isolated install: {' '.join(cmd)}",
        )

        lines_seen = 0

        def _on_line(line: str) -> None:
            nonlocal lines_seen
            lines_seen += 1
            pct = min(88.0, 15.0 + lines_seen * 2.5)
            stage = "Downloading CPU wheels..."
            lower = line.lower()
            if "installed" in lower or "unpacking" in lower:
                stage = "Installing packages into Rubato venv..."
                pct = max(pct, 75.0)
            self._update_job(job_id, progress_pct=pct, stage=stage, log_line=line)

        rc = self._run_subprocess(cmd, _on_line)
        if rc != 0:
            raise RuntimeError(f"Transkun V2 installer exited with code {rc}")

        self._update_job(
            job_id,
            progress_pct=94.0,
            stage="Verifying Transkun V2 availability",
            log_line="Refreshing Python import caches & verifying TranskunV2Provider...",
        )
        importlib.invalidate_caches()
        if not self._is_transkun_available():
            raise RuntimeError(
                "Packages installed, but TranskunV2Provider still reports unavailable."
            )

    def _install_demucs_stems(self, job_id: str) -> None:
        torch_already_installed = importlib.util.find_spec("torch") is not None
        uv_bin = shutil.which("uv")
        pkgs = ["demucs"] if torch_already_installed else ["torch", "torchaudio", "demucs"]
        if uv_bin:
            # uv pip install preserves existing CPU torch by default (no --upgrade flag)
            cmd = [
                uv_bin,
                "pip",
                "install",
                "--python",
                sys.executable,
                "--extra-index-url",
                PYTORCH_CPU_INDEX_URL,
                *pkgs,
            ]
        else:
            cmd = [
                sys.executable,
                "-m",
                "pip",
                "install",
                "--upgrade-strategy",
                "only-if-needed",
                "--extra-index-url",
                PYTORCH_CPU_INDEX_URL,
                *pkgs,
            ]

        self._update_job(
            job_id,
            progress_pct=12.0,
            stage="Installing Demucs v4 stem separator into Rubato venv",
            log_line=(
                f"Running venv-isolated install (preserve CPU torch={torch_already_installed}): "
                f"{' '.join(cmd)}"
            ),
        )

        lines_seen = 0

        def _on_line(line: str) -> None:
            nonlocal lines_seen
            lines_seen += 1
            pct = min(88.0, 15.0 + lines_seen * 2.5)
            stage = "Downloading Demucs packages..."
            lower = line.lower()
            if "installed" in lower or "unpacking" in lower:
                stage = "Installing Demucs into Rubato venv..."
                pct = max(pct, 75.0)
            self._update_job(job_id, progress_pct=pct, stage=stage, log_line=line)

        rc = self._run_subprocess(cmd, _on_line)
        if rc != 0:
            raise RuntimeError(f"Demucs installer exited with code {rc}")

        self._update_job(
            job_id,
            progress_pct=94.0,
            stage="Verifying Demucs availability",
            log_line="Refreshing Python import caches & verifying demucs_stems...",
        )
        importlib.invalidate_caches()
        if not self._is_demucs_available():
            raise RuntimeError("Packages installed, but Demucs still reports unavailable.")

    def _install_ollama_model(
        self,
        job_id: str,
        model_name: str,
        endpoint_override: str | None,
    ) -> None:
        endpoint, _ = _resolve_ollama_endpoint(endpoint_override)
        self._update_job(
            job_id,
            progress_pct=8.0,
            stage=f"Pulling Ollama model '{model_name}'",
            log_line=f"POST {endpoint}/api/pull (model={model_name})",
        )

        kwargs: dict[str, Any] = {
            "timeout": httpx.Timeout(connect=8.0, read=600.0, write=15.0, pool=8.0),
        }
        if self._http_transport is not None:
            kwargs["transport"] = self._http_transport

        with (
            httpx.Client(**kwargs) as client,
            client.stream(
                "POST",
                f"{endpoint}/api/pull",
                json={"name": model_name, "stream": True},
            ) as resp,
        ):
            resp.raise_for_status()
            for raw_line in resp.iter_lines():
                line = raw_line.strip()
                if not line:
                    continue
                try:
                    chunk = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if "error" in chunk:
                    raise RuntimeError(str(chunk["error"]))
                status_msg = str(chunk.get("status") or "Pulling...")
                total = chunk.get("total")
                completed = chunk.get("completed")
                pct: float | None = None
                if isinstance(total, (int, float)) and total > 0 and isinstance(
                    completed, (int, float)
                ):
                    pct = 10.0 + 88.0 * min(1.0, float(completed) / float(total))
                self._update_job(
                    job_id,
                    progress_pct=pct,
                    stage=f"Ollama: {status_msg}",
                    log_line=status_msg,
                )
