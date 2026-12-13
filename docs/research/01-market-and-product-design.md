# Market Research, Competitive Analysis & Product/UX Design Specification

**Document:** `01-market-and-product-design.md`  
**Owner:** Product, Competitive & UX Research (`market-ux`)  
**Status:** Draft v1.0 — Ready for Cross-Document Verification  
**Scope:** Competitive benchmarks, full-lifecycle feature specification, UI/UX design system, product naming, and v1.0 vs. v1.5+ prioritization for a world-class piano listening, recording, transcription, editing, and engraving application.

---

## 1. Executive Product Vision & Target Personas

### 1.1 The Market Chasm & Core Thesis
Pianists today face a broken, three-way split across music software:
1. **AI Transcription Apps** (*Klangio Piano2Notes, Songscription, AnthemScore, ScoreCloud*) convert audio into notes, but frequently output rhythmically unreadable "64th-note soup," fumble sustain pedal blur and hand splits, trap users behind cloud subscriptions or per-song ticket limits, and offer weak engraving or disconnected audio verification.
2. **Audio-Sync Practice Platforms** (*Soundslice, Transcribe!*) nail synchronized audio-to-score playback, slow-down looping, and visual review, but cannot listen to a live acoustic piano and automatically transcribe the performance.
3. **Professional Notation & DAW Suites** (*Dorico 5, MuseScore Studio 4, Logic Pro + Melodyne 5*) produce publication-grade sheet music or deep audio editing, but require stitching together 2–3 expensive applications, manual MIDI transfers, and complex technical setup just to capture a live acoustic piano idea and print a clean score.

**Our Product Thesis:** Build the first unified, local-first **Acoustic-to-Engraved-Score Piano Studio**—an application where a pianist can sit down at an acoustic or digital piano, press **Record**, play expressively with full rubato, dynamics, and sustain pedal, and immediately inspect a **dual-captured session** linking the lossless studio recording to a clean, non-destructive, publication-grade grand staff score. Users can audition the original audio blended against a sampled grand piano, refine musicality non-destructively, edit notation directly with zero friction, add full publishing metadata, and print concert-ready sheet music or export cleanly to MusicXML, MIDI, PDF, and audio.

### 1.2 Target Personas & Jobs-to-Be-Done

| Persona | Primary Scenario | Critical Success Criteria |
| :--- | :--- | :--- |
| **Acoustic Pianist & Improviser** | Improvises an original piece on an acoustic upright or grand piano and wants both the live recording and readable sheet music so they never forget how they played it. | Zero-friction capture with no click track required; accurate rubato handling; preserves exact audio recording alongside editable score; works 100% offline. |
| **Composer & Songwriter** | Sketches piano arrangements, film cues, or accompaniments at the keyboard and needs rapid, clean notation to hand to collaborators or import into Dorico/DAWs. | Smart hand splitting & voice separation; chord symbol detection; fast keyboard-driven cleanup; rock-solid MusicXML 4.0 and expressive MIDI export. |
| **Piano Teacher & Student** | Records a lesson demonstration or learns an unnotated solo piano piece; needs clean printable pages and slow-down synced practice. | Pitch-preserving slow-down (25%–150%); A/B audio vs. synth blend; loop regions; clean Letter/A4/Tablet PDF layouts with readable rastral sizing. |
| **Classical & Jazz Transcriber** | Imports solo piano recordings or records live performances to produce archival, publication-grade transcriptions with full dynamics, pedal markings, and phrasing. | Non-destructive beat-warp & re-quantization; confidence-guided error auditing; SMuFL *Behind Bars*-compliant engraving; optional AI Musicality Copilot for expression polish. |

### 1.3 Five Non-Negotiable Product Pillars
1. **Dual-Truth Capture:** Never throw away the human performance. Every project permanently binds the lossless original audio recording to both raw ML performance events and the engraved score.
2. **Musicality-First, Non-Destructive Transcription:** Expressive timing (rubato), sustain pedal, calibrated dynamics, enharmonic spelling, playable hand spans, and multi-voice polyphony are first-class citizens—and every interpretation knob can be adjusted non-destructively without destroying manual edits.
3. **Unified Synchronized Editing:** Sheet music, piano roll (with optional spectrogram overlay), and audio waveform are one synchronized instrument. Instant A/B audio-to-synth blending makes proofreading effortless.
4. **Publication-Grade Engraving:** Output must look like Henle, Peters, or Dorico—not a raw MIDI dump. Full SMuFL typography, *Behind Bars* grand-staff conventions, clean print preview, and crisp vector PDFs are built in from day one.
5. **Local-First Speed with Optional AI Musicality Copilot:** Core recording, polyphonic AMT transcription, quantization, playback, and PDF/MusicXML export run 100% locally with zero cloud paywalls or track-length caps—augmented by an opt-in pluggable LLM/multimodal Musicality Assistant for high-level phrasing, character text, and natural-language refinement.

---

## 2. Competitive Landscape & Benchmarks

### 2.1 Market Benchmark Matrix

| Product | Primary Category | Strengths (Best-in-Class Benchmarks) | Key Weaknesses & Gaps | Pricing / Platform |
| :--- | :--- | :--- | :--- | :--- |
| **Klangio / Piano2Notes** | AI Piano Transcriber | Strong chord & pop/solo piano note accuracy; Arrangement Mode (difficulty scaling); mic, file, and URL inputs; MusicXML/MIDI/PDF/LilyPond export. | Cloud-only; 15-min track cap; subscription or per-song tickets ($4.99/song, ~$14.99/mo); struggles with dense classical counterpoint/reverb; basic web editor; limited audio-vs-score blending. | Web / Mobile; Subscription + Ticket packs |
| **Songscription** | AI Multi-Instrument Transcriber | High benchmark accuracy on classical/jazz piano; modern browser score editor with AI score assistant ("Annie"); clean PDF/MIDI/MusicXML export. | Cloud-only; minute-based subscription metering; no studio acoustic mic calibration or local lossless DAW-grade audio workflow; limited deep engraving/page-layout control. | Web; Minute-based subscription |
| **AnthemScore 6** (Lunaverus) | Local Desktop AI Transcriber | Local desktop execution (Win/Mac/Linux); perpetual one-time license; **spectrogram-overlaid note editor**; global confidence/sensitivity note-thinning slider; customizable accuracy/speed slider (1–10). | Dated desktop UI; struggles with heavy sustain pedal blur & dense polyphony; rubato creates awkward 128th-note/tied clutter requiring heavy manual beat cleanup; engraving quality trails Dorico/MuseScore. | Desktop (Win/Mac/Linux); One-time tiered license |
| **Melodyne 5** (Editor / Studio) | Polyphonic Audio Editor (DNA) | Gold-standard Direct Note Access (DNA) unpicking individual notes inside polyphonic piano chords directly in audio; non-destructive ARA DAW integration; clean MIDI export. | Not a sheet-music notation or engraving app; high price ($399–$699 for polyphonic DNA); steep workflow requiring a separate DAW + notation app to print sheet music. | Desktop / Plugin (Win/Mac); Perpetual ($399+ for DNA) |
| **ScoreCloud** | Algorithmic Live Transcriber | Pioneered click-free live rhythm/meter guessing from audio or MIDI; quick sketch-to-notation loop; overdubbing & chord symbols. | Algorithmic engine falters on complex polyphonic piano, fast passages, and heavy rubato; frequent phantom notes; cloud-centric workflow; print layout feels dated. | Desktop + Cloud; Freemium / Subscription |
| **Soundslice** | Synced Sheet Music & Practice | **Industry-leading audio/video-to-notation synchronization** with manual syncpoints; ultra-smooth scrolling cursor; pitch-preserving slow-down & tight loop controls; built-in OMR PDF scanner. | **No AI audio-to-note transcription**; notes must be entered manually, imported via MusicXML/MIDI, or scanned from existing sheet music. | Web; Freemium / Subscription |
| **Dorico 5** (Steinberg) | Pro Music Engraving Suite | **Gold standard for automated piano engraving** (collision avoidance, cross-staff beaming, SMuFL Bravura metrics); counterpoint-aware MIDI import & hand splitting; clean 5-mode workspace (Setup/Write/Engrave/Play/Print). | Zero acoustic audio-to-notation transcription; no live mic audio-to-score workflow; steep pro price and complex learning curve for casual/recording pianists. | Desktop (Win/Mac) & iPad; Paid Pro suite |
| **MuseScore Studio 4** | Free Open-Source Engraving | Free & open-source; dramatic engraving leap in v4 (Leland SMuFL font, modern collision rules); expressive Muse Sounds playback; strong keyboard shortcuts & community familiarity. | No audio transcription; MIDI import relies heavily on static split-point/track rules requiring manual voice cleanup; no synchronized original-audio recording/blending workflow. | Desktop (Win/Mac/Linux); Free (GPL) |
| **Flat.io** | Collaborative Cloud Notation | Clean minimalist browser UI; instant cloud sharing & education tools; automatic live MIDI voice/hand splitting; low friction for beginners. | No acoustic audio transcription; less granular engraving control than Dorico/MuseScore for dense classical piano; subscription required for advanced export/offline work. | Web; Freemium / Subscription |
| **Logic Pro** (Score Editor + ARA) | Full Studio DAW + Score | Exceptional studio audio recording & take comping; **Display Quantize** separates visual notation readability from expressive playback timing; ARA integration with Melodyne 5. | macOS-only; requires external Melodyne DNA ($399+) for polyphonic piano audio-to-MIDI; Score Editor engraving & page layout lag behind Dorico/MuseScore for concert printing. | macOS Desktop; Paid ($199) + Melodyne |

