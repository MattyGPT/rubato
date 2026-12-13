"""Multi-resolution waveform peak pyramid generator and binary serializer.

Produces compact ``audio/peaks/*.peaks.bin`` mipmap files so the frontend
waveform canvas can render arbitrarily long 48 kHz recordings instantaneously
at any zoom level without streaming full PCM audio.

Binary layout (little-endian):
    Header (24 bytes):
        4s  magic           b"RBPK"
        H   version         1
        H   num_levels      number of mipmap levels
        I   sample_rate_hz  audio sample rate (e.g. 48000)
        Q   total_samples   total mono/downmixed sample count
        I   reserved        0

    Level Directory (16 bytes * num_levels):
        I   block_size      samples per bin
        I   num_bins        number of bins in this level
        I   byte_offset     offset from start of file to level payload
        I   flags           bit 0 = int16 min, int16 max, uint16 rms (6 bytes/bin)

    Level Payloads:
        Packed arrays of (min_i16, max_i16, rms_u16) per bin, where amplitudes
        in [-1.0, +1.0] map to [-32767, +32767] and RMS in [0.0, 1.0] maps to
        [0, 32767].
"""

from __future__ import annotations

import math
import os
import struct
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
import soundfile as sf

PEAK_MAGIC = b"RBPK"
PEAK_VERSION = 1
HEADER_STRUCT = struct.Struct("<4sHHIQI")
LEVEL_DIR_STRUCT = struct.Struct("<IIII")
BIN_DTYPE = np.dtype([("min", "<i2"), ("max", "<i2"), ("rms", "<u2")])

DEFAULT_BLOCK_SIZES: tuple[int, ...] = (256, 1024, 4096, 16384)


@dataclass(slots=True)
class PeakLevel:
    """Single resolution mipmap level of waveform peaks."""

    block_size: int
    min_vals: np.ndarray  # float32 in [-1, 1]
    max_vals: np.ndarray  # float32 in [-1, 1]
    rms_vals: np.ndarray  # float32 in [0, 1]

    @property
    def num_bins(self) -> int:
        return int(self.min_vals.shape[0])


@dataclass(slots=True)
class PeakPyramid:
    """Complete multi-resolution peak pyramid for an audio take."""

    sample_rate_hz: int
    total_samples: int
    levels: list[PeakLevel]

    @property
    def duration_ms(self) -> float:
        if self.sample_rate_hz <= 0:
            return 0.0
        return (self.total_samples / self.sample_rate_hz) * 1000.0


@dataclass(slots=True)
class PeakViewportSlice:
    """Viewport-ready peak slice at the optimal mipmap resolution."""

    start_ms: float
    end_ms: float
    block_size: int
    sample_rate_hz: int
    mins: list[float]
    maxs: list[float]
    rms: list[float]

    def to_dict(self) -> dict[str, Any]:
        return {
            "start_ms": self.start_ms,
            "end_ms": self.end_ms,
            "block_size": self.block_size,
            "sample_rate_hz": self.sample_rate_hz,
            "num_bins": len(self.mins),
            "mins": self.mins,
            "maxs": self.maxs,
            "rms": self.rms,
        }


def _to_mono_float32(samples: np.ndarray) -> np.ndarray:
    arr = np.asarray(samples, dtype=np.float32)
    if arr.ndim == 2:
        arr = np.mean(arr, axis=1, dtype=np.float32)
    elif arr.ndim != 1:
        arr = arr.reshape(-1)
    return np.clip(arr, -1.0, 1.0)


