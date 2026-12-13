"""Rubato Optional Stage 3 Pluggable LLM / Multimodal Musicality Copilot."""

from .patch_validator import (
    ALLOWED_COMMAND_TYPES,
    ALLOWED_SCOPES,
    PatchValidationResult,
    extract_json_payload,
    validate_copilot_response,
)
from .providers import (
    CopilotDisabledError,
    CopilotRuntimeState,
    MusicalityCopilotClient,
    build_symbolic_score_context,
    generate_offline_mock_suggestions,
    get_copilot_client,
)

__all__ = [
    "ALLOWED_COMMAND_TYPES",
    "ALLOWED_SCOPES",
    "CopilotDisabledError",
    "CopilotRuntimeState",
    "MusicalityCopilotClient",
    "PatchValidationResult",
    "build_symbolic_score_context",
    "extract_json_payload",
    "generate_offline_mock_suggestions",
    "get_copilot_client",
    "validate_copilot_response",
]