### 2.2 What Each Benchmark Does Brilliantly (Patterns to Adopt & Surpass)
* **From Dorico 5:** Mode-based workspace clarity (separating *Recording*, *Editing*, and *Engraving/Print* so tools never overwhelm the screen), counterpoint-aware hand splitting, and *Behind Bars*-compliant SMuFL typography.
* **From Logic Pro:** **Display Quantize**—the critical principle that *how a note looks on paper* must remain decoupled from *exact millisecond human timing* in the underlying performance.
* **From Soundslice:** Sample-accurate **audio-to-notation syncpoints**, fluid scrolling playhead, pitch-preserving slow-down, and effortless loop-based auditing.
* **From AnthemScore 6:** Local offline execution, a **confidence/sensitivity thinning slider**, and **spectrogram overlay** for forensic verification of ambiguous chords and overtones.
* **From Melodyne 5:** Visual "blob" clarity showing pitch, onset, duration, and energy directly over time so musicians can *see* the acoustic truth behind the score.
* **From MuseScore Studio 4:** Fast, predictable keyboard-first note editing (`N`, number durations, `A–G` pitches, arrow transpositions) and warm SMuFL font polish (Leland/Bravura).
* **From Songscription:** High-level AI score assistance for musical polish (phrasing, cleanup, and conversational edits)—implemented cleanly as an optional, transparent diff-based assistant rather than an opaque black box.

### 2.3 The 8 Classic Failure Modes of Piano Transcription Apps — And Our Antidotes

| # | Classic Failure Mode | Why Users Rage-Quit Existing Apps | Our Explicit Product Antidote |
| :--- | :--- | :--- | :--- |
| **1** | **"64th-Note Soup" & Click-Track Tyranny** | Pianists play with natural *rubato*. Rigid BPM grids shatter expressive phrases into nested tuplets, 64th rests, and misplaced barlines. | **Rubato-first beat/downbeat tracking** + **interactive Beat-Warp markers** on the waveform. Quantization happens *relative to the expressive beat curve*, not a rigid metronome. |
| **2** | **Naive Static Hand Splitting** | Splitting rigidly at Middle C (`C4`) slices right-hand chords in half and throws left-hand melody crossovers onto the wrong staff. | **Playable-span & voice-leading hand splitter** (modeling 10th-interval hand ergonomics + voice continuity), plus instant one-keystroke staff reassignment (`Alt+Up`/`Alt+Down`) and cross-staff beaming. |
| **3** | **"Pedal Blur" & Ignored Damper** | Sustain pedal holds strings vibrating after finger release. Apps either emit bloated overlapping multi-bar note durations or drop pedal completely, causing choppy staccato playback. | **Dedicated sustain-pedal (CC64) detection & damper-release disentanglement**: distinguishes finger release from acoustic pedal ring, emitting clean readable durations + explicit `Ped. ... *` or bracketed pedal markings. |
| **4** | **Disconnected Audio vs. Notation** | Once transcription finishes, the original recording is discarded or drifts out of sync. Users cannot verify whether a weird note was their mistake or an AI hallucination. | **Permanent Dual-Truth Capture + A/B Audio Blend Crossfader**: slide smoothly between Original Mic Audio and Sampled Grand Piano (or flip instantly with `B`) while synced to the exact millisecond playhead. |
| **5** | **Destructive Re-Transcription** | User spends 15 minutes fixing bars 1–16, then realizes key signature or quantization should change—re-running transcription wipes out all manual work. | **4-Layer Non-Destructive Model** (Raw Audio → Raw ML Events → Musicality Interpretation → Engraved Score). Measure-level "Lock/Pin" protects manual edits while re-interpreting global or regional settings. |
| **6** | **Sterile, Unmusical Output** | Flat velocity, missing dynamics/hairpins, bizarre enharmonic spelling (e.g., `A#` and `D#` inside E-flat major), zero articulations or inner voices. | **Full Musicality Extraction**: calibrated piano dynamic curves (`pp`–`ff`, hairpins), key-aware enharmonic spelling, multi-voice separation (`V1/V2`), articulation detection, and an opt-in **Musicality Assistant** for phrasing & character text. |
| **7** | **Clunky, Unprintable Layout** | Colliding dynamics, cut-off margins, inconsistent staff sizes, awkward mid-phrase page turns, and missing title/composer typography. | **Dedicated Engrave & Print Studio**: SMuFL fonts (Bravura/Leland/Petaluma), *Behind Bars* spacing rules, Letter/A4/Concert/Tablet presets, facing-page spread preview, and crisp vector PDFs. |
| **8** | **Cloud Lock-In & Per-Song Paywalls** | Uploading private compositions to remote servers, waiting in cloud queues, hitting 15-minute caps, and paying per song. | **100% Local-First Execution & Open `.pscribe` Project Bundles**: zero length caps, zero mandatory cloud upload, instant local playback, and lossless archival portability. |

### 2.4 Competitive Positioning Map

```
                   HIGH ENGRAVING & PUBLISHING QUALITY
                                   ▲
                                   │     Dorico 5 ●
                MuseScore 4 ●      │                   ★ OUR APP
                                   │                 (Unified Local
                    Flat.io ●      │                  Audio + AI +
                                   │                  Pro Engraving)
  MANUAL / MIDI ONLY ◄─────────────┼─────────────► LIVE ACOUSTIC AI
  (No Audio Transcr.)              │               TRANSCRIPTION
                                   │
                 Soundslice ●      │         ● Songscription
                 (Sync Master)     │      ● Piano2Notes
                    Logic Pro ●    │   ● AnthemScore 6
                    + Melodyne     │ ● ScoreCloud
                                   ▼
                   LOW ENGRAVING / PRINT POLISH
```

---

## 3. Comprehensive Feature Specification (Full Lifecycle)

The feature specification is structured to align directly with the 4-layer non-destructive architecture defined in `03-architecture-notation-and-roadmap.md` and the DSP/ML pipeline defined in `02-audio-ml-and-musicality-pipeline.md`:
- **Layer 0:** Raw Audio Recording(s) + acoustic/tuning metadata
- **Layer 1:** Raw ML Performance Events (notes in ms, onset/offset, velocity, pedal CC64, beat candidates, per-note confidence)
- **Layer 2:** Musicality & Quantization Interpretation (tempo/rubato map, beat grid, key/time signature, quantization grid, hand-split & voice rules, dynamic sensitivity)
- **Layer 3:** Canonical Engraved Score DOM (measures, voices, ties, tuplets, dynamics, articulations, pedal markings, chord symbols, metadata, page layout, manual overrides, undo/redo stack)

---

### 3.1 Recording Studio & Live Listening

