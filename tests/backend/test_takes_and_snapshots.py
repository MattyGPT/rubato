"""Wave 8 tests: Multi-Take Management (activate/rename/delete) & Named Snapshots camelCase API."""

from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient

from rubato.api import create_app
from rubato.schema import (
    AudioMetadata,
    AudioTake,
    CompRegion,
    ProjectBundle,
    ProjectUpdateRequest,
    TuningAnalysis,
)


def _seed_project_with_two_takes(tmp_path: Path) -> tuple[TestClient, str, str, Path]:
    token = "wave8-takes-token"
    app = create_app(
        data_dir=tmp_path / "projects",
        auth_enabled=True,
        auth_token=token,
        seed_sample=False,
        mount_extensions=True,
    )
    client = TestClient(app)
    headers = {"Authorization": f"Bearer {token}"}

    res = client.post(
        "/api/projects",
        headers=headers,
        json={"name": "Multi-Take Session"},
    )
    assert res.status_code == 201
    project_id = res.json()["manifest"]["projectId"]
    pdir = app.state.library.get_project_dir(project_id)

    takes_dir = pdir / "audio" / "takes"
    peaks_dir = pdir / "audio" / "peaks"
    takes_dir.mkdir(parents=True, exist_ok=True)
    peaks_dir.mkdir(parents=True, exist_ok=True)

    (takes_dir / "take_01.flac").write_bytes(b"fLaCtake01")
    (peaks_dir / "take_01.peaks.bin").write_bytes(b"RBPK01")
    (takes_dir / "take_02.flac").write_bytes(b"fLaCtake02")
    (peaks_dir / "take_02.peaks.bin").write_bytes(b"RBPK02")

    audio_meta = AudioMetadata(
        takes=[
            AudioTake(
                take_id="take_01",
                label="First Pass",
                file_path="audio/takes/take_01.flac",
                peaks_path="audio/peaks/take_01.peaks.bin",
                recorded_at_iso="2026-12-14T09:00:00Z",
                duration_ms=12500.0,
                device_name="PipeWire Mic",
                tuning_analysis=TuningAnalysis(detected_a4_hz=439.5),
            ),
            AudioTake(
                take_id="take_02",
                file_path="audio/takes/take_02.flac",
                peaks_path="audio/peaks/take_02.peaks.bin",
                recorded_at_iso="2026-12-14T09:05:00Z",
                duration_ms=15200.0,
                device_name="PipeWire Mic",
                tuning_analysis=TuningAnalysis(detected_a4_hz=440.1),
            ),
        ],
        comp_regions=[
            CompRegion(
                region_id="reg_01",
                take_id="take_01",
                source_start_ms=0.0,
                source_end_ms=12500.0,
                timeline_start_ms=0.0,
            )
        ],
        active_take_id="take_02",
    )
    app.state.library.update_project(project_id, ProjectUpdateRequest(audio_meta=audio_meta))
    return client, token, project_id, pdir


