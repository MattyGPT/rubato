# Rubato — Master Design Blueprint

> *"Play freely. Engrave faithfully."*  
> **Status:** Confirmed Architecture & Product Design Blueprint (v1.0)  
> **Deep-Dive Sources:**
> - [01-market-and-product-design.md](research/01-market-and-product-design.md) — Competitive landscape, full feature spec, UX design system, naming, v1.0 vs. v1.5+ scope
> - [02-audio-ml-and-musicality-pipeline.md](research/02-audio-ml-and-musicality-pipeline.md) — Hardware audit, 4-stage hybrid audio/ML/LLM pipeline, musicality algorithms, playback DSP, eval benchmarks
> - [03-architecture-notation-and-roadmap.md](research/03-architecture-notation-and-roadmap.md) — Engraving engine, platform stack, canonical `.pscribe` schema, export interop, implementation roadmap

---

## 1. Product Vision & Five Non-Negotiable Pillars

**Thesis:** Unify live acoustic/digital piano recording, SOTA local polyphonic transcription, musicality-first non-destructive interpretation, synchronized audio-to-score editing, and *Behind Bars*-grade printable engraving into one local-first **Acoustic-to-Engraved-Score Piano Studio**.

1. **Dual-Truth Capture:** Permanently bind lossless original audio (`48 kHz / 24-bit FLAC`) to millisecond-exact ML performance events and the engraved score—never discarding the human performance.
2. **Musicality-First, Non-Destructive Transcription:** Treat rubato tempo curves, sustain pedal (CC64), calibrated dynamics (`pp`–`ff`), enharmonic spelling, playable-span hand splits, multi-voice polyphony, and chord symbols as first-class, re-computable parameters that protect manually pinned edits.
3. **Tri-Linked Synchronized Editing:** Sheet Music, Piano Roll (with optional CQT spectrogram underlay), and Audio Waveform operate as one synchronized instrument with **< 5–10 ms** A/B audio-to-synth blending and pitch-preserving slow-down (`0.25×–1.50×`).
4. **Publication-Grade Single-Engine Engraving:** True WYSIWYG parity between on-screen Print Preview and crisp Vector PDF using **Verovio 6.x** + SMuFL typography (**Leland** [default], **Bravura**, **Petaluma**) and editorial serif (**Edwin** [default] / **EB Garamond**).
5. **100% Local-First Core + Optional Pluggable LLM Copilot:** Zero cloud paywalls, track-length caps, or mandatory uploads. An opt-in pluggable multimodal/symbolic LLM Musicality Copilot adds optional high-level phrasing, character text, chord polish, and natural-language edits via reviewable diff patches.

---

## 2. System & Platform Architecture

### 2.1 Platform Stack

| Layer | Technology Choice | Rationale |
| :--- | :--- | :--- |
| **Frontend Studio UI** | **React 19 + TypeScript + Vite + Tailwind CSS + Zustand/Immer** | Highest UI polish ceiling; HTML5 Canvas piano roll & waveform + interactive Verovio SVG overlay; instant HMR & Playwright E2E. |
| **Desktop Packaging** | **Local-First Web App (`M0`–`M5`) → Thin Electron Shell (`M6`)** | Identical Chromium Blink `AudioWorklet` + SVG/Canvas behavior across Linux, macOS, and Windows—explicitly avoiding Linux WebKitGTK `AudioWorklet`/GStreamer instability in Tauri v2. Thin `PlatformBridge` isolates shell APIs. |
| **Local Backend Engine** | **Python 3.12 (`uv`-pinned) + FastAPI + WebSockets + `sounddevice` (PortAudio)** | Native bit-accurate capture over **PipeWire/ALSA** (Linux), CoreAudio (macOS), and WASAPI (Windows); zero FFI friction for ONNX/PyTorch/MIR/LLM stacks; authenticated loopback (`127.0.0.1` + ephemeral token). |
| **Hardware Compute** | **CPU-First ONNX Runtime (AVX-512/AVX2/NEON)** + auto CUDA / CoreML / DirectML | Grounded in local host reality (Intel i9-10920X 12C/24T AVX-512 VNNI + AMD Polaris `gfx803` without ROCm/CUDA): fast offline CPU inference (~0.15–0.45× RTF) with zero-setup GPU acceleration where supported. |

