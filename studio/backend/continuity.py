"""Media probing, boundary frame extraction, and 4-layer seam continuity auditing."""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import shutil
import subprocess
import sys
import uuid
from pathlib import Path
from typing import Any

from PIL import Image, ImageOps, UnidentifiedImageError

from app import paths
from app.services import bgm as bgm_service
from app.utils import utils
from studio.backend import project_store
from studio.backend.errors import StudioHttpError

IMAGE_EXTENSIONS = frozenset({".jpg", ".jpeg", ".png", ".webp"})
AUDIO_EXTENSIONS = frozenset({".mp3", ".wav", ".m4a", ".ogg", ".aac", ".flac"})
VIDEO_EXTENSIONS = frozenset({".mp4", ".mov", ".avi", ".flv", ".mkv", ".webm"})
_SAFE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
_DURATION_RE = re.compile(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)")
_VIDEO_LINE_RE = re.compile(r"Video:.*?(\d{2,5})x(\d{2,5})")
_FPS_RE = re.compile(r"(\d+(?:\.\d+)?)\s*(?:fps|tbr)")


def subprocess_hidden_kwargs() -> dict[str, Any]:
    """Return subprocess keyword arguments preventing console flash on Windows."""
    kwargs: dict[str, Any] = {
        "capture_output": True,
        "text": True,
        "encoding": "utf-8",
        "errors": "replace",
        "check": False,
    }
    if sys.platform == "win32":
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    return kwargs


def timelines_root() -> Path:
    return (paths.storage_root() / "studio" / "timelines").resolve()


def validate_safe_id(raw: str, label: str = "ID") -> str:
    cleaned = str(raw or "").strip()
    if not _SAFE_ID_RE.match(cleaned) or cleaned in {".", ".."}:
        raise StudioHttpError(400, f"{label} không hợp lệ", "INVALID_IDENTIFIER")
    return cleaned


def timeline_dir(timeline_id: str) -> Path:
    tid = validate_safe_id(timeline_id, "timeline_id")
    root = timelines_root()
    target = (root / tid).resolve()
    if not target.is_relative_to(root):
        raise StudioHttpError(400, "timeline_id không hợp lệ", "INVALID_IDENTIFIER")
    return target


def _resolve_ffprobe_binary(ffmpeg_bin: str) -> str | None:
    if ffmpeg_bin and ffmpeg_bin != "ffmpeg":
        sibling_name = "ffprobe.exe" if sys.platform == "win32" else "ffprobe"
        sibling = Path(ffmpeg_bin).parent / sibling_name
        if sibling.is_file():
            return str(sibling)
    found = shutil.which("ffprobe")
    return found


def _parse_positive_float(raw: Any) -> float:
    try:
        val = float(raw)
    except (TypeError, ValueError):
        return 0.0
    return val if val > 0.0 else 0.0


