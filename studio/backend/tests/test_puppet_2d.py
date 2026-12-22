"""Tests for the zero-AI-cost Hoạt hình 2D (puppet_2d) engine, script compiler, cutout, and long-timeline render."""

from __future__ import annotations

import io
from pathlib import Path

from fastapi.testclient import TestClient
from PIL import Image, ImageDraw
import pytest

from app.config import config
from app.utils import utils
from studio.backend import continuity, flow_bridge, stage_2d, stage_compiler, timeline_renderer
from studio.backend.server import create_studio_app

TOKEN = "puppet-2d-test-token"
HEADERS = {"x-studio-token": TOKEN}


@pytest.fixture()
def puppet_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    tmp_config = tmp_path / "config.toml"
    tmp_config.write_text("", encoding="utf-8")
    monkeypatch.setenv("MPT_HOME", str(tmp_path))
    monkeypatch.setattr(config, "root_dir", str(tmp_path))
    monkeypatch.setattr(config, "config_file", str(tmp_config))
    monkeypatch.setattr(flow_bridge, "_has_configured_llm", lambda: False)
    app = create_studio_app(session_token=TOKEN)
    with TestClient(app) as client:
        yield client, tmp_path


def _make_character_head_png(*, bg_color: tuple[int, int, int]) -> bytes:
    """Create a character bust with solid studio background and white eyes inside a dark outline."""
    im = Image.new("RGB", (240, 240), bg_color)
    d = ImageDraw.Draw(im)
    # Dark ink outer ring + skin oval + interior pure-white sclera (must stay opaque after bg cutout!)
    d.ellipse((45, 35, 195, 205), fill=(250, 218, 198), outline=(20, 24, 34), width=5)
    d.ellipse((78, 92, 108, 118), fill=(255, 255, 255), outline=(20, 24, 34), width=2)
    d.ellipse((132, 92, 162, 118), fill=(255, 255, 255), outline=(20, 24, 34), width=2)
    d.ellipse((88, 99, 98, 111), fill=(20, 24, 34))
    d.ellipse((142, 99, 152, 111), fill=(20, 24, 34))
    buf = io.BytesIO()
    im.save(buf, format="PNG")
    return buf.getvalue()


