"""Tests for multi-stage Ingredient editing, 4-layer Continuity Gate, and FFmpeg xfade rendering."""

from __future__ import annotations

import io
import subprocess
from pathlib import Path

from fastapi.testclient import TestClient
from PIL import Image, ImageDraw
import pytest

from app.config import config
from app.utils import utils
from studio.backend import continuity
from studio.backend.server import create_studio_app

TOKEN = "timeline-continuity-token-123"
HEADERS = {"x-studio-token": TOKEN}


@pytest.fixture()
def tl_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    tmp_config = tmp_path / "config.toml"
    tmp_config.write_text("", encoding="utf-8")
    monkeypatch.setenv("MPT_HOME", str(tmp_path))
    monkeypatch.setattr(config, "root_dir", str(tmp_path))
    monkeypatch.setattr(config, "config_file", str(tmp_config))
    app = create_studio_app(session_token=TOKEN)
    with TestClient(app) as client:
        yield client, tmp_path


def _patterned_png_bytes(
    width: int,
    height: int,
    base_rgb: tuple[int, int, int],
    accent_rgb: tuple[int, int, int],
) -> bytes:
    img = Image.new("RGB", (width, height), base_rgb)
    draw = ImageDraw.Draw(img)
    draw.rectangle((width // 4, height // 4, (width * 3) // 4, (height * 3) // 4), fill=accent_rgb)
    draw.rectangle((width // 8, (height * 2) // 3, (width * 7) // 8, (height * 3) // 4), fill=(210, 195, 165))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def test_multistage_ingredient_transform_and_primary_rollback(tl_env: tuple[TestClient, Path]):
    client, _ = tl_env
    ing = client.post(
        "/api/studio/ingredients",
        headers=HEADERS,
        json={"name": "Nhà cấp bốn", "kind": "location", "anchor_prompt": "Old house facade"},
    ).json()["ingredient"]

    raw_bytes = _patterned_png_bytes(1024, 1024, (175, 145, 115), (95, 75, 55))
    up = client.post(
        f"/api/studio/ingredients/{ing['id']}/assets?stage_label=Gốc",
        headers=HEADERS,
        files={"file": ("house.png", raw_bytes, "image/png")},
    )
    assert up.status_code == 200
    asset1 = up.json()["asset"]
    assert asset1["is_primary"] is True
    assert asset1["stage_label"] == "Gốc"

    # Transform asset1 into vertical 9:16 + brighter warm stage while keeping original history.
    tr = client.post(
        f"/api/studio/ingredients/{ing['id']}/assets/{asset1['id']}/transform",
        headers=HEADERS,
        json={
            "crop_aspect": "9:16",
            "brightness": 1.15,
            "warmth": 0.3,
            "stage_label": "Bước 2",
            "replace": True,
            "keep_history": True,
            "make_primary": True,
        },
    )
    assert tr.status_code == 200
    tr_ing = tr.json()["ingredient"]
    asset2 = tr.json()["asset"]
    assert len(tr_ing["reference_assets"]) == 2
    assert asset2["is_primary"] is True
    assert asset2["stage_label"] == "Bước 2"
    assert asset2["parent_asset_id"] == asset1["id"]
    assert asset2["height"] > asset2["width"]

    # Roll back primary flag to asset1.
    rb = client.patch(
        f"/api/studio/ingredients/{ing['id']}/assets/{asset1['id']}",
        headers=HEADERS,
        json={"make_primary": True},
    )
    assert rb.status_code == 200
    assets_after = rb.json()["ingredient"]["reference_assets"]
    assert next(a for a in assets_after if a["id"] == asset1["id"])["is_primary"] is True
    assert next(a for a in assets_after if a["id"] == asset2["id"])["is_primary"] is False


def test_continuity_gate_blocks_broken_seams_and_renders_xfade(tl_env: tuple[TestClient, Path]):
    client, _ = tl_env
    local_dir = Path(utils.storage_dir("local_videos", create=True))

    # Create two visually matching frames + one pitch-black jarring frame.
    (local_dir / "scene_a.png").write_bytes(
        _patterned_png_bytes(540, 960, (185, 160, 130), (95, 70, 50))
    )
    (local_dir / "scene_b.png").write_bytes(
        _patterned_png_bytes(540, 960, (190, 165, 135), (102, 76, 54))
    )
    black_buf = io.BytesIO()
    Image.new("RGB", (540, 960), (0, 0, 0)).save(black_buf, format="PNG")
    (local_dir / "scene_bad.png").write_bytes(black_buf.getvalue())

    # 1. Create a sequence with scene_a -> scene_bad (broken seam + different @anchor).
    created = client.post(
        "/api/studio/timelines",
        headers=HEADERS,
        json={
            "name": "Cải tạo nhà liền mạch",
            "aspect": "9:16",
            "strict_continuity": True,
            "v1_clips": [
                {
                    "id": "v1_a",
                    "label": "Trước khi dọn",
                    "source_type": "local_material",
                    "filename": "scene_a.png",
                    "trim_start": 0.0,
                    "trim_end": 1.4,
                    "motion": "none",
                    "anchor_ingredient_id": "ing_house",
                },
                {
                    "id": "v1_bad",
                    "label": "Cảnh đứt mạch",
                    "source_type": "local_material",
                    "filename": "scene_bad.png",
                    "trim_start": 0.0,
                    "trim_end": 1.4,
                    "motion": "none",
                    "transition_in": "xfade",
                    "transition_duration": 0.35,
                    "anchor_ingredient_id": "ing_other",
                },
            ],
        },
    )
    assert created.status_code == 200
    tl = created.json()["timeline"]
    tl_id = tl["id"]
    assert tl["continuity"]["strict_gate_passed"] is False
    assert tl["continuity"]["broken_seams_count"] >= 1
    assert tl["continuity"]["seams"][0]["status"] == "broken"

    # Strict Continuity Gate MUST reject render (HTTP 409).
    blocked = client.post(
        f"/api/studio/timelines/{tl_id}/render",
        headers=HEADERS,
        json={"quality": "preview", "wait": True},
    )
    assert blocked.status_code == 409
    assert blocked.json()["code"] == "CONTINUITY_GATE_BLOCKED"

    # 2. Replace scene_bad with visually cohesive scene_b + same @anchor + T1 subtitle.
    fixed = client.patch(
        f"/api/studio/timelines/{tl_id}",
        headers=HEADERS,
        json={
            "v1_clips": [
                {
                    "id": "v1_a",
                    "label": "Trước khi dọn",
                    "source_type": "local_material",
                    "filename": "scene_a.png",
                    "trim_start": 0.0,
                    "trim_end": 1.4,
                    "motion": "zoom_in",
                    "anchor_ingredient_id": "ing_house",
                },
                {
                    "id": "v1_b",
                    "label": "Sau khi dọn",
                    "source_type": "local_material",
                    "filename": "scene_b.png",
                    "trim_start": 0.0,
                    "trim_end": 1.4,
                    "motion": "none",
                    "transition_in": "xfade",
                    "transition_duration": 0.35,
                    "anchor_ingredient_id": "ing_house",
                    "linked_prev_end_frame": True,
                },
            ],
            "t1_items": [
                {
                    "id": "t1_1",
                    "text": "Cải tạo nhà hoang liền mạch",
                    "start_sec": 0.1,
                    "end_sec": 2.2,
                }
            ],
        },
    )
    assert fixed.status_code == 200
    fixed_tl = fixed.json()["timeline"]
    assert fixed_tl["continuity"]["strict_gate_passed"] is True
    assert fixed_tl["continuity"]["overall_score"] >= 78

    # Render real preview MP4 through FFmpeg filtergraph (xfade + zoompan + libass).
    rendered = client.post(
        f"/api/studio/timelines/{tl_id}/render",
        headers=HEADERS,
        json={"quality": "preview", "wait": True},
    )
    assert rendered.status_code == 200, rendered.text
    r_data = rendered.json()
    out_path = Path(r_data["video_path"])
    assert out_path.is_file()
    assert out_path.stat().st_size > 1000
    probed = continuity.probe_media_file(out_path)
    assert probed["media_kind"] == "video"
    assert probed["has_audio"] is True

    # Verify xfade midpoint (~1.2s) has zero black flash (luminance stays well above black).
    ffmpeg_bin = utils.get_ffmpeg_binary()
    mid_jpg = out_path.parent / "mid_check.jpg"
    mid_proc = subprocess.run(
        [
            ffmpeg_bin,
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-ss",
            "1.2",
            "-i",
            str(out_path),
            "-frames:v",
            "1",
            str(mid_jpg),
        ],
        **continuity.subprocess_hidden_kwargs(),
    )
    assert mid_proc.returncode == 0, mid_proc.stderr
    assert mid_jpg.is_file()
    with Image.open(mid_jpg) as img:
        small = img.convert("RGB").resize((16, 16))
        avg_y = sum(0.299 * r + 0.587 * g + 0.114 * b for r, g, b in small.getdata()) / 256.0
    assert avg_y > 40.0


def test_timeline_rename_preserves_name_on_blank_patch(tl_env: tuple[TestClient, Path]):
    client, _ = tl_env
    created = client.post(
        "/api/studio/timelines",
        headers=HEADERS,
        json={"name": "Video 1", "aspect": "9:16"},
    )
    assert created.status_code == 200
    tl_id = created.json()["timeline"]["id"]

    renamed = client.patch(
        f"/api/studio/timelines/{tl_id}",
        headers=HEADERS,
        json={"name": "  Tập 2 - Dọn Sân Vườn  "},
    )
    assert renamed.status_code == 200
    assert renamed.json()["timeline"]["name"] == "Tập 2 - Dọn Sân Vườn"

    blank_patch = client.patch(
        f"/api/studio/timelines/{tl_id}",
        headers=HEADERS,
        json={"name": "   "},
    )
    assert blank_patch.status_code == 200
    assert blank_patch.json()["timeline"]["name"] == "Tập 2 - Dọn Sân Vườn"


def _avg_rgb(img_path: Path) -> tuple[float, float, float]:
    with Image.open(img_path) as img:
        pixels = list(img.convert("RGB").resize((16, 16)).getdata())
    count = len(pixels)
    return (
        sum(p[0] for p in pixels) / count,
        sum(p[1] for p in pixels) / count,
        sum(p[2] for p in pixels) / count,
    )


def test_aac_tail_padding_video_duration_and_boundary_frame_extraction(
    tl_env: tuple[TestClient, Path],
):
    from studio.backend import flow_bridge

    _, tmp_path = tl_env
    ffmpeg_bin = utils.get_ffmpeg_binary()
    mp4_path = tmp_path / "padded_clip.mp4"

    # 2.0s video (red 1s -> blue 1s) muxed with 2.2s AAC audio without -shortest (mimics Veo padding).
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
            "color=c=red:s=160x284:r=24:d=1",
            "-f",
            "lavfi",
            "-i",
            "color=c=blue:s=160x284:r=24:d=1",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=2.2",
            "-filter_complex",
            "[0:v][1:v]concat=n=2:v=1:a=0[v]",
            "-map",
            "[v]",
            "-map",
            "2:a",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            str(mp4_path),
        ],
        timeout=30,
        **continuity.subprocess_hidden_kwargs(),
    )
    assert proc.returncode == 0, proc.stderr

    probed = continuity.probe_media_file(mp4_path)
    assert 1.9 <= probed["duration"] <= 2.05, probed

    end_png = tmp_path / "end_frame.png"
    assert flow_bridge.extract_slot_end_frame(mp4_path, end_png) is True
    r_end, _, b_end = _avg_rgb(end_png)
    assert b_end > r_end + 100, (r_end, b_end)

    # Simulate a pre-fix timeline whose trim_end still equals the 2.20s audio-padded duration.
    inbox_dir = continuity.timeline_dir("tl_pad_test") / "inbox"
    inbox_dir.mkdir(parents=True, exist_ok=True)
    clip_file = inbox_dir / "S01_pad.mp4"
    clip_file.write_bytes(mp4_path.read_bytes())
    info = continuity.extract_clip_boundary_frames(
        {
            "id": "v1_pad_1",
            "source_type": "flow_inbox",
            "filename": "S01_pad.mp4",
            "trim_start": 0.0,
            "trim_end": 2.20,
            "motion": "none",
        },
        timeline_id="tl_pad_test",
        force=True,
    )
    assert info["first_frame"] and info["last_frame"]
    r_first, _, b_first = _avg_rgb(Path(info["first_frame"]))
    r_last, _, b_last = _avg_rgb(Path(info["last_frame"]))
    assert r_first > b_first + 100, (r_first, b_first)
    assert b_last > r_last + 100, (r_last, b_last)
