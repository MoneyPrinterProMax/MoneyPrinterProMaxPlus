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
from studio.backend import db, mfa_client, provider_registry, r2_storage
from studio.backend.db_state import SqliteTaskState
from studio.backend.log_buffer import log_buffer
from studio.backend.routers.catalogs import clear_catalog_cache
from studio.backend.server import create_studio_app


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
    monkeypatch.delenv("STUDIO_ADMIN_USERNAME", raising=False)
    monkeypatch.delenv("STUDIO_ADMIN_PASSWORD", raising=False)
    monkeypatch.setenv("STUDIO_ENFORCE_2FA", "0")

    monkeypatch.setattr(config, "root_dir", str(tmp_path))
    monkeypatch.setattr(config, "config_file", str(tmp_config))

    saved_sections = {
        name: dict(getattr(config, name))
        for name in ("app", "azure", "elevenlabs", "whisper", "proxy", "diagnostics")
    }
    saved_cfg = copy.deepcopy(config._cfg)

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
    assert status["needs_setup"] is True
    assert status["authenticated"] is False

    # Setup owner sets session cookie cleanly
    setup_res = client.post(
        "/api/studio/auth/setup",
        json={"username": "owner", "password": "StrongPassword!123", "display_name": "Owner"},
    )
    assert setup_res.status_code == 200
    assert setup_res.json()["user"]["username"] == "owner"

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

    # Mandatory 2FA gate blocks bootstrap when enforce_2fa=1 until TOTP enabled
    monkeypatch.setenv("STUDIO_ENFORCE_2FA", "1")
    blocked = client.get("/api/studio/bootstrap")
    assert blocked.status_code == 403
    assert blocked.json()["code"] == "TWO_FACTOR_SETUP_REQUIRED"

    assert client.post("/api/studio/auth/totp/setup", json={"current_password": "StrongPassword!123"}).status_code == 200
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
        r = client.post("/api/studio/auth/login", json={"username": "owner", "password": "wrong"})
    assert r.status_code in (401, 429)
    locked = client.post("/api/studio/auth/login", json={"username": "owner", "password": "StrongPassword!123"})
    assert locked.status_code == 429
    assert locked.json()["code"] == "ACCOUNT_LOCKED"

    # Reset lockout in DB to verify TOTP login step-2 cleanly
    with db.connect_db(write=True) as conn:
        conn.execute("UPDATE users SET failed_attempts = 0, locked_until = NULL")

    step1 = client.post("/api/studio/auth/login", json={"username": "owner", "password": "StrongPassword!123"}).json()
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
    client.post("/api/studio/auth/setup", json={"username": "owner", "password": "StrongPassword!123"})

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
    client.post("/api/studio/auth/setup", json={"username": "owner", "password": "StrongPassword!123"})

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
    client.post("/api/studio/auth/setup", json={"username": "owner", "password": "StrongPassword!123"})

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


