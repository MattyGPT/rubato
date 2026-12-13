"""Beat & downbeat tracking, continuous rubato TempoMap & time-signature analysis.

Fuses symbolic onset salience (Layer 1 ``PerformanceNote[]``) with optional audio
beat detections (``RawBeatDetection[]``) to produce:
  - Continuous piecewise-monotonic rubato ``TempoMap`` (``BeatAnchor[]``)
  - Strictly preserved user-locked beat anchors (``locked_by_user=True``)
  - Time signature estimation (``4/4``, ``3/4``, ``6/8``, ``2/4``)
  - Support for ``tempo_scale_multiplier`` (``0.5 | 1 | 2``) & ``rubato_tracking_strength``
"""

from __future__ import annotations

import bisect
import math
from dataclasses import dataclass

import numpy as np

from rubato.schema import (
    BeatAnchor,
    MusicalityParams,
    PerformanceNote,
    PerformanceTranscription,
    TempoMap,
    TimeSignature,
    TimeSignatureChange,
)


@dataclass(slots=True)
class BeatAnalysisResult:
    """Outputs of Stage 2.1 beat, meter, and rubato tempo estimation."""

    tempo_map: TempoMap
    time_signature: TimeSignature
    time_signatures: list[TimeSignatureChange]
    pickup_beats: float
    nominal_bpm: float


def _cluster_onsets_ms(
    notes: list[PerformanceNote],
    cluster_window_ms: float = 38.0,
) -> list[tuple[float, float, int]]:
    """Group simultaneous chord notes into weighted onset events ``(ms, weight, min_midi)``."""
    if not notes:
        return []
    ordered = sorted(notes, key=lambda n: (n.onset_ms, n.pitch_midi))
    clusters: list[list[PerformanceNote]] = [[ordered[0]]]
    for n in ordered[1:]:
        if n.onset_ms - clusters[-1][0].onset_ms <= cluster_window_ms:
            clusters[-1].append(n)
        else:
            clusters.append([n])

    out: list[tuple[float, float, int]] = []
    for grp in clusters:
        weights = [max(0.2, n.velocity / 100.0) for n in grp]
        w_sum = sum(weights)
        mean_ms = sum(n.onset_ms * w for n, w in zip(grp, weights, strict=True)) / max(w_sum, 1e-6)
        min_midi = min(n.pitch_midi for n in grp)
        # Bass attacks and multi-note chords carry higher metrical salience
        bass_boost = 1.45 if min_midi < 55 else 1.0
        salience = (w_sum**0.75) * bass_boost * (1.0 + 0.15 * min(len(grp), 6))
        out.append((mean_ms, salience, min_midi))
    return out