def test_remove_bg_cutout_preserves_interior_whites_and_outputs_rgba_png(puppet_env):
    client, _ = puppet_env
    proj = client.post(
        "/api/studio/projects",
        headers=HEADERS,
        json={"name": "Phim 2D Cutout", "template_id": "puppet_2d"},
    ).json()["project"]
    assert proj["default_video_generator"] == "puppet_2d"

    ing = client.post(
        "/api/studio/ingredients",
        headers=HEADERS,
        json={
            "name": "Liễu Như Yên",
            "tag": "lieu_nhu_yen",
            "kind": "character",
            "scope": "project",
            "project_id": proj["id"],
            "puppet_rig": {"body_preset": "dress_female", "facing": "right"},
        },
    ).json()["ingredient"]
    assert ing["puppet_rig"] == {"body_preset": "dress_female", "facing": "right", "head_scale": 1.0}

    up_white = client.post(
        f"/api/studio/ingredients/{ing['id']}/assets?stage_label=neutral",
        headers=HEADERS,
        files={"file": ("head_white.png", _make_character_head_png(bg_color=(255, 255, 255)), "image/png")},
    ).json()
    tr_auto = client.post(
        f"/api/studio/ingredients/{ing['id']}/assets/{up_white['asset']['id']}/transform",
        headers=HEADERS,
        json={"remove_bg": "auto", "stage_label": "neutral", "replace": True, "make_primary": True},
    )
    assert tr_auto.status_code == 200
    out_asset = tr_auto.json()["asset"]
    assert out_asset["filename"].endswith(".png")
    with Image.open(out_asset["local_path"]) as img_out:
        rgba = img_out.convert("RGBA")
        # Exterior corners must become transparent
        assert rgba.getpixel((0, 0))[3] == 0
        assert rgba.getpixel((rgba.width - 1, rgba.height - 1))[3] == 0
        # Interior white eye center must remain completely opaque (never holed by color matching)
        center_eye_px = rgba.getpixel((int(rgba.width * 0.34), int(rgba.height * 0.41)))
        assert center_eye_px[3] >= 245

    up_green = client.post(
        f"/api/studio/ingredients/{ing['id']}/assets?stage_label=angry",
        headers=HEADERS,
        files={"file": ("head_green.png", _make_character_head_png(bg_color=(28, 224, 52)), "image/png")},
    ).json()
    tr_green = client.post(
        f"/api/studio/ingredients/{ing['id']}/assets/{up_green['asset']['id']}/transform",
        headers=HEADERS,
        json={"remove_bg": "green", "stage_label": "angry", "replace": True},
    )
    assert tr_green.status_code == 200
    with Image.open(tr_green.json()["asset"]["local_path"]) as img_green:
        rgba_g = img_green.convert("RGBA")
        assert rgba_g.getpixel((0, 0))[3] == 0
        assert rgba_g.getpixel((rgba_g.width // 2, rgba_g.height // 2))[3] >= 245


def test_stage_compiler_parses_cues_and_long_novel_up_to_80_scenes():
    ings = [
        {"id": "ing_a", "tag": "lieu_nhu_yen", "name": "Liễu Như Yên", "kind": "character"},
        {"id": "ing_b", "tag": "tong_tai", "name": "Tổng Tài", "kind": "character"},
        {"id": "ing_loc", "tag": "phong_hop", "name": "Phòng họp", "kind": "location"},
    ]

    explicit_script = "\n".join(
        [
            "Cảnh 1: Phòng họp dậy sóng",
            "@lieu_nhu_yen (angry, slap_strike, sfx:slap): Cô dám nói dối trước mặt mọi người sao!",
            "@tong_tai (kneel): Xin lỗi, tôi biết sai rồi.",
            "Cảnh 2: Lật kèo",
            "@lieu_nhu_yen (smirk): Quỳ xuống đi!",
        ]
    )
    compiled_explicit = stage_compiler.compile_story_to_stage_slots(
        explicit_script, ings, use_llm=False
    )
    assert len(compiled_explicit) == 2
    s1_lines = compiled_explicit[0]["stage_lines"]
    assert s1_lines[0]["speaker"] == "lieu_nhu_yen"
    assert s1_lines[0]["action"] == "slap_strike"
    assert s1_lines[0]["sfx"] == "slap"
    assert s1_lines[1]["emotion"] == "kneel"
    assert s1_lines[1]["action"] == "fall_knees"
    assert "phong_hop" in compiled_explicit[0]["ingredient_tags"]

    # Long-form 15,000+ char multi-scene story splits cleanly above the old 20-scene ceiling (<= 80)
    long_scenes = []
    for idx in range(1, 27):
        long_scenes.append(
            f"Cảnh {idx}: Đối đầu chương {idx}\n"
            f'@lieu_nhu_yen (angry): "Đây là bằng chứng lần thứ {idx}, anh định chối cãi đến bao giờ?"\n'
            f'@tong_tai (shock): "Không thể nào! Sao cô lại có bản hợp đồng số {idx} này?!"\n'
            + ("Người trong sảnh xôn xao bàn tán không ngớt trước cú lật kèo bất ngờ này. " * 6)
        )
    long_story = "\n".join(long_scenes)
    assert len(long_story) > 12000
    compiled_long = stage_compiler.compile_story_to_stage_slots(long_story, ings, use_llm=False)
    assert 22 <= len(compiled_long) <= 80


def test_puppet_2d_flow_generation_zero_cost_and_multivoice_sync(puppet_env):
    if not utils.get_ffmpeg_binary():
        pytest.skip("FFmpeg binary missing in test environment")
    client, _ = puppet_env

    proj = client.post(
        "/api/studio/projects",
        headers=HEADERS,
        json={"name": "Series Liễu Như Yên", "template_id": "puppet_2d"},
    ).json()["project"]

    char1 = client.post(
        "/api/studio/ingredients",
        headers=HEADERS,
        json={
            "name": "Liễu Như Yên",
            "tag": "lieu_nhu_yen",
            "kind": "character",
            "scope": "project",
            "project_id": proj["id"],
            "puppet_rig": {"body_preset": "dress_female", "facing": "right"},
        },
    ).json()["ingredient"]
    client.post(
        f"/api/studio/ingredients/{char1['id']}/assets?stage_label=angry",
        headers=HEADERS,
        files={"file": ("head1.png", _make_character_head_png(bg_color=(255, 255, 255)), "image/png")},
    )
    char2 = client.post(
        "/api/studio/ingredients",
        headers=HEADERS,
        json={
            "name": "Tổng Tài",
            "tag": "tong_tai",
            "kind": "character",
            "scope": "project",
            "project_id": proj["id"],
            "puppet_rig": {"body_preset": "suit_male", "facing": "left"},
        },
    ).json()["ingredient"]
    client.post(
        f"/api/studio/ingredients/{char2['id']}/assets?stage_label=shock",
        headers=HEADERS,
        files={"file": ("head2.png", _make_character_head_png(bg_color=(255, 255, 255)), "image/png")},
    )

    tl = client.post(
        "/api/studio/timelines",
        headers=HEADERS,
        json={"project_id": proj["id"], "name": "Tập 1 · Cái tát", "aspect": "9:16"},
    ).json()["timeline"]
    tid = tl["id"]

    sb = client.post(
        f"/api/studio/timelines/{tid}/flow/storyboard",
        headers=HEADERS,
        json={
            "idea": (
                "@lieu_nhu_yen (angry, slap_strike, sfx:slap): Anh tưởng tôi ngốc lắm sao!\n"
                "@tong_tai (shock, tremble): Đừng đánh anh nữa mà!"
            ),
            "scene_count": 1,
            "ingredient_ids": [char1["id"], char2["id"]],
            "auto_synthesize_tts": False,
            "use_llm": False,
        },
    )
    assert sb.status_code == 200
    assert len(sb.json()["timeline"]["flow_slots"][0]["stage_lines"]) == 2

    gen = client.post(
        f"/api/studio/timelines/{tid}/flow/generate",
        headers=HEADERS,
        json={
            "generator": "puppet_2d",
            "slot_indices": [1],
            "wait": True,
            "auto_synthesize_tts": False,
        },
    )
    assert gen.status_code == 200
    out_tl = gen.json()["timeline"]
    slot1 = out_tl["flow_slots"][0]
    assert slot1["status"] == "matched"
    assert slot1["selected_file"].endswith("_puppet_2d.mp4")
    assert slot1["stage_vo_file"] == "S01_stage_vo.wav"
    assert len(slot1["line_timings"]) == 2
    assert len(out_tl["t1_items"]) == 2
    assert len(out_tl["a1_clips"]) == 1
    assert out_tl["a1_clips"][0]["filename"] == "S01_stage_vo.wav"
    assert out_tl["cost_summary"]["total_cost_usd"] == 0.0

    mp4_path = continuity.resolve_timeline_media_file(tid, "inbox", slot1["selected_file"])
    probed = continuity.probe_media_file(mp4_path)
    assert not probed["is_image"]
    assert probed["has_audio"] is True
    assert probed["duration"] > 1.0


def test_long_timeline_renderer_batches_v1_and_premixes_a1(puppet_env, tmp_path: Path):
    if not utils.get_ffmpeg_binary():
        pytest.skip("FFmpeg binary missing in test environment")
    client, _ = puppet_env

    proj = client.post(
        "/api/studio/projects",
        headers=HEADERS,
        json={"name": "Tập Dài 18 Cảnh", "template_id": "puppet_2d"},
    ).json()["project"]
    tl = client.post(
        "/api/studio/timelines",
        headers=HEADERS,
        json={"project_id": proj["id"], "name": "Long Ep", "aspect": "16:9", "resolution": "720p"},
    ).json()["timeline"]
    tid = tl["id"]

    inbox_dir = flow_bridge.flow_inbox_dir(tid, create=True)
    media_dir = continuity.timeline_dir(tid) / "media"
    media_dir.mkdir(parents=True, exist_ok=True)

    # Create one short synthesized puppet video and reference it cleanly across 18 V1 clips (>16 batch threshold)
    base_clip = inbox_dir / "S01_take01_puppet_2d.mp4"
    sample_audio = media_dir / "beat_line.wav"
    stage_2d._write_stereo_wav(
        sample_audio, stage_2d._synth_offline_speech_pcm("Câu thoại thử nghiệm", 1.0, is_male=False)
    )
    import threading

    stage_2d.render_puppet_2d_slot(
        tl=tl,
        slot={"slot_index": 1, "title_vi": "Cảnh mẫu", "voiceover_vi": "Xin chào mọi người"},
        ingredients=[],
        timeline_id=tid,
        dest_path=base_clip,
        cancel_event=threading.Event(),
        auto_synthesize_tts=False,
    )
    beat_dur = continuity.probe_media_file(sample_audio)["duration"]
    clip_dur = continuity.probe_media_file(base_clip)["duration"]

    v1_clips = []
    a1_clips = []
    t1_items = []
    cursor = 0.0
    for i in range(18):
        v_id = f"v1_b{i + 1:02d}"
        dur = round(min(clip_dur, beat_dur), 3)
        v1_clips.append(
            {
                "id": v_id,
                "label": f"S{i + 1:02d}",
                "source_type": "flow_inbox",
                "filename": base_clip.name,
                "is_image": False,
                "natural_duration": clip_dur,
                "trim_start": 0.0,
                "trim_end": dur,
                "speed": 1.0,
                "volume": 1.0,
                "fit_mode": "cover",
                "motion": "none",
                "transition_in": "none",
                "intentional_scene_break": True,
            }
        )
        if i < 14:
            a_id = f"a1_b{i + 1:02d}"
            a1_clips.append(
                {
                    "id": a_id,
                    "label": f"Thoại {i + 1}",
                    "text": f"Thoại cảnh {i + 1}",
                    "source_type": "timeline_media",
                    "filename": sample_audio.name,
                    "start_sec": round(cursor, 3),
                    "duration": dur,
                    "trim_start": 0.0,
                    "trim_end": dur,
                    "volume": 1.0,
                    "linked_v1_id": v_id,
                }
            )
            t1_items.append(
                {
                    "id": f"t1_b{i + 1:02d}",
                    "text": f"Cảnh {i + 1}",
                    "start_sec": round(cursor, 3),
                    "end_sec": round(cursor + dur, 3),
                    "linked_a1_id": a_id,
                    "linked_v1_id": v_id,
                }
            )
        cursor += dur

    patch_res = client.patch(
        f"/api/studio/timelines/{tid}",
        headers=HEADERS,
        json={"v1_clips": v1_clips, "a1_clips": a1_clips, "t1_items": t1_items},
    )
    assert patch_res.status_code == 200

    render_res = timeline_renderer.start_timeline_render(
        tid, quality="preview", force_bypass_continuity=True, wait=True
    )
    assert render_res["state"] == 1
    out_video = Path(render_res["video_path"])
    assert out_video.is_file()
    out_probe = continuity.probe_media_file(out_video)
    assert out_probe["has_audio"] is True
    assert out_probe["duration"] >= cursor * 0.9


def test_stage_compiler_outfits_and_props_inference():
    ings = [
        {"id": "ing_a", "tag": "lieu_nhu_yen", "name": "Liễu Như Yên", "kind": "character"},
        {"id": "ing_b", "tag": "tong_tai", "name": "Tổng Tài", "kind": "character"},
        {"id": "ing_p", "tag": "ngoc_boi", "name": "Ngọc bội gia truyền", "kind": "product"},
    ]
    script = "\n".join(
        [
            "Cảnh 1: Lật kèo tại gia tộc",
            "@lieu_nhu_yen (smirk, outfit:gown_luxury, prop:tea_cup): Chén trà này anh tự uống đi.",
            "@lieu_nhu_yen (angry): Ký vào đơn ly hôn này ngay!",
            "@lieu_nhu_yen (happy): Đội chiếc vương miện nữ vương lên nào.",
            "@tong_tai (kneel, outfit:prison_stripes): Đây là ngọc bội gia truyền thật sao!",
        ]
    )
    compiled = stage_compiler.compile_story_to_stage_slots(script, ings, use_llm=False)
    assert len(compiled) == 1
    lines = compiled[0]["stage_lines"]
    assert lines[0]["outfit"] == "gown_luxury"
    assert lines[0]["prop"] == "tea_cup"
    assert lines[1]["prop"] == "contract"
    assert lines[2]["prop"] == "crown"
    assert lines[3]["outfit"] == "prison_stripes"
    assert lines[3]["prop"] == "ngoc_boi"
    assert "ngoc_boi" in compiled[0]["ingredient_tags"]


def test_puppet_2d_renders_outfit_transitions_and_custom_prop(puppet_env):
    if not utils.get_ffmpeg_binary():
        pytest.skip("FFmpeg binary missing in test environment")
    client, _ = puppet_env

    proj = client.post(
        "/api/studio/projects",
        headers=HEADERS,
        json={"name": "Liễu Như Yên Đổi Đồ", "template_id": "puppet_2d"},
    ).json()["project"]
    char1 = client.post(
        "/api/studio/ingredients",
        headers=HEADERS,
        json={
            "name": "Liễu Như Yên",
            "tag": "lieu_nhu_yen",
            "kind": "character",
            "scope": "project",
            "project_id": proj["id"],
            "puppet_rig": {"body_preset": "delivery_apron", "facing": "right"},
        },
    ).json()["ingredient"]
    char2 = client.post(
        "/api/studio/ingredients",
        headers=HEADERS,
        json={
            "name": "Tổng Tài",
            "tag": "tong_tai",
            "kind": "character",
            "scope": "project",
            "project_id": proj["id"],
            "puppet_rig": {"body_preset": "suit_male", "facing": "left"},
        },
    ).json()["ingredient"]
    prod = client.post(
        "/api/studio/ingredients",
        headers=HEADERS,
        json={
            "name": "Ngọc bội gia truyền",
            "tag": "ngoc_boi",
            "kind": "product",
            "scope": "project",
            "project_id": proj["id"],
        },
    ).json()["ingredient"]
    client.post(
        f"/api/studio/ingredients/{prod['id']}/assets",
        headers=HEADERS,
        files={"file": ("ngoc_boi.png", _make_character_head_png(bg_color=(255, 255, 255)), "image/png")},
    )

    tl = client.post(
        "/api/studio/timelines",
        headers=HEADERS,
        json={"project_id": proj["id"], "name": "Tập 2 Đổi đồ", "aspect": "16:9"},
    ).json()["timeline"]
    tid = tl["id"]

    sb = client.post(
        f"/api/studio/timelines/{tid}/flow/storyboard",
        headers=HEADERS,
        json={
            "idea": "\n".join(
                [
                    "@narrator: Mở màn gia đấu",
                    "@lieu_nhu_yen (angry, outfit:delivery_apron, prop:tea_cup): Ly trà này cô tự uống đi!",
                    "@lieu_nhu_yen (smirk, outfit:gown_luxury, prop:crown): Giờ tôi tiếp quản tập đoàn.",
                    "@lieu_nhu_yen (smirk, outfit:gown_luxury, prop:@ngoc_boi): Đây là ngọc bội thật.",
                    "@tong_tai (kneel, outfit:prison_stripes): Xin lỗi tôi biết sai rồi!",
                ]
            ),
            "scene_count": 1,
            "ingredient_ids": [char1["id"], char2["id"], prod["id"]],
            "auto_synthesize_tts": False,
            "use_llm": False,
        },
    )
    assert sb.status_code == 200
    gen = client.post(
        f"/api/studio/timelines/{tid}/flow/generate",
        headers=HEADERS,
        json={"generator": "puppet_2d", "slot_indices": [1], "wait": True, "auto_synthesize_tts": False},
    )
    assert gen.status_code == 200
    out_tl = gen.json()["timeline"]
    assert out_tl["flow_slots"][0]["status"] == "matched"
    assert out_tl["cost_summary"]["total_cost_usd"] == 0.0
    mp4_path = continuity.resolve_timeline_media_file(tid, "inbox", out_tl["flow_slots"][0]["selected_file"])
    probed = continuity.probe_media_file(mp4_path)
    assert probed["has_audio"] is True
    assert probed["duration"] > 2.0


def _make_part_png(
    w: int,
    h: int,
    fill: tuple[int, int, int, int],
    *,
    shape: str = "limb",
) -> bytes:
    """Create a transparent RGBA Spine2D body-part sprite for automated rig attachment tests."""
    im = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    if shape == "torso":
        d.rectangle((24, 16, w - 24, h - 16), fill=fill, outline=(20, 24, 34, 255), width=4)
    elif shape == "shin":
        d.rectangle((w // 2 - 22, 12, w // 2 + 22, h - 42), fill=fill, outline=(20, 24, 34, 255), width=3)
        d.rectangle((w // 2 - 22, h - 46, w - 12, h - 10), fill=fill, outline=(20, 24, 34, 255), width=3)
    else:
        d.rounded_rectangle((w // 2 - 24, 10, w // 2 + 24, h - 10), radius=14, fill=fill, outline=(20, 24, 34, 255), width=3)
    buf = io.BytesIO()
    im.save(buf, format="PNG")
    return buf.getvalue()


def test_puppet_2d_spine_bone_parts_and_preview_skip(puppet_env, tmp_path: Path):
    client, _ = puppet_env
    proj = client.post(
        "/api/studio/projects",
        headers=HEADERS,
        json={"name": "Spine2D Rig Test", "template_id": "puppet_2d"},
    ).json()["project"]

    ing = client.post(
        "/api/studio/ingredients",
        headers=HEADERS,
        json={
            "name": "Linh Chi",
            "tag": "linh_chi",
            "kind": "character",
            "scope": "project",
            "project_id": proj["id"],
            "puppet_rig": {"body_preset": "dress_female", "facing": "right"},
        },
    ).json()["ingredient"]

    # Primary poster 'preview' must NOT pollute head emotion slots; add 2 heads + 5 parts + 1 alt torso
    client.post(
        f"/api/studio/ingredients/{ing['id']}/assets?stage_label=preview&make_primary=true",
        headers=HEADERS,
        files={"file": ("preview.png", _make_part_png(600, 800, (220, 20, 60, 255), shape="torso"), "image/png")},
    )
    client.post(
        f"/api/studio/ingredients/{ing['id']}/assets?stage_label=neutral&make_primary=false",
        headers=HEADERS,
        files={"file": ("neutral.png", _make_character_head_png(bg_color=(255, 255, 255)), "image/png")},
    )
    client.post(
        f"/api/studio/ingredients/{ing['id']}/assets?stage_label=angry&make_primary=false",
        headers=HEADERS,
        files={"file": ("angry.png", _make_character_head_png(bg_color=(255, 255, 255)), "image/png")},
    )
    torso_blue = (36, 98, 224, 255)
    torso_gold = (232, 182, 42, 255)
    fore_cyan = (14, 184, 212, 255)
    part_specs = [
        ("part:torso", _make_part_png(220, 340, torso_blue, shape="torso")),
        ("part:torso:gown_luxury", _make_part_png(220, 340, torso_gold, shape="torso")),
        ("part:upper_arm", _make_part_png(120, 220, (34, 180, 92, 255))),
        ("part:forearm", _make_part_png(120, 240, fore_cyan)),
        ("part:thigh", _make_part_png(140, 260, (142, 68, 224, 255))),
        ("part:shin", _make_part_png(180, 280, (236, 118, 34, 255), shape="shin")),
    ]
    for slabel, payload in part_specs:
        res = client.post(
            f"/api/studio/ingredients/{ing['id']}/assets?stage_label={slabel}&make_primary=false",
            headers=HEADERS,
            files={"file": (f"{slabel.replace(':', '_')}.png", payload, "image/png")},
        )
        assert res.status_code == 200
        ing = res.json()["ingredient"]

    actor = stage_2d._ActorAssets("linh_chi", ing, target_head_w=120, body_h=360)
    assert actor.has_bone_parts is True
    assert actor.has_torso_variant("gown_luxury") is True
    assert ("neutral", False) in actor.heads_right
    assert ("angry", False) in actor.heads_right
    # Verify 'preview' poster (600x800 red torso) did not overwrite the neutral circular head
    neutral_head, _ = actor.get_head("neutral", 0, "right", dimmed=False)
    assert neutral_head is not None
    assert neutral_head.getpixel((neutral_head.width // 2, neutral_head.height // 2))[:3] != (220, 20, 60)

    for slot_name in ("torso", "upper_arm", "forearm", "thigh", "shin"):
        assert actor.get_part(slot_name, "right") is not None

    # Verify full_sprite tall aspect fix preserves >2.5 ratio
    tall_path = tmp_path / "tall_sprite.png"
    tall_img = Image.new("RGBA", (300, 900), (0, 0, 0, 0))
    ImageDraw.Draw(tall_img).rectangle((70, 20, 230, 880), fill=(80, 140, 220, 255))
    tall_img.save(tall_path)
    tall_spr, _ = stage_2d._prepare_head_rgba(tall_path, 200, max_aspect=3.2)
    assert tall_spr.height / max(1, tall_spr.width) > 2.5

    # Render pointing & outfit-swap frames and confirm distinct part pixels landed cleanly
    canvas_def = Image.new("RGBA", (720, 1280), (0, 0, 0, 0))
    stage_2d._draw_puppet_actor(
        canvas_def,
        actor,
        cx=300.0,
        foot_y=1120.0,
        face_dir="right",
        emotion="angry",
        mouth_level=1,
        action="point",
        dimmed=False,
        body_h=380,
        rel_sec=0.3,
        local_phase=0.5,
        hit_recoil=0.0,
        outfit="default",
    )
    arr_def = stage_2d.np.asarray(canvas_def)
    blue_mask = (arr_def[:, :, 0] < 60) & (arr_def[:, :, 1] > 75) & (arr_def[:, :, 2] > 190) & (arr_def[:, :, 3] > 200)
    cyan_right_mask = (arr_def[:, 330:, 0] < 40) & (arr_def[:, 330:, 1] > 155) & (arr_def[:, 330:, 2] > 185) & (arr_def[:, 330:, 3] > 200)
    assert int(blue_mask.sum()) > 1500
    assert int(cyan_right_mask.sum()) > 300

    canvas_gold = Image.new("RGBA", (720, 1280), (0, 0, 0, 0))
    stage_2d._draw_puppet_actor(
        canvas_gold,
        actor,
        cx=300.0,
        foot_y=1120.0,
        face_dir="right",
        emotion="neutral",
        mouth_level=0,
        action="idle",
        dimmed=False,
        body_h=380,
        rel_sec=0.2,
        local_phase=0.4,
        hit_recoil=0.0,
        outfit="gown_luxury",
    )
    arr_gold = stage_2d.np.asarray(canvas_gold)
    gold_mask = (arr_gold[:, :, 0] > 200) & (arr_gold[:, :, 1] > 150) & (arr_gold[:, :, 2] < 70) & (arr_gold[:, :, 3] > 200)
    assert int(gold_mask.sum()) > 1500

    if not utils.get_ffmpeg_binary():
        return

    tl = client.post(
        "/api/studio/timelines",
        headers=HEADERS,
        json={"project_id": proj["id"], "name": "Spine2D Ep", "aspect": "9:16"},
    ).json()["timeline"]
    client.post(
        f"/api/studio/timelines/{tl['id']}/flow/storyboard",
        headers=HEADERS,
        json={
            "idea": (
                "@linh_chi (angry, point): Anh nhầm rồi!\n"
                "@linh_chi (neutral, slap_strike, outfit:gown_luxury): Bước ra khỏi đây!"
            ),
            "scene_count": 1,
            "ingredient_ids": [ing["id"]],
            "auto_synthesize_tts": False,
            "use_llm": False,
        },
    )
    gen = client.post(
        f"/api/studio/timelines/{tl['id']}/flow/generate",
        headers=HEADERS,
        json={"generator": "puppet_2d", "slot_indices": [1], "wait": True, "auto_synthesize_tts": False},
    )
    assert gen.status_code == 200
    out_tl = gen.json()["timeline"]
    assert out_tl["flow_slots"][0]["status"] == "matched"
    assert out_tl["flow_slots"][0]["selected_file"].endswith("_puppet_2d.mp4")
    assert out_tl["cost_summary"]["total_cost_usd"] == 0.0


def test_puppet_2d_parallel_force_regen_picks_take02_and_avoids_v1_audio_double(puppet_env):
    if not utils.get_ffmpeg_binary():
        pytest.skip("FFmpeg binary missing in test environment")
    client, _ = puppet_env

    proj = client.post(
        "/api/studio/projects",
        headers=HEADERS,
        json={"name": "Parallel Take Race Test", "template_id": "puppet_2d"},
    ).json()["project"]
    char = client.post(
        "/api/studio/ingredients",
        headers=HEADERS,
        json={
            "name": "Như Yên",
            "tag": "nhu_yen",
            "kind": "character",
            "scope": "project",
            "project_id": proj["id"],
            "puppet_rig": {"body_preset": "dress_female", "facing": "right"},
        },
    ).json()["ingredient"]
    client.post(
        f"/api/studio/ingredients/{char['id']}/assets?stage_label=angry",
        headers=HEADERS,
        files={"file": ("angry.png", _make_character_head_png(bg_color=(255, 255, 255)), "image/png")},
    )
    tl = client.post(
        "/api/studio/timelines",
        headers=HEADERS,
        json={"project_id": proj["id"], "name": "Race Test", "aspect": "16:9"},
    ).json()["timeline"]
    tid = tl["id"]

    sb = client.post(
        f"/api/studio/timelines/{tid}/flow/storyboard",
        headers=HEADERS,
        json={
            "idea": (
                "Cảnh 1\n@nhu_yen (angry, point): Ký giấy ngay!\n---\n"
                "Cảnh 2\n@nhu_yen (angry, slap_strike): Trả lại ba năm!\n---\n"
                "Cảnh 3\n@nhu_yen (smirk): Xong việc rồi!"
            ),
            "scene_count": 3,
            "ingredient_ids": [char["id"]],
            "auto_synthesize_tts": False,
            "use_llm": False,
        },
    )
    assert sb.status_code == 200

    gen1 = client.post(
        f"/api/studio/timelines/{tid}/flow/generate",
        headers=HEADERS,
        json={
            "generator": "puppet_2d",
            "execution_mode": "parallel",
            "wait": True,
            "auto_synthesize_tts": False,
        },
    )
    assert gen1.status_code == 200

    gen2 = client.post(
        f"/api/studio/timelines/{tid}/flow/generate",
        headers=HEADERS,
        json={
            "generator": "puppet_2d",
            "execution_mode": "parallel",
            "force_regenerate": True,
            "wait": True,
            "auto_synthesize_tts": False,
        },
    )
    assert gen2.status_code == 200
    tl2 = gen2.json()["timeline"]
    assert len(tl2["flow_slots"]) == 3
    inbox = flow_bridge.flow_inbox_dir(tid)
    # In-flight FFmpeg temp files must never be picked up by normalize_inbox_directory
    (inbox / "S01_take03_puppet_2d.tmp.mp4").write_bytes(b"partial")
    (inbox / ".S01_take03_puppet_2d.tmp.mp4").write_bytes(b"partial")
    scanned_names = {p.name for p in flow_bridge.normalize_inbox_directory(inbox)}
    assert "S01_take03_puppet_2d.tmp.mp4" not in scanned_names
    assert ".S01_take03_puppet_2d.tmp.mp4" not in scanned_names
    for idx, slot in enumerate(tl2["flow_slots"], start=1):
        assert slot["status"] == "matched"
        assert slot["selected_file"] == f"S{idx:02d}_take02_puppet_2d.mp4"
    assert len(tl2["v1_clips"]) == 3
    for idx, v1 in enumerate(tl2["v1_clips"], start=1):
        assert v1["filename"] == f"S{idx:02d}_take02_puppet_2d.mp4"
        assert v1["volume"] == 0.0
    assert [a["volume"] for a in tl2["a1_clips"]] == [1.0, 1.0, 1.0]


def test_puppet_2d_soft_shadow_head_scale_and_bandage_no_red_dot(puppet_env, tmp_path: Path):
    client, _ = puppet_env
    proj = client.post(
        "/api/studio/projects",
        headers=HEADERS,
        json={"name": "Rig Polish Test", "template_id": "puppet_2d"},
    ).json()["project"]
    ing = client.post(
        "/api/studio/ingredients",
        headers=HEADERS,
        json={
            "name": "Cố Hàn Châu",
            "tag": "co_han_chau",
            "kind": "character",
            "scope": "project",
            "project_id": proj["id"],
            "puppet_rig": {"body_preset": "suit_male", "facing": "right"},
        },
    ).json()["ingredient"]

    # Tall narrow cutout (160x240 head) must clamp height proportionally so short-haired heads match wide ones
    tall_head = Image.new("RGBA", (200, 260), (0, 0, 0, 0))
    ImageDraw.Draw(tall_head).ellipse((20, 10, 180, 250), fill=(250, 218, 198, 255), outline=(20, 24, 34, 255), width=4)
    buf = io.BytesIO()
    tall_head.save(buf, format="PNG")
    res = client.post(
        f"/api/studio/ingredients/{ing['id']}/assets?stage_label=neutral&make_primary=true",
        headers=HEADERS,
        files={"file": ("short_hair_head.png", buf.getvalue(), "image/png")},
    )
    ing = res.json()["ingredient"]

    actor = stage_2d._ActorAssets("co_han_chau", ing, target_head_w=112, body_h=300)
    head_img, _ = actor.get_head("neutral", 0, "right", dimmed=False)
    assert head_img is not None
    assert head_img.height <= int(round(112 * 1.05)) + 1

    canvas = Image.new("RGBA", (600, 720), (220, 205, 185, 255))
    h_cx, h_top, h_w = stage_2d._draw_puppet_actor(
        canvas,
        actor,
        cx=300.0,
        foot_y=600.0,
        face_dir="right",
        emotion="neutral",
        mouth_level=0,
        action="idle",
        dimmed=False,
        body_h=300,
        rel_sec=0.2,
        local_phase=0.5,
        hit_recoil=0.0,
        head_prop="bandage",
    )
    rgb = canvas.convert("RGB")
    shadow_px = rgb.getpixel((300, 600))
    assert 80 < shadow_px[0] < 205 and shadow_px != (0, 0, 0)

    arr = stage_2d.np.asarray(rgb)
    y0 = max(0, int(h_top))
    y1 = min(rgb.height, int(h_top + h_w * 0.45))
    x0 = max(0, int(h_cx - h_w * 0.5))
    x1 = min(rgb.width, int(h_cx + h_w * 0.5))
    roi = arr[y0:y1, x0:x1]
    red_pixels = (roi[:, :, 0] > 180) & (roi[:, :, 1] < 80) & (roi[:, :, 2] < 80)
    assert int(red_pixels.sum()) == 0
