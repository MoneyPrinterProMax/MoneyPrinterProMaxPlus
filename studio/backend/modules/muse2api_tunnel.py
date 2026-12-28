"""Authenticated reverse WebSocket tunnel routing muse2api requests from VPS Gateway to a Worker PC."""

from __future__ import annotations

import asyncio
import base64
import binascii
from collections.abc import Callable
import concurrent.futures
import logging
import os
import secrets
import threading
import time
import uuid
from typing import Any

import httpx
from fastapi import WebSocket, WebSocketDisconnect

from studio.backend.errors import StudioHttpError

logger = logging.getLogger(__name__)

_MAX_TUNNEL_BODY_BYTES = 128 * 1024 * 1024
_ALLOWED_TUNNEL_PREFIXES = ("/v1/", "/admin/", "/__worker__/")


def validate_tunnel_path(path: str) -> str:
    """Restrict forwarded paths to muse2api REST routes or /__worker__/ control calls."""
    raw = str(path or "").strip()
    if (
        not raw
        or not raw.startswith("/")
        or "\\" in raw
        or "://" in raw
        or ".." in raw.split("/")
    ):
        raise StudioHttpError(400, f"Đường dẫn tunnel không hợp lệ: {raw[:80]}", "INVALID_TUNNEL_PATH")
    if raw == "/healthz" or raw.startswith(_ALLOWED_TUNNEL_PREFIXES):
        return raw
    raise StudioHttpError(400, f"Đường dẫn tunnel không được phép: {raw[:80]}", "INVALID_TUNNEL_PATH")


def _extract_ws_bearer(websocket: WebSocket) -> str:
    provided = websocket.headers.get("x-studio-token", "").strip()
    if provided:
        return provided
    auth = websocket.headers.get("authorization", "").strip()
    if len(auth) >= 7 and auth[:7].lower() == "bearer ":
        return auth[7:].strip()
    return ""


def authenticate_worker_token(provided: str) -> tuple[bool, str]:
    """Validate a Worker token or fallback loopback mode."""
    from studio.backend.routers import auth as auth_router

    clean = str(provided or "").strip()
    expected_session = os.environ.get("STUDIO_SESSION_TOKEN", "").strip()
    worker_env_token = os.environ.get("STUDIO_WORKER_TOKEN", "").strip()

    if clean and expected_session and secrets.compare_digest(
        clean.encode("utf-8"), expected_session.encode("utf-8")
    ):
        return True, "session_token"

    if clean and worker_env_token and secrets.compare_digest(
        clean.encode("utf-8"), worker_env_token.encode("utf-8")
    ):
        return True, "worker"

    if clean:
        token_user = auth_router.authenticate_api_token(clean)
        if token_user is None:
            return False, "INVALID_TOKEN"
        if str(token_user.get("token_kind") or "") != "worker":
            return False, "FORBIDDEN_TOKEN_SCOPE"
        if token_user.get("must_change_password"):
            return False, "PASSWORD_CHANGE_REQUIRED"
        enforce_2fa = os.environ.get("STUDIO_ENFORCE_2FA", "").strip() == "1"
        has_mfa = bool(token_user.get("totp_enabled_at")) or int(token_user.get("passkey_count") or 0) > 0
        if (enforce_2fa or token_user.get("two_factor_required")) and not has_mfa:
            return False, "TWO_FACTOR_SETUP_REQUIRED"
        return True, "worker"

    require_auth = (
        bool(expected_session)
        or auth_router.user_count() > 0
        or os.environ.get("STUDIO_REQUIRE_AUTH", "").strip() == "1"
    )
    if require_auth:
        return False, "UNAUTHORIZED"
    return True, "loopback"


def authenticate_worker_websocket(websocket: WebSocket) -> tuple[bool, str]:
    """Enforce Gateway worker authentication from HTTP WebSocket headers."""
    return authenticate_worker_token(_extract_ws_bearer(websocket))


def _is_extension_origin(origin: str) -> bool:
    return origin.strip().lower().startswith(
        ("chrome-extension://", "extension://", "moz-extension://", "safari-web-extension://")
    )


def _is_ws_origin_allowed(websocket: WebSocket) -> bool:
    """Allow native workers (empty Origin), browser extensions, and configured Studio origins."""
    origin = websocket.headers.get("origin", "").strip().rstrip("/")
    if not origin or _is_extension_origin(origin):
        return True
    from studio.backend import server as backend_server

    allowed = {o.rstrip("/") for o in backend_server._build_allowed_origins()}
    if "*" in allowed or origin in allowed:
        return True
    proto = (
        websocket.headers.get("x-forwarded-proto", "").split(",")[0].strip().lower()
        or websocket.url.scheme.strip().lower()
    )
    http_proto = "https" if proto in {"wss", "https"} else "http"
    host = websocket.headers.get("host", "").strip() or websocket.url.netloc
    return bool(host and origin == f"{http_proto}://{host}".rstrip("/"))


