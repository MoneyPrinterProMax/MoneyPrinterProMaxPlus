"""Routes for multi-track Canvas Timelines, continuity checks, renders, and local media ops."""

from __future__ import annotations

import os
import subprocess
import tempfile
import uuid
from pathlib import Path
from typing import Any
from urllib.parse import quote

from fastapi import APIRouter, File, Query, UploadFile
from fastapi.responses import FileResponse, RedirectResponse
import anyio
from pydantic import BaseModel, Field

from app import desktop_storage
from app.services import bgm as bgm_service
from app.utils import utils
from studio.backend import animal_cover, cloud_concat, continuity, export_bundle, flow_bridge, flow_generator, job_runner, project_store, r2_storage, timeline_renderer, timeline_store
from studio.backend.errors import StudioHttpError
from studio.backend.routers import worker as worker_router

router = APIRouter()

# shortcut: bounded in-memory file-stat cache so GET /media/library avoids repeated ffprobe spawns
_PROBE_CACHE: dict[tuple[str, int, int], dict[str, Any]] = {}


def _cached_probe(file_path: Path) -> dict[str, Any]:
    st = file_path.stat()
    key = (str(file_path), int(st.st_mtime_ns), int(st.st_size))
    hit = _PROBE_CACHE.get(key)
    if hit is not None:
        return hit
    probed = continuity.probe_media_file(file_path)
    if len(_PROBE_CACHE) > 512:
        _PROBE_CACHE.clear()
    _PROBE_CACHE[key] = probed
    return probed


class TimelineCreateRequest(BaseModel):
    project_id: str = Field(default="", max_length=64)
    name: str = Field(default="", max_length=80)
    aspect: str = Field(default="", max_length=16)
    resolution: str = Field(default="", max_length=16)
    target_duration_sec: int | None = Field(default=None, ge=10, le=3600)
    flash_hook_sec: float | None = Field(default=None, ge=0.0, le=1.5)
    flow_generator: str = Field(default="", max_length=64)
    flow_execution_mode: str = Field(default="", max_length=16)
    flow_ingredient_ids: list[str] | None = Field(default=None, max_length=32)
    animal_cover: dict[str, Any] | None = None
    strict_continuity: bool = True
    auto_duck_bgm: bool = True
    script: str = Field(default="", max_length=120000)
    ingredient_ids: list[str] = Field(default_factory=list, max_length=32)
    voice_name: str = Field(default="", max_length=128)
    voice_rate: float | None = Field(default=None, ge=0.5, le=2.0)
    beats: list[dict[str, Any]] = Field(default_factory=list)
    subtitle_style: dict[str, Any] | None = None
    track_muted: dict[str, bool] | None = None
    v1_clips: list[dict[str, Any]] = Field(default_factory=list)
    v2_clips: list[dict[str, Any]] = Field(default_factory=list)
    t1_items: list[dict[str, Any]] = Field(default_factory=list)
    a1_clips: list[dict[str, Any]] = Field(default_factory=list)
    a2_clips: list[dict[str, Any]] = Field(default_factory=list)


class TimelinePatchRequest(BaseModel):
    project_id: str | None = Field(default=None, max_length=64)
    name: str | None = Field(default=None, max_length=80)
    aspect: str | None = Field(default=None, max_length=16)
    resolution: str | None = Field(default=None, max_length=16)
    target_duration_sec: int | None = Field(default=None, ge=10, le=3600)
    flash_hook_sec: float | None = Field(default=None, ge=0.0, le=1.5)
    strict_continuity: bool | None = None
    auto_duck_bgm: bool | None = None
    subtitle_style: dict[str, Any] | None = None
    track_muted: dict[str, bool] | None = None
    v1_clips: list[dict[str, Any]] | None = None
    v2_clips: list[dict[str, Any]] | None = None
    t1_items: list[dict[str, Any]] | None = None
    a1_clips: list[dict[str, Any]] | None = None
    a2_clips: list[dict[str, Any]] | None = None
    flow_idea: str | None = Field(default=None, max_length=120000)
    flow_voice_name: str | None = Field(default=None, max_length=128)
    flow_generator: str | None = Field(default=None, max_length=64)
    flow_execution_mode: str | None = Field(default=None, max_length=16)
    flow_ingredient_ids: list[str] | None = Field(default=None, max_length=32)
    flow_chat_messages: list[dict[str, Any]] | None = None
    muse_script_session: dict[str, Any] | None = None
    animal_cover: dict[str, Any] | None = None
    flow_slots: list[dict[str, Any]] | None = None
    ops: list[dict[str, Any]] | None = None


