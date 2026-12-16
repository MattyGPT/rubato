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
import re
import time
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
- Payload schemas (one per commandType):
  - modify_note_pitch: {"noteId":"n_001","pitch":{"step":"F","alter":1,"octave":4}}
    (or string "pitch":"F#4")
  - move_note_staff: {"noteId":"n_001","staff":2} (1=RH treble, 2=LH bass)
  - add_spanner: {"kind":"slur"|"hairpin"|"pedal"|"octave_shift","startMeasure":1,"endMeasure":4}
  - set_measure_key_signature:
    {"measureNumber":int,"keySignature":{"fifths":-7..7,"mode":"major"|"minor"}}
  - set_measure_time_signature:
    {"measureNumber":int,"timeSignature":{"numerator":1..32,"denominator":1|2|4|8|16|32}}
  - update_metadata: {"tempoText":"Andante espressivo"}
  - apply_copilot_patch (payload.op in set_tempo_text, set_chord_symbol, refine_chord_symbol,
    add_dynamic, add_articulation, add_slur, add_pedal, remove_pedal, set_pedal_style,
    set_character_direction):
    - add_dynamic: {"op":"add_dynamic","measure":int,"marking":"p"|"mp"|"mf"|"f"|...}
    - add_pedal: {"op":"add_pedal","startMeasure":int,"endMeasure":int,"pedalStyle":"pedstar"}
    - remove_pedal: {"op":"remove_pedal","startMeasure":int,"endMeasure":int,"applyToAll":bool}
    - set_pedal_style: {"op":"set_pedal_style","pedalStyle":"pedstar"|"line","applyToAll":bool}
    - set_chord_symbol: {"op":"set_chord_symbol","measure":int,"beat":1.0,"symbol":"Cm9"}
- Unless the user requests a specific number of changes, return 3 to 6 high-impact suggestions.
  When the user specifies a requested count (e.g. "at least 20 changes"), honor that count closely
  with distinct, concrete, spread-out suggestions across the target measure range.
