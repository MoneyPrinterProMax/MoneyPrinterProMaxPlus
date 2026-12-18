"""Export bundle helper: ASCII slugging, progressive thumbnail persistence, YT+FB metadata.md, and ZIP packaging."""

from __future__ import annotations

import io
import mimetypes
import os
import re
import subprocess
import tempfile
import unicodedata
import zipfile
from pathlib import Path
from typing import Any

from PIL import Image, ImageOps

from app.services import state as sm
from app.utils import utils
from studio.backend import (
    continuity,
    db,
    project_store,
    r2_storage,
    social_publishers,
    timeline_store,
)
from studio.backend.errors import StudioHttpError

THUMBNAIL_FILENAME = "thumbnail-1.jpg"
CUSTOM_THUMBNAIL_FILENAME = "thumbnail-custom.jpg"
_MAX_THUMB_BYTES = 1_800_000
_CUSTOM_THUMB_RE = re.compile(r"^(thumbnail|thumb).*\.(jpg|jpeg|png)$", re.IGNORECASE)
_SPAM_HASHTAGS = frozenset({"reelsviral", "viralreels", "fyp", "fbreelsviral", "virals"})
_YT_EXCLUDED_TAGS = frozenset({"reels", "fbreels", "facebookreels"})
_FB_EXCLUDED_TAGS = frozenset({"shorts", "youtubeshorts", "ytshorts"})
_SHORT_TAG_RE = re.compile(r"(?i)(?<!\w)#(?:shorts|youtubeshorts|ytshorts)\b")


def target_thumbnail_size_for_aspect(aspect: str) -> tuple[int, int]:
    """Return canonical cover thumbnail dimensions for the timeline aspect ratio."""
    clean = str(aspect or "9:16").strip()
    if clean == "16:9":
        return (1920, 1080)
    if clean == "1:1":
        return (1080, 1080)
    return (1080, 1920)


def slugify_video_filename(raw: str, max_len: int = 80) -> str:
    """Convert a video title into a lowercase ASCII underscore slug without hashtags."""
    without_tags = re.sub(r"(?<!\w)#[A-Za-z0-9_]+", " ", str(raw or ""))
    slug = project_store._slugify_ascii_slug(without_tags, max_len=max_len)
    if slug:
        return slug
    return project_store._slugify_ascii_slug(raw, max_len=max_len) or "video"


def _save_progressive_jpeg(
    src_img: Image.Image,
    dest: Path,
    max_bytes: int = _MAX_THUMB_BYTES,
    *,
    target_size: tuple[int, int] | None = None,
) -> Path:
    dest.parent.mkdir(parents=True, exist_ok=True)
    img = ImageOps.exif_transpose(src_img).convert("RGB")
    if target_size is not None:
        if img.size != target_size:
            img = ImageOps.fit(img, target_size, method=Image.Resampling.LANCZOS)
    else:
        max_edge = max(img.size)
        if max_edge > 1920:
            ratio = 1920.0 / max_edge
            new_size = (
                max(1, int(round(img.width * ratio))),
                max(1, int(round(img.height * ratio))),
            )
            img = img.resize(new_size, Image.Resampling.LANCZOS)

    for quality in (90, 84, 76, 68):
        fd, tmp_name = tempfile.mkstemp(prefix="mppm-thumb-", suffix=".jpg", dir=str(dest.parent))
        os.close(fd)
        tmp_path = Path(tmp_name)
        try:
            img.save(tmp_path, format="JPEG", quality=quality, progressive=True, optimize=True)
            if tmp_path.stat().st_size <= max_bytes or quality == 68:
                tmp_path.replace(dest)
                break
            tmp_path.unlink(missing_ok=True)
        except Exception:
            tmp_path.unlink(missing_ok=True)
            raise
    return dest