def probe_media_file(file_path: Path) -> dict[str, Any]:
    """Probe dimensions, duration, fps, and audio presence without requiring external packages."""
    if not file_path.is_file():
        raise StudioHttpError(404, f"Không tìm thấy tệp media: {file_path.name}", "MEDIA_NOT_FOUND")
    ext = file_path.suffix.lower()
    if ext in IMAGE_EXTENSIONS:
        try:
            with Image.open(file_path) as opened:
                opened.load()
                transposed = ImageOps.exif_transpose(opened)
                w, h = transposed.size
        except (UnidentifiedImageError, OSError, ValueError) as exc:
            raise StudioHttpError(400, f"Ảnh không hợp lệ: {file_path.name}", "CORRUPT_IMAGE") from exc
        return {
            "media_kind": "image",
            "is_image": True,
            "width": int(w),
            "height": int(h),
            "duration": 300.0,
            "fps": 30.0,
            "has_audio": False,
        }

    is_audio_only = ext in AUDIO_EXTENSIONS
    ffmpeg_bin = utils.get_ffmpeg_binary()
    ffprobe_bin = _resolve_ffprobe_binary(ffmpeg_bin)
    if ffprobe_bin:
        try:
            proc = subprocess.run(
                [
                    ffprobe_bin,
                    "-v",
                    "quiet",
                    "-print_format",
                    "json",
                    "-show_format",
                    "-show_streams",
                    str(file_path),
                ],
                timeout=12,
                **subprocess_hidden_kwargs(),
            )
            if proc.returncode == 0 and proc.stdout.strip():
                parsed = json.loads(proc.stdout)
                streams = parsed.get("streams") or []
                fmt = parsed.get("format") or {}
                v_stream = next((s for s in streams if s.get("codec_type") == "video"), None)
                a_stream = next((s for s in streams if s.get("codec_type") == "audio"), None)
                fmt_dur = _parse_positive_float(fmt.get("duration"))
                v_dur = _parse_positive_float((v_stream or {}).get("duration"))
                a_dur = _parse_positive_float((a_stream or {}).get("duration"))
                if not is_audio_only and v_stream is not None:
                    # Prefer video duration so trailing AAC padding never overshoots the last video frame.
                    dur = (
                        min(v_dur, fmt_dur)
                        if (v_dur > 0.0 and fmt_dur > 0.0)
                        else (v_dur or fmt_dur or a_dur)
                    )
                else:
                    dur = fmt_dur or a_dur
                w = int((v_stream or {}).get("width") or 0)
                h = int((v_stream or {}).get("height") or 0)
                fps = 30.0
                if v_stream and isinstance(v_stream.get("r_frame_rate"), str) and "/" in v_stream["r_frame_rate"]:
                    num_s, den_s = v_stream["r_frame_rate"].split("/", 1)
                    try:
                        den = float(den_s)
                        if den > 0:
                            fps = max(1.0, min(120.0, float(num_s) / den))
                    except ValueError:
                        pass
                if dur <= 0 and not is_audio_only:
                    dur = 5.0
                return {
                    "media_kind": "audio" if (is_audio_only or not v_stream) else "video",
                    "is_image": False,
                    "width": w,
                    "height": h,
                    "duration": round(max(0.1, dur), 3),
                    "fps": round(fps, 3),
                    "has_audio": a_stream is not None,
                }
        except (OSError, ValueError, subprocess.TimeoutExpired):
            pass

    dur = 5.0
    w = 0
    h = 0
    fps = 30.0
    has_audio = is_audio_only
    has_video = not is_audio_only
    if ffmpeg_bin:
        try:
            proc = subprocess.run(
                [ffmpeg_bin, "-hide_banner", "-i", str(file_path)],
                timeout=10,
                **subprocess_hidden_kwargs(),
            )
            stderr = proc.stderr or ""
            m_dur = _DURATION_RE.search(stderr)
            if m_dur:
                hrs, mins, secs = int(m_dur.group(1)), int(m_dur.group(2)), float(m_dur.group(3))
                dur = max(0.1, hrs * 3600 + mins * 60 + secs)
            m_vid = _VIDEO_LINE_RE.search(stderr)
            if m_vid:
                has_video = True
                w, h = int(m_vid.group(1)), int(m_vid.group(2))
                line = stderr[m_vid.start() : stderr.find("\n", m_vid.start()) if "\n" in stderr[m_vid.start() :] else len(stderr)]
                m_fps = _FPS_RE.search(line)
                if m_fps:
                    fps = max(1.0, min(120.0, float(m_fps.group(1))))
            else:
                has_video = False
            has_audio = "Audio:" in stderr or is_audio_only
        except (OSError, subprocess.TimeoutExpired):
            pass

    return {
        "media_kind": "audio" if (is_audio_only or not has_video) else "video",
        "is_image": False,
        "width": w,
        "height": h,
        "duration": round(max(0.1, dur), 3),
        "fps": round(fps, 3),
        "has_audio": has_audio,
    }


def _classify_path(target: Path) -> str:
    ext = target.suffix.lower()
    if ext in IMAGE_EXTENSIONS:
        return "image"
    if ext in AUDIO_EXTENSIONS:
        return "audio"
    return "video"


