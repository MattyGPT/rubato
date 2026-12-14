# Rubato — Master Implementation Roadmap (`M0` → `M6`)

> *"Play freely. Engrave faithfully."*  

> **Architecture Reference:** [docs/DESIGN.md](DESIGN.md) · [03-architecture-notation-and-roadmap.md](research/03-architecture-notation-and-roadmap.md)  
> **ML & Eval Reference:** [02-audio-ml-and-musicality-pipeline.md](research/02-audio-ml-and-musicality-pipeline.md)  
> **UX & Scope Reference:** [01-market-and-product-design.md](research/01-market-and-product-design.md)

The roadmap is ordered for **maximum early risk reduction** (proving Verovio engraving + vector PDF, PipeWire native capture, CPU-first ONNX AMT, rubato musicality quantization, and < 5 ms A/B sync before packaging polish) and structured around clean **parallelizable module boundaries**.

---

## Local Host Bootstrap Notes (Verified Environment)

Per the host hardware/toolchain audit in [`02-audio-ml-and-musicality-pipeline.md` §1](research/02-audio-ml-and-musicality-pipeline.md):
- **OS & Audio:** Omarchy Linux (`x86_64`), **PipeWire 1.6.12** + ALSA mics detected (USB Audio, ALC1220 Analog, Webcam C920).
- **CPU / GPU:** Intel Core i9-10920X (12C/24T, **AVX-512F + AVX-512VNNI**), 31 GiB RAM; AMD Polaris `gfx803` (no CUDA/ROCm). **Default ML runtime is CPU-first ONNX Runtime (AVX-512/AVX2/NEON)** with automatic CUDA/CoreML/DirectML acceleration on other hosts.
- **Python Environment:** System Python is `3.14.10`, while `uv` (`0.13.12`) already has **CPython 3.12.16 cached**. Pin `backend/` strictly to **Python 3.12 via `uv`** (`uv python pin 3.12`) for clean prebuilt binary wheels (`onnxruntime`, `torch`, `sounddevice`, `partitura`, `soxr`).
- **Node Tooling:** `node` v26 is installed without `npm`/`pnpm` on PATH. **M0 bootstrap must provision `pnpm` (or `npm`)** alongside Node before scaffolding `frontend/`.

---

## Parallel Module Ownership Map

```text
rubato/
├── shared/schema/           # Single-source JSON Schema + generated TypeScript (`ts/index.ts`) & Pydantic v2 models
├── backend/
│   └── rubato/
│       ├── schema/          # Canonical Pydantic v2 models (Layers 0–3, Commands, Copilot/Provider settings)
│       ├── api/             # FastAPI routes, WebSocket hub, ephemeral token auth, router mount points
│       ├── audio/           # sounddevice capture (PipeWire/CoreAudio/WASAPI), audio file import, FLAC writer, live CQT/tuner DSP
│       ├── ml/              # Pluggable TranscriptionProvider (Transkun V2 ONNX / Basic Pitch / remote HTTP-Tailscale), weight cache
│       ├── musicality/      # Layer 1→2→3 engine (beat_this + PM2S + Playability DP + PS13 + dynamics/pedal + offline chords)
│       ├── copilot/         # Optional pluggable MusicalityCopilotProvider (LAN/Tailscale Ollama & OpenAI-compat, Gemini, Claude, OpenAI)
│       ├── storage/         # Atomic .pscribe unpacked workspace ↔ portable ZIP bundle + history/pinning + library manager
│       └── export/          # MusicXML 4.0 emitter/importer, SMF Type 1 MIDI import/export, offline WAV/FLAC/MP3 mixdown
├── frontend/
│   ├── src/store/           # Canonical Zustand+Immer state, LinkageIndex, Undo/Redo Command Stack
│   ├── src/score-engine/    # Score DOM → MEI 5.1 compiler, Verovio 6.x Web Worker, 60fps SVG Overlay, Vector PDF Worker
│   ├── src/piano-roll/      # GPU-accelerated HTML5 Canvas Piano Roll + CQT Spectrogram underlay + Velocity/CC64 lanes
│   ├── src/waveform/        # Multi-resolution Canvas Waveform + draggable Beat-Warp markers + Loop handles
│   ├── src/audio-player/    # Single AudioContext clock, SpessaSynth (Salamander + A4 RPN tune), Signalsmith Stretch, A/B Mixer
│   └── src/studio-ui/       # Library, Studio, Score & Edit, Engrave & Print modes, Inspector, Shortcuts, PlatformBridge
├── desktop/                 # M6 thin Electron wrapper + Python sidecar supervisor + native printToPDF/dialogs
└── tests/                   # Tier A synthetic Salamander/RIR/detuned fixtures, XSD/PDF validators, Playwright E2E
```

