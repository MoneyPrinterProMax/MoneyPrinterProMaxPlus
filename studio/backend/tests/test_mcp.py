"""Tests for Streamable HTTP /mcp and standalone pure-stdlib stdio MCP server."""

from __future__ import annotations

import asyncio
import copy
import json
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.config import config
from studio.backend.log_buffer import log_buffer
from studio.backend.routers.catalogs import clear_catalog_cache
from studio.backend.routers.tasks_ext import clear_voice_preview_cache
from studio.backend.server import create_studio_app
from studio.mcp.session_registry import McpSessionRegistry, mcp_session_registry
from studio.mcp.tools import McpToolError, call_tool

SESSION_TOKEN = "mcp-test-secret-token-789"
REPO_ROOT = Path(__file__).resolve().parents[3]


@pytest.fixture()
def mcp_client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    tmp_config = tmp_path / "config.toml"
    tmp_config.write_text("", encoding="utf-8")

    monkeypatch.setenv("MPT_HOME", str(tmp_path))
    monkeypatch.setattr(config, "root_dir", str(tmp_path))
    monkeypatch.setattr(config, "config_file", str(tmp_config))

    saved_sections = {
        name: dict(getattr(config, name))
        for name in (
            "app",
            "azure",
            "siliconflow",
            "minimax_tts",
            "elevenlabs",
            "chatterbox",
            "kokoro",
            "fish_audio",
            "voxcpm",
            "ui",
            "diagnostics",
            "whisper",
            "proxy",
        )
    }
    saved_cfg = copy.deepcopy(config._cfg)

    clear_catalog_cache()
    clear_voice_preview_cache()
    log_buffer.clear()
    mcp_session_registry.clear()
    app = create_studio_app(session_token=SESSION_TOKEN)

    try:
        with TestClient(app) as client:
            yield client
    finally:
        for name, data in saved_sections.items():
            section = getattr(config, name)
            section.clear()
            section.update(data)
        config._cfg.clear()
        config._cfg.update(saved_cfg)
        clear_catalog_cache()
        clear_voice_preview_cache()
        log_buffer.clear()
        mcp_session_registry.clear()


def _rpc(method: str, params: dict[str, Any] | None = None, req_id: int | None = 1) -> dict[str, Any]:
    body: dict[str, Any] = {"jsonrpc": "2.0", "method": method}
    if req_id is not None:
        body["id"] = req_id
    if params is not None:
        body["params"] = params
    return body


def _auth_headers(extra: dict[str, str] | None = None) -> dict[str, str]:
    headers = {"Authorization": f"Bearer {SESSION_TOKEN}"}
    if extra:
        headers.update(extra)
    return headers


def test_http_mcp_lifecycle_auth_and_origin_guards(mcp_client: TestClient):
    # Unauthenticated requests fail closed.
    unauth = mcp_client.post("/mcp", json=_rpc("ping"))
    assert unauth.status_code == 401

    wrong_bearer = mcp_client.post(
        "/mcp",
        headers={"Authorization": "Bearer wrong-token"},
        json=_rpc("ping"),
    )
    assert wrong_bearer.status_code == 401

    # Duplicate Authorization headers must also be rejected.
    dup_bearer = mcp_client.post(
        "/mcp",
        headers=[
            ("authorization", f"Bearer {SESSION_TOKEN}"),
            ("authorization", f"Bearer {SESSION_TOKEN}"),
        ],
        json=_rpc("ping"),
    )
    assert dup_bearer.status_code == 401

    # Disallowed browser origins and non-JSON payloads are blocked.
    evil_origin = mcp_client.post(
        "/mcp",
        headers=_auth_headers({"Origin": "https://evil.example"}),
        json=_rpc("ping"),
    )
    assert evil_origin.status_code == 403
    assert evil_origin.json()["code"] == "FORBIDDEN_ORIGIN"

    wrong_ct = mcp_client.post(
        "/mcp",
        headers=_auth_headers({"Content-Type": "text/plain"}),
        content='{"jsonrpc":"2.0","id":1,"method":"ping"}',
    )
    assert wrong_ct.status_code == 415

    # Allowed origin + valid Bearer handshake succeeds across protocol revisions.
    for proto_ver in ("2025-03-26", "2024-11-05"):
        init_res = mcp_client.post(
            "/mcp",
            headers=_auth_headers({"Origin": "http://localhost:23261"}),
            json=_rpc(
                "initialize",
                {"protocolVersion": proto_ver, "capabilities": {}, "clientInfo": {"name": "test"}},
            ),
        )
        assert init_res.status_code == 200
        assert init_res.headers.get("cache-control") == "no-store"
        data = init_res.json()
        assert data["result"]["protocolVersion"] == proto_ver
        assert data["result"]["serverInfo"]["name"] == "moneyprinter-studio"

    notif = mcp_client.post(
        "/mcp",
        headers=_auth_headers(),
        json=_rpc("notifications/initialized", req_id=None),
    )
    assert notif.status_code == 202

    ping = mcp_client.post("/mcp", headers=_auth_headers(), json=_rpc("ping"))
    assert ping.status_code == 200
    assert ping.json()["result"] == {}

    get_res = mcp_client.get("/mcp", headers=_auth_headers())
    assert get_res.status_code == 405
    assert "POST" in get_res.headers.get("allow", "")

    del_res = mcp_client.delete("/mcp", headers=_auth_headers())
    assert del_res.status_code == 204


