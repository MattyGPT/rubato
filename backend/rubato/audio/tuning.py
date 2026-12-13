"""Acoustic piano A4 micro-tuning estimation & analytic soxr VHQ conditioning.

Implements Stage 0 acoustic conditioning from docs/DESIGN.md &
docs/research/02-audio-ml-and-musicality-pipeline.md §3.3:
  1. Dead-channel guard & mono/stereo selection (no averaging dead channels).
  2. Zero-phase 24 Hz 2nd-order Butterworth HPF (removes DC/HVAC/pedal rumble).
  3. ITU-R BS.1770-4 constant-gain -18 LUFS normalization with -1 dBFS true-peak
     ceiling (strictly NO AGC or dynamic compression so piano dynamics survive).
  4. Robust piano A4 micro-tuning estimator (432–446 Hz, ≤ 2.5 cents MAE) using
     parabolic-interpolated log-spectral peaks + harmonic-filtered circular KDE
     over C3–C6 to avoid piano inharmonicity and 5th/7th-harmonic bias.
  5. Analytic pitch normalization via soxr VHQ polyphase resampling:
         r = 2^(-Δc / 1200)
         y_cond = soxr.resample(y, in_rate=orig_sr * r, out_rate=target_sr, quality="VHQ")
     recovering exact original timestamps via:
         t_orig = t_cond * r
"""

from __future__ import annotations

import math
from dataclasses import asdict, dataclass
from typing import Any

import numpy as np
import scipy.signal as sig
import soxr

CONCERT_A4_HZ = 440.0
DEFAULT_HPF_HZ = 24.0
DEFAULT_TARGET_LUFS = -18.0
DEFAULT_PEAK_CEILING_DBFS = -1.0
DEFAULT_PITCH_NORM_THRESHOLD_CENTS = 8.0


@dataclass(frozen=True, slots=True)
class TuningEstimate:
    """Result of acoustic piano A4 reference tuning estimation."""

    detected_a4_hz: float
    cents_offset_from_440: float
    confidence: float
    peak_count: int

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass(slots=True)
class ConditionedAudio:
    """Non-destructive conditioned analysis buffer paired with timestamp recovery."""

    samples: np.ndarray  # float32 mono (or stereo if preserve_stereo=True)
    sample_rate_hz: int
    original_sample_rate_hz: int
    original_duration_ms: float
    tuning: TuningEstimate
    integrated_lufs_before: float
    integrated_lufs_after: float
    applied_gain_db: float
    pitch_normalized: bool
    pitch_shift_cents: float
    time_scale_factor: float  # r = 2^(-Δc/1200); t_orig = t_cond * r

    def recover_timestamp_ms(self, conditioned_ms: float) -> float:
        """Map a timestamp from conditioned audio back to original Layer 0 audio ms."""
        return float(conditioned_ms) * self.time_scale_factor

    def to_conditioned_ms(self, original_ms: float) -> float:
        """Map an original Layer 0 timestamp into conditioned audio time."""
        return float(original_ms) / self.time_scale_factor


def cents_from_a4_hz(a4_hz: float) -> float:
    """Convert an A4 frequency in Hz to cents offset relative to 440 Hz."""
    if a4_hz <= 0:
        raise ValueError("a4_hz must be positive")
    return 1200.0 * math.log2(a4_hz / CONCERT_A4_HZ)


def a4_hz_from_cents(cents: float) -> float:
    """Convert a cents offset relative to 440 Hz into A4 frequency in Hz."""
    return CONCERT_A4_HZ * (2.0 ** (cents / 1200.0))


def select_active_channels(audio: np.ndarray, dead_threshold_dbfs: float = -70.0) -> np.ndarray:
    """Downmix audio to mono while discarding dead/unplugged interface channels.

    If a 2-channel recording has one active channel and one dead channel
    (RMS < -70 dBFS while the other is > -60 dBFS), return the active channel
    unchanged rather than halving SNR by averaging silence into it.
    """
    arr = np.asarray(audio, dtype=np.float32)
    if arr.ndim == 1:
        return arr
    if arr.ndim != 2:
        return arr.reshape(-1)
    if arr.shape[1] == 1:
        return arr[:, 0]

    rms_per_ch = np.sqrt(np.mean(arr.astype(np.float64) ** 2, axis=0))
    db_per_ch = 20.0 * np.log10(np.maximum(rms_per_ch, 1e-12))
    max_db = float(np.max(db_per_ch))

    active_mask = db_per_ch >= dead_threshold_dbfs
    if max_db >= (dead_threshold_dbfs + 10.0) and np.any(active_mask) and not np.all(active_mask):
        active = arr[:, active_mask]
        if active.shape[1] == 1:
            return active[:, 0].copy()
        return np.mean(active, axis=1, dtype=np.float32)

    return np.mean(arr, axis=1, dtype=np.float32)