---

## Phased Milestones & Verification Gates

### M0 — Foundation, Canonical Schema & "Hello Engraving" Vertical Slice
*De-risks: Toolchain bootstrap, 4-layer data contracts, Verovio 6.x WASM worker pipeline, MEI 5.1 compilation, and Vector PDF accuracy.*

- **Deliverables:**
  - Bootstrap `uv` Python 3.12 (`backend/`) and provision `pnpm`/`npm` + Vite/React 19/TypeScript (`frontend/`); configure `pytest`, `ruff`, `vitest`, and `playwright`.
  - Author `shared/schema/` single-source models for Layers 0–3, `MusicalityParams`, `ScoreDocument`, and `ProjectCommand` (generating TypeScript + Pydantic v2 bindings).
  - Build `backend/storage` atomic `.pscribe` directory + portable ZIP load/save and `backend/api` authenticated FastAPI/WebSocket skeleton.
  - Build `frontend/score-engine` vertical slice: `Score DOM → MEI 5.1 Compiler → Verovio 6.x WASM Web Worker → Interactive SVG` rendering a rich multi-page grand-staff piano fixture (cross-staff chords, dynamics, slurs, tuplets, pedal brackets, headers).
  - Implement Vector PDF export smoke path (`mmOutput: true`, `scale: 100`, `unit: 9.0`, `staffLineWidth: 0.20`, `Leland` SMuFL `<path>`s + bundled `Edwin`/`Inter` fonts via `pdfkit` + `svg-to-pdfkit`).
- **Parallel Workstreams:** (A) `shared/schema` + `backend/storage` + `backend/api`; (B) `frontend/score-engine` (MEI compiler + Verovio worker + Vector PDF).
- **Demoable Slice:** Launch app, load a sample `.pscribe` grand-staff piece, click notes to inspect canonical IDs, and download a crisp multi-page Letter/A4 Vector PDF.
- **Verification Gate:**
  - `pytest` & `vitest` schema round-trip tests pass 100%.
  - Verovio 6.x WASM engraves a 4-page grand-staff fixture in **< 100 ms** in Chromium.
  - Exported PDF passes automated physical page-size, vector path, and embedded-font assertions (`pypdf`/`pdfinfo`).

---

### M1 — Native Audio Capture, Live Listening Studio & Local AMT Transcription
*De-risks: PipeWire/cross-platform capture reliability, acoustic conditioning (A4 tuning/reverb), live visual latency, and CPU-first ONNX AMT.*

- **Deliverables:**
  - `backend/audio`: Native `sounddevice` 48 kHz / 24-bit lossless FLAC recording, device/channel selection, **Audio File Import** (`WAV/FLAC/MP3/M4A/OGG` via `soundfile`/`ffmpeg`), ambient noise/RT60 & round-trip latency calibration, analytic `soxr` micro-tuning estimator/resampler (`A4 ≠ 440 Hz`), and live ~30 fps WebSocket stream (RMS/peak meters, clipping LED, A4 tuner, 88-key CQT/onset pitch activity).
  - `frontend/studio-ui` + `waveform` + `piano-roll`: **Studio Mode** with mic selector, ambient/A4 calibration wizard, **acoustic-safe visual flash count-in** (plus optional headphone click), drag-and-drop audio import, live scrolling waveform + 88-key live pitch HUD, and basic Waveform + Piano Roll review (with toggleable CQT spectrogram underlay & confidence highlights).
  - `backend/ml`: Pluggable `TranscriptionProvider` with **Transkun V2 ONNX** (user-downloaded on first run into `~/.cache/rubato/models/`; AVX-512/AVX2/NEON CPU + CUDA/CoreML/DirectML GPU tiers), **Basic Pitch (Apache-2.0)** fallback, and `remote_http` provider skeleton ready for future Tailscale/LAN GPU offload, outputting immutable Layer 1 `performance.json` (onsets, offsets, velocity, ~50 Hz CC64 pedal curve, per-note confidence) with progress streaming.
  - `tests/`: Tier A synthetic Salamander + RIR + detuned (`A4 = 432/444 Hz`) audio benchmark fixtures.
