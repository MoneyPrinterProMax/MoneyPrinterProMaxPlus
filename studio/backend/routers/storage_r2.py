"""Cloudflare R2 direct presigned upload/download routes and DB storage status."""

from __future__ import annotations

import uuid
from pathlib import Path
from typing import Any

from fastapi import APIRouter
from pydantic import BaseModel, Field

from studio.backend import db, flow_bridge, job_runner, project_store, r2_storage, timeline_store
from studio.backend.errors import StudioHttpError

router = APIRouter()


class PresignUploadRequest(BaseModel):
    category: str = Field(min_length=1, max_length=32)  # timeline | ingredient | material
    entity_id: str = Field(default="", max_length=64)
    bucket: str = Field(default="inbox", max_length=32)
    filename: str = Field(min_length=1, max_length=256)
    content_type: str = Field(default="", max_length=128)
    slot_index: int | None = Field(default=None, ge=1, le=99)


class CommitUploadRequest(BaseModel):
    r2_key: str = Field(min_length=3, max_length=512)
    category: str = Field(min_length=1, max_length=32)
    entity_id: str = Field(default="", max_length=64)
    filename: str = Field(default="", max_length=256)
    content_type: str = Field(default="", max_length=128)
    slot_index: int | None = Field(default=None, ge=1, le=99)
    auto_sync: bool = True
    auto_synthesize_tts: bool = True
    async_sync: bool = False
    stage_label: str = Field(default="", max_length=60)
    make_primary: bool = False


@router.get("/storage/status")
def get_storage_status() -> dict[str, Any]:
    """Return SQLite DB health metrics and Cloudflare R2 configuration summary."""
    return {
        "database": db.db_stats(),
        "r2": r2_storage.r2_status_summary(),
    }


@router.post("/storage/presign-upload")
def create_presigned_upload(body: PresignUploadRequest) -> dict[str, Any]:
    """Issue a direct Cloudflare R2 presigned PUT URL (or local_direct hint when R2 is off)."""
    cat = body.category.strip().lower()
    raw_name = r2_storage.sanitize_storage_filename(body.filename)
    if cat == "timeline":
        timeline_store.get_timeline(body.entity_id, run_audit=False)
        safe_name = flow_bridge.sanitize_inbox_filename(raw_name)
        if body.slot_index is not None:
            inbox_dir = flow_bridge.flow_inbox_dir(body.entity_id, create=True)
            safe_name = flow_bridge.reserve_slot_take_path(
                inbox_dir, body.slot_index, Path(safe_name).stem, Path(safe_name).suffix.lower()
            ).name
        r2_key = r2_storage.build_r2_key("timeline", body.entity_id, safe_name, bucket=body.bucket)
        fallback_url = (
            f"/api/studio/timelines/{body.entity_id}/flow/inbox/upload"
            + (f"?slot_index={body.slot_index}" if body.slot_index is not None else "")
        )
    elif cat == "ingredient":
        project_store.get_ingredient(body.entity_id)
        staged_name = f"raw_{uuid.uuid4().hex[:8]}_{raw_name}"
        r2_key = r2_storage.build_r2_key("ingredient", body.entity_id, staged_name)
        fallback_url = f"/api/studio/ingredients/{body.entity_id}/assets"
    elif cat == "material":
        r2_key = r2_storage.build_r2_key("material", body.entity_id or "local_videos", raw_name)
        fallback_url = "/api/v1/musics" if body.entity_id == "bgm" else "/api/v1/video_materials"
    else:
        raise StudioHttpError(400, f"Loại upload không hỗ trợ: {body.category}", "INVALID_STORAGE_CATEGORY")

    signed = r2_storage.presign_upload(r2_key, content_type=body.content_type)
    if signed["mode"] == "local_direct":
        signed["upload_url"] = fallback_url
    return {"filename": Path(r2_key).name, **signed}


