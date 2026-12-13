"""Deterministic zero-download polyphonic spectral-onset piano AMT baseline.

Provides a fast, 100% offline, zero-weight-download fallback for unit tests,
CI smoke checks, and first-run offline usage before neural ONNX weights are
downloaded. Runs the exact same Stage 0 acoustic conditioning pipeline
(24 Hz HPF, -18 LUFS constant-gain norm, A4 micro-tuning + analytic ``soxr``
VHQ pitch alignment) and emits a canonical Layer 1 ``PerformanceTranscription``
with millisecond note events, velocities, ~50 Hz CC64 sustain pedal curve,
raw beat detections, and low-confidence audit regions.
"""

from __future__ import annotations

import math
from pathlib import Path

import numpy as np
import scipy.signal as sig

from rubato.audio.importer import load_audio_file
from rubato.audio.live_dsp import MIDI_MIN, NUM_PIANO_KEYS
from rubato.audio.tuning import CONCERT_A4_HZ, condition_audio_for_transcription
from rubato.ml.base import (
    PedalControlEvent,
    PerformanceNote,
    PerformanceTranscription,
    ProgressCallback,
    ProviderInfo,
    RawBeatDetection,
    TranscriptionOptions,
    TranscriptionProgress,
    compute_audio_file_hash,
    compute_low_confidence_regions,
    make_run_id,
    utc_now_iso,
)

# Harmonic intervals in semitones: 2nd (+12), 3rd (+19), 4th (+24), 5th (+28), 6th (+31)
_HARMONIC_SEMITONES: tuple[tuple[int, float], ...] = (
    (12, 0.55),
    (19, 0.35),
    (24, 0.25),
    (28, 0.16),
    (31, 0.10),
)


def _midi_to_hz(midi: int) -> float:
    return CONCERT_A4_HZ * (2.0 ** ((midi - 69) / 12.0))


def _build_piano_bank(sample_rate: int, n_fft: int) -> np.ndarray:
    """Build an 88-key narrow-band Gaussian log-frequency energy matrix."""
    freqs = np.fft.rfftfreq(n_fft, d=1.0 / sample_rate)
    n_bins = freqs.shape[0]
    fb = np.zeros((NUM_PIANO_KEYS, n_bins), dtype=np.float32)

    valid = freqs > 15.0
    midi_bins = np.full(n_bins, -999.0, dtype=np.float64)
    midi_bins[valid] = 69.0 + 12.0 * np.log2(freqs[valid] / CONCERT_A4_HZ)
    bin_hz = sample_rate / float(n_fft)

    for idx in range(NUM_PIANO_KEYS):
        m = MIDI_MIN + idx
        f0 = _midi_to_hz(m)
        semi_per_bin = 12.0 * math.log2((f0 + bin_hz) / f0)
        sigma = max(0.22, 0.52 * semi_per_bin)
        dist = np.abs(midi_bins - float(m))
        mask = dist <= (2.8 * sigma)
        if np.any(mask):
            w = np.exp(-0.5 * (dist[mask] / sigma) ** 2)
            norm = float(np.sqrt(np.sum(w * w)))
            if norm > 1e-12:
                w = w / norm
            fb[idx, mask] = w.astype(np.float32)
    return fb