def _estimate_nominal_beat_period_ms(
    perf: PerformanceTranscription,
    clusters: list[tuple[float, float, int]],
    params: MusicalityParams,
) -> float:
    """Estimate the nominal quarter-note beat period in ms via weighted IOI voting."""
    # Prefer raw_beats local BPM when high-confidence beat detections exist
    if len(perf.raw_beats) >= 4:
        bpms = [
            b.estimated_local_bpm
            for b in perf.raw_beats
            if b.beat_probability >= 0.35 and 35.0 <= b.estimated_local_bpm <= 220.0
        ]
        if len(bpms) >= 3:
            med_bpm = float(np.median(bpms))
            period = 60000.0 / med_bpm
            return period / float(params.tempo_scale_multiplier)

    if len(clusters) < 2:
        return (60000.0 / 92.0) / float(params.tempo_scale_multiplier)

    # Evaluate candidate beat periods from 300 ms (200 BPM) to 1200 ms (50 BPM)
    # in 5 ms resolution via weighted IOI harmonic voting (1x, 2x, 0.5x)
    grid_ms = np.arange(300.0, 1205.0, 5.0, dtype=np.float64)
    scores = np.zeros_like(grid_ms)

    times = np.array([c[0] for c in clusters], dtype=np.float64)
    weights = np.array([c[1] for c in clusters], dtype=np.float64)

    n = len(clusters)
    max_lookahead = 6
    for i in range(n):
        t_i = times[i]
        w_i = weights[i]
        for j in range(i + 1, min(n, i + 1 + max_lookahead)):
            dt = times[j] - t_i
            if dt < 120.0 or dt > 2500.0:
                continue
            pair_w = math.sqrt(w_i * weights[j])
            # Vote for dt as 1 beat, 2 beats (dt/2), or 0.5 beat (dt*2)
            for mult, h_w in ((1.0, 1.0), (0.5, 0.65), (2.0, 0.55)):
                cand = dt * mult
                if 280.0 <= cand <= 1220.0:
                    sigma = max(14.0, cand * 0.045)
                    scores += pair_w * h_w * np.exp(-0.5 * ((grid_ms - cand) / sigma) ** 2)

    # Mild perceptual tempo prior centered around ~100 BPM (600 ms) to avoid octave flips
    bpm_grid = 60000.0 / grid_ms
    prior = np.exp(-0.5 * (np.log2(bpm_grid / 98.0) / 0.65) ** 2)
    weighted_scores = scores * (0.35 + 0.65 * prior)

    best_idx = int(np.argmax(weighted_scores))
    period_ms = float(grid_ms[best_idx]) if float(weighted_scores[best_idx]) > 1e-6 else 652.17

    # Apply user ×2 / ÷2 tempo multiplier (2x BPM => half beat period)
    return period_ms / float(params.tempo_scale_multiplier)


def _estimate_time_signature(
    clusters: list[tuple[float, float, int]],
    beat_times_ms: list[float],
    perf: PerformanceTranscription,
    params: MusicalityParams,
) -> TimeSignature:
    """Detect 4/4, 3/4, 6/8, or 2/4 meter from bass accents & sub-beat subdivision."""
    if params.time_sig_override is not None:
        return params.time_sig_override

    if len(beat_times_ms) < 6 or not clusters:
        return TimeSignature(numerator=4, denominator=4)

    # Aggregate salience on each beat index
    n_beats = len(beat_times_ms)
    beat_salience = np.zeros(n_beats, dtype=np.float64)
    beat_bass = np.zeros(n_beats, dtype=np.float64)
    beat_arr = np.array(beat_times_ms, dtype=np.float64)

    # Also incorporate raw_beats downbeat probability when available
    for rb in perf.raw_beats:
        idx = int(np.argmin(np.abs(beat_arr - rb.time_ms)))
        if abs(beat_arr[idx] - rb.time_ms) <= 90.0:
            beat_salience[idx] += rb.downbeat_probability * 2.5

    sub_binary_votes = 0.0
    sub_ternary_votes = 0.0

    for t_ms, sal, min_midi in clusters:
        idx = int(np.argmin(np.abs(beat_arr - t_ms)))
        local_period = (beat_arr[min(idx + 1, n_beats - 1)] - beat_arr[max(idx - 1, 0)]) / max(
            1, min(idx + 1, n_beats - 1) - max(idx - 1, 0)
        )
        if local_period <= 1.0:
            continue
        dist = abs(beat_arr[idx] - t_ms)
        if dist <= local_period * 0.18:
            beat_salience[idx] += sal
            if min_midi < 55:
                beat_bass[idx] += sal * 1.3
        else:
            # Measure sub-beat phase in [0, 1)
            left_idx = max(0, idx - 1 if t_ms < beat_arr[idx] else idx)
            if left_idx + 1 < n_beats:
                seg = beat_arr[left_idx + 1] - beat_arr[left_idx]
                if seg > 1.0:
                    frac = (t_ms - beat_arr[left_idx]) / seg
                    if 0.05 < frac < 0.95:
                        bin_err = min(abs(frac - 0.5), abs(frac - 0.25), abs(frac - 0.75))
                        ter_err = min(abs(frac - (1.0 / 3.0)), abs(frac - (2.0 / 3.0)))
                        if ter_err + 0.03 < bin_err:
                            sub_ternary_votes += sal
                        elif bin_err + 0.02 < ter_err:
                            sub_binary_votes += sal

    accent = beat_salience + beat_bass
    if float(np.sum(accent)) <= 1e-6:
        return TimeSignature(numerator=4, denominator=4)

    def _meter_score(period_beats: int) -> float:
        # Best phase alignment for periodic barline accent
        best = 0.0
        for phase in range(period_beats):
            downbeats = accent[phase::period_beats]
            offbeats = np.delete(accent, np.arange(phase, n_beats, period_beats))
            if downbeats.size == 0 or offbeats.size == 0:
                continue
            ratio = float(np.mean(downbeats)) / max(float(np.mean(offbeats)), 1e-6)
            best = max(best, ratio)
        return best

    s4 = _meter_score(4) * 1.12  # Mild 4/4 common-time prior
    s3 = _meter_score(3) * 1.02
    s2 = _meter_score(2) * 0.92

    ternary_ratio = sub_ternary_votes / max(sub_binary_votes + sub_ternary_votes, 1e-6)

    if s3 > s4 * 1.08 and s3 > s2 * 1.05:
        return TimeSignature(numerator=3, denominator=4)
    if ternary_ratio >= 0.65 and s2 >= s4 * 0.85:
        return TimeSignature(numerator=6, denominator=8)
    if s2 > s4 * 1.18 and s2 > s3 * 1.10:
        return TimeSignature(numerator=2, denominator=4)
    return TimeSignature(numerator=4, denominator=4)


