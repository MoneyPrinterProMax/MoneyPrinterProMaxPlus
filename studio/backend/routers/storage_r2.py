"""Cloudflare R2 direct presigned upload/download routes and DB storage status."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from fastapi import APIRouter
from fastapi.responses import RedirectResponse
from pydantic import BaseModel, Field

from studio.backend import db, flow_bridge, project_store, r2_storage, timeline_store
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
    raw_name = Path(body.filename.replace("\\", "/")).name
    if cat == "timeline":
        timeline_store.get_timeline(body.entity_id, run_audit=False)
        safe_name = flow_bridge.sanitize_inbox_filename(raw_name)
        if body.slot_index is not None:
            stem = Path(safe_name).stem
            ext = Path(safe_name).suffix.lower()
            if not flow_bridge.parse_flow_filename(safe_name):
                safe_name = f"S{int(body.slot_index):02d}_{stem[:64]}{ext}"
        r2_key = r2_storage.build_r2_key("timeline", body.entity_id, safe_name, bucket=body.bucket)
        fallback_url = (
            f"/api/studio/timelines/{body.entity_id}/flow/inbox/upload"
            + (f"?slot_index={body.slot_index}" if body.slot_index is not None else "")
        )
    elif cat == "ingredient":
        project_store.get_ingredient(body.entity_id)
        r2_key = r2_storage.build_r2_key("ingredient", body.entity_id, raw_name)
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

    verified_size = r2_storage.verify_uploaded_object(body.r2_key)
    cat = body.category.strip().lower()
    fname = Path(body.r2_key).name
    r2_storage.record_media_object(
        r2_key=body.r2_key,
        category=cat,
        entity_id=body.entity_id,
        filename=fname,
        mime_type=body.content_type,
        size_bytes=verified_size,
        storage_backend="r2",
    )

    if cat == "timeline":
        tl_id = body.entity_id.strip()
        local_dest = r2_storage.local_path_for_key(body.r2_key)
        r2_storage.download_to_path(body.r2_key, local_dest)
        if body.slot_index is not None:
            with timeline_store._timeline_lock(tl_id):
                cur_tl = timeline_store._read_timeline_locked(tl_id)
                for item in cur_tl["flow_slots"]:
                    if int(item["slot_index"]) == int(body.slot_index):
                        item["selected_file"] = fname
                        break
                timeline_store._write_timeline_locked(tl_id, cur_tl)
        if body.auto_sync:
            synced = flow_bridge.sync_flow_inbox(
                tl_id,
                pace_mode="smart_fit",
                auto_harmonize=True,
                auto_synthesize_tts=body.auto_synthesize_tts,
            )
            return {**synced, "r2_key": body.r2_key, "size_bytes": verified_size}
        return {"timeline_id": tl_id, "r2_key": body.r2_key, "size_bytes": verified_size}

    if cat == "ingredient":
        local_dest = r2_storage.local_path_for_key(body.r2_key)
        r2_storage.download_to_path(body.r2_key, local_dest)
        res = project_store.add_ingredient_reference_asset(
            body.entity_id,
            body.filename or fname,
            local_dest.read_bytes(),
            stage_label=body.stage_label,
            make_primary=body.make_primary,
        )
        return {**res, "r2_key": body.r2_key, "size_bytes": verified_size}

    if cat == "material":
        return {"r2_key": body.r2_key, "filename": fname, "size_bytes": verified_size}

    raise StudioHttpError(400, f"Loại commit không hỗ trợ: {body.category}", "INVALID_STORAGE_CATEGORY")


@router.get("/storage/presign-read")
def redirect_to_r2_read(r2_key: str, download_name: str = "") -> RedirectResponse:
    """Redirect directly to a short-lived signed Cloudflare R2 GET URL."""
    url = r2_storage.presign_read_url(r2_key, download_name=download_name)
    if not url:
        raise StudioHttpError(404, "Không tìm thấy tệp trên R2", "R2_OBJECT_NOT_FOUND")
    return RedirectResponse(url=url, status_code=307, headers={"Cache-Control": "no-store"})
