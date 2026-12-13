# Rubato

> *"Play freely. Engrave faithfully."*

A local-first, publication-grade **Acoustic-to-Engraved-Score Piano Studio**. Sit down at an acoustic or digital piano, press **Record** (or drop an audio/MIDI file), play naturally with full rubato, dynamics, and sustain pedal, and get both the lossless 48 kHz / 24-bit recording and clean, editable, concert-printable grand-staff sheet music—all permanently synchronized.

---

## Quick Start (One Command)

```bash
./scripts/dev.sh
```

`scripts/dev.sh` generates a fresh per-session ephemeral `RUBATO_AUTH_TOKEN`, launches the Python 3.12 FastAPI audio/ML backend (`uv run uvicorn`), starts the Vite + React 19 Studio UI with automatic `/api` & `/ws` proxying, verifies health, and prints `http://localhost:5173`. Press `Ctrl+C` to stop both servers cleanly.

To run an automated non-interactive startup smoke check:
```bash
./scripts/dev.sh --check
```

---

## Key Capabilities (`M0`–`M6`)

- **Dual-Truth Studio Capture (`backend/rubato/audio/`, `Studio` Mode):**
  - Native low-latency microphone capture over **PipeWire/ALSA** (Linux), CoreAudio (macOS), and WASAPI (Windows) at **48 kHz / 24-bit lossless FLAC**, plus drag-and-drop **Audio File Import** (`WAV`, `FLAC`, `MP3`, `M4A`, `OGG`).
  - Ambient noise-floor & Schroeder RT60 room calibration wizard, **automatic A4 micro-tuning detection** (≤ 2.5 cents MAE across flat/sharp pianos e.g. 432–446 Hz), single-pass analytic `soxr` VHQ conditioning, acoustic-safe visual flash count-in, and `< 25 ms` live 88-key pitch activity HUD.
- **Pluggable Local Polyphonic AMT (`backend/rubato/ml/`):**
  - **Transkun V2** (CPU-first ONNX Runtime AVX-512/AVX2/NEON + CUDA/CoreML/DirectML; user-downloaded on first run into `~/.cache/rubato/models/`, never committed to git).
  - **Basic Pitch** (Apache-2.0 commercial-clean ONNX fallback) + zero-download deterministic spectral baseline.
  - **Remote HTTP / Tailscale GPU Offload** (`remote_http` provider ready to point at a dedicated LAN/Tailscale GPU box).
- **Offline Musicality & Quantization Engine (`backend/rubato/musicality/`):**
  - Runs in **< 0.5 s** for a dense 3-minute piece: rubato `TempoMap` (`BeatAnchor[]` honoring user-locked Beat-Warp pins), meter & key signature detection, grace-note/arpeggio/chord-cluster detection, parsimony DP quantization (binary/triplets/quintuplets/swing), PS13-inspired voice-leading enharmonic spelling, physiological playable-span Viterbi DP LH/RH hand split, multi-voice separation (`1–4` voices/staff), dynamics/hairpins, hysteresis pedal brackets, and offline symbolic chord symbols (`standard`/`jazz`/`roman`).
  - **Non-destructive by construction:** Re-quantizing Layer 2 preserves Layer 0 audio, Layer 1 performance hashes, and user-pinned measures (`L`) byte-for-byte.
- **Tri-Linked Synchronized Workspace & Direct Editing (`Score & Edit` Mode):**
  - **Interactive Verovio 6.x WASM Grand-Staff Sheet Music** (Paper-Accurate Ivory `#FCFBF7`, 60 fps vertical pitch drag with instant audition, MuseScore/Dorico keyboard shortcuts, Guided Confidence Audit `Tab`/`Shift+Tab`, full reversible Command Undo/Redo, Named Snapshots & Measure Pinning).
  - **60 fps High-DPI Canvas Piano Roll** (88-key gutter, RH/LH color coding, toggleable CQT spectrogram backdrop `Shift+S`, velocity stems & CC64 sustain lane) + **Beat-Warp Waveform** (`W` draggable barline anchors & loop handles).
  - **Single-`AudioContext` A/B Playback:** Constant-power Original Mic ↔ Grand Piano Synth crossfader (`B` flip), A4 recording-tuning lock (`1200·log₂(A4/440)` cents so acoustic + synth blend cleanly), RH/LH solo/mute, and pitch-preserving `0.25×–1.50×` practice speed (`[`/`]`).