def _find_timeline_custom_thumbnail(timeline_id: str) -> Path | None:
    if not timeline_id:
        return None
    try:
        tl_dir = continuity.timeline_dir(timeline_id)
    except StudioHttpError:
        return None

    candidates: list[Path] = []
    for bucket in ("media", "inbox"):
        folder = tl_dir / bucket
        if not folder.is_dir():
            continue
        for item in folder.iterdir():
            if item.is_file() and _CUSTOM_THUMB_RE.match(item.name):
                candidates.append(item)
    best_local: Path | None = None
    best_local_mtime = 0.0
    if candidates:
        candidates.sort(key=lambda p: p.stat().st_mtime, reverse=True)
        best_local = candidates[0]
        best_local_mtime = best_local.stat().st_mtime

    if not r2_storage.is_r2_enabled():
        return best_local

    with db.connect_db(write=False) as conn:
        rows = conn.execute(
            """
            SELECT r2_key, filename, created_at FROM media_objects
            WHERE category = 'timeline' AND entity_id = ?
            ORDER BY created_at DESC
            """,
            (timeline_id,),
        ).fetchall()
    for row in rows:
        fname = str(row["filename"] or "")
        if not _CUSTOM_THUMB_RE.match(fname):
            continue
        r2_key = str(row["r2_key"] or "")
        if not r2_key:
            continue
        r2_ts = float(row["created_at"] or 0.0)
        if best_local is not None and r2_ts <= best_local_mtime + 0.001:
            return best_local
        try:
            local_dest = r2_storage.local_path_for_key(r2_key)
            r2_storage.download_to_path(r2_key, local_dest)
            if local_dest.is_file() and local_dest.stat().st_size > 0:
                if r2_ts > 0:
                    try:
                        os.utime(local_dest, (r2_ts, r2_ts))
                    except OSError:
                        pass
                return local_dest
        except StudioHttpError:
            continue
    return best_local


def _extract_video_frame_to_jpeg(
    video_path: Path, dest: Path, *, target_size: tuple[int, int] | None = None
) -> bool:
    ffmpeg_bin = utils.get_ffmpeg_binary()
    if not ffmpeg_bin:
        return False
    if ffmpeg_bin != "ffmpeg" and not Path(ffmpeg_bin).is_file():
        return False

    _, _, dur = social_publishers.probe_video_stream(video_path)
    seek_points = [0.0]
    if dur > 1.0:
        primary_seek = round(min(max(0.5, dur * 0.15), max(0.0, dur - 0.2)), 2)
        if primary_seek > 0.0:
            seek_points = [primary_seek, 0.0]

    for seek_sec in seek_points:
        fd, raw_name = tempfile.mkstemp(prefix="mppm-frame-", suffix=".jpg")
        os.close(fd)
        raw_path = Path(raw_name)
        try:
            cmd = [
                ffmpeg_bin,
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-ss",
                f"{seek_sec:.2f}",
                "-i",
                str(video_path),
                "-frames:v",
                "1",
                "-q:v",
                "2",
                str(raw_path),
            ]
            proc = subprocess.run(cmd, timeout=30, **continuity.subprocess_hidden_kwargs())
            if proc.returncode == 0 and raw_path.is_file() and raw_path.stat().st_size > 0:
                with Image.open(raw_path) as img:
                    _save_progressive_jpeg(img, dest, target_size=target_size)
                return dest.is_file() and dest.stat().st_size > 0
        except Exception:
            continue
        finally:
            raw_path.unlink(missing_ok=True)
    return False


