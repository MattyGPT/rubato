"""Wave 5 tests: Copilot preservePlayedPitches, mid-song key/meter, /models & static SPA serving."""

from __future__ import annotations

import base64
import io
import json
from pathlib import Path

import httpx
import numpy as np
import soundfile as sf
from fastapi.testclient import TestClient

from rubato.api import create_app
from rubato.copilot.patch_validator import validate_copilot_response
from rubato.copilot.providers import (
    CopilotRuntimeState,
    MusicalityCopilotClient,
    _encode_audio_excerpt_b64,
)
from rubato.copilot.router import get_copilot_client
from rubato.schema import (
    CopilotSettings,
    ScoreDocument,
    ScoreMeasure,
    ScoreNote,
    SpelledPitch,
)


def _sample_score() -> ScoreDocument:
    """Create a 4-measure score with F#4 (MIDI 66) in Bar 1 and C4 (MIDI 60) in Bar 2."""
    return ScoreDocument(
        measures=[
            ScoreMeasure(
                measure_id="m_01",
                measure_number=1,
                duration_ticks=3840,
                notes=[
                    ScoreNote(
                        note_id="n_fsharp",
                        pitch=SpelledPitch(step="F", alter=1, octave=4),  # MIDI 66
                        onset_tick=0,
                        duration_ticks=3840,
                        notated_duration="whole",
                        staff=1,
                        voice=1,
                    )
                ],
            ),
            ScoreMeasure(
                measure_id="m_02",
                measure_number=2,
                duration_ticks=3840,
                notes=[
                    ScoreNote(
                        note_id="n_c4",
                        pitch=SpelledPitch(step="C", alter=0, octave=4),  # MIDI 60
                        onset_tick=0,
                        duration_ticks=3840,
                        notated_duration="whole",
                        staff=1,
                        voice=1,
                    )
                ],
            ),
            ScoreMeasure(
                measure_id="m_03",
                measure_number=3,
                duration_ticks=3840,
                notes=[],
            ),
            ScoreMeasure(
                measure_id="m_04",
                measure_number=4,
                duration_ticks=3840,
                notes=[],
            ),
        ]
    )


# ---------------------------------------------------------------------------
# 1. Preserve Played Pitches Mathematical Enforcement
# ---------------------------------------------------------------------------


def test_preserve_played_pitches_allows_enharmonic_rejects_semitone_change() -> None:
    score = _sample_score()
    payload = {
        "suggestions": [
            {
                "scope": "cleanup",
                "title": "Respell F#4 as Gb4 (same MIDI 66)",
                "rationale": "Matches flat harmonic context.",
                "startMeasure": 1,
                "endMeasure": 1,
                "commands": [
                    {
                        "commandType": "modify_note_pitch",
                        "description": "Respell F#4 -> Gb4",
                        "payload": {
                            "noteId": "n_fsharp",
                            "pitch": {"step": "G", "alter": -1, "octave": 4},
                        },
                    }
                ],
            },
            {
                "scope": "cleanup",
                "title": "Change F#4 to G4 (alters sounding MIDI 66 -> 67)",
                "rationale": "Diationic snap attempt.",
                "startMeasure": 1,
                "endMeasure": 1,
                "commands": [
                    {
                        "commandType": "modify_note_pitch",
                        "description": "Change F#4 -> G4",
                        "payload": {
                            "noteId": "n_fsharp",
                            "pitch": {"step": "G", "alter": 0, "octave": 4},
                        },
                    }
                ],
            },
        ]
    }

    # With preserve_played_pitches=True (default): enharmonic passes, semitone change rejected!
    strict = validate_copilot_response(payload, score, preserve_played_pitches=True)
    assert len(strict.suggestions) == 1
    assert strict.suggestions[0].commands[0].payload["pitch"]["step"] == "G"
    assert strict.suggestions[0].commands[0].payload["pitch"]["alter"] == -1
    assert any("preservePlayedPitches=True" in r for r in strict.rejected_reasons)

    # With preserve_played_pitches=False: BOTH suggestions pass!
    permissive = validate_copilot_response(payload, score, preserve_played_pitches=False)
    assert len(permissive.suggestions) == 2
    assert permissive.rejected_reasons == []


