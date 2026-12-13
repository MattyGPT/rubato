# Piano Scribe — Notation Engine, System Architecture & Implementation Roadmap

**Document:** `docs/research/03-architecture-notation-and-roadmap.md`  
**Owner:** Notation Engine, Platform & System Architect (`notation-arch`)  
**Status:** Research & Architecture Blueprint (v1.0 Draft)

---

## Executive Summary & Core Decisions

Building a world-class piano transcription, studio playback, and interactive sheet-music engraving application requires solving four unusually hard systems problems simultaneously:

1. **Interactive vs. Publication-Grade Engraving:** Delivering 60fps direct manipulation (dragging notes, live playback cursor, instant auditioning) *and* publication-grade printable PDFs (grand staff bracing, cross-staff beaming, collision avoidance, multi-page layout) with **zero WYSIWYG divergence**.
2. **Low-Latency Native Audio + Python ML Coexistence:** Reliable bit-accurate microphone capture on Linux (PipeWire/ALSA), macOS (CoreAudio), and Windows (WASAPI), seamlessly coupled with Python-native polyphonic AMT models (CUDA/ROCm/MPS/CPU) and glitch-free `AudioWorklet` playback.
3. **Non-Destructive Multi-Layer Musicality:** Preserving raw audio and millisecond-exact ML performance events independently of quantization, tempo maps, hand splits, and manual score edits—while maintaining sub-10ms bi-directional synchronization across **Sheet Music ↔ Piano Roll ↔ Audio Waveform**.
4. **Offline-First Core with Pluggable AI Intelligence:** Fast, 100% offline local transcription and algorithmic engraving by default, with a clean pluggable provider boundary for an optional **LLM / Multimodal Musicality Copilot** for high-level phrasing, expression text, chord analysis, and natural-language edits.

### Architectural Decision Summary & License Audit

| Subsystem | Recommended Choice | Version / Spec | License | Commercial / Copyleft Impact |
| :--- | :--- | :--- | :--- | :--- |
| **Sheet Music Engraving** | **Verovio** (C++20 → WASM in Web Worker + optional Python wheel) | `6.x` (MEI 5.1 / MusicXML 4.0) | **LGPLv3** | Safe when dynamically loaded (WASM module / Python package); no GPL propagation to app code. |
| **Music Engraving Fonts** | **Leland** (default) & **Bravura** / **Petaluma** (SMuFL) | SMuFL 1.4 | **SIL OFL 1.1** | Free to bundle & embed; attribution in credits. |
| **Canonical Score Truth** | Custom **Typed Score DOM (`score.json`)** → MEI 5.1 & MusicXML 4.0 emitters | Internal v1.0 | Project License | Avoids Verovio's one-way MusicXML limitation; enables lossless undo/redo & non-destructive edits. |
| **Vector PDF Export** | **Verovio `--mm-output` SVG → Vector PDF** (`pdfkit` + `svg-to-pdfkit` w/ bundled serif fonts, + Chromium Print-to-PDF parity fallback) | PDF 1.7 Vector | **MIT** | 100% vector SMuFL `<path>` glyphs; exact parity with Print Preview; zero external CLI install. |
| **Frontend Studio UI** | **React 19 + TypeScript + Vite + Tailwind CSS + Zustand/Immer** | React 19 / TS 5.x | **MIT** | Highest UI polish ceiling; HTML5 Canvas piano roll & waveform + interactive SVG notation overlay. |
| **Backend Audio & ML** | **Python 3.12 (`uv`-pinned) + FastAPI + WebSockets + `sounddevice` (PortAudio)** | Python 3.12 / FastAPI / PortAudio | **MIT** | Native PipeWire/CoreAudio/WASAPI capture; clean binary wheels; CPU-first ONNX Runtime (AVX-512/AVX2/NEON) + CUDA/CoreML/DirectML GPU tiers. |
| **Desktop Shell** | **Local-First Web App (M0–M5)** wrapped in thin **Electron** shell (M6) | Electron (Blink/Chromium) | **MIT** | Guarantees identical `AudioWorklet` + SVG + Canvas behavior on Linux/macOS/Windows (avoids WebKitGTK Linux audio bugs). |
| **Sampled Piano Synth** | **SpessaSynth** (`spessasynth_lib`) + **Salamander Grand Piano SF2/SF3** (offline: `sfizz` / `SpessaSynth` OfflineAudioContext) | Web Audio `AudioWorklet` | **Apache-2.0** + **CC-BY-3.0** + **BSD-2-Clause** | Multi-velocity Yamaha C5 grand piano; attribution to Alexander Holm required; zero GPL dependencies. |
| **Audio Time-Stretching** | **Signalsmith Stretch** (WASM `AudioWorklet` real-time + C++11 CLI/binding offline) | WASM / C++11 | **MIT** | Clean polyphonic `0.25×–1.50×` UI standard (`2.0×` engine headroom) pitch-preserving slow-down synced on the same `AudioContext` clock; avoids GPLv2+ Rubber Band conflict. |
| **Symbolic / MIDI I/O** | Direct **MusicXML 4.0** emitter + `mido` (SMF Type 1) | MusicXML 4.0 / SMF 1 | **MIT** | Clean, deterministic, schema-validated exports without heavy musicology runtime bloat. |

---

## 1. Sheet Music Engraving & Interactive Editing Architecture

### 1.1 Comparative Evaluation of Engraving Engines

Piano sheet music is one of the most demanding layout domains in music engraving: two braced staves (grand staff), dense polyphonic chords, 2–4 simultaneous voices, cross-staff beaming and chords, colliding accidentals, dynamics nestled between staves, hairpins, curved slurs, sustain pedal brackets (`Ped.` / `*` / half-pedal notches), and multi-page pagination with running headers/footers.

| Engine | Latest Version & License | Engraving Quality (Grand Staff Piano) | Interactive DOM / ID Mapping | Re-render Speed | Multi-Page Print / PDF | Critical Limitations |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Verovio** (`rism-digital/verovio`) | **v6.x** (`6.3`/`6.4`), C++20 → WASM & Python `abi3` wheel; **LGPLv3** | **Publication-grade.** Native grand-staff brace justification, cross-staff beams/chords (`@staff`), SMuFL (Leland/Bravura), collision avoidance, `<pedal>`, `<hairpin>`, `<slur>`, `<pgHead>`/`<pgFoot>`. | **Excellent.** Every MEI element's `@xml:id` maps 1:1 to SVG `<g id="...">` (`note`, `chord`, `measure`, `dynam`, `pedal`). Built-in `renderToTimemap()`, `getElementsAtTime()`. | **Very Fast.** ~15–60ms full engrave for typical 4–8p piano score in WASM; <10ms single-page SVG render. | **Exact physical paper** (`pageWidth`/`pageHeight` in 1/10mm, `--mm-output`, Letter/A4, margins, `staffLineWidth`). Vector SVG → Vector PDF. | Not a stateful WYSIWYG editor (its low-level `edit()` API is limited); **does NOT export MusicXML** (one-way MusicXML → MEI → SVG/MIDI). |
| **VexFlow 5** (`vexflow/vexflow`) | **v5.x** (`5.11.0`), TypeScript; **MIT** | **Basic–Moderate.** Great single-measure glyphs & dynamic runtime SMuFL fonts (Bravura/Leland), but **no page layout engine**. | Partial (SVG class/id attrs, manual hit-testing). | Fast per measure (~1–5ms), scales linearly if manual virtualization built. | **None built-in.** Must build system breaking, justification, collision avoidance, headers, pagination from scratch. | Building publication-grade multi-page piano engraving on VexFlow 5 is a multi-year engine project. |
| **OpenSheetMusicDisplay (OSMD)** | **v3.0.0**, TypeScript (built on VexFlow); **BSD 3-Clause** (Audio player is commercial *OSMD Extended*) | **Moderate.** Inherits VexFlow limitations: frequent collisions on dense polyphonic piano, weaker cross-staff beaming, slurs, and pedal brackets than Verovio. | **Read-only viewer.** Built-in `osmd.cursor`, note coloring, transposition, but no clean semantic editing model. | **Slow on edits.** Full score re-render takes 200ms–2s+ on multi-page piano works. | Basic browser print / SVG pages; noticeably lower typographical polish than Verovio/MuseScore/Dorico. | Too slow for interactive editing; inferior piano engraving fidelity; commercial gate on audio extensions. |
| **LilyPond** | **v2.26.x** stable (2.27 dev), C++/Scheme; **GPLv3+** | **Best-in-class** (gold-standard optical spacing, Knuth-Plass line/page breaking, Cairo vector PDF). | **None.** Batch CLI compiler; no live DOM or interactive editing. | **Slow (batch).** 1–5 seconds per compile. | **Native Cairo PDF**, flawless print output. | **GPLv3** prohibits linking/bundling in non-GPL apps; `musicxml2ly` loses layout intent; pairing LilyPond PDF with a different interactive renderer causes **WYSIWYG divergence** (screen breaks ≠ PDF breaks). |
| **Custom SMuFL Renderer** | N/A (custom Canvas/SVG + Bravura/Leland) | Only as good as years of custom engraving algorithms. | Total control. | Fast (custom incremental layout). | Must build entire engraving + pagination + PDF engine. | Unacceptable engineering cost; duplicates Verovio/MuseScore's decade of engraving work. |