def resolve_clip_source_path(clip: dict[str, Any], *, timeline_id: str = "") -> tuple[Path, str]:
    """Safely resolve a timeline clip's backing file inside Sandbox-permitted storage roots."""
    source_type = str(clip.get("source_type") or "").strip().lower()

    if source_type == "local_material":
        fname = validate_safe_id(Path(str(clip.get("filename") or "")).name, "filename")
        base_dir = Path(utils.storage_dir("local_videos", create=True)).resolve()
        candidate = (base_dir / fname).resolve()
        if not candidate.is_relative_to(base_dir):
            raise StudioHttpError(404, f"Không tìm thấy tư liệu '{fname}'", "MATERIAL_NOT_FOUND")
        if not candidate.is_file():
            from studio.backend import r2_storage

            if r2_storage.is_r2_enabled():
                r2_key = r2_storage.build_r2_key("material", "local_videos", fname)
                r2_storage.download_to_path(r2_key, candidate)
        if not candidate.is_file():
            raise StudioHttpError(404, f"Không tìm thấy tư liệu '{fname}'", "MATERIAL_NOT_FOUND")
        return candidate, _classify_path(candidate)

    if source_type == "ingredient":
        iid = validate_safe_id(str(clip.get("ingredient_id") or ""), "ingredient_id")
        aid = str(clip.get("asset_id") or "").strip()
        all_ings = project_store.list_ingredients()
        ing = next((item for item in all_ings if item["id"] == iid), None)
        if ing is None:
            raise StudioHttpError(404, "Không tìm thấy nguyên liệu", "INGREDIENT_NOT_FOUND")
        if (
            ing.get("kind") == "footage"
            and not aid
            and (ing.get("local_material_files") or [])
        ):
            fname = validate_safe_id(Path(ing["local_material_files"][0]).name, "filename")
            try:
                return resolve_clip_source_path(
                    {"source_type": "local_material", "filename": fname}, timeline_id=timeline_id
                )
            except StudioHttpError:
                pass
        if ing.get("reference_assets"):
            _, _, asset_path = project_store.resolve_ingredient_asset_file(iid, aid)
            return asset_path, "image"
        if ing.get("local_material_files"):
            fname = validate_safe_id(Path(ing["local_material_files"][0]).name, "filename")
            try:
                return resolve_clip_source_path(
                    {"source_type": "local_material", "filename": fname}, timeline_id=timeline_id
                )
            except StudioHttpError:
                pass
        if ing.get("kind") == "audio" and ing.get("bgm_file"):
            return resolve_clip_source_path({"source_type": "bgm", "filename": ing["bgm_file"]}, timeline_id=timeline_id)
        raise StudioHttpError(404, f"Nguyên liệu '{ing['name']}' chưa có ảnh hoặc video", "ASSET_NOT_FOUND")

    if source_type == "task_video":
        tid = validate_safe_id(str(clip.get("task_id") or ""), "task_id")
        fname = validate_safe_id(Path(str(clip.get("filename") or "")).name, "filename")
        task_base = (Path(utils.task_dir()).resolve() / tid).resolve()
        candidate = (task_base / fname).resolve()
        if not candidate.is_relative_to(task_base):
            raise StudioHttpError(404, "Không tìm thấy video tác vụ", "TASK_MEDIA_NOT_FOUND")
        if not candidate.is_file():
            from studio.backend import r2_storage

            if r2_storage.is_r2_enabled():
                r2_key = r2_storage.build_r2_key("task", tid, fname)
                r2_storage.download_to_path(r2_key, candidate)
        if not candidate.is_file():
            raise StudioHttpError(404, "Không tìm thấy video tác vụ", "TASK_MEDIA_NOT_FOUND")
        return candidate, _classify_path(candidate)

    if source_type == "timeline_media":
        tl_id = validate_safe_id(str(clip.get("timeline_id") or timeline_id), "timeline_id")
        fname = validate_safe_id(Path(str(clip.get("filename") or "")).name, "filename")
        candidate = resolve_timeline_media_file(tl_id, "media", fname)
        return candidate, _classify_path(candidate)

    if source_type == "flow_inbox":
        tl_id = validate_safe_id(str(clip.get("timeline_id") or timeline_id), "timeline_id")
        fname = validate_safe_id(Path(str(clip.get("filename") or "")).name, "filename")
        candidate = resolve_timeline_media_file(tl_id, "inbox", fname)
        return candidate, _classify_path(candidate)

    if source_type == "bgm":
        raw_name = Path(str(clip.get("filename") or "")).name
        if not raw_name:
            raise StudioHttpError(400, "Thiếu tên tệp nhạc nền", "INVALID_FILENAME")
        fname = validate_safe_id(raw_name, "filename")
        for bgm_raw in bgm_service.list_bgm_files():
            bgm_path = Path(bgm_raw).resolve()
            if bgm_path.name == fname and bgm_path.is_file():
                return bgm_path, "audio"
        from studio.backend import r2_storage

        if r2_storage.is_r2_enabled():
            dest_bgm = (Path(paths.resource_directory("songs")).resolve() / fname).resolve()
            if dest_bgm.is_relative_to(Path(paths.resource_directory("songs")).resolve()):
                try:
                    r2_key = r2_storage.build_r2_key("material", "bgm", fname)
                    r2_storage.download_to_path(r2_key, dest_bgm)
                    if dest_bgm.is_file():
                        return dest_bgm, "audio"
                except StudioHttpError:
                    pass
        raise StudioHttpError(404, f"Không tìm thấy nhạc nền '{fname}'", "BGM_NOT_FOUND")

    raise StudioHttpError(400, f"Nguồn clip không hỗ trợ: {source_type}", "INVALID_SOURCE_TYPE")


