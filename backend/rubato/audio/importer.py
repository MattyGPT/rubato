"""Audio file importer normalizing WAV/FLAC/MP3/M4A/OGG into Layer 0 FLAC.

Reads standard lossless/OGG formats directly via ``soundfile`` and seamlessly
falls back to an ``ffmpeg`` subprocess for MP3, M4A/AAC, OPUS, WEBM, etc.
Always writes an atomic 48 kHz / 24-bit lossless FLAC capture (using ``soxr``
VHQ for sample-rate conversion) and computes full Layer 0 acoustic metadata
(tuning analysis, noise floor, LUFS, RT60, clipping count, and waveform peaks).
"""

from __future__ import annotations

import hashlib
import os
import shutil
import subprocess
import tempfile
from dataclasses import asdict, dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import numpy as np
import soundfile as sf
import soxr

from .live_dsp import estimate_noise_floor_dbfs, estimate_rt60_sec
from .peaks import PeakPyramid, compute_peak_pyramid, write_peak_pyramid
from .tuning import (
    TuningEstimate,
    estimate_a4_tuning,
    measure_integrated_lufs,
)

CANONICAL_SAMPLE_RATE_HZ = 48000
CANONICAL_BIT_DEPTH = 24
SUPPORTED_EXTENSIONS: frozenset[str] = frozenset(
    {".wav", ".flac", ".mp3", ".m4a", ".ogg", ".aif", ".aiff", ".opus", ".webm", ".caf"}
)


@dataclass(slots=True)
class ImportedAudioResult:
    """Metadata and artifacts produced by importing an external audio file."""

    source_path: str
    output_flac_path: str
    peaks_path: str | None
    recorded_at_iso: str
    duration_ms: float
    sample_rate_hz: int
    bit_depth: int
    channels: int
    original_sample_rate_hz: int
    original_channels: int
    sha256: str
    integrated_lufs: float
    noise_floor_dbfs: float
    estimated_rt60_sec: float | None
    clipping_sample_count: int
    tuning: TuningEstimate

    def to_audio_take(self, take_id: str, relative_file_path: str | None = None) -> Any:
        """Build a canonical Layer 0 ``rubato.schema.AudioTake`` Pydantic model."""
        from rubato.schema import AcousticProfile, AudioTake, TuningAnalysis

        return AudioTake(
            take_id=take_id,
            file_path=relative_file_path or self.output_flac_path,
            recorded_at_iso=self.recorded_at_iso,
            duration_ms=round(self.duration_ms, 3),
            sample_rate_hz=self.sample_rate_hz,
            bit_depth=self.bit_depth,  # type: ignore[arg-type]
            channels=self.channels,  # type: ignore[arg-type]
            device_name=f"Imported ({Path(self.source_path).name})",
            round_trip_latency_ms=0.0,
            tuning_analysis=TuningAnalysis(
                detected_a4_hz=self.tuning.detected_a4_hz,
                cents_offset_from_440=self.tuning.cents_offset_from_440,
                confidence=self.tuning.confidence,
            ),
            acoustic_profile=AcousticProfile(
                noise_floor_dbfs=self.noise_floor_dbfs,
                estimated_rt60_sec=self.estimated_rt60_sec,
                clipping_sample_count=self.clipping_sample_count,
            ),
            peaks_path=self.peaks_path,
        )

    def to_audio_take_dict(
        self, take_id: str, relative_file_path: str | None = None
    ) -> dict[str, Any]:
        """Serialize to Layer 0 ``AudioTake`` schema shape (camelCase)."""
        return self.to_audio_take(take_id, relative_file_path).model_dump(
            by_alias=True, exclude_none=True
        )

    def to_dict(self) -> dict[str, Any]:
        d = asdict(self)
        d["tuning"] = self.tuning.to_dict()
        return d


def _decode_with_ffmpeg(source_path: Path) -> tuple[np.ndarray, int]:
    """Decode any ffmpeg-supported format (MP3, M4A, AAC, etc.) to float32 PCM."""
    ffmpeg_bin = shutil.which("ffmpeg")
    if ffmpeg_bin is None:
        raise RuntimeError(
            f"Cannot decode {source_path.suffix!r} file: soundfile could not read it "
            "and 'ffmpeg' is not installed on PATH."
        )

    with tempfile.NamedTemporaryFile(prefix="rubato_import_", suffix=".wav", delete=False) as tmp:
        tmp_wav = Path(tmp.name)

    try:
        cmd = [
            ffmpeg_bin,
            "-y",
            "-v",
            "error",
            "-i",
            str(source_path),
            "-c:a",
            "pcm_f32le",
            str(tmp_wav),
        ]
        proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
        if proc.returncode != 0:
            err_msg = proc.stderr.strip() or str(proc.returncode)
            raise RuntimeError(f"ffmpeg failed decoding '{source_path.name}': {err_msg}")
        samples, sr = sf.read(str(tmp_wav), dtype="float32", always_2d=True)
        return samples, int(sr)
    finally:
        if tmp_wav.exists():
            tmp_wav.unlink()


