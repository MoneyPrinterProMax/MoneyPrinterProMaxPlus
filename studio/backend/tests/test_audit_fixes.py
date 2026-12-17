"""Focused regression tests for the 17 Web/Backend/MCP audit fixes."""

from __future__ import annotations

import copy
import io
import time
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app.config import config
from app.models import const as app_const
from app.services import state as sm
from app.utils import utils
from studio.backend import (
    cloud_concat,
    db,
    db_state,
    export_bundle,
    project_store,
    provider_registry,
    r2_storage,
    social_publishers,
    social_store,
    timeline_renderer,
    timeline_store,
)
from studio.backend.db_state import SqliteTaskState
from studio.backend.errors import StudioHttpError
from studio.backend.log_buffer import log_buffer
from studio.backend.routers.catalogs import clear_catalog_cache
from studio.backend.server import create_studio_app

_ADMIN_USER = "admin"
_ADMIN_PASS = "StrongAuditPass!123"


class _FakeR2:
    def __init__(self) -> None:
        self.objects: dict[str, bytes] = {}
        self.deleted: list[str] = []

    def generate_presigned_url(
        self,
        ClientMethod: str,
        Params: dict[str, Any] | None = None,
        ExpiresIn: int = 3600,
    ) -> str:
        key = (Params or {}).get("Key", "")
        op = "put" if ClientMethod == "put_object" else "get"
        return f"https://r2.example.test/{op}/{key}?exp={ExpiresIn}"

    def head_object(self, Bucket: str, Key: str) -> dict[str, Any]:
        if Key not in self.objects:
            raise FileNotFoundError(Key)
        return {"ContentLength": len(self.objects[Key])}

    def upload_file(self, Filename: str, Bucket: str, Key: str, ExtraArgs: Any = None) -> None:
        self.objects[Key] = Path(Filename).read_bytes()

    def download_file(self, Bucket: str, Key: str, Filename: str) -> None:
        if Key not in self.objects:
            from botocore.exceptions import ClientError

            raise ClientError({"Error": {"Code": "404", "Message": "Not Found"}}, "GetObject")
        Path(Filename).parent.mkdir(parents=True, exist_ok=True)
        Path(Filename).write_bytes(self.objects[Key])

    def delete_object(self, Bucket: str, Key: str) -> dict[str, Any]:
        self.deleted.append(Key)
        self.objects.pop(Key, None)
        return {}


@pytest.fixture()
def audit_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    tmp_config = tmp_path / "config.toml"
    tmp_config.write_text("", encoding="utf-8")

    monkeypatch.setenv("MPT_HOME", str(tmp_path))
    monkeypatch.setenv("STUDIO_DB_PATH", str(tmp_path / "studio.db"))
    monkeypatch.setenv("STUDIO_ROLE", "gateway")
    monkeypatch.setenv("STUDIO_REQUIRE_AUTH", "1")
    monkeypatch.setenv("STUDIO_MFA_JWT_SECRET", "audit-jwt-secret-key-32bytes-minimum-123456")
    monkeypatch.setenv("STUDIO_MASTER_KEY", "audit-master-key-32bytes-minimum-123456")
    monkeypatch.setenv("STUDIO_ADMIN_USERNAME", _ADMIN_USER)
    monkeypatch.setenv("STUDIO_ADMIN_PASSWORD", _ADMIN_PASS)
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
            assert (
                client.post(
                    "/api/studio/auth/login",
                    json={"username": _ADMIN_USER, "password": _ADMIN_PASS},
                ).status_code
                == 200
            )
            yield client, tmp_path
    finally:
        for name, values in saved_sections.items():
            getattr(config, name).clear()
            getattr(config, name).update(values)
        config._cfg.clear()
        config._cfg.update(saved_cfg)
        db.reset_db_cache()
        clear_catalog_cache()


def _png_bytes(color: tuple[int, int, int] = (40, 120, 200)) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (64, 64), color).save(buf, format="PNG")
    return buf.getvalue()


