"""Tailnet Windows Worker pull-queue orchestration routes."""

from __future__ import annotations

import json
import time
import uuid
from typing import Any

from fastapi import APIRouter, Query
from pydantic import BaseModel, Field

from app.services import state as sm
from studio.backend import db, project_store, r2_storage, timeline_store
from studio.backend.errors import StudioHttpError
from studio.backend.log_buffer import log_buffer

router = APIRouter()

WORKER_ONLINE_TTL_SECONDS = 90.0


class WorkerHeartbeatRequest(BaseModel):
    worker_id: str = Field(min_length=1, max_length=64)
    hostname: str = Field(default="windows-worker", max_length=128)
    tailnet_ip: str = Field(default="", max_length=64)
    capabilities: dict[str, Any] = Field(default_factory=dict)
    status: str = Field(default="online", max_length=32)
    active_job_id: str = Field(default="", max_length=64)


class WorkerClaimRequest(BaseModel):
    worker_id: str = Field(min_length=1, max_length=64)


class WorkerProgressRequest(BaseModel):
    worker_id: str = Field(min_length=1, max_length=64)
    progress: int = Field(ge=0, le=100)
    logs: list[dict[str, str]] = Field(default_factory=list)


class WorkerCompleteRequest(BaseModel):
    worker_id: str = Field(min_length=1, max_length=64)
    success: bool = True
    error: str = Field(default="", max_length=1000)
    output_r2_keys: list[str] = Field(default_factory=list)
    preview_filename: str = Field(default="", max_length=128)
    result: dict[str, Any] = Field(default_factory=dict)


class QueueWorkerJobRequest(BaseModel):
    job_type: str = Field(default="timeline_render", max_length=32)
    timeline_id: str = Field(default="", max_length=64)
    quality: str = Field(default="final", max_length=16)
    force_bypass_continuity: bool = False
    payload: dict[str, Any] = Field(default_factory=dict)


def get_worker_summary(*, now: float | None = None) -> dict[str, Any]:
    """Return online/offline worker nodes and pending job counts."""
    ts = time.time() if now is None else float(now)
    with db.connect_db(write=False) as conn:
        nodes_rows = conn.execute(
            "SELECT * FROM worker_nodes ORDER BY last_heartbeat_at DESC"
        ).fetchall()
        job_counts = conn.execute(
            """
            SELECT
                SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS queued_count,
                SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) AS running_count
            FROM worker_jobs
            """
        ).fetchone()

    workers: list[dict[str, Any]] = []
    online_count = 0
    for r in nodes_rows:
        d = dict(r)
        age = max(0.0, ts - float(d["last_heartbeat_at"] or 0.0))
        is_online = age <= WORKER_ONLINE_TTL_SECONDS and d["status"] != "offline"
        if is_online:
            online_count += 1
        try:
            caps = json.loads(d.get("capabilities_json") or "{}")
        except ValueError:
            caps = {}
        workers.append(
            {
                "worker_id": d["worker_id"],
                "hostname": d["hostname"],
                "tailnet_ip": d["tailnet_ip"],
                "capabilities": caps,
                "status": "online" if is_online else "offline",
                "active_job_id": d["active_job_id"],
                "last_heartbeat_at": d["last_heartbeat_at"],
            }
        )
    return {
        "online_count": online_count,
        "total_count": len(workers),
        "queued_jobs": int((job_counts["queued_count"] if job_counts else 0) or 0),
        "running_jobs": int((job_counts["running_count"] if job_counts else 0) or 0),
        "workers": workers,
    }


