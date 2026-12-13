"""Spotify Basic Pitch (Apache-2.0, ONNX Runtime) fast commercial-clean AMT.

Implements the complete Basic Pitch ICASSP 2022 ONNX inference & note-creation
pipeline in pure ``onnxruntime`` + ``numpy`` + ``soxr`` (zero TensorFlow bloat):
  - Sample rate: ``22050 Hz`` via Stage 0 single-pass ``soxr`` VHQ conditioning
    and A4 micro-tuning pitch normalization.
  - Overlapping audio windows: ``43844`` samples (~1.988 s), ``30`` overlap frames
    (``7680`` samples), FFT hop ``256`` (~86.13 fps, ~11.61 ms/frame).
  - Official ONNX model outputs: ``note`` (T, 88), ``onset`` (T, 88), and
    ``contour`` (T, 264, 3 bins/semitone for microtonal pitch deviation).
  - Decodes notes with onset peak picking, frame energy tracking, minimum note
    duration filtering, per-note cents deviation from contour, and exact Layer 0
    timestamp recovery (``t_orig = t' * r``).
"""

from __future__ import annotations

import math
from pathlib import Path
from typing import Any

import numpy as np

from rubato.audio.importer import load_audio_file
from rubato.audio.live_dsp import MIDI_MIN, NUM_PIANO_KEYS
from rubato.audio.tuning import condition_audio_for_transcription
from rubato.ml.base import (
    PerformanceNote,
    PerformanceTranscription,
    ProgressCallback,
    ProviderInfo,
    TranscriptionOptions,
    TranscriptionProgress,
    compute_audio_file_hash,
    compute_low_confidence_regions,
    create_onnx_session_options,
    make_run_id,
    select_onnx_execution_providers,
    utc_now_iso,
)
from rubato.ml.weights import ModelWeightManager, get_weight_manager

BASIC_PITCH_SAMPLE_RATE = 22050
BASIC_PITCH_FFT_HOP = 256
BASIC_PITCH_WINDOW_SAMPLES = 43844
BASIC_PITCH_OVERLAP_FRAMES = 30
BASIC_PITCH_ANNOTATIONS_FPS = BASIC_PITCH_SAMPLE_RATE / float(BASIC_PITCH_FFT_HOP)
BASIC_PITCH_FRAME_MS = 1000.0 / BASIC_PITCH_ANNOTATIONS_FPS  # ~11.61 ms


def _find_bundled_basic_pitch_onnx() -> Path | None:
    """If Spotify's ``basic_pitch`` package is installed, locate its bundled nmp.onnx."""
    try:
        import basic_pitch  # type: ignore[import-not-found]

        pkg_dir = Path(basic_pitch.__file__).resolve().parent
        candidate = pkg_dir / "saved_models" / "icassp_2022" / "nmp.onnx"
        if candidate.is_file():
            return candidate
    except Exception:
        pass
    return None