def _compute_88key_salience(
    samples: np.ndarray,
    sample_rate: int,
    hop_sec: float = 0.020,
) -> tuple[np.ndarray, np.ndarray, float]:
    """Compute 50 Hz (20 ms hop) 88-key fundamental salience matrix (T, 88).

    Uses iterative harmonic-template stripping from lowest to highest active
    pitch per frame so polyphonic chords remain cleanly separated while
    piano 2nd/3rd/4th/5th overtones do not spawn false ghost notes.
    """
    hop = max(1, int(round(hop_sec * sample_rate)))
    win_len = 4096 if sample_rate >= 32000 else 2048
    n_fft = max(8192, win_len * 2)

    padded = (
        np.pad(samples, (0, win_len - samples.size)) if samples.size < win_len else samples
    )

    n_frames = 1 + (padded.size - win_len) // hop
    window = np.hanning(win_len).astype(np.float32)
    fb = _build_piano_bank(sample_rate, n_fft)

    # Frame matrix via stride views (zero copy)
    starts = np.arange(n_frames) * hop
    raw_mag = np.empty((n_frames, NUM_PIANO_KEYS), dtype=np.float32)
    frame_rms = np.empty(n_frames, dtype=np.float32)

    scale = 2.0 / float(win_len)
    for t_idx, s in enumerate(starts):
        seg = padded[s : s + win_len]
        frame_rms[t_idx] = float(np.sqrt(np.mean(seg.astype(np.float64) ** 2)))
        spec = np.abs(np.fft.rfft(seg * window, n=n_fft)).astype(np.float32) * scale
        raw_mag[t_idx] = fb @ spec

    # Harmonic-template subtraction per frame (bottom-up fundamental extraction)
    salience = raw_mag.copy()
    global_max = float(np.max(salience)) if salience.size else 0.0
    if global_max > 1e-8:
        noise_gate = global_max * 0.035
        for t_idx in range(n_frames):
            row = salience[t_idx]
            if float(np.max(row)) < noise_gate:
                row.fill(0.0)
                continue
            for k in range(NUM_PIANO_KEYS):
                amp = float(row[k])
                if amp < noise_gate:
                    continue
                # Suppress expected piano overtone energy above active fundamental
                for semi, ratio in _HARMONIC_SEMITONES:
                    hk = k + semi
                    if hk < NUM_PIANO_KEYS:
                        row[hk] = max(0.0, row[hk] - amp * ratio)

        # Normalize to [0, 1] relative to piece peak
        salience = np.clip(salience / max(global_max, 1e-8), 0.0, 1.0)
    else:
        salience.fill(0.0)

    hop_ms = (hop / float(sample_rate)) * 1000.0
    return salience, frame_rms, hop_ms


def _estimate_pedal_curve(
    salience: np.ndarray,
    frame_rms: np.ndarray,
    hop_ms: float,
    time_scale: float,
) -> list[PedalControlEvent]:
    """Emit a ~50 Hz CC64 sustain pedal curve estimating sustained sympathetic wash."""
    n_frames = salience.shape[0]
    if n_frames == 0:
        return []

    # Active note count + broadband energy persistence proxy
    active_count = np.sum(salience > 0.12, axis=1).astype(np.float32)
    peak_rms = float(np.max(frame_rms)) if frame_rms.size else 0.0
    norm_rms = frame_rms / max(peak_rms, 1e-8)

    # Smooth over 100 ms window
    k = max(1, int(round(100.0 / max(hop_ms, 1.0))))
    if k > 1 and n_frames >= k:
        kernel = np.ones(k, dtype=np.float32) / float(k)
        smooth_count = np.convolve(active_count, kernel, mode="same")
        smooth_rms = np.convolve(norm_rms, kernel, mode="same")
    else:
        smooth_count = active_count
        smooth_rms = norm_rms

    # Conservative heuristic: pedal probability rises when >= 4 pitches ring together
    # with sustained energy while onset flux is low.
    flux = np.zeros(n_frames, dtype=np.float32)
    if n_frames > 1:
        flux[1:] = np.sum(np.maximum(0.0, salience[1:] - salience[:-1]), axis=1)

    events: list[PedalControlEvent] = []
    for t_idx in range(n_frames):
        wash = max(0.0, float(smooth_count[t_idx]) - 3.5) / 6.0
        sustain_prob = float(
            np.clip(
                wash
                * min(1.0, float(smooth_rms[t_idx]) * 2.5)
                * (1.0 - min(0.6, float(flux[t_idx]))),
                0.0,
                1.0,
            )
        )
        cc_val = int(round(sustain_prob * 127.0))
        t_orig_ms = round(t_idx * hop_ms * time_scale, 2)
        events.append(
            PedalControlEvent(
                event_id=f"ped_{t_idx:05d}",
                pedal_type="sustain",
                time_ms=t_orig_ms,
                value=max(0, min(127, cc_val)),
                confidence=round(0.45 + 0.45 * abs(sustain_prob - 0.5) * 2.0, 3),
            )
        )
    return events


