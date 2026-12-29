"""Tests for muse2api toggleable module, 24h update alerts, security boundaries, and Flow/LLM execution."""

from __future__ import annotations

import base64
import copy
import io
import json
import os
import threading
import time
import zipfile
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app.config import config
from studio.backend import db, flow_generator, provider_registry, security, web_push
from studio.backend.errors import StudioHttpError
from studio.backend.log_buffer import log_buffer
from studio.backend.modules import muse2api_manager
from studio.backend.routers.catalogs import clear_catalog_cache
from studio.backend.server import create_studio_app

_ADMIN_USER = "owner"
_ADMIN_PASS = "StrongOwnerPass!234"
_COMMIT_A = "a" * 40
_COMMIT_B = "b" * 40


def _png_bytes(color: tuple[int, int, int] = (40, 120, 200)) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (64, 64), color).save(buf, format="PNG")
    return buf.getvalue()


def _make_zip(files: dict[str, bytes], *, symlink_name: str = "") -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for rel, content in files.items():
            zf.writestr(rel, content)
        if symlink_name:
            zi = zipfile.ZipInfo(symlink_name)
            zi.create_system = 3
            zi.external_attr = (0o120777 << 16)
            zf.writestr(zi, b"/etc/passwd")
    return buf.getvalue()


@pytest.fixture()
def module_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    tmp_config = tmp_path / "config.toml"
    tmp_config.write_text("", encoding="utf-8")

    monkeypatch.setenv("MPT_HOME", str(tmp_path))
    monkeypatch.setenv("STUDIO_DB_PATH", str(tmp_path / "studio.db"))
    monkeypatch.setenv("STUDIO_ROLE", "gateway")
    monkeypatch.setenv("STUDIO_REQUIRE_AUTH", "1")
    monkeypatch.setenv("STUDIO_MFA_JWT_SECRET", "jwt-secret-key-32-bytes-minimum-abcdef")
    monkeypatch.setenv("STUDIO_MASTER_KEY", "master-key-32-bytes-minimum-abcdef123")
    monkeypatch.setenv("STUDIO_ADMIN_USERNAME", _ADMIN_USER)
    monkeypatch.setenv("STUDIO_ADMIN_PASSWORD", _ADMIN_PASS)
    monkeypatch.setenv("STUDIO_ENFORCE_2FA", "0")
    monkeypatch.delenv("STUDIO_ENV", raising=False)

    monkeypatch.setattr(config, "root_dir", str(tmp_path))
    monkeypatch.setattr(config, "config_file", str(tmp_config))

    saved_sections = {
        name: dict(getattr(config, name))
        for name in ("app", "azure", "elevenlabs", "whisper", "proxy", "diagnostics")
    }
    saved_cfg = copy.deepcopy(config._cfg)

    muse2api_manager._reset_for_tests()
    db.reset_db_cache()
    clear_catalog_cache()
    log_buffer.clear()

    app = create_studio_app()
    try:
        with TestClient(app) as client:
            login = client.post(
                "/api/studio/auth/login",
                json={"username": _ADMIN_USER, "password": _ADMIN_PASS},
            )
            assert login.status_code == 200
            yield client, tmp_path
    finally:
        muse2api_manager._reset_for_tests()
        for name, data in saved_sections.items():
            sec = getattr(config, name)
            sec.clear()
            sec.update(data)
        config._cfg.clear()
        config._cfg.update(saved_cfg)
        db.reset_db_cache()
        clear_catalog_cache()
        log_buffer.clear()


def test_default_enabled_secret_isolation_and_cookie_storage(module_env: tuple[TestClient, Path]):
    client, tmp_path = module_env

    boot = client.get("/api/studio/bootstrap").json()
    m_boot = boot["modules"]["muse2api"]
    assert m_boot["enabled"] is True
    assert m_boot["update_available"] is False

    status = client.get("/api/studio/modules/muse2api/status").json()
    assert status["enabled"] is True
    assert status["check_interval_hours"] == 24
    raw_json = json.dumps(status)
    stored = db.kv_get("modules", "muse2api") or {}
    api_key = security.decrypt_secret(stored["api_key_enc"])
    admin_key = security.decrypt_secret(stored["admin_key_enc"])
    assert api_key not in raw_json
    assert admin_key not in raw_json

    # Add cookie using EditThisCookie JSON list format; confirm file stays outside storage/studio.
    cookie_json = json.dumps(
        [
            {"name": "hatch_sess", "value": "secret-session-token-xyz", "expirationDate": 1999999999},
            {"name": "hatch_native_auth_device", "value": "dev-token-abc", "expirationDate": 1999999998},
        ]
    )
    added = client.post(
        "/api/studio/modules/muse2api/accounts",
        json={"label": "main-acc", "cookies": cookie_json},
    )
    assert added.status_code == 200
    acc = added.json()["account"]
    assert acc["label"] == "main-acc"
    assert acc["is_active"] is True
    assert acc["enabled"] is True
    assert acc["has_required_cookies"] is True
    assert acc["earliest_expiry"] == 1999999998
    assert "secret-session-token-xyz" not in json.dumps(added.json())

    # Adding a second account appends it to the ordered pool behind main-acc (#1 primary).
    partial = client.post(
        "/api/studio/modules/muse2api/accounts",
        json={"label": "partial", "cookies": "hatch_sess=only_one"},
    )
    assert partial.status_code == 200
    partial_id = partial.json()["account"]["id"]
    assert partial.json()["account"]["is_active"] is False
    assert partial.json()["account"]["enabled"] is True
    assert partial.json()["account"]["has_required_cookies"] is False
    assert partial.json()["account"]["missing_cookies"] == ["hatch_native_auth_device"]

    accounts_path = tmp_path / "storage" / "modules" / "muse2api" / "data" / "accounts.json"
    assert accounts_path.is_file()
    assert not (tmp_path / "storage" / "studio" / "modules").exists()

    # Deleting #1 automatically promotes remaining account to #1 primary without manual select.
    removed = client.delete(f"/api/studio/modules/muse2api/accounts/{acc['id']}")
    assert removed.status_code == 200
    after_status = client.get("/api/studio/modules/muse2api/status").json()
    after_accounts = after_status["accounts"]
    assert len(after_accounts) == 1
    assert after_accounts[0]["label"] == "partial"
    assert after_accounts[0]["is_active"] is True
    assert after_status["active_account_id"] == partial_id
    assert after_status["standby_account_count"] == 0
    assert "Chưa có tài khoản muse.ai" in muse2api_manager.unready_reason_vi("awaiting_account")


def test_24h_update_check_zip_slip_guard_and_rollback(
    module_env: tuple[TestClient, Path], monkeypatch: pytest.MonkeyPatch
):
    client, tmp_path = module_env
    push_calls: list[tuple[str, str]] = []
    monkeypatch.setattr(
        web_push,
        "notify_action_event_async",
        lambda category, *, title, body="", **_kw: push_calls.append((category, title)),
    )

    # 1. GitHub 200 OK sets update_available=True and sends one notification for this commit.
    class _FakeResp:
        def __init__(self, code: int, payload: Any = None, headers: dict[str, str] | None = None):
            self.status_code = code
            self._payload = payload
            self.headers = headers or {}

        def json(self) -> Any:
            return self._payload

    calls: list[dict[str, str]] = []

    class _FakeHttpClient:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        def __enter__(self) -> _FakeHttpClient:
            return self

        def __exit__(self, *args: Any) -> None:
            pass

        def get(self, url: str, headers: dict[str, str] | None = None) -> _FakeResp:
            calls.append({"url": url, **(headers or {})})
            if "/tags" in url:
                return _FakeResp(200, [{"name": "v0.7.0"}])
            if headers and headers.get("If-None-Match") == '"etag-b"':
                return _FakeResp(304)
            return _FakeResp(
                200,
                {
                    "sha": _COMMIT_B,
                    "commit": {
                        "message": "fix: adapt muse.ai attachment selector\nmore details",
                        "committer": {"date": "2026-12-22T01:00:00Z"},
                    },
                },
                headers={"etag": '"etag-b"'},
            )

    monkeypatch.setattr(muse2api_manager.httpx, "Client", _FakeHttpClient)
    st = muse2api_manager.check_upstream_update(force=True)
    assert st["update_available"] is True
    assert st["latest_commit"] == _COMMIT_B
    assert st["latest_tag"] == "v0.7.0"
    assert len(push_calls) == 1
    assert push_calls[0][0] == "module_update"

    # Non-forced check inside 24h returns immediately without HTTP call.
    prev_call_count = len(calls)
    muse2api_manager.check_upstream_update(force=False)
    assert len(calls) == prev_call_count

    # Simulate 24h elapsed -> sends If-None-Match and receives 304 without duplicate notification.
    muse2api_manager._save_state_updates({"last_checked_at": 1.0})
    st_304 = muse2api_manager.check_upstream_update(force=False)
    assert st_304["update_available"] is True
    assert any(c.get("If-None-Match") == '"etag-b"' for c in calls)
    assert len(push_calls) == 1

    # Network exception degrades cleanly without crashing.
    class _BrokenClient(_FakeHttpClient):
        def get(self, url: str, headers: dict[str, str] | None = None) -> _FakeResp:
            raise httpx.ConnectError("offline")

    monkeypatch.setattr(muse2api_manager.httpx, "Client", _BrokenClient)
    st_err = muse2api_manager.check_upstream_update(force=True)
    assert "offline" in st_err["last_check_error"]

    # 2. Zip-Slip and symlink rejection.
    traversal_zip = _make_zip({"../evil.py": b"print(1)"})
    with pytest.raises(StudioHttpError) as exc_zip:
        muse2api_manager._safe_extract_github_zip(traversal_zip, tmp_path / "ext_bad1")
    assert exc_zip.value.code == "INVALID_ARCHIVE"

    symlink_zip = _make_zip({"root/src/muse2api/app.py": b""}, symlink_name="root/link")
    with pytest.raises(StudioHttpError) as exc_sym:
        muse2api_manager._safe_extract_github_zip(symlink_zip, tmp_path / "ext_bad2")
    assert exc_sym.value.code == "INVALID_ARCHIVE"

    # 3. Valid update + auto-rollback when new version fails startup /healthz + manual rollback.
    monkeypatch.setattr(muse2api_manager, "_DRIVER_OVERRIDE", "mock")
    monkeypatch.setattr(muse2api_manager, "_verify_commit_on_upstream", lambda sha: sha)
    zip_a = _make_zip(
        {
            f"muse2api-{_COMMIT_A}/src/muse2api/__init__.py": b'__version__ = "0.6.0"\n',
            f"muse2api-{_COMMIT_A}/src/muse2api/app.py": b"def create_app(): pass\n",
        }
    )
    zip_b = _make_zip(
        {
            f"muse2api-{_COMMIT_B}/src/muse2api/__init__.py": b'__version__ = "0.7.0"\n',
            f"muse2api-{_COMMIT_B}/src/muse2api/app.py": b"def create_app(): pass\n",
        }
    )
    current_zip = {"data": zip_a}
    monkeypatch.setattr(muse2api_manager, "_download_github_zipball", lambda _sha: current_zip["data"])
    monkeypatch.setattr(muse2api_manager, "start_subprocess", lambda **_kw: True)

    installed_a = muse2api_manager.install_or_update_source(_COMMIT_A)
    assert installed_a["installed_commit"] == _COMMIT_A
    assert installed_a["installed_version"] == "0.6.0"

    # Now update to broken commit B where startup fails -> automatic rollback to commit A.
    current_zip["data"] = zip_b
    attempts = {"count": 0}

    def _fail_first_start(**_kw: Any) -> bool:
        attempts["count"] += 1
        return attempts["count"] > 1

    monkeypatch.setattr(muse2api_manager, "start_subprocess", _fail_first_start)
    with pytest.raises(StudioHttpError) as exc_rb:
        muse2api_manager.install_or_update_source(_COMMIT_B)
    assert exc_rb.value.code == "MODULE_UPDATE_ROLLED_BACK"
    assert muse2api_manager.get_module_status()["installed_commit"] == _COMMIT_A

    # Healthy update to B followed by manual rollback to A.
    monkeypatch.setattr(muse2api_manager, "start_subprocess", lambda **_kw: True)
    installed_b = muse2api_manager.install_or_update_source(_COMMIT_B)
    assert installed_b["installed_commit"] == _COMMIT_B
    assert installed_b["has_previous_version"] is True

    rolled = muse2api_manager.rollback_source()
    assert rolled["installed_commit"] == _COMMIT_A
    assert rolled["installed_version"] == "0.6.0"


def test_security_boundaries_and_mcp_module_control(
    module_env: tuple[TestClient, Path], monkeypatch: pytest.MonkeyPatch
):
    client, _ = module_env
    mcp_tok = client.post("/api/studio/auth/tokens", json={"name": "Agent", "kind": "mcp"}).json()["raw_token"]
    wrk_tok = client.post("/api/studio/auth/tokens", json={"name": "Worker", "kind": "worker"}).json()["raw_token"]

    # Add two accounts while logged in as human owner (first active, second standby).
    acc_res = client.post(
        "/api/studio/modules/muse2api/accounts",
        json={"label": "owner-acc", "cookies": {"hatch_sess": "v1", "hatch_native_auth_device": "v2"}},
    )
    acc_id = acc_res.json()["account"]["id"]
    acc2_res = client.post(
        "/api/studio/modules/muse2api/accounts",
        json={"label": "backup-acc", "cookies": {"hatch_sess": "v3", "hatch_native_auth_device": "v4"}},
    )
    acc2_id = acc2_res.json()["account"]["id"]
    client.post("/api/studio/auth/logout")

    # Worker token must be rejected on all module endpoints.
    assert (
        client.get(
            "/api/studio/modules/muse2api/status",
            headers={"Authorization": f"Bearer {wrk_tok}"},
        ).status_code
        == 403
    )

    # MCP token remains blocked on bridge-pairing, while gaining muse2api account/profile management.
    mcp_headers = {"Authorization": f"Bearer {mcp_tok}"}
    assert (
        client.post(
            "/api/studio/modules/muse2api/bridge-pairing",
            headers=mcp_headers,
        ).status_code
        == 403
    )

    # MCP agent CAN inspect status, toggle enable/disable, check update, update, and rollback via /mcp.
    monkeypatch.setattr(
        muse2api_manager,
        "check_upstream_update",
        lambda force=False: muse2api_manager._save_state_updates(
            {"latest_commit": _COMMIT_B, "update_available": True}
        )
        and muse2api_manager.get_module_status(),
    )
    init = client.post(
        "/mcp",
        headers=mcp_headers,
        json={
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "test"}},
        },
    )
    assert init.status_code == 200
    mcp_sid = init.headers["Mcp-Session-Id"]
    rpc_headers = {**mcp_headers, "Mcp-Session-Id": mcp_sid}

    check_res = client.post(
        "/mcp",
        headers=rpc_headers,
        json={
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {"name": "studio_manage_module", "arguments": {"action": "check_update"}},
        },
    )
    assert check_res.status_code == 200
    check_result = check_res.json()["result"]
    assert check_result["isError"] is False
    structured = json.loads(check_result["content"][0]["text"])
    assert structured["update_available"] is True

    status_res = client.post(
        "/mcp",
        headers=rpc_headers,
        json={
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {"name": "studio_get_status", "arguments": {}},
        },
    )
    assert status_res.status_code == 200
    status_result = json.loads(status_res.json()["result"]["content"][0]["text"])
    assert status_result["modules"]["muse2api"]["update_available"] is True
    assert status_result["modules"]["muse2api"]["active_account_id"] == acc_id
    assert status_result["modules"]["muse2api"]["standby_account_count"] == 1

    # Agent CAN switch active standby account via MCP select_account without reading/touching cookies.
    select_res = client.post(
        "/mcp",
        headers=rpc_headers,
        json={
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {
                "name": "studio_manage_module",
                "arguments": {"action": "select_account", "account_id": acc2_id},
            },
        },
    )
    assert select_res.status_code == 200
    select_payload = json.loads(select_res.json()["result"]["content"][0]["text"])
    assert select_payload["account"]["id"] == acc2_id
    assert select_payload["account"]["is_active"] is True
    assert select_payload["status"]["active_account_id"] == acc2_id
    assert select_payload["status"]["standby_account_count"] == 1
    assert "v3" not in json.dumps(select_payload)

    dis_res = client.post(
        "/mcp",
        headers=rpc_headers,
        json={
            "jsonrpc": "2.0",
            "id": 5,
            "method": "tools/call",
            "params": {"name": "studio_manage_module", "arguments": {"action": "disable"}},
        },
    )
    assert dis_res.status_code == 200
    assert json.loads(dis_res.json()["result"]["content"][0]["text"])["enabled"] is False

    # MCP agent CAN add a manual cookie account, rename/toggle it, and delete it (without leaking raw cookies).
    mcp_add = client.post(
        "/mcp",
        headers=rpc_headers,
        json={
            "jsonrpc": "2.0",
            "id": 6,
            "method": "tools/call",
            "params": {
                "name": "studio_manage_module",
                "arguments": {
                    "action": "add_account",
                    "label": "mcp-acc",
                    "cookies": "hatch_sess=secret_mcp_sess; __Host-hatch_one_tap=secret_tap",
                    "activate": False,
                },
            },
        },
    )
    assert mcp_add.status_code == 200
    mcp_add_payload = json.loads(mcp_add.json()["result"]["content"][0]["text"])
    assert mcp_add_payload["account"]["label"] == "mcp-acc"
    assert mcp_add_payload["account"]["cookie_count"] == 2
    assert "secret_mcp_sess" not in json.dumps(mcp_add_payload)
    mcp_acc_id = mcp_add_payload["account"]["id"]

    mcp_patch = client.post(
        "/mcp",
        headers=rpc_headers,
        json={
            "jsonrpc": "2.0",
            "id": 7,
            "method": "tools/call",
            "params": {
                "name": "studio_manage_module",
                "arguments": {
                    "action": "patch_account",
                    "account_id": mcp_acc_id,
                    "label": "mcp-acc-renamed",
                },
            },
        },
    )
    assert mcp_patch.status_code == 200
    assert json.loads(mcp_patch.json()["result"]["content"][0]["text"])["account"]["label"] == "mcp-acc-renamed"

    mcp_del = client.post(
        "/mcp",
        headers=rpc_headers,
        json={
            "jsonrpc": "2.0",
            "id": 8,
            "method": "tools/call",
            "params": {
                "name": "studio_manage_module",
                "arguments": {"action": "delete_account", "account_id": mcp_acc_id},
            },
        },
    )
    assert mcp_del.status_code == 200
    assert json.loads(mcp_del.json()["result"]["content"][0]["text"])["deleted"] == mcp_acc_id


