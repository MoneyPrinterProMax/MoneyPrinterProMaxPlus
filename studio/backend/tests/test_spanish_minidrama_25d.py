"""Tests for Hybrid 2.5D Spanish Mini-Drama support: multi-voice slots, ASS phrase bursts, 2.5D motions, and SFX."""

from __future__ import annotations

import hashlib
import io
import subprocess
from pathlib import Path

from fastapi.testclient import TestClient
from PIL import Image, ImageDraw
import pytest

from app.config import config
from app.utils import utils
from studio.backend import continuity, flow_bridge, timeline_store
from studio.backend.server import create_studio_app

TOKEN = "spanish-minidrama-token-789"
HEADERS = {"x-studio-token": TOKEN}


@pytest.fixture()
def md_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    tmp_config = tmp_path / "config.toml"
    tmp_config.write_text("", encoding="utf-8")
    monkeypatch.setenv("MPT_HOME", str(tmp_path))
    monkeypatch.setattr(config, "root_dir", str(tmp_path))
    monkeypatch.setattr(config, "config_file", str(tmp_config))
    monkeypatch.setattr(flow_bridge, "_has_configured_llm", lambda: False)
    app = create_studio_app(session_token=TOKEN)
    with TestClient(app) as client:
        yield client, tmp_path


def _make_tone_mp3(dest: Path, *, duration: float = 2.4, freq: int = 330) -> None:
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
            f"sine=frequency={freq}:sample_rate=44100:duration={duration:.2f}",
            "-ac",
            "2",
            "-c:a",
            "libmp3lame",
            "-b:a",
            "128k",
            str(dest),
        ],
        timeout=30,
        **continuity.subprocess_hidden_kwargs(),
    )
    assert proc.returncode == 0, proc.stderr


def _make_video_with_audio(dest: Path, *, duration: float = 3.0, color: str = "#224466") -> None:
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
            f"color=c={color}:s=360x640:d={duration:.2f}:r=30",
            "-f",
            "lavfi",
            "-i",
            f"sine=frequency=440:sample_rate=44100:duration={duration:.2f}",
            "-ac",
            "2",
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