def ensure_task_thumbnail(task_id: str, video_path: Path, timeline_id: str = "") -> Path | None:
    """Resolve, generate (if missing or older than custom cover), and persist `thumbnail-1.jpg`."""
    base_dir = Path(utils.task_dir()).resolve()
    task_root = (base_dir / task_id).resolve()
    if task_root.parent != base_dir:
        return None
    task_root.mkdir(parents=True, exist_ok=True)
    dest = task_root / THUMBNAIL_FILENAME

    tl: dict[str, Any] | None = None
    if timeline_id:
        try:
            tl = timeline_store.get_timeline(timeline_id, run_audit=False)
        except StudioHttpError:
            tl = None

    tl_last_tid = str((tl or {}).get("last_task_id") or "").strip()
    use_tl_custom = not tl_last_tid or tl_last_tid == task_id
    custom_thumb = _find_timeline_custom_thumbnail(timeline_id) if use_tl_custom else None
    custom_ts = (
        max(
            float((tl or {}).get("custom_thumbnail_updated_at") or 0.0),
            custom_thumb.stat().st_mtime if custom_thumb and custom_thumb.is_file() else 0.0,
        )
        if custom_thumb is not None
        else 0.0
    )

    if dest.is_file() and dest.stat().st_size > 0:
        if custom_thumb is None or dest.stat().st_mtime >= custom_ts - 0.001:
            return dest
    elif custom_thumb is None and r2_storage.is_r2_enabled():
        r2_key = r2_storage.build_r2_key("task", task_id, THUMBNAIL_FILENAME)
        try:
            r2_storage.download_to_path(r2_key, dest)
            if dest.is_file() and dest.stat().st_size > 0:
                return dest
        except StudioHttpError:
            pass

    if tl is not None:
        eff_target_size = target_thumbnail_size_for_aspect(str(tl.get("aspect") or "9:16"))
    elif video_path.is_file():
        vw, vh, _ = social_publishers.probe_video_stream(video_path)
        if vw > vh:
            eff_target_size = (1920, 1080)
        elif vw > 0 and vw == vh:
            eff_target_size = (1080, 1080)
        else:
            eff_target_size = (1080, 1920)
    else:
        eff_target_size = (1080, 1920)

    wrote_new = False
    if custom_thumb is not None:
        try:
            with Image.open(custom_thumb) as img:
                _save_progressive_jpeg(img, dest, target_size=eff_target_size)
            wrote_new = dest.is_file() and dest.stat().st_size > 0
        except Exception:
            wrote_new = False

    if not wrote_new and video_path.is_file():
        wrote_new = _extract_video_frame_to_jpeg(video_path, dest, target_size=eff_target_size)

    if wrote_new and r2_storage.is_r2_enabled():
        try:
            r2_storage.upload_file(
                dest,
                r2_storage.build_r2_key("task", task_id, THUMBNAIL_FILENAME),
                category="task",
                entity_id=task_id,
            )
        except StudioHttpError:
            pass

    return dest if dest.is_file() and dest.stat().st_size > 0 else None


def save_timeline_custom_thumbnail(
    timeline_id: str, raw_image_bytes: bytes, *, task_id: str = ""
) -> dict[str, Any]:
    """Normalize an uploaded/generated cover image, persist on timeline + R2, and refresh target task exports."""
    if not raw_image_bytes:
        raise StudioHttpError(400, "Tệp ảnh bìa bị rỗng", "INVALID_THUMBNAIL_IMAGE")
    tl = timeline_store.get_timeline(timeline_id, run_audit=False)
    explicit_tid = str(task_id or "").strip()
    if explicit_tid:
        t_rec = sm.state.get_task(explicit_tid)
        if t_rec is None:
            raise StudioHttpError(404, "Không tìm thấy tác vụ", "TASK_NOT_FOUND")
        t_link = project_store.get_task_link(explicit_tid) or {}
        t_tl = str(
            t_rec.get("timeline_id")
            or (t_link.get("params_snapshot") or {}).get("timeline_id")
            or ""
        ).strip()
        if t_tl and t_tl != timeline_id:
            raise StudioHttpError(
                400, "Tác vụ không thuộc Timeline này", "TASK_TIMELINE_MISMATCH"
            )
        t_draft = t_link.get("publish_draft")
        if isinstance(t_draft, dict) and t_draft.get("approval_state") in {"scheduled", "published"}:
            raise StudioHttpError(
                409,
                "Tác vụ đã được hẹn giờ đăng, không thể ghi đè ảnh bìa",
                "PUBLISH_ALREADY_SCHEDULED",
            )

    target_size = target_thumbnail_size_for_aspect(str(tl.get("aspect") or "9:16"))
    media_dest = continuity.timeline_dir(timeline_id) / "media" / CUSTOM_THUMBNAIL_FILENAME
    try:
        with Image.open(io.BytesIO(raw_image_bytes)) as img:
            _save_progressive_jpeg(img, media_dest, target_size=target_size)
    except (OSError, ValueError) as exc:
        raise StudioHttpError(400, "Tệp ảnh bìa không hợp lệ", "INVALID_THUMBNAIL_IMAGE") from exc

    if r2_storage.is_r2_enabled():
        r2_storage.upload_file(
            media_dest,
            r2_storage.build_r2_key("timeline", timeline_id, CUSTOM_THUMBNAIL_FILENAME, bucket="media"),
            category="timeline",
            entity_id=timeline_id,
        )

    last_task_id = str(tl.get("last_task_id") or "").strip()
    target_task_ids: list[str] = []
    for candidate_tid in (last_task_id, explicit_tid):
        if not candidate_tid or candidate_tid in target_task_ids:
            continue
        if candidate_tid == last_task_id and candidate_tid != explicit_tid:
            l_draft = (project_store.get_task_link(candidate_tid) or {}).get("publish_draft")
            if isinstance(l_draft, dict) and l_draft.get("approval_state") in {"scheduled", "published"}:
                continue
        target_task_ids.append(candidate_tid)

    cover_bytes = media_dest.read_bytes()
    tasks_base = Path(utils.task_dir()).resolve()
    for tid in target_task_ids:
        task_dest = (tasks_base / tid / THUMBNAIL_FILENAME).resolve()
        if task_dest.parent.parent == tasks_base:
            task_dest.parent.mkdir(parents=True, exist_ok=True)
            fd, tmp_name = tempfile.mkstemp(prefix=".thumb-", suffix=".jpg", dir=str(task_dest.parent))
            os.close(fd)
            tmp_path = Path(tmp_name)
            try:
                tmp_path.write_bytes(cover_bytes)
                os.replace(tmp_path, task_dest)
            finally:
                tmp_path.unlink(missing_ok=True)
            if r2_storage.is_r2_enabled():
                r2_storage.upload_file(
                    task_dest,
                    r2_storage.build_r2_key("task", tid, THUMBNAIL_FILENAME),
                    category="task",
                    entity_id=tid,
                )
            project_store.revoke_task_publish_approval(
                tid,
                actor="system",
                reason="Ảnh bìa timeline vừa được cập nhật",
            )

    updated_tl = timeline_store.record_timeline_custom_thumbnail(
        timeline_id,
        filename=CUSTOM_THUMBNAIL_FILENAME,
        also_mark_exported=bool(last_task_id or explicit_tid),
    )
    return {
        "timeline": updated_tl,
        "thumbnail_url": updated_tl["thumbnail_url"],
        "width": target_size[0],
        "height": target_size[1],
        "size_bytes": media_dest.stat().st_size,
    }