def test_flow_image_hybrid_video_llm_and_zero_quota_cost(
    module_env: tuple[TestClient, Path], monkeypatch: pytest.MonkeyPatch
):
    client, _ = module_env
    # Mark source installed + test mock readiness.
    cur = muse2api_manager._current_dir()
    (cur / "src" / "muse2api").mkdir(parents=True, exist_ok=True)
    (cur / "src" / "muse2api" / "app.py").write_text("", encoding="utf-8")
    monkeypatch.setattr(muse2api_manager, "_DRIVER_OVERRIDE", "mock")
    monkeypatch.setattr(muse2api_manager, "ensure_running_for_request", lambda: muse2api_manager._load_state())
    clear_catalog_cache()

    # LLM catalog includes muse2api when ready and test-llm routes through muse2api.
    cats = client.get("/api/studio/catalogs").json()
    assert any(p["provider_id"] == "muse2api" for p in cats["llm_providers"])

    png_b64 = base64.b64encode(_png_bytes((15, 90, 180))).decode("ascii")
    submitted_payloads: list[dict[str, Any]] = []
    poll_counts = {"video": 0}
    fake_mp4 = b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 128

    class _LoopbackMockClient:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        def __enter__(self) -> _LoopbackMockClient:
            return self

        def __exit__(self, *args: Any) -> None:
            pass

        def post(self, url: str, **kwargs: Any):
            body = kwargs.get("json") or {}
            submitted_payloads.append({"url": url, "json": body})
            if url.endswith("/v1/chat/completions"):
                return httpx.Response(
                    200,
                    json={"choices": [{"message": {"content": "OK"}}]},
                )
            if url.endswith("/v1/images/generations"):
                return httpx.Response(200, json={"id": "img_t1", "status": "queued"})
            if url.endswith("/v1/videos"):
                return httpx.Response(200, json={"id": "vid_t1", "status": "queued"})
            return httpx.Response(200, json={"cancelled": True})

        def get(self, url: str, **kwargs: Any):
            if url.endswith("/v1/images/generations/img_t1"):
                return httpx.Response(
                    200,
                    json={
                        "id": "img_t1",
                        "status": "succeeded",
                        "result": {"data": [{"url": "http://127.0.0.1:23264/v1/media/img_1122334455667788.png"}]},
                    },
                )
            if url.endswith("/v1/media/img_1122334455667788.png"):
                return httpx.Response(200, content=base64.b64decode(png_b64))
            if url.endswith("/v1/videos/vid_t1"):
                poll_counts["video"] += 1
                return httpx.Response(
                    200,
                    json={
                        "id": "vid_t1",
                        "status": "succeeded",
                        "result": {"url": "http://127.0.0.1:23264/v1/media/vid_8877665544332211.mp4"},
                    },
                )
            if url.endswith("/v1/media/vid_8877665544332211.mp4"):
                return httpx.Response(200, content=fake_mp4)
            return httpx.Response(404)

    monkeypatch.setattr(muse2api_manager.httpx, "Client", _LoopbackMockClient)
    monkeypatch.setattr(provider_registry.config.app, "llm_provider", "muse2api", raising=False)
    monkeypatch.setitem(config.app, "llm_provider", "muse2api")
    probe = client.post("/api/studio/settings/test-llm")
    assert probe.status_code == 200
    assert probe.json()["ok"] is True

    # Create timeline then populate flow_slots via PATCH.
    tl = client.post(
        "/api/studio/timelines",
        json={"name": "Muse Demo"},
    ).json()["timeline"]
    tid = tl["id"]
    patch_tl = client.patch(
        f"/api/studio/timelines/{tid}",
        json={
            "flow_slots": [
                {
                    "id": "slot_1",
                    "slot_index": 1,
                    "title_vi": "Cảnh mở đầu",
                    "slug_filename": "S01_open.mp4",
                    "voiceover_vi": "",
                    "veo_prompt_en": "Stylized courtyard rain shot",
                }
            ]
        },
    )
    assert patch_tl.status_code == 200

    # Skip heavy ffprobe/harmonize during unit test by stubbing sync_flow_inbox.
    monkeypatch.setattr(flow_generator.flow_bridge, "sync_flow_inbox", lambda *_a, **_kw: None)

    gen_img = client.post(
        f"/api/studio/timelines/{tid}/flow/generate",
        json={"generator": "muse2api_image", "wait": True, "auto_synthesize_tts": False},
    )
    assert gen_img.status_code == 200
    slot1 = gen_img.json()["timeline"]["flow_slots"][0]
    assert slot1["selected_file"].endswith("_muse2api_image.png")

    gen_vid = client.post(
        f"/api/studio/timelines/{tid}/flow/generate",
        json={
            "generator": "muse2api_video",
            "wait": True,
            "force_regenerate": True,
            "auto_synthesize_tts": False,
        },
    )
    assert gen_vid.status_code == 200
    slot1_v = gen_vid.json()["timeline"]["flow_slots"][0]
    assert slot1_v["selected_file"].endswith("_muse2api_video.mp4")

    # Hybrid I2V: video submission auto-attached the .png panel as image data URL.
    vid_submit = next(p for p in submitted_payloads if p["url"].endswith("/v1/videos"))
    assert str(vid_submit["json"].get("image") or "").startswith("data:image/png;base64,")

    summary = gen_vid.json()["timeline"]["cost_summary"]
    assert summary["run_count"] == 2
    assert summary["total_cost_usd"] == 0.0
    assert all(e["pricing_source"] == "module_quota" for e in summary["entries"])

    # Verify cancel_event during video poll cancels upstream task on /admin/tasks/{id}/cancel.
    cancel_ev = threading.Event()

    class _CancelLoopbackClient(_LoopbackMockClient):
        def get(self, url: str, **kwargs: Any):
            if url.endswith("/v1/videos/vid_t1"):
                cancel_ev.set()
                return httpx.Response(200, json={"id": "vid_t1", "status": "running"})
            return super().get(url, **kwargs)

    monkeypatch.setattr(muse2api_manager.httpx, "Client", _CancelLoopbackClient)
    with pytest.raises(StudioHttpError) as exc_cancel:
        muse2api_manager.generate_video(
            prompt="Cancel test",
            aspect="9:16",
            duration_sec=5,
            start_image=None,
            dest_path=cur / "cancelled.mp4",
            cancel_event=cancel_ev,
        )
    assert exc_cancel.value.code == "GENERATION_CANCELLED"
    assert any(p["url"].endswith("/admin/tasks/vid_t1/cancel") for p in submitted_payloads)


def test_single_active_account_switch_and_explicit_quota_alerts(
    module_env: tuple[TestClient, Path], monkeypatch: pytest.MonkeyPatch
):
    client, tmp_path = module_env
    cur = muse2api_manager._current_dir()
    (cur / "src" / "muse2api").mkdir(parents=True, exist_ok=True)
    (cur / "src" / "muse2api" / "app.py").write_text("", encoding="utf-8")

    # Verify subprocess env disables auto-failover and tunes VPS memory/concurrency.
    env = muse2api_manager._build_subprocess_env(muse2api_manager._load_state())
    assert env["MUSE2API_MAX_FAILOVER"] == "0"
    assert env["MUSE2API_ACCOUNT_MAX_CONCURRENCY"] == "1"
    assert env["MUSE2API_BROWSER_SITE_ISOLATION"] == "false"
    dockerfile = (Path(__file__).resolve().parents[2] / "deploy" / "Dockerfile.gateway").read_text("utf-8")
    assert "chromium" not in dockerfile.lower()
    assert "MUSE2API_EXECUTION_TARGET=worker" in dockerfile

    push_calls: list[tuple[str, str, str]] = []
    monkeypatch.setattr(
        web_push,
        "notify_action_event_async",
        lambda category, *, title, body="", **_kw: push_calls.append((category, title, body)),
    )

    acc_a = client.post(
        "/api/studio/modules/muse2api/accounts",
        json={"label": "acc-a", "cookies": {"hatch_sess": "sa", "hatch_native_auth_device": "da"}},
    ).json()["account"]
    acc_b = client.post(
        "/api/studio/modules/muse2api/accounts",
        json={"label": "acc-b", "cookies": {"hatch_sess": "sb", "hatch_native_auth_device": "db"}},
    ).json()["account"]
    acc_c = client.post(
        "/api/studio/modules/muse2api/accounts",
        json={
            "label": "acc-c",
            "cookies": {"hatch_sess": "sc", "hatch_native_auth_device": "dc"},
            "activate": True,
        },
    ).json()["account"]
    assert acc_a["is_active"] is True
    assert acc_b["is_active"] is False
    assert acc_c["is_active"] is False

    # Legacy select moves acc-a to priority #1 while keeping all accounts enabled in order.
    sel_a = client.post(f"/api/studio/modules/muse2api/accounts/{acc_a['id']}/select")
    assert sel_a.status_code == 200
    status_a = sel_a.json()["status"]
    assert status_a["active_account_id"] == acc_a["id"]
    assert status_a["standby_account_count"] == 2
    accounts_disk = json.loads((tmp_path / "storage" / "modules" / "muse2api" / "data" / "accounts.json").read_text("utf-8"))
    enabled_on_disk = [item["id"] for item in accounts_disk if item.get("enabled")]
    assert enabled_on_disk == [acc_a["id"], acc_b["id"], acc_c["id"]]

    monkeypatch.setattr(muse2api_manager, "ensure_running_for_request", lambda: muse2api_manager._load_state())

    # Simulate upstream 429 quota exhaustion during image generation.
    class _QuotaClient:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        def __enter__(self) -> _QuotaClient:
            return self

        def __exit__(self, *args: Any) -> None:
            pass

        def post(self, url: str, **kwargs: Any):
            if url.endswith("/v1/images/generations"):
                return httpx.Response(
                    429,
                    json={
                        "error": {
                            "code": "upstream_quota_exhausted",
                            "message": "Daily quota limit reached on muse.ai",
                        }
                    },
                )
            if url.endswith("/v1/chat/completions"):
                return httpx.Response(
                    503,
                    json={
                        "error": {
                            "code": "no_account_available",
                            "message": "all accounts are cooling down, try again later",
                        }
                    },
                )
            return httpx.Response(404)

    monkeypatch.setattr(muse2api_manager.httpx, "Client", _QuotaClient)

    # First exhaustion marks acc-a in cooldown and auto-advances primary to acc-b.
    with pytest.raises(StudioHttpError) as exc_img:
        muse2api_manager.generate_image(
            prompt="Quota test",
            aspect="9:16",
            reference_paths=[],
            dest_path=cur / "quota.png",
            cancel_event=threading.Event(),
        )
    assert exc_img.value.status_code == 429
    assert exc_img.value.code == "MUSE2API_QUOTA_EXCEEDED"
    assert "acc-a" in exc_img.value.message
    assert len(push_calls) == 1
    assert "acc-a" in push_calls[0][2]

    status_after_a = client.get("/api/studio/modules/muse2api/status").json()
    assert status_after_a["active_account_id"] == acc_b["id"]
    assert status_after_a["standby_account_count"] == 1
    assert status_after_a["quota_exhausted"] is False
    acc_a_view = next(a for a in status_after_a["accounts"] if a["id"] == acc_a["id"])
    assert acc_a_view["quota_exhausted"] is True
    assert acc_a_view["quota_exhausted_at"] > 0
    assert acc_a_view["cooldown_until"] > acc_a_view["quota_exhausted_at"]

    # Exhausting acc-b advances to acc-c, and exhausting acc-c marks the whole pool quota_exhausted=True.
    with pytest.raises(StudioHttpError):
        muse2api_manager.generate_image(
            prompt="Quota test B",
            aspect="9:16",
            reference_paths=[],
            dest_path=cur / "quota_b.png",
            cancel_event=threading.Event(),
        )
    with pytest.raises(StudioHttpError):
        muse2api_manager.generate_image(
            prompt="Quota test C",
            aspect="9:16",
            reference_paths=[],
            dest_path=cur / "quota_c.png",
            cancel_event=threading.Event(),
        )
    assert len(push_calls) == 3

    status_q = client.get("/api/studio/modules/muse2api/status").json()
    assert status_q["quota_exhausted"] is True
    assert status_q["standby_account_count"] == 0
    assert "Daily quota" in status_q["quota_message"]
    assert all(a["quota_exhausted"] is True for a in status_q["accounts"])

    boot_q = client.get("/api/studio/bootstrap").json()["modules"]["muse2api"]
    assert boot_q["quota_exhausted"] is True
    assert boot_q["standby_account_count"] == 0

    # Promoting acc-b via legacy select clears its cooldown and resumes healthy pool state.
    sel_b = client.post(f"/api/studio/modules/muse2api/accounts/{acc_b['id']}/select")
    assert sel_b.status_code == 200
    status_b = sel_b.json()["status"]
    assert status_b["quota_exhausted"] is False
    assert status_b["quota_message"] == ""
    assert status_b["active_account_id"] == acc_b["id"]
    assert status_b["standby_account_count"] == 0