# ---------------------------------------------------------------------------
# 2. Mid-Song Key Signature & Custom Odd Time Signature Copilot Commands
# ---------------------------------------------------------------------------


def test_copilot_mid_song_key_and_odd_meter_validation() -> None:
    score = _sample_score()
    payload = {
        "suggestions": [
            {
                "scope": "meter_key",
                "title": "Modulate to D Major at Bar 2 and shift to 7/8 then 11/16",
                "rationale": "Matches harmonic modulation and asymmetric phrase grouping.",
                "startMeasure": 2,
                "endMeasure": 4,
                "commands": [
                    {
                        "commandType": "set_measure_key_signature",
                        "description": "Key change to D Major at Bar 2",
                        "payload": {
                            "measureNumber": 2,
                            "keySignature": {"fifths": 2, "mode": "major"},
                        },
                    },
                    {
                        "commandType": "set_measure_time_signature",
                        "description": "Odd 7/8 meter at Bar 3",
                        "payload": {
                            "measureNumber": 3,
                            "timeSignature": {"numerator": 7, "denominator": 8},
                        },
                    },
                    {
                        "commandType": "set_measure_time_signature",
                        "description": "Odd 11/16 meter at Bar 4",
                        "payload": {
                            "measureNumber": 4,
                            "timeSignature": {"numerator": 11, "denominator": 16},
                        },
                    },
                ],
            },
            {
                "scope": "meter_key",
                "title": "Invalid out-of-range key and denominator",
                "rationale": "Should be safely rejected.",
                "startMeasure": 2,
                "endMeasure": 3,
                "commands": [
                    {
                        "commandType": "set_measure_key_signature",
                        "description": "Invalid fifths=9",
                        "payload": {
                            "measureNumber": 2,
                            "keySignature": {"fifths": 9, "mode": "major"},
                        },
                    },
                    {
                        "commandType": "set_measure_time_signature",
                        "description": "Invalid denominator=6",
                        "payload": {
                            "measureNumber": 3,
                            "timeSignature": {"numerator": 5, "denominator": 6},
                        },
                    },
                    {
                        "commandType": "set_measure_time_signature",
                        "description": "Invalid measure=99",
                        "payload": {
                            "measureNumber": 99,
                            "timeSignature": {"numerator": 3, "denominator": 4},
                        },
                    },
                ],
            },
        ]
    }

    res = validate_copilot_response(payload, score)
    assert len(res.suggestions) == 1
    cmds = res.suggestions[0].commands
    assert len(cmds) == 3
    assert cmds[0].command_type == "set_measure_key_signature"
    assert cmds[0].payload == {"measureNumber": 2, "keySignature": {"fifths": 2, "mode": "major"}}
    assert cmds[1].command_type == "set_measure_time_signature"
    assert cmds[1].payload == {
        "measureNumber": 3,
        "timeSignature": {"numerator": 7, "denominator": 8},
    }
    assert cmds[2].payload == {
        "measureNumber": 4,
        "timeSignature": {"numerator": 11, "denominator": 16},
    }
    assert len(res.rejected_reasons) == 3


# ---------------------------------------------------------------------------
# 3. Copilot Model Discovery (`GET /api/copilot/models`) & Prompt Constraint
# ---------------------------------------------------------------------------


