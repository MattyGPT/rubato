"""Optional Stage 3 Pluggable LLM / Multimodal Musicality Copilot Providers.

Strictly DISABLED by default (``enabled=False``, ``provider="disabled"``) so
100% of Rubato's core features run offline with zero network calls unless the
user explicitly opts in and triggers a Copilot action.

First-class supported providers:
  - ``ollama``: Local or remote LAN / Tailscale Ollama server
    (e.g. ``http://127.0.0.1:11434`` or ``http://gpu-host.tailnet.ts.net:11434``)
  - ``openai_compatible``: Local or remote LAN / Tailscale OpenAI-compatible server
    (vLLM, llama.cpp, LM Studio, Ollama ``/v1``, e.g. ``http://gpu-host.tailnet.ts.net:11434/v1``)
  - ``gemini``: Google Gemini API (symbolic JSON + optional base64 audio excerpt
    multimodal input when ``allow_audio_excerpts=True``!)
  - ``anthropic``: Anthropic Claude Messages API
  - ``openai``: OpenAI Chat Completions API
"""

from __future__ import annotations

import base64
import io
import json
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import httpx
import numpy as np
import soundfile as sf
import soxr

from rubato.schema import (
    CopilotSettings,
    CopilotSuggestion,
    MusicalityInterpretation,
    ScoreDocument,
)

from .patch_validator import ALLOWED_SCOPES, PatchValidationResult, validate_copilot_response

SYSTEM_PROMPT = """You are Rubato's Optional Musicality Copilot, an expert concert pianist,
orchestrator, and music engraver (Behind Bars standard).

You receive a compact JSON summary of a transcribed piano score and optionally a user request.
Respond ONLY with a valid JSON object matching this exact schema:
{
  "suggestions": [
    {
      "scope": "tempo_text" | "chords" | "expression" | "slurs"
               | "hand_split" | "cleanup" | "meter_key",
      "title": "Short summary (max 80 chars)",
      "rationale": "Concise musical justification",
      "startMeasure": 1,
      "endMeasure": 4,
      "commands": [
        {
          "commandType": "update_metadata" | "add_spanner" | "move_note_staff"
                         | "modify_note_pitch" | "set_measure_key_signature"
                         | "set_measure_time_signature" | "apply_copilot_patch",
          "description": "Human-readable change",
          "payload": { ... }
        }
      ]
    }
  ]
}

Rules:
- Emit ONLY non-destructive reviewable diff patches.
- Never invent noteIds not present in the provided score summary.
- Keep startMeasure and endMeasure strictly within the score's measure range.
- For set_measure_key_signature: payload is
  {"measureNumber": int, "keySignature": {"fifths": -7..7, "mode": "major"|"minor"}}.
- For set_measure_time_signature: payload is
  {"measureNumber": int, "timeSignature": {"numerator": 1..32, "denominator": 1|2|4|8|16|32}}.
- For apply_copilot_patch, payload.op must be one of:
  set_tempo_text, set_chord_symbol, refine_chord_symbol,
  add_dynamic, add_articulation, add_slur, add_pedal, set_pedal_style,
  set_character_direction.
  - add_dynamic: {"op": "add_dynamic", "measure": int,
    "marking": "ppp"|"pp"|"p"|"mp"|"mf"|"f"|"ff"|"fff"|"sfz"|"fp"|"rfz"}
  - add_pedal: {"op": "add_pedal", "startMeasure": int, "endMeasure": int,
    "pedalStyle": "pedstar"|"line"|"altpedstar"}
  - set_pedal_style: {"op": "set_pedal_style",
    "pedalStyle": "pedstar"|"line"|"altpedstar", "applyToAll": bool,
    "startMeasure": int (optional), "endMeasure": int (optional)}
- Keep output concise: return 2 to 4 high-impact suggestions (at most 8 commands total).
"""


class CopilotDisabledError(RuntimeError):
    """Raised when a Copilot action is called while Copilot is disabled."""


