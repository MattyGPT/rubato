"""Stem separation for Band / Game-OST -> Playable Piano Arrangement Mode.

Provides two cleanly layered stem-separation engines:
  1. **Demucs v4 (`htdemucs`)** when optional `demucs` + `torch` are installed:
     separates into `(drums, bass, other, vocals)`, discards `drums`, writes
     low-passed `bass_stem.wav` (~450 Hz) and high-passed `lead_stem.wav`
     (`other + vocals`, ~130 Hz).
  2. **Zero-download HPSS + Linkwitz-Riley Crossover fallback** (`scipy.signal`
     + `scipy.ndimage`): attenuates percussive drum transients via STFT
     Harmonic-Percussive Source Separation (median filtering across time vs
     frequency), then splits harmonic energy across a clean zero-phase 220 Hz
     LR4 crossover into `bass_stem.wav` and `lead_stem.wav`.
"""

from __future__ import annotations

import importlib.util
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

import numpy as np
import soundfile as sf
import soxr
from scipy.ndimage import median_filter
from scipy.signal import butter, istft, sosfilt, sosfiltfilt, stft

from rubato.audio.importer import load_audio_file


@dataclass(frozen=True, slots=True)
class SeparatedStems:
    """Output file paths and diagnostics for a band stem separation pass."""

    bass_path: Path
    lead_path: Path
    separator_name: Literal["demucs_htdemucs", "hpss_fallback"]
    elapsed_ms: float


def is_demucs_available() -> bool:
    """Return True if optional `demucs` and `torch` packages are importable."""
    try:
        return (
            importlib.util.find_spec("torch") is not None
            and importlib.util.find_spec("demucs") is not None
            and importlib.util.find_spec("demucs.pretrained") is not None
            and importlib.util.find_spec("demucs.apply") is not None
        )
    except Exception:
        return False


def _zero_phase_filter(
    audio: np.ndarray,
    sr: int,
    cutoff_hz: float,
    btype: Literal["lowpass", "highpass"],
    order: int = 2,
) -> np.ndarray:
    """Apply a zero-phase Butterworth filter (order=2 via sosfiltfilt == LR4)."""
    arr = np.asarray(audio, dtype=np.float32)
    if arr.size == 0 or sr <= 0:
        return arr
    nyq = 0.5 * float(sr)
    norm_cutoff = max(1e-4, min(0.99, float(cutoff_hz) / nyq))
    sos = butter(order, norm_cutoff, btype=btype, output="sos")
    # sosfiltfilt requires length > padlen (~3 * (2 * n_sections + 1))
    min_len = 3 * (2 * sos.shape[0] + 1) + 4
    if arr.shape[0] > min_len:
        filtered = sosfiltfilt(sos, arr.astype(np.float64), axis=0)
    else:
        filtered = sosfilt(sos, arr.astype(np.float64), axis=0)
    return filtered.astype(np.float32)


def _safe_normalize_for_wav(audio: np.ndarray) -> np.ndarray:
    arr = np.asarray(audio, dtype=np.float32)
    if arr.size == 0:
        return arr
    peak = float(np.max(np.abs(arr)))
    if peak > 0.98:
        arr = (arr * (0.98 / peak)).astype(np.float32)
    return np.clip(arr, -1.0, 1.0).astype(np.float32)


def _to_mono(samples: np.ndarray) -> np.ndarray:
    if samples.ndim == 1:
        return samples.astype(np.float32, copy=False)
    if samples.shape[1] == 1:
        return samples[:, 0].astype(np.float32, copy=False)
    return np.mean(samples, axis=1, dtype=np.float32)


def _to_stereo(samples: np.ndarray) -> np.ndarray:
    if samples.ndim == 1:
        return np.stack([samples, samples], axis=1).astype(np.float32)
    if samples.shape[1] == 1:
        return np.concatenate([samples, samples], axis=1).astype(np.float32)
    return samples[:, :2].astype(np.float32, copy=False)


