"""SQLite-backed detached backend runner for long or third-party Studio actions."""

from __future__ import annotations

import json
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Callable

from studio.backend import db, web_push

_JOB_LOCK = threading.Lock()
_JOB_EXECUTOR = ThreadPoolExecutor(max_workers=4, thread_name_prefix="studio-action-job")
_LONG_ACTION_PUSH_MIN_SEC = 3.0


def _decode_row(row: Any) -> dict[str, Any]:
    d = dict(row)
    try:
        result = json.loads(d.get("result_json") or "{}")
    except ValueError:
        result = {}
    try:
        payload = json.loads(d.get("payload_json") or "{}")
    except ValueError:
        payload = {}
    return {
        "job_id": str(d["job_id"]),
        "action_type": str(d["action_type"]),
        "scope_type": str(d["scope_type"]),
        "scope_id": str(d["scope_id"]),
        "status": str(d["status"]),
        "progress": int(d.get("progress") or 0),
        "label": str(d.get("label") or ""),
        "payload": payload if isinstance(payload, dict) else {},
        "result": result if isinstance(result, dict) else {},
        "error": str(d.get("error") or ""),
        "created_at": float(d["created_at"]),
        "updated_at": float(d["updated_at"]),
        "completed_at": float(d["completed_at"]) if d.get("completed_at") is not None else None,
    }


def reconcile_interrupted_jobs(
    reason: str = "Tiến trình bị gián đoạn khi máy chủ khởi động lại",
) -> int:
    """Mark leftover queued/running action_jobs as failed on startup and prune rows > 7 days."""
    now = time.time()
    with db.connect_db(write=True) as conn:
        cur = conn.execute(
            """
            UPDATE action_jobs
            SET status = 'failed', error = ?, updated_at = ?, completed_at = ?
            WHERE status IN ('queued', 'running')
            """,
            (reason, now, now),
        )
        conn.execute(
            "DELETE FROM action_jobs WHERE status IN ('completed', 'failed') AND COALESCE(completed_at, updated_at) < ?",
            (now - 7 * 86400,),
        )
        return int(cur.rowcount or 0)


def get_job(job_id: str) -> dict[str, Any] | None:
    clean_id = str(job_id or "").strip()
    if not clean_id:
        return None
    with db.connect_db(write=False) as conn:
        row = conn.execute("SELECT * FROM action_jobs WHERE job_id = ?", (clean_id,)).fetchone()
    return _decode_row(row) if row is not None else None


def list_jobs(
    *,
    scope_type: str = "",
    scope_id: str = "",
    action_type: str = "",
    active_only: bool = True,
    limit: int = 20,
) -> list[dict[str, Any]]:
    clauses: list[str] = []
    params: list[Any] = []
    if active_only:
        clauses.append("status IN ('queued', 'running')")
    if scope_type.strip():
        clauses.append("scope_type = ?")
        params.append(scope_type.strip())
    if scope_id.strip():
        clauses.append("scope_id = ?")
        params.append(scope_id.strip())
    if action_type.strip():
        clauses.append("action_type = ?")
        params.append(action_type.strip())
    where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
    safe_limit = max(1, min(100, int(limit)))
    params.append(safe_limit)
    with db.connect_db(write=False) as conn:
        rows = conn.execute(
            f"SELECT * FROM action_jobs {where_sql} ORDER BY updated_at DESC LIMIT ?",
            tuple(params),
        ).fetchall()
    return [_decode_row(r) for r in rows]


def _compact_result(raw_result: Any) -> dict[str, Any]:
    if not isinstance(raw_result, dict):
        return {"ok": True}
    serialized = json.dumps(raw_result, ensure_ascii=False, default=str)
    if len(serialized) <= 16_000:
        return raw_result
    summary: dict[str, Any] = {"ok": True}
    for k in (
        "updated_at",
        "updated_count",
        "matched_count",
        "total_slots",
        "ok",
        "latency_ms",
        "message",
        "provider",
        "model",
        "warnings",
    ):
        if k in raw_result:
            summary[k] = raw_result[k]
    tl = raw_result.get("timeline")
    if isinstance(tl, dict) and tl.get("updated_at"):
        summary["timeline_updated_at"] = tl["updated_at"]
    return summary