def _estimate_raw_beats(
    salience: np.ndarray,
    hop_ms: float,
    time_scale: float,
) -> list[RawBeatDetection]:
    """Extract lightweight spectral-flux beat candidates (Stage 1 rawBeats)."""
    n_frames = salience.shape[0]
    if n_frames < 10:
        return []

    flux = np.zeros(n_frames, dtype=np.float32)
    flux[1:] = np.sum(np.maximum(0.0, salience[1:] - salience[:-1]), axis=1)
    max_flux = float(np.max(flux))
    if max_flux <= 1e-6:
        return []

    norm_flux = flux / max_flux
    min_beat_frames = max(1, int(round(250.0 / max(hop_ms, 1.0))))  # max 240 BPM
    peaks, props = sig.find_peaks(norm_flux, height=0.22, distance=min_beat_frames)
    if peaks.size == 0:
        return []

    # Estimate global median IOI for BPM
    if peaks.size >= 2:
        iois_ms = np.diff(peaks) * hop_ms * time_scale
        valid_iois = iois_ms[(iois_ms >= 250.0) & (iois_ms <= 1500.0)]
        med_ioi = float(np.median(valid_iois)) if valid_iois.size else 500.0
    else:
        med_ioi = 500.0
    est_bpm = float(np.clip(60000.0 / max(med_ioi, 1.0), 40.0, 220.0))

    beats: list[RawBeatDetection] = []
    for idx, p in enumerate(peaks):
        prob = float(np.clip(props["peak_heights"][idx], 0.0, 1.0))
        t_orig_ms = round(float(p) * hop_ms * time_scale, 2)
        beats.append(
            RawBeatDetection(
                time_ms=t_orig_ms,
                beat_probability=round(prob, 3),
                downbeat_probability=round(prob if idx % 4 == 0 else prob * 0.25, 3),
                estimated_local_bpm=round(est_bpm, 2),
            )
        )
    return beats


