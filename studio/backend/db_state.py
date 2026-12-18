"""SQLite-backed BaseState implementation replacing volatile MemoryState."""

from __future__ import annotations

import copy
import json
import time
from typing import Any

from app.models import const
from app.services import state as sm
from app.services.state import BaseState, TaskOwnershipLostError
from studio.backend import db


def _maybe_notify_task_terminal(
    task_id: str, prev_state: int | None, next_state: int, merged: dict[str, Any]
) -> None:
    if prev_state in (const.TASK_STATE_COMPLETE, const.TASK_STATE_FAILED):
        return
    if next_state not in (const.TASK_STATE_COMPLETE, const.TASK_STATE_FAILED):
        return
    try:
        from studio.backend import project_store, web_push

        act = merged.get("generation_activity") or {}
        tl_id = str(merged.get("timeline_id") or (act.get("timeline_id") if isinstance(act, dict) else "") or "").strip()
        category = "timeline_render" if tl_id else "mcp_video_task"
        subject = str((merged.get("params") or {}).get("video_subject") or "Video").strip()
        ok = next_state == const.TASK_STATE_COMPLETE
        title = "Đã xuất video hoàn chỉnh" if ok and tl_id else ("Đã xong tác vụ dựng" if ok else "Xuất video thất bại")
        err = str(merged.get("error") or "").strip()
        body = subject if ok else (f"{subject}: {err}" if err else subject)
        url = "/?tab=tasks"
        if tl_id:
            link = project_store.get_task_link(task_id) or {}
            pid = str(link.get("project_id") or "").strip()
            if pid:
                url = f"/?tab=projects&project={pid}&video={tl_id}"
        web_push.notify_action_event_async(
            category,
            title=title,
            body=body[:180],
            url=url,
            tag=f"task-{task_id}",
        )
    except Exception:
        pass


class SqliteTaskState(BaseState):
    """Durable SQLite WAL task state compatible with app.services.state.BaseState."""

    def __init__(self) -> None:
        self._owners: dict[str, tuple[str, str]] = {}

    def bind_task_owner(self, task_id: str, owners_key: str, token: str) -> None:
        self._owners[task_id] = (owners_key, token)

    def unbind_task_owner(self, task_id: str) -> None:
        self._owners.pop(task_id, None)

    def get_all_tasks(self, page: int, page_size: int) -> tuple[list[dict[str, Any]], int]:
        safe_page = max(1, int(page))
        safe_size = max(1, int(page_size))
        offset = (safe_page - 1) * safe_size
        with db.connect_db(write=False) as conn:
            total_row = conn.execute("SELECT COUNT(*) AS cnt FROM tasks").fetchone()
            total = int(total_row["cnt"]) if total_row else 0
            rows = conn.execute(
                "SELECT payload_json, created_at, updated_at FROM tasks ORDER BY updated_at DESC LIMIT ? OFFSET ?",
                (safe_size, offset),
            ).fetchall()
        tasks: list[dict[str, Any]] = []
        for row in rows:
            try:
                parsed = json.loads(row["payload_json"])
                if isinstance(parsed, dict):
                    parsed["created_at"] = parsed.get("created_at") or row["created_at"]
                    parsed["updated_at"] = row["updated_at"]
                    tasks.append(parsed)
            except ValueError:
                continue
        return tasks, total

    def list_task_ids(self, scan_count: int = 100) -> list[str]:
        limit = max(1, int(scan_count))
        with db.connect_db(write=False) as conn:
            rows = conn.execute(
                "SELECT task_id FROM tasks ORDER BY updated_at DESC LIMIT ?",
                (limit,),
            ).fetchall()
        return [str(r["task_id"]) for r in rows]

    def update_task(
        self,
        task_id: str,
        state: int = const.TASK_STATE_PROCESSING,
        progress: int = 0,
        **kwargs: Any,
    ) -> None:
        clamped_progress = min(100, int(progress))
        now = time.time()
        bound = self._owners.get(task_id)

        with db.connect_db(write=True) as conn:
            existing_row = conn.execute(
                "SELECT payload_json, owner_key, owner_token, created_at FROM tasks WHERE task_id = ?",
                (task_id,),
            ).fetchone()

            if bound is not None and existing_row is not None:
                owner_key = str(existing_row["owner_key"] or "")
                owner_token = str(existing_row["owner_token"] or "")
                if (owner_key or owner_token) and (owner_key, owner_token) != bound:
                    raise TaskOwnershipLostError(f"Task {task_id} ownership lost")

            base: dict[str, Any] = {}
            prev_state: int | None = None
            created_at = now
            if existing_row is not None:
                created_at = float(existing_row["created_at"] or now)
                try:
                    decoded = json.loads(existing_row["payload_json"])
                    if isinstance(decoded, dict):
                        base = decoded
                        if "state" in decoded:
                            prev_state = int(decoded["state"])
                except ValueError:
                    base = {}

            merged = {
                **base,
                "task_id": task_id,
                "state": int(state),
                "progress": clamped_progress,
                **copy.deepcopy(kwargs),
            }
            payload_json = json.dumps(merged, ensure_ascii=False, separators=(",", ":"), default=str)
            o_key, o_tok = bound if bound else (
                str(existing_row["owner_key"]) if existing_row else "",
                str(existing_row["owner_token"]) if existing_row else "",
            )
            conn.execute(
                """
                INSERT INTO tasks (task_id, state, progress, payload_json, owner_key, owner_token, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(task_id) DO UPDATE SET
                    state = excluded.state,
                    progress = excluded.progress,
                    payload_json = excluded.payload_json,
                    owner_key = excluded.owner_key,
                    owner_token = excluded.owner_token,
                    updated_at = excluded.updated_at
                """,
                (task_id, int(state), clamped_progress, payload_json, o_key, o_tok, created_at, now),
            )
        _maybe_notify_task_terminal(task_id, prev_state, int(state), merged)

    def get_task(self, task_id: str) -> dict[str, Any] | None:
        with db.connect_db(write=False) as conn:
            row = conn.execute(
                "SELECT payload_json, created_at, updated_at FROM tasks WHERE task_id = ?",
                (task_id,),
            ).fetchone()
        if row is None:
            return None
        try:
            decoded = json.loads(row["payload_json"])
            if not isinstance(decoded, dict):
                return None
            decoded["created_at"] = decoded.get("created_at") or row["created_at"]
            decoded["updated_at"] = row["updated_at"]
            return decoded
        except ValueError:
            return None

    def patch_task(self, task_id: str, **kwargs: Any) -> bool:
        now = time.time()
        bound = self._owners.get(task_id)
        with db.connect_db(write=True) as conn:
            row = conn.execute(
                "SELECT payload_json, owner_key, owner_token FROM tasks WHERE task_id = ?",
                (task_id,),
            ).fetchone()
            if row is None:
                return False
            if bound is not None:
                owner_key = str(row["owner_key"] or "")
                owner_token = str(row["owner_token"] or "")
                if (owner_key or owner_token) and (owner_key, owner_token) != bound:
                    raise TaskOwnershipLostError(f"Task {task_id} ownership lost")
            try:
                task = json.loads(row["payload_json"])
            except ValueError:
                task = {"task_id": task_id}
            if not isinstance(task, dict):
                return False
            prev_state = int(task["state"]) if "state" in task else None
            task.update(copy.deepcopy(kwargs))
            next_state = int(task.get("state", const.TASK_STATE_PROCESSING))
            next_prog = int(task.get("progress", 0))
            payload_json = json.dumps(task, ensure_ascii=False, separators=(",", ":"), default=str)
            conn.execute(
                "UPDATE tasks SET state = ?, progress = ?, payload_json = ?, updated_at = ? WHERE task_id = ?",
                (next_state, next_prog, payload_json, now, task_id),
            )
        _maybe_notify_task_terminal(task_id, prev_state, next_state, task)
        return True

    def delete_task(self, task_id: str) -> None:
        with db.connect_db(write=True) as conn:
            conn.execute("DELETE FROM tasks WHERE task_id = ?", (task_id,))
            conn.execute("DELETE FROM task_logs WHERE task_id = ?", (task_id,))
        from studio.backend import project_store, r2_storage

        project_store.delete_task_link(task_id)
        r2_storage.delete_entity_objects("task", task_id)