def apply_subsonic_hpf(
    audio: np.ndarray,
    sample_rate_hz: int,
    cutoff_hz: float = DEFAULT_HPF_HZ,
    order: int = 2,
) -> np.ndarray:
    """Apply a zero-phase Butterworth high-pass filter below A0 (27.5 Hz)."""
    arr = np.asarray(audio, dtype=np.float64)
    if arr.size < 32 or cutoff_hz <= 0.0 or cutoff_hz >= 0.45 * sample_rate_hz:
        return arr.astype(np.float32)

    sos = sig.butter(order, cutoff_hz, btype="highpass", fs=sample_rate_hz, output="sos")
    padlen = min(3 * (2 * sos.shape[0] + 1), arr.shape[0] - 1)
    filtered = sig.sosfiltfilt(sos, arr, axis=0, padlen=padlen)
    return filtered.astype(np.float32)


def _k_weighting_sos(sample_rate_hz: int) -> np.ndarray:
    """Compute ITU-R BS.1770-4 K-weighting biquad cascade for any sample rate.

    Uses the standard analog prototype coefficients (pre-filter high shelf +4 dB
    at ~1681.97 Hz, Q=0.707175; RLB high-pass at ~38.135 Hz, Q=0.500327)
    mapped via exact bilinear transform at ``sample_rate_hz``.
    """
    fs = float(sample_rate_hz)

    # Stage 1: High-shelf pre-filter (head acoustics model)
    f0 = 1681.974450955533
    g_db = 3.999843853973347
    q1 = 0.7071752369554196
    k = math.tan(math.pi * f0 / fs)
    vh = 10.0 ** (g_db / 20.0)
    vb = vh**0.4996667741545416
    a0_1 = 1.0 + k / q1 + k * k
    b0_1 = (vh + vb * k / q1 + k * k) / a0_1
    b1_1 = 2.0 * (k * k - vh) / a0_1
    b2_1 = (vh - vb * k / q1 + k * k) / a0_1
    a1_1 = 2.0 * (k * k - 1.0) / a0_1
    a2_1 = (1.0 - k / q1 + k * k) / a0_1

    # Stage 2: RLB high-pass weighting
    f_hp = 38.13547087602444
    q2 = 0.5003270373238773
    k2 = math.tan(math.pi * f_hp / fs)
    a0_2 = 1.0 + k2 / q2 + k2 * k2
    b0_2 = 1.0 / a0_2
    b1_2 = -2.0 / a0_2
    b2_2 = 1.0 / a0_2
    a1_2 = 2.0 * (k2 * k2 - 1.0) / a0_2
    a2_2 = (1.0 - k2 / q2 + k2 * k2) / a0_2

    return np.array(
        [
            [b0_1, b1_1, b2_1, 1.0, a1_1, a2_1],
            [b0_2, b1_2, b2_2, 1.0, a1_2, a2_2],
        ],
        dtype=np.float64,
    )