### 1.2 Decisive Recommendation: Canonical Score DOM → MEI 5.1 → Verovio 6.x WASM + Interactive Overlay

**Primary Engraving Engine:** **Verovio 6.x (WASM in a dedicated Web Worker)** fed by our own **Canonical Score DOM (`score.json`) → Deterministic MEI 5.1 Compiler**, paired with a **60fps Interactive SVG Editor Overlay**.

**Why this resolves every single tradeoff:**
1. **Why NOT use MEI or Verovio as the mutable document store?** Because Verovio does not export MusicXML and its `edit()` API cannot cleanly express undo/redo transactions, Layer-1↔Layer-3 audio linkages, or non-destructive pinned overrides. Keeping our typed `score.json` as the single source of truth and compiling **downward** to both **MEI 5.1 (for Verovio)** and **MusicXML 4.0 (for interop export)** eliminates lossy round-trips completely.
2. **Why Verovio over OSMD/VexFlow?** Piano scores demand grand-staff bracing, cross-staff beaming, dense accidental collision avoidance, multi-voice stem resolution, pedal lines, and publication-grade page layout. Verovio 6.x solves all of these out of the box in compiled C++20/WASM with SMuFL **Leland** (MuseScore 4's acclaimed SCORE-inspired font) and **Bravura** (Steinberg's reference SMuFL font).
3. **Why Verovio over LilyPond for PDF?** **Single-engine WYSIWYG parity.** Because the exact same Verovio engine renders both **Print Preview** and the **Exported PDF**, every page break, system break, margin, header, collision resolution, and pedal bracket seen on screen is 100% identical to the printed page—with zero GPL dependency and sub-second offline PDF generation. *(Optional v1.5+ power-user feature: one-way `.ly` export for musicians who want to post-process in an external LilyPond install, never a runtime dependency.)*

### 1.3 Solving the Hardest Problem: 60fps Interactive Editing + Publication-Grade Engraving

Interactive editing feels sluggish if every pointer move triggers a full engraving pass. We solve this with a **Two-Tier Rendering Architecture**:

```text
┌────────────────────────────────────────────────────────────────────────────┐
│                       CANONICAL SCORE DOM (score.json)                     │
│  Typed immutable state (Zustand + Immer) + Command Pattern Undo/Redo Stack │
└───────────────┬──────────────────────────────────────────┬─────────────────┘
                │ On commit (click/keyup/drop/command)     │ On export
                ▼                                          ▼
┌───────────────────────────────────────┐   ┌────────────────────────────────┐
│   MEI 5.1 Compiler (TypeScript, <5ms) │   │ MusicXML 4.0 / SMF MIDI / .ly  │
│   Injects xml:id="<canonical_id>"     │   │ Deterministic Exporters        │
└───────────────────┬───────────────────┘   └────────────────────────────────┘
                    │ postMessage(meiXml, layoutOpts, dirtyPageHint)
                    ▼
┌───────────────────────────────────────┐
│   Web Worker: Verovio 6.x WASM        │
│   • Studio Mode (continuous/scroll or │
│     paginated view)                   │
│   • Print Studio Mode (exact mm page) │
│   • Emits SVG + Spatial-Temporal Map  │
└───────────────────┬───────────────────┘
                    │ Transfer SVG strings + bounding-box index
                    ▼
┌────────────────────────────────────────────────────────────────────────────┐
│                     INTERACTIVE SCORE VIEWPORT (React)                     │
│  Layer A: Engraved Verovio SVG Pages (semantic <g id="n_..."> elements)    │
│  Layer B: 60fps SVG Overlay (<g class="studio-overlay">)                   │
│           • Selection highlights, marquee box, hover hit targets           │
│           • Optimistic drag ghost (snaps to staff lines/spaces + ledger)   │
│           • Live insertion caret & duration preview                        │
│           • Hairpin / slur / pedal endpoint drag handles                   │
│           • 60fps Audio-Synced Playback Playhead (rAF, zero WASM calls)    │
│           • Confidence / AI-suggestion badges (toggleable in Studio Mode)  │
└────────────────────────────────────────────────────────────────────────────┘
```

#### Concrete Interactive Editing Flows
- **Hit-Testing & Selection:** Because every `<note>`, `<chord>`, `<rest>`, `<measure>`, `<dynam>`, `<hairpin>`, `<pedal>`, and `<slur>` carries `xml:id` matching our Canonical Score DOM ID, DOM pointer events resolve to semantic objects in $O(1)$ via `event.target.closest('[data-id], .note, .rest, .dynam, .pedal, .measure')`.
- **Pitch Dragging & Arrow Nudge (Optimistic 60fps):**
  1. On `pointerdown` on note `n_42`, Layer B renders a translucent ghost notehead + ledger lines aligned to the staff's exact `staffLineSpacing` extracted from the SVG `<g class="staff">` geometry.
  2. On `pointermove`, the ghost snaps smoothly at 60fps to diatonic staff positions (or chromatic with `Alt`/`Option`), immediately triggering a 10ms piano audition note via `SpessaSynth` whenever the pitch changes.
  3. On `pointerup` (or `ArrowUp`/`ArrowDown` diatonic/chromatic nudge, `Cmd/Ctrl+Up/Down` octave shift), a `ModifyNotePitchCommand` mutates `score.json`, marks `n_42` as user-pinned, and dispatches MEI to the Verovio Worker. Verovio re-engraves with full accidental/chord/collision recomputation in ~15–40ms and swaps the SVG cleanly.
- **Note Insertion, Deletion, Duration & Tuplets:** Keyboard-first MuseScore/Dorico ergonomics (`N` note-input mode, `1`–`7` durations from 64th to whole, `.` dotted, `Ctrl+3` triplet, `A`–`G` pitch entry, `T` tie, `S` slur, `X` flip stem, `Cmd/Ctrl+Up/Down` octave shift, `Alt+Up/Down` move note across grand staff LH↔RH, `Delete` replaces with rest or collapses voice). All mutations flow through atomic Commands.
- **Spanners (Dynamics, Hairpins, Slurs, Pedal, 8va):** Clicking a dynamic/hairpin/pedal shows endpoint drag handles in Layer B that snap to measure/beat anchors (`tstamp` / `startid`–`endid`). Dropping commits a `UpdateSpannerCommand` and re-engraves.
- **Scaling to Long Scores (10–30+ Pages) Without Lag:**
  - For scores $\le 8$ pages (~120 measures), full Verovio WASM re-engraving takes ~15–60ms in the background worker—already imperceptible behind the optimistic overlay.
  - For long scores ($> 8$ pages), we use **Two-Phase Windowed Re-engraving**: Phase 1 compiles only the active edited page + 1-measure lookahead/lookbehind window (~5–15ms) and patches the visible page immediately; Phase 2 (debounced 250ms or idle) runs the full-score layout pass in the Worker so downstream pagination and measure numbers stay globally consistent.
- **60fps Playback Cursor (Zero WASM Overhead During Playback):**
  - After every Verovio render, the frontend extracts a lightweight **Spatial-Temporal Index** from the SVG DOM (`measure` bounding boxes + `note`/`chord` `x`-coordinates paired with `TimeMap` `audio_ms` timestamps).
  - During playback, a `requestAnimationFrame` loop reads `audioContext.currentTime`, binary-searches the active `(start_ms, end_ms)` beat interval, linearly interpolates `x` between consecutive graphic onset anchors within the active system, and updates a single CSS `transform: translate3d(x, y, 0)` playhead line + highlights active note IDs. Auto-scroll smoothly tracks the active system (page-turn or continuous scroll mode).

### 1.4 Publication-Grade Print Preview & Vector PDF Pipeline

Verovio's SVG output has a huge engineering advantage for vector PDF generation: **all SMuFL musical notation glyphs (noteheads, clefs, braces, beams, flags, accidentals, rests, dynamics glyphs) are emitted as reusable pure vector `<path>` definitions inside `<defs>` and stamped via `<use>`.** Only text elements (titles, composer, tempo text, chord symbols, lyrics, measure numbers, inline SMuFL text) rely on fonts.

