"""Animal Cover helper: SSRF-safe video import, segment slicing, prompt compiler, and audio mux."""

from __future__ import annotations

import ipaddress
import mimetypes
import os
import re
import shutil
import socket
import subprocess
import tempfile
import uuid
from pathlib import Path
from typing import Any
from urllib.parse import urljoin, urlsplit

import requests

from app.utils import utils
from studio.backend import continuity, r2_storage, timeline_store
from studio.backend.errors import StudioHttpError

MAX_UPLOAD_BYTES = 120 * 1024 * 1024
MAX_MUSE_VIDEO_REF_BYTES = 16 * 1024 * 1024
_ALLOWED_VIDEO_EXTS = frozenset({".mp4", ".mov", ".webm", ".mkv"})
_DIRECT_VIDEO_EXTS = (".mp4", ".webm", ".mov")
_SAFE_SEGMENT_SEC = 8
_MAX_COVER_SLOTS = 6


def cover_refs_dir(timeline_id: str, *, create: bool = False) -> Path:
    """Return timelines/<id>/cover_refs/ directory."""
    target = (continuity.timeline_dir(timeline_id) / "cover_refs").resolve()
    if create:
        target.mkdir(parents=True, exist_ok=True)
    return target


def _is_forbidden_ip(ip: ipaddress.IPv4Address | ipaddress.IPv6Address, *, allow_private: bool) -> bool:
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    if ip.is_link_local or ip.is_multicast or ip.is_unspecified:
        return True
    if ip.is_loopback or ip.is_private:
        return not allow_private
    return False


def validate_video_source_url(raw_url: str) -> str:
    """Validate an external HTTP(S) video URL against loopback/private SSRF targets."""
    cleaned = str(raw_url or "").strip()
    if not cleaned:
        raise StudioHttpError(400, "Vui lòng nhập đường dẫn video gốc", "INVALID_VIDEO_URL")
    if len(cleaned) > 2048:
        raise StudioHttpError(400, "Đường dẫn video quá dài", "INVALID_VIDEO_URL")
    try:
        parsed = urlsplit(cleaned)
    except ValueError as exc:
        raise StudioHttpError(400, f"Đường dẫn video không hợp lệ: {exc}", "INVALID_VIDEO_URL") from exc
    host = (parsed.hostname or "").strip().lower()
    if parsed.scheme.lower() not in {"http", "https"} or not host:
        raise StudioHttpError(
            400,
            "Đường dẫn video phải bắt đầu bằng http:// hoặc https://",
            "INVALID_VIDEO_URL",
        )
    allow_private = os.environ.get("STUDIO_ALLOW_PRIVATE_PROVIDERS", "").strip() == "1"
    if host == "localhost" and not allow_private:
        raise StudioHttpError(400, "Không được tải video từ địa chỉ nội bộ", "INVALID_VIDEO_URL")
    try:
        lit_ip = ipaddress.ip_address(host)
    except ValueError:
        lit_ip = None
    if lit_ip is not None:
        if _is_forbidden_ip(lit_ip, allow_private=allow_private):
            raise StudioHttpError(400, "Không được tải video từ địa chỉ nội bộ", "INVALID_VIDEO_URL")
        return cleaned
    port = parsed.port or (443 if parsed.scheme.lower() == "https" else 80)
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except socket.gaierror as exc:
        raise StudioHttpError(400, f"Không phân giải được tên miền video: {host}", "INVALID_VIDEO_URL") from exc
    for info in infos:
        try:
            addr = ipaddress.ip_address(info[4][0])
        except ValueError:
            continue
        if _is_forbidden_ip(addr, allow_private=allow_private):
            raise StudioHttpError(400, "Không được tải video từ địa chỉ nội bộ", "INVALID_VIDEO_URL")
    return cleaned


def _clean_ext(filename: str) -> str:
    ext = Path(str(filename or "").strip()).suffix.lower()
    return ext if ext in _ALLOWED_VIDEO_EXTS else ""