def _make_panel_png_bytes(base_rgb: tuple[int, int, int], accent_rgb: tuple[int, int, int]) -> bytes:
    img = Image.new("RGB", (540, 960), base_rgb)
    draw = ImageDraw.Draw(img)
    draw.rectangle((100, 180, 440, 740), fill=accent_rgb)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def test_multivoice_slots_25d_motions_ass_bursts_and_unducked_sfx(
    md_env: tuple[TestClient, Path],
    monkeypatch: pytest.MonkeyPatch,
):
    client, tmp_path = md_env
    synth_calls: list[tuple[str, str, float]] = []

    def _fake_synth(
        text: str, voice_name: str, voice_rate: float, media_dir: Path, *, timeline_id: str = ""
    ) -> tuple[str, float]:
        synth_calls.append((text, voice_name, voice_rate))
        key = hashlib.sha256(f"{voice_name}|{voice_rate:.2f}|{text}".encode("utf-8")).hexdigest()[:16]
        fname = f"tts_{key}.mp3"
        dest = media_dir / fname
        dur = 2.6 if len(text.split()) <= 2 else 3.6
        if not dest.is_file():
            freq = 300 + (abs(hash(voice_name)) % 200)
            _make_tone_mp3(dest, duration=dur, freq=freq)
        return fname, dur

    monkeypatch.setattr(timeline_store, "_synth_one_tts_clip", _fake_synth)

    proj_res = client.post(
        "/api/studio/projects",
        headers=HEADERS,
        json={
            "name": "MiniDrama ES Test",
            "template_id": "blank",
            "default_execution_mode": "parallel",
            "default_params": {
                "video_aspect": "9:16",
                "image_motion": "auto_25d",
                "hard_cut_image_parts": True,
                "video_language": "es",
                "voice_name": "es-MX-DaliaNeural-Female",
                "voice_rate": 1.08,
                "subtitle_enabled": True,
                "subtitle_position": "bottom",
                "subtitle_y_pct": 68.0,
                "subtitle_max_width_pct": 84.0,
                "subtitle_display_mode": "word_by_word",
                "subtitle_animation": "pop_spring",
                "font_name": "BeVietnamPro-Bold.ttf",
                "font_size": 58,
            },
        },
    )
    assert proj_res.status_code == 200, proj_res.text
    proj_id = proj_res.json()["project"]["id"]

    elena = client.post(
        "/api/studio/ingredients",
        headers=HEADERS,
        json={
            "name": "Elena",
            "tag": "elena",
            "kind": "character",
            "scope": "project",
            "project_id": proj_id,
            "voice_name": "es-MX-DaliaNeural-Female",
            "voice_rate": 1.06,
        },
    ).json()["ingredient"]
    mateo = client.post(
        "/api/studio/ingredients",
        headers=HEADERS,
        json={
            "name": "Mateo",
            "tag": "mateo",
            "kind": "character",
            "scope": "project",
            "project_id": proj_id,
            "voice_name": "es-US-AlonsoNeural-Male",
            "voice_rate": 1.10,
        },
    ).json()["ingredient"]

    tl = client.post(
        "/api/studio/timelines",
        headers=HEADERS,
        json={"project_id": proj_id, "name": "Arc 01 Ep 1", "aspect": "9:16", "strict_continuity": False},
    ).json()["timeline"]
    tid = tl["id"]
    assert tl["subtitle_style"]["display_mode"] == "word_by_word"
    assert tl["subtitle_style"]["animation"] == "pop_spring"

    sb_res = client.post(
        f"/api/studio/timelines/{tid}/flow/storyboard",
        headers=HEADERS,
        json={
            "idea": "El Contrato Roto",
            "scene_count": 3,
            "ingredient_ids": [elena["id"], mateo["id"]],
            "auto_synthesize_tts": True,
            "slots": [
                {
                    "slot_index": 1,
                    "title_vi": "Hook",
                    "flow_mode": "ingredients",
                    "voiceover_vi": "¡No!",
                    "ingredient_tags": ["elena"],
                    "panel_motion": "shake",
                    "clip_volume": 0.65,
                    "veo_prompt_en": "Splash hook",
                },
                {
                    "slot_index": 2,
                    "title_vi": "Paneles",
                    "flow_mode": "scene_break",
                    "voiceover_vi": "¡No!",
                    "ingredient_tags": ["mateo"],
                    "panel_motion": "auto",
                    "hard_cut_parts": True,
                    "veo_prompt_en": "Boardroom panels",
                },
                {
                    "slot_index": 3,
                    "title_vi": "Giro",
                    "flow_mode": "scene_break",
                    "voiceover_vi": "¡Firma este divorcio y lárgate, muerta de hambre!",
                    "voice_name": "es-CO-SalomeNeural-Female",
                    "voice_rate": 1.12,
                    "ingredient_tags": ["elena"],
                    "panel_motion": "shake",
                    "hard_cut_parts": True,
                    "veo_prompt_en": "Cold stare turn",
                },
                {
                    "slot_index": 4,
                    "title_vi": "Cierre",
                    "flow_mode": "scene_break",
                    "voiceover_vi": "Mira quién llegó.",
                    "ingredient_tags": ["elena"],
                    "panel_motion": "pan_left",
                    "hard_cut_parts": True,
                    "veo_prompt_en": "Door opens",
                },
            ],
        },
    )
    assert sb_res.status_code == 200, sb_res.text
    sb_tl = sb_res.json()["timeline"]

    # Multi-voice assignment & distinct audio_url even for identical text "¡No!"
    assert [c["voice_name"] for c in sb_tl["a1_clips"]] == [
        "es-MX-DaliaNeural-Female",
        "es-US-AlonsoNeural-Male",
        "es-CO-SalomeNeural-Female",
        "es-MX-DaliaNeural-Female",
    ]
    assert sb_tl["a1_clips"][2]["voice_rate"] == 1.12
    slots = sb_tl["flow_slots"]
    assert slots[0]["audio_url"] and slots[1]["audio_url"]
    assert slots[0]["audio_url"] != slots[1]["audio_url"]

    # Upload mixed I2V video (S01), multi-panel images (S02a/b/c), shake image (S03), and pan_left image (S04)
    inbox_src = tmp_path / "inbox_src"
    inbox_src.mkdir(parents=True, exist_ok=True)
    _make_video_with_audio(inbox_src / "S01_hook.mp4", duration=3.0, color="#335577")
    (inbox_src / "S02a_panel.png").write_bytes(_make_panel_png_bytes((40, 50, 70), (190, 120, 90)))
    (inbox_src / "S02b_panel.png").write_bytes(_make_panel_png_bytes((65, 45, 75), (210, 165, 110)))
    (inbox_src / "S02c_panel.png").write_bytes(_make_panel_png_bytes((80, 60, 55), (120, 185, 200)))
    (inbox_src / "S03_turn.png").write_bytes(_make_panel_png_bytes((35, 35, 50), (220, 75, 75)))
    (inbox_src / "S04_door.png").write_bytes(_make_panel_png_bytes((45, 55, 65), (235, 200, 130)))

    up_files = [
        ("files", (p.name, p.read_bytes(), "video/mp4" if p.suffix == ".mp4" else "image/png"))
        for p in sorted(inbox_src.iterdir())
    ]
    up_res = client.post(
        f"/api/studio/timelines/{tid}/flow/inbox/upload?auto_sync=true&auto_synthesize_tts=true",
        headers=HEADERS,
        files=up_files,
    )
    assert up_res.status_code == 200, up_res.text
    synced_tl = up_res.json()["timeline"]

    v1 = synced_tl["v1_clips"]
    assert len(v1) == 6  # S01 + S02a + S02b + S02c + S03 + S04
    assert v1[0]["volume"] == 0.65
    assert v1[0]["motion"] == "none"
    assert [v1[1]["motion"], v1[2]["motion"], v1[3]["motion"]] == ["zoom_out", "pan_up", "pan_right"]
    assert v1[2]["transition_in"] == "none" and v1[2]["intentional_scene_break"] is True
    assert v1[3]["transition_in"] == "none" and v1[3]["intentional_scene_break"] is True
    assert v1[4]["motion"] == "shake"
    assert v1[5]["motion"] == "pan_left"

    # S02a + S02b + S02c effective durations sum accurately to S02 dialogue without overlap drift
    s02_layout = [entry for entry in synced_tl["v1_layout"] if entry["clip_id"] in {v1[1]["id"], v1[2]["id"], v1[3]["id"]}]
    s02_sum = sum(entry["effective_duration"] for entry in s02_layout)
    assert abs(s02_sum - synced_tl["a1_clips"][1]["duration"]) < 0.05

    # Edit S02 text via PATCH and verify voice_name persists across /flow/sync
    synth_calls.clear()
    edited_slots = [dict(s) for s in synced_tl["flow_slots"]]
    edited_slots[1]["voiceover_vi"] = "¡Lárgate ahora mismo!"
    patch_res = client.patch(
        f"/api/studio/timelines/{tid}",
        headers=HEADERS,
        json={"flow_slots": edited_slots},
    )
    assert patch_res.status_code == 200

    resync_res = client.post(
        f"/api/studio/timelines/{tid}/flow/sync",
        headers=HEADERS,
        json={"pace_mode": "smart_fit", "auto_harmonize": True, "auto_synthesize_tts": True},
    )
    assert resync_res.status_code == 200
    resynced_tl = resync_res.json()["timeline"]
    assert resynced_tl["a1_clips"][1]["voice_name"] == "es-US-AlonsoNeural-Male"
    assert ("¡Lárgate ahora mismo!", "es-US-AlonsoNeural-Male", 1.1) in synth_calls

    # Add looping BGM (ducked) + one-shot SFX (unducked) on Track A2 and render real MP4
    tl_media_dir = continuity.timeline_dir(tid) / "media"
    _make_tone_mp3(tl_media_dir / "bgm_drama.mp3", duration=6.0, freq=180)
    _make_tone_mp3(tl_media_dir / "sfx_slap.mp3", duration=0.45, freq=880)

    a2_res = client.patch(
        f"/api/studio/timelines/{tid}",
        headers=HEADERS,
        json={
            "a2_clips": [
                {
                    "id": "a2_bgm",
                    "label": "BGM",
                    "source_type": "timeline_media",
                    "filename": "bgm_drama.mp3",
                    "start_sec": 0.0,
                    "duration": 6.0,
                    "volume": 0.16,
                    "loop": True,
                },
                {
                    "id": "a2_sfx",
                    "label": "Slap SFX",
                    "source_type": "timeline_media",
                    "filename": "sfx_slap.mp3",
                    "start_sec": 0.15,
                    "duration": 0.45,
                    "volume": 1.3,
                    "loop": False,
                },
            ]
        },
    )
    assert a2_res.status_code == 200
    a2_clips = a2_res.json()["timeline"]["a2_clips"]
    assert a2_clips[0]["duck_under_voice"] is True
    assert a2_clips[1]["duck_under_voice"] is False and a2_clips[1]["volume"] == 1.3

    render_res = client.post(
        f"/api/studio/timelines/{tid}/render",
        headers=HEADERS,
        json={"quality": "preview", "wait": True},
    )
    assert render_res.status_code == 200, render_res.text
    r_data = render_res.json()
    out_mp4 = Path(r_data["video_path"])
    assert out_mp4.is_file() and out_mp4.stat().st_size > 1000
    task_dir = out_mp4.parent

    ass_text = (task_dir / "captions.ass").read_text(encoding="utf-8")
    assert "\\fscx85\\fscy85\\t(0,85,\\fscx106\\fscy106)\\t(85,165,\\fscx100\\fscy100)" in ass_text
    assert "}¡Firma este divorcio\n" in ass_text
    assert "}y lárgate,\n" in ass_text
    assert "}muerta de hambre!\n" in ass_text
    assert len([line for line in ass_text.splitlines() if line.startswith("Dialogue:")]) >= 6

    fg_text = (task_dir / "filtergraph.txt").read_text(encoding="utf-8")
    assert "sin(on*2.5)" in fg_text
    assert "(iw-iw/zoom)*(1-on/" in fg_text
    assert "volume=0.65" in fg_text
    a2_0_line = next(line for line in fg_text.splitlines() if "[a2_0]" in line)
    a2_1_line = next(line for line in fg_text.splitlines() if "[a2_1]" in line)
    assert "volume=volume=0.35:enable=" in a2_0_line
    assert "volume=volume=0.35:enable=" not in a2_1_line