"""

COPILOT_MAX_OUTPUT_TOKENS = 8192

_BAR_WORD = r"(?:bars?|measures?|meassures?|meas\.?|mm?\.?)"
_RANGE_EXPLICIT_RE = re.compile(
    rf"\b(?:from\s+)?{_BAR_WORD}\s*(\d+)\s*"
    rf"(?:to|through|thru|until|-|–|—|\.\.)\s*(?:{_BAR_WORD}\s*)?(\d+)\b",
    re.IGNORECASE,
)
_RANGE_BETWEEN_RE = re.compile(
    rf"\bbetween\s+{_BAR_WORD}\s*(\d+)\s+and\s+(?:{_BAR_WORD}\s*)?(\d+)\b",
    re.IGNORECASE,
)
_RANGE_FROM_END_RE = re.compile(
    rf"\b(?:from\s+)?{_BAR_WORD}\s*(\d+)\s+(?:to\s+the\s+end|until\s+the\s+end|onwards?|onward)\b",
    re.IGNORECASE,
)
_RANGE_LAST_N_RE = re.compile(
    rf"\b(?:last|final|closing|ending)\s+(\d+)\s+{_BAR_WORD}\b",
    re.IGNORECASE,
)
_RANGE_FIRST_N_RE = re.compile(
    rf"\b(?:first|opening|initial)\s+(\d+)\s+{_BAR_WORD}\b",
    re.IGNORECASE,
)
_RANGE_SECOND_HALF_RE = re.compile(r"\b(?:second|latter|back)\s+half\b", re.IGNORECASE)
_RANGE_FIRST_HALF_RE = re.compile(r"\b(?:first|front|opening)\s+half\b", re.IGNORECASE)

_UNIT_GUARD = r"(?!\s*(?:bars?|measures?|meassures?|meas\.?|beats?|seconds?|secs?|bpm|hz)\b)"
_COUNT_AT_LEAST_RE = re.compile(rf"\bat\s+least\s+(\d+)\b{_UNIT_GUARD}", re.IGNORECASE)
_COUNT_NOUN_RE = re.compile(
    r"\b(\d+)\s+(?:distinct\s+|concrete\s+|specific\s+|musical\s+|different\s+|new\s+|more\s+)?"
    r"(?:changes?|suggestions?|edits?|improvements?|refinements?|ideas?|things?|markings?|tweaks?|"
    r"fixes?|recommendations?)\b",
    re.IGNORECASE,
)
_COUNT_VERB_RE = re.compile(
    rf"\b(?:give\s+me|tell\s+me|suggest|propose|find|list|return|make)\s+"
    rf"(?:about\s+|around\s+|up\s+to\s+|at\s+least\s+)?(\d+)\b{_UNIT_GUARD}",
    re.IGNORECASE,
)


def parse_prompt_measure_range(
    prompt: str | None,
    total_measures: int,
) -> tuple[int, int] | None:
    """Parse natural-language measure ranges (e.g. 'last 100 measures', 'bars 150 to 259')."""
    if not prompt or total_measures <= 0:
        return None
    text = prompt.strip()
    if not text:
        return None

    def _clamp(val: int) -> int:
        return max(1, min(total_measures, val))

    for rx in (_RANGE_EXPLICIT_RE, _RANGE_BETWEEN_RE):
        m = rx.search(text)
        if m:
            a, b = _clamp(int(m.group(1))), _clamp(int(m.group(2)))
            return (min(a, b), max(a, b))

    m = _RANGE_FROM_END_RE.search(text)
    if m:
        return (_clamp(int(m.group(1))), total_measures)

    m = _RANGE_LAST_N_RE.search(text)
    if m:
        n = int(m.group(1))
        if n >= 1:
            return (max(1, total_measures - n + 1), total_measures)

    m = _RANGE_FIRST_N_RE.search(text)
    if m:
        n = int(m.group(1))
        if n >= 1:
            return (1, min(total_measures, n))

    if _RANGE_SECOND_HALF_RE.search(text):
        return (min(total_measures, total_measures // 2 + 1), total_measures)

    if _RANGE_FIRST_HALF_RE.search(text):
        return (1, max(1, total_measures // 2))

    return None


def parse_prompt_requested_count(prompt: str | None) -> int | None:
    """Parse an explicit requested change/suggestion count (clamped 1..40) from user prompt."""
    if not prompt:
        return None
    text = prompt.strip()
    if not text:
        return None

    for rx in (_COUNT_AT_LEAST_RE, _COUNT_NOUN_RE, _COUNT_VERB_RE):
        m = rx.search(text)
        if m:
            n = int(m.group(1))
            if n >= 1:
                return max(1, min(40, n))
    return None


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
    max_measures: int = 80,
    start_measure: int | None = None,
    end_measure: int | None = None,
    user_prompt: str | None = None,
) -> dict[str, Any]:
    """Build a range-focused, compact symbolic JSON summary of the score for LLM context."""
    dur_short = {
        "whole": "w",
        "half": "h",
        "quarter": "q",
        "eighth": "8",
        "16th": "16",
        "32nd": "32",
    }
    all_measures = score.measures
    total_measures = len(all_measures)
    max_measure_num = max((m.measure_number for m in all_measures), default=0)
    min_measure_num = min((m.measure_number for m in all_measures), default=0)

    # Resolve target window: explicit bounds > prompt-parsed range > full piece
    if total_measures == 0:
        selected: list[Any] = []
        ctx_start, ctx_end = 0, 0
    else:
        if start_measure is not None or end_measure is not None:
            s = (
                max(min_measure_num, min(max_measure_num, start_measure))
                if start_measure is not None
                else min_measure_num
            )
            e = (
                max(min_measure_num, min(max_measure_num, end_measure))
                if end_measure is not None
                else max_measure_num
            )
            if s > e:
                s, e = e, s
            ctx_start, ctx_end = s, e
        else:
            parsed_range = parse_prompt_measure_range(user_prompt, max_measure_num)
            if parsed_range is not None:
                ctx_start, ctx_end = parsed_range
            else:
                ctx_start, ctx_end = min_measure_num, max_measure_num

        selected = [m for m in all_measures if ctx_start <= m.measure_number <= ctx_end]

    sampled = False
    if max_measures > 0 and len(selected) > max_measures:
        sampled = True
        if max_measures == 1:
            selected = [selected[0]]
        else:
            step = (len(selected) - 1) / float(max_measures - 1)
            indices = sorted({int(round(i * step)) for i in range(max_measures)})
            selected = [selected[i] for i in indices]

    # Precompute pedal coverage per measure for compact pedaling flags
    pedal_measures: set[int] = set()
    for sp in score.spanners:
        if sp.kind == "pedal":
            lo = max(ctx_start, sp.start_measure)
            hi = min(ctx_end, sp.end_measure)
            if lo <= hi:
                pedal_measures.update(range(lo, hi + 1))

    selected_count = len(selected)
    if selected_count <= 36:
        max_notes_per_hand = 10
        compact_notes = False
    elif selected_count <= 60:
        max_notes_per_hand = 6
        compact_notes = True
    else:
        max_notes_per_hand = 4
        compact_notes = True

    note_format = "noteId:pitch/dur" if compact_notes else "noteId:pitch@tick/dur/vVel"

    measures_summary: list[dict[str, Any]] = []
    for m in selected:
        rh_notes = [n for n in m.notes if n.staff == 1][:max_notes_per_hand]
        lh_notes = [n for n in m.notes if n.staff == 2][:max_notes_per_hand]

        def _fmt(n: Any) -> str:
            acc = {-2: "bb", -1: "b", 0: "", 1: "#", 2: "##"}[n.pitch.alter]
            d = dur_short.get(n.notated_duration, n.notated_duration)
            pitch = f"{n.pitch.step}{acc}{n.pitch.octave}"
            if compact_notes:
                return f"{n.note_id}:{pitch}/{d}"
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
        if m.measure_number in pedal_measures:
            entry["ped"] = True
        if m.measure_number > 1 and m.key_signature is not None:
            entry["ks"] = f"{m.key_signature.fifths}:{m.key_signature.mode}"
        if m.measure_number > 1 and m.time_signature is not None:
            entry["ts"] = f"{m.time_signature.numerator}/{m.time_signature.denominator}"
        measures_summary.append(entry)

    first_m = all_measures[0] if all_measures else None
    ctx: dict[str, Any] = {
        "title": score.metadata.title,
        "tempoText": score.metadata.tempo_text,
        "totalMeasures": total_measures,
        "measureCount": total_measures,
        "contextMeasureRange": [ctx_start, ctx_end],
        "keySignature": first_m.key_signature.model_dump(by_alias=True)
        if first_m and first_m.key_signature
        else None,
        "timeSignature": first_m.time_signature.model_dump(by_alias=True)
        if first_m and first_m.time_signature
        else None,
        "nominalBpm": musicality.tempo_map.nominal_bpm if musicality else None,
        "noteFormat": note_format,
        "measures": measures_summary,
    }
    if sampled:
        ctx["contextSampled"] = True
    return ctx


def _build_user_prompt(
    score_ctx: dict[str, Any],
    user_prompt: str | None,
    allowed_scopes: set[str],
    preserve_played_pitches: bool = True,
    target_range: tuple[int, int] | None = None,
    requested_count: int | None = None,
    total_measures: int | None = None,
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
    directives: list[str] = []
    ctx_range = score_ctx.get("contextMeasureRange") or [1, total_measures or 1]
    effective_start = target_range[0] if target_range is not None else int(ctx_range[0])
    effective_end = target_range[1] if target_range is not None else int(ctx_range[1])

    if target_range is not None:
        t_start, t_end = target_range
        exclusions: list[str] = []
        if t_start > 1:
            exclusions.append(f"Bars 1..{t_start - 1}")
        if total_measures is not None and t_end < total_measures:
            exclusions.append(f"Bars {t_end + 1}..{total_measures}")
        excl_clause = (
            f" (do NOT suggest changes in {' or '.join(exclusions)})" if exclusions else ""
        )
        directives.append(
            f"TARGET MEASURE RANGE: Bars {t_start}..{t_end}. EVERY suggestion MUST fall strictly "
            f"within Bars {t_start}..{t_end}{excl_clause}."
        )

    if requested_count is not None:
        directives.append(
            f"REQUESTED COUNT: Return at least {requested_count} distinct, concrete, spread-out "
            f"suggestions across Bars {effective_start}..{effective_end}."
        )

    directive_block = ("\n".join(directives) + "\n") if directives else ""
    return (
        f"Allowed scopes: {sorted(allowed_scopes)}\n"
        f"{pitch_rule}"
        f"{directive_block}"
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

    @staticmethod
    def _parse_ollama_stream_response(
        resp: httpx.Response,
        *,
        max_total_seconds: float,
    ) -> str:
        content_type = (resp.headers.get("content-type") or "").lower()
        if "application/json" in content_type and "ndjson" not in content_type:
            raw_text = resp.read().decode("utf-8", errors="replace").strip()
            if not raw_text:
                return ""
            try:
                data = json.loads(raw_text)
                if isinstance(data, dict):
                    return str(data.get("message", {}).get("content", ""))
            except json.JSONDecodeError:
                # Some proxies label NDJSON as application/json; fall back to line parsing
                parts: list[str] = []
                for line in raw_text.splitlines():
                    stripped = line.strip()
                    if not stripped:
                        continue
                    try:
                        chunk = json.loads(stripped)
                    except json.JSONDecodeError:
                        continue
                    if isinstance(chunk, dict):
                        content = (chunk.get("message") or {}).get("content")
                        if isinstance(content, str) and content:
                            parts.append(content)
                        if chunk.get("done") is True:
                            break
                return "".join(parts)

        deadline = time.monotonic() + max_total_seconds
        parts = []
        for line in resp.iter_lines():
            if time.monotonic() > deadline:
                raise TimeoutError(
                    f"Copilot Ollama stream exceeded overall wall-clock limit "
                    f"({int(max_total_seconds)}s)."
                )
            stripped = line.strip()
            if not stripped:
                continue
            try:
                chunk = json.loads(stripped)
            except json.JSONDecodeError:
                continue
            if not isinstance(chunk, dict):
                continue
            msg = chunk.get("message")
            if isinstance(msg, dict):
                # Ignore hidden thinking tokens while letting them keep the stream alive
                content = msg.get("content")
                if isinstance(content, str) and content:
                    parts.append(content)
            if chunk.get("done") is True:
                break
        return "".join(parts)

    @staticmethod
    def _parse_openai_stream_response(
        resp: httpx.Response,
        *,
        max_total_seconds: float,
    ) -> str:
        content_type = (resp.headers.get("content-type") or "").lower()
        if (
            "application/json" in content_type
            and "text/event-stream" not in content_type
            and "ndjson" not in content_type
        ):
            raw_text = resp.read().decode("utf-8", errors="replace").strip()
            if not raw_text:
                return ""
            data = json.loads(raw_text)
            choices = data.get("choices", []) if isinstance(data, dict) else []
            if choices and isinstance(choices[0], dict):
                return str((choices[0].get("message") or {}).get("content", ""))
            return ""

        deadline = time.monotonic() + max_total_seconds
        parts: list[str] = []
        fallback_json_lines: list[str] = []
        for line in resp.iter_lines():
            if time.monotonic() > deadline:
                raise TimeoutError(
                    f"Copilot OpenAI stream exceeded overall wall-clock limit "
                    f"({int(max_total_seconds)}s)."
                )
            stripped = line.strip()
            if not stripped or stripped.startswith(":"):
                continue
            if stripped.startswith("data:"):
                payload_str = stripped[5:].strip()
                if payload_str == "[DONE]":
                    break
                if not payload_str:
                    continue
                try:
                    chunk = json.loads(payload_str)
                except json.JSONDecodeError:
                    continue
                if not isinstance(chunk, dict):
                    continue
                choices = chunk.get("choices") or []
                if not choices or not isinstance(choices[0], dict):
                    continue
                choice0 = choices[0]
                delta = choice0.get("delta")
                if isinstance(delta, dict):
                    # Ignore delta.reasoning_content / delta.reasoning from JSON output while
                    # letting those chunks reset httpx's per-chunk read timeout.
                    content = delta.get("content")
                    if isinstance(content, str) and content:
                        parts.append(content)
                elif not parts and isinstance(choice0.get("message"), dict):
                    content = choice0["message"].get("content")
                    if isinstance(content, str) and content:
                        parts.append(content)
            elif not parts:
                fallback_json_lines.append(stripped)

        if parts:
            return "".join(parts)

        if fallback_json_lines:
            try:
                data = json.loads("\n".join(fallback_json_lines))
                choices = data.get("choices", []) if isinstance(data, dict) else []
                if choices and isinstance(choices[0], dict):
                    return str((choices[0].get("message") or {}).get("content", ""))
            except json.JSONDecodeError:
                pass
        return ""

    def _invoke_provider_raw(
        self,
        prompt: str,
        audio_excerpt_path: Path | None = None,
        read_timeout: float | None = None,
    ) -> str:
        """Execute one provider-specific HTTP request and return raw text response."""
        cfg = self._ensure_enabled()
        api_key = self.state.resolve_api_key()
        effective_read = float(
            read_timeout if read_timeout is not None else cfg.timeout_seconds
        )
        max_total_seconds = max(300.0, effective_read * 3.0)

        try:
            with self._client(timeout=effective_read) as client:
                if cfg.provider == "ollama":
                    base = (cfg.endpoint_url or "http://127.0.0.1:11434").rstrip("/")
                    model = cfg.model or "qwen2.5:14b"
                    headers = {"Content-Type": "application/json"}
                    if api_key:
                        headers["Authorization"] = f"Bearer {api_key}"
                    body: dict[str, Any] = {
                        "model": model,
                        "stream": True,
                        "think": False,
                        "format": "json",
                        "options": {
                            "num_predict": COPILOT_MAX_OUTPUT_TOKENS,
                            "temperature": 0.2,
                        },
                        "messages": [
                            {"role": "system", "content": SYSTEM_PROMPT},
                            {"role": "user", "content": prompt},
                        ],
                    }
                    url = f"{base}/api/chat"
                    retry_without_think = False
                    with client.stream("POST", url, headers=headers, json=body) as resp:
                        if resp.status_code == 400 and "think" in body:
                            retry_without_think = True
                        else:
                            resp.raise_for_status()
                            return self._parse_ollama_stream_response(
                                resp, max_total_seconds=max_total_seconds
                            )
                    if retry_without_think:
                        fallback_body = {k: v for k, v in body.items() if k != "think"}
                        with client.stream(
                            "POST", url, headers=headers, json=fallback_body
                        ) as resp:
                            resp.raise_for_status()
                            return self._parse_ollama_stream_response(
                                resp, max_total_seconds=max_total_seconds
                            )

                if cfg.provider in ("openai_compatible", "openai"):
                    base = (
                        cfg.endpoint_url if cfg.endpoint_url else "https://api.openai.com/v1"
                    ).rstrip("/")
                    model = cfg.model or (
                        "gpt-4o-mini" if cfg.provider == "openai" else "qwen2.5:14b"
                    )
                    headers = {"Content-Type": "application/json"}
                    if api_key:
                        headers["Authorization"] = f"Bearer {api_key}"
                    body = {
                        "model": model,
                        "stream": True,
                        "temperature": 0.2,
                        "max_tokens": COPILOT_MAX_OUTPUT_TOKENS,
                        "response_format": {"type": "json_object"},
                        "messages": [
                            {"role": "system", "content": SYSTEM_PROMPT},
                            {"role": "user", "content": prompt},
                        ],
                    }
                    if cfg.provider == "openai_compatible":
                        # Avoid unbounded chain-of-thought loops on local reasoning models
                        # (e.g. Qwen3.5 / Qwen4 on llama.cpp / vLLM / LM Studio).
                        body["chat_template_kwargs"] = {"enable_thinking": False}
                    url = f"{base}/chat/completions"
                    retry_without_kwargs = False
                    with client.stream("POST", url, headers=headers, json=body) as resp:
                        if resp.status_code == 400 and "chat_template_kwargs" in body:
                            retry_without_kwargs = True
                        else:
                            resp.raise_for_status()
                            return self._parse_openai_stream_response(
                                resp, max_total_seconds=max_total_seconds
                            )
                    if retry_without_kwargs:
                        fallback_body = {
                            k: v for k, v in body.items() if k != "chat_template_kwargs"
                        }
                        with client.stream(
                            "POST", url, headers=headers, json=fallback_body
                        ) as resp:
                            resp.raise_for_status()
                            return self._parse_openai_stream_response(
                                resp, max_total_seconds=max_total_seconds
                            )

                if cfg.provider == "gemini":
                    if not api_key:
                        raise RuntimeError(
                            "Gemini provider requires an API key (GEMINI_API_KEY)."
                        )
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
                            "maxOutputTokens": COPILOT_MAX_OUTPUT_TOKENS,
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
                    return "".join(
                        str(p.get("text", "")) for p in resp_parts if isinstance(p, dict)
                    )

                if cfg.provider == "anthropic":
                    if not api_key:
                        raise RuntimeError(
                            "Anthropic provider requires an API key (ANTHROPIC_API_KEY)."
                        )
                    model = cfg.model or "claude-3-5-sonnet-latest"
                    base = (cfg.endpoint_url or "https://api.anthropic.com/v1").rstrip("/")
                    body = {
                        "model": model,
                        "max_tokens": COPILOT_MAX_OUTPUT_TOKENS,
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
                    return "".join(
                        str(b.get("text", "")) for b in blocks if isinstance(b, dict)
                    )
        except httpx.ReadTimeout as exc:
            raise RuntimeError(
                f"No token arrived from {cfg.provider} within {int(effective_read)}s "
                f"(model may still be loading or prefilling a large prompt — try narrowing "
                f"Target Bars or checking server load)."
            ) from exc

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
        start_measure: int | None = None,
        end_measure: int | None = None,
    ) -> PatchValidationResult:
        """Invoke the enabled LLM provider and return strictly validated diff patches."""
        cfg = self._ensure_enabled()
        scopes = allowed_scopes if allowed_scopes is not None else set(ALLOWED_SCOPES)
        max_measure = max((m.measure_number for m in score.measures), default=len(score.measures))
        min_measure = min((m.measure_number for m in score.measures), default=1)

        target_range: tuple[int, int] | None = None
        if max_measure > 0:
            if start_measure is not None or end_measure is not None:
                s = (
                    max(min_measure, min(max_measure, start_measure))
                    if start_measure is not None
                    else min_measure
                )
                e = (
                    max(min_measure, min(max_measure, end_measure))
                    if end_measure is not None
                    else max_measure
                )
                if s > e:
                    s, e = e, s
                target_range = (s, e)
            else:
                target_range = parse_prompt_measure_range(user_prompt, max_measure)

        requested_count = parse_prompt_requested_count(user_prompt)

        score_ctx = build_symbolic_score_context(
            score,
            musicality,
            start_measure=target_range[0] if target_range is not None else None,
            end_measure=target_range[1] if target_range is not None else None,
            user_prompt=user_prompt,
        )
        prompt = _build_user_prompt(
            score_ctx,
            user_prompt,
            scopes,
            preserve_played_pitches=preserve_played_pitches,
            target_range=target_range,
            requested_count=requested_count,
            total_measures=max_measure if max_measure > 0 else None,
        )

        ctx_range = score_ctx.get("contextMeasureRange") or [1, max(1, max_measure)]
        range_span = (
            int(ctx_range[1]) - int(ctx_range[0]) + 1
            if len(ctx_range) == 2 and ctx_range[1] >= ctx_range[0]
            else len(score_ctx.get("measures", []))
        )
        read_timeout = float(cfg.timeout_seconds)
        if (requested_count is not None and requested_count >= 10) or range_span > 40:
            read_timeout = max(read_timeout, 90.0)

        raw_response = self._invoke_provider_raw(
            prompt,
            audio_excerpt_path=audio_excerpt_path,
            read_timeout=read_timeout,
        )
        return validate_copilot_response(
            raw_response,
            score,
            allowed_scopes=scopes,
            preserve_played_pitches=preserve_played_pitches,
            target_measure_range=target_range,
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
