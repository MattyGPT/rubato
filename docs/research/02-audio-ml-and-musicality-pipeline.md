# Audio DSP, Piano Transcription ML & Musicality Pipeline Architecture

> **Owner:** `ml-audio` (Audio DSP & Piano Transcription ML Researcher)  
> **Scope:** Local hardware & audio audit, comparative paradigm evaluation (Classic DSP vs. Neural AMT vs. Multimodal Audio LLMs vs. Hybrid), SOTA polyphonic piano transcription, real-world acoustic robustness, the musicality & score quantization engine, synchronized playback/time-stretching DSP, downstream data contracts, and automated quality benchmarks.  
> **Alignment:** Designed to plug directly into the Layered Non-Destructive Data Model (`03-architecture-notation-and-roadmap.md`) and Studio UX Workflows (`01-market-and-product-design.md`).

---

## Executive Summary & Architectural Verdict

Building a genuinely world-class piano transcription and sheet-music application requires solving **two distinct hard problems** that most existing tools conflate or solve poorly:

1. **Acoustic-to-Performance Transcription (Audio $\rightarrow$ Millisecond Expressive Events):** Detecting every simultaneous pitch, onset, offset, hammer velocity, and sustain-pedal gesture accurately—not only on pristine concert-hall Disklavier recordings, but on real home upright/grand pianos captured via USB, webcam, condenser, or phone microphones in reverberant rooms and tuned slightly off $A_4 = 440\text{ Hz}$.
2. **Performance-to-Score Musicality & Engraving Inference (Expressive Events $\rightarrow$ Readable Sheet Music):** Untangling human rubato, chord micro-asynchrony, arpeggios, grace notes, sustain-pedal blur, left/right hand crossings, polyphonic voices, enharmonic spelling, dynamics, and phrasing into clean, playable, publication-grade notation rather than illegible "64th-note MIDI soup."

### Recommended 4-Stage Hybrid Pipeline

| Stage | Role | Primary Technology | Latency / Speed | Offline? |
| :--- | :--- | :--- | :--- | :--- |
| **Stage 0: Live DSP & Acoustic Front-End** | Metering, A4 micro-tuning check, real-time 88-key visual preview, non-destructive capture & pre-transcription pitch/rumble conditioning | Custom CQT/IIR filterbank + spectral flux + harmonic-peak tuning estimator (AudioWorklet / native DSP) | **< 25 ms** visual latency | 100% local |
| **Stage 1: Specialized Neural Polyphonic AMT** | Audio $\rightarrow$ expressive notes (onset, offset, velocity, confidence) + CC64 sustain pedal curve | **Transkun V2** (ISMIR 2024, Non-Hierarchical Transformer + Neural Semi-CRF, ONNX Runtime INT8/FP32); **Kong et al. CRNN** fallback; **Basic Pitch** ultra-fast/Apache-2.0 fallback | **~0.15–0.45× RTF** on local 12C AVX-512 CPU; **< 0.05× RTF** on CUDA/MPS | 100% local |
| **Stage 2: Hybrid Musicality & Score Quantization Engine** | Beat/downbeat & rubato tempo curve, key/time sig, beat-relative parsimony quantization, PS13 pitch spelling, ML+DP hand separation, voice separation, dynamics/pedal notation, **offline chord-symbol extraction** | **`beat_this`** (ISMIR 2024, MIT) + **`PM2S`** (MIT) + **Viterbi Playability DP** + **`partitura`** (Apache-2.0) + beat-windowed chord template HMM | **< 3 s** for a 3-minute piece on CPU | 100% local |
| **Stage 3: Optional Pluggable LLM / Multimodal Musicality Copilot** | High-level musical intent: tempo/character text (*"Andante espressivo"*), jazz/extended chord-symbol refinement, phrase slurs, articulation hints, ambiguous meter/hand-split tie-breaking, natural-language score edits | Pluggable provider (Gemini Audio / GPT-4o Audio / local Qwen2.5-Omni or text-only LLM on symbolic JSON + optional audio summary) emitting **non-destructive reviewable diff patches** | **2–8 s** async refinement | Optional (Cloud or local LLM) |

```mermaid
flowchart LR
    MIC["Mic / Line-In<br/>PipeWire / ALSA / CoreAudio / WASAPI"] --> S0["Stage 0: Live DSP<br/>Metering, A4 Tuner, CQT Preview<br/>+ Lossless WAV/FLAC Capture"]
    S0 -->|"Layer 0: Raw Audio + Acoustic Profile"| PRE["Acoustic Conditioning<br/>24 Hz HPF + LUFS Norm<br/>+ Analytic Resample A440 Align"]
    PRE --> S1["Stage 1: Neural AMT<br/>Transkun V2 (ONNX AVX-512/GPU)<br/>Onsets, Offsets, Velocity, CC64 Pedal"]
    S1 -->|"Layer 1: Raw Performance Events"| S2["Stage 2: Musicality Engine<br/>beat_this + PM2S + Playability DP + PS13<br/>Rubato Grid, Hands, Voices, Dynamics"]
    S2 -->|"Layer 2: Quantized Interpretation"| SCORE["Layer 3: Canonical Score DOM<br/>Interactive Notation + Print PDF"]
    S2 -.->|"Optional Async Pass"| S3["Stage 3: Pluggable LLM Copilot<br/>Character Text, Chords, Slurs,<br/>Ambiguity Tie-Breaking"]
    S0 -.->|"Optional Audio Context"| S3
    S3 -.->|"Non-Destructive Diff Patch"| SCORE
    S0 --> PB["Synchronized A/B Playback<br/>Signalsmith Stretch (MIT)<br/>+ Salamander Grand (CC-BY 3.0)"]
    SCORE --> PB
```

---

## 1. Local Hardware, Audio Stack & Environment Audit

All local architecture decisions are grounded in a read-only audit of this development host while designing explicit acceleration tiers for typical consumer desktops and laptops.

### 1.1 Verified Host Specification (`/home/mgarland/Work`)

| Subsystem | Inspected Reality on This Host | Architectural Implication |
| :--- | :--- | :--- |
| **OS & Kernel** | Omarchy Linux (`7.3.6-11-omarchy`, `x86_64`, Arch-based) | Native Linux desktop target with PipeWire/ALSA audio; ensure clean cross-platform abstractions for macOS/Windows too. |
| **CPU** | **Intel Core i9-10920X @ 3.50 GHz** (12 physical cores / 24 threads, Cascade Lake-X) with **`avx2`, `avx512f`, `avx512dq`, `avx512bw`, `avx512vl`, `avx512_vnni`** | **AVX-512 VNNI** provides strong INT8/FP32 matrix throughput in ONNX Runtime (`CPUExecutionProvider` / OpenVINO) and PyTorch oneDNN. A 3-minute piano recording runs comfortably in ~25–75 seconds on CPU alone. |
| **RAM & Storage** | **31 GiB RAM** (~23 GiB available), 39 GiB swap; **1.9 TB** root volume (1.8 TB free) | Ample memory for full uncompressed 48 kHz/24-bit recordings, ONNX model weights (< 200 MB total), and multi-velocity Salamander piano samples (~50–250 MB in RAM). |
| **GPU & Compute** | **AMD Radeon RX 470/480/570/580/590** (Polaris / Ellesmere, GCN 4.0, `gfx803`); `/dev/dri/renderD128` present. **No NVIDIA/CUDA**, **no ROCm** (`gfx803` was dropped from modern ROCm 6+), no `vulkaninfo` installed. | **Critical finding:** Do **not** assume GPU compute is available on this host. **CPU-first ONNX Runtime (AVX-512/AVX2/NEON)** must be a first-class, fast, zero-setup default, with GPU providers (CUDA, CoreML/MPS, DirectML, ROCm RDNA2+) treated as automatic accelerators when present. |
| **Audio Stack** | **PipeWire 1.6.12** (`libpipewire 1.6.12`), `wpctl`, `pactl`, ALSA capture/playback utilities installed. Real ALSA capture hardware detected: `card 0` (**HD Pro Webcam C920** USB Audio), `card 1` (**HDA Intel PCH ALC1220 Analog** & Alt Analog), `card 3` (**2-USB2.0Device** USB Audio). Playback via ALC1220 Analog/Digital, ATI HDMI, and USB Audio. *(Note: PipeWire user socket is isolated inside the sandboxed audit shell; live desktop capture runs natively through PipeWire/WebAudio/CPAL.)* | Must support selectable input devices (USB interface, condenser mic, webcam fallback, stereo vs. mono channel selection) with 48 kHz / 24-bit (or 32-bit float) capture and buffer sizes of 128–256 samples (~2.7–5.3 ms) under PipeWire/CoreAudio/WASAPI. |
| **Toolchains** | `python3` **3.14.10**, `uv` **0.13.12** (with **CPython 3.12.16 already cached** in `~/.local/share/uv/python/`), `node` **v26.13.1** (`npm`/`pnpm`/`bun` not currently in PATH), `gcc` **16.2.1**, `clang` **23.1.5**, `cmake` **4.5.1**, `ffmpeg` **n9.1**, **`rubberband` 4.0.0** installed. `cargo`/`rustc`, `fluidsynth`, `sox` not installed. No global Python ML packages installed. | **Critical Python tooling insight:** System Python is 3.14, where prebuilt wheels for PyTorch, `onnxruntime`, `scipy`, and `librosa` lag or require source builds. Pin the ML service environment via **`uv` + Python 3.12** (already cached locally) for instant, reproducible wheel installation. |