#### Exact Verovio Print Configuration
```json
{
  "pageWidth": 2159,
  "pageHeight": 2794,
  "pageMarginTop": 140,
  "pageMarginBottom": 140,
  "pageMarginLeft": 140,
  "pageMarginRight": 140,
  "unit": 9.0,
  "scale": 100,
  "staffLineWidth": 0.20,
  "font": "Leland",
  "smuflTextFont": "embedded",
  "mmOutput": true,
  "svgViewBox": true,
  "svgCss": true,
  "svgRemoveXlink": true,
  "justifyVertically": true,
  "header": "encoded",
  "footer": "encoded",
  "breaks": "auto"
}
```
*(**Physical Sizing & Rastral Presets:** Under `mmOutput: true`, `scale` MUST remain `100` so Verovio maps `pageWidth`/`pageHeight` 1:1 to physical tenths of a millimeter and computes staff rastral height directly from `unit` as `8 × unit / 10` mm: **`unit: 7.75`** = 6.2 mm Compact, **`unit: 9.0`** = 7.2 mm Standard piano engraving, **`unit: 10.5`** = 8.4 mm Large Print. Using `scale: 40` with `mmOutput: true` would incorrectly shrink staves to 2.88 mm. Paper presets: US Letter `2159×2794`, A4 `2100×2970`, A5 `1480×2100`, Concert 9×12" `2286×3048`, and Tablet / iPad 12.9" `1960×2620`; supports single-page scroll and facing-page two-up spread preview. **System/Page Breaking:** `breaks: "encoded"` does **not** fall back to auto-breaking when `<sb/>`/`<pb/>` are absent or sparse (unbroken runs pack onto a single line). Therefore, use `breaks: "auto"` when no manual breaks are pinned, and switch to **`breaks: "smart"`** (with `breaksSmartSb`)—or a two-pass auto-break layout snapshot with user-pinned `<sb/>`/`<pb/>` overrides injected—whenever the user locks specific system/page breaks. `unit: 9.0` + `scale: 100` + `staffLineWidth: 0.20` guarantees crisp, non-vanishing staff lines across all printers and PDF viewers.)*

#### Vector PDF Conversion Strategy (Dual-Verified)
1. **Primary (Client-Side Instant Offline Vector PDF):** In a Web Worker, feed each Verovio page SVG (`tk.renderToSVG(pageNo)`) into **`pdfkit` + `svg-to-pdfkit`** (`assumePt: true`, 1:1 physical page size in points), registering bundled open-source typography fonts (**Edwin** / **EB Garamond** / **Noto Serif** for classical titles & expressions, **Inter** for modern/chord headers, **BravuraText** for inline musical symbols). Produces crisp, infinitely scalable vector PDFs (~80–300 KB for a 6-page piano piece) in <500ms with zero external binaries.
2. **Parity Fallback (Native Print / Headless Chromium PDF):** When running inside Electron (or Linux/desktop local mode with Chromium), `webContents.printToPDF()` / `@media print` renders the exact Verovio SVG pages inside `@page { size: Letter; margin: 0; }` containers—providing 100% browser font-shaping parity for complex international Unicode (CJK, Cyrillic, Arabic titles/lyrics) while remaining fully vector!

---

## 2. Application Platform, Tech Stack & Pluggable Pipeline Architecture

### 2.1 Platform Tradeoff Analysis

| Platform Option | UI Polish Ceiling | Audio Capture Reliability (Linux PipeWire / macOS / Win) | Web Audio `AudioWorklet` Playback | Python / PyTorch / ONNX ML Integration | Dev & E2E Test Ergonomics | Packaging Footprint |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **A. Local-First Web App (React/TS + FastAPI/Python Native Audio Backend) + Thin Electron Shell (M6)** *(RECOMMENDED)* | **Highest** (modern React/Tailwind/Canvas/SVG; identical Blink rendering everywhere) | **Highest** (Native PortAudio/`sounddevice` in backend talks directly to PipeWire/ALSA, CoreAudio, WASAPI; bypasses browser AGC/resampling) | **Highest** (Chromium Blink `AudioWorklet` is battle-tested and identical across all 3 OSes) | **Native / Zero Friction** (Backend *is* Python; direct PyTorch CUDA/ROCm/MPS, ONNX, `librosa`, LLM SDKs) | **Best** (Instant Vite HMR, Playwright E2E, zero Rust/Electron compile cycles in M0–M5; single-click desktop app in M6) | ~120MB Electron + Python ML runtime (~500MB–2GB w/ weights; Electron is <10% overhead) |
| **B. Tauri v2 (Rust + `cpal` + WebView + Python Sidecar)** | High, *but* CSS/SVG/font inconsistencies across WebKitGTK (Linux), WKWebView (macOS), WebView2 (Win) | **High** if done in Rust `cpal`, **Poor** if done via WebKitGTK `getUserMedia` | **Risky on Linux!** WebKitGTK `AudioWorklet` + GStreamer/PipeWire has well-documented crashes, buffer-size negotiation bugs, and missing host GStreamer plugin failures across distros. | **Extra Hop** (Rust ↔ Python sidecar IPC + extra Rust toolchain; `rustc`/`cargo` adds build complexity on top of Python + TS) | Moderate (3 languages: TS + Rust + Python; slower rebuild loop; harder Linux Flatpak/AppImage GStreamer bundling) | Small shell (~25MB), *but* total bundle is still dominated by Python ML + weights (~500MB–2GB) |
| **C. Pure Electron from Day 1 (Node.js + Python Sidecar)** | **Highest** | High (if delegated to Python backend) | **Highest** | Good via spawned Python localhost FastAPI sidecar | Slightly heavier dev loop than Local-First Web if Electron IPC leaks into app logic | Same as Option A |
| **D. Native Qt 6 / C++ (QML + C++ DSP + Python/ONNX)** | Moderate–High, *but* 3–5× slower to craft rich DAW Piano Roll + Interactive SVG Score + modern typography | **Highest** | Native C++ DSP (no WebAudio), requires building custom synth/stretcher/UI glue | Harder (embedding Python or IPC bridge) | Slowest iteration; harder automated UI testing | Medium (~80MB + ML runtime) |

### 2.2 Decisive Recommendation

**Adopt Option A: Decoupled Local-First Client-Server Studio (React 19 + TypeScript + Vite Frontend ↔ Python 3.12 (`uv`-pinned) FastAPI/WebSocket + Native Audio/ML Backend), runnable directly in Chromium App Mode during M0–M5 and wrapped in a thin Electron Desktop Shell in M6.**

**Key Architectural Justifications:**
1. **Eliminates the #1 Linux Audio Risk:** On Linux (including the local PipeWire 1.6 + Intel AVX-512 host audited in `02-audio-ml-and-musicality-pipeline.md`), Tauri v2's WebKitGTK backend suffers from fragile `AudioWorklet` and GStreamer/PipeWire interactions. Because our synchronized playback engine depends heavily on two simultaneous `AudioWorklet` DSP processors (`SpessaSynth` + `Signalsmith Stretch`) locked to a single `AudioContext` clock, Chromium/Electron guarantees deterministic, glitch-free audio across Linux, macOS, and Windows.
2. **Bit-Accurate Native Microphone & Digital Piano Capture:** Rather than relying on browser `getUserMedia` (which often forces echo cancellation, auto-gain control, or 48kHz→44.1kHz resampling), microphone capture runs natively in the local Python backend via **`sounddevice` (PortAudio)** directly over PipeWire/ALSA, CoreAudio, or WASAPI at 48kHz / 24-bit lossless PCM/FLAC. (A browser `MediaDevices` capture adapter with `echoCancellation: false, noiseSuppression: false, autoGainControl: false` is kept strictly as a fallback if the UI is accessed remotely.) Optional USB/Bluetooth MIDI keyboards are captured simultaneously via **`python-rtmidi` / `mido`**.
3. **Zero Language Impedance Mismatch for ML (CPU-First ONNX + GPU Auto-Acceleration):** Polyphonic AMT models, beat trackers, DSP libraries, and LLM SDKs are overwhelmingly Python-first. Pinning the backend virtual environment to **Python 3.12 via `uv`** ensures clean prebuilt binary wheels for ONNX Runtime, PyTorch, `sounddevice`, and `partitura` (even when system Python is 3.14). Running FastAPI + Uvicorn locally on `127.0.0.1:<ephemeral-port>` (authenticated with a per-launch random bearer token) supports **CPU-first ONNX Runtime (AVX-512/AVX2/NEON)** out of the box—essential on hosts without CUDA/ROCm such as Polaris `gfx803`—while seamlessly enabling CUDA, CoreML, or DirectML GPU execution where supported.
4. **Strict UI/Shell Boundary (`PlatformBridge`):** The frontend never imports Electron APIs directly—it talks to a tiny `PlatformBridge` interface (native file open/save dialogs, native print-to-PDF, window titlebar) with a Web fallback and an Electron preload implementation.

### 2.3 System Architecture Diagram