def _compute_level(mono: np.ndarray, block_size: int) -> PeakLevel:
    n = int(mono.shape[0])
    if n == 0:
        empty = np.zeros(0, dtype=np.float32)
        return PeakLevel(block_size=block_size, min_vals=empty, max_vals=empty, rms_vals=empty)

    full_blocks = n // block_size
    remainder = n % block_size
    num_bins = full_blocks + (1 if remainder > 0 else 0)

    min_vals = np.empty(num_bins, dtype=np.float32)
    max_vals = np.empty(num_bins, dtype=np.float32)
    rms_vals = np.empty(num_bins, dtype=np.float32)

    if full_blocks > 0:
        trimmed = mono[: full_blocks * block_size].reshape(full_blocks, block_size)
        min_vals[:full_blocks] = trimmed.min(axis=1)
        max_vals[:full_blocks] = trimmed.max(axis=1)
        rms_vals[:full_blocks] = np.sqrt(
            np.mean(trimmed * trimmed, axis=1, dtype=np.float64)
        ).astype(np.float32)

    if remainder > 0:
        tail = mono[full_blocks * block_size :]
        min_vals[-1] = float(tail.min())
        max_vals[-1] = float(tail.max())
        rms_vals[-1] = float(np.sqrt(np.mean(tail * tail, dtype=np.float64)))

    return PeakLevel(
        block_size=block_size,
        min_vals=np.clip(min_vals, -1.0, 1.0),
        max_vals=np.clip(max_vals, -1.0, 1.0),
        rms_vals=np.clip(rms_vals, 0.0, 1.0),
    )


def _downsample_level(prev: PeakLevel, target_block_size: int) -> PeakLevel:
    """Fast hierarchical downsampling from a finer PeakLevel."""
    if target_block_size % prev.block_size != 0:
        raise ValueError("target_block_size must be a multiple of prev.block_size")
    factor = target_block_size // prev.block_size
    n = prev.num_bins
    if n == 0:
        empty = np.zeros(0, dtype=np.float32)
        return PeakLevel(
            block_size=target_block_size, min_vals=empty, max_vals=empty, rms_vals=empty
        )

    full = n // factor
    rem = n % factor
    out_n = full + (1 if rem > 0 else 0)

    min_out = np.empty(out_n, dtype=np.float32)
    max_out = np.empty(out_n, dtype=np.float32)
    rms_out = np.empty(out_n, dtype=np.float32)

    if full > 0:
        span = full * factor
        min_out[:full] = prev.min_vals[:span].reshape(full, factor).min(axis=1)
        max_out[:full] = prev.max_vals[:span].reshape(full, factor).max(axis=1)
        sq = prev.rms_vals[:span].astype(np.float64) ** 2
        rms_out[:full] = np.sqrt(sq.reshape(full, factor).mean(axis=1)).astype(np.float32)

    if rem > 0:
        min_out[-1] = float(prev.min_vals[full * factor :].min())
        max_out[-1] = float(prev.max_vals[full * factor :].max())
        sq_tail = prev.rms_vals[full * factor :].astype(np.float64) ** 2
        rms_out[-1] = float(np.sqrt(sq_tail.mean()))

    return PeakLevel(
        block_size=target_block_size,
        min_vals=np.clip(min_out, -1.0, 1.0),
        max_vals=np.clip(max_out, -1.0, 1.0),
        rms_vals=np.clip(rms_out, 0.0, 1.0),
    )


def compute_peak_pyramid(
    samples: np.ndarray,
    sample_rate_hz: int,
    block_sizes: tuple[int, ...] = DEFAULT_BLOCK_SIZES,
) -> PeakPyramid:
    """Compute a multi-resolution peak pyramid from an in-memory waveform."""
    sorted_blocks = tuple(sorted({int(b) for b in block_sizes if int(b) > 0}))
    if not sorted_blocks:
        raise ValueError("block_sizes must contain at least one positive integer")

    mono = _to_mono_float32(samples)
    levels: list[PeakLevel] = []

    for idx, block_size in enumerate(sorted_blocks):
        if idx > 0 and block_size % levels[-1].block_size == 0:
            levels.append(_downsample_level(levels[-1], block_size))
        else:
            levels.append(_compute_level(mono, block_size))

    return PeakPyramid(
        sample_rate_hz=int(sample_rate_hz),
        total_samples=int(mono.shape[0]),
        levels=levels,
    )