#### A. Audio & Input Setup
* **Universal Device Selection:** Native selection of system microphones, USB condensers, stereo audio interfaces (mono or stereo L/R channel pair selection), and optional virtual loopback inputs across Linux (PipeWire/ALSA), macOS (CoreAudio), and Windows (WASAPI).
* **Dual Capture Option (Acoustic + Hardware MIDI):** If a digital/hybrid piano is connected via USB-MIDI *alongside* a microphone or line-in, users can capture both simultaneously (using MIDI for exact ground-truth notes while preserving the acoustic room/piano audio, or pure acoustic mic-only capture with zero MIDI required).
* **Stereo Phase & Monitoring Controls:** Input gain trim slider, stereo balance meter, mono-sum preview toggle, and zero-latency monitoring toggle (default **off** for acoustic piano mics to prevent speaker feedback).

#### B. Smart Piano & Room Calibration Wizard (Fast 10-Second Check, Skippable)
* **Ambient Noise Floor & Reverb Check:** Samples 2 seconds of room silence to establish a noise floor (dBFS) and flags high room echo/reverb with practical mic-placement tips (e.g., *"High room reverb detected—moving mic 30cm closer to piano soundboard improves polyphonic clarity"*).
* **Input Headroom Guard:** Live peak meter with clear target zone (`-18 dBFS` nominal to `-6 dBFS` loud *ff* peaks) and automatic red clipping warning badge if a forte chord clips.
* **Automatic A4 Reference Tuning Detection:** Listens to a few notes or an open chord (or continuously estimates during recording) to detect non-standard acoustic piano tuning (e.g., an older upright tuned to `A4 = 437.5 Hz` or a concert grand at `A4 = 442 Hz`). Stores the exact cents offset in Layer 0 metadata and compensates the pitch transcription engine automatically—preventing half-step drift and allowing optional tuning readout in score metadata.
* **Dynamic Range Calibration (Optional):** Prompts the pianist to play one soft note (*pp*) and one loud chord (*ff*), anchoring velocity-to-dynamic mapping (`pp`–`ff`) specifically to that piano and mic distance.

#### C. Recording Modes & Metronome
* **Free-Time / Rubato Mode (Default for Solo Piano):** Zero metronome click. The pianist plays naturally at any tempo or with expressive rubato; the transcription engine infers the beat/downbeat curve and tempo map automatically.
* **Metronome & Count-In Mode:** Configurable BPM, meter, accent on beat 1, and count-in (1 or 2 bars).
  * **Acoustic-Safe Visual Flash Count-In:** Full-border pulsing visual beat flash on screen so pianists recording with an open acoustic microphone can follow a steady pulse **without metronome clicks bleeding into the mic**.
  * **Headphone-Only Click Routing:** Option to route metronome click exclusively to headphones while recording mic input cleanly.

#### D. Live Listening Visualization HUD
During live recording (and in a passive "Listen / Tuner Preview" state before pressing Record):
* **Live Scrolling Audio Waveform** with real-time RMS envelope and clipping markers.
* **Ultra-Low-Latency Pitch Activity Visualizer:** Real-time 88-key virtual piano keyboard lighting up active pitches (driven by low-latency CQT/onset preview) + scrolling live piano-roll ribbons so the pianist gets immediate visual confirmation that the app hears every note cleanly.
* **Live Musical Readout Pill:** Compact HUD badges displaying elapsed time, live A4 tuning drift indicator, detected chord name (e.g. `Dm9`), and estimated current tempo.
* **Recording Session Lifecycle:** Press `R` to start/stop recording; `Space` stops an active recording (and toggles Play/Pause when idle). Upon stopping, the raw lossless audio is committed immediately (zero risk of loss), followed by a fast progress bar for the high-accuracy polyphonic transcription pass (with streaming/chunked preview for long recordings).

#### E. Takes & Session Management
* **Multi-Take Recording (v1.0):** Record multiple takes within a single project without overwriting previous attempts. Each take preserves its own Layer 0 audio and Layer 1 events; users can label, star (`★`), audition, and compare takes side-by-side before choosing the active take for editing.
* **Sectional Take Comping (v1.5+):** Stitch best measures from Take 1 and Take 3 with automatic audio crossfading and seamless score merging.

---

### 3.2 Musicality & Transcription Controls (Non-Destructive Engine)

Every control in the **Musicality Inspector** operates on Layer 2 (or filters Layer 1 confidence), re-computing the score live without touching the raw audio or erasing locked user edits.

#### A. Confidence & Note-Sensitivity Filtering
* **Global Note Sensitivity Slider:** Smoothly adjusts the ML onset/frame confidence threshold (inspired by AnthemScore) to suppress faint room overtones/ghost notes or recover delicate *ppp* grace notes in real time.
* **Visual Confidence Highlighting:** Toggleable **Confidence Overlay** subtly marks borderline AI detections (e.g., 45%–70% confidence) with a gentle amber halo in both Sheet Music and Piano Roll, letting users verify questionable notes in seconds instead of hunting through clean measures.

#### B. Beat Grid, Tempo Map & Rubato Handling
* **Automatic Beat & Downbeat Tracking:** Extracts expressive beat timestamps across the entire recording, handling *accelerando*, *ritardando*, *fermatas*, and free *rubato*.
* **Interactive Beat-Warp Editor (Waveform Strip):**
  * Displays detected measure barlines (`|1`, `|2`, `|3`) and sub-beats directly over the audio waveform.
  * **Drag-to-Snap Barlines:** Dragging a barline onto the true audio transient stretches/compresses the local beat map (Soundslice syncpoint + DAW warp-marker ergonomics) and immediately re-quantizes surrounding measures cleanly—without altering audio playback!
  * **Tap-Beat Realignment:** Play the original audio and tap `T` on the beats to establish a human beat map for extreme rubato or free cadenza passages.
  * **Double/Half-Time Toggle (`×2` / `÷2`):** Instant one-click correction when the AI interprets a slow ballad at double tempo (120 BPM instead of 60 BPM) or vice versa.
* **Tempo Display Control:** Separate the *Printed Tempo Marking* (e.g., `♩ = 68, Andante espressivo`) from the underlying expressive tempo curve; optionally show tempo-change text (`rit.`, `a tempo`, `accel.`) automatically where local BPM shifts exceed a configurable threshold (e.g. ±15%).

#### C. Quantization & Rhythmic Intelligence
* **Quantization Grid Presets:** `Auto-Adaptive` (default—varies resolution per measure to avoid clutter), `1/8`, `1/16`, `1/32`.
* **Tuplet & Swing Controls:** Enable/disable triplet detection (`3`), quintuplet/sextuplet detection, and Jazz Swing notation mode (notates swung 8ths cleanly as straight 8ths with a `Swing ♫ = ♩♪³` header instead of jagged dotted-16th/32nd patterns!).
* **Ornamentation & Duration Polish:**
  * Grace note threshold (very short pre-beat notes render as crisp acciaccatura grace notes rather than 64th-note ties).
  * Rolled chord / arpeggio grouping threshold (tightly staggered chord onsets within e.g. 25–75 ms collapse into a clean vertical chord + wavy arpeggio line `𝆃`).
  * Legato overlap cleanup (tiny human finger overlaps of <30 ms clean up into tidy consecutive notes rather than ugly overlapping voices).

#### D. Key Signature, Enharmonic Spelling & Time Signature
* **Key Signature Detection & Override:** Automatically detects global key and mid-piece modulations; one-click override (circle-of-fifths picker) with automatic **key-aware enharmonic respelling** (e.g., switching `F#` → `Gb` cleanly in Db major).
* **Time Signature & Anacrusis (Pickup Bar):** Detects standard (`4/4`, `3/4`, `2/4`), compound (`6/8`, `9/8`, `12/8`), and odd (`5/4`, `7/8`) meters plus partial pickup measures. Supports inserting mid-piece time signature changes at any barline.