@router.post("/storage/commit-upload")
def commit_r2_upload(body: CommitUploadRequest) -> dict[str, Any]:
    """Verify an R2 PUT upload via HEAD and attach it to Flow Inbox or Ingredient metadata."""
    if not r2_storage.is_r2_enabled():
        raise StudioHttpError(503, "Chưa cấu hình Cloudflare R2", "R2_NOT_CONFIGURED")

    cat = body.category.strip().lower()
    clean_key = body.r2_key.strip().lstrip("/")
    local_dest = r2_storage.local_path_for_key(clean_key)
    fname = local_dest.name

    if cat == "timeline":
        tl_id = body.entity_id.strip()
        timeline_store.get_timeline(tl_id, run_audit=False)
        if not clean_key.startswith(f"timelines/{tl_id}/"):
            raise StudioHttpError(400, "Khóa R2 không khớp với Timeline", "INVALID_R2_KEY")
    elif cat == "ingredient":
        iid = body.entity_id.strip()
        project_store.get_ingredient(iid)
        if not clean_key.startswith(f"ingredients/{iid}/"):
            raise StudioHttpError(400, "Khóa R2 không khớp với Nguyên liệu", "INVALID_R2_KEY")
    elif cat == "material":
        sub = "bgm" if body.entity_id == "bgm" else "local_videos"
        expected_key = r2_storage.build_r2_key("material", sub, fname)
        if clean_key != expected_key:
            raise StudioHttpError(400, "Khóa R2 không khớp với Tư liệu", "INVALID_R2_KEY")
    else:
        raise StudioHttpError(400, f"Loại commit không hỗ trợ: {body.category}", "INVALID_STORAGE_CATEGORY")

    verified_size = r2_storage.verify_uploaded_object(clean_key)
    r2_storage.record_media_object(
        r2_key=clean_key,
        category=cat,
        entity_id=body.entity_id,
        filename=fname,
        mime_type=body.content_type,
        size_bytes=verified_size,
        storage_backend="r2",
    )

    if cat == "timeline":
        tl_id = body.entity_id.strip()
        r2_storage.download_to_path(clean_key, local_dest)
        if body.slot_index is not None:
            with timeline_store._timeline_lock(tl_id):
                cur_tl = timeline_store._read_timeline_locked(tl_id)
                for item in cur_tl["flow_slots"]:
                    if int(item["slot_index"]) == int(body.slot_index):
                        item["selected_file"] = fname
                        break
                timeline_store._write_timeline_locked(tl_id, cur_tl)
        if body.auto_sync:
            if body.async_sync:
                tl = timeline_store.get_timeline(tl_id, run_audit=False)
                sync_job = job_runner.submit_or_attach_job(
                    action_type="flow_sync",
                    scope_type="timeline",
                    scope_id=tl_id,
                    label=f"Đồng bộ {tl.get('name') or 'video'}",
                    payload={"timeline_id": tl_id, "auto_synthesize_tts": body.auto_synthesize_tts},
                    fn=lambda: flow_bridge.sync_flow_inbox(
                        tl_id,
                        pace_mode="smart_fit",
                        auto_harmonize=True,
                        auto_synthesize_tts=body.auto_synthesize_tts,
                    ),
                    notify_category="flow_storyboard_tts",
                    notify_url=f"/?tab=projects&project={tl.get('project_id') or 'default'}&video={tl_id}",
                )
                return {
                    "timeline_id": tl_id,
                    "r2_key": clean_key,
                    "size_bytes": verified_size,
                    "sync_job": sync_job,
                }
            synced = flow_bridge.sync_flow_inbox(
                tl_id,
                pace_mode="smart_fit",
                auto_harmonize=True,
                auto_synthesize_tts=body.auto_synthesize_tts,
            )
            return {**synced, "r2_key": clean_key, "size_bytes": verified_size}
        return {"timeline_id": tl_id, "r2_key": clean_key, "size_bytes": verified_size}

    if cat == "ingredient":
        r2_storage.download_to_path(clean_key, local_dest)
        raw_bytes = local_dest.read_bytes()
        res = project_store.add_ingredient_reference_asset(
            body.entity_id,
            body.filename or fname,
            raw_bytes,
            stage_label=body.stage_label,
            make_primary=body.make_primary,
        )
        canonical_name = str((res.get("asset") or {}).get("filename") or "")
        final_key = clean_key
        if canonical_name and canonical_name != fname:
            final_key = r2_storage.build_r2_key("ingredient", body.entity_id, canonical_name)
            local_dest.unlink(missing_ok=True)
            r2_storage.delete_object(clean_key)
        return {**res, "r2_key": final_key, "size_bytes": verified_size}

    r2_storage.download_to_path(clean_key, local_dest)
    return {"r2_key": clean_key, "filename": fname, "size_bytes": verified_size}