def decode_basic_pitch_outputs(
    note_probs: np.ndarray,
    onset_probs: np.ndarray,
    contour_probs: np.ndarray | None,
    time_scale_factor: float,
    onset_threshold: float = 0.5,
    frame_threshold: float = 0.3,
    min_note_duration_ms: float = 58.0,
    energy_tol_frames: int = 11,
) -> list[PerformanceNote]:
    """Decode Basic Pitch (T, 88) note/onset + (T, 264) contour into Layer 1 notes.

    Follows the ICASSP 2022 ``output_to_notes_polyphonic`` algorithm:
    1. Locate local maxima in ``onset_probs`` above ``onset_threshold``.
    2. Track forward along ``note_probs`` allowing short ``energy_tol_frames`` dips.
    3. Estimate per-note cents deviation from the 3-bin-per-semitone ``contour``.
    4. Recover exact original Layer 0 timestamps via ``t_orig = t_cond * time_scale``.
    """
    n_frames, n_keys = note_probs.shape
    min_frames = max(1, int(round(min_note_duration_ms / BASIC_PITCH_FRAME_MS)))
    notes: list[PerformanceNote] = []
    note_idx = 0

    for k in range(min(n_keys, NUM_PIANO_KEYS)):
        o_col = onset_probs[:, k]
        n_col = note_probs[:, k]

        # Find local onset maxima >= onset_threshold
        t = 0
        while t < n_frames:
            if o_col[t] < onset_threshold:
                t += 1
                continue

            peak_t = t
            while peak_t + 1 < n_frames and o_col[peak_t + 1] > o_col[peak_t]:
                peak_t += 1

            onset_conf = float(np.clip(o_col[peak_t], 0.0, 1.0))

            # Track sustain forward with energy tolerance
            end = peak_t + 1
            below_streak = 0
            last_active = peak_t
            while end < n_frames:
                # Terminate on fresh re-onset after minimum note length
                if (
                    end > peak_t + 1
                    and o_col[end] >= onset_threshold
                    and o_col[end] > o_col[end - 1]
                ):
                    break
                if n_col[end] >= frame_threshold:
                    below_streak = 0
                    last_active = end
                else:
                    below_streak += 1
                    if below_streak > energy_tol_frames:
                        break
                end += 1

            stop_frame = last_active + 1
            if (stop_frame - peak_t) >= min_frames:
                note_idx += 1
                onset_ms = round(peak_t * BASIC_PITCH_FRAME_MS * time_scale_factor, 2)
                offset_ms = round(stop_frame * BASIC_PITCH_FRAME_MS * time_scale_factor, 2)

                seg = n_col[peak_t:stop_frame]
                frame_conf = float(np.clip(np.mean(seg), 0.0, 1.0)) if seg.size else onset_conf
                amp_proxy = float(np.max(seg)) if seg.size else onset_conf
                velocity = max(1, min(127, int(round(20.0 + 100.0 * amp_proxy))))

                # Estimate pitch deviation in cents from 3-bin/semitone contour if present
                pitch_dev_cents: float | None = None
                if contour_probs is not None and contour_probs.shape[1] >= 3 * (k + 1):
                    c_seg = contour_probs[peak_t:stop_frame, 3 * k : 3 * k + 3]
                    if c_seg.size > 0:
                        bin_means = np.mean(c_seg, axis=0)
                        total = float(np.sum(bin_means))
                        if total > 1e-6:
                            # Bins correspond to -33.3c, 0c, +33.3c around semitone center
                            offsets = np.array([-33.333, 0.0, 33.333], dtype=np.float64)
                            pitch_dev_cents = round(float(np.sum(bin_means * offsets) / total), 2)

                notes.append(
                    PerformanceNote(
                        perf_note_id=f"pn_{note_idx:06d}",
                        onset_ms=onset_ms,
                        offset_ms=offset_ms,
                        effective_offset_ms=offset_ms,
                        pitch_midi=MIDI_MIN + k,
                        velocity=velocity,
                        onset_confidence=round(onset_conf, 3),
                        frame_confidence=round(frame_conf, 3),
                        pitch_deviation_cents=pitch_dev_cents,
                        source="ml_amt",
                    )
                )

            t = max(stop_frame, peak_t + 1)

    notes.sort(key=lambda n: (n.onset_ms, n.pitch_midi))
    return notes