class FlowGenerateRequest(BaseModel):
    generator: str = Field(default="", max_length=64)
    execution_mode: str = Field(default="", max_length=16)
    slot_indices: list[int] | None = None
    force_regenerate: bool = False
    wait: bool = False
    auto_synthesize_tts: bool = True
    auto_export_video: bool | None = None


class FlowStoryboardRequest(BaseModel):
    idea: str = Field(default="", max_length=120000)
    scene_count: int = Field(default=6, ge=0, le=80)
    voice_name: str = Field(default="", max_length=128)
    voice_rate: float | None = Field(default=None, ge=0.5, le=2.0)
    ingredient_ids: list[str] = Field(default_factory=list, max_length=32)
    slots: list[dict[str, Any]] | None = None
    auto_synthesize_tts: bool = True
    use_llm: bool = True


class FlowSyncRequest(BaseModel):
    pace_mode: str = Field(default="smart_fit", max_length=16)
    auto_harmonize: bool = True
    clip_audio_volume: float | None = Field(default=None, ge=0.0, le=2.0)
    auto_synthesize_tts: bool = True


class FlowSwapTakeRequest(BaseModel):
    slot_index: int = Field(ge=1, le=99)
    filename: str = Field(min_length=1, max_length=256)
    auto_synthesize_tts: bool = True


class TimelineAuditRequest(BaseModel):
    force_extract: bool = True


class TimelineSynthesizeBeatsRequest(BaseModel):
    beat_ids: list[str] | None = None
    voice_name: str = Field(default="", max_length=128)
    voice_rate: float | None = Field(default=None, ge=0.5, le=2.0)
    sync_v1_duration: bool = True
    sync_t1_subtitle: bool = True


class TimelineRenderRequest(BaseModel):
    quality: str = Field(default="final", max_length=16)
    force_bypass_continuity: bool = False
    render_target: str = Field(default="auto", max_length=24)
    wait: bool = False


class MediaManageRequest(BaseModel):
    action: str = Field(min_length=1, max_length=32)
    filename: str = Field(min_length=1, max_length=256)
    start_sec: float = Field(default=0.0, ge=0.0)
    end_sec: float | None = Field(default=None, gt=0.0)
    at_sec: float = Field(default=0.5, ge=0.0)
    output_name: str = Field(default="", max_length=128)
    ingredient_id: str = Field(default="", max_length=64)
    stage_label: str = Field(default="", max_length=60)


@router.get("/timelines")
def get_timelines(project_id: str = Query(default="")) -> dict[str, Any]:
    """List saved Canvas timelines filtered optionally by project_id."""
    return {"timelines": timeline_store.list_timelines(project_id=project_id)}


@router.post("/timelines")
def post_timeline(body: TimelineCreateRequest) -> dict[str, Any]:
    """Create a multi-track timeline sequence."""
    tl = timeline_store.create_timeline(body.model_dump())
    return {"timeline": tl}


@router.get("/timelines/flow/generators")
def get_flow_generators_route() -> dict[str, Any]:
    """List video generation engines available for Flow Scene Nodes and API key readiness."""
    return {"generators": flow_generator.list_flow_generators()}


@router.get("/timelines/{timeline_id}")
def get_timeline(
    timeline_id: str, audit: bool = Query(default=True)
) -> dict[str, Any]:
    """Return full Timeline track state, layout timing, and Continuity audit."""
    return {"timeline": timeline_store.get_timeline(timeline_id, run_audit=audit)}


@router.patch("/timelines/{timeline_id}")
def patch_timeline(timeline_id: str, body: TimelinePatchRequest) -> dict[str, Any]:
    """Update Timeline tracks/settings or apply granular editing ops."""
    updated = timeline_store.update_timeline(
        timeline_id, body.model_dump(exclude_unset=True)
    )
    return {"timeline": updated}


@router.delete("/timelines/{timeline_id}")
def remove_timeline(timeline_id: str) -> dict[str, Any]:
    """Delete a Timeline sequence and its cached frames."""
    return timeline_store.delete_timeline(timeline_id)


