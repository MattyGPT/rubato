"""Playable 2-hand Piano Reduction & Band/OST Arrangement Transcription Pipeline.

Transforms noisy full-band rock/orchestral/game-OST recordings into clean,
idiomatic, playable 2-hand piano Layer 1 ``PerformanceTranscription`` data:
  1. Separates drum-free bass and lead stems (`demucs_htdemucs` or zero-download
     `hpss_fallback` from ``rubato.ml.stems``).
  2. Transcribes bass & lead stems independently (preferring instrument-agnostic
     `local_basic_pitch`, falling back cleanly to `local_transkun_v2` /
     `local_spectral_baseline`).
  3. Applies ``reduce_to_playable_piano()``: ghost filtering, register clamping,
     octave/twelfth distortion overtone deduplication, and ergonomic LH (<=2) /
     RH (<=4) polyphony & 16-semitone hand-span caps while always preserving the
     highest strong melody line.
"""

from __future__ import annotations

import tempfile
import time
from pathlib import Path
from typing import Any

from rubato.audio.importer import load_audio_file
from rubato.audio.tuning import estimate_a4_tuning
from rubato.schema import PerformanceNote, PerformanceTranscription, RawBeatDetection

from .base import (
    ProgressCallback,
    TranscriptionOptions,
    TranscriptionProgress,
    TranscriptionProvider,
    TranscriptionProviderRegistry,
    TranscriptionRunResult,
    compute_audio_file_hash,
    compute_low_confidence_regions,
    make_run_id,
    utc_now_iso,
)
from .stems import separate_band_stems

BAND_PROVIDER_PREFERENCE: tuple[str, ...] = (
    "local_basic_pitch",
    "local_transkun_v2",
    "local_spectral_baseline",
)


def _note_conf(note: PerformanceNote) -> float:
    return min(float(note.onset_confidence), float(note.frame_confidence))


def _note_strength(note: PerformanceNote) -> float:
    return (float(note.velocity) / 127.0) * 0.55 + _note_conf(note) * 0.45


def _group_onset_slices(
    notes: list[PerformanceNote],
    window_ms: float = 35.0,
) -> list[list[PerformanceNote]]:
    if not notes:
        return []
    ordered = sorted(notes, key=lambda n: (n.onset_ms, n.pitch_midi))
    slices: list[list[PerformanceNote]] = [[ordered[0]]]
    slice_start = ordered[0].onset_ms
    for n in ordered[1:]:
        if (n.onset_ms - slice_start) <= window_ms:
            slices[-1].append(n)
        else:
            slices.append([n])
            slice_start = n.onset_ms
    return slices


def _dedupe_slice_pitches(notes: list[PerformanceNote]) -> list[PerformanceNote]:
    best_by_pitch: dict[int, PerformanceNote] = {}
    for n in notes:
        prev = best_by_pitch.get(n.pitch_midi)
        if prev is None or _note_strength(n) > _note_strength(prev):
            best_by_pitch[n.pitch_midi] = n
    return list(best_by_pitch.values())


def _filter_overtone_ghosts(
    bass_notes: list[PerformanceNote],
    lead_notes: list[PerformanceNote],
    window_ms: float = 28.0,
) -> tuple[list[PerformanceNote], list[PerformanceNote]]:
    """Drop weaker octave (+12) and twelfth (+19) distortion overtones within ±28 ms."""
    tagged: list[tuple[str, PerformanceNote]] = [
        ("lh", n) for n in bass_notes
    ] + [
        ("rh", n) for n in lead_notes
    ]
    if not tagged:
        return [], []

    kept_bass: list[PerformanceNote] = []
    kept_lead: list[PerformanceNote] = []

    for hand, note in tagged:
        neighbors = [
            (oh, on)
            for oh, on in tagged
            if on is not note and abs(on.onset_ms - note.onset_ms) <= window_ms
        ]
        # Always protect the highest lead melody pitch in this onset neighborhood
        if hand == "rh":
            lead_pitches = [note.pitch_midi] + [
                on.pitch_midi for oh, on in neighbors if oh == "rh"
            ]
            if note.pitch_midi == max(lead_pitches):
                kept_lead.append(note)
                continue

        note_vel = note.velocity
        note_c = _note_conf(note)
        note_str = _note_strength(note)
        is_ghost = False

        for _oh, base in neighbors:
            interval = note.pitch_midi - base.pitch_midi
            if interval not in (12, 19):
                continue
            base_c = _note_conf(base)
            base_str = _note_strength(base)
            significantly_weaker = (
                (note_vel <= base.velocity - 10 or note_c <= base_c - 0.10)
                and note_str < base_str * 0.90
            )
            if significantly_weaker:
                is_ghost = True
                break

        if not is_ghost:
            if hand == "lh":
                kept_bass.append(note)
            else:
                kept_lead.append(note)

    return kept_bass, kept_lead


