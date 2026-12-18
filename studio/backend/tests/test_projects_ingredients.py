"""Tests for Projects, Google-Flow-style Ingredients, quality warnings, and scene compilation."""

from __future__ import annotations

import base64
import io
from pathlib import Path
from types import SimpleNamespace

from fastapi.testclient import TestClient
from PIL import Image
import pytest

from app.config import config
from app.utils import utils
from studio.backend.server import create_studio_app

SESSION_TOKEN = "studio-proj-test-token-456"
HEADERS = {"x-studio-token": SESSION_TOKEN}


@pytest.fixture()
def studio_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    tmp_config = tmp_path / "config.toml"
    tmp_config.write_text("", encoding="utf-8")
    monkeypatch.setenv("MPT_HOME", str(tmp_path))
    monkeypatch.setattr(config, "root_dir", str(tmp_path))
    monkeypatch.setattr(config, "config_file", str(tmp_config))
    app = create_studio_app(session_token=SESSION_TOKEN)
    with TestClient(app) as client:
        yield client, tmp_path


def _make_png_bytes(width: int, height: int, color: tuple[int, int, int] = (200, 120, 90)) -> bytes:
    buf = io.BytesIO()
    img = Image.new("RGB", (width, height), color)
    img.save(buf, format="PNG")
    return buf.getvalue()


def test_projects_crud_templates_and_last_project_guard(studio_env: tuple[TestClient, Path]):
    client, _ = studio_env

    # Default project is auto-seeded and un-deletable when last remaining.
    listed = client.get("/api/studio/projects", headers=HEADERS)
    assert listed.status_code == 200
    body = listed.json()
    assert body["active_project_id"] == "default"
    assert len(body["projects"]) == 1
    assert len(body["templates"]) == 5
    tpl_ids = {t["template_id"] for t in body["templates"]}
    assert "shopee_ai_kol" in tpl_ids

    cant_delete = client.delete("/api/studio/projects/default", headers=HEADERS)
    assert cant_delete.status_code == 400
    assert cant_delete.json()["code"] == "LAST_PROJECT"

    # Create project from timelapse_makeover template.
    created = client.post(
        "/api/studio/projects",
        headers=HEADERS,
        json={
            "name": "Dọn nhà hoang",
            "template_id": "timelapse_makeover",
            "flow_instructions": "Lock waist-level tripod camera, zero subtitles",
            "social_defaults": {
                "youtube_privacy": "public",
                "facebook_mode": "reels",
                "default_hashtags": ["donnhahoang", "#timelapse"],
            },
        },
    )
    assert created.status_code == 200
    proj = created.json()["project"]
    pid = proj["id"]
    assert created.json()["active_project_id"] == pid
    assert proj["flow_instructions"] == "Lock waist-level tripod camera, zero subtitles"
    assert proj["default_params"]["video_concat_mode"] == "sequential"
    assert proj["default_params"]["video_transition_mode"] is None
    assert proj["social_defaults"]["youtube_privacy"] == "public"
    assert proj["social_defaults"]["default_hashtags"] == ["donnhahoang", "timelapse"]

    inherited_res = client.post(
        "/api/studio/projects",
        headers=HEADERS,
        json={"name": "ASMR Shorts Mặc định", "template_id": "timelapse_makeover"},
    )
    assert inherited_res.status_code == 200
    inherited = inherited_res.json()["project"]
    assert "Pure raw cleaning ASMR" in inherited["social_defaults"]["default_description"]
    assert inherited["social_defaults"]["default_hashtags"] == [
        "asmr",
        "satisfying",
        "oddlysatisfying",
        "deepcleaning",
        "cleaningasmr",
        "shorts",
    ]
    assert "timelapse" not in inherited["social_defaults"]["default_hashtags"]

    patched_social = client.patch(
        f"/api/studio/projects/{inherited['id']}",
        headers=HEADERS,
        json={"social_defaults": {"default_description": "Custom ASMR footer"}},
    )
    assert patched_social.status_code == 200
    assert (
        patched_social.json()["project"]["social_defaults"]["default_description"]
        == "Custom ASMR footer"
    )
    assert patched_social.json()["project"]["social_defaults"]["default_hashtags"] == [
        "asmr",
        "satisfying",
        "oddlysatisfying",
        "deepcleaning",
        "cleaningasmr",
        "shorts",
    ]
    client.delete(f"/api/studio/projects/{inherited['id']}", headers=HEADERS)

    patched_proj = client.patch(
        f"/api/studio/projects/{pid}",
        headers=HEADERS,
        json={"flow_instructions": "Updated Flow rules: golden dusk progression"},
    )
    assert patched_proj.status_code == 200
    assert (
        patched_proj.json()["project"]["flow_instructions"]
        == "Updated Flow rules: golden dusk progression"
    )

    # Attach task link to project, then delete project -> link falls back cleanly to default.
    link_res = client.post(
        "/api/studio/tasks/task-cleanup-1/link",
        headers=HEADERS,
        json={"project_id": pid, "params_snapshot": {"video_subject": "Nhà cũ"}},
    )
    assert link_res.status_code == 200

    deleted = client.delete(f"/api/studio/projects/{pid}", headers=HEADERS)
    assert deleted.status_code == 200
    assert deleted.json()["active_project_id"] == "default"
    links = client.get("/api/studio/tasks/links", headers=HEADERS).json()["links"]
    assert links["task-cleanup-1"]["project_id"] == "default"