@dataclass(slots=True)
class CopilotRuntimeState:
    """Mutable runtime Copilot config (defaults strictly to disabled/offline)."""

    settings: CopilotSettings
    runtime_api_key: str | None = None

    def resolve_api_key(self) -> str | None:
        if self.runtime_api_key:
            return self.runtime_api_key
        if self.settings.api_key_env_var:
            return os.environ.get(self.settings.api_key_env_var)
        defaults = {
            "gemini": "GEMINI_API_KEY",
            "anthropic": "ANTHROPIC_API_KEY",
            "openai": "OPENAI_API_KEY",
            "openai_compatible": "RUBATO_COPILOT_API_KEY",
            "ollama": "RUBATO_COPILOT_API_KEY",
        }
        env_name = defaults.get(self.settings.provider)
        return os.environ.get(env_name) if env_name else None

    def to_public_dict(self) -> dict[str, Any]:
        return {
            "settings": self.settings.model_dump(by_alias=True),
            "hasApiKey": bool(self.resolve_api_key()),
        }


def build_symbolic_score_context(
    score: ScoreDocument,
    musicality: MusicalityInterpretation | None = None,
    max_measures: int = 24,
) -> dict[str, Any]:
    """Build a compact symbolic JSON representation of the score for LLM context."""
    dur_short = {
        "whole": "w",
        "half": "h",
        "quarter": "q",
        "eighth": "8",
        "16th": "16",
        "32nd": "32",
    }
    measures_summary: list[dict[str, Any]] = []
    for m in score.measures[:max_measures]:
        rh_notes = [n for n in m.notes if n.staff == 1][:12]
        lh_notes = [n for n in m.notes if n.staff == 2][:12]

        def _fmt(n: Any) -> str:
            acc = {-2: "bb", -1: "b", 0: "", 1: "#", 2: "##"}[n.pitch.alter]
            d = dur_short.get(n.notated_duration, n.notated_duration)
            pitch = f"{n.pitch.step}{acc}{n.pitch.octave}"
            return f"{n.note_id}:{pitch}@{n.onset_tick}/{d}/v{n.playback_velocity}"

        entry: dict[str, Any] = {
            "m": m.measure_number,
            "rh": [_fmt(n) for n in rh_notes],
            "lh": [_fmt(n) for n in lh_notes],
        }
        if m.chord_symbols:
            entry["chords"] = [c.text for c in m.chord_symbols]
        if m.dynamics:
            entry["dyn"] = [d.marking for d in m.dynamics]
        measures_summary.append(entry)

    first_m = score.measures[0] if score.measures else None
    ctx: dict[str, Any] = {
        "title": score.metadata.title,
        "tempoText": score.metadata.tempo_text,
        "measureCount": len(score.measures),
        "keySignature": first_m.key_signature.model_dump(by_alias=True)
        if first_m and first_m.key_signature
        else None,
        "timeSignature": first_m.time_signature.model_dump(by_alias=True)
        if first_m and first_m.time_signature
        else None,
        "nominalBpm": musicality.tempo_map.nominal_bpm if musicality else None,
        "noteFormat": "noteId:pitch@tick/dur/vVel",
        "measures": measures_summary,
    }
    return ctx


def _build_user_prompt(
    score_ctx: dict[str, Any],
    user_prompt: str | None,
    allowed_scopes: set[str],
    preserve_played_pitches: bool = True,
) -> str:
    task = (
        user_prompt.strip()
        if user_prompt and user_prompt.strip()
        else (
            "Polish the musicality of this piano transcription: suggest an idiomatic "
            "tempo/character expression, refine chord symbols where helpful, and propose "
            "tasteful phrasing slurs or dynamic nuance."
        )
    )
    pitch_rule = (
        "CRITICAL CONSTRAINT (preservePlayedPitches=true): NEVER alter the sounding MIDI piano "
        "key of any note the pianist played (protect all intentional chromatic, natural, blue, "
        "and jazz notes). You may ONLY use modify_note_pitch for enharmonic respelling of the "
        "exact same piano key (e.g., F#4 <-> Gb4).\n"
        if preserve_played_pitches
        else "Pitch edits are permitted when musically justified (preservePlayedPitches=false).\n"
    )
    return (
        f"Allowed scopes: {sorted(allowed_scopes)}\n"
        f"{pitch_rule}"
        f"User instruction: {task}\n\n"
        f"Score summary JSON:\n{json.dumps(score_ctx, separators=(',', ':'))}"
    )