def test_running_cookie_metadata_transient_cooldown_bulk_renew_and_size_guard(
    module_env: tuple[TestClient, Path], monkeypatch: pytest.MonkeyPatch
):
    client, _ = module_env
    cur = muse2api_manager._current_dir()
    (cur / "src" / "muse2api").mkdir(parents=True, exist_ok=True)
    (cur / "src" / "muse2api" / "app.py").write_text("", encoding="utf-8")

    # 1. Oversized cookie payload (> 64 KB) rejected cleanly.
    too_big = client.post(
        "/api/studio/modules/muse2api/accounts",
        json={"label": "huge", "cookies": "hatch_sess=" + ("x" * 70000)},
    )
    assert too_big.status_code == 400
    assert too_big.json()["code"] == "INVALID_COOKIES"

    cookie_json = json.dumps(
        [
            {"name": "hatch_sess", "value": "sa", "expirationDate": 1999999999},
            {"name": "hatch_native_auth_device", "value": "da", "expirationDate": 1999999998},
        ]
    )
    acc_a = client.post(
        "/api/studio/modules/muse2api/accounts",
        json={"label": "live-a", "cookies": cookie_json},
    ).json()["account"]
    acc_b = client.post(
        "/api/studio/modules/muse2api/accounts",
        json={"label": "standby-b", "cookies": {"hatch_sess": "sb", "hatch_native_auth_device": "db"}},
    ).json()["account"]
    assert acc_a["is_active"] is True
    assert acc_b["is_active"] is False

    # 2. Transient 503 cooling down (no 429/quota on account) stays 502 and does NOT trigger quota alerts.
    push_calls: list[tuple[str, str]] = []
    monkeypatch.setattr(
        web_push,
        "notify_action_event_async",
        lambda category, *, title, **_kw: push_calls.append((category, title)),
    )
    monkeypatch.setattr(muse2api_manager, "ensure_running_for_request", lambda: muse2api_manager._load_state())
    admin_calls: list[str] = []

    class _LiveMockClient:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        def __enter__(self) -> _LiveMockClient:
            return self

        def __exit__(self, *args: Any) -> None:
            pass

        def get(self, url: str, **kwargs: Any):
            if url.endswith("/admin/accounts"):
                # Simulate real muse2api /admin/accounts hiding cookies & cookie_expires.
                return httpx.Response(
                    200,
                    json={
                        "data": [
                            {
                                "id": acc_a["id"],
                                "label": "live-a",
                                "enabled": True,
                                "status": "active",
                                "success_count": 4,
                                "fail_count": 0,
                            },
                            {
                                "id": acc_b["id"],
                                "label": "standby-b",
                                "enabled": False,
                                "status": "active",
                                "success_count": 0,
                                "fail_count": 0,
                            },
                        ]
                    },
                )
            return httpx.Response(404)

        def post(self, url: str, **kwargs: Any):
            if "/admin/accounts/" in url:
                admin_calls.append(url)
                if url.endswith("/renew"):
                    return httpx.Response(200, json={"ok": True})
                if url.endswith("/reset"):
                    return httpx.Response(200, json={"status": "active"})
            if url.endswith("/v1/chat/completions"):
                return httpx.Response(
                    503,
                    json={
                        "error": {
                            "code": "no_account_available",
                            "message": "all accounts are cooling down, try again later",
                        }
                    },
                )
            return httpx.Response(404)

    monkeypatch.setattr(muse2api_manager.httpx, "Client", _LiveMockClient)

    with pytest.raises(StudioHttpError) as exc_transient:
        muse2api_manager.chat_completion("ping")
    assert exc_transient.value.status_code == 502
    assert exc_transient.value.code == "MUSE2API_CHAT_FAILED"
    assert push_calls == []
    assert client.get("/api/studio/modules/muse2api/status").json()["quota_exhausted"] is False

    # 3. While running, live status merges disk cookies/expiry so cookie_count & required check stay intact.
    monkeypatch.setattr(muse2api_manager, "is_subprocess_running", lambda: True)
    live_status = client.get("/api/studio/modules/muse2api/status").json()
    live_a = next(a for a in live_status["accounts"] if a["id"] == acc_a["id"])
    assert live_a["cookie_count"] == 2
    assert live_a["has_required_cookies"] is True
    assert live_a["missing_cookies"] == []
    assert live_a["earliest_expiry"] == 1999999998
    assert live_a["success_count"] == 4

    # 4. Bulk renew only refreshes active account (not standby) and resets quota state when exhausted.
    muse2api_manager._save_state_updates(
        {"quota_exhausted_account_id": acc_a["id"], "quota_exhausted_message": "Daily quota limit"}
    )
    renewed = client.post("/api/studio/modules/muse2api/accounts/renew")
    assert renewed.status_code == 200
    body = renewed.json()
    assert body["results"] == [{"account_id": acc_a["id"], "ok": True, "error": ""}]
    assert body["status"]["quota_exhausted"] is False
    assert any(url.endswith(f"/admin/accounts/{acc_a['id']}/renew") for url in admin_calls)
    assert any(url.endswith(f"/admin/accounts/{acc_a['id']}/reset") for url in admin_calls)
    assert not any(acc_b["id"] in url for url in admin_calls)

    # 5. Stale persisted update_available=True self-heals when latest_commit matches DEFAULT_PINNED_COMMIT.
    stale_doc = dict(db.kv_get("modules", "muse2api") or {})
    stale_doc["installed_commit"] = ""
    stale_doc["latest_commit"] = muse2api_manager.DEFAULT_PINNED_COMMIT
    stale_doc["update_available"] = True
    db.kv_set("modules", "muse2api", stale_doc)
    assert muse2api_manager.get_module_status()["update_available"] is False
    assert muse2api_manager.get_bootstrap_summary()["update_available"] is False
    assert (db.kv_get("modules", "muse2api") or {}).get("update_available") is False


def test_account_zero_cost_session_and_quota_probe(
    module_env: tuple[TestClient, Path], monkeypatch: pytest.MonkeyPatch
):
    client, _ = module_env
    cur = muse2api_manager._current_dir()
    (cur / "src" / "muse2api").mkdir(parents=True, exist_ok=True)
    (cur / "src" / "muse2api" / "app.py").write_text("", encoding="utf-8")

    acc_a = client.post(
        "/api/studio/modules/muse2api/accounts",
        json={"label": "acc-a", "cookies": {"hatch_sess": "sa", "hatch_native_auth_device": "da"}},
    ).json()["account"]
    acc_b = client.post(
        "/api/studio/modules/muse2api/accounts",
        json={"label": "acc-b", "cookies": {"hatch_sess": "sb", "hatch_native_auth_device": "db"}},
    ).json()["account"]
    mcp_tok = client.post("/api/studio/auth/tokens", json={"name": "Agent", "kind": "mcp"}).json()["raw_token"]

    muse2api_manager._save_state_updates(
        {"quota_exhausted_account_id": acc_a["id"], "quota_exhausted_message": "Previous quota limit"}
    )
    monkeypatch.setattr(muse2api_manager, "is_subprocess_running", lambda: True)

    calls: list[tuple[str, str, Any]] = []
    mode = {"b": "ok"}

    class _QuotaProbeClient:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        def __enter__(self) -> _QuotaProbeClient:
            return self

        def __exit__(self, *args: Any) -> None:
            pass

        def get(self, url: str, **kwargs: Any):
            calls.append(("GET", url, kwargs.get("params")))
            if url.endswith("/admin/accounts"):
                return httpx.Response(
                    200,
                    json={
                        "data": [
                            {
                                "id": acc_a["id"],
                                "label": "acc-a",
                                "enabled": True,
                                "status": "active",
                                "meta": {
                                    "quota": {
                                        "plan": "Free",
                                        "weekly_used_pct": 35.0,
                                        "resets_at": "Mon 00:00",
                                        "found": True,
                                        "checked_at": 1766360000.0,
                                    }
                                },
                            },
                            {"id": acc_b["id"], "label": "acc-b", "enabled": False, "status": "active"},
                        ]
                    },
                )
            if url.endswith(f"/admin/accounts/{acc_a['id']}/quota"):
                return httpx.Response(
                    200,
                    json={
                        "account_id": acc_a["id"],
                        "quota": {
                            "plan": "Free",
                            "weekly_used_pct": 35.0,
                            "resets_at": "Mon 00:00",
                            "found": True,
                            "checked_at": 1766360000.0,
                        },
                    },
                )
            if url.endswith(f"/admin/accounts/{acc_b['id']}/quota"):
                if mode["b"] == "expired":
                    return httpx.Response(
                        401,
                        json={"error": {"code": "upstream_auth_failed", "message": "Session rejected, please sign in"}},
                    )
                return httpx.Response(
                    200,
                    json={
                        "account_id": acc_b["id"],
                        "quota": {"plan": "Pro", "weekly_used_pct": 12.5, "found": True, "checked_at": 1766360100.0},
                    },
                )
            return httpx.Response(404)

        def post(self, url: str, **kwargs: Any):
            calls.append(("POST", url, None))
            return httpx.Response(200, json={"status": "active"})

        def patch(self, url: str, **kwargs: Any):
            calls.append(("PATCH", url, kwargs.get("json")))
            return httpx.Response(200, json={"account": {"id": url.split("/")[-1]}})

    monkeypatch.setattr(muse2api_manager.httpx, "Client", _QuotaProbeClient)

    # 1. Test active account refreshes quota snapshot and clears stale exhaustion.
    res_a = client.post(f"/api/studio/modules/muse2api/accounts/{acc_a['id']}/test")
    assert res_a.status_code == 200
    body_a = res_a.json()
    assert body_a["ok"] is True
    assert body_a["busy"] is False
    assert body_a["quota"]["used_pct"] == 35.0
    assert body_a["quota"]["plan"] == "Free"
    assert body_a["status"]["quota_exhausted"] is False
    assert body_a["status"]["accounts"][0]["quota"]["used_pct"] == 35.0
    assert ("POST", f"{muse2api_manager.MUSE2API_BASE_URL}/admin/accounts/{acc_a['id']}/reset", None) in calls

    # 2. Test standby account triggers release_account cleanup (enabled True -> False) without changing active.
    res_b = client.post(f"/api/studio/modules/muse2api/accounts/{acc_b['id']}/test")
    assert res_b.status_code == 200
    body_b = res_b.json()
    assert body_b["ok"] is True
    assert body_b["quota"]["used_pct"] == 12.5
    patch_b = [c for c in calls if c[0] == "PATCH" and acc_b["id"] in c[1]]
    assert [c[2] for c in patch_b] == [{"enabled": True}, {"enabled": False}]

    # 3. Expired cookie returns structured ok=False failure with clear Vietnamese message.
    mode["b"] = "expired"
    res_exp = client.post(f"/api/studio/modules/muse2api/accounts/{acc_b['id']}/test")
    assert res_exp.status_code == 200
    body_exp = res_exp.json()
    assert body_exp["ok"] is False
    assert "hết hạn" in body_exp["message"].lower()

    # 4. MCP studio_manage_module(action="test_account") without account_id tests the active account.
    client.post("/api/studio/auth/logout")
    mcp_headers = {"Authorization": f"Bearer {mcp_tok}"}
    init = client.post(
        "/mcp",
        headers=mcp_headers,
        json={
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "test"}},
        },
    )
    rpc_headers = {**mcp_headers, "Mcp-Session-Id": init.headers["Mcp-Session-Id"]}
    mcp_test = client.post(
        "/mcp",
        headers=rpc_headers,
        json={
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {"name": "studio_manage_module", "arguments": {"action": "test_account"}},
        },
    )
    assert mcp_test.status_code == 200
    mcp_payload = json.loads(mcp_test.json()["result"]["content"][0]["text"])
    assert mcp_payload["ok"] is True
    assert mcp_payload["account_id"] == acc_a["id"]
    assert mcp_payload["quota"]["used_pct"] == 35.0


def test_muse2api_video_compiles_at_tags_to_image1_and_flattens_rgba(
    module_env: tuple[TestClient, Path],
):
    client, tmp_path = module_env
    proj = client.post(
        "/api/studio/projects",
        json={"name": "Drama Prompt Test", "template_id": "blank"},
    ).json()["project"]
    ing_res = client.post(
        "/api/studio/ingredients",
        json={
            "name": "Elena Vargas",
            "tag": "elena",
            "kind": "character",
            "scope": "project",
            "project_id": proj["id"],
        },
    )
    assert ing_res.status_code == 200

    compiled = flow_generator._compile_muse2api_video_prompt(
        {"project_id": proj["id"]},
        "Continue seamlessly from the reference start frame. [I2V VIDEO] Closeup on @elena signing paper in @sala_juntas while preserving @image2.",
        has_start_image=True,
    )
    assert "[I2V" not in compiled
    assert "@elena" not in compiled
    assert "@sala_juntas" not in compiled
    assert "Elena Vargas" in compiled
    assert "sala juntas" in compiled
    assert "@Image2" in compiled
    assert compiled.startswith("Animate @Image1 as the opening first frame")

    vi_loc_res = client.post(
        "/api/studio/ingredients",
        json={
            "name": "Chậu Đất Nung Chạm Khắc - Day 3/9",
            "tag": "chau_dat_nung_estate",
            "kind": "location",
            "scope": "project",
            "project_id": proj["id"],
        },
    )
    assert vi_loc_res.status_code == 200
    vi_tool_res = client.post(
        "/api/studio/ingredients",
        json={
            "name": "dung_cu_asmr",
            "tag": "dung_cu_asmr",
            "kind": "product",
            "scope": "project",
            "project_id": proj["id"],
        },
    )
    assert vi_tool_res.status_code == 200

    compiled_two_frame = flow_generator._compile_muse2api_video_prompt(
        {"project_id": proj["id"]},
        "Hold the @dung_cu_asmr stainless lance aiming at the planters in @chau_dat_nung_estate.",
        has_start_image=True,
        has_end_image=True,
    )
    assert "Chậu" not in compiled_two_frame
    assert "Day 3/9" not in compiled_two_frame
    assert "dung_cu_asmr" not in compiled_two_frame
    assert "chau_dat_nung_estate" not in compiled_two_frame
    assert "the outdoor stone area" in compiled_two_frame
    assert "Hold the stainless lance aiming at the planters in the outdoor stone area." in compiled_two_frame
    assert "Use @Image1 as the exact opening first frame (0%) and @Image2 as the exact closing end frame (100%)" in compiled_two_frame
    assert "transition smoothly" not in compiled_two_frame

    rgba_path = tmp_path / "rgba_start.png"
    Image.new("RGBA", (32, 32), (20, 40, 80, 128)).save(rgba_path, format="PNG")
    data_url = muse2api_manager._file_to_rgb_data_url(rgba_path)
    assert data_url.startswith("data:image/png;base64,")
    raw_bytes = base64.b64decode(data_url.split(",", 1)[1])
    with Image.open(io.BytesIO(raw_bytes)) as out_img:
        assert out_img.mode == "RGB"


