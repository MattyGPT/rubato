"""Offline Audio Mixdown (`WAV` 24-bit, `FLAC`, `MP3` 320 kbps) with A/B blend & slowed practice."""

from __future__ import annotations

import io
import math
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Literal

import numpy as np
import soundfile as sf
import soxr

from rubato.schema import PPQ, ProjectBundle, RubatoModel

from .midi import spelled_pitch_to_midi

SAMPLE_RATE_DEFAULT = 48000


class AudioMixError(RuntimeError):
    """Raised when offline audio mixdown fails."""


class AudioMixOptions(RubatoModel):
    format: Literal["wav", "flac", "mp3"] = "wav"
    stem_mode: Literal["original", "synth", "blend"] = "synth"
    ab_blend: float = 0.5
    playback_rate: float = 1.0
    a4_hz: float | None = None
    sample_rate_hz: int = SAMPLE_RATE_DEFAULT


def _resolve_a4_hz(bundle: ProjectBundle, override: float | None) -> float:
    if override is not None and 380.0 < override < 500.0:
        return override
    if bundle.audio_meta.takes:
        ta = bundle.audio_meta.takes[0].tuning_analysis
        return ta.user_override_a4_hz or ta.detected_a4_hz
    if bundle.performance:
        return bundle.performance.a4_hz_used
    return 440.0


def _extract_synth_events(
    bundle: ProjectBundle,
    playback_rate: float,
) -> list[tuple[float, float, int, int]]:
    """Return `(onset_sec, offset_sec, pitch_midi, velocity)` stretched by `1 / playback_rate`."""
    rate = max(0.25, min(2.0, playback_rate))
    events: list[tuple[float, float, int, int]] = []

    if bundle.performance and bundle.performance.notes:
        for n in bundle.performance.notes:
            on_s = (n.onset_ms / 1000.0) / rate
            off_s = (max(n.effective_offset_ms, n.offset_ms) / 1000.0) / rate
            events.append((on_s, max(on_s + 0.06, off_s), n.pitch_midi, n.velocity))
        return events

    # Fallback: derive timing from Layer 3 ScoreDocument + nominal BPM
    bpm = 92.0
    if bundle.musicality and bundle.musicality.tempo_map.nominal_bpm > 0:
        bpm = bundle.musicality.tempo_map.nominal_bpm
    sec_per_tick = (60.0 / bpm) / PPQ / rate

    abs_tick = 0
    for m in bundle.score.measures:
        for n in m.notes:
            on_s = (abs_tick + n.onset_tick) * sec_per_tick
            dur_s = max(0.08, n.duration_ticks * sec_per_tick)
            vel = n.playback_velocity or 76
            events.append((on_s, on_s + dur_s, spelled_pitch_to_midi(n.pitch), vel))
        abs_tick += m.duration_ticks
    return events


def render_piano_synth_stereo(
    bundle: ProjectBundle,
    *,
    sample_rate_hz: int = SAMPLE_RATE_DEFAULT,
    playback_rate: float = 1.0,
    a4_hz: float | None = None,
    max_duration_sec: float | None = None,
) -> np.ndarray:
    """Synthesize a clean, warm stereo modal piano track from Layer 1 or Layer 3."""
    ref_a4 = _resolve_a4_hz(bundle, a4_hz)
    events = _extract_synth_events(bundle, playback_rate)
    if not events:
        return np.zeros((sample_rate_hz, 2), dtype=np.float32)

    total_sec = max(ev[1] for ev in events) + 0.65
    if max_duration_sec is not None:
        total_sec = min(total_sec, max_duration_sec)
    total_samples = max(sample_rate_hz, int(math.ceil(total_sec * sample_rate_hz)))
    buf = np.zeros((total_samples, 2), dtype=np.float64)

    for on_s, off_s, midi_pitch, velocity in events:
        if on_s >= total_sec:
            continue
        start_idx = max(0, int(round(on_s * sample_rate_hz)))
        release_sec = 0.28
        note_dur = min(off_s - on_s + release_sec, total_sec - on_s)
        n_samp = int(round(note_dur * sample_rate_hz))
        if n_samp <= 8 or start_idx >= total_samples:
            continue
        end_idx = min(total_samples, start_idx + n_samp)
        length = end_idx - start_idx

        t = np.arange(length, dtype=np.float64) / sample_rate_hz
        freq = ref_a4 * (2.0 ** ((midi_pitch - 69) / 12.0))
        vel_norm = (velocity / 127.0) ** 1.35

        # Modal harmonic synthesis (fundamental + velocity-scaled overtones)
        attack = np.minimum(1.0, t / 0.006)
        decay_rate = 1.4 + (midi_pitch - 21) / 36.0
        sustain_len = max(0.03, off_s - on_s)
        release_env = np.where(
            t <= sustain_len,
            1.0,
            np.exp(-10.0 * (t - sustain_len)),
        )
        env = attack * np.exp(-decay_rate * t) * release_env

        two_pi_f = 2.0 * math.pi * freq
        sig = (
            1.00 * np.sin(two_pi_f * t)
            + (0.42 * vel_norm) * np.sin(2.0 * two_pi_f * t) * np.exp(-1.5 * t)
            + (0.18 * vel_norm) * np.sin(3.0 * two_pi_f * t) * np.exp(-3.0 * t)
            + (0.07 * vel_norm) * np.sin(4.0 * two_pi_f * t) * np.exp(-5.0 * t)
        )
        sample = 0.14 * vel_norm * env * sig

        # Subtle concert-piano stereo image (bass left, treble right)
        pan = max(-0.55, min(0.55, (midi_pitch - 60) / 54.0))
        angle = (pan + 1.0) * (math.pi / 4.0)
        buf[start_idx:end_idx, 0] += sample * math.cos(angle)
        buf[start_idx:end_idx, 1] += sample * math.sin(angle)

    # Gentle soft limiter targeting -1.5 dBFS peak headroom
    peak = float(np.max(np.abs(buf)))
    if peak > 0.85:
        buf = np.tanh(buf * (0.85 / peak)) * 0.92
    return buf.astype(np.float32)