def _encode_audio_excerpt_b64(
    audio_path: Path,
    max_bytes: int = 2 * 1024 * 1024,
    max_seconds: float = 20.0,
) -> tuple[str, str] | None:
    """Read and base64-encode a valid, bounded audio excerpt for multimodal Gemini calls.

    Files within ``max_bytes`` are sent intact. Larger recordings are decoded cleanly to
    a valid 20-second mono 16 kHz FLAC clip in memory (never raw mid-frame truncation).
    """
    if not audio_path.is_file():
        return None
    file_size = audio_path.stat().st_size
    if file_size == 0:
        return None

    suffix = audio_path.suffix.lower()
    mime = {
        ".flac": "audio/flac",
        ".wav": "audio/wav",
        ".mp3": "audio/mpeg",
        ".ogg": "audio/ogg",
        ".m4a": "audio/mp4",
    }.get(suffix, "audio/flac")

    if file_size <= max_bytes:
        raw = audio_path.read_bytes()
        return mime, base64.b64encode(raw).decode("ascii")

    try:
        with sf.SoundFile(str(audio_path), mode="r") as f:
            sr = int(f.samplerate)
            frames_to_read = max(1, int(round(max_seconds * sr)))
            samples = f.read(frames=frames_to_read, dtype="float32", always_2d=True)
        if samples.shape[0] == 0:
            return None
        mono = (
            np.mean(samples, axis=1, dtype=np.float32)
            if samples.shape[1] > 1
            else samples[:, 0]
        )
        target_sr = 16000
        if sr != target_sr:
            mono = soxr.resample(
                mono,
                in_rate=float(sr),
                out_rate=float(target_sr),
                quality="HQ",
            ).astype(np.float32)
        buf = io.BytesIO()
        sf.write(buf, mono, target_sr, format="FLAC", subtype="PCM_16")
        encoded_bytes = buf.getvalue()
        return "audio/flac", base64.b64encode(encoded_bytes).decode("ascii")
    except Exception:
        return None


