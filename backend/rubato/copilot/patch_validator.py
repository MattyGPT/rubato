"""Strict Pydantic validator for Stage 3 LLM Musicality Copilot diff patches.

Guarantees that malformed, adversarial, or hallucinated LLM outputs can NEVER
corrupt Layers 0–3:
  - Extracts JSON safely from raw LLM text or fenced markdown blocks.
  - Validates every suggestion's scope, measure bounds, and commands.
  - Restricts commands strictly to non-destructive, reviewable ``ProjectCommand``
    types with valid note IDs, staff numbers, pitch spellings, and markings.
  - Collects human-readable rejection reasons for every dropped item.
"""

from __future__ import annotations

import json
import re
import uuid
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any

from rubato.schema import (
    CopilotSuggestion,
    ProjectCommand,
    ScoreDocument,
)

ALLOWED_SCOPES: frozenset[str] = frozenset(
    {"expression", "chords", "slurs", "hand_split", "cleanup", "tempo_text", "meter_key"}
)
SCOPE_ALIASES: dict[str, str] = {
    "dynamics": "expression",
    "dynamic": "expression",
    "articulation": "expression",
    "articulations": "expression",
    "pedal": "expression",
    "pedals": "expression",
    "pedaling": "expression",
    "phrasing": "expression",
    "tempo": "tempo_text",
    "character": "tempo_text",
    "harmony": "chords",
    "chord": "chords",
    "slur": "slurs",
    "hands": "hand_split",
    "staff": "hand_split",
    "voicing": "hand_split",
    "key": "meter_key",
    "meter": "meter_key",
    "time_signature": "meter_key",
    "key_signature": "meter_key",
}
ALLOWED_COMMAND_TYPES: frozenset[str] = frozenset(
    {
        "update_metadata",
        "add_spanner",
        "update_spanner",
        "move_note_staff",
        "modify_note_pitch",
        "set_measure_key_signature",
        "set_measure_time_signature",
        "apply_copilot_patch",
    }
)
ALLOWED_TIME_SIG_DENOMINATORS: frozenset[int] = frozenset({1, 2, 4, 8, 16, 32})
STEP_TO_SEMITONE: dict[str, int] = {
    "C": 0,
    "D": 2,
    "E": 4,
    "F": 5,
    "G": 7,
    "A": 9,
    "B": 11,
}
ALLOWED_METADATA_FIELDS: frozenset[str] = frozenset(
    {"title", "subtitle", "tempoText", "tempo_text", "tags"}
)
ALLOWED_SPANNER_KINDS: frozenset[str] = frozenset({"slur", "hairpin", "pedal", "octave_shift"})
ALLOWED_DYNAMICS: frozenset[str] = frozenset(
    {"ppp", "pp", "p", "mp", "mf", "f", "ff", "fff", "sfz", "fp", "rfz"}
)
ALLOWED_PATCH_OPS: frozenset[str] = frozenset(
    {
        "set_tempo_text",
        "set_chord_symbol",
        "refine_chord_symbol",
        "add_dynamic",
        "add_articulation",
        "add_slur",
        "add_pedal",
        "set_pedal_style",
        "set_character_direction",
    }
)
ALLOWED_PEDAL_STYLES: frozenset[str] = frozenset({"pedstar", "line", "altpedstar"})
ALLOWED_PITCH_STEPS: frozenset[str] = frozenset({"A", "B", "C", "D", "E", "F", "G"})

_CODE_FENCE_RE = re.compile(r"```(?:json)?\s*([\s\S]*?)```", re.IGNORECASE)


@dataclass(slots=True)
class PatchValidationResult:
    """Validated suggestions plus any safely rejected malformed items."""

    suggestions: list[CopilotSuggestion] = field(default_factory=list)
    rejected_reasons: list[str] = field(default_factory=list)


