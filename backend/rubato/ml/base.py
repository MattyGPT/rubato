"""Pluggable polyphonic piano AMT provider protocol, Layer 1 output & registry.

Defines the Stage 1 ``TranscriptionProvider`` contract producing canonical
Layer 1 ``PerformanceTranscription`` (aliased as ``PerformanceData``) Pydantic
models from ``rubato.schema``:
  - ``notes``: millisecond onsets, offsets, effectiveOffsets, MIDI 21–108,
    velocities 1–127, onset/frame confidence, optional pitchDeviationCents
  - ``pedal_events``: ~50 Hz CC64 sustain pedal curve (0–127)
  - ``raw_beats``: beat & downbeat candidates
  - ``low_confidence_regions``: low-confidence intervals for Confidence Audit UX
  - run metadata (``runId``, ``providerId``, ``providerVersion``,
    ``createdAtIso``, ``audioTimelineHash``, ``a4HzUsed``)

Also centralizes CPU-first ONNX Runtime execution provider selection
(AVX-512/AVX2/NEON CPU + automatic CUDA / CoreML / DirectML acceleration).
"""

from __future__ import annotations

import hashlib
import os
import time
import uuid
from collections.abc import Callable
from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Protocol, runtime_checkable

from rubato.schema import (
    PedalControlEvent,
    PerformanceNote,
    PerformanceTranscription,
    RawBeatDetection,
    TimeRangeMs,
)

# Public alias matching the M1 Layer 1 PerformanceData naming
PerformanceData = PerformanceTranscription


@dataclass(frozen=True, slots=True)
class TranscriptionProgress:
    """Progress notification emitted during offline/streaming AMT."""

    stage: str
    progress_0_1: float
    message: str


ProgressCallback = Callable[[TranscriptionProgress], None]


@dataclass(slots=True)
class TranscriptionOptions:
    """Per-run transcription tuning & conditioning parameters."""

    run_id: str | None = None
    a4_hz_override: float | None = None
    pitch_norm_threshold_cents: float = 8.0
    onset_threshold: float = 0.5
    frame_threshold: float = 0.3
    min_note_duration_ms: float = 40.0
    allow_fallback: bool = False
    arrangement_mode: str = "solo_piano"
    extra: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True, slots=True)
class ProviderInfo:
    """Discoverable metadata about a registered AMT provider."""

    id: str
    display_name: str
    version: str
    license_id: str
    commercial_clean: bool
    capabilities: list[str]
    available: bool
    weights_cached: bool
    status_reason: str | None = None
    execution_providers: list[str] = field(default_factory=list)
    is_remote: bool = False

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass(slots=True)
class TranscriptionRunResult:
    """Wrapper returning canonical Layer 1 output plus wall-clock benchmark metrics."""

    performance: PerformanceTranscription
    audio_duration_ms: float
    elapsed_sec: float
    real_time_factor: float
    detected_a4_hz: float
    cents_offset_from_440: float
    pitch_normalized: bool
    requested_provider_id: str
    actual_provider_id: str
    arrangement_metadata: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        metrics: dict[str, Any] = {
            "audioDurationMs": round(self.audio_duration_ms, 2),
            "elapsedSec": round(self.elapsed_sec, 4),
            "realTimeFactor": round(self.real_time_factor, 4),
            "detectedA4Hz": self.detected_a4_hz,
            "centsOffsetFrom440": self.cents_offset_from_440,
            "pitchNormalized": self.pitch_normalized,
            "requestedProviderId": self.requested_provider_id,
            "actualProviderId": self.actual_provider_id,
            "noteCount": len(self.performance.notes),
            "pedalEventCount": len(self.performance.pedal_events),
            "beatCount": len(self.performance.raw_beats),
        }
        if self.arrangement_metadata:
            metrics.update(self.arrangement_metadata)
        return {
            "performance": self.performance.model_dump(by_alias=True, exclude_none=True),
            "metrics": metrics,
        }