```mermaid
flowchart TB
    subgraph UI["Frontend Studio (React 19 + TypeScript + Vite — Browser App Mode / Electron Shell)"]
        direction TB
        Store["Canonical State Store (Zustand + Immer)\nLayer 2 Params • Layer 3 Score DOM • Undo/Redo Command Stack"]
        
        subgraph Views["Synchronized Multi-View Workspace"]
            ScoreView["Interactive Sheet Music Editor\nVerovio 6.x WASM (Web Worker)\n+ 60fps SVG Overlay & Print Preview"]
            PianoRoll["Canvas Piano Roll + Spectrogram\nLayer 1 Perf Notes • Velocities • Pedal CC64 • Confidence"]
            WaveView["Canvas Audio Waveform\nLayer 0 Audio • Beat/Tempo Markers • Loop"]
        end

        subgraph WebAudio["Synchronized Playback Engine (Single AudioContext Master Clock)"]
            Clock["Transport & TimeMap Sync (<10ms)\naudio_ms ↔ beat ↔ svg_element_id"]
            Stretch["Signalsmith Stretch\n(WASM AudioWorklet, 0.25x–1.50x UI / 2.0x max)"]
            Synth["SpessaSynth AudioWorklet\nSalamander Grand Piano SF2/SF3\n(A4-Hz Tuning Matched)"]
            Mixer["Constant-Power A/B Blend\nOriginal Mic ↔ Sampled Piano + Metronome"]
        end

        PDFGen["Client Vector PDF Exporter\nVerovio --mm-output SVG → pdfkit/svg-to-pdfkit"]
    end

    subgraph IPC["Local Loopback Transport (127.0.0.1 + Ephemeral Token)"]
        REST["HTTP/REST API\nProjects • Re-quantize • Exports • Copilot"]
        WS["WebSocket Binary/JSON Stream\nLive 30fps Metering • Tuner • CQT Preview • Job Progress"]
    end

    subgraph Backend["Local Python 3.12 Engine (uv + FastAPI + Uvicorn)"]
        direction TB
        Capture["Native Audio & MIDI Capture\nsounddevice (PipeWire/ALSA/CoreAudio/WASAPI)\n+ python-rtmidi • Lossless FLAC Writer"]
        LiveDSP["Real-Time Preview DSP\nRMS/Peak • A4 Tuning Estimator • Live CQT Pitch Activity"]
        
        subgraph PluggablePipeline["Pluggable Transcription & Musicality Pipeline"]
            Stage1["Stage 1: TranscriptionProvider (Offline Default)\nLocal SOTA AMT (Transkun V2 / Kong / BasicPitch)\nONNX Runtime (AVX-512/AVX2/NEON) + CUDA/CoreML/DirectML"]
            Stage2["Stage 2: MusicalityQuantizer (Offline Default)\nBeat/Rubato • Key/Time Sig • Quantize/Tuplets\nDP Hand Split • Voices • Spelling • Dynamics • Pedal"]
            Stage3["Stage 3: MusicalityCopilotProvider (Optional / Opt-in)\nMultimodal/Symbolic LLM (Gemini / Claude / OpenAI / Ollama)\nEmits Reviewable ScorePatch Suggestions Only"]
        end

        Exporters["Backend Interop & Offline Mixdown\nMusicXML 4.0 • SMF Type 1 MIDI • WAV/FLAC/MP3 (ffmpeg + Synth)"]
        ProjMgr["Atomic .pscribe Project Manager\nDirectory Workspace ↔ Portable ZIP Bundle"]
    end

    Store <--> Views
    Store --> PDFGen
    Clock --> Stretch & Synth
    Stretch & Synth --> Mixer
    Clock -.->|"60fps rAF cursor"| Views

    UI <--> REST & WS
    REST & WS <--> Backend
    Capture --> LiveDSP --> WS
    Capture --> ProjMgr
    ProjMgr --> Stage1 --> Stage2 --> Stage3
    Stage2 & Stage3 --> ProjMgr
    ProjMgr --> Exporters
```

### 2.4 Audio Synchronization Architecture (<10ms A/V & A/B Lock)

Synchronizing a live-recorded acoustic piano track with a synthesized grand piano AND a visual playhead across rubato tempo changes is notorious for clock drift. We guarantee **<10ms synchronization** by construction:

1. **Single Hardware Master Clock:** Both original audio playback (`SignalsmithStretch` AudioWorklet) and synthesized piano playback (`SpessaSynth` AudioWorklet) run inside the **exact same `AudioContext`**, scheduled against `audioContext.currentTime` (hardware audio sample clock, never `Date.now()` or `setInterval`).
2. **Sample-Accurate Lookahead Scheduler (with Stretch Latency Compensation):** A 50ms lookahead scheduler reads active notes from either **Layer 1 Performance Events** (when auditioning faithful performance timing / A/B comparing with the recording) or **Layer 3 Score Events mapped through `TimeMap`** (when auditioning manual score edits), converts each event's `audio_ms` to `targetAudioCtxTime = startCtxTime + (event_ms - playStartMs) / (1000 * playbackRate) + stretchLatencySec`, and schedules `SpessaSynth` noteOn/noteOff/CC64 events sample-accurately—explicitly compensating for `SignalsmithStretch`'s deterministic input/output algorithmic block latency to maintain **<5ms** A/B lock!
3. **Automatic A4 Tuning Alignment:** Acoustic home pianos are frequently 10–35 cents flat (e.g., A4 = 435 Hz). Layer 0 stores the detected `a4_hz` from recording calibration/analysis. Before playback, `SpessaSynth` applies MIDI Master Fine Tuning (RPN `0x0001` = $1200 \cdot \log_2(\text{a4\_hz}/440)$ cents) so the sampled Salamander Grand Piano blends harmoniously with the real recording with zero chorus/beating clash!
4. **Latency-Compensated Metronome & Loop:** When recording with a metronome or punch-in overdubbing, measured PortAudio round-trip latency (`input_latency_ms + output_latency_ms`) is stored in Layer 0 and subtracted from the recording start offset automatically.

### 2.5 Pluggable Transcription & Musicality Stages (Offline Core + Optional LLM Copilot)

To satisfy both strict **100% offline/fast privacy-first operation** AND the option to leverage **multimodal / symbolic LLMs** for musical judgment, the backend pipeline uses three cleanly typed plugin protocols:

```python
class TranscriptionProvider(Protocol):
    """Stage 1: Audio (Layer 0) -> Raw Performance Events (Layer 1)."""
    id: str                     # e.g. "transkun-v2", "bytedance-kong", "basic-pitch-onnx"
    capabilities: set[str]      # {"onset", "offset", "velocity", "pedal", "streaming"}
    def transcribe(
        self, audio_path: Path, a4_hz: float, progress_cb: ProgressCallback
    ) -> PerformanceTranscription: ...

class MusicalityQuantizer(Protocol):
    """Stage 2: Performance Events (Layer 1) + Params -> Musicality (Layer 2) + Score (Layer 3)."""
    id: str                     # e.g. "piano-scribe-quantizer-v1"
    def analyze_and_quantize(
        self,
        perf: PerformanceTranscription,
        audio_path: Path | None,
        params: MusicalityParams,
        pinned_overrides: PinnedOverrides,
    ) -> tuple[MusicalityInterpretation, ScoreDocument]: ...

class MusicalityCopilotProvider(Protocol):
    """Stage 3 (Optional, Opt-In): High-level musical refinement & NL score commands."""
    id: str                     # e.g. "gemini-audio", "claude", "openai", "ollama-local"
    supports_audio_input: bool
    async def suggest_refinements(
        self,
        score: ScoreDocument,
        musicality: MusicalityInterpretation,
        audio_excerpt_path: Path | None,
        user_prompt: str | None,
        allowed_scopes: set[str],   # {"expression", "chords", "slurs", "hand_split", "cleanup"}
    ) -> list[CopilotSuggestion]: ...
```

**Design Guardrails for the Optional LLM / Multimodal Stage:**
- **Never on the Critical Path for Millisecond Note Transcription:** Local specialized AMT models handle exact polyphonic onset/offset/velocity/pedal detection offline in seconds.
- **Where the Copilot Shines:** Suggesting idiomatic tempo/character markings (*"Andante espressivo"*, *"Cantabile"*), functional chord symbols (`Cmaj7`, `F#dim7/A`), phrase slur arcs, articulation polish, tie-breaking ambiguous hand splits or enharmonic spellings, verifying global key/time signature on ambiguous rubato pieces, and executing natural-language user requests (*"Convert measures 9–16 to 3/4 and add a crescendo from mp to f"*).
- **Non-Destructive Patch Contract:** The Copilot **never** overwrites `score.json` or `performance.json` directly. It emits structured, JSON-schema-validated `CopilotSuggestion` objects containing typed `ScoreCommand[]` patches + human-readable rationale + measure range. The UI renders these as toggleable ghost annotations in Layer B so the user can **Preview (A/B listen) → Accept / Reject** individually or in bulk, with full Undo/Redo support.

---

## 3. Canonical Non-Destructive Data Model & `.pscribe` Project Format

### 3.1 Physical Container Design (`.pscribe`)

During active studio editing, a project lives as an **unpacked directory** (enabling instant zero-copy FLAC streaming, fast incremental JSON writes, and atomic temp-file rename saves so a crash never corrupts a recording). When exporting/sharing/archiving a self-contained project file, it packs losslessly into a single **`.pscribe` ZIP container** (using `ZIP_STORED` for already-compressed `.flac` audio and `ZIP_DEFLATED` for JSON/XML):

```text
my-nocturne.pscribe/
├── manifest.json                 # Format version (semver), project UUID, active take/run IDs, checksums
├── audio/
│   ├── takes/
│   │   ├── take_01.flac          # Layer 0: Lossless 48kHz/24-bit original mic recording
│   │   └── take_02.flac          # Additional takes for comping
│   ├── midi_takes/
│   │   └── take_01.mid           # Optional raw hardware MIDI capture (if digital piano connected)
│   ├── peaks/
│   │   └── take_01.peaks.bin     # Precomputed multi-resolution waveform mipmaps (for instant zoom)
│   └── audio_meta.json           # Layer 0 metadata: mic, sample rate, a4_hz, latency, comping regions
├── transcriptions/
│   └── run_01_transkun.json      # Layer 1: Immutable ML output (notes ms, velocities, pedal, beats, conf)
├── musicality.json               # Layer 2: Re-computable tempo map, beat grid, quantization & hand rules
├── score.json                    # Layer 3: Canonical Score & Engraving DOM (metadata, measures, layout)
├── history/
│   ├── pinned_overrides.json     # User-locked manual edits preserved across Layer 2 re-quantization
│   └── commands.jsonl            # Bounded undo/redo command log + named snapshots
└── exports_cache/                # Disposable cached Verovio MEI / thumbnails (rebuilt on demand)
```

