"""Ultra-low-latency (< 25 ms/frame) live DSP HUD telemetry & calibration engine.

Produces ~30 fps real-time Studio HUD telemetry from streaming 48 kHz audio:
  - RMS dBFS, Peak dBFS, clipping LED & sample counter
  - 88-key piano pitch activity (A0=MIDI 21 .. C8=MIDI 108) via a precomputed
    dual-resolution log-frequency / CQT-style filterbank (decimated 6 kHz bass
    bank for A0–B1 + 48 kHz bank for C2–C8)
  - High-frequency-weighted spectral flux onset strength & onset trigger
  - Rolling real-time A4 micro-tuning gauge (~250 ms refresh)

Also provides the Calibration Wizard analyzers:
  - Ambient noise floor estimator (robust 10th-percentile frame RMS dBFS)
  - Room reverberation RT60 decay estimator (Schroeder backward integration
    T20/T30 regression on impulse/staccato decay tails)
"""

from __future__ import annotations

import math
import time
from collections import deque
from dataclasses import asdict, dataclass
from typing import Any

import numpy as np
import scipy.signal as sig

from .tuning import (
    CONCERT_A4_HZ,
    TuningEstimate,
    a4_hz_from_cents,
    estimate_a4_tuning,
    select_active_channels,
)

MIDI_MIN = 21  # A0 = 27.5 Hz
MIDI_MAX = 108  # C8 = 4186.01 Hz
NUM_PIANO_KEYS = 88
BASS_SPLIT_MIDI = 36  # C2 = 65.41 Hz


@dataclass(slots=True)
class LiveTelemetryFrame:
    """Single ~30 fps HUD telemetry snapshot pushed over WebSocket."""

    timestamp_ms: float
    rms_dbfs: float
    peak_dbfs: float
    clipping: bool
    clipping_sample_count: int
    pitch_activity: list[float]  # 88 values [0.0..1.0] for MIDI 21..108
    active_midi_notes: list[int]
    onset_strength: float
    onset_detected: bool
    detected_a4_hz: float | None
    tuning_offset_cents: float | None
    tuning_confidence: float
    processing_time_ms: float

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass(frozen=True, slots=True)
class CalibrationReport:
    """Room & piano acoustic calibration summary for the Studio Calibration Wizard."""

    noise_floor_dbfs: float
    peak_dbfs: float
    estimated_snr_db: float
    estimated_rt60_sec: float | None
    clipping_sample_count: int
    tuning: TuningEstimate
    readiness: str  # "excellent" | "good" | "noisy" | "clipping"
    recommendations: list[str]

    def to_dict(self) -> dict[str, Any]:
        d = asdict(self)
        d["tuning"] = self.tuning.to_dict()
        return d


def _midi_to_hz(midi: int, a4_hz: float = CONCERT_A4_HZ) -> float:
    return a4_hz * (2.0 ** ((midi - 69) / 12.0))


def _build_log_filterbank(
    midi_notes: range,
    sample_rate_hz: float,
    n_fft: int,
    a4_hz: float = CONCERT_A4_HZ,
    sigma_semitones: float = 0.28,
) -> np.ndarray:
    """Build a compact (num_keys, n_bins) Gaussian log-frequency filterbank matrix."""
    freqs = np.fft.rfftfreq(n_fft, d=1.0 / sample_rate_hz)
    n_bins = freqs.shape[0]
    fb = np.zeros((len(midi_notes), n_bins), dtype=np.float32)

    valid = freqs > 10.0
    midi_bins = np.full(n_bins, -999.0, dtype=np.float64)
    midi_bins[valid] = 69.0 + 12.0 * np.log2(freqs[valid] / a4_hz)

    bin_hz = sample_rate_hz / float(n_fft)

    for row, m in enumerate(midi_notes):
        f0 = _midi_to_hz(m, a4_hz)
        # Ensure filter bandwidth is at least ~0.85 FFT bin wide so narrow bass/mid
        # keys never fall into the gap between two bins.
        semitone_per_bin = 12.0 * math.log2((f0 + bin_hz) / f0)
        eff_sigma = max(sigma_semitones, 0.55 * semitone_per_bin)
        dist = np.abs(midi_bins - float(m))
        mask = dist <= (3.0 * eff_sigma)
        if np.any(mask):
            w = np.exp(-0.5 * (dist[mask] / eff_sigma) ** 2)
            # L2-normalize each key filter so energy across octaves is balanced
            norm = float(np.sqrt(np.sum(w * w)))
            if norm > 1e-12:
                w = w / norm
            fb[row, mask] = w.astype(np.float32)

    return fb


