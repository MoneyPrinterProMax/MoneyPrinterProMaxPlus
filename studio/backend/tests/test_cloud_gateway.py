"""Tests for SQLite persistence, Pegacorn MFA auth, R2 presigned storage, custom providers, and Windows worker queue."""

from __future__ import annotations

import copy
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.config import config
from app.models import const as app_const
from app.services import state as sm
from studio.backend import auth_cli, db, mfa_client, provider_registry, r2_storage, security
from studio.backend.db_state import SqliteTaskState
from studio.backend.errors import StudioHttpError
from studio.backend.log_buffer import log_buffer
from studio.backend.routers.catalogs import clear_catalog_cache
from studio.backend.server import create_studio_app

_TEST_ADMIN_USER = "admin"
_TEST_ADMIN_PASS = "StrongPassword!123"


def _login_admin(client: TestClient, password: str = _TEST_ADMIN_PASS):
    return client.post(
        "/api/studio/auth/login",
        json={"username": _TEST_ADMIN_USER, "password": password},
    )


class _FakeS3Client:
    def __init__(self) -> None:
        self.uploaded: dict[str, bytes] = {}
        self.sizes: dict[str, int] = {}

    def generate_presigned_url(
        self,
        ClientMethod: str,
        Params: dict[str, Any] | None = None,
        ExpiresIn: int = 3600,
    ) -> str:
        params = Params or {}
        key = params.get("Key", "")
        if ClientMethod == "put_object":
            return f"https://r2.test/put/{key}?exp={ExpiresIn}"
        return f"https://r2.test/get/{key}?exp={ExpiresIn}"

    def head_object(self, Bucket: str, Key: str) -> dict[str, Any]:
        return {"ContentLength": self.sizes.get(Key, 1024)}

    def upload_file(self, Filename: str, Bucket: str, Key: str, ExtraArgs: Any = None) -> None:
        self.uploaded[Key] = Path(Filename).read_bytes()
        self.sizes[Key] = len(self.uploaded[Key])

    def download_file(self, Bucket: str, Key: str, Filename: str) -> None:
        Path(Filename).write_bytes(self.uploaded.get(Key, b"video-bytes"))


@pytest.fixture()
def gateway_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    tmp_config = tmp_path / "config.toml"
    tmp_config.write_text("", encoding="utf-8")

    monkeypatch.setenv("MPT_HOME", str(tmp_path))
    monkeypatch.setenv("STUDIO_DB_PATH", str(tmp_path / "studio.db"))
    monkeypatch.setenv("STUDIO_ROLE", "gateway")
    monkeypatch.setenv("STUDIO_REQUIRE_AUTH", "1")
    monkeypatch.setenv("STUDIO_MFA_JWT_SECRET", "test-jwt-secret-key-32bytes-minimum-123456")
    monkeypatch.setenv("STUDIO_MASTER_KEY", "test-master-key-32bytes-minimum-123456")
    monkeypatch.setenv("STUDIO_ADMIN_USERNAME", _TEST_ADMIN_USER)
    monkeypatch.setenv("STUDIO_ADMIN_PASSWORD", _TEST_ADMIN_PASS)
    monkeypatch.setenv("STUDIO_ENFORCE_2FA", "0")
    monkeypatch.delenv("STUDIO_ENV", raising=False)
    monkeypatch.delenv("MFA_SERVICE_URL", raising=False)
    monkeypatch.delenv("MFA_API_KEY", raising=False)

    monkeypatch.setattr(config, "root_dir", str(tmp_path))
    monkeypatch.setattr(config, "config_file", str(tmp_config))

    saved_sections = {
        name: dict(getattr(config, name))
        for name in ("app", "azure", "elevenlabs", "whisper", "proxy", "diagnostics")
    }
    saved_cfg = copy.deepcopy(config._cfg)

    db.reset_db_cache()
    clear_catalog_cache()
    log_buffer.clear()
    app = create_studio_app(session_token="")
    try:
        with TestClient(app) as client:
            yield client, tmp_path
    finally:
        for name, values in saved_sections.items():
            getattr(config, name).clear()
            getattr(config, name).update(values)
        config._cfg.clear()
        config._cfg.update(saved_cfg)
        db.reset_db_cache()
        clear_catalog_cache()