#### E. Hand Separation & Polyphonic Voice Architecture
* **Smart Playable-Span Hand Splitter (Default):** Uses voice continuity and anatomical hand-span modeling (avoiding impossible >10th stretches unless rolled) to assign treble (RH) and bass (LH) staves naturally—far outperforming naive static split points.
* **Algorithm & Bias Overrides:**
  * Switchable modes: `Smart Playable (Default)`, `Fixed Split Point` (draggable horizontal line on Piano Roll, default `C4`), or `Manual Only`.
  * **Hand Bias Slider:** Gently nudges borderline middle-register passages (`G3–F4`) toward LH or RH.
  * **Cross-Staff Beaming Toggle:** Allows continuous arpeggio runs spanning both hands to beam cleanly across the grand staff rather than awkward ledger-line stacks.
* **Multi-Voice Separation:** Supports up to 2 primary voices per staff (4 total on grand staff), automatically separating sustained bass pedals/melodies (stems up vs. stems down) with configurable "Voice Simplification" (strict polyphonic vs. clean chordal).

#### F. Sustain Pedal, Dynamics, Articulations & Chord Symbols
* **Sustain Pedal (CC64) Extraction & Notation:**
  * Displays continuous pedal depression curve in the Piano Roll's dedicated Pedal Lane (supporting half-pedaling visualization).
  * Maps acoustic pedal activity cleanly onto the score as either **Modern Pedal Brackets** (`└─────┴─────┘`) or **Classic `Ped. ... *`** markings, with a cleanup slider to snap pedal changes to harmonic/beat boundaries.
* **Dynamics & Hairpins:**
  * Maps calibrated note velocities into musical dynamic levels (`ppp` through `fff`), `cresc.`/`dim.` hairpins, and sharp accents (`>`, `sfz`).
  * **Dynamic Density Control:** `Off`, `Minimal` (phrase-level markings only—cleanest to read), `Standard` (default), or `Detailed` (concert performance fidelity).
* **Articulations:** Automatic detection of *staccato* (shortened onset-to-offset ratio without pedal), *tenuto*, *accents*, and phrase *slurs* (editable directly on the score).
* **Chord Symbol Analysis:** Toggleable automatic chord symbol detection (`Cmaj7`, `Am9`, `G13/B`, `F#dim7`) rendered cleanly above the treble staff, with jazz/pop vs. classical naming style options.

#### G. Optional Pluggable "Musicality Assistant" (Hybrid LLM / Multimodal Copilot)
Aligned with the hybrid architecture (`02-audio-ml-and-musicality-pipeline.md` & `03-architecture-notation-and-roadmap.md`):
* **100% Opt-In & Transparent:** Core transcription works completely offline without any external API or LLM. Users who enable a local or cloud multimodal/LLM provider unlock an intelligent musicality refinement layer.
* **"Musicality Polish" Pass:** Analyzes the transcribed score + audio context to propose high-level musical refinements as a **reviewable checklist with visual diff highlights** (accept all, accept per category, or reject):
  * Expressive tempo & character markings (e.g., *"Andante espressivo"*, *"Con moto"*, *"Dolce"*).
  * Musical phrase slurs and breathing marks.
  * Context-aware chord symbols and modulation checkpoints.
  * Awkward hand-split or enharmonic spelling fixes that purely local heuristics missed.
* **Natural-Language Score Refinement Drawer:** Lets the user type targeted instructions scoped to the whole piece or selected measures (e.g., *"Move the upper voice melody in bars 9–16 to the right hand"*, *"Clean up sustain pedal markings to change on every harmony"*, *"Simplify the left hand into steady quarter-note chords"*), previewing exact score diffs with one-click Undo.

#### H. Non-Destructive Edit Protection ("Lock & Re-Transcribe")
* Any measure where the user makes manual notation edits automatically displays a subtle **Pinned/Edited indicator** (small dot in the measure header).
* When adjusting Layer 2 global parameters (e.g. changing quantization grid or hand-split bias), a non-blocking banner offers: **"Apply to unlocked measures (preserve 4 edited bars)"** vs. **"Re-transcribe entire piece (undoable)"**. Users can also explicitly Lock/Unlock any measure range (`L`) or apply local quantization overrides to a single selected region.

---

### 3.3 Synchronized Review & Editing Workspace

#### A. Tri-Linked Workspace Architecture
Three tightly synchronized views share a single canonical playhead, selection state, and hover highlight:
1. **Interactive Sheet Music Canvas (Primary View):**
   * **Galley View (Continuous Horizontal/Vertical Scroll):** Best for fast editing and review without page-break distractions.
   * **Page View:** Exact print layout preview with live editing still enabled.
   * Color-coded optional overlays: Confidence Heatmap (amber highlights on uncertain notes), Voice Coloring (`V1` ink, `V2` teal), and Hand Origin highlights.
2. **Synchronized Piano Roll & Performance Drawer (Collapsible Bottom Panel):**
   * Shows **Layer 1 Raw Performance Events** (translucent ghost outlines at exact acoustic milliseconds) overlaid with **Layer 3 Quantized Score Notes** (solid rounded bars colored by RH/LH).
   * **Optional Acoustic Spectrogram Backdrop (Toggleable `Shift + S`):** Displays high-resolution CQT/mel spectrogram directly behind the piano roll (AnthemScore/Melodyne forensic superpower) so users can visually confirm faint bass fundamentals, harmonics, and pedal decay!
   * **Expression Sub-Lanes:** Velocity lollipop stems (editable via click/drag brush) + Sustain Pedal continuous curve lane (CC64) with draggable pedal-down/pedal-up brackets.
3. **Audio Waveform & Beat-Warp Strip (Always-Visible Compact Strip):**
   * Displays the lossless Layer 0 audio waveform, measure numbers, draggable beat-warp barlines, loop-region brackets, and clickable section markers (`Intro`, `Verse`, `Chorus`, `Coda`).

#### B. A/B Audio Blend & Synchronized Playback Engine
* **Continuous A/B Audio Blend Crossfader:**
  * Smooth studio fader from **100% Original Mic Audio** ←→ **50/50 Blend** ←→ **100% Sampled Concert Grand Piano** (e.g., Salamander Grand Piano).
  * **Instant `B` Key A/B Flip:** Quickly toggles between Original Audio and Synthesized Score to verify phrasing and accuracy.
  * *Why the 60/40 Blend is a Game-Changer:* Playing the real recording alongside the transcribed piano synth at slightly lower volume immediately reveals any wrong pitch, missing note, or rhythmic drift by ear—turning tedious proofreading into an intuitive 2-minute listen-through.
* **Pitch-Preserving Tempo Slow-Down:** Real-time playback speed from **25% to 150%** (quick presets: `50%`, `75%`, `100%`) with studio-grade pitch preservation and sharp piano transient clarity, keeping audio, synth, and scrolling sheet-music cursor locked within `<10ms`.
* **Hand Isolation (Synth Playback):** One-click **Solo/Mute Right Hand** and **Solo/Mute Left Hand** toggles on the transport bar for focused error checking or practice.
* **Loop Region & Pre-Roll:** Drag across any measures in the score or waveform to set a loop (`Cmd/Ctrl+L` to toggle), with optional 1-bar pre-roll so the ear hears harmonic context entering the loop.
* **Scrubbing & Auditioning:** Clicking or arrow-stepping onto any note auditions its synth pitch (and holding `Alt+Click` auditions a short 300ms slice of the original audio at that exact timestamp).

#### C. Confidence Audit Workflow ("Guided Proofreading")
* Press `Tab` (or click **"Audit Uncertain Notes (7)"**) to jump chronologically to the next low-confidence ML detection.
* The workspace smoothly centers the measure, highlights the note in both Sheet Music and Piano Roll (with Spectrogram visible), and optionally auto-loops the surrounding 2-bar phrase at 75% speed with A/B blend enabled.
* One keystroke confirms (`Enter`), deletes (`Backspace`), nudges pitch (`Up/Down`), or adjusts staff (`Alt+Up/Down`), automatically advancing to the next item.

#### D. Direct Musical Editing Toolkit
* **Note Entry & Manipulation:**
  * Mouse & keyboard note entry (click-to-place with ghost pitch preview, or `N` note-input caret mode supporting both Duration-then-Pitch and Pitch-then-Duration workflows).
  * Pitch edits: chromatic nudge (`Up/Down`), diatonic nudge, octave shift (`Cmd/Ctrl+Up/Down`), enharmonic respell (`J`), sharp/flat/natural toggles.
  * Rhythm edits: instant duration change (`1`–`7`), dot (`.`), tie (`T`), tuplet wrap (`Cmd/Ctrl+3`), split/merge notes, rest insertion (`0`).
  * Hand & Voice edits: move selected notes to treble/bass staff (`Alt+Up/Down`), flip stem direction (`X`), switch voice (`V1–V4`), cross-staff beam toggle.
