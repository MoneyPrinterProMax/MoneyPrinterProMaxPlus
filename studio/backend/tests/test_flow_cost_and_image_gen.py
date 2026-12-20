"""Tests for camera_shake/shake alias, keyword inference, gemini_image Flow panels, Hybrid I2V, and 5-level cost ledger."""

from __future__ import annotations

import base64
import io
import subprocess
from pathlib import Path
from types import SimpleNamespace

from fastapi.testclient import TestClient
from PIL import Image
import pytest

from app.config import config
from app.utils import utils
from studio.backend import continuity, cost_ledger, flow_bridge
from studio.backend.server import create_studio_app

TOKEN = "cost-image-token-123"
HEADERS = {"x-studio-token": TOKEN}


@pytest.fixture()
def flow_cost_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    tmp_config = tmp_path / "config.toml"
    tmp_config.write_text("", encoding="utf-8")
    monkeypatch.setenv("MPT_HOME", str(tmp_path))
    monkeypatch.setattr(config, "root_dir", str(tmp_path))
    monkeypatch.setattr(config, "config_file", str(tmp_config))
    monkeypatch.setattr(flow_bridge, "_has_configured_llm", lambda: False)
    app = create_studio_app(session_token=TOKEN)
    with TestClient(app) as client:
        yield client, tmp_path


def _png_bytes(color: tuple[int, int, int], size: tuple[int, int] = (270, 480)) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", size, color=color).save(buf, format="PNG")
    return buf.getvalue()


def _make_mp4_bytes(dest: Path, duration: float = 2.0) -> bytes:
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
            f"color=c=#334466:s=270x480:d={duration:.2f}:r=30",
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
    return dest.read_bytes()


def test_camera_shake_alias_keyword_inference_instant_sync_and_ffmpeg_render(
    flow_cost_env: tuple[TestClient, Path],
):
    client, _ = flow_cost_env
    proj = client.post(
        "/api/studio/projects",
        headers=HEADERS,
        json={"name": "Manhwa Motion", "template_id": "blank"},
    ).json()["project"]
    tl = client.post(
        "/api/studio/timelines",
        headers=HEADERS,
        json={
            "project_id": proj["id"],
            "name": "Tập rung chấn",
            "aspect": "9:16",
            "strict_continuity": False,
        },
    ).json()["timeline"]
    tid = tl["id"]

    sb = client.post(
        f"/api/studio/timelines/{tid}/flow/storyboard",
        headers=HEADERS,
        json={
            "idea": "Tát phản đòn",
            "scene_count": 3,
            "auto_synthesize_tts": False,
            "slots": [
                {
                    "slot_index": 1,
                    "title_vi": "Cú tát",
                    "voiceover_vi": "",
                    "flow_mode": "ingredients",
                    "image_motion": "camera_shake",
                    "veo_prompt_en": "Heroine slaps antagonist",
                },
                {
                    "slot_index": 2,
                    "title_vi": "Đập bàn",
                    "voiceover_vi": "",
                    "flow_mode": "scene_break",
                    "camera_motion": "dramatic slap impact whip",
                    "veo_prompt_en": "Hand slams table shockwave",
                },
                {
                    "slot_index": 3,
                    "title_vi": "Thu máy",
                    "voiceover_vi": "",
                    "flow_mode": "scene_break",
                    "camera_motion": "slow pull back reveal",
                    "veo_prompt_en": "Wide boardroom stare",
                },
            ],
        },
    )
    assert sb.status_code == 200, sb.text
    slots = sb.json()["timeline"]["flow_slots"]
    assert slots[0]["panel_motion"] == "shake"
    assert slots[1]["panel_motion"] == ""
    assert slots[2]["panel_motion"] == ""

    up = client.post(
        f"/api/studio/timelines/{tid}/flow/inbox/upload?auto_sync=true&auto_synthesize_tts=false",
        headers=HEADERS,
        files=[
            ("files", ("S01_slap.png", _png_bytes((120, 40, 40)), "image/png")),
            ("files", ("S02_slam.png", _png_bytes((40, 60, 110)), "image/png")),
            ("files", ("S03_pull.png", _png_bytes((70, 90, 75)), "image/png")),
        ],
    )
    assert up.status_code == 200, up.text
    synced = up.json()["timeline"]
    assert [c["motion"] for c in synced["v1_clips"]] == ["shake", "shake", "zoom_out"]

    # Direct slot PATCH immediately updates part-1 image clip motion without needing /flow/sync.
    patched_slots = [dict(s) for s in synced["flow_slots"]]
    patched_slots[2]["panel_motion"] = "pan_right"
    patch_res = client.patch(
        f"/api/studio/timelines/{tid}",
        headers=HEADERS,
        json={"flow_slots": patched_slots},
    )
    assert patch_res.status_code == 200
    assert patch_res.json()["timeline"]["v1_clips"][2]["motion"] == "pan_right"

    # Trim clips to 1.0s and verify real FFmpeg filtergraph + MP4 output for shake + pan_right.
    short_v1 = []
    for c in patch_res.json()["timeline"]["v1_clips"]:
        copy_c = dict(c)
        copy_c["trim_start"] = 0.0
        copy_c["trim_end"] = 1.0
        copy_c["natural_duration"] = 1.0
        short_v1.append(copy_c)
    client.patch(f"/api/studio/timelines/{tid}", headers=HEADERS, json={"v1_clips": short_v1})

    render = client.post(
        f"/api/studio/timelines/{tid}/render",
        headers=HEADERS,
        json={"quality": "preview", "wait": True},
    )
    assert render.status_code == 200, render.text
    out_mp4 = Path(render.json()["video_path"])
    assert out_mp4.is_file() and out_mp4.stat().st_size > 1000
    fg = (out_mp4.parent / "filtergraph.txt").read_text(encoding="utf-8")
    assert "sin(on*2.5)" in fg
    assert "(iw-iw/zoom)*(on/" in fg


