# Rubato Canonical Schema (`shared/schema/`)

Single-source data contracts for Rubato's non-destructive 4-layer `.pscribe` project model (`v1.0.0`, `ppq = 960`):

- **`backend/rubato/schema/models.py`** — Authoritative Pydantic v2 models (snake_case Python attributes, canonical camelCase wire serialization).
- **`shared/schema/json/*.schema.json`** — Generated JSON Schema Draft 2020-12 files exported via:
  ```bash
  uv run --directory backend python -m rubato.schema.export_json_schema
  ```
- **`shared/schema/ts/index.ts`** — Canonical strict TypeScript interfaces consumed by `frontend/` via the `@rubato/schema` path alias.
