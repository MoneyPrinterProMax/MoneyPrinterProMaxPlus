"""In-memory MCP session registry tracking active HTTP and stdio AI agent clients."""

from __future__ import annotations

import secrets
import threading
import time
from collections import OrderedDict
from typing import Any

STDIO_ACTIVE_TTL_SECONDS = 65.0
HTTP_ACTIVE_TTL_SECONDS = 300.0
HTTP_IDLE_TTL_SECONDS = 3600.0
MAX_TRACKED_SESSIONS = 32
MAX_ACTIVITY_EVENTS = 200
_VALID_EVENT_PHASES = frozenset({"started", "progress", "completed", "error"})

_STATE_RANK = {"connected": 0, "idle": 1, "disconnected": 2}


def generate_mcp_session_id(prefix: str = "http") -> str:
    """Return a URL-safe Mcp-Session-Id token."""
    clean_prefix = "".join(ch for ch in prefix if ch.isalnum() or ch in "-_") or "mcp"
    return f"{clean_prefix}-{secrets.token_urlsafe(18)}"


def _clean_text(value: Any, limit: int = 64) -> str:
    raw = "".join(ch for ch in str(value or "") if ch.isprintable()).strip()
    return raw[:limit]


def _derive_state(entry: dict[str, Any], now: float) -> str:
    if entry.get("disconnected_at") is not None:
        return "disconnected"
    age = max(0.0, now - float(entry.get("last_seen_at") or now))
    if entry.get("transport") == "stdio":
        return "connected" if age <= STDIO_ACTIVE_TTL_SECONDS else "disconnected"
    if age <= HTTP_ACTIVE_TTL_SECONDS:
        return "connected"
    if age <= HTTP_IDLE_TTL_SECONDS:
        return "idle"
    return "disconnected"


