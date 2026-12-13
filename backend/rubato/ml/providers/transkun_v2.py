"""Transkun V2 local polyphonic piano AMT provider (ONNX Runtime & PyTorch).

Implements Stage 1 SOTA piano transcription (Yan & Duan, ISMIR 2024:
Non-Hierarchical Transformer + Neural Semi-CRF + CC64 sustain pedal head):
  - **Primary Runtime:** CPU-first ONNX Runtime (AVX-512/AVX2/NEON) with
    automatic CUDA / CoreML / DirectML GPU acceleration when present.
    Processes audio in 16-second windows with 8-second hop (4-second symmetric
    center-crop boundary stitching) at 44.1 kHz via Stage 0 analytic ``soxr``
    VHQ pitch conditioning and exact timestamp recovery (``t_orig = t' * r``).
  - **Optional Native PyTorch Path:** When the ``transkun`` & ``torch`` packages
    are installed locally, supports both direct PyTorch CPU/GPU inference and
    exporting the ~56 MB ONNX model pack into ``~/.cache/rubato/models/``.
  - **Transparent Licensing:** Code is MIT; pretrained MAESTRO v3 weights carry
    the CC BY-NC-SA 4.0 caveat and are user-downloaded into cache on demand.
"""

from __future__ import annotations

import importlib.resources
import math
import os
import threading
import warnings
from collections import defaultdict
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

