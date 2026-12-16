"""Tests for official YouTube Data API v3 and Facebook Graph API v26.0 publishing."""

from __future__ import annotations

import json
import time
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from app.config import config
from app.services import state as sm
from app.utils import utils
from studio.backend import server, social_publishers, social_store
from studio.backend.log_buffer import log_buffer

TEST_TOKEN = "social-publish-test-token"


@pytest.fixture()
def isolated_social_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    tmp_config = tmp_path / "config.toml"
    tmp_config.write_text("", encoding="utf-8")

    monkeypatch.setenv("MPT_HOME", str(tmp_path))
    monkeypatch.setattr(config, "root_dir", str(tmp_path))
    monkeypatch.setattr(config, "config_file", str(tmp_config))

    social_publishers.clear_runtime_state()
    log_buffer.clear()
    try:
        yield tmp_path
    finally:
        social_publishers.clear_runtime_state()
        log_buffer.clear()


def test_social_store_encryption_mask_preservation_and_summary(isolated_social_env: Path):
    store = social_store.update_youtube_config(
        client_id="yt-client-1",
        client_secret="yt-secret-raw",
        default_privacy="unlisted",
        made_for_kids=True,
    )
    assert store["youtube"]["client_secret"] == "yt-secret-raw"

    # Re-saving with MASK_SENTINEL preserves existing secret on disk.
    store2 = social_store.update_youtube_config(
        client_id="yt-client-1",
        client_secret=social_store.MASK_SENTINEL,
        default_privacy="public",
        made_for_kids=False,
    )
    assert store2["youtube"]["client_secret"] == "yt-secret-raw"
    assert store2["youtube"]["default_privacy"] == "public"

    social_store.save_facebook_connection(
        app_id="fb-app-1",
        app_secret="fb-secret-raw",
        pages=[
            {"id": "1001", "name": "Fanpage A", "access_token": "page-secret-token-A"},
        ],
        default_page_id="1001",
        default_mode="reels",
    )

    summary = social_store.get_public_summary()
    raw_summary = json.dumps(summary)
    assert "yt-secret-raw" not in raw_summary
    assert "fb-secret-raw" not in raw_summary
    assert "page-secret-token-A" not in raw_summary
    assert summary["youtube"]["has_client_secret"] is True
    assert summary["facebook"]["has_app_secret"] is True
    assert summary["facebook"]["pages"] == [{"id": "1001", "name": "Fanpage A"}]

    vault_file = isolated_social_env / "storage" / "auth" / "social_publishers.bin"
    assert vault_file.is_file()
    raw_bytes = vault_file.read_bytes()
    assert b"page-secret-token-A" not in raw_bytes or utils is None  # DPAPI encrypted on Windows


def test_youtube_oauth_pkce_callback_and_auth_exemption(
    isolated_social_env: Path, monkeypatch: pytest.MonkeyPatch
):
    app = server.create_studio_app(session_token=TEST_TOKEN)
    headers = {"x-studio-token": TEST_TOKEN}

    with TestClient(app) as client:
        save_res = client.put(
            "/api/studio/social/youtube/config",
            headers=headers,
            json={
                "client_id": "cid-123",
                "client_secret": "csec-456",
                "default_privacy": "private",
                "made_for_kids": False,
            },
        )
        assert save_res.status_code == 200
        assert save_res.json()["youtube"]["has_client_secret"] is True

        start_res = client.post(
            "/api/studio/social/youtube/oauth/start",
            headers=headers,
            json={"redirect_uri": "http://127.0.0.1:23262/api/studio/social/youtube/oauth/callback"},
        )
        assert start_res.status_code == 200
        start_body = start_res.json()
        state = start_body["state"]
        assert "code_challenge_method=S256" in start_body["authorize_url"]

        def fake_post(url, data=None, **kwargs):
            assert url == social_publishers.YOUTUBE_TOKEN_URL
            assert data["code"] == "google-auth-code"
            assert data["client_secret"] == "csec-456"
            return SimpleNamespace(
                status_code=200,
                json=lambda: {
                    "access_token": "yt-access-1",
                    "refresh_token": "yt-refresh-1",
                    "expires_in": 3600,
                },
            )

        def fake_get(url, params=None, headers=None, **kwargs):
            assert url == social_publishers.YOUTUBE_CHANNELS_URL
            assert headers["Authorization"] == "Bearer yt-access-1"
            return SimpleNamespace(
                status_code=200,
                json=lambda: {
                    "items": [{"id": "UC_CHAN_1", "snippet": {"title": "Ken Demo"}}]
                },
            )

        monkeypatch.setattr(social_publishers.requests, "post", fake_post)
        monkeypatch.setattr(social_publishers.requests, "get", fake_get)

        # Callback GET route works without x-studio-token and consumes state once.
        cb_res = client.get(
            f"/api/studio/social/youtube/oauth/callback?code=google-auth-code&state={state}"
        )
        assert cb_res.status_code == 200
        assert "Ken Demo" in cb_res.text

        reused_res = client.get(
            f"/api/studio/social/youtube/oauth/callback?code=google-auth-code&state={state}"
        )
        assert reused_res.status_code == 400

        acct_res = client.get("/api/studio/social/accounts", headers=headers)
        assert acct_res.status_code == 200
        yt = acct_res.json()["youtube"]
        assert yt["connected"] is True
        assert yt["channel_id"] == "UC_CHAN_1"
        assert yt["channel_title"] == "Ken Demo"


