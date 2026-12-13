# Rubato

> *"Play freely. Engrave faithfully."*  
> **Status:** Milestone `M0` Active (Foundation, Canonical Schema, Engraving Engine & M1 Audio/ML Backend)

A local-first, publication-grade **Acoustic-to-Engraved-Score Piano Studio**. Sit down at an acoustic or digital piano, press **Record**, play naturally with full rubato, dynamics, and sustain pedal, and get both the lossless audio recording and clean, editable, concert-printable sheet music—all permanently synchronized.

---

## Core Capabilities

- **Live Listening & Dual-Truth Capture:** Native low-latency microphone capture (PipeWire/ALSA, CoreAudio, WASAPI at 48 kHz / 24-bit FLAC), optional simultaneous USB-MIDI, ambient noise/reverb & **automatic A4 tuning detection**, acoustic-safe visual flash count-in, and < 25 ms live 88-key pitch preview.
- **SOTA Local Polyphonic Transcription & Musicality:** Offline-by-default **Transkun V2** (user-downloaded on first run into `~/.cache/rubato/models/`, never committed to git; CPU-first ONNX Runtime AVX-512/AVX2/NEON + CUDA/CoreML/DirectML) with Apache-2.0 **Basic Pitch** fallback and pluggable `TranscriptionProvider` (supporting future remote LAN / Tailscale HTTP GPU offload). Feeds a fast **< 3 s** musicality engine (`beat_this` + `PM2S` rubato beat/downbeat tracking, parsimony quantization, `partitura` PS13 enharmonic spelling, playable-span LH/RH hand splitting, multi-voice separation, dynamics/hairpins, pedal brackets, and offline chord symbols).
- **Optional Pluggable LLM Musicality Copilot:** Strictly opt-in and **disabled by default** for 100% local-first privacy. Explicitly supports **remote LAN / Tailscale Ollama & OpenAI-compatible endpoints** (e.g., a dedicated GPU host such as `proartp16` over Tailscale) and **Gemini API** (plus Anthropic Claude and OpenAI), emitting reviewable, undoable `ScoreCommand[]` diff patches for expressive character text, phrasing slurs, jazz/extended chords, and natural-language edits.
- **Tri-Linked Synchronized Workspace & A/B Playback:** Linked **Sheet Music + Piano Roll (w/ Spectrogram) + Beat-Warp Waveform** locked to a single `AudioContext` clock (< 5 ms drift) blending Original Mic Audio (`Signalsmith Stretch` pitch-preserving `0.25×–1.50×`) against an A4-tuning-matched **Salamander Grand Piano** (`SpessaSynth`).
- **Publication-Grade Single-Engine Engraving & Exports:** Canonical non-destructive 4-layer `.pscribe` project format (`ppq = 960`) compiling to **MEI 5.1 → Verovio 6.x WASM** (SMuFL **Leland** / **Bravura** / **Petaluma**) with 60 fps interactive overlay, facing-page Print Preview, crisp **Vector PDF**, **MusicXML 4.0** (import/export), **SMF Type 1 MIDI** (import/export), and **WAV/FLAC/MP3** audio mixdowns.
- **Platform Architecture:** Local-First Web App (`M0`–`M5`) evolving into a thin **Electron Desktop Shell** (`M6`) for deterministic Chromium `AudioWorklet` + SVG/Canvas behavior across Linux, macOS, and Windows.

---

## Quick Start (Development)

### Backend (Python 3.12 via `uv`)
```bash
cd backend
uv sync
uv run pytest
uv run ruff check
uv run python -m rubato.api.main
```

### Frontend (Vite + React 19 + TypeScript)
```bash
cd frontend
pnpm install
pnpm dev
```

---

## Documentation Index

### Master Entry Points
- **[Master Design Blueprint (`docs/DESIGN.md`)](docs/DESIGN.md)** — Authoritative synthesis of Rubato's vision, 4-stage hybrid audio/ML/LLM pipeline, 4-layer `.pscribe` data model, Verovio 6.x interactive + PDF engraving architecture, synchronized A/B playback, UX modes/shortcuts, license audit, and confirmed product decisions.
- **[Master Implementation Roadmap (`docs/ROADMAP.md`)](docs/ROADMAP.md)** — Actionable `M0`–`M6` milestone plan with parallel module boundaries, quantitative verification gates, and local host bootstrap instructions (`uv` Python 3.12, `pnpm`, AVX-512 CPU-first ONNX).
- **[Canonical Schema (`shared/schema/README.md`)](shared/schema/README.md)** — Single-source Pydantic v2, JSON Schema Draft 2020-12, and TypeScript definitions for Layers 0–3, History/Commands, and Copilot/Provider settings.

### Deep Research Specifications
1. **[Market Research, Competitive Analysis & Product/UX Design (`docs/research/01-market-and-product-design.md`)](docs/research/01-market-and-product-design.md)** — 10-product competitive benchmark, 8 failure modes & antidotes, full-lifecycle feature spec, dark-studio + paper-accurate ivory design system, workflows, shortcuts, naming analysis, and v1.0 vs. v1.5+ scoping.
2. **[Audio DSP, Piano Transcription ML & Musicality Pipeline (`docs/research/02-audio-ml-and-musicality-pipeline.md`)](docs/research/02-audio-ml-and-musicality-pipeline.md)** — Local hardware & PipeWire audit, 4-paradigm comparison (DSP vs. Neural AMT vs. Multimodal LLMs vs. Hybrid), SOTA model benchmarks & licensing, real-room acoustic conditioning, musicality & quantization algorithms, synchronized playback DSP, and 4-tier automated quality benchmarks.
3. **[Notation Engine, System Architecture & Implementation Roadmap (`docs/research/03-architecture-notation-and-roadmap.md`)](docs/research/03-architecture-notation-and-roadmap.md)** — Engraving engine comparison (Verovio 6.x vs. VexFlow 5 vs. OSMD 3 vs. LilyPond 2.26 vs. custom SMuFL), platform stack tradeoffs, canonical `.pscribe` TypeScript/JSON schemas, bi-directional ID/timestamp linkage, export/interop architecture, and detailed `M0`–`M6` plan.