def reconcile_interrupted_tasks(
    reason: str = "Tiến trình bị gián đoạn khi máy chủ khởi động lại",
) -> list[str]:
    """Mark in-process tasks left in TASK_STATE_PROCESSING across restarts as failed."""
    now = time.time()
    recovered: list[str] = []
    with db.connect_db(write=True) as conn:
        rows = conn.execute(
            """
            SELECT task_id, payload_json
            FROM tasks
            WHERE state = ?
              AND task_id NOT IN (
                  SELECT task_id FROM worker_jobs
                  WHERE status IN ('queued', 'running') AND task_id != ''
              )
            """,
            (const.TASK_STATE_PROCESSING,),
        ).fetchall()
        for row in rows:
            task_id = str(row["task_id"])
            try:
                payload = json.loads(row["payload_json"])
                if not isinstance(payload, dict):
                    payload = {"task_id": task_id}
            except ValueError:
                payload = {"task_id": task_id}
            payload["task_id"] = task_id
            payload["state"] = const.TASK_STATE_FAILED
            payload["error"] = str(payload.get("error") or reason)
            payload["failed_stage"] = str(payload.get("failed_stage") or "interrupted")
            payload_json = json.dumps(
                payload, ensure_ascii=False, separators=(",", ":"), default=str
            )
            conn.execute(
                "UPDATE tasks SET state = ?, payload_json = ?, updated_at = ? WHERE task_id = ?",
                (const.TASK_STATE_FAILED, payload_json, now, task_id),
            )
            recovered.append(task_id)
    return recovered


def install_sqlite_state() -> BaseState:
    """Install SqliteTaskState when upstream MemoryState is active (keep RedisState if configured)."""
    if isinstance(sm.state, sm.MemoryState) or isinstance(sm.state, SqliteTaskState):
        if not isinstance(sm.state, SqliteTaskState):
            sm.state = SqliteTaskState()
    return sm.state