### 3.2 Layered Schema Specification

#### Layer 0 — Raw Audio Recordings & Session Metadata (`audio/audio_meta.json`)
Immutable ground truth of what was captured by the microphone (and optional MIDI interface).

```typescript
interface AudioTake {
  takeId: string;                     // e.g. "take_01"
  filePath: string;                   // "audio/takes/take_01.flac"
  recordedAtIso: string;
  durationMs: number;
  sampleRateHz: number;               // e.g. 48000
  bitDepth: 16 | 24 | 32;
  channels: 1 | 2;
  deviceName: string;                 // PipeWire / CoreAudio / WASAPI source name
  roundTripLatencyMs: number;         // Compensated offset if recorded with metronome
  tuningAnalysis: {
    detectedA4Hz: number;             // e.g. 438.4
    centsOffsetFrom440: number;       // e.g. -6.3
    confidence: number;               // 0..1
    userOverrideA4Hz?: number;
  };
  acousticProfile: {
    noiseFloorDbfs: number;
    estimatedRt60Sec?: number;        // Room reverb estimate for ML/cleanup hints
    clippingSampleCount: number;
  };
  pairedMidiTakePath?: string;        // Optional direct MIDI from digital piano
}

interface CompRegion {
  regionId: string;
  takeId: string;
  sourceStartMs: number;
  sourceEndMs: number;
  timelineStartMs: number;            // Position on the unified project audio timeline
  crossfadeMs: number;                // Default 15ms equal-power crossfade
}
```

#### Layer 1 — Raw ML Performance Transcription (`transcriptions/run_*.json`)
Immutable record of a specific transcription model run against the Layer 0 timeline. Multiple runs (e.g., comparing Transkun vs. Kong vs. hardware MIDI) can coexist without loss.

```typescript
interface PerformanceTranscription {
  runId: string;                      // e.g. "run_01"
  providerId: string;                 // e.g. "transkun-v2"
  providerVersion: string;
  createdAtIso: string;
  audioTimelineHash: string;          // Detects if Layer 0 comping changed
  a4HzUsed: number;
  notes: PerformanceNote[];
  pedalEvents: PedalControlEvent[];   // Continuous CC64/CC66/CC67 curve + discrete regions
  rawBeats: RawBeatDetection[];       // Model/tracker beat & downbeat candidates
  lowConfidenceRegions: TimeRangeMs[];
}

interface PerformanceNote {
  perfNoteId: string;                 // Stable UUID, e.g. "pn_0193a..."
  onsetMs: number;                    // Exact audio timeline ms
  offsetMs: number;                   // Key release ms (pre-sustain-pedal)
  effectiveOffsetMs: number;          // Acoustic decay / pedal-extended release ms
  pitchMidi: number;                  // 21 (A0) .. 108 (C8)
  velocity: number;                   // 1..127
  onsetConfidence: number;            // 0..1 (powers confidence badges in UI)
  frameConfidence: number;            // 0..1
  pitchDeviationCents?: number;       // Per-note tuning diagnostic
  source: "ml_amt" | "hardware_midi" | "user_piano_roll";
}

interface PedalControlEvent {
  eventId: string;
  pedalType: "sustain" | "soft" | "sostenuto"; // CC64 / CC67 / CC66
  timeMs: number;
  value: number;                      // 0..127 (supports half-pedaling)
  confidence: number;
}

interface RawBeatDetection {
  timeMs: number;
  beatProbability: number;            // 0..1
  downbeatProbability: number;        // 0..1
  estimatedLocalBpm: number;
}
```

#### Layer 2 — Musicality & Quantization Interpretation (`musicality.json`)
100% **re-computable** from Layer 1 + user parameters without ever modifying Layer 0 or Layer 1.

```typescript
interface MusicalityInterpretation {
  sourceRunId: string;
  params: MusicalityParams;
  tempoMap: TempoMap;                 // Bi-directional audio_ms <-> musical_beat
  timeSignatures: TimeSignatureChange[];
  keySignatures: KeySignatureChange[];
  noteAssignments: Record<string, NoteMusicalAssignment>; // keyed by perfNoteId
  dynamics: DynamicSpan[];            // pp..ff point markings + hairpins
  pedalSpans: PedalNotationSpan[];    // Ped. / * / half-pedal retake brackets
  chordSymbols: ChordSymbolEvent[];   // Optional harmonic analysis
  phraseSlurs: PhraseSlurSpan[];
  tempoTexts: TempoExpressionEvent[]; // e.g. "Andante espressivo", "rit."
}

interface MusicalityParams {
  confidenceThreshold: number;        // 0..1 note inclusion threshold (filters ghost overtones)
  minGridDivision: "auto" | 4 | 8 | 16 | 32; // Prevents 64th-note quantization soup
  allowTriplets: boolean;
  allowQuintuplets: boolean;
  swingFeel: "auto" | number;         // 0 (straight) .. 1 (triplet swing) or auto-detect
  graceNoteMaxMs: number;             // e.g. 75ms
  chordClusterMaxMs: number;          // Max spread treated as simultaneous chord (e.g. 35ms)
  arpeggioMaxSpreadMs: number;        // Max rolled-chord spread engraved as arpeggiate (e.g. 160ms)
  legatoOverlapCleanupMs: number;     // Trims tiny legato overlap tails to avoid spurious ties
  rubatoTrackingStrength: number;     // 0 (strict click) .. 1 (expressive rubato)
  tempoScaleMultiplier: 0.5 | 1 | 2;  // Half-time / normal / double-time re-barring
  autoTempoTextThresholdPct: number;  // BPM drift % triggering rit./accel. text suggestions
  handSplitStrategy: "auto_smart" | "fixed_split" | "manual"; // auto_smart = PM2S + playable-span DP
  handSplitCenterMidi: number;        // Default 60 (C4), fixed split point or DP anchor
  handSplitBias: number;              // -1 (favor LH) .. +1 (favor RH)
  crossStaffBeaming: boolean;         // Allow beams/chords crossing treble/bass staves
  maxVoicesPerStaff: 1 | 2 | 3 | 4;   // Matches ScoreNote.voice 1..4
  dynamicDensity: "off" | "minimal" | "standard" | "detailed";
  dynamicsSensitivity: number;        // 0..1 velocity-to-dynamic mapping sensitivity
  pedalNotationStyle: "bracket" | "ped_star" | "hidden";
  showChordSymbols: boolean;          // Enables offline Stage 2 harmonic chord recognition
  chordSymbolStyle: "standard" | "jazz" | "roman";
  keySigOverride?: { fifths: number; mode: "major" | "minor" } | null;
  timeSigOverride?: { numerator: number; denominator: number } | null;
  pickupBeatDuration?: number;        // Anacrusis support
}

interface BeatAnchor {
  anchorId: string;
  musicalBeat: number;                // Monotonic quarter-note beat from 0.0 (e.g. 0, 1, 2, 3, 4)
  audioMs: number;                    // Monotonic audio ms (user-draggable on waveform!)
  measureNumber: number;              // 1-indexed (0 for pickup/anacrusis)
  beatInMeasure: number;              // 1-indexed
  isDownbeat: boolean;
  lockedByUser: boolean;              // User beat-warp pins survive re-analysis
}

interface TempoMap {
  anchors: BeatAnchor[];              // Piecewise-linear (or monotonic cubic) mapping
  nominalBpm: number;                 // Display BPM for score header
}

interface NoteMusicalAssignment {
  perfNoteId: string;
  staff: 1 | 2;                       // 1 = Treble (RH), 2 = Bass (LH)
  hand: "RH" | "LH";
  voice: 1 | 2 | 3 | 4;
  quantizedOnsetBeat: number;         // Rational/tick representation in Layer 3
  quantizedDurationBeats: number;
  spelledPitch: { step: "A"|"B"|"C"|"D"|"E"|"F"|"G"; alter: -2|-1|0|1|2; octave: number };
  isGraceNote: boolean;
  tupletRatio?: { actual: number; normal: number };
  articulations: ("staccato" | "tenuto" | "accent" | "marcato" | "fermata" | "arpeggiate")[];
  flags: ("low_confidence" | "hand_split_ambiguous" | "rubato_stretched")[];
}
```

#### Layer 3 — Canonical Score & Engraving DOM (`score.json`)
MusicXML 4.0 and MEI 5.1 compatible hierarchical notation document. Uses **exact integer ticks** (`ppq = 960` ticks per quarter note — cleanly divisible by 2, 3, 4, 5, 6, 8, 12, 16, 24, 32, eliminating floating-point drift on tuplets and dotted rhythms!).

