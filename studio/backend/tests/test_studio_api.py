"""Focused verification tests for MoneyPrinterProMaxPlus FastAPI sidecar."""

from __future__ import annotations

import copy
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.config import config
from app.models.llm_provider import LLM_PROVIDER_REGISTRY
from app.services import state as sm
from app.utils import utils
from studio.backend.log_buffer import GLOBAL_LOG_KEY, log_buffer
from studio.backend.routers.catalogs import clear_catalog_cache
from studio.backend.routers.tasks_ext import clear_voice_preview_cache
from studio.backend.server import create_studio_app

SESSION_TOKEN = "studio-test-secret-token-123"


@pytest.fixture()
def studio_client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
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
    app = create_studio_app(session_token=SESSION_TOKEN)

    try:
        with TestClient(app) as client:
            yield client, tmp_config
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


def test_routes_not_shadowed_and_auth_enforced(studio_client):
    client, tmp_config = studio_client

    ping = client.get("/ping")
    assert ping.status_code == 200
    assert ping.json() == "pong"

    unauth = client.get("/api/studio/bootstrap")
    assert unauth.status_code == 401
    assert unauth.json()["code"] == "UNAUTHORIZED"

    unauth_v1 = client.get("/api/v1/tasks")
    assert unauth_v1.status_code == 401

    auth = client.get(
        "/api/studio/bootstrap", headers={"x-studio-token": SESSION_TOKEN}
    )
    assert auth.status_code == 200
    assert auth.headers.get("cache-control") == "no-store"
    assert auth.json()["app_name"] == "MoneyPrinterProMaxPlus"

    auth_v1 = client.get("/api/v1/tasks", headers={"x-studio-token": SESSION_TOKEN})
    assert auth_v1.status_code == 200

    # Query-string token must not authorize write routes.
    write_via_query = client.patch(
        f"/api/studio/settings?studio_token={SESSION_TOKEN}",
        json={"sections": {"ui": {"hide_log": True}}},
    )
    assert write_via_query.status_code == 401

    # Query-string token is allowed on GET media stream routes without leaking into config.toml.
    stream_missing = client.get(
        f"/api/v1/stream/nonexistent.mp4?studio_token={SESSION_TOKEN}"
    )
    assert stream_missing.status_code == 404
    assert SESSION_TOKEN not in tmp_config.read_text(encoding="utf-8")


def test_cors_allows_tauri_origins(studio_client):
    client, _ = studio_client
    for origin in (
        "tauri://localhost",
        "http://tauri.localhost",
        "http://localhost:23261",
    ):
        res = client.options(
            "/api/studio/bootstrap",
            headers={
                "Origin": origin,
                "Access-Control-Request-Method": "GET",
                "Access-Control-Request-Headers": "x-studio-token",
            },
        )
        assert res.status_code == 200
        assert res.headers.get("access-control-allow-origin") == origin


def test_catalogs_expose_dynamic_registries_fonts_and_schema(studio_client):
    client, _ = studio_client
    res = client.get("/api/studio/catalogs", headers={"x-studio-token": SESSION_TOKEN})
    assert res.status_code == 200
    data = res.json()

    registry_ids = [item.provider_id for item in LLM_PROVIDER_REGISTRY]
    returned_ids = [item["provider_id"] for item in data["llm_providers"]]
    assert returned_ids == registry_ids

    groups = {g["provider"]: g for g in data["voice_groups"]}
    assert groups["azure"]["supports_rate"] is True
    assert len(groups["azure"]["voices"]) > 0
    assert groups["gemini"]["supports_rate"] is False
    assert groups["mimo"]["supports_rate"] is False
    assert groups["voxcpm"]["supports_rate"] is False

    font_values = [f["value"] for f in data["fonts"]]
    assert any("BeVietnamPro-Bold.ttf" in name for name in font_values)
    assert len(data["bgm_files"]) > 0

    schema = data["task_video_schema"]
    assert "properties" in schema
    assert "video_subject" in schema["properties"]
    assert "video_source" in schema["properties"]


def test_settings_mask_secrets_and_never_pollute_config(studio_client):
    client, tmp_config = studio_client
    headers = {"x-studio-token": SESSION_TOKEN}

    patch_res = client.patch(
        "/api/studio/settings",
        headers=headers,
        json={
            "sections": {
                "app": {
                    "llm_provider": "openai",
                    "openai_api_key": "sk-secret-value-9876",
                    "pexels_api_keys": ["px-key-alpha-4321"],
                },
                "whisper": {"model_size": "medium"},
            }
        },
    )
    assert patch_res.status_code == 200
    patched = patch_res.json()
    assert patched["sections"]["app"]["openai_api_key"] == "__MASKED__"
    assert patched["secrets"]["app"]["openai_api_key"]["configured"] is True
    assert patched["secrets"]["app"]["openai_api_key"]["masked"] == "...9876"
    assert patched["sections"]["app"]["pexels_api_keys"] == ["__MASKED__"]
    assert patched["sections"]["whisper"]["model_size"] == "medium"

    # Saving again with __MASKED__ sentinel must preserve the real secret in memory/disk.
    second = client.patch(
        "/api/studio/settings",
        headers=headers,
        json={
            "sections": {
                "app": {
                    "llm_provider": "deepseek",
                    "openai_api_key": "__MASKED__",
                }
            }
        },
    )
    assert second.status_code == 200
    assert config.app.get("openai_api_key") == "sk-secret-value-9876"

    raw_toml = tmp_config.read_text(encoding="utf-8")
    assert SESSION_TOKEN not in raw_toml
    assert "sk-secret-value-9876" in raw_toml