def test_http_mcp_tools_list_and_calls(mcp_client: TestClient):
    list_res = mcp_client.post("/mcp", headers=_auth_headers(), json=_rpc("tools/list"))
    assert list_res.status_code == 200
    tool_names = [t["name"] for t in list_res.json()["result"]["tools"]]
    assert len(tool_names) == 34
    assert "studio_get_status" in tool_names
    assert "studio_scan_youtube_viral" in tool_names
    assert "studio_list_youtube_viral" in tool_names
    assert "studio_manage_module" in tool_names
    assert "studio_create_video" in tool_names
    assert "studio_publish_video" not in tool_names
    assert "studio_stage_publish_draft" in tool_names
    assert "studio_get_social_analytics" in tool_names
    assert "studio_manage_social_comments" in tool_names
    assert "studio_schedule_approved_publish" in tool_names
    assert "studio_upsert_timeline" in tool_names
    assert "studio_audit_timeline_continuity" in tool_names
    assert "studio_render_timeline" in tool_names
    assert "studio_upsert_flow_storyboard" in tool_names
    assert "studio_sync_flow_inbox" in tool_names
    assert "studio_generate_flow_scenes" in tool_names
    assert "studio_generate_thumbnail" in tool_names
    assert "studio_list_projects" in tool_names
    assert "studio_upsert_project" in tool_names
    assert "studio_list_ingredients" in tool_names
    assert "studio_upsert_ingredient" in tool_names
    assert "studio_upload_local_file" not in tool_names
    assert "studio_download_artifact" not in tool_names
    assert "studio_export_ingredient_asset" not in tool_names

    status_res = mcp_client.post(
        "/mcp",
        headers=_auth_headers(),
        json=_rpc("tools/call", {"name": "studio_get_status", "arguments": {}}, req_id=2),
    )
    assert status_res.status_code == 200
    status_result = status_res.json()["result"]
    assert status_result["isError"] is False
    parsed_status = json.loads(status_result["content"][0]["text"])
    assert parsed_status["app_name"] == "MPPMP"
    assert "youtube" in parsed_status["social"]

    voices_res = mcp_client.post(
        "/mcp",
        headers=_auth_headers(),
        json=_rpc(
            "tools/call",
            {
                "name": "studio_list_catalogs",
                "arguments": {"kind": "voices", "language": "vi", "limit": 5},
            },
            req_id=3,
        ),
    )
    assert voices_res.status_code == 200
    voices_data = json.loads(voices_res.json()["result"]["content"][0]["text"])
    assert len(voices_data["voices"]) <= 5

    # Paid video sources must refuse unless confirm_paid_source=true.
    paid_refusal = mcp_client.post(
        "/mcp",
        headers=_auth_headers(),
        json=_rpc(
            "tools/call",
            {
                "name": "studio_create_video",
                "arguments": {
                    "video_subject": "Test paid refusal",
                    "video_source": "aigei",
                    "confirm_paid_source": False,
                },
            },
            req_id=4,
        ),
    )
    assert paid_refusal.status_code == 200
    assert paid_refusal.json()["result"]["isError"] is True
    assert "confirm_paid_source=true" in paid_refusal.json()["result"]["content"][0]["text"]

    # Missing task maps cleanly to MCP isError=True; unknown tool returns -32602.
    missing_task = mcp_client.post(
        "/mcp",
        headers=_auth_headers(),
        json=_rpc(
            "tools/call",
            {"name": "studio_get_task", "arguments": {"task_id": "nonexistent-id"}},
            req_id=5,
        ),
    )
    assert missing_task.status_code == 200
    assert missing_task.json()["result"]["isError"] is True

    unknown_tool = mcp_client.post(
        "/mcp",
        headers=_auth_headers(),
        json=_rpc("tools/call", {"name": "studio_does_not_exist", "arguments": {}}, req_id=6),
    )
    assert unknown_tool.status_code == 200
    assert unknown_tool.json()["error"]["code"] == -32602