@router.post("/timelines/{timeline_id}/audit")
def audit_timeline(
    timeline_id: str, body: TimelineAuditRequest | None = None
) -> dict[str, Any]:
    """Extract boundary frames and return the 4-layer seam continuity report."""
    tl = timeline_store.get_timeline(timeline_id, run_audit=False)
    report = continuity.audit_timeline_continuity(
        tl, force_extract=bool(body.force_extract if body else True)
    )
    return {"timeline_id": timeline_id, "continuity": report}


@router.post("/timelines/{timeline_id}/harmonize")
def harmonize_timeline_route(timeline_id: str) -> dict[str, Any]:
    """Apply auto color/exposure matching + smooth xfade across mismatched boundaries."""
    updated = timeline_store.harmonize_timeline(timeline_id)
    return {"timeline": updated, "continuity": updated.get("continuity")}


@router.post("/timelines/{timeline_id}/beats/synthesize")
def synthesize_timeline_beats_route(
    timeline_id: str, body: TimelineSynthesizeBeatsRequest | None = None
) -> dict[str, Any]:
    """Synthesize per-beat TTS voiceovers on track A1 and align V1/T1."""
    req = body or TimelineSynthesizeBeatsRequest()
    updated = timeline_store.synthesize_timeline_beats(
        timeline_id,
        beat_ids=req.beat_ids,
        voice_name=req.voice_name,
        voice_rate=req.voice_rate,
        sync_v1_duration=req.sync_v1_duration,
        sync_t1_subtitle=req.sync_t1_subtitle,
    )
    return {"timeline": updated}


def _timeline_needs_full_renderer(tl: dict[str, Any]) -> bool:
    if tl.get("t1_items") or tl.get("v2_clips") or tl.get("a1_clips") or tl.get("a2_clips"):
        return True
    if bool((tl.get("track_muted") or {}).get("v1")):
        return True
    for clip in tl.get("v1_clips") or []:
        if not isinstance(clip, dict):
            continue
        is_img = bool(clip.get("is_image")) or str(clip.get("media_kind") or "") == "image"
        if abs(float(clip.get("speed") if clip.get("speed") is not None else 1.0) - 1.0) > 1e-3:
            return True
        if not is_img and abs(float(clip.get("volume") if clip.get("volume") is not None else 1.0) - 1.0) > 1e-3:
            return True
        if str(clip.get("transition_in") or "none").lower() == "xfade":
            return True
        if str(clip.get("fit_mode") or "cover").lower() != "cover":
            return True
        if bool(clip.get("auto_color_match")):
            return True
        if is_img and str(clip.get("motion") or "none").lower() != "none":
            return True
        adj = clip.get("color_adjust") or {}
        if isinstance(adj, dict) and (
            abs(float(adj.get("brightness") or 0.0)) > 1e-3
            or abs(float(adj.get("contrast") if adj.get("contrast") is not None else 1.0) - 1.0) > 1e-3
            or abs(float(adj.get("red_shift") or 0.0)) > 1e-3
            or abs(float(adj.get("blue_shift") or 0.0)) > 1e-3
        ):
            return True
    return False


def _ensure_ready_v1_clips(timeline_id: str) -> dict[str, Any]:
    tl = timeline_store.get_timeline(timeline_id, run_audit=False)
    if not tl.get("v1_clips") and any(
        isinstance(s, dict) and (s.get("selected_file") or (s.get("matched_files") or []))
        for s in (tl.get("flow_slots") or [])
    ):
        flow_bridge.sync_flow_inbox(timeline_id, pace_mode="smart_fit", auto_harmonize=True)
        tl = timeline_store.get_timeline(timeline_id, run_audit=False)
    return tl