- **Publication-Grade Engraving, Print Studio & Export/Import Hub (`Engrave & Print` Mode, `backend/rubato/export/`):**
  - Single-engine **MEI 5.1 → Verovio 6.x WASM** (SMuFL **Leland** [default], **Bravura**, **Petaluma**; physical rastral presets `6.2 / 7.2 / 8.4 mm`; Letter/A4/A5/Concert/Tablet; inline click-to-edit Title/Composer; **Fit to N Pages** solver; manual system/page breaks).
  - Exports & Imports: **Vector PDF** (pure vector SMuFL paths + embedded Noto Serif/Sans fonts), **MusicXML 4.0** (`.musicxml` & compressed `.mxl`), **SMF Type 1 MIDI** (*Expressive Human* & *Score-Quantized*), **Offline Audio Mixdown** (24-bit `WAV`, 24-bit `FLAC`, `320 kbps MP3` with A/B blend & slowed practice rate), **MEI 5.1**, and portable **`.pscribe`** project archives.
- **Optional Stage 3 LLM Musicality Copilot (`backend/rubato/copilot/`):**
  - **Disabled by default** (zero network calls unless explicitly enabled). Supports remote LAN/Tailscale Ollama & OpenAI-compatible servers, Google Gemini API (symbolic + optional multimodal audio), Anthropic Claude, and OpenAI—emitting strictly schema-validated, reviewable, undoable `ScoreCommand[]` diff patches only.
- **Thin Electron Desktop Shell (`desktop/`):**
  - M6 desktop wrapper spawning the authenticated Python 3.12 sidecar with native menus, `.pscribe`/`.musicxml` file associations, and `webContents.printToPDF` parity.

---

## Configuring Optional Providers

### 1. Remote LAN / Tailscale LLM (e.g., `proartp16` Ollama or OpenAI-Compatible)
Open **Settings** (gear icon in the top studio bar) → **Stage 3 Musicality Copilot**:
- Select **Tailscale / Remote Ollama (`proartp16`)** (or **OpenAI-Compatible LAN/Tailscale**).
- Set Endpoint URL to your Tailscale/LAN host, e.g. `http://proartp16:11434` (Ollama) or `http://proartp16:11434/v1` (OpenAI-compatible) and choose your model (e.g. `qwen2.5:14b`).
- Click **Test Connection**, enable Copilot, then open the **Copilot** tab in the Right Inspector to run **Polish Musicality** or natural-language edits.

Or configure via environment variables before launching `./scripts/dev.sh`:
```bash
export RUBATO_COPILOT_ENABLED=1
export RUBATO_COPILOT_PROVIDER=ollama
export RUBATO_COPILOT_ENDPOINT_URL=http://proartp16:11434
export RUBATO_COPILOT_MODEL=qwen2.5:14b
```

### 2. Google Gemini API (Symbolic + Optional Multimodal Audio)
Open **Settings** → **Stage 3 Musicality Copilot** → **Google Gemini API**:
- Choose model (e.g. `gemini-2.5-flash`), set `GEMINI_API_KEY` in your shell environment, and optionally toggle **Allow Audio Excerpts** for multimodal phrasing/expression suggestions.

### 3. Downloading Transkun V2 ONNX Weights (or Remote Tailscale GPU AMT)
Pretrained Transkun V2 weights are **user-downloaded on first run** into `~/.cache/rubato/models/` (configurable via `RUBATO_MODEL_CACHE_DIR`) and verified by SHA-256:
- Check weight status via `GET /api/ml/weights` or trigger download via `POST /api/ml/weights/transkun_v2/download`.
- For commercial-clean zero-caveat local transcription, select `local_basic_pitch` (Apache-2.0).
- To offload transcription to a dedicated GPU host over Tailscale, configure **Remote Tailscale AMT GPU URL** in **Settings** (e.g. `http://proartp16:8421`) or set `RUBATO_AMT_PROVIDER=remote_http` and `RUBATO_AMT_REMOTE_URL=http://proartp16:8421`.

---

## Running Tests & Quality Checks

### Backend (`uv` Python 3.12 — `pytest` & `ruff`)
```bash
cd backend
uv sync
uv run ruff check rubato ../tests
uv run pytest -v
```

### Frontend (`pnpm` — TypeScript, Vite Build, `vitest` & Playwright E2E)
```bash
cd frontend
pnpm install
./node_modules/.bin/tsc --noEmit
./node_modules/.bin/vite build
./node_modules/.bin/vitest run
./node_modules/.bin/playwright test -c ../tests/e2e/playwright.config.ts
```

---

## Documentation & Licensing
- **[Master Design Blueprint (`docs/DESIGN.md`)](docs/DESIGN.md)**
- **[Master Implementation Roadmap (`docs/ROADMAP.md`)](docs/ROADMAP.md)**
- **[Canonical Schema (`shared/schema/README.md`)](shared/schema/README.md)**
- **[Electron Desktop Shell (`desktop/README.md`)](desktop/README.md)**
- **[Third-Party Licenses & Attributions (`THIRD_PARTY_LICENSES.md`)](THIRD_PARTY_LICENSES.md)**