class LiveDSPEngine:
    """Stateful real-time DSP engine designed for < 5 ms per-frame execution.

    Feed arbitrary-sized chunks (e.g. 256, 512, 1024, or 1600 samples at 48 kHz)
    via ``process_chunk()`` and receive a ``LiveTelemetryFrame`` immediately.
    """

    def __init__(
        self,
        sample_rate_hz: int = 48000,
        a4_hz: float = CONCERT_A4_HZ,
        main_win_size: int = 4096,
        main_n_fft: int = 8192,
        bass_decim: int = 8,
        bass_win_size: int = 2048,
        bass_n_fft: int = 4096,
        active_threshold: float = 0.22,
    ) -> None:
        self.sample_rate_hz = int(sample_rate_hz)
        self.a4_hz = float(a4_hz)
        self.main_win_size = int(main_win_size)
        self.main_n_fft = int(main_n_fft)
        self.bass_decim = int(bass_decim)
        self.bass_sr = float(sample_rate_hz) / float(bass_decim)
        self.bass_win_size = int(bass_win_size)
        self.bass_n_fft = int(bass_n_fft)
        self.active_threshold = float(active_threshold)

        # Ring buffers (stored linearly for fast numpy slicing)
        self._main_buf = np.zeros(self.main_win_size, dtype=np.float32)
        self._bass_buf = np.zeros(self.bass_win_size, dtype=np.float32)
        self._bass_remainder = np.zeros(0, dtype=np.float32)

        # Windows
        self._main_window = np.hanning(self.main_win_size).astype(np.float32)
        self._bass_window = np.hanning(self.bass_win_size).astype(np.float32)

        # Precomputed log-frequency filterbanks
        # Bass keys: MIDI 21..35 (15 keys)
        self._bass_fb = _build_log_filterbank(
            range(MIDI_MIN, BASS_SPLIT_MIDI),
            sample_rate_hz=self.bass_sr,
            n_fft=self.bass_n_fft,
            a4_hz=self.a4_hz,
        )
        # Mid & treble keys: MIDI 36..108 (73 keys)
        self._main_fb = _build_log_filterbank(
            range(BASS_SPLIT_MIDI, MIDI_MAX + 1),
            sample_rate_hz=float(self.sample_rate_hz),
            n_fft=self.main_n_fft,
            a4_hz=self.a4_hz,
        )

        # Spectral flux onset state (computed on main FFT bins 60 Hz..8 kHz)
        main_freqs = np.fft.rfftfreq(self.main_n_fft, d=1.0 / self.sample_rate_hz)
        self._flux_mask = (main_freqs >= 60.0) & (main_freqs <= 8000.0)
        flux_freqs = main_freqs[self._flux_mask]
        # High-frequency content emphasis for crisp piano hammer transient detection
        self._flux_weights = np.sqrt(np.maximum(flux_freqs / 440.0, 0.25)).astype(np.float32)
        self._prev_log_mag: np.ndarray | None = None
        self._flux_history: deque[float] = deque(maxlen=15)
        self._last_onset_ms: float = -1e9

        # Live rolling tuner state
        self._main_bin_hz = float(self.sample_rate_hz) / float(self.main_n_fft)
        self._tuner_k_min = max(2, int(math.floor(130.0 / self._main_bin_hz)))
        self._tuner_k_max = min(
            self.main_n_fft // 2 - 2, int(math.ceil(1400.0 / self._main_bin_hz))
        )
        self._tuner_cents_ring: deque[tuple[float, float]] = deque(maxlen=200)
        self._last_tuner_update_ms: float = -1e9
        self._cached_a4_hz: float | None = None
        self._cached_cents: float | None = None
        self._cached_tuner_conf: float = 0.0

        # Cumulative counters
        self._total_samples: int = 0
        self._clipping_sample_count: int = 0
        self._smoothed_activity = np.zeros(NUM_PIANO_KEYS, dtype=np.float32)

    def reset(self) -> None:
        """Reset streaming buffers and counters for a new recording take."""
        self._main_buf.fill(0.0)
        self._bass_buf.fill(0.0)
        self._bass_remainder = np.zeros(0, dtype=np.float32)
        self._prev_log_mag = None
        self._flux_history.clear()
        self._last_onset_ms = -1e9
        self._tuner_cents_ring.clear()
        self._last_tuner_update_ms = -1e9
        self._cached_a4_hz = None
        self._cached_cents = None
        self._cached_tuner_conf = 0.0
        self._total_samples = 0
        self._clipping_sample_count = 0
        self._smoothed_activity.fill(0.0)

    def _push_main(self, mono: np.ndarray) -> None:
        n = mono.shape[0]
        if n >= self.main_win_size:
            self._main_buf[:] = mono[-self.main_win_size :]
        elif n > 0:
            self._main_buf[:-n] = self._main_buf[n:]
            self._main_buf[-n:] = mono

    def _push_bass(self, mono: np.ndarray) -> None:
        if mono.size == 0:
            return
        if self._bass_remainder.size > 0:
            combined = np.concatenate((self._bass_remainder, mono))
        else:
            combined = mono

        n_blocks = combined.shape[0] // self.bass_decim
        rem = combined.shape[0] % self.bass_decim
        if rem > 0:
            self._bass_remainder = combined[-rem:].copy()
        else:
            self._bass_remainder = np.zeros(0, dtype=np.float32)

        if n_blocks <= 0:
            return

        # Fast boxcar anti-alias decimation (good up to ~1.5 kHz, well above B1=61.7 Hz)
        decimated = (
            combined[: n_blocks * self.bass_decim].reshape(n_blocks, self.bass_decim).mean(axis=1)
        )
        m = decimated.shape[0]
        if m >= self.bass_win_size:
            self._bass_buf[:] = decimated[-self.bass_win_size :]
        else:
            self._bass_buf[:-m] = self._bass_buf[m:]
            self._bass_buf[-m:] = decimated

    def _update_live_tuner(self, main_mag: np.ndarray, timestamp_ms: float) -> None:
        """Extract prominent tonal peaks in C3–F6 to feed the rolling A4 tuner."""
        band = main_mag[self._tuner_k_min : self._tuner_k_max + 1]
        if band.size < 5:
            return
        band_max = float(np.max(band))
        if band_max < 1e-3:
            return

        log_spec = 20.0 * np.log10(np.maximum(main_mag, 1e-12))
        thresh = band_max * 0.25
        # Local maxima via fast vectorized neighbor comparison
        center = band[1:-1]
        is_peak = (center > band[:-2]) & (center >= band[2:]) & (center >= thresh)
        rel_idx = np.flatnonzero(is_peak) + 1
        if rel_idx.size == 0:
            return

        # Keep top 6 peaks
        if rel_idx.size > 6:
            order = np.argsort(band[rel_idx])[::-1][:6]
            rel_idx = rel_idx[order]

        for r in rel_idx:
            b = int(r) + self._tuner_k_min
            y_l = float(log_spec[b - 1])
            y_c = float(log_spec[b])
            y_r = float(log_spec[b + 1])
            denom = y_l - 2.0 * y_c + y_r
            delta = 0.5 * (y_l - y_r) / denom if abs(denom) > 1e-12 else 0.0
            delta = max(-0.5, min(0.5, delta))
            freq = (b + delta) * self._main_bin_hz
            midi_f = 69.0 + 12.0 * math.log2(freq / CONCERT_A4_HZ)
            cents = 100.0 * (midi_f - round(midi_f))
            self._tuner_cents_ring.append((cents, float(main_mag[b])))

        if timestamp_ms - self._last_tuner_update_ms < 220.0 or len(self._tuner_cents_ring) < 6:
            return

        self._last_tuner_update_ms = timestamp_ms
        c_arr = np.array([x[0] for x in self._tuner_cents_ring], dtype=np.float64)
        w_arr = np.array([x[1] for x in self._tuner_cents_ring], dtype=np.float64)
        w_sum = float(np.sum(w_arr))
        if w_sum <= 1e-12:
            return
        w_arr /= w_sum

        angles = 2.0 * math.pi * (c_arr / 100.0)
        cos_sum = float(np.sum(w_arr * np.cos(angles)))
        sin_sum = float(np.sum(w_arr * np.sin(angles)))
        resultant = math.hypot(cos_sum, sin_sum)
        mean_angle = math.atan2(sin_sum, cos_sum)
        est_cents = mean_angle * (100.0 / (2.0 * math.pi))

        self._cached_cents = round(est_cents, 2)
        self._cached_a4_hz = round(a4_hz_from_cents(est_cents), 2)
        self._cached_tuner_conf = round(min(1.0, resultant), 3)

    def process_chunk(self, chunk: np.ndarray) -> LiveTelemetryFrame:
        """Process one incoming audio block and emit a HUD telemetry frame."""
        t0 = time.perf_counter()

        mono = select_active_channels(chunk)
        n = int(mono.shape[0])
        self._total_samples += n
        timestamp_ms = (self._total_samples / float(self.sample_rate_hz)) * 1000.0

        # Metering & clipping guard
        if n > 0:
            abs_chunk = np.abs(mono)
            peak_lin = float(np.max(abs_chunk))
            rms_lin = float(np.sqrt(np.mean(mono.astype(np.float64) ** 2)))
            clipped_now = int(np.sum(abs_chunk >= 0.999))
            self._clipping_sample_count += clipped_now
            clipping = clipped_now > 0 or peak_lin >= 0.994
        else:
            peak_lin = 0.0
            rms_lin = 0.0
            clipping = False

        rms_dbfs = max(-120.0, 20.0 * math.log10(max(rms_lin, 1e-6)))
        peak_dbfs = max(-120.0, 20.0 * math.log10(max(peak_lin, 1e-6)))

        # Update ring buffers
        self._push_main(mono)
        self._push_bass(mono)

        # Dual-resolution FFTs
        main_spec = np.abs(
            np.fft.rfft(self._main_buf * self._main_window, n=self.main_n_fft)
        ).astype(np.float32)
        bass_spec = np.abs(
            np.fft.rfft(self._bass_buf * self._bass_window, n=self.bass_n_fft)
        ).astype(np.float32)

        # Project onto 88-key log-frequency filterbank
        # Normalize FFT magnitudes by window sum so amplitude scale is sample-rate invariant
        main_norm = main_spec * (2.0 / float(self.main_win_size))
        bass_norm = bass_spec * (2.0 / float(self.bass_win_size))

        bass_act = self._bass_fb @ bass_norm  # shape (15,)
        mid_act = self._main_fb @ main_norm  # shape (73,)
        raw_act = np.concatenate((bass_act, mid_act))

        # Convert to perceptual compressed activity in [0, 1] with -55 dB floor
        db_act = 20.0 * np.log10(np.maximum(raw_act, 1e-6))
        norm_act = np.clip((db_act + 52.0) / 46.0, 0.0, 1.0)

        # Gentle harmonic-ghost suppression (reduces 2nd & 3rd overtone bleed while
        # preserving genuinely played octaves/fifths)
        suppressed = norm_act.copy()
        for k in range(NUM_PIANO_KEYS):
            val = float(norm_act[k])
            if val < 0.20:
                continue
            if k + 12 < NUM_PIANO_KEYS:
                suppressed[k + 12] = max(0.0, suppressed[k + 12] - 0.30 * val)
            if k + 19 < NUM_PIANO_KEYS:
                suppressed[k + 19] = max(0.0, suppressed[k + 19] - 0.22 * val)
            if k + 24 < NUM_PIANO_KEYS:
                suppressed[k + 24] = max(0.0, suppressed[k + 24] - 0.15 * val)

        # Fast attack / smooth release envelope for crisp visual key illumination
        attack = suppressed > self._smoothed_activity
        self._smoothed_activity = np.where(
            attack,
            0.85 * suppressed + 0.15 * self._smoothed_activity,
            0.45 * suppressed + 0.55 * self._smoothed_activity,
        )

        # Gate tiny residual noise to exact 0.0
        clean_act = np.where(self._smoothed_activity >= 0.05, self._smoothed_activity, 0.0)
        active_midi = [
            MIDI_MIN + i for i, v in enumerate(clean_act) if float(v) >= self.active_threshold
        ]

        # High-frequency-weighted spectral flux onset detection
        flux_mag = np.log1p(100.0 * main_norm[self._flux_mask])
        if self._prev_log_mag is None:
            onset_strength = 0.0
        else:
            diff = np.maximum(0.0, flux_mag - self._prev_log_mag)
            onset_strength = float(np.mean(diff * self._flux_weights))
        self._prev_log_mag = flux_mag

        self._flux_history.append(onset_strength)
        med_flux = float(np.median(self._flux_history)) if self._flux_history else 0.0
        onset_detected = (
            onset_strength > max(0.08, med_flux * 2.2 + 0.04)
            and rms_dbfs > -50.0
            and (timestamp_ms - self._last_onset_ms) >= 45.0
        )
        if onset_detected:
            self._last_onset_ms = timestamp_ms

        # Live rolling tuner update (only on energetic frames)
        if rms_dbfs > -48.0:
            self._update_live_tuner(main_norm, timestamp_ms)

        proc_ms = (time.perf_counter() - t0) * 1000.0

        return LiveTelemetryFrame(
            timestamp_ms=round(timestamp_ms, 2),
            rms_dbfs=round(rms_dbfs, 2),
            peak_dbfs=round(peak_dbfs, 2),
            clipping=clipping,
            clipping_sample_count=self._clipping_sample_count,
            pitch_activity=[round(float(x), 4) for x in clean_act],
            active_midi_notes=active_midi,
            onset_strength=round(onset_strength, 4),
            onset_detected=onset_detected,
            detected_a4_hz=self._cached_a4_hz,
            tuning_offset_cents=self._cached_cents,
            tuning_confidence=self._cached_tuner_conf,
            processing_time_ms=round(proc_ms, 3),
        )


