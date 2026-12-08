"""Tests for RX 6600 hw_codec shim, HTTP Whisper adapter, and remote Tailnet backend mode."""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace

import pytest
import requests
from fastapi.testclient import TestClient

from app.config import config
from app.services import subtitle as subtitle_service
from studio.backend import hw_codec, server, whisper_http
from studio.backend.log_buffer import log_buffer
from studio.backend.routers.catalogs import clear_catalog_cache
from studio.backend.routers.tasks_ext import clear_voice_preview_cache

TEST_TOKEN = "remote-adapter-test-token"


@pytest.fixture()
def isolated_studio_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    tmp_config = tmp_path / "config.toml"
    tmp_config.write_text("", encoding="utf-8")

    monkeypatch.setenv("MPT_HOME", str(tmp_path))
    monkeypatch.setattr(config, "root_dir", str(tmp_path))
    monkeypatch.setattr(config, "config_file", str(tmp_config))

    orig_model = subtitle_service.model
    hw_codec.clear_hw_probe_cache()
    clear_catalog_cache()
    clear_voice_preview_cache()
    log_buffer.clear()
    try:
        yield tmp_path
    finally:
        subtitle_service.model = orig_model
        hw_codec.clear_hw_probe_cache()
        clear_catalog_cache()
        clear_voice_preview_cache()
        log_buffer.clear()


def test_normalize_amf_writer_args_and_install_idempotent():
    preset, params = hw_codec.normalize_amf_writer_args("h264_amf", "medium", ["-crf", "23"])
    assert preset == "balanced"
    assert params == ["-crf", "23", "-pix_fmt", "yuv420p"]

    assert hw_codec.normalize_amf_writer_args("h264_amf", "FAST", ["-pix_fmt", "nv12"]) == (
        "speed",
        ["-pix_fmt", "nv12"],
    )
    assert hw_codec.normalize_amf_writer_args("h264_amf", "quality", None) == (
        "quality",
        ["-pix_fmt", "yuv420p"],
    )
    assert hw_codec.normalize_amf_writer_args("h264_amf", "veryslow", None) == (
        "high_quality",
        ["-pix_fmt", "yuv420p"],
    )
    assert hw_codec.normalize_amf_writer_args("libx264", "medium", None) == ("medium", None)

    assert hw_codec.install() is True
    assert hw_codec.install() is True

    from moviepy.video.io import ffmpeg_writer

    seen: dict[str, object] = {}

    class DummyPopen:
        pass

    orig_popen = ffmpeg_writer.sp.Popen
    try:
        def fake_popen(cmd, **kwargs):
            seen["cmd"] = list(cmd)
            return DummyPopen()

        ffmpeg_writer.sp.Popen = fake_popen  # type: ignore[assignment]
        ffmpeg_writer.FFMPEG_VideoWriter(
            "out.mp4", (720, 1280), 30, codec="h264_amf", preset="medium"
        )
    finally:
        ffmpeg_writer.sp.Popen = orig_popen

    cmd_list = seen["cmd"]
    assert isinstance(cmd_list, list)
    assert cmd_list[cmd_list.index("-preset") + 1] == "balanced"
    pix_fmts = [cmd_list[i + 1] for i, tok in enumerate(cmd_list) if tok == "-pix_fmt"]
    assert pix_fmts == ["rgb24", "yuv420p"]


def test_parse_verbose_json_formats():
    # whisper.cpp /inference segments[].words[]
    segments_cpp, info_cpp = whisper_http.parse_verbose_json(
        {
            "language": "vi",
            "language_probability": 0.99,
            "segments": [
                {
                    "text": " Xin chào",
                    "start": 0.0,
                    "end": 1.2,
                    "words": [
                        {"word": " Xin", "start": 0.0, "end": 0.5},
                        {"word": " chào", "start": 0.5, "end": 1.2},
                    ],
                }
            ],
        }
    )
    assert info_cpp.language == "vi"
    assert info_cpp.language_probability == pytest.approx(0.99)
    assert len(segments_cpp) == 1
    assert [w.word for w in segments_cpp[0].words or []] == [" Xin", " chào"]

    # OpenAI /v1/audio/transcriptions top-level words[]
    segments_oai, info_oai = whisper_http.parse_verbose_json(
        {
            "language": "vi",
            "text": "Xin chào các bạn",
            "segments": [
                {"text": "Xin chào", "start": 0.0, "end": 1.0},
                {"text": "các bạn", "start": 1.0, "end": 2.0},
            ],
            "words": [
                {"word": "Xin", "start": 0.0, "end": 0.4},
                {"word": "chào", "start": 0.4, "end": 0.9},
                {"word": "các", "start": 1.1, "end": 1.5},
                {"word": "bạn", "start": 1.5, "end": 1.9},
            ],
        }
    )
    assert info_oai.language == "vi"
    assert [w.word for w in segments_oai[0].words or []] == ["Xin", " chào"]
    assert [w.word for w in segments_oai[1].words or []] == ["các", " bạn"]

    # Segment-only payload leaves words=None
    segments_plain, _ = whisper_http.parse_verbose_json(
        {"language": "vi", "segments": [{"text": "Xin chào", "start": 0.0, "end": 1.0}]}
    )
    assert len(segments_plain) == 1
    assert segments_plain[0].words is None


