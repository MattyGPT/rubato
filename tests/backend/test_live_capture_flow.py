"""Wave 4 E2E tests: Live Mic Monitor, Recorder->Project Attach, Streaming & Calibration."""

from __future__ import annotations

import io
import time
from pathlib import Path

import soundfile as sf
from fastapi.testclient import TestClient

from rubato.api import create_app
from rubato.audio.devices import negotiate_input_stream_params
from rubato.audio.recorder import RingBufferedFlacRecorder
from rubato.schema import ProjectBundle


def _make_client(tmp_path: Path) -> tuple[TestClient, str]:
    token = "wave4-live-token"
    app = create_app(
        data_dir=tmp_path / "projects",
        auth_enabled=True,
        auth_token=token,
        seed_sample=True,
        mount_extensions=True,
    )
    return TestClient(app), token


def test_hardware_negotiation_and_resampling_adapter(tmp_path: Path) -> None:
    # Negotiation never raises and always returns valid (sr, channels)
    sr, ch = negotiate_input_stream_params(
        device_id=None, target_sample_rate_hz=48000, target_channels=1
    )
    assert sr >= 8000
    assert ch in (1, 2)

    # Verify recorder resamples a simulated 32 kHz stereo hardware stream to 48 kHz mono FLAC
    rec = RingBufferedFlacRecorder(sample_rate_hz=48000, channels=1)
    out_flac = tmp_path / "resampled.flac"
    rec.start(output_flac_path=out_flac, take_id="take_rs", simulated=True)
    rec._configure_resampler(hw_sr=32000, hw_ch=2)

    import numpy as np

    t = np.arange(32000, dtype=np.float32) / 32000.0
    tone = 0.25 * np.sin(2.0 * np.pi * 440.0 * t)
    stereo_32k = np.stack([tone, tone], axis=1)
    # Push stereo 32 kHz blocks directly into ring buffer as a hardware callback would
    for i in range(0, stereo_32k.shape[0], 512):
        rec._enqueue_audio_block(stereo_32k[i : i + 512].copy())

    res = rec.stop()
    assert res.sample_rate_hz == 48000
    assert res.channels == 1
    assert 900.0 <= res.duration_ms <= 1150.0
    info = sf.info(str(out_flac))
    assert info.samplerate == 48000
    assert info.subtype == "PCM_24"