def test_copilot_list_models_ollama_and_offline_guard(tmp_path: Path) -> None:
    seen_urls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen_urls.append(str(request.url))
        if str(request.url).endswith("/api/tags"):
            return httpx.Response(
                200,
                json={
                    "models": [
                        {"name": "qwen2.5:14b"},
                        {"name": "llama3.1:8b"},
                    ]
                },
            )
        if str(request.url).endswith("/v1/models"):
            return httpx.Response(
                200,
                json={"data": [{"id": "qwen2.5-32b-instruct"}]},
            )
        return httpx.Response(404)

    transport = httpx.MockTransport(handler)

    # Disabled default -> zero network calls!
    offline_client = MusicalityCopilotClient(
        state=CopilotRuntimeState(settings=CopilotSettings(enabled=False, provider="disabled")),
        transport=transport,
    )
    offline_res = offline_client.list_models()
    assert offline_res["ok"] is False
    assert offline_res["models"] == []
    assert seen_urls == []

    # Remote Tailscale Ollama -> discovers models cleanly
    ollama_client = MusicalityCopilotClient(
        state=CopilotRuntimeState(
            settings=CopilotSettings(
                enabled=True,
                provider="ollama",
                endpoint_url="http://gpu-host.tailnet.ts.net:11434",
                is_remote_tailscale_or_lan=True,
            )
        ),
        transport=transport,
    )
    ollama_res = ollama_client.list_models()
    assert ollama_res["ok"] is True
    assert ollama_res["models"] == ["qwen2.5:14b", "llama3.1:8b"]
    assert "http://gpu-host.tailnet.ts.net:11434/api/tags" in seen_urls

    # OpenAI-compatible LAN endpoint -> discovers /v1/models
    oai_res = ollama_client.list_models(
        provider_override="openai_compatible",
        endpoint_override="http://gpu-host.tailnet.ts.net:8000/v1",
    )
    assert oai_res["ok"] is True
    assert oai_res["models"] == ["qwen2.5-32b-instruct"]

    # FastAPI GET /api/copilot/models (disabled default => ok=False, 0 calls)
    token = "wave5-token"
    app = create_app(
        data_dir=tmp_path / "projects",
        auth_enabled=True,
        auth_token=token,
        seed_sample=False,
        mount_extensions=True,
    )
    singleton = get_copilot_client()
    prev_settings = singleton.state.settings
    try:
        singleton.state.settings = CopilotSettings(enabled=False, provider="disabled")
        tc = TestClient(app)
        assert tc.get("/api/copilot/models").status_code == 401
        r = tc.get("/api/copilot/models", headers={"Authorization": f"Bearer {token}"})
        assert r.status_code == 200
        assert r.json()["ok"] is False
        assert r.json()["models"] == []
    finally:
        singleton.state.settings = prev_settings


def test_copilot_prompt_includes_preserve_played_pitches_instruction() -> None:
    captured_bodies: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured_bodies.append(json.loads(request.content.decode("utf-8")))
        return httpx.Response(
            200,
            json={
                "message": {
                    "content": json.dumps(
                        {
                            "suggestions": [
                                {
                                    "scope": "cleanup",
                                    "title": "Bad semitone change",
                                    "rationale": "Should be blocked by validator",
                                    "startMeasure": 1,
                                    "endMeasure": 1,
                                    "commands": [
                                        {
                                            "commandType": "modify_note_pitch",
                                            "description": "Change F#4 to G4",
                                            "payload": {
                                                "noteId": "n_fsharp",
                                                "pitch": {"step": "G", "alter": 0, "octave": 4},
                                            },
                                        }
                                    ],
                                }
                            ]
                        }
                    )
                }
            },
        )

    client = MusicalityCopilotClient(
        state=CopilotRuntimeState(
            settings=CopilotSettings(
                enabled=True,
                provider="ollama",
                endpoint_url="http://gpu-host.tailnet.ts.net:11434",
                model="qwen2.5:14b",
            )
        ),
        transport=httpx.MockTransport(handler),
    )
    score = _sample_score()
    res = client.suggest_refinements(score, preserve_played_pitches=True)
    assert len(captured_bodies) == 1
    user_msg = captured_bodies[0]["messages"][1]["content"]
    assert "preservePlayedPitches=true" in user_msg
    assert "NEVER alter the sounding MIDI piano key" in user_msg
    assert res.suggestions == []
    assert any("preservePlayedPitches=True" in r for r in res.rejected_reasons)


# ---------------------------------------------------------------------------
# 4. Zero-HMR Standalone Static SPA Serving (`RUBATO_SERVE_STATIC=1`)
# ---------------------------------------------------------------------------