from rubato.audio.importer import load_audio_file
from rubato.audio.live_dsp import MIDI_MIN, NUM_PIANO_KEYS
from rubato.audio.tuning import condition_audio_for_transcription
from rubato.ml.base import (
    PedalControlEvent,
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

TRANSKUN_SAMPLE_RATE = 44100
TRANSKUN_WINDOW_SEC = 16.0
TRANSKUN_HOP_SEC = 8.0
TRANSKUN_FRAME_HOP_SEC = 0.020  # 50 Hz output frame / pedal curve rate
TRANSKUN_DEFAULT_CPU_THREADS = 6
TRANSKUN_PEDAL_SUSTAIN_PITCH = -64
TRANSKUN_PEDAL_SOFT_PITCH = -67


@dataclass(slots=True)
class _DecodedTranskunEvent:
    """Internal decoded Semi-CRF event (piano note or CC64/CC67 pedal interval)."""

    start_sec: float
    end_sec: float
    pitch: int
    velocity: int
    has_onset: bool
    has_offset: bool
    onset_confidence: float
    frame_confidence: float


def _resolve_native_transkun_paths() -> tuple[Path, Path] | None:
    """Locate bundled ``pretrained/2.0.conf`` and ``pretrained/2.0.pt`` via importlib.resources."""
    try:
        pkg_files = importlib.resources.files("transkun")
        conf_path = Path(str(pkg_files.joinpath("pretrained/2.0.conf")))
        weight_path = Path(str(pkg_files.joinpath("pretrained/2.0.pt")))
        if conf_path.is_file() and weight_path.is_file():
            return conf_path, weight_path
    except Exception:
        return None
    return None


def _apply_sustain_effective_offsets(
    notes: list[PerformanceNote],
    sustain_intervals_ms: list[tuple[float, float, float]],
) -> list[PerformanceNote]:
    """Extend ``effective_offset_ms`` for notes released while CC64 sustain is held."""
    if not notes or not sustain_intervals_ms:
        return notes

    by_pitch: dict[int, list[float]] = defaultdict(list)
    for n in notes:
        by_pitch[n.pitch_midi].append(n.onset_ms)
    for onsets in by_pitch.values():
        onsets.sort()

    updated: list[PerformanceNote] = []
    for n in notes:
        eff_end = n.effective_offset_ms
        for ped_s, ped_e, _ in sustain_intervals_ms:
            if ped_s <= n.offset_ms < ped_e:
                eff_end = max(eff_end, ped_e)

        # Cap effective sustain at the next onset of the same key so notes never overlap
        if eff_end > n.offset_ms:
            same_pitch_onsets = by_pitch[n.pitch_midi]
            for next_onset in same_pitch_onsets:
                if next_onset > n.onset_ms + 1.0:
                    eff_end = min(eff_end, next_onset)
                    break
            eff_end = max(n.offset_ms, round(eff_end, 2))

        if eff_end != n.effective_offset_ms:
            updated.append(n.model_copy(update={"effective_offset_ms": eff_end}))
        else:
            updated.append(n)
    return updated


def _sigmoid(x: np.ndarray) -> np.ndarray:
    clipped = np.clip(x, -40.0, 40.0)
    return 1.0 / (1.0 + np.exp(-clipped))


def _is_prob_tensor(arr: np.ndarray) -> bool:
    if arr.size == 0:
        return True
    return float(np.min(arr)) >= -1e-4 and float(np.max(arr)) <= 1.0 + 1e-4


def decode_transkun_posteriors(
    onset_probs: np.ndarray,
    frame_probs: np.ndarray,
    velocity_pred: np.ndarray | None,
    pedal_probs: np.ndarray | None,
    frame_hop_ms: float,
    time_scale_factor: float,
    onset_threshold: float = 0.5,
    frame_threshold: float = 0.3,
    min_note_duration_ms: float = 40.0,
    tuning_cents_offset: float = 0.0,
) -> tuple[list[PerformanceNote], list[PedalControlEvent]]:
    """Decode Transkun V2 (T, 88) onset/frame/velocity + (T,) pedal posteriors.

    Works identically for ONNX outputs (logits or probabilities) and Semi-CRF
    marginalized interval posteriors, recovering exact Layer 0 timestamps via
    ``t_orig = t_cond * time_scale_factor``.
    """
    onset = onset_probs if _is_prob_tensor(onset_probs) else _sigmoid(onset_probs)
    frame = frame_probs if _is_prob_tensor(frame_probs) else _sigmoid(frame_probs)

    n_frames, n_keys = frame.shape
    min_frames = max(1, int(round(min_note_duration_ms / max(frame_hop_ms, 1.0))))
    notes: list[PerformanceNote] = []
    note_idx = 0

    for k in range(min(n_keys, NUM_PIANO_KEYS)):
        o_col = onset[:, k]
        f_col = frame[:, k]
        v_col = velocity_pred[:, k] if velocity_pred is not None else None

        t = 0
        while t < n_frames:
            if o_col[t] < onset_threshold:
                t += 1
                continue

            # Local peak for onset timestamp precision
            peak_t = t
            while peak_t + 1 < n_frames and o_col[peak_t + 1] > o_col[peak_t]:
                peak_t += 1

            onset_conf = float(np.clip(o_col[peak_t], 0.0, 1.0))

            # Advance through note sustain until frame posterior drops or next onset fires
            end = peak_t + 1
            while end < n_frames:
                if f_col[end] < frame_threshold:
                    break
                if (
                    end > peak_t + 1
                    and o_col[end] >= onset_threshold
                    and o_col[end] > o_col[end - 1]
                ):
                    break
                end += 1

            if (end - peak_t) >= min_frames or onset_conf >= 0.75:
                end_eff = max(end, peak_t + min_frames)
                note_idx += 1
                onset_ms = round(peak_t * frame_hop_ms * time_scale_factor, 2)
                offset_ms = round(end_eff * frame_hop_ms * time_scale_factor, 2)
                frame_slice = f_col[peak_t : min(end_eff, n_frames)]
                frame_conf = (
                    float(np.clip(np.mean(frame_slice), 0.0, 1.0))
                    if frame_slice.size
                    else onset_conf
                )

                if v_col is not None and peak_t < v_col.shape[0]:
                    raw_v = float(v_col[peak_t])
                    vel_norm = (
                        raw_v if 0.0 <= raw_v <= 1.0 else float(_sigmoid(np.array([raw_v]))[0])
                    )
                    velocity = max(1, min(127, int(round(vel_norm * 126.0 + 1.0))))
                else:
                    velocity = max(1, min(127, int(round(32.0 + 88.0 * onset_conf))))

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
                        pitch_deviation_cents=round(tuning_cents_offset, 2),
                        source="ml_amt",
                    )
                )

            t = max(end, peak_t + 1)

    notes.sort(key=lambda n: (n.onset_ms, n.pitch_midi))

    pedal_events: list[PedalControlEvent] = []
    if pedal_probs is not None and pedal_probs.size > 0:
        p_vec = pedal_probs.reshape(-1)
        p_vec = p_vec if _is_prob_tensor(p_vec) else _sigmoid(p_vec)
        for t_idx, val in enumerate(p_vec):
            prob = float(np.clip(val, 0.0, 1.0))
            pedal_events.append(
                PedalControlEvent(
                    event_id=f"ped_{t_idx:05d}",
                    pedal_type="sustain",
                    time_ms=round(t_idx * frame_hop_ms * time_scale_factor, 2),
                    value=max(0, min(127, int(round(prob * 127.0)))),
                    confidence=round(0.5 + 0.5 * abs(prob - 0.5) * 2.0, 3),
                )
            )

    return notes, pedal_events