```typescript
interface ScoreDocument {
  schemaVersion: "1.0.0";
  ppq: 960;
  metadata: {
    title: string;
    subtitle?: string;
    composer?: string;
    arranger?: string;
    lyricist?: string;
    dedication?: string;
    opus?: string;
    copyright?: string;
    tempoText?: string;               // e.g. "Moderato (♩ = 92)"
    showRecordingProvenance?: boolean;// Optional footer/subtitle stamp ("Recorded YYYY-MM-DD")
    tags: string[];
  };
  pageSetup: {
    paperSize: "letter" | "a4" | "a5" | "concert_9x12" | "tablet" | "custom";
    orientation: "portrait" | "landscape";
    widthMm: number;
    heightMm: number;
    marginsMm: { top: number; bottom: number; left: number; right: number; mirrorGutterMm?: number };
    verovioUnit: number;              // Rastral size (mm = 8 * unit / 10): 7.75 Compact, 9.0 Std, 10.5 Large
    fitToPages?: number | null;       // Optional target page count solver override
    musicFont: "Leland" | "Bravura" | "Petaluma";
    textFont: "Edwin" | "EB Garamond" | "Noto Serif" | "Inter";
    showMeasureNumbers: "system" | "every_5" | "every_measure" | "none";
    showHeaderOnFirstPageOnly: boolean;
    facingPagePreview: boolean;
    footerTemplate: string;           // e.g. "{copyright} — Page {page} of {pages}"
  };
  measures: ScoreMeasure[];
  spanners: ScoreSpanner[];           // Slurs, hairpins, pedal brackets, 8va, ties spanning measures
}

interface ScoreNote {
  noteId: string;                     // Becomes xml:id in MEI & SVG DOM!
  sourcePerfNoteIds: string[];        // Bi-directional link -> Layer 1 PerformanceNote(s)
  pitch: { step: "A"|"B"|"C"|"D"|"E"|"F"|"G"; alter: -2|-1|0|1|2; octave: number };
  accidentalDisplay: "auto" | "force" | "cautionary" | "hidden";
  onsetTick: number;                  // Measure-relative tick (0 .. measureDurationTicks)
  durationTicks: number;              // Exact notation duration
  notatedDuration: "whole"|"half"|"quarter"|"eighth"|"16th"|"32nd"|"64th";
  dots: 0 | 1 | 2;
  tupletId?: string;
  grace?: "acciaccatura" | "appoggiatura";
  staff: 1 | 2;                       // Supports cross-staff beaming within one voice!
  voice: 1 | 2 | 3 | 4;
  chordGroupId?: string;              // Notes sharing stem inside one voice
  tieStart?: boolean;
  tieStop?: boolean;
  stemDirection?: "auto" | "up" | "down";
  articulations: string[];
  fingering?: 1 | 2 | 3 | 4 | 5;
  playbackVelocity?: number;          // Used for user-inserted notes with no Layer 1 source
  userPinned: boolean;                // Protected during Layer 2 non-destructive re-quantization
}
```

### 3.3 Bi-Directional ID & Timestamp Linkage (`Score ↔ Piano Roll ↔ Audio ms`)

Every interaction across the three linked studio views resolves cleanly through a single in-memory `LinkageIndex` derived deterministically from Layers 0–3:

| Navigation / Edit Action | Resolution Path | Edge Cases Handled |
| :--- | :--- | :--- |
| **Click Score Note `n_42`** → Highlight Piano Roll + Seek Audio | `n_42.sourcePerfNoteIds` → `pn_01` → `pn_01.onsetMs` (exact human onset) | **Tied notes across barlines:** `n_42a` and `n_42b` both store `sourcePerfNoteIds: ["pn_01"]`; selecting one highlights the full Piano Roll note and visually flags its tied partner. **User-inserted notes (`sourcePerfNoteIds: []`):** computes `audioMs = TimeMap.tickToAudioMs(n_42.absTick)` so newly added notes still play and sync cleanly! |
| **Click / Drag Piano Roll Note `pn_01`** → Highlight Score + Audition | `perfToScoreMap.get("pn_01")` → `["n_42a", "n_42b"]` → SVG `#n_42a, #n_42b` highlight | Dragging `pn_01` pitch/timing updates Layer 1 override (or Layer 2 assignment) and incrementally re-quantizes only the affected measure(s) in Layer 3 without touching the rest of the score. |
| **Scrub Audio Waveform to `t_ms`** → Move Score & Piano Roll Playheads | `TimeMap.audioMsToMusicalBeat(t_ms)` → `SpatialIndex.beatToSvgXY(beat)` | Piecewise-monotonic binary search ($O(\log N)$) over `TempoMap.anchors` handles arbitrary rubato, accelerando, ritardando, and fermatas smoothly without jitter. |
| **Drag Beat Marker on Waveform** → Fix Misaligned Rubato Measure | Updates `BeatAnchor.audioMs`, sets `lockedByUser = true`, re-runs Layer 2→3 for affected region | Re-maps surrounding notes onto the corrected rhythmic grid while preserving user-pinned manual note edits in unaffected measures. |

### 3.4 Non-Destructive Re-Quantization & Undo/Redo Reconciliation

- **Command Pattern Undo/Redo:** Every edit (note pitch, duration, dynamic, pedal, metadata, tempo anchor drag, quantization slider change, or accepted Copilot patch) is a reversible `ProjectCommand` (`execute(state)` / `invert(state)`), persisted in `history/commands.jsonl` and supporting deep multi-hundred-step undo/redo across sessions.
- **Reconciling Re-Quantization with Manual Edits (`pinned_overrides.json`):** Users frequently hand-fix measure 4, then realize they want to tweak the global hand-split or triplet sensitivity. Our reconciliation rule gives users full control with zero surprise:
  1. Each measure or note edited manually sets `userPinned: true` (visualized subtly with a lock indicator in Studio Mode).
  2. When Layer 2 parameters change, the engine defaults to **"Re-quantize Unlocked Measures"** (recomputing all unlocked measures cleanly while leaving pinned measures untouched), with an explicit optional button for **"Re-quantize Selection"** or **"Reset All & Re-quantize Entire Score"** (all wrapped in a single undoable Command!).

---

## 4. Export & Interop Architecture

Every export target is driven directly from our canonical layers with automated round-trip and schema verification:

| Format | Source Layer(s) | Generator Engine | Key Capabilities & Fidelity Guarantees |
| :--- | :--- | :--- | :--- |
| **Printable Vector PDF** (`.pdf`) | Layer 3 (`score.json`) | **Verovio 6.x** (`mmOutput: true`, `scale: 100`, `unit: 7.75|9.0|10.5`, `staffLineWidth: 0.20`, `Leland`/`Bravura`/`Petaluma`) → **`pdfkit` + `svg-to-pdfkit`** (Worker) or **Chromium Print-to-PDF** | 100% vector SMuFL `<path>` glyphs, embedded serif/sans text fonts, US Letter/A4/A5/Concert/Tablet presets, configurable margins + duplex inner gutter, running headers/footers, "Fit to N pages", exact Print Preview parity. |
| **MusicXML 4.0** (`.musicxml` / `.mxl`) | Layer 3 (`score.json`) | Custom deterministic **MusicXML 4.0 `<score-partwise>` emitter** + importer (Python/TS shared spec) | Full grand staff (`<staves>2</staves>`), multi-voice `<backup>`/`<forward>`, cross-staff `<staff>`, ties/slurs/tuplets/grace notes/arpeggios, dynamics/wedges/pedal/tempo, `<harmony>` chord symbols, `<credit>` metadata, `<print new-system/new-page>`. Validated against official W3C MusicXML 4.0 XSD + MuseScore 4 / Dorico / Verovio import tests. |
| **Standard MIDI File** (`.mid`, SMF Type 1 — Import & Export) | Layer 1+2 *(Expressive)* **or** Layer 3 *(Quantized)* | **`mido`** (MIT) | **Export:** Track 0 Conductor (tempo map curves, time sig, key sig, markers), Track 1 RH (Ch 1), Track 2 LH (Ch 2); preserves velocities (1–127) and continuous **CC64 sustain** (plus CC66/CC67) in both *Expressive Human* and *Score-Quantized* modes. **Import:** Loads existing `.mid` files directly into Layer 1 (`source: "hardware_midi"`) → Layer 2/3 engraving pipeline. |
| **Audio Mixdown** (`.wav`, `.flac`, `.mp3`) | Layer 0 Audio + Layer 1/3 Synth | **Offline Renderer:** Python `soundfile` / `ffmpeg` + offline Salamander SF2/SFZ synthesis (`sfizz` BSD-2-Clause or `SpessaSynth` OfflineAudioContext) + **Signalsmith Stretch (MIT)** | **4 Stem Modes:** (1) Original Recording (optional high-pass/denoise/LUFS normalize), (2) Sampled Grand Piano (with A4 tuning option), (3) Custom A/B Blended Mix (matches studio fader), (4) Slowed Practice Track (pitch-preserved via MIT-licensed Signalsmith Stretch—zero GPL dependency). 24-bit WAV, lossless FLAC, or 320kbps MP3 (`libmp3lame` via `ffmpeg`). |
| **MEI 5.1** (`.mei`) | Layer 3 (`score.json`) | Native **MEI 5.1 Compiler** (already powers Verovio) | Free archival/musicological bonus export with zero extra engineering effort. |
| **Project Bundle** (`.pscribe`) | Layers 0–3 + History | Atomic ZIP packager | Self-contained portable project archive with versioned schema migration. |

