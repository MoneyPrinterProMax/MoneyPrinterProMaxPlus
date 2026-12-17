"""Tests for ASCII slugging, persistent timeline exports, thumbnail extraction, and ZIP export bundles."""

from __future__ import annotations

import io
import subprocess
import zipfile
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app.config import config
from app.services import state as sm
from app.utils import utils
from studio.backend import continuity, db, export_bundle, project_store, r2_storage, timeline_store
from studio.backend.server import create_studio_app


@pytest.fixture()
def export_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    tmp_config = tmp_path / "config.toml"
    tmp_config.write_text("", encoding="utf-8")

    monkeypatch.setenv("MPT_HOME", str(tmp_path))
    monkeypatch.setenv("STUDIO_DB_PATH", str(tmp_path / "studio.db"))
    monkeypatch.delenv("STUDIO_SESSION_TOKEN", raising=False)
    monkeypatch.delenv("STUDIO_REQUIRE_AUTH", raising=False)
    monkeypatch.delenv("STUDIO_ENV", raising=False)

    monkeypatch.setattr(config, "root_dir", str(tmp_path))
    monkeypatch.setattr(config, "config_file", str(tmp_config))
    return tmp_path


def _make_sample_jpeg(path: Path, color: tuple[int, int, int] = (40, 120, 200)) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    img = Image.new("RGB", (360, 640), color)
    img.save(path, format="JPEG", quality=85)
    return path


def _make_sample_mp4(path: Path) -> bool:
    ffmpeg_bin = utils.get_ffmpeg_binary()
    if not ffmpeg_bin:
        return False
    path.parent.mkdir(parents=True, exist_ok=True)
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
            "color=c=navy:s=180x320:d=1.2",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            str(path),
        ],
        timeout=30,
        **continuity.subprocess_hidden_kwargs(),
    )
    return proc.returncode == 0 and path.is_file() and path.stat().st_size > 0


def test_slugify_video_filename_vietnamese_ascii() -> None:
    assert export_bundle.slugify_video_filename("Dọn Nhà Hoang Tua Nhanh") == "don_nha_hoang_tua_nhanh"
    assert export_bundle.slugify_video_filename("  Đài Phun Nước!! 100% — Tập 1  ") == "dai_phun_nuoc_100_tap_1"
    assert (
        export_bundle.slugify_video_filename(
            "Abandoned Japanese Koi Pond Restoration Timelapse #shorts #asmr"
        )
        == "abandoned_japanese_koi_pond_restoration_timelapse"
    )
    assert export_bundle.slugify_video_filename("#shorts") == "shorts"
    assert export_bundle.slugify_video_filename("___") == "video"
    assert export_bundle.slugify_video_filename("") == "video"


def test_preview_render_does_not_overwrite_final_export(export_env: Path) -> None:
    tl = timeline_store.create_timeline({"name": "Dọn Hiên Cabin Gỗ"})
    tl_id = tl["id"]

    timeline_store.record_timeline_render_result(
        tl_id,
        task_id="task-final-1",
        quality="final",
        video_filename="final-1.mp4",
        thumbnail_filename="thumbnail-1.jpg",
        size_bytes=4096,
        duration_sec=30.2,
    )
    timeline_store.record_timeline_render_result(
        tl_id,
        task_id="tlprev-1",
        quality="preview",
        preview_filename="preview_abc.mp4",
    )

    loaded = timeline_store.get_timeline(tl_id, run_audit=False)
    assert loaded["last_task_id"] == "task-final-1"
    assert loaded["exported_video_filename"] == "final-1.mp4"
    assert loaded["exported_thumbnail_filename"] == "thumbnail-1.jpg"
    assert loaded["exported_video_url"] == "/tasks/task-final-1/final-1.mp4"
    assert loaded["exported_thumbnail_url"] == "/tasks/task-final-1/thumbnail-1.jpg"
    assert loaded["exported_size_bytes"] == 4096
    assert loaded["exported_duration_sec"] == 30.2
    assert loaded["preview_task_id"] == "tlprev-1"
    assert loaded["preview_filename"] == "preview_abc.mp4"

    summaries = timeline_store.list_timelines()
    summary = next(s for s in summaries if s["id"] == tl_id)
    assert summary["exported_video_url"] == "/tasks/task-final-1/final-1.mp4"
    assert summary["exported_thumbnail_url"] == "/tasks/task-final-1/thumbnail-1.jpg"