def test_gemini_image_generation_hybrid_i2v_and_5level_cost_ledger(
    flow_cost_env: tuple[TestClient, Path],
    monkeypatch: pytest.MonkeyPatch,
):
    from google import genai

    client, tmp_path = flow_cost_env
    proj1 = client.post(
        "/api/studio/projects",
        headers=HEADERS,
        json={
            "name": "Manhwa Tống Tài",
            "template_id": "blank",
            "visual_style_prompt": "Vibrant 2D Korean webtoon cel shading",
        },
    ).json()["project"]
    pid1 = proj1["id"]

    ing = client.post(
        "/api/studio/ingredients",
        headers=HEADERS,
        json={
            "name": "Nữ chính",
            "tag": "nu_chinh",
            "kind": "character",
            "scope": "project",
            "project_id": pid1,
            "facts": ["scars below left eye", "crimson silk dress"],
        },
    ).json()["ingredient"]
    ref_bytes = _png_bytes((200, 90, 95))
    client.post(
        f"/api/studio/ingredients/{ing['id']}/assets?stage_label=Sheet&make_primary=true",
        headers=HEADERS,
        files={"file": ("sheet.png", ref_bytes, "image/png")},
    )

    tl = client.post(
        "/api/studio/timelines",
        headers=HEADERS,
        json={"project_id": pid1, "name": "Tập 1 · Ly hôn", "aspect": "9:16"},
    ).json()["timeline"]
    tid = tl["id"]

    client.post(
        f"/api/studio/timelines/{tid}/flow/storyboard",
        headers=HEADERS,
        json={
            "idea": "@nu_chinh phản công",
            "scene_count": 1,
            "ingredient_ids": [ing["id"]],
            "auto_synthesize_tts": False,
            "slots": [
                {
                    "slot_index": 1,
                    "title_vi": "Đứng dậy",
                    "voiceover_vi": "",
                    "veo_prompt_en": "@nu_chinh stands firm in courtroom",
                    "flow_mode": "ingredients",
                    "panel_motion": "shake",
                }
            ],
        },
    )

    monkeypatch.setattr(
        config,
        "app",
        {
            **config.app,
            "gemini_api_key": "test-gemini-key",
            "gemini_image_model": "gemini-2.5-flash-image",
            "gemini_model_name": "gemini-omni-1.2-flash",
            "gemini_veo_model": "",
        },
    )

    # 1. Corrupt non-image bytes must fail cleanly and record ZERO cost.
    class _BadImageModels:
        def generate_content(self, **_kw):
            return SimpleNamespace(
                candidates=[
                    SimpleNamespace(
                        content=SimpleNamespace(
                            parts=[SimpleNamespace(inline_data=SimpleNamespace(data=b"not-valid-png"))]
                        )
                    )
                ],
                usage_metadata=SimpleNamespace(prompt_token_count=500, candidates_token_count=1290),
            )

    monkeypatch.setattr(genai, "Client", lambda **_kw: SimpleNamespace(models=_BadImageModels()))
    bad_res = client.post(
        f"/api/studio/timelines/{tid}/flow/generate",
        headers=HEADERS,
        json={"generator": "gemini_image", "wait": True, "auto_synthesize_tts": False},
    )
    assert bad_res.status_code == 502
    assert bad_res.json()["code"] == "INVALID_GENERATED_IMAGE"
    bad_tl = client.get(f"/api/studio/timelines/{tid}", headers=HEADERS).json()["timeline"]
    assert bad_tl["flow_slots"][0]["status"] == "failed"
    assert bad_tl["cost_summary"]["run_count"] == 0
    assert bad_tl["cost_summary"]["total_cost_usd"] == 0.0

    # 2. Valid gemini_image generation with @tag ref + usage_metadata token cost ($0.039).
    panel_png = _png_bytes((35, 90, 160))
    image_calls: list[dict] = []

    class _GoodImageModels:
        def generate_content(self, **kwargs):
            image_calls.append(kwargs)
            return SimpleNamespace(
                candidates=[
                    SimpleNamespace(
                        content=SimpleNamespace(
                            parts=[
                                SimpleNamespace(
                                    inline_data=SimpleNamespace(data=panel_png, mime_type="image/png")
                                )
                            ]
                        )
                    )
                ],
                usage_metadata=SimpleNamespace(
                    prompt_token_count=1000, candidates_token_count=1290, thoughts_token_count=0
                ),
            )

    monkeypatch.setattr(genai, "Client", lambda **_kw: SimpleNamespace(models=_GoodImageModels()))
    img_res = client.post(
        f"/api/studio/timelines/{tid}/flow/generate",
        headers=HEADERS,
        json={
            "generator": "gemini_image",
            "force_regenerate": True,
            "wait": True,
            "auto_synthesize_tts": False,
        },
    )
    assert img_res.status_code == 200, img_res.text
    img_tl = img_res.json()["timeline"]
    slot1 = img_tl["flow_slots"][0]
    assert slot1["status"] == "matched"
    assert slot1["selected_file"].endswith("_gemini_image.png")
    assert img_tl["v1_clips"][0]["is_image"] is True
    assert img_tl["v1_clips"][0]["motion"] == "shake"
    assert len(image_calls) == 1
    sent_contents = image_calls[0]["contents"]
    assert any("scars below left eye" in str(c) and "@nu_chinh" in str(c) for c in sent_contents)
    expected_img_cost = round((1000 * 0.30 + 1290 * 30.00) / 1_000_000.0, 6)  # 0.039
    assert slot1["cost_usd"] == pytest.approx(expected_img_cost)
    assert slot1["active_take_cost_usd"] == pytest.approx(expected_img_cost)
    assert slot1["regen_cost_usd"] == 0.0

    # 3. Hybrid .png -> .mp4 I2V upgrade using Gemini Omni + exact usage modality tokens.
    sample_mp4_bytes = _make_mp4_bytes(tmp_path / "omni_out.mp4", duration=2.0)
    b64_mp4 = base64.b64encode(sample_mp4_bytes).decode("ascii")
    omni_inputs: list[list[dict]] = []

    class _FakeInteractions:
        def create(self, **kwargs):
            omni_inputs.append(kwargs["input"])
            return SimpleNamespace(
                id="ix_hybrid_1",
                status="completed",
                output_video=SimpleNamespace(data=b64_mp4, uri=None),
                usage=SimpleNamespace(
                    total_input_tokens=2000,
                    total_output_tokens=29000,
                    total_thought_tokens=100,
                    output_tokens_by_modality=[
                        SimpleNamespace(modality="video", tokens=28960),
                        SimpleNamespace(modality="text", tokens=40),
                    ],
                ),
            )

    monkeypatch.setattr(genai, "Client", lambda **_kw: SimpleNamespace(interactions=_FakeInteractions()))
    i2v_res = client.post(
        f"/api/studio/timelines/{tid}/flow/generate",
        headers=HEADERS,
        json={
            "generator": "gemini_veo",
            "slot_indices": [1],
            "force_regenerate": True,
            "wait": True,
            "auto_synthesize_tts": False,
        },
    )
    assert i2v_res.status_code == 200, i2v_res.text
    i2v_tl = i2v_res.json()["timeline"]
    slot_after = i2v_tl["flow_slots"][0]
    png_take = slot1["selected_file"]
    mp4_take = slot_after["selected_file"]
    assert mp4_take.endswith("_gemini_veo.mp4")
    assert png_take in slot_after["alternate_takes"]

    # Verify PNG panel generated on S01 was automatically passed as 0% start frame to Gemini Omni!
    panel_disk = flow_bridge.flow_inbox_dir(tid) / png_take
    expected_start_b64 = base64.b64encode(panel_disk.read_bytes()).decode("ascii")
    assert omni_inputs[0][0]["type"] == "image"
    assert omni_inputs[0][0]["data"] == expected_start_b64

    expected_vid_cost = round((2000 * 1.50 + 28960 * 12.00 + (40 + 100) * 9.00) / 1_000_000.0, 6)
    expected_total = round(expected_img_cost + expected_vid_cost, 6)
    assert len(slot_after["generation_runs"]) == 2
    assert slot_after["cost_usd"] == pytest.approx(expected_total)
    assert slot_after["active_take_cost_usd"] == pytest.approx(expected_vid_cost)
    assert slot_after["regen_cost_usd"] == pytest.approx(expected_img_cost)
    assert i2v_tl["cost_summary"]["total_cost_usd"] == pytest.approx(expected_total)
    assert i2v_tl["cost_summary"]["image_cost_usd"] == pytest.approx(expected_img_cost)
    assert i2v_tl["cost_summary"]["video_cost_usd"] == pytest.approx(expected_vid_cost)
    assert i2v_tl["cost_summary"]["regen_count"] == 1

    # Verify list_timelines includes batched cost_summary
    tl_list = client.get(f"/api/studio/timelines?project_id={pid1}", headers=HEADERS).json()["timelines"]
    assert tl_list[0]["cost_summary"]["total_cost_usd"] == pytest.approx(expected_total)

    # 4. Swapping take back to .png flips active vs regen cost cleanly.
    swap_res = client.post(
        f"/api/studio/timelines/{tid}/flow/swap-take",
        headers=HEADERS,
        json={"slot_index": 1, "filename": png_take, "auto_synthesize_tts": False},
    )
    assert swap_res.status_code == 200
    swapped_tl = swap_res.json()["timeline"]
    assert swapped_tl["cost_summary"]["active_cost_usd"] == pytest.approx(expected_img_cost)
    assert swapped_tl["cost_summary"]["regen_cost_usd"] == pytest.approx(expected_vid_cost)

    # 5. Deleting draft timeline MUST keep spent money inside Project total and mark is_deleted=True.
    del_tl = client.delete(f"/api/studio/timelines/{tid}", headers=HEADERS)
    assert del_tl.status_code == 200

    projs_payload = client.get("/api/studio/projects", headers=HEADERS).json()
    proj1_row = next(p for p in projs_payload["projects"] if p["id"] == pid1)
    assert proj1_row["cost_summary"]["total_cost_usd"] == pytest.approx(expected_total)

    proj_ledger = client.get(f"/api/studio/projects/{pid1}/costs", headers=HEADERS).json()
    assert proj_ledger["cost_summary"]["total_cost_usd"] == pytest.approx(expected_total)
    assert proj_ledger["by_timeline"][0]["is_deleted"] is True
    assert proj_ledger["by_timeline"][0]["total_cost_usd"] == pytest.approx(expected_total)

    # 6. Deleting an entire project deletes that project's ledger rows without touching proj1.
    proj2 = client.post(
        "/api/studio/projects",
        headers=HEADERS,
        json={"name": "Disposable Project", "template_id": "blank"},
    ).json()["project"]
    cost_ledger.record_generation_cost(
        project_id=proj2["id"],
        timeline_id="tl_temp",
        cost_usd=0.25,
        generator_id="custom_video_kling",
    )
    assert client.delete(f"/api/studio/projects/{proj2['id']}", headers=HEADERS).status_code == 200
    after_p1 = client.get(f"/api/studio/projects/{pid1}/costs", headers=HEADERS).json()
    assert after_p1["cost_summary"]["total_cost_usd"] == pytest.approx(expected_total)

    # 7. Unit checks on custom JMESPath / rate fallback and Veo tiers
    custom_json = cost_ledger.compute_custom_provider_cost(
        {"model": "kling-v2", "cost_expr": "usage.cost", "cost_per_sec_usd": 0.1},
        {"usage": {"cost": "0.42"}},
        5.0,
    )
    assert custom_json["pricing_source"] == "provider_json"
    assert custom_json["cost_usd"] == pytest.approx(0.42)

    custom_rate = cost_ledger.compute_custom_provider_cost(
        {"model": "kling-v2", "cost_expr": "missing", "cost_per_sec_usd": 0.08},
        {},
        5.0,
    )
    assert custom_rate["pricing_source"] == "rate_estimate"
    assert custom_rate["cost_usd"] == pytest.approx(0.40)

    veo_fast = cost_ledger.compute_veo_cost("veo-3.1-fast-generate-preview", 8.0, "1080p")
    assert veo_fast["cost_usd"] == pytest.approx(0.96)