```mermaid
flowchart LR
    MIC["Mic / Line-In / USB-MIDI<br/>sounddevice (PipeWire/CoreAudio/WASAPI)<br/>+ python-rtmidi"] --> S0["Stage 0: Live DSP<br/><25 ms Metering, A4 Tuner, CQT Preview<br/>+ Lossless 48kHz FLAC Capture"]
    S0 -->|"Layer 0: Raw Audio"| PRE["Acoustic Conditioning<br/>24 Hz HPF • -18 LUFS Norm<br/>Analytic soxr A440 Resample"]
    PRE --> S1["Stage 1: Local Neural AMT<br/>Transkun V2 (ONNX AVX-512/GPU)<br/>Onsets, Offsets, Velocity, CC64 Pedal"]
    S1 -->|"Layer 1: Raw Perf Events"| S2["Stage 2: Offline Musicality Engine<br/>beat_this + PM2S + Playability DP + PS13<br/>Rubato, Hands, Voices, Dynamics, Chords"]
    S2 -->|"Layer 2: Interpretation"| L3["Layer 3: Canonical Score DOM (score.json)<br/>MEI 5.1 → Verovio 6.x WASM (Worker)<br/>+ 60fps SVG Overlay & Vector PDF"]
    S2 -.->|"Optional Async"| S3["Stage 3: Pluggable LLM Copilot (Opt-In)<br/>LAN/Tailscale Ollama & OpenAI-Compat • Gemini • Claude • OpenAI<br/>Reviewable ScoreCommand Diff Patches"]
    S0 -.->|"Optional Audio Excerpt"| S3
    S3 -.->|"Accept / Reject"| L3
    S0 --> PB["Synchronized A/B Playback (<5 ms)<br/>Signalsmith Stretch (MIT) + SpessaSynth<br/>Salamander Grand (A4-Hz RPN Tuned)"]
    L3 --> PB
```

---

## 3. Four-Stage Hybrid Audio, ML & Musicality Pipeline

| Stage | Primary Stack | Responsibilities & Key Guarantees |
| :--- | :--- | :--- |
| **Stage 0: Live DSP & Acoustic Conditioning** | Native `sounddevice` (48 kHz / 24-bit FLAC), 88-bin CQT/IIR filterbank, spectral flux, `soxr` VHQ | **< 25 ms** live 88-key pitch preview, RMS/clipping guard, ambient noise/RT60 check, and **micro-tuning detection** ($A_4 \neq 440\text{ Hz}$). Non-destructive analysis copy applies 24 Hz HPF, constant-gain -18 LUFS norm (no AGC), and analytic `soxr` resampling (`in_rate = orig_sr * r`, `out_rate = orig_sr`, `r = 2^(-Δc/1200)`, recovering timestamps via `t_orig = t' * r`) for zero phase-vocoder transient smearing. |
| **Stage 1: Specialized Neural Polyphonic AMT** | **Transkun V2** (ISMIR 2024, ~56 MB split ONNX, user-downloaded on first run into cache) primary; **Basic Pitch** (Apache-2.0) fast fallback; **Kong CRNN** optional; pluggable **Remote HTTP/Tailscale GPU** offload | Delivers exact millisecond onset/offset/velocity/pedal + per-note confidence (`[0.0–1.0]`). Runs 100% locally behind pluggable `TranscriptionProvider` (with clean remote HTTP/Tailscale GPU offload option for dedicated LAN/Tailscale machines). Multimodal Audio LLMs are explicitly **excluded** from Stage 1 due to 25–50 Hz tokenization limits and barline hallucination. |
| **Stage 2: Offline Musicality & Quantization Engine** | **`beat_this`** (MIT) + **`PM2S`** (MIT) + **Viterbi Playability DP** + **`partitura` PS13** (Apache-2.0) + **Beat-Windowed Chord Template HMM** | Runs in **< 3 s** offline: audio-symbolic beat/downbeat fusion & continuous rubato `TempoMap`, time/key sig, pre-quantize grace-note/arpeggio/chord-cluster detector, per-beat parsimony quantizer (binary/triplet/swing), key-aware enharmonic spelling, physiological hand-span LH/RH separation, intra-hand voice separation, adaptive velocity → `pp`–`ff`/hairpins, hysteresis pedal brackets, and offline chord symbols. |
| **Stage 3: Pluggable LLM / Multimodal Musicality Copilot** *(Optional, Off by Default)* | Unified `MusicalityCopilotProvider` supporting **Local LLM Server (`localhost`)**, **Remote LAN / Tailscale Ollama & OpenAI-Compatible endpoints** (e.g., `gpu-host.tailnet.ts.net`), **Gemini API** (multimodal audio + symbolic), Claude, and OpenAI | Operates on compact symbolic JSON (+ optional audio excerpt when enabled) for high-level musical intent: expressive character/tempo text (*"Andante espressivo"*), jazz/extended chord refinement, phrasing slurs, ambiguous meter/hand-split tie-breaking, and natural-language edits. Emits **schema-validated `ScoreCommand[]` diff patches only**—never overwrites Layers 0–3 directly. |

