"""Project workspace library manager for Rubato `.pscribe` projects."""

from __future__ import annotations

import os
import re
import shutil
import uuid
from pathlib import Path

from rubato.schema import (
    PPQ,
    AudioMetadata,
    KeySignature,
    PinnedOverrides,
    ProjectBundle,
    ProjectCommand,
    ProjectCreateRequest,
    ProjectManifest,
    ProjectSummary,
    ProjectUpdateRequest,
    ScoreDocument,
    ScoreMeasure,
    ScoreMetadata,
    ScoreRest,
    TimeSignature,
)

from .pscribe import (
    PscribeFormatError,
    append_command_log,
    export_pscribe_zip,
    import_pscribe_zip,
    read_command_log,
    read_pscribe_dir,
    utc_now_iso,
    write_pscribe_dir,
)

PROJECT_ID_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$")


class ProjectNotFoundError(FileNotFoundError):
    """Raised when a requested project ID does not exist in the workspace library."""


class TakeNotFoundError(FileNotFoundError):
    """Raised when a requested audio take ID does not exist on a project."""


class InvalidProjectIdError(ValueError):
    """Raised when a project ID contains unsafe or invalid characters."""


def default_data_dir() -> Path:
    env_dir = os.environ.get("RUBATO_DATA_DIR")
    if env_dir:
        return Path(env_dir).expanduser().resolve()
    return (Path.home() / ".local" / "share" / "rubato" / "projects").resolve()


def default_sample_fixture_dir() -> Path:
    repo_root = Path(__file__).resolve().parents[3]
    return repo_root / "tests" / "fixtures" / "nocturne_sample.pscribe"


def _slugify(name: str) -> str:
    slug = re.sub(r"[^a-zA-Z0-9]+", "-", name.strip().lower()).strip("-")
    if not slug:
        slug = "project"
    return slug[:60]


def validate_project_id(project_id: str) -> str:
    if not PROJECT_ID_RE.match(project_id):
        raise InvalidProjectIdError(f"Invalid project ID: {project_id!r}")
    return project_id


def _build_blank_score(req: ProjectCreateRequest) -> ScoreDocument:
    time_sig = req.time_signature or TimeSignature(numerator=4, denominator=4)
    key_sig = req.key_signature or KeySignature(fifths=0, mode="major")
    measure_ticks = int(PPQ * time_sig.numerator * (4 / time_sig.denominator))

    measures: list[ScoreMeasure] = []
    for m_num in range(1, 5):
        measures.append(
            ScoreMeasure(
                measure_id=f"m_{m_num:02d}",
                measure_number=m_num,
                duration_ticks=measure_ticks,
                time_signature=time_sig if m_num == 1 else None,
                key_signature=key_sig if m_num == 1 else None,
                rests=[
                    ScoreRest(
                        rest_id=f"r_{m_num:02d}_rh",
                        onset_tick=0,
                        duration_ticks=measure_ticks,
                        notated_duration="measure",
                        staff=1,
                        voice=1,
                    ),
                    ScoreRest(
                        rest_id=f"r_{m_num:02d}_lh",
                        onset_tick=0,
                        duration_ticks=measure_ticks,
                        notated_duration="measure",
                        staff=2,
                        voice=1,
                    ),
                ],
                barline_right="final" if m_num == 4 else "single",
            )
        )

    return ScoreDocument(
        metadata=ScoreMetadata(
            title=req.title or req.name,
            composer=req.composer,
            tempo_text=f"Moderato (♩ = {int(round(req.tempo_bpm))})",
        ),
        measures=measures,
    )


def _bundle_to_summary(bundle: ProjectBundle) -> ProjectSummary:
    first_measure = bundle.score.measures[0] if bundle.score.measures else None
    key_sig = first_measure.key_signature if first_measure else None
    time_sig = first_measure.time_signature if first_measure else None
    duration_ms = 0.0
    if bundle.audio_meta.takes:
        duration_ms = max(t.duration_ms for t in bundle.audio_meta.takes)
    elif bundle.musicality and bundle.musicality.tempo_map.anchors:
        duration_ms = bundle.musicality.tempo_map.anchors[-1].audio_ms

    return ProjectSummary(
        project_id=bundle.manifest.project_id,
        name=bundle.manifest.name,
        title=bundle.score.metadata.title,
        composer=bundle.score.metadata.composer,
        key_signature=key_sig,
        time_signature=time_sig,
        measure_count=len(bundle.score.measures),
        duration_ms=duration_ms,
        created_at_iso=bundle.manifest.created_at_iso,
        updated_at_iso=bundle.manifest.updated_at_iso,
        tags=bundle.score.metadata.tags,
        has_audio=bool(bundle.audio_meta.takes),
        has_transcription=bundle.performance is not None,
    )


