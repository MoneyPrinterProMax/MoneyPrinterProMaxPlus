"""Lightweight FFmpeg fast concatenation on VPS Gateway for pre-voiced API/Flow clips."""

from __future__ import annotations

import shutil
import subprocess
import threading
import uuid
from pathlib import Path
from typing import Any

from app.services import state as sm
from app.utils import utils
from studio.backend import (
    continuity,
    export_bundle,
    project_store,
    r2_storage,
    social_publishers,
    timeline_store,
)
from studio.backend.errors import StudioHttpError
from studio.backend.log_buffer import log_buffer

# Keep at most 1 cloud FFmpeg concat running concurrently on small VPS hosts.
_CLOUD_CONCAT_SEM = threading.BoundedSemaphore(1)

_TARGET_SIZES: dict[str, dict[str, tuple[int, int]]] = {
    "720p": {"9:16": (720, 1280), "16:9": (1280, 720), "1:1": (720, 720)},
    "1080p": {"9:16": (1080, 1920), "16:9": (1920, 1080), "1:1": (1080, 1080)},
    "4k": {"9:16": (2160, 3840), "16:9": (3840, 2160), "1:1": (2160, 2160)},
}


def _run_cloud_concat(timeline_id: str, task_id: str, quality: str) -> dict[str, Any]:
    ffmpeg_bin = utils.get_ffmpeg_binary()
    if not ffmpeg_bin or (ffmpeg_bin != "ffmpeg" and not Path(ffmpeg_bin).is_file()):
        raise StudioHttpError(500, "Thiếu FFmpeg để ghép video", "FFMPEG_MISSING")

    tl = timeline_store.get_timeline(timeline_id, run_audit=False)
    v1_clips = list(tl.get("v1_clips") or [])
    if not v1_clips:
        raise StudioHttpError(400, "Timeline chưa có clip nào ở Track V1", "EMPTY_TIMELINE")

    task_dir = (Path(utils.task_dir()).resolve() / task_id).resolve()
    task_dir.mkdir(parents=True, exist_ok=True)
    out_filename = "preview-1.mp4" if quality == "preview" else "final-1.mp4"
    out_path = task_dir / out_filename

    res_key = "720p" if quality == "preview" else str(tl.get("resolution") or "1080p").lower()
    if res_key not in _TARGET_SIZES:
        res_key = "1080p"
    w, h = _TARGET_SIZES[res_key].get(str(tl.get("aspect") or "9:16"), (1080, 1920))

    track_muted = tl.get("track_muted") or {}
    v1_muted = bool(track_muted.get("v1"))

    with _CLOUD_CONCAT_SEM:
        log_buffer.append(task_id, "INFO", f"Bắt đầu ghép nhanh Cloud ({len(v1_clips)} cảnh)...")
        sm.state.update_task(task_id, state=4, progress=25)

        seg_paths: list[Path] = []
        concat_txt = task_dir / "concat.txt"
        try:
            for idx, clip in enumerate(v1_clips):
                src_path, media_kind = continuity.resolve_clip_source_path(clip, timeline_id=timeline_id)
                seg_path = task_dir / f"seg_{idx:03d}.mp4"
                seg_paths.append(seg_path)
                if media_kind == "image":
                    dur = max(0.25, float(clip.get("trim_end") or 4.5) - float(clip.get("trim_start") or 0.0))
                    cmd = [
                        ffmpeg_bin,
                        "-y",
                        "-hide_banner",
                        "-loglevel",
                        "error",
                        "-loop",
                        "1",
                        "-t",
                        f"{dur:.3f}",
                        "-i",
                        str(src_path),
                        "-f",
                        "lavfi",
                        "-t",
                        f"{dur:.3f}",
                        "-i",
                        "anullsrc=channel_layout=stereo:sample_rate=44100",
                        "-vf",
                        f"scale={w}:{h}:force_original_aspect_ratio=increase,crop={w}:{h},fps=30,format=yuv420p",
                        "-c:v",
                        "libx264",
                        "-preset",
                        "veryfast",
                        "-crf",
                        "21",
                        "-c:a",
                        "aac",
                        "-shortest",
                        str(seg_path),
                    ]
                else:
                    probed = continuity.probe_media_file(src_path)
                    has_audio = bool(probed.get("has_audio"))
                    raw_vol = clip.get("volume")
                    eff_vol = 0.0 if v1_muted else max(0.0, min(2.0, float(1.0 if raw_vol is None else raw_vol)))
                    use_real_audio = has_audio and eff_vol > 1e-3
                    trim_s = float(clip.get("trim_start") or 0.0)
                    trim_e = float(clip.get("trim_end") or probed.get("duration") or 5.0)
                    dur = max(0.25, trim_e - trim_s)
                    cmd = [
                        ffmpeg_bin,
                        "-y",
                        "-hide_banner",
                        "-loglevel",
                        "error",
                        "-ss",
                        f"{trim_s:.3f}",
                        "-t",
                        f"{dur:.3f}",
                        "-i",
                        str(src_path),
                    ]
                    if not use_real_audio:
                        cmd.extend(
                            [
                                "-f",
                                "lavfi",
                                "-t",
                                f"{dur:.3f}",
                                "-i",
                                "anullsrc=channel_layout=stereo:sample_rate=44100",
                                "-map",
                                "0:v:0",
                                "-map",
                                "1:a:0",
                            ]
                        )
                    elif abs(eff_vol - 1.0) > 1e-3:
                        cmd.extend(["-af", f"volume={eff_vol:.3f}"])
                    cmd.extend(
                        [
                            "-vf",
                            f"scale={w}:{h}:force_original_aspect_ratio=increase,crop={w}:{h},fps=30,format=yuv420p",
                            "-c:v",
                            "libx264",
                            "-preset",
                            "veryfast",
                            "-crf",
                            "21",
                            "-c:a",
                            "aac",
                            "-ar",
                            "44100",
                            "-ac",
                            "2",
                            "-shortest",
                            str(seg_path),
                        ]
                    )
                proc = subprocess.run(cmd, timeout=300, **continuity.subprocess_hidden_kwargs())
                if proc.returncode != 0 or not seg_path.is_file():
                    err = (proc.stderr or proc.stdout or "ffmpeg normalize failed")[:300]
                    raise StudioHttpError(500, f"Chuẩn hóa cảnh {idx + 1} thất bại: {err}", "CLOUD_CONCAT_FAILED")
                pct = 25 + int(55 * (idx + 1) / len(v1_clips))
                sm.state.update_task(task_id, state=4, progress=pct)

            concat_txt.write_text(
                "\n".join(f"file '{p.name}'" for p in seg_paths),
                encoding="utf-8",
            )
            proc = subprocess.run(
                [
                    ffmpeg_bin,
                    "-y",
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-f",
                    "concat",
                    "-safe",
                    "0",
                    "-i",
                    str(concat_txt),
                    "-c",
                    "copy",
                    "-movflags",
                    "+faststart",
                    str(out_path),
                ],
                timeout=300,
                **continuity.subprocess_hidden_kwargs(),
            )
            if proc.returncode != 0 or not out_path.is_file():
                err = (proc.stderr or proc.stdout or "ffmpeg concat failed")[:300]
                raise StudioHttpError(500, f"Ghép video thất bại: {err}", "CLOUD_CONCAT_FAILED")
        finally:
            for seg in seg_paths:
                seg.unlink(missing_ok=True)
            concat_txt.unlink(missing_ok=True)

    preview_name = ""
    if quality == "preview":
        tl_media = continuity.timeline_dir(timeline_id) / "media"
        tl_media.mkdir(parents=True, exist_ok=True)
        preview_name = f"preview_{uuid.uuid4().hex[:8]}.mp4"
        shutil.copy2(out_path, tl_media / preview_name)
        timeline_store.cleanup_old_timeline_previews(timeline_id, keep_filename=preview_name)

    if r2_storage.is_r2_enabled():
        r2_storage.upload_file(
            out_path,
            r2_storage.build_r2_key("task", task_id, out_filename),
            category="task",
            entity_id=task_id,
        )
        if preview_name:
            tl_media_file = continuity.timeline_dir(timeline_id) / "media" / preview_name
            if tl_media_file.is_file():
                r2_storage.upload_file(
                    tl_media_file,
                    r2_storage.build_r2_key("timeline", timeline_id, preview_name, bucket="media"),
                    category="timeline",
                    entity_id=timeline_id,
                )

    thumb_path: Path | None = None
    size_bytes = 0
    duration_sec = 0.0
    if quality == "final":
        thumb_path = export_bundle.ensure_task_thumbnail(task_id, out_path, timeline_id=timeline_id)
        size_bytes = out_path.stat().st_size if out_path.is_file() else 0
        duration_sec = social_publishers.probe_video_stream(out_path)[2]

    timeline_store.record_timeline_render_result(
        timeline_id,
        task_id=task_id,
        quality=quality,
        preview_filename=preview_name,
        video_filename=out_filename,
        thumbnail_filename=thumb_path.name if thumb_path else "",
        size_bytes=size_bytes,
        duration_sec=duration_sec,
    )
    sm.state.update_task(
        task_id,
        state=1,
        progress=100,
        videos=[str(out_path)],
        combined_videos=[str(out_path)],
        thumbnail=str(thumb_path) if thumb_path else "",
        timeline_id=timeline_id,
    )
    log_buffer.append(task_id, "INFO", f"Hoàn tất ghép nhanh Cloud: {out_filename}")
    return {
        "task_id": task_id,
        "timeline_id": timeline_id,
        "quality": quality,
        "render_target": "cloud_fast",
        "video_url": f"/tasks/{task_id}/{out_filename}",
        "thumbnail_url": f"/tasks/{task_id}/{thumb_path.name}" if thumb_path else "",
        "preview_url": (
            f"/api/studio/timelines/media/{timeline_id}/media/{preview_name}"
            if preview_name
            else f"/tasks/{task_id}/{out_filename}"
        ),
    }