def submit_or_attach_job(
    *,
    action_type: str,
    scope_type: str = "global",
    scope_id: str = "",
    label: str = "",
    payload: dict[str, Any] | None = None,
    fn: Callable[[], Any],
    notify_category: str = "",
    notify_url: str = "/",
    notify_min_sec: float = _LONG_ACTION_PUSH_MIN_SEC,
) -> dict[str, Any]:
    """Start a detached backend job or attach to an existing active job for the same scope."""
    clean_action = str(action_type or "").strip()
    clean_scope_type = str(scope_type or "global").strip()
    clean_scope_id = str(scope_id or "").strip()
    clean_label = str(label or clean_action).strip()[:120]
    safe_payload = payload if isinstance(payload, dict) else {}
    now = time.time()

    with _JOB_LOCK:
        with db.connect_db(write=True) as conn:
            existing = conn.execute(
                """
                SELECT * FROM action_jobs
                WHERE action_type = ? AND scope_type = ? AND scope_id = ?
                  AND status IN ('queued', 'running')
                ORDER BY created_at DESC LIMIT 1
                """,
                (clean_action, clean_scope_type, clean_scope_id),
            ).fetchone()
            if existing is not None:
                job_dict = _decode_row(existing)
                job_dict["deduped"] = True
                return job_dict

            job_id = f"ajob_{uuid.uuid4().hex[:12]}"
            conn.execute(
                """
                INSERT INTO action_jobs (
                    job_id, action_type, scope_type, scope_id, status, progress,
                    label, payload_json, result_json, error, created_at, updated_at
                ) VALUES (?, ?, ?, ?, 'running', 10, ?, ?, '{}', '', ?, ?)
                """,
                (
                    job_id,
                    clean_action,
                    clean_scope_type,
                    clean_scope_id,
                    clean_label,
                    json.dumps(safe_payload, ensure_ascii=False, default=str),
                    now,
                    now,
                ),
            )
            created_row = conn.execute(
                "SELECT * FROM action_jobs WHERE job_id = ?", (job_id,)
            ).fetchone()
        job_dict = _decode_row(created_row)
        job_dict["deduped"] = False

    started_mono = time.monotonic()

    def _run() -> None:
        try:
            raw_res = fn()
            compact = _compact_result(raw_res)
            done_ts = time.time()
            with db.connect_db(write=True) as conn:
                conn.execute(
                    """
                    UPDATE action_jobs
                    SET status = 'completed', progress = 100, result_json = ?, error = '',
                        updated_at = ?, completed_at = ?
                    WHERE job_id = ?
                    """,
                    (json.dumps(compact, ensure_ascii=False, default=str), done_ts, done_ts, job_id),
                )
            elapsed = time.monotonic() - started_mono
            if notify_category and elapsed >= notify_min_sec:
                web_push.notify_action_event_async(
                    notify_category,
                    title="Đã hoàn tất",
                    body=clean_label,
                    url=notify_url,
                    tag=f"job-{clean_action}-{clean_scope_id or 'global'}",
                )
        except Exception as exc:
            msg = str(getattr(exc, "message", exc) or "Tác vụ thất bại")[:500]
            fail_ts = time.time()
            with db.connect_db(write=True) as conn:
                conn.execute(
                    """
                    UPDATE action_jobs
                    SET status = 'failed', progress = 0, error = ?, updated_at = ?, completed_at = ?
                    WHERE job_id = ?
                    """,
                    (msg, fail_ts, fail_ts, job_id),
                )
            elapsed = time.monotonic() - started_mono
            if notify_category and elapsed >= notify_min_sec:
                web_push.notify_action_event_async(
                    notify_category,
                    title="Tác vụ thất bại",
                    body=f"{clean_label}: {msg}"[:180],
                    url=notify_url,
                    tag=f"job-{clean_action}-{clean_scope_id or 'global'}",
                )

    _JOB_EXECUTOR.submit(_run)
    return job_dict
