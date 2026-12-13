"""Local ML model weight cache, downloader & SHA-256 verifier.

All pretrained weights live outside the git repository under
``~/.cache/rubato/models/`` (or ``$RUBATO_MODEL_CACHE_DIR``). Large binaries are
never committed to git. Every artifact carries transparent license metadata so
users know whether a weight pack is commercial-clean (Apache-2.0 Basic Pitch)
or subject to the MAESTRO CC BY-NC-SA 4.0 research/personal caveat (Transkun V2).
"""

from __future__ import annotations

import hashlib
import importlib.resources
import os
import shutil
import tempfile
import urllib.request
from collections.abc import Callable
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

WeightProgressCallback = Callable[[int, int | None, str], None]


@dataclass(frozen=True, slots=True)
class ModelArtifactSpec:
    """Metadata describing a downloadable, package-bundled, or exportable model weight file."""

    artifact_id: str
    provider_id: str
    filename: str
    description: str
    license_id: str
    commercial_clean: bool
    approx_size_mb: float
    download_url: str | None = None
    expected_sha256: str | None = None
    package_resource: tuple[str, str] | None = None


@dataclass(frozen=True, slots=True)
class ModelArtifactStatus:
    """On-disk verification status for a single model artifact."""

    artifact_id: str
    provider_id: str
    filename: str
    local_path: str
    cached: bool
    size_bytes: int
    expected_sha256: str | None
    actual_sha256: str | None
    verified: bool
    license_id: str
    commercial_clean: bool
    download_url: str | None
    description: str

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


DEFAULT_MODEL_ARTIFACTS: dict[str, ModelArtifactSpec] = {
    "transkun_v2_checkpoint": ModelArtifactSpec(
        artifact_id="transkun_v2_checkpoint",
        provider_id="local_transkun_v2",
        filename="2.0.pt",
        description=(
            "Transkun V2 (ISMIR 2024) official pretrained PyTorch checkpoint "
            "(Non-Hierarchical Transformer + Neural Semi-CRF + CC64 sustain pedal head, "
            "bundled with the official `transkun` package)."
        ),
        license_id="Code: MIT; Pretrained MAESTRO v3 weights: CC BY-NC-SA 4.0",
        commercial_clean=False,
        approx_size_mb=53.8,
        download_url=None,
        expected_sha256=None,
        package_resource=("transkun", "pretrained/2.0.pt"),
    ),
    "transkun_v2_forward": ModelArtifactSpec(
        artifact_id="transkun_v2_forward",
        provider_id="local_transkun_v2",
        filename="transkun-v2-forward.onnx",
        description=(
            "Optional locally-exported Transkun V2 ONNX encoder graph "
            "(generate via export_transkun_to_onnx() if ONNX Runtime execution is preferred)."
        ),
        license_id="Code: MIT; Pretrained MAESTRO v3 weights: CC BY-NC-SA 4.0",
        commercial_clean=False,
        approx_size_mb=53.0,
        download_url=None,
        expected_sha256=None,
    ),
    "transkun_v2_heads": ModelArtifactSpec(
        artifact_id="transkun_v2_heads",
        provider_id="local_transkun_v2",
        filename="transkun-v2-heads.onnx",
        description=(
            "Optional locally-exported Transkun V2 ONNX Neural Semi-CRF interval, "
            "velocity & CC64 sustain pedal heads."
        ),
        license_id="Code: MIT; Pretrained MAESTRO v3 weights: CC BY-NC-SA 4.0",
        commercial_clean=False,
        approx_size_mb=3.4,
        download_url=None,
        expected_sha256=None,
    ),
    "basic_pitch_onnx": ModelArtifactSpec(
        artifact_id="basic_pitch_onnx",
        provider_id="local_basic_pitch",
        filename="basic-pitch-nmp.onnx",
        description="Spotify Basic Pitch (ICASSP 2022) Harmonic-CQT polyphonic AMT model (ONNX).",
        license_id="Apache-2.0 (code + weights)",
        commercial_clean=True,
        approx_size_mb=0.23,
        download_url=(
            "https://raw.githubusercontent.com/spotify/basic-pitch/main/"
            "basic_pitch/saved_models/icassp_2022/nmp.onnx"
        ),
        expected_sha256=None,
    ),
}


def resolve_package_resource_path(package: str, relative_path: str) -> Path | None:
    """Resolve an installed Python package resource file path using importlib.resources."""
    try:
        res = importlib.resources.files(package).joinpath(relative_path)
        candidate = Path(str(res))
        if candidate.is_file():
            return candidate
    except Exception:
        return None
    return None