class SpectralBaselineProvider:
    """Zero-download deterministic polyphonic piano AMT baseline provider."""

    id: str = "local_spectral_baseline"
    display_name: str = "Spectral Onset Baseline (Offline Zero-Download)"
    version: str = "1.0.0"
    capabilities: set[str] = {"onset", "offset", "velocity", "pedal_heuristic", "offline"}

    def get_info(self) -> ProviderInfo:
        return ProviderInfo(
            id=self.id,
            display_name=self.display_name,
            version=self.version,
            license_id="MIT (Rubato Built-In DSP)",
            commercial_clean=True,
            capabilities=sorted(self.capabilities),
            available=True,
            weights_cached=True,
            status_reason=None,
            execution_providers=["NumPy/SciPy CPU"],
            is_remote=False,
        )

    def is_available(self) -> bool:
        return True

    def transcribe(
        self,
        audio_path: Path,
        options: TranscriptionOptions | None = None,
        progress_cb: ProgressCallback | None = None,
    ) -> PerformanceTranscription:
        opts = options or TranscriptionOptions()
        audio_path = Path(audio_path)

        if progress_cb:
            progress_cb(TranscriptionProgress("conditioning", 0.1, "Loading & conditioning audio"))

        samples, sr = load_audio_file(audio_path)
        conditioned = condition_audio_for_transcription(
            samples,
            sample_rate_hz=sr,
            target_sample_rate_hz=22050,
            tuning_override_a4_hz=opts.a4_hz_override,
            pitch_norm_threshold_cents=opts.pitch_norm_threshold_cents,
        )

        if progress_cb:
            progress_cb(
                TranscriptionProgress("salience", 0.45, "Computing 88-key harmonic salience")
            )

        salience, frame_rms, hop_ms = _compute_88key_salience(
            conditioned.samples, conditioned.sample_rate_hz, hop_sec=0.020
        )

        if progress_cb:
            progress_cb(TranscriptionProgress("decoding", 0.75, "Decoding polyphonic note events"))

        # Adaptive onset/frame thresholds scaled cleanly for normalized salience [0..1]
        onset_thresh = max(0.10, min(0.55, opts.onset_threshold * 0.32))
        frame_thresh = max(0.05, min(onset_thresh * 0.65, opts.frame_threshold * 0.25))
        min_dur_frames = max(2, int(round(opts.min_note_duration_ms / max(hop_ms, 1.0))))
        reartic_ratio = 1.65  # re-attack detection on repeated piano keys

        n_frames = salience.shape[0]
        notes: list[PerformanceNote] = []
        note_counter = 0

        for k in range(NUM_PIANO_KEYS):
            env = salience[:, k]
            if float(np.max(env)) < onset_thresh:
                continue

            midi = MIDI_MIN + k
            t = 0
            while t < n_frames:
                if env[t] < onset_thresh:
                    t += 1
                    continue

                # Step back slightly to attack rise start
                start = t
                while start > 0 and env[start - 1] >= frame_thresh and env[start - 1] < env[start]:
                    start -= 1

                # Track note sustain until decay below frame_thresh or clear re-articulation
                peak_amp = float(env[t])
                end = t + 1
                running_min = peak_amp
                while end < n_frames and env[end] >= frame_thresh:
                    val = float(env[end])
                    if val > peak_amp:
                        peak_amp = val
                    if val < running_min:
                        running_min = val
                    # Re-articulation: sharp jump after significant decay
                    if (
                        (end - start) >= min_dur_frames + 2
                        and val >= onset_thresh
                        and running_min < peak_amp * 0.45
                        and val > running_min * reartic_ratio
                        and (env[end] - env[end - 1]) > onset_thresh * 0.35
                    ):
                        break
                    end += 1

                if (end - start) >= min_dur_frames:
                    note_counter += 1
                    onset_cond_ms = start * hop_ms
                    offset_cond_ms = end * hop_ms
                    onset_ms = round(conditioned.recover_timestamp_ms(onset_cond_ms), 2)
                    offset_ms = round(conditioned.recover_timestamp_ms(offset_cond_ms), 2)
                    if offset_ms <= onset_ms:
                        offset_ms = round(onset_ms + opts.min_note_duration_ms, 2)

                    mean_amp = float(np.mean(env[start:end]))
                    # Velocity mapped perceptually in [24..120]
                    vel = int(round(24.0 + 96.0 * (peak_amp**0.55)))
                    vel = max(1, min(127, vel))

                    onset_conf = float(np.clip(0.45 + 0.52 * min(1.0, peak_amp / 0.6), 0.0, 1.0))
                    frame_conf = float(np.clip(0.40 + 0.55 * min(1.0, mean_amp / 0.35), 0.0, 1.0))

                    notes.append(
                        PerformanceNote(
                            perf_note_id=f"pn_{note_counter:06d}",
                            onset_ms=onset_ms,
                            offset_ms=offset_ms,
                            effective_offset_ms=offset_ms,
                            pitch_midi=midi,
                            velocity=vel,
                            onset_confidence=round(onset_conf, 3),
                            frame_confidence=round(frame_conf, 3),
                            pitch_deviation_cents=round(
                                conditioned.tuning.cents_offset_from_440, 2
                            ),
                            source="ml_amt",
                        )
                    )
                t = max(end, t + 1)

        notes.sort(key=lambda n: (n.onset_ms, n.pitch_midi))

        pedal_events = _estimate_pedal_curve(
            salience, frame_rms, hop_ms, conditioned.time_scale_factor
        )
        raw_beats = _estimate_raw_beats(salience, hop_ms, conditioned.time_scale_factor)
        low_conf = compute_low_confidence_regions(notes)

        if progress_cb:
            progress_cb(TranscriptionProgress("complete", 1.0, f"Detected {len(notes)} notes"))

        return PerformanceTranscription(
            run_id=opts.run_id or make_run_id(self.id),
            provider_id=self.id,
            provider_version=self.version,
            created_at_iso=utc_now_iso(),
            audio_timeline_hash=compute_audio_file_hash(audio_path),
            a4_hz_used=conditioned.tuning.detected_a4_hz,
            notes=notes,
            pedal_events=pedal_events,
            raw_beats=raw_beats,
            low_confidence_regions=low_conf,
        )