def resolve_timeline_media_file(timeline_id: str, bucket: str, filename: str) -> Path:
    """Resolve stored frame, synthesized audio, Flow inbox clip, cover ref, or end-frame PNG inside timelines/<id>/."""
    if bucket not in {"frames", "media", "inbox", "end_frames", "cover_refs"}:
        raise StudioHttpError(404, "Không tìm thấy thư mục media", "MEDIA_NOT_FOUND")
    tid = validate_safe_id(timeline_id, "timeline_id")
    tdir = timeline_dir(tid)
    fname = validate_safe_id(filename, "filename")
    bucket_dir = (tdir / "inbox" / "end_frames").resolve() if bucket == "end_frames" else (tdir / bucket).resolve()
    candidate = (bucket_dir / fname).resolve()
    if not candidate.is_relative_to(bucket_dir):
        raise StudioHttpError(404, "Không tìm thấy tệp media", "MEDIA_NOT_FOUND")
    if not candidate.is_file():
        from studio.backend import r2_storage

        if r2_storage.is_r2_enabled():
            r2_key = r2_storage.build_r2_key("timeline", tid, fname, bucket=bucket)
            r2_storage.download_to_path(r2_key, candidate)
    if not candidate.is_file():
        raise StudioHttpError(404, "Không tìm thấy tệp media", "MEDIA_NOT_FOUND")
    return candidate


def _apply_pil_color_adjust(img: Image.Image, adjust: dict[str, Any] | None) -> Image.Image:
    if not isinstance(adjust, dict) or not adjust:
        return img
    brightness = max(-0.35, min(0.35, float(adjust.get("brightness") or 0.0)))
    contrast = max(0.65, min(1.45, float(adjust.get("contrast") or 1.0)))
    red_shift = max(-0.3, min(0.3, float(adjust.get("red_shift") or 0.0)))
    blue_shift = max(-0.3, min(0.3, float(adjust.get("blue_shift") or 0.0)))
    if (
        abs(brightness) < 1e-3
        and abs(contrast - 1.0) < 1e-3
        and abs(red_shift) < 1e-3
        and abs(blue_shift) < 1e-3
    ):
        return img

    r_b, g_b, b_b = img.convert("RGB").split()
    out_bands = []
    shifts = (red_shift, 0.0, blue_shift)
    for band, ch_shift in zip((r_b, g_b, b_b), shifts, strict=True):
        lut = [
            max(
                0,
                min(
                    255,
                    round(((val - 128.0) * contrast + 128.0) + (brightness + ch_shift) * 255.0),
                ),
            )
            for val in range(256)
        ]
        out_bands.append(band.point(lut))
    return Image.merge("RGB", tuple(out_bands))


def _crop_motion_viewport(img: Image.Image, motion: str, *, end_frame: bool) -> Image.Image:
    w, h = img.size
    m = (motion or "none").lower()
    if m == "zoom_in" and end_frame or m == "zoom_out" and not end_frame:
        cw, ch = max(16, int(w * 0.84)), max(16, int(h * 0.84))
        left = (w - cw) // 2
        top = (h - ch) // 2
        return img.crop((left, top, left + cw, top + ch))
    if m in {"pan_up", "pan_down"}:
        ch = max(16, int(h * 0.88))
        top_edge = 0 if (m == "pan_up" and end_frame) or (m == "pan_down" and not end_frame) else max(0, h - ch)
        return img.crop((0, top_edge, w, top_edge + ch))
    if m in {"pan_left", "pan_right"}:
        cw = max(16, int(w * 0.88))
        left_edge = 0 if (m == "pan_left" and end_frame) or (m == "pan_right" and not end_frame) else max(0, w - cw)
        return img.crop((left_edge, 0, left_edge + cw, h))
    if m == "shake":
        cw, ch = max(16, int(w * 0.88)), max(16, int(h * 0.88))
        left = (w - cw) // 2
        top = (h - ch) // 2
        return img.crop((left, top, left + cw, top + ch))
    return img


