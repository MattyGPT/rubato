"""Export canonical JSON Schema documents from Pydantic v2 models into `shared/schema/json/`."""

from __future__ import annotations

import json
from pathlib import Path

from pydantic import BaseModel

from .models import (
    AudioMetadata,
    CopilotSettings,
    CopilotSuggestion,
    MusicalityInterpretation,
    PerformanceTranscription,
    PinnedOverrides,
    ProjectBundle,
    ProjectCommand,
    ProjectManifest,
    ScoreDocument,
    TranscriptionProviderSettings,
)

SCHEMA_EXPORTS: dict[str, type[BaseModel]] = {
    "manifest.schema.json": ProjectManifest,
    "audio_meta.schema.json": AudioMetadata,
    "performance.schema.json": PerformanceTranscription,
    "musicality.schema.json": MusicalityInterpretation,
    "score.schema.json": ScoreDocument,
    "pinned_overrides.schema.json": PinnedOverrides,
    "project_command.schema.json": ProjectCommand,
    "copilot_suggestion.schema.json": CopilotSuggestion,
    "copilot_settings.schema.json": CopilotSettings,
    "transcription_settings.schema.json": TranscriptionProviderSettings,
    "project_bundle.schema.json": ProjectBundle,
}


def export_all_json_schemas(out_dir: Path) -> list[Path]:
    """Generate canonical JSON Schema files into `out_dir`."""
    out_dir.mkdir(parents=True, exist_ok=True)
    written: list[Path] = []
    for filename, model_cls in SCHEMA_EXPORTS.items():
        schema = model_cls.model_json_schema(by_alias=True)
        schema["$schema"] = "https://json-schema.org/draft/2020-12/schema"
        schema["$id"] = f"https://rubato.studio/schemas/1.0.0/{filename}"
        target = out_dir / filename
        target.write_text(json.dumps(schema, indent=2) + "\n", encoding="utf-8")
        written.append(target)
    return written


def main() -> None:
    repo_root = Path(__file__).resolve().parents[3]
    out_dir = repo_root / "shared" / "schema" / "json"
    written = export_all_json_schemas(out_dir)
    print(f"Exported {len(written)} JSON schemas to {out_dir}")


if __name__ == "__main__":
    main()
