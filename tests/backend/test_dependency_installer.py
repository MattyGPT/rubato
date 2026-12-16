"""Wave 8 tests for Safe Allowlisted Dependency & Local AI Model Auto-Installer."""

from __future__ import annotations

import json
import sys
import time
from collections.abc import Callable
from pathlib import Path

import httpx
from fastapi.testclient import TestClient

from rubato.api import create_app
from rubato.api.dependencies import DependencyInstallerManager


def _wait_for_job(client: TestClient, headers: dict[str, str], job_id: str) -> dict:
    for _ in range(100):
        res = client.get(f"/api/system/dependencies/jobs/{job_id}", headers=headers)
        assert res.status_code == 200
        body = res.json()
        if body["status"] in ("succeeded", "failed"):
            return body
        time.sleep(0.02)
    raise AssertionError(f"Job {job_id} did not finish in time")


def test_dependency_probe_and_strict_allowlist_and_approval_guards(tmp_path: Path) -> None:
    token = "dep-guard-token"
    app = create_app(
        data_dir=tmp_path / "projects",
        auth_enabled=True,
        auth_token=token,
        seed_sample=False,
        mount_extensions=False,
    )

    def ollama_handler(request: httpx.Request) -> httpx.Response:
        if str(request.url).endswith("/api/tags"):
            return httpx.Response(200, json={"models": [{"name": "qwen2.5:14b"}]})
        return httpx.Response(404)

    app.state.dep_manager = DependencyInstallerManager(
        http_transport=httpx.MockTransport(ollama_handler),
        transkun_available_fn=lambda: False,
        basic_pitch_available_fn=lambda: True,
        demucs_available_fn=lambda: False,
        ffmpeg_which_fn=lambda _name: "/usr/bin/ffmpeg",
    )

    client = TestClient(app)
    headers = {"Authorization": f"Bearer {token}"}

    # Auth required
    assert client.get("/api/system/dependencies").status_code == 401
    assert (
        client.post(
            "/api/system/dependencies/install",
            json={"dependencyId": "basic_pitch_onnx", "approve": True},
        ).status_code
        == 401
    )

    # Probe returns accurate camelCase status & allRecommendedReady=False (transkun missing)
    probe = client.get("/api/system/dependencies", headers=headers)
    assert probe.status_code == 200
    body = probe.json()
    assert body["allRecommendedReady"] is False
    by_id = {d["id"]: d for d in body["dependencies"]}
    assert set(by_id.keys()) == {
        "transkun_v2",
        "basic_pitch_onnx",
        "ffmpeg",
        "demucs_stems",
        "ollama_llm",
    }
    assert by_id["demucs_stems"]["recommended"] is False
    assert by_id["demucs_stems"]["installed"] is False
    assert by_id["demucs_stems"]["canAutoInstall"] is True
    assert by_id["transkun_v2"]["installed"] is False
    assert by_id["transkun_v2"]["canAutoInstall"] is True
    assert by_id["basic_pitch_onnx"]["installed"] is True
    assert by_id["ffmpeg"]["installed"] is True
    assert by_id["ffmpeg"]["canAutoInstall"] is False
    assert by_id["ollama_llm"]["installed"] is True
    assert by_id["ollama_llm"]["installedModels"] == ["qwen2.5:14b"]

    # Missing explicit approve=True MUST be rejected with HTTP 400
    no_approve = client.post(
        "/api/system/dependencies/install",
        headers=headers,
        json={"dependencyId": "basic_pitch_onnx", "approve": False},
    )
    assert no_approve.status_code == 400
    assert "approve=true" in no_approve.json()["detail"]

    # Disallowed arbitrary dependency ID MUST be rejected with HTTP 400
    bad_id = client.post(
        "/api/system/dependencies/install",
        headers=headers,
        json={"dependencyId": "rm -rf /", "approve": True},
    )
    assert bad_id.status_code == 400
    assert "allowlist" in bad_id.json()["detail"]

    # Unknown job ID returns 404
    assert client.get("/api/system/dependencies/jobs/nope", headers=headers).status_code == 404