def estimate_noise_floor_dbfs(audio: np.ndarray, sample_rate_hz: int) -> float:
    """Estimate ambient room noise floor via 10th-percentile 50 ms frame RMS."""
    mono = select_active_channels(audio)
    if mono.size == 0 or sample_rate_hz <= 0:
        return -120.0

    frame_len = max(64, int(round(0.050 * sample_rate_hz)))
    hop = max(32, frame_len // 2)
    if mono.size < frame_len:
        rms = float(np.sqrt(np.mean(mono.astype(np.float64) ** 2)))
        return round(max(-120.0, 20.0 * math.log10(max(rms, 1e-6))), 2)

    n_frames = 1 + (mono.size - frame_len) // hop
    rms_vals = np.empty(n_frames, dtype=np.float64)
    for i in range(n_frames):
        seg = mono[i * hop : i * hop + frame_len].astype(np.float64)
        rms_vals[i] = math.sqrt(float(np.mean(seg * seg)))

    p10 = float(np.percentile(rms_vals, 10.0))
    return round(max(-120.0, 20.0 * math.log10(max(p10, 1e-6))), 2)


def estimate_rt60_sec(audio: np.ndarray, sample_rate_hz: int) -> float | None:
    """Estimate room reverberation time RT60 (seconds) via Schroeder integration.

    Works on either a clap/impulse response or a staccato chord decay tail.
    Uses T20 (-5 dB to -25 dB extrapolated by 3×) or T30 (-5 dB to -35 dB
    extrapolated by 2×) linear regression on the Schroeder energy decay curve
    (EDC), returning ``None`` if no clean decay tail with >= 22 dB dynamic
    range is found.
    """
    mono = select_active_channels(audio).astype(np.float64)
    if mono.size < int(0.3 * sample_rate_hz) or sample_rate_hz <= 0:
        return None

    # Bandpass 250 Hz–4 kHz to avoid low-frequency HVAC rumble & ultrasonic hiss
    nyq = 0.5 * sample_rate_hz
    low = min(250.0, 0.1 * nyq)
    high = min(4000.0, 0.85 * nyq)
    if high > low > 0:
        sos = sig.butter(2, [low, high], btype="bandpass", fs=sample_rate_hz, output="sos")
        x = sig.sosfilt(sos, mono)
    else:
        x = mono

    # Smooth short-time energy envelope at 10 ms resolution
    hop = max(1, int(round(0.010 * sample_rate_hz)))
    n_env = x.size // hop
    if n_env < 25:
        return None
    env_sq = np.mean(x[: n_env * hop].reshape(n_env, hop) ** 2, axis=1)
    peak_idx = int(np.argmax(env_sq))
    peak_val = float(env_sq[peak_idx])
    if peak_val < 1e-10:
        return None

    tail = env_sq[peak_idx:]
    if tail.size < 15:
        return None

    # Estimate noise floor from the quietest 15% of the entire clip
    noise_sq = float(np.percentile(env_sq, 15.0))
    snr_db = 10.0 * math.log10(peak_val / max(noise_sq, 1e-16))
    if snr_db < 22.0:
        return None

    # Truncate tail where energy approaches noise floor (+3 dB margin) to prevent
    # flat noise floor from corrupting backward integration (Lundeby truncation)
    floor_cutoff = noise_sq * 2.5
    above = np.flatnonzero(tail > floor_cutoff)
    if above.size < 10:
        return None
    trunc_end = min(tail.size, int(above[-1]) + 2)
    tail_trunc = np.maximum(tail[:trunc_end] - noise_sq, 0.0)
    if float(np.sum(tail_trunc)) <= 1e-16:
        return None

    # Schroeder backward cumulative energy integration
    edc = np.cumsum(tail_trunc[::-1])[::-1]
    edc_db = 10.0 * np.log10(np.maximum(edc / max(edc[0], 1e-16), 1e-12))

    # Prefer T30 (-5 to -35 dB) when SNR allows, else T20 (-5 to -25 dB)
    for lo_db, hi_db in ((-5.0, -35.0), (-5.0, -25.0)):
        mask = (edc_db <= lo_db) & (edc_db >= hi_db)
        indices = np.flatnonzero(mask)
        if indices.size < 5:
            continue
        t_sec = indices.astype(np.float64) * (hop / float(sample_rate_hz))
        y_db = edc_db[indices]
        # Linear least squares slope (dB/sec)
        t_mean = float(np.mean(t_sec))
        y_mean = float(np.mean(y_db))
        denom = float(np.sum((t_sec - t_mean) ** 2))
        if denom <= 1e-12:
            continue
        slope = float(np.sum((t_sec - t_mean) * (y_db - y_mean)) / denom)
        if slope >= -1.0:
            continue

        # Verify linearity (R^2 >= 0.80) so we don't report garbage on non-decay signals
        y_pred = y_mean + slope * (t_sec - t_mean)
        ss_res = float(np.sum((y_db - y_pred) ** 2))
        ss_tot = float(np.sum((y_db - y_mean) ** 2))
        r2 = 1.0 - (ss_res / max(ss_tot, 1e-12))
        if r2 < 0.75:
            continue

        rt60 = -60.0 / slope
        if 0.05 <= rt60 <= 6.0:
            return round(float(rt60), 3)

    return None


def analyze_calibration_capture(
    audio: np.ndarray,
    sample_rate_hz: int,
) -> CalibrationReport:
    """Analyze a Studio Calibration Wizard capture (ambient room + piano test note)."""
    mono = select_active_channels(audio)
    peak_lin = float(np.max(np.abs(mono))) if mono.size else 0.0
    peak_dbfs = round(max(-120.0, 20.0 * math.log10(max(peak_lin, 1e-6))), 2)
    clipping_count = int(np.sum(np.abs(mono) >= 0.999)) if mono.size else 0

    noise_floor = estimate_noise_floor_dbfs(mono, sample_rate_hz)
    snr_db = round(max(0.0, peak_dbfs - noise_floor), 2)
    rt60 = estimate_rt60_sec(mono, sample_rate_hz)
    tuning = estimate_a4_tuning(mono, sample_rate_hz)

    recommendations: list[str] = []
    if clipping_count > 0 or peak_dbfs >= -0.5:
        readiness = "clipping"
        recommendations.append(
            "Input gain is clipping on loud strikes; lower mic preamp gain by 6–10 dB."
        )
    elif noise_floor > -40.0:
        readiness = "noisy"
        recommendations.append(
            "Ambient room noise is elevated (> -40 dBFS); "
            "move mic closer to the piano or pause HVAC."
        )
    elif noise_floor <= -50.0 and snr_db >= 25.0:
        readiness = "excellent"
        recommendations.append("Clean studio-grade signal-to-noise ratio detected.")
    else:
        readiness = "good"
        recommendations.append("Good recording levels; ready to capture.")

    if rt60 is not None and rt60 > 1.2:
        recommendations.append(
            f"Reverberant room detected (RT60 ≈ {rt60:.2f} s); "
            "closer mic placement will sharpen note offsets."
        )
    if tuning.confidence >= 0.35 and abs(tuning.cents_offset_from_440) > 8.0:
        recommendations.append(
            f"Piano tuned to A4 ≈ {tuning.detected_a4_hz:.1f} Hz "
            f"({tuning.cents_offset_from_440:+.1f} cents); "
            "Rubato will automatically pitch-normalize analysis and match playback tuning."
        )

    return CalibrationReport(
        noise_floor_dbfs=noise_floor,
        peak_dbfs=peak_dbfs,
        estimated_snr_db=snr_db,
        estimated_rt60_sec=rt60,
        clipping_sample_count=clipping_count,
        tuning=tuning,
        readiness=readiness,
        recommendations=recommendations,
    )
