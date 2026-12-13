"""Non-blocking ring-buffered 48 kHz / 24-bit lossless FLAC recorder.

Architecture:
  - PortAudio callback (``sounddevice.InputStream``) is strictly non-blocking:
    it copies float32 frames into a bounded ring queue without disk I/O or DSP.
    If the queue overflows, it increments ``dropped_frames`` instead of stalling
    the real-time audio thread.
  - A dedicated background writer/DSP thread drains the ring queue, streams
    24-bit PCM samples into a lossless FLAC temp file via ``soundfile``, runs
    ``LiveDSPEngine`` (< 5 ms/frame), and fans out ~30 fps ``LiveTelemetryFrame``
    snapshots to registered ``asyncio.Queue`` subscribers.
  - Supports ``SimulatedAudioRecorder`` / direct ``feed_frames()`` injection so
    100% of recording, ring-buffer accounting, FLAC persistence, peak pyramid
    generation, and async telemetry streaming can be verified deterministically
    in headless CI environments without a physical microphone.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import os
import queue
import tempfile
import threading
from dataclasses import asdict, dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import numpy as np
import soundfile as sf

from .devices import estimate_round_trip_latency_ms, get_input_device
from .live_dsp import (
    LiveDSPEngine,
    LiveTelemetryFrame,
    estimate_noise_floor_dbfs,
    estimate_rt60_sec,
)
from .peaks import generate_peaks_for_audio_file
from .tuning import TuningEstimate, estimate_a4_tuning, measure_integrated_lufs

DEFAULT_SAMPLE_RATE_HZ = 48000
DEFAULT_BLOCKSIZE = 256
DEFAULT_RING_CAPACITY_BLOCKS = 256  # ~1.36 s headroom at 256-sample blocks


@dataclass(slots=True)
class RecorderStatus:
    """Live recording status snapshot."""

    is_recording: bool
    take_id: str | None
    device_id: int | None
    device_name: str
    sample_rate_hz: int
    channels: int
    duration_ms: float
    total_frames: int
    dropped_frames: int
    clipping_sample_count: int
    output_path: str | None

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass(slots=True)
class RecordingResult:
    """Immutable Layer 0 capture summary returned when recording stops."""

    take_id: str
    output_flac_path: str
    peaks_path: str | None
    recorded_at_iso: str
    duration_ms: float
    sample_rate_hz: int
    bit_depth: int
    channels: int
    device_name: str
    round_trip_latency_ms: float
    total_frames: int
    dropped_frames: int
    clipping_sample_count: int
    integrated_lufs: float
    noise_floor_dbfs: float
    estimated_rt60_sec: float | None
    tuning: TuningEstimate
    sha256: str

    def to_audio_take(self, relative_file_path: str | None = None) -> Any:
        """Build a canonical Layer 0 ``rubato.schema.AudioTake`` Pydantic model."""
        from rubato.schema import AcousticProfile, AudioTake, TuningAnalysis

        return AudioTake(
            take_id=self.take_id,
            file_path=relative_file_path or self.output_flac_path,
            recorded_at_iso=self.recorded_at_iso,
            duration_ms=round(self.duration_ms, 3),
            sample_rate_hz=self.sample_rate_hz,
            bit_depth=self.bit_depth,  # type: ignore[arg-type]
            channels=self.channels,  # type: ignore[arg-type]
            device_name=self.device_name,
            round_trip_latency_ms=self.round_trip_latency_ms,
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

    def to_audio_take_dict(self, relative_file_path: str | None = None) -> dict[str, Any]:
        return self.to_audio_take(relative_file_path).model_dump(by_alias=True, exclude_none=True)

    def to_dict(self) -> dict[str, Any]:
        d = asdict(self)
        d["tuning"] = self.tuning.to_dict()
        return d


class RingBufferedFlacRecorder:
    """Non-blocking ring-buffered 48 kHz / 24-bit FLAC recorder + live DSP."""

    def __init__(
        self,
        sample_rate_hz: int = DEFAULT_SAMPLE_RATE_HZ,
        channels: int = 1,
        blocksize: int = DEFAULT_BLOCKSIZE,
        ring_capacity_blocks: int = DEFAULT_RING_CAPACITY_BLOCKS,
        telemetry_fps: float = 30.0,
    ) -> None:
        if channels not in (1, 2):
            raise ValueError("channels must be 1 (mono) or 2 (stereo)")
        self.sample_rate_hz = int(sample_rate_hz)
        self.channels = int(channels)
        self.blocksize = int(blocksize)
        self.ring_capacity_blocks = int(ring_capacity_blocks)
        self.telemetry_interval_samples = max(
            1, int(round(self.sample_rate_hz / max(1.0, float(telemetry_fps))))
        )

        self._lock = threading.Lock()
        self._ring: queue.Queue[np.ndarray | None] = queue.Queue(maxsize=self.ring_capacity_blocks)
        self._writer_thread: threading.Thread | None = None
        self._stream: Any | None = None
        self._sf: sf.SoundFile | None = None
        self._tmp_flac_path: Path | None = None
        self._final_flac_path: Path | None = None
        self._peaks_output_path: Path | None = None

        self._dsp = LiveDSPEngine(sample_rate_hz=self.sample_rate_hz)
        self._subscribers: list[
            tuple[asyncio.AbstractEventLoop | None, asyncio.Queue[LiveTelemetryFrame]]
        ] = []

        self._is_recording: bool = False
        self._take_id: str | None = None
        self._device_id: int | None = None
        self._device_name: str = "Unassigned"
        self._round_trip_latency_ms: float = 0.0
        self._total_frames: int = 0
        self._dropped_frames: int = 0
        self._clipping_sample_count: int = 0
        self._samples_since_telemetry: int = 0
        self._telemetry_accum: list[np.ndarray] = []
        self._last_telemetry: LiveTelemetryFrame | None = None

    @property
    def is_recording(self) -> bool:
        return self._is_recording

    @property
    def last_telemetry(self) -> LiveTelemetryFrame | None:
        return self._last_telemetry

    def subscribe(
        self,
        loop: asyncio.AbstractEventLoop | None = None,
        maxsize: int = 64,
    ) -> asyncio.Queue[LiveTelemetryFrame]:
        """Register an async queue to receive ~30 fps ``LiveTelemetryFrame``s."""
        if loop is None:
            try:
                loop = asyncio.get_running_loop()
            except RuntimeError:
                loop = None
        q: asyncio.Queue[LiveTelemetryFrame] = asyncio.Queue(maxsize=maxsize)
        with self._lock:
            self._subscribers.append((loop, q))
        return q

    def unsubscribe(self, q: asyncio.Queue[LiveTelemetryFrame]) -> None:
        with self._lock:
            self._subscribers = [(lp, sub_q) for (lp, sub_q) in self._subscribers if sub_q is not q]

    def _publish_telemetry(self, frame: LiveTelemetryFrame) -> None:
        self._last_telemetry = frame
        with self._lock:
            subs = list(self._subscribers)
        for loop, q in subs:
            if loop is not None and loop.is_running():
                loop.call_soon_threadsafe(self._enqueue_drop_oldest, q, frame)
            else:
                self._enqueue_drop_oldest(q, frame)

    @staticmethod
    def _enqueue_drop_oldest(
        q: asyncio.Queue[LiveTelemetryFrame], frame: LiveTelemetryFrame
    ) -> None:
        if q.full():
            with contextlib.suppress(asyncio.QueueEmpty):
                q.get_nowait()
        with contextlib.suppress(asyncio.QueueFull):
            q.put_nowait(frame)

    def status(self) -> RecorderStatus:
        duration_ms = (self._total_frames / float(self.sample_rate_hz)) * 1000.0
        return RecorderStatus(
            is_recording=self._is_recording,
            take_id=self._take_id,
            device_id=self._device_id,
            device_name=self._device_name,
            sample_rate_hz=self.sample_rate_hz,
            channels=self.channels,
            duration_ms=round(duration_ms, 2),
            total_frames=self._total_frames,
            dropped_frames=self._dropped_frames,
            clipping_sample_count=self._clipping_sample_count,
            output_path=str(self._final_flac_path) if self._final_flac_path else None,
        )

    def start(
        self,
        output_flac_path: Path,
        take_id: str = "take_01",
        device_id: int | None = None,
        peaks_output_path: Path | None = None,
        simulated: bool = False,
    ) -> RecorderStatus:
        """Start recording to an atomic 48 kHz / 24-bit lossless FLAC file.

        Set ``simulated=True`` to bypass opening a hardware PortAudio stream
        and drive the exact same ring buffer + FLAC writer + live DSP pipeline
        via ``feed_frames()`` (for headless tests or mock capture).
        """
        with self._lock:
            if self._is_recording:
                raise RuntimeError("Recorder is already active; stop the current take first.")

            out_path = Path(output_flac_path)
            out_path.parent.mkdir(parents=True, exist_ok=True)
            fd, tmp_name = tempfile.mkstemp(
                prefix=f".{take_id}_", suffix=".flac.tmp", dir=str(out_path.parent)
            )
            os.close(fd)

            self._tmp_flac_path = Path(tmp_name)
            self._final_flac_path = out_path
            self._peaks_output_path = Path(peaks_output_path) if peaks_output_path else None
            self._take_id = take_id
            self._device_id = device_id
            self._total_frames = 0
            self._dropped_frames = 0
            self._clipping_sample_count = 0
            self._samples_since_telemetry = 0
            self._telemetry_accum.clear()
            self._last_telemetry = None
            self._dsp.reset()
            self._ring = queue.Queue(maxsize=self.ring_capacity_blocks)

            self._sf = sf.SoundFile(
                str(self._tmp_flac_path),
                mode="w",
                samplerate=self.sample_rate_hz,
                channels=self.channels,
                format="FLAC",
                subtype="PCM_24",
            )

            if simulated:
                self._device_name = "Simulated Studio Input"
                self._round_trip_latency_ms = 0.0
            else:
                import sounddevice as sd  # type: ignore[import-untyped]

                dev = get_input_device(device_id)
                self._device_name = dev.name if dev is not None else f"Input Device {device_id}"
                self._round_trip_latency_ms = estimate_round_trip_latency_ms(
                    device_id=device_id,
                    sample_rate=self.sample_rate_hz,
                    blocksize=self.blocksize,
                )

                def _audio_callback(
                    indata: np.ndarray,
                    frames: int,
                    _time_info: Any,
                    status_flags: Any,
                ) -> None:
                    if status_flags and getattr(status_flags, "input_overflow", False):
                        self._dropped_frames += int(frames)
                    self._enqueue_audio_block(indata.copy())

                self._stream = sd.InputStream(
                    samplerate=self.sample_rate_hz,
                    blocksize=self.blocksize,
                    device=device_id,
                    channels=self.channels,
                    dtype="float32",
                    callback=_audio_callback,
                )

            self._is_recording = True
            self._writer_thread = threading.Thread(
                target=self._writer_loop, name=f"rubato-recorder-{take_id}", daemon=True
            )
            self._writer_thread.start()

            if self._stream is not None:
                try:
                    self._stream.start()
                except Exception:
                    self._is_recording = False
                    self._ring.put(None)
                    self._writer_thread.join(timeout=2.0)
                    if self._sf is not None:
                        self._sf.close()
                        self._sf = None
                    if self._tmp_flac_path and self._tmp_flac_path.exists():
                        self._tmp_flac_path.unlink()
                    self._stream = None
                    raise

        return self.status()

    def _enqueue_audio_block(self, block: np.ndarray) -> None:
        """Strictly non-blocking enqueue into the ring buffer."""
        try:
            self._ring.put_nowait(block)
        except queue.Full:
            self._dropped_frames += int(block.shape[0])

    def feed_frames(self, frames: np.ndarray) -> None:
        """Push float32 audio frames into the active recorder's ring buffer.

        Primarily used with ``start(..., simulated=True)`` for deterministic
        testing and offline streaming benchmarks.
        """
        if not self._is_recording:
            raise RuntimeError("Recorder is not currently active.")
        arr = np.asarray(frames, dtype=np.float32)
        if arr.ndim == 1:
            arr = arr[:, np.newaxis] if self.channels == 1 else np.column_stack((arr, arr))
        elif arr.ndim == 2 and arr.shape[1] != self.channels:
            if self.channels == 1:
                arr = np.mean(arr, axis=1, keepdims=True, dtype=np.float32)
            else:
                arr = np.repeat(arr[:, :1], self.channels, axis=1)

        # Slice into blocksize chunks just like PortAudio callbacks
        n = arr.shape[0]
        for start in range(0, n, self.blocksize):
            chunk = arr[start : start + self.blocksize].copy()
            self._enqueue_audio_block(chunk)

    def _writer_loop(self) -> None:
        """Drain ring buffer to 24-bit FLAC file and emit ~30 fps HUD telemetry."""
        assert self._sf is not None
        while True:
            item = self._ring.get()
            if item is None:
                break

            clipped = np.clip(item, -1.0, 1.0).astype(np.float32)
            self._clipping_sample_count += int(np.sum(np.abs(item) >= 0.999))
            self._total_frames += int(clipped.shape[0])

            # Write lossless 24-bit PCM samples into FLAC container
            if self.channels == 1 and clipped.ndim == 2:
                self._sf.write(clipped[:, 0])
            else:
                self._sf.write(clipped)

            # Accumulate frames until telemetry hop (~33.3 ms for 30 fps)
            self._telemetry_accum.append(clipped)
            self._samples_since_telemetry += int(clipped.shape[0])
            if self._samples_since_telemetry >= self.telemetry_interval_samples:
                merged = (
                    self._telemetry_accum[0]
                    if len(self._telemetry_accum) == 1
                    else np.concatenate(self._telemetry_accum, axis=0)
                )
                self._telemetry_accum.clear()
                self._samples_since_telemetry = 0
                frame = self._dsp.process_chunk(merged)
                self._publish_telemetry(frame)

        # Flush any trailing audio into DSP so short clips still emit telemetry
        if self._telemetry_accum:
            merged = np.concatenate(self._telemetry_accum, axis=0)
            self._telemetry_accum.clear()
            self._samples_since_telemetry = 0
            frame = self._dsp.process_chunk(merged)
            self._publish_telemetry(frame)

    def stop(self) -> RecordingResult:
        """Stop capture, flush the FLAC writer atomically, and compute Layer 0 stats."""
        with self._lock:
            if not self._is_recording:
                raise RuntimeError("Recorder is not currently active.")
            self._is_recording = False

            stream = self._stream
            self._stream = None
            writer = self._writer_thread
            self._writer_thread = None

        if stream is not None:
            try:
                stream.stop()
                stream.close()
            except Exception:
                pass

        # Signal writer thread to drain remaining frames and exit
        self._ring.put(None)
        if writer is not None:
            writer.join(timeout=10.0)

        if self._sf is not None:
            self._sf.flush()
            self._sf.close()
            self._sf = None

        assert self._tmp_flac_path is not None and self._final_flac_path is not None
        os.replace(self._tmp_flac_path, self._final_flac_path)

        # Compute post-capture Layer 0 diagnostics + SHA-256 + peaks
        samples, sr = sf.read(str(self._final_flac_path), dtype="float32", always_2d=False)
        duration_ms = (self._total_frames / float(sr)) * 1000.0 if sr > 0 else 0.0
        lufs = round(measure_integrated_lufs(samples, sr), 2)
        noise_floor = estimate_noise_floor_dbfs(samples, sr)
        rt60 = estimate_rt60_sec(samples, sr)
        tuning = estimate_a4_tuning(samples, sr)

        h = hashlib.sha256()
        with self._final_flac_path.open("rb") as f:
            for block in iter(lambda: f.read(65536), b""):
                h.update(block)
        digest = h.hexdigest()

        peaks_str: str | None = None
        if self._peaks_output_path is not None:
            generate_peaks_for_audio_file(self._final_flac_path, self._peaks_output_path)
            peaks_str = str(self._peaks_output_path)

        return RecordingResult(
            take_id=self._take_id or "take_01",
            output_flac_path=str(self._final_flac_path),
            peaks_path=peaks_str,
            recorded_at_iso=datetime.now(UTC).isoformat(),
            duration_ms=round(duration_ms, 3),
            sample_rate_hz=int(sr),
            bit_depth=24,
            channels=self.channels,
            device_name=self._device_name,
            round_trip_latency_ms=self._round_trip_latency_ms,
            total_frames=self._total_frames,
            dropped_frames=self._dropped_frames,
            clipping_sample_count=self._clipping_sample_count,
            integrated_lufs=lufs,
            noise_floor_dbfs=noise_floor,
            estimated_rt60_sec=rt60,
            tuning=tuning,
            sha256=digest,
        )