def test_youtube_resumable_upload_308_recovery_and_token_refresh(
    isolated_social_env: Path, monkeypatch: pytest.MonkeyPatch
):
    video_path = isolated_social_env / "demo.mp4"
    video_path.write_bytes(b"0123456789ABCDEF")  # 16 bytes

    social_store.update_youtube_config(
        client_id="cid", client_secret="csec", default_privacy="private", made_for_kids=False
    )
    # Expired access token triggers automatic refresh via refresh_token.
    social_store.save_youtube_tokens(
        access_token="stale-access",
        refresh_token="ref-tok",
        expires_at=time.time() - 60,
        channel_id="UC1",
        channel_title="Channel One",
    )

    monkeypatch.setattr(social_publishers, "YOUTUBE_CHUNK_BYTES", 8)
    put_calls: list[dict[str, object]] = []

    def fake_post(url, **kwargs):
        if url == social_publishers.YOUTUBE_TOKEN_URL:
            assert kwargs["data"]["refresh_token"] == "ref-tok"
            return SimpleNamespace(
                status_code=200,
                json=lambda: {"access_token": "fresh-access", "expires_in": 3600},
            )
        assert url.startswith(social_publishers.YOUTUBE_UPLOAD_URL)
        assert kwargs["headers"]["Authorization"] == "Bearer fresh-access"
        return SimpleNamespace(
            status_code=200,
            headers={"Location": "https://www.googleapis.com/upload/session-123"},
        )

    def fake_put(url, headers=None, data=None, **kwargs):
        put_calls.append({"url": url, "headers": dict(headers or {}), "data": data})
        if len(put_calls) == 1:
            assert headers["Content-Range"] == "bytes 0-7/16"
            return SimpleNamespace(status_code=308, headers={"Range": "bytes=0-3"})
        if len(put_calls) == 2:
            # Resumed from byte 4 per Range header instead of naive end+1.
            assert headers["Content-Range"] == "bytes 4-11/16"
            return SimpleNamespace(status_code=308, headers={})
        assert headers["Content-Range"] == "bytes 12-15/16"
        return SimpleNamespace(
            status_code=200,
            content=b'{"id":"yt_vid_99"}',
            json=lambda: {"id": "yt_vid_99"},
        )

    monkeypatch.setattr(social_publishers.requests, "post", fake_post)
    monkeypatch.setattr(social_publishers.requests, "put", fake_put)

    progress_updates: list[int] = []
    result = social_publishers.upload_to_youtube(
        video_path,
        title="Tiêu đề test",
        description="Mô tả test",
        tags=["#shorts", "ai"],
        privacy_status="private",
        made_for_kids=False,
        on_progress=progress_updates.append,
    )
    assert result["success"] is True
    assert result["video_id"] == "yt_vid_99"
    assert result["url"] == "https://youtu.be/yt_vid_99"
    assert progress_updates[-1] == 100