def extract_json_payload(raw_text: str) -> Any:
    """Extract a JSON object or array from raw LLM output (handles markdown fences)."""
    text = raw_text.strip()
    if not text:
        raise ValueError("LLM returned an empty response.")

    fence_match = _CODE_FENCE_RE.search(text)
    if fence_match:
        text = fence_match.group(1).strip()

    try:
        return json.loads(text)
    except json.JSONDecodeError:
        # Attempt to locate the outermost JSON object or array
        obj_start = text.find("{")
        arr_start = text.find("[")
        starts = [i for i in (obj_start, arr_start) if i >= 0]
        if not starts:
            raise ValueError("LLM response did not contain valid JSON.") from None
        start = min(starts)
        end = max(text.rfind("}"), text.rfind("]"))
        if end <= start:
            raise ValueError("LLM response contained truncated JSON.") from None
        return json.loads(text[start : end + 1])


def _is_strict_int(val: Any) -> bool:
    return isinstance(val, int) and not isinstance(val, bool)


def _spelled_to_midi(step: str, alter: int, octave: int) -> int:
    return (octave + 1) * 12 + STEP_TO_SEMITONE[step] + alter


def normalize_scope(raw_scope: Any) -> str | None:
    """Normalize common benign LLM scope aliases onto canonical ``ALLOWED_SCOPES``."""
    if not isinstance(raw_scope, str):
        return None
    cleaned = raw_scope.strip().lower().replace("-", "_").replace(" ", "_")
    return SCOPE_ALIASES.get(cleaned, cleaned)