def _path_to_image_bytes(file_path: Path, frame: str = "first") -> tuple[bytes, str]:
    if file_path.suffix.lower() in continuity.IMAGE_EXTENSIONS:
        mime = mimetypes.guess_type(file_path.name)[0] or "image/jpeg"
        return file_path.read_bytes(), mime
    fd, tmp_name = tempfile.mkstemp(prefix="mppm-tref-", suffix=".jpg")
    os.close(fd)
    tmp_path = Path(tmp_name)
    try:
        is_last = str(frame).strip().lower() == "last"
        dur = float(continuity.probe_media_file(file_path).get("duration") or 0.0) if is_last else 0.0
        ok = continuity.extract_video_frame(
            file_path,
            tmp_path,
            seek_sec=max(0.0, dur - 0.12) if is_last else 0.0,
            try_sseof=is_last,
            scale_max_width=1440,
        )
        if not ok or not tmp_path.is_file() or tmp_path.stat().st_size <= 0:
            raise StudioHttpError(400, f"Không trích được khung hình từ '{file_path.name}'", "FRAME_EXTRACT_FAILED")
        return tmp_path.read_bytes(), "image/jpeg"
    finally:
        tmp_path.unlink(missing_ok=True)


def generate_timeline_ai_thumbnail(
    timeline_id: str,
    *,
    prompt: str,
    aspect_ratio: str = "",
    allow_text: bool = True,
    references: list[dict[str, Any]] | None = None,
    task_id: str = "",
) -> dict[str, Any]:
    """Generate a cover thumbnail via Gemini/custom Image API from up to 4 Studio references."""
    tl = timeline_store.get_timeline(timeline_id, run_audit=False)
    clean_aspect = str(aspect_ratio or tl.get("aspect") or "9:16").strip()
    resolved_refs: list[tuple[bytes, str]] = []

    for ref in (references or [])[:4]:
        if not isinstance(ref, dict):
            continue
        stype = str(ref.get("source_type") or "").strip().lower()
        frame = str(ref.get("frame") or "first").strip().lower()
        if stype == "ingredient":
            iid = str(ref.get("ingredient_id") or "").strip()
            aid = str(ref.get("asset_id") or "").strip()
            stage_lbl = str(ref.get("stage_label") or "").strip().lower()
            if not iid:
                raise StudioHttpError(400, "Thiếu ingredient_id trong references", "INVALID_THUMBNAIL_REF")
            if not aid and stage_lbl:
                ing = project_store.get_ingredient(iid)
                for asset in ing.get("reference_assets") or []:
                    lbl = str(asset.get("stage_label") or "").lower()
                    fn = str(asset.get("filename") or "").lower()
                    if stage_lbl in lbl or stage_lbl in fn:
                        aid = str(asset.get("id") or "")
                        break
            _, _, fpath = project_store.resolve_ingredient_asset_file(iid, aid)
            mime = mimetypes.guess_type(fpath.name)[0] or "image/jpeg"
            resolved_refs.append((fpath.read_bytes(), mime))
        elif stype == "local_material":
            fname = str(ref.get("filename") or "").strip()
            if not fname:
                raise StudioHttpError(400, "Thiếu filename trong references", "INVALID_THUMBNAIL_REF")
            fpath, _ = continuity.resolve_clip_source_path(
                {"source_type": "local_material", "filename": fname}, timeline_id=timeline_id
            )
            resolved_refs.append(_path_to_image_bytes(fpath, frame))
        elif stype == "flow_slot":
            sidx = int(ref.get("slot_index") or 0)
            slot = next((s for s in (tl.get("flow_slots") or []) if int(s.get("slot_index") or 0) == sidx), None)
            if slot is None:
                raise StudioHttpError(404, f"Không tìm thấy cảnh S{sidx:02d}", "SLOT_NOT_FOUND")
            fname = str(slot.get("selected_file") or ((slot.get("matched_files") or [""])[0])).strip()
            if not fname:
                raise StudioHttpError(404, f"Cảnh S{sidx:02d} chưa có clip", "MEDIA_NOT_FOUND")
            fpath = continuity.resolve_timeline_media_file(timeline_id, "inbox", fname)
            resolved_refs.append(_path_to_image_bytes(fpath, frame))
        elif stype == "timeline_clip":
            cid = str(ref.get("clip_id") or "").strip()
            clip = next(
                (c for c in [*(tl.get("v1_clips") or []), *(tl.get("v2_clips") or [])] if c.get("id") == cid),
                None,
            )
            if clip is None:
                raise StudioHttpError(404, f"Không tìm thấy clip '{cid}'", "CLIP_NOT_FOUND")
            fpath, _ = continuity.resolve_clip_source_path(clip, timeline_id=timeline_id)
            resolved_refs.append(_path_to_image_bytes(fpath, frame))
        else:
            raise StudioHttpError(400, f"Nguồn tham chiếu không hợp lệ: {stype}", "INVALID_THUMBNAIL_REF")

    raw_bytes, _, _ = project_store.generate_gemini_reference_image(
        prompt=prompt,
        aspect_ratio=clean_aspect,
        reference_images=resolved_refs,
        allow_text=allow_text,
    )
    return save_timeline_custom_thumbnail(timeline_id, raw_bytes, task_id=task_id)