@runtime_checkable
class TranscriptionProvider(Protocol):
    """Stage 1 pluggable AMT provider contract."""

    id: str
    display_name: str
    version: str
    capabilities: set[str]

    def get_info(self) -> ProviderInfo: ...

    def is_available(self) -> bool: ...

    def transcribe(
        self,
        audio_path: Path,
        options: TranscriptionOptions | None = None,
        progress_cb: ProgressCallback | None = None,
    ) -> PerformanceTranscription: ...


def compute_audio_file_hash(audio_path: Path) -> str:
    """Compute a stable SHA-256 timeline hash for an input audio file."""
    h = hashlib.sha256()
    with Path(audio_path).open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def make_run_id(provider_id: str) -> str:
    short = uuid.uuid4().hex[:8]
    clean = provider_id.replace("-", "_")
    return f"run_{clean}_{short}"


def utc_now_iso() -> str:
    return datetime.now(UTC).isoformat()


def compute_low_confidence_regions(
    notes: list[PerformanceNote],
    threshold: float = 0.55,
    merge_gap_ms: float = 500.0,
) -> list[TimeRangeMs]:
    """Group low-confidence notes into contiguous audit regions for the Studio UI."""
    low = sorted(
        (
            (
                n.onset_ms,
                max(n.offset_ms, n.onset_ms + 50.0),
                min(n.onset_confidence, n.frame_confidence),
            )
            for n in notes
            if min(n.onset_confidence, n.frame_confidence) < threshold
        ),
        key=lambda x: x[0],
    )
    if not low:
        return []

    merged: list[list[Any]] = [[low[0][0], low[0][1], [low[0][2]]]]
    for start, end, conf in low[1:]:
        if start <= merged[-1][1] + merge_gap_ms:
            merged[-1][1] = max(merged[-1][1], end)
            merged[-1][2].append(conf)
        else:
            merged.append([start, end, [conf]])

    return [
        TimeRangeMs(
            start_ms=round(s, 2),
            end_ms=round(e, 2),
            reason="low_note_confidence",
            mean_confidence=round(sum(confs) / len(confs), 3),
        )
        for s, e, confs in merged
    ]


def select_onnx_execution_providers(prefer_gpu: bool = True) -> list[str]:
    """Return ordered ONNX Runtime execution providers available on this host.

    Defaults to GPU providers when present (CUDA, CoreML, DirectML, ROCm) and
    always falls back cleanly to CPUExecutionProvider (AVX-512 / AVX2 / NEON).
    """
    try:
        import onnxruntime as ort  # type: ignore[import-untyped]

        available = set(ort.get_available_providers())
    except Exception:
        return []

    priority = (
        [
            "CUDAExecutionProvider",
            "CoreMLExecutionProvider",
            "DmlExecutionProvider",
            "ROCMExecutionProvider",
            "OpenVINOExecutionProvider",
            "CPUExecutionProvider",
        ]
        if prefer_gpu
        else ["OpenVINOExecutionProvider", "CPUExecutionProvider"]
    )
    ordered = [ep for ep in priority if ep in available]
    if not ordered and "CPUExecutionProvider" in available:
        ordered = ["CPUExecutionProvider"]
    return ordered


