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
    """Thread-safe bounded RAM registry of active and recent MCP client sessions."""

    def __init__(self, max_sessions: int = MAX_TRACKED_SESSIONS) -> None:
        self._max_sessions = max(1, max_sessions)
        self._lock = threading.RLock()
        self._sessions: OrderedDict[str, dict[str, Any]] = OrderedDict()

    def clear(self) -> None:
        with self._lock:
            self._sessions.clear()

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
            existing = self._sessions.get(sid)
            if existing is None:
                entry: dict[str, Any] = {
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
                self._sessions.popitem(last=False)

            return {**entry, "state": _derive_state(entry, ts)}

    def disconnect(self, session_id: str, *, now: float | None = None) -> bool:
        sid = _clean_text(session_id, limit=128)
        if not sid:
            return False
        ts = time.time() if now is None else float(now)
        with self._lock:
            entry = self._sessions.get(sid)
            if entry is None:
                return False
            entry["disconnected_at"] = ts
            entry["last_seen_at"] = ts
            return True

    def snapshot(self, *, now: float | None = None) -> dict[str, Any]:
        ts = time.time() if now is None else float(now)
        with self._lock:
            rows: list[dict[str, Any]] = []
            connected_count = 0
            active_count = 0
            total_calls = 0
            last_activity_at: float | None = None

            for entry in self._sessions.values():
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


mcp_session_registry = McpSessionRegistry()