def test_incremental_log_cursor_and_voice_lock_conflict(studio_client):
    client, _ = studio_client
    headers = {"x-studio-token": SESSION_TOKEN}

    task_id = "test-task-live-1234"
    sample_dir = Path(utils.task_dir(task_id))
    sample_dir.mkdir(parents=True, exist_ok=True)
    sample_video = sample_dir / "final-1.mp4"
    sample_video.write_bytes(b"ftypmp42")
    sm.state.update_task(
        task_id,
        state=4,
        progress=35,
        videos=[str(sample_video)],
        combined_videos=[],
    )
    try:
        seq1 = log_buffer.append(task_id, "INFO", "step 1 done")
        seq2 = log_buffer.append(task_id, "INFO", "step 2 done")
        assert seq2 > seq1

        res1 = client.get(f"/api/studio/tasks/{task_id}/live?after=0", headers=headers)
        assert res1.status_code == 200
        body1 = res1.json()
        assert body1["next_seq"] == seq2
        assert len(body1["lines"]) == 2
        assert body1["video_urls"] == [f"/tasks/{task_id}/final-1.mp4"]

        # Polling with latest watermark returns empty slice immediately.
        res2 = client.get(
            f"/api/studio/tasks/{task_id}/live?after={seq2}", headers=headers
        )
        assert res2.status_code == 200
        assert res2.json()["lines"] == []

        global_res = client.get(
            f"/api/studio/tasks/{GLOBAL_LOG_KEY}/live?after=0", headers=headers
        )
        assert global_res.status_code == 200
    finally:
        sample_video.unlink(missing_ok=True)
        sm.state.delete_task(task_id)

    # Opening a path outside active storage roots must return 403.
    forbidden = client.post(
        "/api/studio/settings/storage/open",
        headers=headers,
        json={"path": str(Path(config.root_dir).parent)},
    )
    assert forbidden.status_code == 403
    assert forbidden.json()["code"] == "FORBIDDEN_STORAGE_PATH"

    # Voice preview fails fast with 409 RUNTIME_CONFIG_BUSY when runtime_config_lock is held.
    acquired = config._config_save_lock.acquire(blocking=False)
    assert acquired is True
    try:
        busy_res = client.post(
            "/api/studio/voices/preview",
            headers=headers,
            json={"voice_name": "vi-VN-HoaiMyNeural-Female", "voice_rate": 1.0},
        )
        assert busy_res.status_code == 409
        assert busy_res.json()["code"] == "RUNTIME_CONFIG_BUSY"
    finally:
        config._config_save_lock.release()


def test_edge_voice_preview_retries_and_caches(
    studio_client, monkeypatch: pytest.MonkeyPatch
):
    import edge_tts

    client, _ = studio_client
    headers = {"x-studio-token": SESSION_TOKEN}
    attempts: list[str] = []

    class FakeCommunicate:
        def __init__(self, text, voice, **kwargs):
            self.boundary = kwargs.get("boundary", "")
            attempts.append(self.boundary)

        async def stream(self):
            if len(attempts) == 1:
                raise edge_tts.exceptions.NoAudioReceived("simulated transient 1006")
            yield {"type": "audio", "data": b"ID3-mock-mp3"}

    monkeypatch.setattr(edge_tts, "Communicate", FakeCommunicate)
    monkeypatch.setattr(
        "studio.backend.routers.tasks_ext._EDGE_PREVIEW_ATTEMPTS",
        (("SentenceBoundary", 0.0), ("WordBoundary", 0.0)),
    )

    payload = {
        "voice_name": "vi-VN-HoaiMyNeural-Female",
        "voice_rate": 1.0,
        "text": "Thử nghiệm giọng Edge TTS",
    }
    first = client.post("/api/studio/voices/preview", headers=headers, json=payload)
    assert first.status_code == 200
    assert first.headers.get("content-type", "").startswith("audio/mpeg")
    assert first.content == b"ID3-mock-mp3"
    assert attempts == ["SentenceBoundary", "WordBoundary"]

    second = client.post("/api/studio/voices/preview", headers=headers, json=payload)
    assert second.status_code == 200
    assert second.content == b"ID3-mock-mp3"
    assert len(attempts) == 2