def _track_rubato_beats(
    clusters: list[tuple[float, float, int]],
    nominal_period_ms: float,
    start_ms: float,
    end_ms: float,
    rubato_strength: float,
) -> list[float]:
    """Track beat timestamps across ``[start_ms, end_ms]`` with adaptive rubato."""
    strength = max(0.0, min(1.0, float(rubato_strength)))
    beats: list[float] = [max(0.0, float(start_ms))]
    cur_t = beats[0]
    cur_period = float(nominal_period_ms)

    c_times = np.array([c[0] for c in clusters], dtype=np.float64) if clusters else np.empty(0)
    c_weights = np.array([c[1] for c in clusters], dtype=np.float64) if clusters else np.empty(0)

    # Max allowed local tempo deviation scales with rubato_strength
    max_dev = 0.04 + 0.24 * strength
    snap_window_ms = min(65.0, cur_period * (0.08 + 0.14 * strength))
    period_alpha = 0.30 * strength

    min_period = nominal_period_ms * (1.0 - max_dev)
    max_period = nominal_period_ms * (1.0 + max_dev)

    while cur_t < end_ms + nominal_period_ms * 0.25:
        pred_t = cur_t + cur_period
        snapped_t = pred_t

        if strength > 0.01 and c_times.size > 0:
            lo = int(np.searchsorted(c_times, pred_t - snap_window_ms))
            hi = int(np.searchsorted(c_times, pred_t + snap_window_ms))
            if hi > lo:
                cand_t = c_times[lo:hi]
                cand_w = c_weights[lo:hi]
                # Score candidates by salience * proximity Gaussian
                prox = np.exp(-0.5 * ((cand_t - pred_t) / max(snap_window_ms * 0.55, 1.0)) ** 2)
                best_rel = int(np.argmax(cand_w * prox))
                target_t = float(cand_t[best_rel])
                # Blend toward target_t proportional to rubato_strength
                snapped_t = pred_t + (target_t - pred_t) * (0.35 + 0.65 * strength)

                # Smoothly adapt local rubato tempo
                obs_period = snapped_t - cur_t
                if min_period <= obs_period <= max_period:
                    cur_period = (1.0 - period_alpha) * cur_period + period_alpha * obs_period
            else:
                # Gently relax back toward nominal tempo across rests
                cur_period = 0.90 * cur_period + 0.10 * nominal_period_ms

        # Enforce strict monotonic progression
        if snapped_t <= cur_t + 80.0:
            snapped_t = cur_t + max(120.0, cur_period)

        beats.append(snapped_t)
        cur_t = snapped_t
        if len(beats) > 4000:  # Safety bound (~1 hour piece)
            break

    return beats