@router.post("/timelines/{timeline_id}/render")
def render_timeline_route(
    timeline_id: str, body: TimelineRenderRequest | None = None
) -> dict[str, Any]:
    """Compile and render multi-track Timeline via local FFmpeg, VPS cloud_fast concat, or Windows Worker queue."""
    req = body or TimelineRenderRequest()
    target = str(req.render_target or "auto").strip().lower()
    tl = _ensure_ready_v1_clips(timeline_id)
    if target == "cloud_fast":
        return cloud_concat.start_cloud_fast_concat(
            timeline_id,
            quality=req.quality,
            force_bypass_continuity=req.force_bypass_continuity,
            wait=req.wait,
        )
    if target == "windows_worker":
        return worker_router.enqueue_worker_job(
            job_type="timeline_render",
            timeline_id=timeline_id,
            payload={
                "quality": req.quality,
                "force_bypass_continuity": req.force_bypass_continuity,
            },
            subject=str(tl.get("name") or "Render Timeline"),
            project_id=str(tl.get("project_id") or "default"),
            aspect=str(tl.get("aspect") or "9:16"),
        )
    if target == "auto" and os.environ.get("STUDIO_ROLE", "standalone").strip().lower() == "gateway":
        if not _timeline_needs_full_renderer(tl):
            return cloud_concat.start_cloud_fast_concat(
                timeline_id,
                quality=req.quality,
                force_bypass_continuity=req.force_bypass_continuity,
                wait=req.wait,
            )
    return timeline_renderer.start_timeline_render(
        timeline_id,
        quality=req.quality,
        force_bypass_continuity=req.force_bypass_continuity,
        wait=req.wait,
    )


@router.get("/timelines/media/{timeline_id}/{bucket}/{filename}")
def get_timeline_media(
    timeline_id: str,
    bucket: str,
    filename: str,
    download: bool = Query(default=False),
) -> Any:
    """Serve Timeline media (307 to R2 for non-download reads; same-origin attachment on ?download=1)."""
    if not download and bucket in {"frames", "media", "inbox", "end_frames", "cover_refs"} and r2_storage.is_r2_enabled():
        r2_key = r2_storage.build_r2_key("timeline", timeline_id, filename, bucket=bucket)
        r2_url = r2_storage.presign_read_url(r2_key)
        if r2_url:
            return RedirectResponse(url=r2_url, status_code=307, headers={"Cache-Control": "private, max-age=300"})
    target = continuity.resolve_timeline_media_file(timeline_id, bucket, filename)
    if download:
        return FileResponse(
            target,
            filename=target.name,
            content_disposition_type="attachment",
            headers={"Cache-Control": "private, no-cache"},
        )
    return FileResponse(target, headers={"Cache-Control": "private, max-age=3600"})


_MAX_FLOW_UPLOAD_BYTES = 512 * 1024 * 1024


@router.post("/timelines/{timeline_id}/flow/storyboard")
def create_flow_storyboard_route(
    timeline_id: str, body: FlowStoryboardRequest
) -> dict[str, Any]:
    """Generate Google Flow slots, copy-ready Veo prompts, measured TTS beats, and SHOTLIST.md."""
    return flow_bridge.generate_flow_storyboard(
        timeline_id,
        idea=body.idea,
        scene_count=body.scene_count,
        voice_name=body.voice_name,
        voice_rate=body.voice_rate,
        ingredient_ids=body.ingredient_ids,
        slots_override=body.slots,
        auto_synthesize_tts=body.auto_synthesize_tts,
        use_llm=body.use_llm,
    )