def test_multi_take_activate_rename_and_delete_lifecycle(tmp_path: Path) -> None:
    client, token, project_id, pdir = _seed_project_with_two_takes(tmp_path)
    headers = {"Authorization": f"Bearer {token}"}

    # Auth enforced on all take endpoints
    assert client.put(f"/api/projects/{project_id}/takes/take_01/activate").status_code == 401
    assert (
        client.patch(f"/api/projects/{project_id}/takes/take_01", json={"label": "x"}).status_code
        == 401
    )
    assert client.delete(f"/api/projects/{project_id}/takes/take_01").status_code == 401

    # 1. Activate take_01 -> persists as activeTakeId
    act_res = client.put(f"/api/projects/{project_id}/takes/take_01/activate", headers=headers)
    assert act_res.status_code == 200
    act_bundle = ProjectBundle.model_validate(act_res.json())
    assert act_bundle.audio_meta.active_take_id == "take_01"
    assert act_bundle.manifest.active_take_id == "take_01"

    # 2. Rename / update take_01 metadata via PATCH
    patch_res = client.patch(
        f"/api/projects/{project_id}/takes/take_01",
        headers=headers,
        json={"label": "Expressive Nocturne Take", "deviceName": "Yamaha C5 Stereo Pair"},
    )
    assert patch_res.status_code == 200
    patch_json = patch_res.json()
    t1 = next(t for t in patch_json["audioMeta"]["takes"] if t["takeId"] == "take_01")
    assert t1["label"] == "Expressive Nocturne Take"
    assert t1["deviceName"] == "Yamaha C5 Stereo Pair"

    # Clear label cleanly with empty string
    clear_res = client.patch(
        f"/api/projects/{project_id}/takes/take_01",
        headers=headers,
        json={"label": "   "},
    )
    assert clear_res.status_code == 200
    t1_cleared = next(
        t for t in clear_res.json()["audioMeta"]["takes"] if t["takeId"] == "take_01"
    )
    assert t1_cleared["label"] is None

    # 3. Delete active take_01 -> removes files, cleans compRegions, activates take_02
    del1 = client.delete(f"/api/projects/{project_id}/takes/take_01", headers=headers)
    assert del1.status_code == 200
    del1_bundle = ProjectBundle.model_validate(del1.json())
    assert [t.take_id for t in del1_bundle.audio_meta.takes] == ["take_02"]
    assert del1_bundle.audio_meta.active_take_id == "take_02"
    assert del1_bundle.manifest.active_take_id == "take_02"
    assert del1_bundle.audio_meta.comp_regions == []
    assert not (pdir / "audio" / "takes" / "take_01.flac").exists()
    assert not (pdir / "audio" / "peaks" / "take_01.peaks.bin").exists()
    assert (pdir / "audio" / "takes" / "take_02.flac").is_file()

    # 4. Delete final remaining take_02 -> activeTakeId becomes None
    del2 = client.delete(f"/api/projects/{project_id}/takes/take_02", headers=headers)
    assert del2.status_code == 200
    del2_bundle = ProjectBundle.model_validate(del2.json())
    assert del2_bundle.audio_meta.takes == []
    assert del2_bundle.audio_meta.active_take_id is None
    assert del2_bundle.manifest.active_take_id is None
    assert not (pdir / "audio" / "takes" / "take_02.flac").exists()

    # 5. Missing take returns 404
    missing_act = client.put(
        f"/api/projects/{project_id}/takes/missing/activate",
        headers=headers,
    )
    assert missing_act.status_code == 404
    assert (
        client.patch(
            f"/api/projects/{project_id}/takes/missing",
            headers=headers,
            json={"label": "Nope"},
        ).status_code
        == 404
    )
    assert (
        client.delete(f"/api/projects/{project_id}/takes/missing", headers=headers).status_code
        == 404
    )


def test_snapshots_camelcase_contract_and_layer0_preservation(tmp_path: Path) -> None:
    client, token, project_id, _pdir = _seed_project_with_two_takes(tmp_path)
    headers = {"Authorization": f"Bearer {token}"}

    # 1. Create named snapshot
    snap_create = client.post(
        f"/api/projects/{project_id}/snapshots",
        headers=headers,
        json={"name": "First Clean Pass", "description": "Before editing barlines"},
    )
    assert snap_create.status_code == 201
    created = snap_create.json()
    assert set(created.keys()) >= {
        "snapshotId",
        "name",
        "description",
        "createdAtIso",
        "score",
        "pinnedOverrides",
    }
    snap_id = created["snapshotId"]

    # 2. List snapshots -> clean camelCase SnapshotSummary
    snap_list = client.get(f"/api/projects/{project_id}/snapshots", headers=headers)
    assert snap_list.status_code == 200
    items = snap_list.json()
    assert len(items) == 1
    assert items[0]["snapshotId"] == snap_id
    assert items[0]["name"] == "First Clean Pass"
    assert items[0]["measureCount"] == 4
    assert "createdAtIso" in items[0]

    # 3. Mutate score title & pin Bar 2
    proj = client.get(f"/api/projects/{project_id}", headers=headers).json()
    proj["score"]["metadata"]["title"] = "Modified Title"
    assert (
        client.put(
            f"/api/projects/{project_id}",
            headers=headers,
            json={"score": proj["score"]},
        ).status_code
        == 200
    )
    assert (
        client.put(
            f"/api/projects/{project_id}/pins",
            headers=headers,
            json={"toggleMeasureNumber": 2},
        ).status_code
        == 200
    )

    # 4. Restore snapshot -> score title & pins revert while Layer 0 takes stay intact!
    restored = client.post(
        f"/api/projects/{project_id}/snapshots/{snap_id}/restore",
        headers=headers,
    )
    assert restored.status_code == 200
    restored_json = restored.json()
    assert restored_json["score"]["metadata"]["title"] == "Multi-Take Session"
    assert restored_json["pinnedOverrides"]["pinnedMeasureNumbers"] == []
    assert len(restored_json["audioMeta"]["takes"]) == 2

    # 5. Delete snapshot -> 204 and list is empty
    del_snap = client.delete(
        f"/api/projects/{project_id}/snapshots/{snap_id}",
        headers=headers,
    )
    assert del_snap.status_code == 204
    assert client.get(f"/api/projects/{project_id}/snapshots", headers=headers).json() == []
