"""Remote HTTP / Tailscale GPU AMT transcription provider.

Enables optional offload of Stage 1 polyphonic piano transcription to a
dedicated GPU workstation on the user's LAN or Tailscale tailnet (for example,
``http://gpu-host:8421`` or ``https://gpu-host.tailnet.ts.net``) while
keeping 100% of core Rubato operation offline by default.

Expected remote server endpoints (identical to Rubato's own ``/api/ml`` router!):
  - ``GET  {base_url}/api/ml/providers`` (or ``/api/health``) for health checks
  - ``POST {base_url}/api/ml/transcribe`` accepting multipart audio + form fields
    and returning a canonical Layer 1 ``PerformanceTranscription`` JSON payload.
"""

from __future__ import annotations

import os
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

from rubato.ml.base import (
    PerformanceTranscription,
    ProgressCallback,
    ProviderInfo,
    TranscriptionOptions,
    TranscriptionProgress,
)


@dataclass(slots=True)
class RemoteTranscriptionConfig:
    """Connection settings for a remote LAN / Tailscale AMT inference host."""

    base_url: str | None = None
    bearer_token: str | None = None
    remote_provider_id: str = "local_transkun_v2"
    timeout_sec: float = 300.0
    verify_tls: bool = True

    @classmethod
    def from_env(cls) -> RemoteTranscriptionConfig:
        url = os.environ.get("RUBATO_REMOTE_AMT_URL") or None
        token = os.environ.get("RUBATO_REMOTE_AMT_TOKEN") or None
        remote_pid = os.environ.get("RUBATO_REMOTE_AMT_PROVIDER", "local_transkun_v2")
        return cls(
            base_url=url.rstrip("/") if url else None,
            bearer_token=token,
            remote_provider_id=remote_pid,
        )

    def to_public_dict(self) -> dict[str, Any]:
        d = asdict(self)
        d["has_bearer_token"] = bool(self.bearer_token)
        d["bearer_token"] = None  # Never leak secret tokens over status APIs
        return d


class RemoteHttpTranscriptionProvider:
    """Pluggable remote HTTP/Tailscale GPU transcription provider."""

    id: str = "remote_http"
    display_name: str = "Remote GPU Server (LAN / Tailscale HTTP)"
    version: str = "1.0.0"
    capabilities: set[str] = {"onset", "offset", "velocity", "pedal", "remote_gpu"}

    def __init__(
        self,
        config: RemoteTranscriptionConfig | None = None,
        transport: Any | None = None,
    ) -> None:
        self.config = config or RemoteTranscriptionConfig.from_env()
        self._transport = transport  # Optional httpx.BaseTransport for deterministic unit tests

    def configure(
        self,
        base_url: str | None,
        bearer_token: str | None = None,
        remote_provider_id: str = "local_transkun_v2",
        timeout_sec: float = 300.0,
        verify_tls: bool = True,
    ) -> RemoteTranscriptionConfig:
        self.config = RemoteTranscriptionConfig(
            base_url=base_url.rstrip("/") if base_url else None,
            bearer_token=bearer_token,
            remote_provider_id=remote_provider_id,
            timeout_sec=timeout_sec,
            verify_tls=verify_tls,
        )
        return self.config

    def is_available(self) -> bool:
        return bool(self.config.base_url)

    def get_info(self) -> ProviderInfo:
        configured = self.is_available()
        reason = (
            None
            if configured
            else (
                "Remote AMT base_url is not configured "
                "(set RUBATO_REMOTE_AMT_URL or configure in Settings)."
            )
        )
        return ProviderInfo(
            id=self.id,
            display_name=self.display_name,
            version=self.version,
            license_id="Remote Inference Transport (MIT)",
            commercial_clean=True,
            capabilities=sorted(self.capabilities),
            available=configured,
            weights_cached=configured,
            status_reason=reason,
            execution_providers=[f"HTTP({self.config.base_url})"] if configured else [],
            is_remote=True,
        )

    def _headers(self) -> dict[str, str]:
        headers = {"Accept": "application/json"}
        if self.config.bearer_token:
            headers["Authorization"] = f"Bearer {self.config.bearer_token}"
        return headers

    def _client_kwargs(self) -> dict[str, Any]:
        kwargs: dict[str, Any] = {
            "timeout": self.config.timeout_sec,
            "verify": self.config.verify_tls,
            "headers": self._headers(),
        }
        if self._transport is not None:
            kwargs["transport"] = self._transport
        return kwargs

    def health_check(self) -> dict[str, Any]:
        """Probe the configured remote Tailscale/LAN inference server."""
        if not self.config.base_url:
            return {"ok": False, "reason": "base_url not configured"}
        import httpx

        url = f"{self.config.base_url}/api/ml/providers"
        try:
            with httpx.Client(**self._client_kwargs()) as client:
                resp = client.get(url)
                resp.raise_for_status()
                return {"ok": True, "status_code": resp.status_code, "payload": resp.json()}
        except Exception as exc:
            return {"ok": False, "reason": str(exc)}

    def transcribe(
        self,
        audio_path: Path,
        options: TranscriptionOptions | None = None,
        progress_cb: ProgressCallback | None = None,
    ) -> PerformanceTranscription:
        if not self.config.base_url:
            raise RuntimeError(
                "Remote HTTP transcription provider requires a configured base_url "
                "(e.g. http://gpu-host.tailnet.ts.net:8421)."
            )

        import httpx

        opts = options or TranscriptionOptions()
        src = Path(audio_path)
        if not src.is_file():
            raise FileNotFoundError(f"Audio file not found: {src}")

        if progress_cb:
            progress_cb(
                TranscriptionProgress(
                    "upload", 0.15, f"Uploading {src.name} to {self.config.base_url}"
                )
            )

        endpoint = f"{self.config.base_url}/api/ml/transcribe"
        form_data: dict[str, str] = {
            "provider_id": self.config.remote_provider_id,
            "onset_threshold": str(opts.onset_threshold),
            "frame_threshold": str(opts.frame_threshold),
            "min_note_duration_ms": str(opts.min_note_duration_ms),
            "pitch_norm_threshold_cents": str(opts.pitch_norm_threshold_cents),
            "allow_fallback": "true" if opts.allow_fallback else "false",
        }
        if opts.a4_hz_override is not None:
            form_data["a4_hz_override"] = str(opts.a4_hz_override)
        if opts.run_id is not None:
            form_data["run_id"] = opts.run_id

        with src.open("rb") as f, httpx.Client(**self._client_kwargs()) as client:
            files = {"file": (src.name, f, "application/octet-stream")}
            resp = client.post(endpoint, data=form_data, files=files)
            resp.raise_for_status()
            payload = resp.json()

        if progress_cb:
            progress_cb(TranscriptionProgress("validate", 0.9, "Validating Layer 1 response"))

        perf_dict = payload.get("performance", payload)
        perf = PerformanceTranscription.model_validate(perf_dict)

        if progress_cb:
            progress_cb(
                TranscriptionProgress("complete", 1.0, f"Received {len(perf.notes)} remote notes")
            )
        return perf