def test_worker_tunnel_offload_end_to_end(
    module_env: tuple[TestClient, Path], monkeypatch: pytest.MonkeyPatch
):
    from starlette.websockets import WebSocketDisconnect

    from studio.backend import worker_agent
    from studio.backend.modules import muse2api_tunnel

    client, tmp_path = module_env
    cur = muse2api_manager._current_dir()
    (cur / "src" / "muse2api").mkdir(parents=True, exist_ok=True)
    (cur / "src" / "muse2api" / "app.py").write_text("", encoding="utf-8")

    # Save an account while in local mode and create MCP + Worker tokens.
    added = client.post(
        "/api/studio/modules/muse2api/accounts",
        json={"label": "hma-acc", "cookies": {"hatch_sess": "tok-a", "hatch_native_auth_device": "dev-a"}},
    )
    assert added.status_code == 200
    acc_id = added.json()["account"]["id"]
    mcp_tok = client.post("/api/studio/auth/tokens", json={"name": "Agent", "kind": "mcp"}).json()["raw_token"]
    wrk_tok = client.post("/api/studio/auth/tokens", json={"name": "HMA-PC", "kind": "worker"}).json()["raw_token"]

    # Switch muse2api execution_target to 'worker' -> waiting for worker while ready stays False.
    patched = client.patch("/api/studio/modules/muse2api/config", json={"execution_target": "worker"})
    assert patched.status_code == 200
    st_wait = patched.json()
    assert st_wait["execution_target"] == "worker"
    assert st_wait["worker_connected"] is False
    assert st_wait["state"] == "awaiting_worker"
    assert st_wait["ready"] is False
    assert st_wait["accounts"][0]["id"] == acc_id

    # Invalid execution_target must be rejected cleanly.
    bad_patch = client.patch("/api/studio/modules/muse2api/config", json={"execution_target": "invalid"})
    assert bad_patch.status_code == 400
    assert bad_patch.json()["code"] == "INVALID_EXECUTION_TARGET"

    # Reject tunnel path traversal before accepting any frame.
    with pytest.raises(StudioHttpError):
        muse2api_tunnel.validate_tunnel_path("/../../etc/passwd")

    # Unauthenticated and MCP-scoped tokens must be rejected at WebSocket handshake.
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect("/api/studio/worker/muse2api-tunnel"):
            pass
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect(
            "/api/studio/worker/muse2api-tunnel",
            headers={"Authorization": f"Bearer {mcp_tok}"},
        ):
            pass

    # Simulate an isolated Worker PC handling /__worker__/sync + /v1/* + /admin/* over the WebSocket tunnel.
    assert worker_agent._gateway_ws_tunnel_url("https://mppmp.pegacorn.dev") == (
        "wss://mppmp.pegacorn.dev/api/studio/worker/muse2api-tunnel"
    )
    worker_state: dict[str, Any] = {"synced": None, "calls": []}
    png_b64 = base64.b64encode(_png_bytes((20, 140, 220))).decode("ascii")
    fake_mp4 = b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 64

    with client.websocket_connect(
        "/api/studio/worker/muse2api-tunnel",
        headers={"Authorization": f"Bearer {wrk_tok}"},
    ) as ws:
        ws.send_json(
            {
                "type": "hello",
                "worker_id": "win-hma-1",
                "hostname": "HMA-WIN11",
                "info": {
                    "source_installed": True,
                    "has_previous_version": False,
                    "installed_commit": muse2api_manager.DEFAULT_PINNED_COMMIT,
                    "installed_version": "0.6.0",
                    "chromium_available": True,
                    "running": False,
                    "runtime_error": "",
                    "logs": [],
                },
            }
        )

        # Background thread responds to Gateway requests on this WebSocket just like worker_agent.py does.
        stop_responder = threading.Event()

        def _worker_pump() -> None:
            while not stop_responder.is_set():
                try:
                    req = ws.receive_json()
                except Exception:
                    break
                if not isinstance(req, dict) or req.get("type") != "http_request":
                    continue
                req_id = req["req_id"]
                path = req["path"]
                method = req["method"]
                body = req.get("json")
                worker_state["calls"].append((method, path))
                status = 200
                payload_bytes = b"{}"
                if path == "/__worker__/sync":
                    worker_state["synced"] = body
                    payload_bytes = json.dumps(
                        {
                            "ok": True,
                            "info": {
                                "source_installed": True,
                                "has_previous_version": False,
                                "installed_commit": muse2api_manager.DEFAULT_PINNED_COMMIT,
                                "installed_version": "0.6.0",
                                "chromium_available": True,
                                "running": True,
                                "runtime_error": "",
                                "logs": ["[worker] muse2api online via HMA"],
                            },
                        }
                    ).encode("utf-8")
                elif path == "/admin/accounts":
                    payload_bytes = json.dumps(
                        {
                            "data": [
                                {
                                    "id": acc_id,
                                    "label": "hma-acc",
                                    "enabled": True,
                                    "status": "active",
                                    "meta": {
                                        "quota": {
                                            "plan": "Free",
                                            "weekly_used_pct": 12.0,
                                            "found": True,
                                            "checked_at": 1766360000.0,
                                        }
                                    },
                                }
                            ]
                        }
                    ).encode("utf-8")
                elif path == f"/admin/accounts/{acc_id}/quota":
                    payload_bytes = json.dumps(
                        {
                            "account_id": acc_id,
                            "quota": {"plan": "Free", "weekly_used_pct": 12.0, "found": True, "checked_at": 1766360000.0},
                        }
                    ).encode("utf-8")
                elif path == f"/admin/accounts/{acc_id}/reset":
                    payload_bytes = json.dumps({"status": "active"}).encode("utf-8")
                elif path == "/v1/chat/completions":
                    payload_bytes = json.dumps(
                        {"choices": [{"message": {"content": "OK_FROM_HMA_WORKER"}}]}
                    ).encode("utf-8")
                elif path == "/v1/images/generations" and method == "POST":
                    payload_bytes = json.dumps({"id": "img_w1", "status": "queued"}).encode("utf-8")
                elif path == "/v1/images/generations/img_w1":
                    payload_bytes = json.dumps(
                        {
                            "id": "img_w1",
                            "status": "succeeded",
                            "result": {"data": [{"url": "http://127.0.0.1:23264/v1/media/img_0011223344556677.png"}]},
                        }
                    ).encode("utf-8")
                elif path == "/v1/media/img_0011223344556677.png":
                    payload_bytes = base64.b64decode(png_b64)
                elif path == "/v1/videos" and method == "POST":
                    payload_bytes = json.dumps({"id": "vid_w1", "status": "queued"}).encode("utf-8")
                elif path == "/v1/videos/vid_w1":
                    payload_bytes = json.dumps(
                        {
                            "id": "vid_w1",
                            "status": "succeeded",
                            "result": {"url": "http://127.0.0.1:23264/v1/media/vid_0011223344556677.mp4"},
                        }
                    ).encode("utf-8")
                elif path == "/v1/media/vid_0011223344556677.mp4":
                    payload_bytes = fake_mp4
                ws.send_json(
                    {
                        "type": "http_response",
                        "req_id": req_id,
                        "status": status,
                        "headers": {"content-type": "application/json"},
                        "body_b64": base64.b64encode(payload_bytes).decode("ascii"),
                    }
                )

        pump = threading.Thread(target=_worker_pump, daemon=True)
        pump.start()
        try:
            # Wait briefly for initial _on_worker_tunnel_connected sync to deliver accounts + keys.
            import time

            deadline = time.monotonic() + 3.0
            while worker_state["synced"] is None and time.monotonic() < deadline:
                time.sleep(0.02)
            assert worker_state["synced"] is not None
            assert worker_state["synced"]["accounts"][0]["cookies"]["hatch_sess"] == "tok-a"

            # Gateway never started a local subprocess on VPS.
            assert muse2api_manager.is_subprocess_running() is False

            st_live = client.get("/api/studio/modules/muse2api/status").json()
            assert st_live["worker_connected"] is True
            assert st_live["worker_hostname"] == "HMA-WIN11"
            assert st_live["running"] is True
            assert st_live["ready"] is True
            assert st_live["state"] == "running"

            # Ensure test_account, chat_completion, generate_image, and generate_video all traverse tunnel.
            test_res = client.post(f"/api/studio/modules/muse2api/accounts/{acc_id}/test")
            assert test_res.status_code == 200
            assert test_res.json()["ok"] is True
            assert test_res.json()["quota"]["used_pct"] == 12.0

            reply = muse2api_manager.chat_completion("Say OK")
            assert reply == "OK_FROM_HMA_WORKER"

            img_out = tmp_path / "worker_img.png"
            muse2api_manager.generate_image(
                prompt="Courtyard sunset",
                aspect="9:16",
                reference_paths=[],
                dest_path=img_out,
                cancel_event=threading.Event(),
            )
            assert img_out.is_file() and img_out.stat().st_size > 0

            vid_out = tmp_path / "worker_vid.mp4"
            muse2api_manager.generate_video(
                prompt="Animate shot",
                aspect="9:16",
                duration_sec=5,
                start_image=img_out,
                dest_path=vid_out,
                cancel_event=threading.Event(),
            )
            assert vid_out.read_bytes() == fake_mp4
            assert muse2api_manager.is_subprocess_running() is False
        finally:
            stop_responder.set()


def test_extension_hello_auth_auto_sync_pairing_zip_and_chromium_removal(
    module_env: tuple[TestClient, Path], monkeypatch: pytest.MonkeyPatch
):
    import io
    import zipfile
    from starlette.websockets import WebSocketDisconnect

    client, tmp_path = module_env

    # 1. Verify VPS Dockerfile has no Chromium dependency and bundles studio/extension.
    dockerfile_text = (
        Path(__file__).resolve().parents[2] / "deploy" / "Dockerfile.gateway"
    ).read_text(encoding="utf-8")
    assert "chromium" not in dockerfile_text.lower()
    assert "COPY studio/extension ./studio/extension" in dockerfile_text

    # 2. Extension ZIP packaging omits TypeScript declarations and pre-fills Gateway URL.
    zip_resp = client.get("/api/studio/modules/muse2api/extension.zip")
    assert zip_resp.status_code == 200
    assert "application/zip" in zip_resp.headers["content-type"]
    with zipfile.ZipFile(io.BytesIO(zip_resp.content)) as zf:
        names = set(zf.namelist())
        assert "mppmp-muse-bridge/manifest.json" in names
        assert "mppmp-muse-bridge/service_worker.js" in names
        assert "mppmp-muse-bridge/offscreen.js" in names
        assert not any(n.endswith(".d.ts") for n in names)
        default_cfg = json.loads(zf.read("mppmp-muse-bridge/default_config.json").decode("utf-8"))
        assert default_cfg["gateway_url"].startswith("http")

    # 2b. Behind Cloudflare/Traefik (X-Forwarded-Proto: http), public origin still resolves to https://.
    for proxy_headers in (
        {"Host": "mppmp.pegacorn.dev", "X-Forwarded-Proto": "http", "CF-Visitor": '{"scheme":"https"}'},
        {
            "Host": "mppmp.pegacorn.dev",
            "X-Forwarded-Proto": "http",
            "Referer": "https://mppmp.pegacorn.dev/settings",
        },
    ):
        proxied_zip = client.get("/api/studio/modules/muse2api/extension.zip", headers=proxy_headers)
        assert proxied_zip.status_code == 200
        with zipfile.ZipFile(io.BytesIO(proxied_zip.content)) as zf:
            proxied_cfg = json.loads(zf.read("mppmp-muse-bridge/default_config.json").decode("utf-8"))
            assert proxied_cfg["gateway_url"] == "https://mppmp.pegacorn.dev"

        proxied_pair = client.post("/api/studio/modules/muse2api/bridge-pairing", headers=proxy_headers)
        assert proxied_pair.status_code == 200
        proxied_pair_data = proxied_pair.json()
        assert proxied_pair_data["gateway_url"] == "https://mppmp.pegacorn.dev"
        p_b64 = proxied_pair_data["pairing_code"].removeprefix("mppm_pair_")
        p_b64 += "=" * (-len(p_b64) % 4)
        p_bundle = json.loads(base64.urlsafe_b64decode(p_b64).decode("utf-8"))
        assert p_bundle["u"] == "https://mppmp.pegacorn.dev"

    origin_zip = client.get(
        "/api/studio/modules/muse2api/extension.zip",
        headers={
            "Host": "mppmp.pegacorn.dev",
            "X-Forwarded-Proto": "http",
            "Origin": "https://mppmp.pegacorn.dev",
        },
    )
    assert origin_zip.status_code == 200
    with zipfile.ZipFile(io.BytesIO(origin_zip.content)) as zf:
        origin_cfg = json.loads(zf.read("mppmp-muse-bridge/default_config.json").decode("utf-8"))
        assert origin_cfg["gateway_url"] == "https://mppmp.pegacorn.dev"

    monkeypatch.setenv("STUDIO_CORS_ORIGINS", "https://mppmp.pegacorn.dev")
    cors_pair = client.post(
        "/api/studio/modules/muse2api/bridge-pairing",
        headers={"Host": "mppmp.pegacorn.dev", "X-Forwarded-Proto": "http"},
    )
    assert cors_pair.status_code == 200
    assert cors_pair.json()["gateway_url"] == "https://mppmp.pegacorn.dev"
    monkeypatch.delenv("STUDIO_CORS_ORIGINS", raising=False)

    # 3. 1-click pairing mints a worker token bundle and is blocked for MCP tokens.
    mcp_tok = client.post("/api/studio/auth/tokens", json={"name": "Agent", "kind": "mcp"}).json()["raw_token"]
    client.post("/api/studio/auth/logout")
    mcp_pair_res = client.post(
        "/api/studio/modules/muse2api/bridge-pairing",
        headers={"Authorization": f"Bearer {mcp_tok}"},
    )
    assert mcp_pair_res.status_code == 403

    login = client.post(
        "/api/studio/auth/login",
        json={"username": _ADMIN_USER, "password": _ADMIN_PASS},
    )
    assert login.status_code == 200
    pair_res = client.post("/api/studio/modules/muse2api/bridge-pairing")
    assert pair_res.status_code == 200
    pair_data = pair_res.json()
    assert pair_data["pairing_code"].startswith("mppm_pair_")
    assert pair_data["status"]["execution_target"] == "worker"
    b64_part = pair_data["pairing_code"].removeprefix("mppm_pair_")
    b64_part += "=" * (-len(b64_part) % 4)
    decoded_bundle = json.loads(base64.urlsafe_b64decode(b64_part).decode("utf-8"))
    assert decoded_bundle["t"] == pair_data["worker_token"]

    # 4. WebSocket security checks for browser extension origins & first-frame hello auth.
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect(
            "/api/studio/worker/muse2api-tunnel",
            headers={"Origin": "https://evil.example"},
        ):
            pass

    with client.websocket_connect(
        "/api/studio/worker/muse2api-tunnel",
        headers={"Origin": "chrome-extension://abcdefghijklmnop"},
    ) as ws_bad:
        ws_bad.send_json({"type": "hello", "token": mcp_tok, "worker_id": "ext_bad"})
        with pytest.raises(WebSocketDisconnect):
            ws_bad.receive_json()

    # extension:// origin is also accepted with deferred hello token auth.
    with client.websocket_connect(
        "/api/studio/worker/muse2api-tunnel",
        headers={"Origin": "extension://abcdefghijklmnop"},
    ) as ws_ext_scheme:
        ws_ext_scheme.send_json(
            {"type": "hello", "token": decoded_bundle["t"], "worker_id": "ext_scheme_ok"}
        )
        assert ws_ext_scheme.receive_json()["type"] == "hello_ack"

    # 5. Valid extension connection receives hello_ack and upserts muse.ai account without duplicates.
    with client.websocket_connect(
        "/api/studio/worker/muse2api-tunnel",
        headers={"Origin": "chrome-extension://abcdefghijklmnop"},
    ) as ws_ext:
        ws_ext.send_json(
            {
                "type": "hello",
                "token": decoded_bundle["t"],
                "worker_id": "ext_abc123",
                "hostname": "Chrome Extension",
                "info": {
                    "source_installed": True,
                    "installed_version": "1.0.0-ext",
                    "chromium_available": True,
                    "running": False,
                },
            }
        )
        ack = ws_ext.receive_json()
        assert ack["type"] == "hello_ack"

        # Respond to initial /__worker__/sync triggered on connect before testing sync_browser_account.
        first_frame = ws_ext.receive_json()
        if first_frame.get("type") == "http_request":
            ws_ext.send_json(
                {
                    "type": "http_response",
                    "req_id": first_frame["req_id"],
                    "status": 200,
                    "headers": {"content-type": "application/json"},
                    "body_b64": base64.b64encode(b'{"ok":true,"info":{"running":false}}').decode(),
                }
            )

        for sess_tok in ("sess-1", "sess-2"):
            ws_ext.send_json(
                {
                    "type": "sync_browser_account",
                    "req_id": f"sync-{sess_tok}",
                    "label": "Chrome Extension",
                    "cookies": {
                        "hatch_sess": sess_tok,
                        "hatch_native_auth_device": "dev-fixed-1",
                    },
                    "cookie_expires": {"hatch_sess": 1999999999},
                }
            )
            synced = None
            for _ in range(4):
                msg = ws_ext.receive_json()
                if msg.get("type") == "http_request":
                    ws_ext.send_json(
                        {
                            "type": "http_response",
                            "req_id": msg["req_id"],
                            "status": 200,
                            "headers": {"content-type": "application/json"},
                            "body_b64": base64.b64encode(
                                b'{"ok":true,"info":{"running":true,"chromium_available":true}}'
                            ).decode(),
                        }
                    )
                elif msg.get("type") == "browser_account_synced":
                    synced = msg
                    break
            assert synced is not None and synced["ok"] is True

        # Connected extension rejects unbundled SHA updates with EXTENSION_UPDATE_REQUIRES_REBUILD.
        monkeypatch.setattr(muse2api_manager, "_verify_commit_on_upstream", lambda sha: sha)
        up_bad = client.post(
            "/api/studio/modules/muse2api/update",
            json={"target_sha": "f" * 40},
        )
        assert up_bad.status_code == 400
        assert up_bad.json()["code"] == "EXTENSION_UPDATE_REQUIRES_REBUILD"

    accounts_after = client.get("/api/studio/modules/muse2api/status").json()["accounts"]
    assert len(accounts_after) == 1
    assert accounts_after[0]["label"] == "Chrome Extension"
    assert accounts_after[0]["is_active"] is True

    # 6. purge_local_browser_artifacts deletes Chromium profile + cloned sources while keeping update_available clean.
    muse2api_manager._save_state_updates(
        {
            "installed_commit": "0" * 40,
            "installed_version": "0.5.0",
            "latest_commit": muse2api_manager.DEFAULT_PINNED_COMMIT,
            "update_available": True,
        }
    )
    prof = muse2api_manager._browser_profile_dir(create=True)
    (prof / "lockfile").write_text("x", encoding="utf-8")
    cur_src = muse2api_manager._current_dir()
    (cur_src / "src" / "muse2api").mkdir(parents=True, exist_ok=True)
    purged = muse2api_manager.purge_local_browser_artifacts()
    assert purged["removed_profile"] is True
    assert purged["removed_source"] is True
    assert not prof.exists()
    assert not cur_src.exists()
    assert muse2api_manager._accounts_file().is_file()
    assert muse2api_manager.get_module_status()["update_available"] is False

    # 7. Extension mode /update accepts pinned commit cleanly even while offline.
    up_ok = client.post(
        "/api/studio/modules/muse2api/update",
        json={"target_sha": muse2api_manager.DEFAULT_PINNED_COMMIT},
    )
    assert up_ok.status_code == 200
    assert up_ok.json()["update_available"] is False