* **Expression, Markings & Structure Palettes:**
  * Clean, searchable popover/palette (Dorico-inspired `Shift+D` dynamics, `Shift+M` meter, `Shift+K` key, `Shift+T` tempo, `Shift+P` pedal) PLUS clickable visual palettes for mouse-first users.
  * Full support for: dynamics (`ppp`–`fff`, `fp`, `sfz`), hairpins (`<` / `>`), slurs (`S`), pedal brackets & `Ped. *`, articulations (staccato, tenuto, accent, marcato, fermata, arpeggio, trill, grace notes), clefs (treble, bass, `8va`, `8vb`), barlines (single, double, start/end repeat, final), rehearsal marks, chord symbols, fingerings (`1–5`), and free staff text.
* **Measure & Structural Operations:** Insert/delete bars, split/merge measures, convert bar 1 to pickup anacrusis, transpose selection or full piece (diatonic or chromatic), and re-quantize selected measures only.
* **History & Snapshots:** Unlimited multi-level Undo/Redo (`Cmd/Ctrl+Z` / `Shift+Z`) with a readable History drawer showing named actions (*"Move 3 notes to LH"*, *"Adjust quantization to 1/16"*) plus manual named **Version Snapshots** (e.g., *"Raw Transcription"*, *"Clean Draft"*, *"Concert Print Final"*).

---

### 3.4 Engraving, Song Metadata & Print Studio

#### A. Song Naming & Full Publishing Metadata
* **Inline Direct-on-Page Editing:** Double-click the Title, Subtitle, Composer, Arranger, Tempo Text, or Copyright footer right on the sheet music page to edit in place.
* **Structured Metadata Inspector:**
  * **Title** & **Subtitle / Movement**
  * **Composer** (right-aligned top) & **Arranger / Transcriber**
  * **Opus / Catalog #** & **Dedication** (optional centered italic line)
  * **Tempo & Character Text** (e.g., `♩ = 84  Andante espressivo`)
  * **Recording Provenance (Optional Print Toggle):** Date recorded, Piano/Mic note, detected A4 tuning (e.g., `Recorded Dec 2026 · A4 = 441 Hz`)
  * **Copyright Notice** (centered bottom of page 1)
  * **Running Headers & Page Numbers:** Configurable page number placement (outer corners, top center, bottom center) with standard publishing rule to hide page number on page 1.

#### B. Publication-Grade SMuFL Engraving Standards (*Behind Bars* Compliant)
* **SMuFL Typography:** Ships with curated SMuFL-compliant music fonts:
  * **Leland** (Default — warm, rich traditional engraved weight with superior screen and print legibility).
  * **Bravura** (Crisp 19th/20th-century European concert engraving aesthetic).
  * **Petaluma** (Clean hand-copied jazz/lead-sheet aesthetic for pop/jazz pianists).
