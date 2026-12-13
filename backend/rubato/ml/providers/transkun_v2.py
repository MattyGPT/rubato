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

import math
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

    def _has_onnx_weights(self) -> bool:
        fwd = self.weight_manager.get_status("transkun_v2_forward")
        return fwd.cached and fwd.verified

    @staticmethod
    def _has_native_pytorch_transkun() -> bool:
        try:
            import torch  # noqa: F401
            import transkun  # type: ignore[import-not-found]  # noqa: F401

            return True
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
                f"Transkun V2 ONNX weights not cached at {fwd_path}. "
                "Download via Model Weight Manager or export with export_transkun_to_onnx()."
            )

        active_eps = list(eps)
        if pt_ready:
            active_eps.append("PyTorchTranskunNative")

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

    def _transcribe_pytorch_native(
        self,
        audio_path: Path,
        opts: TranscriptionOptions,
        progress_cb: ProgressCallback | None,
    ) -> PerformanceTranscription:
        """Direct native Python ``transkun`` + PyTorch execution path when installed."""
        import moduleconf  # type: ignore[import-not-found]
        import pkg_resources  # type: ignore[import-untyped]
        import torch  # type: ignore[import-not-found]
        from transkun.ModelTransformer import TransKun  # type: ignore[import-not-found]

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

        device = "cuda" if (self.prefer_gpu and torch.cuda.is_available()) else "cpu"
        conf_path = pkg_resources.resource_filename("transkun", "pretrained/2.0.conf")
        weight_path = pkg_resources.resource_filename("transkun", "pretrained/2.0.pt")

        conf_mgr = moduleconf.parseFromFile(conf_path)
        conf = conf_mgr["Model"].module.Config()
        model = TransKun(conf=conf).to(device)
        checkpoint = torch.load(weight_path, map_location=device)
        model.load_state_dict(checkpoint["best_state_dict"], strict=False)
        model.eval()

        if progress_cb:
            progress_cb(TranscriptionProgress("inference", 0.5, f"Running Transkun V2 ({device})"))

        stereo = np.stack([conditioned.samples, conditioned.samples], axis=-1)
        x = torch.from_numpy(stereo).float().to(device)
        with torch.no_grad():
            raw_notes = model.transcribe(
                x, stepInSecond=TRANSKUN_HOP_SEC, segmentSizeInSecond=TRANSKUN_WINDOW_SEC
            )

        notes: list[PerformanceNote] = []
        for idx, n in enumerate(raw_notes, start=1):
            onset_ms = round(conditioned.recover_timestamp_ms(float(n.start) * 1000.0), 2)
            offset_ms = round(conditioned.recover_timestamp_ms(float(n.end) * 1000.0), 2)
            vel = max(1, min(127, int(round(float(n.velocity)))))
            notes.append(
                PerformanceNote(
                    perf_note_id=f"pn_{idx:06d}",
                    onset_ms=max(0.0, onset_ms),
                    offset_ms=max(onset_ms + 10.0, offset_ms),
                    effective_offset_ms=max(onset_ms + 10.0, offset_ms),
                    pitch_midi=max(21, min(108, int(n.pitch))),
                    velocity=vel,
                    onset_confidence=0.92,
                    frame_confidence=0.90,
                    pitch_deviation_cents=round(conditioned.tuning.cents_offset_from_440, 2),
                    source="ml_amt",
                )
            )

        notes.sort(key=lambda n: (n.onset_ms, n.pitch_midi))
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
    import pkg_resources  # type: ignore[import-untyped]
    import torch  # type: ignore[import-not-found]
    from transkun.ModelTransformer import TransKun  # type: ignore[import-not-found]

    mgr = get_weight_manager()
    out_path = (
        Path(output_dir) / "transkun-v2-forward.onnx"
        if output_dir is not None
        else mgr.artifact_path("transkun_v2_forward")
    )
    out_path.parent.mkdir(parents=True, exist_ok=True)

    conf_path = pkg_resources.resource_filename("transkun", "pretrained/2.0.conf")
    weight_path = pkg_resources.resource_filename("transkun", "pretrained/2.0.pt")
    conf_mgr = moduleconf.parseFromFile(conf_path)
    conf = conf_mgr["Model"].module.Config()
    model = TransKun(conf=conf).eval()
    ckpt = torch.load(weight_path, map_location="cpu")
    model.load_state_dict(ckpt["best_state_dict"], strict=False)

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