def extract_video_frame(
    src_path: Path,
    dest_path: Path,
    *,
    seek_sec: float,
    min_seek: float = 0.0,
    fallback_offsets: tuple[float, ...] = (0.0, 0.12, 0.40),
    try_sseof: bool = False,
    scale_max_width: int = 0,
    timeout: int = 12,
) -> bool:
    """Extract a single video frame with progressive seek backoff and optional -sseof fallback."""
    ffmpeg_bin = utils.get_ffmpeg_binary()
    if not ffmpeg_bin or not src_path.is_file():
        return False

    dest_path.parent.mkdir(parents=True, exist_ok=True)
    vf_args = ["-vf", f"scale='min({scale_max_width},iw)':-2"] if scale_max_width > 0 else []

    def _run_seek(flag: str, value: str) -> bool:
        tmp_path = dest_path.with_name(f".{dest_path.stem}.{uuid.uuid4().hex[:6]}{dest_path.suffix}")
        try:
            proc = subprocess.run(
                [
                    ffmpeg_bin,
                    "-y",
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    flag,
                    value,
                    "-i",
                    str(src_path),
                    "-frames:v",
                    "1",
                    *vf_args,
                    str(tmp_path),
                ],
                timeout=timeout,
                **subprocess_hidden_kwargs(),
            )
            if proc.returncode == 0 and tmp_path.is_file() and tmp_path.stat().st_size > 0:
                os.replace(tmp_path, dest_path)
                return True
            return False
        finally:
            tmp_path.unlink(missing_ok=True)

    floor_sec = max(0.0, float(min_seek))
    tried: set[float] = set()
    for off in fallback_offsets:
        ss_val = round(max(floor_sec, float(seek_sec) - float(off)), 3)
        if ss_val in tried:
            continue
        tried.add(ss_val)
        if _run_seek("-ss", f"{ss_val:.3f}"):
            return True

    if try_sseof and _run_seek("-sseof", "-0.15"):
        return True

    for ss_val in (round(floor_sec, 3), 0.0):
        if ss_val in tried:
            continue
        tried.add(ss_val)
        if _run_seek("-ss", f"{ss_val:.3f}"):
            return True
    return False