---

## 5. Phased Implementation Roadmap (`M0` → `M6`)

The roadmap is explicitly engineered in **risk-reduction order** (de-risking PipeWire audio capture, polyphonic AMT accuracy, musicality quantization, Verovio interactive engraving, and vector PDF output early) with **clean module boundaries** designed for parallel multi-agent execution.

### Module Ownership Map (For Parallel Agent Development)

```text
piano-scribe/
├── shared/schema/           # JSON Schema + generated TypeScript & Pydantic v2 models (Layers 0–3, Commands, API)
├── backend/
│   ├── api/                 # FastAPI routes, WebSocket hub, auth token, job queue
│   ├── audio/               # sounddevice capture, PipeWire/CoreAudio/WASAPI device mgmt, FLAC writer, live CQT/tuner DSP
│   ├── ml/                  # Pluggable TranscriptionProvider (Transkun / Kong / BasicPitch), GPU/CPU runtime
│   ├── musicality/          # Layer 1->2->3 engine (beat/rubato, key/time, quantization, DP hand-split, voices, pedal, dynamics)
│   ├── copilot/             # Optional pluggable LLM/Multimodal MusicalityCopilotProvider -> ScorePatch generator
│   ├── storage/             # Atomic .pscribe project directory & ZIP bundle manager
│   └── export/              # MusicXML 4.0 emitter/importer, SMF Type 1 MIDI, offline WAV/FLAC/MP3 mixdown
├── frontend/
│   ├── src/store/           # Canonical Zustand+Immer state, LinkageIndex, Undo/Redo Command Stack
│   ├── src/score-engine/    # Score DOM -> MEI 5.1 compiler, Verovio 6.x Web Worker, 60fps SVG Overlay, Vector PDF
│   ├── src/piano-roll/      # GPU-accelerated HTML5 Canvas Piano Roll, Velocity & Pedal CC64 lanes
│   ├── src/waveform/        # Multi-resolution Canvas Waveform + draggable Beat/Tempo anchors + Loop handles
│   ├── src/audio-player/    # Single AudioContext Master Clock, SpessaSynth (Salamander), Signalsmith Stretch, A/B Mixer
│   └── src/studio-ui/       # Dark Studio workspace, Print Studio, Recording Studio, Library, Inspector, Shortcuts
├── desktop/                 # M6 thin Electron wrapper + Python sidecar supervisor + PlatformBridge
└── tests/                   # Synthetic piano benchmarks, MAESTRO/reverb eval fixtures, XSD & Playwright E2E tests
```

---

### Milestone Breakdown & Verification Gates

#### **M0 — Foundation, Canonical Schema & "Hello Engraving" Vertical Slice**
*De-risks: Verovio 6.x WASM worker pipeline, MEI 5.1 compilation, Vector PDF output, and frontend↔backend contracts.*
- **Deliverables:**
  - Monorepo scaffold: `uv` Python 3.12 backend (`FastAPI`, `pytest`, `ruff`) + Vite/React 19/TypeScript frontend (`vitest`, `playwright`) + `shared/schema/` single-source Pydantic/TypeScript models for Layers 0–3. *(Dev bootstrap note: provision `pnpm` or `npm` alongside Node v26 in M0 since the local Linux host audited in `02` has `node v26` without `npm`/`pnpm` on PATH.)*
  - `.pscribe` directory & ZIP load/save manager with atomic writes.
  - Working `Score DOM → MEI 5.1 Compiler → Verovio 6.x WASM Web Worker → Interactive SVG` rendering a rich multi-page piano fixture (Chopin-style grand staff with cross-staff chords, dynamics, slurs, tuplets, pedal brackets, headers).
  - End-to-end **Vector PDF export smoke test** verifying crisp Leland/Bravura SMuFL paths & embedded text fonts on Letter/A4.
- **Parallel Workstreams:** (1) `shared/schema` + `backend/storage` + `backend/api` skeleton; (2) `frontend/score-engine` (MEI compiler + Verovio worker + PDF proof).
- **Demoable Slice:** Open app, load a sample `.pscribe` grand-staff score, inspect crisp engraved pages, click notes to see canonical IDs, and download a publication-grade Vector PDF.
- **Verification Gate:** `pytest` schema round-trip passes; Verovio WASM renders 4-page grand staff in <100ms in Chromium; exported PDF passes vector/font/page-dimension automated assertions (`pdfinfo`/`pdffonts` or `pypdf`).

#### **M1 — Native Audio Capture, Live Listening Studio & Local AMT Transcription**
*De-risks: Linux PipeWire / cross-platform microphone reliability, lossless capture, live visual feedback, and local GPU/CPU ML inference.*
- **Deliverables:**
  - `backend/audio`: Device enumeration, 48kHz/24-bit lossless FLAC capture via `sounddevice`, **Audio File Import** (`WAV/FLAC/MP3/M4A/OGG` decoded via `soundfile`/`ffmpeg` into Layer 0 takes), ambient room noise/RT60 & round-trip latency calibration, real-time WebSocket stream (~30fps) of RMS/peak meters, clipping indicator, **A4 tuning detector**, and lightweight live CQT pitch-activity frames.
  - `frontend/studio-ui` + `waveform` + `piano-roll`: Recording Studio with mic selector, **ambient room/A4 calibration check**, **acoustic-safe visual flash count-in** (plus optional audible click), drag-and-drop audio file import, live scrolling waveform + live glowing 88-key keyboard / piano-roll preview.
  - `backend/ml`: Pluggable `TranscriptionProvider` interface with default local SOTA polyphonic AMT model (Transkun V2 via ONNX Runtime CPU AVX-512/AVX2/NEON + CUDA/CoreML/DirectML GPU tiers) producing Layer 1 `performance.json` (onset/offset/velocity/pedal/confidence) with live progress streaming.
  - Basic Audio Waveform + Piano Roll (with optional CQT spectrogram underlay & confidence highlights) review view displaying captured audio & transcribed notes.
- **Parallel Workstreams:** (1) `backend/audio` capture + live DSP; (2) `backend/ml` AMT provider + model manager; (3) `frontend/waveform` + `frontend/piano-roll` Canvas views + Recording UI.
- **Demoable Slice:** Hit Record, play piano into the microphone (or feed a test acoustic recording), watch live waveform/pitch/tuner feedback, stop, wait seconds for local transcription, and inspect raw notes + sustain pedal on the Piano Roll over the recorded waveform.
- **Verification Gate:** Zero dropped audio frames in 5-minute 48kHz capture test; AMT automated benchmark on synthetic + reverberant piano fixtures meets target Note Onset F1 & Pedal F1 thresholds defined in `02-audio-ml-and-musicality-pipeline.md`.

#### **M2 — Musicality Engine, Non-Destructive Re-Quantization & Synchronized A/B Playback**
*De-risks: Turning raw expressive rubato MIDI into readable piano sheet music AND achieving <10ms synchronized A/B audio + cursor playback.*
- **Deliverables:**
  - `backend/musicality`: Full Layer 1 → Layer 2 → Layer 3 pipeline: beat/downbeat & rubato `TempoMap` estimation, key/time signature detection, beat-relative quantization (handling tuplets, dotted rhythms, **swing feel**, chord/arpeggio clustering, grace notes without 64th-note clutter), key-aware enharmonic pitch spelling (`partitura` PS13), `PM2S` + playable-span DP LH/RH hand splitting, polyphonic voice separation, velocity → dynamics/hairpins, CC64 → pedal notation, and **offline Stage-2 symbolic chord symbol recognition**.
  - `frontend/audio-player`: Single `AudioContext` master clock synchronizing **`SpessaSynth` (Salamander Grand Piano SF2/SF3, A4-tuning-matched)** + **`Signalsmith Stretch` (WASM `AudioWorklet`, `0.25×–1.50×` UI standard / `2.0×` engine headroom)** + constant-power A/B crossfader + loop region + metronome.
  - `frontend/store` + linked workspace: Live `LinkageIndex` connecting **Sheet Music ↔ Piano Roll ↔ Audio Waveform** with 60fps cursor tracking and non-destructive Musicality Inspector (adjust quantization grid, rubato sensitivity, hand split, key/time signature, pedal style and watch the sheet music update non-destructively).
- **Parallel Workstreams:** (1) `backend/musicality` pipeline; (2) `frontend/audio-player` (`SpessaSynth` + `Signalsmith` + A/B clock); (3) Linked 3-pane workspace + Musicality Inspector UI.
- **Demoable Slice:** Complete end-to-end "Record → Transcribe → Engraved Sheet Music → Synchronized A/B Listen at 0.7× speed → Tweak Quantization/Hand-Split live."
- **Verification Gate:** Measured A/B audio sync offset <10ms across 0.5×–1.5× speed; automated musicality benchmark verifies hand-split accuracy, beat alignment, and readable engraving on rubato test clips; non-destructive re-quantization leaves Layer 0/1 hashes untouched.

