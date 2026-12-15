"""Rubato Optional Stage 3 Pluggable LLM / Multimodal Musicality Copilot."""

from .patch_validator import (
    ALLOWED_COMMAND_TYPES,
    ALLOWED_SCOPES,
    SCOPE_ALIASES,
    PatchValidationResult,
    extract_json_payload,
    normalize_scope,
    validate_copilot_response,
)
from .providers import (
    COPILOT_MAX_OUTPUT_TOKENS,
    CopilotDisabledError,
    CopilotRuntimeState,
    MusicalityCopilotClient,
    build_symbolic_score_context,
    generate_offline_mock_suggestions,
    get_copilot_client,
    parse_prompt_measure_range,
    parse_prompt_requested_count,
)

__all__ = [
    "ALLOWED_COMMAND_TYPES",
    "ALLOWED_SCOPES",
    "COPILOT_MAX_OUTPUT_TOKENS",
    "SCOPE_ALIASES",
    "CopilotDisabledError",
    "CopilotRuntimeState",
    "MusicalityCopilotClient",
    "PatchValidationResult",
    "build_symbolic_score_context",
    "extract_json_payload",
    "generate_offline_mock_suggestions",
    "get_copilot_client",
    "normalize_scope",
    "parse_prompt_measure_range",
    "parse_prompt_requested_count",
    "validate_copilot_response",
]