- **Parallel Workstreams:** (A) `backend/audio` capture, import & live DSP; (B) `backend/ml` AMT providers & model downloader; (C) `frontend` Studio HUD, Waveform & Piano Roll Canvas.
- **Demoable Slice:** Click Record (or drop an acoustic piano recording), watch < 25 ms live 88-key pitch & A4 tuning HUD, stop, run local offline transcription, and inspect raw notes + pedal + spectrogram over the recorded waveform.
- **Verification Gate:**
  - Zero dropped audio frames in a 5-minute 48 kHz capture test; live visual latency **≤ 25 ms**.
  - Tier A synthetic benchmark: Clean/Augmented Note Onset F1 **≥ 98% / ≥ 93%**, Onset+Offset F1 **≥ 94% / ≥ 86%**, Pedal Frame F1 **≥ 94% / ≥ 88%**, Micro-tuning MAE **≤ 2.5 cents**, Stage-1 CPU RTF **≤ 0.50×** on local i9-10920X.

---

### M2 — Musicality Engine, Non-Destructive Re-Quantization & Synchronized A/B Playback
*De-risks: Turning expressive rubato piano into readable grand-staff engraving AND achieving < 5 ms A/B audio + cursor lock.*

- **Deliverables:**
  - `backend/musicality`: Full Layer 1 → Layer 2 → Layer 3 offline pipeline (**< 3 s** for a 3-min piece): `beat_this` + `PM2S` rubato `TempoMap` & downbeats, key/time signature detection, pre-quantize grace-note/arpeggio/chord-cluster detector, per-beat parsimony quantizer (adaptive/fixed grid, triplets, **swing feel**, pedal-aware durations), `partitura` PS13 enharmonic spelling, `PM2S` + playable-span Viterbi DP hand splitting, intra-hand voice separation, adaptive velocity → `pp`–`ff`/hairpins, hysteresis pedal brackets, and **offline Stage-2 symbolic chord-symbol recognition**.
  - `frontend/audio-player`: Single `AudioContext` master clock synchronizing **`SpessaSynth` (Salamander Grand Piano SF2/SF3, MIDI RPN `0x0001` A4 fine-tuned)** + **`Signalsmith Stretch` (MIT WASM `AudioWorklet`, `0.25×–1.50×` UI standard / `2.0×` headroom, latency-compensated)** + constant-power A/B crossfader (`B` flip) + RH/LH solo/mute + loop region.
  - `frontend/store` + **Score & Edit Mode**: Live `LinkageIndex` linking **Sheet Music ↔ Piano Roll ↔ Waveform** with 60 fps `rAF` cursor tracking and the non-destructive **Musicality Inspector** (sensitivity, grid, swing, rubato, `×2`/`÷2`, key/meter override, hand split + bias, dynamics density, pedal style, chord symbols).
- **Parallel Workstreams:** (A) `backend/musicality` pipeline; (B) `frontend/audio-player` (`SpessaSynth` + `Signalsmith` + A/B clock); (C) Tri-linked workspace & Musicality Inspector UI.
- **Demoable Slice:** Record or import rubato piano → see clean engraved grand-staff sheet music → play back at 75% speed blending Original Mic and tuned Salamander Grand → tweak hand-split, sensitivity, key, or swing live without losing raw audio.
- **Verification Gate:**
  - Impulse-click cross-correlation confirms A/B audio sync drift **≤ 5 ms** at `0.5×`, `1.0×`, and `1.25×`.
  - Tier A / Tier D ((n)ASAP) benchmarks: Beat F1 **≥ 95% / ≥ 90%**, Hand-Split **≥ 97% / ≥ 94%**, Pitch Spelling **≥ 98% / ≥ 97%**, MV2H **≥ 0.90 / ≥ 0.80**; Stage 2 runtime **< 3 s**.
  - Re-quantization tests confirm Layer 0 & Layer 1 hashes remain strictly unchanged.