def _validate_command(
    raw_cmd: Any,
    *,
    valid_note_ids: set[str],
    note_midi_by_id: dict[str, int],
    note_measure_by_id: dict[str, int],
    max_measure: int,
    cmd_index: int,
    preserve_played_pitches: bool = True,
    target_measure_range: tuple[int, int] | None = None,
) -> tuple[ProjectCommand | None, str | None]:
    """Validate a single candidate command against strict non-destructive rules."""
    if not isinstance(raw_cmd, dict):
        return None, f"Command #{cmd_index} is not a JSON object."

    cmd_type = raw_cmd.get("commandType") or raw_cmd.get("command_type")
    if cmd_type not in ALLOWED_COMMAND_TYPES:
        return None, f"Disallowed or unknown command_type: {cmd_type!r}"

    payload = raw_cmd.get("payload")
    if not isinstance(payload, dict):
        return None, f"Command {cmd_type!r} missing dict payload."

    def _in_target_range(sm_val: int, em_val: int | None = None) -> bool:
        if target_measure_range is None:
            return True
        t_lo, t_hi = target_measure_range
        end_val = sm_val if em_val is None else em_val
        return t_lo <= sm_val and end_val <= t_hi

    # Per-command-type semantic validation
    if cmd_type == "update_metadata":
        bad_keys = set(payload.keys()) - ALLOWED_METADATA_FIELDS
        if bad_keys or not payload:
            return None, f"update_metadata contains disallowed or empty keys: {sorted(bad_keys)}"

    elif cmd_type == "move_note_staff":
        note_id = payload.get("noteId") or payload.get("note_id")
        target_staff = payload.get("staff") or payload.get("targetStaff")
        if note_id not in valid_note_ids:
            return None, f"move_note_staff references non-existent note_id {note_id!r}"
        if target_staff not in (1, 2):
            return None, f"move_note_staff invalid staff {target_staff!r} (must be 1 or 2)"
        note_m = note_measure_by_id.get(note_id)
        if note_m is not None and not _in_target_range(note_m):
            assert target_measure_range is not None
            return (
                None,
                f"move_note_staff note {note_id!r} in Bar {note_m} outside requested range "
                f"{target_measure_range[0]}..{target_measure_range[1]}",
            )

    elif cmd_type == "modify_note_pitch":
        note_id = payload.get("noteId") or payload.get("note_id")
        pitch = payload.get("pitch")
        if note_id not in valid_note_ids:
            return None, f"modify_note_pitch references non-existent note_id {note_id!r}"
        note_m = note_measure_by_id.get(note_id)
        if note_m is not None and not _in_target_range(note_m):
            assert target_measure_range is not None
            return (
                None,
                f"modify_note_pitch note {note_id!r} in Bar {note_m} outside requested range "
                f"{target_measure_range[0]}..{target_measure_range[1]}",
            )
        if not isinstance(pitch, dict):
            return None, "modify_note_pitch missing pitch object."
        step = pitch.get("step")
        alter = pitch.get("alter", 0)
        octave = pitch.get("octave")
        if (
            step not in ALLOWED_PITCH_STEPS
            or not _is_strict_int(alter)
            or alter not in (-2, -1, 0, 1, 2)
            or not _is_strict_int(octave)
            or not (0 <= octave <= 8)
        ):
            return None, f"modify_note_pitch invalid pitch {pitch!r}"
        if preserve_played_pitches:
            orig_midi = note_midi_by_id.get(note_id)
            new_midi = _spelled_to_midi(step, alter, octave)
            if orig_midi is not None and new_midi != orig_midi:
                return (
                    None,
                    f"modify_note_pitch rejected (preservePlayedPitches=True): note {note_id!r} "
                    f"sounding MIDI {orig_midi} cannot be altered to {new_midi}; "
                    f"only enharmonic respelling is allowed.",
                )

    elif cmd_type == "set_measure_key_signature":
        m = payload.get("measureNumber", payload.get("measure"))
        if not _is_strict_int(m) or m < 1 or m > max_measure:
            return (
                None,
                f"set_measure_key_signature measure {m!r} out of bounds 1..{max_measure}",
            )
        if not _in_target_range(m):
            assert target_measure_range is not None
            return (
                None,
                f"set_measure_key_signature measure {m} outside requested range "
                f"{target_measure_range[0]}..{target_measure_range[1]}",
            )
        has_ks_key = "keySignature" in payload or "key_signature" in payload
        raw_ks = (
            payload.get("keySignature", payload.get("key_signature"))
            if has_ks_key
            else (
                {"fifths": payload.get("fifths"), "mode": payload.get("mode", "major")}
                if "fifths" in payload
                else None
            )
        )
        if raw_ks is None:
            if m == 1:
                return None, "set_measure_key_signature cannot clear Bar 1 key signature."
            payload = {"measureNumber": m, "keySignature": None}
        else:
            if not isinstance(raw_ks, dict):
                return None, "set_measure_key_signature keySignature must be an object or null."
            fifths = raw_ks.get("fifths")
            mode = raw_ks.get("mode", "major")
            if not _is_strict_int(fifths) or not (-7 <= fifths <= 7):
                return None, f"set_measure_key_signature invalid fifths {fifths!r} (must be -7..7)"
            if mode not in ("major", "minor"):
                return None, f"set_measure_key_signature invalid mode {mode!r}"
            payload = {
                "measureNumber": m,
                "keySignature": {"fifths": fifths, "mode": mode},
            }

    elif cmd_type == "set_measure_time_signature":
        m = payload.get("measureNumber", payload.get("measure"))
        if not _is_strict_int(m) or m < 1 or m > max_measure:
            return (
                None,
                f"set_measure_time_signature measure {m!r} out of bounds 1..{max_measure}",
            )
        if not _in_target_range(m):
            assert target_measure_range is not None
            return (
                None,
                f"set_measure_time_signature measure {m} outside requested range "
                f"{target_measure_range[0]}..{target_measure_range[1]}",
            )
        has_ts_key = "timeSignature" in payload or "time_signature" in payload
        raw_ts = (
            payload.get("timeSignature", payload.get("time_signature"))
            if has_ts_key
            else (
                {
                    "numerator": payload.get("numerator"),
                    "denominator": payload.get("denominator"),
                }
                if "numerator" in payload
                else None
            )
        )
        if raw_ts is None:
            if m == 1:
                return None, "set_measure_time_signature cannot clear Bar 1 time signature."
            payload = {"measureNumber": m, "timeSignature": None}
        else:
            if not isinstance(raw_ts, dict):
                return None, "set_measure_time_signature timeSignature must be an object or null."
            num = raw_ts.get("numerator")
            den = raw_ts.get("denominator")
            if not _is_strict_int(num) or not (1 <= num <= 32):
                return (
                    None,
                    f"set_measure_time_signature invalid numerator {num!r} (must be 1..32)",
                )
            if not _is_strict_int(den) or den not in ALLOWED_TIME_SIG_DENOMINATORS:
                return (
                    None,
                    f"set_measure_time_signature invalid denominator {den!r} "
                    f"(must be one of 1, 2, 4, 8, 16, 32)",
                )
            payload = {
                "measureNumber": m,
                "timeSignature": {"numerator": num, "denominator": den},
            }

    elif cmd_type in ("add_spanner", "update_spanner"):
        kind = payload.get("kind")
        sm = payload.get("startMeasure", payload.get("start_measure"))
        em = payload.get("endMeasure", payload.get("end_measure"))
        if kind not in ALLOWED_SPANNER_KINDS:
            return None, f"{cmd_type} invalid spanner kind {kind!r}"
        if (
            not _is_strict_int(sm)
            or not _is_strict_int(em)
            or sm < 1
            or em < sm
            or em > max_measure
        ):
            return (
                None,
                f"{cmd_type} measure range [{sm}, {em}] out of score bounds 1..{max_measure}",
            )
        if not _in_target_range(sm, em):
            assert target_measure_range is not None
            return (
                None,
                f"{cmd_type} measure range [{sm}, {em}] outside requested range "
                f"{target_measure_range[0]}..{target_measure_range[1]}",
            )

    elif cmd_type == "apply_copilot_patch":
        op = payload.get("op")
        if op not in ALLOWED_PATCH_OPS:
            return None, f"apply_copilot_patch disallowed op {op!r}"
        m = payload.get("measure", payload.get("measureNumber"))
        if m is not None:
            if not _is_strict_int(m) or m < 1 or m > max_measure:
                return None, f"apply_copilot_patch measure {m!r} out of bounds 1..{max_measure}"
            if not _in_target_range(m):
                assert target_measure_range is not None
                return (
                    None,
                    f"apply_copilot_patch measure {m} outside requested range "
                    f"{target_measure_range[0]}..{target_measure_range[1]}",
                )
        if op == "add_dynamic":
            marking = payload.get("marking") or payload.get("value") or payload.get("dynamic")
            if marking not in ALLOWED_DYNAMICS:
                return None, f"add_dynamic invalid marking {marking!r}"
            payload = {**payload, "marking": marking}
        if op == "add_slur":
            sn = payload.get("startNoteId", payload.get("start_note"))
            en = payload.get("endNoteId", payload.get("end_note"))
            if sn is not None and sn not in valid_note_ids:
                return None, f"add_slur invalid start note {sn!r}"
            if en is not None and en not in valid_note_ids:
                return None, f"add_slur invalid end note {en!r}"
        if op == "add_pedal":
            sm = payload.get(
                "startMeasure",
                payload.get("start_measure", payload.get("measure", payload.get("measureNumber"))),
            )
            em = payload.get("endMeasure", payload.get("end_measure", sm))
            pstyle = payload.get("pedalStyle", payload.get("pedal_style", "pedstar"))
            if pstyle not in ALLOWED_PEDAL_STYLES:
                return (
                    None,
                    f"add_pedal invalid pedalStyle {pstyle!r} "
                    f"(must be one of pedstar, line, altpedstar)",
                )
            if (
                not _is_strict_int(sm)
                or not _is_strict_int(em)
                or sm < 1
                or em < sm
                or em > max_measure
            ):
                return (
                    None,
                    f"add_pedal measure range [{sm}, {em}] out of score bounds 1..{max_measure}",
                )
            if not _in_target_range(sm, em):
                assert target_measure_range is not None
                return (
                    None,
                    f"add_pedal measure range [{sm}, {em}] outside requested range "
                    f"{target_measure_range[0]}..{target_measure_range[1]}",
                )
            payload = {
                **payload,
                "startMeasure": sm,
                "endMeasure": em,
                "pedalStyle": pstyle,
            }
        if op == "set_pedal_style":
            pstyle = payload.get("pedalStyle", payload.get("pedal_style"))
            if pstyle not in ALLOWED_PEDAL_STYLES:
                return (
                    None,
                    f"set_pedal_style invalid pedalStyle {pstyle!r} "
                    f"(must be one of pedstar, line, altpedstar)",
                )
            apply_all = payload.get("applyToAll", payload.get("apply_to_all", False))
            if not isinstance(apply_all, bool):
                return None, f"set_pedal_style applyToAll must be boolean, got {apply_all!r}"
            sm = payload.get(
                "startMeasure",
                payload.get("start_measure", payload.get("measure", payload.get("measureNumber"))),
            )
            em = payload.get("endMeasure", payload.get("end_measure", sm))
            if sm is not None and (not _is_strict_int(sm) or sm < 1 or sm > max_measure):
                return (
                    None,
                    f"set_pedal_style startMeasure {sm!r} out of score bounds 1..{max_measure}",
                )
            if em is not None and (
                not _is_strict_int(em)
                or em < (sm if _is_strict_int(sm) else 1)
                or em > max_measure
            ):
                return (
                    None,
                    f"set_pedal_style endMeasure {em!r} out of score bounds 1..{max_measure}",
                )
            if not apply_all and sm is not None and not _in_target_range(sm, em):
                assert target_measure_range is not None
                return (
                    None,
                    f"set_pedal_style measure range [{sm}, {em}] outside requested range "
                    f"{target_measure_range[0]}..{target_measure_range[1]}",
                )
            normalized_ps: dict[str, Any] = {
                **payload,
                "pedalStyle": pstyle,
                "applyToAll": apply_all,
            }
            if sm is not None:
                normalized_ps["startMeasure"] = sm
            if em is not None:
                normalized_ps["endMeasure"] = em
            payload = normalized_ps

    description = str(raw_cmd.get("description") or f"Copilot {cmd_type}").strip()[:200]
    cmd_id = str(
        raw_cmd.get("commandId") or raw_cmd.get("command_id") or f"cop_cmd_{uuid.uuid4().hex[:8]}"
    )

    try:
        cmd = ProjectCommand(
            command_id=cmd_id,
            command_type=cmd_type,
            timestamp_iso=datetime.now(UTC).isoformat(),
            description=description,
            payload=payload,
            inverse_payload=raw_cmd.get("inversePayload") or raw_cmd.get("inverse_payload") or {},
            source="copilot",
        )
    except Exception as exc:
        return None, f"Pydantic validation failed for {cmd_type!r}: {exc}"

    return cmd, None