class _TunnelSession:
    def __init__(
        self,
        *,
        session_id: str,
        worker_id: str,
        hostname: str,
        websocket: WebSocket,
        loop: asyncio.AbstractEventLoop,
        remote_info: dict[str, Any],
    ) -> None:
        self.session_id = session_id
        self.worker_id = worker_id
        self.hostname = hostname
        self.websocket = websocket
        self.loop = loop
        now = time.time()
        self.connected_at = now
        self.last_seen_at = now
        self.remote_info = dict(remote_info)
        self.pending: dict[str, concurrent.futures.Future[httpx.Response]] = {}
        self.send_lock = asyncio.Lock()

    async def send_frame(self, frame: dict[str, Any]) -> None:
        async with self.send_lock:
            await self.websocket.send_json(frame)


class Muse2ApiWorkerTunnelHub:
    """Thread-safe registry bridging synchronous backend callers to the live Worker WebSocket."""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._session: _TunnelSession | None = None
        self._on_connected: Callable[[str], None] | None = None
        self._on_browser_account: Callable[[str, dict[str, Any]], dict[str, Any]] | None = None
        self._on_companion_profiles: Callable[[str, dict[str, Any]], dict[str, Any]] | None = None

    def set_on_connected(self, cb: Callable[[str], None] | None) -> None:
        with self._lock:
            self._on_connected = cb

    def set_on_browser_account(
        self, cb: Callable[[str, dict[str, Any]], dict[str, Any]] | None
    ) -> None:
        with self._lock:
            self._on_browser_account = cb

    def set_on_companion_profiles(
        self, cb: Callable[[str, dict[str, Any]], dict[str, Any]] | None
    ) -> None:
        with self._lock:
            self._on_companion_profiles = cb

    def get_tunnel_snapshot(self) -> dict[str, Any]:
        with self._lock:
            sess = self._session
            if sess is None:
                return {
                    "connected": False,
                    "session_id": "",
                    "worker_id": "",
                    "hostname": "",
                    "connected_at": 0.0,
                    "last_seen_at": 0.0,
                    "remote_info": {},
                }
            return {
                "connected": True,
                "session_id": sess.session_id,
                "worker_id": sess.worker_id,
                "hostname": sess.hostname,
                "connected_at": sess.connected_at,
                "last_seen_at": sess.last_seen_at,
                "remote_info": dict(sess.remote_info),
            }

    def register_session(self, session: _TunnelSession) -> _TunnelSession | None:
        with self._lock:
            previous = self._session
            self._session = session
            return previous

    def unregister_session(self, session_id: str, reason: str = "Worker tunnel disconnected") -> None:
        with self._lock:
            sess = self._session
            if sess is None or sess.session_id != session_id:
                return
            self._session = None
            pending_items = list(sess.pending.values())
            sess.pending.clear()
        for fut in pending_items:
            if not fut.done():
                fut.set_exception(httpx.ConnectError(reason))

    def update_remote_info(self, session_id: str, info: dict[str, Any] | None) -> None:
        if not isinstance(info, dict):
            return
        with self._lock:
            sess = self._session
            if sess is not None and sess.session_id == session_id:
                sess.last_seen_at = time.time()
                sess.remote_info.update(info)

    def resolve_response(self, session_id: str, frame: dict[str, Any]) -> None:
        req_id = str(frame.get("req_id") or "")
        if not req_id:
            return
        with self._lock:
            sess = self._session
            if sess is None or sess.session_id != session_id:
                return
            sess.last_seen_at = time.time()
            fut = sess.pending.pop(req_id, None)
        if fut is None or fut.done():
            return

        if frame.get("type") == "http_error":
            err_msg = str(frame.get("error") or "Worker tunnel request error")
            fut.set_exception(httpx.ConnectError(err_msg))
            return

        try:
            raw_b64 = str(frame.get("body_b64") or "")
            raw_bytes = base64.b64decode(raw_b64, validate=True) if raw_b64 else b""
            if len(raw_bytes) > _MAX_TUNNEL_BODY_BYTES:
                raise ValueError("Worker response exceeds 128 MB limit")
            status = int(frame.get("status") or 502)
            raw_headers = frame.get("headers") if isinstance(frame.get("headers"), dict) else {}
            safe_headers = {str(k): str(v) for k, v in raw_headers.items()}
            resp = httpx.Response(status_code=status, headers=safe_headers, content=raw_bytes)
            fut.set_result(resp)
        except (ValueError, binascii.Error) as exc:
            fut.set_exception(httpx.ConnectError(f"Invalid response payload from worker: {exc}"))

    def request_over_tunnel(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
        json_body: Any = None,
        timeout: float = 30.0,
    ) -> httpx.Response:
        clean_path = validate_tunnel_path(path)
        with self._lock:
            sess = self._session
            if sess is None:
                raise httpx.ConnectError("No muse2api worker tunnel connected")
            req_id = uuid.uuid4().hex
            fut: concurrent.futures.Future[httpx.Response] = concurrent.futures.Future()
            sess.pending[req_id] = fut
            loop = sess.loop

        frame = {
            "type": "http_request",
            "req_id": req_id,
            "method": method.upper(),
            "path": clean_path,
            "params": {k: v for k, v in (params or {}).items() if v is not None},
            "headers": dict(headers or {}),
            "json": json_body,
        }
        send_fut: concurrent.futures.Future[None] | None = None
        try:
            send_fut = asyncio.run_coroutine_threadsafe(sess.send_frame(frame), loop)
            send_fut.result(timeout=min(60.0, max(5.0, float(timeout))))
            return fut.result(timeout=max(1.0, float(timeout)))
        except concurrent.futures.TimeoutError as exc:
            if send_fut is not None and not send_fut.done():
                send_fut.cancel()
            raise httpx.ReadTimeout(f"Worker tunnel timed out on {method.upper()} {clean_path}") from exc
        except httpx.HTTPError:
            raise
        except Exception as exc:
            raise httpx.ConnectError(f"Worker tunnel send failed: {exc}") from exc
        finally:
            with self._lock:
                if self._session is sess:
                    sess.pending.pop(req_id, None)

    def reset_for_tests(self) -> None:
        with self._lock:
            sess = self._session
            self._session = None
            pending_items = list(sess.pending.values()) if sess is not None else []
            if sess is not None:
                sess.pending.clear()
        for fut in pending_items:
            if not fut.done():
                fut.set_exception(httpx.ConnectError("Tunnel reset for test"))

    def is_desktop_worker_connected(self) -> bool:
        with self._lock:
            sess = self._session
            return sess is not None and not sess.worker_id.startswith("ext_")

    def send_desktop_notification(self, payload: dict[str, Any]) -> int:
        with self._lock:
            sess = self._session
            if sess is None or sess.worker_id.startswith("ext_"):
                return 0
            loop = sess.loop
        frame = {"type": "desktop_notification", **payload}
        try:
            send_fut = asyncio.run_coroutine_threadsafe(sess.send_frame(frame), loop)
            send_fut.result(timeout=3.0)
            return 1
        except Exception:
            return 0