def reduce_to_playable_piano(
    bass_notes: list[PerformanceNote],
    lead_notes: list[PerformanceNote],
    *,
    max_rh_polyphony: int = 4,
    max_lh_polyphony: int = 2,
    max_hand_span: int = 16,
) -> list[PerformanceNote]:
    """Reduce raw separated bass + lead detections into a playable 2-hand piano texture.

    Rules enforced:
      1. Drop ultra-short low-confidence ghosts (duration < 65 ms and confidence < 0.58).
      2. Restrict bass register to MIDI 24..64 and lead register to MIDI 45..98.
      3. Prune weaker octave (+12) and twelfth (+19) distortion overtones within ±28 ms
         without ever dropping the highest lead melody pitch in that slice.
      4. LH ergonomic cap per 35 ms slice: at most `max_lh_polyphony` (2) notes within
         `max_hand_span` (16 semitones), anchored on the lowest strong root + 5th/octave.
      5. RH ergonomic cap per 35 ms slice: always preserve the highest strong melody
         note, plus up to `max_rh_polyphony - 1` (3) strongest inner harmony notes
         within `max_hand_span` (16 semitones) below that melody note.
      6. Merge, deduplicate simultaneous cross-hand unison collisions, sort by
         `(onset_ms, pitch_midi)`, and assign sequential IDs (`pn_00001`, ...).
    """
    max_lh = max(1, int(max_lh_polyphony))
    max_rh = max(1, int(max_rh_polyphony))
    span = max(0, int(max_hand_span))

    def _keep_valid(note: PerformanceNote, lo: int, hi: int) -> bool:
        dur = max(0.0, float(note.offset_ms) - float(note.onset_ms))
        if dur < 65.0 and _note_conf(note) < 0.58:
            return False
        return lo <= note.pitch_midi <= hi

    clean_bass = [n for n in bass_notes if _keep_valid(n, 24, 64)]
    clean_lead = [n for n in lead_notes if _keep_valid(n, 45, 98)]

    clean_bass, clean_lead = _filter_overtone_ghosts(clean_bass, clean_lead, window_ms=28.0)

    # LH ergonomic reduction (35 ms slices)
    selected_lh: list[PerformanceNote] = []
    for sl in _group_onset_slices(clean_bass, window_ms=35.0):
        unique = _dedupe_slice_pitches(sl)
        if not unique:
            continue
        max_str = max(_note_strength(n) for n in unique)
        strong = [n for n in unique if _note_strength(n) >= max_str * 0.65]
        root = min(strong or unique, key=lambda n: n.pitch_midi)
        picked = [root]

        if max_lh > 1:
            candidates = [
                n
                for n in unique
                if n is not root and 0 < (n.pitch_midi - root.pitch_midi) <= span
            ]

            def _lh_rank(n: PerformanceNote, root_pitch: int = root.pitch_midi) -> float:
                iv = n.pitch_midi - root_pitch
                bonus = 0.14 if iv == 12 else (0.10 if iv == 7 else 0.0)
                return _note_strength(n) + bonus

            candidates.sort(key=_lh_rank, reverse=True)
            picked.extend(candidates[: max_lh - 1])
        selected_lh.extend(picked)

    # RH ergonomic reduction (35 ms slices)
    selected_rh: list[PerformanceNote] = []
    for sl in _group_onset_slices(clean_lead, window_ms=35.0):
        unique = _dedupe_slice_pitches(sl)
        if not unique:
            continue
        max_str = max(_note_strength(n) for n in unique)
        strong = [n for n in unique if _note_strength(n) >= max_str * 0.55]
        melody = max(strong or unique, key=lambda n: n.pitch_midi)
        picked = [melody]

        if max_rh > 1:
            candidates = [
                n
                for n in unique
                if n is not melody and 0 < (melody.pitch_midi - n.pitch_midi) <= span
            ]
            candidates.sort(key=_note_strength, reverse=True)
            picked.extend(candidates[: max_rh - 1])
        selected_rh.extend(picked)

    # Merge LH + RH, deduplicating exact cross-hand unison collisions within ±28 ms
    merged: list[PerformanceNote] = []
    for note in sorted(selected_lh + selected_rh, key=lambda n: (n.onset_ms, n.pitch_midi)):
        duplicate_idx: int | None = None
        for idx in range(len(merged) - 1, -1, -1):
            prev = merged[idx]
            if note.onset_ms - prev.onset_ms > 28.0:
                break
            if prev.pitch_midi == note.pitch_midi:
                duplicate_idx = idx
                break
        if duplicate_idx is not None:
            if _note_strength(note) > _note_strength(merged[duplicate_idx]):
                merged[duplicate_idx] = note
        else:
            merged.append(note)

    merged.sort(key=lambda n: (n.onset_ms, n.pitch_midi))

    result: list[PerformanceNote] = []
    for idx, n in enumerate(merged, start=1):
        onset = max(0.0, round(float(n.onset_ms), 2))
        offset = max(onset + 10.0, round(float(n.offset_ms), 2))
        eff_offset = max(offset, round(float(n.effective_offset_ms), 2))
        result.append(
            n.model_copy(
                update={
                    "perf_note_id": f"pn_{idx:05d}",
                    "onset_ms": onset,
                    "offset_ms": offset,
                    "effective_offset_ms": eff_offset,
                }
            )
        )
    return result