#### **M3 — Deep Interactive Sheet Music & Piano Roll Editing Studio**
*De-risks: Snappy 60fps direct manipulation on top of Verovio SVG + Undo/Redo + pinned-edit reconciliation.*
- **Deliverables:**
  - Full `Command` Undo/Redo stack (`score.json` + `history/commands.jsonl`) + `pinned_overrides.json` reconciliation during re-quantization.
  - Interactive Score Editor Overlay (Layer B): click/marquee selection, vertical pitch drag with instant Salamander audition, keyboard note-entry mode (`1`–`7`, dots, tuplets, `A`–`G`, `T` tie, `S` slur, `Cmd/Ctrl+Up/Down` octave shift, `Alt+Up/Down` cross-staff LH↔RH), voice reassignment, dynamics/hairpins/pedal/articulations/chord-symbol palettes, measure insert/delete, clef/key/time-sig mid-piece changes.
  - Linked Piano Roll & Waveform editing: drag note start/end/pitch/velocity, toggle CQT spectrogram underlay & **Guided Confidence Audit** (step through flagged low-confidence notes/ambiguous hand splits), draw/edit CC64 sustain curve, **drag beat markers on the waveform** to snap misaligned rubato measures cleanly.
  - Multi-take recording & simple take switching / comping regions on Layer 0.
- **Parallel Workstreams:** (1) `frontend/score-engine` interactive overlay & notation commands; (2) `frontend/piano-roll` & `waveform` direct-manipulation editors; (3) `backend/storage` history, pinning & multi-take comping.
- **Demoable Slice:** Fix any transcription mistake in seconds—drag a wrong note up a half-step while hearing it, flip a chord from RH to LH, drag a rubato beat line to align a barline, add a `poco rit.` and crescendo hairpin, undo/redo seamlessly.
- **Verification Gate:** Playwright E2E tests execute full edit/undo/redo/reload cycles; UI remains 60fps during pitch drag and playback scrolling on an 8-page score; pinned measures survive global re-quantization intact.

#### **M4 — Print Studio, Song Metadata & Complete Export Ecosystem**
*De-risks: Publication-grade print layout polish and rock-solid MusicXML 4.0 / MIDI / Audio interop.*
- **Deliverables:**
  - Dedicated **Print Studio Mode** (paper-white/ivory sheet view with rulers/margins & facing-page spread preview): **inline click-to-edit** + inspector Song Metadata Editor (Title, Subtitle, Composer, Arranger, Lyricist, Dedication, Tempo Text, Copyright, optional Recording Provenance), Paper presets (Letter/A4/A5/Concert/Tablet), Margins + Duplex Gutter, Rastral size presets (`verovioUnit`: 6.2/7.2/8.4 mm), **"Fit to N pages"** layout solver, SMuFL font switcher (`Leland` / `Bravura` / `Petaluma`), manual System Break (`<sb/>`) & Page Break (`<pb/>`) toggles (`breaks: "smart"` / auto), real-time Print Preview.
  - Complete verified **Export & Import Suite**:
    - Publication Vector PDF (Client Worker + Chromium parity fallback).
    - **MusicXML 4.0** Export & Import (`.musicxml` / `.mxl`) validated against MusicXML 4.0 XSD.
    - **SMF Type 1 MIDI** **Import & Export** (Expressive Human & Score-Quantized modes, with tempo map + CC64).
    - **Audio Export** (`.wav` 24-bit, `.flac`, `.mp3` 320kbps for Original, Sampled Piano, A/B Blended Mix, or Slowed Practice Track).
    - Portable `.pscribe` project export & import.
- **Parallel Workstreams:** (1) `frontend/studio-ui` Print Studio & Metadata Inspector; (2) `backend/export` MusicXML 4.0 + SMF MIDI; (3) `backend/export` Offline Audio Mixdown + PDF verification suite.
- **Demoable Slice:** Name your transcribed piece, enter composer & copyright, tweak margins and page breaks in Print Studio, export a gorgeous printable PDF, open the exported `.musicxml` cleanly in MuseScore 4 / Dorico, and export an MP3 practice mix.
- **Verification Gate:** MusicXML 4.0 output passes official XSD schema validation and round-trips through Verovio & `music21`/`partitura` with zero structural errors; PDF output matches Print Preview page count and dimensions; MIDI & WAV/FLAC/MP3 exports pass automated integrity checks.

#### **M5 — Optional LLM / Multimodal Musicality Copilot & Power-User Studio Features**
*De-risks: Safe, non-destructive AI musicality refinement without sacrificing offline reliability.*
- **Deliverables:**
  - `backend/copilot`: Pluggable `MusicalityCopilotProvider` supporting Gemini (multimodal audio + symbolic), Claude, OpenAI, and local Ollama/Qwen providers via user-configured API keys or local endpoint (disabled by default; zero network calls when off).
  - Copilot UI Drawer & Reviewable Diff Overlay: One-click *"Polish Musicality"* (suggests tempo/character text, chord symbols, phrase slurs, articulation cleanup, ambiguous hand-split tie-breakers) + natural-language score command bar. Every suggestion is previewable (A/B synth listen) and Accept/Rejectable through the Command Stack.
  - Project Library Dashboard (recent projects, search/filter by title/composer/key/tags, audio preview, duplicate/archive).
  - Hardware USB/Bluetooth MIDI dual-capture mode for digital pianos (capturing both acoustic/line audio + exact MIDI side-by-side).
- **Parallel Workstreams:** (1) `backend/copilot` providers & strict `ScorePatch` validator; (2) Copilot UI diff/accept workflow; (3) Project Library & hardware MIDI dual capture.
- **Demoable Slice:** Ask the optional Musicality Copilot to add chord symbols, phrasing slurs, and an expressive tempo marking to your recorded improvisation, audition its suggestions, accept the best ones, and reject the rest.
- **Verification Gate:** Offline test suite confirms 100% app functionality with network disabled; malformed LLM outputs are safely rejected by JSON Schema validation with zero score corruption; accepted patches undo/redo cleanly.

#### **M6 — Desktop Packaging, Performance Hardening & Release Readiness**
*De-risks: Turnkey cross-platform installation, large-score scaling, and first-run model/SoundFont onboarding.*
- **Deliverables:**
  - `desktop/`: Thin Electron shell spawning the authenticated Python backend sidecar, native OS menus, file association for `.pscribe` / `.musicxml`, native file dialogs, and native `printToPDF` bridge.
  - First-run **Model & SoundFont Manager** (downloads & verifies checksums for default AMT model weights + Salamander Grand Piano SF2/SF3 with GPU/CPU auto-detection and clear storage controls).
  - **Windowed Re-engraving Optimization** verified on 20–30 page piano concertos/sonatas (<20ms interactive edit latency on active page).
  - Cross-platform installers (Linux AppImage / Flatpak, macOS Universal DMG, Windows NSIS installer) + comprehensive release Playwright E2E + audio/transcription regression suite.
- **Demoable Slice:** Double-click a `.pscribe` file from the OS desktop, launch directly into the polished studio, record, edit, play back, and print—no terminal required.
- **Verification Gate:** Clean install smoke test on fresh Linux (PipeWire) environment; 25-page score edit latency <50ms; cold start to interactive UI <3 seconds; zero critical/high Playwright or `pytest` failures.

---

## 6. Key Architectural Risks & Mitigations

| Risk | Severity | Mitigation Baked Into Architecture |
| :--- | :---: | :--- |
| **Linux WebKitGTK `AudioWorklet` / Mic Failures** | High | Avoided completely by using **native PortAudio (`sounddevice`)** for capture and **Chromium/Electron** (never WebKitGTK) for `AudioWorklet` playback. |
| **WYSIWYG Drift Between Interactive Editor & Printed PDF** | High | Eliminated by using **Verovio 6.x** as the single engraving engine for both on-screen rendering and `--mm-output` Vector PDF export. |
| **Lossy MusicXML Round-Tripping via Verovio** | High | Eliminated by making our typed **`score.json`** the single source of truth, compiling downward to MEI 5.1 (for Verovio) and MusicXML 4.0 (for export). |
| **A/B Playback Drift or Tuning Clash (Acoustic Piano vs. Synth)** | Medium–High | Single `AudioContext` master clock for `Signalsmith Stretch` + `SpessaSynth`, plus automatic RPN Master Fine Tuning matched to Layer 0 `detectedA4Hz`. |
| **Destroying User Edits When Tweaking Quantization** | High | Strict 4-layer separation (`Layer 0` audio / `Layer 1` ML / `Layer 2` musicality / `Layer 3` score) + `pinned_overrides.json` measure/note locking + atomic undoable re-quantization. |
| **Slow Re-Engraving on 15+ Page Piano Scores** | Medium | Dedicated Verovio WASM Web Worker + optimistic 60fps SVG overlay + two-phase windowed page re-engraving in M6. |
| **Copilot LLM Hallucinating Invalid Notation** | Medium | Copilot is strictly opt-in and can only emit schema-validated `ScoreCommand` patches reviewed via UI diff before applying through the Undo/Redo stack. |
| **LGPL / GPL / CC-BY License Compliance** | Medium | Zero GPL dependencies in core app (LilyPond excluded from core); Verovio LGPLv3 dynamically loaded (WASM/Python package); Salamander CC-BY-3.0 & SMuFL OFL 1.1 attributions automated in About/Credits & `THIRD_PARTY_LICENSES.md`. |
