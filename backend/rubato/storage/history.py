"""Atomic persistence for version snapshots, command history, and measure/note pinning."""

from __future__ import annotations

import re
import uuid
from pathlib import Path

from rubato.schema import (
    MusicalityInterpretation,
    PinnedOverrides,
    ProjectBundle,
    ProjectCommand,
    RubatoModel,
    ScoreDocument,
)

from .pscribe import (
    PscribeFormatError,
    append_command_log,
    atomic_write_text,
    utc_now_iso,
    write_pscribe_dir,
)

SNAPSHOT_ID_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$")


class SnapshotNotFoundError(FileNotFoundError):
    """Raised when a requested snapshot ID does not exist."""


class VersionSnapshot(RubatoModel):
    snapshot_id: str
    name: str
    description: str = ""
    created_at_iso: str
    score: ScoreDocument
    musicality: MusicalityInterpretation | None = None
    pinned_overrides: PinnedOverrides


class SnapshotSummary(RubatoModel):
    snapshot_id: str
    name: str
    description: str = ""
    created_at_iso: str
    measure_count: int


class SnapshotCreateRequest(RubatoModel):
    name: str
    description: str = ""


class PinsUpdateRequest(RubatoModel):
    pinned_measure_numbers: list[int] | None = None
    pinned_note_ids: list[str] | None = None
    locked_beat_anchor_ids: list[str] | None = None
    toggle_measure_number: int | None = None
    toggle_note_id: str | None = None


def _validate_snapshot_id(snapshot_id: str) -> str:
    if not SNAPSHOT_ID_RE.match(snapshot_id):
        raise PscribeFormatError(f"Invalid snapshot ID: {snapshot_id!r}")
    return snapshot_id


def _snapshots_dir(project_dir: Path) -> Path:
    return project_dir / "history" / "snapshots"


def list_snapshots(project_dir: Path) -> list[SnapshotSummary]:
    """List all saved version snapshots for a project, newest first."""
    sdir = _snapshots_dir(project_dir)
    if not sdir.is_dir():
        return []
    items: list[SnapshotSummary] = []
    for path in sorted(sdir.glob("*.json")):
        if not path.is_file():
            continue
        try:
            snap = VersionSnapshot.model_validate_json(path.read_text(encoding="utf-8"))
        except Exception:
            continue
        items.append(
            SnapshotSummary(
                snapshot_id=snap.snapshot_id,
                name=snap.name,
                description=snap.description,
                created_at_iso=snap.created_at_iso,
                measure_count=len(snap.score.measures),
            )
        )
    items.sort(key=lambda s: s.created_at_iso, reverse=True)
    return items


def create_snapshot(
    project_dir: Path,
    bundle: ProjectBundle,
    *,
    name: str,
    description: str = "",
) -> VersionSnapshot:
    """Atomically save a named version snapshot of Layer 2, Layer 3, and pinned overrides."""
    now = utc_now_iso()
    snap_id = f"snap_{uuid.uuid4().hex[:10]}"
    snapshot = VersionSnapshot(
        snapshot_id=snap_id,
        name=name.strip() or "Snapshot",
        description=description,
        created_at_iso=now,
        score=bundle.score,
        musicality=bundle.musicality,
        pinned_overrides=bundle.pinned_overrides,
    )
    target = _snapshots_dir(project_dir) / f"{snap_id}.json"
    atomic_write_text(target, snapshot.model_dump_json(indent=2) + "\n")
    append_command_log(
        project_dir,
        ProjectCommand(
            command_id=f"cmd_{uuid.uuid4().hex[:8]}",
            command_type="snapshot",
            timestamp_iso=now,
            description=f"Saved snapshot '{snapshot.name}'",
            payload={"snapshotId": snap_id, "name": snapshot.name},
            inverse_payload={},
            source="user",
        ),
    )
    return snapshot


def get_snapshot(project_dir: Path, snapshot_id: str) -> VersionSnapshot:
    _validate_snapshot_id(snapshot_id)
    path = _snapshots_dir(project_dir) / f"{snapshot_id}.json"
    if not path.is_file():
        raise SnapshotNotFoundError(f"Snapshot not found: {snapshot_id}")
    return VersionSnapshot.model_validate_json(path.read_text(encoding="utf-8"))


