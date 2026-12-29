"""Tests for Animal Cover import, SSRF guard, prompt compiler, V2V fallback, and audio mux."""

from __future__ import annotations

import shutil
import subprocess
import threading
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from app.config import config
from app.utils import utils
from studio.backend import animal_cover, continuity, db, flow_generator, timeline_store
from studio.backend.modules import muse2api_manager
from studio.backend.errors import StudioHttpError
from studio.backend.server import create_studio_app

SESSION_TOKEN = "animal-cover-test-token"
HEADERS = {"x-studio-token": SESSION_TOKEN}


@pytest.fixture()
def cover_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    tmp_config = tmp_path / "config.toml"
    tmp_config.write_text("", encoding="utf-8")
    monkeypatch.setenv("MPT_HOME", str(tmp_path))
    monkeypatch.setenv("STUDIO_DB_PATH", str(tmp_path / "studio.db"))
    monkeypatch.setattr(config, "root_dir", str(tmp_path))
    monkeypatch.setattr(config, "config_file", str(tmp_config))

    db.reset_db_cache()
    app = create_studio_app(session_token=SESSION_TOKEN)
    with TestClient(app) as client:
        yield client, tmp_path
    db.reset_db_cache()


def _make_tiny_mp4(dest: Path, *, duration: float = 2.0, with_audio: bool = True) -> bool:
    ffmpeg_bin = utils.get_ffmpeg_binary()
    if not ffmpeg_bin or not Path(ffmpeg_bin).is_file():
        return False
    cmd = [
        ffmpeg_bin,
        "-y",
        "-f",
        "lavfi",
        "-i",
        f"color=c=blue:s=320x180:d={duration}",
    ]
    if with_audio:
        cmd += ["-f", "lavfi", "-i", f"sine=frequency=440:duration={duration}"]
    cmd += ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"]
    if with_audio:
        cmd += ["-c:a", "aac", "-shortest"]
    cmd.append(str(dest))
    proc = subprocess.run(cmd, timeout=30, **continuity.subprocess_hidden_kwargs())
    return proc.returncode == 0 and dest.is_file() and dest.stat().st_size > 0