hub = Muse2ApiWorkerTunnelHub()


async def _run_browser_account_sync(
    cb: Callable[[str, dict[str, Any]], dict[str, Any]] | None,
    session: _TunnelSession,
    frame: dict[str, Any],
) -> None:
    req_id = str(frame.get("req_id") or "")
    if cb is None:
        resp_payload: dict[str, Any] = {"ok": False, "error": "Sync handler unavailable"}
    else:
        try:
            resp_payload = await asyncio.to_thread(cb, session.session_id, frame)
        except Exception as exc:
            resp_payload = {"ok": False, "error": str(getattr(exc, "message", exc))[:200]}
    try:
        await session.send_frame({"type": "browser_account_synced", "req_id": req_id, **resp_payload})
    except Exception:
        pass


async def _run_companion_profiles_sync(
    cb: Callable[[str, dict[str, Any]], dict[str, Any]] | None,
    session: _TunnelSession,
    frame: dict[str, Any],
) -> None:
    req_id = str(frame.get("req_id") or "")
    if cb is None:
        resp_payload: dict[str, Any] = {"ok": False, "error": "Sync handler unavailable"}
    else:
        try:
            resp_payload = await asyncio.to_thread(cb, session.session_id, frame)
        except Exception as exc:
            resp_payload = {"ok": False, "error": str(getattr(exc, "message", exc))[:200]}
    try:
        await session.send_frame({"type": "companion_profiles_synced", "req_id": req_id, **resp_payload})
    except Exception:
        pass