def test_ensure_task_thumbnail_prefers_custom_and_falls_back_to_ffmpeg(export_env: Path) -> None:
    tl = timeline_store.create_timeline({"name": "Hồ Cá Koi Cổ"})
    tl_id = tl["id"]
    inbox_dir = continuity.timeline_dir(tl_id) / "inbox"
    _make_sample_jpeg(inbox_dir / "thumbnail-ep2.jpg", color=(220, 80, 30))

    fake_video = Path(utils.task_dir("task-custom-thumb")) / "final-1.mp4"
    fake_video.parent.mkdir(parents=True, exist_ok=True)
    fake_video.write_bytes(b"fake-mp4")

    thumb = export_bundle.ensure_task_thumbnail("task-custom-thumb", fake_video, timeline_id=tl_id)
    assert thumb is not None and thumb.is_file()
    with Image.open(thumb) as img:
        # Center pixel must match our custom orange-red thumbnail rather than ffmpeg navy video.
        r, g, b = img.convert("RGB").getpixel((img.width // 2, img.height // 2))
        assert r > 180 and b < 80

    assert export_bundle.ensure_task_thumbnail("../escape", fake_video) is None
    assert export_bundle.ensure_task_thumbnail(".", fake_video) is None

    # Fallback to ffmpeg frame extraction when no custom thumbnail exists.
    real_video = Path(utils.task_dir("task-ffmpeg-thumb")) / "final-1.mp4"
    if _make_sample_mp4(real_video):
        extracted = export_bundle.ensure_task_thumbnail("task-ffmpeg-thumb", real_video, timeline_id="")
        assert extracted is not None and extracted.is_file()
        assert extracted.stat().st_size > 0
        with Image.open(extracted) as img:
            assert img.format == "JPEG"
            assert img.size == (1080, 1920)


def test_export_zip_endpoint_with_platform_copy_and_r2_fallback(
    export_env: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    proj = project_store.create_project(name="Dr Cleaner ASMR", template_id="custom")
    project_store.update_project(
        proj["id"],
        {
            "social_defaults": {
                "youtube_privacy": "private",
                "facebook_mode": "reels",
                "default_hashtags": ["cleaningasmr", "timelapse", "reels", "shorts", "reelsviral"],
            }
        },
    )
    tl = timeline_store.create_timeline(
        {"project_id": proj["id"], "name": "Dọn Nhà Hoang Tập 2", "aspect": "9:16"}
    )
    task_id = "task-export-zip-1"
    timeline_store.record_timeline_render_result(
        tl["id"],
        task_id=task_id,
        quality="final",
        video_filename="final-1.mp4",
        thumbnail_filename="thumbnail-1.jpg",
        size_bytes=1234,
        duration_sec=29.8,
    )

    video_bytes = b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom"
    thumb_buf = io.BytesIO()
    Image.new("RGB", (180, 320), (30, 160, 90)).save(thumb_buf, format="JPEG", quality=85)
    thumb_bytes = thumb_buf.getvalue()

    r2_objects = {
        r2_storage.build_r2_key("task", task_id, "final-1.mp4"): video_bytes,
        r2_storage.build_r2_key("task", task_id, "thumbnail-1.jpg"): thumb_bytes,
    }

    monkeypatch.setattr(r2_storage, "is_r2_enabled", lambda: True)

    def _fake_download(key: str, dest: Path) -> Path:
        data = r2_objects[key]
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(data)
        return dest

    monkeypatch.setattr(r2_storage, "download_to_path", _fake_download)

    client = TestClient(create_studio_app(session_token=""))

    sm.state.update_task(
        task_id,
        state=1,
        progress=100,
        params={"video_subject": "Dọn Nhà Hoang Tập 2", "video_aspect": "9:16"},
        videos=[f"r2://tasks/{task_id}/final-1.mp4"],
        combined_videos=[f"r2://tasks/{task_id}/final-1.mp4"],
        timeline_id=tl["id"],
    )
    project_store.link_task_to_project(
        task_id=task_id,
        project_id=proj["id"],
        params_snapshot={"video_subject": "Dọn Nhà Hoang Tập 2", "timeline_id": tl["id"]},
    )
    project_store.save_task_publish_draft(
        task_id,
        {
            "platforms": ["youtube", "facebook"],
            "title": "Dọn Nhà Hoang Tập 2",
            "description": "Watch this overgrown pond turn spotless #shorts",
            "tags": ["cleaningasmr", "restoration"],
            "youtube_privacy": "private",
            "facebook_mode": "reels",
            "platform_copy": {
                "youtube": {
                    "title": "Abandoned Koi Pond Transformation",
                    "description": "Full ASMR restoration of a mossy koi pond.",
                    "hashtags": ["cleaningasmr", "restoration", "reels"],
                },
                "facebook": {
                    "title": "Satisfying Koi Pond Makeover",
                    "description": "From algae ruin to crystal clear water.\n#cleaningasmr #reels",
                    "hashtags": ["cleaningasmr", "shorts", "reelsviral"],
                },
            },
            "staged_by": "ui",
        },
    )

    resp = client.get(f"/api/studio/tasks/{task_id}/export-zip")
    assert resp.status_code == 200
    assert resp.headers.get("content-type", "").startswith("application/zip")
    assert 'filename="don_nha_hoang_tap_2.zip"' in resp.headers.get("content-disposition", "")

    with zipfile.ZipFile(io.BytesIO(resp.content), "r") as zf:
        names = set(zf.namelist())
        assert names == {"don_nha_hoang_tap_2.mp4", "thumbnail-1.jpg", "metadata.md"}
        assert zf.read("don_nha_hoang_tap_2.mp4") == video_bytes
        assert zf.read("thumbnail-1.jpg") == thumb_bytes
        md = zf.read("metadata.md").decode("utf-8")

    assert "## YouTube Shorts" in md
    assert "Abandoned Koi Pond Transformation" in md
    assert "Full ASMR restoration of a mossy koi pond." in md
    assert "#shorts" in md.split("## Facebook Reels")[0]
    assert "#reels" not in md.split("## Facebook Reels")[0]

    fb_section = md.split("## Facebook Reels")[1]
    assert "Satisfying Koi Pond Makeover" in fb_section
    fb_desc_block = fb_section.split("### Description\n", 1)[1].split("\n\n### Hashtags", 1)[0]
    assert fb_desc_block == "From algae ruin to crystal clear water."
    assert "#reels" in fb_section
    assert "#shorts" not in fb_section
    assert "reelsviral" not in fb_section


def test_r2_custom_thumbnail_query_uses_created_at_and_handles_empty(
    export_env: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    db.ensure_schema()
    monkeypatch.setattr(r2_storage, "is_r2_enabled", lambda: True)
    uploaded: list[str] = []
    sample_jpg_bytes = _make_sample_jpeg(export_env / "r2_src_thumb.jpg", (20, 180, 90)).read_bytes()

    def _fake_download(r2_key: str, dest: Path) -> Path:
        if r2_key.endswith("thumbnail-cover.jpg"):
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(sample_jpg_bytes)
            return dest
        from studio.backend.errors import StudioHttpError

        raise StudioHttpError(404, "missing", "MEDIA_NOT_FOUND")

    def _fake_upload(local_path: Path, r2_key: str, **_kw):
        uploaded.append(r2_key)
        return {"r2_key": r2_key, "storage_backend": "r2", "size_bytes": local_path.stat().st_size}

    monkeypatch.setattr(r2_storage, "download_to_path", _fake_download)
    monkeypatch.setattr(r2_storage, "upload_file", _fake_upload)

    fake_video = export_env / "nonexistent.mp4"
    assert export_bundle.ensure_task_thumbnail("task-r2-empty", fake_video, timeline_id="tl-empty") is None

    r2_storage.record_media_object(
        r2_key="timelines/tl-r2/media/thumbnail-cover.jpg",
        category="timeline",
        entity_id="tl-r2",
        filename="thumbnail-cover.jpg",
        mime_type="image/jpeg",
        size_bytes=len(sample_jpg_bytes),
        storage_backend="r2",
    )
    thumb = export_bundle.ensure_task_thumbnail("task-r2-thumb", fake_video, timeline_id="tl-r2")
    assert thumb is not None and thumb.is_file() and thumb.name == "thumbnail-1.jpg"
    assert "tasks/task-r2-thumb/thumbnail-1.jpg" in uploaded


def test_resolve_clip_source_path_downloads_flow_inbox_from_r2(
    export_env: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _ = export_env
    monkeypatch.setattr(r2_storage, "is_r2_enabled", lambda: True)
    requested_keys: list[str] = []

    def _fake_download(r2_key: str, dest: Path) -> Path:
        requested_keys.append(r2_key)
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(b"fake-mp4-data")
        return dest

    monkeypatch.setattr(r2_storage, "download_to_path", _fake_download)

    resolved, kind = continuity.resolve_clip_source_path(
        {
            "source_type": "flow_inbox",
            "timeline_id": "tl-r2-clip",
            "filename": "S01_clip.mp4",
        }
    )
    assert kind == "video"
    assert resolved.is_file() and resolved.name == "S01_clip.mp4"
    assert requested_keys == ["timelines/tl-r2-clip/inbox/S01_clip.mp4"]


def test_generate_timeline_ai_thumbnail_multi_ref_normalizes_1080x1920_and_refreshes_task_cache(
    export_env: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import types as py_types

    import google.genai as genai_pkg

    db.ensure_schema()
    monkeypatch.setitem(config.app, "gemini_api_key", "test-gemini-thumb-key")
    monkeypatch.setattr(r2_storage, "is_r2_enabled", lambda: True)
    uploaded: dict[str, bytes] = {}

    def _fake_upload(local_path: Path, r2_key: str, **_kw):
        uploaded[r2_key] = local_path.read_bytes()
        return {"r2_key": r2_key, "storage_backend": "r2", "size_bytes": len(uploaded[r2_key])}

    def _fake_download(r2_key: str, dest: Path) -> Path:
        if r2_key in uploaded:
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(uploaded[r2_key])
            return dest
        from studio.backend.errors import StudioHttpError

        raise StudioHttpError(404, "missing", "MEDIA_NOT_FOUND")

    monkeypatch.setattr(r2_storage, "upload_file", _fake_upload)
    monkeypatch.setattr(r2_storage, "download_to_path", _fake_download)

    ing = project_store.create_ingredient({"name": "Pond", "tag": "ho_ca", "kind": "location"})
    iid = ing["id"]
    k1_bytes = _make_sample_jpeg(export_env / "k1.jpg", (50, 70, 55)).read_bytes()
    k5_bytes = _make_sample_jpeg(export_env / "k5.jpg", (230, 190, 80)).read_bytes()
    project_store.add_ingredient_reference_asset(iid, "k1.jpg", k1_bytes, stage_label="K1 dirty", make_primary=True)
    project_store.add_ingredient_reference_asset(iid, "k5.jpg", k5_bytes, stage_label="K5 clean", make_primary=False)

    tl = timeline_store.create_timeline({"name": "Pond Episode 2", "aspect": "9:16"})
    tid = tl["id"]
    task_id = "task-refresh-thumb"
    task_dir = Path(utils.task_dir(task_id))
    task_dir.mkdir(parents=True, exist_ok=True)
    video_path = task_dir / "final-1.mp4"
    video_path.write_bytes(b"mp4-bytes")
    # Seed stale 720x1280 thumbnail on disk and R2.
    stale_buf = io.BytesIO()
    Image.new("RGB", (720, 1280), (10, 10, 10)).save(stale_buf, format="JPEG", quality=80)
    (task_dir / "thumbnail-1.jpg").write_bytes(stale_buf.getvalue())
    uploaded[f"tasks/{task_id}/thumbnail-1.jpg"] = stale_buf.getvalue()

    timeline_store.record_timeline_render_result(
        tid,
        task_id=task_id,
        quality="final",
        video_filename="final-1.mp4",
        thumbnail_filename="thumbnail-1.jpg",
    )
    sm.state.update_task(
        task_id,
        state=1,
        progress=100,
        params={"video_subject": "Pond Episode 2", "video_aspect": "9:16"},
        videos=[str(video_path)],
        combined_videos=[str(video_path)],
        timeline_id=tid,
    )

    # Mock Gemini Image returning 756x1344 orange-gold split cover.
    gen_buf = io.BytesIO()
    Image.new("RGB", (756, 1344), (245, 168, 20)).save(gen_buf, format="PNG")
    gen_png = gen_buf.getvalue()
    seen_contents: list[object] = []

    class _FakeModels:
        def generate_content(self, *, model, contents, config):
            _ = (model, config)
            seen_contents.extend(contents)
            part = py_types.SimpleNamespace(
                inline_data=py_types.SimpleNamespace(data=gen_png, mime_type="image/png")
            )
            return py_types.SimpleNamespace(
                candidates=[py_types.SimpleNamespace(content=py_types.SimpleNamespace(parts=[part]))]
            )

    monkeypatch.setattr(genai_pkg, "Client", lambda **_kw: py_types.SimpleNamespace(models=_FakeModels()))

    client = TestClient(create_studio_app(session_token=""))
    resp = client.post(
        f"/api/studio/timelines/{tid}/thumbnail/generate",
        json={
            "prompt": "Split 50/50 before and after pond with 0% -> 100%",
            "allow_text": True,
            "references": [
                {"source_type": "ingredient", "ingredient_id": iid, "stage_label": "K1"},
                {"source_type": "ingredient", "ingredient_id": iid, "stage_label": "K5"},
            ],
        },
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["width"] == 1080 and body["height"] == 1920
    assert 0 < body["size_bytes"] < 1_800_000
    assert body["timeline"]["custom_thumbnail_filename"] == "thumbnail-custom.jpg"
    assert "/api/studio/timelines/media/" in body["thumbnail_url"]

    # Verify 2 reference image parts were sent and text overlay was allowed.
    text_parts = [p for p in seen_contents if isinstance(p, str)]
    img_parts = [p for p in seen_contents if not isinstance(p, str)]
    assert len(img_parts) == 2
    assert len(text_parts) == 1 and "no text overlay" not in text_parts[0].lower()

    # Verify both timeline media and exported task thumbnail were updated on disk & R2.
    assert f"timelines/{tid}/media/thumbnail-custom.jpg" in uploaded
    assert f"tasks/{task_id}/thumbnail-1.jpg" in uploaded
    with Image.open(io.BytesIO(uploaded[f"tasks/{task_id}/thumbnail-1.jpg"])) as im:
        assert im.size == (1080, 1920)
        assert im.info.get("progression") == 1
        r, g, b = im.convert("RGB").getpixel((540, 960))
        assert r > 200 and g > 130 and b < 60

    zip_resp = client.get(f"/api/studio/tasks/{task_id}/export-zip")
    assert zip_resp.status_code == 200
    with zipfile.ZipFile(io.BytesIO(zip_resp.content), "r") as zf:
        with Image.open(io.BytesIO(zf.read("thumbnail-1.jpg"))) as zim:
            assert zim.size == (1080, 1920)


def test_upload_timeline_thumbnail_does_not_touch_flow_slots(export_env: Path) -> None:
    db.ensure_schema()
    tl = timeline_store.create_timeline({"name": "Cover Upload Only", "aspect": "9:16"})
    tid = tl["id"]
    timeline_store.update_timeline(
        tid,
        {
            "flow_slots": [
                {
                    "id": "slot_1",
                    "slot_index": 1,
                    "title_vi": "Cảnh 1",
                    "slug_filename": "S01.mp4",
                    "voiceover_vi": "",
                    "veo_prompt_en": "Demo",
                }
            ]
        },
    )
    raw = _make_sample_jpeg(export_env / "cover_src.jpg", (90, 150, 220)).read_bytes()
    client = TestClient(create_studio_app(session_token=""))
    resp = client.post(
        f"/api/studio/timelines/{tid}/thumbnail/upload",
        files={"file": ("cover.jpg", raw, "image/jpeg")},
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["width"] == 1080 and data["height"] == 1920
    assert data["timeline"]["custom_thumbnail_filename"] == "thumbnail-custom.jpg"
    assert len(data["timeline"]["flow_slots"]) == 1
    assert data["timeline"]["flow_slots"][0]["selected_file"] == ""
    assert not data["timeline"]["flow_slots"][0]["matched_files"]


def test_export_metadata_preserves_multiword_yt_tags_and_strips_fb_shorts(
    export_env: Path,
) -> None:
    _ = export_env
    task = {
        "task_id": "task-meta-sanitize",
        "params": {"video_aspect": "9:16", "video_subject": "Koi Pond"},
    }
    link = {
        "publish_draft": {
            "platforms": ["youtube", "facebook"],
            "title": "Abandoned Japanese Koi Pond Restoration Timelapse #shorts #asmr",
            "description": "Full pond restoration #shorts #asmr",
            "tags": ["cleaning asmr", "abandoned koi pond restoration", "reels", "shorts"],
            "youtube_privacy": "private",
            "facebook_mode": "reels",
            "staged_by": "ui",
            "platform_copy": {
                "youtube": {
                    "title": "Abandoned Japanese Koi Pond Restoration Timelapse #shorts #asmr",
                    "description": "Full pond restoration #shorts #asmr",
                    "hashtags": ["cleaning asmr", "abandoned koi pond restoration", "shorts"],
                },
                "facebook": {
                    "title": "Abandoned Japanese Koi Pond Restoration Timelapse #shorts #asmr",
                    "description": "Short pond restoration #shorts #reels #asmr",
                    "hashtags": ["cleaning asmr", "abandoned koi pond restoration", "shorts"],
                },
            },
        }
    }
    meta = export_bundle.resolve_platform_metadata(task=task, link=link)
    assert meta["youtube"]["tags"] == [
        "cleaning asmr",
        "abandoned koi pond restoration",
        "shorts",
    ]
    assert meta["facebook"]["title"] == "Abandoned Japanese Koi Pond Restoration Timelapse #asmr"
    assert "#shorts" not in meta["facebook"]["title"].lower()
    assert "#shorts" not in meta["facebook"]["description"].lower()
    assert "#reels" in meta["facebook"]["description"].lower()
    assert "#reels #reels" not in meta["facebook"]["description"].lower()
    assert "shorts" not in meta["facebook"]["hashtags"]
    assert "reels" in meta["facebook"]["hashtags"]

    md = export_bundle.build_export_markdown(
        meta,
        slug=export_bundle.slugify_video_filename(link["publish_draft"]["title"]),
        has_thumbnail=True,
    )
    assert "cleaning asmr, abandoned koi pond restoration, shorts" in md
    fb_section = md.split("## Facebook Reels")[1]
    assert "#shorts" not in fb_section.lower()


def test_r2_newer_custom_thumbnail_overrides_stale_local_and_explicit_task_sync(
    export_env: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import os
    import time

    from app.services import state as sm
    from studio.backend import project_store
    from studio.backend.errors import StudioHttpError

    db.ensure_schema()
    monkeypatch.setattr(r2_storage, "is_r2_enabled", lambda: True)

    tl = timeline_store.create_timeline({"name": "R2 Fresh Thumb", "aspect": "9:16"})
    tid = tl["id"]

    # Place an older RED local thumbnail on disk.
    media_dir = continuity.timeline_dir(tid) / "media"
    media_dir.mkdir(parents=True, exist_ok=True)
    stale_local = media_dir / "thumbnail-custom.jpg"
    stale_local.write_bytes(_make_sample_jpeg(export_env / "old_red.jpg", (230, 20, 20)).read_bytes())
    old_ts = time.time() - 120.0
    os.utime(stale_local, (old_ts, old_ts))

    # Record a newer BLUE thumbnail in R2 media_objects.
    fresh_blue_bytes = _make_sample_jpeg(export_env / "new_blue.jpg", (20, 40, 235)).read_bytes()
    r2_key = f"timelines/{tid}/media/thumbnail-custom.jpg"
    r2_storage.record_media_object(
        r2_key=r2_key,
        category="timeline",
        entity_id=tid,
        filename="thumbnail-custom.jpg",
        mime_type="image/jpeg",
        size_bytes=len(fresh_blue_bytes),
        storage_backend="r2",
    )

    monkeypatch.setattr(
        r2_storage,
        "download_to_path",
        lambda key, dest: (dest.parent.mkdir(parents=True, exist_ok=True), dest.write_bytes(fresh_blue_bytes), dest)[2]
        if key == r2_key
        else (_ for _ in ()).throw(StudioHttpError(404, "missing", "MEDIA_NOT_FOUND")),
    )
    monkeypatch.setattr(
        r2_storage,
        "upload_file",
        lambda local_path, key, **_kw: {"r2_key": key, "storage_backend": "r2", "size_bytes": local_path.stat().st_size},
    )

    out_thumb = export_bundle.ensure_task_thumbnail(
        "task-r2-override", export_env / "no_video.mp4", timeline_id=tid
    )
    assert out_thumb is not None and out_thumb.is_file()
    with Image.open(out_thumb) as im:
        r, g, b = im.getpixel((540, 960))
        assert b > 180 and r < 70

    # Explicit task_id syncs matching task and rejects mismatched timeline task.
    sm.state.update_task("task-explicit-ok", state=1, progress=100, timeline_id=tid)
    sm.state.update_task("task-other-tl", state=1, progress=100, timeline_id="tl_other")
    export_bundle.save_timeline_custom_thumbnail(tid, fresh_blue_bytes, task_id="task-explicit-ok")
    assert (Path(export_env) / "storage" / "tasks" / "task-explicit-ok" / "thumbnail-1.jpg").is_file()

    with pytest.raises(StudioHttpError) as mismatch_exc:
        export_bundle.save_timeline_custom_thumbnail(tid, fresh_blue_bytes, task_id="task-other-tl")
    assert mismatch_exc.value.code == "TASK_TIMELINE_MISMATCH"
    _ = project_store