def _strip_short_hashtags_from_title(raw: str) -> str:
    cleaned = _SHORT_TAG_RE.sub("", str(raw or ""))
    cleaned = re.sub(r"\s{2,}", " ", cleaned).strip()
    return cleaned or str(raw or "").strip()


def _clean_youtube_studio_tags(raw_tags: list[str]) -> list[str]:
    filtered: list[str] = []
    for raw in raw_tags:
        tag = str(raw or "").strip().lstrip("#").strip()
        norm_key = re.sub(
            r"[^A-Za-z0-9_]", "", unicodedata.normalize("NFKD", tag)
        ).lower()
        if not norm_key or norm_key in _SPAM_HASHTAGS or norm_key in _YT_EXCLUDED_TAGS:
            continue
        filtered.append(tag)
    cleaned = social_publishers._normalize_youtube_tags(filtered)
    if "shorts" not in {t.lower() for t in cleaned}:
        cleaned = social_publishers._normalize_youtube_tags([*cleaned, "shorts"])
    return cleaned


def _clean_hashtags(raw_tags: list[str], *, platform: str) -> list[str]:
    excluded = _YT_EXCLUDED_TAGS if platform == "youtube" else _FB_EXCLUDED_TAGS
    required_tag = "shorts" if platform == "youtube" else "reels"

    cleaned: list[str] = []
    seen: set[str] = set()
    for raw in raw_tags:
        decomposed = unicodedata.normalize("NFD", str(raw or "").strip().lstrip("#"))
        ascii_base = "".join(ch for ch in decomposed if unicodedata.category(ch) != "Mn")
        ascii_base = ascii_base.replace("đ", "d").replace("Đ", "d")
        token = re.sub(r"[^A-Za-z0-9_]", "", ascii_base).lower()
        if not token or token in _SPAM_HASHTAGS or token in excluded or token in seen:
            continue
        seen.add(token)
        cleaned.append(token)

    if required_tag not in seen:
        cleaned.append(required_tag)
    return cleaned