class ProjectLibrary:
    """Manages unpacked `.pscribe` project directories in a local workspace root."""

    def __init__(
        self,
        data_dir: Path | None = None,
        *,
        seed_sample: bool = True,
        sample_fixture_dir: Path | None = None,
    ) -> None:
        self.data_dir = (data_dir or default_data_dir()).resolve()
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.sample_fixture_dir = sample_fixture_dir or default_sample_fixture_dir()
        if seed_sample:
            self.ensure_seeded()

    def ensure_seeded(self) -> bool:
        """Seed the Nocturne sample project if the workspace library is empty."""
        existing = list(self.data_dir.glob("*.pscribe"))
        if existing:
            return False
        if not self.sample_fixture_dir.is_dir():
            return False
        target = self.data_dir / "nocturne-c-minor-sample.pscribe"
        if target.exists():
            return False
        shutil.copytree(self.sample_fixture_dir, target)
        return True

    def get_project_dir(self, project_id: str) -> Path:
        validate_project_id(project_id)
        return self.data_dir / f"{project_id}.pscribe"

    def list_projects(self) -> list[ProjectSummary]:
        summaries: list[ProjectSummary] = []
        for entry in sorted(self.data_dir.glob("*.pscribe")):
            if not entry.is_dir():
                continue
            try:
                bundle = read_pscribe_dir(entry)
                summaries.append(_bundle_to_summary(bundle))
            except PscribeFormatError:
                continue
        summaries.sort(key=lambda s: s.updated_at_iso, reverse=True)
        return summaries

    def get_project(self, project_id: str) -> ProjectBundle:
        pdir = self.get_project_dir(project_id)
        if not pdir.is_dir():
            raise ProjectNotFoundError(f"Project not found: {project_id}")
        return read_pscribe_dir(pdir)

    def create_project(self, req: ProjectCreateRequest) -> ProjectBundle:
        base_id = _slugify(req.name)
        project_id = base_id
        if self.get_project_dir(project_id).exists():
            project_id = f"{base_id}-{uuid.uuid4().hex[:6]}"
        validate_project_id(project_id)

        now = utc_now_iso()
        manifest = ProjectManifest(
            project_id=project_id,
            name=req.name,
            created_at_iso=now,
            updated_at_iso=now,
        )
        bundle = ProjectBundle(
            manifest=manifest,
            audio_meta=AudioMetadata(),
            performance=None,
            musicality=None,
            score=_build_blank_score(req),
            pinned_overrides=PinnedOverrides(),
        )
        pdir = self.get_project_dir(project_id)
        updated_manifest = write_pscribe_dir(pdir, bundle)
        append_command_log(
            pdir,
            ProjectCommand(
                command_id="cmd_0001",
                command_type="snapshot",
                timestamp_iso=now,
                description=f"Created project '{req.name}'",
                source="system",
            ),
        )
        return bundle.model_copy(update={"manifest": updated_manifest})

    def update_project(self, project_id: str, req: ProjectUpdateRequest) -> ProjectBundle:
        existing = self.get_project(project_id)
        manifest = existing.manifest
        if req.name is not None:
            manifest = manifest.model_copy(update={"name": req.name})

        updated = ProjectBundle(
            manifest=manifest,
            audio_meta=req.audio_meta if req.audio_meta is not None else existing.audio_meta,
            performance=req.performance if req.performance is not None else existing.performance,
            musicality=req.musicality if req.musicality is not None else existing.musicality,
            score=req.score if req.score is not None else existing.score,
            pinned_overrides=(
                req.pinned_overrides
                if req.pinned_overrides is not None
                else existing.pinned_overrides
            ),
        )
        pdir = self.get_project_dir(project_id)
        new_manifest = write_pscribe_dir(pdir, updated)
        return updated.model_copy(update={"manifest": new_manifest})

    def delete_project(self, project_id: str) -> None:
        pdir = self.get_project_dir(project_id)
        if not pdir.is_dir():
            raise ProjectNotFoundError(f"Project not found: {project_id}")
        shutil.rmtree(pdir)

    def export_project_zip(self, project_id: str) -> tuple[str, bytes]:
        pdir = self.get_project_dir(project_id)
        if not pdir.is_dir():
            raise ProjectNotFoundError(f"Project not found: {project_id}")
        return f"{project_id}.pscribe", export_pscribe_zip(pdir)

    def import_project_zip(self, zip_bytes: bytes) -> ProjectBundle:
        temp_id = f"import-{uuid.uuid4().hex[:8]}"
        temp_dir = self.get_project_dir(temp_id)
        bundle = import_pscribe_zip(zip_bytes, temp_dir)

        desired_id = bundle.manifest.project_id
        try:
            validate_project_id(desired_id)
        except InvalidProjectIdError:
            desired_id = _slugify(bundle.manifest.name)

        final_id = desired_id
        if self.get_project_dir(final_id).exists():
            final_id = f"{desired_id[:80]}-{uuid.uuid4().hex[:6]}"
        validate_project_id(final_id)

        final_dir = self.get_project_dir(final_id)
        os.replace(temp_dir, final_dir)

        if final_id != bundle.manifest.project_id:
            bundle = bundle.model_copy(
                update={"manifest": bundle.manifest.model_copy(update={"project_id": final_id})}
            )
            new_manifest = write_pscribe_dir(final_dir, bundle)
            bundle = bundle.model_copy(update={"manifest": new_manifest})
        return bundle

    def list_commands(self, project_id: str) -> list[ProjectCommand]:
        pdir = self.get_project_dir(project_id)
        if not pdir.is_dir():
            raise ProjectNotFoundError(f"Project not found: {project_id}")
        return read_command_log(pdir)

    def append_command(self, project_id: str, command: ProjectCommand) -> ProjectCommand:
        pdir = self.get_project_dir(project_id)
        if not pdir.is_dir():
            raise ProjectNotFoundError(f"Project not found: {project_id}")
        append_command_log(pdir, command)
        return command

    def activate_take(self, project_id: str, take_id: str) -> ProjectBundle:
        """Set `take_id` as the project's active Layer 0 take and persist atomically."""
        existing = self.get_project(project_id)
        if not any(t.take_id == take_id for t in existing.audio_meta.takes):
            raise TakeNotFoundError(f"Take not found on project '{project_id}': {take_id}")
        new_audio_meta = existing.audio_meta.model_copy(update={"active_take_id": take_id})
        new_manifest = existing.manifest.model_copy(update={"active_take_id": take_id})
        updated = existing.model_copy(
            update={"audio_meta": new_audio_meta, "manifest": new_manifest}
        )
        pdir = self.get_project_dir(project_id)
        written_manifest = write_pscribe_dir(pdir, updated)
        return updated.model_copy(update={"manifest": written_manifest})

    def update_take(
        self,
        project_id: str,
        take_id: str,
        *,
        label: str | None = None,
        label_provided: bool = False,
        device_name: str | None = None,
    ) -> ProjectBundle:
        """Update take metadata (`label`, `device_name`) and persist atomically."""
        existing = self.get_project(project_id)
        found = False
        updated_takes = []
        for take in existing.audio_meta.takes:
            if take.take_id != take_id:
                updated_takes.append(take)
                continue
            found = True
            updates: dict[str, object] = {}
            if label_provided:
                cleaned = label.strip() if isinstance(label, str) else None
                updates["label"] = cleaned or None
            if device_name is not None and device_name.strip():
                updates["device_name"] = device_name.strip()
            updated_takes.append(take.model_copy(update=updates) if updates else take)

        if not found:
            raise TakeNotFoundError(f"Take not found on project '{project_id}': {take_id}")

        new_audio_meta = existing.audio_meta.model_copy(update={"takes": updated_takes})
        updated = existing.model_copy(update={"audio_meta": new_audio_meta})
        pdir = self.get_project_dir(project_id)
        written_manifest = write_pscribe_dir(pdir, updated)
        return updated.model_copy(update={"manifest": written_manifest})

    def delete_take(self, project_id: str, take_id: str) -> ProjectBundle:
        """Remove a Layer 0 take, unlink unreferenced project audio/peaks files, and persist."""
        existing = self.get_project(project_id)
        target = next((t for t in existing.audio_meta.takes if t.take_id == take_id), None)
        if target is None:
            raise TakeNotFoundError(f"Take not found on project '{project_id}': {take_id}")

        remaining_takes = [t for t in existing.audio_meta.takes if t.take_id != take_id]
        remaining_regions = [r for r in existing.audio_meta.comp_regions if r.take_id != take_id]

        # Only unlink files strictly inside project_dir that are not referenced by another take
        pdir = self.get_project_dir(project_id).resolve()
        referenced_paths = {t.file_path for t in remaining_takes} | {
            t.peaks_path for t in remaining_takes if t.peaks_path
        }
        checksums = dict(existing.manifest.checksums)

        for rel_or_abs in (target.file_path, target.peaks_path):
            if not rel_or_abs or rel_or_abs in referenced_paths:
                continue
            cand = Path(rel_or_abs)
            resolved = (cand if cand.is_absolute() else (pdir / cand)).resolve()
            try:
                rel_key = resolved.relative_to(pdir).as_posix()
            except ValueError:
                continue
            if resolved.is_file():
                resolved.unlink(missing_ok=True)
            checksums.pop(rel_key, None)

        next_active = existing.audio_meta.active_take_id
        if next_active == take_id or not any(t.take_id == next_active for t in remaining_takes):
            next_active = remaining_takes[-1].take_id if remaining_takes else None

        new_audio_meta = existing.audio_meta.model_copy(
            update={
                "takes": remaining_takes,
                "comp_regions": remaining_regions,
                "active_take_id": next_active,
            }
        )
        new_manifest = existing.manifest.model_copy(
            update={
                "active_take_id": next_active,
                "checksums": checksums,
            }
        )
        updated = existing.model_copy(
            update={"audio_meta": new_audio_meta, "manifest": new_manifest}
        )
        written_manifest = write_pscribe_dir(pdir, updated)
        return updated.model_copy(update={"manifest": written_manifest})