def enqueue_worker_job(
    *,
    job_type: str,
    timeline_id: str = "",
    payload: dict[str, Any] | None = None,
    subject: str = "Tác vụ Windows Worker",
    project_id: str = "default",
    aspect: str = "9:16",
) -> dict[str, Any]:
    """Create a pending Studio task + queued worker_jobs entry for Windows Tailnet worker."""
    job_id = f"wjob_{uuid.uuid4().hex[:10]}"
    task_id = str(uuid.uuid4())
    now = time.time()
    job_payload = {**(payload or {}), "timeline_id": timeline_id, "task_id": task_id}

    sm.state.update_task(
        task_id,
        state=4,
        progress=5,
        params={"video_subject": subject, "video_aspect": aspect},
        generation_activity={"timeline_id": timeline_id, "job_id": job_id, "target": "windows_worker"},
    )
    if project_id:
        project_store.link_task_to_project(
            task_id=task_id,
            project_id=project_id,
            params_snapshot={"video_subject": subject, "video_aspect": aspect},
        )
    with db.connect_db(write=True) as conn:
        conn.execute(
            """
            INSERT INTO worker_jobs (
                job_id, job_type, task_id, timeline_id, status, worker_id,
                payload_json, result_json, error, progress, created_at
            ) VALUES (?, ?, ?, ?, 'queued', '', ?, '{}', '', 5, ?)
            """,
            (
                job_id,
                job_type,
                task_id,
                timeline_id,
                json.dumps(job_payload, ensure_ascii=False),
                now,
            ),
        )
    log_buffer.append(task_id, "INFO", f"Đã đưa job {job_id} vào hàng đợi máy Windows.")
    return {
        "job_id": job_id,
        "task_id": task_id,
        "timeline_id": timeline_id,
        "job_type": job_type,
        "render_target": "windows_worker",
        "status": "queued",
        "state": 4,
        "progress": 5,
    }


@router.get("/worker/status")
def worker_status_route() -> dict[str, Any]:
    """Return live Windows Tailnet worker nodes and queue depth."""
    return get_worker_summary()


@router.get("/worker/jobs")
def list_worker_jobs_route(status: str = Query(default=""), limit: int = Query(default=30, ge=1, le=100)) -> dict[str, Any]:
    """List recent worker jobs."""
    clean_status = status.strip().lower()
    with db.connect_db(write=False) as conn:
        if clean_status:
            rows = conn.execute(
                "SELECT * FROM worker_jobs WHERE status = ? ORDER BY created_at DESC LIMIT ?",
                (clean_status, limit),
            ).fetchall()
        else:
            rows = conn.execute(
                "SELECT * FROM worker_jobs ORDER BY created_at DESC LIMIT ?",
                (limit,),
            ).fetchall()
    return {"jobs": [dict(r) for r in rows]}


@router.post("/worker/jobs")
def create_worker_job_route(body: QueueWorkerJobRequest) -> dict[str, Any]:
    """Queue a job for the Windows Tailnet worker."""
    subject = f"Worker {body.job_type}"
    pid = "default"
    aspect = "9:16"
    if body.timeline_id:
        tl = timeline_store.get_timeline(body.timeline_id, run_audit=False)
        subject = str(tl.get("name") or subject)
        pid = str(tl.get("project_id") or pid)
        aspect = str(tl.get("aspect") or aspect)
    return enqueue_worker_job(
        job_type=body.job_type.strip().lower(),
        timeline_id=body.timeline_id.strip(),
        payload={
            "quality": body.quality,
            "force_bypass_continuity": body.force_bypass_continuity,
            **body.payload,
        },
        subject=subject,
        project_id=pid,
        aspect=aspect,
    )


@router.post("/worker/heartbeat")
def worker_heartbeat_route(body: WorkerHeartbeatRequest) -> dict[str, Any]:
    """Register or refresh a Windows Tailnet worker node heartbeat."""
    now = time.time()
    wid = body.worker_id.strip()
    caps = json.dumps(body.capabilities, ensure_ascii=False)
    with db.connect_db(write=True) as conn:
        conn.execute(
            """
            INSERT INTO worker_nodes (
                worker_id, hostname, tailnet_ip, capabilities_json, status, active_job_id, last_heartbeat_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(worker_id) DO UPDATE SET
                hostname = excluded.hostname,
                tailnet_ip = excluded.tailnet_ip,
                capabilities_json = excluded.capabilities_json,
                status = excluded.status,
                active_job_id = excluded.active_job_id,
                last_heartbeat_at = excluded.last_heartbeat_at
            """,
            (wid, body.hostname.strip(), body.tailnet_ip.strip(), caps, body.status.strip(), body.active_job_id.strip(), now),
        )
        if body.active_job_id.strip():
            conn.execute(
                "UPDATE worker_jobs SET claimed_at = ? WHERE job_id = ? AND worker_id = ? AND status = 'running'",
                (now, body.active_job_id.strip(), wid),
            )
    return {"ok": True, "server_time": now}


_WORKER_LEASE_TIMEOUT_SECONDS = 300.0
_MAX_WORKER_RETRIES = 2


