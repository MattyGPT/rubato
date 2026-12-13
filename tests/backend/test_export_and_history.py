"""Comprehensive Wave 2 tests for MusicXML 4.0, MIDI Type 1, Audio Mixdown, Snapshots & Pins."""

from __future__ import annotations

import io
import math
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

import mido
import numpy as np
import pytest
import soundfile as sf
from fastapi.testclient import TestClient

from rubato.api import create_app
from rubato.export import (
    AudioMixOptions,
    MusicXmlError,
    export_audio_mixdown,
    export_midi,
    export_musicxml,
    export_mxl,
    import_midi,
    import_musicxml,
    import_mxl,
)
from rubato.schema import (
    AudioMetadata,
    AudioTake,
    ProjectBundle,
    TuningAnalysis,
)
from rubato.storage import read_pscribe_dir, write_pscribe_dir
from rubato.storage.history import (
    PinsUpdateRequest,
    apply_pins_update,
    create_snapshot,
    delete_snapshot,
    list_snapshots,
    restore_snapshot,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
NOCTURNE_FIXTURE = REPO_ROOT / "tests" / "fixtures" / "nocturne_sample.pscribe"


def _mini_bundle() -> ProjectBundle:
    """Slice first 4 measures of Nocturne for fast audio mixdown tests."""
    full = read_pscribe_dir(NOCTURNE_FIXTURE)
    measures = full.score.measures[:4]
    kept_note_ids = {n.note_id for m in measures for n in m.notes}
    kept_perf_ids = {pid for m in measures for n in m.notes for pid in n.source_perf_note_ids}
    spanners = [
        sp
        for sp in full.score.spanners
        if sp.start_measure <= 4
        and sp.end_measure <= 4
        and (sp.start_note_id is None or sp.start_note_id in kept_note_ids)
        and (sp.end_note_id is None or sp.end_note_id in kept_note_ids)
    ]
    mini_score = full.score.model_copy(update={"measures": measures, "spanners": spanners})
    mini_perf = (
        full.performance.model_copy(
            update={
                "notes": [n for n in full.performance.notes if n.perf_note_id in kept_perf_ids],
                "pedal_events": [p for p in full.performance.pedal_events if p.time_ms <= 16000.0],
            }
        )
        if full.performance
        else None
    )
    return full.model_copy(update={"score": mini_score, "performance": mini_perf})


# ---------------------------------------------------------------------------
# 1. MusicXML 4.0 & Compressed `.mxl` Export / Import Round-Trip
# ---------------------------------------------------------------------------


def test_musicxml_4_export_structure_and_full_nocturne_roundtrip() -> None:
    bundle = read_pscribe_dir(NOCTURNE_FIXTURE)
    # Mark a manual system break & page break to verify <print> emission/import
    score_in = bundle.score.model_copy(
        update={
            "measures": [
                m.model_copy(
                    update={
                        "system_break_before": (m.measure_number == 5),
                        "page_break_before": (m.measure_number == 17),
                    }
                )
                for m in bundle.score.measures
            ]
        }
    )

    xml_str = export_musicxml(score_in)
    assert 'version="4.0"' in xml_str
    assert "MusicXML 4.0 Partwise" in xml_str

    root = ET.fromstring(xml_str)
    assert root.tag == "score-partwise"
    assert root.findtext("part/measure[@number='1']/attributes/divisions") == "960"
    assert root.findtext("part/measure[@number='1']/attributes/staves") == "2"
    assert root.findtext("part/measure[@number='1']/attributes/key/fifths") == "-3"
    assert root.findtext("part/measure[@number='1']/attributes/key/mode") == "minor"
    assert root.find("part/measure[@number='5']/print[@new-system='yes']") is not None
    assert root.find("part/measure[@number='17']/print[@new-page='yes']") is not None
    assert root.find(".//harmony") is not None
    assert root.find(".//dynamics") is not None
    assert root.find(".//wedge") is not None
    assert root.find(".//pedal") is not None
    assert root.find(".//slur") is not None
    assert root.find(".//time-modification") is not None
    assert root.find(".//grace[@slash='yes']") is not None

    # Round-trip import back into ScoreDocument
    reimported = import_musicxml(xml_str)
    assert reimported.metadata.title == "Nocturne in C Minor"
    assert reimported.metadata.composer == "Rubato Studio"
    assert reimported.metadata.opus == "Op. 1, No. 1"
    assert len(reimported.measures) == 44
    assert reimported.measures[4].system_break_before is True
    assert reimported.measures[16].page_break_before is True

    orig_notes = [n for m in score_in.measures for n in m.notes]
    rt_notes = [n for m in reimported.measures for n in m.notes]
    assert len(rt_notes) == len(orig_notes) == 568

    # Verify pitch & tick fidelity on every note
    orig_by_id = {n.note_id: n for n in orig_notes}
    for rt_n in rt_notes:
        orig_n = orig_by_id[rt_n.note_id]
        assert rt_n.pitch == orig_n.pitch
        assert rt_n.onset_tick == orig_n.onset_tick
        assert rt_n.staff == orig_n.staff
        if orig_n.grace is None:
            assert rt_n.duration_ticks == orig_n.duration_ticks

    assert any(sp.kind == "slur" for sp in reimported.spanners)
    assert any(sp.kind == "hairpin" for sp in reimported.spanners)
    assert any(sp.kind == "pedal" for sp in reimported.spanners)
    assert sum(len(m.chord_symbols) for m in reimported.measures) == 44
    assert sum(len(m.tuplets) for m in reimported.measures) >= 6


def test_mxl_compressed_export_import_and_safety() -> None:
    bundle = read_pscribe_dir(NOCTURNE_FIXTURE)
    mxl_bytes = export_mxl(bundle.score)

    with zipfile.ZipFile(io.BytesIO(mxl_bytes), "r") as zf:
        names = set(zf.namelist())
        assert "META-INF/container.xml" in names
        assert "score.musicxml" in names

    restored = import_mxl(mxl_bytes)
    assert restored.metadata.title == "Nocturne in C Minor"
    assert len(restored.measures) == 44

    # Unsafe zip-slip path in container.xml must be rejected
    bad_buf = io.BytesIO()
    with zipfile.ZipFile(bad_buf, "w") as zf:
        zf.writestr(
            "META-INF/container.xml",
            '<container><rootfiles><rootfile full-path="../evil.xml"/></rootfiles></container>',
        )
    with pytest.raises(MusicXmlError, match="Unsafe"):
        import_mxl(bad_buf.getvalue())


# ---------------------------------------------------------------------------
# 2. SMF Type 1 MIDI Export (Quantized & Expressive) & Import
# ---------------------------------------------------------------------------


def test_midi_type1_export_quantized_and_expressive_and_import() -> None:
    bundle = read_pscribe_dir(NOCTURNE_FIXTURE)

    # Quantized SMF Type 1
    q_bytes = export_midi(bundle, mode="quantized")
    q_mid = mido.MidiFile(file=io.BytesIO(q_bytes))
    assert q_mid.type == 1
    assert q_mid.ticks_per_beat == 960
    assert len(q_mid.tracks) == 3
    q_conductor_types = {m.type for m in q_mid.tracks[0]}
    assert {"set_tempo", "time_signature", "key_signature"} <= q_conductor_types
    q_rh_notes = [m for m in q_mid.tracks[1] if m.type == "note_on" and m.velocity > 0]
    q_lh_notes = [m for m in q_mid.tracks[2] if m.type == "note_on" and m.velocity > 0]
    q_cc64 = [m for m in q_mid.tracks[2] if m.type == "control_change" and m.control == 64]
    assert len(q_rh_notes) > 150
    assert len(q_lh_notes) > 300
    assert len(q_cc64) >= 88  # 44 pedal on + 44 pedal off

    # Expressive Human SMF Type 1 (preserves all 563 Layer 1 PerformanceNotes + CC64 curve)
    e_bytes = export_midi(bundle, mode="expressive")
    e_mid = mido.MidiFile(file=io.BytesIO(e_bytes))
    assert e_mid.type == 1
    e_note_ons = [
        m
        for tr in e_mid.tracks[1:]
        for m in tr
        if m.type == "note_on" and m.velocity > 0
    ]
    e_cc64 = [
        m
        for tr in e_mid.tracks[1:]
        for m in tr
        if m.type == "control_change" and m.control == 64
    ]
    assert len(e_note_ons) == 563
    assert len(e_cc64) >= 200

    # Import back into a Rubato ProjectBundle
    imported = import_midi(e_bytes, title="Reimported Nocturne")
    assert imported.score.metadata.title == "Reimported Nocturne"
    assert imported.performance is not None
    assert len(imported.performance.notes) == 563
    assert len(imported.performance.pedal_events) >= 200
    assert imported.performance.notes[0].source == "hardware_midi"
    assert len(imported.score.measures) >= 10


# ---------------------------------------------------------------------------
# 3. Offline Audio Mixdown (WAV 24-bit, FLAC, MP3 320 kbps, A/B Blend, Slowed)
# ---------------------------------------------------------------------------


def test_offline_audio_mixdown_wav_flac_mp3_blend_and_slowed(tmp_path: Path) -> None:
    mini = _mini_bundle()

    # 1. Synth WAV 24-bit at 1.0x
    wav_1x, mime_wav, ext_wav = export_audio_mixdown(
        mini,
        options=AudioMixOptions(format="wav", stem_mode="synth", playback_rate=1.0),
        max_duration_sec=3.0,
    )
    assert mime_wav == "audio/wav"
    assert ext_wav == "wav"
    assert wav_1x[:4] == b"RIFF"
    info_wav = sf.info(io.BytesIO(wav_1x))
    assert info_wav.samplerate == 48000
    assert info_wav.channels == 2
    assert info_wav.subtype == "PCM_24"
    samples, _sr = sf.read(io.BytesIO(wav_1x), dtype="float32")
    assert float(np.sqrt(np.mean(samples**2))) > 0.01  # clearly audible

    # 2. Synth FLAC 24-bit
    flac_bytes, mime_flac, ext_flac = export_audio_mixdown(
        mini,
        options=AudioMixOptions(format="flac", stem_mode="synth"),
        max_duration_sec=2.0,
    )
    assert mime_flac == "audio/flac"
    assert ext_flac == "flac"
    assert flac_bytes[:4] == b"fLaC"
    assert sf.info(io.BytesIO(flac_bytes)).subtype == "PCM_24"

    # 3. Synth MP3 320 kbps via ffmpeg
    mp3_bytes, mime_mp3, ext_mp3 = export_audio_mixdown(
        mini,
        options=AudioMixOptions(format="mp3", stem_mode="synth"),
        max_duration_sec=2.0,
    )
    assert mime_mp3 == "audio/mpeg"
    assert ext_mp3 == "mp3"
    assert len(mp3_bytes) > 10_000

    # 4. A/B Blend + Slowed Practice Rate (0.75x) with real Layer 0 FLAC take on disk
    proj_dir = tmp_path / "mix_proj.pscribe"
    takes_dir = proj_dir / "audio" / "takes"
    takes_dir.mkdir(parents=True, exist_ok=True)
    sr = 48000
    t = np.arange(sr * 2, dtype=np.float32) / sr
    tone = 0.2 * np.sin(2.0 * math.pi * 440.0 * t)
    orig_stereo = np.stack([tone, tone], axis=1)
    sf.write(takes_dir / "take_01.flac", orig_stereo, sr, format="FLAC", subtype="PCM_24")

    mini_with_take = mini.model_copy(
        update={
            "audio_meta": AudioMetadata(
                takes=[
                    AudioTake(
                        take_id="take_01",
                        file_path="audio/takes/take_01.flac",
                        recorded_at_iso="2026-12-13T18:00:00Z",
                        duration_ms=2000.0,
                        sample_rate_hz=48000,
                        bit_depth=24,
                        channels=2,
                        tuning_analysis=TuningAnalysis(detected_a4_hz=438.0),
                    )
                ],
                active_take_id="take_01",
            )
        }
    )

    blend_wav, _, _ = export_audio_mixdown(
        mini_with_take,
        project_dir=proj_dir,
        options=AudioMixOptions(
            format="wav",
            stem_mode="blend",
            ab_blend=0.5,
            playback_rate=0.75,
        ),
        max_duration_sec=3.0,
    )
    blend_info = sf.info(io.BytesIO(blend_wav))
    # 2.0s original stretched at 0.75x => ~2.66s (must exceed 2.3s)
    assert blend_info.duration > 2.3


# ---------------------------------------------------------------------------
# 4. Version Snapshots & Measure/Note Pinning
# ---------------------------------------------------------------------------


def test_snapshots_and_measure_note_pinning_sync(tmp_path: Path) -> None:
    bundle = read_pscribe_dir(NOCTURNE_FIXTURE)
    pdir = tmp_path / "hist.pscribe"
    write_pscribe_dir(pdir, bundle)

    snap = create_snapshot(pdir, bundle, name="Before Re-edit", description="Original nocturne")
    assert len(list_snapshots(pdir)) == 1

    # Mutate score title & toggle pin on measure 3
    edited_score = bundle.score.model_copy(
        update={"metadata": bundle.score.metadata.model_copy(update={"title": "Edited Draft"})}
    )
    edited_bundle = bundle.model_copy(update={"score": edited_score})
    write_pscribe_dir(pdir, edited_bundle)

    pinned_bundle = apply_pins_update(
        pdir,
        edited_bundle,
        PinsUpdateRequest(toggle_measure_number=3, toggle_note_id="n_0001"),
    )
    assert 3 in pinned_bundle.pinned_overrides.pinned_measure_numbers
    assert "n_0001" in pinned_bundle.pinned_overrides.pinned_note_ids
    m3 = next(m for m in pinned_bundle.score.measures if m.measure_number == 3)
    assert m3.user_pinned is True
    assert all(n.user_pinned for n in m3.notes)

    # Restore snapshot -> title reverts, Layer 1 performance preserved
    restored = restore_snapshot(pdir, pinned_bundle, snap.snapshot_id)
    assert restored.score.metadata.title == "Nocturne in C Minor"
    assert restored.performance is not None
    assert len(restored.performance.notes) == 563

    delete_snapshot(pdir, snap.snapshot_id)
    assert list_snapshots(pdir) == []


# ---------------------------------------------------------------------------
# 5. FastAPI REST Integration (Export/Import, Snapshots, Pins & Auto-Mount)
# ---------------------------------------------------------------------------


def test_fastapi_export_import_snapshots_pins_and_auth(tmp_path: Path) -> None:
    token = "wave2-test-token"
    app = create_app(
        data_dir=tmp_path / "projects",
        auth_enabled=True,
        auth_token=token,
        seed_sample=True,
        mount_extensions=True,
    )
    client = TestClient(app)
    headers = {"Authorization": f"Bearer {token}"}

    # Verify export router auto-mounted and requires Bearer auth
    assert client.get("/api/projects/nocturne-c-minor-sample/export/musicxml").status_code == 401
    info = client.get("/api/system/info", headers=headers).json()
    assert "rubato.export.router" in info["mountedRouters"]

    # Export MusicXML & MXL & MIDI (quantized & expressive)
    mxml_res = client.get(
        "/api/projects/nocturne-c-minor-sample/export/musicxml",
        headers=headers,
    )
    assert mxml_res.status_code == 200
    assert "<score-partwise" in mxml_res.text

    mxl_res = client.get("/api/projects/nocturne-c-minor-sample/export/mxl", headers=headers)
    assert mxl_res.status_code == 200
    assert mxl_res.content[:2] == b"PK"

    midi_res = client.get(
        "/api/projects/nocturne-c-minor-sample/export/midi?mode=expressive",
        headers=headers,
    )
    assert midi_res.status_code == 200
    assert midi_res.content[:4] == b"MThd"

    # Import MusicXML (.mxl) & MIDI via API
    imp_mxml = client.post(
        "/api/projects/import/musicxml",
        headers=headers,
        files={"file": ("nocturne.mxl", mxl_res.content, "application/vnd.recordare.musicxml")},
    )
    assert imp_mxml.status_code == 201
    imp_mxml_bundle = ProjectBundle.model_validate(imp_mxml.json())
    assert len(imp_mxml_bundle.score.measures) == 44

    imp_midi = client.post(
        "/api/projects/import/midi",
        headers=headers,
        files={"file": ("nocturne.mid", midi_res.content, "audio/midi")},
    )
    assert imp_midi.status_code == 201
    imp_midi_bundle = ProjectBundle.model_validate(imp_midi.json())
    assert imp_midi_bundle.performance is not None
    assert len(imp_midi_bundle.performance.notes) == 563

    # Create a tiny blank project and test audio export endpoint (WAV)
    small_res = client.post(
        "/api/projects",
        headers=headers,
        json={"name": "Audio Export Smoke"},
    )
    assert small_res.status_code == 201
    small_id = small_res.json()["manifest"]["projectId"]
    aud_res = client.post(
        f"/api/projects/{small_id}/export/audio",
        headers=headers,
        json={"format": "wav", "stemMode": "synth", "playbackRate": 1.0},
    )
    assert aud_res.status_code == 200
    assert aud_res.headers["content-type"] == "audio/wav"
    assert aud_res.content[:4] == b"RIFF"

    # Snapshots & Pins endpoints
    snap_post = client.post(
        f"/api/projects/{small_id}/snapshots",
        headers=headers,
        json={"name": "v1", "description": "Initial"},
    )
    assert snap_post.status_code == 201
    snap_id = snap_post.json()["snapshotId"]
    assert len(client.get(f"/api/projects/{small_id}/snapshots", headers=headers).json()) == 1

    pins_put = client.put(
        f"/api/projects/{small_id}/pins",
        headers=headers,
        json={"toggleMeasureNumber": 2},
    )
    assert pins_put.status_code == 200
    assert 2 in pins_put.json()["pinnedOverrides"]["pinnedMeasureNumbers"]

    pins_get = client.get(f"/api/projects/{small_id}/pins", headers=headers)
    assert pins_get.status_code == 200
    assert 2 in pins_get.json()["pinnedMeasureNumbers"]

    restore_res = client.post(
        f"/api/projects/{small_id}/snapshots/{snap_id}/restore",
        headers=headers,
    )
    assert restore_res.status_code == 200
    assert 2 not in restore_res.json()["pinnedOverrides"]["pinnedMeasureNumbers"]

    del_snap = client.delete(
        f"/api/projects/{small_id}/snapshots/{snap_id}",
        headers=headers,
    )
    assert del_snap.status_code == 204