class McpSessionRegistry:
    """Thread-safe registry of active/recent MCP sessions & events (SQLite-backed when persist=True)."""

    def __init__(self, max_sessions: int = MAX_TRACKED_SESSIONS, *, persist: bool = False) -> None:
        self._max_sessions = max(1, max_sessions)
        self._persist = persist
        self._lock = threading.RLock()
        self._sessions: OrderedDict[str, dict[str, Any]] = OrderedDict()
        self._session_owners: dict[str, str] = {}
        self._events: list[dict[str, Any]] = []
        self._event_seq = 0

    def _db_mod(self):
        if not self._persist:
            return None
        try:
            from studio.backend import db

            return db
        except Exception:
            return None

    def clear(self) -> None:
        with self._lock:
            self._sessions.clear()
            self._session_owners.clear()
            self._events.clear()
            self._event_seq = 0
            db_mod = self._db_mod()
            if db_mod is not None:
                try:
                    with db_mod.connect_db(write=True) as conn:
                        conn.execute("DELETE FROM mcp_sessions")
                        conn.execute("DELETE FROM mcp_events")
                except Exception:
                    pass

    def has_session(self, session_id: str) -> bool:
        sid = _clean_text(session_id, limit=128)
        if not sid:
            return False
        with self._lock:
            db_mod = self._db_mod()
            if db_mod is not None:
                with db_mod.connect_db(write=False) as conn:
                    return (
                        conn.execute(
                            "SELECT 1 FROM mcp_sessions WHERE session_id = ?",
                            (sid,),
                        ).fetchone()
                        is not None
                    )
            return sid in self._sessions

    def check_owner(self, session_id: str, owner_key: str) -> bool:
        sid = _clean_text(session_id, limit=128)
        if not sid or not owner_key:
            return True
        with self._lock:
            recorded = self._session_owners.get(sid)
            return recorded is None or recorded == owner_key

    def register_or_touch(
        self,
        *,
        session_id: str,
        transport: str,
        client_name: str = "",
        client_version: str = "",
        protocol_version: str = "",
        activity: str = "",
        call_delta: int = 0,
        owner_key: str = "",
        now: float | None = None,
    ) -> dict[str, Any]:
        sid = _clean_text(session_id, limit=128)
        if not sid:
            sid = generate_mcp_session_id(transport or "mcp")
        norm_transport = "stdio" if transport == "stdio" else "http"
        ts = time.time() if now is None else float(now)

        clean_name = _clean_text(client_name, limit=64)
        clean_ver = _clean_text(client_version, limit=32)
        clean_proto = _clean_text(protocol_version, limit=32)
        clean_act = _clean_text(activity, limit=96)
        delta = max(0, int(call_delta))

        with self._lock:
            if owner_key:
                existing_owner = self._session_owners.get(sid)
                if existing_owner is not None and existing_owner != owner_key:
                    raise PermissionError("MCP session belongs to another token")
                self._session_owners.setdefault(sid, owner_key)
            db_mod = self._db_mod()
            if db_mod is not None:
                with db_mod.connect_db(write=True) as conn:
                    row = conn.execute(
                        "SELECT * FROM mcp_sessions WHERE session_id = ?",
                        (sid,),
                    ).fetchone()
                    if row is None:
                        entry = {
                            "session_id": sid,
                            "transport": norm_transport,
                            "client_name": clean_name
                            or ("mcp-stdio-client" if norm_transport == "stdio" else "mcp-http-client"),
                            "client_version": clean_ver,
                            "protocol_version": clean_proto,
                            "connected_at": ts,
                            "last_seen_at": ts,
                            "disconnected_at": None,
                            "last_activity": clean_act or "connect",
                            "call_count": delta,
                        }
                        conn.execute(
                            """
                            INSERT INTO mcp_sessions (
                                session_id, transport, client_name, client_version, protocol_version,
                                connected_at, last_seen_at, disconnected_at, last_activity, call_count
                            ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
                            """,
                            (
                                entry["session_id"],
                                entry["transport"],
                                entry["client_name"],
                                entry["client_version"],
                                entry["protocol_version"],
                                entry["connected_at"],
                                entry["last_seen_at"],
                                entry["last_activity"],
                                entry["call_count"],
                            ),
                        )
                    else:
                        entry = dict(row)
                        if entry.get("disconnected_at") is not None:
                            entry["connected_at"] = ts
                            entry["disconnected_at"] = None
                        entry["transport"] = norm_transport
                        entry["last_seen_at"] = ts
                        if clean_name:
                            entry["client_name"] = clean_name
                        if clean_ver:
                            entry["client_version"] = clean_ver
                        if clean_proto:
                            entry["protocol_version"] = clean_proto
                        if clean_act:
                            entry["last_activity"] = clean_act
                        entry["call_count"] = int(entry.get("call_count") or 0) + delta
                        conn.execute(
                            """
                            UPDATE mcp_sessions SET
                                transport = ?, client_name = ?, client_version = ?, protocol_version = ?,
                                connected_at = ?, last_seen_at = ?, disconnected_at = ?, last_activity = ?, call_count = ?
                            WHERE session_id = ?
                            """,
                            (
                                entry["transport"],
                                entry["client_name"],
                                entry["client_version"],
                                entry["protocol_version"],
                                entry["connected_at"],
                                entry["last_seen_at"],
                                entry["disconnected_at"],
                                entry["last_activity"],
                                entry["call_count"],
                                sid,
                            ),
                        )
                    conn.execute(
                        """
                        DELETE FROM mcp_sessions WHERE session_id NOT IN (
                            SELECT session_id FROM mcp_sessions
                            ORDER BY (disconnected_at IS NULL) DESC, last_seen_at DESC
                            LIMIT ?
                        )
                        """,
                        (self._max_sessions,),
                    )
                    kept_rows = conn.execute("SELECT session_id FROM mcp_sessions").fetchall()
                    kept_ids = {str(r["session_id"]) for r in kept_rows}
                    for known_sid in list(self._session_owners):
                        if known_sid not in kept_ids:
                            self._session_owners.pop(known_sid, None)
                    return {**entry, "state": _derive_state(entry, ts)}

            existing = self._sessions.get(sid)
            if existing is None:
                entry = {
                    "session_id": sid,
                    "transport": norm_transport,
                    "client_name": clean_name or (
                        "mcp-stdio-client" if norm_transport == "stdio" else "mcp-http-client"
                    ),
                    "client_version": clean_ver,
                    "protocol_version": clean_proto,
                    "connected_at": ts,
                    "last_seen_at": ts,
                    "disconnected_at": None,
                    "last_activity": clean_act or "connect",
                    "call_count": delta,
                }
                self._sessions[sid] = entry
            else:
                entry = existing
                if entry.get("disconnected_at") is not None:
                    entry["connected_at"] = ts
                    entry["disconnected_at"] = None
                entry["transport"] = norm_transport
                entry["last_seen_at"] = ts
                if clean_name:
                    entry["client_name"] = clean_name
                if clean_ver:
                    entry["client_version"] = clean_ver
                if clean_proto:
                    entry["protocol_version"] = clean_proto
                if clean_act:
                    entry["last_activity"] = clean_act
                entry["call_count"] = int(entry.get("call_count") or 0) + delta
                self._sessions.move_to_end(sid)

            while len(self._sessions) > self._max_sessions:
                disc_sid = next(
                    (k for k, v in self._sessions.items() if v.get("disconnected_at") is not None),
                    None,
                )
                if disc_sid is not None:
                    self._sessions.pop(disc_sid, None)
                    self._session_owners.pop(disc_sid, None)
                else:
                    evicted_sid, _ = self._sessions.popitem(last=False)
                    self._session_owners.pop(evicted_sid, None)

            return {**entry, "state": _derive_state(entry, ts)}

    def disconnect(self, session_id: str, *, now: float | None = None) -> bool:
        sid = _clean_text(session_id, limit=128)
        if not sid:
            return False
        ts = time.time() if now is None else float(now)
        with self._lock:
            db_mod = self._db_mod()
            if db_mod is not None:
                with db_mod.connect_db(write=True) as conn:
                    cur = conn.execute(
                        "UPDATE mcp_sessions SET disconnected_at = ?, last_seen_at = ? WHERE session_id = ?",
                        (ts, ts, sid),
                    )
                    return cur.rowcount > 0
            entry = self._sessions.get(sid)
            if entry is None:
                return False
            entry["disconnected_at"] = ts
            entry["last_seen_at"] = ts
            return True

    def snapshot(self, *, now: float | None = None) -> dict[str, Any]:
        ts = time.time() if now is None else float(now)
        with self._lock:
            db_mod = self._db_mod()
            if db_mod is not None:
                with db_mod.connect_db(write=False) as conn:
                    entries = [dict(r) for r in conn.execute("SELECT * FROM mcp_sessions").fetchall()]
            else:
                entries = list(self._sessions.values())

            rows: list[dict[str, Any]] = []
            connected_count = 0
            active_count = 0
            total_calls = 0
            last_activity_at: float | None = None

            for entry in entries:
                state = _derive_state(entry, ts)
                if state == "connected":
                    connected_count += 1
                    active_count += 1
                elif state == "idle":
                    active_count += 1

                calls = int(entry.get("call_count") or 0)
                total_calls += calls
                seen = float(entry.get("last_seen_at") or ts)
                if last_activity_at is None or seen > last_activity_at:
                    last_activity_at = seen

                rows.append(
                    {
                        "session_id": entry["session_id"],
                        "client_name": entry["client_name"],
                        "client_version": entry["client_version"],
                        "transport": entry["transport"],
                        "protocol_version": entry["protocol_version"],
                        "state": state,
                        "last_activity": entry["last_activity"],
                        "call_count": calls,
                        "connected_at": entry["connected_at"],
                        "last_seen_at": seen,
                    }
                )

        rows.sort(key=lambda r: (_STATE_RANK.get(r["state"], 9), -float(r["last_seen_at"])))
        return {
            "connected_count": connected_count,
            "active_count": active_count,
            "total_calls": total_calls,
            "last_activity_at": last_activity_at,
            "sessions": rows,
        }

    def record_event(
        self,
        *,
        session_id: str,
        transport: str = "http",
        client_name: str = "",
        tool_name: str,
        phase: str = "started",
        summary: str = "",
        entity_type: str = "",
        entity_id: str = "",
        project_id: str = "",
        task_id: str = "",
        progress_pct: int | None = None,
        now: float | None = None,
    ) -> dict[str, Any]:
        """Record one live MCP operation event into the bounded telemetry ring buffer."""
        ts = time.time() if now is None else float(now)
        sid = _clean_text(session_id, limit=128) or generate_mcp_session_id(transport or "mcp")
        norm_phase = phase if phase in _VALID_EVENT_PHASES else "started"
        clean_tool = _clean_text(tool_name, limit=64) or "tool"
        clean_summary = _clean_text(summary, limit=180) or clean_tool
        clean_client = _clean_text(client_name, limit=64)
        e_type = _clean_text(entity_type, limit=32)
        e_id = _clean_text(entity_id, limit=128)
        p_id = _clean_text(project_id, limit=64)
        t_id = _clean_text(task_id, limit=128)
        pct = max(0, min(100, int(progress_pct))) if progress_pct is not None else None

        with self._lock:
            touched = self.register_or_touch(
                session_id=sid,
                transport=transport,
                client_name=clean_client,
                activity=clean_tool,
                call_delta=0,
                now=ts,
            )
            db_mod = self._db_mod()
            if db_mod is not None:
                with db_mod.connect_db(write=True) as conn:
                    cur = conn.execute(
                        """
                        INSERT INTO mcp_events (
                            ts, session_id, transport, client_name, tool_name, phase, summary,
                            entity_type, entity_id, project_id, task_id, progress_pct
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            ts,
                            sid,
                            touched["transport"],
                            touched["client_name"],
                            clean_tool,
                            norm_phase,
                            clean_summary,
                            e_type,
                            e_id,
                            p_id,
                            t_id,
                            pct,
                        ),
                    )
                    seq = int(cur.lastrowid or 0)
                    if seq % 50 == 0:
                        conn.execute(
                            "DELETE FROM mcp_events WHERE seq <= ?",
                            (max(0, seq - MAX_ACTIVITY_EVENTS),),
                        )
                    return {
                        "seq": seq,
                        "ts": ts,
                        "session_id": sid,
                        "transport": touched["transport"],
                        "client_name": touched["client_name"],
                        "tool_name": clean_tool,
                        "phase": norm_phase,
                        "summary": clean_summary,
                        "entity_type": e_type,
                        "entity_id": e_id,
                        "project_id": p_id,
                        "task_id": t_id,
                        "progress_pct": pct,
                    }

            self._event_seq += 1
            evt: dict[str, Any] = {
                "seq": self._event_seq,
                "ts": ts,
                "session_id": sid,
                "transport": touched["transport"],
                "client_name": touched["client_name"],
                "tool_name": clean_tool,
                "phase": norm_phase,
                "summary": clean_summary,
                "entity_type": e_type,
                "entity_id": e_id,
                "project_id": p_id,
                "task_id": t_id,
                "progress_pct": pct,
            }
            self._events.append(evt)
            if len(self._events) > MAX_ACTIVITY_EVENTS:
                del self._events[:-MAX_ACTIVITY_EVENTS]
            return dict(evt)

    def events_since(
        self, after_seq: int = 0, limit: int = 40, *, now: float | None = None
    ) -> dict[str, Any]:
        """Return incremental MCP events since after_seq plus current active task indicator."""
        ts = time.time() if now is None else float(now)
        bounded_limit = max(1, min(MAX_ACTIVITY_EVENTS, int(limit)))
        with self._lock:
            db_mod = self._db_mod()
            if db_mod is not None:
                with db_mod.connect_db(write=False) as conn:
                    rows = [
                        dict(r)
                        for r in conn.execute(
                            "SELECT * FROM mcp_events ORDER BY seq DESC LIMIT ?",
                            (MAX_ACTIVITY_EVENTS,),
                        ).fetchall()
                    ]
                events_asc = list(reversed(rows))
                latest_seq = int(events_asc[-1]["seq"]) if events_asc else 0
            else:
                events_asc = self._events
                latest_seq = self._event_seq

            delta = [dict(ev) for ev in events_asc if int(ev["seq"]) > after_seq]
            if len(delta) > bounded_limit:
                delta = delta[-bounded_limit:]

            closed_keys: set[tuple[str, str]] = set()
            active_event: dict[str, Any] | None = None
            for ev in reversed(events_asc):
                key = (str(ev["session_id"]), str(ev["tool_name"]))
                if ev["phase"] in {"completed", "error"}:
                    closed_keys.add(key)
                    continue
                if key not in closed_keys and (ts - float(ev["ts"])) <= 120.0:
                    active_event = dict(ev)
                    break

            latest_event = dict(events_asc[-1]) if events_asc else None
            snap = self.snapshot(now=ts)
            return {
                "latest_seq": latest_seq,
                "active_event": active_event,
                "latest_event": latest_event,
                "events": delta,
                **snap,
            }


mcp_session_registry = McpSessionRegistry(persist=True)