def _atempo_filter_chain(rate: float) -> str:
    """Build a valid ffmpeg `atempo` chain for any rate in [0.25, 2.0]."""
    factors: list[float] = []
    remaining = max(0.25, min(2.0, rate))
    while remaining < 0.5:
        factors.append(0.5)
        remaining /= 0.5
    while remaining > 2.0:
        factors.append(2.0)
        remaining /= 2.0
    factors.append(remaining)
    return ",".join(f"atempo={f:.6f}" for f in factors)


def _time_stretch_audio_pitch_preserving(
    stereo: np.ndarray,
    sample_rate_hz: int,
    playback_rate: float,
) -> np.ndarray:
    """Pitch-preserving offline time-stretch via `ffmpeg atempo` (or OLA fallback)."""
    if abs(playback_rate - 1.0) < 1e-4:
        return stereo

    ffmpeg_bin = shutil.which("ffmpeg")
    if ffmpeg_bin:
        with tempfile.TemporaryDirectory(prefix="rubato_stretch_") as tmp:
            in_wav = Path(tmp) / "in.wav"
            out_wav = Path(tmp) / "out.wav"
            sf.write(in_wav, stereo, sample_rate_hz, subtype="FLOAT")
            proc = subprocess.run(
                [
                    ffmpeg_bin,
                    "-y",
                    "-i",
                    str(in_wav),
                    "-filter:a",
                    _atempo_filter_chain(playback_rate),
                    "-ar",
                    str(sample_rate_hz),
                    "-ac",
                    "2",
                    str(out_wav),
                ],
                capture_output=True,
                check=False,
            )
            if proc.returncode == 0 and out_wav.is_file():
                stretched, _sr = sf.read(out_wav, dtype="float32", always_2d=True)
                return stretched

    # Pure-NumPy Hann WSOLA-lite overlap-add fallback when ffmpeg is absent
    win_len = 2048
    hop_out = win_len // 4
    hop_in = max(1, int(round(hop_out * playback_rate)))
    n_in = stereo.shape[0]
    n_frames = max(1, (n_in - win_len) // hop_in + 1)
    n_out = n_frames * hop_out + win_len
    out = np.zeros((n_out, 2), dtype=np.float64)
    norm = np.zeros(n_out, dtype=np.float64)
    win = np.hanning(win_len)
    for i in range(n_frames):
        s_in = i * hop_in
        s_out = i * hop_out
        frame = stereo[s_in : s_in + win_len]
        if frame.shape[0] < win_len:
            pad = np.zeros((win_len, 2), dtype=np.float64)
            pad[: frame.shape[0]] = frame
            frame = pad
        out[s_out : s_out + win_len] += frame * win[:, None]
        norm[s_out : s_out + win_len] += win
    norm = np.maximum(norm, 1e-6)
    return (out / norm[:, None]).astype(np.float32)


def _load_original_audio_stereo(
    project_dir: Path | None,
    bundle: ProjectBundle,
    sample_rate_hz: int,
) -> np.ndarray | None:
    if project_dir is None or not bundle.audio_meta.takes:
        return None
    active_id = bundle.audio_meta.active_take_id or bundle.manifest.active_take_id
    take = next(
        (t for t in bundle.audio_meta.takes if t.take_id == active_id),
        bundle.audio_meta.takes[0],
    )
    audio_path = project_dir / take.file_path
    if not audio_path.is_file():
        return None
    data, sr = sf.read(audio_path, dtype="float32", always_2d=True)
    if data.shape[1] == 1:
        data = np.repeat(data, 2, axis=1)
    elif data.shape[1] > 2:
        data = data[:, :2]
    if sr != sample_rate_hz:
        data = soxr.resample(data, in_rate=float(sr), out_rate=float(sample_rate_hz), quality="VHQ")
    return data.astype(np.float32)


def _encode_audio_bytes(
    stereo: np.ndarray,
    sample_rate_hz: int,
    fmt: Literal["wav", "flac", "mp3"],
) -> tuple[bytes, str, str]:
    """Encode stereo float32 PCM into `(bytes, media_type, extension)`."""
    if fmt == "wav":
        buf = io.BytesIO()
        sf.write(buf, stereo, sample_rate_hz, format="WAV", subtype="PCM_24")
        return buf.getvalue(), "audio/wav", "wav"

    if fmt == "flac":
        buf = io.BytesIO()
        sf.write(buf, stereo, sample_rate_hz, format="FLAC", subtype="PCM_24")
        return buf.getvalue(), "audio/flac", "flac"

    if fmt == "mp3":
        ffmpeg_bin = shutil.which("ffmpeg")
        if not ffmpeg_bin:
            raise AudioMixError("ffmpeg is required for MP3 320 kbps encoding")
        with tempfile.TemporaryDirectory(prefix="rubato_mp3_") as tmp:
            in_wav = Path(tmp) / "mix.wav"
            out_mp3 = Path(tmp) / "mix.mp3"
            sf.write(in_wav, stereo, sample_rate_hz, format="WAV", subtype="PCM_24")
            proc = subprocess.run(
                [
                    ffmpeg_bin,
                    "-y",
                    "-i",
                    str(in_wav),
                    "-c:a",
                    "libmp3lame",
                    "-b:a",
                    "320k",
                    str(out_mp3),
                ],
                capture_output=True,
                check=False,
            )
            if proc.returncode != 0 or not out_mp3.is_file():
                err = proc.stderr.decode("utf-8", errors="replace").strip()
                raise AudioMixError(f"ffmpeg MP3 encoding failed: {err}")
            return out_mp3.read_bytes(), "audio/mpeg", "mp3"

    raise AudioMixError(f"Unsupported audio export format: {fmt}")


def export_audio_mixdown(
    bundle: ProjectBundle,
    *,
    project_dir: Path | None = None,
    options: AudioMixOptions | None = None,
    max_duration_sec: float | None = None,
) -> tuple[bytes, str, str]:
    """Render an offline audio mixdown returning `(bytes, media_type, extension)`."""
    opts = options or AudioMixOptions()
    sr = opts.sample_rate_hz
    rate = max(0.25, min(2.0, opts.playback_rate))

    orig_audio = _load_original_audio_stereo(project_dir, bundle, sr)
    if orig_audio is not None and abs(rate - 1.0) >= 1e-4:
        orig_audio = _time_stretch_audio_pitch_preserving(orig_audio, sr, rate)

    if opts.stem_mode == "original":
        if orig_audio is None:
            raise AudioMixError("Project has no Layer 0 audio take on disk for 'original' mixdown.")
        mix = orig_audio
    elif opts.stem_mode == "synth" or orig_audio is None:
        mix = render_piano_synth_stereo(
            bundle,
            sample_rate_hz=sr,
            playback_rate=rate,
            a4_hz=opts.a4_hz,
            max_duration_sec=max_duration_sec,
        )
    else:
        # Constant-power A/B blend: 0.0 = 100% original, 1.0 = 100% synth
        synth = render_piano_synth_stereo(
            bundle,
            sample_rate_hz=sr,
            playback_rate=rate,
            a4_hz=opts.a4_hz,
            max_duration_sec=max_duration_sec,
        )
        n_len = max(orig_audio.shape[0], synth.shape[0])
        a = np.zeros((n_len, 2), dtype=np.float32)
        b = np.zeros((n_len, 2), dtype=np.float32)
        a[: orig_audio.shape[0]] = orig_audio
        b[: synth.shape[0]] = synth
        blend = max(0.0, min(1.0, opts.ab_blend))
        theta = blend * (math.pi / 2.0)
        mix = (a * math.cos(theta) + b * math.sin(theta)).astype(np.float32)
        peak = float(np.max(np.abs(mix)))
        if peak > 0.95:
            mix = (mix * (0.95 / peak)).astype(np.float32)

    return _encode_audio_bytes(mix, sr, opts.format)