@router.post("/timelines/{timeline_id}/flow/inbox/upload")
async def upload_flow_inbox_files_route(
    timeline_id: str,
    files: list[UploadFile] = File(...),
    slot_index: int | None = Query(default=None, ge=1, le=99),
    auto_sync: bool = Query(default=True),
    auto_synthesize_tts: bool = Query(default=True),
    async_sync: bool = Query(default=False),
) -> dict[str, Any]:
    """Batch-upload Google Flow MP4/image/audio clips into timelines/<id>/inbox/ keeping or auto-assigning numbered names."""
    tl = timeline_store.get_timeline(timeline_id, run_audit=False)
    inbox_dir = flow_bridge.flow_inbox_dir(timeline_id, create=True)
    uploaded_names: list[str] = []

    for upload in files:
        safe_name = flow_bridge.sanitize_inbox_filename(upload.filename or "")
        if slot_index is not None:
            stem = Path(safe_name).stem
            ext = Path(safe_name).suffix.lower()
            dest_path = flow_bridge.reserve_slot_take_path(inbox_dir, slot_index, stem, ext)
            safe_name = dest_path.name
        else:
            dest_path = (inbox_dir / safe_name).resolve()
        if not dest_path.is_relative_to(inbox_dir):
            raise StudioHttpError(400, "Tên tệp đích không hợp lệ", "INVALID_FILENAME")

        fd, tmp_name = tempfile.mkstemp(prefix=".flow-", suffix=".tmp", dir=str(inbox_dir))
        tmp_path = Path(tmp_name)
        written = 0
        try:
            with os.fdopen(fd, "wb") as handle:
                while True:
                    chunk = await upload.read(1024 * 1024)
                    if not chunk:
                        break
                    written += len(chunk)
                    if written > _MAX_FLOW_UPLOAD_BYTES:
                        raise StudioHttpError(
                            413, "Tệp vượt quá giới hạn 512 MiB", "UPLOAD_TOO_LARGE"
                        )
                    handle.write(chunk)
                handle.flush()
                os.fsync(handle.fileno())
            if written <= 0:
                raise StudioHttpError(400, f"Tệp '{safe_name}' bị rỗng", "EMPTY_UPLOAD")
            os.replace(tmp_path, dest_path)
            if r2_storage.is_r2_enabled():
                r2_key = r2_storage.build_r2_key("timeline", timeline_id, safe_name, bucket="inbox")
                r2_storage.upload_file(dest_path, r2_key, category="timeline", entity_id=timeline_id)
            uploaded_names.append(safe_name)
            if slot_index is not None:
                with timeline_store._timeline_lock(timeline_id):
                    cur_tl = timeline_store._read_timeline_locked(timeline_id)
                    for item in cur_tl["flow_slots"]:
                        if int(item["slot_index"]) == int(slot_index):
                            item["selected_file"] = safe_name
                            break
                    timeline_store._write_timeline_locked(timeline_id, cur_tl)
        except Exception:
            tmp_path.unlink(missing_ok=True)
            raise
        finally:
            await upload.close()

    if auto_sync:
        if async_sync:
            sync_job = job_runner.submit_or_attach_job(
                action_type="flow_sync",
                scope_type="timeline",
                scope_id=timeline_id,
                label=f"Đồng bộ {tl.get('name') or 'video'}",
                payload={"timeline_id": timeline_id, "auto_synthesize_tts": auto_synthesize_tts},
                fn=lambda: flow_bridge.sync_flow_inbox(
                    timeline_id,
                    pace_mode="smart_fit",
                    auto_harmonize=True,
                    auto_synthesize_tts=auto_synthesize_tts,
                ),
                notify_category="flow_storyboard_tts",
                notify_url=f"/?tab=projects&project={tl.get('project_id') or 'default'}&video={timeline_id}",
            )
            return {
                "timeline_id": timeline_id,
                "uploaded_files": uploaded_names,
                "sync_job": sync_job,
            }
        synced = await anyio.to_thread.run_sync(
            lambda: flow_bridge.sync_flow_inbox(
                timeline_id,
                pace_mode="smart_fit",
                auto_harmonize=True,
                auto_synthesize_tts=auto_synthesize_tts,
            )
        )
        return {**synced, "uploaded_files": uploaded_names}
    return {"timeline_id": timeline_id, "uploaded_files": uploaded_names, "inbox_dir": str(inbox_dir)}


@router.post("/timelines/{timeline_id}/flow/generate")
def generate_flow_scenes_route(timeline_id: str, body: FlowGenerateRequest) -> dict[str, Any]:
    """Generate Scene Node videos using selected engine in parallel or chained End-Frame mode."""
    return flow_generator.start_flow_generation(
        timeline_id,
        generator=body.generator,
        execution_mode=body.execution_mode,
        slot_indices=body.slot_indices,
        force_regenerate=body.force_regenerate,
        wait=body.wait,
        auto_synthesize_tts=body.auto_synthesize_tts,
        auto_export_video=body.auto_export_video,
    )


@router.post("/timelines/{timeline_id}/flow/cancel")
def cancel_flow_scenes_route(timeline_id: str) -> dict[str, Any]:
    """Cancel an active Scene Node generation run."""
    return flow_generator.cancel_flow_generation(timeline_id)


@router.post("/timelines/{timeline_id}/flow/sync")
def sync_flow_inbox_route(
    timeline_id: str, body: FlowSyncRequest | None = None
) -> dict[str, Any]:
    """Scan Flow Inbox, extract End-Frames for Flow relay, and auto-assemble Timeline tracks."""
    req = body or FlowSyncRequest()
    return flow_bridge.sync_flow_inbox(
        timeline_id,
        pace_mode=req.pace_mode,
        auto_harmonize=req.auto_harmonize,
        clip_audio_volume=req.clip_audio_volume,
        auto_synthesize_tts=req.auto_synthesize_tts,
    )