class TranskunV2Provider:
    """Local Transkun V2 polyphonic piano AMT provider (ONNX Runtime / PyTorch)."""

    id: str = "local_transkun_v2"
    display_name: str = "Transkun V2 (SOTA Local Polyphonic Piano AMT)"
    version: str = "2.0.0"
    capabilities: set[str] = {"onset", "offset", "velocity", "pedal", "offline"}

    def __init__(
        self,
        weight_manager: ModelWeightManager | None = None,
        prefer_gpu: bool = True,
        intra_op_threads: int | None = None,
    ) -> None:
        self.weight_manager = weight_manager or get_weight_manager()
        self.prefer_gpu = prefer_gpu
        self.intra_op_threads = intra_op_threads
        self._forward_session: Any | None = None
        self._heads_session: Any | None = None
        self._pytorch_model: Any | None = None
        self._pytorch_device: str | None = None
        self._pytorch_lock = threading.Lock()

    def _has_onnx_weights(self) -> bool:
        fwd = self.weight_manager.get_status("transkun_v2_forward")
        return fwd.cached and fwd.verified

    @staticmethod
    def _has_native_pytorch_transkun() -> bool:
        try:
            import moduleconf  # type: ignore[import-not-found]  # noqa: F401
            import torch  # noqa: F401
            import transkun  # type: ignore[import-not-found]  # noqa: F401

            return _resolve_native_transkun_paths() is not None
        except Exception:
            return False

    def is_available(self) -> bool:
        eps = select_onnx_execution_providers(prefer_gpu=self.prefer_gpu)
        if eps and self._has_onnx_weights():
            return True
        return self._has_native_pytorch_transkun()

    def get_info(self) -> ProviderInfo:
        eps = select_onnx_execution_providers(prefer_gpu=self.prefer_gpu)
        onnx_ready = bool(eps) and self._has_onnx_weights()
        pt_ready = self._has_native_pytorch_transkun()
        available = onnx_ready or pt_ready

        reason: str | None = None
        if not available:
            fwd_path = self.weight_manager.artifact_path("transkun_v2_forward")
            reason = (
                f"Transkun V2 weights not ready (install `transkun` package or cache ONNX at "
                f"{fwd_path})."
            )

        active_eps = list(eps)
        if pt_ready:
            try:
                import torch

                pt_ep = (
                    "PyTorchCUDA (Transkun V2)"
                    if (self.prefer_gpu and torch.cuda.is_available())
                    else "PyTorchCPU (Transkun V2)"
                )
            except Exception:
                pt_ep = "PyTorchCPU (Transkun V2)"
            active_eps.insert(0, pt_ep)

        return ProviderInfo(
            id=self.id,
            display_name=self.display_name,
            version=self.version,
            license_id="Code: MIT; Pretrained MAESTRO v3 weights: CC BY-NC-SA 4.0",
            commercial_clean=False,
            capabilities=sorted(self.capabilities),
            available=available,
            weights_cached=onnx_ready or pt_ready,
            status_reason=reason,
            execution_providers=active_eps,
            is_remote=False,
        )

    def _load_onnx_sessions(self) -> tuple[Any, Any | None]:
        import onnxruntime as ort  # type: ignore[import-untyped]

        if self._forward_session is None:
            fwd_path = self.weight_manager.artifact_path("transkun_v2_forward")
            if not fwd_path.is_file():
                raise FileNotFoundError(f"Transkun V2 ONNX model missing: {fwd_path}")
            eps = select_onnx_execution_providers(prefer_gpu=self.prefer_gpu)
            opts = create_onnx_session_options(self.intra_op_threads)
            self._forward_session = ort.InferenceSession(
                str(fwd_path), sess_options=opts, providers=eps
            )

        if self._heads_session is None:
            heads_status = self.weight_manager.get_status("transkun_v2_heads")
            if heads_status.cached and heads_status.verified:
                eps = select_onnx_execution_providers(prefer_gpu=self.prefer_gpu)
                opts = create_onnx_session_options(self.intra_op_threads)
                self._heads_session = ort.InferenceSession(
                    heads_status.local_path, sess_options=opts, providers=eps
                )

        return self._forward_session, self._heads_session

    def _run_onnx_window(
        self,
        fwd_sess: Any,
        heads_sess: Any | None,
        audio_window: np.ndarray,
    ) -> tuple[np.ndarray, np.ndarray, np.ndarray | None, np.ndarray | None]:
        """Run one 16 s window through Transkun V2 ONNX (split or unified graph)."""
        inp = fwd_sess.get_inputs()[0]
        shape = inp.shape

        # Adapt input tensor rank dynamically: (1, T) or (1, T, 1) or (1, 1, T) or (1, 2, T)
        x = audio_window.astype(np.float32)
        if len(shape) == 2:
            feed_x = x[np.newaxis, :]
        elif len(shape) == 3:
            if shape[1] == 2:
                feed_x = np.stack([x, x], axis=0)[np.newaxis, :, :]
            elif shape[2] == 2:
                feed_x = np.stack([x, x], axis=-1)[np.newaxis, :, :]
            elif shape[1] == 1:
                feed_x = x[np.newaxis, np.newaxis, :]
            else:
                feed_x = x[np.newaxis, :, np.newaxis]
        else:
            feed_x = x[np.newaxis, :]

        fwd_outputs = fwd_sess.run(None, {inp.name: feed_x})
        out_names = [o.name.lower() for o in fwd_sess.get_outputs()]

        if heads_sess is not None:
            head_inputs = heads_sess.get_inputs()
            head_feed = {
                head_inputs[i].name: fwd_outputs[i]
                for i in range(min(len(head_inputs), len(fwd_outputs)))
            }
            raw_outputs = heads_sess.run(None, head_feed)
            out_names = [o.name.lower() for o in heads_sess.get_outputs()]
        else:
            raw_outputs = fwd_outputs

        named = dict(zip(out_names, raw_outputs, strict=True))

        # Match standard output names (onset, frame/note, velocity, pedal) or positional order
        onset = _pick_tensor(named, raw_outputs, ("onset", "onsets"), fallback_idx=0)
        frame = _pick_tensor(
            named, raw_outputs, ("frame", "frames", "note", "notes"), fallback_idx=1
        )
        velocity = _pick_tensor(
            named, raw_outputs, ("velocity", "vel"), fallback_idx=2, optional=True
        )
        pedal = _pick_tensor(
            named, raw_outputs, ("pedal", "sustain", "cc64"), fallback_idx=3, optional=True
        )

        return (
            _squeeze_2d(onset),
            _squeeze_2d(frame),
            _squeeze_2d(velocity) if velocity is not None else None,
            _squeeze_1d(pedal) if pedal is not None else None,
        )

    def _transcribe_onnx(
        self,
        audio_path: Path,
        opts: TranscriptionOptions,
        progress_cb: ProgressCallback | None,
    ) -> PerformanceTranscription:
        if progress_cb:
            progress_cb(
                TranscriptionProgress("conditioning", 0.1, "Conditioning audio at 44.1 kHz")
            )

        samples, sr = load_audio_file(audio_path)
        conditioned = condition_audio_for_transcription(
            samples,
            sample_rate_hz=sr,
            target_sample_rate_hz=TRANSKUN_SAMPLE_RATE,
            tuning_override_a4_hz=opts.a4_hz_override,
            pitch_norm_threshold_cents=opts.pitch_norm_threshold_cents,
        )

        fwd_sess, heads_sess = self._load_onnx_sessions()

        audio = conditioned.samples
        win_samples = int(round(TRANSKUN_WINDOW_SEC * TRANSKUN_SAMPLE_RATE))
        hop_samples = int(round(TRANSKUN_HOP_SEC * TRANSKUN_SAMPLE_RATE))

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

        starts = list(range(0, max(1, n_samples - win_samples + hop_samples), hop_samples))
        if not starts:
            starts = [0]

        onset_chunks: list[np.ndarray] = []
        frame_chunks: list[np.ndarray] = []
        vel_chunks: list[np.ndarray] = []
        pedal_chunks: list[np.ndarray] = []

        for idx, start in enumerate(starts):
            if progress_cb:
                frac = 0.15 + 0.70 * (idx / max(1, len(starts)))
                progress_cb(
                    TranscriptionProgress(
                        "inference", frac, f"Transkun V2 ONNX chunk {idx + 1}/{len(starts)}"
                    )
                )

            end = start + win_samples
            chunk = audio[start : min(end, n_samples)]
            actual_len = chunk.shape[0]
            if actual_len < win_samples:
                chunk = np.pad(chunk, (0, win_samples - actual_len))

            o_win, f_win, v_win, p_win = self._run_onnx_window(fwd_sess, heads_sess, chunk)
            t_win = f_win.shape[0]

            # Center-crop overlap stitching (discard 25% edges on internal overlaps)
            margin = t_win // 4 if len(starts) > 1 else 0
            crop_l = 0 if idx == 0 else margin
            if idx == len(starts) - 1:
                valid_frames = max(1, int(math.ceil((actual_len / float(win_samples)) * t_win)))
                crop_r = min(t_win, valid_frames)
            else:
                crop_r = max(crop_l + 1, t_win - margin)

            onset_chunks.append(o_win[crop_l:crop_r])
            frame_chunks.append(f_win[crop_l:crop_r])
            if v_win is not None:
                vel_chunks.append(v_win[crop_l:crop_r])
            if p_win is not None:
                pedal_chunks.append(p_win[crop_l:crop_r])

        onset_all = np.concatenate(onset_chunks, axis=0)
        frame_all = np.concatenate(frame_chunks, axis=0)
        vel_all = np.concatenate(vel_chunks, axis=0) if len(vel_chunks) == len(starts) else None
        pedal_all = (
            np.concatenate(pedal_chunks, axis=0) if len(pedal_chunks) == len(starts) else None
        )

        # Derive exact frame hop from total conditioned duration / total frames
        cond_dur_ms = (n_samples / float(TRANSKUN_SAMPLE_RATE)) * 1000.0
        frame_hop_ms = cond_dur_ms / max(1, frame_all.shape[0])

        if progress_cb:
            progress_cb(TranscriptionProgress("decoding", 0.9, "Decoding Semi-CRF note events"))

        notes, pedal_events = decode_transkun_posteriors(
            onset_probs=onset_all,
            frame_probs=frame_all,
            velocity_pred=vel_all,
            pedal_probs=pedal_all,
            frame_hop_ms=frame_hop_ms,
            time_scale_factor=conditioned.time_scale_factor,
            onset_threshold=opts.onset_threshold,
            frame_threshold=opts.frame_threshold,
            min_note_duration_ms=opts.min_note_duration_ms,
            tuning_cents_offset=conditioned.tuning.cents_offset_from_440,
        )

        low_conf = compute_low_confidence_regions(notes)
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
            pedal_events=pedal_events,
            raw_beats=[],
            low_confidence_regions=low_conf,
        )

    def _load_pytorch_model(self) -> tuple[Any, str]:
        """Lazily load and cache the official Transkun V2 PyTorch checkpoint."""
        with self._pytorch_lock:
            if self._pytorch_model is not None and self._pytorch_device is not None:
                return self._pytorch_model, self._pytorch_device

            import moduleconf  # type: ignore[import-not-found]
            import torch

            paths = _resolve_native_transkun_paths()
            if paths is None:
                raise FileNotFoundError(
                    "Transkun V2 pretrained checkpoint (pretrained/2.0.pt & 2.0.conf) not found."
                )
            conf_path, weight_path = paths

            device = "cuda" if (self.prefer_gpu and torch.cuda.is_available()) else "cpu"
            if device == "cpu":
                cpu_count = os.cpu_count() or 4
                threads = self.intra_op_threads or min(TRANSKUN_DEFAULT_CPU_THREADS, cpu_count)
                torch.set_num_threads(max(1, threads))

            with warnings.catch_warnings():
                warnings.simplefilter("ignore", FutureWarning)
                warnings.simplefilter("ignore", UserWarning)
                conf_mgr = moduleconf.parseFromFile(str(conf_path))
                transkun_cls = conf_mgr["Model"].module.TransKun
                conf = conf_mgr["Model"].config
                model = transkun_cls(conf=conf).to(device)
                checkpoint = torch.load(
                    str(weight_path), map_location=device, weights_only=False
                )
                state_dict = checkpoint.get("best_state_dict") or checkpoint.get("state_dict")
                if state_dict is None:
                    raise RuntimeError(
                        f"Unexpected Transkun checkpoint at {weight_path}: missing state dict"
                    )
                model.load_state_dict(state_dict, strict=False)
                model.eval()

            self._pytorch_model = model
            self._pytorch_device = device
            return model, device

    def _decode_pytorch_window_with_confidence(
        self,
        model: Any,
        frames_batch: Any,
        forced_start_pos: list[int],
        last_frame_idx: int,
    ) -> tuple[list[_DecodedTranskunEvent], list[int]]:
        """Run one Transkun V2 window and extract exact Semi-CRF confidences per event."""
        import torch
        import torch.nn.functional as F  # noqa: N812

        crf_batch, ctx_batch = model.processFramesBatch(frames_batch)
        n_symbols = len(model.targetMIDIPitch)
        path = crf_batch.decode(forcedStartPos=forced_start_pos, forward=False)

        n_intervals = sum(len(iv) for iv in path)
        if n_intervals == 0:
            return [], [0] * n_symbols

        ctx_a_all, ctx_b_all, _, _ = model.fetchIntervalFeaturesBatch(ctx_batch, [path])
        attr_in = torch.cat([ctx_a_all, ctx_b_all, ctx_a_all * ctx_b_all], dim=-1)

        logits_vel = model.velocityPredictor(attr_in)
        p_vel = F.softmax(logits_vel, dim=-1)
        velocity = torch.argmax(p_vel, dim=-1).cpu().detach().tolist()

        of_value_logits, of_presence_logits = model.refinedOFPredictor(attr_in).chunk(2, dim=-1)
        of_dist = torch.distributions.ContinuousBernoulli(logits=of_value_logits)
        of_value = torch.clamp((of_dist.mean - 0.5) / 0.99, -0.5, 0.5).cpu().detach().tolist()
        of_presence = (of_presence_logits > 0).cpu().detach().tolist()

        crf_score = crf_batch.score.detach().cpu()
        crf_noise = crf_batch.noiseScore.detach().cpu()
        frame_dur = float(model.hopSize) / float(model.fs)

        events: list[_DecodedTranskunEvent] = []
        last_p: list[int] = []
        idx_count = 0

        for sym_idx, event_pitch in enumerate(model.targetMIDIPitch):
            last_end = 0.0
            cur_last_p = 0

            for a_frame, b_frame in path[sym_idx]:
                vel_i = int(velocity[idx_count])
                off_a, off_b = of_value[idx_count]
                pres_a, pres_b = of_presence[idx_count]

                start_s = (a_frame + float(off_a)) * frame_dur
                end_s = (b_frame + float(off_b)) * frame_dur
                has_onset = (a_frame > 0) or bool(pres_a)
                has_offset = (b_frame < last_frame_idx) or bool(pres_b)

                start_s = max(start_s, last_end)
                end_s = max(end_s, start_s + 1e-6)
                last_end = end_s

                # Exact Semi-CRF log-odds ratio margin: score[b, a] - sum(noise[a:b])
                s_ab = float(crf_score[b_frame, a_frame, sym_idx])
                skip_sum = (
                    float(crf_noise[a_frame:b_frame, sym_idx].sum()) if b_frame > a_frame else 0.0
                )
                margin = max(0.0, s_ab - skip_sum)
                per_frame_margin = margin / max(1, b_frame - a_frame)

                onset_conf = float(np.clip(1.0 / (1.0 + math.exp(-margin)), 0.50, 0.995))
                frame_local = 1.0 / (1.0 + math.exp(-3.0 * per_frame_margin))
                frame_conf = float(
                    np.clip(0.55 * onset_conf + 0.45 * frame_local, 0.50, 0.995)
                )

                events.append(
                    _DecodedTranskunEvent(
                        start_sec=start_s,
                        end_sec=end_s,
                        pitch=int(event_pitch),
                        velocity=vel_i,
                        has_onset=has_onset,
                        has_offset=has_offset,
                        onset_confidence=onset_conf,
                        frame_confidence=frame_conf,
                    )
                )

                if has_offset:
                    cur_last_p = b_frame
                idx_count += 1

            last_p.append(cur_last_p)

        events.sort(key=lambda e: (e.start_sec, e.end_sec, e.pitch))
        return events, last_p

    def _run_pytorch_sliding_windows(
        self,
        model: Any,
        x_stereo: Any,
        progress_cb: ProgressCallback | None,
    ) -> list[_DecodedTranskunEvent]:
        """Run Transkun V2 sliding windows (16s window / 8s hop) without wasted tail passes."""
        import torch
        import torch.nn.functional as F  # noqa: N812
        from transkun.Util import makeFrame  # type: ignore[import-not-found]

        step_sec = float(getattr(model, "segmentHopSizeInSecond", TRANSKUN_HOP_SEC))
        seg_sec = float(getattr(model, "segmentSizeInSecond", TRANSKUN_WINDOW_SEC))
        fs = int(model.fs)
        hop_size = int(model.hopSize)
        win_size = int(model.windowSize)

        orig_samples = int(x_stereo.shape[0])
        orig_dur_sec = orig_samples / float(fs)

        # Transpose to [channels, samples] and pad symmetrically by (seg - step)
        x = x_stereo.transpose(-1, -2)
        pad_time_begin = seg_sec - step_sec
        pad_samples = math.ceil(pad_time_begin * fs)
        x = F.pad(x, (pad_samples, pad_samples))
        n_padded = int(x.shape[-1])

        step_samples = math.ceil(step_sec * fs / hop_size) * hop_size
        seg_samples = math.ceil(seg_sec * fs)

        # Compute only windows that actually intersect the real audio [0, orig_dur_sec)
        starts: list[int] = []
        for i in range(0, n_padded, step_samples):
            begin_time = (i / float(fs)) - pad_time_begin
            if begin_time >= orig_dur_sec and starts:
                break
            starts.append(i)

        start_frame_idx = math.floor(pad_time_begin * fs / hop_size)
        start_pos = [start_frame_idx] * len(model.targetMIDIPitch)
        last_frame_idx = round(seg_samples / hop_size)
        events_by_pitch: dict[int, list[_DecodedTranskunEvent]] = defaultdict(list)

        with torch.no_grad(), warnings.catch_warnings():
            warnings.simplefilter("ignore", UserWarning)
            warnings.simplefilter("ignore", FutureWarning)

            for win_idx, i in enumerate(starts):
                if progress_cb:
                    frac = 0.18 + 0.68 * (win_idx / max(1, len(starts)))
                    progress_cb(
                        TranscriptionProgress(
                            "inference",
                            frac,
                            f"Transkun V2 window {win_idx + 1}/{len(starts)}",
                        )
                    )

                j = min(i + seg_samples, n_padded)
                begin_time = (i / float(fs)) - pad_time_begin
                cur_slice = x[:, i:j]
                if cur_slice.shape[-1] < seg_samples:
                    cur_slice = F.pad(cur_slice, (0, seg_samples - cur_slice.shape[-1]))

                cur_frames = makeFrame(cur_slice, hop_size, win_size)
                cur_events, last_p = self._decode_pytorch_window_with_confidence(
                    model=model,
                    frames_batch=cur_frames.unsqueeze(0),
                    forced_start_pos=start_pos,
                    last_frame_idx=last_frame_idx,
                )

                step_frames = int(step_samples // hop_size)
                start_pos = [max(k - step_frames, 0) for k in last_p]

                for ev in cur_events:
                    ev.start_sec = max(0.0, ev.start_sec + begin_time)
                    ev.end_sec = max(ev.start_sec, ev.end_sec + begin_time)

                    # Drop phantom events completely beyond real audio end
                    if ev.start_sec >= orig_dur_sec:
                        continue
                    ev.end_sec = min(ev.end_sec, orig_dur_sec + 0.05)

                    bucket = events_by_pitch[ev.pitch]
                    if bucket and ev.start_sec < bucket[-1].end_sec:
                        last_ev = bucket[-1]
                        if ev.has_onset:
                            bucket[-1] = ev
                        else:
                            last_ev.has_offset = ev.has_offset
                            last_ev.end_sec = max(ev.end_sec, last_ev.end_sec)
                            last_ev.onset_confidence = max(
                                last_ev.onset_confidence, ev.onset_confidence
                            )
                            last_ev.frame_confidence = max(
                                last_ev.frame_confidence, ev.frame_confidence
                            )
                        continue

                    if ev.has_onset:
                        bucket.append(ev)

        # Close any incomplete trailing events and resolve same-pitch overlaps
        resolved: list[_DecodedTranskunEvent] = []
        for bucket in events_by_pitch.values():
            if not bucket:
                continue
            bucket[-1].has_offset = True
            bucket.sort(key=lambda e: (e.start_sec, e.end_sec))
            cleaned: list[_DecodedTranskunEvent] = []
            for ev in bucket:
                if not ev.has_offset or ev.end_sec <= ev.start_sec:
                    continue
                if cleaned and cleaned[-1].end_sec > ev.start_sec:
                    cleaned[-1].end_sec = ev.start_sec
                if cleaned and cleaned[-1].end_sec <= cleaned[-1].start_sec:
                    cleaned.pop()
                cleaned.append(ev)
            resolved.extend(cleaned)

        resolved.sort(key=lambda e: (e.start_sec, e.end_sec, e.pitch))
        return resolved

    def _transcribe_pytorch_native(
        self,
        audio_path: Path,
        opts: TranscriptionOptions,
        progress_cb: ProgressCallback | None,
    ) -> PerformanceTranscription:
        """Direct native Python ``transkun`` V2 + PyTorch CPU/GPU execution path."""
        import torch

        if progress_cb:
            progress_cb(
                TranscriptionProgress("conditioning", 0.08, "Conditioning audio at 44.1 kHz")
            )

        samples, sr = load_audio_file(audio_path)
        conditioned = condition_audio_for_transcription(
            samples,
            sample_rate_hz=sr,
            target_sample_rate_hz=TRANSKUN_SAMPLE_RATE,
            tuning_override_a4_hz=opts.a4_hz_override,
            pitch_norm_threshold_cents=opts.pitch_norm_threshold_cents,
        )

        if conditioned.samples.shape[0] == 0:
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

        if progress_cb:
            progress_cb(TranscriptionProgress("loading", 0.14, "Loading Transkun V2 checkpoint"))

        model, device = self._load_pytorch_model()

        stereo = np.stack([conditioned.samples, conditioned.samples], axis=-1).astype(np.float32)
        x_stereo = torch.from_numpy(stereo).to(device)
        decoded_events = self._run_pytorch_sliding_windows(model, x_stereo, progress_cb)

        if progress_cb:
            progress_cb(
                TranscriptionProgress("decoding", 0.92, "Building Layer 1 notes & pedal events")
            )

        notes: list[PerformanceNote] = []
        sustain_intervals_ms: list[tuple[float, float, float]] = []
        soft_intervals_ms: list[tuple[float, float, float]] = []
        note_idx = 0

        for ev in decoded_events:
            start_ms = max(0.0, round(conditioned.recover_timestamp_ms(ev.start_sec * 1000.0), 2))
            end_ms = round(conditioned.recover_timestamp_ms(ev.end_sec * 1000.0), 2)

            if ev.pitch == TRANSKUN_PEDAL_SUSTAIN_PITCH:
                if end_ms > start_ms + 10.0:
                    sustain_intervals_ms.append((start_ms, end_ms, ev.onset_confidence))
                continue

            if ev.pitch == TRANSKUN_PEDAL_SOFT_PITCH:
                if end_ms > start_ms + 10.0:
                    soft_intervals_ms.append((start_ms, end_ms, ev.onset_confidence))
                continue

            if not (MIDI_MIN <= ev.pitch <= MIDI_MIN + NUM_PIANO_KEYS - 1):
                continue

            end_ms = max(start_ms + 10.0, end_ms)
            if (end_ms - start_ms) < opts.min_note_duration_ms and ev.onset_confidence < 0.70:
                continue

            note_idx += 1
            vel = max(1, min(127, int(round(ev.velocity))))
            notes.append(
                PerformanceNote(
                    perf_note_id=f"pn_{note_idx:06d}",
                    onset_ms=start_ms,
                    offset_ms=end_ms,
                    effective_offset_ms=end_ms,
                    pitch_midi=ev.pitch,
                    velocity=vel,
                    onset_confidence=round(ev.onset_confidence, 3),
                    frame_confidence=round(ev.frame_confidence, 3),
                    pitch_deviation_cents=round(conditioned.tuning.cents_offset_from_440, 2),
                    source="ml_amt",
                )
            )

        notes.sort(key=lambda n: (n.onset_ms, n.pitch_midi))
        notes = _apply_sustain_effective_offsets(notes, sustain_intervals_ms)

        pedal_events: list[PedalControlEvent] = []
        ped_idx = 0
        for p_start, p_end, p_conf in sorted(sustain_intervals_ms):
            ped_idx += 1
            pedal_events.append(
                PedalControlEvent(
                    event_id=f"ped_{ped_idx:05d}",
                    pedal_type="sustain",
                    time_ms=p_start,
                    value=127,
                    confidence=round(p_conf, 3),
                )
            )
            ped_idx += 1
            pedal_events.append(
                PedalControlEvent(
                    event_id=f"ped_{ped_idx:05d}",
                    pedal_type="sustain",
                    time_ms=p_end,
                    value=0,
                    confidence=round(p_conf, 3),
                )
            )
        for p_start, p_end, p_conf in sorted(soft_intervals_ms):
            ped_idx += 1
            pedal_events.append(
                PedalControlEvent(
                    event_id=f"ped_{ped_idx:05d}",
                    pedal_type="soft",
                    time_ms=p_start,
                    value=127,
                    confidence=round(p_conf, 3),
                )
            )
            ped_idx += 1
            pedal_events.append(
                PedalControlEvent(
                    event_id=f"ped_{ped_idx:05d}",
                    pedal_type="soft",
                    time_ms=p_end,
                    value=0,
                    confidence=round(p_conf, 3),
                )
            )
        pedal_events.sort(key=lambda p: (p.time_ms, p.pedal_type))

        if progress_cb:
            progress_cb(
                TranscriptionProgress(
                    "complete",
                    1.0,
                    f"Transcribed {len(notes)} notes ({len(sustain_intervals_ms)} pedal spans)",
                )
            )

        return PerformanceTranscription(
            run_id=opts.run_id or make_run_id(self.id),
            provider_id=self.id,
            provider_version=self.version,
            created_at_iso=utc_now_iso(),
            audio_timeline_hash=compute_audio_file_hash(audio_path),
            a4_hz_used=conditioned.tuning.detected_a4_hz,
            notes=notes,
            pedal_events=pedal_events,
            raw_beats=[],
            low_confidence_regions=compute_low_confidence_regions(notes),
        )

    def transcribe(
        self,
        audio_path: Path,
        options: TranscriptionOptions | None = None,
        progress_cb: ProgressCallback | None = None,
    ) -> PerformanceTranscription:
        opts = options or TranscriptionOptions()
        audio_path = Path(audio_path)

        eps = select_onnx_execution_providers(prefer_gpu=self.prefer_gpu)
        if eps and self._has_onnx_weights():
            return self._transcribe_onnx(audio_path, opts, progress_cb)
        if self._has_native_pytorch_transkun():
            return self._transcribe_pytorch_native(audio_path, opts, progress_cb)

        info = self.get_info()
        raise RuntimeError(info.status_reason or "Transkun V2 model weights are not available.")


def export_transkun_to_onnx(
    output_dir: Path | None = None,
    opset_version: int = 17,
) -> Path:
    """Export a locally installed PyTorch Transkun V2 checkpoint into ONNX cache.

    Requires ``torch`` and ``transkun`` installed in the active environment.
    Writes ``transkun-v2-forward.onnx`` into the model cache directory.
    """
    import moduleconf  # type: ignore[import-not-found]
    import torch

    paths = _resolve_native_transkun_paths()
    if paths is None:
        raise FileNotFoundError("Installed `transkun` package checkpoint (2.0.pt) not found.")
    conf_path, weight_path = paths

    mgr = get_weight_manager()
    out_path = (
        Path(output_dir) / "transkun-v2-forward.onnx"
        if output_dir is not None
        else mgr.artifact_path("transkun_v2_forward")
    )
    out_path.parent.mkdir(parents=True, exist_ok=True)

    conf_mgr = moduleconf.parseFromFile(str(conf_path))
    transkun_cls = conf_mgr["Model"].module.TransKun
    conf = conf_mgr["Model"].config
    model = transkun_cls(conf=conf).eval()
    ckpt = torch.load(str(weight_path), map_location="cpu", weights_only=False)
    state_dict = ckpt.get("best_state_dict") or ckpt.get("state_dict")
    model.load_state_dict(state_dict, strict=False)

    dummy_audio = torch.zeros(
        1, int(TRANSKUN_WINDOW_SEC * TRANSKUN_SAMPLE_RATE), 2, dtype=torch.float32
    )
    torch.onnx.export(
        model,
        (dummy_audio,),
        str(out_path),
        opset_version=opset_version,
        input_names=["audio"],
        output_names=["onset", "frame", "velocity", "pedal"],
        dynamic_axes={"audio": {1: "samples"}},
    )
    return out_path


def _pick_tensor(
    named: dict[str, np.ndarray],
    raw_outputs: list[np.ndarray],
    keys: tuple[str, ...],
    fallback_idx: int,
    optional: bool = False,
) -> np.ndarray | None:
    for name, arr in named.items():
        if any(k in name for k in keys):
            return arr
    if fallback_idx < len(raw_outputs):
        return raw_outputs[fallback_idx]
    if optional:
        return None
    raise ValueError(f"ONNX model missing expected output tensor matching {keys}")


def _squeeze_2d(arr: np.ndarray) -> np.ndarray:
    a = np.asarray(arr, dtype=np.float32)
    while a.ndim > 2 and a.shape[0] == 1:
        a = a[0]
    if a.ndim == 1:
        a = a[:, np.newaxis]
    return a


def _squeeze_1d(arr: np.ndarray) -> np.ndarray:
    a = np.asarray(arr, dtype=np.float32)
    while a.ndim > 1 and a.shape[0] == 1:
        a = a[0]
    return a.reshape(-1)