def load_audio_file(source_path: Path) -> tuple[np.ndarray, int]:
    """Load an audio file as 2-D float32 ``(frames, channels)`` plus sample rate.

    Tries ``soundfile`` first (fast, zero-subprocess for WAV/FLAC/OGG/AIFF),
    falling back cleanly to ``ffmpeg`` for MP3/M4A/AAC/OPUS/WEBM.
    """
    src = Path(source_path)
    if not src.is_file():
        raise FileNotFoundError(f"Audio file not found: {src}")

    try:
        samples, sr = sf.read(str(src), dtype="float32", always_2d=True)
        return samples, int(sr)
    except Exception:
        return _decode_with_ffmpeg(src)


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def _write_flac_atomic(samples: np.ndarray, sample_rate_hz: int, output_path: Path) -> Path:
    output_path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        prefix=".take_", suffix=".flac.tmp", dir=str(output_path.parent)
    )
    os.close(fd)
    try:
        # Clamp strictly to [-1, 1] for lossless 24-bit PCM FLAC encoding
        clipped = np.clip(samples, -1.0, 1.0).astype(np.float32)
        sf.write(tmp_name, clipped, sample_rate_hz, format="FLAC", subtype="PCM_24")
        os.replace(tmp_name, output_path)
    except Exception:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)
        raise
    return output_path


def import_audio_file(
    source_path: Path,
    output_flac_path: Path,
    peaks_output_path: Path | None = None,
    target_sample_rate_hz: int = CANONICAL_SAMPLE_RATE_HZ,
) -> tuple[ImportedAudioResult, PeakPyramid | None]:
    """Import an external audio file and normalize to 48 kHz / 24-bit FLAC Layer 0.

    - Supports WAV, FLAC, MP3, M4A, OGG, AIFF, OPUS, WEBM.
    - Reduces >2 multichannel files cleanly to stereo; keeps mono/stereo intact.
    - Uses ``soxr`` VHQ when resampling to ``target_sample_rate_hz`` (48 kHz).
    - Atomically writes the 24-bit FLAC and optional waveform peak pyramid.
    """
    src = Path(source_path)
    out_flac = Path(output_flac_path)

    samples, orig_sr = load_audio_file(src)
    orig_channels = int(samples.shape[1])

    # Cap to mono (1) or stereo (2) for canonical Layer 0 AudioTake contract
    if orig_channels > 2:
        samples = samples[:, :2]
    channels = int(samples.shape[1])

    # Resample with soxr VHQ if needed
    if orig_sr != target_sample_rate_hz:
        if channels == 1:
            resampled = soxr.resample(
                samples[:, 0],
                in_rate=float(orig_sr),
                out_rate=float(target_sample_rate_hz),
                quality="VHQ",
            )
            samples = resampled[:, np.newaxis].astype(np.float32)
        else:
            samples = soxr.resample(
                samples,
                in_rate=float(orig_sr),
                out_rate=float(target_sample_rate_hz),
                quality="VHQ",
            ).astype(np.float32)

    sr = int(target_sample_rate_hz)
    n_frames = int(samples.shape[0])
    duration_ms = (n_frames / float(sr)) * 1000.0 if sr > 0 else 0.0

    # Compute acoustic diagnostics on normalized audio
    clipping_count = int(np.sum(np.abs(samples) >= 0.999)) if samples.size else 0
    lufs = round(measure_integrated_lufs(samples, sr), 2)
    noise_floor = estimate_noise_floor_dbfs(samples, sr)
    rt60 = estimate_rt60_sec(samples, sr)
    tuning = estimate_a4_tuning(samples, sr)

    # Write 24-bit lossless FLAC atomically
    to_write = samples[:, 0] if channels == 1 else samples
    _write_flac_atomic(to_write, sr, out_flac)
    digest = _sha256_file(out_flac)

    pyramid: PeakPyramid | None = None
    peaks_str: str | None = None
    if peaks_output_path is not None:
        pyramid = compute_peak_pyramid(samples, sr)
        write_peak_pyramid(pyramid, Path(peaks_output_path))
        peaks_str = str(Path(peaks_output_path))

    result = ImportedAudioResult(
        source_path=str(src),
        output_flac_path=str(out_flac),
        peaks_path=peaks_str,
        recorded_at_iso=datetime.now(UTC).isoformat(),
        duration_ms=round(duration_ms, 3),
        sample_rate_hz=sr,
        bit_depth=CANONICAL_BIT_DEPTH,
        channels=channels,
        original_sample_rate_hz=orig_sr,
        original_channels=orig_channels,
        sha256=digest,
        integrated_lufs=lufs,
        noise_floor_dbfs=noise_floor,
        estimated_rt60_sec=rt60,
        clipping_sample_count=clipping_count,
        tuning=tuning,
    )
    return result, pyramid