def test_historical_cost_backfill_idempotent_and_skips_manual_uploads(
    flow_cost_env: tuple[TestClient, Path],
    monkeypatch: pytest.MonkeyPatch,
):
    client, _ = flow_cost_env
    monkeypatch.setattr(
        config,
        "app",
        {
            **config.app,
            "gemini_model_name": "gemini-omni-1.2-flash",
            "gemini_image_model": "gemini-2.5-flash-image",
            "gemini_veo_model": "",
        },
    )

    proj = client.post(
        "/api/studio/projects",
        headers=HEADERS,
        json={"name": "ASMR Backfill", "template_id": "blank", "resolution": "720p"},
    ).json()["project"]
    pid = proj["id"]
    tl = client.post(
        "/api/studio/timelines",
        headers=HEADERS,
        json={"project_id": pid, "name": "Tập cũ", "aspect": "9:16", "resolution": "720p"},
    ).json()["timeline"]
    tid = tl["id"]

    sb = client.post(
        f"/api/studio/timelines/{tid}/flow/storyboard",
        headers=HEADERS,
        json={
            "idea": "Dọn hồ cá",
            "scene_count": 4,
            "auto_synthesize_tts": False,
            "slots": [
                {"slot_index": i, "title_vi": f"Cảnh {i}", "voiceover_vi": "", "flow_mode": "scene_break"}
                for i in range(1, 5)
            ],
        },
    )
    assert sb.status_code == 200, sb.text

    inbox_dir = flow_bridge.flow_inbox_dir(tid, create=True)
    _make_mp4_bytes(inbox_dir / "S01_take01_gemini_veo.mp4", duration=5.0)
    _make_mp4_bytes(inbox_dir / "S02_take01_gemini_veo.mp4", duration=4.0)
    _make_mp4_bytes(inbox_dir / "S02_action_hook_final.mp4", duration=2.0)
    (inbox_dir / "S03a.png").write_bytes(_png_bytes((40, 80, 120)))
    (inbox_dir / "S04_take01_gemini_image.png").write_bytes(_png_bytes((90, 50, 140)))

    sync_res = client.post(
        f"/api/studio/timelines/{tid}/flow/sync",
        headers=HEADERS,
        json={"auto_synthesize_tts": False},
    )
    assert sync_res.status_code == 200, sync_res.text
    pre_tl = sync_res.json()["timeline"]
    assert pre_tl["flow_slots"][1]["selected_file"] == "S02_action_hook_final.mp4"
    assert "S02_take01_gemini_veo.mp4" in pre_tl["flow_slots"][1]["alternate_takes"]
    assert pre_tl["cost_summary"]["total_cost_usd"] == 0.0

    res1 = cost_ledger.backfill_historical_costs()
    assert res1["skipped"] is False
    assert res1["inserted_count"] == 3

    tl_after = client.get(f"/api/studio/timelines/{tid}", headers=HEADERS).json()["timeline"]
    assert tl_after["cost_summary"]["total_cost_usd"] == pytest.approx(0.669, abs=1e-4)
    assert tl_after["cost_summary"]["active_cost_usd"] == pytest.approx(0.389, abs=1e-4)
    assert tl_after["cost_summary"]["regen_cost_usd"] == pytest.approx(0.28, abs=1e-4)
    assert tl_after["cost_summary"]["run_count"] == 3
    assert all(e["pricing_source"] == "rate_estimate" for e in tl_after["cost_summary"]["entries"])

    slots_by_idx = {int(s["slot_index"]): s for s in tl_after["flow_slots"]}
    assert slots_by_idx[1]["cost_usd"] == pytest.approx(0.35, abs=1e-4)
    assert slots_by_idx[1]["active_take_cost_usd"] == pytest.approx(0.35, abs=1e-4)
    assert slots_by_idx[2]["cost_usd"] == pytest.approx(0.28, abs=1e-4)
    assert slots_by_idx[2]["active_take_cost_usd"] == 0.0
    assert slots_by_idx[2]["regen_cost_usd"] == pytest.approx(0.28, abs=1e-4)
    assert slots_by_idx[3]["cost_usd"] == 0.0
    assert slots_by_idx[4]["cost_usd"] == pytest.approx(0.039, abs=1e-4)

    proj_ledger = client.get(f"/api/studio/projects/{pid}/costs", headers=HEADERS).json()
    assert proj_ledger["cost_summary"]["total_cost_usd"] == pytest.approx(0.669, abs=1e-4)

    # Idempotent via startup completion marker and via (timeline_id, filename) uniqueness when forced.
    res2 = cost_ledger.backfill_historical_costs()
    assert res2["skipped"] is True
    assert res2["inserted_count"] == 0

    res3 = cost_ledger.backfill_historical_costs(force=True)
    assert res3["skipped"] is False
    assert res3["inserted_count"] == 0

    proj_after = client.get(f"/api/studio/projects/{pid}/costs", headers=HEADERS).json()
    assert proj_after["cost_summary"]["total_cost_usd"] == pytest.approx(0.669, abs=1e-4)
