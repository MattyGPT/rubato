"""Cross-platform audio input device enumeration via sounddevice (PortAudio).

Supports PipeWire/ALSA (Linux), CoreAudio (macOS), and WASAPI (Windows),
with safe headless/no-microphone fallback so the backend never crashes in
CI, Docker, or sandboxed environments without an active audio daemon.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass
from typing import Any


@dataclass(frozen=True, slots=True)
class AudioDeviceInfo:
    """Normalized metadata for a host audio input device."""

    device_id: int
    name: str
    host_api: str
    max_input_channels: int
    max_output_channels: int
    default_sample_rate: float
    default_low_input_latency_ms: float
    is_default_input: bool = False
    is_virtual: bool = False

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass(frozen=True, slots=True)
class DeviceEnumerationResult:
    """Result of querying system audio input devices."""

    devices: list[AudioDeviceInfo]
    default_input_device_id: int | None
    backend_available: bool
    warning: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "devices": [d.to_dict() for d in self.devices],
            "default_input_device_id": self.default_input_device_id,
            "backend_available": self.backend_available,
            "warning": self.warning,
        }


VIRTUAL_FALLBACK_DEVICE = AudioDeviceInfo(
    device_id=-1,
    name="Virtual Headless Input (No Microphone Detected)",
    host_api="virtual",
    max_input_channels=1,
    max_output_channels=0,
    default_sample_rate=48000.0,
    default_low_input_latency_ms=5.33,
    is_default_input=True,
    is_virtual=True,
)


def _import_sounddevice() -> Any | None:
    """Lazily import sounddevice so missing PortAudio libraries fail safely."""
    try:
        import sounddevice as sd  # type: ignore[import-untyped]

        return sd
    except Exception:
        return None


def list_input_devices(include_fallback: bool = False) -> DeviceEnumerationResult:
    """Enumerate all available audio input devices on the host.

    Never raises on headless machines or broken audio daemons; returns an
    empty list (or a virtual fallback device when ``include_fallback=True``)
    along with a human-readable ``warning``.
    """
    sd = _import_sounddevice()
    if sd is None:
        devices = [VIRTUAL_FALLBACK_DEVICE] if include_fallback else []
        return DeviceEnumerationResult(
            devices=devices,
            default_input_device_id=-1 if include_fallback else None,
            backend_available=False,
            warning="sounddevice / PortAudio library is unavailable on this host.",
        )

    try:
        raw_devices = sd.query_devices()
        host_apis = sd.query_hostapis()
    except Exception as exc:
        devices = [VIRTUAL_FALLBACK_DEVICE] if include_fallback else []
        return DeviceEnumerationResult(
            devices=devices,
            default_input_device_id=-1 if include_fallback else None,
            backend_available=False,
            warning=f"PortAudio device query failed ({exc}); running in headless fallback mode.",
        )

    default_in_idx: int | None = None
    try:
        default_pair = sd.default.device
        if isinstance(default_pair, (tuple, list)) and len(default_pair) >= 1:
            idx = int(default_pair[0])
            if idx >= 0:
                default_in_idx = idx
        elif isinstance(default_pair, int) and default_pair >= 0:
            default_in_idx = default_pair
    except Exception:
        default_in_idx = None

    devices_out: list[AudioDeviceInfo] = []
    for idx, dev in enumerate(raw_devices):
        max_in = int(dev.get("max_input_channels", 0))
        if max_in <= 0:
            continue
        host_api_idx = int(dev.get("hostapi", -1))
        if 0 <= host_api_idx < len(host_apis):
            host_api_name = str(host_apis[host_api_idx].get("name", "unknown"))
        else:
            host_api_name = "unknown"

        devices_out.append(
            AudioDeviceInfo(
                device_id=idx,
                name=str(dev.get("name", f"Input Device {idx}")),
                host_api=host_api_name,
                max_input_channels=max_in,
                max_output_channels=int(dev.get("max_output_channels", 0)),
                default_sample_rate=float(dev.get("default_samplerate", 48000.0)),
                default_low_input_latency_ms=round(
                    float(dev.get("default_low_input_latency", 0.00533)) * 1000.0, 2
                ),
                is_default_input=(idx == default_in_idx),
                is_virtual=False,
            )
        )

    if not devices_out:
        fallback = [VIRTUAL_FALLBACK_DEVICE] if include_fallback else []
        return DeviceEnumerationResult(
            devices=fallback,
            default_input_device_id=-1 if include_fallback else None,
            backend_available=True,
            warning="No active audio capture devices detected.",
        )

    if default_in_idx is None or not any(d.device_id == default_in_idx for d in devices_out):
        preferred_names = ("pipewire", "default", "pulse")
        preferred = next(
            (
                i
                for i, d in enumerate(devices_out)
                if d.name.strip().lower() in preferred_names
            ),
            0,
        )
        default_in_idx = devices_out[preferred].device_id
        d0 = devices_out[preferred]
        devices_out[preferred] = AudioDeviceInfo(
            device_id=d0.device_id,
            name=d0.name,
            host_api=d0.host_api,
            max_input_channels=d0.max_input_channels,
            max_output_channels=d0.max_output_channels,
            default_sample_rate=d0.default_sample_rate,
            default_low_input_latency_ms=d0.default_low_input_latency_ms,
            is_default_input=True,
            is_virtual=False,
        )

    return DeviceEnumerationResult(
        devices=devices_out,
        default_input_device_id=default_in_idx,
        backend_available=True,
        warning=None,
    )


def get_input_device(device_id: int | None = None) -> AudioDeviceInfo | None:
    """Resolve a specific input device ID, or the system default input device."""
    result = list_input_devices(include_fallback=False)
    if not result.devices:
        return None
    if device_id is None:
        for dev in result.devices:
            if dev.is_default_input:
                return dev
        return result.devices[0]
    for dev in result.devices:
        if dev.device_id == device_id:
            return dev
    return None


def negotiate_input_stream_params(
    device_id: int | None,
    target_sample_rate_hz: int = 48000,
    target_channels: int = 1,
) -> tuple[int, int]:
    """Find a supported ``(sample_rate_hz, channels)`` pair for a PortAudio input device.

    Many Linux ALSA ``hw:`` devices (e.g. webcams at 32 kHz stereo or HDA analog at
    44.1 kHz stereo) strictly reject 48 kHz mono. This negotiates the closest hardware-
    supported stream parameters so the recorder can resample/downmix smoothly in DSP.
    """
    sd = _import_sounddevice()
    dev = get_input_device(device_id)
    max_ch = max(1, min(2, dev.max_input_channels)) if dev is not None else max(1, target_channels)
    dev_sr = int(round(dev.default_sample_rate)) if dev is not None else target_sample_rate_hz

    candidates: list[tuple[int, int]] = []
    for sr in (target_sample_rate_hz, dev_sr, 48000, 44100, 32000, 16000):
        if sr <= 0:
            continue
        for ch in (min(target_channels, max_ch), max_ch, 1, 2):
            if ch <= 0 or (dev is not None and ch > dev.max_input_channels):
                continue
            pair = (sr, ch)
            if pair not in candidates:
                candidates.append(pair)

    if sd is None:
        return candidates[0] if candidates else (target_sample_rate_hz, target_channels)

    for sr, ch in candidates:
        try:
            sd.check_input_settings(
                device=device_id,
                channels=ch,
                dtype="float32",
                samplerate=float(sr),
            )
            return (sr, ch)
        except Exception:
            continue

    return (dev_sr, min(target_channels, max_ch))


def estimate_round_trip_latency_ms(
    device_id: int | None = None,
    sample_rate: int = 48000,
    blocksize: int = 256,
) -> float:
    """Estimate round-trip capture+playback latency in milliseconds."""
    buffer_ms = (blocksize / max(sample_rate, 1)) * 1000.0
    dev = get_input_device(device_id)
    if dev is None:
        # Conservative fallback: 2 buffers
        return round(buffer_ms * 2.0, 2)
    return round(dev.default_low_input_latency_ms + buffer_ms, 2)