### 1.2 Portable Hardware Execution Matrix (End-User Machines)

| Hardware Tier | Representative User Machine | Execution Backend | Expected Stage-1 RTF (Transkun V2)* | 3-Min Piece Transcription Time |
| :--- | :--- | :--- | :---: | :---: |
| **Tier 0 (Baseline CPU)** | Thin-and-light laptop (4–8C AVX2 / ARM64) | ONNX Runtime CPU (FP32 / dynamic INT8) | ~0.5–1.0× | 90–180 s (or streaming during record) |
| **Tier 1 (Workstation CPU — This Host)** | Intel i9-10920X (12C/24T AVX-512 VNNI) / Ryzen 9 | ONNX Runtime CPU / OpenVINO EP | ~0.15–0.45× | ~27–80 s |
| **Tier 2 (Apple Silicon)** | M1/M2/M3/M4 Mac | CoreML EP / PyTorch MPS | ~0.04–0.12× | ~7–22 s |
| **Tier 3 (Discrete GPU)** | NVIDIA RTX (CUDA) / Windows DirectML / AMD RDNA2+ ROCm | ONNX Runtime CUDA / DirectML / PyTorch CUDA | ~0.015–0.05× | ~3–9 s |

*\*RTF = Real-Time Factor (processing time divided by audio duration; lower is faster, `< 1.0×` is faster than real time). Exact local benchmarks will be recorded in Milestone M1 on this host.*

---

## 2. Comparative Paradigm Evaluation: Classic DSP vs. Specialized Neural AMT vs. Multimodal Audio LLMs vs. Hybrid

To ensure we pick the best tool for every layer of musical understanding—rather than forcing one paradigm to do jobs it is structurally unsuited for—we evaluate all four approaches honestly.

### 2.1 Paradigm Comparison Matrix

| Dimension | 1. Classic DSP (CQT, NMF, HPSS, YIN) | 2. Specialized Neural Polyphonic AMT (Transkun V2, Kong CRNN, hFT, Basic Pitch) | 3. Multimodal Audio LLMs (Gemini 2.5 Audio, Qwen2.5-Omni, GPT-4o Audio) | 4. Recommended Hybrid (DSP + Local AMT + Musicality Engine + Optional LLM Copilot) |
| :--- | :--- | :--- | :--- | :--- |
| **Millisecond Onset / Offset Precision** | Moderate for monophonic; poor for dense polyphony & decaying offsets | **Best-in-class** (97.4–98.3% onset F1 at 50 ms; 90.5–93.5% onset+offset F1) | **Poor** (25–50 Hz encoder token rate = 20–40 ms floor + autoregressive drift) | **Best-in-class** (Stage 1 AMT) |
| **Dense Polyphony & Overtones (Chords, Octave Masking)** | Weak — piano overtones trigger false octave/12th ghosts | **Excellent** — trained on thousands of hours of polyphonic piano acoustics | **Weak** — spectral cross-talk causes dropped inner voices & hallucinated notes | **Excellent** (Stage 1 AMT) |
| **Velocity & Sustain Pedal (CC64)** | Rough energy proxy only; cannot reliably separate held key from sustain pedal | **Excellent** — dedicated velocity + CC64 pedal regression/CRF heads (92–95% pedal F1) | **Unsuitable** — cannot emit per-note 0–127 velocities or continuous pedal curves | **Excellent** (Stage 1 AMT) |
| **Live Latency (< 25 ms Visual Feedback)** | **Excellent** (5–20 ms deterministic) | Moderate (chunked 4–16 s context for SOTA accuracy; Basic Pitch ~0.5–1 s) | **Poor** (network RTT + non-streaming block inference) | **Excellent** (Stage 0 DSP live + Stage 1 post/chunked) |
| **Micro-Tuning Detection ($A_4 \neq 440\text{ Hz}$)** | **Best-in-class** (sub-cent precision via harmonic peaks / CQT) | Sensitive to > ±15–20 cents shift unless augmented or pre-corrected | Unreliable (qualitative only) | **Best-in-class** (Stage 0 DSP pre-correction) |
| **Rubato Beat/Meter & Quantized Sheet Music** | Brittle on expressive rubato piano | Needs dedicated symbolic/audio PM2S stage | Can guess time sig/key qualitatively, but **hallucinates barlines & note durations** | **Excellent** (`beat_this` + `PM2S` + DP) |
| **High-Level Musicality (Character Text, Chords, Slurs, Style, Ambiguity)** | None | Narrow (note/beat/hand structure only; no expressive text or semantic reasoning) | **Best-in-class** — excels at *"Andante espressivo"*, chord symbols, phrasing, style, tone description, tie-breaking 3/4 vs 6/8 | **Best-in-class** (Optional Stage 3 LLM Copilot) |
| **Offline Privacy & Cost** | 100% offline, $0 | 100% offline, $0 | Cloud API cost/latency (or heavy local 7B+ GPU weights for Qwen2.5-Omni) | **100% offline core**, optional opt-in Copilot |

### 2.2 Where Multimodal Audio LLMs Fail vs. Where They Shine

Recent MIR and audio-reasoning evaluations (including **MMAU** and **MusicListenBench**, 2024–2026) confirm a sharp structural boundary for Large Audio-Language Models (Gemini 2.0/2.5 Pro & Flash, GPT-4o Audio, Qwen2-Audio / Qwen2.5-Omni):

* **Why Audio LLMs MUST NOT be used for raw note-level Audio $\rightarrow$ MIDI/Score transcription:**
  1. **Audio Tokenization Bottleneck:** Speech/general audio front-ends downsample waveforms to ~25–50 Hz frame tokens (20–40 ms per token), discarding the sub-10 ms transient precision and fine-grained 88-key logarithmic frequency resolution required to distinguish dense piano chords and fast ornaments.
  2. **Autoregressive Hallucination & Drift:** Asked to emit MIDI, ABC, or MusicXML directly from audio, causal LLMs lean heavily on language/music-theory priors—inventing plausible chord progressions, drifting barlines over >15 seconds, or dropping inner voices.
  3. **Acoustic Distractor Sensitivity:** Benchmarks such as *MusicListenBench* show audio LLMs frequently confuse room acoustics, mic coloration, or noise floor shifts with musical changes.

* **Where Multimodal / Symbolic LLMs Genuinely Elevate the App (Optional Stage 3 "Musicality Copilot"):**
  Once Stage 1 (`Transkun V2`) and Stage 2 (`beat_this` + `PM2S` + `partitura`) produce a **grounded, sample-accurate symbolic draft** (compact JSON/MusicXML + beat map + optional short downsampled audio snippet), an LLM becomes extraordinarily valuable for high-level musical judgment:
  1. **Expressive Character & Tempo Markings:** Suggesting idiomatic score headers (*"Andante espressivo"*, *"Allegro moderato"*, *"Rubato"*, *"Cantabile"*) and timbre/recording notes (*"Warm upright piano, medium room reverb"*).
  2. **Meter & Key Sanity Verification:** Resolving classic symbolic ambiguities where statistical models split 50/50—such as `3/4` vs `6/8` vs `12/8`, `4/4` vs `2/2`, anacrusis (pickup measure) placement, and relative major/minor or modal centers (e.g., D Dorian vs. C Major).
  3. **Harmonic Analysis & Chord Symbols:** Generating clean, human-idiomatic chord symbols (`Cmaj7`, `G/B`, `Am9`, `F#m7b5`) aligned to measure beats—critical for pop, jazz, worship, and songwriter users.
  4. **Phrasing, Slurs, Articulation & Fingering Hints:** Proposing musical phrase boundaries (legato slurs over melodic arcs), resolving ambiguous hand-split passages using musical context, and suggesting optional piano fingerings.
  5. **Natural-Language Non-Destructive Editing:** Powering studio commands like *"Re-spell measures 9–16 in Db major, simplify the left hand to eighth notes, and add chord symbols"*—always emitted as **structured, inspectable Layer 2/3 JSON diff patches** that never overwrite Layer 0 audio or Layer 1 ML events.

