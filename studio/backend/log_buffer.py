"""In-memory per-task ring buffer with monotonic cursor for zero-work idle polling."""

from __future__ import annotations

import re
import threading
import time
from collections import deque
from typing import Any

from loguru import logger

from app.services import generation_progress
from app.utils.logging_utils import (
    format_log_record,
    log_scope_thread_id,
    runtime_log_filter,
)
from studio.backend import db

_UUID_RE = re.compile(
    r"\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b", re.IGNORECASE
)
_TASK_ID_RE = re.compile(r"\btask_id[=:]\s*([A-Za-z0-9_-]{8,64})")
GLOBAL_LOG_KEY = "_global"
_MAX_DB_LOGS_PER_TASK = 2000


class TaskLogBuffer:
    """Thread-safe log ring buffer backed by SQLite task_logs persistence."""

    def __init__(self, max_tasks: int = 20, max_lines_per_task: int = 1000) -> None:
        self._max_tasks = max_tasks
        self._max_lines_per_task = max_lines_per_task
        self._lock = threading.RLock()
        self._tasks: dict[str, deque[dict[str, Any]]] = {}
        self._seq_by_task: dict[str, int] = {}
        self._thread_task_map: dict[int, str] = {}
        self._sink_id: int | None = None

    def bind_thread_task(self, thread_id: int, task_id: str) -> None:
        with self._lock:
            self._thread_task_map[thread_id] = task_id

    def append(self, task_id: str, level: str, text: str) -> int:
        clean_text = text.rstrip()
        now = time.time()
        with self._lock:
            with db.connect_db(write=True) as conn:
                row = conn.execute(
                    "SELECT COALESCE(MAX(seq), 0) AS max_seq FROM task_logs WHERE task_id = ?",
                    (task_id,),
                ).fetchone()
                next_seq = int(row["max_seq"] if row else 0) + 1
                conn.execute(
                    "INSERT INTO task_logs (task_id, seq, level, text, created_at) VALUES (?, ?, ?, ?, ?)",
                    (task_id, next_seq, level, clean_text, now),
                )
                if next_seq % 200 == 0:
                    conn.execute(
                        "DELETE FROM task_logs WHERE task_id = ? AND seq <= ?",
                        (task_id, max(0, next_seq - _MAX_DB_LOGS_PER_TASK)),
                    )

            bucket = self._tasks.get(task_id)
            if bucket is None:
                while len(self._tasks) >= self._max_tasks:
                    oldest_key = next(iter(self._tasks))
                    if oldest_key == GLOBAL_LOG_KEY and len(self._tasks) > 1:
                        keys = list(self._tasks.keys())
                        oldest_key = keys[1]
                    self._tasks.pop(oldest_key, None)
                    self._seq_by_task.pop(oldest_key, None)
                bucket = deque(maxlen=self._max_lines_per_task)
                self._tasks[task_id] = bucket
            self._seq_by_task[task_id] = next_seq
            bucket.append({"seq": next_seq, "level": level, "text": clean_text})
            return next_seq

    def append_batch(self, task_id: str, entries: list[dict[str, str]]) -> int:
        """Persist multiple log lines (e.g. streamed from Windows Worker) atomically."""
        if not entries:
            seq, _ = self.get_since(task_id, after=0)
            return seq
        now = time.time()
        last_seq = 0
        with self._lock:
            with db.connect_db(write=True) as conn:
                row = conn.execute(
                    "SELECT COALESCE(MAX(seq), 0) AS max_seq FROM task_logs WHERE task_id = ?",
                    (task_id,),
                ).fetchone()
                seq = int(row["max_seq"] if row else 0)
                for item in entries:
                    seq += 1
                    lvl = str(item.get("level") or "INFO")[:16]
                    txt = str(item.get("text") or "").rstrip()
                    conn.execute(
                        "INSERT INTO task_logs (task_id, seq, level, text, created_at) VALUES (?, ?, ?, ?, ?)",
                        (task_id, seq, lvl, txt, now),
                    )
                last_seq = seq
                if seq > _MAX_DB_LOGS_PER_TASK:
                    conn.execute(
                        "DELETE FROM task_logs WHERE task_id = ? AND seq <= ?",
                        (task_id, seq - _MAX_DB_LOGS_PER_TASK),
                    )
        return last_seq

    def get_since(
        self, task_id: str, after: int = 0
    ) -> tuple[int, list[dict[str, Any]]]:
        with self._lock:
            with db.connect_db(write=False) as conn:
                row = conn.execute(
                    "SELECT COALESCE(MAX(seq), 0) AS max_seq FROM task_logs WHERE task_id = ?",
                    (task_id,),
                ).fetchone()
                current_seq = int(row["max_seq"] if row else 0)
                if after >= current_seq:
                    return current_seq, []
                rows = conn.execute(
                    "SELECT seq, level, text FROM task_logs WHERE task_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?",
                    (task_id, after, self._max_lines_per_task),
                ).fetchall()
                return current_seq, [
                    {"seq": int(r["seq"]), "level": str(r["level"]), "text": str(r["text"])}
                    for r in rows
                ]

    def clear(self) -> None:
        with self._lock:
            self._tasks.clear()
            self._seq_by_task.clear()
            self._thread_task_map.clear()
            try:
                with db.connect_db(write=True) as conn:
                    conn.execute("DELETE FROM task_logs")
            except Exception:
                pass

    def _resolve_task_id(self, record: Any) -> str:
        extra_task = record["extra"].get("task_id")
        if isinstance(extra_task, str) and extra_task:
            return extra_task

        reporter = generation_progress._current.get()
        reporter_task = (
            getattr(reporter, "task_id", None) if reporter is not None else None
        )
        root_tid = log_scope_thread_id(record["thread"].id)
        if isinstance(reporter_task, str) and reporter_task:
            self.bind_thread_task(root_tid, reporter_task)
            return reporter_task

        with self._lock:
            mapped = self._thread_task_map.get(root_tid)
            if mapped:
                return mapped

        message = str(record.get("message", ""))
        match = _TASK_ID_RE.search(message)
        if match:
            return match.group(1)
        uuid_match = _UUID_RE.search(message)
        if uuid_match and ("Task" in message or "task" in message):
            return uuid_match.group(0)
        return GLOBAL_LOG_KEY

    def install(self) -> int:
        with self._lock:
            if self._sink_id is not None:
                return self._sink_id

            def _sink(message: Any) -> None:
                record = message.record
                task_id = self._resolve_task_id(record)
                level_name = str(record["level"].name)
                line = str(message)
                self.append(task_id, level_name, line)
                if task_id != GLOBAL_LOG_KEY:
                    self.append(GLOBAL_LOG_KEY, level_name, line)

            self._sink_id = logger.add(
                _sink,
                level=0,
                filter=runtime_log_filter,
                format=format_log_record,
                colorize=False,
            )
            return self._sink_id

    def uninstall(self) -> None:
        with self._lock:
            if self._sink_id is None:
                return
            try:
                logger.remove(self._sink_id)
            except ValueError:
                pass
            self._sink_id = None


log_buffer = TaskLogBuffer()