def test_static_spa_serving_injects_token_and_protects_api(tmp_path: Path) -> None:
    dist_dir = tmp_path / "dist"
    assets_dir = dist_dir / "assets"
    assets_dir.mkdir(parents=True)
    (dist_dir / "index.html").write_text(
        "<!doctype html><html><head><title>Rubato</title></head>"
        "<body><div id='root'></div></body></html>",
        encoding="utf-8",
    )
    (assets_dir / "app.js").write_text("console.log('rubato');", encoding="utf-8")
    (dist_dir / "favicon.svg").write_text("<svg/>", encoding="utf-8")

    token = "standalone-ephemeral-token-xyz"
    app = create_app(
        data_dir=tmp_path / "projects",
        auth_enabled=True,
        auth_token=token,
        seed_sample=True,
        mount_extensions=True,
        serve_static=True,
        frontend_dist_dir=dist_dir,
    )
    client = TestClient(app)

    # Root HTML injects window.__RUBATO_TOKEN__ and sets Cache-Control: no-store
    root_res = client.get("/")
    assert root_res.status_code == 200
    assert "text/html" in root_res.headers["content-type"]
    assert root_res.headers.get("cache-control") == "no-store"
    assert f'window.__RUBATO_TOKEN__="{token}";' in root_res.text

    # Static assets & favicon served cleanly
    js_res = client.get("/assets/app.js")
    assert js_res.status_code == 200
    assert "rubato" in js_res.text
    fav_res = client.get("/favicon.svg")
    assert fav_res.status_code == 200

    # API routes still enforced & unknown /api/* returns 404 (not index.html!)
    assert client.get("/api/projects").status_code == 401
    authed = client.get("/api/projects", headers={"Authorization": f"Bearer {token}"})
    assert authed.status_code == 200
    assert client.get("/api/does-not-exist").status_code == 404
    # API responses never leak the injected token script
    health_res = client.get("/api/health")
    assert health_res.status_code == 200
    assert "__RUBATO_TOKEN__" not in health_res.text


# ---------------------------------------------------------------------------
# 5. Wave 6 Copilot Pedal Ops (`add_pedal` & `set_pedal_style`)
# ---------------------------------------------------------------------------


def test_copilot_add_pedal_and_set_pedal_style_validation() -> None:
    score = _sample_score()
    payload = {
        "suggestions": [
            {
                "scope": "expression",
                "title": "Add Ped. * symbol at opening and switch all pedals to altpedstar",
                "rationale": "Clarifies sustain pedaling at the start of the phrase.",
                "startMeasure": 1,
                "endMeasure": 2,
                "commands": [
                    {
                        "commandType": "apply_copilot_patch",
                        "description": "Add Ped. * at Bar 1-2",
                        "payload": {
                            "op": "add_pedal",
                            "startMeasure": 1,
                            "endMeasure": 2,
                            "pedalStyle": "pedstar",
                        },
                    },
                    {
                        "commandType": "apply_copilot_patch",
                        "description": "Use Ped. line across entire piece",
                        "payload": {
                            "op": "set_pedal_style",
                            "pedalStyle": "altpedstar",
                            "applyToAll": True,
                        },
                    },
                ],
            },
            {
                "scope": "expression",
                "title": "Invalid pedal styles and out-of-range measures",
                "rationale": "Must be rejected safely.",
                "startMeasure": 1,
                "endMeasure": 2,
                "commands": [
                    {
                        "commandType": "apply_copilot_patch",
                        "description": "Bad style",
                        "payload": {
                            "op": "add_pedal",
                            "startMeasure": 1,
                            "endMeasure": 2,
                            "pedalStyle": "sparkle",
                        },
                    },
                    {
                        "commandType": "apply_copilot_patch",
                        "description": "Out-of-bounds endMeasure",
                        "payload": {
                            "op": "add_pedal",
                            "startMeasure": 2,
                            "endMeasure": 99,
                            "pedalStyle": "line",
                        },
                    },
                    {
                        "commandType": "apply_copilot_patch",
                        "description": "Non-bool applyToAll",
                        "payload": {
                            "op": "set_pedal_style",
                            "pedalStyle": "pedstar",
                            "applyToAll": "yes",
                        },
                    },
                ],
            },
        ]
    }

    res = validate_copilot_response(payload, score)
    assert len(res.suggestions) == 1
    cmds = res.suggestions[0].commands
    assert len(cmds) == 2
    assert cmds[0].payload["op"] == "add_pedal"
    assert cmds[0].payload["startMeasure"] == 1
    assert cmds[0].payload["endMeasure"] == 2
    assert cmds[0].payload["pedalStyle"] == "pedstar"
    assert cmds[1].payload["op"] == "set_pedal_style"
    assert cmds[1].payload["pedalStyle"] == "altpedstar"
    assert cmds[1].payload["applyToAll"] is True
    assert len(res.rejected_reasons) == 3