---

## 3. Polyphonic Piano Transcription SOTA (Audio $\rightarrow$ Expressive Performance Events)

### 3.1 Model Comparison Matrix (2024–2026 Landscape)

All MAESTRO v3.0.0 F1 scores below are reported using standard `mir_eval.transcription` tolerances (50 ms onset window; offset within $\max(50\text{ ms}, 20\%\text{ duration})$; velocity within 0.1 normalized tolerance).

| Model | Architecture | MAESTRO v3 Note Onset F1 | MAESTRO v3 Onset+Offset F1 | MAESTRO v3 Onset+Offset+Vel F1 | Sustain Pedal Head? | Size / Params | ONNX & CPU Viability | Code License / Weight License |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :--- | :--- |
| **Transkun V2** *(Yan & Duan, ISMIR 2024)* | Non-Hierarchical Transformer + **Neural Semi-CRF** (direct interval scoring, Viterbi decode) | **98.32%** | **93.48%** | **92.94%** | **Yes** (~95.4% frame, ~86.4% onset, ~83.8% on+off) | **~56 MB ONNX** (`forward` ~53 MB + `heads` ~3.4 MB) | **Excellent** — split ONNX exports exist; 16 s chunked windows run well on AVX-512/AVX2 CPU & WebGPU | Code: **MIT**; Pretrained MAESTRO weights: **MAESTRO CC BY-NC-SA 4.0 caveat** |
| **ByteDance / Kong et al.** *(`piano_transcription_inference`, 2021)* | High-Res Regressive **CRNN** (onset/offset/frame/velocity + dedicated pedal CRNN) | **96.72%** *(~96.77% ckpt)* | ~82–85% | ~80.92% | **Yes** (**91.86%** onset F1 — very strong!) | ~165 MB (~30–34M params) | **Good** — PyTorch/ONNX friendly, heavier RAM/compute than Transkun V2 on CPU | Code: **MIT**; Zenodo weights trained on MAESTRO (**CC BY-NC-SA 4.0 caveat**) |
| **Sony `hFT-Transformer`** *(Toyama et al., ISMIR 2023)* | 2-level Hierarchical Frequency-Time Transformer | **97.44%** | **90.53%** | **89.48%** | No native CC64 head in base model | **~5.5M params** (~22 MB FP32) | **Very Good** — compact, fast, though lacks native pedal head | Code: **MIT**; Checkpoints explicitly **CC BY-NC-SA 4.0** (`LICENSE-CHECKPOINTS.md`) |
| **`YourMT3+`** *(Chang et al., MLSP 2024)* | PerceiverTF + Mixture-of-Experts seq2seq multi-instrument Transformer | **96.5–97.0%** *(piano)* | Lower than Transkun V2 | No full expressive velocity focus | Limited / optional pedal suppression | Large (tens–hundreds of M params, multi-GB suite) | **Heavy** — autoregressive decoding is slow on CPU; overkill for solo piano | Core repo: **GPL-3.0** (some ports Apache-2.0) — **GPL conflict risk** |
| **Spotify `basic-pitch`** *(Bittner et al., ICASSP 2022)* | Lightweight Harmonic-CQT CNN (instrument-agnostic) | ~85–88% | ~65–72% | No true piano velocity calibration | **No** | **< 2 MB** (~17K–few 100K params) | **Fastest** — real-time on any CPU/WASM; great ultra-fast fallback | **Apache-2.0** (code + weights, fully commercial-clean) |
| **Onsets and Frames** *(Hawthorne et al., 2018)* | Legacy CRNN (Google Magenta) | ~94.8% | ~80.5% | ~77.5% | Added later in variants | ~26M params | Superseded by Kong & Transkun V2 | Code: Apache-2.0; MAESTRO weights CC BY-NC-SA |

### 3.2 Critical Licensing Risk & Commercial-Clean Strategy

> **Important Legal Finding:** While **Transkun V2** (`Yujia-Yan/Transkun`) and **Kong et al.** (`piano_transcription_inference`) release their **source code under MIT**, their default publicly released checkpoints were trained on **MAESTRO v3.0.0**, which is licensed under **CC BY-NC-SA 4.0 (Non-Commercial, Share-Alike)**. Sony's `hFT-Transformer` explicitly flags this in `LICENSE-CHECKPOINTS.md`. Meanwhile, `YourMT3+` core code is **GPL-3.0**.

**Engineering Mitigation (Pluggable Model Registry):**
1. **Architecture:** Abstract Stage 1 behind a clean `TranscriptionEngine` interface supporting interchangeable ONNX/PyTorch model packs.
2. **Local / Research / Personal Build (M1–v1.0 Dev):** Ship with **Transkun V2 (`aug` checkpoint)** as primary default and **Kong CRNN** as optional secondary engine (user-downloaded on first launch with clear model-card license attribution, never vendoring third-party weights directly in git).
3. **Commercial Distribution Path (if/when sold commercially):**
   - Provide **Basic Pitch (Apache-2.0)** as an immediately clean ultra-fast baseline; AND
   - Train/distill our own commercial-clean **Transkun V2 (MIT architecture)** checkpoint from scratch using **100% commercially cleared data**: public-domain classical & synthetic MIDI corpora rendered through **Salamander Grand Piano (CC-BY 3.0)** + physical-modeling/licensed piano libraries + open-license Room Impulse Responses (MIT IR Survey / OpenAIR CC-BY) + tuning/EQ/noise augmentation. Because the Transkun V2 architecture is MIT and ~56 MB, training a clean, room-hardened proprietary checkpoint is highly tractable.

### 3.3 Real-World Acoustic Piano Robustness (Beyond Clean MAESTRO)

Studio models trained purely on MAESTRO Disklavier recordings suffer major accuracy drops on real acoustic recordings (as documented on the **MAPS `ENSTDkCl` / `ENSTDkAm`** benchmarks):
- **Room Reverb:** Smears note offsets by 200–600 ms and triggers false sustain-pedal detections.
- **Upright vs. Grand & Mic Placement:** Phone/USB/webcam mics introduce strong proximity bass roll-off, harsh midrange resonances, and asymmetric stereo capture.
- **Out-of-Tune Pianos ($A_4 \neq 440\text{ Hz}$):** Many home uprights drift 15–45 cents flat (e.g., $A_4 = 432\text{–}436\text{ Hz}$), shifting partials across CQT/Mel bins and causing semitone pitch errors or doubled adjacent notes!
- **Background Noise:** HVAC hum, page turns, bench creaks, sustain-pedal mechanical thumps, or distant speech.

#### Concrete Acoustic Conditioning Pipeline (Pre-Stage 1)

Every captured recording undergoes **non-destructive** conditioning on an in-memory analysis copy (the original Layer 0 audio is NEVER altered):

