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

    raise StudioHttpError(400, f"Loại tác vụ không hỗ trợ: {action}", "INVALID_ACTION_TYPE")