---

### M3 — Deep Interactive Sheet Music & Piano Roll Editing Studio
*De-risks: Snappy 60 fps direct manipulation over Verovio SVG, full Undo/Redo history, and pinned-edit preservation.*

- **Deliverables:**
  - Full reversible `ProjectCommand` Undo/Redo stack (`history/commands.jsonl`), named Version Snapshots, and `pinned_overrides.json` measure/note locking (`L`) during Layer 2 re-quantization.
  - Interactive Score Overlay (Layer B): click/marquee selection, 60 fps vertical pitch drag with instant Salamander audition, MuseScore/Dorico keyboard editing (`N`, `1–7`, `.`, `A–G`/`0`, `↑`/`↓`, `Cmd/Ctrl+↑`/`↓` octave, `Alt+↑`/`↓` cross-staff LH↔RH, `J` enharmonic flip, `T` tie, `S` slur, `Shift+V` voice switch, `Shift+D/T/K/M/P` popovers), spanner endpoint drag handles, measure insert/delete, clef/key/meter changes.
  - Linked Piano Roll & Waveform editing: note start/end/pitch/velocity drag, CC64 sustain curve drawing, **Guided Confidence Audit (`Tab`)**, **interactive Beat-Warp barline dragging (`W`)** & tap-beat realignment on the waveform.
  - Multi-take recording & take switching inside a project (Layer 0 takes).
- **Parallel Workstreams:** (A) `frontend/score-engine` overlay & notation commands; (B) `frontend/piano-roll` & `waveform` direct manipulation + Confidence Audit; (C) `backend/storage` history, pinning & multi-take management.
- **Demoable Slice:** Audit uncertain notes in 60 seconds with `Tab`, drag a wrong note while hearing it, flip chords LH↔RH with `Alt+↓`, drag a misaligned rubato barline on the waveform, pin edited bars (`L`), re-quantize the rest, and undo/redo cleanly.
- **Verification Gate:**
  - Playwright E2E suite passes full edit → undo → redo → reload persistence workflows.
  - Pitch drag & playback scrolling maintain 60 fps on an 8-page score; pinned measures survive global Layer 2 re-quantization byte-for-byte.

---

### M4 — Engrave & Print Studio, Song Metadata & Complete Export/Import Ecosystem
*De-risks: Publication-grade print layout polish and rock-solid MusicXML 4.0 / MIDI / Vector PDF / Audio interoperability.*

- **Deliverables:**
  - Dedicated **Engrave & Print Mode** (Paper-Accurate Ivory / Pure White / Midnight Practice surfaces, single & facing-page spread preview): **inline click-to-edit** + inspector Song Metadata (Title, Subtitle, Composer, Arranger, Lyricist, Dedication, Opus, Tempo Text, Copyright, optional Recording Provenance), Paper presets (Letter/A4/A5/Concert/Tablet), Margins + Duplex Gutter, Rastral size presets (`verovioUnit`: 6.2 / 7.2 / 8.4 mm), **"Fit to N pages"** layout solver, SMuFL font switcher (`Leland`/`Bravura`/`Petaluma`), manual System/Page Breaks (`Shift+Enter` / `Cmd/Ctrl+Enter` with `breaks: "smart"` / auto), and direct print.
  - Complete verified **Export & Import Suite**:
    - **Vector PDF** (client Worker `pdfkit`+`svg-to-pdfkit` + Chromium `printToPDF` parity fallback).
    - **MusicXML 4.0** Export & Import (`.musicxml` / `.mxl`) validated against official W3C MusicXML 4.0 XSD.
    - **SMF Type 1 MIDI** **Import & Export** (`mido`, Expressive Human & Score-Quantized modes, tempo map + CC64).
    - **Offline Audio Mixdown** (`.wav` 24-bit, `.flac`, `.mp3` 320 kbps: Original, Sampled Piano via `sfizz`/`SpessaSynth`, Custom A/B Blend, or Slowed Practice Track via MIT `Signalsmith Stretch` + `ffmpeg`).
    - Portable `.pscribe` bundle export & import.