1. **Channel Selection & Downmix:** Transkun V2 processes stereo or mono; if user records with a dual-input interface where channel 2 is unplugged, auto-detect dead/silent channel (RMS < -70 dBFS) and switch to active mono rather than averaging silence/noise into the signal.
2. **Sub-Sonic High-Pass Filter:** Zero-phase (forward-backward) 2nd-order Butterworth HPF at **24 Hz** (below $A_0 = 27.5\text{ Hz}$). Removes DC offset, HVAC rumble, and sustain-pedal cabinet thumps without smearing low-bass transients.
3. **Dynamic-Preserving Loudness Normalization:** Normalize integrated loudness to **-18 LUFS** (with true-peak ceiling at -1 dBFS) via a single constant scalar gain. **Never apply AGC, dynamic compression, or speech-gate expanders before Stage 1**, because compression destroys the velocity cues needed to transcribe `pp` vs. `ff` dynamics!
4. **Analytic Micro-Tuning Estimation & Transient-Preserving Pitch Normalization ($A_4 \neq 440\text{ Hz}$):**
   - Run a multi-frame harmonic-weighted peak estimator (e.g., `librosa.estimate_tuning` across strong-onset frames with median aggregation across the middle register $C_3\text{–}C_6$ to minimize piano stretched-octave inharmonicity bias) to compute global tuning deviation $\Delta c \in [-50, +50]\text{ cents}$ (equivalently $f_{A4} = 440 \cdot 2^{\Delta c / 1200}$).
   - Store `detected_a4_hz` and `tuning_offset_cents` in Layer 0 metadata and display it in the UI tuner badge.
   - **DSP Trick (Exact Resampling Ratio Direction):** If $|\Delta c| > 8\text{ cents}$, pitch-normalize the analysis buffer to $A_4 = 440\text{ Hz}$ using **high-quality polyphase resampling (`soxr` VHQ)** instead of a phase vocoder! Specifically, to shift pitch by frequency multiplier $r = 2^{-\Delta c / 1200}$ (so a 30-cent flat upright with $\Delta c = -30$ needs $r \approx 1.01748$, raising pitch by $+1.75\%$), resample with **sample-count ratio $1/r = 2^{+\Delta c / 1200} \approx 0.98282$** — i.e., `soxr.resample(y, in_rate=orig_sr * r, out_rate=orig_sr, quality="VHQ")` — which slightly **shortens** the buffer by $1/r$ when raising pitch (or lengthens it when lowering a sharp piano). When Transkun reads the resampled buffer at nominal `orig_sr`, every frequency is scaled by $r$ to exact $A_4 = 440\text{ Hz}$ with **100% pristine hammer transients and zero phase-vocoder smearing**, while event times compress to $t' = t_{\text{orig}} / r$. After inference, analytically recover exact original audio timestamps via $t_{\text{orig}} = t' \cdot r$!
5. **Conservative Noise / Reverb Policy:**
   - **Never** run speech-trained neural denoisers (e.g., RNNoise, DeepFilterNet) on piano audio—they aggressively suppress high-register partials ($C_6\text{–}C_8$) and decaying piano tails as "background noise."
   - Only if measured silence-floor SNR < 25 dB, apply a gentle stationary Wiener/spectral-floor attenuation (capped at max 8 dB reduction, preserving transients).
   - For room reverberation, rely primarily on **Transkun V2's data-augmented checkpoint (`aug`)**—trained with Room Impulse Response (RIR), EQ, and pitch-shift augmentations—which retains strong onset/offset separation in reverberant rooms without pre-processing distortion.

### 3.4 Recommended Two-Stage Runtime Strategy

#### Stage A: Ultra-Low-Latency Live Visual Feedback (< 25 ms during recording)
During recording, the pianist needs immediate, trustworthy visual feedback (not laggy half-baked sheet music jumping around unpredictably):
- **Audio Ring-Buffer DSP (48 kHz, 128–256 sample blocks):**
  - Peak / True-Peak / LUFS input level meter + clipping warning LED + noise-floor readiness indicator during pre-roll calibration.
  - Real-time **$A_4$ Tuning Gauge** (updated every 250 ms during note activity).
  - **88-Key Live Pitch Activity & Onset Preview:** Lightweight multi-resolution Constant-Q / IIR resonant filterbank (88 semitone bins $A_0\text{–}C_8$, 46 ms hop / 21.5 Hz UI refresh) + high-frequency-content spectral flux onset detector $\rightarrow$ illuminates live on-screen piano keys and draws a scrolling live piano-roll silhouette with **< 25 ms latency** and **< 3% CPU** on one core.
  - **Optional Progressive Transcription (Tier 1–3 Hardware):** On fast CPUs (like our i9-10920X) or GPUs, optionally run a background streaming worker on completed 16-second chunks with 4-second overlap so a live draft transcription is already 80–90% ready the moment the user clicks **Stop**.

#### Stage B: High-Accuracy Polyphonic Transcription Pass (Post-Stop / Full-Context)
Upon clicking **Stop** (or importing an existing WAV/FLAC/MP3/M4A file):
1. Run the Acoustic Conditioning pipeline (HPF, LUFS norm, A4 tuning check + analytic resample if needed).
2. Run **Transkun V2 ONNX** (`transkun-forward.onnx` + `transkun-heads.onnx`, 16 s windows, 8 s hop, segment boundary stitching via Semi-CRF Viterbi) to produce Layer 1:
   - Exact note events: `pitch_midi` (21–108), `onset_ms`, `offset_ms`, `velocity` (1–127), `confidence` (0.0–1.0 derived from Semi-CRF interval margin / posterior).
   - Continuous sustain pedal probability curve (sampled at ~50 Hz) + thresholded CC64 pedal intervals (`press_ms`, `release_ms`, `depth`).
   - Optional dual-engine verification mode ("Studio Deep Pass"): run Kong CRNN pedal head if Transkun pedal confidence is low in heavily reverberant rooms.

---

## 4. The Musicality & Score Quantization Engine (Performance Events $\rightarrow$ Readable Sheet Music)

Raw MIDI from even a 98.3% F1 neural transcriber looks terrible if naively imported into notation software. Converting expressive human piano playing into **visually accurate, readable, printable sheet music** requires a disciplined, **non-destructive, parameter-exposed Layer 2 pipeline** where every musical decision can be inspected, tuned with sliders, or overridden by the user without re-running audio transcription.

```mermaid
flowchart TD
    L1["Layer 1: Raw Performance Events<br/>(notes_ms, velocities, pedal_curve, audio_ref)"] --> B1["4.1 Beat, Downbeat & Rubato Tempo Map<br/>beat_this (Audio) + PM2S/IOI (Symbolic) Fusion"]
    B1 --> B2["4.2 Time Signature & Key Signature<br/>Downbeat Periodicity + Windowed Temperley/KS HMM"]
    B2 --> B3["4.3a Pre-Quantize Ornament & Gesture Detector<br/>Grace Notes, Rolled Arpeggios, Chord Micro-Asynchrony"]
    B3 --> B4["4.3b Beat-Relative Parsimony Quantizer<br/>Per-Beat Grid Competition (Binary vs Triplet) + Pedal-Aware Durations"]
    B4 --> B5["4.4 Enharmonic Pitch Spelling<br/>Meredith PS13 (partitura) + Voice-Leading Tie-Break"]
    B4 --> B6["4.5 LH / RH Grand-Staff Separation<br/>PM2S Neural Prior + Playability & Continuity Viterbi DP"]
    B6 --> B7["4.6 Intra-Hand Voice Separation & Chord Grouping<br/>Same-Onset/Dur Chords + Contrapuntal Voice Tracking"]
    B4 --> B8["4.7 Dynamics, Articulations & Pedal Engraving<br/>Adaptive Velocity Curve -> pp..ff/Hairpins + Hysteresis Pedal Brackets"]
    B5 --> B9["4.8 Offline Chord-Symbol Extraction<br/>Beat-Windowed Pitch-Class/Bass Template Matcher + Viterbi Smoothing"]
    B5 & B7 & B8 & B9 --> L2["Layer 2: Musicality Interpretation & Quantized Score Draft"]
```

### 4.1 Beat Tracking, Downbeat Tracking & Expressive Tempo-Curve (Rubato) Estimation

Piano music routinely varies tempo by ±15–40% within a single phrase (*rubato*, *ritardando*, *fermata*). Fixed-BPM quantization destroys rubato playing.

* **Primary Audio Beat/Downbeat Engine — `beat_this` (CPJKU, ISMIR 2024, MIT License):**
  - Replaces legacy `madmom` (which had restrictive non-commercial DBN components and broken modern Python compatibility).
  - Alternating spectral-temporal Convolutional + Transformer backbone with shift-tolerant loss and simple peak-picking—**no rigid DBN** forcing constant tempo, making it dramatically stronger on expressive classical solo piano and time-signature changes!
  - Fully MIT-licensed (code + weights) with lightweight PyTorch/ONNX dependencies.