# ---------------------------------------------------------------------------
# 6. Wave 7 Explicit httpx.Timeout & Valid 16 kHz Mono Audio Excerpt Extraction
# ---------------------------------------------------------------------------


def test_copilot_explicit_timeout_and_valid_audio_excerpt_encoding(tmp_path: Path) -> None:
    client = MusicalityCopilotClient(
        state=CopilotRuntimeState(settings=CopilotSettings(timeout_seconds=30.0))
    )
    with client._client() as http_client:
        assert http_client.timeout.connect == 8.0
        assert http_client.timeout.read == 30.0
        assert http_client.timeout.write == 15.0
        assert http_client.timeout.pool == 8.0

    # Create a 25-second 48 kHz stereo FLAC and force excerpt downsampling via a low max_bytes cap
    sr = 48000
    t = np.arange(sr * 25, dtype=np.float32) / float(sr)
    sig = 0.2 * np.sin(2.0 * np.pi * 440.0 * t)
    stereo = np.stack([sig, sig * 0.8], axis=1)
    flac_path = tmp_path / "long_take.flac"
    sf.write(flac_path, stereo, sr, format="FLAC", subtype="PCM_24")

    encoded = _encode_audio_excerpt_b64(flac_path, max_bytes=1024, max_seconds=20.0)
    assert encoded is not None
    mime, b64_str = encoded
    assert mime == "audio/flac"

    decoded_bytes = base64.b64decode(b64_str)
    assert decoded_bytes[:4] == b"fLaC"
    info = sf.info(io.BytesIO(decoded_bytes))
    assert info.samplerate == 16000
    assert info.channels == 1
    assert 19.5 <= info.duration <= 20.5


def test_copilot_settings_persist_across_restart_without_api_key(tmp_path: Path) -> None:
    data_dir = tmp_path / "projects"
    token = "persist-token"
    headers = {"Authorization": f"Bearer {token}"}

    app1 = create_app(
        data_dir=data_dir,
        auth_enabled=True,
        auth_token=token,
        seed_sample=False,
        mount_extensions=True,
    )
    tc1 = TestClient(app1)
    assert tc1.get("/api/copilot/config", headers=headers).json()["settings"]["enabled"] is False

    r_put = tc1.put(
        "/api/copilot/config",
        headers=headers,
        json={
            "settings": {
                "enabled": True,
                "provider": "openai_compatible",
                "endpointUrl": "http://127.0.0.1:1234/v1",
                "model": "qwen/qwen4-35b-a3b",
                "timeoutSeconds": 120,
                "isRemoteTailscaleOrLan": False,
            },
            "apiKey": "sk-secret-must-never-touch-disk",
        },
    )
    assert r_put.status_code == 200

    cfg_file = data_dir / ".rubato-copilot-settings.json"
    assert cfg_file.is_file()
    raw_disk = cfg_file.read_text(encoding="utf-8")
    assert "sk-secret-must-never-touch-disk" not in raw_disk
    assert "qwen/qwen4-35b-a3b" in raw_disk

    # Simulate full app restart by resetting singleton and creating a fresh app on same data_dir
    singleton = get_copilot_client()
    singleton.state.settings = CopilotSettings()
    singleton.state.runtime_api_key = None

    app2 = create_app(
        data_dir=data_dir,
        auth_enabled=True,
        auth_token=token,
        seed_sample=False,
        mount_extensions=True,
    )
    tc2 = TestClient(app2)
    restored = tc2.get("/api/copilot/config", headers=headers).json()
    assert restored["settings"]["enabled"] is True
    assert restored["settings"]["provider"] == "openai_compatible"
    assert restored["settings"]["endpointUrl"] == "http://127.0.0.1:1234/v1"
    assert restored["settings"]["model"] == "qwen/qwen4-35b-a3b"
    assert restored["settings"]["timeoutSeconds"] == 120.0
    assert restored["hasApiKey"] is False
    # Clean up singleton for subsequent tests
    singleton.state.settings = CopilotSettings()