class MusicalityCopilotClient:
    """Unified pluggable Stage 3 Copilot client (strictly offline when disabled)."""

    def __init__(
        self,
        state: CopilotRuntimeState | None = None,
        transport: httpx.BaseTransport | None = None,
    ) -> None:
        self.state = state or CopilotRuntimeState(settings=CopilotSettings())
        self._transport = transport

    def _client(self, timeout: float | None = None) -> httpx.Client:
        effective_read = timeout if timeout is not None else self.state.settings.timeout_seconds
        read_timeout = float(effective_read)
        kwargs: dict[str, Any] = {
            "timeout": httpx.Timeout(
                connect=8.0,
                read=read_timeout,
                write=15.0,
                pool=8.0,
            ),
        }
        if self._transport is not None:
            kwargs["transport"] = self._transport
        return httpx.Client(**kwargs)

    def _ensure_enabled(self) -> CopilotSettings:
        cfg = self.state.settings
        if not cfg.enabled or cfg.provider == "disabled":
            raise CopilotDisabledError(
                "Musicality Copilot is disabled (100% offline mode). "
                "Enable a provider in Settings before invoking Copilot."
            )
        return cfg

    def test_connection(self) -> dict[str, Any]:
        """Verify reachability of the configured LLM endpoint (zero calls if disabled)."""
        cfg = self.state.settings
        if not cfg.enabled or cfg.provider == "disabled":
            return {
                "ok": False,
                "provider": "disabled",
                "message": "Copilot is disabled (offline mode). No network calls were made.",
            }

        api_key = self.state.resolve_api_key()
        try:
            with self._client(timeout=min(15.0, cfg.timeout_seconds)) as client:
                if cfg.provider == "ollama":
                    base = (cfg.endpoint_url or "http://127.0.0.1:11434").rstrip("/")
                    headers = {"Authorization": f"Bearer {api_key}"} if api_key else {}
                    resp = client.get(f"{base}/api/tags", headers=headers)
                    resp.raise_for_status()
                    models = [
                        m.get("name") for m in resp.json().get("models", []) if isinstance(m, dict)
                    ]
                    return {
                        "ok": True,
                        "provider": "ollama",
                        "endpoint": base,
                        "models": models[:20],
                    }

                if cfg.provider in ("openai_compatible", "openai"):
                    base = (
                        cfg.endpoint_url if cfg.endpoint_url else "https://api.openai.com/v1"
                    ).rstrip("/")
                    headers = {"Authorization": f"Bearer {api_key}"} if api_key else {}
                    resp = client.get(f"{base}/models", headers=headers)
                    resp.raise_for_status()
                    data = resp.json()
                    models = [m.get("id") for m in data.get("data", []) if isinstance(m, dict)]
                    return {
                        "ok": True,
                        "provider": cfg.provider,
                        "endpoint": base,
                        "models": models[:20],
                    }

                if cfg.provider == "gemini":
                    if not api_key:
                        return {
                            "ok": False,
                            "provider": "gemini",
                            "message": "Missing Gemini API key.",
                        }
                    model = cfg.model or "gemini-2.5-flash"
                    base = (
                        cfg.endpoint_url or "https://generativelanguage.googleapis.com/v1beta"
                    ).rstrip("/")
                    resp = client.get(f"{base}/models/{model}", params={"key": api_key})
                    resp.raise_for_status()
                    return {"ok": True, "provider": "gemini", "model": model}

                if cfg.provider == "anthropic":
                    if not api_key:
                        return {
                            "ok": False,
                            "provider": "anthropic",
                            "message": "Missing Anthropic API key.",
                        }
                    base = (cfg.endpoint_url or "https://api.anthropic.com/v1").rstrip("/")
                    resp = client.get(
                        f"{base}/models",
                        headers={"x-api-key": api_key, "anthropic-version": "2023-06-01"},
                    )
                    resp.raise_for_status()
                    return {"ok": True, "provider": "anthropic", "endpoint": base}

                return {"ok": False, "provider": cfg.provider, "message": "Unsupported provider."}
        except Exception as exc:
            return {"ok": False, "provider": cfg.provider, "message": str(exc)}

    def list_models(
        self,
        *,
        provider_override: str | None = None,
        endpoint_override: str | None = None,
    ) -> dict[str, Any]:
        """Discover available models from an Ollama or OpenAI-compatible LAN/Tailscale host.

        Makes zero network calls when Copilot is disabled and no explicit endpoint/provider
        override is requested.
        """
        cfg = self.state.settings
        provider = provider_override or cfg.provider
        if provider == "disabled" or (not cfg.enabled and not provider_override):
            return {
                "ok": False,
                "models": [],
                "detail": "Copilot is disabled (offline mode). No network calls were made.",
            }

        api_key = self.state.resolve_api_key()
        headers = {"Authorization": f"Bearer {api_key}"} if api_key else {}
        try:
            with self._client(timeout=min(8.0, cfg.timeout_seconds)) as client:
                if provider == "ollama":
                    base = (
                        endpoint_override or cfg.endpoint_url or "http://127.0.0.1:11434"
                    ).rstrip("/")
                    resp = client.get(f"{base}/api/tags", headers=headers)
                    resp.raise_for_status()
                    raw_models = resp.json().get("models", [])
                    models = [
                        str(m.get("name"))
                        for m in raw_models
                        if isinstance(m, dict) and m.get("name")
                    ]
                    return {
                        "ok": True,
                        "models": models,
                        "detail": f"Found {len(models)} Ollama model(s) at {base}.",
                    }

                if provider in ("openai_compatible", "openai"):
                    default_base = (
                        "https://api.openai.com/v1"
                        if provider == "openai"
                        else "http://127.0.0.1:11434/v1"
                    )
                    base = (endpoint_override or cfg.endpoint_url or default_base).rstrip("/")
                    resp = client.get(f"{base}/models", headers=headers)
                    resp.raise_for_status()
                    raw_data = resp.json().get("data", [])
                    models = [
                        str(m.get("id"))
                        for m in raw_data
                        if isinstance(m, dict) and m.get("id")
                    ]
                    return {
                        "ok": True,
                        "models": models,
                        "detail": f"Found {len(models)} model(s) at {base}.",
                    }

                return {
                    "ok": False,
                    "models": [],
                    "detail": (
                        f"Model listing is supported for ollama and openai_compatible "
                        f"(got {provider!r})."
                    ),
                }
        except Exception as exc:
            return {
                "ok": False,
                "models": [],
                "detail": f"Failed to fetch models from {provider}: {exc}",
            }

    def _invoke_provider_raw(
        self,
        prompt: str,
        audio_excerpt_path: Path | None = None,
    ) -> str:
        """Execute one provider-specific HTTP request and return raw text response."""
        cfg = self._ensure_enabled()
        api_key = self.state.resolve_api_key()

        with self._client() as client:
            if cfg.provider == "ollama":
                base = (cfg.endpoint_url or "http://127.0.0.1:11434").rstrip("/")
                model = cfg.model or "qwen2.5:14b"
                headers = {"Content-Type": "application/json"}
                if api_key:
                    headers["Authorization"] = f"Bearer {api_key}"
                body = {
                    "model": model,
                    "stream": False,
                    "format": "json",
                    "messages": [
                        {"role": "system", "content": SYSTEM_PROMPT},
                        {"role": "user", "content": prompt},
                    ],
                }
                resp = client.post(f"{base}/api/chat", headers=headers, json=body)
                resp.raise_for_status()
                data = resp.json()
                return str(data.get("message", {}).get("content", ""))

            if cfg.provider in ("openai_compatible", "openai"):
                base = (
                    cfg.endpoint_url if cfg.endpoint_url else "https://api.openai.com/v1"
                ).rstrip("/")
                model = cfg.model or ("gpt-4o-mini" if cfg.provider == "openai" else "qwen2.5:14b")
                headers = {"Content-Type": "application/json"}
                if api_key:
                    headers["Authorization"] = f"Bearer {api_key}"
                body: dict[str, Any] = {
                    "model": model,
                    "temperature": 0.2,
                    "max_tokens": 2048,
                    "response_format": {"type": "json_object"},
                    "messages": [
                        {"role": "system", "content": SYSTEM_PROMPT},
                        {"role": "user", "content": prompt},
                    ],
                }
                if cfg.provider == "openai_compatible":
                    # Avoid unbounded chain-of-thought loops on local reasoning models
                    # (e.g. Qwen3.5 / Qwen4 on llama.cpp / vLLM).
                    body["chat_template_kwargs"] = {"enable_thinking": False}
                resp = client.post(f"{base}/chat/completions", headers=headers, json=body)
                resp.raise_for_status()
                choices = resp.json().get("choices", [])
                return str(choices[0]["message"]["content"]) if choices else ""

            if cfg.provider == "gemini":
                if not api_key:
                    raise RuntimeError("Gemini provider requires an API key (GEMINI_API_KEY).")
                model = cfg.model or "gemini-2.5-flash"
                base = (
                    cfg.endpoint_url or "https://generativelanguage.googleapis.com/v1beta"
                ).rstrip("/")
                parts: list[dict[str, Any]] = [{"text": prompt}]
                if cfg.allow_audio_excerpts and audio_excerpt_path is not None:
                    encoded = _encode_audio_excerpt_b64(audio_excerpt_path)
                    if encoded is not None:
                        mime, b64_data = encoded
                        parts.append({"inlineData": {"mimeType": mime, "data": b64_data}})

                body = {
                    "systemInstruction": {"parts": [{"text": SYSTEM_PROMPT}]},
                    "contents": [{"role": "user", "parts": parts}],
                    "generationConfig": {
                        "temperature": 0.2,
                        "responseMimeType": "application/json",
                    },
                }
                resp = client.post(
                    f"{base}/models/{model}:generateContent",
                    params={"key": api_key},
                    json=body,
                )
                resp.raise_for_status()
                cands = resp.json().get("candidates", [])
                if not cands:
                    return ""
                resp_parts = cands[0].get("content", {}).get("parts", [])
                return "".join(str(p.get("text", "")) for p in resp_parts if isinstance(p, dict))

            if cfg.provider == "anthropic":
                if not api_key:
                    raise RuntimeError(
                        "Anthropic provider requires an API key (ANTHROPIC_API_KEY)."
                    )
                model = cfg.model or "claude-3-5-sonnet-latest"
                base = (cfg.endpoint_url or "https://api.anthropic.com/v1").rstrip("/")
                body = {
                    "model": model,
                    "max_tokens": 2048,
                    "system": SYSTEM_PROMPT,
                    "messages": [{"role": "user", "content": prompt}],
                }
                resp = client.post(
                    f"{base}/messages",
                    headers={
                        "x-api-key": api_key,
                        "anthropic-version": "2023-06-01",
                        "Content-Type": "application/json",
                    },
                    json=body,
                )
                resp.raise_for_status()
                blocks = resp.json().get("content", [])
                return "".join(str(b.get("text", "")) for b in blocks if isinstance(b, dict))

        raise RuntimeError(f"Unsupported Copilot provider: {cfg.provider!r}")

    def suggest_refinements(
        self,
        score: ScoreDocument,
        musicality: MusicalityInterpretation | None = None,
        *,
        user_prompt: str | None = None,
        audio_excerpt_path: Path | None = None,
        allowed_scopes: set[str] | None = None,
        preserve_played_pitches: bool = True,
    ) -> PatchValidationResult:
        """Invoke the enabled LLM provider and return strictly validated diff patches."""
        self._ensure_enabled()
        scopes = allowed_scopes if allowed_scopes is not None else set(ALLOWED_SCOPES)
        score_ctx = build_symbolic_score_context(score, musicality)
        prompt = _build_user_prompt(
            score_ctx,
            user_prompt,
            scopes,
            preserve_played_pitches=preserve_played_pitches,
        )
        raw_response = self._invoke_provider_raw(prompt, audio_excerpt_path=audio_excerpt_path)
        return validate_copilot_response(
            raw_response,
            score,
            allowed_scopes=scopes,
            preserve_played_pitches=preserve_played_pitches,
        )