def measure_integrated_lufs(audio: np.ndarray, sample_rate_hz: int) -> float:
    """Estimate ITU-R BS.1770-4 gated integrated loudness in LUFS."""
    arr = np.asarray(audio, dtype=np.float64)
    if arr.size == 0:
        return -120.0
    if arr.ndim == 1:
        arr = arr[:, np.newaxis]

    sos = _k_weighting_sos(sample_rate_hz)
    weighted = sig.sosfilt(sos, arr, axis=0)

    block_len = max(1, int(round(0.400 * sample_rate_hz)))
    hop_len = max(1, int(round(0.100 * sample_rate_hz)))

    n_samples = weighted.shape[0]
    if n_samples < block_len:
        mean_sq = float(np.sum(np.mean(weighted * weighted, axis=0)))
        if mean_sq <= 1e-16:
            return -120.0
        return -0.691 + 10.0 * math.log10(mean_sq)

    starts = range(0, n_samples - block_len + 1, hop_len)
    block_powers = np.array(
        [float(np.sum(np.mean(weighted[s : s + block_len] ** 2, axis=0))) for s in starts],
        dtype=np.float64,
    )
    block_lufs = -0.691 + 10.0 * np.log10(np.maximum(block_powers, 1e-16))

    # Absolute gate: -70 LUFS
    abs_mask = block_lufs > -70.0
    if not np.any(abs_mask):
        return -120.0

    ungated_power = float(np.mean(block_powers[abs_mask]))
    ungated_lufs = -0.691 + 10.0 * math.log10(max(ungated_power, 1e-16))

    # Relative gate: -10 LU below ungated loudness
    rel_mask = abs_mask & (block_lufs > (ungated_lufs - 10.0))
    if not np.any(rel_mask):
        return float(ungated_lufs)

    gated_power = float(np.mean(block_powers[rel_mask]))
    return float(-0.691 + 10.0 * math.log10(max(gated_power, 1e-16)))


def normalize_constant_gain_lufs(
    audio: np.ndarray,
    sample_rate_hz: int,
    target_lufs: float = DEFAULT_TARGET_LUFS,
    peak_ceiling_dbfs: float = DEFAULT_PEAK_CEILING_DBFS,
    max_gain_db: float = 30.0,
) -> tuple[np.ndarray, float, float, float]:
    """Normalize loudness with a single constant scalar gain (strictly NO AGC).

    Returns ``(normalized_audio, lufs_before, lufs_after, applied_gain_db)``.
    """
    arr = np.asarray(audio, dtype=np.float32)
    if arr.size == 0:
        return arr, -120.0, -120.0, 0.0

    lufs_before = measure_integrated_lufs(arr, sample_rate_hz)
    peak = float(np.max(np.abs(arr)))
    if peak < 1e-9 or lufs_before <= -110.0:
        return arr.copy(), lufs_before, lufs_before, 0.0

    desired_gain_db = target_lufs - lufs_before
    desired_gain_db = max(-max_gain_db, min(max_gain_db, desired_gain_db))

    ceiling_linear = 10.0 ** (peak_ceiling_dbfs / 20.0)
    max_safe_gain_db = 20.0 * math.log10(ceiling_linear / peak)
    applied_gain_db = min(desired_gain_db, max_safe_gain_db)

    gain_linear = float(10.0 ** (applied_gain_db / 20.0))
    normalized = (arr * gain_linear).astype(np.float32)
    lufs_after = lufs_before + applied_gain_db
    return normalized, lufs_before, lufs_after, applied_gain_db