---

## 4. Canonical Non-Destructive `.pscribe` Data Model

Projects edit as an atomic unpacked directory and export/share as a portable single-file `.pscribe` ZIP (`ZIP_STORED` for FLAC, `ZIP_DEFLATED` for JSON/XML). Full TypeScript/Pydantic schema definitions live in [`03-architecture-notation-and-roadmap.md` §3.2](research/03-architecture-notation-and-roadmap.md).

| Layer | File(s) | Mutability & Contents |
| :--- | :--- | :--- |
| **Layer 0: Raw Audio** | `audio/takes/*.flac`, `audio/midi_takes/*.mid`, `audio/peaks/*.bin`, `audio/audio_meta.json` | **Immutable captures.** Lossless recordings, optional paired USB-MIDI take, device metadata, `detectedA4Hz` / `centsOffsetFrom440`, `noiseFloorDbfs`, `estimatedRt60Sec`, round-trip latency, multi-take comping regions. |
| **Layer 1: Raw ML Performance** | `transcriptions/run_*.json` | **Immutable per run.** `PerformanceNote[]` (`perfNoteId`, `onsetMs`, `offsetMs`, `effectiveOffsetMs`, `pitchMidi`, `velocity`, `onsetConfidence`, `frameConfidence`, `source: "ml_amt" | "hardware_midi" | "user_piano_roll"`), ~50 Hz `PedalControlEvent[]` (CC64/66/67), `RawBeatDetection[]`. |
| **Layer 2: Musicality Interpretation** | `musicality.json` | **100% re-computable.** `MusicalityParams` (sensitivity, adaptive/fixed grid, triplets, swing feel, chord/arpeggio/legato thresholds, rubato strength, `×2`/`÷2` tempo multiplier, `auto_smart`/`fixed_split`/`manual` hand split + bias, cross-staff beaming, `1–4` voices/staff, dynamic density, pedal style, chord symbols, key/time sig overrides), piecewise-monotonic `TempoMap` (`BeatAnchor[]` with `lockedByUser` pins), per-note assignments, dynamics, hairpins, pedal spans, chord symbols. |
| **Layer 3: Canonical Score DOM** | `score.json`, `history/pinned_overrides.json`, `history/commands.jsonl` | **Single source of notation truth (`ppq = 960`).** Full metadata (`title`, `subtitle`, `composer`, `arranger`, `lyricist`, `dedication`, `opus`, `copyright`, `tempoText`, `showRecordingProvenance`), `pageSetup` (`paperSize`, margins, `verovioUnit`, `fitToPages`, SMuFL/text font, facing-page toggle), measures, staves, voices, `ScoreNote[]` (`noteId` → MEI/SVG `xml:id`, `sourcePerfNoteIds[]`, `userPinned`), spanners, and Command-pattern Undo/Redo history. |

**Bi-Directional Linkage (`LinkageIndex`):** Every `ScoreNote` points back to `sourcePerfNoteIds[]` (supporting 1:N tied barline segments and 0:1 newly hand-entered notes synthesized via `TimeMap.tickToAudioMs`), while every `PerformanceNote` maps forward to its score segments and exact `onsetMs` in Layer 0. Re-quantizing Layer 2 defaults to **"Re-quantize Unlocked Measures"** so user-pinned edits survive untouched.

---

## 5. Engraving, Interactive Editing, Playback & Export