@router.post("/timelines/{timeline_id}/flow/swap-take")
def swap_flow_take_route(
    timeline_id: str, body: FlowSwapTakeRequest
) -> dict[str, Any]:
    """Switch a Flow storyboard slot to an alternate uploaded/saved take."""
    return flow_bridge.swap_flow_slot_take(
        timeline_id,
        slot_index=body.slot_index,
        filename=body.filename,
        auto_synthesize_tts=body.auto_synthesize_tts,
    )


@router.post("/timelines/{timeline_id}/flow/open-inbox")
def open_flow_inbox_route(timeline_id: str) -> dict[str, Any]:
    """Create and open the timeline Flow Inbox directory in Windows Explorer when running locally."""
    tl = timeline_store.get_timeline(timeline_id, run_audit=False)
    inbox_dir = flow_bridge.flow_inbox_dir(timeline_id, create=True)
    flow_bridge.write_flow_shotlist_markdown(tl, inbox_dir)
    if os.environ.get("STUDIO_REMOTE_MODE", "").strip() == "1":
        raise StudioHttpError(
            403,
            "Không hỗ trợ mở thư mục trực tiếp khi chạy máy chủ từ xa",
            "REMOTE_UNSUPPORTED",
        )
    opened = desktop_storage.open_directory(inbox_dir)
    return {"opened": bool(opened), "inbox_dir": str(inbox_dir)}


@router.get("/media/library")
def get_media_library() -> dict[str, Any]:
    """List local materials and BGM files with duration/dimensions and stream URLs."""
    local_dir = Path(utils.storage_dir("local_videos", create=True)).resolve()
    local_items: list[dict[str, Any]] = []
    if local_dir.is_dir():
        for entry in sorted(local_dir.iterdir(), key=lambda p: p.stat().st_mtime, reverse=True):
            if not entry.is_file() or entry.name.startswith("."):
                continue
            ext = entry.suffix.lower()
            if ext not in continuity.IMAGE_EXTENSIONS and ext not in continuity.VIDEO_EXTENSIONS and ext not in continuity.AUDIO_EXTENSIONS:
                continue
            try:
                probed = _cached_probe(entry)
                size = entry.stat().st_size
            except Exception:
                continue
            local_items.append(
                {
                    "name": entry.name,
                    "file": entry.name,
                    "size": int(size),
                    "media_kind": probed["media_kind"],
                    "is_image": probed["is_image"],
                    "duration": probed["duration"],
                    "width": probed["width"],
                    "height": probed["height"],
                    "stream_url": f"/api/studio/media/stream/local_material/{quote(entry.name, safe='')}",
                }
            )

    bgm_items: list[dict[str, Any]] = []
    for raw_bgm in bgm_service.list_bgm_files():
        p = Path(raw_bgm).resolve()
        if not p.is_file():
            continue
        try:
            probed = _cached_probe(p)
            size = p.stat().st_size
        except Exception:
            probed = {"duration": 30.0}
            size = p.stat().st_size if p.is_file() else 0
        bgm_items.append(
            {
                "name": p.name,
                "file": p.name,
                "size": int(size),
                "duration": probed.get("duration", 30.0),
                "stream_url": f"/api/studio/media/stream/bgm/{quote(p.name, safe='')}",
            }
        )

    return {"local_materials": local_items, "bgm_files": bgm_items}


@router.get("/media/stream/{kind}/{filename}")
def stream_media_file(kind: str, filename: str) -> FileResponse:
    """Safely stream local_material or bgm files for Canvas HTML5 preview players."""
    if kind not in {"local_material", "bgm"}:
        raise StudioHttpError(404, "Không tìm thấy loại tệp", "MEDIA_NOT_FOUND")
    target, _ = continuity.resolve_clip_source_path(
        {"source_type": kind, "filename": filename}
    )
    return FileResponse(target, headers={"Cache-Control": "private, max-age=3600"})


