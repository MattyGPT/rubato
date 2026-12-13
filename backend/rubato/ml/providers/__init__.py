"""Built-in Stage 1 polyphonic piano transcription providers."""

from .basic_pitch import BasicPitchProvider, decode_basic_pitch_outputs
from .remote_http import RemoteHttpTranscriptionProvider, RemoteTranscriptionConfig
from .spectral_baseline import SpectralBaselineProvider
from .transkun_v2 import (
    TranskunV2Provider,
    decode_transkun_posteriors,
    export_transkun_to_onnx,
)

__all__ = [
    "BasicPitchProvider",
    "RemoteHttpTranscriptionProvider",
    "RemoteTranscriptionConfig",
    "SpectralBaselineProvider",
    "TranskunV2Provider",
    "decode_basic_pitch_outputs",
    "decode_transkun_posteriors",
    "export_transkun_to_onnx",
]