def test_feature_unavailable_timeout_cancel_and_extension_end_frame(
    module_env: tuple[TestClient, Path], monkeypatch: pytest.MonkeyPatch
):
    from studio.backend.modules import muse2api_tunnel

    client, tmp_path = module_env
    cur = muse2api_manager._current_dir()
    (cur / "src" / "muse2api").mkdir(parents=True, exist_ok=True)
    (cur / "src" / "muse2api" / "app.py").write_text("", encoding="utf-8")

    client.post(
        "/api/studio/modules/muse2api/accounts",
        json={"label": "Free Test", "cookies": {"hatch_sess": "sa", "hatch_native_auth_device": "da"}},
    )
    monkeypatch.setattr(muse2api_manager, "ensure_running_for_request", lambda: muse2api_manager._load_state())

    long_refusal = (
        "There isn't a final video file to attach - I checked the project folder, "
        "and it only has the reference image and notes. The generation was blocked "
        "because video generation isn't available for your account."
    )

    class _RefusalClient:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        def __enter__(self) -> _RefusalClient:
            return self

        def __exit__(self, *args: Any) -> None:
            pass

        def post(self, url: str, **kwargs: Any):
            if url.endswith("/v1/videos"):
                return httpx.Response(200, json={"id": "vid_refuse", "status": "queued"})
            return httpx.Response(200, json={"cancelled": True})

        def get(self, url: str, **kwargs: Any):
            if url.endswith("/v1/videos/vid_refuse"):
                return httpx.Response(
                    200,
                    json={
                        "id": "vid_refuse",
                        "status": "failed",
                        "error": {"code": "upstream_error", "message": long_refusal},
                    },
                )
            return httpx.Response(404)

    monkeypatch.setattr(muse2api_manager.httpx, "Client", _RefusalClient)
    with pytest.raises(StudioHttpError) as exc_refusal:
        muse2api_manager.generate_video(
            prompt="Spray moss",
            aspect="9:16",
            duration_sec=8,
            start_image=None,
            dest_path=tmp_path / "refused.mp4",
            cancel_event=threading.Event(),
        )
    assert exc_refusal.value.status_code == 403
    assert exc_refusal.value.code == "MUSE2API_FEATURE_UNAVAILABLE"
    assert "video generation isn't available for your account" in exc_refusal.value.message

    # Timeout polling must cancel the worker task before raising 504 GENERATOR_TIMEOUT.
    posted_paths: list[dict[str, Any]] = []
    clock = [100.0]

    class _TimeoutClient:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        def __enter__(self) -> _TimeoutClient:
            return self

        def __exit__(self, *args: Any) -> None:
            pass

        def post(self, url: str, **kwargs: Any):
            posted_paths.append({"url": url, "json": kwargs.get("json")})
            if url.endswith("/v1/videos"):
                return httpx.Response(200, json={"id": "vid_timeout", "status": "queued"})
            return httpx.Response(200, json={"cancelled": True})

        def get(self, url: str, **kwargs: Any):
            if url.endswith("/v1/videos/vid_timeout"):
                return httpx.Response(200, json={"id": "vid_timeout", "status": "running"})
            return httpx.Response(404)

    monkeypatch.setattr(muse2api_manager.httpx, "Client", _TimeoutClient)
    monkeypatch.setattr(muse2api_manager.time, "monotonic", lambda: clock[0])
    monkeypatch.setattr(muse2api_manager.time, "sleep", lambda _s: clock.__setitem__(0, clock[0] + 1000.0))

    with pytest.raises(StudioHttpError) as exc_to:
        muse2api_manager.generate_video(
            prompt="Timeout test",
            aspect="9:16",
            duration_sec=8,
            start_image=None,
            dest_path=tmp_path / "timeout.mp4",
            cancel_event=threading.Event(),
        )
    assert exc_to.value.status_code == 504
    assert exc_to.value.code == "GENERATOR_TIMEOUT"
    assert any(p["url"].endswith("/admin/tasks/vid_timeout/cancel") for p in posted_paths)

    # Connected 1.0.1-ext worker forwards both start_image + end_image and @Image1/@Image2 prompt.
    start_png = tmp_path / "k0.png"
    end_png = tmp_path / "k1.png"
    start_png.write_bytes(_png_bytes((20, 40, 20)))
    end_png.write_bytes(_png_bytes((220, 210, 190)))
    fake_mp4 = b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 64
    ext_posts: list[dict[str, Any]] = []

    muse2api_manager._save_state_updates({"execution_target": "worker", "installed_version": "1.0.1-ext"})

    def _mock_request_over_tunnel(
        method: str,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
        json_body: Any = None,
        timeout: float = 30.0,
    ) -> httpx.Response:
        if method == "POST" and path == "/__worker__/sync":
            return httpx.Response(
                200,
                json={"ok": True, "info": {"installed_version": "1.0.1-ext", "running": True, "chromium_available": True}},
            )
        ext_posts.append({"url": path, "json": json_body})
        if method == "POST" and path == "/v1/videos":
            return httpx.Response(200, json={"id": "vid_ext2", "status": "queued"})
        if method == "GET" and path == "/v1/videos/vid_ext2":
            return httpx.Response(
                200,
                json={
                    "id": "vid_ext2",
                    "status": "succeeded",
                    "result": {"url": "http://127.0.0.1:23264/v1/media/vid_1122334455667788.mp4"},
                },
            )
        if method == "GET" and path == "/v1/media/vid_1122334455667788.mp4":
            return httpx.Response(200, content=fake_mp4)
        return httpx.Response(404)

    monkeypatch.setattr(muse2api_tunnel.hub, "request_over_tunnel", _mock_request_over_tunnel)
    monkeypatch.setattr(
        muse2api_tunnel.hub,
        "get_tunnel_snapshot",
        lambda: {
            "connected": True,
            "session_id": "s_ext",
            "worker_id": "ext_1",
            "hostname": "Chrome/Edge Extension",
            "remote_info": {"installed_version": "1.0.1-ext", "running": True, "chromium_available": True},
        },
    )

    out_vid = tmp_path / "ext_end.mp4"
    flow_generator._run_muse2api_video(
        tl=None,
        prompt="Spray moss left to right cleanly",
        duration_sec=8,
        aspect="9:16",
        start_image=start_png,
        end_image=end_png,
        dest_path=out_vid,
        cancel_event=threading.Event(),
    )
    assert out_vid.read_bytes() == fake_mp4
    vid_req = next(p["json"] for p in ext_posts if p["url"].endswith("/v1/videos"))
    assert str(vid_req.get("image") or "").startswith("data:image/png;base64,")
    assert str(vid_req.get("end_image") or "").startswith("data:image/png;base64,")
    assert "@Image1" in vid_req["prompt"] and "@Image2" in vid_req["prompt"]

    # Oversized PNG (> 220 KB) compacts cleanly to JPEG while small RGBA PNG keeps PNG.
    noisy_png = tmp_path / "noisy_large.png"
    noisy_img = Image.frombytes("RGB", (800, 1400), os.urandom(800 * 1400 * 3))
    noisy_img.save(noisy_png, format="PNG")
    raw_large_size = noisy_png.stat().st_size
    assert raw_large_size > 220_000
    compact_url = muse2api_manager._file_to_rgb_data_url(noisy_png)
    assert compact_url.startswith("data:image/jpeg;base64,")
    compact_bytes = base64.b64decode(compact_url.split(",", 1)[1])
    assert len(compact_bytes) < raw_large_size

    # _submit_and_poll_task recovers across 2 transient poll errors and maps submit timeout to 504.
    muse2api_manager._save_state_updates({"execution_target": "local"})
    poll_calls = [0]

    class _FlakyPollClient:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        def __enter__(self) -> _FlakyPollClient:
            return self

        def __exit__(self, *args: Any) -> None:
            pass

        def post(self, url: str, **kwargs: Any):
            return httpx.Response(200, json={"id": "vid_flaky", "status": "queued"})

        def get(self, url: str, **kwargs: Any):
            poll_calls[0] += 1
            if poll_calls[0] <= 2:
                raise httpx.ConnectError("transient tunnel drop")
            return httpx.Response(
                200,
                json={"id": "vid_flaky", "status": "succeeded", "result": {"url": "http://127.0.0.1:23264/v1/media/vid_flaky.mp4"}},
            )

    monkeypatch.setattr(muse2api_manager.httpx, "Client", _FlakyPollClient)
    monkeypatch.setattr(muse2api_manager.time, "sleep", lambda _s: None)
    res_flaky = muse2api_manager._submit_and_poll_task(
        submit_path="/v1/videos",
        poll_prefix="/v1/videos",
        payload={"model": "muse-video", "prompt": "Test"},
        api_key="k",
        admin_key="a",
        cancel_event=threading.Event(),
        timeout_sec=30.0,
        kind_label="video",
    )
    assert poll_calls[0] == 3
    assert res_flaky["url"].endswith("vid_flaky.mp4")

    class _SubmitTimeoutClient:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        def __enter__(self) -> _SubmitTimeoutClient:
            return self

        def __exit__(self, *args: Any) -> None:
            pass

        def post(self, url: str, **kwargs: Any):
            raise httpx.ReadTimeout("Worker tunnel timed out on POST /v1/videos")

    monkeypatch.setattr(muse2api_manager.httpx, "Client", _SubmitTimeoutClient)
    with pytest.raises(StudioHttpError) as exc_submit_to:
        muse2api_manager._submit_and_poll_task(
            submit_path="/v1/videos",
            poll_prefix="/v1/videos",
            payload={"model": "muse-video", "prompt": "Timeout"},
            api_key="k",
            admin_key="a",
            cancel_event=threading.Event(),
            timeout_sec=30.0,
            kind_label="video",
        )
    assert exc_submit_to.value.status_code == 504
    assert exc_submit_to.value.code == "GENERATOR_TIMEOUT"


