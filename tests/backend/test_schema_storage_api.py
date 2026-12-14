"""Comprehensive M0 tests for Rubato schema, atomic `.pscribe` storage, ZIP I/O, REST API & WS."""

from __future__ import annotations

import io
import json
import zipfile
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from rubato.api import create_app
from rubato.schema import (
    PPQ,
    SCHEMA_VERSION,
    CopilotSettings,
    MusicalityParams,
    PerformanceNote,
    ProjectBundle,
    ProjectCommand,
    ScoreDocument,
    TranscriptionProviderSettings,
)
from rubato.schema.export_json_schema import SCHEMA_EXPORTS
from rubato.storage import (
    ProjectLibrary,
    PscribeFormatError,
    atomic_write_text,
    export_pscribe_zip,
    import_pscribe_zip,
    read_pscribe_dir,
    write_pscribe_dir,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
NOCTURNE_FIXTURE = REPO_ROOT / "tests" / "fixtures" / "nocturne_sample.pscribe"
JSON_SCHEMA_DIR = REPO_ROOT / "shared" / "schema" / "json"


# ---------------------------------------------------------------------------
# 1. Schema & Fixture Invariants
# ---------------------------------------------------------------------------


def test_schema_camel_and_snake_roundtrip() -> None:
    note_from_snake = PerformanceNote(
        perf_note_id="pn_test_1",
        onset_ms=120.5,
        offset_ms=540.0,
        effective_offset_ms=720.0,
        pitch_midi=60,
        velocity=84,
        onset_confidence=0.96,
        frame_confidence=0.93,
        source="ml_amt",
    )
    dumped = json.loads(note_from_snake.model_dump_json())
    assert dumped["perfNoteId"] == "pn_test_1"
    assert dumped["onsetMs"] == 120.5
    assert dumped["pitchMidi"] == 60

    note_from_camel = PerformanceNote.model_validate(dumped)
    assert note_from_camel == note_from_snake


def test_copilot_and_transcription_settings_defaults() -> None:
    copilot = CopilotSettings()
    assert copilot.enabled is False
    assert copilot.provider == "disabled"
    assert copilot.allow_audio_excerpts is False

    tailscale_copilot = CopilotSettings(
        enabled=True,
        provider="ollama",
        endpoint_url="http://gpu-host.tailnet.ts.net:11434",
        model="qwen2.5:14b",
        is_remote_tailscale_or_lan=True,
    )
    wire = tailscale_copilot.model_dump()
    assert wire["endpointUrl"] == "http://gpu-host.tailnet.ts.net:11434"
    assert wire["isRemoteTailscaleOrLan"] is True

    gemini_copilot = CopilotSettings(
        enabled=True,
        provider="gemini",
        model="gemini-2.5-flash",
        api_key_env_var="GEMINI_API_KEY",
        allow_audio_excerpts=True,
    )
    assert gemini_copilot.provider == "gemini"

    tx = TranscriptionProviderSettings()
    assert tx.active_provider == "local_transkun_v2"
    assert tx.fallback_provider == "local_basic_pitch"

    params = MusicalityParams()
    assert params.hand_split_strategy == "auto_smart"
    assert params.max_voices_per_staff == 2


def test_exported_json_schemas_exist_and_valid() -> None:
    assert JSON_SCHEMA_DIR.is_dir()
    for filename in SCHEMA_EXPORTS:
        schema_path = JSON_SCHEMA_DIR / filename
        assert schema_path.is_file(), f"Missing exported JSON schema: {filename}"
        parsed = json.loads(schema_path.read_text(encoding="utf-8"))
        assert parsed["$schema"] == "https://json-schema.org/draft/2020-12/schema"
        assert "properties" in parsed


def test_nocturne_fixture_complete_and_musically_valid() -> None:
    bundle = read_pscribe_dir(NOCTURNE_FIXTURE)
    assert bundle.manifest.schema_version == SCHEMA_VERSION
    assert bundle.score.ppq == PPQ
    assert bundle.score.metadata.title == "Nocturne in C Minor"
    assert len(bundle.score.measures) == 44
    assert bundle.performance is not None
    assert bundle.musicality is not None

    perf_ids = {n.perf_note_id for n in bundle.performance.notes}
    seen_note_ids: set[str] = set()
    tied_perf_usage: dict[str, int] = {}
    editorial_count = 0
    tuplet_notes = 0
    grace_notes = 0

    for measure in bundle.score.measures:
        voice_slots: dict[tuple[int, int], dict[int, int]] = {}
        for note in measure.notes:
            assert note.note_id not in seen_note_ids
            seen_note_ids.add(note.note_id)
            if not note.source_perf_note_ids:
                editorial_count += 1
            for pid in note.source_perf_note_ids:
                assert pid in perf_ids
                tied_perf_usage[pid] = tied_perf_usage.get(pid, 0) + 1
            if note.tuplet_id:
                tuplet_notes += 1
            if note.grace:
                grace_notes += 1
                continue
            voice_slots.setdefault((note.staff, note.voice), {})[note.onset_tick] = (
                note.duration_ticks
            )

        for rest in measure.rests:
            voice_slots.setdefault((rest.staff, rest.voice), {})[rest.onset_tick] = (
                rest.duration_ticks
            )

        for key, slots in voice_slots.items():
            assert sum(slots.values()) == measure.duration_ticks, (
                f"Measure {measure.measure_number} {key} duration mismatch"
            )

    # Confirm rich musicality features are genuinely present
    assert editorial_count >= 1  # 0:1 user-inserted pinned note
    assert any(count == 2 for count in tied_perf_usage.values())  # 1:2 cross-barline tie
    assert tuplet_notes >= 12
    assert grace_notes >= 4
    assert len(bundle.performance.pedal_events) >= 100
    assert len(bundle.musicality.tempo_map.anchors) == 44 * 4 + 1
    assert any(sp.kind == "slur" for sp in bundle.score.spanners)
    assert any(sp.kind == "hairpin" for sp in bundle.score.spanners)
    assert any(sp.kind == "pedal" for sp in bundle.score.spanners)
    assert any(sp.kind == "tie" for sp in bundle.score.spanners)

    # Round-trip whole bundle through JSON
    roundtripped = ProjectBundle.model_validate_json(bundle.model_dump_json())
    assert roundtripped == bundle


# ---------------------------------------------------------------------------
# 2. Atomic Storage & Portable `.pscribe` ZIP Export/Import
# ---------------------------------------------------------------------------


def test_atomic_write_and_pscribe_zip_compression_policy(tmp_path: Path) -> None:
    bundle = read_pscribe_dir(NOCTURNE_FIXTURE)
    proj_dir = tmp_path / "work.pscribe"
    updated_manifest = write_pscribe_dir(proj_dir, bundle)
    assert "score.json" in updated_manifest.checksums
    assert not list(proj_dir.glob(".*.tmp"))

    # Add synthetic FLAC audio + peaks + disposable exports_cache to verify compression policy
    fake_flac = b"fLaC" + b"\x00\x11\x22\x33" * 256
    atomic_write_text(proj_dir / "exports_cache" / "thumb.svg", "<svg/>")
    (proj_dir / "audio" / "takes").mkdir(parents=True, exist_ok=True)
    (proj_dir / "audio" / "takes" / "take_01.flac").write_bytes(fake_flac)
    (proj_dir / "audio" / "peaks").mkdir(parents=True, exist_ok=True)
    (proj_dir / "audio" / "peaks" / "take_01.peaks.bin").write_bytes(b"\x01\x02" * 128)

    zip_bytes = export_pscribe_zip(proj_dir)
    with zipfile.ZipFile(io.BytesIO(zip_bytes), "r") as zf:
        infos = {info.filename: info for info in zf.infolist()}
        assert "manifest.json" in infos
        assert "score.json" in infos
        assert "audio/takes/take_01.flac" in infos
        assert "audio/peaks/take_01.peaks.bin" in infos
        # exports_cache must be excluded
        assert not any(name.startswith("exports_cache/") for name in infos)
        # FLAC & binary peaks must be ZIP_STORED; JSON must be ZIP_DEFLATED
        assert infos["audio/takes/take_01.flac"].compress_type == zipfile.ZIP_STORED
        assert infos["audio/peaks/take_01.peaks.bin"].compress_type == zipfile.ZIP_STORED
        assert infos["score.json"].compress_type == zipfile.ZIP_DEFLATED
        assert infos["manifest.json"].compress_type == zipfile.ZIP_DEFLATED

    restored_dir = tmp_path / "restored.pscribe"
    restored = import_pscribe_zip(zip_bytes, restored_dir)
    assert restored.score.metadata.title == "Nocturne in C Minor"
    assert (restored_dir / "audio" / "takes" / "take_01.flac").read_bytes() == fake_flac


def test_import_pscribe_zip_rejects_zip_slip_and_bad_archives(tmp_path: Path) -> None:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("../escape.txt", "pwned")
    with pytest.raises(PscribeFormatError, match="traversal"):
        import_pscribe_zip(buf.getvalue(), tmp_path / "dest.pscribe")

    with pytest.raises(PscribeFormatError, match="Invalid ZIP"):
        import_pscribe_zip(b"not-a-zip", tmp_path / "dest2.pscribe")


def test_library_auto_seeds_nocturne_sample(tmp_path: Path) -> None:
    lib = ProjectLibrary(data_dir=tmp_path, seed_sample=True)
    projects = lib.list_projects()
    assert len(projects) == 1
    assert projects[0].project_id == "nocturne-c-minor-sample"
    assert projects[0].measure_count == 44
    assert projects[0].has_transcription is True


# ---------------------------------------------------------------------------
# 3. FastAPI REST API, Ephemeral Bearer Auth, CORS & WebSocket Event Hub
# ---------------------------------------------------------------------------


@pytest.fixture()
def api_client(tmp_path: Path) -> tuple[TestClient, str]:
    token = "test-ephemeral-token-12345"
    app = create_app(
        data_dir=tmp_path / "projects",
        auth_enabled=True,
        auth_token=token,
        seed_sample=True,
        mount_extensions=False,
    )
    return TestClient(app), token


def test_health_and_bearer_auth_enforcement(api_client: tuple[TestClient, str]) -> None:
    client, token = api_client
    headers = {"Authorization": f"Bearer {token}"}

    # Health is intentionally open for local liveness checks
    res = client.get("/api/health")
    assert res.status_code == 200
    body = res.json()
    assert body["status"] == "ok"
    assert body["app"] == "Rubato"
    assert body["tagline"] == "Play freely. Engrave faithfully."

    # Protected endpoints require valid bearer token
    assert client.get("/api/system/info").status_code == 401
    assert client.get("/api/projects").status_code == 401
    assert (
        client.get("/api/projects", headers={"Authorization": "Bearer wrong"}).status_code == 401
    )

    # Valid token works
    info_res = client.get("/api/system/info", headers=headers)
    assert info_res.status_code == 200
    info = info_res.json()
    assert info["app"] == "Rubato"
    assert info["authEnabled"] is True
    assert info["copilot"]["enabled"] is False
    assert info["transcription"]["activeProvider"] == "local_transkun_v2"


def test_cors_allows_localhost_vite_origin(api_client: tuple[TestClient, str]) -> None:
    client, _ = api_client
    res = client.options(
        "/api/projects",
        headers={
            "Origin": "http://localhost:5173",
            "Access-Control-Request-Method": "GET",
            "Access-Control-Request-Headers": "Authorization",
        },
    )
    assert res.status_code == 200
    assert res.headers.get("access-control-allow-origin") == "http://localhost:5173"


def test_projects_crud_commands_and_pscribe_export_import(
    api_client: tuple[TestClient, str],
) -> None:
    client, token = api_client
    headers = {"Authorization": f"Bearer {token}"}

    # 1. Seeded Nocturne project is immediately listed
    list_res = client.get("/api/projects", headers=headers)
    assert list_res.status_code == 200
    items = list_res.json()
    assert len(items) == 1
    assert items[0]["projectId"] == "nocturne-c-minor-sample"

    # 2. Fetch full Nocturne ProjectBundle
    get_res = client.get("/api/projects/nocturne-c-minor-sample", headers=headers)
    assert get_res.status_code == 200
    nocturne = ProjectBundle.model_validate(get_res.json())
    assert len(nocturne.score.measures) == 44

    # 3. Create a brand-new blank project
    create_res = client.post(
        "/api/projects",
        headers=headers,
        json={
            "name": "Prelude in D Minor",
            "composer": "Studio Pianist",
            "keySignature": {"fifths": -1, "mode": "minor"},
            "timeSignature": {"numerator": 3, "denominator": 4},
            "tempoBpm": 84,
        },
    )
    assert create_res.status_code == 201
    created = ProjectBundle.model_validate(create_res.json())
    pid = created.manifest.project_id
    assert pid == "prelude-in-d-minor"
    assert len(created.score.measures) == 4
    assert created.score.measures[0].duration_ticks == 3 * PPQ

    # 4. Update project score metadata via PUT
    updated_score = ScoreDocument.model_validate(created.score.model_dump())
    updated_score.metadata.title = "Prelude in D Minor (Revised)"
    put_res = client.put(
        f"/api/projects/{pid}",
        headers=headers,
        json={"score": updated_score.model_dump()},
    )
    assert put_res.status_code == 200
    assert put_res.json()["score"]["metadata"]["title"] == "Prelude in D Minor (Revised)"

    # 5. Append & list commands
    cmd = ProjectCommand(
        command_id="cmd_0002",
        command_type="update_metadata",
        timestamp_iso="2026-12-13T18:30:00Z",
        description="Updated score title",
        payload={"title": "Prelude in D Minor (Revised)"},
        inverse_payload={"title": "Prelude in D Minor"},
    )
    cmd_post = client.post(
        f"/api/projects/{pid}/commands",
        headers=headers,
        json=cmd.model_dump(),
    )
    assert cmd_post.status_code == 201
    cmds_res = client.get(f"/api/projects/{pid}/commands", headers=headers)
    assert cmds_res.status_code == 200
    assert len(cmds_res.json()) == 2

    # 6. Export portable `.pscribe` ZIP & re-import (verifies collision-safe new ID)
    exp_res = client.get(f"/api/projects/{pid}/export/pscribe", headers=headers)
    assert exp_res.status_code == 200
    assert exp_res.headers["content-type"] == "application/zip"
    assert f"{pid}.pscribe" in exp_res.headers["content-disposition"]

    imp_res = client.post(
        "/api/projects/import/pscribe",
        headers=headers,
        files={"file": (f"{pid}.pscribe", exp_res.content, "application/zip")},
    )
    assert imp_res.status_code == 201
    imported = ProjectBundle.model_validate(imp_res.json())
    assert imported.manifest.project_id != pid
    assert imported.score.metadata.title == "Prelude in D Minor (Revised)"

    # 7. Delete project & confirm 404
    del_res = client.delete(f"/api/projects/{pid}", headers=headers)
    assert del_res.status_code == 204
    assert client.get(f"/api/projects/{pid}", headers=headers).status_code == 404


def test_websocket_event_hub_auth_and_broadcast(api_client: tuple[TestClient, str]) -> None:
    client, token = api_client
    headers = {"Authorization": f"Bearer {token}"}

    # Unauthenticated WS connection is rejected with policy violation (1008)
    with (
        pytest.raises(WebSocketDisconnect) as exc_info,
        client.websocket_connect("/ws/nocturne-c-minor-sample"),
    ):
        pass
    assert exc_info.value.code == 1008

    # Authenticated WS receives connected event, pong, and live PUT broadcast
    with client.websocket_connect(f"/ws/nocturne-c-minor-sample?token={token}") as ws:
        connected = ws.receive_json()
        assert connected["event"] == "connected"
        assert connected["projectId"] == "nocturne-c-minor-sample"

        ws.send_json({"type": "ping"})
        pong = ws.receive_json()
        assert pong["event"] == "pong"

        # Trigger a PUT update and verify live broadcast arrives on the WS
        put_res = client.put(
            "/api/projects/nocturne-c-minor-sample",
            headers=headers,
            json={"name": "Nocturne in C Minor (Live)"},
        )
        assert put_res.status_code == 200
        update_evt = ws.receive_json()
        assert update_evt["event"] == "project_updated"
        assert update_evt["projectId"] == "nocturne-c-minor-sample"


def test_dev_mode_auth_disabled(tmp_path: Path) -> None:
    app = create_app(
        data_dir=tmp_path / "dev_projects",
        auth_enabled=False,
        seed_sample=False,
        mount_extensions=False,
    )
    client = TestClient(app)
    res = client.get("/api/projects")
    assert res.status_code == 200
    assert res.json() == []