def _separate_with_demucs(audio_path: Path, work_dir: Path) -> tuple[Path, Path]:
    """Run Meta Demucs v4 (`htdemucs`) on CPU, discarding drums and writing bass + lead stems."""
    import torch  # type: ignore[import-untyped]
    from demucs.apply import apply_model  # type: ignore[import-untyped]
    from demucs.pretrained import get_model  # type: ignore[import-untyped]

    samples, sr = load_audio_file(audio_path)
    stereo = _to_stereo(samples)

    model = get_model("htdemucs")
    model.cpu()
    model.eval()
    target_sr = int(getattr(model, "samplerate", 44100))

    if sr != target_sr and stereo.shape[0] > 0:
        left = soxr.resample(
            stereo[:, 0], in_rate=float(sr), out_rate=float(target_sr), quality="HQ"
        )
        right = soxr.resample(
            stereo[:, 1], in_rate=float(sr), out_rate=float(target_sr), quality="HQ"
        )
        stereo = np.stack([left, right], axis=1).astype(np.float32)
        sr = target_sr

    # Shape: (batch=1, channels=2, samples)
    wav = torch.from_numpy(stereo.T.copy()).unsqueeze(0).to(torch.float32)
    ref = wav.mean(dim=1, keepdim=True)
    ref_mean = ref.mean(dim=-1, keepdim=True)
    ref_std = ref.std(dim=-1, keepdim=True) + 1e-8
    wav_norm = (wav - ref_mean) / ref_std

    with torch.no_grad():
        sources = apply_model(
            model,
            wav_norm,
            device="cpu",
            shifts=0,
            split=True,
            overlap=0.25,
            progress=False,
        )
    sources = sources * ref_std.unsqueeze(1) + ref_mean.unsqueeze(1)
    sources_np = sources[0].cpu().numpy()  # (num_sources, 2, samples)

    source_names = list(getattr(model, "sources", ["drums", "bass", "other", "vocals"]))
    name_to_idx = {name: i for i, name in enumerate(source_names)}

    # Discard drums intentionally; keep bass and lead (other + vocals)
    bass_idx = name_to_idx.get("bass", 1)
    bass_mono = np.mean(sources_np[bass_idx], axis=0, dtype=np.float32)

    lead_parts: list[np.ndarray] = []
    for key in ("other", "vocals"):
        if key in name_to_idx:
            lead_parts.append(np.mean(sources_np[name_to_idx[key]], axis=0, dtype=np.float32))
    lead_mono = (
        np.sum(lead_parts, axis=0, dtype=np.float32) if lead_parts else _to_mono(stereo)
    )

    bass_clean = _safe_normalize_for_wav(
        _zero_phase_filter(bass_mono, sr, cutoff_hz=450.0, btype="lowpass", order=2)
    )
    lead_clean = _safe_normalize_for_wav(
        _zero_phase_filter(lead_mono, sr, cutoff_hz=130.0, btype="highpass", order=2)
    )

    bass_path = work_dir / "bass_stem.wav"
    lead_path = work_dir / "lead_stem.wav"
    sf.write(str(bass_path), bass_clean, sr, subtype="PCM_16")
    sf.write(str(lead_path), lead_clean, sr, subtype="PCM_16")
    return bass_path, lead_path