def test_ingredients_slug_quality_warnings_media_and_promote(
    studio_env: tuple[TestClient, Path],
):
    client, _ = studio_env

    # Auto Vietnamese slug normalization + duplicate deduplication.
    ing1 = client.post(
        "/api/studio/ingredients",
        headers=HEADERS,
        json={
            "name": "Linh Đan",
            "kind": "character",
            "scope": "global",
            "anchor_prompt": "24yo Vietnamese creator, crisp natural daylight",
            "voice_name": "vi-VN-HoaiMyNeural-Female",
        },
    ).json()["ingredient"]
    assert ing1["tag"] == "linh_dan"

    ing2 = client.post(
        "/api/studio/ingredients",
        headers=HEADERS,
        json={"name": "Linh Đan", "kind": "product", "facts": ["Vitamin B5 5%", "Không cồn"]},
    ).json()["ingredient"]
    assert ing2["tag"] == "linh_dan_2"

    # Upload clean 600x800 image -> no warnings.
    ok_upload = client.post(
        f"/api/studio/ingredients/{ing1['id']}/assets",
        headers=HEADERS,
        files={"file": ("portrait.png", _make_png_bytes(600, 800), "image/png")},
    )
    assert ok_upload.status_code == 200
    assert ok_upload.json()["asset"]["warnings"] == []

    # Upload tiny 200x800 extreme aspect ratio image -> triggers BOTH quality warnings.
    warn_upload = client.post(
        f"/api/studio/ingredients/{ing1['id']}/assets",
        headers=HEADERS,
        files={"file": ("strip.png", _make_png_bytes(200, 800), "image/png")},
    )
    assert warn_upload.status_code == 200
    warnings = warn_upload.json()["asset"]["warnings"]
    assert len(warnings) == 2

    # Serve thumbnail via media endpoint (allows studio_token query for <img src>).
    media_url = ok_upload.json()["asset"]["thumb_url"]
    unauth_media = client.get(media_url)
    assert unauth_media.status_code == 401
    auth_media = client.get(f"{media_url}?studio_token={SESSION_TOKEN}")
    assert auth_media.status_code == 200
    assert auth_media.headers["content-type"].startswith("image/")

    # Path traversal attempt must fail safely.
    bad_media = client.get(
        f"/api/studio/ingredients/media/{ing1['id']}/..%2Fprojects_db.json",
        headers=HEADERS,
    )
    assert bad_media.status_code in {400, 404}

    # Delete warning asset clears warnings on Ingredient.
    warn_asset_id = warn_upload.json()["asset"]["id"]
    after_del = client.delete(
        f"/api/studio/ingredients/{ing1['id']}/assets/{warn_asset_id}",
        headers=HEADERS,
    )
    assert after_del.status_code == 200
    assert after_del.json()["ingredient"]["quality_warnings"] == []

    # Promote an existing image in storage/local_videos to Ingredient.
    local_dir = Path(utils.storage_dir("local_videos", create=True))
    sample_local = local_dir / "house_ref_01.png"
    sample_local.write_bytes(_make_png_bytes(768, 1024, (40, 120, 60)))
    promoted = client.post(
        "/api/studio/ingredients/from-material",
        headers=HEADERS,
        json={
            "source_type": "local_material",
            "filename": "house_ref_01.png",
            "name": "Nhà cấp bốn",
            "kind": "location",
            "anchor_prompt": "Old brick Vietnamese house, locked front-left 3/4 angle",
        },
    )
    assert promoted.status_code == 200
    p_ing = promoted.json()["ingredient"]
    assert p_ing["kind"] == "location"
    assert len(p_ing["reference_assets"]) == 1
    assert p_ing["local_material_files"] == ["house_ref_01.png"]

    # Reject outside-sandbox promote filename.
    bad_promote = client.post(
        "/api/studio/ingredients/from-material",
        headers=HEADERS,
        json={"source_type": "local_material", "filename": "../../secret.png"},
    )
    assert bad_promote.status_code == 404