def test_tauri_desktop_session_token_companion_profile_pool_and_external_api(
    module_env: tuple[TestClient, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    from starlette.websockets import WebSocketDisconnect

    client, _ = module_env
    pair_res = client.post("/api/studio/modules/muse2api/bridge-pairing")
    assert pair_res.status_code == 200
    wrk_tok = pair_res.json()["worker_token"]
    mcp_tok = client.post("/api/studio/auth/tokens", json={"name": "Agent", "kind": "mcp"}).json()["raw_token"]

    # 1. Tauri desktop session token is returned only when X-Tauri-Desktop: 1 + allowed Tauri origin.
    client.cookies.clear()
    web_login = client.post(
        "/api/studio/auth/login",
        headers={"Origin": "http://tauri.localhost"},
        json={"username": _ADMIN_USER, "password": _ADMIN_PASS},
    )
    assert web_login.status_code == 200
    assert "session_token" not in web_login.json()

    client.cookies.clear()
    tauri_login = client.post(
        "/api/studio/auth/login",
        headers={"Origin": "http://tauri.localhost", "X-Tauri-Desktop": "1"},
        json={"username": _ADMIN_USER, "password": _ADMIN_PASS},
    )
    assert tauri_login.status_code == 200
    sess_tok = str(tauri_login.json().get("session_token") or "")
    assert sess_tok.startswith("mppm_sess_")

    # Fresh header-only Tauri auth (no cookie jar).
    client.cookies.clear()
    tauri_headers = {"X-Studio-Token": sess_tok, "Origin": "http://tauri.localhost"}
    status_res = client.get("/api/studio/auth/status", headers=tauri_headers)
    assert status_res.status_code == 200
    assert status_res.json()["authenticated"] is True

    # 2. Batch profile import with SSRF guard & encrypted otp_url_enc on disk.
    ssrf_batch = client.post(
        "/api/studio/modules/muse2api/accounts/batch",
        headers=tauri_headers,
        json={"accounts_text": "bad@tuan89.site | http://127.0.0.1:8080/otp"},
    )
    assert ssrf_batch.status_code == 400

    batch_res = client.post(
        "/api/studio/modules/muse2api/accounts/batch",
        headers=tauri_headers,
        json={
            "accounts_text": (
                "user1@tuan89.site | https://tuan89.site/?email=user1%40tuan89.site\n"
                "Custom Acc | user2@tuan89.site | https://tuan89.site/?email=user2%40tuan89.site"
            ),
            "label_prefix": "",
            "activate": True,
        },
    )
    assert batch_res.status_code == 200
    created = batch_res.json()["accounts"]
    assert len(created) == 2
    acc1 = next(a for a in created if a["email"] == "user1@tuan89.site")
    acc2 = next(a for a in created if a["email"] == "user2@tuan89.site")
    assert acc1["auth_mode"] == "companion_profile"
    assert acc1["otp_host"] == "tuan89.site"
    assert acc2["label"] == "Custom Acc"

    disk_raw = muse2api_manager._accounts_file().read_text(encoding="utf-8")
    assert "otp_url_enc" in disk_raw
    assert "user1%40tuan89.site" not in disk_raw
    public_status = client.get("/api/studio/modules/muse2api/status", headers=tauri_headers).json()
    assert "tuan89.site/?" not in json.dumps(public_status)

    # 3. Encrypted 3rd-party Muse API (external_api) config, SSRF rejection, probe, and media/chat execution.
    ssrf_meta = client.patch(
        "/api/studio/modules/muse2api/config",
        headers=tauri_headers,
        json={"external_api": {"base_url": "http://169.254.169.254/muse"}},
    )
    assert ssrf_meta.status_code == 400
    with monkeypatch.context() as mp_prod:
        mp_prod.setenv("STUDIO_ENV", "production")
        ssrf_cfg = client.patch(
            "/api/studio/modules/muse2api/config",
            headers=tauri_headers,
            json={"external_api": {"base_url": "http://127.0.0.1:8080/muse"}},
        )
        assert ssrf_cfg.status_code == 400

    cfg_res = client.patch(
        "/api/studio/modules/muse2api/config",
        headers=tauri_headers,
        json={
            "execution_target": "external_api",
            "external_api": {
                "base_url": "https://muse-proxy.example.com",
                "api_key": "secret_muse_key",
                "video_model": "muse-pro-v2",
                "image_model": "muse-img-v2",
                "chat_model": "muse-chat-v2",
                "max_concurrency": 3,
                "supports_end_frame": False,
            },
        },
    )
    assert cfg_res.status_code == 200
    cfg_json = cfg_res.json()
    assert cfg_json["execution_target"] == "external_api"
    assert cfg_json["ready"] is True
    assert cfg_json["external_api"]["has_api_key"] is True
    assert cfg_json["external_api"]["max_concurrency"] == 3
    assert "secret_muse_key" not in json.dumps(cfg_json)
    assert muse2api_manager.get_pool_concurrency() == 3
    assert muse2api_manager.supports_video_end_frame() is False

    fake_ext_png = _png_bytes((20, 200, 90))
    fake_ext_mp4 = b"\x00\x00\x00\x18ftypmp42external"
    ext_calls: list[tuple[str, str, Any]] = []

    class _FakeExtHttpxClient:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        def __enter__(self) -> _FakeExtHttpxClient:
            return self

        def __exit__(self, *args: Any) -> None:
            pass

        def get(self, url: str, headers: Any = None, timeout: Any = None):
            ext_calls.append(("GET", url, None))
            if url.endswith("/v1/models"):
                return httpx.Response(200, json={"data": [{"id": "muse-pro-v2"}]})
            if url.endswith("/v1/videos/ext_vid_1"):
                return httpx.Response(
                    200,
                    json={"id": "ext_vid_1", "status": "succeeded", "result": {"url": "https://cdn.example.com/v1.mp4"}},
                )
            return httpx.Response(404, json={"error": {"message": "not found"}})

        def post(self, url: str, headers: Any = None, json: Any = None):
            ext_calls.append(("POST", url, json))
            if url.endswith("/v1/chat/completions"):
                return httpx.Response(200, json={"choices": [{"message": {"content": "EXT_CHAT_OK"}}]})
            if url.endswith("/v1/images/generations"):
                return httpx.Response(200, json={"data": [{"b64_json": base64.b64encode(fake_ext_png).decode()}]})
            if url.endswith("/v1/videos"):
                return httpx.Response(200, json={"id": "ext_vid_1", "status": "queued"})
            return httpx.Response(404, json={"error": {"message": "unknown"}})

    class _FakeDownloadResp:
        status_code = 200

        def iter_content(self, chunk_size: int = 131_072):
            yield fake_ext_mp4

    dl_calls: list[tuple[str, Any, bool]] = []

    def _fake_dl(url: str, *args: Any, **kwargs: Any) -> _FakeDownloadResp:
        dl_calls.append((url, kwargs.get("headers"), bool(kwargs.get("untrusted_hop"))))
        return _FakeDownloadResp()

    with monkeypatch.context() as mp_ext:
        mp_ext.setattr(muse2api_manager.httpx, "Client", _FakeExtHttpxClient)
        mp_ext.setattr(muse2api_manager.time, "sleep", lambda _s: None)
        mp_ext.setattr(muse2api_manager.provider_registry, "_safe_get_response", _fake_dl)
        mp_ext.setattr(muse2api_manager.provider_registry, "_validate_outbound_url", lambda u, **kw: u)

        probe_res = client.post("/api/studio/modules/muse2api/external-api/test", headers=tauri_headers)
        assert probe_res.status_code == 200
        assert probe_res.json()["ok"] is True

        assert muse2api_manager.chat_completion("ping") == "EXT_CHAT_OK"
        img_out = muse2api_manager._data_dir() / "ext_out.png"
        vid_out = muse2api_manager._data_dir() / "ext_out.mp4"
        start_img = muse2api_manager._data_dir() / "ext_start.png"
        start_img.write_bytes(_png_bytes())
        muse2api_manager.generate_image(
            prompt="ext img",
            aspect="9:16",
            reference_paths=[],
            dest_path=img_out,
            cancel_event=threading.Event(),
        )
        assert img_out.is_file()
        muse2api_manager.generate_video(
            prompt="ext vid",
            aspect="9:16",
            duration_sec=5,
            start_image=start_img,
            end_image=start_img,
            dest_path=vid_out,
            cancel_event=threading.Event(),
        )
        assert vid_out.read_bytes() == fake_ext_mp4
        assert dl_calls == [("https://cdn.example.com/v1.mp4", None, True)]
        vid_post_body = next(b for m, u, b in ext_calls if m == "POST" and u.endswith("/v1/videos"))
        assert vid_post_body["model"] == "muse-pro-v2"
        assert "end_image" not in vid_post_body

    # Switch back to worker mode before verifying companion WS tunnel.
    assert (
        client.patch(
            "/api/studio/modules/muse2api/config",
            headers=tauri_headers,
            json={"execution_target": "worker"},
        ).status_code
        == 200
    )

    # 4. MCP bridge-pairing remains forbidden (403), while MCP CAN batch-import 4-column cookie+OTP profiles & manage external_api.
    mcp_headers = {"Authorization": f"Bearer {mcp_tok}"}
    assert (
        client.post(
            "/api/studio/modules/muse2api/bridge-pairing",
            headers=mcp_headers,
        ).status_code
        == 403
    )

    mcp_init = client.post(
        "/mcp",
        headers=mcp_headers,
        json={
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "test"}},
        },
    )
    assert mcp_init.status_code == 200
    mcp_rpc_h = {**mcp_headers, "Mcp-Session-Id": mcp_init.headers["Mcp-Session-Id"]}

    mcp_batch = client.post(
        "/mcp",
        headers=mcp_rpc_h,
        json={
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "studio_manage_module",
                "arguments": {
                    "action": "add_accounts_batch",
                    "accounts_text": (
                        "toan1@toan59.site|https://toan59.site/inbox?email=toan1%40toan59.site|38TFMW|hatch_sess=s_t1; __Host-hatch_one_tap=tap_1\n"
                        "toan2@toan59.site|https://toan59.site/inbox?email=toan2%40toan59.site|JV32G5|hatch_sess=s_t2; __Host-hatch_one_tap=tap_2"
                    ),
                    "activate": True,
                },
            },
        },
    )
    assert mcp_batch.status_code == 200
    batch_payload = json.loads(mcp_batch.json()["result"]["content"][0]["text"])
    imported = batch_payload["accounts"]
    assert len(imported) == 2
    assert all(a["profile_state"] == "active" and a["cookie_count"] == 2 and a["otp_host"] == "toan59.site" for a in imported)
    assert "38TFMW" not in json.dumps(batch_payload)
    assert "s_t1" not in json.dumps(batch_payload)
    assert sum(1 for a in batch_payload["status"]["accounts"] if a.get("profile_state") == "active") >= 2
    disk_after_batch = muse2api_manager._accounts_file().read_text(encoding="utf-8")
    assert "otp_pin_enc" in disk_after_batch
    assert "38TFMW" not in disk_after_batch

    with monkeypatch.context() as mp_ext2:
        mp_ext2.setattr(muse2api_manager.httpx, "Client", _FakeExtHttpxClient)
        mcp_cfg = client.post(
            "/mcp",
            headers=mcp_rpc_h,
            json={
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {
                    "name": "studio_manage_module",
                    "arguments": {
                        "action": "configure",
                        "execution_target": "external_api",
                        "external_api": {"base_url": "https://muse-proxy.example.com", "api_key": "k2"},
                    },
                },
            },
        )
        assert mcp_cfg.status_code == 200
        assert json.loads(mcp_cfg.json()["result"]["content"][0]["text"])["execution_target"] == "external_api"
        mcp_probe = client.post(
            "/mcp",
            headers=mcp_rpc_h,
            json={
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {"name": "studio_manage_module", "arguments": {"action": "test_external_api"}},
            },
        )
        assert mcp_probe.status_code == 200
        assert json.loads(mcp_probe.json()["result"]["content"][0]["text"])["ok"] is True

    # Cleanup temporary MCP accounts & restore worker mode before WS companion assertions.
    for imp in imported:
        assert (
            client.post(
                "/mcp",
                headers=mcp_rpc_h,
                json={
                    "jsonrpc": "2.0",
                    "id": 5,
                    "method": "tools/call",
                    "params": {"name": "studio_manage_module", "arguments": {"action": "delete_account", "account_id": imp["id"]}},
                },
            ).status_code
            == 200
        )
    assert (
        client.patch(
            "/api/studio/modules/muse2api/config",
            headers=tauri_headers,
            json={"execution_target": "worker"},
        ).status_code
        == 200
    )

    # 5. Companion WS tunnel sync, 4403 extension guard, auto-label, concurrency, partial quota, rename & purge.
    with client.websocket_connect(
        "/api/studio/worker/muse2api-tunnel",
        headers={"Authorization": f"Bearer {wrk_tok}"},
    ) as ws_cmp:
        ws_cmp.send_json(
            {
                "type": "hello",
                "token": wrk_tok,
                "worker_id": "cmp_tauri1",
                "hostname": "Tauri-PC",
                "info": {
                    "source_installed": True,
                    "installed_version": "1.0.0-tauri",
                    "chromium_available": True,
                    "running": True,
                },
            }
        )
        assert ws_cmp.receive_json()["type"] == "hello_ack"

        sync_frame = ws_cmp.receive_json()
        assert sync_frame["type"] == "http_request"
        assert sync_frame["path"] == "/__worker__/sync"
        sync_payload = sync_frame["json"]
        assert "otp_config" not in sync_payload
        synced_acc1 = next(a for a in sync_payload["accounts"] if a["id"] == acc1["id"])
        assert synced_acc1["otp_url"] == "https://tuan89.site/?email=user1%40tuan89.site"
        ws_cmp.send_json(
            {
                "type": "http_response",
                "req_id": sync_frame["req_id"],
                "status": 200,
                "headers": {"content-type": "application/json"},
                "body_b64": base64.b64encode(b'{"ok":true,"info":{"running":true}}').decode(),
            }
        )

        sync_acks: dict[str, dict[str, Any]] = {}
        sync_ack_ev = threading.Event()
        ws_send_lock = threading.Lock()
        tunnel_calls: list[str] = []
        stop_pump = threading.Event()

        def _send_ws(payload_obj: dict[str, Any]) -> None:
            with ws_send_lock:
                ws_cmp.send_json(payload_obj)

        def _cmp_pump() -> None:
            while not stop_pump.is_set():
                try:
                    frame = ws_cmp.receive_json()
                except Exception:
                    break
                if not isinstance(frame, dict):
                    continue
                ftype = frame.get("type")
                if ftype == "http_request":
                    path = frame["path"]
                    tunnel_calls.append(path)
                    if path == "/admin/accounts":
                        status_code, body_bytes = 503, b"{}"
                    elif path == "/__worker__/sync":
                        status_code = 200
                        body_bytes = b'{"ok":true,"info":{"running":true}}'
                    elif path.endswith("/purge"):
                        status_code, body_bytes = 200, b'{"purged":true}'
                    else:
                        status_code, body_bytes = 200, b"{}"
                    _send_ws(
                        {
                            "type": "http_response",
                            "req_id": frame["req_id"],
                            "status": status_code,
                            "headers": {"content-type": "application/json"},
                            "body_b64": base64.b64encode(body_bytes).decode(),
                        }
                    )
                elif ftype == "companion_profiles_synced":
                    sync_acks[str(frame.get("req_id") or "")] = frame
                    sync_ack_ev.set()

        t_pump = threading.Thread(target=_cmp_pump, daemon=True)
        t_pump.start()
        try:
            def _push_profiles(req_id: str, profiles: list[dict[str, Any]], info: dict[str, Any] | None = None) -> None:
                sync_ack_ev.clear()
                msg: dict[str, Any] = {
                    "type": "sync_companion_profiles",
                    "req_id": req_id,
                    "profiles": profiles,
                }
                if info is not None:
                    msg["info"] = info
                _send_ws(msg)
                assert sync_ack_ev.wait(timeout=5.0)
                assert sync_acks[req_id].get("ok") is True

            # Legacy extension connection must be rejected with close code 4403 while cmp_ worker is active.
            with pytest.raises(WebSocketDisconnect) as exc_ws:
                with client.websocket_connect(
                    "/api/studio/worker/muse2api-tunnel",
                    headers={"Origin": "chrome-extension://abcdefghijklmnop"},
                ) as ws_ext:
                    ws_ext.send_json({"type": "hello", "token": wrk_tok, "worker_id": "ext_legacy1"})
                    ws_ext.receive_json()
            assert exc_ws.value.code == 4403

            # Worker reports active profile states + display names via sync_companion_profiles.
            _push_profiles(
                "prof-sync-1",
                [
                    {
                        "id": acc1["id"],
                        "profile_state": "active",
                        "display_name": "Isabella",
                        "cookies": {"hatch_sess": "s1", "hatch_native_auth_device": "d1"},
                        "quota_exhausted": False,
                    },
                    {
                        "id": acc2["id"],
                        "profile_state": "active",
                        "display_name": "Liam",
                        "cookies": {"hatch_sess": "s2", "hatch_native_auth_device": "d2"},
                        "quota_exhausted": False,
                    },
                ],
                {"pool_ready_count": 2, "running": True},
            )

            st_synced = client.get("/api/studio/modules/muse2api/status", headers=tauri_headers).json()
            acc1_after = next(a for a in st_synced["accounts"] if a["id"] == acc1["id"])
            acc2_after = next(a for a in st_synced["accounts"] if a["id"] == acc2["id"])
            assert acc1_after["label"] == "Isabella"
            assert acc2_after["label"] == "Custom Acc"
            assert muse2api_manager.get_pool_concurrency() == 2

            # Marking only acc1 quota_exhausted keeps module-level quota_exhausted=False while acc2 is active.
            _push_profiles(
                "prof-sync-2",
                [{"id": acc1["id"], "profile_state": "quota_exhausted", "quota_exhausted": True}],
                {"pool_ready_count": 1},
            )
            st_partial = client.get("/api/studio/modules/muse2api/status", headers=tauri_headers).json()
            assert st_partial["quota_exhausted"] is False

            # Custom PATCH label persists across subsequent sync_companion_profiles.
            ren_res = client.patch(
                f"/api/studio/modules/muse2api/accounts/{acc1['id']}",
                headers=tauri_headers,
                json={"label": "My VIP Acc"},
            )
            assert ren_res.status_code == 200
            assert ren_res.json()["account"]["label"] == "My VIP Acc"
            _push_profiles(
                "prof-sync-3",
                [{"id": acc1["id"], "profile_state": "active", "display_name": "OtherName"}],
            )
            st_kept = client.get("/api/studio/modules/muse2api/status", headers=tauri_headers).json()
            assert next(a for a in st_kept["accounts"] if a["id"] == acc1["id"])["label"] == "My VIP Acc"

            # Deleting acc1 dispatches POST /__worker__/profiles/{id}/purge over the tunnel.
            del_res = client.delete(
                f"/api/studio/modules/muse2api/accounts/{acc1['id']}",
                headers=tauri_headers,
            )
            assert del_res.status_code == 200
            assert f"/__worker__/profiles/{acc1['id']}/purge" in tunnel_calls
        finally:
            stop_pump.set()
            try:
                ws_cmp.close()
            except Exception:
                pass
            t_pump.join(timeout=3.0)

    # 6. Logout revokes Tauri mppm_sess_ token immediately.
    assert client.post("/api/studio/auth/logout", headers=tauri_headers).status_code == 200
    assert client.get("/api/studio/bootstrap", headers=tauri_headers).status_code == 401