### 5.1 Single-Engine Engraving + 60fps Interactive Editing
- **Rendering Engine:** `score.json` → **Deterministic MEI 5.1 Compiler** → **Verovio 6.x WASM (Web Worker)** rendering semantic SVG (`<g id="<noteId>">`) with SMuFL **Leland** (default), **Bravura**, or **Petaluma**.
- **60fps Optimistic Interaction Overlay (`<g class="studio-overlay">`):** Pointer drags (pitch snap + instant Salamander audition), insertion caret, marquee selection, spanner handles, confidence halos, and audio-locked `requestAnimationFrame` playhead run on the overlay with zero per-frame WASM calls; atomic Commands trigger fast background Verovio re-engraving (~15–60 ms, plus two-phase windowed page re-engraving for 10–30+ page scores).
- **Exact Print & Vector PDF Parity:** Uses the exact same Verovio 6.x engine with **`mmOutput: true`**, **`scale: 100`**, **`staffLineWidth: 0.20`**, and physical rastral presets driven via **`unit`** (`7.75` = 6.2 mm Compact, `9.0` = 7.2 mm Standard, `10.5` = 8.4 mm Large; paper presets Letter `2159×2794`, A4 `2100×2970`, A5, Concert 9×12", Tablet). Uses `breaks: "auto"` when unpinned and `breaks: "smart"` / two-pass pin injection when mixing auto layout with manual `<sb/>`/`<pb/>`. Converts pure vector `<defs>/<path>` SVGs directly to multi-page Vector PDF via **`pdfkit` + `svg-to-pdfkit`** (bundled `Edwin`/`EB Garamond`/`Inter`/`BravuraText` fonts) with Chromium `printToPDF` parity fallback.

### 5.2 Synchronized A/B Audio Playback (< 5 ms Lock)
- One **`AudioContext` hardware master clock** drives both:
  1. **`Signalsmith Stretch` (MIT, WASM `AudioWorklet`)** — clean polyphonic pitch-preserving time-stretch (`0.25×–1.50×` UI standard, `2.0×` headroom) for Layer 0 audio, with algorithmic block latency explicitly compensated in the MIDI lookahead scheduler.
  2. **`SpessaSynth` (`spessasynth_lib`, Apache-2.0, `AudioWorklet`)** — **Salamander Grand Piano SF2/SF3 (CC-BY 3.0)** automatically fine-tuned via **MIDI RPN `0x0001`** to Layer 0 `detectedA4Hz` so A/B blending against a slightly flat/sharp acoustic piano never beats out of tune (with a 440 Hz toggle for synth-only practice).
- Constant-power A/B crossfader (Original Mic ↔ Sampled Piano, instant flip `B`), RH/LH synth solo/mute, loop regions, and acoustic-safe visual flash count-in.

### 5.3 Export & Interop Suite
- **Vector PDF (`.pdf`)** — Publication-grade SMuFL vector pages matching Print Preview 1:1.
- **MusicXML 4.0 (`.musicxml` / `.mxl`)** — Direct deterministic emitter & importer from `score.json` (eliminating Verovio's one-way MusicXML limitation), verified against W3C MusicXML 4.0 XSD + MuseScore 4 / Dorico / Verovio round-trips.
- **Standard MIDI File (`.mid`, SMF Type 1)** — Import & Export (`mido`, MIT): Track 0 Conductor (rubato tempo map/meters/markers), Track 1 RH, Track 2 LH, velocities + continuous CC64 sustain, in both *Expressive Human* and *Score-Quantized* modes.
- **Audio Mixdown (`.wav` 24-bit, `.flac`, `.mp3` 320 kbps)** — Original, Sampled Grand Piano (offline `sfizz` BSD-2-Clause or `SpessaSynth`), Custom A/B Blend, or Pitch-Preserved Slowed Practice Track (`Signalsmith Stretch` MIT + `ffmpeg`).
- **MEI 5.1 (`.mei`)** & **`.pscribe` Portable Bundle**.

---

## 6. Studio UX Modes, Visual Identity & Core Shortcuts

- **Dual-Surface Aesthetic:** Dark matte studio chrome (`#101217` / `#171A21`) paired with warm **Paper-Accurate Ivory** (`#FCFBF7` / `#141414` ink, toggleable to Pure White or Midnight Practice Mode). Typography: `Inter` UI, tabular `JetBrains Mono` readouts, `Edwin` / `EB Garamond` score text, `Leland` / `Bravura` / `Petaluma` SMuFL engraving.
- **Four Focused Modes:** **`Library`** (projects, search, quick record/import) → **`Studio`** (live 88-key HUD, A4/reverb calibration, visual flash count-in, takes) → **`Score & Edit`** (tri-linked Sheet Music + collapsible Piano Roll/Spectrogram + Beat-Warp Waveform + right Inspector) → **`Engrave & Print`** (single/facing-page preview, inline metadata editing, rastral/margin/"Fit to N pages" controls, Export Hub).
- **Key Unified Shortcuts:** `R` record start/stop · `Space` stop recording / play-pause · `B` A/B mic↔synth flip · `[`/`]` speed ±10% · `Tab`/`Shift+Tab` Confidence Audit · `P` Piano Roll · `Shift+S` Spectrogram · `W` Beat-Warp · `N` Note Input · `1–7` durations · `.` dot · `A–G`/`0` pitch/rest · `↑`/`↓` nudge · `Cmd/Ctrl+↑`/`↓` octave shift · `Alt+↑`/`↓` move staff LH↔RH · `J` enharmonic flip · `T`/`S` tie/slur · `L` lock/pin measure · `Cmd/Ctrl+Z` undo.

---

## 7. License Compliance Summary (Zero Core GPL Contamination)

| Component | License | Compliance Posture |
| :--- | :--- | :--- |
| React, Vite, Tailwind, Zustand, FastAPI, `sounddevice`, `mido`, `pdfkit`, `Signalsmith Stretch`, `beat_this`, `PM2S`, Transkun V2 code, Kong code | **MIT** | Permissive; include notices in `THIRD_PARTY_LICENSES.md`. |
| `SpessaSynth`, `partitura`, `Basic Pitch` (code + weights) | **Apache-2.0** | Permissive; fully commercial-clean. |
| `sfizz` | **BSD-2-Clause** | Permissive; offline SFZ rendering. |
| **Verovio 6.x** | **LGPLv3** | Dynamically loaded (WASM module / Python wheel); compliant without copyleft propagation. |
| **Leland**, **Bravura**, **Petaluma**, **Edwin**, **EB Garamond** | **SIL OFL 1.1** | Free to bundle & embed in PDFs. |
| **Salamander Grand Piano** | **CC-BY 3.0** | Attribution to Alexander Holm in About/Credits. |
| **Transkun V2 / Kong Pretrained Weights** *(MAESTRO v3)* | **CC BY-NC-SA 4.0 caveat** | Fine for local/personal/research builds (first-run user download, never committed to git). Commercial distribution requires a clean checkpoint trained on Salamander/public-domain MIDI + open RIRs (with Basic Pitch Apache-2.0 as immediate clean fallback). |
| *Excluded from Core:* LilyPond (GPLv3+), Rubber Band (GPLv2+), YourMT3+ (GPL-3.0) | **GPL** | Explicitly excluded from core runtime to keep licensing clean. |

---

## 8. Confirmed Product & Architecture Decisions

1. **Product Name:** **Rubato** (*"Play freely. Engrave faithfully."*) — repository rooted at `rubato/`, Python package `rubato`, TypeScript schema alias `@rubato/schema`, and `.pscribe` portable project format.
2. **Pretrained AMT Weights & Licensing:** **Transkun V2** weights are **user-downloaded on first run** into `~/.cache/rubato/models/` (never committed to git), paired with Apache-2.0 **Basic Pitch** as a commercial-clean fallback. `TranscriptionProvider` stays pluggable for future remote HTTP/Tailscale GPU offload (e.g., to a dedicated GPU host over Tailscale).
3. **Platform Path:** **Local-First Web App (`M0`–`M5`) → Thin Electron Desktop Shell (`M6`)** (chosen over Tauri v2 to avoid Linux WebKitGTK `AudioWorklet` instability while keeping a thin `PlatformBridge` boundary).
4. **Optional Stage 3 LLM Musicality Copilot:** **Disabled by default** (100% offline/private core), explicitly supporting a **Local LLM Server (`http://127.0.0.1:11434`)**, **remote LAN / Tailscale Ollama & OpenAI-compatible endpoints** (e.g., `http://gpu-host.tailnet.ts.net:11434` or `http://100.x.y.z:11434/v1`), AND **Gemini API** (plus Anthropic Claude and OpenAI) in `CopilotSettings`.