def test_compile_project_plan_and_bootstrap_counts(studio_env: tuple[TestClient, Path]):
    client, _ = studio_env

    proj = client.post(
        "/api/studio/projects",
        headers=HEADERS,
        json={"name": "Kênh Review", "template_id": "koc_review"},
    ).json()["project"]
    char_ing = client.post(
        "/api/studio/ingredients",
        headers=HEADERS,
        json={
            "name": "Minh Anh",
            "tag": "minh_anh",
            "kind": "character",
            "project_id": proj["id"],
            "anchor_prompt": "26yo reviewer, cream blazer, studio daylight",
            "voice_name": "vi-VN-HoaiMyNeural-Female",
        },
    ).json()["ingredient"]
    prod_ing = client.post(
        "/api/studio/ingredients",
        headers=HEADERS,
        json={
            "name": "Serum B5",
            "tag": "serum_b5",
            "kind": "product",
            "project_id": proj["id"],
            "anchor_prompt": "Glass dropper bottle serum",
            "facts": ["Phục hồi sau 7 ngày", "Không hương liệu"],
        },
    ).json()["ingredient"]

    client.patch(
        f"/api/studio/projects/{proj['id']}",
        headers=HEADERS,
        json={"pinned_ingredient_ids": [char_ing["id"]]},
    )

    compiled = client.post(
        f"/api/studio/projects/{proj['id']}/compile",
        headers=HEADERS,
        json={
            "video_subject": "@minh_anh thử @serum_b5",
            "video_script": "@minh_anh cầm chai @serum_b5 trên tay. Chất thấm nhanh sau 5 giây.",
            "amount": 4,
        },
    )
    assert compiled.status_code == 200
    plan = compiled.json()
    assert plan["clean_subject"] == "Minh Anh thử Serum B5"
    assert plan["clean_script"] == "Minh Anh cầm chai Serum B5 trên tay. Chất thấm nhanh sau 5 giây."
    assert "Phục hồi sau 7 ngày" in plan["video_script_prompt"]
    assert plan["suggested_voice_name"] == "vi-VN-HoaiMyNeural-Female"
    assert len(plan["scenes"]) == 2
    assert prod_ing["id"] in plan["resolved_ingredient_ids"]
    assert "26yo reviewer" in plan["video_terms"][0]
    assert "Scene 2: Chất thấm nhanh sau 5 giây." in plan["video_terms"][1]

    boot = client.get("/api/studio/bootstrap", headers=HEADERS).json()
    assert boot["active_project_id"] == proj["id"]
    assert boot["project_count"] == 2
    assert boot["ingredient_count"] == 2


