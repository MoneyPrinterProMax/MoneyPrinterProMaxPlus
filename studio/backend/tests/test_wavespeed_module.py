"""Tests for WaveSpeed AI extension module: legacy migration, USD balance probing, MCP control, and key failover."""

from __future__ import annotations

import copy
import io
import json
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app.config import config
from app.utils import utils
from studio.backend import continuity, db, flow_bridge, flow_generator, security
from studio.backend.log_buffer import log_buffer
from studio.backend.modules import muse2api_manager, wavespeed_manager
from studio.backend.routers.catalogs import clear_catalog_cache
from studio.backend.server import create_studio_app

_ADMIN_USER = "owner"
_ADMIN_PASS = "StrongOwnerPass!234"


def _make_solid_mp4(dest: Path, *, duration: float = 4.0) -> bytes:
    ffmpeg_bin = utils.get_ffmpeg_binary()
    if not ffmpeg_bin:
        pytest.skip("FFmpeg binary missing in test environment")
    dest.parent.mkdir(parents=True, exist_ok=True)
    proc = subprocess.run(
        [
            ffmpeg_bin,
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            f"color=c=#224466:s=360x640:d={duration:.2f}:r=30",
            "-f",
            "lavfi",
            "-i",
            f"anullsrc=r=44100:cl=stereo:d={duration:.2f}",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-shortest",
            str(dest),
        ],
        timeout=30,
        **continuity.subprocess_hidden_kwargs(),
    )
    assert proc.returncode == 0
    return dest.read_bytes()


@pytest.fixture()
def ws_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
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

    config.app["wavespeed_api_keys"] = ["ws_legacy_secret_9876"]

    muse2api_manager._reset_for_tests()
    wavespeed_manager._reset_for_tests()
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
            yield client, tmp_path, app
    finally:
        muse2api_manager._reset_for_tests()
        wavespeed_manager._reset_for_tests()
        for name, data in saved_sections.items():
            sec = getattr(config, name)
            sec.clear()
            sec.update(data)
        config._cfg.clear()
        config._cfg.update(saved_cfg)
        db.reset_db_cache()
        clear_catalog_cache()
        log_buffer.clear()


def test_wavespeed_module_migration_balance_probe_security_and_mcp(
    ws_env: tuple[TestClient, Path, object],
    monkeypatch: pytest.MonkeyPatch,
):
    client, _tmp, _app = ws_env

    boot = client.get("/api/studio/bootstrap").json()
    ws_boot = boot["modules"]["wavespeed"]
    assert ws_boot["enabled"] is True
    assert ws_boot["ready"] is True
    assert ws_boot["account_count"] == 1
    assert ws_boot["active_account_label"] == "ws-main"

    listed = client.get("/api/studio/modules").json()
    assert set(listed["modules"].keys()) == {"wavespeed", "muse2api"}
    status = listed["modules"]["wavespeed"]
    raw_dump = json.dumps(status)
    assert "ws_legacy_secret_9876" not in raw_dump
    assert status["accounts"][0]["masked_key"] == "...9876"

    stored = db.kv_get("modules", "wavespeed") or {}
    assert security.decrypt_secret(stored["accounts"][0]["api_key_enc"]) == "ws_legacy_secret_9876"

    # Reject unsafe model slugs cleanly.
    bad_cfg = client.patch(
        "/api/studio/modules/wavespeed/config",
        json={"i2v_model": "../bad/model?foo=1"},
    )
    assert bad_cfg.status_code == 400
    assert bad_cfg.json()["code"] == "INVALID_WAVESPEED_MODEL"

    # Add standby key + test $0 balance probing via GET /api/v3/balance.
    added = client.post(
        "/api/studio/modules/wavespeed/accounts",
        json={"label": "ws-backup", "api_key": "ws_backup_secret_4321", "activate": False},
    )
    assert added.status_code == 200
    acc_main = status["accounts"][0]["id"]
    acc_backup = added.json()["account"]["id"]
    assert added.json()["account"]["is_active"] is False

    monkeypatch.setattr(
        wavespeed_manager.requests,
        "get",
        lambda url, **_kw: SimpleNamespace(
            status_code=200,
            text="",
            json=lambda: {"code": 200, "data": {"balance": 1.0, "currency": "USD"}},
        ),
    )
    probed = client.post(f"/api/studio/modules/wavespeed/accounts/{acc_main}/test").json()
    assert probed["ok"] is True
    assert probed["balance_usd"] == 1.0
    assert "$1.00 USD" in probed["message"]

    # When active account tests $0.00, it marks exhausted and promotes standby automatically.
    monkeypatch.setattr(
        wavespeed_manager.requests,
        "get",
        lambda url, **_kw: SimpleNamespace(
            status_code=200,
            text="",
            json=lambda: {"code": 200, "data": {"balance": 0.0, "currency": "USD"}},
        ),
    )
    zero_probe = client.post(f"/api/studio/modules/wavespeed/accounts/{acc_main}/test").json()
    assert zero_probe["balance_usd"] == 0.0
    assert zero_probe["status"]["active_account_id"] == acc_backup

    # MCP token cannot add or delete raw WaveSpeed API keys, while config/status via MCP work.
    tok_res = client.post("/api/studio/auth/tokens", json={"name": "mcp-test", "kind": "mcp"})
    assert tok_res.status_code == 200
    mcp_headers = {"Authorization": f"Bearer {tok_res.json()['raw_token']}"}
    client.post("/api/studio/auth/logout")

    blocked_add = client.post(
        "/api/studio/modules/wavespeed/accounts",
        headers=mcp_headers,
        json={"label": "blocked", "api_key": "ws_blocked_key_0000"},
    )
    assert blocked_add.status_code == 403
    blocked_del = client.delete(
        f"/api/studio/modules/wavespeed/accounts/{acc_backup}",
        headers=mcp_headers,
    )
    assert blocked_del.status_code == 403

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
    rpc_headers = {**mcp_headers, "Mcp-Session-Id": init.headers["Mcp-Session-Id"]}

    mcp_rpc = client.post(
        "/mcp",
        headers=rpc_headers,
        json={
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "studio_manage_module",
                "arguments": {
                    "module_id": "wavespeed",
                    "action": "configure",
                    "i2v_model": "wavespeed-ai/wan-2.2/i2v-720p-ultra-fast",
                    "max_concurrency": 3,
                },
            },
        },
    )
    assert mcp_rpc.status_code == 200, mcp_rpc.text
    cfg_res = json.loads(mcp_rpc.json()["result"]["content"][0]["text"])
    assert cfg_res["i2v_model"] == "wavespeed-ai/wan-2.2/i2v-720p-ultra-fast"
    assert cfg_res["max_concurrency"] == 3

    relogin = client.post(
        "/api/studio/auth/login",
        json={"username": _ADMIN_USER, "password": _ADMIN_PASS},
    )
    assert relogin.status_code == 200

    disabled = client.patch("/api/studio/modules/wavespeed/config", json={"enabled": False})
    assert disabled.status_code == 200
    assert wavespeed_manager.is_ready() is False

    deleted = client.delete(f"/api/studio/modules/wavespeed/accounts/{acc_backup}")
    assert deleted.status_code == 200


