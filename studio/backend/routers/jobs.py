"""Routes for detached backend action jobs supporting reload re-attachment."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Query, Request
from pydantic import BaseModel, Field

from studio.backend import flow_bridge, job_runner, provider_registry, social_publishers, timeline_store
from studio.backend.errors import StudioHttpError
from studio.backend.routers import auth as auth_router
from studio.backend.routers.settings import test_llm_connection

router = APIRouter()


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
def start_action_job_route(body: StartActionJobRequest, request: Request) -> dict[str, Any]:
    """Start or attach to a detached backend job for slow or 3rd-party API actions."""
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
            notify_category="flow_storyboard_tts",
            notify_url=f"/?tab=projects&project={tl.get('project_id') or 'default'}&video={tid}",
        )
        return {"job": job}

    if action == "flow_swap_take":
        tid = str(body.scope_id or payload.get("timeline_id") or "").strip()
        slot_index = int(payload.get("slot_index") or 0)
        filename = str(payload.get("filename") or "").strip()
        if not tid or slot_index < 1 or not filename:
            raise StudioHttpError(400, "Thiếu thông số đổi bản quay", "INVALID_SWAP_TAKE")
        tl = timeline_store.get_timeline(tid, run_audit=False)
        auto_synthesize_tts = bool(payload.get("auto_synthesize_tts", True))
        job = job_runner.submit_or_attach_job(
            action_type="flow_swap_take",
            scope_type="timeline",
            scope_id=tid,
            label=f"Đổi cảnh S{slot_index:02d} · {tl.get('name') or 'video'}",
            payload={"timeline_id": tid, "slot_index": slot_index, "filename": filename},
            fn=lambda: flow_bridge.swap_flow_slot_take(
                tid,
                slot_index=slot_index,
                filename=filename,
                auto_synthesize_tts=auto_synthesize_tts,
            ),
            notify_category="flow_storyboard_tts",
            notify_url=f"/?tab=projects&project={tl.get('project_id') or 'default'}&video={tid}",
        )
        return {"job": job}

    if action == "social_sync_status":
        auth_router.require_human_approval_session(request)
        raw_ids = payload.get("task_ids")
        task_ids = [str(x).strip() for x in raw_ids if str(x).strip()][:20] if isinstance(raw_ids, list) else []
        force = bool(payload.get("force", False))
        scope_id = task_ids[0] if len(task_ids) == 1 else "social_sync"
        job = job_runner.submit_or_attach_job(
            action_type="social_sync_status",
            scope_type="global",
            scope_id=scope_id,
            label="Kiểm tra trạng thái kênh",
            payload={"task_ids": task_ids, "force": force},
            fn=lambda: social_publishers.sync_social_publish_status(task_ids=task_ids, force=force),
        )
        return {"job": job}

    if action == "social_analytics_refresh":
        days = max(1, min(90, int(payload.get("days") or 28)))
        limit = max(1, min(50, int(payload.get("limit") or 30)))
        raw_plats = payload.get("platforms")
        platforms = (
            [str(p).strip().lower() for p in raw_plats if str(p).strip()]
            if isinstance(raw_plats, list) and raw_plats
            else ["youtube", "facebook"]
        )
        job = job_runner.submit_or_attach_job(
            action_type="social_analytics_refresh",
            scope_type="global",
            scope_id=f"analytics_{days}",
            label=f"Làm mới số liệu {days} ngày",
            payload={"days": days, "limit": limit, "platforms": platforms},
            fn=lambda: social_publishers.get_social_analytics(
                days=days, platforms=platforms, limit=limit, force_refresh=True
            ),
        )
        return {"job": job}

    if action == "llm_test":
        auth_router.require_human_approval_session(request)
        job = job_runner.submit_or_attach_job(
            action_type="llm_test",
            scope_type="provider",
            scope_id="llm",
            label="Kiểm tra kết nối LLM",
            fn=test_llm_connection,
        )
        return {"job": job}

    if action == "custom_provider_test":
        auth_router.require_human_approval_session(request)
        pid = str(body.scope_id or payload.get("provider_id") or "").strip()
        if not pid:
            raise StudioHttpError(400, "Thiếu provider_id", "MISSING_PROVIDER_ID")
        job = job_runner.submit_or_attach_job(
            action_type="custom_provider_test",
            scope_type="provider",
            scope_id=pid,
            label=f"Kiểm tra API {pid}",
            payload={"provider_id": pid},
            fn=lambda: provider_registry.test_custom_provider(pid),
        )
        return {"job": job}

    raise StudioHttpError(400, f"Loại tác vụ không hỗ trợ: {action}", "INVALID_ACTION_TYPE")