def _select_band_provider(
    registry: TranscriptionProviderRegistry,
    requested_provider_id: str | None,
    allow_fallback: bool,
) -> TranscriptionProvider:
    """Prefer instrument-agnostic `local_basic_pitch` unless explicitly overridden."""
    explicit = (requested_provider_id or "").strip()
    if explicit and explicit.lower() not in ("auto", "default", "local_transkun_v2"):
        return registry.resolve_provider(explicit, allow_fallback=allow_fallback)

    for candidate in BAND_PROVIDER_PREFERENCE:
        try:
            prov = registry.get(candidate)
            if prov.is_available():
                return prov
        except KeyError:
            continue

    return registry.resolve_provider(
        explicit or "local_basic_pitch",
        allow_fallback=allow_fallback,
    )


def _merge_raw_beats(
    lead_beats: list[RawBeatDetection],
    bass_beats: list[RawBeatDetection],
) -> list[RawBeatDetection]:
    if len(lead_beats) >= len(bass_beats) and lead_beats:
        return sorted(lead_beats, key=lambda b: b.time_ms)
    return sorted(bass_beats, key=lambda b: b.time_ms)


def transcribe_band_arrangement(
    audio_path: Path,
    registry: TranscriptionProviderRegistry,
    opts: TranscriptionOptions,
    *,
    requested_provider_id: str | None = None,
    prefer_demucs: bool = True,
    progress_cb: ProgressCallback | None = None,
) -> TranscriptionRunResult:
    """End-to-end Band / Game-OST -> Playable 2-hand Piano Layer 1 transcription."""
    src = Path(audio_path)
    t0 = time.perf_counter()

    samples, sr = load_audio_file(src)
    audio_duration_ms = (samples.shape[0] / float(sr)) * 1000.0 if sr > 0 else 0.0
    tuning = estimate_a4_tuning(samples, sr)
    audio_hash = compute_audio_file_hash(src)

    provider = _select_band_provider(
        registry,
        requested_provider_id=requested_provider_id,
        allow_fallback=opts.allow_fallback,
    )

    if progress_cb is not None:
        progress_cb(
            TranscriptionProgress(
                stage="stem_separation",
                progress_0_1=0.1,
                message="Separating drum-free bass and lead stems...",
            )
        )

    use_demucs = bool(opts.extra.get("prefer_demucs", prefer_demucs))
    stem_opts = TranscriptionOptions(
        a4_hz_override=opts.a4_hz_override
        if opts.a4_hz_override is not None
        else tuning.detected_a4_hz,
        pitch_norm_threshold_cents=opts.pitch_norm_threshold_cents,
        onset_threshold=opts.onset_threshold,
        frame_threshold=opts.frame_threshold,
        min_note_duration_ms=opts.min_note_duration_ms,
        allow_fallback=opts.allow_fallback,
        arrangement_mode="solo_piano",
        extra=dict(opts.extra),
    )

    with tempfile.TemporaryDirectory(prefix="rubato_band_stems_") as tmp_dir:
        stems = separate_band_stems(src, Path(tmp_dir), prefer_demucs=use_demucs)

        if progress_cb is not None:
            progress_cb(
                TranscriptionProgress(
                    stage="transcribe_bass",
                    progress_0_1=0.4,
                    message=f"Transcribing bass stem ({stems.separator_name})...",
                )
            )
        bass_perf = provider.transcribe(stems.bass_path, options=stem_opts)

        if progress_cb is not None:
            progress_cb(
                TranscriptionProgress(
                    stage="transcribe_lead",
                    progress_0_1=0.7,
                    message=f"Transcribing lead/harmony stem ({stems.separator_name})...",
                )
            )
        lead_perf = provider.transcribe(stems.lead_path, options=stem_opts)

    if progress_cb is not None:
        progress_cb(
            TranscriptionProgress(
                stage="piano_reduction",
                progress_0_1=0.9,
                message="Reducing stems to playable 2-hand piano arrangement...",
            )
        )

    reduced_notes = reduce_to_playable_piano(bass_perf.notes, lead_perf.notes)
    raw_beats = _merge_raw_beats(lead_perf.raw_beats, bass_perf.raw_beats)
    low_conf_regions = compute_low_confidence_regions(reduced_notes)

    a4_used = (
        float(opts.a4_hz_override)
        if opts.a4_hz_override is not None
        else float(tuning.detected_a4_hz)
    )
    performance = PerformanceTranscription(
        run_id=opts.run_id or make_run_id(f"{provider.id}_band"),
        provider_id=provider.id,
        provider_version=f"{provider.version}+band:{stems.separator_name}",
        created_at_iso=utc_now_iso(),
        audio_timeline_hash=audio_hash,
        a4_hz_used=a4_used,
        notes=reduced_notes,
        pedal_events=[],
        raw_beats=raw_beats,
        low_confidence_regions=low_conf_regions,
    )

    elapsed = time.perf_counter() - t0
    rtf = elapsed / max(audio_duration_ms / 1000.0, 1e-6)
    pitch_norm = (
        abs(tuning.cents_offset_from_440) > opts.pitch_norm_threshold_cents
        and tuning.confidence >= 0.25
    ) or (opts.a4_hz_override is not None and abs(opts.a4_hz_override - 440.0) > 0.2)

    arrangement_meta: dict[str, Any] = {
        "arrangementMode": "band_piano_reduction",
        "stemSeparator": stems.separator_name,
        "stemSeparationMs": stems.elapsed_ms,
        "rawBassNotes": len(bass_perf.notes),
        "rawLeadNotes": len(lead_perf.notes),
        "reducedNotes": len(reduced_notes),
    }

    if progress_cb is not None:
        progress_cb(
            TranscriptionProgress(
                stage="done",
                progress_0_1=1.0,
                message=f"Band arrangement complete ({len(reduced_notes)} playable notes).",
            )
        )

    return TranscriptionRunResult(
        performance=performance,
        audio_duration_ms=audio_duration_ms,
        elapsed_sec=elapsed,
        real_time_factor=rtf,
        detected_a4_hz=tuning.detected_a4_hz,
        cents_offset_from_440=tuning.cents_offset_from_440,
        pitch_normalized=pitch_norm,
        requested_provider_id=requested_provider_id or "auto",
        actual_provider_id=provider.id,
        arrangement_metadata=arrangement_meta,
    )


__all__ = [
    "BAND_PROVIDER_PREFERENCE",
    "reduce_to_playable_piano",
    "transcribe_band_arrangement",
]
