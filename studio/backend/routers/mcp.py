"""Streamable HTTP /mcp endpoint forwarding in-process to FastAPI Studio/v1 routes."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import httpx
from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, Response

from studio.mcp.protocol import McpProtocolServer
from studio.mcp.tools import McpToolError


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
        self._headers: dict[str, str] = {}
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


def create_mcp_router(allowed_origins: list[str]) -> APIRouter:
    """Build router serving stateless Streamable HTTP MCP on /mcp and /api/studio/mcp."""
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

        public_base_url = str(request.base_url).rstrip("/")
        server = McpProtocolServer(
            AsgiRequester(request),
            public_base_url=public_base_url,
            include_local_file_tools=False,
        )
        result = await server.handle_payload(payload)
        if result is None:
            return Response(status_code=202, headers={"Cache-Control": "no-store"})
        return JSONResponse(content=result, headers={"Cache-Control": "no-store"})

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
        return Response(status_code=204, headers={"Cache-Control": "no-store"})

    for route_path in ("/mcp", "/api/studio/mcp"):
        router.add_api_route(route_path, _handle_post, methods=["POST"])
        router.add_api_route(route_path, _handle_get, methods=["GET"])
        router.add_api_route(route_path, _handle_delete, methods=["DELETE"])

    return router