async def handle_worker_tunnel_ws(websocket: WebSocket) -> None:
    """Authenticate Worker WebSocket connection (headers or first hello frame) and relay RPC frames."""
    if not _is_ws_origin_allowed(websocket):
        await websocket.close(code=4403, reason="FORBIDDEN_ORIGIN")
        return

    header_tok = _extract_ws_bearer(websocket)
    needs_hello_auth = False
    if header_tok:
        ok, auth_reason = authenticate_worker_token(header_tok)
        if not ok:
            close_code = 4401 if auth_reason in {"UNAUTHORIZED", "INVALID_TOKEN"} else 4403
            await websocket.close(code=close_code, reason=auth_reason)
            return
    else:
        ok_anon, reason_anon = authenticate_worker_token("")
        if not ok_anon:
            if not _is_extension_origin(websocket.headers.get("origin", "")):
                await websocket.close(code=4401, reason=reason_anon)
                return
            needs_hello_auth = True

    await websocket.accept()
    session_id = uuid.uuid4().hex[:12]
    loop = asyncio.get_running_loop()

    try:
        hello = await asyncio.wait_for(websocket.receive_json(), timeout=15.0)
    except Exception:
        await websocket.close(code=4400, reason="HELLO_REQUIRED")
        return

    if not isinstance(hello, dict) or hello.get("type") != "hello":
        await websocket.close(code=4400, reason="INVALID_HELLO")
        return

    if needs_hello_auth:
        hello_tok = str(hello.get("token") or "").strip()
        ok, auth_reason = authenticate_worker_token(hello_tok)
        if not ok:
            close_code = 4401 if auth_reason in {"UNAUTHORIZED", "INVALID_TOKEN"} else 4403
            await websocket.close(code=close_code, reason=auth_reason)
            return

    worker_id = str(hello.get("worker_id") or f"wrk_{session_id}").strip()[:64]
    hostname = str(hello.get("hostname") or "windows-worker").strip()[:128]
    raw_info = hello.get("info") if isinstance(hello.get("info"), dict) else {}

    cur_snap = hub.get_tunnel_snapshot()
    if (
        cur_snap["connected"]
        and str(cur_snap["worker_id"]).startswith("cmp_")
        and worker_id.startswith("ext_")
    ):
        await websocket.close(code=4403, reason="COMPANION_ACTIVE")
        return

    session = _TunnelSession(
        session_id=session_id,
        worker_id=worker_id,
        hostname=hostname,
        websocket=websocket,
        loop=loop,
        remote_info=raw_info,
    )
    previous = hub.register_session(session)
    if previous is not None:
        for fut in previous.pending.values():
            if not fut.done():
                fut.set_exception(httpx.ConnectError("Superseded by newer worker connection"))
        previous.pending.clear()
        try:
            await previous.websocket.close(code=4000, reason="SUPERSEDED")
        except Exception:
            pass

    logger.info("Connected muse2api worker tunnel worker_id=%s hostname=%s", worker_id, hostname)
    await session.send_frame({"type": "hello_ack", "session_id": session_id, "ts": time.time()})

    with hub._lock:
        on_connected = hub._on_connected
        on_browser_account = hub._on_browser_account
        on_companion_profiles = hub._on_companion_profiles
    if on_connected is not None:
        threading.Thread(
            target=on_connected,
            args=(session_id,),
            name=f"muse2api-worker-sync-{session_id[:6]}",
            daemon=True,
        ).start()

    bg_tasks: set[asyncio.Task[Any]] = set()
    try:
        while True:
            frame = await asyncio.wait_for(websocket.receive_json(), timeout=75.0)
            if not isinstance(frame, dict):
                continue
            ftype = str(frame.get("type") or "")
            if ftype in {"http_response", "http_error"}:
                hub.resolve_response(session_id, frame)
            elif ftype == "status_report":
                hub.update_remote_info(session_id, frame.get("info"))
            elif ftype == "sync_browser_account":
                # Run off-loop so initial /__worker__/sync can exchange RPC frames on this WS.
                task = asyncio.create_task(
                    _run_browser_account_sync(on_browser_account, session, frame)
                )
                bg_tasks.add(task)
                task.add_done_callback(bg_tasks.discard)
            elif ftype == "sync_companion_profiles":
                task = asyncio.create_task(
                    _run_companion_profiles_sync(on_companion_profiles, session, frame)
                )
                bg_tasks.add(task)
                task.add_done_callback(bg_tasks.discard)
            elif ftype == "ping":
                hub.update_remote_info(session_id, frame.get("info"))
                await session.send_frame({"type": "pong", "ts": time.time()})
    except WebSocketDisconnect:
        pass
    except Exception as exc:
        logger.debug("Worker tunnel %s closed with error: %s", worker_id, exc)
    finally:
        for task in list(bg_tasks):
            task.cancel()
        hub.unregister_session(session_id)
        logger.info("Disconnected muse2api worker tunnel worker_id=%s", worker_id)
