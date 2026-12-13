"""Runtime configuration for the Rubato local backend engine."""

from __future__ import annotations

import os
import secrets
from dataclasses import dataclass, field
from pathlib import Path

from rubato.schema import CopilotSettings, TranscriptionProviderSettings
from rubato.storage import default_data_dir

DEFAULT_CORS_ORIGINS = [
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "http://localhost:4173",
    "http://127.0.0.1:4173",
    "http://localhost:3000",
    "http://127.0.0.1:3000",
]


def _env_bool(name: str, default: bool = False) -> bool:
    raw = os.environ.get(name)
    if raw is None:
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


@dataclass
class RubatoSettings:
    """Configuration for Rubato FastAPI server, storage, auth, and providers."""

    data_dir: Path = field(default_factory=default_data_dir)
    auth_enabled: bool = True
    auth_token: str = field(default_factory=lambda: secrets.token_urlsafe(32))
    seed_sample: bool = True
    cors_origins: list[str] = field(default_factory=lambda: list(DEFAULT_CORS_ORIGINS))
    host: str = "127.0.0.1"
    port: int = 8765
    copilot: CopilotSettings = field(default_factory=CopilotSettings)
    transcription: TranscriptionProviderSettings = field(
        default_factory=TranscriptionProviderSettings
    )

    @classmethod
    def from_env(cls) -> RubatoSettings:
        """Build settings from environment variables with secure local-first defaults."""
        disable_auth = _env_bool("RUBATO_DISABLE_AUTH", default=False)
        env_token = os.environ.get("RUBATO_AUTH_TOKEN")
        token = env_token if env_token else secrets.token_urlsafe(32)

        cors_raw = os.environ.get("RUBATO_CORS_ORIGINS")
        cors_origins = (
            [o.strip() for o in cors_raw.split(",") if o.strip()]
            if cors_raw
            else list(DEFAULT_CORS_ORIGINS)
        )

        # Optional Stage 3 Copilot (disabled by default)
        copilot_enabled = _env_bool("RUBATO_COPILOT_ENABLED", default=False)
        copilot_provider = os.environ.get("RUBATO_COPILOT_PROVIDER", "disabled")
        copilot_endpoint = os.environ.get("RUBATO_COPILOT_ENDPOINT_URL")
        copilot_model = os.environ.get("RUBATO_COPILOT_MODEL")
        copilot = CopilotSettings(
            enabled=copilot_enabled,
            provider=copilot_provider if copilot_enabled else "disabled",  # type: ignore[arg-type]
            endpoint_url=copilot_endpoint,
            model=copilot_model,
            is_remote_tailscale_or_lan=bool(
                copilot_endpoint
                and not (
                    "127.0.0.1" in copilot_endpoint or "localhost" in copilot_endpoint
                )
            ),
        )

        transcription = TranscriptionProviderSettings(
            active_provider=os.environ.get("RUBATO_AMT_PROVIDER", "local_transkun_v2"),  # type: ignore[arg-type]
            remote_endpoint_url=os.environ.get("RUBATO_AMT_REMOTE_URL"),
        )

        return cls(
            data_dir=default_data_dir(),
            auth_enabled=not disable_auth,
            auth_token=token,
            seed_sample=_env_bool("RUBATO_SEED_SAMPLE", default=True),
            cors_origins=cors_origins,
            host=os.environ.get("RUBATO_HOST", "127.0.0.1"),
            port=int(os.environ.get("RUBATO_PORT", "8765")),
            copilot=copilot,
            transcription=transcription,
        )
