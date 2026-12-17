"""Streamable HTTP /mcp endpoint, session heartbeats, and live MCP status route."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import httpx
from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, Field

from studio.mcp import DEFAULT_PROTOCOL_VERSION
from studio.mcp.protocol import McpProtocolServer, inspect_jsonrpc_activity
from studio.mcp.session_registry import generate_mcp_session_id, mcp_session_registry
from studio.mcp.tools import McpToolError, get_tool_definitions


class McpHeartbeatRequest(BaseModel):
    session_id: str = Field(min_length=1, max_length=128)
    event: str = Field(default="heartbeat", max_length=32)
    transport: str = Field(default="stdio", max_length=16)
    client_name: str = Field(default="", max_length=64)
    client_version: str = Field(default="", max_length=32)
    protocol_version: str = Field(default="", max_length=32)
    activity: str = Field(default="", max_length=96)


class McpActivityEventRequest(BaseModel):
    session_id: str = Field(min_length=1, max_length=128)
    transport: str = Field(default="stdio", max_length=16)
    client_name: str = Field(default="", max_length=64)
    tool_name: str = Field(min_length=1, max_length=64)
    phase: str = Field(default="started", max_length=16)
    summary: str = Field(default="", max_length=180)
    entity_type: str = Field(default="", max_length=32)
    entity_id: str = Field(default="", max_length=128)
    project_id: str = Field(default="", max_length=64)
    task_id: str = Field(default="", max_length=128)
    progress_pct: int | None = Field(default=None, ge=0, le=100)


def _extract_error_detail(response: httpx.Response) -> str:
    try:
        parsed = response.json()
    except ValueError:
        text = response.text.strip()
        return text[:400] if text else f"HTTP {response.status_code}"
    if isinstance(parsed, dict):
        msg = parsed.get("message") or parsed.get("detail") or parsed.get("error")
        if msg:
            return str(msg)
    return f"HTTP {response.status_code}"


class AsgiRequester:
    """In-process ASGI requester backed by httpx.ASGITransport."""

    def __init__(self, incoming: Request) -> None:
        self._app = incoming.app
        self._base_url = str(incoming.base_url).rstrip("/") or "http://127.0.0.1"
        self._headers: dict[str, str] = {"x-studio-mcp-internal": "1"}
        token = incoming.headers.get("x-studio-token")
        if token:
            self._headers["x-studio-token"] = token
        auth = incoming.headers.get("authorization")
        if auth:
            self._headers["authorization"] = auth

    async def request_json(
        self,
        method: str,
        path: str,
        *,
        query: dict[str, Any] | None = None,
        json_body: Any = None,
        multipart_file: tuple[str, str, bytes, str] | None = None,
    ) -> Any:
        transport = httpx.ASGITransport(app=self._app)
        kwargs: dict[str, Any] = {"headers": dict(self._headers)}
        if query:
            kwargs["params"] = {k: v for k, v in query.items() if v is not None}
        if multipart_file is not None:
            field_name, filename, content_bytes, mime_type = multipart_file
            kwargs["files"] = {field_name: (filename, content_bytes, mime_type)}
        elif json_body is not None:
            kwargs["json"] = json_body

        async with httpx.AsyncClient(
            transport=transport,
            base_url=self._base_url,
            timeout=120.0,
        ) as client:
            resp = await client.request(method.upper(), path, **kwargs)

        if resp.status_code >= 400:
            raise McpToolError(f"HTTP {resp.status_code}: {_extract_error_detail(resp)}")
        if not resp.content:
            return {}
        try:
            return resp.json()
        except ValueError as exc:
            raise McpToolError(f"Invalid JSON response from {path}: {exc}") from exc

    async def download_file(self, path: str, destination: Path) -> int:
        raise McpToolError("Local file download is only available over stdio transport")


def _request_owner_key(request: Request) -> str:
    user = getattr(request.state, "auth_user", None)
    if isinstance(user, dict):
        if user.get("token_id"):
            return f"tok:{user['token_id']}"
        if user.get("id"):
            return f"usr:{user['id']}"
    return str(getattr(request.state, "auth_kind", "") or "anon")


def create_mcp_router(allowed_origins: list[str]) -> APIRouter:
    """Build router serving Streamable HTTP MCP and live session telemetry."""
    router = APIRouter(tags=["MCP"])
    normalized_origins = {o.rstrip("/") for o in allowed_origins if o}
    allow_any_origin = "*" in normalized_origins

    def _check_origin(request: Request) -> JSONResponse | None:
        origin = request.headers.get("origin", "").strip()
        if not origin or allow_any_origin:
            return None
        if origin.rstrip("/") not in normalized_origins:
            return JSONResponse(
                status_code=403,
                content={
                    "code": "FORBIDDEN_ORIGIN",
                    "message": "Origin is not allowed for MCP endpoint",
                },
                headers={"Cache-Control": "no-store"},
            )
        return None

    async def _handle_post(request: Request) -> Response:
        origin_err = _check_origin(request)
        if origin_err is not None:
            return origin_err

        content_type = request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
        if content_type != "application/json":
            return JSONResponse(
                status_code=415,
                content={
                    "code": "UNSUPPORTED_MEDIA_TYPE",
                    "message": "Content-Type must be application/json",
                },
                headers={"Cache-Control": "no-store"},
            )

        try:
            payload = await request.json()
        except ValueError as exc:
            return JSONResponse(
                status_code=400,
                content={
                    "jsonrpc": "2.0",
                    "id": None,
                    "error": {"code": -32700, "message": f"Parse error: {exc}"},
                },
                headers={"Cache-Control": "no-store"},
            )

        info = inspect_jsonrpc_activity(payload)
        incoming_sid = request.headers.get("mcp-session-id", "").strip()
        owner_key = _request_owner_key(request)
        response_headers = {"Cache-Control": "no-store"}
        if info["has_initialize"]:
            sid = generate_mcp_session_id("http")
            mcp_session_registry.register_or_touch(
                session_id=sid,
                transport="http",
                client_name=info["client_name"] or "mcp-http-client",
                client_version=info["client_version"],
                protocol_version=info["protocol_version"],
                activity=info["activity"] or "initialize",
                call_delta=info["tool_call_count"],
                owner_key=owner_key,
            )
            response_headers["Mcp-Session-Id"] = sid
        elif incoming_sid:
            if not mcp_session_registry.check_owner(incoming_sid, owner_key):
                return JSONResponse(
                    status_code=403,
                    content={
                        "code": "FORBIDDEN_MCP_SESSION",
                        "message": "MCP session belongs to another token",
                    },
                    headers=response_headers,
                )
            if mcp_session_registry.has_session(incoming_sid):
                sid = incoming_sid
                mcp_session_registry.register_or_touch(
                    session_id=sid,
                    transport="http",
                    client_name="",
                    activity=info["activity"],
                    call_delta=info["tool_call_count"],
                    owner_key=owner_key,
                )
                response_headers["Mcp-Session-Id"] = sid
            else:
                sid = f"http-stateless-{owner_key}"
                mcp_session_registry.register_or_touch(
                    session_id=sid,
                    transport="http",
                    client_name="mcp-http-client",
                    activity=info["activity"],
                    call_delta=info["tool_call_count"],
                    owner_key=owner_key,
                )
        else:
            sid = f"http-stateless-{owner_key}"
            mcp_session_registry.register_or_touch(
                session_id=sid,
                transport="http",
                client_name="mcp-http-client",
                activity=info["activity"],
                call_delta=info["tool_call_count"],
                owner_key=owner_key,
            )

        resolved_client_name = info["client_name"] or ("" if sid == incoming_sid else "mcp-http-client")

        def _http_event_sink(evt: dict[str, Any]) -> None:
            mcp_session_registry.record_event(
                session_id=sid,
                transport="http",
                client_name=resolved_client_name,
                tool_name=str(evt.get("tool_name") or ""),
                phase=str(evt.get("phase") or "started"),
                summary=str(evt.get("summary") or ""),
                entity_type=str(evt.get("entity_type") or ""),
                entity_id=str(evt.get("entity_id") or ""),
                project_id=str(evt.get("project_id") or ""),
                task_id=str(evt.get("task_id") or ""),
                progress_pct=evt.get("progress_pct"),
            )

        public_base_url = str(request.base_url).rstrip("/")
        server = McpProtocolServer(
            AsgiRequester(request),
            public_base_url=public_base_url,
            include_local_file_tools=False,
            event_sink=_http_event_sink,
        )
        result = await server.handle_payload(payload)
        if result is None:
            return Response(status_code=202, headers=response_headers)
        return JSONResponse(content=result, headers=response_headers)

    async def _handle_get(request: Request) -> Response:
        origin_err = _check_origin(request)
        if origin_err is not None:
            return origin_err
        return Response(
            status_code=405,
            headers={"Allow": "POST, DELETE", "Cache-Control": "no-store"},
        )

    async def _handle_delete(request: Request) -> Response:
        origin_err = _check_origin(request)
        if origin_err is not None:
            return origin_err
        incoming_sid = request.headers.get("mcp-session-id", "").strip()
        owner_key = _request_owner_key(request)
        if incoming_sid:
            if not mcp_session_registry.check_owner(incoming_sid, owner_key):
                return JSONResponse(
                    status_code=403,
                    content={
                        "code": "FORBIDDEN_MCP_SESSION",
                        "message": "MCP session belongs to another token",
                    },
                    headers={"Cache-Control": "no-store"},
                )
            mcp_session_registry.disconnect(incoming_sid)
        return Response(status_code=204, headers={"Cache-Control": "no-store"})

    for route_path in ("/mcp", "/api/studio/mcp"):
        router.add_api_route(route_path, _handle_post, methods=["POST"])
        router.add_api_route(route_path, _handle_get, methods=["GET"])
        router.add_api_route(route_path, _handle_delete, methods=["DELETE"])

    @router.post("/api/studio/mcp/sessions/heartbeat")
    def report_mcp_heartbeat(body: McpHeartbeatRequest, request: Request) -> Response:
        owner_key = _request_owner_key(request)
        if not mcp_session_registry.check_owner(body.session_id, owner_key):
            return JSONResponse(
                status_code=403,
                content={
                    "code": "FORBIDDEN_MCP_SESSION",
                    "message": "MCP session belongs to another token",
                },
            )
        if body.event == "disconnect":
            mcp_session_registry.disconnect(body.session_id)
            return JSONResponse(content={"ok": True})
        mcp_session_registry.register_or_touch(
            session_id=body.session_id,
            transport="stdio" if body.transport != "http" else "http",
            client_name=body.client_name,
            client_version=body.client_version,
            protocol_version=body.protocol_version,
            activity=body.activity,
            call_delta=1 if body.event == "tool_call" else 0,
            owner_key=owner_key,
        )
        return JSONResponse(content={"ok": True})

    @router.post("/api/studio/mcp/events")
    def post_mcp_event(body: McpActivityEventRequest, request: Request) -> Response:
        owner_key = _request_owner_key(request)
        if not mcp_session_registry.check_owner(body.session_id, owner_key):
            return JSONResponse(
                status_code=403,
                content={
                    "code": "FORBIDDEN_MCP_SESSION",
                    "message": "MCP session belongs to another token",
                },
            )
        evt = mcp_session_registry.record_event(
            session_id=body.session_id,
            transport="stdio" if body.transport != "http" else "http",
            client_name=body.client_name,
            tool_name=body.tool_name,
            phase=body.phase,
            summary=body.summary,
            entity_type=body.entity_type,
            entity_id=body.entity_id,
            project_id=body.project_id,
            task_id=body.task_id,
            progress_pct=body.progress_pct,
        )
        return JSONResponse(content={"ok": True, "event": evt})

    @router.get("/api/studio/mcp/events")
    def get_mcp_events(
        after: int = 0,
        limit: int = 40,
    ) -> dict[str, Any]:
        return mcp_session_registry.events_since(after_seq=max(0, after), limit=limit)

    @router.get("/api/studio/mcp/status")
    async def get_mcp_status(request: Request) -> dict[str, Any]:
        ping_res = await McpProtocolServer(
            AsgiRequester(request),
            public_base_url=str(request.base_url).rstrip("/"),
            include_local_file_tools=False,
        ).handle_payload({"jsonrpc": "2.0", "id": 0, "method": "ping"})
        server_ready = isinstance(ping_res, dict) and ping_res.get("result") == {}
        return {
            "server_ready": server_ready,
            "protocol_version": DEFAULT_PROTOCOL_VERSION,
            "http_tools_count": len(get_tool_definitions(include_local_file_tools=False)),
            "stdio_tools_count": len(get_tool_definitions(include_local_file_tools=True)),
            **mcp_session_registry.snapshot(),
        }

    return router