def _reap_stale_worker_jobs(conn: Any, now: float) -> list[str]:
    cutoff = now - _WORKER_LEASE_TIMEOUT_SECONDS
    stale_rows = conn.execute(
        """
        SELECT j.job_id, j.task_id, j.worker_id, j.result_json
        FROM worker_jobs j
        LEFT JOIN worker_nodes n ON n.worker_id = j.worker_id
        WHERE j.status = 'running'
          AND COALESCE(j.claimed_at, j.created_at) < ?
          AND COALESCE(n.last_heartbeat_at, j.claimed_at, j.created_at) < ?
        """,
        (cutoff, cutoff),
    ).fetchall()
    failed_task_ids: list[str] = []
    for row in stale_rows:
        try:
            meta = json.loads(row["result_json"] or "{}")
            if not isinstance(meta, dict):
                meta = {}
        except ValueError:
            meta = {}
        retries = int(meta.get("_retries") or 0) + 1
        meta["_retries"] = retries
        if retries <= _MAX_WORKER_RETRIES:
            conn.execute(
                "UPDATE worker_jobs SET status = 'queued', worker_id = '', claimed_at = NULL, result_json = ? WHERE job_id = ?",
                (json.dumps(meta, ensure_ascii=False), row["job_id"]),
            )
        else:
            conn.execute(
                "UPDATE worker_jobs SET status = 'failed', error = ?, result_json = ?, completed_at = ? WHERE job_id = ?",
                ("Worker mất kết nối quá thời gian chờ", json.dumps(meta, ensure_ascii=False), now, row["job_id"]),
            )
            if row["task_id"]:
                failed_task_ids.append(str(row["task_id"]))
    return failed_task_ids


@router.post("/worker/jobs/claim")
def claim_next_worker_job(body: WorkerClaimRequest) -> dict[str, Any]:
    """Atomically reap expired leases and claim the oldest queued job for the requesting worker."""
    now = time.time()
    wid = body.worker_id.strip()
    failed_tasks: list[str] = []
    with db.connect_db(write=True) as conn:
        failed_tasks = _reap_stale_worker_jobs(conn, now)
        row = conn.execute(
            "SELECT * FROM worker_jobs WHERE status = 'queued' ORDER BY created_at ASC LIMIT 1"
        ).fetchone()
        if row is None:
            job = None
        else:
            job = dict(row)
            conn.execute(
                "UPDATE worker_jobs SET status = 'running', worker_id = ?, claimed_at = ? WHERE job_id = ? AND status = 'queued'",
                (wid, now, job["job_id"]),
            )
            conn.execute(
                "UPDATE worker_nodes SET active_job_id = ?, last_heartbeat_at = ? WHERE worker_id = ?",
                (job["job_id"], now, wid),
            )
    for ftid in failed_tasks:
        sm.state.patch_task(ftid, state=-1, progress=0, error="Worker mất kết nối quá thời gian chờ", failed_stage="windows_worker")
    if job is None:
        return {"job": None}
    try:
        payload = json.loads(job.get("payload_json") or "{}")
    except ValueError:
        payload = {}
    if job.get("task_id"):
        sm.state.patch_task(job["task_id"], state=4, progress=10)
        log_buffer.append(job["task_id"], "INFO", f"Worker {wid} đã nhận job {job['job_id']}.")
    return {
        "job": {
            "job_id": job["job_id"],
            "job_type": job["job_type"],
            "task_id": job["task_id"],
            "timeline_id": job["timeline_id"],
            "payload": payload,
        }
    }


@router.post("/worker/jobs/{job_id}/progress")
def update_worker_job_progress(job_id: str, body: WorkerProgressRequest) -> dict[str, bool]:
    """Record worker progress and batched log lines onto SQLite task_logs."""
    now = time.time()
    wid = body.worker_id.strip()
    with db.connect_db(write=True) as conn:
        row = conn.execute("SELECT * FROM worker_jobs WHERE job_id = ?", (job_id,)).fetchone()
        if row is None:
            raise StudioHttpError(404, "Không tìm thấy worker job", "WORKER_JOB_NOT_FOUND")
        if str(row["status"] or "") != "running" or str(row["worker_id"] or "") != wid:
            raise StudioHttpError(409, "Worker không sở hữu job này hoặc job đã kết thúc", "WORKER_JOB_NOT_OWNED")
        conn.execute(
            "UPDATE worker_jobs SET progress = ?, claimed_at = ? WHERE job_id = ?",
            (body.progress, now, job_id),
        )
        conn.execute(
            "UPDATE worker_nodes SET last_heartbeat_at = ? WHERE worker_id = ?",
            (now, wid),
        )
        task_id = str(row["task_id"] or "")
    if task_id:
        sm.state.patch_task(task_id, state=4, progress=body.progress)
        if body.logs:
            log_buffer.append_batch(task_id, body.logs)
    return {"ok": True}