def start_cloud_fast_concat(
    timeline_id: str,
    *,
    quality: str = "final",
    force_bypass_continuity: bool = False,
    wait: bool = False,
) -> dict[str, Any]:
    """Queue or run lightweight Cloud FFmpeg concat for a timeline."""
    norm_quality = "preview" if str(quality).strip().lower() == "preview" else "final"
    tl = timeline_store.get_timeline(timeline_id, run_audit=True)
    if not tl.get("v1_clips"):
        raise StudioHttpError(400, "Timeline chưa có clip nào ở Track V1", "EMPTY_TIMELINE")

    audit = tl.get("continuity") or continuity.audit_timeline_continuity(tl)
    if tl.get("strict_continuity", True) and not audit.get("strict_gate_passed", True) and not force_bypass_continuity:
        bad = [
            f"{s['from_label']}->{s['to_label']} ({s['score']}/100)"
            for s in audit.get("seams") or []
            if s.get("status") == "broken"
        ]
        raise StudioHttpError(
            409,
            f"Chặn xuất video: Còn điểm nối bị đứt mạch ({', '.join(bad)}). Hãy tự cân màu, thêm xfade hoặc sửa clip bị lệch.",
            "CONTINUITY_GATE_BLOCKED",
        )

    task_id = (
        f"tlprev-{timeline_id}-{uuid.uuid4().hex[:6]}"
        if norm_quality == "preview"
        else str(uuid.uuid4())
    )
    sm.state.update_task(
        task_id,
        state=4,
        progress=10,
        params={
            "video_subject": tl["name"] + (" (Cloud nhanh)" if norm_quality == "final" else " (Xem thử)"),
            "video_aspect": tl["aspect"],
        },
        generation_activity={"timeline_id": timeline_id, "quality": norm_quality, "target": "cloud_fast"},
    )
    project_store.link_task_to_project(
        task_id=task_id,
        project_id=tl["project_id"],
        params_snapshot={
            "video_subject": tl["name"],
            "video_aspect": tl["aspect"],
            "timeline_id": timeline_id,
        },
    )
    if norm_quality == "final":
        timeline_store.set_timeline_last_task(timeline_id, task_id)

    if wait:
        try:
            res = _run_cloud_concat(timeline_id, task_id, norm_quality)
        except Exception as exc:
            msg = getattr(exc, "message", str(exc))
            sm.state.update_task(task_id, state=-1, progress=0, error=msg, failed_stage="cloud_concat")
            log_buffer.append(task_id, "ERROR", f"Lỗi ghép nhanh Cloud: {msg}")
            raise
        return {"state": 1, "progress": 100, **res}

    def _worker() -> None:
        try:
            _run_cloud_concat(timeline_id, task_id, norm_quality)
        except Exception as exc:
            msg = getattr(exc, "message", str(exc))
            sm.state.update_task(task_id, state=-1, progress=0, error=msg, failed_stage="cloud_concat")
            log_buffer.append(task_id, "ERROR", f"Lỗi ghép nhanh Cloud: {msg}")

    threading.Thread(target=_worker, name=f"cloud-concat-{task_id[:8]}", daemon=True).start()
    return {
        "task_id": task_id,
        "timeline_id": timeline_id,
        "quality": norm_quality,
        "render_target": "cloud_fast",
        "state": 4,
        "progress": 10,
    }