def test_worker_standby_cookie_auto_failover_and_profile_promotion(
    module_env: tuple[TestClient, Path],
):
    client, _tmp_path = module_env
    cur = muse2api_manager._current_dir()
    (cur / "src" / "muse2api").mkdir(parents=True, exist_ok=True)
    (cur / "src" / "muse2api" / "app.py").write_text("", encoding="utf-8")

    client.patch("/api/studio/modules/muse2api/config", json={"execution_target": "worker"})
    acc1 = client.post(
        "/api/studio/modules/muse2api/accounts",
        json={"label": "cookie-1", "cookies": {"hatch_sess": "s1", "hatch_native_auth_device": "d1"}},
    ).json()["account"]
    acc2 = client.post(
        "/api/studio/modules/muse2api/accounts",
        json={"label": "cookie-2", "cookies": {"hatch_sess": "s2", "hatch_native_auth_device": "d2"}},
    ).json()["account"]
    acc3 = client.post(
        "/api/studio/modules/muse2api/accounts",
        json={"label": "cookie-3", "cookies": {"hatch_sess": "s3", "hatch_native_auth_device": "d3"}},
    ).json()["account"]

    # Ensure acc1 is active and acc2/acc3 are standby.
    assert acc1["is_active"] is True
    assert acc2["is_active"] is False
    assert acc3["is_active"] is False

    wrk_tok = client.post("/api/studio/auth/tokens", json={"name": "CMP", "kind": "worker"}).json()["raw_token"]
    fake_mp4 = b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 64
    sync_payloads: list[dict[str, Any]] = []
    video_attempts = 0
    stop_pump = threading.Event()

    with client.websocket_connect(
        "/api/studio/worker/muse2api-tunnel",
        headers={"Authorization": f"Bearer {wrk_tok}"},
    ) as ws:
        ws.send_json(
            {
                "type": "hello",
                "worker_id": "cmp_failover01",
                "hostname": "WIN11-TEST",
                "info": {
                    "source_installed": True,
                    "has_previous_version": False,
                    "installed_commit": muse2api_manager.DEFAULT_PINNED_COMMIT,
                    "installed_version": "1.1.3-tauri-ext",
                    "chromium_available": True,
                    "running": True,
                    "runtime_error": "",
                    "logs": [],
                },
            }
        )

        def _pump() -> None:
            nonlocal video_attempts
            while not stop_pump.is_set():
                try:
                    req = ws.receive_json()
                except Exception:
                    break
                if not isinstance(req, dict) or req.get("type") != "http_request":
                    continue
                path = req["path"]
                status_code = 200
                body_bytes = b"{}"
                headers_out = {"content-type": "application/json"}
                if path == "/__worker__/sync":
                    sync_payloads.append(req.get("json") or {})
                    body_bytes = b'{"ok":true,"info":{"running":true}}'
                elif path == "/admin/accounts":
                    status_code = 503
                elif path == "/v1/videos":
                    video_attempts += 1
                    if video_attempts == 1:
                        status_code = 429
                        body_bytes = json.dumps(
                            {
                                "error": {
                                    "code": "upstream_quota_exhausted",
                                    "message": "Phiên VM muse.ai hết hạn mức tải video",
                                }
                            }
                        ).encode("utf-8")
                    else:
                        body_bytes = json.dumps({"id": "vid_ok_2"}).encode("utf-8")
                elif path == "/v1/videos/vid_ok_2":
                    body_bytes = json.dumps(
                        {
                            "id": "vid_ok_2",
                            "status": "succeeded",
                            "result": {"url": "http://127.0.0.1:23264/v1/media/vid_0123456789abcdef.mp4"},
                        }
                    ).encode("utf-8")
                elif path == "/v1/media/vid_0123456789abcdef.mp4":
                    headers_out = {"content-type": "video/mp4"}
                    body_bytes = fake_mp4
                ws.send_json(
                    {
                        "type": "http_response",
                        "req_id": req["req_id"],
                        "status": status_code,
                        "headers": headers_out,
                        "body_b64": base64.b64encode(body_bytes).decode(),
                    }
                )

        t_pump = threading.Thread(target=_pump, daemon=True)
        t_pump.start()
        try:
            # Wait briefly for initial hello sync frame to complete.
            deadline = time.monotonic() + 3.0
            while not sync_payloads and time.monotonic() < deadline:
                time.sleep(0.05)

            dest = cur / "auto_failover.mp4"
            cost = muse2api_manager.generate_video(
                prompt="Test failover prompt",
                aspect="9:16",
                duration_sec=8,
                start_image=None,
                end_image=None,
                dest_path=dest,
                cancel_event=threading.Event(),
            )
            assert cost["pricing_source"] == "module_quota"
            assert cost["model_id"] == "muse-video"
            assert dest.is_file() and dest.read_bytes() == fake_mp4
            assert video_attempts == 2
            assert any(p.get("force_switch") for p in sync_payloads)

            st_after = client.get("/api/studio/modules/muse2api/status").json()
            assert st_after["active_account_id"] == acc2["id"]
            acc1_view = next(a for a in st_after["accounts"] if a["id"] == acc1["id"])
            acc2_view = next(a for a in st_after["accounts"] if a["id"] == acc2["id"])
            assert acc1_view["quota_exhausted"] is True
            assert acc1_view["is_active"] is False
            assert acc2_view["is_active"] is True
            assert st_after["quota_exhausted"] is False

            # Worker-side in-process cookie promotion updates Gateway active account via _merge_companion_profiles.
            muse2api_manager._merge_companion_profiles(
                [
                    {
                        "id": acc2["id"],
                        "enabled": False,
                        "profile_state": "quota_exhausted",
                        "quota_exhausted": True,
                    },
                    {
                        "id": acc3["id"],
                        "enabled": True,
                        "profile_state": "busy",
                        "quota_exhausted": False,
                    },
                ]
            )
            st_merged = client.get("/api/studio/modules/muse2api/status").json()
            assert st_merged["active_account_id"] == acc3["id"]
            acc2_m = next(a for a in st_merged["accounts"] if a["id"] == acc2["id"])
            assert acc2_m["quota_exhausted"] is True
            assert acc2_m["is_active"] is False
        finally:
            stop_pump.set()
            try:
                ws.close()
            except Exception:
                pass
            t_pump.join(timeout=3.0)


def test_muse_oneshot_in_conversation_review_quota_context_migration_and_auto_export(
    module_env: tuple[TestClient, Path], monkeypatch: pytest.MonkeyPatch
):
    client, _tmp_path = module_env
    cur = muse2api_manager._current_dir()
    (cur / "src" / "muse2api").mkdir(parents=True, exist_ok=True)
    (cur / "src" / "muse2api" / "app.py").write_text("", encoding="utf-8")
    client.patch("/api/studio/modules/muse2api/config", json={"execution_target": "local"})

    acc1 = client.post(
        "/api/studio/modules/muse2api/accounts",
        json={"label": "acc-1", "cookies": {"hatch_sess": "s1", "hatch_native_auth_device": "d1"}},
    ).json()["account"]
    acc2 = client.post(
        "/api/studio/modules/muse2api/accounts",
        json={"label": "acc-2", "cookies": {"hatch_sess": "s2", "hatch_native_auth_device": "d2"}},
    ).json()["account"]
    client.post(f"/api/studio/modules/muse2api/accounts/{acc1['id']}/select")

    tl = client.post(
        "/api/studio/timelines",
        json={"name": "Video 1", "flow_generator": "muse2api_video", "aspect": "9:16"},
    ).json()["timeline"]
    tid = tl["id"]

    monkeypatch.setattr(muse2api_manager, "ensure_running_for_request", lambda: muse2api_manager._load_state())
    monkeypatch.setattr(muse2api_manager, "is_ready", lambda: True)
    from studio.backend import flow_bridge, timeline_renderer, timeline_store

    monkeypatch.setattr(
        timeline_store,
        "_synth_one_tts_clip",
        lambda *_a, **_kw: ("dummy.mp3", 3.5),
    )

    chat_requests: list[dict[str, Any]] = []
    quota_failed_once = {"hit": False}

    class _MockChatClient:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        def __enter__(self) -> _MockChatClient:
            return self

        def __exit__(self, *args: Any) -> None:
            pass

        def post(self, url: str, **kwargs: Any):
            if url.endswith("/v1/chat/completions"):
                payload = dict(kwargs.get("json") or {})
                chat_requests.append(payload)
                sess = dict(payload.get("muse_session") or {})
                turn_idx = len(chat_requests)
                if turn_idx == 1:
                    return httpx.Response(
                        200,
                        json={
                            "muse_account_id": acc1["id"],
                            "muse_thread_url": "https://muse.ai/thread/thr_acc1_abc",
                            "choices": [
                                {
                                    "message": {
                                        "content": json.dumps(
                                            {
                                                "video_title_vi": "Dọn hồ cá rêu cổ",
                                                "summary_vi": "Bản nháp đầu 2 cảnh",
                                                "scenes": [
                                                    {
                                                        "title_vi": "Cảnh mở đầu",
                                                        "voiceover_vi": "",
                                                        "flow_mode": "ingredients",
                                                        "veo_prompt_en": "Macro first pass scraping moss, no text, no subtitles, no watermarks",
                                                    },
                                                    {
                                                        "title_vi": "Cảnh xịt rửa",
                                                        "voiceover_vi": "",
                                                        "flow_mode": "frame_relay",
                                                        "veo_prompt_en": "Wide tripod spray cleaning, no text, no subtitles, no watermarks",
                                                    },
                                                ],
                                            }
                                        )
                                    }
                                }
                            ],
                        },
                    )
                if turn_idx == 2:
                    return httpx.Response(
                        200,
                        json={
                            "muse_account_id": acc1["id"],
                            "muse_thread_url": "https://muse.ai/thread/thr_acc1_abc",
                            "choices": [
                                {
                                    "message": {
                                        "content": json.dumps(
                                            {
                                                "video_title_vi": "Dọn hồ cá rêu cổ",
                                                "summary_vi": "Đã chỉnh cảnh 2 cận tay",
                                                "scenes": [
                                                    {
                                                        "title_vi": "Cảnh mở đầu",
                                                        "voiceover_vi": "",
                                                        "flow_mode": "ingredients",
                                                        "veo_prompt_en": "Macro first pass scraping moss, no text, no subtitles, no watermarks",
                                                    },
                                                    {
                                                        "title_vi": "Cảnh cận tay xịt rửa",
                                                        "voiceover_vi": "",
                                                        "flow_mode": "frame_relay",
                                                        "veo_prompt_en": "Close-up handheld nozzle washing edge, no text, no subtitles, no watermarks",
                                                    },
                                                ],
                                            }
                                        )
                                    }
                                }
                            ],
                        },
                    )
                if not quota_failed_once["hit"] and sess.get("preferred_account_id") == acc1["id"]:
                    quota_failed_once["hit"] = True
                    return httpx.Response(
                        429,
                        json={"error": {"code": "upstream_quota_exhausted", "message": "Daily quota limit reached"}},
                    )
                return httpx.Response(
                    200,
                    json={
                        "muse_account_id": acc2["id"],
                        "muse_thread_url": "https://muse.ai/thread/thr_acc2_migrated",
                        "choices": [
                            {
                                "message": {
                                    "content": json.dumps(
                                        {
                                            "video_title_vi": "Dọn hồ cá ánh đèn ấm",
                                            "summary_vi": "Bản kế thừa ngữ cảnh sang tài khoản mới",
                                            "scenes": [
                                                {
                                                    "title_vi": "Cảnh mở đầu mới",
                                                    "voiceover_vi": "",
                                                    "flow_mode": "ingredients",
                                                    "veo_prompt_en": "Macro brush stroke removing thick algae, no text, no subtitles, no watermarks",
                                                },
                                                {
                                                    "title_vi": "Cảnh kết đèn vàng",
                                                    "voiceover_vi": "",
                                                    "flow_mode": "scene_break",
                                                    "veo_prompt_en": "Warm garden lanterns over clean stone pond, no text, no subtitles, no watermarks",
                                                },
                                            ],
                                        }
                                    )
                                }
                            }
                        ],
                    },
                )
            return httpx.Response(404)

    monkeypatch.setattr(muse2api_manager.httpx, "Client", _MockChatClient)

    def _run_job_and_wait(payload: dict[str, Any]) -> dict[str, Any]:
        started = client.post(
            "/api/studio/jobs",
            json={"action_type": "muse_oneshot", "scope_type": "timeline", "scope_id": tid, "payload": payload},
        )
        assert started.status_code == 200
        jid = started.json()["job"]["job_id"]
        deadline = time.monotonic() + 8.0
        while time.monotonic() < deadline:
            res = client.get(f"/api/studio/jobs/{jid}").json()["job"]
            if res["status"] in {"completed", "failed"}:
                return res
            time.sleep(0.05)
        raise AssertionError("muse_oneshot job did not finish")

    # Turn 1: Initial one-shot script creation in review-first mode.
    job1 = _run_job_and_wait(
        {"prompt": "Dọn hồ cá rêu phong 2 cảnh không thoại", "review_first": True, "auto_export_video": False}
    )
    assert job1["status"] == "completed"
    assert job1["result"]["awaiting_review"] is True
    assert chat_requests[0]["muse_session"]["preferred_account_id"] == acc1["id"]
    assert chat_requests[0]["muse_session"]["thread_url"] == ""

    tl1 = client.get(f"/api/studio/timelines/{tid}?audit=false").json()["timeline"]
    assert tl1["name"] == "Dọn hồ cá rêu cổ"
    assert len(tl1["flow_slots"]) == 2
    assert all(s["status"] == "missing" for s in tl1["flow_slots"])
    assert tl1["muse_script_session"]["account_id"] == acc1["id"]
    assert tl1["muse_script_session"]["thread_url"] == "https://muse.ai/thread/thr_acc1_abc"
    assert tl1["muse_script_session"]["awaiting_review"] is True

    # Turn 2: Revise inside the exact same account + thread conversation.
    job2 = _run_job_and_wait({"prompt": "Đổi cảnh 2 sang góc cận tay", "review_first": True})
    assert job2["status"] == "completed"
    assert chat_requests[1]["muse_session"] == {
        "preferred_account_id": acc1["id"],
        "thread_url": "https://muse.ai/thread/thr_acc1_abc",
    }
    assert any("Cảnh cận tay xịt rửa" in s["title_vi"] for s in client.get(f"/api/studio/timelines/{tid}?audit=false").json()["timeline"]["flow_slots"])

    # Turn 3: acc-1 hits 429 quota -> failover to acc-2, reset thread_url, and carry full context messages.
    job3 = _run_job_and_wait({"prompt": "Đổi kết cảnh sang ánh đèn vàng", "review_first": True, "auto_export_video": True})
    assert job3["status"] == "completed"
    assert quota_failed_once["hit"] is True
    assert len(chat_requests) == 4
    migrated_req = chat_requests[3]
    assert migrated_req["muse_session"]["preferred_account_id"] == acc2["id"]
    assert migrated_req["muse_session"]["thread_url"] == ""
    joined_history = json.dumps(migrated_req["messages"], ensure_ascii=False)
    assert "Dọn hồ cá rêu cổ" in joined_history
    assert "Cảnh cận tay xịt rửa" in joined_history
    assert "Đổi kết cảnh sang ánh đèn vàng" in joined_history

    tl3 = client.get(f"/api/studio/timelines/{tid}?audit=false").json()["timeline"]
    assert tl3["name"] == "Dọn hồ cá ánh đèn ấm"
    assert tl3["muse_script_session"]["account_id"] == acc2["id"]
    assert tl3["muse_script_session"]["thread_url"] == "https://muse.ai/thread/thr_acc2_migrated"
    assert tl3["muse_script_session"]["auto_export_video"] is True
    assert tl3["muse_script_session"]["turns"][-1]["migrated_from_label"] == "acc-1"

    # Turn 4 / Approval: Approve & generate scenes with auto_export_video -> auto triggers final render.
    from studio.backend import cloud_concat

    def _fake_generate_slot(timeline_id: str, slot_index: int, *_args: Any, **_kwargs: Any) -> None:
        with timeline_store._timeline_lock(timeline_id):
            cur_tl = timeline_store._read_timeline_locked(timeline_id)
            inbox = flow_bridge.flow_inbox_dir(timeline_id, create=True)
            fname = f"S{slot_index:02d}_take01_muse2api_video.mp4"
            (inbox / fname).write_bytes(b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 32)
            for item in cur_tl["flow_slots"]:
                if int(item["slot_index"]) == slot_index:
                    item["status"] = "matched"
                    item["selected_file"] = fname
                    item["matched_files"] = [fname]
                    break
            cur_tl["v1_clips"].append(
                {
                    "id": f"v1_s{slot_index:02d}_1_fake",
                    "label": f"S{slot_index:02d}",
                    "source_type": "flow_inbox",
                    "filename": fname,
                    "media_kind": "video",
                    "is_image": False,
                    "natural_duration": 5.0,
                    "trim_start": 0.0,
                    "trim_end": 5.0,
                }
            )
            timeline_store._write_timeline_locked(timeline_id, cur_tl)

    render_calls: list[dict[str, Any]] = []

    def _fake_start_render(timeline_id: str, **kwargs: Any) -> dict[str, Any]:
        render_calls.append({"timeline_id": timeline_id, **kwargs})
        timeline_store.set_timeline_last_task(timeline_id, "task_auto_export_99")
        return {"task_id": "task_auto_export_99", "state": 1}

    monkeypatch.setattr(flow_generator, "_generate_one_slot_clip", _fake_generate_slot)
    monkeypatch.setattr(timeline_renderer, "start_timeline_render", _fake_start_render)
    monkeypatch.setattr(cloud_concat, "start_cloud_fast_concat", _fake_start_render)

    gen_res = flow_generator.start_flow_generation(
        tid,
        generator="muse2api_video",
        execution_mode="parallel",
        force_regenerate=True,
        wait=True,
        auto_export_video=True,
    )
    assert len(gen_res["started_slots"]) == 2
    assert len(render_calls) == 1
    assert render_calls[0]["timeline_id"] == tid
    assert render_calls[0]["force_bypass_continuity"] is True
    tl_done = client.get(f"/api/studio/timelines/{tid}?audit=false").json()["timeline"]
    assert tl_done["last_task_id"] == "task_auto_export_99"
    assert tl_done["muse_script_session"]["awaiting_review"] is False