def compute_sha256(path: Path) -> str:
    """Compute hex SHA-256 digest of a file using 64 KiB streaming reads."""
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def verify_sha256(path: Path, expected_sha256: str | None) -> tuple[bool, str]:
    """Return ``(is_valid, actual_hex_digest)`` for an on-disk file."""
    actual = compute_sha256(path)
    if expected_sha256 is None:
        return True, actual
    return (actual.lower() == expected_sha256.lower()), actual


class ModelWeightManager:
    """Manages ~/.cache/rubato/models/ artifacts, downloads & SHA-256 verification."""

    def __init__(
        self,
        cache_dir: Path | str | None = None,
        artifacts: dict[str, ModelArtifactSpec] | None = None,
        include_installed_packages: bool | None = None,
    ) -> None:
        if cache_dir is None:
            env_dir = os.environ.get("RUBATO_MODEL_CACHE_DIR")
            self.cache_dir = (
                Path(env_dir) if env_dir else (Path.home() / ".cache" / "rubato" / "models")
            )
            self.include_installed_packages = (
                True if include_installed_packages is None else include_installed_packages
            )
        else:
            self.cache_dir = Path(cache_dir)
            self.include_installed_packages = (
                False if include_installed_packages is None else include_installed_packages
            )

        self._specs: dict[str, ModelArtifactSpec] = dict(DEFAULT_MODEL_ARTIFACTS)
        if artifacts:
            self._specs.update(artifacts)

    def register_artifact(self, spec: ModelArtifactSpec) -> None:
        self._specs[spec.artifact_id] = spec

    def get_spec(self, artifact_id: str) -> ModelArtifactSpec:
        if artifact_id not in self._specs:
            raise KeyError(f"Unknown model artifact: {artifact_id!r}")
        return self._specs[artifact_id]

    def artifact_path(self, artifact_id: str) -> Path:
        spec = self.get_spec(artifact_id)
        return self.cache_dir / spec.provider_id / spec.filename

    def _resolve_existing_path(self, spec: ModelArtifactSpec) -> Path | None:
        cache_path = self.cache_dir / spec.provider_id / spec.filename
        if cache_path.is_file():
            return cache_path
        if self.include_installed_packages and spec.package_resource is not None:
            pkg, rel = spec.package_resource
            return resolve_package_resource_path(pkg, rel)
        return None

    def get_status(self, artifact_id: str, compute_hash: bool = False) -> ModelArtifactStatus:
        spec = self.get_spec(artifact_id)
        resolved = self._resolve_existing_path(spec)
        if resolved is None:
            path = self.artifact_path(artifact_id)
            return ModelArtifactStatus(
                artifact_id=spec.artifact_id,
                provider_id=spec.provider_id,
                filename=spec.filename,
                local_path=str(path),
                cached=False,
                size_bytes=0,
                expected_sha256=spec.expected_sha256,
                actual_sha256=None,
                verified=False,
                license_id=spec.license_id,
                commercial_clean=spec.commercial_clean,
                download_url=spec.download_url,
                description=spec.description,
            )

        size_bytes = resolved.stat().st_size
        actual_sha: str | None = None
        verified = size_bytes > 0
        if compute_hash or spec.expected_sha256 is not None:
            verified, actual_sha = verify_sha256(resolved, spec.expected_sha256)
            verified = verified and size_bytes > 0

        return ModelArtifactStatus(
            artifact_id=spec.artifact_id,
            provider_id=spec.provider_id,
            filename=spec.filename,
            local_path=str(resolved),
            cached=True,
            size_bytes=size_bytes,
            expected_sha256=spec.expected_sha256,
            actual_sha256=actual_sha,
            verified=verified,
            license_id=spec.license_id,
            commercial_clean=spec.commercial_clean,
            download_url=spec.download_url,
            description=spec.description,
        )

    def list_statuses(
        self, provider_id: str | None = None, compute_hash: bool = False
    ) -> list[ModelArtifactStatus]:
        statuses: list[ModelArtifactStatus] = []
        for aid, spec in self._specs.items():
            if provider_id is not None and spec.provider_id != provider_id:
                continue
            statuses.append(self.get_status(aid, compute_hash=compute_hash))
        return statuses

    def install_local_file(
        self,
        artifact_id: str,
        source_path: Path,
        expected_sha256: str | None = None,
    ) -> ModelArtifactStatus:
        """Copy a locally generated/exported weight file atomically into the cache."""
        spec = self.get_spec(artifact_id)
        src = Path(source_path)
        if not src.is_file():
            raise FileNotFoundError(f"Source weight file not found: {src}")

        target_sha = expected_sha256 or spec.expected_sha256
        ok, actual_sha = verify_sha256(src, target_sha)
        if not ok:
            raise ValueError(
                f"SHA-256 mismatch for {artifact_id}: expected {target_sha}, got {actual_sha}"
            )

        dst = self.artifact_path(artifact_id)
        dst.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp_name = tempfile.mkstemp(prefix=".weight_", suffix=".tmp", dir=str(dst.parent))
        os.close(fd)
        try:
            shutil.copy2(src, tmp_name)
            os.replace(tmp_name, dst)
        except Exception:
            if os.path.exists(tmp_name):
                os.unlink(tmp_name)
            raise

        return self.get_status(artifact_id, compute_hash=True)

    def download_artifact(
        self,
        artifact_id: str,
        progress_cb: WeightProgressCallback | None = None,
        force: bool = False,
        timeout_sec: float = 120.0,
    ) -> ModelArtifactStatus:
        """Download a model weight file with streaming progress and SHA-256 check."""
        spec = self.get_spec(artifact_id)
        dst = self.artifact_path(artifact_id)

        existing = self._resolve_existing_path(spec)
        if not force and existing is not None and existing.stat().st_size > 0:
            ok, _ = verify_sha256(existing, spec.expected_sha256)
            if ok:
                if progress_cb:
                    sz = existing.stat().st_size
                    progress_cb(sz, sz, f"{spec.filename} already cached and verified")
                return self.get_status(artifact_id, compute_hash=True)

        if not spec.download_url:
            if spec.package_resource is not None:
                pkg, rel = spec.package_resource
                raise ValueError(
                    f"Artifact {artifact_id!r} is provided by Python package '{pkg}' ({rel}); "
                    f"install '{pkg}' into the backend environment."
                )
            raise ValueError(f"Artifact {artifact_id!r} has no configured download_url.")

        dst.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp_name = tempfile.mkstemp(prefix=".dl_", suffix=".tmp", dir=str(dst.parent))
        os.close(fd)
        tmp_path = Path(tmp_name)

        try:
            if progress_cb:
                progress_cb(0, None, f"Downloading {spec.filename}...")

            hasher = hashlib.sha256()
            downloaded = 0

            # Prefer httpx if installed, else fall back to stdlib urllib
            try:
                import httpx

                with httpx.stream(
                    "GET", spec.download_url, follow_redirects=True, timeout=timeout_sec
                ) as resp:
                    resp.raise_for_status()
                    total_hdr = resp.headers.get("content-length")
                    total_bytes = int(total_hdr) if total_hdr and total_hdr.isdigit() else None
                    with tmp_path.open("wb") as out:
                        for chunk in resp.iter_bytes(chunk_size=65536):
                            if not chunk:
                                continue
                            out.write(chunk)
                            hasher.update(chunk)
                            downloaded += len(chunk)
                            if progress_cb:
                                progress_cb(downloaded, total_bytes, f"Downloading {spec.filename}")
            except ImportError:
                req = urllib.request.Request(
                    spec.download_url, headers={"User-Agent": "Rubato-AMT/0.1"}
                )
                with urllib.request.urlopen(req, timeout=timeout_sec) as resp:  # noqa: S310
                    total_hdr = resp.headers.get("Content-Length")
                    total_bytes = int(total_hdr) if total_hdr and total_hdr.isdigit() else None
                    with tmp_path.open("wb") as out:
                        while True:
                            chunk = resp.read(65536)
                            if not chunk:
                                break
                            out.write(chunk)
                            hasher.update(chunk)
                            downloaded += len(chunk)
                            if progress_cb:
                                progress_cb(downloaded, total_bytes, f"Downloading {spec.filename}")

            actual_sha = hasher.hexdigest()
            if spec.expected_sha256 and actual_sha.lower() != spec.expected_sha256.lower():
                raise ValueError(
                    f"SHA-256 verification failed for {spec.filename}: "
                    f"expected {spec.expected_sha256}, got {actual_sha}"
                )

            os.replace(tmp_path, dst)
            if progress_cb:
                progress_cb(downloaded, downloaded, f"Verified {spec.filename}")
        except Exception:
            if tmp_path.exists():
                tmp_path.unlink()
            raise

        return self.get_status(artifact_id, compute_hash=True)

    def remove_artifact(self, artifact_id: str) -> bool:
        """Delete a cached artifact file from disk."""
        path = self.artifact_path(artifact_id)
        if path.is_file():
            path.unlink()
            return True
        return False


_default_manager: ModelWeightManager | None = None


def get_weight_manager() -> ModelWeightManager:
    global _default_manager
    if _default_manager is None:
        _default_manager = ModelWeightManager()
    return _default_manager