def test_monitor_telemetry_record_attach_stream_and_transcribe_flow(tmp_path: Path) -> None:
    client, token = _make_client(tmp_path)
    headers = {"Authorization": f"Bearer {token}"}

    # 1. Create a fresh studio project
    create_res = client.post(
        "/api/projects",
        headers=headers,
        json={"name": "Live Studio Session"},
    )
    assert create_res.status_code == 201
    project_id = create_res.json()["manifest"]["projectId"]

    # 2. Start Live Input Monitor (simulated=True) and verify camelCase + frame WS telemetry
    mon_start = client.post(
        "/api/audio/monitor/start",
        headers=headers,
        json={"simulated": True},
    )
    assert mon_start.status_code == 200
    mon_body = mon_start.json()
    assert mon_body["isMonitoring"] is True
    assert mon_body["isRecording"] is False

    with client.websocket_connect(f"/api/audio/ws/telemetry?token={token}") as ws:
        got_telemetry = None
        for _ in range(15):
            msg = ws.receive_json()
            if msg.get("type") == "telemetry":
                got_telemetry = msg
                break
        assert got_telemetry is not None
        assert "rmsDbfs" in got_telemetry
        assert "peakDbfs" in got_telemetry
        assert "pitchActivity" in got_telemetry
        assert len(got_telemetry["pitchActivity"]) == 88
        assert "waveformSample" in got_telemetry
        assert got_telemetry["isMonitoring"] is True
        assert got_telemetry["isRecording"] is False
        assert "frame" in got_telemetry

    # 3. Transition directly from Monitor -> Record attached to project_id (no device-busy error!)
    rec_start = client.post(
        "/api/audio/recorder/start",
        headers=headers,
        json={"projectId": project_id, "simulated": True},
    )
    assert rec_start.status_code == 200
    start_body = rec_start.json()
    assert start_body["isRecording"] is True
    assert start_body["isMonitoring"] is False
    assert start_body["projectId"] == project_id

    # Let simulated piano arpeggio capture ~0.9s of audio
    time.sleep(0.95)

    # 4. Stop recording -> verify auto-attach to project Layer 0 and returned URLs
    rec_stop = client.post("/api/audio/recorder/stop", headers=headers)
    assert rec_stop.status_code == 200
    stop_body = rec_stop.json()
    take_id = stop_body["takeId"]
    assert stop_body["projectId"] == project_id
    assert stop_body["audioUrl"] == f"/api/projects/{project_id}/audio/{take_id}"
    assert stop_body["peaksUrl"] == f"/api/projects/{project_id}/peaks/{take_id}"
    assert Path(stop_body["flacPath"]).is_file()
    assert Path(stop_body["peaksPath"]).is_file()
    assert stop_body["audioTake"]["takeId"] == take_id
    assert stop_body["recording"]["duration_ms"] > 300.0

    # Confirm project persisted the new active Layer 0 take
    proj_after = ProjectBundle.model_validate(
        client.get(f"/api/projects/{project_id}", headers=headers).json()
    )
    assert proj_after.audio_meta.active_take_id == take_id
    assert any(t.take_id == take_id for t in proj_after.audio_meta.takes)

    # 5. Stream real FLAC audio via Bearer header AND via ?token= query param
    assert client.get(stop_body["audioUrl"]).status_code == 401
    audio_res = client.get(f"{stop_body['audioUrl']}?token={token}")
    assert audio_res.status_code == 200
    assert audio_res.headers["content-type"] == "audio/flac"
    assert audio_res.content[:4] == b"fLaC"
    flac_info = sf.info(io.BytesIO(audio_res.content))
    assert flac_info.samplerate == 48000
    assert flac_info.subtype == "PCM_24"

    # 6. Fetch real viewport peaks JSON for WaveformCanvas
    peaks_res = client.get(stop_body["peaksUrl"], headers=headers)
    assert peaks_res.status_code == 200
    peaks_body = peaks_res.json()
    assert peaks_body["takeId"] == take_id
    assert peaks_body["binCount"] > 0
    assert len(peaks_body["max"]) == peaks_body["binCount"]
    assert peaks_body["durationMs"] > 300.0

    # 7. Transcribe & Engrave directly from the recorded take via JSON body (provider auto-selected)
    te_res = client.post(
        f"/api/projects/{project_id}/transcribe-and-engrave",
        headers=headers,
        json={"takeId": take_id},
    )
    assert te_res.status_code == 200
    te_body = te_res.json()
    assert te_body["takeId"] == take_id
    assert te_body["audioUrl"] == stop_body["audioUrl"]
    assert te_body["peaksUrl"] == stop_body["peaksUrl"]
    assert te_body["metrics"]["measureCount"] >= 1
    assert te_body["metrics"]["noteCount"] >= 1
    assert te_body["metrics"]["actualProviderId"] in (
        "local_transkun_v2",
        "local_basic_pitch",
        "local_spectral_baseline",
    )

    # Also verify empty-body transcribe-and-engrave automatically picks latest Layer 0 take
    te_latest = client.post(
        f"/api/projects/{project_id}/transcribe-and-engrave",
        headers=headers,
    )
    assert te_latest.status_code == 200
    assert te_latest.json()["takeId"] == take_id


def test_live_calibration_endpoint_and_monitor_stop(tmp_path: Path) -> None:
    client, token = _make_client(tmp_path)
    headers = {"Authorization": f"Bearer {token}"}

    # Start monitor, run live calibration (simulated), verify monitor cleanly resumes & stops
    assert (
        client.post(
            "/api/audio/monitor/start", headers=headers, json={"simulated": True}
        ).status_code
        == 200
    )

    cal_res = client.post(
        "/api/audio/calibrate/live",
        headers=headers,
        json={"durationSec": 0.6, "simulated": True},
    )
    assert cal_res.status_code == 200
    cal = cal_res.json()
    assert cal["readiness"] in ("excellent", "good", "noisy", "clipping")
    assert cal["noiseFloorDbfs"] < -30.0
    assert abs(cal["detectedA4Hz"] - 440.0) < 3.0
    assert isinstance(cal["recommendations"], list)

    stop_mon = client.post("/api/audio/monitor/stop", headers=headers)
    assert stop_mon.status_code == 200
    assert stop_mon.json()["isMonitoring"] is False