* **Symbolic-Audio Beat Fusion:**
  - Fuse `beat_this` audio beat/downbeat activations with symbolic onset salience (note-count + bass-pitch + velocity-weighted onset density from Layer 1, optionally assisted by **`PM2S`** neural beat tracker, MIT).
  - **Beat Snapping:** When a `beat_this` beat falls within ±45 ms of a clear performed chord onset, snap the beat timestamp precisely to the weighted mean onset of that chord. This eliminates systematic 20–30 ms audio-beat lag and makes quantized rhythms razor-clean.
* **Piecewise Continuous Tempo Map:**
  - Represent the rubato mapping as an ordered list of beat anchors `[(beat_index, time_ms, is_downbeat, local_bpm, confidence)]` with monotone piecewise-linear interpolation `time_ms_to_beat(t)` and inverse `beat_to_time_ms(b)`.
  - **User Non-Destructive Control:** Users can tap beats, drag a barline anchor on the waveform/piano roll, double/halve the detected tempo (`2×` / `0.5×`), or toggle **Fixed Metronome Grid** (if recorded with the built-in click track, bypass beat estimation completely and lock directly to the known metronome grid!).

### 4.2 Time Signature & Key Signature Estimation

* **Time Signature:**
  - Combine `beat_this` downbeat-to-beat interval counts (e.g., 3 beats/bar $\rightarrow$ `3/4` or `9/8`, 4 beats/bar $\rightarrow$ `4/4` or `12/8`, 2 beats/bar $\rightarrow$ `2/4` or `6/8`) with **sub-beat subdivision ratio** (if > 65% of inter-onset intervals divide beats into 3 equal sub-pulses rather than 2, classify as compound meter: `6/8`, `9/8`, `12/8` instead of `2/4`, `3/4`, `4/4`).
  - **Anacrusis (Pickup Measure) Detection:** If notes occur before the first strong downbeat and span $< 1$ full measure, emit an explicit partial pickup measure (`implicit="yes"` in MusicXML) rather than padding the beginning with awkward rests and shifting every barline off by half a measure.
  - Supports mid-piece meter changes when downbeat periodicity shifts consistently for $\ge 2$ consecutive measures.
* **Key Signature:**
  - Compute duration- and velocity-weighted 12-bin pitch-class histograms per 4-measure sliding window; score against **Temperley (2007)** & **Krumhansl-Schmuckler** major/minor key profiles (available in `partitura`, Apache-2.0).
  - Apply an **HMM key-transition penalty** so passing chromatic chords don't trigger spurious key changes every two bars, while genuine modulations ($\ge 4$ bars) emit clean key-signature changes.
  - Resolve relative major/minor ties (e.g., C major vs. A minor) using lowest bass-note prevalence on downbeats, final cadential root, and raised leading-tone presence ($G\sharp$ for A minor).

### 4.3 Beat-Relative Rhythmic Quantization (Anti-"64th-Note Soup" Engine)

Every raw Layer 1 note $(t_{\text{on}}, t_{\text{off}})$ is first projected into **continuous beat space** $(b_{\text{on}}, b_{\text{off}})$ using the rubato tempo map. Because rubato has already been factored out into the tempo map, notes now sit tightly around rational musical fractions!

#### Pre-Quantization Expressive Gesture Detector (Before Grid Snapping)
1. **Chord Micro-Asynchrony Clustering:** Pianists rarely strike all notes of a chord at the exact same millisecond (spread is typically 10–35 ms). Group nearby distinct-pitch onsets within a configurable window (default 35 ms / 0.08 beats) that do not form a deliberate scale run into a shared chord cluster onset (weighted by median onset).
2. **Rolled Chords / Arpeggios:** If $\ge 3$ distinct pitches ascend (or descend) monotonically spanning 50–180 ms with quasi-uniform inter-onset gaps (15–45 ms) and overlapping sustain, collapse their quantized onset to the anchor beat and attach an **`arpeggio` ornament tag** (`up` / `down`), rather than engraving unreadable 32nd-note staggered ties.
3. **Grace Notes (Acciaccaturas):** Very short (< 75 ms), lower-velocity notes immediately preceding a strong metrical onset by a semitone or whole step (and not part of a continuous fast run) are tagged as `grace_note` attached to the principal note so they don't force an entire beat onto a 32nd-note subdivision grid.

#### Per-Beat Parsimony Grid Competition (Dynamic Programming)
For each beat (or half-measure), evaluate candidate rational subdivision grids $G \in \{\text{Binary-2 (8ths)}, \text{Binary-4 (16ths)}, \text{Triplet-3}, \text{Sextuplet-6}, \text{Binary-8 (32nds, Detailed mode only)}\}$ minimizing:
$$J(G) = \sum_{i \in \text{beat}} w_i \cdot |b_i - \text{round}_G(b_i)|^2 + \lambda_{\text{grid}} \cdot C(G) + \lambda_{\text{switch}} \cdot \mathbb{I}[G \neq G_{\text{prev}}]$$
- $w_i$ weights stronger-velocity and melody/bass notes higher than soft inner notes.
- $C(G)$ is a **notation complexity penalty** (8ths < 16ths < triplets < sextuplets < 32nds), ensuring triplets are chosen *only* when they genuinely fit the timing substantially better than a binary grid, and preventing mixed-tuplet clutter.
- $\lambda_{\text{switch}}$ provides hysteresis across consecutive beats so a triplet feel stays consistently in triplets.

#### Pedal-Aware Note Duration Quantization
A classic failure mode in piano transcription is turning every note played with the sustain pedal down into a giant tied multi-bar whole note.
- **Solution:** Separate **key-hold duration** from **pedal-extended acoustic resonance**. Transkun V2's default non-pedal-extended checkpoint predicts actual hammer/damper release behavior much better than naive sustain extension. Additionally, when CC64 is active, quantize note durations conservatively toward either (a) the next onset in the same voice/hand (clean legato notation) or (b) the next strong beat/half-bar boundary, letting the explicit `Ped.` / bracket marking convey the acoustic sustain!
- **Barline Tie Splitting:** Any quantized duration crossing a barline (or obscured mid-measure beat boundary in 4/4, e.g., beat 2.5 to 3.5) is automatically split into **tied noteheads** obeying standard engraving visibility rules ("show the middle of the bar").
- **Non-Destructive User Presets:** Expose `quantization_preset` (`Simple`, `Standard`, `Detailed`, `Free`) + `allow_tuplets` + `swing_feel` + `grace_note_sensitivity` in Layer 2 so users can re-quantize the whole piece or a selected measure range instantaneously.

### 4.4 Enharmonic Pitch Spelling

- Use **Meredith's PS13** pitch-spelling algorithm (built into **`partitura`**, Apache-2.0), which achieves **> 97–99% accuracy** on tonal classical and popular piano repertoire by tracking local pitch-class context windows around the key signature.
- Add a lightweight **voice-leading post-pass**: for chromatic passing tones not in the active key signature, prefer sharps on ascending semitone motion ($C \rightarrow C\sharp \rightarrow D$) and flats on descending semitone motion ($D \rightarrow D\flat \rightarrow C$), and avoid mixed-accidental spellings inside simultaneous triads (e.g., spell $F\sharp\text{-}A\sharp\text{-}C\sharp$, never $F\sharp\text{-}B\flat\text{-}C\sharp$).

### 4.5 Left-Hand / Right-Hand Grand-Staff Separation

Static middle-C (`MIDI 60`) splitting fails constantly on real piano music (LH crossing above C4 in Chopin/Debussy, RH playing below C4 in low melodies, wide LH arpeggios).

- **Hybrid Neural + Playability Viterbi DP Hand Splitter:**
  1. **Neural Prior (`PM2S`, `cheriell/PM2S`, MIT License):** Compute per-note probability $P_{\text{NN}}(h_i = \text{RH} \mid \text{context})$ using a compact ONNX BiGRU/CRNN trained on ASAP + symbolic piano corpora (takes < 0.2 s on CPU).
  2. **Physiological Playability & Voice Continuity DP:** Decode joint hand assignments $\{h_i \in \{\text{LH}, \text{RH}\}\}$ across time slices minimizing:
     - **Neural negative log-likelihood** $-\log P_{\text{NN}}(h_i)$
     - **Simultaneous Hand-Span Penalty:** Hard quadratic penalty if the pitch range assigned to a single hand at one onset exceeds 12 semitones (octave), near-infinite beyond 15 semitones (unless rolled/arpeggiated)
     - **Hand-Centroid Continuity:** Smooth penalty proportional to pitch jump from the hand's exponential moving centroid, preventing flickering single notes jumping between staves
     - **Voice Crossover Penalty:** Soft penalty when LH centroid rises above RH centroid (permitted when musically required by neural prior + span constraints, preventing impossible stretches).