def test_wavespeed_i2v_auto_failover_to_standby_on_insufficient_credit(
    ws_env: tuple[TestClient, Path, object],
    monkeypatch: pytest.MonkeyPatch,
):
    client, tmp_path, _app = ws_env

    st = client.get("/api/studio/modules/wavespeed/status").json()
    acc_main = st["accounts"][0]["id"]
    acc_backup = client.post(
        "/api/studio/modules/wavespeed/accounts",
        json={"label": "ws-standby", "api_key": "ws_standby_key_5555", "activate": False},
    ).json()["account"]["id"]

    proj = client.post(
        "/api/studio/projects",
        json={"name": "Failover Test", "template_id": "clean_documentary"},
    ).json()["project"]
    tl = client.post(
        "/api/studio/timelines",
        json={"project_id": proj["id"], "name": "Ep Failover", "aspect": "9:16"},
    ).json()["timeline"]
    tid = tl["id"]

    client.post(
        f"/api/studio/timelines/{tid}/flow/storyboard",
        json={
            "idea": "Failover scene",
            "slots": [
                {
                    "slot_index": 1,
                    "title_vi": "Test Failover",
                    "slug_filename": "S01_failover.mp4",
                    "voiceover_vi": "Line",
                    "veo_prompt_en": "[I2V VIDEO] Subtle camera zoom.",
                    "recommended_flow_seconds": 5,
                }
            ],
            "auto_synthesize_tts": False,
        },
    )

    inbox_dir = flow_bridge.flow_inbox_dir(tid, create=True)
    buf = io.BytesIO()
    Image.new("RGB", (360, 640), color=(20, 40, 80)).save(buf, format="PNG")
    (inbox_dir / "S01_keyframe.png").write_bytes(buf.getvalue())
    client.post(f"/api/studio/timelines/{tid}/flow/sync", json={"auto_synthesize_tts": False})

    mp4_bytes = _make_solid_mp4(tmp_path / "failover.mp4", duration=5.0)
    seen_auths: list[str] = []

    def _fake_post(url: str, json=None, headers=None, **kwargs):
        auth = str((headers or {}).get("Authorization") or "")
        seen_auths.append(auth)
        if auth.endswith("ws_legacy_secret_9876"):
            return SimpleNamespace(
                status_code=402,
                text="",
                json=lambda: {"code": 402, "message": "Insufficient credit balance"},
            )
        return SimpleNamespace(
            status_code=200,
            text="",
            json=lambda: {"code": 200, "data": {"id": "pred_failover", "status": "created"}},
        )

    def _fake_get(url: str, headers=None, **kwargs):
        return SimpleNamespace(
            status_code=200,
            text="",
            raise_for_status=lambda: None,
            json=lambda: {
                "code": 200,
                "data": {
                    "id": "pred_failover",
                    "status": "completed",
                    "outputs": ["https://cdn.wavespeed.ai/ok.mp4"],
                },
            },
        )

    monkeypatch.setattr(flow_generator.requests, "post", _fake_post)
    monkeypatch.setattr(flow_generator.requests, "get", _fake_get)
    monkeypatch.setattr(
        flow_generator,
        "_download_url_to_file",
        lambda _u, dest: dest.write_bytes(mp4_bytes),
    )

    res = client.post(
        f"/api/studio/timelines/{tid}/flow/generate",
        json={
            "generator": "wavespeed",
            "slot_indices": [1],
            "force_regenerate": True,
            "wait": True,
            "auto_synthesize_tts": False,
        },
    )
    assert res.status_code == 200
    assert seen_auths == ["Bearer ws_legacy_secret_9876", "Bearer ws_standby_key_5555"]

    after_status = client.get("/api/studio/modules/wavespeed/status").json()
    assert after_status["active_account_id"] == acc_backup
    main_row = next(a for a in after_status["accounts"] if a["id"] == acc_main)
    assert main_row["credit_exhausted"] is True