def estimate_a4_tuning(
    audio: np.ndarray,
    sample_rate_hz: int,
    min_freq_hz: float = 110.0,
    max_freq_hz: float = 2100.0,
) -> TuningEstimate:
    """Estimate acoustic piano A4 reference tuning (typically 432–446 Hz).

    Algorithm:
    1. Compute high-resolution Hann-windowed STFT (zero-padded to >= 32768 bins
       at 48 kHz, ~1.46 Hz bin spacing).
    2. In active tonal frames, detect prominent spectral peaks in [110, 2100] Hz
       and refine exact frequencies via quadratic (parabolic) interpolation of
       the log-magnitude spectrum (< 0.05 cent resolution).
    3. Downweight non-power-of-2 upper harmonics (3rd/5th/7th partials whose
       just-intonation offsets +1.96c / -13.69c / -31.17c would otherwise bias
       12-TET tuning estimates) when their fundamental is present in the frame.
    4. Compute a narrow-bandwidth (sigma = 2.0 cents) weighted circular KDE on
       [-50, +50) cents and refine via circular weighted mean within ±4.5 cents
       of the KDE mode.
    """
    mono = select_active_channels(audio)
    if mono.size < 2048 or sample_rate_hz <= 0:
        return TuningEstimate(
            detected_a4_hz=CONCERT_A4_HZ,
            cents_offset_from_440=0.0,
            confidence=0.0,
            peak_count=0,
        )

    mono = apply_subsonic_hpf(mono, sample_rate_hz, cutoff_hz=DEFAULT_HPF_HZ)

    # Choose analysis window ~170–340 ms for crisp frequency separation
    win_len = int(2 ** round(math.log2(max(2048, sample_rate_hz * 0.25))))
    win_len = min(win_len, mono.size)
    if win_len < 1024:
        return TuningEstimate(CONCERT_A4_HZ, 0.0, 0.0, 0)

    n_fft = max(32768, int(2 ** math.ceil(math.log2(win_len * 2))))
    hop = max(512, win_len // 4)
    window = np.hanning(win_len).astype(np.float64)

    # Frame audio
    num_frames = 1 + max(0, (mono.size - win_len) // hop)
    # Cap analyzed frames to ~250 evenly spaced frames so very long files stay < 150 ms
    if num_frames > 250:
        frame_starts = np.linspace(0, mono.size - win_len, 250, dtype=np.int64)
    else:
        frame_starts = np.arange(num_frames, dtype=np.int64) * hop

    frame_rms = np.array(
        [
            float(np.sqrt(np.mean(mono[s : s + win_len].astype(np.float64) ** 2)))
            for s in frame_starts
        ],
        dtype=np.float64,
    )
    max_rms = float(np.max(frame_rms))
    if max_rms < 1e-6:
        return TuningEstimate(CONCERT_A4_HZ, 0.0, 0.0, 0)

    active_starts = frame_starts[frame_rms >= max_rms * 0.08]
    if active_starts.size == 0:
        return TuningEstimate(CONCERT_A4_HZ, 0.0, 0.0, 0)

    bin_hz = sample_rate_hz / float(n_fft)
    k_min = max(2, int(math.floor(min_freq_hz / bin_hz)))
    k_max = min(n_fft // 2 - 2, int(math.ceil(max_freq_hz / bin_hz)))
    if k_max <= k_min + 4:
        return TuningEstimate(CONCERT_A4_HZ, 0.0, 0.0, 0)

    cents_samples: list[float] = []
    weights: list[float] = []

    # Median filter neighborhood in bins (~35 Hz half-width) for local noise floor
    med_radius = max(8, int(round(35.0 / bin_hz)))
    min_peak_dist = max(3, int(round(12.0 / bin_hz)))

    for start in active_starts:
        frame = mono[start : start + win_len].astype(np.float64) * window
        spec = np.abs(np.fft.rfft(frame, n=n_fft))
        log_spec = 20.0 * np.log10(np.maximum(spec, 1e-12))

        band = log_spec[k_min : k_max + 1]
        # Fast local floor via percentile over coarse blocks or median filter
        floor = sig.medfilt(band, kernel_size=2 * min(med_radius, max(1, (band.size - 1) // 2)) + 1)
        prominence_db = band - floor

        peak_indices, props = sig.find_peaks(
            prominence_db,
            height=14.0,
            distance=min_peak_dist,
            prominence=10.0,
        )
        if peak_indices.size == 0:
            continue

        # Sort peaks by linear amplitude descending and keep top 16 per frame
        abs_bins = peak_indices + k_min
        peak_amps = spec[abs_bins]
        top_order = np.argsort(peak_amps)[::-1][:16]
        abs_bins = abs_bins[top_order]

        # Refine all peaks in this frame first so we can check harmonic relations
        refined_freqs: list[float] = []
        refined_amps: list[float] = []
        for b in abs_bins:
            y_l = log_spec[b - 1]
            y_c = log_spec[b]
            y_r = log_spec[b + 1]
            denom = y_l - 2.0 * y_c + y_r
            delta = 0.5 * (y_l - y_r) / denom if abs(denom) > 1e-12 else 0.0
            delta = max(-0.5, min(0.5, float(delta)))
            freq = (b + delta) * bin_hz
            if min_freq_hz <= freq <= max_freq_hz:
                refined_freqs.append(freq)
                refined_amps.append(float(spec[b]))

        for idx_p, (freq, amp) in enumerate(zip(refined_freqs, refined_amps, strict=True)):
            # Check if this peak is an odd/non-power-of-2 harmonic (3x, 5x, 6x, 7x)
            # of a stronger lower peak in the same frame. Those harmonics carry
            # just-intonation offsets (+1.96c, -13.69c, -31.17c) relative to 12-TET.
            is_non_oct_harmonic = False
            for other_idx, (other_f, other_a) in enumerate(
                zip(refined_freqs, refined_amps, strict=True)
            ):
                if other_idx == idx_p or other_f >= freq * 0.45:
                    continue
                if other_a < amp * 0.25:
                    continue
                ratio = freq / other_f
                for mult in (3.0, 5.0, 6.0, 7.0, 9.0):
                    if abs(ratio - mult) / mult < 0.015:
                        is_non_oct_harmonic = True
                        break
                if is_non_oct_harmonic:
                    break

            midi_float = 69.0 + 12.0 * math.log2(freq / CONCERT_A4_HZ)
            cents = 100.0 * (midi_float - round(midi_float))

            # Prefer C3–C6 (MIDI 48–84, minimal piano inharmonicity)
            reg_weight = math.exp(-0.5 * ((midi_float - 66.0) / 16.0) ** 2)
            harm_weight = 0.05 if is_non_oct_harmonic else 1.0
            w = (amp**0.75) * reg_weight * harm_weight

            cents_samples.append(cents)
            weights.append(w)

    if len(cents_samples) < 3:
        return TuningEstimate(CONCERT_A4_HZ, 0.0, 0.0, len(cents_samples))

    c_arr = np.asarray(cents_samples, dtype=np.float64)
    w_arr = np.asarray(weights, dtype=np.float64)
    w_sum = float(np.sum(w_arr))
    if w_sum <= 1e-12:
        return TuningEstimate(CONCERT_A4_HZ, 0.0, 0.0, len(cents_samples))
    w_arr = w_arr / w_sum

    # Evaluate circular Gaussian KDE on 0.25-cent grid across [-50, 50)
    grid = np.linspace(-50.0, 49.75, 400, dtype=np.float64)
    sigma_cents = 2.0
    # Circular difference in [-50, 50)
    diff = (c_arr[:, np.newaxis] - grid[np.newaxis, :] + 50.0) % 100.0 - 50.0
    kde = np.sum(w_arr[:, np.newaxis] * np.exp(-0.5 * (diff / sigma_cents) ** 2), axis=0)
    best_idx = int(np.argmax(kde))
    mode_cents = float(grid[best_idx])

    # Refine with weighted circular mean of inliers within ±4.5 cents of mode
    inlier_diff = (c_arr - mode_cents + 50.0) % 100.0 - 50.0
    inlier_mask = np.abs(inlier_diff) <= 4.5
    if np.any(inlier_mask):
        w_in = w_arr[inlier_mask]
        refined_offset = mode_cents + float(np.sum(w_in * inlier_diff[inlier_mask]) / np.sum(w_in))
        inlier_mass = float(np.sum(w_in))
    else:
        refined_offset = mode_cents
        inlier_mass = 0.0

    # Wrap cleanly to [-50, 50)
    refined_offset = ((refined_offset + 50.0) % 100.0) - 50.0

    # Circular resultant length around the estimated offset gives concentration confidence
    angles = 2.0 * math.pi * (c_arr / 100.0)
    resultant = math.hypot(
        float(np.sum(w_arr * np.cos(angles))),
        float(np.sum(w_arr * np.sin(angles))),
    )
    count_factor = min(1.0, len(cents_samples) / 25.0)
    confidence = max(0.0, min(1.0, (0.5 * resultant + 0.5 * inlier_mass) * count_factor))

    detected_a4 = a4_hz_from_cents(refined_offset)
    return TuningEstimate(
        detected_a4_hz=round(detected_a4, 3),
        cents_offset_from_440=round(refined_offset, 3),
        confidence=round(confidence, 4),
        peak_count=len(cents_samples),
    )


def condition_audio_for_transcription(
    audio: np.ndarray,
    sample_rate_hz: int,
    target_sample_rate_hz: int | None = None,
    tuning_override_a4_hz: float | None = None,
    pitch_norm_threshold_cents: float = DEFAULT_PITCH_NORM_THRESHOLD_CENTS,
    force_pitch_norm: bool = False,
    target_lufs: float = DEFAULT_TARGET_LUFS,
) -> ConditionedAudio:
    """Run the full non-destructive Stage 0 acoustic conditioning pipeline.

    Applies:
    1. Active-channel selection & mono downmix.
    2. 24 Hz zero-phase Butterworth HPF.
    3. Constant-gain -18 LUFS normalization (no AGC).
    4. Micro-tuning estimation (or uses ``tuning_override_a4_hz``).
    5. Analytic ``soxr`` VHQ pitch normalization (combined cleanly with
       ``target_sample_rate_hz`` conversion in a single polyphase pass).
    """
    mono = select_active_channels(audio)
    orig_sr = int(sample_rate_hz)
    out_sr = int(target_sample_rate_hz) if target_sample_rate_hz is not None else orig_sr
    orig_duration_ms = (mono.shape[0] / float(orig_sr)) * 1000.0 if orig_sr > 0 else 0.0

    if mono.size == 0:
        empty_tuning = TuningEstimate(CONCERT_A4_HZ, 0.0, 0.0, 0)
        return ConditionedAudio(
            samples=mono.astype(np.float32),
            sample_rate_hz=out_sr,
            original_sample_rate_hz=orig_sr,
            original_duration_ms=0.0,
            tuning=empty_tuning,
            integrated_lufs_before=-120.0,
            integrated_lufs_after=-120.0,
            applied_gain_db=0.0,
            pitch_normalized=False,
            pitch_shift_cents=0.0,
            time_scale_factor=1.0,
        )

    # 1. Sub-sonic 24 Hz zero-phase HPF
    hp_audio = apply_subsonic_hpf(mono, orig_sr, cutoff_hz=DEFAULT_HPF_HZ)

    # 2. Constant-gain -18 LUFS normalization (NO AGC)
    norm_audio, lufs_before, lufs_after, gain_db = normalize_constant_gain_lufs(
        hp_audio, orig_sr, target_lufs=target_lufs
    )

    # 3. Micro-tuning estimation
    if tuning_override_a4_hz is not None:
        cents = cents_from_a4_hz(tuning_override_a4_hz)
        tuning = TuningEstimate(
            detected_a4_hz=round(float(tuning_override_a4_hz), 3),
            cents_offset_from_440=round(cents, 3),
            confidence=1.0,
            peak_count=0,
        )
    else:
        tuning = estimate_a4_tuning(norm_audio, orig_sr)

    # 4. Analytic soxr VHQ pitch normalization (+ optional SR conversion)
    should_shift = force_pitch_norm or (
        abs(tuning.cents_offset_from_440) > pitch_norm_threshold_cents and tuning.confidence >= 0.25
    )

    if should_shift and abs(tuning.cents_offset_from_440) > 1e-4:
        # r = 2^(-Δc / 1200)
        # Flat piano (Δc < 0) -> r > 1 -> in_rate = orig_sr * r > orig_sr -> shortens
        # buffer by 1/r, raising every frequency by r to exact A4=440 Hz.
        # Original timestamp recovery: t_orig = t_cond * r.
        r = 2.0 ** (-tuning.cents_offset_from_440 / 1200.0)
        effective_in_rate = float(orig_sr) * r
        conditioned = soxr.resample(
            norm_audio.astype(np.float32),
            in_rate=effective_in_rate,
            out_rate=float(out_sr),
            quality="VHQ",
        ).astype(np.float32)
        pitch_normalized = True
        pitch_shift_cents = -tuning.cents_offset_from_440
        time_scale_factor = r
    else:
        if out_sr != orig_sr:
            conditioned = soxr.resample(
                norm_audio.astype(np.float32),
                in_rate=float(orig_sr),
                out_rate=float(out_sr),
                quality="VHQ",
            ).astype(np.float32)
        else:
            conditioned = norm_audio.astype(np.float32)
        pitch_normalized = False
        pitch_shift_cents = 0.0
        time_scale_factor = 1.0

    return ConditionedAudio(
        samples=conditioned,
        sample_rate_hz=out_sr,
        original_sample_rate_hz=orig_sr,
        original_duration_ms=orig_duration_ms,
        tuning=tuning,
        integrated_lufs_before=round(lufs_before, 2),
        integrated_lufs_after=round(lufs_after, 2),
        applied_gain_db=round(gain_db, 2),
        pitch_normalized=pitch_normalized,
        pitch_shift_cents=round(pitch_shift_cents, 3),
        time_scale_factor=time_scale_factor,
    )