def _resolve_ffmpeg_bin() -> str:
    candidate = str(utils.get_ffmpeg_binary() or "").strip() if hasattr(utils, "get_ffmpeg_binary") else ""
    if candidate and Path(candidate).is_file():
        return candidate
    found = shutil.which("ffmpeg")
    if found:
        return found
    return "ffmpeg"


def _scaffold_cover_slots(
    tl: dict[str, Any],
    duration_sec: float,
    cfg: dict[str, Any],
) -> list[dict[str, Any]]:
    existing = tl.get("flow_slots") or []
    has_real_work = len(existing) > 1 or any(
        bool(str(s.get("selected_file") or "").strip()) for s in existing
    )
    if existing and has_real_work:
        return existing
    if existing and len(existing) == 1 and duration_sec <= 10.0:
        slot = dict(existing[0])
        slot["recommended_flow_seconds"] = max(5, min(10, int(round(duration_sec or 8))))
        if not str(slot.get("veo_prompt_en") or "").strip():
            slot["veo_prompt_en"] = build_animal_cover_prompt(
                cfg, "", use_v2v=True, has_animal_image=False
            )
        return [slot]

    total = max(5.0, min(float(duration_sec or 8.0), float(_SAFE_SEGMENT_SEC * _MAX_COVER_SLOTS)))
    slot_count = max(1, min(_MAX_COVER_SLOTS, int((total + _SAFE_SEGMENT_SEC - 0.01) // _SAFE_SEGMENT_SEC)))
    subj = str(cfg.get("animal_subject") or "golden retriever dog and orange tabby cat").strip()
    slots: list[dict[str, Any]] = []
    for idx in range(slot_count):
        start_s = idx * _SAFE_SEGMENT_SEC
        seg_len = max(5, min(10, int(round(min(_SAFE_SEGMENT_SEC, total - start_s)))))
        slots.append(
            {
                "id": f"flow_s{idx + 1:02d}",
                "slot_index": idx + 1,
                "title_vi": f"Cover S{idx + 1:02d} ({start_s}s-{start_s + seg_len}s)",
                "recommended_flow_seconds": seg_len,
                "flow_mode": "ingredients" if idx == 0 else "scene_break",
                "veo_prompt_en": (
                    f"Faithfully remake segment {idx + 1} of the funny reference clip starring {subj} "
                    "matching exact timing, camera framing, and absurd comedic beats."
                ),
            }
        )
    return slots


def save_reference_video_bytes(
    timeline_id: str,
    filename: str,
    raw_bytes: bytes,
    *,
    source_url: str = "",
    animal_subject: str | None = None,
    animal_style: str | None = None,
    audio_mode: str | None = None,
    cover_mode: str | None = None,
) -> dict[str, Any]:
    """Validate and persist a reference video under timelines/<id>/cover_refs/ and update timeline."""
    ext = _clean_ext(filename)
    if not ext:
        raise StudioHttpError(
            400,
            "Chỉ hỗ trợ tệp video .mp4, .mov, .webm hoặc .mkv",
            "INVALID_VIDEO_FORMAT",
        )
    if not raw_bytes:
        raise StudioHttpError(400, "Tệp video gốc đang trống", "EMPTY_VIDEO_UPLOAD")
    if len(raw_bytes) > MAX_UPLOAD_BYTES:
        raise StudioHttpError(413, "Video gốc vượt quá giới hạn 120 MiB", "UPLOAD_TOO_LARGE")

    tl = timeline_store.get_timeline(timeline_id, run_audit=False)
    refs_dir = cover_refs_dir(timeline_id, create=True)
    for old_seg in refs_dir.glob("seg_s*"):
        try:
            old_seg.unlink(missing_ok=True)
        except OSError:
            pass
    for old_src in refs_dir.glob("source_ref.*"):
        if old_src.suffix.lower() != ext:
            old_src.unlink(missing_ok=True)

    stored_name = f"source_ref{ext}"
    dest = refs_dir / stored_name
    tmp = refs_dir / f".{uuid.uuid4().hex[:8]}.part"
    tmp.write_bytes(raw_bytes)
    tmp.replace(dest)

    if r2_storage.is_r2_enabled():
        r2_key = r2_storage.build_r2_key("timeline", timeline_id, stored_name, bucket="cover_refs")
        r2_storage.upload_file(dest, r2_key, category="timeline", entity_id=timeline_id)

    probed = continuity.probe_media_file(dest)
    dur_sec = round(max(0.0, float(probed.get("duration") or 0.0)), 2)

    cur_cfg = dict(tl.get("animal_cover") or {})
    cur_cfg.update(
        {
            "enabled": True,
            "reference_video_file": stored_name,
            "reference_duration_sec": dur_sec,
        }
    )
    if source_url:
        cur_cfg["source_url"] = str(source_url).strip()[:2048]
    if animal_subject is not None:
        cur_cfg["animal_subject"] = str(animal_subject).strip()[:240]
    if animal_style is not None:
        cur_cfg["animal_style"] = str(animal_style).strip().lower()
    if audio_mode is not None:
        cur_cfg["audio_mode"] = str(audio_mode).strip().lower()
    if cover_mode is not None:
        cur_cfg["cover_mode"] = str(cover_mode).strip().lower()

    patch: dict[str, Any] = {
        "flow_generator": "muse2api_video",
        "animal_cover": cur_cfg,
    }
    if dur_sec > 0:
        patch["target_duration_sec"] = max(10, min(60, int(round(dur_sec))))
    patch["flow_slots"] = _scaffold_cover_slots(tl, dur_sec or 8.0, cur_cfg)
    updated = timeline_store.update_timeline(timeline_id, patch)
    return {
        "timeline": updated,
        "reference_video_file": stored_name,
        "reference_duration_sec": dur_sec,
    }


def _download_direct_video(start_url: str) -> tuple[str, bytes] | None:
    cur_url = start_url
    for _ in range(4):
        validate_video_source_url(cur_url)
        with requests.get(
            cur_url,
            stream=True,
            timeout=30,
            allow_redirects=False,
            headers={"User-Agent": "Mozilla/5.0 MPPMP-AnimalCover/1.0"},
        ) as resp:
            if resp.status_code in {301, 302, 303, 307, 308}:
                loc = str(resp.headers.get("Location") or "").strip()
                if not loc:
                    return None
                cur_url = urljoin(cur_url, loc)
                continue
            if resp.status_code >= 400:
                raise StudioHttpError(
                    502,
                    f"Không tải được video từ link (HTTP {resp.status_code})",
                    "VIDEO_DOWNLOAD_FAILED",
                )
            ctype = str(resp.headers.get("Content-Type") or "").lower()
            path_low = urlsplit(cur_url).path.lower()
            if not ctype.startswith("video/") and not path_low.endswith(_DIRECT_VIDEO_EXTS):
                return None
            ext = _clean_ext(path_low)
            if not ext:
                if "webm" in ctype:
                    ext = ".webm"
                elif "quicktime" in ctype:
                    ext = ".mov"
                else:
                    ext = ".mp4"
            chunks: list[bytes] = []
            total = 0
            for chunk in resp.iter_content(chunk_size=1024 * 1024):
                if not chunk:
                    continue
                total += len(chunk)
                if total > MAX_UPLOAD_BYTES:
                    raise StudioHttpError(
                        413, "Video tải về vượt quá giới hạn 120 MiB", "UPLOAD_TOO_LARGE"
                    )
                chunks.append(chunk)
            return f"source_ref{ext}", b"".join(chunks)
    return None


def import_reference_video_url(
    timeline_id: str,
    url: str,
    *,
    animal_subject: str | None = None,
    animal_style: str | None = None,
    audio_mode: str | None = None,
    cover_mode: str | None = None,
) -> dict[str, Any]:
    """Download a short reference clip from a direct video URL or YouTube/TikTok via yt-dlp."""
    clean_url = validate_video_source_url(url)
    path_low = urlsplit(clean_url).path.lower()
    if path_low.endswith(_DIRECT_VIDEO_EXTS):
        direct = _download_direct_video(clean_url)
        if direct is not None:
            fname, data = direct
            return save_reference_video_bytes(
                timeline_id,
                fname,
                data,
                source_url=clean_url,
                animal_subject=animal_subject,
                animal_style=animal_style,
                audio_mode=audio_mode,
                cover_mode=cover_mode,
            )

    yt_dlp_bin = shutil.which("yt-dlp")
    if not yt_dlp_bin:
        direct = _download_direct_video(clean_url)
        if direct is not None:
            fname, data = direct
            return save_reference_video_bytes(
                timeline_id,
                fname,
                data,
                source_url=clean_url,
                animal_subject=animal_subject,
                animal_style=animal_style,
                audio_mode=audio_mode,
                cover_mode=cover_mode,
            )
        raise StudioHttpError(
            400,
            "Máy chủ chưa cài yt-dlp để tải link tự động - hãy cài yt-dlp hoặc tải file .mp4 lên trực tiếp",
            "YTDLP_MISSING",
        )

    with tempfile.TemporaryDirectory(prefix="mppm-cover-") as tmp_dir:
        out_tpl = str(Path(tmp_dir) / "clip.%(ext)s")
        cmd = [
            yt_dlp_bin,
            "--no-playlist",
            "--max-filesize",
            "100M",
            "--match-filter",
            "duration <= 90",
            "-f",
            "bv*[height<=720][ext=mp4]+ba[ext=m4a]/b[height<=720][ext=mp4]/b[ext=mp4]/best",
            "--merge-output-format",
            "mp4",
            "-o",
            out_tpl,
            clean_url,
        ]
        try:
            proc = subprocess.run(
                cmd,
                timeout=120,
                **continuity.subprocess_hidden_kwargs(),
            )
        except subprocess.TimeoutExpired as exc:
            raise StudioHttpError(504, "Tải video từ link quá thời gian chờ (120s)", "YTDLP_TIMEOUT") from exc
        if proc.returncode != 0:
            err_tail = (proc.stderr or proc.stdout or "").strip()[-240:]
            raise StudioHttpError(
                400,
                f"yt-dlp không tải được video: {err_tail or 'lỗi không xác định'}",
                "YTDLP_FAILED",
            )
        candidates = [
            p
            for p in Path(tmp_dir).iterdir()
            if p.is_file() and p.suffix.lower() in _ALLOWED_VIDEO_EXTS
        ]
        if not candidates:
            raise StudioHttpError(
                400,
                "Video quá dài (>90s) hoặc không tìm thấy tệp video tải về",
                "YTDLP_EMPTY",
            )
        chosen = sorted(candidates, key=lambda p: p.stat().st_size, reverse=True)[0]
        return save_reference_video_bytes(
            timeline_id,
            chosen.name,
            chosen.read_bytes(),
            source_url=clean_url,
            animal_subject=animal_subject,
            animal_style=animal_style,
            audio_mode=audio_mode,
            cover_mode=cover_mode,
        )


def ensure_slot_reference_segment(
    timeline_id: str, slot_index: int, tl: dict[str, Any]
) -> Path | None:
    """Slice and downscale the slot's reference video window (<= 720p, <= 12 MB) via ffmpeg."""
    cfg = tl.get("animal_cover") if isinstance(tl.get("animal_cover"), dict) else {}
    ref_file = str(cfg.get("reference_video_file") or "").strip()
    if not ref_file:
        return None
    try:
        src_path = continuity.resolve_timeline_media_file(timeline_id, "cover_refs", ref_file)
    except StudioHttpError:
        return None

    refs_dir = cover_refs_dir(timeline_id, create=True)
    seg_path = refs_dir / f"seg_s{slot_index:02d}.mp4"
    start_sec = max(0, (int(slot_index) - 1) * _SAFE_SEGMENT_SEC)
    total_dur = float(cfg.get("reference_duration_sec") or 0.0)
    if total_dur > 0 and start_sec >= total_dur:
        start_sec = max(0, int(total_dur - _SAFE_SEGMENT_SEC))
    seg_dur = min(10, max(4, int((next((s.get("recommended_flow_seconds") for s in (tl.get("flow_slots") or []) if int(s["slot_index"]) == slot_index), _SAFE_SEGMENT_SEC)) or _SAFE_SEGMENT_SEC)))

    ffmpeg_bin = _resolve_ffmpeg_bin()
    cmd = [
        ffmpeg_bin,
        "-y",
        "-ss",
        str(start_sec),
        "-t",
        str(seg_dur),
        "-i",
        str(src_path),
        "-vf",
        "scale='min(720,iw)':-2",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "26",
        "-c:a",
        "aac",
        "-b:a",
        "96k",
        "-movflags",
        "+faststart",
        str(seg_path),
    ]
    try:
        proc = subprocess.run(cmd, timeout=60, **continuity.subprocess_hidden_kwargs())
        if proc.returncode == 0 and seg_path.is_file() and seg_path.stat().st_size > 0:
            return seg_path
    except (OSError, subprocess.TimeoutExpired):
        pass

    if src_path.stat().st_size <= MAX_MUSE_VIDEO_REF_BYTES:
        return src_path
    return None


def extract_segment_boundary_frames(
    segment_path: Path, out_dir: Path, slot_index: int
) -> tuple[Path | None, Path | None]:
    """Extract opening and closing JPEG frames from a reference segment for Way B fallback."""
    if not segment_path.is_file():
        return None, None
    out_dir.mkdir(parents=True, exist_ok=True)
    start_jpg = out_dir / f"seg_s{slot_index:02d}_start.jpg"
    end_jpg = out_dir / f"seg_s{slot_index:02d}_end.jpg"
    ffmpeg_bin = _resolve_ffmpeg_bin()
    try:
        subprocess.run(
            [ffmpeg_bin, "-y", "-ss", "0.15", "-i", str(segment_path), "-frames:v", "1", "-q:v", "3", str(start_jpg)],
            timeout=30,
            **continuity.subprocess_hidden_kwargs(),
        )
        subprocess.run(
            [ffmpeg_bin, "-y", "-sseof", "-0.25", "-i", str(segment_path), "-frames:v", "1", "-q:v", "3", str(end_jpg)],
            timeout=30,
            **continuity.subprocess_hidden_kwargs(),
        )
    except (OSError, subprocess.TimeoutExpired):
        pass
    return (
        start_jpg if start_jpg.is_file() and start_jpg.stat().st_size > 0 else None,
        end_jpg if end_jpg.is_file() and end_jpg.stat().st_size > 0 else None,
    )


def build_animal_cover_prompt(
    animal_cover_cfg: dict[str, Any],
    user_prompt: str,
    *,
    use_v2v: bool,
    has_animal_image: bool,
) -> str:
    """Compile a focused prompt preserving comedic motion/framing while replacing humans with animals."""
    subject = str(animal_cover_cfg.get("animal_subject") or "golden retriever dog and orange tabby cat").strip()
    style = str(animal_cover_cfg.get("animal_style") or "anthro_2legs").strip().lower()
    audio_mode = str(animal_cover_cfg.get("audio_mode") or "keep_original").strip().lower()

    if style == "natural_4legs":
        style_desc = (
            f"realistic natural quadruped animals ({subject}) moving on four paws while reenacting "
            "the exact absurd comedic poses, facial expressions, and interactions"
        )
    else:
        style_desc = (
            f"anthropomorphic bipedal animals ({subject}) standing and acting upright on two legs "
            "wearing matching outfits and holding the exact same props as the people"
        )

    audio_desc = (
        "Keep visual lip/action timing strictly synced so the original audio track can be laid over cleanly; avoid adding conflicting speech."
        if audio_mode == "keep_original"
        else "Generate matching humorous animal reactions, comedic sound effects, and natural ambient audio."
    )

    clean_user = re.sub(r"\s+", " ", str(user_prompt or "").strip())
    if use_v2v:
        char_clause = (
            " Use @Image1 as the exact animal character design and fur pattern."
            if has_animal_image
            else ""
        )
        base = (
            f"Recreate @Video1 shot-for-shot preserving the exact camera movement, framing, lighting, "
            f"background setting, props, and comedic timing, replacing EVERY human performer with {style_desc}.{char_clause} {audio_desc}"
        )
    else:
        frame_clause = (
            "Use @Image1 as the opening composition and @Image2 as the closing pose target, "
            "preserving camera angle, background, and comedic timing while replacing every human performer with "
            f"{style_desc}. {audio_desc}"
        )
        base = frame_clause

    return f"{base} {clean_user}".strip() if clean_user else base


def _has_audio_stream(video_path: Path) -> bool:
    probed = continuity.probe_media_file(video_path)
    if probed.get("has_audio") is True:
        return True
    if probed.get("has_audio") is False:
        return False
    ffmpeg_bin = _resolve_ffmpeg_bin()
    try:
        proc = subprocess.run(
            [ffmpeg_bin, "-hide_banner", "-i", str(video_path)],
            timeout=15,
            **continuity.subprocess_hidden_kwargs(),
        )
        return "Audio:" in (proc.stderr or "")
    except (OSError, subprocess.TimeoutExpired):
        return False


def mux_original_audio_into_clip(
    generated_video: Path, ref_segment_video: Path, dest_path: Path
) -> bool:
    """Replace generated video's audio track with the reference clip's original audio via ffmpeg."""
    if not generated_video.is_file() or not ref_segment_video.is_file():
        return False
    if not _has_audio_stream(ref_segment_video):
        return False
    ffmpeg_bin = _resolve_ffmpeg_bin()
    dest_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_out = dest_path.with_name(f".{uuid.uuid4().hex[:8]}_mux.mp4")
    cmd = [
        ffmpeg_bin,
        "-y",
        "-i",
        str(generated_video),
        "-i",
        str(ref_segment_video),
        "-map",
        "0:v:0",
        "-map",
        "1:a:0",
        "-c:v",
        "copy",
        "-c:a",
        "aac",
        "-b:a",
        "128k",
        "-shortest",
        str(tmp_out),
    ]
    try:
        proc = subprocess.run(cmd, timeout=60, **continuity.subprocess_hidden_kwargs())
        if proc.returncode == 0 and tmp_out.is_file() and tmp_out.stat().st_size > 0:
            tmp_out.replace(dest_path)
            return True
    except (OSError, subprocess.TimeoutExpired):
        pass
    tmp_out.unlink(missing_ok=True)
    return False


def encode_video_data_url(video_path: Path) -> str:
    """Encode a <= 16 MB reference video as a named base64 data URL for Muse Worker upload."""
    size = video_path.stat().st_size
    if size <= 0:
        raise StudioHttpError(400, "Video tham chiếu đang trống", "EMPTY_REFERENCE_VIDEO")
    if size > MAX_MUSE_VIDEO_REF_BYTES:
        raise StudioHttpError(
            413,
            "Đoạn video tham chiếu quá lớn (>16 MiB) để gửi trực tiếp qua muse.ai",
            "REFERENCE_VIDEO_TOO_LARGE",
        )
    import base64

    mime, _ = mimetypes.guess_type(video_path.name)
    if not mime or not mime.startswith("video/"):
        ext = video_path.suffix.lower()
        mime = "video/webm" if ext == ".webm" else ("video/quicktime" if ext == ".mov" else "video/mp4")
    b64 = base64.b64encode(video_path.read_bytes()).decode("ascii")
    return f"data:{mime};name={video_path.name};base64,{b64}"