- **Parallel Workstreams:** (A) `frontend/studio-ui` Engrave & Print Studio + inline metadata; (B) `backend/export` MusicXML 4.0 + SMF Type 1 MIDI import/export; (C) `backend/export` Offline Audio Mixdown + automated PDF/XSD verification suite.
- **Demoable Slice:** Double-click the score title to name your piece, add composer & copyright, switch between Leland and Bravura, fit cleanly onto 2 facing pages, export a concert-grade Vector PDF, open the `.musicxml` cleanly in MuseScore 4 / Dorico, and bounce an MP3 practice track.
- **Verification Gate:**
  - Exported MusicXML 4.0 passes W3C XSD validation and round-trips through Verovio & `partitura` with zero structural errors.
  - Exported Vector PDF matches Print Preview page count, physical dimensions, and embedded fonts; MIDI & WAV/FLAC/MP3 exports pass automated integrity checks.

---

### M5 — Optional LLM / Multimodal Musicality Copilot & Power-User Studio Features
*De-risks: Safe, non-destructive AI musicality refinement while preserving 100% offline privacy and reliability.*

- **Deliverables:**
  - `backend/copilot`: Pluggable `MusicalityCopilotProvider` supporting **local LLM servers (`localhost`)**, **remote LAN / Tailscale Ollama & OpenAI-compatible endpoints** (e.g., a dedicated GPU host over Tailscale), **Gemini API** (multimodal audio + symbolic), Anthropic Claude, and OpenAI (disabled by default; zero network calls unless explicitly configured & triggered).
  - **Copilot Drawer & Diff Overlay:** One-click *"Polish Musicality"* (tempo/character text, extended jazz/Roman chord symbols, phrasing slurs, articulation & ambiguous hand-split tie-breaking) + natural-language command bar. Every suggestion is A/B previewable and Accept/Rejectable via the Command Stack.
  - **Library Mode:** Visual project dashboard with thumbnails, tags, search/filter (title/composer/key), quick audio preview, duplicate/archive.
  - **Dual Capture (Acoustic + Hardware USB/Bluetooth MIDI):** Simultaneous `python-rtmidi` + `sounddevice` capture for digital/hybrid pianos.
- **Parallel Workstreams:** (A) `backend/copilot` providers & strict `ScorePatch` JSON Schema validator; (B) Copilot diff/preview UI + Library Mode; (C) Hardware MIDI dual-capture integration.
- **Demoable Slice:** Invoke optional Musicality Copilot on a recorded jazz ballad to suggest *"Slow ballad, with rubato"*, jazz chord extensions, and phrasing slurs; audition and accept/reject each change individually.
- **Verification Gate:**
  - Automated offline CI test confirms 100% of core app features pass with network disabled.
  - Malformed/adversarial LLM responses are rejected cleanly by schema validation with zero score corruption; accepted patches undo/redo cleanly.

---

### M6 — Desktop Packaging, Large-Score Hardening & Release Readiness
*De-risks: Turnkey cross-platform desktop installation, 20–30 page score responsiveness, and clean first-run onboarding.*

- **Deliverables:**
  - `desktop/`: Thin Electron shell spawning the authenticated local Python 3.12 backend sidecar, native OS menus, `.pscribe` / `.musicxml` file associations, native open/save dialogs (`PlatformBridge`), and `webContents.printToPDF`.
  - **First-Run Model & SoundFont Manager:** Guided download + SHA-256 verification for Transkun V2 ONNX weights, `beat_this`/`PM2S` models, and Salamander Grand Piano SF2/SF3 (plus `THIRD_PARTY_LICENSES.md` / About credits), with ONNX-only runtime slimming where possible.
  - **Two-Phase Windowed Re-Engraving Optimization:** Verified on 20–30 page piano sonatas/concertos (< 20–50 ms active-page edit latency while full layout reflows asynchronously).
  - Cross-platform installers (Linux AppImage / Flatpak, macOS Universal DMG, Windows NSIS) + full regression suite.
- **Demoable Slice:** Double-click a `.pscribe` project on desktop, launch straight into the studio, record, edit, play back, and print with zero terminal setup.
- **Verification Gate:**
  - Clean-environment Linux (PipeWire) install smoke test passes end-to-end.
  - Cold start to interactive UI **< 3 s**; 25-page score interactive edit latency **< 50 ms**; 100% green `pytest`, `vitest`, Playwright E2E, and Tier A–D quality benchmarks.
