"""Shared JSON-RPC 2.0 protocol dispatcher for MoneyPrinterProMaxPlus MCP server."""

from __future__ import annotations

import json
import sys
from typing import Any

from studio.mcp import (
    DEFAULT_PROTOCOL_VERSION,
    MCP_SERVER_NAME,
    MCP_SERVER_VERSION,
    SUPPORTED_PROTOCOL_VERSIONS,
)
from studio.mcp.tools import McpToolError, StudioRequester, call_tool, get_tool_definitions

_SERVER_INSTRUCTIONS = (
    "MoneyPrinterProMaxPlus MCP server creates AI narrated short/long videos and optionally "
    "publishes completed tasks to YouTube or Facebook Fanpage. Prefer studio_get_status and "
    "studio_list_catalogs first to pick available voices/fonts (e.g. Vietnamese vi-VN voices and "
    "BeVietnamPro fonts), then studio_generate_script / studio_create_video(wait=true). Only call "
    "studio_publish_video when the user explicitly requests publishing, and keep youtube_privacy "
    "at 'private' unless told otherwise."
)


def _jsonrpc_result(req_id: Any, result: Any) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": req_id, "result": result}


def _jsonrpc_error(req_id: Any, code: int, message: str, data: Any = None) -> dict[str, Any]:
    error_obj: dict[str, Any] = {"code": code, "message": message}
    if data is not None:
        error_obj["data"] = data
    return {"jsonrpc": "2.0", "id": req_id, "error": error_obj}


def _tool_text_response(payload: Any, *, is_error: bool) -> dict[str, Any]:
    text = payload if isinstance(payload, str) else json.dumps(payload, ensure_ascii=False, indent=2)
    return {
        "content": [{"type": "text", "text": text}],
        "isError": is_error,
    }


def _negotiate_protocol_version(raw_version: Any) -> str:
    requested = str(raw_version or "").strip()
    return requested if requested in SUPPORTED_PROTOCOL_VERSIONS else DEFAULT_PROTOCOL_VERSION


def inspect_jsonrpc_activity(payload: Any) -> dict[str, Any]:
    """Extract client identity and tool-call metadata from a JSON-RPC request/batch."""
    items = (
        [payload]
        if isinstance(payload, dict)
        else ([item for item in payload if isinstance(item, dict)] if isinstance(payload, list) else [])
    )
    has_initialize = False
    client_name = ""
    client_version = ""
    protocol_version = ""
    tool_call_count = 0
    activity = ""

    for msg in items:
        method = str(msg.get("method") or "").strip()
        params = msg.get("params") if isinstance(msg.get("params"), dict) else {}
        if method == "initialize":
            has_initialize = True
            protocol_version = _negotiate_protocol_version(params.get("protocolVersion"))
            client_info = params.get("clientInfo")
            if isinstance(client_info, dict):
                client_name = str(client_info.get("name") or "").strip()[:64]
                client_version = str(client_info.get("version") or "").strip()[:32]
            if not activity:
                activity = "initialize"
        elif method == "tools/call":
            tool_call_count += 1
            tool_name = str(params.get("name") or "").strip()[:64]
            activity = tool_name or "tools/call"
        elif method and method != "notifications/initialized":
            activity = method[:64]

    return {
        "has_initialize": has_initialize,
        "client_name": client_name,
        "client_version": client_version,
        "protocol_version": protocol_version,
        "tool_call_count": tool_call_count,
        "activity": activity,
    }