@router.post("/media/manage")
def manage_local_media(body: MediaManageRequest) -> dict[str, Any]:
    """Inspect, trim, extract frame, or delete a file in storage/local_videos."""
    action = body.action.strip().lower()
    src_path, media_kind = continuity.resolve_clip_source_path(
        {"source_type": "local_material", "filename": body.filename}
    )
    local_dir = Path(utils.storage_dir("local_videos", create=True)).resolve()

    if action == "inspect":
        probed = _cached_probe(src_path)
        return {
            "action": "inspect",
            "filename": src_path.name,
            "size": src_path.stat().st_size,
            "stream_url": f"/api/studio/media/stream/local_material/{quote(src_path.name, safe='')}",
            **probed,
        }

    if action == "delete":
        src_path.unlink(missing_ok=True)
        if r2_storage.is_r2_enabled():
            r2_storage.delete_object(r2_storage.build_r2_key("material", "local_videos", src_path.name))
        return {"action": "delete", "deleted_file": src_path.name}

    ffmpeg_bin = utils.get_ffmpeg_binary()
    if not ffmpeg_bin:
        raise StudioHttpError(500, "Thiếu FFmpeg để xử lý media", "FFMPEG_MISSING")

    if action == "trim":
        if media_kind == "image":
            raise StudioHttpError(400, "Không thể cắt thời lượng trên tệp ảnh", "INVALID_MEDIA_OP")
        probed = _cached_probe(src_path)
        end_sec = float(body.end_sec or probed["duration"])
        if end_sec <= body.start_sec + 0.15:
            raise StudioHttpError(400, "Khoảng thời gian cắt quá ngắn", "INVALID_TRIM_RANGE")
        raw_out = Path(body.output_name.strip() or f"{src_path.stem}_trim_{uuid.uuid4().hex[:6]}.mp4").name
        if not raw_out.lower().endswith(".mp4"):
            raw_out = f"{Path(raw_out).stem}.mp4"
        safe_out = continuity.validate_safe_id(raw_out, "output_name")
        dest = (local_dir / safe_out).resolve()
        if not dest.is_relative_to(local_dir):
            raise StudioHttpError(400, "Tên tệp đích không hợp lệ", "INVALID_FILENAME")
        proc = subprocess.run(
            [
                ffmpeg_bin,
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-ss",
                f"{body.start_sec:.3f}",
                "-t",
                f"{end_sec - body.start_sec:.3f}",
                "-i",
                str(src_path),
                "-c:v",
                "libx264",
                "-preset",
                "veryfast",
                "-crf",
                "20",
                "-c:a",
                "aac",
                "-movflags",
                "+faststart",
                str(dest),
            ],
            timeout=120,
            **continuity.subprocess_hidden_kwargs(),
        )
        if proc.returncode != 0 or not dest.is_file():
            raise StudioHttpError(500, f"Cắt video thất bại: {(proc.stderr or '')[:240]}", "MEDIA_OP_FAILED")
        if r2_storage.is_r2_enabled():
            r2_storage.upload_file(
                dest,
                r2_storage.build_r2_key("material", "local_videos", dest.name),
                category="material",
                entity_id="local_videos",
            )
        out_probe = continuity.probe_media_file(dest)
        return {
            "action": "trim",
            "stored_file": dest.name,
            "stream_url": f"/api/studio/media/stream/local_material/{quote(dest.name, safe='')}",
            **out_probe,
        }

    if action == "extract_frame":
        raw_out = Path(body.output_name.strip() or f"{src_path.stem}_frame_{uuid.uuid4().hex[:6]}.jpg").name
        if Path(raw_out).suffix.lower() not in continuity.IMAGE_EXTENSIONS:
            raw_out = f"{Path(raw_out).stem}.jpg"
        safe_out = continuity.validate_safe_id(raw_out, "output_name")
        dest = (local_dir / safe_out).resolve()
        if not dest.is_relative_to(local_dir):
            raise StudioHttpError(400, "Tên tệp đích không hợp lệ", "INVALID_FILENAME")
        proc = subprocess.run(
            [
                ffmpeg_bin,
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-ss",
                f"{body.at_sec:.3f}",
                "-i",
                str(src_path),
                "-frames:v",
                "1",
                str(dest),
            ],
            timeout=30,
            **continuity.subprocess_hidden_kwargs(),
        )
        if proc.returncode != 0 or not dest.is_file():
            raise StudioHttpError(500, f"Trích khung hình thất bại: {(proc.stderr or '')[:240]}", "MEDIA_OP_FAILED")
        if r2_storage.is_r2_enabled():
            r2_storage.upload_file(
                dest,
                r2_storage.build_r2_key("material", "local_videos", dest.name),
                category="material",
                entity_id="local_videos",
            )

        ing_result = None
        if body.ingredient_id.strip():
            ing_result = project_store.add_ingredient_reference_asset(
                body.ingredient_id.strip(),
                dest.name,
                dest.read_bytes(),
                stage_label=body.stage_label or f"Frame {body.at_sec:.1f}s",
                make_primary=False,
            )
        return {
            "action": "extract_frame",
            "stored_file": dest.name,
            "stream_url": f"/api/studio/media/stream/local_material/{quote(dest.name, safe='')}",
            "ingredient": ing_result["ingredient"] if ing_result else None,
            "asset": ing_result["asset"] if ing_result else None,
        }

    raise StudioHttpError(400, f"Thao tác không hỗ trợ: {action}", "INVALID_MEDIA_ACTION")


