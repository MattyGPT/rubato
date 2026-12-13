"""Atomic unpacked `.pscribe` directory I/O and portable ZIP container packing/unpacking."""

from __future__ import annotations

import hashlib
import io
import os
import shutil
import stat
import tempfile
import zipfile
from datetime import UTC, datetime
from pathlib import Path

from rubato.schema import (
    AudioMetadata,
    MusicalityInterpretation,
    PerformanceTranscription,
    PinnedOverrides,
    ProjectBundle,
    ProjectCommand,
    ProjectManifest,
    ScoreDocument,
)

STORED_EXTENSIONS = frozenset({".flac", ".mp3", ".m4a", ".ogg", ".bin", ".png", ".jpg", ".jpeg"})
SKIP_DIRS = frozenset({"exports_cache"})


class PscribeFormatError(ValueError):
    """Raised when a `.pscribe` directory or ZIP archive is malformed or unsafe."""


def utc_now_iso() -> str:
    return datetime.now(UTC).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def atomic_write_bytes(path: Path, data: bytes) -> str:
    """Atomically write bytes to `path` via temp file + fsync + os.replace."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="wb",
            dir=path.parent,
            prefix=f".{path.name}.",
            suffix=".tmp",
            delete=False,
        ) as tmp:
            tmp_path = Path(tmp.name)
            tmp.write(data)
            tmp.flush()
            os.fsync(tmp.fileno())
        os.replace(tmp_path, path)
        return sha256_bytes(data)
    except Exception:
        if tmp_path is not None and tmp_path.exists():
            tmp_path.unlink(missing_ok=True)
        raise


def atomic_write_text(path: Path, text: str) -> str:
    """Atomically write UTF-8 text to `path`."""
    return atomic_write_bytes(path, text.encode("utf-8"))


def _resolve_transcription_file(project_dir: Path, active_run_id: str | None) -> Path | None:
    trans_dir = project_dir / "transcriptions"
    if not trans_dir.is_dir():
        return None
    if active_run_id:
        direct = trans_dir / f"{active_run_id}.json"
        if direct.is_file():
            return direct
    candidates = sorted(p for p in trans_dir.glob("*.json") if p.is_file())
    return candidates[0] if candidates else None


def read_pscribe_dir(project_dir: Path) -> ProjectBundle:
    """Load and schema-validate a complete 4-layer `.pscribe` project directory."""
    manifest_path = project_dir / "manifest.json"
    score_path = project_dir / "score.json"
    if not manifest_path.is_file():
        raise PscribeFormatError(f"Missing manifest.json in {project_dir}")
    if not score_path.is_file():
        raise PscribeFormatError(f"Missing score.json in {project_dir}")

    try:
        manifest = ProjectManifest.model_validate_json(manifest_path.read_text(encoding="utf-8"))
        score = ScoreDocument.model_validate_json(score_path.read_text(encoding="utf-8"))

        audio_meta_path = project_dir / "audio" / "audio_meta.json"
        if audio_meta_path.is_file():
            audio_meta = AudioMetadata.model_validate_json(
                audio_meta_path.read_text(encoding="utf-8")
            )
        else:
            audio_meta = AudioMetadata()

        perf_path = _resolve_transcription_file(project_dir, manifest.active_run_id)
        performance: PerformanceTranscription | None = None
        if perf_path is not None:
            performance = PerformanceTranscription.model_validate_json(
                perf_path.read_text(encoding="utf-8")
            )

        musicality_path = project_dir / "musicality.json"
        musicality: MusicalityInterpretation | None = None
        if musicality_path.is_file():
            musicality = MusicalityInterpretation.model_validate_json(
                musicality_path.read_text(encoding="utf-8")
            )

        pinned_path = project_dir / "history" / "pinned_overrides.json"
        if pinned_path.is_file():
            pinned = PinnedOverrides.model_validate_json(pinned_path.read_text(encoding="utf-8"))
        else:
            pinned = PinnedOverrides()
    except Exception as exc:
        if isinstance(exc, PscribeFormatError):
            raise
        raise PscribeFormatError(f"Invalid .pscribe data in {project_dir}: {exc}") from exc

    return ProjectBundle(
        manifest=manifest,
        audio_meta=audio_meta,
        performance=performance,
        musicality=musicality,
        score=score,
        pinned_overrides=pinned,
    )


def write_pscribe_dir(project_dir: Path, bundle: ProjectBundle) -> ProjectManifest:
    """Atomically persist all layers of a `ProjectBundle` into `project_dir`."""
    project_dir.mkdir(parents=True, exist_ok=True)
    checksums = dict(bundle.manifest.checksums)

    # Layer 0 metadata (never deletes existing immutable FLAC takes)
    checksums["audio/audio_meta.json"] = atomic_write_text(
        project_dir / "audio" / "audio_meta.json",
        bundle.audio_meta.model_dump_json(indent=2) + "\n",
    )

    # Layer 1 transcription run (immutable per runId)
    active_run_id = bundle.manifest.active_run_id
    if bundle.performance is not None:
        run_id = bundle.performance.run_id
        active_run_id = run_id
        rel_perf = f"transcriptions/{run_id}.json"
        checksums[rel_perf] = atomic_write_text(
            project_dir / rel_perf,
            bundle.performance.model_dump_json(indent=2) + "\n",
        )

    # Layer 2 musicality interpretation
    if bundle.musicality is not None:
        checksums["musicality.json"] = atomic_write_text(
            project_dir / "musicality.json",
            bundle.musicality.model_dump_json(indent=2) + "\n",
        )

    # Layer 3 canonical score DOM
    checksums["score.json"] = atomic_write_text(
        project_dir / "score.json",
        bundle.score.model_dump_json(indent=2) + "\n",
    )

    # History pinned overrides
    checksums["history/pinned_overrides.json"] = atomic_write_text(
        project_dir / "history" / "pinned_overrides.json",
        bundle.pinned_overrides.model_dump_json(indent=2) + "\n",
    )

    updated_manifest = bundle.manifest.model_copy(
        update={
            "updated_at_iso": utc_now_iso(),
            "active_take_id": bundle.audio_meta.active_take_id or bundle.manifest.active_take_id,
            "active_run_id": active_run_id,
            "checksums": checksums,
        }
    )
    atomic_write_text(
        project_dir / "manifest.json",
        updated_manifest.model_dump_json(indent=2) + "\n",
    )
    return updated_manifest


def append_command_log(project_dir: Path, command: ProjectCommand) -> None:
    """Append a single reversible command record to `history/commands.jsonl`."""
    log_path = project_dir / "history" / "commands.jsonl"
    log_path.parent.mkdir(parents=True, exist_ok=True)
    line = command.model_dump_json() + "\n"
    with log_path.open("a", encoding="utf-8") as fh:
        fh.write(line)
        fh.flush()
        os.fsync(fh.fileno())


def read_command_log(project_dir: Path) -> list[ProjectCommand]:
    """Read all persisted commands from `history/commands.jsonl`."""
    log_path = project_dir / "history" / "commands.jsonl"
    if not log_path.is_file():
        return []
    commands: list[ProjectCommand] = []
    for raw_line in log_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line:
            continue
        commands.append(ProjectCommand.model_validate_json(line))
    return commands


def export_pscribe_zip(project_dir: Path, out_path: Path | None = None) -> bytes:
    """Pack an unpacked `.pscribe` directory into a portable `.pscribe` ZIP container.

    Uses `ZIP_STORED` for already-compressed audio/binary media (FLAC, peaks, MP3) and
    `ZIP_DEFLATED` for JSON/XML/MEI/MIDI text files.
    """
    if not (project_dir / "manifest.json").is_file():
        raise PscribeFormatError(f"Cannot export non-.pscribe directory: {project_dir}")

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, mode="w") as zf:
        for file_path in sorted(project_dir.rglob("*")):
            if not file_path.is_file():
                continue
            rel = file_path.relative_to(project_dir)
            if any(part in SKIP_DIRS for part in rel.parts):
                continue
            if file_path.name.startswith(".") and file_path.name.endswith(".tmp"):
                continue
            compress_type = (
                zipfile.ZIP_STORED
                if file_path.suffix.lower() in STORED_EXTENSIONS
                else zipfile.ZIP_DEFLATED
            )
            zf.write(file_path, arcname=rel.as_posix(), compress_type=compress_type)

    zip_bytes = buf.getvalue()
    if out_path is not None:
        atomic_write_bytes(out_path, zip_bytes)
    return zip_bytes


def _validate_zip_member(info: zipfile.ZipInfo, dest_root: Path) -> Path:
    # Reject symlinks stored in zip external_attr
    mode = info.external_attr >> 16
    if stat.S_ISLNK(mode):
        raise PscribeFormatError(f"Unsafe symlink entry in .pscribe archive: {info.filename}")

    name = info.filename
    if name.startswith("/") or name.startswith("\\") or ".." in Path(name).parts:
        raise PscribeFormatError(f"Unsafe path traversal entry in .pscribe archive: {name}")

    target = (dest_root / name).resolve()
    resolved_root = dest_root.resolve()
    try:
        target.relative_to(resolved_root)
    except ValueError as exc:
        raise PscribeFormatError(f"Archive entry escapes destination: {name}") from exc
    return target


def import_pscribe_zip(zip_bytes: bytes, dest_dir: Path) -> ProjectBundle:
    """Safely extract and validate a portable `.pscribe` ZIP archive into `dest_dir`."""
    dest_dir.parent.mkdir(parents=True, exist_ok=True)
    staging_dir = Path(tempfile.mkdtemp(prefix=".import_", dir=dest_dir.parent))
    try:
        try:
            zf_ctx = zipfile.ZipFile(io.BytesIO(zip_bytes), mode="r")
        except zipfile.BadZipFile as exc:
            raise PscribeFormatError(f"Invalid ZIP archive: {exc}") from exc

        with zf_ctx as zf:
            for info in zf.infolist():
                target = _validate_zip_member(info, staging_dir)
                if info.is_dir():
                    target.mkdir(parents=True, exist_ok=True)
                    continue
                target.parent.mkdir(parents=True, exist_ok=True)
                with zf.open(info, "r") as src, target.open("wb") as dst:
                    shutil.copyfileobj(src, dst)

        # Validate all layers before committing to dest_dir
        bundle = read_pscribe_dir(staging_dir)

        if dest_dir.exists():
            shutil.rmtree(dest_dir)
        os.replace(staging_dir, dest_dir)
        return bundle
    except Exception:
        shutil.rmtree(staging_dir, ignore_errors=True)
        raise