def test_dependency_install_jobs_basic_pitch_transkun_and_ollama(tmp_path: Path) -> None:
    token = "dep-jobs-token"
    app = create_app(
        data_dir=tmp_path / "projects",
        auth_enabled=True,
        auth_token=token,
        seed_sample=False,
        mount_extensions=False,
    )

    transkun_state = {"installed": False}
    demucs_state = {"installed": False}
    seen_cmds: list[list[str]] = []
    seen_pulls: list[dict] = []

    def fake_bp_download(
        progress_cb: Callable[[int, int | None, str], None],
    ) -> Path:
        progress_cb(0, None, "Downloading basic-pitch-nmp.onnx...")
        progress_cb(50_000, 100_000, "Downloading basic-pitch-nmp.onnx")
        progress_cb(100_000, 100_000, "Verified basic-pitch-nmp.onnx")
        return tmp_path / "basic-pitch-nmp.onnx"

    def fake_subprocess(cmd: list[str], on_line: Callable[[str], None]) -> int:
        seen_cmds.append(cmd)
        if "demucs" in cmd:
            on_line("Installed demucs==4.0.1")
            demucs_state["installed"] = True
        else:
            on_line("Downloading torch-2.15.0+cpu...")
            on_line("Installed transkun==2.0.1")
            transkun_state["installed"] = True
        return 0

    def fake_ollama(request: httpx.Request) -> httpx.Response:
        if str(request.url).endswith("/api/pull"):
            seen_pulls.append(json.loads(request.content.decode("utf-8")))
            stream_lines = "\n".join(
                [
                    json.dumps({"status": "pulling manifest"}),
                    json.dumps({"status": "downloading", "completed": 500, "total": 1000}),
                    json.dumps({"status": "success", "completed": 1000, "total": 1000}),
                ]
            )
            return httpx.Response(200, text=stream_lines)
        if str(request.url).endswith("/api/tags"):
            return httpx.Response(200, json={"models": [{"name": "qwen2.5:7b"}]})
        return httpx.Response(404)

    app.state.dep_manager = DependencyInstallerManager(
        http_transport=httpx.MockTransport(fake_ollama),
        subprocess_runner=fake_subprocess,
        basic_pitch_downloader=fake_bp_download,
        transkun_available_fn=lambda: transkun_state["installed"],
        basic_pitch_available_fn=lambda: True,
        demucs_available_fn=lambda: demucs_state["installed"],
        ffmpeg_which_fn=lambda _name: "/usr/bin/ffmpeg",
    )

    client = TestClient(app)
    headers = {"Authorization": f"Bearer {token}"}

    # 1. basic_pitch_onnx download job
    r_bp = client.post(
        "/api/system/dependencies/install",
        headers=headers,
        json={"dependencyId": "basic_pitch_onnx", "approve": True},
    )
    assert r_bp.status_code == 202
    bp_done = _wait_for_job(client, headers, r_bp.json()["jobId"])
    assert bp_done["status"] == "succeeded"
    assert bp_done["progressPct"] == 100.0

    # 2. transkun_v2 venv-isolated install job
    r_tk = client.post(
        "/api/system/dependencies/install",
        headers=headers,
        json={"dependencyId": "transkun_v2", "approve": True},
    )
    assert r_tk.status_code == 202
    tk_done = _wait_for_job(client, headers, r_tk.json()["jobId"])
    assert tk_done["status"] == "succeeded"
    assert tk_done["progressPct"] == 100.0
    assert len(seen_cmds) == 1
    assert sys.executable in seen_cmds[0]
    assert "transkun" in seen_cmds[0]

    # Probe now reports allRecommendedReady == True!
    probe_after = client.get("/api/system/dependencies", headers=headers).json()
    assert probe_after["allRecommendedReady"] is True

    # 3. ollama_model streaming pull job
    r_ol = client.post(
        "/api/system/dependencies/install",
        headers=headers,
        json={
            "dependencyId": "ollama_model",
            "modelName": "qwen2.5:7b",
            "endpointUrl": "http://gpu-host.tailnet.ts.net:11434",
            "approve": True,
        },
    )
    assert r_ol.status_code == 202
    ol_done = _wait_for_job(client, headers, r_ol.json()["jobId"])
    assert ol_done["status"] == "succeeded"
    assert ol_done["progressPct"] == 100.0
    assert seen_pulls == [{"name": "qwen2.5:7b", "stream": True}]

    # 4. demucs_stems venv-isolated optional install job (never passes --upgrade)
    r_dm = client.post(
        "/api/system/dependencies/install",
        headers=headers,
        json={"dependencyId": "demucs_stems", "approve": True},
    )
    assert r_dm.status_code == 202
    dm_done = _wait_for_job(client, headers, r_dm.json()["jobId"])
    assert dm_done["status"] == "succeeded"
    assert dm_done["progressPct"] == 100.0
    assert len(seen_cmds) == 2
    assert "demucs" in seen_cmds[1]
    assert "--upgrade" not in seen_cmds[1]
    assert "-U" not in seen_cmds[1]