* **Strict Piano Grand-Staff Engraving Rules:**
  * Heavy curly **brace** (`U+E000`) joining treble and bass staves at the left margin of every system.
  * **Continuous barlines** running cleanly across both staves of the piano grand staff (per Elaine Gould's *Behind Bars*).
  * **Inter-staff Dynamics & Hairpins:** Dynamics applying to both hands center cleanly between treble and bass staves; independent hand dynamics sit above RH / below LH with automatic collision avoidance against ledger lines and accidentals.
  * **Pedal Clearances:** Sustain pedal markings (`Ped. ... *` or modern gridded brackets) anchor cleanly below the lowest bass-staff elements with uniform horizontal baseline alignment.
  * **Smart Horizontal & Vertical Spacing:** Optical note spacing proportional to rhythmic duration, automatic ledger-line and accidental kerning, proper beat-grouped beaming, and automatic staff-distance expansion only when dense inner voices or cross-staff beams require clearance.
* **Configurable Engraving Options:**
  * Pedal notation style: Modern Bracketed Lines (default) vs. Traditional `Ped. *` vs. Hidden.
  * Measure numbering: Start of every system (default), Every 5 bars, Every bar, or Off.
  * Chord symbols: Show/Hide + style (`Cmaj7` vs. `CΔ7`, `m` vs. `-`).
  * Courtesy accidentals & key-change cautionary signatures (on by default).

#### C. Page Setup, Layout Controls & Print Studio
* **Page Size Presets:**
  * **US Letter** (`8.5 × 11 in`)
  * **A4** (`210 × 297 mm`)
  * **Concert / Music Folio** (`9 × 12 in` / B4)
  * **Digital Tablet / iPad** (`4:3` portrait with slim margins — tailored for forScore / MobileSheets!)
  * Custom width/height.
* **Margins & Binding:** Individual Top/Bottom/Left/Right margins + **Mirror Margins (Booklet/Duplex)** option adding extra inside gutter margin for spiral-binding or 3-ring binders.
* **Consistent Rastral Staff Sizing:** Presets anchored to real engraving gauges (*Compact 6.2mm*, *Standard Piano 7.2mm* [default], *Easy-Read Large 8.4mm*, plus fine slider). Enforces consistent rastral size across the entire piece per publishing standards.
* **System & Page Flow Controls:**
  * Manual **System Break** (`Shift+Enter`) and **Page Break** (`Cmd/Ctrl+Enter`) markers on any barline.
  * Target measures-per-system guidance (e.g., auto-flow or lock 4 bars per system for lead sheets).
  * **Auto-Justify Final System** threshold (avoids awkwardly stretched single-bar trailing pages) + **"Fit to N Pages"** smart scaler (gently adjusts spacing/rastral within legible limits to eliminate a 2-bar orphan final page!).
  * **Page-Turn Assistant:** Visual badge at the bottom right of odd-numbered pages showing whether the page turn occurs on a rest/easy hand moment (green) or mid-dense-phrase (amber warning).
* **Print Preview & Output:**
  * Toggle between **Single Page**, **2-Page Facing Spread** (exactly how a binder sits open on a piano music desk!), and **Thumbnail Grid**.
  * Direct OS Print dialog + crisp **Vector PDF Export** (embedded font subsets, razor-sharp at 1200+ DPI).

---

### 3.5 Library, Project Management & Export Ecosystem

#### A. Project Library Home
* **Clean Studio Library Browser:** Grid (card with miniature engraved first-system thumbnail + waveform strip) or sortable table view.
* **Instant Metadata Badges:** Song title, composer, duration, detected key & BPM, take count, last modified date, and user tags/folders (e.g., *Originals*, *Lessons*, *Jazz Studies*, *Ready to Print*).
* **Fast Search & Filtering:** Filter by title, composer, key, tag, or status (*Needs Audit*, *Engraved*).
* **One-Click Entry Actions:** Prominent **"New Studio Recording"** button + **"Import Audio / MIDI / MusicXML"** drop zone right at the top.

#### B. Self-Contained Project Format (`.pscribe`)
* Every song is stored as a portable, self-contained bundle (`.pscribe` directory or zip package) holding lossless audio (FLAC/WAV), raw ML transcription JSON, musicality interpretation settings, canonical score XML/JSON, version snapshots, and cover thumbnail.
* Zero proprietary database lock-in: users can copy, back up, Git-version, or share a `.pscribe` project directly.

#### C. Export & Interoperability Ecosystem

| Format | Options & Guarantees | Primary Use Case |
| :--- | :--- | :--- |
| **Vector PDF** (`.pdf`) | Full score with exact Page Setup, embedded SMuFL/serif fonts, optional tablet-formatted variant, optional subtle recording-date footer. | Printing on paper, placing on a piano music desk, or loading into iPad forScore. |
| **MusicXML 4.0** (`.musicxml` / `.mxl`) | Complete grand staff, voices, ties, tuplets, dynamics, hairpins, pedal markings, chord symbols, tempo/key/time sigs, and metadata. Verified clean round-trip into Dorico, MuseScore 4, Sibelius, Flat.io. | Deep orchestral arranging or collaborating with external engravers. |
| **Standard MIDI File** (`.mid`, Type 1) | Choice of **(a) Expressive Performance MIDI** (original micro-timing, continuous tempo map, exact velocities, CC64 sustain pedal, RH/LH split tracks) OR **(b) Clean Quantized Score MIDI**. | Loading into DAWs (Logic, Ableton, Reaper, Cubase) or triggering high-end virtual pianos (Pianoteq, Keyscape). |
| **Audio Mixdown** (`.wav` 24-bit, `.flac`, `.mp3` 320k) | Export **Original Mic Recording** (trimmed/normalized), **Sampled Grand Piano Render**, or **Custom A/B Blend**. | Sharing demos, archival listening, or play-along backing tracks. |
| **Project Bundle** (`.pscribe`) | Complete lossless archive including raw takes, interpretation layers, and edit history. | Backup, cross-machine transfer, or sharing with a teacher/collaborator. |

---

## 4. UI/UX & Design System Vision

### 4.1 Aesthetic Philosophy: "Warm Acoustic Studio Meets Fine Music Publishing"
Most audio apps look like harsh neon gamer dashboards; most notation apps look like 1998 enterprise spreadsheets. Our design language pairs **tactile acoustic craftsmanship** with **editorial typography**:

* **The Dual-Surface Principle:**
  * **Studio Chrome (Dark Slate):** Toolbars, transport bar, waveform strip, piano roll, and inspectors use a low-fatigue dark acoustic studio palette so focus stays on the music and LED-like audio meters remain crisp.
  * **Sheet Music Surface (Paper-Accurate Ivory):** The notation canvas defaults to a warm, tactile archival sheet-music paper (`#FCFBF7` with crisp `#141414` ink engraving) so editing feels calm and print-truthful—with a one-click toggle to **Pure Print White** (`#FFFFFF`) or **Midnight Practice Mode** (soft dark charcoal `#1A1D24` paper with `#ECE9E2` ink) for dimly lit evening practice.

#### Color Tokens
| Token | Hex | Role |
| :--- | :--- | :--- |
| `--bg-studio-base` | `#101217` | Deepest canvas surround & drawer backdrop |
| `--bg-studio-panel` | `#171A21` | Top bar, inspectors, transport dock |
| `--bg-studio-elevated` | `#212530` | Active tabs, hover pills, modal cards |
| `--border-subtle` | `#2A2F3D` | Crisp 1px hairlines separating studio panes |
| `--paper-ivory` | `#FCFBF7` | Default sheet music paper surface |
| `--ink-primary` | `#141414` | Engraved SMuFL notation & score typography |
| `--accent-brass` | `#E5A93C` | Primary warm accent (playhead, active selection, brass pedal warmth) |
| `--accent-record` | `#E05263` | Armed/recording LED pulse & clipping alerts |
| `--rh-teal` | `#3DB8A8` | Right-hand note ribbons in Piano Roll & optional voice tint |
| `--lh-violet` | `#8B7CF6` | Left-hand note ribbons in Piano Roll & optional voice tint |
| `--confidence-amber` | `#F0A84B` | Subtle halo on borderline/low-confidence AI detections |

#### Typography System
* **UI Chrome:** `Inter` or `Plus Jakarta Sans` (clean, legible at 11–13px in dense inspector controls).
* **Timecodes, BPM, Hz & Measure Indices:** `JetBrains Mono` with `font-variant-numeric: tabular-nums` so counters never jitter during playback.
* **Score Editorial Text:** `Edwin` (default — classic music-publishing serif paired with Leland) with `EB Garamond` / `Libre Baskerville` options for Title, Composer, and Italian expression text.
* **Music Engraving:** `Leland` (default), `Bravura`, `Petaluma` (SMuFL-compliant).

---

### 4.2 Workspace Layout Architecture (4 Focused Modes)

Inspired by Dorico's clutter-free modal clarity, a slim **44px top mode bar** organizes the entire application into four clean stages—never dumping engraving margins into the recording screen or mic gain knobs into the print preview:

1. **`Library`** — Project cards, tags, search, Quick Record / Import hero bar.
2. **`Studio`** — Distraction-free recording environment: large live 88-key keyboard & scrolling pitch ribbon, acoustic calibration pill (A4 tuning + noise floor + headroom), metronome/visual count-in controls, and take switcher.
3. **`Score & Edit`** *(Primary Workspace)* — Tri-linked Sheet Music + Collapsible Piano Roll/Spectrogram + Audio Waveform strip + Right Inspector (`Musicality` | `Note & Expression` | `Assistant`).
4. **`Engrave & Print`** — Full-bleed single/facing-page WYSIWYG print preview, inline metadata editing, SMuFL font & rastral controls, margin/page-turn inspector, and one-click Print / PDF / MusicXML / MIDI / Audio Export Hub.

#### Wireframe: Primary `Score & Edit` Workspace

```
┌────────────────────────────────────────────────────────────────────────────────────────┐
│ [◉ Library] [● Studio] [★ Score & Edit] [▤ Engrave & Print]   "Nocturne in Dm"  [Export]│
├────────────────────────────────────────────────────────────────────────────────────────┤
│ TRANSPORT: [◄◄] [▶/❚❚] [● Rec] [↺ Loop]  01:14.32 | Bar 19:2 | ♩=74 (Rubato)           │
│ AUDIO BLEND: [Mic ────●────── Synth] (B)  SPEED: [75%▾]  HANDS: [RH] [LH]  [Audit: 5▸] │
├──────────────────────────────────────────────────────────────┬─────────────────────────┤
│ WAVEFORM & BEAT-WARP STRIP  [Warp: ON] [Zoom + -]            │ INSPECTOR               │
│ |17       |18          |19         |20         |21           │ [Musicality][Edit][AI]  │
│ ▁▃▆█▅▂▁▃▅▇█▇▄▂▁▂▄▆█▆▃▁▃▅█▇▅▃▂▁▂▄▆█▇▄▂▁▃▅▇█▅▃▁▂               ├─────────────────────────┤
├──────────────────────────────────────────────────────────────┤ Key:   [ D minor     ▾] │
│ SHEET MUSIC CANVAS (Paper-Accurate Ivory · Galley / Page)    │ Meter: [ 4/4         ▾] │
│                                                              │ Grid:  [ Auto 1/16   ▾] │
│   ┌──────────────────────────────────────────────────────┐   │ Swing: [ Off         ▾] │
│   │  𝄞 ♭ 4  ♩  ♪  ♫  | ♩.  ♪  𝅗𝅥   | ♫  ♫  ♩  ♩  |        │   │                         │
│   │ {    4           |      [★]   |             |        │   │ Sensitivity (Ghost Notes)│
│   │  𝄢 ♭ 4  𝅗𝅥     𝅗𝅥  | 𝅝          | 𝅗𝅥     𝅗𝅥     |        │   │   ◄──────●──────►  68%  │
│   │         └────────┴────────────┴─────────────┘        │   │                         │
│   └──────────────────────────────────────────────────────┘   │ Hand Split:             │
│   [Galley ▾] [Zoom 110%] [Confidence: ON] [Voice Colors]     │  (●) Smart Playable     │
├──────────────────────────────────────────────────────────────┤  ( ) Fixed Split (C4)   │
│ PIANO ROLL & SPECTROGRAM DRAWER (Collapsible · [Spectro: ON])│  LH ◄─────●─────► RH    │
│ C5│        ▓▓▓▓       ▒▒▒ (raw)  ▓▓▓▓▓▓                      │                         │
│ C4│    ▓▓▓▓▓▓▓▓   ▓▓▓▓▓▓         ▓▓▓▓                        │ Sustain Pedal:          │
│ C3│ ████████████████████   ████████████████                  │  [x] Detect & De-smear  │
│───┼──────────────────────────────────────────────────────────│  Style: [Brackets   ▾]  │
│Vel│  ┃  ┃   ┃    ┃   ┃   ┃    ┃    ┃   ┃                     │                         │
│Ped│ ▄▄▄▄▄▄▄▄▄▄▄▄▄ ▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄                   │ Dynamics: [Standard  ▾] │
│   │                                                          │ Chords:   [x] Show      │
│   │                                                          │ [Lock Edited Bars (2)]  │
└───┴──────────────────────────────────────────────────────────┴─────────────────────────┘
```

---

### 4.3 Five Signature Core User Workflows

1. **The 60-Second "Sit Down & Capture" Flow**
   - Launch app → Click **New Recording** (or press `Cmd/Ctrl+N`).
   - Instant ambient check confirms green mic signal & A4 tuning (`440.8 Hz`).
   - Press `R` → Play freely on an acoustic piano with rubato and sustain pedal → Press `Space` to stop.
   - Lossless WAV/FLAC commits instantly; local polyphonic transcription completes in seconds and transitions smoothly into `Score & Edit`, already playing back with a synchronized playhead.
2. **The A/B Confidence Audit Loop (Proofreading in Minutes)**
   - Set **A/B Audio Blend** to ~60% Original Mic / 40% Sampled Piano.
   - Click **`Audit: 5▸`** (or press `Tab`) to jump to the first low-confidence amber note.
   - The app centers the note, opens the Piano Roll with Spectrogram backdrop, and loops the 2-bar context at 75% speed.
   - Hear the faint harmonic overtone? Press `Backspace` to delete the ghost note. Hear a missed bass note? Click the spectrogram peak to add it. Press `Tab` for the next item—all 5 ambiguities resolved in under 60 seconds.
3. **Rubato Beat-Map Rescue**
   - A Chopin-like *ritardando* caused bar 12's downbeat to land a beat early.
   - Toggle **Beat Warp** on the Waveform strip and drag Bar `|12`'s vertical anchor line 320ms to the right onto the clear bass chord transient.
   - Measures 11–13 immediately re-quantize into clean quarter/eighth notes while the original audio plays back completely untouched.
4. **Non-Destructive Musicality Tuning**
   - User realizes the jazz piece swings and sits better in `Eb major` with chord symbols.
   - In the Musicality Inspector: enable **Swing 8ths**, confirm **Eb major**, toggle **Chord Symbols: On**, and nudge the **Sensitivity** slider slightly down to clean up soft sympathetic string noise.
   - Previously edited bars stay protected via Measure Pinning; optionally invoke **Musicality Assistant → Polish** to suggest *"Moderato, laid-back swing"* and phrase slurs, reviewing and accepting the diff in one click.
5. **Metadata to Concert Print**
   - Switch to **`Engrave & Print`**.
   - Double-click the placeholder title on the page and type *"Autumn Study in D Minor"* and your name as Composer.
   - Keep **Leland** (or switch to **Bravura**/**Petaluma**), select **US Letter**, **Standard Piano (7.2mm)**, and inspect the **2-Page Facing Spread** (checking the green page-turn badge).
   - Click **Export → Vector PDF** (or **Print**) + **MusicXML 4.0** for archival backup.

---

### 4.4 Essential Keyboard Shortcuts

Shortcuts follow muscle-memory standards from **MuseScore 4**, **Dorico 5**, and modern **DAWs** (with user-selectable keymap presets: *Default*, *MuseScore*, *Dorico*):

| Category | Action | Default Shortcut |
| :--- | :--- | :--- |
| **Transport & Playback** | Play / Pause | `Space` |
| | Start / Stop Recording | `R` |
| | Flip A/B Audio Blend (Mic ↔ Synth) | `B` |
| | Toggle Loop Region | `Cmd/Ctrl + L` |
| | Slow Down / Speed Up Playback (±10%) | `[` / `]` |
| | Solo Right Hand / Left Hand Synth | `Shift + 1` / `Shift + 2` |
| **Review & Audit** | Jump to Next / Previous Uncertain Note | `Tab` / `Shift + Tab` |
| | Toggle Piano Roll Drawer | `P` |
| | Toggle Spectrogram Backdrop | `Shift + S` |
| | Toggle Beat-Warp Mode on Waveform | `W` |
| | Tap Beat (during playback) | `T` (in Beat-Warp mode) |
| **Note Entry & Editing** | Toggle Note Input Mode | `N` |
| | Select Duration (64th → Whole) | `1`–`7` (`4`=8th, `5`=quarter, `6`=half, `7`=whole) |
| | Dotted Note Toggle | `.` |
| | Enter Pitch / Enter Rest | `A`–`G` / `0` |
| | Nudge Pitch Up / Down (Chromatic) | `↑` / `↓` |
| | Shift Pitch by Octave | `Cmd/Ctrl + ↑` / `↓` |
| | Flip Enharmonic Spelling (`C#` ↔ `Db`) | `J` |
| | Move Note(s) to Right Hand / Left Hand Staff | `Alt + ↑` / `Alt + ↓` |
| | Tie Note / Add Slur | `T` / `S` |
| | Switch Voice (`V1` / `V2`) | `Shift + V` |
| | Lock / Unlock Selected Measure(s) | `L` |
| **Popovers & Layout** | Add Dynamic / Tempo / Key / Meter / Pedal | `Shift + D` / `T` / `K` / `M` / `P` |
| | Insert System Break / Page Break | `Shift + Enter` / `Cmd/Ctrl + Enter` |
| | Undo / Redo | `Cmd/Ctrl + Z` / `Cmd/Ctrl + Shift + Z` |

### 4.5 World-Class Micro-Interactions & Tactile Polish
* **Sub-Pixel Playhead & Magnetic Auto-Scroll:** Playhead glides at display refresh rate locked to the audio clock; page/galley scrolling anticipates upcoming systems smoothly without jarring mid-measure jumps.
* **Acoustic Transient Snap:** Dragging a beat-warp barline over the waveform gently snaps to detected note onsets with subtle visual magnetic ticks (hold `Alt` to disable snap for free placement).
* **Ghost Note Hover & Live Audition:** Hovering over the staff in Note Input mode previews a translucent notehead (with automatic ledger lines and courtesy accidental) before clicking; dragging vertically softly auditions each pitch step.
* **Piano Key Echo:** Selecting any chord in the sheet music illuminates the exact pressed keys on a compact 88-key reference strip—making inversions, hand spans, and voice crossings instantly obvious to pianists.
* **Non-Blocking Progress & Instant Replay:** Never freeze the UI during ML inference or PDF engraving; show live phase progress (*"Detecting notes → Tracking rubato → Splitting hands → Engraving"*) while allowing immediate audio playback of the captured take.
* **Toast Undo with Context:** Every bulk operation (*"Re-quantized 24 unlocked bars · 4 pinned bars preserved"*) shows a crisp, unobtrusive undo action toast.

---

## 5. Product Naming Candidates

We evaluated names for musical authenticity, memorability, visual logo potential, pronunciation clarity, and freedom from generic "AI-piano-converter" clichés (and avoiding collisions with existing tools like *Klangio*, *ScoreCloud*, *Flat*, or Omarchy's *Folio*).

| # | Candidate | Meaning & Rationale | Brand Vibe & Tagline |
| :--- | :--- | :--- | :--- |
| **1** | **Rubato** *(Top Recommendation)* | The quintessential piano term for expressive, human timing ("stolen time"). Directly names our **#1 technical & UX differentiator** against rigid click-track transcribers. Memorable, 3 crisp syllables, authentic to every pianist from beginner to concert soloist. | Warm, expressive, studio-grade. *"Play freely. Engrave faithfully."* |
| **2** | **Pianograph** *(Runner-Up: Max Clarity)* | Literally "piano writing" (in the timeless lineage of *Phonograph* and *Lithograph*). Immediately self-explanatory on first sight, carries heirloom acoustic-instrument prestige, and ages far better than trendy "AI" suffixes. | Precision craft, classic, unmistakable. *"From acoustic performance to concert score."* |
| **3** | **Tasto** | Italian for "piano key" (used across classical keyboard notation, e.g., *tasto solo*). Ultra-short 5-letter mark with strong icon/wordmark potential alongside peers like *Dorico* and *Sibelius*. | Minimalist, tactile, European conservatory elegance. *"Every key, captured in ink."* |
| **4** | **Vellum** | Fine archival manuscript paper used for prized scores. Highlights our dual-surface aesthetic and publication-grade SMuFL engraving quality, standing apart from techy audio utilities. | Editorial, calm, print-craftsman luxury. *"Your music, ready for the stand."* |
| **5** | **Cadenza** | An unaccompanied, free-tempo solo passage showcasing personal musicality. Signals solo piano mastery, improvisation, and freedom from rigid grids. | Virtuosic, inspiring, composer-oriented. *"Capture the performance. Print the score."* |

**Recommendation:** Adopt **Rubato** as the primary product brand (distinctive, deeply musical, and anchors our core differentiation around expressive timing and musicality), with **Pianograph** as the strongest alternative if maximum literal self-description is preferred.

---

## 6. Feature Prioritization: Core Launch (v1.0) vs. Advanced/Future (v1.5+)

Our v1.0 scope is intentionally **deep and full-featured**—a complete, daily-driver product that competes directly with and surpasses existing transcription apps—while cleanly deferring specialized expansion features to v1.5+ without compromising the core acoustic-to-print loop.

### 6.1 Core Launch Target (v1.0 — Full-Featured Studio Release)
* **Recording Studio & Input:**
  * Live microphone capture (mono/stereo) + audio file import (WAV/FLAC/MP3/M4A/OGG) + MIDI & MusicXML import.
  * Optional simultaneous USB-MIDI + audio capture.
  * Smart Acoustic Calibration (ambient noise/reverb check, clipping headroom guard, **automatic A4 tuning detection & compensation**, optional dynamic range check).
  * Free-Time / Rubato mode + Metronome mode (with acoustic-safe visual flash count-in & headphone routing).
  * Live Listening HUD (waveform, VU meter, low-latency 88-key keyboard & pitch activity preview).
  * Multi-take recording & take switching inside a project.
* **Transcription & Non-Destructive Musicality Engine:**
  * High-accuracy local offline polyphonic piano transcription (onset, offset, pitch, velocity, sustain pedal CC64, per-note confidence).
  * Expressive beat/downbeat tracking & tempo curve estimation (rubato-native) + **interactive Beat-Warp barline dragging** & `×2`/`÷2` tempo flip.
  * Non-destructive Musicality Inspector: sensitivity slider, adaptive/fixed quantization (`1/8`–`1/32`), triplets & swing feel, grace note & rolled-chord handling, key/time signature detection & override, smart enharmonic spelling, **playable-span hand splitting** + bias slider, 2-voice-per-staff separation, sustain pedal de-smearing & notation, calibrated dynamics/hairpins, basic articulations (staccato/accent/tenuto), and toggleable chord symbols.
  * Measure locking/pinning so re-transcription preserves manual edits.
  * **Pluggable Musicality Assistant hook (opt-in):** optional LLM/multimodal refinement pass for tempo/character text, phrasing slurs, chord verification, and natural-language edits with diff preview.
* **Synchronized Review & Editing Workspace:**
  * Tri-linked Sheet Music (Galley & Page views) + Collapsible Piano Roll (raw vs. quantized overlay, velocity & pedal lanes, toggleable spectrogram backdrop) + Audio Waveform strip.
  * **A/B Audio Blend Crossfader** (Original Mic ↔ Sampled Grand Piano) + instant `B` flip.
  * Pitch-preserving slow-down playback (`25%–150%`), loop regions with pre-roll, RH/LH synth solo/mute.
  * **Confidence Audit Mode** (`Tab` loop through uncertain detections).
  * Complete direct score editing (pitch, duration, dots, ties, tuplets, enharmonic respell, staff move, voices, dynamics, hairpins, slurs, pedal markings, articulations, clefs, barlines, chord symbols, measure ops) + unlimited named Undo/Redo + Version Snapshots.
* **Engraving, Metadata & Print Studio:**
  * Inline & inspector editing for full song metadata (Title, Subtitle, Composer, Arranger, Tempo text, Opus, Copyright, Page numbers).
  * SMuFL engraving (**Leland** [default], **Bravura**, **Petaluma**) following *Behind Bars* piano grand-staff rules.
  * Page Setup (Letter, A4, Concert, Tablet), margins + duplex mirror binding, consistent Rastral sizing, manual system/page breaks, "Fit to N pages", single & facing-page spread print preview, direct print, crisp Vector PDF.
* **Library & Export Ecosystem:**
  * Visual Project Library with thumbnails, tags, search, and portable `.pscribe` self-contained project bundles.
  * Full export suite: **Vector PDF**, **MusicXML 4.0**, **MIDI Type 1** (Expressive or Quantized), and **Audio** (WAV/FLAC/MP3 — Original, Synth, or Blend).

### 6.2 Advanced & Future Expansion (v1.5+)
* **Multi-Take Crossfade Comping:** Stitch measures across multiple recorded takes with sample-accurate audio crossfades and automatic score splicing.
* **Full-Mix Piano Stem Separation:** Built-in AI source separation (e.g., Demucs/BS-RoFormer class) to isolate piano from commercial multi-instrument songs (vocals, drums, bass, guitar) before transcription.
* **Automatic Piano Fingering Engine:** Playable ergonomic fingering (`1–5`) generation with hand-size preferences (small/medium/large span).
* **Interactive Practice & Sight-Reading Coach:** "Wait-for-Note" MIDI/acoustic feedback mode, real-time pitch/rhythm accuracy grading, and progressive loop tempo trainer (auto-increment +5% BPM per clean pass).
* **In-Audio Spectral Note Repair (Melodyne-Style):** Direct pitch/timing editing of individual notes inside the original acoustic audio recording itself.
* **Optical Music Recognition (OMR) PDF Import:** Scan printed sheet music PDFs/photos into editable, audio-syncable projects.
* **Companion Tablet / Mobile Stand Sync:** Wireless live sync to iPad/tablet sheet readers with Bluetooth foot-pedal page turning and mobile remote mic capture.
* **Ensemble & Piano-Vocal Expansion:** Lead-sheet vocal melody + lyrics + piano grand staff transcription.

---

## 7. Cross-Team Architecture & ML Alignment Checklist

To guarantee seamless alignment across `02-audio-ml-and-musicality-pipeline.md` (`ml-audio`) and `03-architecture-notation-and-roadmap.md` (`notation-arch`), the following product contracts must be honored across the stack:

1. **Audio & ML Contracts (`ml-audio`):**
   - Must supply **A4 tuning offset (cents)**, ambient noise/reverb metric, and **per-note confidence scores `[0.0–1.0]`** alongside onset/offset (ms), MIDI pitch, calibrated velocity, and **continuous sustain pedal (CC64)** curve.
   - Must support **two-stage listening**: ultra-low-latency live visual pitch/onset feedback during recording + high-accuracy offline transcription pass upon stop (or chunked streaming).
   - Must expose clean Layer 2 musicality parameters (beat/downbeat warp overrides, sensitivity threshold, quantization grid, swing/tuplet flags, key/meter overrides, playable-span hand-split rules, pedal de-smearing) so re-quantization runs rapidly (<500ms) without re-running raw neural inference.
   - Must support **<10ms A/B playback synchronization** between pitch-preserving time-stretched original audio and sampled grand piano synthesis.
   - Must define clean input/output schemas for the optional pluggable **Musicality Assistant (LLM/multimodal refinement pass)**.
2. **Notation, Data Model & Platform Contracts (`notation-arch`):**
   - Canonical `.pscribe` data model must maintain bi-directional links: **`ScoreNoteId ↔ RawEventId ↔ AudioMsRange`** so tri-linked selection, hover, A/B playback, beat-warp editing, and measure pinning work seamlessly.
   - Must support **both** snappy interactive SVG/Canvas editing (click/drag notes, live cursor, inline metadata, confidence halos) **and** *Behind Bars*-compliant publication-grade SMuFL Vector PDF engraving (Leland/Bravura/Petaluma, continuous grand-staff barlines, facing-page print preview, exact margins/rastral sizing).
   - Must support pluggable transcription & musicality stages (local offline default + optional LLM Musicality Assistant diff workflow) and verified clean export to MusicXML 4.0, MIDI Type 1 (Expressive + Quantized), Vector PDF, and WAV/FLAC/MP3.
