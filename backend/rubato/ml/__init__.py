"""Rubato Stage 1 pluggable polyphonic piano AMT engine & model weight manager."""

from .arrangement import reduce_to_playable_piano, transcribe_band_arrangement
from .base import (
    PedalControlEvent,
    PerformanceData,
    PerformanceNote,
    PerformanceTranscription,
    ProgressCallback,
    ProviderInfo,
    RawBeatDetection,
    TimeRangeMs,
    TranscriptionOptions,
    TranscriptionProgress,
    TranscriptionProvider,
    TranscriptionProviderRegistry,
    TranscriptionRunResult,
    compute_audio_file_hash,
    compute_low_confidence_regions,
    create_onnx_session_options,
    make_run_id,
    select_onnx_execution_providers,
    utc_now_iso,
)
from .providers import (
    BasicPitchProvider,
    RemoteHttpTranscriptionProvider,
    RemoteTranscriptionConfig,
    SpectralBaselineProvider,
    TranskunV2Provider,
    decode_basic_pitch_outputs,
    decode_transkun_posteriors,
    export_transkun_to_onnx,
)
from .stems import SeparatedStems, is_demucs_available, separate_band_stems
from .weights import (
    DEFAULT_MODEL_ARTIFACTS,
    ModelArtifactSpec,
    ModelArtifactStatus,
    ModelWeightManager,
    compute_sha256,
    get_weight_manager,
    verify_sha256,
)

_default_registry: TranscriptionProviderRegistry | None = None


def build_default_registry(
    weight_manager: ModelWeightManager | None = None,
) -> TranscriptionProviderRegistry:
    """Create a fresh provider registry with all built-in local & remote providers."""
    wm = weight_manager or get_weight_manager()
    reg = TranscriptionProviderRegistry()
    reg.register(TranskunV2Provider(weight_manager=wm))
    reg.register(BasicPitchProvider(weight_manager=wm))
    reg.register(SpectralBaselineProvider())
    reg.register(RemoteHttpTranscriptionProvider())
    return reg


def get_provider_registry() -> TranscriptionProviderRegistry:
    """Return the singleton transcription provider registry."""
    global _default_registry
    if _default_registry is None:
        _default_registry = build_default_registry()
    return _default_registry


__all__ = [
    "BasicPitchProvider",
    "DEFAULT_MODEL_ARTIFACTS",
    "ModelArtifactSpec",
    "ModelArtifactStatus",
    "ModelWeightManager",
    "PedalControlEvent",
    "PerformanceData",
    "PerformanceNote",
    "PerformanceTranscription",
    "ProgressCallback",
    "ProviderInfo",
    "RawBeatDetection",
    "RemoteHttpTranscriptionProvider",
    "RemoteTranscriptionConfig",
    "SeparatedStems",
    "SpectralBaselineProvider",
    "TimeRangeMs",
    "TranscriptionOptions",
    "TranscriptionProgress",
    "TranscriptionProvider",
    "TranscriptionProviderRegistry",
    "TranscriptionRunResult",
    "TranskunV2Provider",
    "build_default_registry",
    "compute_audio_file_hash",
    "compute_low_confidence_regions",
    "compute_sha256",
    "create_onnx_session_options",
    "decode_basic_pitch_outputs",
    "decode_transkun_posteriors",
    "export_transkun_to_onnx",
    "get_provider_registry",
    "get_weight_manager",
    "is_demucs_available",
    "make_run_id",
    "reduce_to_playable_piano",
    "select_onnx_execution_providers",
    "separate_band_stems",
    "transcribe_band_arrangement",
    "utc_now_iso",
    "verify_sha256",
]