def test_ingredient_ai_image_generate_and_preview(
    studio_env: tuple[TestClient, Path], monkeypatch: pytest.MonkeyPatch
):
    import google.genai as genai_pkg

    client, _ = studio_env
    monkeypatch.setitem(config.app, "gemini_api_key", "")

    missing_key = client.post(
        "/api/studio/ingredients/generate-preview",
        headers=HEADERS,
        json={"prompt": "Old brick abandoned house", "aspect_ratio": "9:16"},
    )
    assert missing_key.status_code == 400
    assert missing_key.json()["code"] == "GENERATOR_KEY_MISSING"

    png_bytes = _make_png_bytes(720, 1280, (48, 92, 64))
    calls: list[dict[str, object]] = []

    class FakeModels:
        def generate_content(self, *, model, contents, config):
            calls.append({"model": model, "contents": contents, "config": config})
            inline = SimpleNamespace(data=png_bytes, mime_type="image/png")
            part = SimpleNamespace(inline_data=inline)
            cand = SimpleNamespace(content=SimpleNamespace(parts=[part]))
            return SimpleNamespace(candidates=[cand])

    class FakeClient:
        def __init__(self, *, api_key):
            assert api_key == "fake-test-key"
            self.models = FakeModels()

    monkeypatch.setitem(config.app, "gemini_api_key", "fake-test-key")
    monkeypatch.setattr(genai_pkg, "Client", FakeClient)

    preview = client.post(
        "/api/studio/ingredients/generate-preview",
        headers=HEADERS,
        json={"prompt": "Abandoned overgrown yard", "aspect_ratio": "9:16"},
    )
    assert preview.status_code == 200
    p_body = preview.json()
    assert p_body["mime_type"] == "image/png"
    assert base64.b64decode(p_body["image_base64"]) == png_bytes
    assert len(calls) == 1
    assert calls[0]["config"].image_config.aspect_ratio == "9:16"

    ing = client.post(
        "/api/studio/ingredients",
        headers=HEADERS,
        json={
            "name": "Nhà Hoang",
            "tag": "nha_hoang_ai",
            "kind": "location",
            "anchor_prompt": "Old brick farmhouse covered in tall weeds",
        },
    ).json()["ingredient"]

    first_gen = client.post(
        f"/api/studio/ingredients/{ing['id']}/assets/generate",
        headers=HEADERS,
        json={"aspect_ratio": "9:16", "stage_label": "Hiện trạng cỏ ngập"},
    )
    assert first_gen.status_code == 200
    g1_body = first_gen.json()
    assert g1_body["asset"]["is_primary"] is True
    assert g1_body["asset"]["stage_label"] == "Hiện trạng cỏ ngập"
    assert g1_body["asset"]["width"] == 720
    assert g1_body["asset"]["height"] == 1280
    assert "Old brick farmhouse" in calls[-1]["contents"][0]
    thumb_resp = client.get(f"{g1_body['asset']['thumb_url']}?studio_token={SESSION_TOKEN}")
    assert thumb_resp.status_code == 200

    second_gen = client.post(
        f"/api/studio/ingredients/{ing['id']}/assets/generate",
        headers=HEADERS,
        json={
            "prompt": "Cleared concrete courtyard washed clean",
            "aspect_ratio": "9:16",
            "stage_label": "Sân sạch bùn",
            "reference_asset_id": g1_body["asset"]["id"],
        },
    )
    assert second_gen.status_code == 200
    g2_body = second_gen.json()
    assert len(g2_body["ingredient"]["reference_assets"]) == 2
    assert g2_body["asset"]["stage_label"] == "Sân sạch bùn"
    assert len(calls[-1]["contents"]) == 2


