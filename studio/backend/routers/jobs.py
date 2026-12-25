"""Routes for detached backend action jobs supporting reload re-attachment."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Query
from pydantic import BaseModel, Field

from studio.backend import flow_bridge, job_runner, timeline_store
from studio.backend.errors import StudioHttpError

router = APIRouter()

LONG_ACTION_JOB_CATEGORIES: dict[str, str] = {
    "flow_sync": "flow_storyboard_tts",
    "muse_oneshot": "flow_storyboard_tts",
}


class StartActionJobRequest(BaseModel):
    action_type: str = Field(min_length=1, max_length=64)
    scope_type: str = Field(default="global", max_length=32)
    scope_id: str = Field(default="", max_length=128)
    payload: dict[str, Any] = Field(default_factory=dict)


@router.get("/jobs")
def list_action_jobs_route(
    scope_type: str = Query(default="", max_length=32),
    scope_id: str = Query(default="", max_length=128),
    action_type: str = Query(default="", max_length=64),
    active_only: bool = Query(default=True),
    limit: int = Query(default=20, ge=1, le=100),
) -> dict[str, Any]:
    """List active or recent detached backend action jobs."""
    return {
        "jobs": job_runner.list_jobs(
            scope_type=scope_type,
            scope_id=scope_id,
            action_type=action_type,
            active_only=active_only,
            limit=limit,
        )
    }


@router.get("/jobs/{job_id}")
def get_action_job_route(job_id: str) -> dict[str, Any]:
    """Return status and compact result for one detached action job."""
    job = job_runner.get_job(job_id)
    if job is None:
        raise StudioHttpError(404, "Không tìm thấy tiến trình", "JOB_NOT_FOUND")
    return {"job": job}


@router.post("/jobs")
def start_action_job_route(body: StartActionJobRequest) -> dict[str, Any]:
    """Start or attach to a detached backend job for long-running actions with push toggles."""
    action = body.action_type.strip().lower()
    payload = body.payload if isinstance(body.payload, dict) else {}

    if action == "flow_sync":
        tid = str(body.scope_id or payload.get("timeline_id") or "").strip()
        if not tid:
            raise StudioHttpError(400, "Thiếu timeline_id cho flow_sync", "MISSING_TIMELINE_ID")
        tl = timeline_store.get_timeline(tid, run_audit=False)
        pace_mode = str(payload.get("pace_mode") or "smart_fit")
        auto_harmonize = bool(payload.get("auto_harmonize", True))
        clip_audio_volume = payload.get("clip_audio_volume")
        auto_synthesize_tts = bool(payload.get("auto_synthesize_tts", True))
        job = job_runner.submit_or_attach_job(
            action_type="flow_sync",
            scope_type="timeline",
            scope_id=tid,
            label=f"Đồng bộ {tl.get('name') or 'video'}",
            payload={
                "timeline_id": tid,
                "pace_mode": pace_mode,
                "auto_harmonize": auto_harmonize,
                "auto_synthesize_tts": auto_synthesize_tts,
            },
            fn=lambda: flow_bridge.sync_flow_inbox(
                tid,
                pace_mode=pace_mode,
                auto_harmonize=auto_harmonize,
                clip_audio_volume=float(clip_audio_volume) if clip_audio_volume is not None else None,
                auto_synthesize_tts=auto_synthesize_tts,
            ),
            notify_category=LONG_ACTION_JOB_CATEGORIES["flow_sync"],
            notify_url=f"/?tab=projects&project={tl.get('project_id') or 'default'}&video={tid}",
        )
        return {"job": job}

    if action == "muse_oneshot":
        tid = str(body.scope_id or payload.get("timeline_id") or "").strip()
        if not tid:
            raise StudioHttpError(400, "Thiếu timeline_id cho muse_oneshot", "MISSING_TIMELINE_ID")
        tl = timeline_store.get_timeline(tid, run_audit=False)
        prompt = str(payload.get("prompt") or "")
        generator = str(payload.get("generator") or "")
        execution_mode = str(payload.get("execution_mode") or "")
        try:
            scene_count = max(0, min(80, int(payload.get("scene_count") or 0)))
        except (TypeError, ValueError):
            scene_count = 0
        raw_ings = payload.get("ingredient_ids")
        ingredient_ids = (
            [str(x) for x in raw_ings if str(x or "").strip()]
            if isinstance(raw_ings, list)
            else None
        )
        review_first = bool(payload.get("review_first", True))
        auto_export_video = bool(payload.get("auto_export_video", False))

        def _run_muse_job() -> dict[str, Any]:
            res = flow_bridge.run_muse_script_turn(
                tid,
                prompt=prompt,
                generator=generator,
                execution_mode=execution_mode,
                scene_count=scene_count,
                ingredient_ids=ingredient_ids,
                review_first=review_first,
                auto_export_video=auto_export_video,
            )
            res_tl = res.get("timeline") or {}
            return {
                "ok": True,
                "timeline_id": tid,
                "awaiting_review": bool(res.get("awaiting_review", False)),
                "started_slots": list(res.get("started_slots") or []),
                "account_label": str(res.get("account_label") or ""),
                "migrated_from_label": str(res.get("migrated_from_label") or ""),
                "scene_count": len(res_tl.get("flow_slots") or []),
                "timeline_updated_at": res_tl.get("updated_at"),
            }

        job = job_runner.submit_or_attach_job(
            action_type="muse_oneshot",
            scope_type="timeline",
            scope_id=tid,
            label=f"Muse viết kịch bản · {tl.get('name') or 'video'}",
            payload={
                "timeline_id": tid,
                "generator": generator,
                "execution_mode": execution_mode,
                "review_first": review_first,
                "auto_export_video": auto_export_video,
            },
            fn=_run_muse_job,
            notify_category=LONG_ACTION_JOB_CATEGORIES["muse_oneshot"],
            notify_url=f"/?tab=projects&project={tl.get('project_id') or 'default'}&video={tid}",
        )
        return {"job": job}

    raise StudioHttpError(400, f"Loại tác vụ không hỗ trợ: {action}", "INVALID_ACTION_TYPE")