- **Non-Destructive Override:** Users can switch mode (`Auto Smart`, `Fixed Split Point`, `Region Override`) or directly move selected notes/measures between Treble/Bass staves (including cross-staff beaming flags).

### 4.6 Polyphonic Voice Separation Within Each Hand & Chord Grouping

Within each staff (RH and LH independently):
1. **Chord Grouping:** Notes sharing identical quantized onset AND identical quantized duration within the same hand are merged into a single **Chord** object (one stem).
2. **Contrapuntal Voice Splitting:** When simultaneous notes in one hand have different durations (e.g., sustained bass octave held under moving eighth-note inner harmonies), run **bipartite minimum-cost pitch-proximity voice assignment** (or `partitura` VoSA / Chew & Wu contig method):
   - Default cap: **2 voices per staff** (Voice 1 stems-up, Voice 2 stems-down) to keep sheet music clean and readable; expandable to up to 4 voices in "Classical Polyphony" mode.
   - Automatic rest filling per active voice so every measure sums strictly to the time signature (required for valid MusicXML / Verovio engraving!).

### 4.7 Dynamics, Articulations & Sustain Pedal Notation

| Musical Element | Extraction Algorithm (Layer 1 $\rightarrow$ Layer 2) | Engraving Output |
| :--- | :--- | :--- |
| **Dynamics (`ppp`–`fff`)** | **Piece-adaptive quantile mapping:** Compute pianist's empirical velocity distribution (5th–95th percentile, guarding against quiet mic recordings or soft playing) and anchor median around `mf`/`mp` scaled by absolute LUFS loudness context. Smooth beat-level dynamic envelope and apply **L1 / PELT changepoint detection** to emit terraced markings only when sustained level shifts by $\ge 1$ dynamic tier for $\ge 2$ beats (avoiding cluttered marking spam on every note!). | `pp`, `p`, `mp`, `mf`, `f`, `ff` placed centered between grand-staff staves |
| **Hairpins (`cresc.` / `dim.`)** | Fit piecewise-linear trends to beat-level velocity envelope over 2–8 beat windows; emit `<` (`crescendo`) or `>` (`diminuendo`) wedge when monotonic slope exceeds $\pm 15$ MIDI velocity units with $R^2 \ge 0.70$. | Hairpin wedges with exact start/end beat anchors |
| **Articulations** | Compute pre-pedal sounding ratio $\rho = d_{\text{performed}} / \min(d_{\text{quantized}}, \text{IOI}_{\text{voice}})$: $\rho < 0.45 \rightarrow$ `staccato` (`.`); $0.45 \le \rho < 0.65 \rightarrow$ unmarked or `portato`; local velocity spike $> +22$ above neighbors $\rightarrow$ `accent` (`>`) or `marcato` (`^`). | Per-note articulation elements in MusicXML |
| **Sustain Pedal (CC64)** | Apply **Schmitt-trigger hysteresis** to continuous pedal probability curve (press $\ge 0.60$, release $\le 0.35$, min hold $\ge 120\text{ ms}$). Detect **syncopated / flutter re-pedaling** (release-to-repress gap $< 180\text{ ms}$) and emit clean pedal-change notches (`^`). Snap boundaries to nearest 8th/16th beat grid for crisp engraving. | Modern pedal bracket lines (`|____^____|`) or classic `Ped.` / `*` (user toggleable) |

### 4.8 Offline Harmonic Analysis & Chord-Symbol Extraction

Chord symbols (`C`, `Am7`, `G/B`, `F#m7b5`) are a **core v1.0 offline feature** (matching `01` and `03` Layer 2 `chordSymbols`), not gated behind cloud LLMs:

* **Beat-Windowed Pitch-Class & Bass-Inversion Template Matcher (100% Local, < 50 ms CPU):**
  1. **Harmonic Windowing:** Aggregate sounding pitches per beat (or half-measure in fast tempos), including **both quantized note durations AND sustain-pedal-extended acoustic resonance** (since arpeggiated LH accompaniments held by CC64 outline chords across the whole measure). Weight pitches by duration, metrical strength, and bass prominence.
  2. **Template Scoring & Slash-Bass Inversion:** Score the weighted 12-bin chroma vector against a standard dictionary of chord qualities (`maj`, `min`, `dim`, `aug`, `sus2`, `sus4`, `7`, `maj7`, `m7`, `m7b5`, `dim7`, `add9`) with diatonic key-signature priors from Sec 4.2. Identify the lowest prominent bass pitch in the window to emit accurate slash inversions (`G/B`, `C/E`, `Dm7/C`) when the bass differs from the chord root.
  3. **Viterbi Harmonic-Rhythm Smoothing:** Decode chord labels across measures with a transition penalty favoring harmonic changes on strong beats (beat 1 / beat 3), preventing passing non-chord tones from emitting noisy chord clutter on every eighth note.
  4. **Spelling Alignment & Style Formatting:** Spell chord roots and bass notes consistently with the active key/PS13 spelling (`Bb` vs `A#`), formatted per `chordSymbolStyle` (`standard` / `jazz` / `roman`).
  5. **Optional Stage 3 LLM Upgrade:** When the user opts into the Stage 3 Musicality Copilot, the LLM can refine ambiguous jazz extensions (`Cmaj9#11`, `G7alt`) or functional Roman-numeral labels as reviewable diff patches.

### 4.9 Note on End-to-End Transformer PM2S (`MIDI2ScoreTransformer`, ISMIR 2024)

Tim Beyer & Angela Dai's **`MIDI2ScoreTransformer`** (ISMIR 2024, **MIT License**) proves that sequence-to-sequence Transformers can predict full score tokens (rhythm, staff, stems, ornaments like trills) directly from performance MIDI. However, for our **v1.0 interactive studio app**, a purely black-box end-to-end seq2seq PM2S model has three serious UX drawbacks:
1. It breaks **strict 1:1 `note_id` $\leftrightarrow$ audio millisecond traceability** whenever the Transformer drops, splits, or hallucinates a note.
2. It cannot smoothly respond to **per-parameter non-destructive user sliders** (e.g., "change quantization to 8th notes only" or "move barline 4 here").
3. Sequence length limits require chunking long pieces with potential cross-chunk key/meter drift.

**Verdict:** Use our **modular, traceable Layer 2 pipeline** (`beat_this` + `PM2S` + DP + `partitura`) as the rock-solid v1.0 default, and keep `MIDI2ScoreTransformer` (MIT) as a **pluggable v1.5+ experimental "Classical Engraving AI" backend** (or ornament/trill detector) aligned back to Layer 1 via Dynamic Time Warping (DTW)!

---

## 5. Audio Playback, Grand Piano Synthesis & Time-Stretching DSP

A signature UX promise of our app is **seamless A/B comparison**: listening to the original recorded piano audio, the synthesized grand piano playing the transcribed/edited score, or a live crossfaded blend of both—at 100% speed or slowed down to 50–75% without changing pitch, with the sheet-music playhead and piano roll locked tight.

### 5.1 Time-Stretching Engine Comparison (Critical Licensing Catch!)

Piano audio is the hardest signal for time-stretching: razor-sharp percussive hammer transients paired with long, phase-coherent harmonic decays.

| Engine | Algorithm | Piano Audio Quality | License | Ecosystem / Integration | Verdict |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Signalsmith Stretch** | Hybrid spectral multi-directional phase prediction with stereo phase-locking | **Excellent** — lush, artifact-free sustaining piano chords, natural stereo image, crisp at 0.5×–1.5× | **MIT License** (100% commercial-safe) | Header-only C++11 **AND official first-party WASM / AudioWorklet NPM package** (`signalsmith-stretch`) | **PRIMARY RECOMMENDATION** (works seamlessly in WebAudio/Tauri UI AND native C++/Rust export!) |
| **Rubber Band Library v4 (R3 Engine)** | Multi-band phase vocoder with transient detector | **Excellent** (R3 engine excels on sharp piano hammer attacks; note `rubberband 4.0.0` is preinstalled on this host) | **GPL v2+ / Paid Commercial Dual-License** | C++ library + CLI; manual Emscripten build needed for WASM | **Optional / External CLI only** unless project adopts GPL or buys a commercial license |
| **SoundTouch** | Time-domain WSOLA | Fair-to-Poor on polyphonic piano (audible flanging/doubling below 0.8×) | LGPL v2.1 | C++ / community bindings | **Not recommended** for studio piano quality |