def test_ingredient_reference_filenames_follow_tag_and_download_header(
    studio_env: tuple[TestClient, Path],
):
    client, _ = studio_env
    from studio.backend import project_store

    ing = client.post(
        "/api/studio/ingredients",
        headers=HEADERS,
        json={"name": "Nhà Hoang", "tag": "nha_hoang", "kind": "location"},
    ).json()["ingredient"]
    iid = ing["id"]

    up1 = client.post(
        f"/api/studio/ingredients/{iid}/assets",
        headers=HEADERS,
        params={"stage_label": "Hiện trạng"},
        files={"file": ("IMG_0001.png", _make_png_bytes(600, 900, (90, 100, 110)), "image/png")},
    )
    assert up1.status_code == 200
    a1 = up1.json()["asset"]
    assert a1["filename"] == "nha_hoang.png"
    assert a1["media_url"] == f"/api/studio/ingredients/media/{iid}/nha_hoang.png"
    assert (project_store._ingredients_media_root() / iid / "nha_hoang.png").is_file()

    up2 = client.post(
        f"/api/studio/ingredients/{iid}/assets",
        headers=HEADERS,
        params={"stage_label": "S04 - Sạch cỏ lộ bùn"},
        files={"file": ("IMG_0002.png", _make_png_bytes(600, 900, (120, 130, 140)), "image/png")},
    )
    assert up2.status_code == 200
    a2 = up2.json()["asset"]
    assert a2["filename"] == "nha_hoang_s04_sach_co_lo_bun.png"
    assert (
        project_store._ingredients_media_root() / iid / "nha_hoang_s04_sach_co_lo_bun.png"
    ).is_file()

    # Renaming @tag via PATCH immediately renames on-disk files and URLs.
    renamed = client.patch(
        f"/api/studio/ingredients/{iid}",
        headers=HEADERS,
        json={"name": "nha_moi", "tag": "nha_moi"},
    )
    assert renamed.status_code == 200
    r_assets = renamed.json()["ingredient"]["reference_assets"]
    assert r_assets[0]["filename"] == "nha_moi.png"
    assert r_assets[0]["media_url"] == f"/api/studio/ingredients/media/{iid}/nha_moi.png"
    assert r_assets[1]["filename"] == "nha_moi_s04_sach_co_lo_bun.png"
    assert not (project_store._ingredients_media_root() / iid / "nha_hoang.png").exists()
    assert (project_store._ingredients_media_root() / iid / "nha_moi.png").is_file()

    # Promoting second asset swaps canonical primary filename cleanly without losing stage 1.
    promoted = client.patch(
        f"/api/studio/ingredients/{iid}/assets/{a2['id']}",
        headers=HEADERS,
        json={"make_primary": True},
    )
    assert promoted.status_code == 200
    p_assets = promoted.json()["ingredient"]["reference_assets"]
    assert p_assets[0]["filename"] == "nha_moi_hien_trang.png"
    assert p_assets[1]["filename"] == "nha_moi.png"
    assert (project_store._ingredients_media_root() / iid / "nha_moi.png").is_file()
    assert (project_store._ingredients_media_root() / iid / "nha_moi_hien_trang.png").is_file()

    # Replacement with keep_history=False must preserve the newly replaced primary file on disk.
    replaced = client.post(
        f"/api/studio/ingredients/{iid}/assets",
        headers=HEADERS,
        params={
            "replace_asset_id": a2["id"],
            "make_primary": "true",
            "keep_history": "false",
        },
        files={"file": ("NEW.png", _make_png_bytes(600, 900, (150, 160, 170)), "image/png")},
    )
    assert replaced.status_code == 200
    assert replaced.json()["asset"]["filename"] == "nha_moi.png"
    assert (project_store._ingredients_media_root() / iid / "nha_moi.png").is_file()

    # ?download=1 returns Content-Disposition: attachment with the canonical filename.
    dl = client.get(
        f"/api/studio/ingredients/media/{iid}/nha_moi.png",
        headers=HEADERS,
        params={"download": "true"},
    )
    assert dl.status_code == 200
    cd = dl.headers.get("content-disposition", "")
    assert "attachment" in cd.lower()
    assert "nha_moi.png" in cd