def _clean_description(description: str, hashtags: list[str], limit: int) -> str:
    lines = str(description or "").strip().splitlines()
    tag_set = {t.lower() for t in hashtags if t}
    # Drop trailing hashtag-only lines already listed in the Hashtags section.
    while lines and tag_set:
        tokens = lines[-1].strip().split()
        if tokens and all(tok.startswith("#") and tok[1:].lower() in tag_set for tok in tokens):
            lines.pop()
            continue
        break
    return "\n".join(lines).strip()[:limit].rstrip()


def _collect_fallback_description(
    publish_draft: dict[str, Any] | None,
    timeline: dict[str, Any] | None,
    task: dict[str, Any],
    social_defaults: dict[str, Any] | None = None,
) -> str:
    if publish_draft and str(publish_draft.get("description") or "").strip():
        return str(publish_draft["description"]).strip()
    if timeline:
        idea = str(timeline.get("flow_idea") or "").strip()
        if idea:
            return idea
        a1_lines = [
            str(c.get("text") or "").strip()
            for c in (timeline.get("a1_clips") or [])
            if isinstance(c, dict) and str(c.get("text") or "").strip()
        ]
        if a1_lines:
            return " ".join(a1_lines)
        vo_lines = [
            str(s.get("voiceover_vi") or "").strip()
            for s in (timeline.get("flow_slots") or [])
            if isinstance(s, dict) and str(s.get("voiceover_vi") or "").strip()
        ]
        if vo_lines:
            return " ".join(vo_lines)
    script = str(task.get("script") or "").strip()
    if script:
        return script
    return str((social_defaults or {}).get("default_description") or "").strip()