def test_facebook_connect_and_dual_mode_uploads(
    isolated_social_env: Path, monkeypatch: pytest.MonkeyPatch
):
    assert social_publishers.resolve_facebook_mode("auto", 1080, 1920, 45.0) == "reels"
    assert social_publishers.resolve_facebook_mode("auto", 1080, 1920, 120.0) == "video"
    assert social_publishers.resolve_facebook_mode("auto", 1920, 1080, 30.0) == "video"
    assert social_publishers.resolve_facebook_mode("video", 1080, 1920, 45.0) == "video"

    def fake_get(url, params=None, headers=None, **kwargs):
        if url.endswith("/oauth/access_token"):
            assert params["grant_type"] == "fb_exchange_token"
            return SimpleNamespace(
                status_code=200, json=lambda: {"access_token": "long-user-tok"}
            )
        assert url.endswith("/me/accounts")
        assert headers["Authorization"] == "Bearer long-user-tok"
        return SimpleNamespace(
            status_code=200,
            json=lambda: {
                "data": [
                    {"id": "page-1", "name": "Page Mot", "access_token": "perm-page-tok-1"},
                    {"id": "page-2", "name": "Page Hai", "access_token": "perm-page-tok-2"},
                ]
            },
        )

    monkeypatch.setattr(social_publishers.requests, "get", fake_get)
    summary = social_publishers.connect_facebook(
        access_token="short-user-tok",
        app_id="fb-app",
        app_secret="fb-sec",
        default_page_id="page-2",
        default_mode="auto",
    )
    assert summary["facebook"]["connected"] is True
    assert summary["facebook"]["default_page_id"] == "page-2"

    # Reels upload path via rupload.facebook.com
    video_file = isolated_social_env / "clip.mp4"
    video_file.write_bytes(b"ABCDEFGHIJ")  # 10 bytes
    monkeypatch.setattr(
        social_publishers, "probe_video_stream", lambda _p: (1080, 1920, 45.0)
    )

    reels_calls: list[str] = []

    def fake_post_reels(url, headers=None, json=None, data=None, **kwargs):
        reels_calls.append(url)
        if json and json.get("upload_phase") == "start":
            return SimpleNamespace(
                status_code=200,
                json=lambda: {
                    "video_id": "reel_1",
                    "upload_url": "https://rupload.facebook.com/video-upload/reel_1",
                },
            )
        if url.startswith("https://rupload.facebook.com/"):
            assert headers["Authorization"] == "OAuth perm-page-tok-2"
            assert headers["file_size"] == "10"
            assert data.read() == b"ABCDEFGHIJ"
            return SimpleNamespace(status_code=200, json=lambda: {"success": True})
        assert data["upload_phase"] == "finish"
        assert data["video_state"] == "PUBLISHED"
        return SimpleNamespace(status_code=200, json=lambda: {"success": True})

    monkeypatch.setattr(social_publishers.requests, "post", fake_post_reels)
    reels_res = social_publishers.upload_to_facebook(
        video_file,
        page_id="page-2",
        page_name="Page Hai",
        page_token="perm-page-tok-2",
        title="Reel demo",
        description="Caption #reels",
        mode="auto",
    )
    assert reels_res["mode"] == "reels"
    assert reels_res["url"] == "https://www.facebook.com/reel/reel_1"
    assert any(u.startswith("https://rupload.facebook.com/") for u in reels_calls)

    # Standard Page Video upload path via graph-video.facebook.com
    monkeypatch.setattr(
        social_publishers, "probe_video_stream", lambda _p: (1920, 1080, 110.0)
    )

    def fake_post_video(url, headers=None, data=None, files=None, **kwargs):
        assert url == f"{social_publishers.FB_GRAPH_VIDEO_BASE}/page-2/videos"
        phase = (data or {}).get("upload_phase")
        if phase == "start":
            return SimpleNamespace(
                status_code=200,
                json=lambda: {
                    "upload_session_id": "sess-1",
                    "video_id": "fb_vid_2",
                    "start_offset": "0",
                    "end_offset": "5",
                },
            )
        if phase == "transfer":
            start = int(data["start_offset"])
            if start == 0:
                return SimpleNamespace(
                    status_code=200,
                    json=lambda: {"start_offset": "5", "end_offset": "10"},
                )
            return SimpleNamespace(
                status_code=200,
                json=lambda: {"start_offset": "10", "end_offset": "10"},
            )
        assert phase == "finish"
        return SimpleNamespace(status_code=200, json=lambda: {"success": True})

    monkeypatch.setattr(social_publishers.requests, "post", fake_post_video)
    vid_res = social_publishers.upload_to_facebook(
        video_file,
        page_id="page-2",
        page_name="Page Hai",
        page_token="perm-page-tok-2",
        title="Long video",
        description="Long desc",
        mode="auto",
    )
    assert vid_res["mode"] == "video"
    assert vid_res["url"] == "https://www.facebook.com/page-2/videos/fb_vid_2"


