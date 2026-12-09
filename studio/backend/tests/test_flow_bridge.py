"""Tests for Google Flow Bridge: filename parser, storyboard compiler, End-Frame Relay, and Smart-Fit assembly."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

from fastapi.testclient import TestClient
import pytest

from app.config import config
from app.utils import utils
from studio.backend import continuity, flow_bridge
from studio.backend.server import create_studio_app

TOKEN = "flow-bridge-token-456"
HEADERS = {"x-studio-token": TOKEN}


@pytest.fixture()
def flow_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    tmp_config = tmp_path / "config.toml"
    tmp_config.write_text("", encoding="utf-8")
    monkeypatch.setenv("MPT_HOME", str(tmp_path))
    monkeypatch.setattr(config, "root_dir", str(tmp_path))
    monkeypatch.setattr(config, "config_file", str(tmp_config))
    app = create_studio_app(session_token=TOKEN)
    with TestClient(app) as client:
        yield client, tmp_path


def _make_solid_mp4(dest: Path, *, duration: float, color: str = "#224466", size: str = "360x640") -> None:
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
            f"color=c={color}:s={size}:d={duration:.2f}:r=30",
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
    assert proc.returncode == 0, proc.stderr


def test_parse_flow_filename_variants_and_sanitizer():
    assert flow_bridge.parse_flow_filename("01.mp4") == {
        "kind": "slot",
        "slot_index": 1,
        "part": "",
        "is_preferred_take": False,
    }
    assert flow_bridge.parse_flow_filename("S02_don_co.mp4") == {
        "kind": "slot",
        "slot_index": 2,
        "part": "",
        "is_preferred_take": False,
    }
    assert flow_bridge.parse_flow_filename("scene-03_final.MP4") == {
        "kind": "slot",
        "slot_index": 3,
        "part": "",
        "is_preferred_take": True,
    }
    assert flow_bridge.parse_flow_filename("Cảnh 04 - Hoàn thiện_chọn.mp4") == {
        "kind": "slot",
        "slot_index": 4,
        "part": "",
        "is_preferred_take": True,
    }
    assert flow_bridge.parse_flow_filename("S05a_part.mp4") == {
        "kind": "slot",
        "slot_index": 5,
        "part": "a",
        "is_preferred_take": False,
    }
    assert flow_bridge.parse_flow_filename("S05b_part.mp4") == {
        "kind": "slot",
        "slot_index": 5,
        "part": "b",
        "is_preferred_take": False,
    }
    assert flow_bridge.parse_flow_filename("S02_v2.mp4") == {
        "kind": "slot",
        "slot_index": 2,
        "part": "",
        "is_preferred_take": False,
    }
    assert flow_bridge.parse_flow_filename("bgm_chill.mp3") == {
        "kind": "bgm",
        "slot_index": 0,
        "part": "",
        "is_preferred_take": False,
    }
    # Resolution or trailing non-numbered filenames must not false-match slots.
    assert flow_bridge.parse_flow_filename("1080p_render.mp4") is None
    assert flow_bridge.parse_flow_filename("4k_house.mp4") is None
    assert flow_bridge.parse_flow_filename("intro_nha_hoang.mp4") is None

    assert flow_bridge.sanitize_inbox_filename("Cảnh 02 - Dọn cỏ (1).mp4") == "Canh_02_-_Don_co_1.mp4"


def test_flow_storyboard_upload_end_frame_relay_smart_fit_and_render(flow_env: tuple[TestClient, Path]):
    client, tmp_path = flow_env

    # Create a Location ingredient with a Vietnamese tag.
    ing = client.post(
        "/api/studio/ingredients",
        headers=HEADERS,
        json={
            "name": "Nhà hoang cổ",
            "tag": "nha_hoang",
            "kind": "location",
            "anchor_prompt": "Overgrown abandoned Vietnamese concrete house facade",
        },
    ).json()["ingredient"]

    tl = client.post(
        "/api/studio/timelines",
        headers=HEADERS,
        json={"name": "Flow Demo 3 Canh", "aspect": "9:16"},
    ).json()["timeline"]
    tid = tl["id"]

    # Generate 3-scene Flow storyboard offline (auto_synthesize_tts=False keeps test deterministic offline).
    sb_res = client.post(
        f"/api/studio/timelines/{tid}/flow/storyboard",
        headers=HEADERS,
        json={
            "idea": "Dọn cỏ và rửa sân @nha_hoang từ ngổn ngang tới sáng bóng",
            "scene_count": 3,
            "ingredient_ids": [ing["id"]],
            "auto_synthesize_tts": False,
        },
    )
    assert sb_res.status_code == 200
    sb_data = sb_res.json()
    assert sb_data["total_slots"] == 3
    assert sb_data["matched_count"] == 0
    slots = sb_data["timeline"]["flow_slots"]
    assert len(slots) == 3
    assert slots[0]["flow_mode"] == "ingredients"
    assert slots[1]["flow_mode"] == "frame_relay"
    assert slots[0]["slug_filename"].startswith("S01_")
    assert Path(sb_data["shotlist_path"]).is_file()

    # Generate real tiny MP4 clips covering:
    # - S01 single clip (6.0s -> trimmed smoothly via Smart Fit)
    # - S02 multi-part S02a (2.5s) + S02b (2.5s) AND two takes on S03 (S03_v1.mp4 vs S03_final.mp4)
    # - 1 unmatched file (random_clip.mp4)
    clip_dir = tmp_path / "flow_downloads"
    _make_solid_mp4(clip_dir / "S01_hien_trang.mp4", duration=6.0, color="#335577")
    _make_solid_mp4(clip_dir / "S02a_don_co.mp4", duration=2.5, color="#35587a")
    _make_solid_mp4(clip_dir / "S02b_quet_san.mp4", duration=2.5, color="#385c7e")
    _make_solid_mp4(clip_dir / "S03_v1.mp4", duration=5.0, color="#3a6082")
    _make_solid_mp4(clip_dir / "S03_final.mp4", duration=5.5, color="#3c6486")
    _make_solid_mp4(clip_dir / "random_clip.mp4", duration=2.0, color="#aa2222")

    upload_files = [
        ("files", (p.name, p.read_bytes(), "video/mp4"))
        for p in sorted(clip_dir.iterdir())
    ]
    up_res = client.post(
        f"/api/studio/timelines/{tid}/flow/inbox/upload?auto_sync=true&auto_synthesize_tts=false",
        headers=HEADERS,
        files=upload_files,
    )
    assert up_res.status_code == 200
    up_data = up_res.json()
    assert up_data["matched_count"] == 3
    assert up_data["missing_slots"] == []
    assert up_data["unmatched_files"] == ["random_clip.mp4"]

    updated_tl = up_data["timeline"]
    assert len(updated_tl["v1_clips"]) == 4  # S01 + S02a + S02b + S03
    assert len(updated_tl["a1_clips"]) == 3
    assert len(updated_tl["t1_items"]) == 3

    up_slots = updated_tl["flow_slots"]
    # End-frame PNGs must exist and serve over GET /timelines/media/<id>/end_frames/S01_end_frame.png
    assert up_slots[0]["end_frame_url"]
    assert up_slots[1]["prev_end_frame_url"] == up_slots[0]["end_frame_url"]
    assert up_slots[1]["matched_files"] == ["S02a_don_co.mp4", "S02b_quet_san.mp4"]
    # S03_final.mp4 must beat S03_v1.mp4 automatically, listing S03_v1.mp4 in alternate_takes
    assert up_slots[2]["matched_files"] == ["S03_final.mp4"]
    assert up_slots[2]["alternate_takes"] == ["S03_v1.mp4"]

    ef_path = up_slots[0]["end_frame_url"].split("?", 1)[0]
    ef_res = client.get(ef_path, headers=HEADERS)
    assert ef_res.status_code == 200
    assert ef_res.content[:4] == b"\x89PNG"

    # Swap take on S03 from S03_final.mp4 to S03_v1.mp4.
    swap_res = client.post(
        f"/api/studio/timelines/{tid}/flow/swap-take",
        headers=HEADERS,
        json={"slot_index": 3, "filename": "S03_v1.mp4", "auto_synthesize_tts": False},
    )
    assert swap_res.status_code == 200
    swapped_s3 = swap_res.json()["timeline"]["flow_slots"][2]
    assert swapped_s3["matched_files"] == ["S03_v1.mp4"]
    assert swapped_s3["alternate_takes"] == ["S03_final.mp4"]

    # Render real preview MP4 via FFmpeg from assembled flow_inbox clips.
    render_res = client.post(
        f"/api/studio/timelines/{tid}/render",
        headers=HEADERS,
        json={"quality": "preview", "wait": True},
    )
    assert render_res.status_code == 200, render_res.text
    render_data = render_res.json()
    assert render_data["state"] == 1
    out_file = Path(utils.task_dir(render_data["task_id"])) / "final-1.mp4"
    assert out_file.is_file() and out_file.stat().st_size > 2000


def test_mcp_flow_storyboard_and_sync_tools(flow_env: tuple[TestClient, Path]):
    client, tmp_path = flow_env
    res = client.post(
        "/mcp",
        headers=HEADERS,
        json={
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "studio_upsert_flow_storyboard",
                "arguments": {
                    "name": "MCP Flow Cut",
                    "aspect": "16:9",
                    "auto_synthesize_tts": False,
                    "slots": [
                        {
                            "slot_index": 1,
                            "title_vi": "Toàn cảnh sân vườn",
                            "voiceover_vi": "Buổi sáng khu vườn bắt đầu đón nắng mới.",
                            "veo_prompt_en": "Wide architectural shot of sunlit courtyard, 16:9, no text",
                            "flow_mode": "ingredients",
                        },
                        {
                            "slot_index": 2,
                            "title_vi": "Cận cảnh hiên nhà",
                            "voiceover_vi": "Mặt sàn gỗ vừa được lau sạch bóng.",
                            "veo_prompt_en": "Smooth push in onto clean wooden porch, 16:9, no text",
                            "flow_mode": "frame_relay",
                        },
                    ],
                },
            },
        },
    )
    assert res.status_code == 200
    rpc_result = res.json()["result"]
    assert rpc_result["isError"] is False
    parsed = json.loads(rpc_result["content"][0]["text"])
    tid = parsed["timeline"]["id"]
    assert parsed["total_slots"] == 2

    # Drop numbered video directly in inbox directory on disk and run studio_sync_flow_inbox.
    inbox = Path(parsed["inbox_dir"])
    _make_solid_mp4(inbox / "01.mp4", duration=4.5, color="#334455", size="640x360")
    _make_solid_mp4(inbox / "02.mp4", duration=2.0, color="#364859", size="640x360")

    sync_res = client.post(
        "/mcp",
        headers=HEADERS,
        json={
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "studio_sync_flow_inbox",
                "arguments": {
                    "timeline_id": tid,
                    "pace_mode": "smart_fit",
                    "auto_synthesize_tts": False,
                },
            },
        },
    )
    assert sync_res.status_code == 200
    sync_payload = json.loads(sync_res.json()["result"]["content"][0]["text"])
    assert sync_payload["matched_count"] == 2
    assert len(sync_payload["timeline"]["v1_clips"]) == 2
    # Short clip 2.0s against ~3.4s beat triggers speed slow-down >= 0.78x.
    assert sync_payload["timeline"]["v1_clips"][1]["speed"] < 1.0
    assert sync_payload["timeline"]["v1_clips"][1]["speed"] >= 0.78
