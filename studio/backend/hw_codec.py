"""MoviePy FFMPEG_VideoWriter shim for AMD AMF hardware encoding."""

from __future__ import annotations

import functools
import inspect
import threading
from collections.abc import Sequence

_AMF_PRESET_MAP: dict[str, str] = {
    "ultrafast": "speed",
    "superfast": "speed",
    "veryfast": "speed",
    "faster": "speed",
    "fast": "speed",
    "medium": "balanced",
    "slow": "quality",
    "slower": "quality",
    "veryslow": "high_quality",
}
_VALID_AMF_PRESETS = frozenset({"balanced", "speed", "quality", "high_quality"})

_install_lock = threading.Lock()
_installed = False


def normalize_amf_writer_args(
    codec: str,
    preset: str | None,
    ffmpeg_params: Sequence[str] | None,
) -> tuple[str | None, list[str] | None]:
    """Translate libx264 presets and enforce yuv420p when writing with h264_amf."""
    params_list = list(ffmpeg_params) if ffmpeg_params is not None else None
    if codec != "h264_amf":
        return preset, params_list

    normalized_preset = preset
    if isinstance(preset, str):
        lowered = preset.strip().lower()
        if lowered in _VALID_AMF_PRESETS:
            normalized_preset = lowered
        elif lowered in _AMF_PRESET_MAP:
            normalized_preset = _AMF_PRESET_MAP[lowered]

    out_params = list(params_list) if params_list is not None else []
    has_pix_fmt = any(
        str(item).split("=", 1)[0].strip().lower() == "-pix_fmt"
        for item in out_params
    )
    if not has_pix_fmt:
        out_params.extend(["-pix_fmt", "yuv420p"])

    return normalized_preset, out_params


def install() -> bool:
    """Install the idempotent MoviePy writer shim for h264_amf."""
    global _installed
    with _install_lock:
        if _installed:
            return True

        from moviepy.video.io import ffmpeg_writer

        orig_init = ffmpeg_writer.FFMPEG_VideoWriter.__init__
        sig = inspect.signature(orig_init)

        @functools.wraps(orig_init)
        def _wrapped_init(self, *args, **kwargs):
            bound = sig.bind(self, *args, **kwargs)
            bound.apply_defaults()
            codec = str(bound.arguments.get("codec") or "")
            preset = bound.arguments.get("preset")
            ffmpeg_params = bound.arguments.get("ffmpeg_params")
            norm_preset, norm_params = normalize_amf_writer_args(
                codec, preset, ffmpeg_params
            )
            bound.arguments["preset"] = norm_preset
            bound.arguments["ffmpeg_params"] = norm_params
            return orig_init(*bound.args, **bound.kwargs)

        ffmpeg_writer.FFMPEG_VideoWriter.__init__ = _wrapped_init  # type: ignore[method-assign]
        _installed = True
        return True