class McpProtocolServer:
    """Stateless JSON-RPC 2.0 MCP message handler shared by HTTP /mcp and stdio."""

    def __init__(
        self,
        requester: StudioRequester,
        *,
        public_base_url: str = "",
        include_local_file_tools: bool = False,
    ) -> None:
        self._requester = requester
        self._public_base_url = public_base_url.rstrip("/")
        self._include_local_file_tools = include_local_file_tools

    async def handle_payload(
        self, payload: Any
    ) -> dict[str, Any] | list[dict[str, Any]] | None:
        """Process a decoded JSON-RPC request object or batch."""
        if isinstance(payload, list):
            if not payload:
                return _jsonrpc_error(None, -32600, "Invalid Request: empty batch")
            responses: list[dict[str, Any]] = []
            for item in payload:
                resp = await self._handle_single(item)
                if resp is not None:
                    responses.append(resp)
            return responses or None

        if not isinstance(payload, dict):
            return _jsonrpc_error(None, -32600, "Invalid Request: expected JSON object")

        return await self._handle_single(payload)

    async def _handle_single(self, message: Any) -> dict[str, Any] | None:
        if not isinstance(message, dict):
            return _jsonrpc_error(None, -32600, "Invalid Request")

        has_id = "id" in message
        req_id = message.get("id")
        if message.get("jsonrpc") != "2.0":
            return _jsonrpc_error(req_id if has_id else None, -32600, "Invalid jsonrpc version")

        method = message.get("method")
        if not isinstance(method, str) or not method:
            return _jsonrpc_error(req_id if has_id else None, -32600, "Invalid method")

        params = message.get("params")
        if params is None:
            params = {}

        if not has_id:
            # MCP notifications never expect a response body.
            return None

        if method == "initialize":
            if not isinstance(params, dict):
                return _jsonrpc_error(req_id, -32602, "initialize params must be an object")
            negotiated = _negotiate_protocol_version(params.get("protocolVersion"))
            return _jsonrpc_result(
                req_id,
                {
                    "protocolVersion": negotiated,
                    "capabilities": {"tools": {"listChanged": False}},
                    "serverInfo": {
                        "name": MCP_SERVER_NAME,
                        "version": MCP_SERVER_VERSION,
                    },
                    "instructions": _SERVER_INSTRUCTIONS,
                },
            )

        if method == "ping":
            return _jsonrpc_result(req_id, {})

        if method == "resources/list":
            return _jsonrpc_result(req_id, {"resources": []})

        if method == "prompts/list":
            return _jsonrpc_result(req_id, {"prompts": []})

        if method == "tools/list":
            return _jsonrpc_result(
                req_id,
                {
                    "tools": get_tool_definitions(
                        include_local_file_tools=self._include_local_file_tools
                    )
                },
            )

        if method == "tools/call":
            if not isinstance(params, dict):
                return _jsonrpc_error(req_id, -32602, "tools/call params must be an object")
            tool_name = params.get("name")
            if not isinstance(tool_name, str) or not tool_name:
                return _jsonrpc_error(req_id, -32602, "tools/call params.name must be a string")

            available_names = {
                t["name"]
                for t in get_tool_definitions(
                    include_local_file_tools=self._include_local_file_tools
                )
            }
            if tool_name not in available_names:
                return _jsonrpc_error(req_id, -32602, f"Unknown tool: {tool_name}")

            arguments = params.get("arguments")
            if arguments is None:
                arguments = {}
            elif not isinstance(arguments, dict):
                return _jsonrpc_error(req_id, -32602, "tools/call arguments must be an object")

            try:
                result = await call_tool(
                    tool_name,
                    arguments,
                    self._requester,
                    public_base_url=self._public_base_url,
                    include_local_file_tools=self._include_local_file_tools,
                )
                return _jsonrpc_result(req_id, _tool_text_response(result, is_error=False))
            except McpToolError as exc:
                return _jsonrpc_result(req_id, _tool_text_response(str(exc), is_error=True))
            except Exception as exc:
                print(
                    f"[studio-mcp] unexpected error running {tool_name}: {type(exc).__name__}: {exc}",
                    file=sys.stderr,
                    flush=True,
                )
                return _jsonrpc_result(
                    req_id,
                    _tool_text_response(f"Tool execution failed: {exc}", is_error=True),
                )

        if method.startswith("notifications/") or method == "$/cancelRequest":
            return _jsonrpc_result(req_id, {})

        return _jsonrpc_error(req_id, -32601, f"Method not found: {method}")