def _merge_locked_anchors(
    tracked_times_ms: list[float],
    locked_anchors: list[BeatAnchor],
    beats_per_measure: float,
    nominal_period_ms: float,
) -> list[BeatAnchor]:
    """Merge user-pinned ``locked_by_user`` anchors into a strictly monotonic TempoMap."""
    locked = sorted(
        (a for a in locked_anchors if a.locked_by_user),
        key=lambda a: a.musical_beat,
    )

    if not locked:
        anchors: list[BeatAnchor] = []
        for idx, t_ms in enumerate(tracked_times_ms):
            m_num = int(idx // beats_per_measure) + 1
            b_in_m = (idx % beats_per_measure) + 1.0
            anchors.append(
                BeatAnchor(
                    anchor_id=f"ba_{idx:04d}",
                    musical_beat=float(idx),
                    audio_ms=round(float(t_ms), 2),
                    measure_number=m_num,
                    beat_in_measure=round(b_in_m, 4),
                    is_downbeat=(abs(b_in_m - 1.0) < 1e-6),
                    locked_by_user=False,
                )
            )
        return anchors

    # Build a beat->audio_ms map honoring locked anchors verbatim and linearly
    # warping unlocked intermediate beats between locked pins so monotonicity holds.
    max_beat = max(
        len(tracked_times_ms) - 1,
        int(math.ceil(locked[-1].musical_beat)) + int(math.ceil(beats_per_measure)),
    )
    locked_by_beat: dict[float, BeatAnchor] = {round(a.musical_beat, 4): a for a in locked}
    locked_beats = [a.musical_beat for a in locked]
    locked_ms = [a.audio_ms for a in locked]

    def _interp_locked(b: float) -> float:
        if b <= locked_beats[0]:
            return max(0.0, locked_ms[0] - (locked_beats[0] - b) * nominal_period_ms)
        if b >= locked_beats[-1]:
            return locked_ms[-1] + (b - locked_beats[-1]) * nominal_period_ms
        pos = bisect.bisect_right(locked_beats, b) - 1
        b0, b1 = locked_beats[pos], locked_beats[pos + 1]
        t0, t1 = locked_ms[pos], locked_ms[pos + 1]
        frac = (b - b0) / max(b1 - b0, 1e-6)
        return t0 + frac * (t1 - t0)

    anchors_out: list[BeatAnchor] = []
    # Include all integer beats plus any fractional locked beats
    all_beats = sorted({float(i) for i in range(max_beat + 1)} | set(locked_by_beat.keys()))
    last_ms = -1.0
    for idx, b in enumerate(all_beats):
        key = round(b, 4)
        if key in locked_by_beat:
            orig = locked_by_beat[key]
            t_ms = max(last_ms + 1.0, orig.audio_ms)
            m_num = int(b // beats_per_measure) + 1
            b_in_m = (b % beats_per_measure) + 1.0
            anchors_out.append(
                BeatAnchor(
                    anchor_id=orig.anchor_id,
                    musical_beat=orig.musical_beat,
                    audio_ms=round(t_ms, 2),
                    measure_number=m_num,
                    beat_in_measure=round(b_in_m, 4),
                    is_downbeat=(abs(b_in_m - 1.0) < 1e-6),
                    locked_by_user=True,
                )
            )
            last_ms = t_ms
        else:
            t_ms = _interp_locked(b)
            # Ensure strictly increasing even around tight locked anchors
            t_ms = max(last_ms + 1.0, t_ms)
            m_num = int(b // beats_per_measure) + 1
            b_in_m = (b % beats_per_measure) + 1.0
            anchors_out.append(
                BeatAnchor(
                    anchor_id=f"ba_{idx:04d}",
                    musical_beat=round(b, 4),
                    audio_ms=round(t_ms, 2),
                    measure_number=m_num,
                    beat_in_measure=round(b_in_m, 4),
                    is_downbeat=(abs(b_in_m - 1.0) < 1e-6),
                    locked_by_user=False,
                )
            )
            last_ms = t_ms

    return anchors_out


def analyze_beats_and_meter(
    perf: PerformanceTranscription,
    params: MusicalityParams,
    locked_anchors: list[BeatAnchor] | None = None,
) -> BeatAnalysisResult:
    """Compute rubato ``TempoMap`` and ``TimeSignature`` from Layer 1 events."""
    active_notes = [
        n
        for n in perf.notes
        if n.source != "ml_amt"
        or min(n.onset_confidence, n.frame_confidence) >= params.confidence_threshold
    ]
    if not active_notes:
        active_notes = list(perf.notes)

    clusters = _cluster_onsets_ms(
        active_notes, cluster_window_ms=max(25.0, params.chord_cluster_max_ms)
    )
    nominal_period_ms = _estimate_nominal_beat_period_ms(perf, clusters, params)
    nominal_bpm = round(60000.0 / max(nominal_period_ms, 1.0), 2)

    if active_notes:
        first_onset = min(n.onset_ms for n in active_notes)
        last_offset = max(n.offset_ms for n in active_notes)
    else:
        first_onset = 0.0
        last_offset = nominal_period_ms * 4.0

    # Anchor beat 0 cleanly at the first note (or 0.0 if within half a beat)
    start_ms = 0.0 if first_onset < nominal_period_ms * 0.45 else first_onset
    tracked_times = _track_rubato_beats(
        clusters=clusters,
        nominal_period_ms=nominal_period_ms,
        start_ms=start_ms,
        end_ms=max(last_offset, start_ms + nominal_period_ms * 4.0),
        rubato_strength=params.rubato_tracking_strength,
    )

    time_sig = _estimate_time_signature(clusters, tracked_times, perf, params)
    beats_per_measure = float(time_sig.numerator) * (4.0 / float(time_sig.denominator))

    # Pad beat anchors cleanly to end on a complete measure boundary
    min_measures = max(1, int(math.ceil(max(1, len(tracked_times) - 1) / beats_per_measure)))
    target_anchor_count = int(round(min_measures * beats_per_measure)) + 1
    while len(tracked_times) < target_anchor_count:
        tracked_times.append(tracked_times[-1] + nominal_period_ms)

    anchors = _merge_locked_anchors(
        tracked_times_ms=tracked_times,
        locked_anchors=locked_anchors or [],
        beats_per_measure=beats_per_measure,
        nominal_period_ms=nominal_period_ms,
    )

    tempo_map = TempoMap(anchors=anchors, nominal_bpm=nominal_bpm)
    pickup = float(params.pickup_beat_duration) if params.pickup_beat_duration else 0.0
    first_measure = 0 if pickup > 0.0 else 1
    time_sigs = [
        TimeSignatureChange(
            measure_number=first_measure,
            numerator=time_sig.numerator,
            denominator=time_sig.denominator,
        )
    ]

    return BeatAnalysisResult(
        tempo_map=tempo_map,
        time_signature=time_sig,
        time_signatures=time_sigs,
        pickup_beats=pickup,
        nominal_bpm=nominal_bpm,
    )


def audio_ms_to_beat(audio_ms: float, tempo_map: TempoMap) -> float:
    """Convert audio milliseconds to continuous quarter-note musical beat."""
    anchors = tempo_map.anchors
    if not anchors:
        return max(0.0, (audio_ms / 60000.0) * tempo_map.nominal_bpm)
    if len(anchors) == 1:
        dt = audio_ms - anchors[0].audio_ms
        return max(0.0, anchors[0].musical_beat + (dt / 60000.0) * tempo_map.nominal_bpm)

    ms_list = [a.audio_ms for a in anchors]
    if audio_ms <= ms_list[0]:
        dt = audio_ms - ms_list[0]
        ms_per_beat = (ms_list[1] - ms_list[0]) / max(
            anchors[1].musical_beat - anchors[0].musical_beat, 1e-6
        )
        return max(0.0, anchors[0].musical_beat + dt / max(ms_per_beat, 1.0))

    if audio_ms >= ms_list[-1]:
        dt = audio_ms - ms_list[-1]
        ms_per_beat = (ms_list[-1] - ms_list[-2]) / max(
            anchors[-1].musical_beat - anchors[-2].musical_beat, 1e-6
        )
        return anchors[-1].musical_beat + dt / max(ms_per_beat, 1.0)

    idx = bisect.bisect_right(ms_list, audio_ms) - 1
    a0, a1 = anchors[idx], anchors[idx + 1]
    span_ms = max(a1.audio_ms - a0.audio_ms, 1e-6)
    frac = (audio_ms - a0.audio_ms) / span_ms
    return a0.musical_beat + frac * (a1.musical_beat - a0.musical_beat)


def beat_to_audio_ms(musical_beat: float, tempo_map: TempoMap) -> float:
    """Convert continuous quarter-note musical beat to audio milliseconds."""
    anchors = tempo_map.anchors
    if not anchors:
        return max(0.0, (musical_beat / max(tempo_map.nominal_bpm, 1.0)) * 60000.0)
    if len(anchors) == 1:
        db = musical_beat - anchors[0].musical_beat
        return max(0.0, anchors[0].audio_ms + (db / max(tempo_map.nominal_bpm, 1.0)) * 60000.0)

    beat_list = [a.musical_beat for a in anchors]
    if musical_beat <= beat_list[0]:
        db = musical_beat - beat_list[0]
        ms_per_beat = (anchors[1].audio_ms - anchors[0].audio_ms) / max(
            beat_list[1] - beat_list[0], 1e-6
        )
        return max(0.0, anchors[0].audio_ms + db * ms_per_beat)

    if musical_beat >= beat_list[-1]:
        db = musical_beat - beat_list[-1]
        ms_per_beat = (anchors[-1].audio_ms - anchors[-2].audio_ms) / max(
            beat_list[-1] - beat_list[-2], 1e-6
        )
        return anchors[-1].audio_ms + db * ms_per_beat

    idx = bisect.bisect_right(beat_list, musical_beat) - 1
    a0, a1 = anchors[idx], anchors[idx + 1]
    span_b = max(a1.musical_beat - a0.musical_beat, 1e-6)
    frac = (musical_beat - a0.musical_beat) / span_b
    return a0.audio_ms + frac * (a1.audio_ms - a0.audio_ms)


def beat_to_measure_and_beat(
    musical_beat: float,
    time_sig: TimeSignature,
    pickup_beats: float = 0.0,
) -> tuple[int, float]:
    """Map continuous quarter-note beat to ``(measure_number, 1-indexed beat_in_measure)``."""
    beats_per_measure = float(time_sig.numerator) * (4.0 / float(time_sig.denominator))
    b = max(0.0, float(musical_beat))
    if pickup_beats > 0.0:
        if b < pickup_beats - 1e-6:
            return 0, round(b + 1.0, 4)
        b_adj = b - pickup_beats
        m = int(math.floor(b_adj / beats_per_measure + 1e-7)) + 1
        in_m = (b_adj - (m - 1) * beats_per_measure) + 1.0
        return m, round(max(1.0, in_m), 4)

    m = int(math.floor(b / beats_per_measure + 1e-7)) + 1
    in_m = (b - (m - 1) * beats_per_measure) + 1.0
    return m, round(max(1.0, in_m), 4)