def test_sqlite_task_state_and_log_buffer_survival(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MPT_HOME", str(tmp_path))
    monkeypatch.setenv("STUDIO_DB_PATH", str(tmp_path / "persist.db"))
    db.ensure_schema()

    st1 = SqliteTaskState()
    st1.update_task("task-db-1", state=app_const.TASK_STATE_PROCESSING, progress=42, step="render")
    log_buffer.clear()
    log_buffer.append("task-db-1", "INFO", "hello sqlite log")

    # Simulate fresh memory state reading back from SQLite WAL
    log_buffer._tasks.clear()
    st2 = SqliteTaskState()
    rec = st2.get_task("task-db-1")
    assert rec is not None
    assert rec["progress"] == 42
    assert rec["step"] == "render"
    assert isinstance(rec.get("created_at"), float) and rec["created_at"] > 0
    assert isinstance(rec.get("updated_at"), float) and rec["updated_at"] >= rec["created_at"]

    all_tasks, total = st2.get_all_tasks(1, 10)
    assert total >= 1
    assert isinstance(all_tasks[0].get("created_at"), float)
    assert isinstance(all_tasks[0].get("updated_at"), float)

    _, lines = log_buffer.get_since("task-db-1", 0)
    assert any("hello sqlite log" in item["text"] for item in lines)


def test_auth_lockout_mocked_mfa_gate_and_scoped_tokens(
    gateway_env: tuple[TestClient, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    client, _ = gateway_env
    monkeypatch.setenv("MFA_SERVICE_URL", "https://mfa.pegacorn.test")
    monkeypatch.setenv("MFA_API_KEY", "tenant-key-123")

    status = client.get("/api/studio/auth/status").json()
    assert status["auth_enabled"] is True
    assert status["registration_disabled"] is True
    assert "needs_setup" not in status
    assert status["authenticated"] is False

    # Public registration endpoint must be gone (absent from OpenAPI; 401 unauth, 404/405 auth)
    assert "/api/studio/auth/setup" not in client.app.openapi()["paths"]
    setup_res = client.post(
        "/api/studio/auth/setup",
        json={"username": "attacker", "password": _TEST_ADMIN_PASS, "display_name": "Bad"},
    )
    assert setup_res.status_code == 401

    # Seeded admin logs in cleanly via username/password
    login_res = _login_admin(client)
    assert login_res.status_code == 200
    assert login_res.json()["user"]["username"] == _TEST_ADMIN_USER
    assert (
        client.post(
            "/api/studio/auth/setup",
            json={"username": "attacker", "password": _TEST_ADMIN_PASS},
        ).status_code
        in (404, 405)
    )

    # Mock Pegacorn MFA endpoints
    totp_enabled_flag = {"on": False}
    monkeypatch.setattr(
        mfa_client,
        "get_subject",
        lambda uid: {
            "totpEnabled": totp_enabled_flag["on"],
            "recoveryCodesRemaining": 8 if totp_enabled_flag["on"] else 0,
            "passkeyCount": 0,
            "passkeys": [],
        },
    )
    monkeypatch.setattr(
        mfa_client,
        "totp_setup",
        lambda uid, **kw: {
            "setupToken": "st-1",
            "manualKey": "JBSWY3DPEHPK3PXP",
            "otpauthUrl": "otpauth://totp/MPPMP:owner?secret=JBSWY3DPEHPK3PXP",
        },
    )

    def _enable(uid: str, *, setup_token: str, code: str):
        totp_enabled_flag["on"] = True
        return {"totpEnabledAt": "2026-12-10T00:00:00Z", "recoveryCodes": ["ABCD-1234"] * 8}

    monkeypatch.setattr(mfa_client, "totp_enable", _enable)
    monkeypatch.setattr(
        mfa_client,
        "totp_verify",
        lambda uid, *, code, allow_recovery=True: {
            "verified": True,
            "method": "totp",
            "recoveryCodesRemaining": 8,
        },
    )

    # Mandatory 2FA gate blocks bootstrap AND token creation when enforce_2fa=1 until TOTP enabled
    monkeypatch.setenv("STUDIO_ENFORCE_2FA", "1")
    blocked = client.get("/api/studio/bootstrap")
    assert blocked.status_code == 403
    assert blocked.json()["code"] == "TWO_FACTOR_SETUP_REQUIRED"
    blocked_tok = client.post("/api/studio/auth/tokens", json={"name": "Bypass", "kind": "mcp"})
    assert blocked_tok.status_code == 403
    assert blocked_tok.json()["code"] == "TWO_FACTOR_SETUP_REQUIRED"

    assert client.post("/api/studio/auth/totp/setup", json={"current_password": _TEST_ADMIN_PASS}).status_code == 200
    en = client.post("/api/studio/auth/totp/enable", json={"setup_token": "st-1", "code": "123456"})
    assert en.status_code == 200
    assert client.get("/api/studio/bootstrap").status_code == 200

    # Issue scoped MCP and Worker tokens while signed in
    mcp_tok = client.post("/api/studio/auth/tokens", json={"name": "Claude", "kind": "mcp"}).json()["raw_token"]
    wrk_tok = client.post("/api/studio/auth/tokens", json={"name": "WinGPU", "kind": "worker"}).json()["raw_token"]
    assert mcp_tok.startswith("mppm_mcp_")
    assert wrk_tok.startswith("mppm_wrk_")

    # Logout, verify lockout after 5 wrong logins, then test MFA login flow
    client.post("/api/studio/auth/logout")
    assert client.get("/api/studio/bootstrap").status_code == 401

    for _ in range(5):
        r = _login_admin(client, password="wrong")
    assert r.status_code in (401, 429)
    locked = _login_admin(client)
    assert locked.status_code == 429
    assert locked.json()["code"] == "ACCOUNT_LOCKED"

    # Reset lockout in DB to verify fail-closed 2FA and TOTP login step-2 cleanly
    with db.connect_db(write=True) as conn:
        conn.execute("UPDATE users SET failed_attempts = 0, locked_until = NULL")

    # Fail-closed: if MFA env disappears while user has 2FA enabled, login must return 503
    monkeypatch.delenv("MFA_SERVICE_URL", raising=False)
    monkeypatch.delenv("MFA_API_KEY", raising=False)
    fail_closed = _login_admin(client)
    assert fail_closed.status_code == 503
    assert fail_closed.json()["code"] == "MFA_NOT_CONFIGURED"

    monkeypatch.setenv("MFA_SERVICE_URL", "https://mfa.pegacorn.test")
    monkeypatch.setenv("MFA_API_KEY", "tenant-key-123")
    step1 = _login_admin(client).json()
    assert step1["mfa_required"] is True
    assert "totp" in step1["methods"]
    step2 = client.post("/api/studio/auth/mfa/totp", json={"mfa_token": step1["mfa_token"], "code": "123456"})
    assert step2.status_code == 200
    assert step2.json()["authenticated"] is True

    # Scope enforcement: worker token allowed on worker routes, forbidden on MCP/settings
    client.post("/api/studio/auth/logout")
    hb = client.post(
        "/api/studio/worker/heartbeat",
        headers={"Authorization": f"Bearer {wrk_tok}"},
        json={"worker_id": "win-1", "hostname": "RX6600-PC", "capabilities": {"video_codecs": ["h264_amf"]}},
    )
    assert hb.status_code == 200
    assert (
        client.get("/api/studio/settings", headers={"Authorization": f"Bearer {wrk_tok}"}).status_code
        == 403
    )
    mcp_deny = client.post(
        "/mcp",
        headers={"Authorization": f"Bearer {wrk_tok}", "Content-Type": "application/json"},
        json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"},
    )
    assert mcp_deny.status_code == 403

    mcp_ok = client.post(
        "/mcp",
        headers={"Authorization": f"Bearer {mcp_tok}", "Content-Type": "application/json"},
        json={"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
    )
    assert mcp_ok.status_code == 200


def test_r2_presign_commit_and_307_redirect(
    gateway_env: tuple[TestClient, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    client, _ = gateway_env
    _login_admin(client)

    fake_s3 = _FakeS3Client()
    monkeypatch.setenv("R2_ACCOUNT_ID", "acc-test")
    monkeypatch.setenv("R2_ACCESS_KEY_ID", "key-test")
    monkeypatch.setenv("R2_SECRET_ACCESS_KEY", "secret-test")
    monkeypatch.setenv("R2_BUCKET_NAME", "mppmp-test")
    monkeypatch.setattr(r2_storage, "get_s3_client", lambda: fake_s3)

    tl = client.post("/api/studio/timelines", json={"name": "R2 Demo"}).json()["timeline"]
    tid = tl["id"]
    client.patch(
        f"/api/studio/timelines/{tid}",
        json={
            "flow_slots": [
                {
                    "id": "slot_1",
                    "slot_index": 1,
                    "title_vi": "Cảnh 1",
                    "slug_filename": "S01_canh_1.mp4",
                    "voiceover_vi": "Xin chào",
                    "veo_prompt_en": "Demo shot",
                }
            ]
        },
    )

    presign = client.post(
        "/api/studio/storage/presign-upload",
        json={
            "category": "timeline",
            "entity_id": tid,
            "bucket": "inbox",
            "filename": "clip.mp4",
            "content_type": "video/mp4",
            "slot_index": 1,
        },
    )
    assert presign.status_code == 200
    pdata = presign.json()
    assert pdata["mode"] == "r2_presigned_put"
    assert pdata["upload_url"].startswith("https://r2.test/put/")
    fake_s3.sizes[pdata["r2_key"]] = 2048

    committed = client.post(
        "/api/studio/storage/commit-upload",
        json={
            "r2_key": pdata["r2_key"],
            "category": "timeline",
            "entity_id": tid,
            "filename": pdata["filename"],
            "content_type": "video/mp4",
            "slot_index": 1,
            "auto_sync": False,
        },
    )
    assert committed.status_code == 200
    assert committed.json()["timeline_id"] == tid
    tl_after = client.get(f"/api/studio/timelines/{tid}").json()["timeline"]
    assert tl_after["flow_slots"][0]["selected_file"] == pdata["filename"]

    media_get = client.get(
        f"/api/studio/timelines/media/{tid}/inbox/{pdata['filename']}",
        follow_redirects=False,
    )
    assert media_get.status_code == 307
    assert media_get.headers["location"].startswith("https://r2.test/get/")


def test_custom_providers_crud_and_async_video_poll(
    gateway_env: tuple[TestClient, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    client, tmp_path = gateway_env
    _login_admin(client)

    # Create Custom LLM + Async Video REST API
    llm_res = client.post(
        "/api/studio/providers",
        json={
            "category": "llm",
            "label": "OpenRouter Test",
            "adapter": "openai_compatible",
            "config": {"base_url": "https://openrouter.test/api/v1", "default_model": "gpt-4o-mini"},
            "secrets": {"api_key": "sk-or-secret-999"},
            "set_default": True,
        },
    )
    assert llm_res.status_code == 200
    llm_id = llm_res.json()["provider"]["id"]

    vid_res = client.post(
        "/api/studio/providers",
        json={
            "category": "video",
            "label": "Kling Proxy",
            "adapter": "async_rest_poll",
            "config": {
                "submit_url": "https://vid.test/v1/generations",
                "poll_url_template": "https://vid.test/v1/generations/{{job_id}}",
                "job_id_expr": "data.task_id",
                "status_expr": "data.status",
                "video_url_expr": "data.output.mp4",
                "poll_interval_sec": 1.0,
            },
            "secrets": {"api_key": "vk-secret-888"},
        },
    )
    assert vid_res.status_code == 200
    vid_id = vid_res.json()["provider"]["id"]

    listed = client.get("/api/studio/providers").json()["providers"]
    assert {p["id"] for p in listed} >= {llm_id, vid_id}
    for p in listed:
        assert "vk-secret-888" not in str(p)
        assert "sk-or-secret-999" not in str(p)

    # Preserve secret on PATCH when secrets omitted
    client.patch(f"/api/studio/providers/{vid_id}", json={"label": "Kling Proxy v2"})
    internal = provider_registry.get_provider_profile(vid_id, include_raw_secrets=True)
    assert internal is not None
    assert internal["_raw_secrets"]["api_key"] == "vk-secret-888"

    # Generator catalog should now surface custom video API
    gens = client.get("/api/studio/timelines/flow/generators").json()["generators"]
    assert any(g["id"] == vid_id and g["configured"] is True for g in gens)

    # Execute async REST poll + JMESPath download against mocked HTTP
    class _MockResp:
        def __init__(self, json_data: Any = None, content: bytes = b"") -> None:
            self._json = json_data
            self._content = content

        def raise_for_status(self) -> None:
            return None

        def json(self) -> Any:
            return self._json

        def iter_content(self, chunk_size: int = 8192):
            yield self._content

    monkeypatch.setattr(
        provider_registry.requests,
        "post",
        lambda url, **kw: _MockResp({"data": {"task_id": "job-99"}}),
    )

    def _mock_get(url: str, **kw):
        if "generations/job-99" in url:
            return _MockResp({"data": {"status": "completed", "output": {"mp4": "https://cdn.test/out.mp4"}}})
        return _MockResp(content=b"fake-mp4-binary")

    monkeypatch.setattr(provider_registry.requests, "get", _mock_get)

    dest = tmp_path / "custom_out.mp4"
    provider_registry.run_custom_video_provider(
        vid_id,
        prompt="sunset",
        duration_sec=5,
        aspect="9:16",
        resolution="1080p",
        start_image=None,
        dest_path=dest,
    )
    assert dest.read_bytes() == b"fake-mp4-binary"

    assert client.delete(f"/api/studio/providers/{vid_id}").status_code == 200


def test_worker_queue_claim_progress_and_complete(gateway_env: tuple[TestClient, Path]) -> None:
    client, _ = gateway_env
    _login_admin(client)

    tl = client.post("/api/studio/timelines", json={"name": "Worker Render"}).json()["timeline"]
    tid = tl["id"]
    client.patch(
        f"/api/studio/timelines/{tid}",
        json={
            "v1_clips": [
                {
                    "id": "c1",
                    "label": "Clip 1",
                    "source_type": "flow_inbox",
                    "filename": "S01.mp4",
                    "media_kind": "video",
                    "natural_duration": 4.0,
                    "trim_start": 0.0,
                    "trim_end": 4.0,
                }
            ]
        },
    )

    # Queue onto Windows Worker
    render_res = client.post(
        f"/api/studio/timelines/{tid}/render",
        json={"quality": "final", "render_target": "windows_worker", "wait": False},
    )
    assert render_res.status_code == 200
    task_id = render_res.json()["task_id"]

    # Heartbeat, Claim, Progress, Complete
    assert (
        client.post(
            "/api/studio/worker/heartbeat",
            json={"worker_id": "rx6600-home", "hostname": "WIN11-GPU"},
        ).status_code
        == 200
    )
    claimed = client.post("/api/studio/worker/jobs/claim", json={"worker_id": "rx6600-home"}).json()
    job_id = claimed["job"]["job_id"]
    assert claimed["job"]["task_id"] == task_id

    prog = client.post(
        f"/api/studio/worker/jobs/{job_id}/progress",
        json={"worker_id": "rx6600-home", "progress": 60, "logs": [{"level": "INFO", "text": "AMF encoding"}]},
    )
    assert prog.status_code == 200

    done = client.post(
        f"/api/studio/worker/jobs/{job_id}/complete",
        json={
            "worker_id": "rx6600-home",
            "success": True,
            "output_r2_keys": [f"tasks/{task_id}/final-1.mp4"],
        },
    )
    assert done.status_code == 200
    task_rec = sm.state.get_task(task_id)
    assert task_rec is not None
    assert task_rec["state"] == app_const.TASK_STATE_COMPLETE
    assert task_rec["progress"] == 100


def test_flowkit_and_useapi_removed_and_custom_video_key_optional(
    gateway_env: tuple[TestClient, Path],
) -> None:
    import json
    import time

    from studio.backend import db

    client, _ = gateway_env
    _login_admin(client)

    # 1. Rejected adapter: flowkit must return 400 INVALID_PROVIDER_ADAPTER
    bad_res = client.post(
        "/api/studio/providers",
        json={
            "category": "video",
            "label": "Flow Kit Legacy",
            "adapter": "flowkit",
            "config": {"base_url": "http://127.0.0.1:8100"},
        },
    )
    assert bad_res.status_code == 400
    assert bad_res.json().get("code") == "INVALID_PROVIDER_ADAPTER"

    # 2. Keyless custom video API is immediately ready; UseAPI is hidden from generators & catalogs
    keyless_res = client.post(
        "/api/studio/providers",
        json={
            "category": "video",
            "label": "Local Video REST",
            "adapter": "async_rest_poll",
            "config": {
                "submit_url": "http://127.0.0.1:9000/v1/videos",
                "poll_url_template": "http://127.0.0.1:9000/v1/videos/{{job_id}}",
            },
        },
    )
    assert keyless_res.status_code == 200
    keyless_id = keyless_res.json()["provider"]["id"]

    gens = client.get("/api/studio/timelines/flow/generators").json()["generators"]
    gen_ids = {g["id"] for g in gens}
    assert "useapi_flow" not in gen_ids
    keyless_gen = next((g for g in gens if g["id"] == keyless_id), None)
    assert keyless_gen is not None
    assert keyless_gen["configured"] is True
    assert keyless_gen["requires_key"] is False

    sources = client.get("/api/studio/catalogs").json()["video_sources"]
    source_ids = {s["id"] for s in sources}
    assert "useapi" not in source_ids
    assert "useapi_image" not in source_ids

    # 3. Legacy purge deletes flowkit profile rows and resets stale timeline/project refs to manual
    tl_fk = client.post("/api/studio/timelines", json={"name": "Legacy FK"}).json()["timeline"]["id"]
    tl_ua = client.post("/api/studio/timelines", json={"name": "Legacy UA"}).json()["timeline"]["id"]
    now = time.time()
    with db.connect_db(write=True) as conn:
        conn.execute(
            """
            INSERT INTO provider_profiles (
                id, category, adapter, label, is_custom, enabled, is_default,
                config_json, secret_ciphertext, created_at, updated_at
            ) VALUES ('custom_video_flow_kit', 'video', 'flowkit', 'Flow Kit', 1, 1, 1, '{}', '', ?, ?)
            """,
            (now, now),
        )
        for tid, stale_gen in ((tl_fk, "custom_video_flow_kit"), (tl_ua, "useapi_flow")):
            row = conn.execute(
                "SELECT payload_json FROM kv_documents WHERE namespace = 'timelines' AND doc_key = ?",
                (tid,),
            ).fetchone()
            doc = json.loads(row["payload_json"])
            doc["flow_generator"] = stale_gen
            conn.execute(
                "UPDATE kv_documents SET payload_json = ? WHERE namespace = 'timelines' AND doc_key = ?",
                (json.dumps(doc), tid),
            )

    purged = provider_registry.purge_legacy_flowkit_providers()
    assert purged == 1
    assert provider_registry.get_provider_profile("custom_video_flow_kit") is None
    assert client.get(f"/api/studio/timelines/{tl_fk}").json()["timeline"]["flow_generator"] == "manual"
    assert client.get(f"/api/studio/timelines/{tl_ua}").json()["timeline"]["flow_generator"] == "manual"
    assert client.delete(f"/api/studio/providers/{keyless_id}").status_code == 200


def test_security_gates_csrf_headers_cli_and_production_failfast(
    gateway_env: tuple[TestClient, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    import sqlite3

    client, tmp_path = gateway_env

    # 1. Security headers, Cache-Control: no-store, + CSRF origin guard on public auth routes
    status_resp = client.get("/api/studio/auth/status")
    assert status_resp.status_code == 200
    assert status_resp.headers.get("cache-control") == "no-store"

    bad_login = client.post(
        "/api/studio/auth/login",
        headers={"Origin": "https://evil.example"},
        json={"username": _TEST_ADMIN_USER, "password": _TEST_ADMIN_PASS},
    )
    assert bad_login.status_code == 403
    assert bad_login.json()["code"] == "FORBIDDEN_ORIGIN"
    assert bad_login.headers["x-content-type-options"] == "nosniff"
    assert bad_login.headers["x-frame-options"] == "DENY"
    assert bad_login.headers["referrer-policy"] == "strict-origin-when-cross-origin"

    spoofed_host_login = client.post(
        "/api/studio/auth/login",
        headers={
            "Origin": "https://evil.example",
            "X-Forwarded-Host": "evil.example",
        },
        json={"username": _TEST_ADMIN_USER, "password": _TEST_ADMIN_PASS},
    )
    assert spoofed_host_login.status_code == 403
    assert spoofed_host_login.json()["code"] == "FORBIDDEN_ORIGIN"

    # Login with matching same-origin succeeds and is non-cacheable
    ok_login = client.post(
        "/api/studio/auth/login",
        headers={"Origin": "http://testserver"},
        json={"username": _TEST_ADMIN_USER, "password": _TEST_ADMIN_PASS},
    )
    assert ok_login.status_code == 200
    assert ok_login.headers.get("cache-control") == "no-store"

    # Cross-origin cookie mutation is rejected
    csrf_res = client.post(
        "/api/studio/auth/tokens",
        headers={"Origin": "https://evil.example"},
        json={"name": "Evil", "kind": "mcp"},
    )
    assert csrf_res.status_code == 403
    assert csrf_res.json()["code"] == "FORBIDDEN_ORIGIN"

    # Create a DB API token before forcing password change / 2FA gates
    user_tok = client.post("/api/studio/auth/tokens", json={"name": "Agent", "kind": "mcp"}).json()["raw_token"]

    # 2. Gateway role blocks host storage mutation and explorer open
    assert client.post("/api/studio/settings/storage", json={"path": str(tmp_path)}).status_code == 400
    assert client.post("/api/studio/settings/storage/open", json={}).status_code == 403

    # 3. PASSWORD_CHANGE_REQUIRED blocks /auth/tokens, /auth/totp/setup, and user API tokens
    with db.connect_db(write=True) as conn:
        conn.execute("UPDATE users SET must_change_password = 1 WHERE username = ?", (_TEST_ADMIN_USER,))
    assert client.post("/api/studio/auth/tokens", json={"name": "X", "kind": "mcp"}).status_code == 403
    assert (
        client.post("/api/studio/auth/totp/setup", json={"current_password": _TEST_ADMIN_PASS}).status_code
        == 403
    )
    assert (
        client.get("/api/studio/bootstrap", headers={"Authorization": f"Bearer {user_tok}"}).status_code
        == 403
    )
    assert client.get("/api/studio/auth/status").status_code == 200

    # Clear must_change_password; enable two_factor_required and verify user API token also blocked
    with db.connect_db(write=True) as conn:
        conn.execute(
            "UPDATE users SET must_change_password = 0, two_factor_required = 1, totp_enabled_at = NULL WHERE username = ?",
            (_TEST_ADMIN_USER,),
        )
    assert (
        client.get("/api/studio/bootstrap", headers={"Authorization": f"Bearer {user_tok}"}).status_code
        == 403
    )
    assert client.get("/api/studio/auth/security").status_code == 200

    # 4. auth_cli seed-admin --reset-password and reset-2fa revoke old sessions and bump token_version
    with db.connect_db(write=True) as conn:
        conn.execute("UPDATE users SET totp_enabled_at = 1700000000.0 WHERE username = ?", (_TEST_ADMIN_USER,))
    assert auth_cli.main(["reset-2fa", _TEST_ADMIN_USER]) == 0
    assert client.get("/api/studio/bootstrap").status_code == 401
    with db.connect_db(write=False) as conn:
        u = conn.execute("SELECT totp_enabled_at, token_version FROM users WHERE username = ?", (_TEST_ADMIN_USER,)).fetchone()
    assert u["totp_enabled_at"] is None
    assert int(u["token_version"]) == 2

    monkeypatch.setenv("STUDIO_ADMIN_PASSWORD", "RotatedTestPass!456")
    assert auth_cli.main(["seed-admin", "--reset-password"]) == 0
    assert _login_admin(client, password=_TEST_ADMIN_PASS).status_code == 401
    assert _login_admin(client, password="RotatedTestPass!456").status_code == 200

    # 5. STUDIO_MFA_JWT_SECRET binds MFA login JWT verification
    monkeypatch.setenv("STUDIO_MFA_JWT_SECRET", "secret-a-minimum-32-characters-long-12345")
    tok_a = security.issue_mfa_token("usr_1", 1)
    assert security.verify_mfa_token(tok_a)["sub"] == "usr_1"
    monkeypatch.setenv("STUDIO_MFA_JWT_SECRET", "secret-b-minimum-32-characters-long-67890")
    with pytest.raises(StudioHttpError) as exc_info:
        security.verify_mfa_token(tok_a)
    assert exc_info.value.status_code == 401

    # 6. Production startup fail-fast checks
    monkeypatch.setenv("STUDIO_ENV", "production")
    monkeypatch.setenv("STUDIO_CORS_ORIGINS", "https://mppmp.pegacorn.dev")
    monkeypatch.setenv("STUDIO_MASTER_KEY", "short")
    with pytest.raises(RuntimeError, match="STUDIO_MASTER_KEY"):
        create_studio_app(session_token="")

    monkeypatch.setenv("STUDIO_MASTER_KEY", "valid-production-master-key-32-chars-min")
    monkeypatch.setenv("STUDIO_CORS_ORIGINS", "*")
    with pytest.raises(RuntimeError, match="STUDIO_CORS_ORIGINS"):
        create_studio_app(session_token="")

    monkeypatch.setenv("STUDIO_CORS_ORIGINS", "https://mppmp.pegacorn.dev")
    monkeypatch.setenv("STUDIO_ENFORCE_2FA", "1")
    monkeypatch.delenv("MFA_SERVICE_URL", raising=False)
    monkeypatch.delenv("MFA_API_KEY", raising=False)
    with pytest.raises(RuntimeError, match="STUDIO_ENFORCE_2FA"):
        create_studio_app(session_token="")

    # 7. Legacy SQLite migration adds auth_sessions.token_version automatically
    legacy_db = tmp_path / "legacy.db"
    conn = sqlite3.connect(str(legacy_db))
    conn.execute(
        """
        CREATE TABLE auth_sessions (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL,
            token_hash TEXT UNIQUE NOT NULL,
            user_agent TEXT NOT NULL DEFAULT '',
            ip_address TEXT NOT NULL DEFAULT '',
            expires_at REAL NOT NULL,
            revoked_at REAL,
            created_at REAL NOT NULL,
            last_seen_at REAL NOT NULL
        )
        """
    )
    conn.commit()
    conn.close()
    db.ensure_schema(legacy_db)
    conn = sqlite3.connect(str(legacy_db))
    cols = {r[1] for r in conn.execute("PRAGMA table_info(auth_sessions)").fetchall()}
    conn.close()
    assert "token_version" in cols


def test_public_privacy_policy_endpoints(gateway_env: Path) -> None:
    """Ensure GET/HEAD /privacy and /privacy.html stay public even with auth required."""
    app = create_studio_app(session_token="")
    client = TestClient(app)

    for path in ("/privacy", "/privacy.html"):
        get_resp = client.get(path)
        assert get_resp.status_code == 200
        assert "text/html" in get_resp.headers.get("content-type", "")
        assert 'id="data-deletion"' in get_resp.text
        assert "MoneyPrinterProMaxPlus" in get_resp.text

        head_resp = client.head(path)
        assert head_resp.status_code == 200
        assert "text/html" in head_resp.headers.get("content-type", "")
        assert head_resp.content == b""

    assert client.get("/api/studio/bootstrap").status_code == 401