def test_task_publish_endpoint_merges_results_and_blocks_traversal(
    isolated_social_env: Path, monkeypatch: pytest.MonkeyPatch
):
    task_id = "task-publish-1"
    task_dir = Path(utils.task_dir(task_id))
    task_dir.mkdir(parents=True, exist_ok=True)
    out_file = task_dir / "final-1.mp4"
    out_file.write_bytes(b"mp4bytes")

    outside = isolated_social_env / "secret.mp4"
    outside.write_bytes(b"secret")

    sm.state.update_task(
        task_id,
        state=1,
        progress=100,
        videos=[str(out_file)],
        cross_post_results=[
            {
                "platform": "youtube",
                "success": True,
                "video_id": "prior_yt",
                "url": "https://youtu.be/prior_yt",
            }
        ],
    )
    social_store.save_facebook_connection(
        app_id="app1",
        app_secret="",
        pages=[{"id": "pg1", "name": "Page 1", "access_token": "tok1"}],
        default_page_id="pg1",
        default_mode="reels",
    )

    monkeypatch.setattr(
        social_publishers,
        "upload_to_facebook",
        lambda *_args, **_kwargs: {
            "platform": "facebook",
            "mode": "reels",
            "page_id": "pg1",
            "page_name": "Page 1",
            "success": True,
            "video_id": "fb_99",
            "url": "https://www.facebook.com/reel/fb_99",
        },
    )

    app = server.create_studio_app(session_token=TEST_TOKEN)
    headers = {"x-studio-token": TEST_TOKEN}

    with TestClient(app) as client:
        bad_path = client.post(
            f"/api/studio/tasks/{task_id}/publish",
            headers=headers,
            json={
                "platforms": ["facebook"],
                "title": "Bad",
                "description": "Bad",
                "video_file": "../../secret.mp4",
            },
        )
        assert bad_path.status_code == 403
        assert bad_path.json()["code"] == "FORBIDDEN_VIDEO_PATH"

        ok_res = client.post(
            f"/api/studio/tasks/{task_id}/publish",
            headers=headers,
            json={
                "platforms": ["facebook"],
                "title": "Good",
                "description": "Good #shorts",
            },
        )
        assert ok_res.status_code == 200
        assert ok_res.json()["video_file"] == "final-1.mp4"
        social_publishers.wait_for_publish(task_id)

        updated_task = sm.state.get_task(task_id)
        assert updated_task is not None
        assert updated_task["cross_post_state"] == "complete"
        platforms = {r["platform"]: r for r in updated_task["cross_post_results"]}
        assert platforms["youtube"]["url"] == "https://youtu.be/prior_yt"
        assert platforms["facebook"]["url"] == "https://www.facebook.com/reel/fb_99"


def test_task_publish_supports_per_platform_copy_overrides(
    isolated_social_env: Path, monkeypatch: pytest.MonkeyPatch
):
    task_id = "task-publish-overrides"
    task_dir = Path(utils.task_dir(task_id))
    task_dir.mkdir(parents=True, exist_ok=True)
    out_file = task_dir / "final-1.mp4"
    out_file.write_bytes(b"mp4bytes")

    sm.state.update_task(task_id, state=1, progress=100, videos=[str(out_file)])
    social_store.update_youtube_config(
        client_id="yt-cid",
        client_secret="yt-secret",
        default_privacy="private",
        made_for_kids=False,
    )
    social_store.save_youtube_tokens(
        access_token="yt-acc",
        refresh_token="yt-ref",
        expires_at=9999999999.0,
        channel_id="ch-1",
        channel_title="YT Channel",
    )
    social_store.save_facebook_connection(
        app_id="app1",
        app_secret="",
        pages=[{"id": "pg1", "name": "Page 1", "access_token": "tok1"}],
        default_page_id="pg1",
        default_mode="reels",
    )

    captured: dict[str, dict[str, object]] = {}

    def fake_yt(_path, *, title, description, tags, **_kwargs):
        captured["youtube"] = {"title": title, "description": description, "tags": tags}
        return {"platform": "youtube", "success": True, "url": "https://youtu.be/yt_ovr"}

    def fake_fb(_path, *, title, description, **_kwargs):
        captured["facebook"] = {"title": title, "description": description}
        return {"platform": "facebook", "success": True, "url": "https://www.facebook.com/reel/fb_ovr"}

    monkeypatch.setattr(social_publishers, "upload_to_youtube", fake_yt)
    monkeypatch.setattr(social_publishers, "upload_to_facebook", fake_fb)

    app = server.create_studio_app(session_token=TEST_TOKEN)
    headers = {"x-studio-token": TEST_TOKEN}

    with TestClient(app) as client:
        res = client.post(
            f"/api/studio/tasks/{task_id}/publish",
            headers=headers,
            json={
                "platforms": ["youtube", "facebook"],
                "title": "Shared Title",
                "description": "Shared Desc",
                "tags": ["base"],
                "platform_overrides": {
                    "youtube": {
                        "title": "YouTube SEO Title #shorts",
                        "tags": ["yt_only", "asmr"],
                    },
                    "facebook": {
                        "description": "Caption riêng cho Facebook Reels #reels",
                    },
                },
            },
        )
        assert res.status_code == 200
        social_publishers.wait_for_publish(task_id)

    assert captured["youtube"] == {
        "title": "YouTube SEO Title #shorts",
        "description": "Shared Desc",
        "tags": ["yt_only", "asmr"],
    }
    assert captured["facebook"] == {
        "title": "Shared Title",
        "description": "Caption riêng cho Facebook Reels #reels",
    }