def create_onnx_session_options(intra_op_threads: int | None = None) -> Any:
    """Create CPU-tuned ONNX Runtime SessionOptions for workstation AVX-512 hosts."""
    import onnxruntime as ort  # type: ignore[import-untyped]

    opts = ort.SessionOptions()
    opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    cpu_count = os.cpu_count() or 4
    # Physical cores (~half of SMT threads) avoid cache thrashing on AVX-512 workloads
    default_threads = max(1, min(12, cpu_count // 2 if cpu_count >= 8 else cpu_count))
    opts.intra_op_num_threads = intra_op_threads or default_threads
    opts.inter_op_num_threads = 1
    opts.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    return opts


class TranscriptionProviderRegistry:
    """Central registry for local and remote AMT providers with optional fallback."""

    FALLBACK_ORDER: tuple[str, ...] = (
        "local_transkun_v2",
        "local_basic_pitch",
        "local_spectral_baseline",
    )

    def __init__(self) -> None:
        self._providers: dict[str, TranscriptionProvider] = {}

    def register(self, provider: TranscriptionProvider) -> None:
        self._providers[provider.id] = provider

    def get(self, provider_id: str) -> TranscriptionProvider:
        if provider_id not in self._providers:
            known = ", ".join(sorted(self._providers))
            raise KeyError(f"Unknown transcription provider {provider_id!r}. Registered: {known}")
        return self._providers[provider_id]

    def list_providers(self) -> list[ProviderInfo]:
        return [p.get_info() for p in self._providers.values()]

    def resolve_provider(
        self,
        provider_id: str | None = "local_transkun_v2",
        allow_fallback: bool = True,
    ) -> TranscriptionProvider:
        """Resolve requested provider, optionally falling back to an available local provider."""
        target_id = (
            "local_transkun_v2"
            if not provider_id or provider_id == "auto"
            else provider_id
        )
        provider = self.get(target_id)
        if provider.is_available():
            return provider
        if not allow_fallback:
            info = provider.get_info()
            raise RuntimeError(
                f"Provider {target_id!r} is unavailable: "
                f"{info.status_reason or 'missing weights/config'}"
            )
        for candidate_id in self.FALLBACK_ORDER:
            if candidate_id in self._providers and self._providers[candidate_id].is_available():
                return self._providers[candidate_id]
        raise RuntimeError("No transcription providers are currently available.")

    def transcribe(
        self,
        audio_path: Path,
        provider_id: str | None = "local_transkun_v2",
        options: TranscriptionOptions | None = None,
        progress_cb: ProgressCallback | None = None,
    ) -> TranscriptionRunResult:
        """Execute end-to-end transcription and attach wall-clock RTF metrics."""
        from rubato.audio.importer import load_audio_file
        from rubato.audio.tuning import estimate_a4_tuning

        requested_id = (
            "local_transkun_v2"
            if not provider_id or provider_id == "auto"
            else provider_id
        )
        opts = options or TranscriptionOptions()
        if opts.arrangement_mode == "band_piano_reduction":
            from .arrangement import transcribe_band_arrangement

            return transcribe_band_arrangement(
                Path(audio_path),
                self,
                opts,
                requested_provider_id=provider_id,
                progress_cb=progress_cb,
            )

        provider = self.resolve_provider(requested_id, allow_fallback=opts.allow_fallback)

        samples, sr = load_audio_file(Path(audio_path))
        audio_duration_ms = (samples.shape[0] / float(sr)) * 1000.0 if sr > 0 else 0.0
        tuning = estimate_a4_tuning(samples, sr)

        t0 = time.perf_counter()
        perf = provider.transcribe(Path(audio_path), options=opts, progress_cb=progress_cb)
        elapsed = time.perf_counter() - t0
        rtf = elapsed / max(audio_duration_ms / 1000.0, 1e-6)

        pitch_norm = (
            abs(tuning.cents_offset_from_440) > opts.pitch_norm_threshold_cents
            and tuning.confidence >= 0.25
        ) or (opts.a4_hz_override is not None and abs(opts.a4_hz_override - 440.0) > 0.2)

        return TranscriptionRunResult(
            performance=perf,
            audio_duration_ms=audio_duration_ms,
            elapsed_sec=elapsed,
            real_time_factor=rtf,
            detected_a4_hz=tuning.detected_a4_hz,
            cents_offset_from_440=tuning.cents_offset_from_440,
            pitch_normalized=pitch_norm,
            requested_provider_id=requested_id,
            actual_provider_id=provider.id,
        )


__all__ = [
    "PedalControlEvent",
    "PerformanceData",
    "PerformanceNote",
    "PerformanceTranscription",
    "ProgressCallback",
    "ProviderInfo",
    "RawBeatDetection",
    "TimeRangeMs",
    "TranscriptionOptions",
    "TranscriptionProgress",
    "TranscriptionProvider",
    "TranscriptionProviderRegistry",
    "TranscriptionRunResult",
    "compute_audio_file_hash",
    "compute_low_confidence_regions",
    "create_onnx_session_options",
    "make_run_id",
    "select_onnx_execution_providers",
    "utc_now_iso",
]