def test_close_idle_browsers_on_flow_completion_and_tunnel_errors(
    module_env: tuple[TestClient, Path], monkeypatch: pytest.MonkeyPatch
):
    client, _tmp_path = module_env
    from studio.backend import flow_bridge, flow_generator, timeline_store
    from studio.backend.modules import muse2api_tunnel

    # 1. Non-worker target & offline worker return cleanly without raising.
    client.patch("/api/studio/modules/muse2api/config", json={"execution_target": "local"})
    assert muse2api_manager.close_idle_browsers("idle_test") == {"ok": True, "closed": 0}

    client.patch("/api/studio/modules/muse2api/config", json={"execution_target": "worker"})
    monkeypatch.setattr(muse2api_tunnel.hub, "get_tunnel_snapshot", lambda: {"connected": False})
    assert muse2api_manager.close_idle_browsers("offline_test") == {"ok": True, "closed": 0}

    # 2. Connected worker parses closed count and treats 404/network error safely.
    monkeypatch.setattr(muse2api_tunnel.hub, "get_tunnel_snapshot", lambda: {"connected": True})
    tunnel_responses: list[Any] = [
        httpx.Response(200, json={"ok": True, "closed": 2}),
        httpx.Response(404, json={"error": {"code": "not_found"}}),
    ]
    recorded_paths: list[tuple[str, str]] = []

    def _fake_tunnel_req(method: str, path: str, **_kwargs: Any) -> httpx.Response:
        recorded_paths.append((method, path))
        if not tunnel_responses:
            raise httpx.ConnectError("worker busy")
        return tunnel_responses.pop(0)

    monkeypatch.setattr(muse2api_tunnel.hub, "request_over_tunnel", _fake_tunnel_req)
    assert muse2api_manager.close_idle_browsers("flow_scenes_done") == {"ok": True, "closed": 2}
    assert muse2api_manager.close_idle_browsers("legacy_worker") == {"ok": True, "closed": 0}
    assert muse2api_manager.close_idle_browsers("net_err") == {"ok": False, "closed": 0}
    assert all(p == ("POST", "/__worker__/browsers/close-idle") for p in recorded_paths)

    # 3. Flow scene generation closes idle Muse windows on final slot or full batch, not mid-storyboard.
    monkeypatch.setattr(muse2api_manager, "is_ready", lambda: True)
    tl = client.post(
        "/api/studio/timelines",
        json={"name": "Close Check", "flow_generator": "muse2api_video", "aspect": "9:16"},
    ).json()["timeline"]
    tid = tl["id"]
    with timeline_store._timeline_lock(tid):
        cur = timeline_store._read_timeline_locked(tid)
        cur["flow_slots"] = [
            {
                "id": "flow_s01",
                "slot_index": 1,
                "title_vi": "Scene 1",
                "slug_filename": "S01.mp4",
                "veo_prompt_en": "Prompt 1",
                "flow_mode": "frame_relay",
                "status": "missing",
            },
            {
                "id": "flow_s02",
                "slot_index": 2,
                "title_vi": "Scene 2",
                "slug_filename": "S02.mp4",
                "veo_prompt_en": "Prompt 2",
                "flow_mode": "frame_relay",
                "status": "missing",
            },
        ]
        timeline_store._write_timeline_locked(tid, cur)

    def _mock_gen_one(timeline_id: str, slot_index: int, *_a: Any, **_kw: Any) -> None:
        with timeline_store._timeline_lock(timeline_id):
            cur_tl = timeline_store._read_timeline_locked(timeline_id)
            inbox = flow_bridge.flow_inbox_dir(timeline_id, create=True)
            fname = f"S{slot_index:02d}_take01_muse2api_video.mp4"
            (inbox / fname).write_bytes(b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 32)
            for item in cur_tl["flow_slots"]:
                if int(item["slot_index"]) == slot_index:
                    item["status"] = "matched"
                    item["selected_file"] = fname
                    item["matched_files"] = [fname]
                    break
            timeline_store._write_timeline_locked(timeline_id, cur_tl)

    close_calls: list[str] = []
    monkeypatch.setattr(flow_generator, "_generate_one_slot_clip", _mock_gen_one)
    monkeypatch.setattr(
        muse2api_manager,
        "close_idle_browsers",
        lambda reason="": close_calls.append(reason) or {"ok": True, "closed": 1},
    )

    flow_generator.start_flow_generation(tid, generator="muse2api_video", slot_indices=[1], wait=True)
    assert close_calls == []

    flow_generator.start_flow_generation(tid, generator="muse2api_video", slot_indices=[2], wait=True)
    assert close_calls == ["flow_scenes_done"]

    flow_generator.start_flow_generation(
        tid, generator="muse2api_video", force_regenerate=True, wait=True
    )
    assert close_calls == ["flow_scenes_done", "flow_scenes_done"]


def test_tauri_nsis_uninstall_hook_purges_muse_profiles_outside_update_mode():
    studio_root = Path(__file__).resolve().parents[2]
    conf = json.loads((studio_root / "src-tauri" / "tauri.conf.json").read_text(encoding="utf-8"))
    assert conf["bundle"]["windows"]["nsis"]["installerHooks"] == "nsis/hooks.nsh"

    hooks_nsh = (studio_root / "src-tauri" / "nsis" / "hooks.nsh").read_text(encoding="utf-8")
    assert "!macro NSIS_HOOK_POSTUNINSTALL" in hooks_nsh
    assert "${If} $UpdateMode <> 1" in hooks_nsh
    assert "msedge.exe" in hooks_nsh
    assert "chrome.exe" in hooks_nsh
    assert r"MPPMP\muse-profiles" in hooks_nsh
    rm_profiles = r'RMDir /r "$LOCALAPPDATA\MPPMP\muse-profiles"'
    rm_media = r'RMDir /r "$LOCALAPPDATA\MPPMP\companion-media"'
    assert rm_profiles in hooks_nsh
    assert rm_media in hooks_nsh
    assert hooks_nsh.index("taskkill") < hooks_nsh.index(rm_profiles)


def test_cookie_txt_batch_import_auto_splits_labels_email_and_upserts_existing(
    module_env: tuple[TestClient, Path],
):
    client, tmp_path = module_env
    active = client.post(
        "/api/studio/modules/muse2api/accounts",
        json={
            "label": "active@toan59.site",
            "cookies": {
                "hatch_sess": "00000000-1111-2222-3333-444444444444.v1:tok0",
                "hatch_native_auth_device": "dev_0",
            },
        },
    ).json()["account"]
    assert active["is_active"] is True

    # Simulate an account previously pasted from raw .txt before parser support (unlabeled "muse.ai").
    accounts_path = tmp_path / "storage" / "modules" / "muse2api" / "data" / "accounts.json"
    disk_accounts = json.loads(accounts_path.read_text(encoding="utf-8"))
    disk_accounts.append(
        {
            "id": "acc_legacy_u1",
            "label": "muse.ai",
            "enabled": False,
            "status": "active",
            "cookies": {
                "u1@merepost.com|OldPass|NO_2FA|datr": "d1_old",
                "hatch_native_auth_device": "dev_1",
                "hatch_sess": "11111111-2222-3333-4444-555555555555.v1:tok1_old",
            },
            "cookie_expires": {},
            "created_at": 1766360000.0,
            "last_used_at": 0.0,
            "cooldown_until": 0.0,
            "last_error": None,
            "success_count": 0,
            "fail_count": 0,
            "meta": {},
        }
    )
    accounts_path.write_text(json.dumps(disk_accounts, indent=2), encoding="utf-8")

    txt_payload = "\n".join(
        [
            "u1@merepost.com|Pass@1!|NO_2FA|datr=d1_new; hatch_native_auth_device=dev_1; hatch_sess=11111111-2222-3333-4444-555555555555.v1:tok1_new",
            "u2@fexpost.com|Pass@2!|NO_2FA|datr=d2_new; hatch_native_auth_device=dev_2; hatch_sess=22222222-3333-4444-5555-666666666666.v1:tok2",
        ]
    )
    res = client.post(
        "/api/studio/modules/muse2api/accounts",
        json={"label": "", "cookies": txt_payload, "activate": False},
    )
    assert res.status_code == 200
    body = res.json()
    assert body["updated_count"] == 1
    assert body["added_count"] == 1
    assert [a["label"] for a in body["accounts"]] == ["u1@merepost.com", "u2@fexpost.com"]
    assert body["accounts"][0]["id"] == "acc_legacy_u1"
    assert all(a["email"] == a["label"] for a in body["accounts"])

    final_disk_text = accounts_path.read_text(encoding="utf-8")
    assert "Pass@1!" not in final_disk_text
    assert "Pass@2!" not in final_disk_text
    assert "OldPass" not in final_disk_text
    final_accounts = json.loads(final_disk_text)
    assert len(final_accounts) == 3
    enabled_ids = [a["id"] for a in final_accounts if a.get("enabled")]
    assert len(enabled_ids) == 3
    st_after = client.get("/api/studio/modules/muse2api/status").json()
    assert st_after["active_account_id"] == active["id"]
    assert st_after["accounts"][0]["is_active"] is True
    assert st_after["accounts"][1]["is_active"] is False
    u1_disk = next(a for a in final_accounts if a["id"] == "acc_legacy_u1")
    assert u1_disk["label"] == "u1@merepost.com"
    assert u1_disk["cookies"]["datr"] == "d1_new"
    assert "u1@merepost.com|OldPass|NO_2FA|datr" not in u1_disk["cookies"]


def test_dual_tier_quota_seven_day_cooldown_and_ordered_auto_failover(
    module_env: tuple[TestClient, Path], monkeypatch: pytest.MonkeyPatch
):
    from datetime import datetime, timezone

    client, tmp_path = module_env
    # 1. Verify reset date rollover (Dec 29 -> Jan 4 next year) and +7d fallback.
    dec29 = datetime(2026, 12, 29, 1, 54, 12, tzinfo=timezone.utc).timestamp()
    jan4 = muse2api_manager._parse_resets_at_epoch("Jan 4", now_ts=dec29)
    assert jan4 == datetime(2027, 1, 4, 8, 0, 0, tzinfo=timezone.utc).timestamp()
    assert (
        muse2api_manager._compute_quota_cooldown_until(dec29, "Mar 1")
        == dec29 + 7 * 86400.0
    )

    # 2. Check+refresh persists BOTH quota tiers (100% Free + 2B tokens) without false limit mark.
    client.patch("/api/studio/modules/muse2api/config", json={"execution_target": "worker"})
    accs = client.post(
        "/api/studio/modules/muse2api/accounts/batch",
        json={
            "accounts_text": "\n".join(
                [
                    "one@example.com|https://example.com/1",
                    "two@example.com|https://example.com/2",
                    "three@example.com|https://example.com/3",
                ]
            ),
            "label_prefix": "Acc",
        },
    ).json()["accounts"]
    assert [a["enabled"] for a in accs] == [True, True, True]
    assert [a["is_active"] for a in accs] == [True, False, False]

    monkeypatch.setattr(
        muse2api_manager,
        "_ensure_subprocess_for_account_op",
        lambda *_a, **_kw: None,
    )

    class _DualQuotaClient:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        def __enter__(self) -> _DualQuotaClient:
            return self

        def __exit__(self, *args: Any) -> None:
            pass

        def get(self, url: str, **kwargs: Any):
            if url.endswith("/admin/accounts"):
                return httpx.Response(503)
            if url.endswith(f"/admin/accounts/{accs[0]['id']}/quota"):
                return httpx.Response(
                    200,
                    json={
                        "account_id": accs[0]["id"],
                        "ok": True,
                        "display_name": "Acc One Live",
                        "quota": {
                            "plan": "Free plan",
                            "weekly_used_pct": 100.0,
                            "resets_at": "Jan 4",
                            "extra_used_pct": 0.0,
                            "extra_left": "2B tokens left",
                            "found": True,
                            "checked_at": time.time(),
                        },
                    },
                )
            return httpx.Response(404)

        def post(self, url: str, **kwargs: Any):
            return httpx.Response(200, json={"ok": True})

    monkeypatch.setattr(muse2api_manager, "_http_client", lambda *_a, **_kw: _DualQuotaClient())
    test_res = client.post(f"/api/studio/modules/muse2api/accounts/{accs[0]['id']}/test")
    assert test_res.status_code == 200
    body = test_res.json()
    assert body["ok"] is True
    assert body["quota"]["used_pct"] == 100.0
    assert body["quota"]["extra_used_pct"] == 0.0
    assert body["quota"]["extra_left"] == "2B tokens left"
    assert body["quota"]["resets_at"] == "Jan 4"
    # Merged renew delegates to the same dual-tier check in worker mode.
    renew_res = client.post(f"/api/studio/modules/muse2api/accounts/{accs[0]['id']}/renew")
    assert renew_res.status_code == 200
    assert renew_res.json()["results"][0]["ok"] is True
    # 100% Free alone does NOT mark quota_exhausted until Muse actually reports limit.
    acc0 = body["status"]["accounts"][0]
    assert acc0["quota_exhausted"] is False
    assert acc0["display_name"] == "Acc One Live"

    # 3. Runtime failover skips acc0 in cooldown, promotes acc1, then acc0 reopens once expired.
    tried: set[str] = set()
    monkeypatch.setattr(
        muse2api_manager,
        "sync_worker_accounts_and_config",
        lambda **_kw: {"running": True},
    )
    next_id = muse2api_manager._try_auto_failover_worker_account(
        "Out of credits", tried, failing_id=accs[0]["id"]
    )
    assert next_id == accs[1]["id"]
    st_mid = client.get("/api/studio/modules/muse2api/status").json()
    assert st_mid["active_account_id"] == accs[1]["id"]
    assert st_mid["accounts"][0]["quota_exhausted"] is True
    assert st_mid["accounts"][0]["quota_exhausted_at"] > 0
    assert st_mid["accounts"][0]["cooldown_until"] > st_mid["accounts"][0]["quota_exhausted_at"]

    # Expire acc0 cooldown on disk and confirm list_accounts_public automatically re-enables #1.
    accounts_path = tmp_path / "storage" / "modules" / "muse2api" / "data" / "accounts.json"
    disk_accs = json.loads(accounts_path.read_text("utf-8"))
    disk_accs[0]["cooldown_until"] = 1.0
    accounts_path.write_text(json.dumps(disk_accs, indent=2), encoding="utf-8")
    st_reopened = client.get("/api/studio/modules/muse2api/status").json()
    assert st_reopened["active_account_id"] == accs[0]["id"]
    assert st_reopened["accounts"][0]["quota_exhausted"] is False
    assert st_reopened["accounts"][0]["cooldown_until"] == 0.0


def test_parse_numbered_tempmail_plus_batch_and_sync_otp_pin(module_env):
    _ = module_env
    raw = "\n".join(
        [
            "1. mmd7dq8rb6z5b@fexpost.com | https://tempmail.plus/en/?mmd7dq8rb6z5b@fexpost.com",
            "2. mmh6dnt5v3jny@fextemp.com | https://tempmail.plus/en/?mmh6dnt5v3jny@fextemp.com | 4321",
        ]
    )
    entries = muse2api_manager.parse_profile_account_lines(raw, label_prefix="Plus")
    assert [e["email"] for e in entries] == [
        "mmd7dq8rb6z5b@fexpost.com",
        "mmh6dnt5v3jny@fextemp.com",
    ]
    assert entries[0]["otp_url"] == "https://tempmail.plus/en/?mmd7dq8rb6z5b@fexpost.com"
    assert entries[0]["otp_pin"] == ""
    assert entries[1]["otp_pin"] == "4321"

    muse2api_manager.add_profile_accounts_batch(raw, label_prefix="Plus", activate=True)
    payload = muse2api_manager._sync_payload(muse2api_manager._load_state())
    assert [a.get("otp_pin", "") for a in payload["accounts"]] == ["", "4321"]
    assert payload["accounts"][1]["otp_pin"] == "4321"
    assert payload["accounts"][0]["otp_url"] == "https://tempmail.plus/en/?mmd7dq8rb6z5b@fexpost.com"