def test_flowkit_video_provider_status_and_generation_modes(
    gateway_env: tuple[TestClient, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    import base64

    client, tmp_path = gateway_env
    client.post("/api/studio/auth/setup", json={"username": "owner", "password": "StrongPassword!123"})

    fk_res = client.post(
        "/api/studio/providers",
        json={
            "category": "video",
            "label": "Flow Kit Local",
            "adapter": "flowkit",
            "config": {
                "base_url": "http://flowkit.test:8100",
                "model_family": "omni_flash",
            },
        },
    )
    assert fk_res.status_code == 200
    fk_id = fk_res.json()["provider"]["id"]

    gens = client.get("/api/studio/timelines/flow/generators").json()["generators"]
    fk_gen = next((g for g in gens if g["id"] == fk_id), None)
    assert fk_gen is not None
    assert fk_gen["configured"] is True
    assert fk_gen["supports_start_frame"] is True

    class _MockResp:
        def __init__(self, json_data: Any = None, content: bytes = b"", status_code: int = 200) -> None:
            self._json = json_data
            self._content = content
            self.status_code = status_code
            self.headers: dict[str, str] = {}
            self.text = ""

        def raise_for_status(self) -> None:
            if self.status_code >= 400:
                raise RuntimeError(f"HTTP {self.status_code}")

        def json(self) -> Any:
            return self._json

        def iter_content(self, chunk_size: int = 8192):
            yield self._content

    status_payload: dict[str, Any] = {
        "connected": True,
        "transport": "batch",
        "generation_throttle": {"cooldown_active": False, "cooldown_remaining_s": 0.0},
    }
    upload_calls: list[dict[str, Any]] = []
    submitted: list[tuple[str, dict[str, Any]]] = []
    poll_count = 0

    def _mock_get(url: str, **kw):
        if url == "http://flowkit.test:8100/api/flow/status":
            return _MockResp(status_payload)
        if url == "http://flowkit.test:8100/api/flow/media/m-wf-1":
            return _MockResp({"video": {"encodedVideo": base64.b64encode(b"r2v-mp4-bytes").decode("ascii")}})
        if url == "https://flow.cdn.test/clip.mp4":
            return _MockResp(content=b"first-last-mp4")
        if url == "https://flow.cdn.test/t2v.mp4":
            return _MockResp(content=b"t2v-mp4")
        raise AssertionError(f"Unexpected GET {url}")

    def _mock_post(url: str, **kw):
        nonlocal poll_count
        body = dict(kw.get("json") or {})
        if url == "http://flowkit.test:8100/api/flow/upload-image":
            upload_calls.append(body)
            idx = len(upload_calls)
            return _MockResp({"media_id": f"mid_img_{idx}", "project_id": "proj_sess_1"})
        if url == "http://flowkit.test:8100/api/flow/generate-video-refs":
            submitted.append(("refs", body))
            return _MockResp(
                {
                    "flowkitPolling": {
                        "workflows": [{"workflowId": "wf-1", "primaryMediaId": "m-wf-1"}],
                        "project_id": "proj_sess_1",
                    }
                }
            )
        if url == "http://flowkit.test:8100/api/flow/generate-video":
            submitted.append(("frames", body))
            return _MockResp({"operations": [{"name": "op-1"}]})
        if url == "http://flowkit.test:8100/api/flow/generate-video-omni-text":
            submitted.append(("text", body))
            return _MockResp({"operations": [{"name": "op-t2v"}]})
        if url == "http://flowkit.test:8100/api/flow/check-status":
            poll_count += 1
            if body.get("workflows"):
                return _MockResp({"workflows": [{"status": "MEDIA_GENERATION_STATUS_SUCCEEDED", "primaryMediaId": "m-wf-1"}]})
            op_name = (body.get("operations") or [{}])[0].get("name")
            if op_name == "op-1":
                if poll_count == 2:
                    return _MockResp({"operations": [{"done": False, "status": "MEDIA_GENERATION_STATUS_PENDING"}]})
                return _MockResp(
                    {"operations": [{"done": True, "media": [{"mediaGenerationId": "m-op-1", "video": {"fifeUrl": "https://flow.cdn.test/clip.mp4"}}]}]}
                )
            return _MockResp(
                {"operations": [{"done": True, "media": [{"mediaGenerationId": "m-t2v", "video": {"fifeUrl": "https://flow.cdn.test/t2v.mp4"}}]}]}
            )
        raise AssertionError(f"Unexpected POST {url}")

    monkeypatch.setattr(provider_registry.requests, "get", _mock_get)
    monkeypatch.setattr(provider_registry.requests, "post", _mock_post)
    monkeypatch.setattr(provider_registry.time, "sleep", lambda _sec: None)
    provider_registry._FLOWKIT_MEDIA_CACHE.clear()
    provider_registry._FLOWKIT_LAST_SUBMIT_TS.clear()

    # Read-only status checks (healthy vs cooldown)
    ok_res = client.post(f"/api/studio/providers/{fk_id}/test")
    assert ok_res.status_code == 200
    assert ok_res.json()["ok"] is True

    status_payload["generation_throttle"] = {"cooldown_active": True, "cooldown_remaining_s": 120.0}
    cool_res = client.post(f"/api/studio/providers/{fk_id}/test")
    assert cool_res.status_code == 200
    assert cool_res.json()["ok"] is False

    img1 = tmp_path / "ref1.png"
    img2 = tmp_path / "ref2.png"
    img1.write_bytes(b"png-bytes-1")
    img2.write_bytes(b"png-bytes-2")

    # Mode A: Multi-ingredient R2V
    out_r2v = tmp_path / "r2v.mp4"
    provider_registry.run_custom_video_provider(
        fk_id,
        prompt="room cleaning @nhahoang",
        duration_sec=8,
        aspect="9:16",
        resolution="720p",
        start_image=img1,
        reference_images=[img1, img2],
        use_frame_conditioning=False,
        scene_id="scene_s01",
        dest_path=out_r2v,
    )
    assert out_r2v.read_bytes() == b"r2v-mp4-bytes"
    assert len(upload_calls) == 2
    assert submitted[0][0] == "refs"
    assert submitted[0][1]["reference_media_ids"] == ["mid_img_1", "mid_img_2"]

    # Mode B: Frame-conditioned First + Last (reuses SHA-256 upload cache)
    out_frames = tmp_path / "frames.mp4"
    provider_registry.run_custom_video_provider(
        fk_id,
        prompt="continue smoothly",
        duration_sec=6,
        aspect="16:9",
        resolution="720p",
        start_image=img1,
        end_image=img2,
        use_frame_conditioning=True,
        scene_id="scene_s02",
        dest_path=out_frames,
    )
    assert out_frames.read_bytes() == b"first-last-mp4"
    assert len(upload_calls) == 2
    assert submitted[1][0] == "frames"
    assert submitted[1][1]["start_image_media_id"] == "mid_img_1"
    assert submitted[1][1]["end_image_media_id"] == "mid_img_2"
    assert submitted[1][1]["aspect_ratio"] == "VIDEO_ASPECT_RATIO_LANDSCAPE"

    # Mode C: Text-to-Video fallback when no images attached
    out_t2v = tmp_path / "t2v.mp4"
    provider_registry.run_custom_video_provider(
        fk_id,
        prompt="cinematic aerial villa",
        duration_sec=10,
        aspect="9:16",
        resolution="720p",
        start_image=None,
        reference_images=[],
        use_frame_conditioning=False,
        scene_id="scene_s03",
        dest_path=out_t2v,
    )
    assert out_t2v.read_bytes() == b"t2v-mp4"
    assert submitted[2][0] == "text"
    assert submitted[2][1]["duration_s"] == 10

    # Upload HTTP 502 must surface Flow Kit JSON `detail` and browser-tab hint on CAPTCHA_FAILED
    img3 = tmp_path / "ref3.png"
    img3.write_bytes(b"png-bytes-3")

    def _mock_post_502(url: str, **kw):
        if url == "http://flowkit.test:8100/api/flow/upload-image":
            return _MockResp(
                {"detail": "FlowBatchError: maseQ: CAPTCHA_FAILED: CONTENT_TIMEOUT"},
                status_code=502,
            )
        return _mock_post(url, **kw)

    monkeypatch.setattr(provider_registry.requests, "post", _mock_post_502)
    with pytest.raises(provider_registry.StudioHttpError) as err_info:
        provider_registry.run_custom_video_provider(
            fk_id,
            prompt="room closeup",
            duration_sec=5,
            aspect="9:16",
            resolution="720p",
            start_image=img3,
            reference_images=[img3],
            use_frame_conditioning=False,
            scene_id="scene_s04",
            dest_path=tmp_path / "fail.mp4",
        )
    assert err_info.value.code == "FLOWKIT_UPLOAD_FAILED"
    assert "CAPTCHA_FAILED: CONTENT_TIMEOUT" in err_info.value.message
    assert "flow.google.com" in err_info.value.message

    assert client.delete(f"/api/studio/providers/{fk_id}").status_code == 200