def serialize_peak_pyramid(pyramid: PeakPyramid) -> bytes:
    """Serialize a PeakPyramid to compact binary bytes (RBPK v1)."""
    num_levels = len(pyramid.levels)
    header_bytes = HEADER_STRUCT.pack(
        PEAK_MAGIC,
        PEAK_VERSION,
        num_levels,
        int(pyramid.sample_rate_hz),
        int(pyramid.total_samples),
        0,
    )

    payloads: list[bytes] = []
    dir_entries: list[bytes] = []
    offset = HEADER_STRUCT.size + LEVEL_DIR_STRUCT.size * num_levels

    for lvl in pyramid.levels:
        n = lvl.num_bins
        packed = np.empty(n, dtype=BIN_DTYPE)
        if n > 0:
            packed["min"] = np.round(np.clip(lvl.min_vals, -1.0, 1.0) * 32767.0).astype("<i2")
            packed["max"] = np.round(np.clip(lvl.max_vals, -1.0, 1.0) * 32767.0).astype("<i2")
            packed["rms"] = np.round(np.clip(lvl.rms_vals, 0.0, 1.0) * 32767.0).astype("<u2")
        raw = packed.tobytes()
        dir_entries.append(LEVEL_DIR_STRUCT.pack(int(lvl.block_size), n, offset, 1))
        payloads.append(raw)
        offset += len(raw)

    return b"".join([header_bytes, *dir_entries, *payloads])


def deserialize_peak_pyramid(data: bytes) -> PeakPyramid:
    """Parse an RBPK v1 binary buffer back into a PeakPyramid."""
    if len(data) < HEADER_STRUCT.size:
        raise ValueError("Peak file truncated: smaller than RBPK header")
    magic, version, num_levels, sample_rate_hz, total_samples, _ = HEADER_STRUCT.unpack_from(
        data, 0
    )
    if magic != PEAK_MAGIC:
        raise ValueError(f"Invalid peak file magic: {magic!r}")
    if version != PEAK_VERSION:
        raise ValueError(f"Unsupported peak file version: {version}")

    dir_start = HEADER_STRUCT.size
    dir_end = dir_start + LEVEL_DIR_STRUCT.size * num_levels
    if len(data) < dir_end:
        raise ValueError("Peak file truncated inside level directory")

    levels: list[PeakLevel] = []
    for i in range(num_levels):
        block_size, num_bins, byte_offset, _flags = LEVEL_DIR_STRUCT.unpack_from(
            data, dir_start + i * LEVEL_DIR_STRUCT.size
        )
        byte_len = num_bins * BIN_DTYPE.itemsize
        if byte_offset + byte_len > len(data):
            raise ValueError(f"Peak file truncated in level {i}")
        arr = np.frombuffer(data, dtype=BIN_DTYPE, count=num_bins, offset=byte_offset)
        levels.append(
            PeakLevel(
                block_size=int(block_size),
                min_vals=(arr["min"].astype(np.float32) / 32767.0),
                max_vals=(arr["max"].astype(np.float32) / 32767.0),
                rms_vals=(arr["rms"].astype(np.float32) / 32767.0),
            )
        )

    return PeakPyramid(
        sample_rate_hz=int(sample_rate_hz),
        total_samples=int(total_samples),
        levels=levels,
    )


def write_peak_pyramid(pyramid: PeakPyramid, output_path: Path) -> Path:
    """Atomically write a PeakPyramid to disk."""
    output_path = Path(output_path)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    blob = serialize_peak_pyramid(pyramid)
    fd, tmp_name = tempfile.mkstemp(prefix=".peaks_", suffix=".tmp", dir=str(output_path.parent))
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(blob)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_name, output_path)
    except Exception:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)
        raise
    return output_path


def read_peak_pyramid(path: Path) -> PeakPyramid:
    """Read and parse an RBPK v1 binary peak file from disk."""
    return deserialize_peak_pyramid(Path(path).read_bytes())