def extract_clip_boundary_frames(
    clip: dict[str, Any], *, timeline_id: str, force: bool = False
) -> dict[str, str]:
    """Extract <clip_id>_first.jpg and <clip_id>_last.jpg with motion + color adjustment."""
    frames_dir = (timeline_dir(timeline_id) / "frames").resolve()
    frames_dir.mkdir(parents=True, exist_ok=True)
    cid = validate_safe_id(str(clip.get("id") or "clip"), "clip_id")
    first_name = f"{cid}_first.jpg"
    last_name = f"{cid}_last.jpg"
    first_path = frames_dir / first_name
    last_path = frames_dir / last_name
    stamp_path = frames_dir / f"{cid}.stamp"

    try:
        src_path, media_kind = resolve_clip_source_path(clip, timeline_id=timeline_id)
    except StudioHttpError:
        return {"first_frame": "", "last_frame": "", "first_url": "", "last_url": ""}

    if media_kind == "audio":
        return {"first_frame": "", "last_frame": "", "first_url": "", "last_url": ""}

    trim_start = max(0.0, float(clip.get("trim_start") or 0.0))
    trim_end = max(trim_start + 0.1, float(clip.get("trim_end") or (trim_start + 4.0)))
    motion = str(clip.get("motion") or "none")
    auto_match = bool(clip.get("auto_color_match", False))
    adjust = clip.get("color_adjust") if auto_match else {}
    stat = src_path.stat()
    stamp_key = hashlib.sha256(
        json.dumps(
            {
                "src": str(src_path),
                "mtime_ns": stat.st_mtime_ns,
                "trim_start": round(trim_start, 3),
                "trim_end": round(trim_end, 3),
                "motion": motion,
                "adjust": adjust,
            },
            sort_keys=True,
        ).encode("utf-8")
    ).hexdigest()[:20]

    if (
        not force
        and first_path.is_file()
        and last_path.is_file()
        and stamp_path.is_file()
        and stamp_path.read_text(encoding="utf-8").strip() == stamp_key
    ):
        return {
            "first_frame": str(first_path),
            "last_frame": str(last_path),
            "first_url": f"/api/studio/timelines/media/{timeline_id}/frames/{first_name}?v={stamp_key}",
            "last_url": f"/api/studio/timelines/media/{timeline_id}/frames/{last_name}?v={stamp_key}",
        }

    if media_kind == "image":
        with Image.open(src_path) as opened:
            opened.load()
            base = ImageOps.exif_transpose(opened).convert("RGB")
        first_img = _apply_pil_color_adjust(_crop_motion_viewport(base, motion, end_frame=False), adjust)
        last_img = _apply_pil_color_adjust(_crop_motion_viewport(base, motion, end_frame=True), adjust)
        first_img.thumbnail((320, 320), Image.Resampling.LANCZOS)
        last_img.thumbnail((320, 320), Image.Resampling.LANCZOS)
        first_img.save(first_path, format="JPEG", quality=86)
        last_img.save(last_path, format="JPEG", quality=86)
    else:
        end_seek = max(trim_start, trim_end - 0.08)
        extract_video_frame(
            src_path,
            first_path,
            seek_sec=trim_start,
            min_seek=0.0,
            fallback_offsets=(0.0,),
            try_sseof=False,
            scale_max_width=320,
            timeout=12,
        )
        extract_video_frame(
            src_path,
            last_path,
            seek_sec=end_seek,
            min_seek=trim_start,
            fallback_offsets=(0.0, 0.12, 0.40),
            try_sseof=True,
            scale_max_width=320,
            timeout=12,
        )
        for dest in (first_path, last_path):
            if dest.is_file() and dest.stat().st_size > 0 and auto_match and adjust:
                try:
                    with Image.open(dest) as opened:
                        opened.load()
                        matched = _apply_pil_color_adjust(opened.convert("RGB"), adjust)
                    matched.save(dest, format="JPEG", quality=86)
                except (UnidentifiedImageError, OSError):
                    pass

    if (
        not first_path.is_file()
        or first_path.stat().st_size == 0
        or not last_path.is_file()
        or last_path.stat().st_size == 0
    ):
        return {"first_frame": "", "last_frame": "", "first_url": "", "last_url": ""}

    stamp_path.write_text(stamp_key, encoding="utf-8")
    return {
        "first_frame": str(first_path),
        "last_frame": str(last_path),
        "first_url": f"/api/studio/timelines/media/{timeline_id}/frames/{first_name}?v={stamp_key}",
        "last_url": f"/api/studio/timelines/media/{timeline_id}/frames/{last_name}?v={stamp_key}",
    }