def test_gateway_asmr_routing_uses_full_renderer_for_speed_or_volume(
    audit_env: tuple[TestClient, Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client, _ = audit_env
    calls: list[str] = []

    monkeypatch.setattr(
        cloud_concat,
        "start_cloud_fast_concat",
        lambda tid, **_kw: calls.append("cloud") or {"render_target": "cloud_fast", "task_id": "t-c"},
    )
    monkeypatch.setattr(
        timeline_renderer,
        "start_timeline_render",
        lambda tid, **_kw: calls.append("full") or {"render_target": "full", "task_id": "t-f"},
    )

    tl_plain = client.post("/api/studio/timelines", json={"name": "Plain"}).json()["timeline"]["id"]
    timeline_store.update_timeline(
        tl_plain,
        {
            "v1_clips": [
                {
                    "id": "c1",
                    "source_type": "flow_inbox",
                    "filename": "S01.mp4",
                    "media_kind": "video",
                    "speed": 1.0,
                    "volume": 1.0,
                    "transition_in": "none",
                }
            ]
        },
    )
    assert client.post(f"/api/studio/timelines/{tl_plain}/render", json={"render_target": "auto"}).status_code == 200
    assert calls[-1] == "cloud"

    tl_speed = client.post("/api/studio/timelines", json={"name": "ASMR"}).json()["timeline"]["id"]
    timeline_store.update_timeline(
        tl_speed,
        {
            "v1_clips": [
                {
                    "id": "c1",
                    "source_type": "flow_inbox",
                    "filename": "S01.mp4",
                    "media_kind": "video",
                    "speed": 1.75,
                    "volume": 0.0,
                    "transition_in": "none",
                }
            ]
        },
    )
    assert client.post(f"/api/studio/timelines/{tl_speed}/render", json={"render_target": "auto"}).status_code == 200
    assert calls[-1] == "full"


def test_r2_download_serves_same_origin_attachment_while_stream_redirects(
    audit_env: tuple[TestClient, Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client, _ = audit_env
    fake_r2 = _FakeR2()
    monkeypatch.setenv("R2_ACCOUNT_ID", "acc-test")
    monkeypatch.setenv("R2_BUCKET_NAME", "bucket-test")
    monkeypatch.setenv("R2_ACCESS_KEY_ID", "ak")
    monkeypatch.setenv("R2_SECRET_ACCESS_KEY", "sk")
    monkeypatch.setattr(r2_storage, "get_s3_client", lambda: fake_r2)

    img_bytes = _png_bytes()
    ing_key = "ingredients/ing_demo/demo.png"
    tl_key = "timelines/tl_demo/media/clip.mp4"
    task_key = "tasks/task_demo/final-1.mp4"
    fake_r2.objects[ing_key] = img_bytes
    fake_r2.objects[tl_key] = b"timeline-mp4"
    fake_r2.objects[task_key] = b"task-mp4"
    r2_storage.record_media_object(
        r2_key=ing_key, category="ingredient", entity_id="ing_demo", filename="demo.png", storage_backend="r2"
    )
    r2_storage.record_media_object(
        r2_key=tl_key, category="timeline", entity_id="tl_demo", filename="clip.mp4", storage_backend="r2"
    )
    r2_storage.record_media_object(
        r2_key=task_key, category="task", entity_id="task_demo", filename="final-1.mp4", storage_backend="r2"
    )

    # Cold non-download reads redirect 307 to R2 presigned URL.
    r_ing_stream = client.get("/api/studio/ingredients/media/ing_demo/demo.png", follow_redirects=False)
    assert r_ing_stream.status_code == 307
    r_tl_stream = client.get("/api/studio/timelines/media/tl_demo/media/clip.mp4", follow_redirects=False)
    assert r_tl_stream.status_code == 307
    r_task_stream = client.get("/tasks/task_demo/final-1.mp4", follow_redirects=False)
    assert r_task_stream.status_code == 307

    # Download reads hydrate locally and return 200 attachment without cross-origin 307.
    r_ing_dl = client.get("/api/studio/ingredients/media/ing_demo/demo.png?download=1", follow_redirects=False)
    assert r_ing_dl.status_code == 200
    assert "attachment" in r_ing_dl.headers.get("content-disposition", "")
    assert r_ing_dl.content == img_bytes

    r_tl_dl = client.get("/api/studio/timelines/media/tl_demo/media/clip.mp4?download=1", follow_redirects=False)
    assert r_tl_dl.status_code == 200
    assert "attachment" in r_tl_dl.headers.get("content-disposition", "")
    assert r_tl_dl.content == b"timeline-mp4"

    r_task_dl = client.get("/api/v1/download/task_demo/final-1.mp4", follow_redirects=False)
    assert r_task_dl.status_code == 200
    assert "attachment" in r_task_dl.headers.get("content-disposition", "")
    assert r_task_dl.content == b"task-mp4"


def test_storage_r2_presign_commit_prefix_guard_and_tag_rename_cleanup(
    audit_env: tuple[TestClient, Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client, _ = audit_env
    fake_r2 = _FakeR2()
    monkeypatch.setenv("R2_ACCOUNT_ID", "acc-test")
    monkeypatch.setenv("R2_BUCKET_NAME", "bucket-test")
    monkeypatch.setenv("R2_ACCESS_KEY_ID", "ak")
    monkeypatch.setenv("R2_SECRET_ACCESS_KEY", "sk")
    monkeypatch.setattr(r2_storage, "get_s3_client", lambda: fake_r2)

    ing = project_store.create_ingredient({"name": "Old House", "tag": "nha_cu", "kind": "location"})
    iid = ing["id"]

    # Presign sanitizes traversal segments.
    presign = client.post(
        "/api/studio/storage/presign-upload",
        json={"category": "ingredient", "entity_id": iid, "filename": "../../raw photo!.png", "content_type": "image/png"},
    )
    assert presign.status_code == 200
    raw_key = presign.json()["r2_key"]
    assert raw_key.startswith(f"ingredients/{iid}/")
    assert ".." not in raw_key

    # Commit rejects mismatched entity prefix.
    bad_commit = client.post(
        "/api/studio/storage/commit-upload",
        json={"r2_key": "ingredients/other_ing/x.png", "category": "ingredient", "entity_id": iid},
    )
    assert bad_commit.status_code == 400
    assert bad_commit.json()["code"] == "INVALID_R2_KEY"

    # Valid ingredient commit renames to canonical tag and deletes raw key from R2.
    fake_r2.objects[raw_key] = _png_bytes((100, 180, 90))
    ok_commit = client.post(
        "/api/studio/storage/commit-upload",
        json={"r2_key": raw_key, "category": "ingredient", "entity_id": iid, "filename": "raw photo.png"},
    )
    assert ok_commit.status_code == 200
    assert ok_commit.json()["r2_key"] == f"ingredients/{iid}/nha_cu.png"
    assert raw_key in fake_r2.deleted
    assert f"ingredients/{iid}/nha_cu.png" in fake_r2.objects

    # Tag rename uploads new canonical key and deletes old canonical key on R2.
    renamed = project_store.update_ingredient(iid, {"tag": "nha_moi"})
    assert renamed["tag"] == "nha_moi"
    assert f"ingredients/{iid}/nha_moi.png" in fake_r2.objects
    assert f"ingredients/{iid}/nha_cu.png" in fake_r2.deleted

    # Uploading a 2nd asset with the same filename as primary must never delete or overwrite primary.
    presign_dup = client.post(
        "/api/studio/storage/presign-upload",
        json={"category": "ingredient", "entity_id": iid, "filename": "nha_moi.png", "content_type": "image/png"},
    )
    assert presign_dup.status_code == 200
    dup_raw_key = presign_dup.json()["r2_key"]
    assert dup_raw_key != f"ingredients/{iid}/nha_moi.png"
    fake_r2.objects[dup_raw_key] = _png_bytes((20, 90, 200))
    ok_dup = client.post(
        "/api/studio/storage/commit-upload",
        json={
            "r2_key": dup_raw_key,
            "category": "ingredient",
            "entity_id": iid,
            "filename": "nha_moi.png",
            "stage_label": "sau_don",
            "make_primary": False,
        },
    )
    assert ok_dup.status_code == 200
    assert f"ingredients/{iid}/nha_moi.png" in fake_r2.objects
    assert f"ingredients/{iid}/nha_moi_sau_don.png" in fake_r2.objects
    assert dup_raw_key in fake_r2.deleted
    assert r2_storage.local_path_for_key(f"ingredients/{iid}/nha_moi.png").is_file()

    # Flow inbox presign onto slot 2 reserves S02_take01_ even when filename contains Scene_1, and delete_timeline cleans R2.
    tl_res = client.post("/api/studio/timelines", json={"name": "Slot Reserve Test"})
    assert tl_res.status_code == 200
    tl_id = tl_res.json()["timeline"]["id"]
    tl_presign = client.post(
        "/api/studio/storage/presign-upload",
        json={
            "category": "timeline",
            "entity_id": tl_id,
            "bucket": "inbox",
            "filename": "Scene_1_clip.mp4",
            "content_type": "video/mp4",
            "slot_index": 2,
        },
    )
    assert tl_presign.status_code == 200
    tl_pdata = tl_presign.json()
    assert tl_pdata["filename"].startswith("S02_take01_")
    fake_r2.objects[tl_pdata["r2_key"]] = b"fake-video"
    tl_commit = client.post(
        "/api/studio/storage/commit-upload",
        json={
            "r2_key": tl_pdata["r2_key"],
            "category": "timeline",
            "entity_id": tl_id,
            "filename": tl_pdata["filename"],
            "content_type": "video/mp4",
            "slot_index": 2,
            "auto_sync": False,
        },
    )
    assert tl_commit.status_code == 200
    assert client.delete(f"/api/studio/timelines/{tl_id}").status_code == 200
    assert tl_pdata["r2_key"] in fake_r2.deleted

    # Material commit pulls BGM file locally.
    mat_key = "materials/bgm/calm_track.mp3"
    fake_r2.objects[mat_key] = b"fake-mp3"
    mat_commit = client.post(
        "/api/studio/storage/commit-upload",
        json={"r2_key": mat_key, "category": "material", "entity_id": "bgm", "filename": "calm_track.mp3"},
    )
    assert mat_commit.status_code == 200
    assert r2_storage.local_path_for_key(mat_key).read_bytes() == b"fake-mp3"


def test_mcp_scope_bans_and_settings_allowlist(audit_env: tuple[TestClient, Path]) -> None:
    client, _ = audit_env
    tok_res = client.post("/api/studio/auth/tokens", json={"name": "audit-mcp", "kind": "mcp"})
    assert tok_res.status_code == 200
    mcp_headers = {"Authorization": f"Bearer {tok_res.json()['raw_token']}"}

    assert client.patch("/api/studio/settings", headers=mcp_headers, json={"sections": {"ui": {"font_size": 44}}}).status_code == 403
    assert client.post("/api/studio/providers", headers=mcp_headers, json={"category": "video", "label": "x", "adapter": "sync_json", "config": {}}).status_code == 403
    assert client.post("/api/studio/tasks/t1/publish", headers=mcp_headers, json={"platforms": ["youtube"], "title": "x", "description": "x"}).status_code == 403

    # Allowlisted non-secret key succeeds while non-allowlisted keys fail closed.
    assert client.patch("/api/studio/settings/non-secret", headers=mcp_headers, json={"sections": {"ui": {"font_size": 52}}}).status_code == 200
    for bad in ({"app": {"upload_post_enabled": True}}, {"app": {"ffmpeg_path": "/bin/sh"}}):
        r = client.patch("/api/studio/settings/non-secret", headers=mcp_headers, json={"sections": bad})
        assert r.status_code == 403


def test_ssrf_guard_and_cross_host_redirect_auth_strip(monkeypatch: pytest.MonkeyPatch) -> None:
    with pytest.raises(StudioHttpError):
        provider_registry._validate_outbound_url("http://169.254.169.254/latest/meta-data", untrusted_hop=True)

    seen_headers: list[dict[str, str]] = []

    class _Resp:
        def __init__(self, status_code: int, headers: dict[str, str]) -> None:
            self.status_code = status_code
            self.headers = headers

        def raise_for_status(self) -> None:
            return None

        def close(self) -> None:
            return None

    def _fake_get(url: str, headers: dict[str, str] | None = None, **kw: Any):
        seen_headers.append(dict(headers or {}))
        if "first.example.com" in url:
            return _Resp(302, {"Location": "https://cdn.other.example/file.mp4"})
        return _Resp(200, {})

    monkeypatch.setattr(provider_registry.requests, "get", _fake_get)
    provider_registry._safe_get_response(
        "https://first.example.com/start",
        headers={"Authorization": "Bearer secret-key", "Accept": "*/*"},
        untrusted_hop=True,
    )
    assert len(seen_headers) == 2
    assert seen_headers[0].get("Authorization") == "Bearer secret-key"
    assert "Authorization" not in seen_headers[1]

    # poll_url_template is validated at config save time.
    with pytest.raises(StudioHttpError) as bad_poll:
        provider_registry._sanitize_provider_config(
            "video",
            "async_rest_poll",
            {
                "submit_url": "https://vid.example.com/jobs",
                "poll_url_template": "http://169.254.169.254/latest/{{job_id}}",
            },
        )
    assert bad_poll.value.code == "INVALID_PROVIDER_URL"

    # _safe_post_response disables redirects and rejects 3xx responses.
    post_flags: list[bool] = []

    def _fake_post(url: str, *, allow_redirects: bool = True, **kw: Any):
        post_flags.append(allow_redirects)
        return _Resp(307, {"Location": "http://127.0.0.1:23262/internal"})

    monkeypatch.setattr(provider_registry.requests, "post", _fake_post)
    with pytest.raises(StudioHttpError) as bad_redirect:
        provider_registry._safe_post_response(
            "https://vid.example.com/jobs",
            json_body={"prompt": "test"},
            headers={"Authorization": "Bearer secret"},
        )
    assert post_flags == [False]
    assert bad_redirect.value.code == "CUSTOM_PROVIDER_REDIRECT"


def test_social_publish_preserves_task_state_skips_prior_success_and_vi_hashtags(
    audit_env: tuple[TestClient, Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _, tmp_path = audit_env
    assert export_bundle._clean_hashtags(["#cảitạo", "#đẹp_nhà"], platform="youtube") == [
        "caitao",
        "dep_nha",
        "shorts",
    ]

    assert isinstance(sm.state, SqliteTaskState)
    video_path = Path(utils.task_dir()) / "pub-t1" / "final-1.mp4"
    video_path.parent.mkdir(parents=True, exist_ok=True)
    video_path.write_bytes(b"mp4-content")
    sm.state.update_task(
        "pub-t1",
        state=app_const.TASK_STATE_COMPLETE,
        progress=100,
        videos=[str(video_path)],
        combined_videos=[str(video_path)],
        cross_post_results=[{"platform": "youtube", "success": True, "url": "https://youtu.be/done1"}],
    )
    social_store.save_youtube_tokens(
        access_token="tok-yt",
        refresh_token="ref-yt",
        expires_at=time.time() + 3600,
        channel_id="ch1",
        channel_title="Demo",
    )
    social_store.save_facebook_connection(
        app_id="app1",
        app_secret="sec1",
        pages=[{"id": "pg1", "name": "Demo Page", "access_token": "tok-fb"}],
        default_page_id="pg1",
        default_mode="reels",
    )

    called: list[str] = []
    monkeypatch.setattr(
        social_publishers,
        "upload_to_youtube",
        lambda *a, **kw: called.append("youtube") or {"platform": "youtube", "success": True},
    )
    monkeypatch.setattr(
        social_publishers,
        "upload_to_facebook",
        lambda *a, **kw: called.append("facebook") or {"platform": "facebook", "success": True, "url": "https://fb.watch/1"},
    )

    social_publishers.schedule_task_publish(
        "pub-t1",
        platforms=["youtube", "facebook"],
        title="Demo",
        description="Desc",
    )
    future = social_publishers._active_publishes.get("pub-t1")
    if future is not None:
        future.result(timeout=10)

    final_task = sm.state.get_task("pub-t1")
    assert final_task is not None
    assert final_task["state"] == app_const.TASK_STATE_COMPLETE
    assert final_task["progress"] == 100
    assert called == ["facebook"]
    by_plat = {r["platform"]: r for r in final_task["cross_post_results"]}
    assert by_plat["youtube"]["url"] == "https://youtu.be/done1"
    assert by_plat["facebook"]["success"] is True


def test_worker_stale_lease_reaping_retry_cap_and_ownership_fencing(
    audit_env: tuple[TestClient, Path],
) -> None:
    client, _ = audit_env
    tl = client.post("/api/studio/timelines", json={"name": "Lease Test"}).json()["timeline"]
    tid = tl["id"]
    client.patch(
        f"/api/studio/timelines/{tid}",
        json={
            "v1_clips": [
                {
                    "id": "c1",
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
    queued = client.post(
        f"/api/studio/timelines/{tid}/render",
        json={"render_target": "windows_worker"},
    )
    assert queued.status_code == 200
    job_id = queued.json()["job_id"]
    task_id = queued.json()["task_id"]

    def _backdate_lease(worker_id: str) -> None:
        stale = time.time() - 305.0
        with db.connect_db(write=True) as conn:
            conn.execute("UPDATE worker_jobs SET claimed_at = ? WHERE job_id = ?", (stale, job_id))
            conn.execute(
                "UPDATE worker_nodes SET last_heartbeat_at = ? WHERE worker_id = ?",
                (stale, worker_id),
            )

    claim_a = client.post("/api/studio/worker/jobs/claim", json={"worker_id": "worker-a"}).json()
    assert claim_a["job"]["job_id"] == job_id

    # 1st expiry: re-queued and claimed by worker-b; stale worker-a fenced with 409.
    _backdate_lease("worker-a")
    claim_b = client.post("/api/studio/worker/jobs/claim", json={"worker_id": "worker-b"}).json()
    assert claim_b["job"]["job_id"] == job_id
    prog_a = client.post(
        f"/api/studio/worker/jobs/{job_id}/progress",
        json={"worker_id": "worker-a", "progress": 50, "logs": []},
    )
    assert prog_a.status_code == 409
    assert prog_a.json()["code"] == "WORKER_JOB_NOT_OWNED"
    comp_a = client.post(
        f"/api/studio/worker/jobs/{job_id}/complete",
        json={"worker_id": "worker-a", "success": True, "output_r2_keys": []},
    )
    assert comp_a.status_code == 409
    assert comp_a.json()["code"] == "WORKER_JOB_NOT_OWNED"

    # 2nd expiry (_retries == 2): still re-queued and claimed.
    _backdate_lease("worker-b")
    claim_c = client.post("/api/studio/worker/jobs/claim", json={"worker_id": "worker-c"}).json()
    assert claim_c["job"]["job_id"] == job_id

    # 3rd expiry (_retries == 3 > _MAX_WORKER_RETRIES): marked failed and task set to -1.
    _backdate_lease("worker-c")
    claim_none = client.post("/api/studio/worker/jobs/claim", json={"worker_id": "worker-d"}).json()
    assert claim_none["job"] is None
    with db.connect_db(write=False) as conn:
        row = conn.execute("SELECT status FROM worker_jobs WHERE job_id = ?", (job_id,)).fetchone()
    assert row is not None and row["status"] == "failed"
    final_task = sm.state.get_task(task_id)
    assert final_task is not None and final_task["state"] == -1


def test_reconcile_interrupted_tasks_marks_orphans_failed_and_preserves_worker_jobs(
    audit_env: tuple[TestClient, Path],
) -> None:
    client, _ = audit_env
    sm.state.update_task("orphan-inproc-1", state=app_const.TASK_STATE_PROCESSING, progress=80)
    sm.state.update_task("worker-queued-1", state=app_const.TASK_STATE_PROCESSING, progress=5)
    sm.state.update_task("done-1", state=app_const.TASK_STATE_COMPLETE, progress=100)
    now = time.time()
    with db.connect_db(write=True) as conn:
        conn.execute(
            """
            INSERT INTO worker_jobs (job_id, job_type, task_id, status, payload_json, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            ("job-q-1", "timeline_render", "worker-queued-1", "queued", "{}", now),
        )

    recovered = db_state.reconcile_interrupted_tasks()
    assert recovered == ["orphan-inproc-1"]

    orphan = sm.state.get_task("orphan-inproc-1")
    assert orphan is not None
    assert orphan["state"] == app_const.TASK_STATE_FAILED
    assert orphan["failed_stage"] == "interrupted"
    assert orphan["error"]

    deleted = client.delete("/api/v1/tasks/orphan-inproc-1")
    assert deleted.status_code == 200
    assert sm.state.get_task("orphan-inproc-1") is None

    worker_task = sm.state.get_task("worker-queued-1")
    done_task = sm.state.get_task("done-1")
    assert worker_task is not None and worker_task["state"] == app_const.TASK_STATE_PROCESSING
    assert done_task is not None and done_task["state"] == app_const.TASK_STATE_COMPLETE


def test_worker_and_mcp_scopes_and_r2_output_key_validation(audit_env, monkeypatch: pytest.MonkeyPatch):
    client, _tmp = audit_env
    fake_r2 = _FakeR2()
    monkeypatch.setenv("R2_BUCKET_NAME", "mppmp-test")
    monkeypatch.setenv("R2_ENDPOINT_URL", "https://r2.example.test")
    monkeypatch.setenv("R2_ACCESS_KEY_ID", "ak")
    monkeypatch.setenv("R2_SECRET_ACCESS_KEY", "sk")
    monkeypatch.setattr(r2_storage, "get_s3_client", lambda: fake_r2)
    assert r2_storage.is_r2_enabled() is True

    config.app["openai_api_key"] = "sk-secret-12345678"
    wrk_tok = client.post("/api/studio/auth/tokens", json={"name": "wrk", "kind": "worker"}).json()["raw_token"]
    mcp_tok = client.post("/api/studio/auth/tokens", json={"name": "mcp", "kind": "mcp"}).json()["raw_token"]
    wrk_h = {"Authorization": f"Bearer {wrk_tok}"}
    mcp_h = {"Authorization": f"Bearer {mcp_tok}"}

    assert client.get("/api/studio/projects", headers=wrk_h).status_code == 200
    assert client.delete("/api/studio/timelines/tl_nope", headers=wrk_h).status_code == 403
    assert client.post("/api/studio/timelines/tl_nope/flow/generate", headers=wrk_h, json={}).status_code == 403

    assert client.get("/api/studio/worker/status", headers=mcp_h).status_code == 403
    assert client.get("/api/studio/providers", headers=mcp_h).status_code == 403
    assert client.post("/api/studio/settings/test-llm", headers=mcp_h, json={}).status_code == 403

    mcp_settings = client.get("/api/studio/settings", headers=mcp_h)
    assert mcp_settings.status_code == 200
    body = mcp_settings.json()
    assert body["config_file"] == ""
    assert body["storage"]["active_directory"] == ""
    assert body["secrets"]["app"]["openai_api_key"]["masked"] == "***"

    assert r2_storage.presign_read_url("db/studio.db") is None

    # Create a queued worker job, claim it, and verify foreign output_r2_keys are blocked.
    with db.connect_db(write=True) as conn:
        conn.execute(
            """
            INSERT INTO worker_jobs (job_id, job_type, task_id, timeline_id, status, payload_json, created_at)
            VALUES ('job-scope-1', 'timeline_render', 'task-scope-1', 'tl-scope-1', 'queued', '{}', ?)
            """,
            (time.time(),),
        )
    claim = client.post("/api/studio/worker/jobs/claim", headers=wrk_h, json={"worker_id": "rx-1"})
    assert claim.status_code == 200
    bad_done = client.post(
        "/api/studio/worker/jobs/job-scope-1/complete",
        headers=wrk_h,
        json={"worker_id": "rx-1", "success": True, "output_r2_keys": ["ingredients/ing1/photo.png"]},
    )
    assert bad_done.status_code == 403
    assert bad_done.json()["code"] == "INVALID_WORKER_OUTPUT_KEY"

    empty_done = client.post(
        "/api/studio/worker/jobs/job-scope-1/complete",
        headers=wrk_h,
        json={"worker_id": "rx-1", "success": True, "output_r2_keys": []},
    )
    assert empty_done.status_code == 400
    assert empty_done.json()["code"] == "WORKER_MISSING_VIDEO_OUTPUT"


def test_remote_settings_blocks_cli_path_and_ssrf_and_openapi_auth(audit_env, monkeypatch: pytest.MonkeyPatch):
    client, _tmp = audit_env
    monkeypatch.setenv("STUDIO_ENV", "production")
    monkeypatch.delenv("STUDIO_ALLOW_PRIVATE_PROVIDERS", raising=False)

    r_cli = client.patch(
        "/api/studio/settings",
        json={"sections": {"app": {"claude_code_cli_path": "/bin/sh"}}},
    )
    assert r_cli.status_code == 403
    assert r_cli.json()["code"] == "REMOTE_PATH_FORBIDDEN"

    r_ssrf = client.patch(
        "/api/studio/settings",
        json={"sections": {"app": {"openai_base_url": "http://127.0.0.1:23242/v1"}}},
    )
    assert r_ssrf.status_code == 400
    assert r_ssrf.json()["code"] == "INVALID_PROVIDER_URL"

    client.post("/api/studio/auth/logout")
    assert client.get("/openapi.json").status_code == 401


def test_per_ip_login_lockout_and_rightmost_xff(audit_env):
    from studio.backend.routers import auth as auth_router

    client, _tmp = audit_env
    auth_router._clear_user_throttle_entries(_ADMIN_USER)
    client.post("/api/studio/auth/logout")

    for _ in range(5):
        res = client.post(
            "/api/studio/auth/login",
            headers={"X-Forwarded-For": "203.0.113.10"},
            json={"username": _ADMIN_USER, "password": "wrong-password"},
        )
        assert res.status_code == 401

    locked = client.post(
        "/api/studio/auth/login",
        headers={"X-Forwarded-For": "203.0.113.10"},
        json={"username": _ADMIN_USER, "password": _ADMIN_PASS},
    )
    assert locked.status_code == 429
    assert locked.json()["code"] == "ACCOUNT_LOCKED"

    # Spoofed leftmost X-Forwarded-For must still resolve to rightmost proxy-appended IP.
    spoofed = client.post(
        "/api/studio/auth/login",
        headers={"X-Forwarded-For": "198.51.100.20, 203.0.113.10"},
        json={"username": _ADMIN_USER, "password": _ADMIN_PASS},
    )
    assert spoofed.status_code == 429

    # Legitimate owner on another IP is NOT locked out.
    owner_ok = client.post(
        "/api/studio/auth/login",
        headers={"X-Forwarded-For": "198.51.100.20"},
        json={"username": _ADMIN_USER, "password": _ADMIN_PASS},
    )
    assert owner_ok.status_code == 200
    auth_router._clear_user_throttle_entries(_ADMIN_USER)


def test_thumbnail_video_frame_extract_signature(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    from studio.backend import continuity

    fake_video = tmp_path / "scene.mp4"
    fake_video.write_bytes(b"fake")
    captured: list[dict[str, Any]] = []

    monkeypatch.setattr(continuity, "probe_media_file", lambda _p: {"duration": 5.0})

    def _fake_extract(_src: Path, dest: Path, **kwargs: Any) -> bool:
        captured.append(kwargs)
        buf = io.BytesIO()
        Image.new("RGB", (16, 16), (10, 20, 30)).save(buf, format="JPEG")
        dest.write_bytes(buf.getvalue())
        return True

    monkeypatch.setattr(continuity, "extract_video_frame", _fake_extract)

    raw_first, mime_first = export_bundle._path_to_image_bytes(fake_video, frame="first")
    raw_last, mime_last = export_bundle._path_to_image_bytes(fake_video, frame="last")
    assert mime_first == "image/jpeg" and raw_first
    assert mime_last == "image/jpeg" and raw_last
    assert captured[0]["seek_sec"] == 0.0 and captured[0]["try_sseof"] is False
    assert abs(captured[1]["seek_sec"] - 4.88) < 1e-6 and captured[1]["try_sseof"] is True


def test_mcp_thumbnail_upload_and_session_owner_isolation(audit_env, tmp_path: Path):
    import asyncio

    from studio.mcp.session_registry import mcp_session_registry
    from studio.mcp.tools import _handle_upload_local_file

    client, _tmp = audit_env
    mcp_session_registry.clear()

    thumb_file = tmp_path / "cover.png"
    thumb_file.write_bytes(_png_bytes((20, 120, 80)))
    seen_calls: list[tuple[str, str]] = []

    class _DummyReq:
        async def request_json(self, method: str, path: str, **_kwargs: Any) -> dict[str, Any]:
            seen_calls.append((method, path))
            return {"thumbnail_url": "/api/studio/timelines/media/tl_1/media/cover.jpg", "width": 1080, "height": 1920}

        async def download_file(self, _path: str, _dest: Path) -> int:
            return 0

    res = asyncio.run(
        _handle_upload_local_file(
            _DummyReq(),
            {"file_path": str(thumb_file), "kind": "timeline_thumbnail", "timeline_id": "tl_1"},
        )
    )
    assert res["kind"] == "timeline_thumbnail"
    assert seen_calls == [("POST", "/api/studio/timelines/tl_1/thumbnail/upload")]

    tok_a = client.post("/api/studio/auth/tokens", json={"name": "agent-a", "kind": "mcp"}).json()["raw_token"]
    tok_b = client.post("/api/studio/auth/tokens", json={"name": "agent-b", "kind": "mcp"}).json()["raw_token"]
    ha = {"Authorization": f"Bearer {tok_a}"}
    hb = {"Authorization": f"Bearer {tok_b}"}

    init_a = client.post(
        "/mcp",
        headers=ha,
        json={
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {"protocolVersion": "2025-03-26", "clientInfo": {"name": "a"}},
        },
    )
    assert init_a.status_code == 200
    sid_a = init_a.headers["mcp-session-id"]

    # Another token cannot spoof events or disconnect token A's session.
    assert client.delete("/mcp", headers={**hb, "Mcp-Session-Id": sid_a}).status_code == 403
    assert (
        client.post(
            "/api/studio/mcp/events",
            headers=hb,
            json={"session_id": sid_a, "tool_name": "studio_get_status"},
        ).status_code
        == 403
    )

    # Arbitrary uninitialized Mcp-Session-Id is ignored (not registered or echoed).
    bogus = client.post(
        "/mcp",
        headers={**hb, "Mcp-Session-Id": "forged-sid-999"},
        json={"jsonrpc": "2.0", "id": 2, "method": "ping"},
    )
    assert bogus.status_code == 200
    assert "mcp-session-id" not in bogus.headers
    assert not mcp_session_registry.has_session("forged-sid-999")
    mcp_session_registry.clear()