class BasicPitchProvider:
    """Spotify Basic Pitch (Apache-2.0) ONNX Runtime polyphonic AMT provider."""

    id: str = "local_basic_pitch"
    display_name: str = "Basic Pitch ONNX (Apache-2.0 Fast Fallback)"
    version: str = "1.0.0"
    capabilities: set[str] = {"onset", "offset", "velocity_proxy", "pitch_contour", "offline"}

    def __init__(
        self,
        weight_manager: ModelWeightManager | None = None,
        prefer_gpu: bool = True,
        intra_op_threads: int | None = None,
    ) -> None:
        self.weight_manager = weight_manager or get_weight_manager()
        self.prefer_gpu = prefer_gpu
        self.intra_op_threads = intra_op_threads
        self._session: Any | None = None

    def _resolve_model_path(self) -> Path | None:
        status = self.weight_manager.get_status("basic_pitch_onnx")
        if status.cached and status.verified:
            return Path(status.local_path)
        return _find_bundled_basic_pitch_onnx()

    def is_available(self) -> bool:
        eps = select_onnx_execution_providers(prefer_gpu=self.prefer_gpu)
        return bool(eps) and (self._resolve_model_path() is not None)

    def get_info(self) -> ProviderInfo:
        eps = select_onnx_execution_providers(prefer_gpu=self.prefer_gpu)
        model_path = self._resolve_model_path()
        available = bool(eps) and (model_path is not None)
        bp_cache_path = self.weight_manager.artifact_path("basic_pitch_onnx")
        reason = None if available else f"Basic Pitch ONNX model not cached at {bp_cache_path}."
        return ProviderInfo(
            id=self.id,
            display_name=self.display_name,
            version=self.version,
            license_id="Apache-2.0 (code + weights)",
            commercial_clean=True,
            capabilities=sorted(self.capabilities),
            available=available,
            weights_cached=model_path is not None,
            status_reason=reason,
            execution_providers=eps,
            is_remote=False,
        )

    def _load_session(self) -> Any:
        import onnxruntime as ort  # type: ignore[import-untyped]

        if self._session is None:
            model_path = self._resolve_model_path()
            if model_path is None:
                raise FileNotFoundError("Basic Pitch ONNX weight file is not cached.")
            eps = select_onnx_execution_providers(prefer_gpu=self.prefer_gpu)
            opts = create_onnx_session_options(self.intra_op_threads)
            self._session = ort.InferenceSession(str(model_path), sess_options=opts, providers=eps)
        return self._session

    def transcribe(
        self,
        audio_path: Path,
        options: TranscriptionOptions | None = None,
        progress_cb: ProgressCallback | None = None,
    ) -> PerformanceTranscription:
        opts = options or TranscriptionOptions()
        audio_path = Path(audio_path)

        if progress_cb:
            progress_cb(
                TranscriptionProgress("conditioning", 0.1, "Conditioning audio at 22.05 kHz")
            )

        samples, sr = load_audio_file(audio_path)
        conditioned = condition_audio_for_transcription(
            samples,
            sample_rate_hz=sr,
            target_sample_rate_hz=BASIC_PITCH_SAMPLE_RATE,
            tuning_override_a4_hz=opts.a4_hz_override,
            pitch_norm_threshold_cents=opts.pitch_norm_threshold_cents,
        )

        sess = self._load_session()
        inp = sess.get_inputs()[0]
        out_names = [o.name.lower() for o in sess.get_outputs()]

        audio = conditioned.samples
        n_samples = audio.shape[0]
        if n_samples == 0:
            return PerformanceTranscription(
                run_id=opts.run_id or make_run_id(self.id),
                provider_id=self.id,
                provider_version=self.version,
                created_at_iso=utc_now_iso(),
                audio_timeline_hash=compute_audio_file_hash(audio_path),
                a4_hz_used=conditioned.tuning.detected_a4_hz,
                notes=[],
                pedal_events=[],
                raw_beats=[],
                low_confidence_regions=[],
            )

        overlap_samples = BASIC_PITCH_OVERLAP_FRAMES * BASIC_PITCH_FFT_HOP
        half_overlap = overlap_samples // 2
        hop_samples = BASIC_PITCH_WINDOW_SAMPLES - overlap_samples

        # Basic Pitch pads half_overlap zeros at the start so frame 0 aligns cleanly
        padded = np.concatenate([np.zeros(half_overlap, dtype=np.float32), audio])
        starts = list(range(0, max(1, padded.shape[0]), hop_samples))

        note_chunks: list[np.ndarray] = []
        onset_chunks: list[np.ndarray] = []
        contour_chunks: list[np.ndarray] = []

        half_overlap_frames = BASIC_PITCH_OVERLAP_FRAMES // 2

        for idx, start in enumerate(starts):
            if progress_cb:
                frac = 0.15 + 0.70 * (idx / max(1, len(starts)))
                progress_cb(
                    TranscriptionProgress(
                        "inference", frac, f"Basic Pitch ONNX window {idx + 1}/{len(starts)}"
                    )
                )

            window = padded[start : start + BASIC_PITCH_WINDOW_SAMPLES]
            if window.shape[0] < BASIC_PITCH_WINDOW_SAMPLES:
                window = np.pad(window, (0, BASIC_PITCH_WINDOW_SAMPLES - window.shape[0]))

            if len(inp.shape) == 3:
                feed = window[np.newaxis, :, np.newaxis].astype(np.float32)
            else:
                feed = window[np.newaxis, :].astype(np.float32)

            outputs = sess.run(None, {inp.name: feed})
            named = dict(zip(out_names, outputs, strict=True))

            note_out = _extract_bp_tensor(named, outputs, "note", fallback_idx=0)
            onset_out = _extract_bp_tensor(named, outputs, "onset", fallback_idx=1)
            contour_out = _extract_bp_tensor(
                named, outputs, "contour", fallback_idx=2, optional=True
            )

            # Unwrap overlapping borders (discard half_overlap_frames on each side)
            t_len = note_out.shape[0]
            trim = min(half_overlap_frames, max(0, (t_len - 1) // 2))
            sl = slice(trim, t_len - trim if trim > 0 else t_len)

            note_chunks.append(note_out[sl])
            onset_chunks.append(onset_out[sl])
            if contour_out is not None:
                contour_chunks.append(contour_out[sl])

        total_expected_frames = max(1, int(math.ceil(n_samples / float(BASIC_PITCH_FFT_HOP))))
        note_all = np.concatenate(note_chunks, axis=0)[:total_expected_frames]
        onset_all = np.concatenate(onset_chunks, axis=0)[:total_expected_frames]
        contour_all = (
            np.concatenate(contour_chunks, axis=0)[:total_expected_frames]
            if len(contour_chunks) == len(starts)
            else None
        )

        if progress_cb:
            progress_cb(TranscriptionProgress("decoding", 0.9, "Decoding Basic Pitch notes"))

        notes = decode_basic_pitch_outputs(
            note_probs=note_all,
            onset_probs=onset_all,
            contour_probs=contour_all,
            time_scale_factor=conditioned.time_scale_factor,
            onset_threshold=opts.onset_threshold,
            frame_threshold=opts.frame_threshold,
            min_note_duration_ms=max(opts.min_note_duration_ms, 58.0),
        )

        if progress_cb:
            progress_cb(TranscriptionProgress("complete", 1.0, f"Transcribed {len(notes)} notes"))

        return PerformanceTranscription(
            run_id=opts.run_id or make_run_id(self.id),
            provider_id=self.id,
            provider_version=self.version,
            created_at_iso=utc_now_iso(),
            audio_timeline_hash=compute_audio_file_hash(audio_path),
            a4_hz_used=conditioned.tuning.detected_a4_hz,
            notes=notes,
            pedal_events=[],
            raw_beats=[],
            low_confidence_regions=compute_low_confidence_regions(notes),
        )


def _extract_bp_tensor(
    named: dict[str, np.ndarray],
    outputs: list[np.ndarray],
    keyword: str,
    fallback_idx: int,
    optional: bool = False,
) -> np.ndarray | None:
    # Official Spotify Basic Pitch tf2onnx output names:
    #   StatefulPartitionedCall:0 -> contour (T, 264)
    #   StatefulPartitionedCall:1 -> note    (T, 88)
    #   StatefulPartitionedCall:2 -> onset   (T, 88)
    tf2onnx_aliases = {
        "contour": ("contour", "statefulpartitionedcall:0"),
        "note": ("note", "statefulpartitionedcall:1"),
        "onset": ("onset", "statefulpartitionedcall:2"),
    }
    aliases = tf2onnx_aliases.get(keyword, (keyword,))
    arr: np.ndarray | None = None
    for k, v in named.items():
        if any(alias in k for alias in aliases):
            arr = v
            break
    if arr is None:
        if fallback_idx < len(outputs):
            arr = outputs[fallback_idx]
        elif optional:
            return None
        else:
            raise ValueError(f"Basic Pitch ONNX output missing '{keyword}' tensor")
    a = np.asarray(arr, dtype=np.float32)
    while a.ndim > 2 and a.shape[0] == 1:
        a = a[0]
    return a
