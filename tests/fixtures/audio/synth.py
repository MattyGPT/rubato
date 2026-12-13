"""Additive/modal acoustic piano synthesizer for deterministic audio & ML testing.

Generates realistic piano-like test audio with:
  - Configurable A4 reference tuning (e.g. 432 Hz, 436 Hz, 440 Hz, 444 Hz)
  - Harmonic partials with velocity-dependent brightness & realistic string
    stiffness inharmonicity (f_k = k * f0 * sqrt(1 + B * k^2))
  - Hammer attack transient & per-partial exponential decay + damper release
  - Optional room impulse response (RIR) convolution with configurable RT60
  - Optional ambient noise floor & sub-sonic HVAC rumble (for HPF / calibration)
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import scipy.signal as sig
import soundfile as sf


@dataclass(frozen=True, slots=True)
class SynthNote:
    """Ground-truth note event for synthetic piano benchmarks."""

    pitch_midi: int
    onset_ms: float
    offset_ms: float
    velocity: int = 88


def midi_to_freq_hz(midi: int, a4_hz: float = 440.0) -> float:
    return a4_hz * (2.0 ** ((midi - 69) / 12.0))


def synthesize_piano_note(
    pitch_midi: int,
    duration_sec: float,
    sample_rate_hz: int = 48000,
    velocity: int = 88,
    a4_hz: float = 440.0,
    release_sec: float = 0.045,
    inharmonicity_scale: float = 1.0,
    rng: np.random.Generator | None = None,
) -> np.ndarray:
    """Synthesize a single acoustic piano note via additive/modal partials."""
    f0 = midi_to_freq_hz(pitch_midi, a4_hz=a4_hz)
    total_sec = max(0.05, duration_sec + release_sec)
    n_samples = int(round(total_sec * sample_rate_hz))
    t = np.arange(n_samples, dtype=np.float64) / float(sample_rate_hz)

    vel_norm = max(0.05, min(1.0, velocity / 127.0))
    # Realistic piano string stiffness coefficient B (higher in treble, subtle in C3-C6)
    b_coeff = inharmonicity_scale * 0.00012 * (2.0 ** ((pitch_midi - 60) / 18.0))
    b_coeff = min(0.003, max(0.0, b_coeff))

    # Fundamental decay time scales inversely with pitch
    base_tau = max(0.25, 2.2 * (2.0 ** ((60 - pitch_midi) / 28.0)))
    # Brightness increases with hammer velocity
    n_partials = 8 if f0 < 1500.0 else 4
    brightness = 0.85 + 0.75 * vel_norm

    y = np.zeros(n_samples, dtype=np.float64)
    nyq = 0.46 * sample_rate_hz

    for k in range(1, n_partials + 1):
        fk = k * f0 * math.sqrt(1.0 + b_coeff * k * k)
        if fk >= nyq:
            break
        # Relative amplitude: strong fundamental & 2nd partial, decaying upper partials
        if k == 1:
            amp = 1.0
        elif k == 2:
            amp = 0.48 * brightness
        else:
            amp = (0.65 * brightness) / (k**1.65)
        tau_k = base_tau / (1.0 + 0.42 * (k - 1))
        # Subtle detuned unison chorus (2nd string pair on piano)
        env = np.exp(-t / tau_k)
        phase = 0.15 * k
        y += amp * env * np.sin(2.0 * math.pi * fk * t + phase)

    # Smooth 3 ms hammer attack ramp
    attack_len = max(1, int(round(0.003 * sample_rate_hz)))
    if attack_len < n_samples:
        y[:attack_len] *= np.linspace(0.0, 1.0, attack_len)

    # Brief percussive hammer felt transient (4 ms)
    gen = rng if rng is not None else np.random.default_rng(pitch_midi * 97 + velocity)
    thump_len = min(n_samples, max(8, int(round(0.006 * sample_rate_hz))))
    thump = gen.standard_normal(thump_len) * np.exp(
        -np.arange(thump_len) / (0.0015 * sample_rate_hz)
    )
    y[:thump_len] += 0.04 * vel_norm * thump

    # Damper release envelope after key release (duration_sec)
    rel_start = int(round(duration_sec * sample_rate_hz))
    if rel_start < n_samples:
        rel_n = n_samples - rel_start
        y[rel_start:] *= np.exp(-np.linspace(0.0, 6.0, rel_n))

    peak = float(np.max(np.abs(y)))
    if peak > 1e-9:
        y = y * (0.45 * vel_norm / peak)
    return y.astype(np.float32)


def generate_room_impulse_response(
    rt60_sec: float,
    sample_rate_hz: int = 48000,
    wet_level: float = 0.35,
    seed: int = 42,
) -> np.ndarray:
    """Create a realistic exponentially decaying Room Impulse Response (RIR)."""
    if rt60_sec <= 0.02:
        return np.array([1.0], dtype=np.float32)

    rir_len = max(64, int(round(min(rt60_sec * 1.35, 3.0) * sample_rate_hz)))
    t = np.arange(rir_len, dtype=np.float64) / float(sample_rate_hz)
    # Decay rate: -60 dB at t = rt60_sec -> exp(-ln(1000) * t / rt60_sec)
    decay = np.exp(-math.log(1000.0) * t / float(rt60_sec))

    rng = np.random.default_rng(seed)
    noise = rng.standard_normal(rir_len)
    # Warm room low-pass coloration (~5.5 kHz)
    sos = sig.butter(
        2, min(5500.0, 0.42 * sample_rate_hz), btype="lowpass", fs=sample_rate_hz, output="sos"
    )
    tail = sig.sosfilt(sos, noise) * decay
    tail_rms = float(np.sqrt(np.mean(tail * tail)))
    if tail_rms > 1e-12:
        tail = tail * (wet_level / (tail_rms * math.sqrt(rir_len / float(sample_rate_hz)) * 3.0))

    rir = np.zeros(rir_len, dtype=np.float64)
    rir[0] = 1.0  # Direct dry path
    early_ms = (8.0, 14.5, 22.0, 31.0)
    for idx, delay_ms in enumerate(early_ms):
        pos = int(round((delay_ms / 1000.0) * sample_rate_hz))
        if pos < rir_len:
            rir[pos] += wet_level * (0.28 / (idx + 1))

    predelay = min(rir_len - 1, int(round(0.012 * sample_rate_hz)))
    rir[predelay:] += tail[: rir_len - predelay]
    return rir.astype(np.float32)


def apply_room_reverb(
    audio: np.ndarray,
    rt60_sec: float,
    sample_rate_hz: int = 48000,
    wet_level: float = 0.35,
    seed: int = 42,
) -> np.ndarray:
    """Convolve dry piano audio with a synthetic RIR."""
    rir = generate_room_impulse_response(
        rt60_sec=rt60_sec, sample_rate_hz=sample_rate_hz, wet_level=wet_level, seed=seed
    )
    wet = sig.fftconvolve(audio.astype(np.float64), rir.astype(np.float64), mode="full")
    peak = float(np.max(np.abs(wet)))
    if peak > 0.95:
        wet = wet * (0.92 / peak)
    return wet.astype(np.float32)


def render_piano_audio(
    notes: list[SynthNote],
    sample_rate_hz: int = 48000,
    a4_hz: float = 440.0,
    tail_sec: float = 0.4,
    rt60_sec: float | None = None,
    noise_dbfs: float | None = None,
    rumble_hz: float | None = None,
    rumble_amp: float = 0.0,
    seed: int = 1234,
) -> np.ndarray:
    """Render a list of ``SynthNote`` events into mono float32 piano audio."""
    if not notes:
        return np.zeros(int(round(tail_sec * sample_rate_hz)), dtype=np.float32)

    max_end_ms = max(n.offset_ms for n in notes)
    total_sec = (max_end_ms / 1000.0) + tail_sec
    n_samples = int(round(total_sec * sample_rate_hz))
    mix = np.zeros(n_samples, dtype=np.float64)
    rng = np.random.default_rng(seed)

    for note in notes:
        start_idx = max(0, int(round((note.onset_ms / 1000.0) * sample_rate_hz)))
        dur_sec = max(0.03, (note.offset_ms - note.onset_ms) / 1000.0)
        tone = synthesize_piano_note(
            pitch_midi=note.pitch_midi,
            duration_sec=dur_sec,
            sample_rate_hz=sample_rate_hz,
            velocity=note.velocity,
            a4_hz=a4_hz,
            rng=rng,
        )
        end_idx = min(n_samples, start_idx + tone.shape[0])
        mix[start_idx:end_idx] += tone[: end_idx - start_idx]

    # Soft headroom scaling (preserve relative dynamics across notes)
    peak = float(np.max(np.abs(mix)))
    if peak > 0.85:
        mix = mix * (0.82 / peak)

    audio = mix.astype(np.float32)

    if rt60_sec is not None and rt60_sec > 0.05:
        audio = apply_room_reverb(
            audio, rt60_sec=rt60_sec, sample_rate_hz=sample_rate_hz, seed=seed
        )

    if rumble_hz is not None and rumble_amp > 0.0:
        t = np.arange(audio.shape[0], dtype=np.float64) / float(sample_rate_hz)
        audio = (audio + rumble_amp * np.sin(2.0 * math.pi * rumble_hz * t)).astype(np.float32)

    if noise_dbfs is not None:
        noise_rms = 10.0 ** (noise_dbfs / 20.0)
        noise = rng.standard_normal(audio.shape[0]) * noise_rms
        audio = (audio + noise).astype(np.float32)

    return np.clip(audio, -0.99, 0.99).astype(np.float32)


def c_major_progression_notes() -> list[SynthNote]:
    """Musical fixture: C4-E4-G4-C5 arpeggio followed by C major & F major chords."""
    return [
        # Single-note arpeggio (clean onset separation)
        SynthNote(pitch_midi=60, onset_ms=100.0, offset_ms=420.0, velocity=86),
        SynthNote(pitch_midi=64, onset_ms=450.0, offset_ms=770.0, velocity=88),
        SynthNote(pitch_midi=67, onset_ms=800.0, offset_ms=1120.0, velocity=90),
        SynthNote(pitch_midi=72, onset_ms=1150.0, offset_ms=1480.0, velocity=94),
        # Polyphonic C major triad
        SynthNote(pitch_midi=48, onset_ms=1600.0, offset_ms=2250.0, velocity=84),
        SynthNote(pitch_midi=60, onset_ms=1600.0, offset_ms=2250.0, velocity=86),
        SynthNote(pitch_midi=64, onset_ms=1600.0, offset_ms=2250.0, velocity=82),
        SynthNote(pitch_midi=67, onset_ms=1600.0, offset_ms=2250.0, velocity=85),
    ]


def make_bass_to_treble_notes() -> list[SynthNote]:
    """Wide-register fixture spanning A1, C3, A4, E5, C6."""
    return [
        SynthNote(pitch_midi=33, onset_ms=100.0, offset_ms=550.0, velocity=92),  # A1
        SynthNote(pitch_midi=48, onset_ms=600.0, offset_ms=1050.0, velocity=88),  # C3
        SynthNote(pitch_midi=69, onset_ms=1100.0, offset_ms=1550.0, velocity=90),  # A4
        SynthNote(pitch_midi=76, onset_ms=1600.0, offset_ms=2050.0, velocity=85),  # E5
        SynthNote(pitch_midi=84, onset_ms=2100.0, offset_ms=2550.0, velocity=82),  # C6
    ]


def generate_default_fixtures(out_dir: Path) -> list[Path]:
    """Write small deterministic 48 kHz / 24-bit FLAC fixtures for test/demo reuse."""
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    notes = c_major_progression_notes()

    specs = [
        ("c_major_a440.flac", 440.0, None, -68.0),
        ("c_major_a432_reverb.flac", 432.0, 0.55, -58.0),
    ]
    created: list[Path] = []
    for filename, a4, rt60, noise in specs:
        audio = render_piano_audio(
            notes, sample_rate_hz=48000, a4_hz=a4, rt60_sec=rt60, noise_dbfs=noise
        )
        path = out_dir / filename
        sf.write(str(path), audio, 48000, format="FLAC", subtype="PCM_24")
        created.append(path)
    return created


if __name__ == "__main__":
    fixtures_dir = Path(__file__).resolve().parent
    paths = generate_default_fixtures(fixtures_dir)
    for p in paths:
        print(f"Generated {p} ({p.stat().st_size} bytes)")
