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
    monkeypatch.setattr(flow_bridge, "_has_configured_llm", lambda: False)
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
    shotlist_file = Path(sb_data["shotlist_path"])
    assert shotlist_file.is_file()
    shotlist_text = shotlist_file.read_text(encoding="utf-8")
    assert "## Google Flow Project Instructions" in shotlist_text
    assert "`nha_hoang` -> gọi `@nha_hoang`" in shotlist_text
    compiled_inst = flow_bridge.build_flow_project_instructions(
        {
            "name": "Demo Flow",
            "resolution": "1080p",
            "visual_style_prompt": "Natural overcast light",
            "flow_instructions": "Locked camera tripod",
        },
        [ing],
        aspect="9:16",
        resolution="1080p",
    )
    assert "[PROJECT FORMAT]" in compiled_inst
    assert "Locked camera tripod" in compiled_inst
    assert "@nha_hoang (Flow Ingredient name: nha_hoang" in compiled_inst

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


def test_project_dna_chat_per_slot_upload_and_chained_vs_parallel_generation(
    flow_env, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    client, _ = flow_env

    # 1. Create a project with full DNA (duration, resolution, generator, execution mode).
    p_res = client.post(
        "/api/studio/projects",
        headers=HEADERS,
        json={
            "name": "Kênh Nhà Hoang 4K",
            "template_id": "timelapse_makeover",
            "description": "Cải tạo biệt thự bỏ hoang um tùm",
            "target_duration_sec": 45,
            "resolution": "720p",
            "default_video_generator": "pexels",
            "default_execution_mode": "chained",
            "default_params": {"video_aspect": "16:9"},
            "set_active": True,
        },
    )
    assert p_res.status_code == 200
    project = p_res.json()["project"]
    assert project["target_duration_sec"] == 45
    assert project["resolution"] == "720p"
    assert project["default_video_generator"] == "pexels"
    assert project["default_execution_mode"] == "chained"

    # 2. Verify generators catalog reports manual configured and manual rejection on generate.
    gen_res = client.get("/api/studio/timelines/flow/generators", headers=HEADERS)
    assert gen_res.status_code == 200
    gen_ids = [g["id"] for g in gen_res.json()["generators"]]
    assert "manual" in gen_ids and "gemini_veo" in gen_ids

    # Create a timeline inheriting project DNA.
    tl_res = client.post(
        "/api/studio/timelines",
        headers=HEADERS,
        json={"project_id": project["id"], "name": "Tập 01 Nhà Gỗ"},
    )
    assert tl_res.status_code == 200
    tl = tl_res.json()["timeline"]
    assert tl["aspect"] == "16:9"
    assert tl["resolution"] == "720p"
    assert tl["target_duration_sec"] == 45
    assert tl["flow_generator"] == "pexels"
    assert tl["flow_execution_mode"] == "chained"
    tid = tl["id"]

    # Empty flow refuses generation before spawn; manual generator refuses after spawn.
    empty_err = client.post(
        f"/api/studio/timelines/{tid}/flow/generate",
        headers=HEADERS,
        json={"generator": "manual", "wait": True},
    )
    assert empty_err.status_code == 400
    assert empty_err.json()["code"] == "EMPTY_FLOW_SLOTS"

    # 3. Verify removed flow/chat route returns 404/405, then spawn 2 scenes via /flow/storyboard.
    removed_chat = client.post(
        f"/api/studio/timelines/{tid}/flow/chat",
        headers=HEADERS,
        json={"message": "Lên 3 cảnh dọn cổng biệt thự Đà Lạt"},
    )
    assert removed_chat.status_code in (404, 405)

    chat2 = client.post(
        f"/api/studio/timelines/{tid}/flow/storyboard",
        headers=HEADERS,
        json={"idea": "Dọn cổng biệt thự Đà Lạt", "scene_count": 2, "auto_synthesize_tts": False},
    )
    assert chat2.status_code == 200
    assert len(chat2.json()["timeline"]["flow_slots"]) == 2

    manual_err = client.post(
        f"/api/studio/timelines/{tid}/flow/generate",
        headers=HEADERS,
        json={"generator": "manual", "wait": True},
    )
    assert manual_err.status_code == 400
    assert manual_err.json()["code"] == "GENERATOR_KEY_MISSING"

    # 4. Manual unnumbered upload directly onto Scene Node 2 (`?slot_index=2`).
    raw_upload = tmp_path / "random_flow_download.mp4"
    _make_solid_mp4(raw_upload, duration=3.5, color="#335577", size="640x360")
    with raw_upload.open("rb") as fh:
        up_res = client.post(
            f"/api/studio/timelines/{tid}/flow/inbox/upload?slot_index=2&auto_synthesize_tts=false",
            headers=HEADERS,
            files={"files": ("random_flow_download.mp4", fh, "video/mp4")},
        )
    assert up_res.status_code == 200
    slots_after_up = up_res.json()["timeline"]["flow_slots"]
    assert slots_after_up[1]["selected_file"].startswith("S02_take01_")
    assert "/api/studio/timelines/media/" in slots_after_up[1]["video_url"]
    assert slots_after_up[1]["end_frame_url"].startswith(f"/api/studio/timelines/media/{tid}/end_frames/")

    # 5. Mock pexels adapter + verify chained sequential execution propagates End-Frame from S01 -> S02!
    from studio.backend import flow_generator

    execution_order: list[int] = []
    seen_start_frames: dict[int, bool] = {}

    monkeypatch.setattr(config, "app", {**config.app, "pexels_api_keys": ["dummy-pexels-key"]})

    orig_resolve = flow_generator._resolve_slot_start_image

    def _spy_resolve(tl_arg, slot_arg, inbox_arg, mode_arg):
        img = orig_resolve(tl_arg, slot_arg, inbox_arg, mode_arg)
        seen_start_frames[int(slot_arg["slot_index"])] = img is not None
        return img

    def _fake_material_adapter(*, generator_id, prompt, title_vi, duration_sec, aspect, dest_path):
        import re

        m = re.search(r"S0*(\d+)_", dest_path.name)
        idx = int(m.group(1)) if m else 0
        execution_order.append(idx)
        _make_solid_mp4(dest_path, duration=4.2, color="#446688", size="640x360")

    monkeypatch.setattr(flow_generator, "_resolve_slot_start_image", _spy_resolve)
    monkeypatch.setattr(flow_generator, "_run_material_adapter", _fake_material_adapter)

    gen_chained = client.post(
        f"/api/studio/timelines/{tid}/flow/generate",
        headers=HEADERS,
        json={
            "generator": "pexels",
            "execution_mode": "chained",
            "force_regenerate": True,
            "wait": True,
            "auto_synthesize_tts": False,
        },
    )
    assert gen_chained.status_code == 200
    chained_tl = gen_chained.json()["timeline"]
    assert execution_order == [1, 2]
    assert seen_start_frames[2] is True
    assert chained_tl["flow_slots"][1]["prev_end_frame_url"].endswith("S01_end_frame.png" + chained_tl["flow_slots"][1]["prev_end_frame_url"][chained_tl["flow_slots"][1]["prev_end_frame_url"].find("?v="):])
    assert len(chained_tl["flow_slots"][1]["matched_files"]) == 1
    assert len(chained_tl["flow_slots"][1]["alternate_takes"]) >= 1

    # Also test parallel mode across both nodes.
    execution_order.clear()
    gen_parallel = client.post(
        f"/api/studio/timelines/{tid}/flow/generate",
        headers=HEADERS,
        json={
            "generator": "pexels",
            "execution_mode": "parallel",
            "force_regenerate": True,
            "wait": True,
            "auto_synthesize_tts": False,
        },
    )
    assert gen_parallel.status_code == 200
    assert sorted(execution_order) == [1, 2]

    # 6. Per-video flow_ingredient_ids attachment overrides project pins and flows into chat/generation.
    ing_res = client.post(
        "/api/studio/ingredients",
        headers=HEADERS,
        json={
            "name": "Biệt thự cổ",
            "tag": "bietthu",
            "kind": "location",
            "scope": "project",
            "project_id": project["id"],
            "anchor_prompt": "French colonial stone villa overgrown with ivy",
        },
    )
    assert ing_res.status_code == 200
    ing_id = ing_res.json()["ingredient"]["id"]

    patch_ing = client.patch(
        f"/api/studio/timelines/{tid}",
        headers=HEADERS,
        json={"flow_ingredient_ids": [ing_id]},
    )
    assert patch_ing.status_code == 200
    assert patch_ing.json()["timeline"]["flow_ingredient_ids"] == [ing_id]

    sb_with_ing = client.post(
        f"/api/studio/timelines/{tid}/flow/storyboard",
        headers=HEADERS,
        json={"idea": "Quay mặt tiền", "scene_count": 2, "auto_synthesize_tts": False},
    )
    assert sb_with_ing.status_code == 200
    slots_with_ing = sb_with_ing.json()["timeline"]["flow_slots"]
    assert "bietthu" in slots_with_ing[0]["ingredient_tags"]

    patch_empty = client.patch(
        f"/api/studio/timelines/{tid}",
        headers=HEADERS,
        json={"flow_ingredient_ids": []},
    )
    assert patch_empty.status_code == 200
    assert patch_empty.json()["timeline"]["flow_ingredient_ids"] == []


def test_silent_timelapse_storyboard_preserves_clip_audio_and_full_clip_speed(
    flow_env: tuple[TestClient, Path],
):
    import io

    from PIL import Image

    from studio.backend import flow_generator

    client, tmp_path = flow_env

    def _png_bytes(color: tuple[int, int, int]) -> bytes:
        buf = io.BytesIO()
        Image.new("RGB", (360, 640), color=color).save(buf, format="PNG")
        return buf.getvalue()

    proj = client.post(
        "/api/studio/projects",
        headers=HEADERS,
        json={
            "name": "Dọn Bể Cá ASMR",
            "template_id": "timelapse_makeover",
            "description": "Video dọn dẹp không lời thoại chỉ có tiếng làm việc",
            "target_duration_sec": 40,
            "default_params": {
                "video_aspect": "9:16",
                "voice_name": "",
                "bgm_volume": 0.0,
            },
            "flow_instructions": "Silent 3-Act no speech Hyper-Timelapse ASMR",
        },
    ).json()["project"]

    ing = client.post(
        "/api/studio/ingredients",
        headers=HEADERS,
        json={
            "name": "Hồ cá sân đá",
            "tag": "ho_ca",
            "kind": "location",
            "scope": "project",
            "project_id": proj["id"],
            "anchor_prompt": "Stone courtyard koi pond",
        },
    ).json()["ingredient"]

    k1 = client.post(
        f"/api/studio/ingredients/{ing['id']}/assets?stage_label=K1_ban",
        headers=HEADERS,
        files={"file": ("K1_ban.png", _png_bytes((30, 50, 30)), "image/png")},
    ).json()["asset"]
    k2 = client.post(
        f"/api/studio/ingredients/{ing['id']}/assets?stage_label=K2_sach",
        headers=HEADERS,
        files={"file": ("K2_sach.png", _png_bytes((120, 180, 220)), "image/png")},
    ).json()["asset"]

    tl = client.post(
        "/api/studio/timelines",
        headers=HEADERS,
        json={"project_id": proj["id"], "name": "Tập 1 - Hồ Cá", "aspect": "9:16"},
    ).json()["timeline"]
    tid = tl["id"]

    sb = client.post(
        f"/api/studio/timelines/{tid}/flow/storyboard",
        headers=HEADERS,
        json={
            "idea": "Dọn hồ cá @ho_ca 3 hồi không thoại",
            "scene_count": 3,
            "ingredient_ids": [ing["id"]],
            "auto_synthesize_tts": False,
        },
    )
    assert sb.status_code == 200
    sb_tl = sb.json()["timeline"]
    assert sb_tl["a1_clips"] == []
    assert sb_tl["t1_items"] == []
    slots = sb_tl["flow_slots"]
    assert len(slots) == 3
    assert all(s["voiceover_vi"] == "" for s in slots)
    assert slots[0]["target_speed"] == 1.0
    assert slots[1]["target_speed"] >= 1.5
    assert slots[1]["recommended_flow_seconds"] == 8
    assert slots[2]["target_speed"] == 1.0

    # Bind keyframe pair K1 -> K2 onto S02 and verify Gemini Veo start/end resolver finds both files.
    slots[1]["start_asset_id"] = k1["id"]
    slots[1]["end_asset_id"] = k2["id"]
    patched = client.patch(
        f"/api/studio/timelines/{tid}",
        headers=HEADERS,
        json={"flow_slots": slots},
    ).json()["timeline"]
    inbox_dir = flow_bridge.flow_inbox_dir(tid, create=True)
    start_path = flow_generator._resolve_slot_start_image(patched, patched["flow_slots"][1], inbox_dir, "parallel")
    end_path = flow_generator._resolve_slot_end_image(patched, patched["flow_slots"][1])
    assert start_path is not None and start_path.is_file()
    assert end_path is not None and end_path.is_file()
    assert start_path != end_path

    # Upload 8s source clips -> S02 timelapse keeps full 0->8.0s played at 1.6x (5.0s) with volume=1.0.
    clip_dir = tmp_path / "silent_clips"
    _make_solid_mp4(clip_dir / "S01_open.mp4", duration=5.0, color="#223322")
    _make_solid_mp4(clip_dir / "S02_clean.mp4", duration=8.0, color="#446655")
    _make_solid_mp4(clip_dir / "S03_reveal.mp4", duration=6.0, color="#77aa99")
    upload_res = client.post(
        f"/api/studio/timelines/{tid}/flow/inbox/upload?auto_sync=true&auto_synthesize_tts=false",
        headers=HEADERS,
        files=[("files", (p.name, p.read_bytes(), "video/mp4")) for p in sorted(clip_dir.iterdir())],
    )
    assert upload_res.status_code == 200
    synced = upload_res.json()["timeline"]
    assert synced["a1_clips"] == []
    assert synced["t1_items"] == []
    assert len(synced["v1_clips"]) == 3
    assert all(c["volume"] == 1.0 for c in synced["v1_clips"])
    assert synced["v1_clips"][0]["speed"] == 1.0
    assert synced["v1_clips"][1]["trim_start"] == 0.0
    assert synced["v1_clips"][1]["trim_end"] == 8.0
    assert synced["v1_clips"][1]["speed"] == 1.6
    assert synced["v1_clips"][2]["speed"] == 1.0
    assert abs(synced["v1_layout"][1]["effective_duration"] - 5.0) < 0.05


def test_silent_timelapse_8_scene_slow_macro_bookends(
    flow_env: tuple[TestClient, Path],
):
    client, _ = flow_env
    proj = client.post(
        "/api/studio/projects",
        headers=HEADERS,
        json={
            "name": "Hiên Gỗ ASMR",
            "template_id": "timelapse_makeover",
            "description": "Video dọn dẹp 3 hồi không lời thoại",
            "target_duration_sec": 42,
            "default_params": {
                "video_aspect": "9:16",
                "voice_name": "",
                "bgm_volume": 0.0,
            },
            "flow_instructions": "Silent 3-Act no speech Hyper-Timelapse ASMR",
        },
    ).json()["project"]

    tl = client.post(
        "/api/studio/timelines",
        headers=HEADERS,
        json={"project_id": proj["id"], "name": "Tập 3 - Hiên Gỗ", "aspect": "9:16"},
    ).json()["timeline"]

    # Deterministic 8-scene generation via storyboard endpoint (when no LLM key is set).
    chat_res = client.post(
        f"/api/studio/timelines/{tl['id']}/flow/storyboard",
        headers=HEADERS,
        json={"idea": "Dọn hiên gỗ rừng thông", "scene_count": 8, "auto_synthesize_tts": False},
    )
    assert chat_res.status_code == 200
    slots = chat_res.json()["timeline"]["flow_slots"]
    assert len(slots) == 8
    assert all(s["voiceover_vi"] == "" for s in slots)
    assert slots[0]["target_speed"] <= 1.0 and "macro" in slots[0]["camera_motion"]
    assert all(s["target_speed"] >= 1.5 and s["recommended_flow_seconds"] == 8 for s in slots[1:3])
    assert slots[3]["target_speed"] == 1.0 and slots[3]["target_playback_sec"] == 2.5 and "macro" in slots[3]["camera_motion"]
    assert all(s["target_speed"] >= 1.5 and s["recommended_flow_seconds"] == 8 for s in slots[4:6])
    assert slots[6]["target_speed"] == 0.95 and "macro" in slots[6]["camera_motion"]
    assert slots[7]["target_speed"] == 1.0


def test_slot_ingredient_isolation_prevents_cross_episode_image_leakage(
    flow_env: tuple[TestClient, Path],
):
    import io

    from PIL import Image

    from studio.backend import flow_generator

    client, _ = flow_env
    buf = io.BytesIO()
    Image.new("RGB", (360, 640), color=(40, 80, 60)).save(buf, format="PNG")

    proj = client.post(
        "/api/studio/projects",
        headers=HEADERS,
        json={"name": "Multi Episode Project", "template_id": "timelapse_makeover"},
    ).json()["project"]

    hien = client.post(
        "/api/studio/ingredients",
        headers=HEADERS,
        json={"name": "Hiên gỗ", "tag": "hien_go_tra", "kind": "location", "project_id": proj["id"]},
    ).json()["ingredient"]
    nha = client.post(
        "/api/studio/ingredients",
        headers=HEADERS,
        json={"name": "Nhà hoang", "tag": "nha_hoang", "kind": "location", "project_id": proj["id"]},
    ).json()["ingredient"]
    client.post(
        f"/api/studio/ingredients/{nha['id']}/assets?stage_label=S01",
        headers=HEADERS,
        files={"file": ("nha_hoang.png", buf.getvalue(), "image/png")},
    )

    tl = client.post(
        "/api/studio/timelines",
        headers=HEADERS,
        json={
            "project_id": proj["id"],
            "name": "Tập 3 - Hiên Gỗ",
            "aspect": "9:16",
            "flow_ingredient_ids": [hien["id"], nha["id"]],
        },
    ).json()["timeline"]

    inbox_dir = flow_bridge.flow_inbox_dir(tl["id"], create=True)
    slot_only_hien = {
        "slot_index": 1,
        "flow_mode": "ingredients",
        "anchor_ingredient_id": hien["id"],
        "ingredient_tags": ["hien_go_tra"],
    }
    assert flow_generator._resolve_slot_start_image(tl, slot_only_hien, inbox_dir, "chained") is None
    assert flow_generator._candidate_ingredient_ids(tl, slot_only_hien)[1] == [hien["id"]]


def test_project_resolution_patch_propagates_to_inherited_timelines_preserving_overrides(
    flow_env: tuple[TestClient, Path],
):
    client, _ = flow_env
    proj = client.post(
        "/api/studio/projects",
        headers=HEADERS,
        json={"name": "Resolution Sync", "resolution": "1080p"},
    ).json()["project"]
    pid = proj["id"]

    tl1 = client.post(
        "/api/studio/timelines",
        headers=HEADERS,
        json={"project_id": pid, "name": "Tập 1"},
    ).json()["timeline"]
    tl2 = client.post(
        "/api/studio/timelines",
        headers=HEADERS,
        json={"project_id": pid, "name": "Tập 2"},
    ).json()["timeline"]
    assert tl1["resolution"] == "1080p"
    assert tl2["resolution"] == "1080p"

    # Override Tập 2 to 4k independently while leaving Tập 1 on inherited 1080p.
    res_override = client.patch(
        f"/api/studio/timelines/{tl2['id']}",
        headers=HEADERS,
        json={"resolution": "4k"},
    )
    assert res_override.status_code == 200
    assert res_override.json()["timeline"]["resolution"] == "4k"

    # Patch project resolution to 720p -> Tập 1 updates to 720p, Tập 2 keeps 4k.
    res_patch = client.patch(
        f"/api/studio/projects/{pid}",
        headers=HEADERS,
        json={"resolution": "720p"},
    )
    assert res_patch.status_code == 200
    assert res_patch.json()["project"]["resolution"] == "720p"

    got_tl1 = client.get(f"/api/studio/timelines/{tl1['id']}?audit=false", headers=HEADERS).json()[
        "timeline"
    ]
    got_tl2 = client.get(f"/api/studio/timelines/{tl2['id']}?audit=false", headers=HEADERS).json()[
        "timeline"
    ]
    assert got_tl1["resolution"] == "720p"
    assert got_tl2["resolution"] == "4k"


def test_flow_generation_failure_bumps_updated_at_and_omni_interactions_api(
    flow_env: tuple[TestClient, Path],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    import base64
    import io
    from types import SimpleNamespace

    from google import genai
    from PIL import Image

    from studio.backend import flow_generator

    client, _ = flow_env

    def _png_bytes(color: tuple[int, int, int]) -> bytes:
        buf = io.BytesIO()
        Image.new("RGB", (360, 640), color=color).save(buf, format="PNG")
        return buf.getvalue()

    monkeypatch.setattr(
        config,
        "app",
        {
            **config.app,
            "gemini_api_key": "test-gemini-key",
            "gemini_model_name": "gemini-omni-1.2-flash",
            "gemini_veo_model": "",
        },
    )

    ing = client.post(
        "/api/studio/ingredients",
        headers=HEADERS,
        json={"name": "Hồ đá", "tag": "ho_da", "kind": "location"},
    ).json()["ingredient"]
    k1 = client.post(
        f"/api/studio/ingredients/{ing['id']}/assets?stage_label=K1",
        headers=HEADERS,
        files={"file": ("k1.png", _png_bytes((20, 40, 20)), "image/png")},
    ).json()["asset"]
    k2 = client.post(
        f"/api/studio/ingredients/{ing['id']}/assets?stage_label=K2",
        headers=HEADERS,
        files={"file": ("k2.png", _png_bytes((150, 200, 220)), "image/png")},
    ).json()["asset"]

    tl = client.post(
        "/api/studio/timelines",
        headers=HEADERS,
        json={"name": "Omni Test", "aspect": "9:16"},
    ).json()["timeline"]
    tid = tl["id"]
    client.post(
        f"/api/studio/timelines/{tid}/flow/storyboard",
        headers=HEADERS,
        json={
            "idea": "Dọn hồ @ho_da",
            "scene_count": 1,
            "ingredient_ids": [ing["id"]],
            "slots": [
                {
                    "slot_index": 1,
                    "title_vi": "Dọn sạch",
                    "voiceover_vi": "",
                    "veo_prompt_en": "Locked tripod timelapse cleanup, zero talking, no text",
                    "flow_mode": "ingredients",
                    "start_asset_id": k1["id"],
                    "end_asset_id": k2["id"],
                    "recommended_flow_seconds": 8,
                    "target_speed": 1.6,
                }
            ],
            "auto_synthesize_tts": False,
        },
    )

    sample_mp4 = tmp_path / "omni_clip.mp4"
    _make_solid_mp4(sample_mp4, duration=4.0, color="#336699")
    b64_mp4 = base64.b64encode(sample_mp4.read_bytes()).decode("ascii")
    captured: dict[str, object] = {}

    class _FakeInteractions:
        def create(self, **kwargs):
            captured["create"] = kwargs
            return SimpleNamespace(id="ix_test_1", status="in_progress", output_video=None)

        def get(self, *, id: str):
            captured["get_id"] = id
            return SimpleNamespace(
                id=id,
                status="completed",
                output_video=SimpleNamespace(data=b64_mp4, uri=None),
            )

        def cancel(self, *, id: str):
            return SimpleNamespace(id=id, status="cancelled")

    monkeypatch.setattr(
        genai,
        "Client",
        lambda **_kw: SimpleNamespace(interactions=_FakeInteractions()),
    )

    import threading

    out_path = flow_bridge.flow_inbox_dir(tid, create=True) / "S01_take01_omni.mp4"
    tl_loaded = client.get(f"/api/studio/timelines/{tid}?audit=false", headers=HEADERS).json()["timeline"]
    slot0 = tl_loaded["flow_slots"][0]
    start_p = flow_generator._resolve_slot_start_image(tl_loaded, slot0, out_path.parent, "parallel")
    end_p = flow_generator._resolve_slot_end_image(tl_loaded, slot0)

    flow_generator._run_gemini_veo(
        prompt=slot0["veo_prompt_en"],
        duration_sec=8,
        aspect="9:16",
        resolution="720p",
        start_image=start_p,
        end_image=end_p,
        dest_path=out_path,
        cancel_event=threading.Event(),
    )
    assert out_path.is_file() and out_path.stat().st_size > 1000
    create_kw = captured["create"]
    assert create_kw["model"] == "gemini-omni-1.2-flash"
    assert create_kw["response_modalities"] == ["video"]
    assert create_kw["response_format"]["aspect_ratio"] == "9:16"
    assert create_kw["response_format"]["duration"] == "8s"
    assert isinstance(create_kw["input"], list) and len(create_kw["input"]) == 3
    assert create_kw["input"][0]["type"] == "image" and create_kw["input"][1]["type"] == "image"
    assert captured["get_id"] == "ix_test_1"

    # Now verify _generate_one_slot_clip bumps timeline.updated_at when generation fails.
    def _boom(**_kw):
        raise RuntimeError("Omni upstream quota limit")

    monkeypatch.setattr(flow_generator, "_run_gemini_veo", _boom)
    tl_before = client.get(f"/api/studio/timelines/{tid}?audit=false", headers=HEADERS).json()["timeline"]
    before_ts = float(tl_before["updated_at"])
    client.patch(
        f"/api/studio/timelines/{tid}",
        headers=HEADERS,
        json={"flow_slots": [{**slot0, "status": "missing", "matched_files": [], "selected_file": ""}]},
    )

    gen_res = client.post(
        f"/api/studio/timelines/{tid}/flow/generate",
        headers=HEADERS,
        json={"generator": "gemini_veo", "execution_mode": "parallel", "force_regenerate": True, "wait": True},
    )
    assert gen_res.status_code == 500
    tl_after = client.get(f"/api/studio/timelines/{tid}?audit=false", headers=HEADERS).json()["timeline"]
    assert tl_after["flow_slots"][0]["status"] == "failed"
    assert "Omni upstream quota limit" in tl_after["flow_slots"][0]["status_note"]
    assert float(tl_after["updated_at"]) > before_ts


def test_viral_8_scene_template_auto_flash_hook_and_trimmed_timings(
    flow_env: tuple[TestClient, Path],
):
    client, tmp_path = flow_env
    proj = client.post(
        "/api/studio/projects",
        headers=HEADERS,
        json={
            "name": "Dr. Cleaner Viral Test",
            "template_id": "timelapse_makeover",
        },
    ).json()["project"]
    assert proj["target_duration_sec"] == 26
    assert proj["default_params"]["voice_name"] == ""
    assert proj["default_params"]["flash_hook_sec"] == 0.0

    tl = client.post(
        "/api/studio/timelines",
        headers=HEADERS,
        json={"project_id": proj["id"], "name": "Viral Ep 1", "aspect": "9:16"},
    ).json()["timeline"]
    tid = tl["id"]
    assert tl["flash_hook_sec"] == 0.0

    chat_res = client.post(
        f"/api/studio/timelines/{tid}/flow/storyboard",
        headers=HEADERS,
        json={"idea": "Dọn sân gạch cổ bỏ hoang", "scene_count": 8, "auto_synthesize_tts": False},
    )
    assert chat_res.status_code == 200
    slots = chat_res.json()["timeline"]["flow_slots"]
    assert len(slots) == 8
    assert all(s["voiceover_vi"] == "" for s in slots)
    assert [s["target_playback_sec"] for s in slots] == [1.8, None, None, 2.5, None, None, 2.0, 3.1]
    assert [s["target_speed"] for s in slots] == [1.0, 1.9, 1.7, 1.0, 2.0, 1.85, 0.95, 1.0]
    assert [s["flow_mode"] for s in slots] == [
        "ingredients",
        "scene_break",
        "frame_relay",
        "scene_break",
        "scene_break",
        "frame_relay",
        "scene_break",
        "scene_break",
    ]
    assert "first stroke" in slots[0]["camera_motion"] or "macro" in slots[0]["camera_motion"]

    clip_dir = tmp_path / "viral_8_clips"
    durations = (5.0, 8.0, 8.0, 5.0, 8.0, 8.0, 5.0, 5.0)
    files_to_up = []
    for idx, dur in enumerate(durations, start=1):
        fpath = clip_dir / f"S{idx:02d}_clip.mp4"
        _make_solid_mp4(fpath, duration=dur, color="#335544")
        files_to_up.append(("files", (fpath.name, fpath.read_bytes(), "video/mp4")))

    upload_res = client.post(
        f"/api/studio/timelines/{tid}/flow/inbox/upload?auto_sync=true&auto_synthesize_tts=false",
        headers=HEADERS,
        files=files_to_up,
    )
    assert upload_res.status_code == 200
    synced = upload_res.json()["timeline"]
    v1 = synced["v1_clips"]
    assert len(v1) == 8
    assert all(c["volume"] == 1.0 for c in v1)
    assert v1[0]["trim_end"] == 1.8
    assert v1[0]["transition_in"] == "none"
    assert v1[1]["trim_start"] == 0.0 and v1[1]["trim_end"] == 8.0
    assert v1[1]["intentional_scene_break"] is True
    assert v1[2]["trim_start"] == 0.0 and v1[2]["trim_end"] == 8.0
    assert v1[3]["trim_end"] == 2.5 and v1[3]["speed"] == 1.0
    assert v1[3]["intentional_scene_break"] is True
    assert v1[4]["intentional_scene_break"] is True
    assert v1[4]["trim_start"] == 0.0 and v1[4]["trim_end"] == 8.0
    assert v1[5]["trim_start"] == 0.0 and v1[5]["trim_end"] == 8.0
    assert abs(v1[6]["trim_end"] - 1.9) < 0.02
    assert v1[6]["speed"] == 0.95
    assert v1[7]["trim_end"] == 3.1
    assert v1[7]["speed"] == 1.0
    assert 24.5 <= synced["total_duration"] <= 27.0
    assert synced["continuity"]["strict_gate_passed"] is True
    assert synced["a1_clips"] == []
    assert synced["t1_items"] == []

    # Verify opt-in flash_hook_sec still works and keeps audio enabled (no mute gap).
    client.patch(
        f"/api/studio/timelines/{tid}",
        headers=HEADERS,
        json={"flash_hook_sec": 0.45},
    )
    opt_sync = client.post(
        f"/api/studio/timelines/{tid}/flow/sync",
        headers=HEADERS,
        json={"auto_synthesize_tts": False},
    )
    assert opt_sync.status_code == 200
    opt_v1 = opt_sync.json()["timeline"]["v1_clips"]
    assert len(opt_v1) == 9
    assert opt_v1[0]["label"].startswith("H0")
    assert opt_v1[0]["filename"].startswith("S08_")
    assert abs((opt_v1[0]["trim_end"] - opt_v1[0]["trim_start"]) - 0.45) < 0.01
    assert opt_v1[0]["volume"] == 1.0


def test_shopee_ai_kol_template_4_scene_hybrid_and_safe_subtitle_y(
    flow_env: tuple[TestClient, Path],
):
    client, tmp_path = flow_env
    proj_res = client.post(
        "/api/studio/projects",
        headers=HEADERS,
        json={"name": "KOL AI Shopee Chubby", "template_id": "shopee_ai_kol"},
    )
    assert proj_res.status_code == 200
    proj = proj_res.json()["project"]
    assert proj["target_duration_sec"] == 16
    assert proj["default_execution_mode"] == "chained"
    assert proj["social_defaults"]["facebook_mode"] == "reels"
    assert "HYBRID 4-SCENE STRUCTURE" in proj["flow_instructions"]

    tl = client.post(
        "/api/studio/timelines",
        headers=HEADERS,
        json={"project_id": proj["id"], "name": "Shopee Outfit Ep 1"},
    ).json()["timeline"]
    tid = tl["id"]
    assert tl["target_duration_sec"] == 16
    assert tl["flow_execution_mode"] == "chained"
    assert tl["subtitle_style"]["y_pct"] == 72.0
    assert tl["subtitle_style"]["max_width_pct"] == 82.0
    assert tl["subtitle_style"]["font_size"] == 56

    chat_res = client.post(
        f"/api/studio/timelines/{tid}/flow/storyboard",
        headers=HEADERS,
        json={
            "idea": "Set blazer cộc tay phối chân váy chữ A che bụng dưới đi làm",
            "scene_count": 4,
            "auto_synthesize_tts": False,
        },
    )
    assert chat_res.status_code == 200
    slots = chat_res.json()["timeline"]["flow_slots"]
    assert len(slots) == 4
    assert [s["flow_mode"] for s in slots] == [
        "ingredients",
        "frame_relay",
        "scene_break",
        "frame_relay",
    ]
    assert [s["target_playback_sec"] for s in slots] == [3.0, 5.0, 5.0, 3.0]
    assert [s["recommended_flow_seconds"] for s in slots] == [5, 5, 5, 5]
    assert all(s["target_speed"] is None for s in slots)
    assert all(bool(s["voiceover_vi"].strip()) for s in slots)

    clip_dir = tmp_path / "shopee_4_clips"
    files_to_up = []
    for idx in range(1, 5):
        fpath = clip_dir / f"S{idx:02d}_kol.mp4"
        _make_solid_mp4(fpath, duration=5.5, color="#445566")
        files_to_up.append(("files", (fpath.name, fpath.read_bytes(), "video/mp4")))

    upload_res = client.post(
        f"/api/studio/timelines/{tid}/flow/inbox/upload?auto_sync=true&auto_synthesize_tts=false",
        headers=HEADERS,
        files=files_to_up,
    )
    assert upload_res.status_code == 200
    synced = upload_res.json()["timeline"]
    v1 = synced["v1_clips"]
    assert len(v1) == 4
    assert all(c["volume"] == 0.0 for c in v1)
    assert v1[1]["linked_prev_end_frame"] is True
    assert v1[2]["intentional_scene_break"] is True
    assert v1[2]["transition_in"] == "none"
    assert v1[3]["linked_prev_end_frame"] is True
    assert len(synced["a1_clips"]) == 4
    assert len(synced["t1_items"]) == 4


def test_gemini_omni_and_veo3_send_scene_ingredient_reference_images(
    flow_env: tuple[TestClient, Path],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    import base64
    import io
    import threading
    from types import SimpleNamespace

    from google import genai
    from PIL import Image

    from studio.backend import flow_generator

    client, _ = flow_env

    def _png(color: tuple[int, int, int]) -> bytes:
        buf = io.BytesIO()
        Image.new("RGB", (128, 128), color=color).save(buf, format="PNG")
        return buf.getvalue()

    pond = client.post(
        "/api/studio/ingredients",
        headers=HEADERS,
        json={"name": "Hồ cá", "tag": "ho_ca_san_da", "kind": "location"},
    ).json()["ingredient"]
    worker = client.post(
        "/api/studio/ingredients",
        headers=HEADERS,
        json={"name": "Thợ dọn", "tag": "tho_don_dep", "kind": "character"},
    ).json()["ingredient"]
    tools = client.post(
        "/api/studio/ingredients",
        headers=HEADERS,
        json={"name": "Dụng cụ ASMR", "tag": "dung_cu_asmr", "kind": "product"},
    ).json()["ingredient"]

    k1_bytes = _png((10, 10, 10))
    k2_bytes = _png((10, 200, 10))
    k3_bytes = _png((10, 10, 200))
    worker_bytes = _png((220, 40, 40))
    tools_bytes = _png((220, 220, 40))

    client.post(
        f"/api/studio/ingredients/{pond['id']}/assets?stage_label=K1",
        headers=HEADERS,
        files={"file": ("k1.png", k1_bytes, "image/png")},
    )
    k2 = client.post(
        f"/api/studio/ingredients/{pond['id']}/assets?stage_label=K2",
        headers=HEADERS,
        files={"file": ("k2.png", k2_bytes, "image/png")},
    ).json()["asset"]
    k3 = client.post(
        f"/api/studio/ingredients/{pond['id']}/assets?stage_label=K3",
        headers=HEADERS,
        files={"file": ("k3.png", k3_bytes, "image/png")},
    ).json()["asset"]
    client.post(
        f"/api/studio/ingredients/{worker['id']}/assets?stage_label=Main",
        headers=HEADERS,
        files={"file": ("worker.png", worker_bytes, "image/png")},
    )
    client.post(
        f"/api/studio/ingredients/{tools['id']}/assets?stage_label=Main",
        headers=HEADERS,
        files={"file": ("tools.png", tools_bytes, "image/png")},
    )

    tl = client.post(
        "/api/studio/timelines",
        headers=HEADERS,
        json={"name": "Multi Ref Test", "aspect": "9:16"},
    ).json()["timeline"]
    tid = tl["id"]
    client.post(
        f"/api/studio/timelines/{tid}/flow/storyboard",
        headers=HEADERS,
        json={
            "idea": "Cleanup @ho_ca_san_da with @tho_don_dep and @dung_cu_asmr",
            "scene_count": 1,
            "ingredient_ids": [pond["id"], worker["id"], tools["id"]],
            "slots": [
                {
                    "slot_index": 1,
                    "title_vi": "Cạo rêu",
                    "voiceover_vi": "",
                    "veo_prompt_en": "Locked camera timelapse cleanup",
                    "flow_mode": "frame_relay",
                    "anchor_ingredient_id": pond["id"],
                    "ingredient_tags": ["ho_ca_san_da", "tho_don_dep", "dung_cu_asmr"],
                    "start_asset_id": k2["id"],
                    "end_asset_id": k3["id"],
                    "recommended_flow_seconds": 5,
                }
            ],
            "auto_synthesize_tts": False,
        },
    )

    tl_loaded = client.get(f"/api/studio/timelines/{tid}?audit=false", headers=HEADERS).json()["timeline"]
    slot0 = tl_loaded["flow_slots"][0]
    inbox_dir = flow_bridge.flow_inbox_dir(tid, create=True)
    start_p = flow_generator._resolve_slot_start_image(tl_loaded, slot0, inbox_dir, "parallel")
    end_p = flow_generator._resolve_slot_end_image(tl_loaded, slot0)
    all_ing, _ = flow_generator._candidate_ingredient_ids(tl_loaded, slot0)
    rep_ids = {
        iid
        for iid in (
            flow_generator._ingredient_id_for_asset(all_ing, slot0["start_asset_id"]),
            flow_generator._ingredient_id_for_asset(all_ing, slot0["end_asset_id"]),
        )
        if iid
    }
    extra_refs = flow_generator._resolve_slot_reference_images(
        tl_loaded,
        slot0,
        exclude_paths=[p for p in (start_p, end_p) if p],
        exclude_ing_ids=rep_ids,
        max_refs=3,
    )
    assert [r["tag"] for r in extra_refs] == ["tho_don_dep", "dung_cu_asmr"]

    sample_mp4 = tmp_path / "ref_clip.mp4"
    _make_solid_mp4(sample_mp4, duration=3.0, color="#336699")
    mp4_bytes = sample_mp4.read_bytes()
    b64_mp4 = base64.b64encode(mp4_bytes).decode("ascii")

    # 1. Gemini Omni sends start K2 + end K3 + extra refs (no K1) with labeled prompt.
    omni_captured: dict[str, object] = {}

    class _FakeInteractions:
        def create(self, **kwargs):
            omni_captured["create"] = kwargs
            return SimpleNamespace(
                id="ix_ref_1",
                status="completed",
                output_video=SimpleNamespace(data=b64_mp4, uri=None),
            )

    monkeypatch.setattr(
        config,
        "app",
        {
            **config.app,
            "gemini_api_key": "test-key",
            "gemini_model_name": "gemini-omni-1.2-flash",
            "gemini_veo_model": "",
        },
    )
    monkeypatch.setattr(genai, "Client", lambda **_kw: SimpleNamespace(interactions=_FakeInteractions()))

    out_omni = inbox_dir / "S01_omni.mp4"
    flow_generator._run_gemini_veo(
        prompt=slot0["veo_prompt_en"],
        duration_sec=5,
        aspect="9:16",
        resolution="720p",
        start_image=start_p,
        end_image=end_p,
        reference_images=extra_refs,
        dest_path=out_omni,
        cancel_event=threading.Event(),
    )
    parts = omni_captured["create"]["input"]
    assert len(parts) == 5
    img_parts = parts[:4]
    assert all(p["type"] == "image" for p in img_parts)
    assert img_parts[0]["data"] == base64.b64encode(k2_bytes).decode("ascii")
    assert img_parts[1]["data"] == base64.b64encode(k3_bytes).decode("ascii")
    assert img_parts[2]["data"] == base64.b64encode(worker_bytes).decode("ascii")
    assert img_parts[3]["data"] == base64.b64encode(tools_bytes).decode("ascii")
    text_part = parts[4]["text"]
    assert "Image 1" in text_part and "Image 2" in text_part
    assert "Image 3 is @tho_don_dep" in text_part
    assert "Image 4 is @dung_cu_asmr" in text_part

    # 2. Gemini Veo 3.1 frame conditioning: start+end -> duration 8, no reference_images.
    veo_calls: list[dict[str, object]] = []

    class _FakeModels:
        def generate_videos(self, **kwargs):
            veo_calls.append(kwargs)
            return SimpleNamespace(
                done=True,
                response=SimpleNamespace(generated_videos=[SimpleNamespace(video="vid_1")]),
            )

    class _FakeFiles:
        def download(self, *, file):
            _ = file
            return mp4_bytes

    monkeypatch.setattr(
        config,
        "app",
        {
            **config.app,
            "gemini_api_key": "test-key",
            "gemini_veo_model": "veo-3.1-generate-preview",
        },
    )
    monkeypatch.setattr(
        genai,
        "Client",
        lambda **_kw: SimpleNamespace(models=_FakeModels(), files=_FakeFiles()),
    )

    flow_generator._run_gemini_veo(
        prompt="Frame interpolation",
        duration_sec=5,
        aspect="9:16",
        resolution="720p",
        start_image=start_p,
        end_image=end_p,
        reference_images=extra_refs,
        prefer_reference_images=False,
        dest_path=inbox_dir / "S01_veo_frames.mp4",
        cancel_event=threading.Event(),
    )
    assert veo_calls[-1]["image"] is not None
    cfg_frames = veo_calls[-1]["config"]
    assert cfg_frames.last_frame is not None
    assert cfg_frames.duration_seconds == 8
    assert not cfg_frames.reference_images

    # 3. Gemini Veo 3.1 pure multi-ingredient mode: reference_images only, image=None, duration 8.
    flow_generator._run_gemini_veo(
        prompt="Multi ingredient scene",
        duration_sec=5,
        aspect="9:16",
        resolution="720p",
        start_image=start_p,
        end_image=None,
        reference_images=extra_refs,
        prefer_reference_images=True,
        dest_path=inbox_dir / "S01_veo_refs.mp4",
        cancel_event=threading.Event(),
    )
    assert veo_calls[-1]["image"] is None
    cfg_refs = veo_calls[-1]["config"]
    assert cfg_refs.last_frame is None
    assert cfg_refs.duration_seconds == 8
    assert len(cfg_refs.reference_images) == 2
    assert all(str(r.reference_type).endswith("ASSET") for r in cfg_refs.reference_images)


def test_wavespeed_i2v_uses_start_frame_strips_tags_and_records_cost(
    flow_env: tuple[TestClient, Path],
    monkeypatch: pytest.MonkeyPatch,
):
    import io
    from types import SimpleNamespace

    from PIL import Image

    from studio.backend import flow_generator

    client, tmp_path = flow_env

    proj = client.post(
        "/api/studio/projects",
        headers=HEADERS,
        json={
            "name": "WaveSpeed Trial Drama",
            "template_id": "clean_documentary",
            "default_params": {"video_aspect": "9:16"},
        },
    ).json()["project"]

    client.post(
        "/api/studio/ingredients",
        headers=HEADERS,
        json={
            "name": "Elena Vargas",
            "tag": "elena",
            "kind": "character",
            "scope": "project",
            "project_id": proj["id"],
            "anchor_prompt": "Young woman in white blouse",
        },
    )

    tl = client.post(
        "/api/studio/timelines",
        headers=HEADERS,
        json={"project_id": proj["id"], "name": "Ep 1 WaveSpeed Test", "aspect": "9:16"},
    ).json()["timeline"]
    tid = tl["id"]

    client.post(
        f"/api/studio/timelines/{tid}/flow/storyboard",
        headers=HEADERS,
        json={
            "idea": "Boardroom signing",
            "slots": [
                {
                    "slot_index": 1,
                    "title_vi": "Ky don lanh lung",
                    "slug_filename": "S01_ky_don.mp4",
                    "voiceover_vi": "Elena signed calmly.",
                    "veo_prompt_en": "[I2V VIDEO] @elena signs contract calmly at @sala_juntas.",
                    "recommended_flow_seconds": 8,
                }
            ],
            "auto_synthesize_tts": False,
        },
    )

    inbox_dir = flow_bridge.flow_inbox_dir(tid, create=True)
    kf_path = inbox_dir / "S01_keyframe.png"
    buf = io.BytesIO()
    Image.new("RGB", (360, 640), color=(40, 80, 120)).save(buf, format="PNG")
    kf_path.write_bytes(buf.getvalue())
    sync_res = client.post(
        f"/api/studio/timelines/{tid}/flow/sync",
        headers=HEADERS,
        json={"auto_synthesize_tts": False},
    )
    assert sync_res.status_code == 200
    assert sync_res.json()["timeline"]["flow_slots"][0]["selected_file"] == "S01_keyframe.png"

    sample_mp4 = tmp_path / "wavespeed_sample.mp4"
    _make_solid_mp4(sample_mp4, duration=5.0, color="#224466")
    mp4_bytes = sample_mp4.read_bytes()

    captured_posts: list[dict[str, object]] = []
    captured_gets: list[dict[str, object]] = []

    def _fake_post(url: str, json=None, headers=None, **kwargs):
        captured_posts.append({"url": url, "json": json, "headers": headers})
        return SimpleNamespace(
            status_code=200,
            text="",
            json=lambda: {"code": 200, "data": {"id": "pred_123", "status": "created"}},
        )

    def _fake_get(url: str, headers=None, **kwargs):
        captured_gets.append({"url": url, "headers": headers})
        return SimpleNamespace(
            status_code=200,
            text="",
            raise_for_status=lambda: None,
            json=lambda: {
                "code": 200,
                "data": {
                    "id": "pred_123",
                    "status": "completed",
                    "outputs": ["https://cdn.wavespeed.ai/out.mp4"],
                },
            },
        )

    def _fake_download(url: str, dest_path: Path) -> None:
        assert url == "https://cdn.wavespeed.ai/out.mp4"
        dest_path.parent.mkdir(parents=True, exist_ok=True)
        dest_path.write_bytes(mp4_bytes)

    monkeypatch.setattr(
        config,
        "app",
        {**config.app, "wavespeed_api_keys": ["ws_test_secret_123"], "wavespeed_i2v_model": ""},
    )
    monkeypatch.setattr(flow_generator.requests, "post", _fake_post)
    monkeypatch.setattr(flow_generator.requests, "get", _fake_get)
    monkeypatch.setattr(flow_generator, "_download_url_to_file", _fake_download)

    gen_res = client.post(
        f"/api/studio/timelines/{tid}/flow/generate",
        headers=HEADERS,
        json={
            "generator": "wavespeed",
            "execution_mode": "parallel",
            "slot_indices": [1],
            "force_regenerate": True,
            "wait": True,
            "auto_synthesize_tts": False,
        },
    )
    assert gen_res.status_code == 200
    assert len(captured_posts) == 1
    post_call = captured_posts[0]
    assert str(post_call["url"]).endswith("/api/v3/wavespeed-ai/wan-2.2/i2v-5b-720p")
    assert post_call["headers"] == {"Authorization": "Bearer ws_test_secret_123"}
    payload = post_call["json"]
    assert isinstance(payload, dict)
    assert str(payload["image"]).startswith("data:image/png;base64,")
    assert "@elena" not in payload["prompt"]
    assert "[I2V VIDEO]" not in payload["prompt"]
    assert "Elena Vargas" in payload["prompt"]
    assert "duration" not in payload
    assert len(captured_gets) == 1
    assert str(captured_gets[0]["url"]).endswith("/api/v3/predictions/pred_123/result")

    slot1 = gen_res.json()["timeline"]["flow_slots"][0]
    assert str(slot1["selected_file"]).endswith("_wavespeed.mp4")
    assert slot1["status_note"] == ""
    assert slot1["active_take_cost_usd"] == pytest.approx(0.05)