### 5.2 Sampled Grand Piano Synthesis

* **Sample Library:** **Salamander Grand Piano V3** (Yamaha C5 concert grand, up to 16 velocity layers, string resonance & hammer release samples, **CC-BY 3.0** — commercial-friendly with simple author attribution to Alexander Holm).
  - *Distribution footprint optimization:* Bundle a **Compact Studio Pack** (Ogg Vorbis / FLAC compressed, 5–8 key velocity layers, every minor 3rd pitch-interpolated, ~35–55 MB) inside the default app install for instant < 1 s load times, with an optional one-click download of the full 16-layer Hi-Fi Pack (~350 MB FLAC).
* **Synthesis Engine & A4 Fine-Tuning Sync:**
  - **Interactive Real-Time Playback (Frontend / AudioWorklet):** **SpessaSynth** (**Apache-2.0**, AudioWorklet SF2/DLS synth with full CC64 sustain pedal & polyphony support) or lightweight WebAudio SFZ/sample-player (**`smplr`** / custom AudioWorklet loader for Salamander SFZ/WAV) running directly on the same `AudioContext` clock as `Signalsmith Stretch`.
  - **A4 Micro-Tuning Match for Beat-Free A/B Blend:** When playing back alongside a detuned acoustic piano recording (e.g., Layer 0 `detected_a4_hz = 436.4 Hz`, `tuning_offset_cents = -14.2`), automatically send **MIDI RPN `0x0001` (Master Fine Tuning)** to `SpessaSynth` (and global `tune` offset to `sfizz` on offline mixed export) matching `detected_a4_hz` so the synthesized grand piano blends seamlessly with the recorded microphone audio without ugly acoustic beating. Provide a one-click UI toggle to snap synth playback back to concert $A_4 = 440\text{ Hz}$ during synth-only practice.
  - **Offline / Backend Headless Audio Export (WAV/FLAC/MP3):** **`sfizz`** (**BSD-2-Clause**, native C++ SFZ engine — exact native match for Salamander SFZ with true pedal resonance!) or **`FluidSynth`** (**LGPL v2.1**, SF2), piped through `ffmpeg` for FLAC/MP3 export.

### 5.3 Achieving `< 10 ms` A/B Synchronization Accuracy

Naively playing an HTML `<audio>` element alongside `setTimeout`-scheduled MIDI notes causes **30–120 ms of jitter and drift**—instantly audible as ugly "flamming" when A/B blending original recording + sampled piano!

**Deterministic Master-Clock Sync Architecture (Target: `< 5 ms` drift across 0.25×–1.5× speed):**

1. **Single Audio-Sample Master Clock:** Both the time-stretched original audio stream (`Signalsmith Stretch` AudioWorklet) and the sampled grand piano synth (`AudioWorklet`) run inside the **same `AudioContext` audio render quantum** (128 samples = 2.67 ms at 48 kHz), driven by one monotonic sample-accurate `transportTimeSec` accumulator.
2. **Exact Algorithmic Latency Compensation:** `Signalsmith Stretch` introduces a known, deterministic lookahead/window latency (`inputLatency` + `outputLatency` samples, typically ~20–40 ms depending on preset). The transport pre-rolls the original audio buffer ahead by *exactly* `stretchLatencySamples` (or equivalently delays the synth output bus by `stretchLatencySamples` via a sample-exact `DelayNode`), aligning hammer attacks to **< 1 ms**.
3. **Recording Loopback / Input Latency & A4 Pitch Sync:** Store the measured audio-device input latency (`capture_latency_ms`) in Layer 0 when recording against the built-in metronome so recorded notes align cleanly with click beats on bar 1, and apply Layer 0 `detected_a4_hz` via `SpessaSynth` MIDI RPN `0x0001` Master Fine Tuning (Sec 5.2) during A/B blend playback so detuned acoustic recordings align in both time and pitch.
4. **Two Synchronized Playback Modes:**
   - **Performance-Time Mode (Default for A/B Review):** Plays synthesized notes using their **original performed timestamps (`onset_ms`, `offset_ms`)** (or smoothly interpolated from the Layer 2 rubato tempo map for newly edited/inserted score notes!), scaled uniformly by the playback speed factor $s \in [0.25, 1.50]$. The original recording stretches by the exact same constant $s$, guaranteeing **zero flamming** even through dramatic rubato!
   - **Strict Metronomic Score Mode (Practice / Proofread):** Plays the quantized score at a steady user-selected BPM; if the user enables A/B mic blend in this mode, dynamically modulate `Signalsmith Stretch`'s instantaneous stretch factor beat-by-beat using the Layer 2 tempo map to warp the original recording onto the strict metronome grid.
5. **Visual Playhead Lock:** Drive the sheet-music cursor and piano-roll playhead via `requestAnimationFrame` reading `audioContext.getOutputTimestamp()` (hardware DAC presentation time) mapped through `time_ms_to_beat(t)` $\rightarrow$ smooth 60–120 fps cursor locked within `< 8 ms` of what hits the user's speakers.

---

## 6. Downstream Data Contracts (Cross-Doc Alignment with `notation-arch` & `market-ux`)

To guarantee seamless alignment with `03-architecture-notation-and-roadmap.md` (Section 3.2, which serves as the **canonical TypeScript/JSON schema source of truth** for the 4-layer `.pscribe` project bundle), Stage 0–3 emit the following mapped fields (Python `snake_case` serialized cleanly to canonical `camelCase` at the API boundary):

```jsonc
// Layer 0 Acoustic Metadata (paired with raw lossless WAV/FLAC)
{
  "audio_id": "take_01",
  "sample_rate_hz": 48000,
  "channels": 1,
  "duration_ms": 184230.5,
  "capture_latency_ms": 11.4,
  "integrated_lufs": -19.2,
  "noise_floor_dbfs": -54.8,
  "estimated_rt60_sec": 0.65,
  "detected_a4_hz": 436.4,
  "tuning_offset_cents": -14.2,
  "metronome_bpm": null // non-null if recorded with click track
}

// Layer 1 Raw Performance Events (immutable per transcription run OR direct USB-MIDI capture)
{
  "source": "ml_transkun_v2", // "ml_transkun_v2" | "ml_kong_crnn" | "ml_basic_pitch" | "hardware_midi"
  "engine_version": "2.0.0",
  "pitch_normalized_cents": -14.2, // 0.0 for hardware_midi pass-through
  "notes": [
    {
      "perf_note_id": "pn_000142",
      "pitch_midi": 64,
      "onset_ms": 12410.3,
      "offset_ms": 12985.7,
      "velocity": 78,
      "confidence": 0.96 // 1.0 for hardware_midi
    }
  ],
  "pedal_curve": [
    // ~50 Hz continuous CC64 probability/depth curve (or raw hardware CC64 events)
    { "time_ms": 12390.0, "cc": 64, "value_0_127": 118 }
  ],
  "pedal_events": [
    { "pedal_id": "ped_012", "cc": 64, "press_ms": 12390.0, "release_ms": 14120.0, "confidence": 0.93 }
  ]
}

// Layer 2 Musicality & Quantization Interpretation (re-computable non-destructively; canonical fields in 03 Sec 3.2)
{
  "params": {
    "quantization_preset": "standard", // "simple" | "standard" | "detailed" | "free"
    "min_grid_division": "auto",       // "auto" | 4 | 8 | 16 | 32
    "confidence_threshold": 0.35,
    "allow_tuplets": true,
    "swing_feel": 0.0,                 // 0.0 (straight) .. 1.0 (triplet swing)
    "chord_cluster_max_ms": 35,
    "arpeggio_max_spread_ms": 180,
    "hand_split_strategy": "auto_smart", // "auto_smart" | "fixed_split" | "manual"
    "hand_split_bias": 0.0,            // -1.0 (favor LH) .. +1.0 (favor RH)
    "max_voices_per_staff": 2,         // 1 | 2 | 3 | 4
    "dynamic_density": "standard",     // "off" | "minimal" | "standard" | "detailed"
    "pedal_notation_style": "bracket", // "bracket" | "ped_star" | "hidden"
    "show_chord_symbols": true,
    "chord_symbol_style": "standard"   // "standard" | "jazz" | "roman"
  },
  "tempo_map": [
    { "beat": 0.0, "time_ms": 412.0, "is_downbeat": true, "bpm": 88.4, "source": "beat_this_fused" }
  ],
  "time_signatures": [{ "measure": 1, "numerator": 3, "denominator": 4, "pickup_beats": 1.0 }],
  "key_signatures": [{ "measure": 1, "fifths": -3, "mode": "minor", "confidence": 0.89 }],
  "chord_symbols": [
    { "measure": 5, "beat": 1.0, "symbol": "Cm7", "root": "C", "quality": "m7", "bass": null, "source": "offline_hmm" }
  ],
  "hairpins": [
    { "type": "crescendo", "start_measure": 5, "start_beat": 1.0, "end_measure": 6, "end_beat": 3.0 }
  ],
  "pedal_spans": [
    { "pedal_id": "ped_012", "start_measure": 5, "start_beat": 1.0, "end_measure": 5, "end_beat": 3.0, "notches": [2.0] }
  ],
  "quantized_notes": [
    {
      "score_note_id": "sn_000142",
      "perf_note_id": "pn_000142", // strict 1:1 traceability to Layer 1 & Layer 0 ms
      "measure": 5,
      "beat_onset": 1.0,
      "beat_duration": 0.5,
      "pitch_step": "E", "alter": -1, "octave": 4,
      "staff": "RH", "voice": 1,
      "ornament": null, // "grace" | "arpeggio_up" | null
      "articulation": ["legato"],
      "dynamic": "mf"
    }
  ]
}

// Stage 3 Optional LLM Musicality Copilot Patch (reviewable, non-destructive)
{
  "provider": "gemini-2.5-pro",
  "suggestions": [
    { "op": "set_tempo_text", "measure": 1, "value": "Andante espressivo", "rationale": "Rubato 3/4 cantabile melody" },
    { "op": "refine_chord_symbol", "measure": 5, "beat": 1.0, "symbol": "Cm9", "replaces": "Cm7" },
    { "op": "add_slur", "start_note": "sn_000142", "end_note": "sn_000150" }
  ]
}
```

