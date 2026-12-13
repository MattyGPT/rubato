# Third-Party Licenses & Attributions

Rubato (*"Play freely. Engrave faithfully."*) is architected with **zero GPL contamination** in its core runtime. GPL-licensed tools (such as LilyPond, Rubber Band, and YourMT3+) are explicitly excluded from the core application.

---

## Core Runtime Dependencies

| Component | License | Usage in Rubato | Attribution / Notes |
| :--- | :--- | :--- | :--- |
| **React 19**, **Vite**, **Tailwind CSS**, **Zustand**, **Immer**, **Lucide**, **TypeScript**, **Vitest**, **Playwright** | **MIT** | Frontend Studio UI, state management, build & E2E testing | Standard MIT copyright notices preserved in bundled artifacts. |
| **Electron** & **electron-builder** | **MIT** | M6 thin cross-platform desktop shell (`desktop/`) | Chromium/Node runtime with context-isolated preload bridge. |
| **FastAPI**, **Starlette**, **Uvicorn**, **Pydantic v2**, **WebSockets**, **httpx**, **pytest**, **ruff** | **MIT** / **BSD-3-Clause** | Local Python 3.12 loopback API, schema validation & WS event hub | Permissive licenses. |
| **`sounddevice`** (PortAudio bindings), **`soundfile`** (libsndfile), **`soxr`**, **NumPy**, **SciPy**, **`mido`**, **`pypdf`** | **MIT** / **BSD-3-Clause** / **LGPL-2.1** (system/dynamic libsndfile & libsoxr) | Native PipeWire/ALSA/CoreAudio/WASAPI capture, 24-bit FLAC/WAV I/O, VHQ analytic resampling, SMF Type 1 MIDI, PDF audit | Dynamically linked audio libraries. |
| **ONNX Runtime** | **MIT** | CPU-first (AVX-512/AVX2/NEON) & CUDA/CoreML/DirectML local AMT inference | Microsoft Corporation. |
| **`pdfkit`** & **`svg-to-pdfkit`** | **MIT** | Client-side Single-Engine Vector PDF export (`frontend/src/score-engine/vectorPdfExport.ts`) | Converts Verovio `mmOutput: true` SVGs directly to multi-page Vector PDFs. |
| **Verovio 6.x** (`rism-digital/verovio`) | **LGPLv3** | Dynamic WASM music engraving engine (`frontend/src/score-engine/verovioWorker.ts`) | Loaded dynamically as an unmodified WASM module via npm (`verovio`); LGPLv3 allows dynamic use without copyleft propagation. Source: https://github.com/rism-digital/verovio |
| **Basic Pitch** (Spotify) | **Apache-2.0** | Commercial-clean local polyphonic AMT fallback (`backend/rubato/ml/providers/basic_pitch.py`) | Code and pretrained weights are both Apache-2.0. |
| **SpessaSynth** (`spessasynth_lib`, optional SF2/SF3 synth) & **`partitura`** | **Apache-2.0** | Optional SoundFont synthesis & symbolic MIR references | Permissive Apache-2.0. |
| **`sfizz`** (optional offline SFZ renderer) | **BSD-2-Clause** | Optional offline SoundFont/SFZ rendering | Permissive BSD-2-Clause. |
| **Signalsmith Stretch** (optional WASM time-stretch) | **MIT** | Pitch-preserving practice time-stretching | Permissive MIT license (explicitly chosen over GPLv2+ Rubber Band). |

---

## Music Engraving & Typography Fonts (SIL Open Font License 1.1)

All bundled music engraving and text typography fonts are licensed under the **SIL Open Font License 1.1 (OFL-1.1)**, permitting free bundling and PDF embedding:

- **Leland** (default SMuFL music font) — MuseScore / Martin Keary, Simon Smith & contributors (`SIL OFL 1.1`).
- **Bravura** (concert SMuFL music font) — Steinberg Media Technologies GmbH (`SIL OFL 1.1`).
- **Petaluma** (handwritten/jazz SMuFL music font) — Steinberg Media Technologies GmbH (`SIL OFL 1.1`).
- **Noto Serif** & **Noto Sans** (bundled in `frontend/public/fonts/` for Vector PDF text embedding) — Google LLC (`SIL OFL 1.1`).
- **Edwin** & **EB Garamond** (editorial serif text font presets) — (`SIL OFL 1.1`).

---

## Audio Samples & Pretrained ML Weights

### Salamander Grand Piano (CC-BY 3.0)
- **Author:** Alexander Holm
- **License:** Creative Commons Attribution 3.0 Unported (`CC-BY 3.0`)
- **Attribution:** *"Salamander Grand Piano" sampled by Alexander Holm (Yamaha C5).*

### Transkun V2 Pretrained AMT Weights (First-Run User Download Notice)
- **Model Code:** Transkun V2 (ISMIR 2024, Yujia Yan et al.) — **MIT License**.
- **Pretrained Weights (MAESTRO v3):** Trained on the Google Magenta MAESTRO v3 dataset, which carries a **CC BY-NC-SA 4.0** (Non-Commercial ShareAlike) caveat.
- **Rubato Policy:** Pretrained Transkun V2 weights are **never committed to this repository**. They are optionally user-downloaded on first run into `~/.cache/rubato/models/` with SHA-256 verification for personal/local/research use. For strictly commercial-clean operation, Rubato ships with the **Apache-2.0 Basic Pitch** provider and a deterministic zero-download spectral baseline fallback.

---

## Optional External CLI Tools
- **FFmpeg** (user-installed host binary invoked via subprocess for MP3/M4A/OGG decoding & 320 kbps MP3 export; never statically linked into Rubato).