def _separate_with_hpss_fallback(audio_path: Path, work_dir: Path) -> tuple[Path, Path]:
    """Deterministic zero-download HPSS + 220 Hz zero-phase LR4 crossover stem separation."""
    samples, sr = load_audio_file(audio_path)
    mono = _to_mono(samples)
    n_samples = mono.shape[0]

    bass_path = work_dir / "bass_stem.wav"
    lead_path = work_dir / "lead_stem.wav"

    if n_samples == 0:
        empty = np.zeros(max(1, sr // 10), dtype=np.float32)
        sf.write(str(bass_path), empty, sr, subtype="PCM_16")
        sf.write(str(lead_path), empty, sr, subtype="PCM_16")
        return bass_path, lead_path

    nperseg = min(2048, max(256, int(2 ** np.floor(np.log2(max(256, n_samples))))))
    noverlap = (nperseg * 3) // 4

    _, _, zxx = stft(
        mono.astype(np.float64),
        fs=float(sr),
        window="hann",
        nperseg=nperseg,
        noverlap=noverlap,
    )
    mag = np.abs(zxx)

    # Harmonic-Percussive Source Separation:
    # Horizontal median across time preserves sustained harmonic tones;
    # Vertical median across frequency captures broadband percussive drum hits.
    n_freq, n_time = mag.shape
    k_time = min(17, n_time if n_time % 2 == 1 else max(1, n_time - 1))
    k_freq = min(17, n_freq if n_freq % 2 == 1 else max(1, n_freq - 1))

    harmonic_spec = median_filter(mag, size=(1, max(1, k_time)))
    percussive_spec = median_filter(mag, size=(max(1, k_freq), 1))

    # Margin-weighted Wiener mask aggressively attenuating broadband drum bursts
    h_pow = harmonic_spec**2
    p_pow = (1.4 * percussive_spec) ** 2
    mask_h = h_pow / (h_pow + p_pow + 1e-12)

    _, harmonic_time = istft(
        zxx * mask_h,
        fs=float(sr),
        window="hann",
        nperseg=nperseg,
        noverlap=noverlap,
    )
    if harmonic_time.shape[0] >= n_samples:
        harmonic_mono = harmonic_time[:n_samples].astype(np.float32)
    else:
        harmonic_mono = np.pad(
            harmonic_time.astype(np.float32),
            (0, n_samples - harmonic_time.shape[0]),
        )

    # Clean zero-phase 220 Hz Linkwitz-Riley (LR4 = 2nd-order Butterworth via sosfiltfilt)
    bass_stem = _safe_normalize_for_wav(
        _zero_phase_filter(harmonic_mono, sr, cutoff_hz=220.0, btype="lowpass", order=2)
    )
    lead_stem = _safe_normalize_for_wav(
        _zero_phase_filter(harmonic_mono, sr, cutoff_hz=220.0, btype="highpass", order=2)
    )

    sf.write(str(bass_path), bass_stem, sr, subtype="PCM_16")
    sf.write(str(lead_path), lead_stem, sr, subtype="PCM_16")
    return bass_path, lead_path


def separate_band_stems(
    audio_path: Path,
    work_dir: Path,
    prefer_demucs: bool = True,
) -> SeparatedStems:
    """Separate a full-band / OST recording into drum-free bass and lead stems.

    Uses Meta Demucs v4 (`htdemucs`) when installed and requested; otherwise falls
    back cleanly to deterministic STFT HPSS + 220 Hz LR4 crossover.
    """
    src = Path(audio_path)
    out_dir = Path(work_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    t0 = time.perf_counter()

    if prefer_demucs and is_demucs_available():
        try:
            bass_path, lead_path = _separate_with_demucs(src, out_dir)
            return SeparatedStems(
                bass_path=bass_path,
                lead_path=lead_path,
                separator_name="demucs_htdemucs",
                elapsed_ms=round((time.perf_counter() - t0) * 1000.0, 2),
            )
        except Exception:
            # Graceful fallback when htdemucs weights aren't cached offline or fail at runtime
            pass

    bass_path, lead_path = _separate_with_hpss_fallback(src, out_dir)
    return SeparatedStems(
        bass_path=bass_path,
        lead_path=lead_path,
        separator_name="hpss_fallback",
        elapsed_ms=round((time.perf_counter() - t0) * 1000.0, 2),
    )


__all__ = [
    "SeparatedStems",
    "is_demucs_available",
    "separate_band_stems",
]