---

## 7. Automated Evaluation & Quality Benchmark Suite

To prevent regressions as models, quantization rules, and engraving code evolve, we define an automated, reproducible 4-tier evaluation suite runnable via CLI (`uv run pytest` / `bench_pipeline.py`).

### 7.1 Benchmark Datasets & Synthetic Fixtures

| Tier | Dataset / Fixtures | What It Tests | Availability |
| :--- | :--- | :--- | :--- |
| **Tier A: In-Repo Synthetic Acoustic Suite** | 12 deterministic MusicXML/MIDI test fixtures rendered via **Salamander Grand Piano (CC-BY 3.0)** + programmatic augmentations: (1) clean studio, (2) detuned $A_4 = 432\text{ Hz}$ & $444\text{ Hz}$, (3) convolved RIRs ($RT_{60} = 0.3\text{ s}, 0.9\text{ s}, 1.5\text{ s}$), (4) room/HVAC noise at 20–30 dB SNR. Covers chords, rubato, triplets, grace notes, arpeggios, hand crossings, 2-voice Bach counterpoint, and syncopated sustain pedal. | End-to-end CI gate for every PR (100% deterministic, zero licensing issues, fast). | Checked in / auto-generated locally |
| **Tier B: Studio Piano Benchmark** | **MAESTRO v3.0.0** test split (stratified 30-clip subset + full nightly eval) | Upper-bound polyphonic AMT accuracy (onset, offset, velocity, pedal) on real virtuosic Disklavier audio. | Local cache (research eval) |
| **Tier C: Real Room & Microphone Benchmark** | **MAPS `ENSTDkCl` & `ENSTDkAm`** (real acoustic piano in close & ambient rooms) + real recordings captured on this host's USB/webcam mics | Real-world domain generalization: upright/grand timbre, room reverb, mic coloration, background noise. | Local cache + local recordings |
| **Tier D: Score Musicality Benchmark** | **(n)ASAP Dataset** (aligned expressive performances + human-engraved MusicXML scores) | Beat/downbeat tracking under rubato, key/time signature, hand separation, pitch spelling, and holistic score readability (**MV2H** & **MUSTER**). | Open dataset (CPJKU/ASAP) |

### 7.2 Quantitative Metrics & Release Acceptance Gates (v1.0)

| Pipeline Metric | Standard Measurement Tool | Tier A (Synthetic Clean / Augmented) | Tier B (MAESTRO v3) | Tier C (MAPS Ambient) | Tier D ((n)ASAP Score) |
| :--- | :--- | :---: | :---: | :---: | :---: |
| **Note Onset F1** (50 ms) | `mir_eval.transcription` | $\ge 98\%$ / $\ge 93\%$ | $\ge 96.5\%$ | $\ge 88\%$ | — |
| **Note Onset + Offset F1** (50 ms / 20%) | `mir_eval.transcription` | $\ge 94\%$ / $\ge 86\%$ | $\ge 90\%$ | $\ge 80\%$ | — |
| **Note Onset + Offset + Vel F1** | `mir_eval.transcription_velocity` | $\ge 92\%$ / $\ge 84\%$ | $\ge 88\%$ | — | — |
| **Sustain Pedal Activation / Onset F1** | Frame F1 / 50 ms onset F1 | $\ge 94\%$ / $\ge 88\%$ | $\ge 92\%$ / $\ge 85\%$ | — | — |
| **Micro-Tuning Estimation MAE** | $|\hat{c} - c_{\text{true}}|$ across $\pm 45$ cents | **$\le 2.5$ cents** | — | — | — |
| **Beat / Downbeat F1** (70 ms) | `mir_eval.beat` | $\ge 95\%$ / $\ge 90\%$ | — | — | **$\ge 90\%$ / $\ge 82\%$** |
| **Key / Time Signature Accuracy** | Exact + relative-key weighted | $\ge 95\%$ / $\ge 95\%$ | — | — | **$\ge 85\%$ / $\ge 90\%$** |
| **LH / RH Hand-Split Accuracy** | Per-note staff match rate | $\ge 97\%$ | — | — | **$\ge 94\%$** |
| **Enharmonic Pitch Spelling** | Exact diatonic step + alter match | $\ge 98\%$ | — | — | **$\ge 97\%$** |
| **Holistic Score Quality** | **MV2H** composite & **MUSTER** error rates | MV2H $\ge 0.90$ | — | — | **MV2H $\ge 0.80$** |
| **A/B Audio Sync Drift** | Impulse click cross-correlation at 0.5×, 1.0×, 1.25× | **$\le 5\text{ ms}$** | — | — | — |
| **Inference Speed (This Host CPU)** | Wall-clock RTF on i9-10920X (12C AVX-512) | **$\le 0.50\times$ RTF** (Stage 1); **$< 3\text{ s}$** (Stage 2) | — | — | — |
| **Live Visual Feedback Latency** | Mic buffer $\rightarrow$ UI key-highlight timestamp delta | **$\le 25\text{ ms}$** | — | — | — |

---

## 8. Key Open Decisions & Risks to Track Across the Team

1. **Pretrained Weight Licensing vs. Commercial Intent:** If the app will be distributed commercially, we must budget a dedicated milestone (post-v1.0 or before public paid launch) to train/distill a commercial-clean Transkun V2 checkpoint on non-MAESTRO/synthetic+CC-BY piano audio, since MAESTRO v3 carries `CC BY-NC-SA 4.0`.
2. **Python 3.12 ML Sidecar Packaging:** On this host (Python 3.14 system), using `uv` with pinned CPython 3.12 guarantees smooth wheels for `onnxruntime`, `torch`, `beat_this`, `partitura`, and `soxr`. For standalone consumer installers, **ONNX Runtime + pure-Python/C++ post-processing** (eliminating a 2.5 GB PyTorch wheel where possible by exporting `beat_this` and `PM2S` to ONNX too!) can shrink the bundled ML runtime from ~3 GB down to **< 250 MB**.
3. **LLM Copilot Privacy & Opt-In UX:** Stage 3 must be strictly opt-in, disabled by default for 100% offline privacy, with transparent token/audio sharing indicators and a diff-preview panel so the user always retains complete artistic control over their score.