def generate_peaks_for_audio_file(
    audio_path: Path,
    output_path: Path | None = None,
    block_sizes: tuple[int, ...] = DEFAULT_BLOCK_SIZES,
) -> PeakPyramid:
    """Stream an audio file via soundfile and build its PeakPyramid.

    Streams in multiples of the finest block size so memory usage remains tiny
    even for hour-long 48 kHz recordings.
    """
    sorted_blocks = tuple(sorted({int(b) for b in block_sizes if int(b) > 0}))
    if not sorted_blocks:
        raise ValueError("block_sizes must contain at least one positive integer")
    base_block = sorted_blocks[0]
    chunk_frames = max(base_block * 256, 65536)
    chunk_frames = (chunk_frames // base_block) * base_block

    min_chunks: list[np.ndarray] = []
    max_chunks: list[np.ndarray] = []
    rms_chunks: list[np.ndarray] = []
    total_samples = 0

    with sf.SoundFile(str(audio_path), mode="r") as f:
        sample_rate_hz = int(f.samplerate)
        while True:
            block = f.read(chunk_frames, dtype="float32", always_2d=False)
            if len(block) == 0:
                break
            mono = _to_mono_float32(block)
            total_samples += int(mono.shape[0])
            lvl = _compute_level(mono, base_block)
            min_chunks.append(lvl.min_vals)
            max_chunks.append(lvl.max_vals)
            rms_chunks.append(lvl.rms_vals)

    if min_chunks:
        base_level = PeakLevel(
            block_size=base_block,
            min_vals=np.concatenate(min_chunks),
            max_vals=np.concatenate(max_chunks),
            rms_vals=np.concatenate(rms_chunks),
        )
    else:
        empty = np.zeros(0, dtype=np.float32)
        base_level = PeakLevel(
            block_size=base_block, min_vals=empty, max_vals=empty, rms_vals=empty
        )

    levels: list[PeakLevel] = [base_level]
    for block_size in sorted_blocks[1:]:
        if block_size % levels[-1].block_size == 0:
            levels.append(_downsample_level(levels[-1], block_size))
        else:
            # Fallback if non-multiple block sizes were explicitly requested
            audio, sr = sf.read(str(audio_path), dtype="float32", always_2d=False)
            levels.append(_compute_level(_to_mono_float32(audio), block_size))
            sample_rate_hz = int(sr)

    pyramid = PeakPyramid(
        sample_rate_hz=sample_rate_hz,
        total_samples=total_samples,
        levels=levels,
    )
    if output_path is not None:
        write_peak_pyramid(pyramid, output_path)
    return pyramid


def query_peaks_for_viewport(
    pyramid: PeakPyramid,
    start_ms: float = 0.0,
    end_ms: float | None = None,
    target_bins: int = 800,
) -> PeakViewportSlice:
    """Select the finest-appropriate mipmap level for a canvas viewport."""
    dur = pyramid.duration_ms
    s_ms = max(0.0, float(start_ms))
    e_ms = dur if end_ms is None else min(dur, max(s_ms, float(end_ms)))
    if not pyramid.levels or pyramid.total_samples == 0 or e_ms <= s_ms:
        return PeakViewportSlice(
            start_ms=s_ms,
            end_ms=e_ms,
            block_size=pyramid.levels[0].block_size if pyramid.levels else 256,
            sample_rate_hz=pyramid.sample_rate_hz,
            mins=[],
            maxs=[],
            rms=[],
        )

    visible_samples = ((e_ms - s_ms) / 1000.0) * pyramid.sample_rate_hz
    ideal_block = visible_samples / max(1, int(target_bins))

    # Pick the largest block_size <= ideal_block (or finest available)
    chosen = pyramid.levels[0]
    for lvl in pyramid.levels:
        if lvl.block_size <= ideal_block:
            chosen = lvl
        else:
            break

    start_bin = max(
        0, int(math.floor((s_ms / 1000.0) * pyramid.sample_rate_hz / chosen.block_size))
    )
    end_bin = min(
        chosen.num_bins,
        max(
            start_bin + 1,
            int(math.ceil((e_ms / 1000.0) * pyramid.sample_rate_hz / chosen.block_size)),
        ),
    )

    return PeakViewportSlice(
        start_ms=s_ms,
        end_ms=e_ms,
        block_size=chosen.block_size,
        sample_rate_hz=pyramid.sample_rate_hz,
        mins=[round(float(x), 4) for x in chosen.min_vals[start_bin:end_bin]],
        maxs=[round(float(x), 4) for x in chosen.max_vals[start_bin:end_bin]],
        rms=[round(float(x), 4) for x in chosen.rms_vals[start_bin:end_bin]],
    )