def test_http_whisper_model_transcribe_and_fallback(
    isolated_studio_env: Path, monkeypatch: pytest.MonkeyPatch
):
    audio_file = isolated_studio_env / "sample.wav"
    audio_file.write_bytes(b"RIFF\x00\x00\x00\x00WAVEfmt ")

    captured: dict[str, object] = {}

    def fake_post(url, files=None, data=None, headers=None, timeout=None):
        captured["url"] = url
        captured["data"] = list(data or [])
        captured["headers"] = dict(headers or {})
        captured["timeout"] = timeout
        return SimpleNamespace(
            status_code=200,
            text="{}",
            json=lambda: {
                "language": "vi",
                "segments": [{"text": "Xin chào.", "start": 0.0, "end": 1.0}],
            },
        )

    monkeypatch.setattr(whisper_http.requests, "post", fake_post)
    model = whisper_http.HttpWhisperModel(
        "https://whisper.example.com/v1/audio/transcriptions",
        api_key="secret-bearer",
        model_name="whisper-large-v3",
        language="vi",
        timeout=45.0,
        fallback_cpu=False,
        convert_wav=False,
    )
    segs, info = model.transcribe(str(audio_file), initial_prompt="MPPMP")
    assert len(segs) == 1
    assert info.language == "vi"
    assert captured["headers"] == {"Authorization": "Bearer secret-bearer"}
    assert ("timestamp_granularities[]", "word") in captured["data"]
    assert ("model", "whisper-large-v3") in captured["data"]
    assert ("prompt", "MPPMP") in captured["data"]

    def fail_post(*args, **kwargs):
        raise requests.ConnectionError("connection refused")

    monkeypatch.setattr(whisper_http.requests, "post", fail_post)
    with pytest.raises(RuntimeError, match="Whisper HTTP transcription failed"):
        model.transcribe(str(audio_file))

    fallback_calls: list[str] = []

    class FakeCpuModel:
        def transcribe(self, path, **kwargs):
            fallback_calls.append(path)
            return [whisper_http.SegmentSpan("fallback", 0.0, 1.0)], whisper_http.TranscriptInfo(
                "vi", 1.0
            )

    monkeypatch.setattr(whisper_http, "_get_cpu_fallback_model", lambda: FakeCpuModel())
    model_with_fallback = whisper_http.HttpWhisperModel(
        "http://127.0.0.1:23263/inference", fallback_cpu=True
    )
    fb_segs, _ = model_with_fallback.transcribe(str(audio_file))
    assert fallback_calls == [str(audio_file)]
    assert fb_segs[0].text == "fallback"

    monkeypatch.setenv("STUDIO_WHISPER_URL", "http://user:pass@127.0.0.1:23263/inference?x=1")
    monkeypatch.setenv("STUDIO_WHISPER_FALLBACK_CPU", "0")
    status = whisper_http.get_whisper_status()
    assert status == {
        "backend": "http",
        "endpoint": "http://127.0.0.1:23263",
        "fallback_cpu": False,
    }