@router.post("/worker/jobs/{job_id}/complete")
def complete_worker_job(job_id: str, body: WorkerCompleteRequest) -> dict[str, Any]:
    """Finalize a worker job, commit R2 output keys into media_objects, and update task state."""
    now = time.time()
    wid = body.worker_id.strip()
    with db.connect_db(write=False) as conn:
        row = conn.execute("SELECT * FROM worker_jobs WHERE job_id = ?", (job_id,)).fetchone()
    if row is None:
        raise StudioHttpError(404, "Không tìm thấy worker job", "WORKER_JOB_NOT_FOUND")
    job = dict(row)
    if str(job.get("status") or "") != "running" or str(job.get("worker_id") or "") != wid:
        raise StudioHttpError(409, "Worker không sở hữu job này hoặc job đã kết thúc", "WORKER_JOB_NOT_OWNED")

    verified_sizes: dict[str, int] = {}
    if body.success and r2_storage.is_r2_enabled():
        for raw_key in body.output_r2_keys:
            clean_key = raw_key.strip().lstrip("/")
            if clean_key:
                verified_sizes[clean_key] = r2_storage.verify_uploaded_object(clean_key)

    with db.connect_db(write=True) as conn:
        final_status = "completed" if body.success else "failed"
        cur = conn.execute(
            """
            UPDATE worker_jobs SET
                status = ?, progress = ?, error = ?, result_json = ?, completed_at = ?
            WHERE job_id = ? AND status = 'running' AND worker_id = ?
            """,
            (
                final_status,
                100 if body.success else int(job.get("progress") or 0),
                body.error.strip(),
                json.dumps(body.result, ensure_ascii=False),
                now,
                job_id,
                wid,
            ),
        )
        if cur.rowcount == 0:
            raise StudioHttpError(409, "Worker không sở hữu job này hoặc job đã kết thúc", "WORKER_JOB_NOT_OWNED")
        conn.execute(
            "UPDATE worker_nodes SET active_job_id = '', last_heartbeat_at = ? WHERE worker_id = ?",
            (now, wid),
        )

    task_id = str(job.get("task_id") or "")
    timeline_id = str(job.get("timeline_id") or "")
    try:
        job_payload = json.loads(job.get("payload_json") or "{}")
    except ValueError:
        job_payload = {}
    job_quality = str((job_payload or {}).get("quality") or "final").strip().lower()

    video_r2_uris: list[str] = []
    thumb_r2_uri = ""
    video_filename = "final-1.mp4"
    thumb_filename = ""
    for raw_key in body.output_r2_keys:
        clean_key = raw_key.strip().lstrip("/")
        if not clean_key:
            continue
        fname = clean_key.rsplit("/", 1)[-1]
        uri = f"r2://{clean_key}"
        if fname.lower().endswith((".jpg", ".jpeg", ".png")):
            thumb_r2_uri = uri
            thumb_filename = fname
        else:
            video_r2_uris.append(uri)
            video_filename = fname
        r2_storage.record_media_object(
            r2_key=clean_key,
            category="task" if clean_key.startswith("tasks/") else "timeline",
            entity_id=task_id or timeline_id,
            filename=fname,
            size_bytes=verified_sizes.get(clean_key, 0),
            storage_backend="r2",
        )

    if task_id:
        if body.success:
            if timeline_id:
                timeline_store.record_timeline_render_result(
                    timeline_id,
                    task_id=task_id,
                    quality=job_quality,
                    preview_filename=body.preview_filename,
                    video_filename=video_filename,
                    thumbnail_filename=thumb_filename,
                )
            sm.state.update_task(
                task_id,
                state=1,
                progress=100,
                videos=video_r2_uris,
                combined_videos=video_r2_uris,
                thumbnail=thumb_r2_uri,
                timeline_id=timeline_id,
            )
            log_buffer.append(task_id, "INFO", f"Worker hoàn tất xuất video ({len(video_r2_uris)} tệp).")
        else:
            sm.state.update_task(
                task_id,
                state=-1,
                progress=0,
                error=body.error.strip() or "Worker failed",
                failed_stage="windows_worker",
            )
            log_buffer.append(task_id, "ERROR", f"Worker báo lỗi: {body.error.strip()}")
    return {"ok": True, "status": final_status, "task_id": task_id}
