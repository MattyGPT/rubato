<div align="center">

# Rubato

### *Play freely. Engrave faithfully.*

**A local-first, publication-grade Acoustic-to-Engraved-Score Piano Studio.**  
Sit down at an acoustic or digital piano, play naturally with full rubato, dynamics, and sustain pedal, and get both a lossless `48 kHz / 24-bit FLAC` recording and concert-printable grand-staff sheet music—permanently synchronized to the millisecond.

[![Python 3.12](https://img.shields.io/badge/Python-3.12%20(uv)-3776AB?style=flat-square&logo=python&logoColor=white)](backend/pyproject.toml)
[![React 19](https://img.shields.io/badge/React-19%20%2B%20TypeScript-61DAFB?style=flat-square&logo=react&logoColor=101217)](frontend/package.json)
[![Verovio 6.x](https://img.shields.io/badge/Engraving-Verovio%206.x%20SMuFL-D4A754?style=flat-square)](docs/DESIGN.md)
[![Transkun V2](https://img.shields.io/badge/Local%20AMT-Transkun%20V2%20%2B%20Basic%20Pitch-10B981?style=flat-square)](backend/rubato/ml/)
[![Zero-GPL Core](https://img.shields.io/badge/Core%20License-Zero--GPL%20Clean-6366F1?style=flat-square)](THIRD_PARTY_LICENSES.md)

<br />

<img src="docs/screenshots/01-score-and-edit.png" alt="Rubato Score & Edit tri-linked piano transcription and engraving studio" width="100%" />

</div>

---

## Why Rubato?

Most transcription tools discard your real performance the moment they emit rough MIDI, lock your sheet music behind cloud subscriptions, or break down the second you play with real rubato, sustain pedal, or an acoustic piano tuned slightly flat of A440.

**Rubato** unifies five non-negotiable pillars into one fast, private, local-first piano studio:

1. **Dual-Truth Capture:** Permanently binds immutable `48 kHz / 24-bit` lossless FLAC audio to millisecond-exact polyphonic performance events and the canonical grand-staff Score DOM (`ppq = 960`)—never throwing away the human performance.
2. **Musicality-First, Non-Destructive Transcription:** Rubato tempo curves, sustain pedal (`Ped. *` / brackets), calibrated dynamics (`ppp`–`fff`), key- & voice-leading-aware enharmonic spelling, playable-span LH/RH hand separation, multi-voice polyphony, and chord symbols are live, re-computable parameters that protect user-pinned bars (`L`) byte-for-byte.
3. **Tri-Linked Synchronized Editing:** **Sheet Music ↔ Piano Roll (w/ CQT Spectrogram) ↔ Beat-Warp Waveform** stay locked to a single `AudioContext` master clock with sub-pixel notehead playhead interpolation, score-driven sustain pedal synthesis, pitch-preserving slow-down (`0.25×–1.50×`), and automatic A4 micro-tuning lock.
4. **Publication-Grade Single-Engine Engraving:** True 1:1 WYSIWYG parity between on-screen Print Preview and crisp multi-page **Vector PDF** using **Verovio 6.x WASM** + SMuFL typography (**Leland**, **Bravura**, **Petaluma**).
5. **100% Local-First Core + Built-In Offline Commands + Optional Pluggable LLM Copilot:** Zero cloud paywalls or mandatory uploads. Everyday editing commands run locally in **0 ms**, while an opt-in Stage 3 Musicality Copilot supports a **Local LLM Server** (`http://127.0.0.1:11434` — Ollama, LM Studio, or llama.cpp), **remote LAN / Tailscale GPU hosts** (your own Tailnet URL), **Google Gemini multimodal**, Claude, and OpenAI—strictly emitting reviewable, undoable diff patches that preserve every played piano key by default.

---

## Visual Tour

### 1. Tri-Linked Score & Edit Workspace
*Synchronized Transport Bar (`125%` louder Synth Volume, constant-power `Mic ↔ Synth` crossfader, `A4 = 439.2 Hz` tuning lock), Beat-Warp Waveform strip, Paper-Accurate Ivory (`#FCFBF7`) Leland grand staff with interactive Key / Custom Top-Bottom Meter / Tempo popovers, 88-key Piano Roll with velocity & CC64 lanes, and Right Inspector showing canonical Score DOM ↔ Layer 1 millisecond linkage and 1-click Measure Key/Meter/Pedal controls.*

![Score & Edit tri-linked workspace](docs/screenshots/01-score-and-edit.png)

### 2. Live Listening & Capture Studio
*Native PipeWire/ALSA/CoreAudio/WASAPI device selector with Live Input Monitor (`Monitor ON`), Pianist Countdown (`Off / 3s / 5s / 10s`), live Room Noise / RT60 / A4 Tuning calibration wizard, local **Transkun V2 SOTA** engine selector (`3 engines ready`), drag-and-drop audio import, and ~30 fps scrolling waveform + glowing 88-key CQT pitch HUD.*

![Live Listening & Capture Studio](docs/screenshots/02-studio-live-capture.png)

### 3. Engrave & Print Studio
*Concert-ready Paper-Accurate Ivory preview (toggleable to Pure White or Midnight Practice) with inline click-to-edit Title/Composer headers, SMuFL font switching (`Leland` / `Bravura` / `Petaluma`), physical Rastral staff gauges (`6.2 / 7.2 / 8.4 mm`), **Fit to N Pages** solver, manual System/Page break toggles, US Letter / A4 / Concert / Tablet presets, and 1-click **Vector PDF** export.*

![Engrave & Print Studio](docs/screenshots/03-engrave-and-print.png)

### 4. Musicality Copilot & Instant Offline Command Mode
*Ask natural-language musical edits (`"add pedal pause marks"`, `"add a pedal symbol at the beginning"`, `"change time signature to 7/8 at bar 3"`, `"add mf at bar 2"`) in **Offline Command Mode (0 ms · Zero LLM)** or via an external LLM, with **Preserve Played Pitches (Locked)** protecting every played piano key and reviewable `Accept / Reject` diff cards backed by full Undo/Redo.*

![Musicality Copilot Offline Command Mode](docs/screenshots/04-copilot-and-settings.png)

### 5. Engine & Copilot Settings (Local LLM · Tailscale/LAN Remote · Gemini Multimodal · Model Installer)
*Disabled by default for 100% offline privacy. Configure 1-click presets for a **Local LLM Server (This Machine)** (`http://127.0.0.1:11434`, LM Studio, or llama.cpp), **Tailscale / LAN Remote LLM** (enter your own Tailnet hostname/IP + 1-click **Fetch Models**), **OpenAI-compatible** servers, **Google Gemini API** (symbolic + optional 20s valid mono FLAC multimodal audio excerpt), Anthropic Claude, or OpenAI—plus Stage 1 AMT provider selection and guided dependency/model installation.*

![Engine & Copilot Settings Modal](docs/screenshots/05-settings-tailscale-gemini.png)

---

## 4-Stage Hybrid Audio, ML & Musicality Pipeline

```mermaid
flowchart LR
    MIC["Mic / Line-In / Audio Import<br/>sounddevice (PipeWire/CoreAudio/WASAPI)<br/>WAV • FLAC • MP3 • M4A • OGG"] --> S0["Stage 0: Live DSP & Conditioning<br/>&lt;1 ms/frame 88-key HUD • A4 Tuner • RT60<br/>Analytic soxr VHQ • 48kHz/24-bit FLAC"]
    S0 -->|"Layer 0: Immutable Audio"| S1["Stage 1: Local Neural Piano AMT<br/>Transkun V2 (CPU/GPU) • Basic Pitch ONNX<br/>Spectral Baseline • Remote HTTP/Tailscale"]
    S1 -->|"Layer 1: Exact ms Notes & CC64"| S2["Stage 2: Offline Musicality Engine (&lt;0.5s)<br/>Rubato TempoMap • Parsimony DP Quantizer<br/>Viterbi LH/RH + Voices • PS13 Spelling • Chords"]
    S2 -->|"Layer 2: Re-Computable"| L3["Layer 3: Canonical Score DOM (ppq=960)<br/>MEI 5.1 → Verovio 6.x WASM (Worker)<br/>60fps Interactive Overlay &amp; Vector PDF"]
    S2 -.->|"0ms Offline NL or Opt-In LLM"| S3["Stage 3: Musicality Copilot<br/>Offline NL Parser • Tailscale Ollama • Gemini<br/>Preserve Played Pitches • Undoable Diffs"]
    S3 -.->|"Accept / Reject"| L3
    S0 --> PB["Synchronized A/B Playback (&lt;5 ms)<br/>Single AudioContext • WSOLA Time-Stretch<br/>Grand Piano Synth (A4-Locked + Score Pedal)"]
    L3 --> PB
```

### Real Measured Benchmarks (Intel Core i9-10920X CPU, Python 3.12, Chromium)

| Subsystem | Measured Performance | Quality / Gate |
| :--- | :--- | :--- |
| **Live Mic DSP (`LiveDSPEngine`)** | **0.42 ms mean** / 0.52 ms p99 per frame (30 fps) | `< 25 ms/frame` gate |
| **Acoustic A4 Micro-Tuning Estimator** | **0.38 cents MAE** across 432–444 Hz + RT60 reverb | `≤ 2.5 cents` MAE gate |
| **Analytic `soxr` VHQ Timestamp Recovery** | **< 0.01 ms** max round-trip error (`t_orig = t' · r`) | `< 1.0 ms` gate |
| **Stage 1 Local Transkun V2 (CPU, 6 threads)** | **0.474× RTF** (>2.1× faster than real time on 12s two-hand clip) | **F1 = 1.000** (432 Hz reverb) / **R = 1.000, F1 = 0.877** (polyphonic) |
| **Stage 1 Basic Pitch ONNX Fallback** | **0.027× RTF** (~37× faster than real time) | Commercial-clean Apache-2.0 |
| **Stage 2 Offline Musicality Pipeline** | **96 ms** (Nocturne, 563 notes) / **308 ms** (3-min, 1,500 notes) | `< 3.0 s` gate |
| **Verovio 6.4.1 WASM Multi-Page Engraving** | **~81 ms median** (44-measure, 568-note, 3-page grand staff) | `< 100 ms` gate |
| **MusicXML 4.0 & `.mxl` Round-Trip** | **568 / 568 notes** exact pitch, tick, chord, tuplet & spanner parity | Valid `<score-partwise version="4.0">` |

---

## Non-Destructive 4-Layer `.pscribe` Architecture

Projects live as atomic unpacked `.pscribe/` directories during editing (temp file + `fsync` + `os.replace`) and export as self-contained `.pscribe` ZIP containers (`ZIP_STORED` for lossless FLAC/peaks, `ZIP_DEFLATED` for JSON/XML):

| Layer | Path inside `.pscribe/` | Mutability & Role |
| :--- | :--- | :--- |
| **Layer 0: Raw Audio** | `audio/takes/*.flac`, `audio/peaks/*.peaks.bin`, `audio/audio_meta.json` | **Immutable captures.** Lossless `48 kHz / 24-bit` FLAC, multi-resolution RBPK peak pyramids, detected `A4 Hz`, noise floor, RT60, latency. |
| **Layer 1: Raw ML Performance** | `transcriptions/run_*.json` | **Immutable per run.** Exact millisecond `PerformanceNote[]` (`onsetMs`, `offsetMs`, `effectiveOffsetMs`, `pitchMidi`, `velocity`, `onsetConfidence`, `frameConfidence`), CC64/66/67 `PedalControlEvent[]`, `RawBeatDetection[]`. |
| **Layer 2: Musicality Interpretation** | `musicality.json` | **100% re-computable.** `MusicalityParams`, piecewise-monotonic rubato `TempoMap` (`BeatAnchor[]` honoring user Beat-Warp locks), per-note hand/voice/spelling assignments, dynamics, pedal spans, chord symbols. |
| **Layer 3: Canonical Score DOM** | `score.json`, `history/pinned_overrides.json`, `history/commands.jsonl`, `history/snapshots/*.json` | **Single source of notation truth (`ppq = 960`).** Full metadata, `pageSetup`, measures, multi-voice grand staff notes/chords/tuplets/grace notes, spanners (`slur`, `hairpin`, `pedal`, `tie`, `octave_shift`), bi-directional `sourcePerfNoteIds[]`, reversible Undo/Redo log, and named snapshots. |

---

## Full Feature Matrix

- **Live Listening & Capture Studio:** PipeWire/ALSA/CoreAudio/WASAPI device negotiation (automatically resampling 32 kHz / 44.1 kHz hardware mics to 48 kHz / 24-bit FLAC via stateful `soxr.ResampleStream`), Live Input Monitor (`Monitor ON`), Pianist Countdown (`Off / 3s / 5s / 10s`), live Room/A4 Calibration, drag-and-drop `WAV/FLAC/MP3/M4A/OGG` import, and **Auto-Transcribe on Stop**.
- **Musicality & Non-Destructive Re-Quantization:** Interactive **Key Signature** (all 15 Major & 15 Minor keys + Auto), **Custom Independent Top (`1–32`) / Bottom (`1|2|4|8|16|32`) Time Signatures** (supporting `7/8`, `11/16`, `13/8`, etc.), interactive **Tempo Popover** (`20–300 BPM`, Tap Tempo, Italian markings, `÷2 / 1× / ×2`), mid-song Key / Meter / Tempo changes from any Bar `N`, playable-span LH/RH split, triplets/swing, dynamics density, pedal style, and offline chord symbols—always preserving locked/pinned bars (`L`).
- **Direct Interactive Editing:** 60 fps vertical note pitch drag with instant piano audition, MuseScore/Dorico keyboard entry, Guided Confidence Audit (`Tab`/`Shift+Tab`), 1-click Measure Pedal buttons (`Ped. *` / `Bracket` / `Ped. Line` / `Clear`), 88-key Canvas Piano Roll with CQT Spectrogram underlay, draggable Beat-Warp barlines on the Waveform, Named Version Snapshots, and deep Command-pattern Undo/Redo.
- **Synchronized A/B Playback (`< 5 ms` lock):** Single `AudioContext` master clock blending recorded FLAC (`TimeStretchPlayer` `0.25×–1.50×`) against the A4-tuned Grand Piano Synth (`0%–200%` Synth Volume slider, `B` instant A/B flip, RH/LH solo/mute, loop region, and **score-authoritative sustain pedal physics** responding directly to every `Ped. *` / bracket edit!).
- **Complete Export & Import Suite:**
  - **Vector PDF (`.pdf`)** — Client-side Single-Engine Verovio `mmOutput: true` → `pdfkit` + `svg-to-pdfkit` with pure vector SMuFL `<path>`s and embedded Noto Serif/Sans fonts.
  - **MusicXML 4.0 (`.musicxml` & `.mxl`)** — Deterministic bidirectional emitter & importer (`divisions=960`).
  - **SMF Type 1 MIDI (`.mid`)** — Import & Export in both *Expressive Human* (Layer 1 ms + CC64) and *Score-Quantized* (Track 0 Conductor, Track 1 RH, Track 2 LH) modes.
  - **Offline Audio Mixdown (`.wav` 24-bit, `.flac` 24-bit, `.mp3` 320 kbps)** — Original, Grand Piano Synth, equal-power A/B Blend, or pitch-preserving slowed practice track.
  - **MEI 5.1 (`.mei`)** & portable **`.pscribe`** project archives.
- **Built-In Offline Command Mode & Optional Stage 3 LLM Copilot:** Instant 0 ms offline commands (`"add pedal pause marks"`, `"add a pedal symbol at the beginning"`, `"break pedal at chord changes"`, `"change time signature to 7/8 at bar 3"`, `"add mf at bar 2"`, etc.) plus optional **Local LLM Server** (`localhost`), remote LAN/Tailscale Ollama or OpenAI-compatible servers, Gemini multimodal, Claude, and OpenAI—guarded by **Preserve Played Pitches**, strict timeouts, and a live **Cancel** button.

---

## Quick Start

### 1. Standalone Zero-HMR App Mode *(Recommended for Piano Recording)*
Runs compiled frontend + Python 3.12 backend on a single loopback port (`127.0.0.1:8765`) with an ephemeral Bearer token, busy-port guard, and **zero Vite HMR reloads** while recording:

```bash
./scripts/run.sh
```

Options:
- `./scripts/run.sh --rebuild` — Rebuild `frontend/dist` before launching.
- `./scripts/run.sh --no-browser` — Launch server without opening a browser window.
- `./scripts/run.sh --check` — Automated end-to-end startup & auth smoke check.
- `RUBATO_AUTO_PORT=1 ./scripts/run.sh` — Auto-select a free port if `8765` is busy.

### 2. Install Omarchy / Linux App Launcher Entry (`Super + Space` → `Rubato`)
```bash
./scripts/install-desktop-entry.sh
```
Installs `~/.local/share/applications/rubato.desktop` and the Rubato SVG icon so you can launch Rubato straight from your desktop launcher.

### 3. Developer HMR Mode (FastAPI + Vite Dev Server)
```bash
./scripts/dev.sh           # Launches authenticated FastAPI (8765) + Vite HMR (5173)
./scripts/dev.sh --check   # Automated dev-stack smoke check
```

### 4. Electron Desktop Shell (`desktop/`)
See [`desktop/README.md`](desktop/README.md) for M6 cross-platform Electron packaging (Linux AppImage, macOS Universal DMG, Windows NSIS, native OS menus, `.pscribe`/`.musicxml` file associations, and `webContents.printToPDF` parity).

---

## Configuring Optional Providers

### Local LLM Server (This Machine — 100% Private)
1. Click the **Settings** gear icon in the top bar → **Stage 3 Musicality Copilot**.
2. Select **Local LLM Server (This Machine)** (`http://127.0.0.1:11434` for Ollama, or pick quick localhost presets for LM Studio `:1234/v1` / llama.cpp `:8080/v1`).
3. Click **Fetch Models** (or pull a model via the Dependency Setup panel), **Test Connection**, and **Save Settings**.

### Remote LAN / Tailscale LLM (Your Own Tailnet GPU Host)
1. Click the **Settings** gear icon in the top bar → **Stage 3 Musicality Copilot**.
2. Select **Tailscale / LAN Remote LLM** or **OpenAI-Compatible LAN/Tailscale**.
3. Enter your Tailnet endpoint (e.g. `http://gpu-host.tailnet.ts.net:11434` or `http://100.x.y.z:11434/v1`), click **Fetch Models** to pick an installed model in 1 click, click **Test Connection**, and **Save Settings**.

### Google Gemini API (Symbolic + Optional 20s Multimodal Audio Excerpt)
1. Open **Settings** → **Google Gemini API**.
2. Paste your API key into the memory-only **API Key (Direct)** input (or export `GEMINI_API_KEY` in your shell) and optionally enable **Allow Audio Excerpts**.

### Local AMT Engines (`Transkun V2` + `Basic Pitch ONNX`) & Guided First-Run Installer
- On first launch (or anytime via **Settings → Check & Install Dependencies**), Rubato probes local dependencies and offers explicit approval-gated 1-click auto-installation for **Transkun V2** (`torch` CPU-only + `transkun` isolated inside Rubato's venv), **Basic Pitch ONNX** (Apache-2.0 commercial-clean fallback cached in `~/.cache/rubato/models/`), and optional local Ollama models.
- To offload transcription to a dedicated GPU host over Tailscale, configure **Remote Tailscale AMT GPU URL** in Settings (e.g. `http://gpu-host.tailnet.ts.net:8421` or `http://100.x.y.z:8421`).

---

## Keyboard Shortcuts Reference

| Shortcut | Action | Shortcut | Action |
| :--- | :--- | :--- | :--- |
| `Space` | Play / Pause (or Stop recording in Studio) | `↑` / `↓` | Diatonic pitch nudge (±1 step) |
| `B` | Instant A/B flip (Original Mic ↔ Grand Piano) | `Cmd/Ctrl + ↑/↓` | Octave shift (±12 semitones) |
| `[` / `]` | Practice speed −10% / +10% (`0.25×–1.50×`) | `Alt + ↑/↓` | Move note across grand staff (RH ↔ LH) |
| `P` | Toggle 88-key Canvas Piano Roll | `J` | Flip enharmonic spelling (`F♯` ↔ `G♭`) |
| `Shift + S` | Toggle CQT Spectrogram underlay | `T` | Toggle tie on selected note |
| `W` | Toggle Beat-Warp barline dragging on Waveform | `L` | Lock / Pin selected measure during re-quantize |
| `Tab` / `Shift + Tab` | Step through Guided Confidence Audit notes | `Delete` / `Backspace` | Delete selected note |
| `N` | Toggle Note Input mode (`1–7` durations, `.` dot, `A–G` pitch) | `Cmd/Ctrl + Z` / `Shift + Z` | Undo / Redo |

---

## Running Tests & Verification

### Backend (`uv` Python 3.12 — 67 `pytest` tests + `ruff`)
```bash
cd backend
uv sync
uv run --no-sync ruff check rubato ../tests/backend
uv run --no-sync pytest -v
```

### Frontend (`pnpm` — TypeScript, Vite Build, 40 `vitest` tests & 4 Playwright E2E specs)
```bash
cd frontend
pnpm install
./node_modules/.bin/tsc --noEmit
./node_modules/.bin/vite build
./node_modules/.bin/vitest run
./node_modules/.bin/playwright test -c ../tests/e2e/playwright.config.ts --workers=1
```

### Standalone & Dev Launcher Smoke Checks
```bash
./scripts/run.sh --check
./scripts/dev.sh --check
```

---

## Repository Map

```text
rubato/
├── shared/schema/           # Single-source Draft 2020-12 JSON Schemas + TypeScript (@rubato/schema)
├── backend/
│   └── rubato/
│       ├── schema/          # Canonical Pydantic v2 models (Layers 0–3, Commands, Copilot/AMT settings)
│       ├── api/             # FastAPI app factory, Bearer auth, WS hub, FLAC/peaks streaming, static SPA
│       ├── audio/           # sounddevice PipeWire/ALSA/CoreAudio/WASAPI capture, monitor, live DSP, tuning, peaks
│       ├── ml/              # Pluggable TranscriptionProvider (Transkun V2, Basic Pitch ONNX, Spectral, Remote HTTP)
│       ├── musicality/      # Offline Layer 1→2→3 engine (beats, quantizer, PS13 spelling, Viterbi hands/voices, chords)
│       ├── copilot/         # Optional Stage 3 LLM Copilot (Tailscale Ollama, OpenAI-compat, Gemini, Claude, OpenAI)
│       ├── storage/         # Atomic .pscribe unpacked workspace ↔ portable ZIP, snapshots, command log, pinning
│       └── export/          # MusicXML 4.0 (.musicxml/.mxl), SMF Type 1 MIDI, offline WAV/FLAC/MP3 audio mixdown
├── frontend/
│   └── src/
│       ├── score-engine/    # Score DOM → MEI 5.1 compiler, Verovio 6.x WASM worker, 60fps overlay, Vector PDF
│       ├── audio-player/    # Single AudioContext PlaybackEngine, Grand Piano Synth, WSOLA TimeStretchPlayer, TimeMap
│       ├── piano-roll/      # High-DPI 88-key Canvas Piano Roll + CQT Spectrogram + Velocity/CC64 lanes
│       ├── waveform/        # Multi-resolution Canvas Waveform + draggable Beat-Warp barlines & loop handles
│       ├── store/           # Zustand/Immer state, LinkageIndex, reversible Commands, 0ms Offline Copilot parser
│       └── studio-ui/       # Library, Studio Capture, Score & Edit, Engrave & Print, Transport, Inspector, Modals
├── desktop/                 # Thin Electron desktop shell (M6) + context-isolated PlatformBridge preload
├── scripts/                 # run.sh (zero-HMR standalone), dev.sh (HMR dev), install-desktop-entry.sh
├── docs/                    # Master Design Blueprint, Roadmap, Deep Research specs, and studio screenshots
└── tests/                   # Backend pytest suites, Nocturne .pscribe & synthetic audio fixtures, Playwright E2E
```

---

## Architecture, Research Docs & Licensing

- **[Master Design Blueprint (`docs/DESIGN.md`)](docs/DESIGN.md)** — Product pillars, 4-stage hybrid pipeline, 4-layer `.pscribe` data model, single-engine Verovio engraving + PDF parity, and confirmed architecture decisions.
- **[Master Implementation Roadmap (`docs/ROADMAP.md`)](docs/ROADMAP.md)** — `M0`–`M6` milestone plan, module boundaries, and quantitative verification gates.
- **[Canonical Schema (`shared/schema/README.md`)](shared/schema/README.md)** — Single-source Pydantic v2, JSON Schema, and TypeScript contracts.
- **[Deep Research Specs (`docs/research/`)](docs/research/)** — [Market & UX Design](docs/research/01-market-and-product-design.md) · [Audio DSP, ML & Musicality Pipeline](docs/research/02-audio-ml-and-musicality-pipeline.md) · [Notation Engine & System Architecture](docs/research/03-architecture-notation-and-roadmap.md).
- **[Third-Party Licenses & Attributions (`THIRD_PARTY_LICENSES.md`)](THIRD_PARTY_LICENSES.md)** — Zero-GPL core runtime summary: MIT/Apache-2.0/BSD-2-Clause core stack, dynamically loaded LGPLv3 Verovio WASM, SIL OFL 1.1 fonts (`Leland`, `Bravura`, `Petaluma`, `Noto Serif/Sans`), CC-BY 3.0 Salamander Grand Piano attribution, and Transkun V2 / MAESTRO v3 CC BY-NC-SA 4.0 weight notice with Apache-2.0 Basic Pitch fallback.