def generate_offline_mock_suggestions(
    score: ScoreDocument,
    user_prompt: str | None = None,
) -> list[CopilotSuggestion]:
    """Deterministic zero-network mock suggestions for CI tests & local UX previews."""
    max_m = max((m.measure_number for m in score.measures), default=1)
    tempo_text = "Andante espressivo"
    if user_prompt and "allegro" in user_prompt.lower():
        tempo_text = "Allegro con brio"
    raw = {
        "suggestions": [
            {
                "scope": "tempo_text",
                "title": f"Set expressive tempo character: {tempo_text}",
                "rationale": "Matches the lyrical phrasing and rubato contour of the opening.",
                "startMeasure": 1,
                "endMeasure": min(4, max_m),
                "commands": [
                    {
                        "commandType": "update_metadata",
                        "description": f"Set tempoText to '{tempo_text}'",
                        "payload": {"tempoText": tempo_text},
                    }
                ],
            }
        ]
    }
    res = validate_copilot_response(raw, score)
    return res.suggestions


_default_copilot_client: MusicalityCopilotClient | None = None


def get_copilot_client() -> MusicalityCopilotClient:
    global _default_copilot_client
    if _default_copilot_client is None:
        _default_copilot_client = MusicalityCopilotClient()
    return _default_copilot_client