def test_validate_video_source_url_blocks_ssrf(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.delenv("STUDIO_ALLOW_PRIVATE_PROVIDERS", raising=False)
    for bad in (
        "file:///etc/passwd",
        "http://127.0.0.1/clip.mp4",
        "http://localhost:8080/clip.mp4",
        "http://192.168.1.5/clip.mp4",
        "http://169.254.169.254/latest/meta-data/",
        "ftp://example.com/clip.mp4",
    ):
        with pytest.raises(StudioHttpError) as exc:
            animal_cover.validate_video_source_url(bad)
        assert exc.value.code == "INVALID_VIDEO_URL"


def test_upload_and_import_url_routes(
    cover_env: tuple[TestClient, Path], monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    client, _ = cover_env
    tl = timeline_store.create_timeline({"name": "Cover Test"})
    tid = tl["id"]

    monkeypatch.setattr(continuity, "probe_media_file", lambda _p: {"duration": 14.0, "has_audio": True})

    # Upload valid mp4 scaffolds 2 slots (8s + 6s) and enables animal_cover
    up_res = client.post(
        f"/api/studio/timelines/{tid}/animal-cover/upload?animal_subject=corgi+dog&animal_style=natural_4legs",
        headers=HEADERS,
        files={"file": ("funny.mp4", b"fake-mp4-bytes", "video/mp4")},
    )
    assert up_res.status_code == 200
    body = up_res.json()
    assert body["reference_video_file"] == "source_ref.mp4"
    assert body["reference_duration_sec"] == 14.0
    updated_tl = body["timeline"]
    assert updated_tl["flow_generator"] == "muse2api_video"
    assert updated_tl["animal_cover"]["enabled"] is True
    assert updated_tl["animal_cover"]["animal_subject"] == "corgi dog"
    assert updated_tl["animal_cover"]["animal_style"] == "natural_4legs"
    assert len(updated_tl["flow_slots"]) == 2

    # Missing yt-dlp on non-direct URL returns YTDLP_MISSING
    monkeypatch.setattr(animal_cover, "validate_video_source_url", lambda u: u)
    monkeypatch.setattr(shutil, "which", lambda _name: None)

    class FakeResp:
        def __init__(self, ctype: str, data: bytes):
            self.status_code = 200
            self.headers = {"Content-Type": ctype}
            self._data = data

        def __enter__(self):
            return self

        def __exit__(self, *_a):
            return False

        def iter_content(self, chunk_size: int = 1024):
            yield self._data

    monkeypatch.setattr(animal_cover.requests, "get", lambda *_a, **_kw: FakeResp("text/html", b"<html></html>"))
    miss_res = client.post(
        f"/api/studio/timelines/{tid}/animal-cover/import-url",
        headers=HEADERS,
        json={"url": "https://www.youtube.com/shorts/abc123"},
    )
    assert miss_res.status_code == 400
    assert miss_res.json()["code"] == "YTDLP_MISSING"

    # Direct video URL succeeds without yt-dlp
    monkeypatch.setattr(animal_cover.requests, "get", lambda *_a, **_kw: FakeResp("video/mp4", b"direct-video"))
    dir_res = client.post(
        f"/api/studio/timelines/{tid}/animal-cover/import-url",
        headers=HEADERS,
        json={"url": "https://cdn.example.com/funny.mp4", "audio_mode": "ai_generated"},
    )
    assert dir_res.status_code == 200
    assert dir_res.json()["timeline"]["animal_cover"]["audio_mode"] == "ai_generated"

    # Mocked yt-dlp download succeeds
    monkeypatch.setattr(shutil, "which", lambda name: "/usr/bin/yt-dlp" if name == "yt-dlp" else None)

    def fake_run(cmd, **_kw):
        out_arg = cmd[cmd.index("-o") + 1]
        Path(out_arg.replace("%(ext)s", "mp4")).write_bytes(b"ytdlp-mp4-data")
        return SimpleNamespace(returncode=0, stdout="", stderr="")

    monkeypatch.setattr(animal_cover.subprocess, "run", fake_run)
    yt_res = client.post(
        f"/api/studio/timelines/{tid}/animal-cover/import-url",
        headers=HEADERS,
        json={"url": "https://www.youtube.com/shorts/xyz789"},
    )
    assert yt_res.status_code == 200
    assert yt_res.json()["timeline"]["animal_cover"]["source_url"] == "https://www.youtube.com/shorts/xyz789"


def test_build_animal_cover_prompt_variants():
    p_v2v = animal_cover.build_animal_cover_prompt(
        {"animal_subject": "shiba inu", "animal_style": "anthro_2legs", "audio_mode": "keep_original"},
        "office slapstick",
        use_v2v=True,
        has_animal_image=True,
    )
    assert "@Video1" in p_v2v
    assert "@Image1" in p_v2v
    assert "anthropomorphic bipedal" in p_v2v
    assert "original audio" in p_v2v
    assert "office slapstick" in p_v2v

    p_fb = animal_cover.build_animal_cover_prompt(
        {"animal_subject": "black cat", "animal_style": "natural_4legs", "audio_mode": "ai_generated"},
        "",
        use_v2v=False,
        has_animal_image=True,
    )
    assert "@Image1" in p_fb and "@Image2" in p_fb
    assert "quadruped" in p_fb
    assert "comedic sound effects" in p_fb


def test_flow_generator_v2v_fallback_and_no_fallback_on_quota(
    cover_env: tuple[TestClient, Path], monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    _, _ = cover_env
    tl = timeline_store.create_timeline(
        {
            "name": "Fallback Test",
            "flow_generator": "muse2api_video",
            "animal_cover": {
                "enabled": True,
                "reference_video_file": "source_ref.mp4",
                "cover_mode": "auto",
                "audio_mode": "keep_original",
            },
            "flow_slots": [
                {
                    "id": "flow_s01",
                    "slot_index": 1,
                    "title_vi": "S01",
                    "recommended_flow_seconds": 6,
                    "veo_prompt_en": "funny slip",
                }
            ],
        }
    )
    tid = tl["id"]
    ref_seg = animal_cover.cover_refs_dir(tid, create=True) / "seg_s01.mp4"
    ref_seg.write_bytes(b"fake-seg")
    k_start = tmp_path / "k_start.jpg"
    k_end = tmp_path / "k_end.jpg"
    k_start.write_bytes(b"jpg-start")
    k_end.write_bytes(b"jpg-end")

    monkeypatch.setattr(animal_cover, "ensure_slot_reference_segment", lambda *_a: ref_seg)
    monkeypatch.setattr(animal_cover, "extract_segment_boundary_frames", lambda *_a: (k_start, k_end))
    monkeypatch.setattr(flow_generator.flow_bridge, "sync_flow_inbox", lambda *_a, **_kw: None)
    monkeypatch.setattr(continuity, "probe_media_file", lambda _p: {"duration": 6.0, "has_audio": True})
    mux_called: list[bool] = []
    monkeypatch.setattr(
        animal_cover,
        "mux_original_audio_into_clip",
        lambda *_a: mux_called.append(True) or True,
    )

    calls: list[dict[str, object]] = []

    def fake_gen_video(**kwargs):
        calls.append(kwargs)
        if kwargs.get("reference_video") is not None:
            raise StudioHttpError(502, "video upload rejected", "MUSE_VIDEO_REF_FAILED")
        Path(kwargs["dest_path"]).write_bytes(b"generated-mp4")
        return None

    monkeypatch.setattr(muse2api_manager, "generate_video", fake_gen_video)
    flow_generator._generate_one_slot_clip(
        tid, 1, "muse2api_video", "parallel", threading.Event(), False
    )
    assert len(calls) == 2
    assert calls[0]["reference_video"] == ref_seg
    assert calls[1].get("reference_video") is None
    assert calls[1]["start_image"] == k_start
    assert calls[1]["end_image"] == k_end
    assert mux_called == [True]

    # Quota error must NOT fall back to keyframes
    calls.clear()

    def quota_gen_video(**kwargs):
        calls.append(kwargs)
        raise StudioHttpError(429, "quota exceeded", "MUSE2API_QUOTA_EXCEEDED")

    monkeypatch.setattr(muse2api_manager, "generate_video", quota_gen_video)
    with pytest.raises(StudioHttpError) as exc_info:
        flow_generator._generate_one_slot_clip(
            tid, 1, "muse2api_video", "parallel", threading.Event(), False
        )
    assert exc_info.value.code == "MUSE2API_QUOTA_EXCEEDED"
    assert len(calls) == 1
    assert calls[0]["reference_video"] == ref_seg


def test_mux_original_audio_into_clip_real_ffmpeg(tmp_path: Path):
    gen_mp4 = tmp_path / "gen_silent.mp4"
    ref_mp4 = tmp_path / "ref_audio.mp4"
    out_mp4 = tmp_path / "out_mux.mp4"
    if not _make_tiny_mp4(gen_mp4, duration=1.5, with_audio=False) or not _make_tiny_mp4(
        ref_mp4, duration=1.5, with_audio=True
    ):
        pytest.skip("ffmpeg not available")
    ok = animal_cover.mux_original_audio_into_clip(gen_mp4, ref_mp4, out_mp4)
    assert ok is True
    assert out_mp4.is_file() and out_mp4.stat().st_size > 0
    assert continuity.probe_media_file(out_mp4).get("has_audio") is True