def validate_copilot_response(
    raw_output: str | dict[str, Any] | list[Any],
    score: ScoreDocument,
    *,
    allowed_scopes: set[str] | None = None,
    preserve_played_pitches: bool = True,
    target_measure_range: tuple[int, int] | None = None,
) -> PatchValidationResult:
    """Parse and strictly validate LLM Copilot JSON into safe ``CopilotSuggestion[]``."""
    result = PatchValidationResult()
    scopes = allowed_scopes if allowed_scopes is not None else set(ALLOWED_SCOPES)

    try:
        parsed = extract_json_payload(raw_output) if isinstance(raw_output, str) else raw_output
    except Exception as exc:
        result.rejected_reasons.append(f"JSON parse error: {exc}")
        return result

    if isinstance(parsed, dict):
        raw_suggestions = parsed.get("suggestions")
        if raw_suggestions is None:
            result.rejected_reasons.append("Response object missing 'suggestions' list.")
            return result
    elif isinstance(parsed, list):
        raw_suggestions = parsed
    else:
        result.rejected_reasons.append("Expected JSON object with 'suggestions' or JSON array.")
        return result

    if not isinstance(raw_suggestions, list):
        result.rejected_reasons.append("'suggestions' must be a JSON array.")
        return result

    max_measure = max((m.measure_number for m in score.measures), default=1)
    valid_note_ids = {n.note_id for m in score.measures for n in m.notes}
    note_midi_by_id = {
        n.note_id: _spelled_to_midi(n.pitch.step, n.pitch.alter, n.pitch.octave)
        for m in score.measures
        for n in m.notes
    }
    note_measure_by_id = {
        n.note_id: m.measure_number for m in score.measures for n in m.notes
    }

    norm_target_range: tuple[int, int] | None = None
    if target_measure_range is not None:
        t_lo = max(1, min(max_measure, int(target_measure_range[0])))
        t_hi = max(1, min(max_measure, int(target_measure_range[1])))
        if t_lo > t_hi:
            t_lo, t_hi = t_hi, t_lo
        norm_target_range = (t_lo, t_hi)

    for idx, item in enumerate(raw_suggestions):
        if not isinstance(item, dict):
            result.rejected_reasons.append(f"Suggestion #{idx} is not a JSON object.")
            continue

        raw_scope = item.get("scope")
        scope = normalize_scope(raw_scope)
        if scope not in ALLOWED_SCOPES or scope not in scopes:
            result.rejected_reasons.append(f"Suggestion #{idx} disallowed scope {raw_scope!r}.")
            continue

        sm = item.get("startMeasure", item.get("start_measure", 1))
        em = item.get("endMeasure", item.get("end_measure", sm))
        if (
            not _is_strict_int(sm)
            or not _is_strict_int(em)
            or sm < 1
            or em < sm
            or em > max_measure
        ):
            result.rejected_reasons.append(
                f"Suggestion #{idx} measure bounds [{sm}, {em}] outside 1..{max_measure}."
            )
            continue

        if norm_target_range is not None and (
            sm < norm_target_range[0] or em > norm_target_range[1]
        ):
            result.rejected_reasons.append(
                f"Suggestion #{idx} measure bounds [{sm}, {em}] outside requested target range "
                f"{norm_target_range[0]}..{norm_target_range[1]}."
            )
            continue

        raw_cmds = item.get("commands")
        if not isinstance(raw_cmds, list) or not raw_cmds:
            result.rejected_reasons.append(f"Suggestion #{idx} has empty or non-list commands.")
            continue

        valid_cmds: list[ProjectCommand] = []
        cmd_errors: list[str] = []
        for c_idx, rc in enumerate(raw_cmds):
            cmd, err = _validate_command(
                rc,
                valid_note_ids=valid_note_ids,
                note_midi_by_id=note_midi_by_id,
                note_measure_by_id=note_measure_by_id,
                max_measure=max_measure,
                cmd_index=c_idx,
                preserve_played_pitches=preserve_played_pitches,
                target_measure_range=norm_target_range,
            )
            if err is not None:
                cmd_errors.append(err)
            elif cmd is not None:
                valid_cmds.append(cmd)

        if cmd_errors:
            result.rejected_reasons.extend(f"Suggestion #{idx}: {e}" for e in cmd_errors)

        if not valid_cmds:
            continue

        title = str(item.get("title") or f"Musicality suggestion ({scope})").strip()[:120]
        rationale = str(item.get("rationale") or "Suggested musicality refinement.").strip()[:500]
        sid = str(
            item.get("suggestionId") or item.get("suggestion_id") or f"sug_{uuid.uuid4().hex[:8]}"
        )

        try:
            sug = CopilotSuggestion(
                suggestion_id=sid,
                scope=scope,
                title=title,
                rationale=rationale,
                start_measure=sm,
                end_measure=em,
                commands=valid_cmds,
                status="pending",
            )
            result.suggestions.append(sug)
        except Exception as exc:
            result.rejected_reasons.append(f"Suggestion #{idx} schema error: {exc}")

    return result