def test_server_fail_fast_without_token_on_non_loopback(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.delenv("STUDIO_SESSION_TOKEN", raising=False)
    with pytest.raises(SystemExit) as exc_info:
        server.main(["--host", "0.0.0.0", "--port", "23262"])
    assert exc_info.value.code == 2


def test_remote_mode_cors_pna_and_capabilities(
    isolated_studio_env: Path, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setenv("STUDIO_REMOTE_MODE", "1")
    monkeypatch.setenv("STUDIO_CORS_ORIGINS", "https://render-pc.tailnet.ts.net/")
    monkeypatch.setenv("STUDIO_WHISPER_URL", "http://127.0.0.1:23263/inference")

    status_file = isolated_studio_env / "backup-status.json"
    status_file.write_text(
        json.dumps(
            {
                "last_run_utc": "2026-12-08T10:00:00Z",
                "ok": True,
                "mode": "copy",
                "dry_run": False,
                "error": "",
            }
        ),
        encoding="utf-8",
    )

    app = server.create_studio_app(session_token=TEST_TOKEN)
    headers = {"x-studio-token": TEST_TOKEN}

    with TestClient(app) as client:
        preflight = client.options(
            "/api/studio/bootstrap",
            headers={
                "Origin": "https://render-pc.tailnet.ts.net",
                "Access-Control-Request-Method": "GET",
                "Access-Control-Request-Private-Network": "true",
            },
        )
        assert preflight.status_code == 200
        assert (
            preflight.headers.get("access-control-allow-origin")
            == "https://render-pc.tailnet.ts.net"
        )
        assert preflight.headers.get("access-control-allow-private-network") == "true"

        boot = client.get("/api/studio/bootstrap", headers=headers)
        assert boot.status_code == 200
        body = boot.json()
        assert body["remote_mode"] is True
        assert body["capabilities"] == {
            "can_open_folder": False,
            "can_edit_storage": False,
            "chatgpt_oauth_supported": False,
        }
        assert body["whisper"]["backend"] == "http"
        assert body["whisper"]["endpoint"] == "http://127.0.0.1:23263"
        assert body["last_backup"]["ok"] is True
        assert body["last_backup"]["last_run_utc"] == "2026-12-08T10:00:00Z"

        open_res = client.post(
            "/api/studio/settings/storage/open", headers=headers, json={}
        )
        assert open_res.status_code == 403
        assert open_res.json()["code"] == "REMOTE_UNSUPPORTED"

        save_res = client.post(
            "/api/studio/settings/storage",
            headers=headers,
            json={"path": str(isolated_studio_env)},
        )
        assert save_res.status_code == 400
        assert save_res.json()["code"] == "REMOTE_STORAGE_READONLY"

        # Corrupt backup-status.json must be ignored cleanly rather than failing bootstrap.
        status_file.write_text("{bad-json", encoding="utf-8")
        boot_corrupt = client.get("/api/studio/bootstrap", headers=headers)
        assert boot_corrupt.status_code == 200
        assert boot_corrupt.json()["last_backup"] is None


def test_kokoro_unreachable_loopback_fast_fallback(
    isolated_studio_env: Path, monkeypatch: pytest.MonkeyPatch
):
    import socket
    import time

    from studio.backend.routers import catalogs

    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        closed_port = sock.getsockname()[1]

    called = False

    def fail_if_called(*args, **kwargs):
        nonlocal called
        called = True
        return ["kokoro:af_heart"]

    monkeypatch.setattr(catalogs.voice_service, "get_kokoro_voices", fail_if_called)

    orig_kokoro = dict(config.kokoro)
    try:
        config.kokoro.clear()
        config.kokoro.update(
            {
                "base_url": f"http://127.0.0.1:{closed_port}/v1",
                "voices": [],
            }
        )
        clear_catalog_cache()
        t0 = time.perf_counter()
        kokoro_voices = catalogs._safe_kokoro_voices()
        elapsed = time.perf_counter() - t0
        payload = catalogs._build_catalogs()
    finally:
        config.kokoro.clear()
        config.kokoro.update(orig_kokoro)
        clear_catalog_cache()

    assert called is False
    assert elapsed < 0.45
    assert kokoro_voices == ["kokoro:af_heart"]
    kokoro_group = next(
        group for group in payload["voice_groups"] if group["provider"] == "kokoro"
    )
    assert kokoro_group["voices"] == ["kokoro:af_heart"]


def test_machine_codec_probe_and_bootstrap_profile(
    isolated_studio_env: Path, monkeypatch: pytest.MonkeyPatch
):
    fake_ffmpeg = isolated_studio_env / "ffmpeg.exe"
    fake_ffmpeg.write_bytes(b"")

    def fake_run(cmd, **kwargs):
        if "-encoders" in cmd:
            return SimpleNamespace(
                returncode=0,
                stdout=" V..... libx264\n V..... h264_nvenc\n V..... h264_amf\n V..... h264_qsv\n",
                stderr="",
            )
        codec = cmd[cmd.index("-c:v") + 1]
        ok = codec == "h264_amf"
        if codec == "h264_amf":
            assert cmd[cmd.index("-preset") + 1] == "balanced"
        return SimpleNamespace(returncode=0 if ok else 1, stdout="", stderr="")

    monkeypatch.setattr(hw_codec.subprocess, "run", fake_run)
    monkeypatch.setattr(hw_codec, "is_cuda_available", lambda: False)

    codecs, probed = hw_codec.get_video_codec_capabilities(str(fake_ffmpeg), wait=True)
    assert probed is True
    assert codecs == ["libx264", "h264_amf"]

    from app.utils import utils

    monkeypatch.setattr(utils, "get_ffmpeg_binary", lambda: str(fake_ffmpeg))

    orig_app = dict(config.app)
    orig_ui = dict(config.ui)
    try:
        config.app["subtitle_provider"] = "whisper"
        config.app["video_source"] = "local"
        config.ui["voice_name"] = "vi-VN-NamMinhNeural-Male"
        config.ui["font_name"] = "BeVietnamPro-Bold.ttf"

        app = server.create_studio_app(session_token=TEST_TOKEN)
        with TestClient(app) as client:
            res = client.get(
                "/api/studio/bootstrap", headers={"x-studio-token": TEST_TOKEN}
            )
        assert res.status_code == 200
        machine = res.json()["machine"]
        assert machine["hostname"]
        assert machine["cpu_threads"] >= 1
        assert 2 <= machine["recommended_n_threads"] <= 8
        assert machine["available_video_codecs"] == ["libx264", "h264_amf"]
        assert machine["codecs_probed"] is True
        assert machine["cuda_available"] is False
        assert machine["subtitle_provider"] == "whisper"
        assert machine["defaults"]["video_source"] == "local"
        assert machine["defaults"]["voice_name"] == "vi-VN-NamMinhNeural-Male"
        assert machine["defaults"]["font_name"] == "BeVietnamPro-Bold.ttf"
    finally:
        config.app.clear()
        config.app.update(orig_app)
        config.ui.clear()
        config.ui.update(orig_ui)
