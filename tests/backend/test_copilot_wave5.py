"""Wave 5 tests: Copilot preservePlayedPitches, mid-song key/meter, /models & static SPA serving."""

from __future__ import annotations

import base64
import io
import json
from pathlib import Path

import httpx
import numpy as np
import pytest
import soundfile as sf
from fastapi.testclient import TestClient

from rubato.api import create_app
from rubato.copilot.patch_validator import validate_copilot_response
from rubato.copilot.providers import (
    COPILOT_MAX_OUTPUT_TOKENS,
    CopilotRuntimeState,
    MusicalityCopilotClient,
    _encode_audio_excerpt_b64,
    build_symbolic_score_context,
    parse_prompt_measure_range,
    parse_prompt_requested_count,
)
from rubato.copilot.router import get_copilot_client
from rubato.schema import (
    CopilotSettings,
    KeySignature,
    ScoreDocument,
    ScoreMeasure,
    ScoreNote,
    ScoreSpanner,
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


# ---------------------------------------------------------------------------
# 7. Wave 10: Long-Score Range Context, Count Parsing, 8192 Token Budget & Scope Aliases
# ---------------------------------------------------------------------------


def _long_score(num_measures: int = 259) -> ScoreDocument:
    """Create a realistic long piano score (default 259 bars, 10 RH + 10 LH notes/bar)."""
    measures: list[ScoreMeasure] = []
    for m_num in range(1, num_measures + 1):
        notes: list[ScoreNote] = []
        for idx in range(10):
            notes.append(
                ScoreNote(
                    note_id=f"n_{m_num}_rh_{idx}",
                    pitch=SpelledPitch(step="C", alter=0, octave=5),
                    onset_tick=idx * 320,
                    duration_ticks=320,
                    notated_duration="eighth",
                    staff=1,
                    voice=1,
                )
            )
            notes.append(
                ScoreNote(
                    note_id=f"n_{m_num}_lh_{idx}",
                    pitch=SpelledPitch(step="C", alter=0, octave=3),
                    onset_tick=idx * 320,
                    duration_ticks=320,
                    notated_duration="eighth",
                    staff=2,
                    voice=1,
                )
            )
        measures.append(
            ScoreMeasure(
                measure_id=f"m_{m_num:03d}",
                measure_number=m_num,
                duration_ticks=3840,
                notes=notes,
            )
        )
    return ScoreDocument(
        measures=measures,
        spanners=[
            ScoreSpanner(
                spanner_id="ped_200",
                kind="pedal",
                staff=2,
                start_measure=200,
                start_tick=0,
                end_measure=205,
                end_tick=3840,
                pedal_style="pedstar",
            )
        ],
    )


def test_copilot_prompt_range_and_count_parsers_on_259_bars() -> None:
    prompt = "tell me at least 20 changes to make in the last 100 measures"
    assert parse_prompt_measure_range(prompt, 259) == (160, 259)
    assert parse_prompt_requested_count(prompt) == 20

    # Tolerates real-world typo "meassures"
    assert (
        parse_prompt_measure_range(
            "tell me at least 20 changes to make in the last 100 meassures", 259
        )
        == (160, 259)
    )
    assert parse_prompt_measure_range("final 40 bars", 259) == (220, 259)
    assert parse_prompt_measure_range("first 24 measures", 259) == (1, 24)
    assert parse_prompt_measure_range("polish bars 150 to 259", 259) == (150, 259)
    assert parse_prompt_measure_range("from bar 80-120 add slurs", 259) == (80, 120)
    assert parse_prompt_measure_range("work on the second half", 259) == (130, 259)
    assert parse_prompt_measure_range("refine the first half", 259) == (1, 129)
    assert parse_prompt_measure_range("polish dynamics everywhere", 259) is None

    assert parse_prompt_requested_count("give me 12 suggestions for the ending") == 12
    assert parse_prompt_requested_count("propose 60 improvements") == 40  # clamped 1..40
    assert parse_prompt_requested_count("make the last 100 measures louder") is None


def test_copilot_symbolic_context_slices_last_100_and_samples_full_259_bars() -> None:
    score = _long_score(259)
    prompt = "tell me at least 20 changes to make in the last 100 measures"

    # Prompt-targeted range: spans 160..259 evenly within 80-bar compact cap (NOT bars 1..32!)
    ctx = build_symbolic_score_context(score, user_prompt=prompt)
    assert ctx["totalMeasures"] == 259
    assert ctx["contextMeasureRange"] == [160, 259]
    measure_nums = [m["m"] for m in ctx["measures"]]
    assert len(measure_nums) == 80
    assert measure_nums[0] == 160
    assert measure_nums[-1] == 259
    assert all(m >= 160 for m in measure_nums)
    assert ctx["contextSampled"] is True
    # >60 bars compact mode: <= 4 notes/hand, compact noteId:pitch/dur format, pedal flag preserved
    assert ctx["noteFormat"] == "noteId:pitch/dur"
    assert len(ctx["measures"][0]["rh"]) == 4
    assert len(ctx["measures"][0]["lh"]) == 4
    assert "@" not in ctx["measures"][0]["rh"][0]
    assert any(m.get("ped") is True for m in ctx["measures"] if 200 <= m["m"] <= 205)

    # Medium window (37..60 bars): exact 1:1 coverage, 6 notes/hand, compact format
    med_ctx = build_symbolic_score_context(score, start_measure=200, end_measure=249)
    assert len(med_ctx["measures"]) == 50
    assert "contextSampled" not in med_ctx
    assert med_ctx["noteFormat"] == "noteId:pitch/dur"
    assert len(med_ctx["measures"][0]["rh"]) == 6

    # Small window (<=36 bars): exact 1:1 coverage, 10 notes/hand, full tick+velocity format
    small_ctx = build_symbolic_score_context(score, start_measure=1, end_measure=24)
    assert len(small_ctx["measures"]) == 24
    assert "contextSampled" not in small_ctx
    assert small_ctx["noteFormat"] == "noteId:pitch@tick/dur/vVel"
    assert len(small_ctx["measures"][0]["rh"]) == 10
    assert "@" in small_ctx["measures"][0]["rh"][0]

    # Full-song context with no range prompt: spans 1..259 evenly (never truncated to [:32]!)
    full_ctx = build_symbolic_score_context(score)
    assert full_ctx["totalMeasures"] == 259
    assert full_ctx["contextMeasureRange"] == [1, 259]
    assert full_ctx["contextSampled"] is True
    full_nums = [m["m"] for m in full_ctx["measures"]]
    assert len(full_nums) == 80
    assert full_nums[0] == 1
    assert full_nums[-1] == 259


def test_copilot_8192_token_budgets_range_directives_and_generous_timeout() -> None:
    score = _long_score(259)
    prompt = "tell me at least 20 changes to make in the last 100 measures"
    valid_20_reply = {
        "suggestions": [
            {
                "scope": ["dynamics", "pedal", "tempo", "expression"][i % 4],
                "title": f"Refine phrasing at Bar {160 + i * 5}",
                "rationale": "Builds late-piece momentum across the final 100 bars.",
                "startMeasure": 160 + i * 5,
                "endMeasure": 160 + i * 5,
                "commands": [
                    {
                        "commandType": "apply_copilot_patch",
                        "description": f"Add dynamic at Bar {160 + i * 5}",
                        "payload": {
                            "op": "add_dynamic",
                            "measure": 160 + i * 5,
                            "marking": "mf" if i % 2 == 0 else "f",
                        },
                    }
                ],
            }
            for i in range(20)
        ]
    }
    reply_str = json.dumps(valid_20_reply)

    # 1. Ollama: options.num_predict == 8192 + range/count directives + timeout >= 90s
    ollama_bodies: list[dict] = []
    seen_timeouts: list[float] = []

    def ollama_handler(req: httpx.Request) -> httpx.Response:
        ollama_bodies.append(json.loads(req.content.decode("utf-8")))
        return httpx.Response(200, json={"message": {"content": reply_str}})

    ollama_client = MusicalityCopilotClient(
        state=CopilotRuntimeState(
            settings=CopilotSettings(
                enabled=True,
                provider="ollama",
                endpoint_url="http://127.0.0.1:11434",
                model="qwen2.5:14b",
                timeout_seconds=30.0,
            )
        ),
        transport=httpx.MockTransport(ollama_handler),
    )
    orig_client_factory = ollama_client._client

    def spy_client(timeout: float | None = None) -> httpx.Client:
        c = orig_client_factory(timeout=timeout)
        seen_timeouts.append(float(c.timeout.read or 0.0))
        return c

    ollama_client._client = spy_client  # type: ignore[method-assign]
    ol_res = ollama_client.suggest_refinements(score, user_prompt=prompt)
    assert len(ol_res.suggestions) == 20
    assert ol_res.rejected_reasons == []
    assert ollama_bodies[0]["options"]["num_predict"] == COPILOT_MAX_OUTPUT_TOKENS == 8192
    assert seen_timeouts == [90.0]
    user_msg = ollama_bodies[0]["messages"][1]["content"]
    assert "TARGET MEASURE RANGE: Bars 160..259" in user_msg
    assert "do NOT suggest changes in Bars 1..159" in user_msg
    assert "REQUESTED COUNT: Return at least 20" in user_msg
    assert '"contextMeasureRange":[160,259]' in user_msg

    # 2. OpenAI-compatible: max_tokens == 8192
    oai_bodies: list[dict] = []

    def oai_handler(req: httpx.Request) -> httpx.Response:
        oai_bodies.append(json.loads(req.content.decode("utf-8")))
        return httpx.Response(200, json={"choices": [{"message": {"content": reply_str}}]})

    oai_client = MusicalityCopilotClient(
        state=CopilotRuntimeState(
            settings=CopilotSettings(
                enabled=True,
                provider="openai_compatible",
                endpoint_url="http://127.0.0.1:1234/v1",
                model="qwen2.5:14b",
            )
        ),
        transport=httpx.MockTransport(oai_handler),
    )
    assert len(oai_client.suggest_refinements(score, user_prompt=prompt).suggestions) == 20
    assert oai_bodies[0]["max_tokens"] == 8192

    # 3. Gemini: generationConfig.maxOutputTokens == 8192
    gem_bodies: list[dict] = []

    def gem_handler(req: httpx.Request) -> httpx.Response:
        gem_bodies.append(json.loads(req.content.decode("utf-8")))
        return httpx.Response(
            200,
            json={"candidates": [{"content": {"parts": [{"text": reply_str}]}}]},
        )

    gem_client = MusicalityCopilotClient(
        state=CopilotRuntimeState(
            settings=CopilotSettings(enabled=True, provider="gemini", model="gemini-2.5-flash"),
            runtime_api_key="test-key",
        ),
        transport=httpx.MockTransport(gem_handler),
    )
    assert len(gem_client.suggest_refinements(score, user_prompt=prompt).suggestions) == 20
    assert gem_bodies[0]["generationConfig"]["maxOutputTokens"] == 8192

    # 4. Anthropic: max_tokens == 8192
    ant_bodies: list[dict] = []

    def ant_handler(req: httpx.Request) -> httpx.Response:
        ant_bodies.append(json.loads(req.content.decode("utf-8")))
        return httpx.Response(200, json={"content": [{"text": reply_str}]})

    ant_client = MusicalityCopilotClient(
        state=CopilotRuntimeState(
            settings=CopilotSettings(enabled=True, provider="anthropic"),
            runtime_api_key="test-ant-key",
        ),
        transport=httpx.MockTransport(ant_handler),
    )
    assert len(ant_client.suggest_refinements(score, user_prompt=prompt).suggestions) == 20
    assert ant_bodies[0]["max_tokens"] == 8192


def test_copilot_validator_scope_aliases_and_off_range_filtering(tmp_path: Path) -> None:
    score = _long_score(259)
    raw = {
        "suggestions": [
            {
                "scope": "dynamics",
                "title": "Alias dynamics -> expression",
                "rationale": "Crescendo toward climax",
                "startMeasure": 180,
                "endMeasure": 180,
                "commands": [
                    {
                        "commandType": "apply_copilot_patch",
                        "description": "Add f at Bar 180",
                        "payload": {"op": "add_dynamic", "measure": 180, "marking": "f"},
                    }
                ],
            },
            {
                "scope": "pedal",
                "title": "Alias pedal -> expression",
                "rationale": "Clean sustain pedal in finale",
                "startMeasure": 210,
                "endMeasure": 212,
                "commands": [
                    {
                        "commandType": "apply_copilot_patch",
                        "description": "Add pedal 210-212",
                        "payload": {
                            "op": "add_pedal",
                            "startMeasure": 210,
                            "endMeasure": 212,
                            "pedalStyle": "pedstar",
                        },
                    }
                ],
            },
            {
                "scope": "tempo",
                "title": "Alias tempo -> tempo_text",
                "rationale": "Expressive heading",
                "startMeasure": 220,
                "endMeasure": 225,
                "commands": [
                    {
                        "commandType": "update_metadata",
                        "description": "Update tempo text",
                        "payload": {"tempoText": "Appassionato"},
                    }
                ],
            },
            {
                "scope": "key",
                "title": "Alias key -> meter_key",
                "rationale": "Late modulation",
                "startMeasure": 240,
                "endMeasure": 240,
                "commands": [
                    {
                        "commandType": "set_measure_key_signature",
                        "description": "Modulate to G major",
                        "payload": {
                            "measureNumber": 240,
                            "keySignature": {"fifths": 1, "mode": "major"},
                        },
                    }
                ],
            },
            {
                "scope": "expression",
                "title": "Off-range Bar 3 hallucination",
                "rationale": "Should be filtered out for Bar 160..259 request",
                "startMeasure": 3,
                "endMeasure": 5,
                "commands": [
                    {
                        "commandType": "apply_copilot_patch",
                        "description": "Add p at Bar 3",
                        "payload": {"op": "add_dynamic", "measure": 3, "marking": "p"},
                    }
                ],
            },
        ]
    }

    res = validate_copilot_response(raw, score, target_measure_range=(160, 259))
    assert len(res.suggestions) == 4
    assert [s.scope for s in res.suggestions] == [
        "expression",
        "expression",
        "tempo_text",
        "meter_key",
    ]
    assert len(res.rejected_reasons) == 1
    assert "outside requested target range 160..259" in res.rejected_reasons[0]

    # Verify FastAPI /copilot/ask accepts explicit startMeasure / endMeasure
    token = "wave10-token"
    app = create_app(
        data_dir=tmp_path / "projects",
        auth_enabled=True,
        auth_token=token,
        seed_sample=True,
        mount_extensions=True,
    )
    captured_prompts: list[str] = []

    def handler(req: httpx.Request) -> httpx.Response:
        body = json.loads(req.content.decode("utf-8"))
        captured_prompts.append(body["messages"][1]["content"])
        return httpx.Response(
            200,
            json={
                "message": {
                    "content": json.dumps(
                        {
                            "suggestions": [
                                {
                                    "scope": "dynamics",
                                    "title": "Bar 30 swell",
                                    "rationale": "Expressive lift",
                                    "startMeasure": 30,
                                    "endMeasure": 32,
                                    "commands": [
                                        {
                                            "commandType": "apply_copilot_patch",
                                            "description": "Add mf at Bar 30",
                                            "payload": {
                                                "op": "add_dynamic",
                                                "measure": 30,
                                                "marking": "mf",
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

    singleton = get_copilot_client()
    prev_settings = singleton.state.settings
    prev_transport = singleton._transport
    try:
        singleton.state.settings = CopilotSettings(
            enabled=True,
            provider="ollama",
            endpoint_url="http://127.0.0.1:11434",
            model="qwen2.5:14b",
        )
        singleton._transport = httpx.MockTransport(handler)
        tc = TestClient(app)
        resp = tc.post(
            "/api/projects/nocturne-c-minor-sample/copilot/ask",
            headers={"Authorization": f"Bearer {token}"},
            json={
                "prompt": "Refine expression here",
                "startMeasure": 28,
                "endMeasure": 40,
            },
        )
        assert resp.status_code == 200
        body = resp.json()
        assert len(body["suggestions"]) == 1
        assert body["suggestions"][0]["scope"] == "expression"
        assert "TARGET MEASURE RANGE: Bars 28..40" in captured_prompts[0]
        assert '"contextMeasureRange":[28,40]' in captured_prompts[0]
    finally:
        singleton.state.settings = prev_settings
        singleton._transport = prev_transport


# ---------------------------------------------------------------------------
# 8. Wave 11: Flexible modify_note_pitch Normalization & Note-ID Aliases
# ---------------------------------------------------------------------------


def test_copilot_flexible_pitch_formats_and_preserve_played_pitches() -> None:
    score = _sample_score()
    # Add a flat key signature on Bar 1 to verify flat-key MIDI spelling (fifths=-3 -> Gb4)
    flat_score = score.model_copy(deep=True)
    flat_score.measures[0].key_signature = KeySignature(fifths=-3, mode="minor")

    # 1. With preserve_played_pitches=False: all flexible pitch formats normalize cleanly
    #    to canonical {"noteId": ..., "pitch": {"step": ..., "alter": ..., "octave": ...}}
    flexible_payload = {
        "suggestions": [
            {
                "scope": "cleanup",
                "title": "Flexible pitch formats batch",
                "rationale": "Test all natural LLM pitch representations.",
                "startMeasure": 1,
                "endMeasure": 2,
                "commands": [
                    {
                        "commandType": "modify_note_pitch",
                        "description": "String pitch F#4",
                        "payload": {"noteId": "n_c4", "pitch": "F#4"},
                    },
                    {
                        "commandType": "modify_note_pitch",
                        "description": "newPitch string Eb5 with targetNoteId alias",
                        "payload": {"targetNoteId": "n_c4", "newPitch": "Eb5"},
                    },
                    {
                        "commandType": "modify_note_pitch",
                        "description": "Unicode sharp C♯4 with id alias",
                        "payload": {"id": "n_c4", "pitch": "C♯4"},
                    },
                    {
                        "commandType": "modify_note_pitch",
                        "description": "Unicode flat D♭5",
                        "payload": {"note_id": "n_c4", "new_pitch": "D♭5"},
                    },
                    {
                        "commandType": "modify_note_pitch",
                        "description": "Double sharp F##4",
                        "payload": {"noteId": "n_c4", "pitch": "F##4"},
                    },
                    {
                        "commandType": "modify_note_pitch",
                        "description": "Double flat Bbb3",
                        "payload": {"noteId": "n_c4", "pitch": "Bbb3"},
                    },
                    {
                        "commandType": "modify_note_pitch",
                        "description": "Natural An4",
                        "payload": {"noteId": "n_c4", "pitch": "An4"},
                    },
                    {
                        "commandType": "modify_note_pitch",
                        "description": "MIDI integer 66 in sharp/neutral key -> F#4",
                        "payload": {"noteId": "n_c4", "pitchMidi": 66},
                    },
                    {
                        "commandType": "modify_note_pitch",
                        "description": "Flat top-level fields -> Gb4",
                        "payload": {
                            "noteId": "n_fsharp",
                            "step": "G",
                            "alter": -1,
                            "octave": 4,
                        },
                    },
                    {
                        "commandType": "modify_note_pitch",
                        "description": "Nested dict with string accidental '#'",
                        "payload": {
                            "noteId": "n_fsharp",
                            "pitch": {"step": "f", "accidental": "#", "octave": 4},
                        },
                    },
                    {
                        "commandType": "move_note_staff",
                        "description": "Move note with targetNoteId alias",
                        "payload": {"targetNoteId": "n_c4", "targetStaff": 2},
                    },
                ],
            }
        ]
    }

    res_free = validate_copilot_response(flexible_payload, score, preserve_played_pitches=False)
    assert res_free.rejected_reasons == []
    assert len(res_free.suggestions) == 1
    cmds = res_free.suggestions[0].commands
    assert len(cmds) == 11

    expected_pitches = [
        ("n_c4", {"step": "F", "alter": 1, "octave": 4}),
        ("n_c4", {"step": "E", "alter": -1, "octave": 5}),
        ("n_c4", {"step": "C", "alter": 1, "octave": 4}),
        ("n_c4", {"step": "D", "alter": -1, "octave": 5}),
        ("n_c4", {"step": "F", "alter": 2, "octave": 4}),
        ("n_c4", {"step": "B", "alter": -2, "octave": 3}),
        ("n_c4", {"step": "A", "alter": 0, "octave": 4}),
        ("n_c4", {"step": "F", "alter": 1, "octave": 4}),  # MIDI 66 in fifths=0
        ("n_fsharp", {"step": "G", "alter": -1, "octave": 4}),
        ("n_fsharp", {"step": "F", "alter": 1, "octave": 4}),
    ]
    for idx, (exp_nid, exp_pitch) in enumerate(expected_pitches):
        assert cmds[idx].payload == {"noteId": exp_nid, "pitch": exp_pitch}
    assert cmds[10].payload == {"noteId": "n_c4", "staff": 2}

    # 2. Flat key signature spells MIDI 66 as Gb4
    midi_flat_res = validate_copilot_response(
        {
            "suggestions": [
                {
                    "scope": "cleanup",
                    "title": "MIDI 66 in C minor spells Gb4",
                    "rationale": "Flat key preference",
                    "startMeasure": 1,
                    "endMeasure": 1,
                    "commands": [
                        {
                            "commandType": "modify_note_pitch",
                            "description": "MIDI 66 -> Gb4",
                            "payload": {"noteId": "n_fsharp", "pitchMidi": 66},
                        }
                    ],
                }
            ]
        },
        flat_score,
        preserve_played_pitches=True,
    )
    assert midi_flat_res.rejected_reasons == []
    assert midi_flat_res.suggestions[0].commands[0].payload == {
        "noteId": "n_fsharp",
        "pitch": {"step": "G", "alter": -1, "octave": 4},
    }

    # 3. With preserve_played_pitches=True: enharmonic F#4 <-> Gb4 passes across
    #    string, flat, MIDI, and dict formats; semitone changes & invalid pitches rejected!
    strict_payload = {
        "suggestions": [
            {
                "scope": "cleanup",
                "title": "Enharmonic vs semitone under preserve_played_pitches=True",
                "rationale": "Protect played piano keys.",
                "startMeasure": 1,
                "endMeasure": 1,
                "commands": [
                    {
                        "commandType": "modify_note_pitch",
                        "description": "Enharmonic string Gb4 (MIDI 66 == 66)",
                        "payload": {"noteId": "n_fsharp", "pitch": "Gb4"},
                    },
                    {
                        "commandType": "modify_note_pitch",
                        "description": "Enharmonic flat Gb4 (MIDI 66 == 66)",
                        "payload": {"noteId": "n_fsharp", "step": "G", "alter": "b", "octave": 4},
                    },
                    {
                        "commandType": "modify_note_pitch",
                        "description": "Semitone change string G4 (MIDI 67 != 66)",
                        "payload": {"noteId": "n_fsharp", "pitch": "G4"},
                    },
                    {
                        "commandType": "modify_note_pitch",
                        "description": "Out-of-piano MIDI 12",
                        "payload": {"noteId": "n_fsharp", "pitchMidi": 12},
                    },
                    {
                        "commandType": "modify_note_pitch",
                        "description": "Bogus pitch string H#4",
                        "payload": {"noteId": "n_fsharp", "pitch": "H#4"},
                    },
                ],
            }
        ]
    }
    res_strict = validate_copilot_response(strict_payload, score, preserve_played_pitches=True)
    assert len(res_strict.suggestions) == 1
    assert len(res_strict.suggestions[0].commands) == 2
    assert all(
        c.payload == {"noteId": "n_fsharp", "pitch": {"step": "G", "alter": -1, "octave": 4}}
        for c in res_strict.suggestions[0].commands
    )
    assert len(res_strict.rejected_reasons) == 3
    assert any("preservePlayedPitches=True" in r for r in res_strict.rejected_reasons)


# ---------------------------------------------------------------------------
# 9. Wave 12: HTTP Streaming (SSE/NDJSON), HTTP 400 Retry & Compact 120-Bar Context
# ---------------------------------------------------------------------------


def test_copilot_openai_compatible_sse_streaming_ignores_reasoning_chunks() -> None:
    score = _sample_score()
    final_json = json.dumps(
        {
            "suggestions": [
                {
                    "scope": "expression",
                    "title": "Add mf at Bar 1",
                    "rationale": "Clear dynamic entrance.",
                    "startMeasure": 1,
                    "endMeasure": 1,
                    "commands": [
                        {
                            "commandType": "apply_copilot_patch",
                            "description": "Add mf",
                            "payload": {"op": "add_dynamic", "measure": 1, "marking": "mf"},
                        }
                    ],
                }
            ]
        }
    )
    mid = len(final_json) // 2
    c1 = json.dumps({"choices": [{"delta": {"reasoning_content": "Thinking step 1..."}}]})
    c2 = json.dumps({"choices": [{"delta": {"reasoning": "Thinking step 2..."}}]})
    c3 = json.dumps({"choices": [{"delta": {"content": final_json[:mid]}}]})
    c4 = json.dumps({"choices": [{"delta": {"content": final_json[mid:]}}]})
    sse_lines = [
        ": keepalive comment",
        f"data: {c1}",
        f"data: {c2}",
        f"data: {c3}",
        f"data: {c4}",
        "data: [DONE]",
        "",
    ]
    sse_body = "\n".join(sse_lines).encode("utf-8")
    captured_bodies: list[dict] = []

    def handler(req: httpx.Request) -> httpx.Response:
        captured_bodies.append(json.loads(req.content.decode("utf-8")))
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream; charset=utf-8"},
            content=sse_body,
        )

    client = MusicalityCopilotClient(
        state=CopilotRuntimeState(
            settings=CopilotSettings(
                enabled=True,
                provider="openai_compatible",
                endpoint_url="http://127.0.0.1:1234/v1",
                model="qwen/qwen3.5-35b-a3b",
            )
        ),
        transport=httpx.MockTransport(handler),
    )
    res = client.suggest_refinements(score, user_prompt="Add a dynamic at bar 1")
    assert len(captured_bodies) == 1
    assert captured_bodies[0]["stream"] is True
    assert captured_bodies[0]["chat_template_kwargs"] == {"enable_thinking": False}
    assert res.rejected_reasons == []
    assert len(res.suggestions) == 1
    assert res.suggestions[0].commands[0].payload["marking"] == "mf"


def test_copilot_ollama_ndjson_streaming_and_think_false() -> None:
    score = _sample_score()
    final_json = json.dumps(
        {
            "suggestions": [
                {
                    "scope": "tempo_text",
                    "title": "Set Rubato heading",
                    "rationale": "Expressive tempo header.",
                    "startMeasure": 1,
                    "endMeasure": 2,
                    "commands": [
                        {
                            "commandType": "update_metadata",
                            "description": "Set tempoText",
                            "payload": {"tempoText": "Andante cantabile"},
                        }
                    ],
                }
            ]
        }
    )
    split_a = len(final_json) // 3
    split_b = (2 * len(final_json)) // 3
    ndjson_body = (
        "\n".join(
            [
                json.dumps(
                    {"message": {"thinking": "analyzing score...", "content": ""}, "done": False}
                ),
                json.dumps({"message": {"content": final_json[:split_a]}, "done": False}),
                json.dumps({"message": {"content": final_json[split_a:split_b]}, "done": False}),
                json.dumps({"message": {"content": final_json[split_b:]}, "done": False}),
                json.dumps({"message": {"content": ""}, "done": True}),
            ]
        )
        + "\n"
    ).encode("utf-8")
    captured_bodies: list[dict] = []

    def handler(req: httpx.Request) -> httpx.Response:
        captured_bodies.append(json.loads(req.content.decode("utf-8")))
        return httpx.Response(
            200,
            headers={"content-type": "application/x-ndjson"},
            content=ndjson_body,
        )

    client = MusicalityCopilotClient(
        state=CopilotRuntimeState(
            settings=CopilotSettings(
                enabled=True,
                provider="ollama",
                endpoint_url="http://127.0.0.1:11434",
                model="qwen3:32b",
            )
        ),
        transport=httpx.MockTransport(handler),
    )
    res = client.suggest_refinements(score, user_prompt="Suggest a tempo heading")
    assert len(captured_bodies) == 1
    assert captured_bodies[0]["stream"] is True
    assert captured_bodies[0]["think"] is False
    assert res.rejected_reasons == []
    assert len(res.suggestions) == 1
    assert res.suggestions[0].commands[0].payload["tempoText"] == "Andante cantabile"


def test_copilot_http_400_retry_without_thinking_keys_and_read_timeout_message() -> None:
    score = _sample_score()
    reply_json = json.dumps(
        {
            "suggestions": [
                {
                    "scope": "expression",
                    "title": "Bar 2 piano",
                    "rationale": "Soft echo",
                    "startMeasure": 2,
                    "endMeasure": 2,
                    "commands": [
                        {
                            "commandType": "apply_copilot_patch",
                            "description": "Add p at Bar 2",
                            "payload": {"op": "add_dynamic", "measure": 2, "marking": "p"},
                        }
                    ],
                }
            ]
        }
    )

    # 1. Ollama HTTP 400 with "think" -> retries cleanly without "think"
    ollama_bodies: list[dict] = []

    def ollama_400_handler(req: httpx.Request) -> httpx.Response:
        body = json.loads(req.content.decode("utf-8"))
        ollama_bodies.append(body)
        if "think" in body:
            return httpx.Response(400, json={"error": "unknown field: think"})
        return httpx.Response(
            200,
            headers={"content-type": "application/x-ndjson"},
            content=(json.dumps({"message": {"content": reply_json}, "done": True}) + "\n").encode(
                "utf-8"
            ),
        )

    ol_client = MusicalityCopilotClient(
        state=CopilotRuntimeState(
            settings=CopilotSettings(enabled=True, provider="ollama", model="qwen2.5:14b")
        ),
        transport=httpx.MockTransport(ollama_400_handler),
    )
    ol_res = ol_client.suggest_refinements(score)
    assert len(ollama_bodies) == 2
    assert "think" in ollama_bodies[0]
    assert "think" not in ollama_bodies[1]
    assert len(ol_res.suggestions) == 1

    # 2. OpenAI-compatible HTTP 400 with "chat_template_kwargs" -> retries cleanly without it
    oai_bodies: list[dict] = []

    def oai_400_handler(req: httpx.Request) -> httpx.Response:
        body = json.loads(req.content.decode("utf-8"))
        oai_bodies.append(body)
        if "chat_template_kwargs" in body:
            return httpx.Response(400, json={"error": "unsupported chat_template_kwargs"})
        delta_chunk = json.dumps({"choices": [{"delta": {"content": reply_json}}]})
        sse = f"data: {delta_chunk}\ndata: [DONE]\n"
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            content=sse.encode("utf-8"),
        )

    oai_client = MusicalityCopilotClient(
        state=CopilotRuntimeState(
            settings=CopilotSettings(
                enabled=True,
                provider="openai_compatible",
                endpoint_url="http://127.0.0.1:1234/v1",
                model="local-model",
            )
        ),
        transport=httpx.MockTransport(oai_400_handler),
    )
    oai_res = oai_client.suggest_refinements(score)
    assert len(oai_bodies) == 2
    assert "chat_template_kwargs" in oai_bodies[0]
    assert "chat_template_kwargs" not in oai_bodies[1]
    assert len(oai_res.suggestions) == 1

    # 3. httpx.ReadTimeout surfaces a clear actionable message mentioning read_timeout seconds
    def timeout_handler(req: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("The read operation timed out", request=req)

    timeout_client = MusicalityCopilotClient(
        state=CopilotRuntimeState(
            settings=CopilotSettings(
                enabled=True,
                provider="openai_compatible",
                endpoint_url="http://127.0.0.1:1234/v1",
                timeout_seconds=45.0,
            )
        ),
        transport=httpx.MockTransport(timeout_handler),
    )
    with pytest.raises(RuntimeError) as exc_info:
        timeout_client.suggest_refinements(score)
    msg = str(exc_info.value)
    assert "No token arrived" in msg
    assert "45s" in msg
    assert "Target Bars" in msg


def test_copilot_compact_context_shrinks_120_bar_score_prompt() -> None:
    score_120 = _long_score(120)
    ctx = build_symbolic_score_context(score_120)
    assert ctx["totalMeasures"] == 120
    assert ctx["contextMeasureRange"] == [1, 120]
    assert len(ctx["measures"]) <= 80
    assert ctx["noteFormat"] == "noteId:pitch/dur"
    for entry in ctx["measures"]:
        assert len(entry["rh"]) <= 4
        assert len(entry["lh"]) <= 4
        for note_str in entry["rh"] + entry["lh"]:
            assert "@" not in note_str
            assert "/v" not in note_str

    serialized = json.dumps(ctx, separators=(",", ":"))
    # 80 sampled bars * <=8 compact notes/bar stays well under 18 KB (~4.5K tokens)
    assert len(serialized) < 18_000


# ---------------------------------------------------------------------------
# 10. Wave 13: Flexible Pedal Style Aliases & remove_pedal / clear_pedal
# ---------------------------------------------------------------------------


def test_copilot_pedal_style_normalization_and_remove_pedal() -> None:
    score = _sample_score()
    payload = {
        "suggestions": [
            {
                "scope": "expression",
                "title": "Flexible pedal styles and dry/remove conversions",
                "rationale": "Test pedalStyle normalization and remove_pedal/clear_pedal.",
                "startMeasure": 1,
                "endMeasure": 4,
                "commands": [
                    {
                        "commandType": "apply_copilot_patch",
                        "description": "add_pedal none -> remove_pedal",
                        "payload": {
                            "op": "add_pedal",
                            "startMeasure": 2,
                            "endMeasure": 3,
                            "pedalStyle": "none",
                        },
                    },
                    {
                        "commandType": "apply_copilot_patch",
                        "description": "add_pedal dry -> remove_pedal",
                        "payload": {
                            "op": "add_pedal",
                            "startMeasure": 3,
                            "endMeasure": 4,
                            "pedalStyle": "DRY",
                        },
                    },
                    {
                        "commandType": "apply_copilot_patch",
                        "description": "add_pedal bracket -> line",
                        "payload": {
                            "op": "add_pedal",
                            "startMeasure": 1,
                            "endMeasure": 2,
                            "pedalStyle": "bracket",
                        },
                    },
                    {
                        "commandType": "apply_copilot_patch",
                        "description": "add_pedal ped* -> pedstar",
                        "payload": {
                            "op": "add_pedal",
                            "startMeasure": 1,
                            "endMeasure": 2,
                            "pedalStyle": "ped*",
                        },
                    },
                    {
                        "commandType": "apply_copilot_patch",
                        "description": "set_pedal_style none applyToAll -> remove_pedal",
                        "payload": {
                            "op": "set_pedal_style",
                            "pedalStyle": "none",
                            "applyToAll": True,
                        },
                    },
                    {
                        "commandType": "apply_copilot_patch",
                        "description": "set_pedal_style bracket -> line",
                        "payload": {
                            "op": "set_pedal_style",
                            "pedalStyle": "bracket",
                            "applyToAll": False,
                            "startMeasure": 2,
                            "endMeasure": 4,
                        },
                    },
                    {
                        "commandType": "apply_copilot_patch",
                        "description": "Explicit remove_pedal range",
                        "payload": {
                            "op": "remove_pedal",
                            "startMeasure": 2,
                            "endMeasure": 4,
                            "applyToAll": False,
                        },
                    },
                    {
                        "commandType": "apply_copilot_patch",
                        "description": "clear_pedal normalizes to remove_pedal",
                        "payload": {
                            "op": "clear_pedal",
                            "startMeasure": 1,
                            "endMeasure": 3,
                        },
                    },
                    {
                        "commandType": "apply_copilot_patch",
                        "description": "Genuinely invalid pedalStyle 'banana' must reject",
                        "payload": {
                            "op": "add_pedal",
                            "startMeasure": 1,
                            "endMeasure": 2,
                            "pedalStyle": "banana",
                        },
                    },
                ],
            }
        ]
    }

    res = validate_copilot_response(payload, score)
    assert len(res.suggestions) == 1
    cmds = res.suggestions[0].commands
    assert len(cmds) == 8
    assert cmds[0].payload == {
        "op": "remove_pedal",
        "startMeasure": 2,
        "endMeasure": 3,
        "applyToAll": False,
    }
    assert cmds[1].payload == {
        "op": "remove_pedal",
        "startMeasure": 3,
        "endMeasure": 4,
        "applyToAll": False,
    }
    assert cmds[2].payload["op"] == "add_pedal"
    assert cmds[2].payload["pedalStyle"] == "line"
    assert cmds[3].payload["op"] == "add_pedal"
    assert cmds[3].payload["pedalStyle"] == "pedstar"
    assert cmds[4].payload == {"op": "remove_pedal", "applyToAll": True}
    assert cmds[5].payload["op"] == "set_pedal_style"
    assert cmds[5].payload["pedalStyle"] == "line"
    assert cmds[6].payload == {
        "op": "remove_pedal",
        "startMeasure": 2,
        "endMeasure": 4,
        "applyToAll": False,
    }
    assert cmds[7].payload == {
        "op": "remove_pedal",
        "startMeasure": 1,
        "endMeasure": 3,
        "applyToAll": False,
    }
    assert len(res.rejected_reasons) == 1
    assert "banana" in res.rejected_reasons[0]

    # Verify target_measure_range enforcement on remove_pedal
    off_range = validate_copilot_response(
        {
            "suggestions": [
                {
                    "scope": "expression",
                    "title": "Out of target range remove_pedal",
                    "rationale": "Should be rejected when target_measure_range=(3, 4).",
                    "startMeasure": 3,
                    "endMeasure": 4,
                    "commands": [
                        {
                            "commandType": "apply_copilot_patch",
                            "description": "Remove pedal in Bar 1",
                            "payload": {
                                "op": "remove_pedal",
                                "startMeasure": 1,
                                "endMeasure": 2,
                            },
                        }
                    ],
                }
            ]
        },
        score,
        target_measure_range=(3, 4),
    )
    assert off_range.suggestions == []
    assert any("outside requested range 3..4" in r for r in off_range.rejected_reasons)