_MAX_THUMBNAIL_UPLOAD_BYTES = 32 * 1024 * 1024


@router.post("/timelines/{timeline_id}/thumbnail/upload")
async def upload_timeline_thumbnail_route(
    timeline_id: str,
    file: UploadFile = File(...),
    task_id: str = Query(default="", max_length=128),
) -> dict[str, Any]:
    """Upload and normalize a dedicated cover thumbnail without altering Flow scene slots."""
    chunks: list[bytes] = []
    total = 0
    try:
        while True:
            chunk = await file.read(1024 * 1024)
            if not chunk:
                break
            total += len(chunk)
            if total > _MAX_THUMBNAIL_UPLOAD_BYTES:
                raise StudioHttpError(413, "Ảnh bìa vượt quá giới hạn 32 MiB", "UPLOAD_TOO_LARGE")
            chunks.append(chunk)
    finally:
        await file.close()
    raw_bytes = b"".join(chunks)
    return await anyio.to_thread.run_sync(
        lambda: export_bundle.save_timeline_custom_thumbnail(
            timeline_id, raw_bytes, task_id=task_id
        )
    )


class AnimalCoverImportUrlRequest(BaseModel):
    url: str = Field(..., min_length=8, max_length=2048)
    animal_subject: str | None = Field(default=None, max_length=240)
    animal_style: str | None = Field(default=None, max_length=32)
    audio_mode: str | None = Field(default=None, max_length=32)
    cover_mode: str | None = Field(default=None, max_length=32)


@router.post("/timelines/{timeline_id}/animal-cover/upload")
async def upload_animal_cover_video_route(
    timeline_id: str,
    file: UploadFile = File(...),
    animal_subject: str | None = Query(default=None, max_length=240),
    animal_style: str | None = Query(default=None, max_length=32),
    audio_mode: str | None = Query(default=None, max_length=32),
    cover_mode: str | None = Query(default=None, max_length=32),
) -> dict[str, Any]:
    """Upload a reference human comedy video for Animal Cover remaking."""
    chunks: list[bytes] = []
    total = 0
    try:
        while True:
            chunk = await file.read(1024 * 1024)
            if not chunk:
                break
            total += len(chunk)
            if total > animal_cover.MAX_UPLOAD_BYTES:
                raise StudioHttpError(413, "Video gốc vượt quá giới hạn 120 MiB", "UPLOAD_TOO_LARGE")
            chunks.append(chunk)
    finally:
        await file.close()
    raw_bytes = b"".join(chunks)
    fname = str(file.filename or "source_ref.mp4")
    return await anyio.to_thread.run_sync(
        lambda: animal_cover.save_reference_video_bytes(
            timeline_id,
            fname,
            raw_bytes,
            animal_subject=animal_subject,
            animal_style=animal_style,
            audio_mode=audio_mode,
            cover_mode=cover_mode,
        )
    )


@router.post("/timelines/{timeline_id}/animal-cover/import-url")
async def import_animal_cover_url_route(
    timeline_id: str,
    body: AnimalCoverImportUrlRequest,
) -> dict[str, Any]:
    """Import a reference comedy clip from a direct video URL or YouTube/TikTok (via yt-dlp)."""
    return await anyio.to_thread.run_sync(
        lambda: animal_cover.import_reference_video_url(
            timeline_id,
            body.url,
            animal_subject=body.animal_subject,
            animal_style=body.animal_style,
            audio_mode=body.audio_mode,
            cover_mode=body.cover_mode,
        )
    )
