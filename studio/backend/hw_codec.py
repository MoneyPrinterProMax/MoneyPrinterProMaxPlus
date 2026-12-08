"""MoviePy FFMPEG_VideoWriter shim and hardware encoder capability probe."""

from __future__ import annotations

import functools
import inspect
import subprocess
import sys
import threading
from collections.abc import Sequence
from concurrent.futures import ThreadPoolExecutor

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
_SUPPORTED_CODECS = (
    "libx264",
    "h264_nvenc",
    "h264_amf",
    "h264_qsv",
    "h264_mf",
    "h264_videotoolbox",
)

_install_lock = threading.Lock()
_installed = False

_probe_lock = threading.Lock()
_codec_cache: dict[str, tuple[list[str], bool]] = {}
_probing_bins: set[str] = set()


def _subprocess_kwargs() -> dict[str, object]:
    kwargs: dict[str, object] = {
        "capture_output": True,
        "text": True,
        "encoding": "utf-8",
        "errors": "replace",
        "check": False,
    }
    if sys.platform == "win32":
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    return kwargs


def _list_compiled_codecs(ffmpeg_bin: str) -> list[str]:
    try:
        result = subprocess.run(
            [ffmpeg_bin, "-hide_banner", "-encoders"],
            timeout=5,
            **_subprocess_kwargs(),
        )
    except (OSError, subprocess.TimeoutExpired):
        return ["libx264"]
    if result.returncode != 0:
        return ["libx264"]
    output = result.stdout or ""
    found = [codec for codec in _SUPPORTED_CODECS if codec in output]
    return found or ["libx264"]


def _probe_single_hw_codec(ffmpeg_bin: str, codec: str) -> bool:
    cmd = [
        ffmpeg_bin,
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=c=black:s=128x128:r=30",
        "-frames:v",
        "1",
        "-pix_fmt",
        "yuv420p",
        "-c:v",
        codec,
    ]
    if codec == "h264_amf":
        cmd.extend(["-preset", "balanced"])
    cmd.extend(["-f", "null", "-"])
    try:
        result = subprocess.run(cmd, timeout=3, **_subprocess_kwargs())
    except (OSError, subprocess.TimeoutExpired):
        return False
    return result.returncode == 0


def _run_hw_probe(ffmpeg_bin: str, compiled: list[str]) -> list[str]:
    try:
        hw_candidates = [codec for codec in compiled if codec != "libx264"]
        ok_hw: set[str] = set()
        if hw_candidates:
            with ThreadPoolExecutor(max_workers=4) as pool:
                futures = {
                    codec: pool.submit(_probe_single_hw_codec, ffmpeg_bin, codec)
                    for codec in hw_candidates
                }
                for codec, fut in futures.items():
                    try:
                        if fut.result():
                            ok_hw.add(codec)
                    except Exception:
                        continue
        verified = [
            codec
            for codec in _SUPPORTED_CODECS
            if codec in compiled and (codec == "libx264" or codec in ok_hw)
        ]
        result = verified or ["libx264"]
        with _probe_lock:
            _codec_cache[ffmpeg_bin] = (result, True)
        return list(result)
    finally:
        with _probe_lock:
            _probing_bins.discard(ffmpeg_bin)


def get_video_codec_capabilities(
    ffmpeg_bin: str, *, wait: bool = False
) -> tuple[list[str], bool]:
    """Return available H.264 encoders for ffmpeg_bin and whether HW probing finished."""
    normalized = (ffmpeg_bin or "").strip()
    if not normalized:
        return (["libx264"], False)

    with _probe_lock:
        cached = _codec_cache.get(normalized)
        if cached is not None and (cached[1] or not wait):
            return (list(cached[0]), cached[1])

    compiled = _list_compiled_codecs(normalized)
    if wait:
        with _probe_lock:
            _probing_bins.add(normalized)
        return (_run_hw_probe(normalized, compiled), True)

    with _probe_lock:
        cached = _codec_cache.get(normalized)
        if cached is not None:
            return (list(cached[0]), cached[1])
        _codec_cache[normalized] = (list(compiled), False)
        if normalized not in _probing_bins:
            _probing_bins.add(normalized)
            threading.Thread(
                target=_run_hw_probe,
                args=(normalized, list(compiled)),
                daemon=True,
            ).start()
    return (list(compiled), False)


@functools.lru_cache(maxsize=1)
def is_cuda_available() -> bool:
    """Return True when CTranslate2 reports at least one CUDA device."""
    try:
        import ctranslate2

        return bool(ctranslate2.get_cuda_device_count() > 0)
    except Exception:
        return False


def clear_hw_probe_cache() -> None:
    """Reset cached FFmpeg and CUDA capability results (for tests)."""
    with _probe_lock:
        _codec_cache.clear()
        _probing_bins.clear()
    cache_clear = getattr(is_cuda_available, "cache_clear", None)
    if cache_clear is not None:
        cache_clear()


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