def resolve_platform_metadata(
    *,
    task: dict[str, Any],
    link: dict[str, Any] | None = None,
    project: dict[str, Any] | None = None,
    timeline: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Resolve normalized YouTube Shorts and Facebook Reels publishing copy for export."""
    publish_draft = (link or {}).get("publish_draft") if isinstance(link, dict) else None
    snapshot = (link or {}).get("params_snapshot") if isinstance(link, dict) else {}
    task_params = task.get("params") if isinstance(task.get("params"), dict) else {}
    social_defaults = (
        project.get("social_defaults")
        if isinstance(project, dict) and isinstance(project.get("social_defaults"), dict)
        else {}
    )

    video_title = (
        str((publish_draft or {}).get("title") or "").strip()
        or str((timeline or {}).get("name") or "").strip()
        or str((snapshot or {}).get("video_subject") or "").strip()
        or str(task_params.get("video_subject") or "").strip()
        or "Video"
    )
    base_desc = _collect_fallback_description(publish_draft, timeline, task, social_defaults)
    base_tags = list((publish_draft or {}).get("tags") or []) or list(
        social_defaults.get("default_hashtags") or []
    )
    platform_copy = (
        (publish_draft or {}).get("platform_copy")
        if isinstance((publish_draft or {}).get("platform_copy"), dict)
        else {}
    )

    yt_ovr = platform_copy.get("youtube") if isinstance(platform_copy.get("youtube"), dict) else {}
    fb_ovr = platform_copy.get("facebook") if isinstance(platform_copy.get("facebook"), dict) else {}

    yt_title = (str(yt_ovr.get("title") or "").strip() or video_title)[:100]
    yt_raw_tags = (
        list(yt_ovr.get("hashtags"))
        if isinstance(yt_ovr.get("hashtags"), list) and yt_ovr.get("hashtags")
        else base_tags
    )
    yt_hashtags = _clean_hashtags(yt_raw_tags, platform="youtube")
    yt_studio_source = list((publish_draft or {}).get("tags") or []) or yt_raw_tags
    yt_studio_tags = _clean_youtube_studio_tags(yt_studio_source)
    yt_desc = _clean_description(
        str(yt_ovr.get("description") or "").strip() or base_desc, yt_hashtags, 5000
    )

    raw_fb_title = str(fb_ovr.get("title") or "").strip() or video_title
    fb_title = _strip_short_hashtags_from_title(raw_fb_title)[:255]
    fb_raw_tags = (
        list(fb_ovr.get("hashtags"))
        if isinstance(fb_ovr.get("hashtags"), list) and fb_ovr.get("hashtags")
        else base_tags
    )
    fb_hashtags = _clean_hashtags(fb_raw_tags, platform="facebook")
    fb_desc_raw = str(fb_ovr.get("description") or "").strip() or base_desc
    fb_desc_raw = _SHORT_TAG_RE.sub("#reels", fb_desc_raw)
    fb_desc_raw = re.sub(r"(?i)#reels(?:\s+#reels)+\b", "#reels", fb_desc_raw)
    fb_desc = _clean_description(fb_desc_raw, fb_hashtags, 2200)

    yt_privacy = str(
        (publish_draft or {}).get("youtube_privacy")
        or social_defaults.get("youtube_privacy")
        or "private"
    ).strip().lower()
    if yt_privacy not in {"private", "unlisted", "public"}:
        yt_privacy = "private"
    yt_made_for_kids = bool((publish_draft or {}).get("youtube_made_for_kids") or False)
    fb_mode = str(
        (publish_draft or {}).get("facebook_mode")
        or social_defaults.get("facebook_mode")
        or "reels"
    ).strip().lower()
    if fb_mode not in {"auto", "reels", "video"}:
        fb_mode = "reels"

    return {
        "video_title": video_title,
        "project_name": str((project or {}).get("name") or ""),
        "aspect": str((timeline or {}).get("aspect") or task_params.get("video_aspect") or "9:16"),
        "resolution": str((timeline or {}).get("resolution") or "1080p").upper(),
        "duration_sec": float(
            (timeline or {}).get("exported_duration_sec")
            or (timeline or {}).get("total_duration")
            or 0.0
        ),
        "youtube": {
            "title": yt_title,
            "description": yt_desc,
            "hashtags": yt_hashtags,
            "tags": yt_studio_tags,
            "privacy": yt_privacy,
            "made_for_kids": yt_made_for_kids,
        },
        "facebook": {
            "title": fb_title,
            "description": fb_desc,
            "hashtags": fb_hashtags,
            "mode": fb_mode,
        },
    }


def _format_hashtag_line(tags: list[str]) -> str:
    return " ".join(f"#{t}" for t in tags if t)


def build_export_markdown(
    meta: dict[str, Any], *, slug: str, has_thumbnail: bool
) -> str:
    """Render copy-paste-ready Markdown metadata divided into YouTube Shorts and Facebook Reels."""
    yt = meta["youtube"]
    fb = meta["facebook"]
    dur_str = f"{meta['duration_sec']:.1f}s" if meta["duration_sec"] > 0 else "-"
    thumb_entry = THUMBNAIL_FILENAME if has_thumbnail else "(none)"

    yt_hash_line = _format_hashtag_line(yt["hashtags"])
    fb_hash_line = _format_hashtag_line(fb["hashtags"])
    yt_tags_line = ", ".join(yt["tags"])

    lines = [
        f"# {meta['video_title']}",
        "",
        f"- **Project:** {meta['project_name'] or '-'}",
        f"- **Format:** {meta['aspect']} - {meta['resolution']} - {dur_str}",
        f"- **Files:** `{slug}.mp4`, `{thumb_entry}`, `metadata.md`",
        "",
        "---",
        "",
        "## YouTube Shorts",
        "",
        "### Title",
        yt["title"],
        "",
        "### Description",
        yt["description"] or "-",
        "",
        "### Hashtags",
        yt_hash_line or "-",
        "",
        "### Tags (YouTube Studio)",
        yt_tags_line or "-",
        "",
        "### Checklist",
        f"- Privacy: `{yt['privacy']}`",
        f"- Made for kids: `{'yes' if yt['made_for_kids'] else 'no'}`",
        "- Altered or synthetic content: tick **Yes** before switching to Public",
        f"- Thumbnail: `{thumb_entry}`",
        "- Related video: link previous episode (Episode 2+)",
        "",
        "---",
        "",
        "## Facebook Reels",
        "",
        "### Title",
        fb["title"],
        "",
        "### Description",
        fb["description"] or "-",
        "",
        "### Hashtags",
        fb_hash_line or "-",
        "",
        "### Checklist",
        f"- Mode: `{fb['mode']}`",
        "- AI Info: enable **Add AI label** before publishing",
        f"- Cover: `{thumb_entry}`",
        "",
    ]
    return "\n".join(lines)


def _find_timeline_for_task(
    task_id: str, task: dict[str, Any], link: dict[str, Any] | None
) -> dict[str, Any] | None:
    activity = task.get("generation_activity") if isinstance(task.get("generation_activity"), dict) else {}
    snapshot = (link or {}).get("params_snapshot") if isinstance(link, dict) else {}
    tl_id = (
        str(task.get("timeline_id") or "").strip()
        or str(activity.get("timeline_id") or "").strip()
        or str((snapshot or {}).get("timeline_id") or "").strip()
    )
    if tl_id:
        try:
            return timeline_store.get_timeline(tl_id, run_audit=False)
        except StudioHttpError:
            pass
    for summary in timeline_store.list_timelines():
        if summary.get("last_task_id") == task_id:
            try:
                return timeline_store.get_timeline(summary["id"], run_audit=False)
            except StudioHttpError:
                return None
    return None


def build_task_export_zip(task_id: str, *, video_file: str = "") -> tuple[Path, str]:
    """Assemble `<slug>.zip` containing `<slug>.mp4`, `thumbnail-1.jpg`, and `metadata.md`."""
    task = sm.state.get_task(task_id)
    if task is None:
        raise StudioHttpError(404, "Không tìm thấy tác vụ", "TASK_NOT_FOUND")
    if int(task.get("state") or 0) != 1:
        raise StudioHttpError(400, "Video chưa xuất xong", "TASK_NOT_COMPLETED")

    video_path = social_publishers._resolve_task_video_file(task_id, task, video_file)
    link = project_store.get_task_link(task_id)
    project = None
    if link and link.get("project_id"):
        pid = str(link["project_id"])
        project = next(
            (p for p in project_store.list_projects_payload().get("projects", []) if p.get("id") == pid),
            None,
        )
    timeline = _find_timeline_for_task(task_id, task, link)

    meta = resolve_platform_metadata(task=task, link=link, project=project, timeline=timeline)
    slug = slugify_video_filename(meta["video_title"])
    zip_filename = f"{slug}.zip"

    thumb_path = ensure_task_thumbnail(
        task_id, video_path, timeline_id=str(timeline["id"]) if timeline else ""
    )
    md_text = build_export_markdown(meta, slug=slug, has_thumbnail=thumb_path is not None)

    fd, tmp_name = tempfile.mkstemp(prefix="mppm-export-", suffix=".zip")
    os.close(fd)
    zip_path = Path(tmp_name)
    try:
        with zipfile.ZipFile(zip_path, mode="w", allowZip64=True) as zf:
            zf.write(video_path, arcname=f"{slug}.mp4", compress_type=zipfile.ZIP_STORED)
            if thumb_path is not None and thumb_path.is_file():
                zf.write(thumb_path, arcname=THUMBNAIL_FILENAME, compress_type=zipfile.ZIP_STORED)
            zf.writestr("metadata.md", md_text.encode("utf-8"), compress_type=zipfile.ZIP_DEFLATED)
    except Exception:
        zip_path.unlink(missing_ok=True)
        raise
    return zip_path, zip_filename