def restore_snapshot(
    project_dir: Path,
    current_bundle: ProjectBundle,
    snapshot_id: str,
) -> ProjectBundle:
    """Restore Layer 2, Layer 3, and pins from a snapshot while preserving Layers 0 & 1."""
    snap = get_snapshot(project_dir, snapshot_id)
    restored = ProjectBundle(
        manifest=current_bundle.manifest,
        audio_meta=current_bundle.audio_meta,
        performance=current_bundle.performance,
        musicality=snap.musicality,
        score=snap.score,
        pinned_overrides=snap.pinned_overrides,
    )
    new_manifest = write_pscribe_dir(project_dir, restored)
    append_command_log(
        project_dir,
        ProjectCommand(
            command_id=f"cmd_{uuid.uuid4().hex[:8]}",
            command_type="snapshot",
            timestamp_iso=utc_now_iso(),
            description=f"Restored snapshot '{snap.name}'",
            payload={"snapshotId": snap.snapshot_id},
            inverse_payload={},
            source="user",
        ),
    )
    return restored.model_copy(update={"manifest": new_manifest})


def delete_snapshot(project_dir: Path, snapshot_id: str) -> None:
    _validate_snapshot_id(snapshot_id)
    path = _snapshots_dir(project_dir) / f"{snapshot_id}.json"
    if not path.is_file():
        raise SnapshotNotFoundError(f"Snapshot not found: {snapshot_id}")
    path.unlink()


def apply_pins_update(
    project_dir: Path,
    bundle: ProjectBundle,
    req: PinsUpdateRequest,
) -> ProjectBundle:
    """Atomically update measure/note/beat-anchor pins and synchronize Layer 2 & Layer 3 flags."""
    measures_set = set(bundle.pinned_overrides.pinned_measure_numbers)
    notes_set = set(bundle.pinned_overrides.pinned_note_ids)
    anchors_set = set(bundle.pinned_overrides.locked_beat_anchor_ids)

    if req.pinned_measure_numbers is not None:
        measures_set = set(req.pinned_measure_numbers)
    if req.pinned_note_ids is not None:
        notes_set = set(req.pinned_note_ids)
    if req.locked_beat_anchor_ids is not None:
        anchors_set = set(req.locked_beat_anchor_ids)

    if req.toggle_measure_number is not None:
        m = req.toggle_measure_number
        if m in measures_set:
            measures_set.remove(m)
        else:
            measures_set.add(m)

    if req.toggle_note_id is not None:
        nid = req.toggle_note_id
        if nid in notes_set:
            notes_set.remove(nid)
        else:
            notes_set.add(nid)

    new_pins = PinnedOverrides(
        pinned_measure_numbers=sorted(measures_set),
        pinned_note_ids=sorted(notes_set),
        locked_beat_anchor_ids=sorted(anchors_set),
    )

    # Synchronize user_pinned flags on ScoreDocument measures & notes
    updated_measures = []
    for measure in bundle.score.measures:
        m_pinned = measure.measure_number in measures_set
        updated_notes = [
            note.model_copy(update={"user_pinned": (note.note_id in notes_set) or m_pinned})
            for note in measure.notes
        ]
        updated_measures.append(
            measure.model_copy(update={"user_pinned": m_pinned, "notes": updated_notes})
        )
    updated_score = bundle.score.model_copy(update={"measures": updated_measures})

    # Synchronize locked_by_user on BeatAnchors if Layer 2 musicality exists
    updated_musicality = bundle.musicality
    if updated_musicality is not None:
        updated_anchors = [
            anchor.model_copy(update={"locked_by_user": anchor.anchor_id in anchors_set})
            for anchor in updated_musicality.tempo_map.anchors
        ]
        updated_musicality = updated_musicality.model_copy(
            update={
                "tempo_map": updated_musicality.tempo_map.model_copy(
                    update={"anchors": updated_anchors}
                )
            }
        )

    updated_bundle = ProjectBundle(
        manifest=bundle.manifest,
        audio_meta=bundle.audio_meta,
        performance=bundle.performance,
        musicality=updated_musicality,
        score=updated_score,
        pinned_overrides=new_pins,
    )
    new_manifest = write_pscribe_dir(project_dir, updated_bundle)
    return updated_bundle.model_copy(update={"manifest": new_manifest})