def _image_signature(img_path: Path) -> dict[str, Any]:
    with Image.open(img_path) as opened:
        opened.load()
        small = ImageOps.exif_transpose(opened).resize((64, 64), Image.Resampling.BILINEAR).convert("RGB")
        orig_size = opened.size
    raw = small.tobytes()
    n_px = 64 * 64
    sum_rgb = [0.0, 0.0, 0.0]
    sum_y = 0.0
    sum_y2 = 0.0
    hist = [[0.0] * 16 for _ in range(3)]
    grid_y = [0.0] * 64
    y_plane = [0.0] * n_px

    for idx in range(n_px):
        off = idx * 3
        r, g, b = raw[off], raw[off + 1], raw[off + 2]
        y = 0.299 * r + 0.587 * g + 0.114 * b
        sum_rgb[0] += r
        sum_rgb[1] += g
        sum_rgb[2] += b
        sum_y += y
        sum_y2 += y * y
        y_plane[idx] = y
        hist[0][min(15, r // 16)] += 1.0
        hist[1][min(15, g // 16)] += 1.0
        hist[2][min(15, b // 16)] += 1.0
        px = idx % 64
        py = idx // 64
        grid_y[(py // 8) * 8 + (px // 8)] += y / 64.0

    for ch in range(3):
        for b_idx in range(16):
            hist[ch][b_idx] /= n_px

    grid_edge = [0.0] * 64
    for py in range(64):
        for px in range(64):
            cur = y_plane[py * 64 + px]
            dx = abs(cur - y_plane[py * 64 + (px - 1)]) if px > 0 else 0.0
            dy = abs(cur - y_plane[(py - 1) * 64 + px]) if py > 0 else 0.0
            grid_edge[(py // 8) * 8 + (px // 8)] += (dx + dy) / 64.0

    mean_y = sum_y / n_px
    std_y = math.sqrt(max(0.0, (sum_y2 / n_px) - (mean_y * mean_y)))
    return {
        "mean_rgb": [v / n_px for v in sum_rgb],
        "mean_y": mean_y,
        "std_y": std_y,
        "hist": hist,
        "grid_y": grid_y,
        "grid_edge": grid_edge,
        "aspect": orig_size[0] / max(1, orig_size[1]),
    }


def _cosine_similarity(vec_a: list[float], vec_b: list[float]) -> float:
    dot = sum(a * b for a, b in zip(vec_a, vec_b, strict=True))
    na = math.sqrt(sum(a * a for a in vec_a))
    nb = math.sqrt(sum(b * b for b in vec_b))
    if na <= 1e-6 and nb <= 1e-6:
        return 1.0
    if na <= 1e-6 or nb <= 1e-6:
        return 0.0
    return max(0.0, min(1.0, dot / (na * nb)))


def score_frame_pair(
    frame_a: Path,
    frame_b: Path,
    clip_a: dict[str, Any] | None = None,
    clip_b: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Compute perceptual 4-layer seam continuity score and auto-match parameters."""
    sig_a = _image_signature(frame_a)
    sig_b = _image_signature(frame_b)

    mean_y_a, mean_y_b = sig_a["mean_y"], sig_b["mean_y"]
    std_y_a, std_y_b = sig_a["std_y"], sig_b["std_y"]
    luma_sim = max(0.0, 1.0 - abs(mean_y_a - mean_y_b) / 140.0)

    black_flash = (mean_y_a < 10.0 and std_y_a < 6.0) or (mean_y_b < 10.0 and std_y_b < 6.0)
    if black_flash:
        luma_sim *= 0.25

    hist_intersections = [
        sum(min(ha, hb) for ha, hb in zip(sig_a["hist"][ch], sig_b["hist"][ch], strict=True))
        for ch in range(3)
    ]
    color_sim = sum(hist_intersections) / 3.0

    struct_luma = _cosine_similarity(sig_a["grid_y"], sig_b["grid_y"])
    struct_edge = _cosine_similarity(sig_a["grid_edge"], sig_b["grid_edge"])
    struct_sim = 0.65 * struct_luma + 0.35 * struct_edge

    ra, ga, ba = sig_a["mean_rgb"]
    rb, gb, bb = sig_b["mean_rgb"]
    cast_delta = (abs((ra - ga) - (rb - gb)) + abs((ba - ga) - (bb - gb))) / 180.0
    color_sim_adj = max(0.0, min(1.0, color_sim * 0.78 + max(0.0, 1.0 - cast_delta) * 0.22))

    raw_score = 100.0 * (0.30 * luma_sim + 0.35 * color_sim_adj + 0.35 * struct_sim)

    reasons: list[str] = []
    if black_flash:
        raw_score -= 30.0
        reasons.append("Phát hiện khung đen tại điểm cắt")
    if abs(mean_y_a - mean_y_b) > 36.0:
        reasons.append("Lệch độ sáng mạnh giữa cuối clip trước và đầu clip sau")
    if color_sim_adj < 0.55:
        reasons.append("Tông màu thay đổi đột ngột")
    if struct_sim < 0.62:
        reasons.append("Bố cục hình ảnh bị nhảy khung cảnh")

    ca = clip_a or {}
    cb = clip_b or {}
    anchor_a = str(ca.get("anchor_ingredient_id") or "").strip()
    anchor_b = str(cb.get("anchor_ingredient_id") or "").strip()
    intentional_break = bool(cb.get("intentional_scene_break", False))
    if bool(cb.get("linked_prev_end_frame", False)):
        raw_score += 8.0
    if anchor_a and anchor_b and anchor_a != anchor_b and not intentional_break:
        raw_score -= 25.0
        reasons.append("Khác mốc nguyên liệu (@anchor) nhưng chưa đánh dấu chuyển cảnh")

    aspect_diff = abs(sig_a["aspect"] - sig_b["aspect"])
    if aspect_diff > 0.45 and str(cb.get("fit_mode") or "cover") != "cover":
        raw_score -= 12.0
        reasons.append("Tỷ lệ khung hình lệch nhau")

    final_score = max(0, min(100, int(round(raw_score))))
    if intentional_break:
        status = "scene_break"
    elif final_score >= 78:
        status = "seamless"
    elif final_score >= 52:
        status = "warning"
    else:
        status = "broken"

    suggested_adjust = {
        "brightness": round(max(-0.18, min(0.18, ((mean_y_a - mean_y_b) / 255.0) * 0.65)), 3),
        "contrast": round(
            1.0 + (max(0.85, min(1.18, std_y_a / max(12.0, std_y_b))) - 1.0) * 0.5, 3
        ),
        "red_shift": round(max(-0.15, min(0.15, (((ra - ga) - (rb - gb)) / 255.0) * 0.5)), 3),
        "blue_shift": round(max(-0.15, min(0.15, (((ba - ga) - (bb - gb)) / 255.0) * 0.5)), 3),
    }

    if status == "scene_break":
        fix_hint = "Đã đánh dấu chuyển cảnh chủ đích"
    elif status == "seamless":
        fix_hint = "Liền mạch tốt"
    elif color_sim_adj < 0.6 or abs(mean_y_a - mean_y_b) > 25.0:
        fix_hint = "Bật Tự cân màu + Hòa hình xfade 0.35s"
    else:
        fix_hint = "Dùng khung cuối clip trước tạo lại đầu clip sau cho đồng bộ"

    return {
        "score": final_score,
        "status": status,
        "metrics": {
            "luma_similarity": round(luma_sim, 3),
            "color_similarity": round(color_sim_adj, 3),
            "structure_similarity": round(struct_sim, 3),
        },
        "reasons": reasons,
        "recommended_fix": fix_hint,
        "suggested_color_adjust": suggested_adjust,
    }


def audit_timeline_continuity(
    timeline: dict[str, Any], *, force_extract: bool = False
) -> dict[str, Any]:
    """Extract boundary frames and score every consecutive V1 clip boundary."""
    tl_id = str(timeline.get("id") or "").strip()
    v1_clips: list[dict[str, Any]] = list(timeline.get("v1_clips") or [])
    frames_by_id: dict[str, dict[str, str]] = {}

    for clip in v1_clips:
        cid = str(clip.get("id") or "")
        info = extract_clip_boundary_frames(clip, timeline_id=tl_id, force=force_extract)
        frames_by_id[cid] = info
        clip["first_frame_url"] = info["first_url"]
        clip["last_frame_url"] = info["last_url"]

    seams: list[dict[str, Any]] = []
    broken_count = 0
    warning_count = 0
    scores: list[int] = []

    for idx in range(len(v1_clips) - 1):
        ca = v1_clips[idx]
        cb = v1_clips[idx + 1]
        fa = frames_by_id.get(str(ca.get("id") or ""), {})
        fb = frames_by_id.get(str(cb.get("id") or ""), {})
        last_a = Path(fa["last_frame"]) if fa.get("last_frame") else None
        first_b = Path(fb["first_frame"]) if fb.get("first_frame") else None

        if last_a and last_a.is_file() and first_b and first_b.is_file():
            scored = score_frame_pair(last_a, first_b, ca, cb)
        else:
            scored = {
                "score": 0,
                "status": "scene_break" if cb.get("intentional_scene_break") else "broken",
                "metrics": {"luma_similarity": 0.0, "color_similarity": 0.0, "structure_similarity": 0.0},
                "reasons": ["Thiếu khung hình biên để đối chiếu"],
                "recommended_fix": "Kiểm tra lại tệp nguồn của clip",
                "suggested_color_adjust": {"brightness": 0.0, "contrast": 1.0, "red_shift": 0.0, "blue_shift": 0.0},
            }

        status = scored["status"]
        if status == "broken":
            broken_count += 1
        elif status == "warning":
            warning_count += 1
        if status != "scene_break":
            scores.append(int(scored["score"]))

        seams.append(
            {
                "seam_id": f"{ca['id']}->{cb['id']}",
                "index": idx,
                "from_clip_id": ca["id"],
                "to_clip_id": cb["id"],
                "from_label": ca.get("label") or f"Clip {idx + 1}",
                "to_label": cb.get("label") or f"Clip {idx + 2}",
                "from_last_frame_url": ca.get("last_frame_url") or "",
                "to_first_frame_url": cb.get("first_frame_url") or "",
                "from_last_frame_path": str(last_a) if last_a else "",
                **scored,
            }
        )

    overall_score = int(round(sum(scores) / len(scores))) if scores else 100
    return {
        "overall_score": overall_score,
        "seam_count": len(seams),
        "broken_seams_count": broken_count,
        "warning_seams_count": warning_count,
        "strict_gate_passed": broken_count == 0,
        "seams": seams,
    }