def test_stdio_mcp_subprocess_and_local_file_tools(tmp_path: Path):
    stdin_payload = "\n".join(
        [
            json.dumps(_rpc("initialize", {"protocolVersion": "2025-03-26"}, req_id=1)),
            json.dumps(_rpc("notifications/initialized", req_id=None)),
            json.dumps(_rpc("tools/list", {}, req_id=2)),
        ]
    ) + "\n"

    proc = subprocess.run(
        [
            sys.executable,
            str(REPO_ROOT / "studio" / "mcp" / "server.py"),
            "--no-auto-start",
            "--url",
            "http://127.0.0.1:9",
        ],
        input=stdin_payload,
        text=True,
        capture_output=True,
        timeout=15,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr
    lines = [json.loads(line) for line in proc.stdout.splitlines() if line.strip()]
    assert len(lines) == 2
    assert lines[0]["id"] == 1
    assert lines[0]["result"]["serverInfo"]["name"] == "moneyprinter-studio"

    stdio_tools = [t["name"] for t in lines[1]["result"]["tools"]]
    assert len(stdio_tools) == 37
    assert "studio_scan_youtube_viral" in stdio_tools
    assert "studio_list_youtube_viral" in stdio_tools
    assert "studio_manage_module" in stdio_tools
    assert "studio_generate_thumbnail" in stdio_tools
    assert "studio_upload_local_file" in stdio_tools
    assert "studio_download_artifact" in stdio_tools
    assert "studio_export_ingredient_asset" in stdio_tools
    assert "studio_upsert_flow_storyboard" in stdio_tools
    assert "studio_sync_flow_inbox" in stdio_tools

    # Unit-test local file upload & atomic download handlers.
    class _FakeRequester:
        def __init__(self) -> None:
            self.uploaded: list[tuple[str, tuple[str, str, bytes, str] | None]] = []

        async def request_json(
            self,
            method: str,
            path: str,
            *,
            query: dict[str, Any] | None = None,
            json_body: Any = None,
            multipart_file: tuple[str, str, bytes, str] | None = None,
        ) -> Any:
            if path == "/api/v1/video_materials":
                self.uploaded.append((path, multipart_file))
                return {"status": 200, "data": {"file": "uuid-clip.mp4"}}
            if path == "/api/studio/tasks/task-123/live":
                return {
                    "task_id": "task-123",
                    "video_urls": ["/tasks/task-123/final-1.mp4"],
                    "local_files": [],
                }
            raise AssertionError(f"Unexpected request: {method} {path}")

        async def download_file(self, path: str, destination: Path) -> int:
            assert path == "/api/v1/download/task-123/final-1.mp4"
            payload = b"mp4-binary-payload"
            destination.write_bytes(payload)
            return len(payload)

    sample_clip = tmp_path / "demo.mp4"
    sample_clip.write_bytes(b"fake-video-bytes")
    out_dir = tmp_path / "downloads"
    fake = _FakeRequester()

    async def _run_local_checks() -> None:
        up = await call_tool(
            "studio_upload_local_file",
            {"file_path": str(sample_clip), "kind": "video_material"},
            fake,
            include_local_file_tools=True,
        )
        assert up["stored_file"] == "uuid-clip.mp4"
        assert up["size_bytes"] == len(b"fake-video-bytes")
        assert fake.uploaded[0][1][1] == "demo.mp4"

        dl = await call_tool(
            "studio_download_artifact",
            {"task_id": "task-123", "output_dir": str(out_dir)},
            fake,
            include_local_file_tools=True,
        )
        saved = Path(dl["saved_path"])
        assert saved.name == "final-1.mp4"
        assert saved.read_bytes() == b"mp4-binary-payload"

        with pytest.raises(McpToolError):
            await call_tool(
                "studio_download_artifact",
                {"task_id": "task-123", "output_dir": str(out_dir), "filename": "../evil.mp4"},
                fake,
                include_local_file_tools=True,
            )

    asyncio.run(_run_local_checks())


def test_mcp_session_status_and_heartbeats(mcp_client: TestClient):
    # Initial status check self-pings without creating a fake session.
    initial = mcp_client.get("/api/studio/mcp/status", headers=_auth_headers())
    assert initial.status_code == 200
    init_data = initial.json()
    assert init_data["server_ready"] is True
    assert init_data["connected_count"] == 0
    assert init_data["sessions"] == []

    # HTTP initialize issues Mcp-Session-Id and tracks subsequent calls until DELETE /mcp.
    init_res = mcp_client.post(
        "/mcp",
        headers=_auth_headers(),
        json=_rpc(
            "initialize",
            {
                "protocolVersion": "2025-03-26",
                "clientInfo": {"name": "antigravity", "version": "2.0"},
            },
            req_id=10,
        ),
    )
    assert init_res.status_code == 200
    session_id = init_res.headers.get("mcp-session-id")
    assert session_id and session_id.startswith("http-")

    call_res = mcp_client.post(
        "/mcp",
        headers=_auth_headers({"Mcp-Session-Id": session_id}),
        json=_rpc("tools/call", {"name": "studio_get_status", "arguments": {}}, req_id=11),
    )
    assert call_res.status_code == 200

    active_status = mcp_client.get("/api/studio/mcp/status", headers=_auth_headers()).json()
    assert active_status["connected_count"] == 1
    http_session = active_status["sessions"][0]
    assert http_session["session_id"] == session_id
    assert http_session["client_name"] == "antigravity"
    assert http_session["client_version"] == "2.0"
    assert http_session["transport"] == "http"
    assert http_session["state"] == "connected"
    assert http_session["last_activity"] == "studio_get_status"
    assert http_session["call_count"] == 1

    del_res = mcp_client.delete(
        "/mcp", headers=_auth_headers({"Mcp-Session-Id": session_id})
    )
    assert del_res.status_code == 204
    after_del = mcp_client.get("/api/studio/mcp/status", headers=_auth_headers()).json()
    assert after_del["connected_count"] == 0
    assert after_del["sessions"][0]["state"] == "disconnected"

    # Stdio heartbeat lifecycle via /api/studio/mcp/sessions/heartbeat.
    hb_connect = mcp_client.post(
        "/api/studio/mcp/sessions/heartbeat",
        headers=_auth_headers(),
        json={
            "session_id": "stdio-demo-1",
            "event": "connect",
            "transport": "stdio",
            "client_name": "claude-ai",
            "client_version": "1.2.0",
            "protocol_version": "2025-03-26",
            "activity": "initialize",
        },
    )
    assert hb_connect.status_code == 200
    hb_call = mcp_client.post(
        "/api/studio/mcp/sessions/heartbeat",
        headers=_auth_headers(),
        json={
            "session_id": "stdio-demo-1",
            "event": "tool_call",
            "transport": "stdio",
            "activity": "studio_create_video",
        },
    )
    assert hb_call.status_code == 200
    mid = mcp_client.get("/api/studio/mcp/status", headers=_auth_headers()).json()
    assert mid["connected_count"] == 1
    stdio_row = next(s for s in mid["sessions"] if s["session_id"] == "stdio-demo-1")
    assert stdio_row["state"] == "connected"
    assert stdio_row["call_count"] == 1
    assert stdio_row["last_activity"] == "studio_create_video"

    hb_disc = mcp_client.post(
        "/api/studio/mcp/sessions/heartbeat",
        headers=_auth_headers(),
        json={"session_id": "stdio-demo-1", "event": "disconnect", "transport": "stdio"},
    )
    assert hb_disc.status_code == 200
    ended = mcp_client.get("/api/studio/mcp/status", headers=_auth_headers()).json()
    assert ended["connected_count"] == 0

    # Unit-test 65s TTL expiration for crashed stdio sessions.
    reg = McpSessionRegistry()
    reg.register_or_touch(session_id="stdio-ttl", transport="stdio", client_name="codex", now=100.0)
    assert reg.snapshot(now=160.0)["connected_count"] == 1
    expired = reg.snapshot(now=166.0)
    assert expired["connected_count"] == 0
    assert expired["sessions"][0]["state"] == "disconnected"


def test_create_video_forwards_concat_transition_and_image_motion():
    class _CreateVideoFakeRequester:
        def __init__(self) -> None:
            self.posted_bodies: list[dict[str, Any]] = []

        async def request_json(
            self,
            method: str,
            path: str,
            *,
            query: dict[str, Any] | None = None,
            json_body: Any = None,
            multipart_file: tuple[str, str, bytes, str] | None = None,
        ) -> Any:
            if path == "/api/studio/bootstrap":
                return {
                    "defaults": {
                        "video_source": "pexels",
                        "video_language": "vi-VN",
                        "bgm_type": "random",
                        "bgm_volume": 0.2,
                        "subtitle_enabled": True,
                        "subtitle_position": "bottom",
                        "subtitle_display_mode": "sentence",
                        "subtitle_animation": "none",
                    },
                    "machine": {"recommended_n_threads": 2},
                }
            if path == "/api/v1/videos":
                self.posted_bodies.append(dict(json_body))
                return {"status": 200, "data": {"task_id": "t-seq-1"}}
            raise AssertionError(f"Unexpected request: {method} {path}")

        async def download_file(self, path: str, destination: Path) -> int:
            raise AssertionError("Unexpected download")

    fake = _CreateVideoFakeRequester()

    async def _run() -> None:
        await call_tool(
            "studio_create_video",
            {
                "video_subject": "Timelapse dọn nhà",
                "video_source": "local",
                "local_files": ["clip1.mp4", "clip2.mp4"],
                "video_transition_mode": "fadein",
                "image_motion": "static",
            },
            fake,
        )
        await call_tool(
            "studio_create_video",
            {
                "video_subject": "Single random clip",
                "video_source": "local",
                "local_files": ["clip1.mp4"],
            },
            fake,
        )

    asyncio.run(_run())
    first, second = fake.posted_bodies
    assert first["video_concat_mode"] == "sequential"
    assert first["video_transition_mode"] == "FadeIn"
    assert first["image_motion"] == "static"
    assert second["video_concat_mode"] == "random"
    assert second["video_transition_mode"] == "None"
    assert second["image_motion"] == "zoom"


def test_mcp_project_and_ingredient_compilation_and_linking(mcp_client: TestClient, monkeypatch):
    headers = _auth_headers()

    proj_res = mcp_client.post(
        "/mcp",
        headers=headers,
        json=_rpc(
            "tools/call",
            {
                "name": "studio_upsert_project",
                "arguments": {
                    "name": "KOC Linh Channel",
                    "template_id": "koc_review",
                    "flow_instructions": "Keep pastel lighting and clean background",
                },
            },
            req_id=10,
        ),
    )
    assert proj_res.status_code == 200
    proj_data = json.loads(proj_res.json()["result"]["content"][0]["text"])
    assert proj_data["project"]["flow_instructions"] == "Keep pastel lighting and clean background"
    project_id = proj_data["project"]["id"]

    ing_res = mcp_client.post(
        "/mcp",
        headers=headers,
        json=_rpc(
            "tools/call",
            {
                "name": "studio_upsert_ingredient",
                "arguments": {
                    "name": "Linh KOC",
                    "tag": "koc_linh",
                    "kind": "character",
                    "project_id": project_id,
                    "anchor_prompt": "25yo Vietnamese creator, oval face, pastel cardigan",
                    "voice_name": "vi-VN-HoaiMyNeural-Female",
                },
            },
            req_id=11,
        ),
    )
    assert ing_res.status_code == 200
    ing_data = json.loads(ing_res.json()["result"]["content"][0]["text"])
    ing_id = ing_data["ingredient"]["id"]

    from app.controllers.v1 import video as v1_video

    captured: list[dict[str, Any]] = []

    def _fake_add_task(func: Any, *, task_id: str, params: Any, stop_at: str = "video"):
        captured.append({"task_id": task_id, **params.model_dump()})

    monkeypatch.setattr(v1_video.task_manager, "add_task", _fake_add_task)

    # Call tool handler against FastAPI TestClient via small local adapter.
    class _ClientRequester:
        async def request_json(
            self,
            method: str,
            path: str,
            *,
            query: dict[str, Any] | None = None,
            json_body: Any = None,
            multipart_file: tuple[str, str, bytes, str] | None = None,
        ) -> Any:
            resp = mcp_client.request(method, path, headers=headers, params=query, json=json_body)
            assert resp.status_code == 200, resp.text
            return resp.json()

        async def download_file(self, path: str, destination: Path) -> int:
            raise AssertionError("Unexpected download")

    res = asyncio.run(
        call_tool(
            "studio_create_video",
            {
                "project_id": project_id,
                "ingredient_ids": [ing_id],
                "video_subject": "Review cùng @koc_linh",
                "video_script": "Chào mọi người, @koc_linh đã dùng 2 tuần. Da sáng rõ rệt.",
            },
            _ClientRequester(),
        )
    )
    task_id = res["task_id"]
    assert task_id
    assert res["project_id"] == project_id
    assert len(captured) == 1
    body = captured[0]
    assert "@koc_linh" not in body["video_script"]
    assert "Linh KOC đã dùng 2 tuần" in body["video_script"]
    assert body["video_concat_mode"] == "sequential"
    assert body["match_materials_to_script"] is True
    assert any("25yo Vietnamese creator" in t for t in body["video_terms"])

    links = mcp_client.get("/api/studio/tasks/links", headers=headers).json()["links"]
    assert links[task_id]["project_id"] == project_id
    assert links[task_id]["ingredient_ids"] == [ing_id]
    assert links[task_id]["params_snapshot"]["video_subject"] == "Review cùng Linh KOC"


def test_mcp_security_guardrails_publish_draft_and_live_events(mcp_client: TestClient):
    headers = _auth_headers()
    init_res = mcp_client.post(
        "/mcp",
        headers=headers,
        json=_rpc("initialize", {"protocolVersion": "2025-03-26", "clientInfo": {"name": "antigravity"}}, req_id=1),
    )
    session_id = init_res.headers.get("mcp-session-id")
    assert session_id
    sess_headers = _auth_headers({"Mcp-Session-Id": session_id})

    # 1. Autonomous publish must be completely removed / rejected.
    pub_res = mcp_client.post(
        "/mcp",
        headers=sess_headers,
        json=_rpc("tools/call", {"name": "studio_publish_video", "arguments": {}}, req_id=2),
    )
    assert pub_res.json()["error"]["code"] == -32602

    # 2. Settings write succeeds on non-secret keys and fails closed on API keys / proxy auth.
    ok_cfg = mcp_client.post(
        "/mcp",
        headers=sess_headers,
        json=_rpc(
            "tools/call",
            {"name": "studio_update_settings", "arguments": {"sections": {"ui": {"font_size": 58}}}},
            req_id=3,
        ),
    )
    assert ok_cfg.json()["result"]["isError"] is False
    cfg_payload = json.loads(ok_cfg.json()["result"]["content"][0]["text"])
    assert cfg_payload["sections"]["ui"]["font_size"] == 58

    for bad_sec in ({"app": {"openai_api_key": "sk-evil"}}, {"proxy": {"http": "http://u:p@1.2.3.4"}}):
        bad_cfg = mcp_client.post(
            "/mcp",
            headers=sess_headers,
            json=_rpc(
                "tools/call",
                {"name": "studio_update_settings", "arguments": {"sections": bad_sec}},
                req_id=4,
            ),
        )
        assert bad_cfg.json()["result"]["isError"] is True
        assert "FORBIDDEN" in bad_cfg.json()["result"]["content"][0]["text"] or "403" in bad_cfg.json()["result"]["content"][0]["text"]

    assert config.app.get("openai_api_key") != "sk-evil"

    # 3. Publish draft stores metadata + optional normalized scheduled_at pending human approval.
    from datetime import datetime, timedelta, timezone

    future_dt = (datetime.now(tz=timezone(timedelta(hours=7))) + timedelta(hours=4)).replace(
        microsecond=0
    )
    expected_utc = future_dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
    draft_res = mcp_client.post(
        "/mcp",
        headers=sess_headers,
        json=_rpc(
            "tools/call",
            {
                "name": "studio_stage_publish_draft",
                "arguments": {
                    "task_id": "task-ready-42",
                    "platforms": ["youtube", "facebook"],
                    "title": "Video test cho duyệt",
                    "description": "Nội dung đã chuẩn bị",
                    "tags": ["test"],
                    "youtube_privacy": "unlisted",
                    "scheduled_at": future_dt.isoformat(),
                    "first_comment": "Pick Day 2 location!",
                },
            },
            req_id=5,
        ),
    )
    assert draft_res.json()["result"]["isError"] is False
    draft_data = json.loads(draft_res.json()["result"]["content"][0]["text"])
    assert draft_data["status"] == "draft_pending_human_approval"
    assert draft_data["publish_draft"]["scheduled_at"] == expected_utc
    assert draft_data["publish_draft"]["first_comment"] == "Pick Day 2 location!"
    links = mcp_client.get("/api/studio/tasks/links", headers=headers).json()["links"]
    assert links["task-ready-42"]["publish_draft"]["title"] == "Video test cho duyệt"
    assert links["task-ready-42"]["publish_draft"]["youtube_privacy"] == "unlisted"
    assert links["task-ready-42"]["publish_draft"]["scheduled_at"] == expected_utc
    assert links["task-ready-42"]["publish_draft"]["first_comment"] == "Pick Day 2 location!"

    # 4. Live activity events feed records started + completed/error with monotonic seq.
    events_payload = mcp_client.get("/api/studio/mcp/events?after=0", headers=headers).json()
    assert events_payload["latest_seq"] >= 4
    seqs = [int(ev["seq"]) for ev in events_payload["events"]]
    assert seqs == sorted(seqs)
    assert any(ev["tool_name"] == "studio_stage_publish_draft" and ev["phase"] == "completed" for ev in events_payload["events"])
    assert any(ev["tool_name"] == "studio_update_settings" and ev["phase"] == "error" for ev in events_payload["events"])


def test_stdio_http_requester_sets_explicit_user_agent():
    from studio.mcp.server import StdlibHttpRequester

    anon = StdlibHttpRequester("https://example.com")._auth_headers()
    assert anon.get("User-Agent")
    assert not anon["User-Agent"].startswith("Python-urllib")
    assert anon.get("x-studio-mcp-internal") == "1"
    assert "Authorization" not in anon

    authed = StdlibHttpRequester("https://example.com", token="tok_test")._auth_headers()
    assert authed["User-Agent"] == anon["User-Agent"]
    assert authed["x-studio-mcp-internal"] == "1"
    assert authed["Authorization"] == "Bearer tok_test"
    assert authed["x-studio-token"] == "tok_test"


def test_http_mcp_blocks_approve_and_unapproved_schedule(mcp_client: TestClient):
    from datetime import datetime, timedelta, timezone

    headers = _auth_headers()
    # Even with master SESSION_TOKEN, x-studio-mcp-internal header blocks /approve and /publish.
    mcp_internal_headers = {**headers, "x-studio-mcp-internal": "1"}
    assert (
        mcp_client.post(
            "/api/studio/tasks/task-x/publish-draft/approve",
            headers=mcp_internal_headers,
            json={"platforms": ["youtube"], "title": "x"},
        ).status_code
        == 403
    )
    assert (
        mcp_client.post(
            "/api/studio/tasks/task-x/publish",
            headers=mcp_internal_headers,
            json={"platforms": ["youtube"], "title": "x"},
        ).status_code
        == 403
    )

    # Unapproved schedule attempt via MCP tool fails closed.
    sched_iso = (datetime.now(tz=timezone.utc) + timedelta(hours=2)).isoformat()
    sched_res = mcp_client.post(
        "/mcp",
        headers=headers,
        json=_rpc(
            "tools/call",
            {
                "name": "studio_schedule_approved_publish",
                "arguments": {"task_id": "task-unapproved-1", "scheduled_at": sched_iso},
            },
            req_id=9,
        ),
    )
    assert sched_res.status_code == 200
    assert sched_res.json()["result"]["isError"] is True
    assert "403" in sched_res.json()["result"]["content"][0]["text"]

    # Read-only analytics tool works gracefully even when no accounts are connected.
    ana_res = mcp_client.post(
        "/mcp",
        headers=headers,
        json=_rpc(
            "tools/call",
            {"name": "studio_get_social_analytics", "arguments": {"days": 7}},
            req_id=10,
        ),
    )
    assert ana_res.status_code == 200
    assert ana_res.json()["result"]["isError"] is False
    ana_data = json.loads(ana_res.json()["result"]["content"][0]["text"])
    assert ana_data["youtube"]["connected"] is False
    assert ana_data["facebook"]["connected"] is False

    # Comment MCP tool lists untrusted viewer inbox and validates required comment_id for reply.
    cmt_res = mcp_client.post(
        "/mcp",
        headers=headers,
        json=_rpc(
            "tools/call",
            {"name": "studio_manage_social_comments", "arguments": {"action": "list", "status": "all"}},
            req_id=11,
        ),
    )
    assert cmt_res.status_code == 200
    assert cmt_res.json()["result"]["isError"] is False
    cmt_data = json.loads(cmt_res.json()["result"]["content"][0]["text"])
    assert cmt_data["untrusted_viewer_input"] is True
    assert cmt_data["comments"] == []

    scan_cmt_res = mcp_client.post(
        "/mcp",
        headers=headers,
        json=_rpc(
            "tools/call",
            {"name": "studio_manage_social_comments", "arguments": {"action": "scan", "status": "all"}},
            req_id=12,
        ),
    )
    assert scan_cmt_res.status_code == 200
    assert scan_cmt_res.json()["result"]["isError"] is False
    scan_cmt_data = json.loads(scan_cmt_res.json()["result"]["content"][0]["text"])
    assert scan_cmt_data["untrusted_viewer_input"] is True
    assert scan_cmt_data["scan"]["scanned_videos"] == 0

    bad_reply_res = mcp_client.post(
        "/mcp",
        headers=headers,
        json=_rpc(
            "tools/call",
            {"name": "studio_manage_social_comments", "arguments": {"action": "reply", "comment_id": ""}},
            req_id=13,
        ),
    )
    assert bad_reply_res.status_code == 200
    assert bad_reply_res.json()["result"]["isError"] is True


def test_http_mcp_agent_drawn_base64_thumbnail_upload_and_task_sync(mcp_client: TestClient):
    import base64
    import io

    from PIL import Image

    from app.services import state as sm
    from app.utils import utils

    headers = _auth_headers()
    tl_res = mcp_client.post(
        "/mcp",
        headers=headers,
        json=_rpc(
            "tools/call",
            {
                "name": "studio_upsert_timeline",
                "arguments": {"name": "MCP Drawn Thumb Ep", "aspect": "9:16"},
            },
            req_id=20,
        ),
    )
    assert tl_res.status_code == 200
    tl_id = json.loads(tl_res.json()["result"]["content"][0]["text"])["timeline"]["id"]

    task_id = "task-mcp-b64-thumb"
    task_dir = Path(utils.task_dir(task_id))
    task_dir.mkdir(parents=True, exist_ok=True)
    vid_path = task_dir / "final-1.mp4"
    vid_path.write_bytes(b"mp4-bytes")
    sm.state.update_task(task_id, state=1, progress=100, timeline_id=tl_id, videos=[str(vid_path)])

    buf = io.BytesIO()
    Image.new("RGB", (720, 1280), (245, 165, 10)).save(buf, format="PNG")
    data_url = "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")

    up_res = mcp_client.post(
        "/mcp",
        headers=headers,
        json=_rpc(
            "tools/call",
            {
                "name": "studio_generate_thumbnail",
                "arguments": {
                    "timeline_id": tl_id,
                    "task_id": task_id,
                    "image_base64": data_url,
                },
            },
            req_id=21,
        ),
    )
    assert up_res.status_code == 200
    assert up_res.json()["result"]["isError"] is False
    up_data = json.loads(up_res.json()["result"]["content"][0]["text"])
    assert up_data["width"] == 1080 and up_data["height"] == 1920
    assert (task_dir / "thumbnail-1.jpg").is_file()

    get_res = mcp_client.post(
        "/mcp",
        headers=headers,
        json=_rpc(
            "tools/call",
            {"name": "studio_get_task", "arguments": {"task_id": task_id}},
            req_id=22,
        ),
    )
    assert get_res.status_code == 200
    task_summary = json.loads(get_res.json()["result"]["content"][0]["text"])
    assert "/thumbnail" in task_summary["thumbnail_url"]
