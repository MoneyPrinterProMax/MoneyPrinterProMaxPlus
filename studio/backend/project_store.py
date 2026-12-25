"""Persistent store for Projects, Google-Flow-style Ingredients, quality checks, and scene compiler."""

from __future__ import annotations

from collections import deque
import copy
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import time
import unicodedata
import uuid
from pathlib import Path
from typing import Any

from filelock import FileLock
import numpy as np
from PIL import Image, ImageEnhance, ImageFilter, ImageOps, UnidentifiedImageError

from app import paths
from app.utils import utils
from studio.backend import cost_ledger, db
from studio.backend.errors import StudioHttpError

VALID_INGREDIENT_KINDS = frozenset({"character", "location", "product", "footage", "audio"})
VALID_SCOPES = frozenset({"global", "project"})
VALID_YOUTUBE_PRIVACY = frozenset({"private", "unlisted", "public"})
VALID_FACEBOOK_MODES = frozenset({"auto", "reels", "video"})
VALID_RESOLUTIONS = frozenset({"720p", "1080p", "4k"})
VALID_FLOW_GENERATORS = frozenset(
    {
        "manual",
        "puppet_2d",
        "gemini_image",
        "gemini_veo",
        "muse2api_image",
        "muse2api_video",
        "wavespeed",
        "volcengine_seedance",
        "metaso_minimax",
        "pexels",
    }
)
VALID_EXECUTION_MODES = frozenset({"parallel", "chained"})
VALID_PUPPET_BODIES = frozenset(
    {
        "suit_male",
        "dress_female",
        "gown_luxury",
        "casual_male",
        "office_female",
        "matriarch",
        "guard_doctor",
        "delivery_apron",
        "ancient_robe",
        "prison_stripes",
        "full_sprite",
    }
)
VALID_PUPPET_FACINGS = frozenset({"right", "left"})

SUPPORTED_REF_EXTENSIONS: dict[str, str] = {
    ".jpg": "JPEG",
    ".jpeg": "JPEG",
    ".png": "PNG",
    ".webp": "WEBP",
}
SUPPORTED_VIDEO_EXTENSIONS = frozenset({".mp4", ".mov", ".avi", ".flv", ".mkv", ".webm"})
MAX_REF_ASSET_BYTES = 20 * 1024 * 1024
MAX_REF_ASSETS_PER_INGREDIENT = 16
MAX_FACTS_PER_INGREDIENT = 12
MAX_FACT_LENGTH = 240
MAX_TASK_LINKS = 1000
MAX_SCRIPT_PROMPT_LEN = 2000

_TAG_RE = re.compile(r"@([a-z0-9_]{2,32})", re.IGNORECASE)
_SAFE_FILENAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")

PROJECT_TEMPLATES: dict[str, dict[str, Any]] = {
    "koc_review": {
        "template_id": "koc_review",
        "name": "KOC Review 9:16",
        "description": "Review sản phẩm dọc, mở đầu nhanh, bám sát USP và giữ đồng nhất nhân vật.",
        "visual_style_prompt": (
            "Photorealistic creator review, natural indoor daylight, authentic skin texture, "
            "vertical 9:16, zero text overlay"
        ),
        "default_params": {
            "video_aspect": "9:16",
            "video_fit_mode": "cover",
            "image_motion": "zoom",
            "video_concat_mode": "sequential",
            "video_transition_mode": None,
            "video_clip_duration": 5,
            "video_clip_speed": 1.0,
            "match_materials_to_script": True,
            "video_source": "pexels",
            "video_language": "vi",
            "voice_name": "vi-VN-HoaiMyNeural-Female",
            "voice_volume": 1.0,
            "voice_rate": 1.05,
            "bgm_type": "random",
            "bgm_volume": 0.15,
            "subtitle_enabled": True,
            "subtitle_position": "bottom",
            "subtitle_display_mode": "word_by_word",
            "subtitle_animation": "pop_spring",
            "font_name": "BeVietnamPro-Bold.ttf",
            "font_size": 64,
            "paragraph_number": 1,
            "video_script_prompt": (
                "Viết lời thoại review ngắn gọn cho KOC: câu đầu giữ chân 3 giây, nêu vấn đề thực tế, "
                "trải nghiệm chân thực đúng tính năng sản phẩm và lời kêu gọi nhẹ nhàng cuối video."
            ),
            "custom_system_prompt": (
                "Bạn là biên kịch video ngắn KOC Việt Nam. Viết câu ngắn tự nhiên như văn nói, "
                "không dùng emoji hay ký hiệu thừa, không bịa công dụng ngoài thông tin được cung cấp."
            ),
        },
    },
    "shopee_ai_kol": {
        "template_id": "shopee_ai_kol",
        "name": "KOL AI Shopee 9:16",
        "description": "Hybrid 4 cảnh (~16s) thay đồ KOL AI kèm PiP cận chất vải thật, né vùng thẻ sản phẩm.",
        "target_duration_sec": 16,
        "social_defaults": {
            "youtube_privacy": "private",
            "facebook_mode": "reels",
        },
        "visual_style_prompt": (
            "Photorealistic Vietnamese female fashion KOL, consistent original face and body proportions, "
            "natural daylight full-length mirror or cafe setting, accurate garment neckline, hem and fabric drape, "
            "vertical 9:16, zero text, zero watermarks"
        ),
        "flow_instructions": (
            "- PERSONA & GARMENT FIDELITY: Lock 1 consistent @kol_* identity and body stats across all scenes. "
            "Preserve exact neckline, buttons, color, hem length, and fabric drape of @prod_*. "
            "Never generate a 360-degree spin when only front garment photos are provided.\n"
            "- HYBRID 4-SCENE STRUCTURE (~16s, FB Reels Affiliate Partnerships + Shopee Video): "
            "S01 (3.0s, 1.0x, ingredients, full-outfit hook stating body stats & fit pain point) -> "
            "S02 (5.0s, 1.0x, frame_relay, subtle 30-deg drape angle leaving right side clear for V2 PiP real fabric & size-chart close-up) -> "
            "S03 (5.0s, 1.05x, scene_break, second cross-brand outfit styling keeping hero item) -> "
            "S04 (3.0s, 1.0x, frame_relay, honest sizing/stretch tip to reduce returns + subtle product-tag CTA).\n"
            "- AUDIO & SAFE ZONE: Natural spoken Vietnamese on A1 (10-15 words/scene), mute V1 clip audio, "
            "keep T1 subtitles at y_pct 72.0 above bottom Shopee/Reels product tags."
        ),
        "default_params": {
            "video_aspect": "9:16",
            "video_fit_mode": "cover",
            "image_motion": "zoom",
            "video_concat_mode": "sequential",
            "video_transition_mode": None,
            "video_clip_duration": 5,
            "video_clip_speed": 1.0,
            "match_materials_to_script": True,
            "video_source": "local",
            "video_language": "vi",
            "voice_name": "vi-VN-HoaiMyNeural-Female",
            "voice_volume": 1.0,
            "voice_rate": 1.05,
            "bgm_type": "random",
            "bgm_volume": 0.12,
            "subtitle_enabled": True,
            "subtitle_position": "bottom",
            "subtitle_y_pct": 72.0,
            "subtitle_max_width_pct": 82.0,
            "subtitle_display_mode": "word_by_word",
            "subtitle_animation": "pop_spring",
            "font_name": "BeVietnamPro-Bold.ttf",
            "font_size": 56,
            "paragraph_number": 1,
            "video_script_prompt": (
                "Viết kịch bản 4 cảnh Hybrid (~16 giây, dọc 9:16) cho KOL AI mặc đồ thời trang Shopee: "
                "(S01) 3.0s nêu số đo hình thể và điểm tôn dáng của set đồ, "
                "(S02) 5.0s nhận xét chất vải thực tế khớp khung PiP cận vải và bảng size, "
                "(S03) 5.0s đổi sang cách phối thứ 2 cùng món đồ chính, "
                "(S04) 3.0s chốt lưu ý chọn size trung thực và nhắc bấm thẻ sản phẩm bên dưới."
            ),
            "custom_system_prompt": (
                "Bạn là biên kịch video ngắn thời trang Shopee Affiliate Việt Nam (15-18 giây, dọc 9:16). "
                "Viết lời thoại tự nhiên 10-15 từ mỗi cảnh, bám sát số đo nhân vật và chất liệu thật, "
                "không dùng từ cấm cam kết tuyệt đối như rẻ nhất sàn hay chuẩn y hình 100%."
            ),
        },
    },
    "timelapse_makeover": {
        "template_id": "timelapse_makeover",
        "name": "Timelapse Cải tạo 9:16",
        "description": "Chuẩn Action-First v3 8 cảnh ASMR không thoại (~26s): Macro nhát dọn đầu 1.8s ở 0.0s -> Wide Active 0-50% -> Macro xịt/rửa 1.0x 2.5s (chặn mỏi mắt giữa video) -> Wide Finish 50-100% -> Macro thành quả + Loop.",
        "target_duration_sec": 26,
        "social_defaults": {
            "youtube_privacy": "private",
            "facebook_mode": "reels",
            "default_description": (
                "Pure raw cleaning ASMR - no talking, no music (listen to the sound).\n\n"
                "#asmr #satisfying #oddlysatisfying #deepcleaning #shorts"
            ),
            "default_hashtags": [
                "asmr",
                "satisfying",
                "oddlysatisfying",
                "deepcleaning",
                "cleaningasmr",
                "shorts",
            ],
        },
        "visual_style_prompt": (
            "Photorealistic architectural restoration, medium-wide 3-4m tripod framing with the hero surface filling 70-75% of the vertical 9:16 frame, "
            "immediate in-media-res close-up first cleaning stroke at 0.0s, mid-video 1.0x close-up active foam and water wash interrupt, "
            "and symmetrical macro + golden-hour wide loop, consistent geometry, overcast daylight to warm golden dusk, vertical 9:16, zero text, zero watermarks"
        ),
        "flow_instructions": (
            "- AUDIO RULE (NO SPEECH): Strictly zero human talking, zero narration, zero voiceover. "
            "Keep sharp real physical ASMR SFX on V1 (volume 1.0) starting immediately at 0.0s: close-mic scrape/spray in S01, "
            "active clearing/pressure-wash SFX in S02-S03, real-time close-mic foam/rinse ASMR in S04, surface restore/lighting ambience in S05-S08.\n"
            "- ACTION-FIRST v3 8-SCENE STRUCTURE (~26s, flash_hook_sec 0.0, cross-post YT Shorts + FB Reels): "
            "S01 (1.8s, 1.0x, ingredients, macro close-up first stroke, volume 1.0, in-media-res action from frame 0.0s with zero fade/dissolve) -> "
            "S02 (8s @ 1.9x, scene_break, medium-wide 3-4m locked tripod active clearing 0->25% starting motion immediately at frame 1, NO static freeze) -> "
            "S03 (8s @ 1.7x, frame_relay, medium-wide locked tripod foaming & high-pressure washing Clean Line 25->50%) -> "
            "S04 (2.5s @ 1.0x, scene_break, mid-video macro ASMR pattern interrupt washing/rinsing S01 hero items M1->M2 at real-time speed) -> "
            "S05 (8s @ 2.0x, scene_break, return to medium-wide locked tripod restoring surfaces 50->75%) -> "
            "S06 (8s @ 1.85x, frame_relay, medium-wide locked tripod final staging & warm golden lighting 75->100%) -> "
            "S07 (2.0s @ 0.95x, scene_break, slow macro payoff on spotless S01 hero items) -> "
            "S08 (3.1s @ 1.0x, scene_break, static medium-wide locked tripod matching S02 framing at golden hour, hard cut seamless loop).\n"
            "- EPISODE DIVERSITY (SWAP TEST): Keep this fixed pacing formula across episodes while rotating "
            "setting, shuffled logical cleaning order, clean outcome goal, and small macro item pair."
        ),
        "default_params": {
            "video_aspect": "9:16",
            "video_fit_mode": "cover",
            "image_motion": "zoom",
            "video_concat_mode": "sequential",
            "video_transition_mode": None,
            "video_clip_duration": 8,
            "video_clip_speed": 1.9,
            "flash_hook_sec": 0.0,
            "match_materials_to_script": True,
            "video_source": "local",
            "video_language": "en",
            "voice_name": "",
            "voice_volume": 0.0,
            "voice_rate": 1.0,
            "bgm_type": "random",
            "bgm_volume": 0.0,
            "subtitle_enabled": False,
            "subtitle_position": "center",
            "subtitle_display_mode": "sentence",
            "subtitle_animation": "none",
            "font_name": "BeVietnamPro-Bold.ttf",
            "font_size": 56,
            "paragraph_number": 1,
            "video_script_prompt": (
                "Viết kịch bản 8 cảnh ASMR không thoại theo chuẩn Action-First v3 (~26 giây, dọc 9:16, không H0 mute): "
                "(S01) 1.8s cận macro vào thẳng nhát cạo/xịt đầu tiên ngay giây 0.0s đầy âm thanh ASMR, "
                "(S02) 8s @ 1.9x góc rộng vừa (3-4m) vào dọn thô ngay frame đầu 0->25% không đứng tĩnh, "
                "(S03) 8s @ 1.7x xịt bọt & cao áp mở vệt sạch rõ 25->50%, "
                "(S04) 2.5s @ 1.0x cận macro ASMR Interrupt xịt bọt xả sạch đúng vật điểm nhấn M1->M2 chặn mỏi mắt giữa video, "
                "(S05) 8s @ 2.0x quay lại góc rộng phục chế bề mặt 50->75%, "
                "(S06) 8s @ 1.85x hoàn thiện bày trí & lên đèn vàng ấm 75->100%, "
                "(S07) 2.0s cận macro chậm 0.95x soi lại đúng các món ở S01 sạch bóng, "
                "(S08) 3.1s góc rộng khớp góc S02 lúc chạng vạng đèn ấm cắt gọn để loop mượt."
            ),
            "custom_system_prompt": (
                "Bạn là đạo diễn video AI Timelapse ASMR Action-First v3 không thoại (~26 giây, dọc 9:16). "
                "Giữ cố định nhịp 8 cảnh: Macro nhát dọn đầu ngay 0.0s -> Wide Active 0-50% (không mở rộng tĩnh) -> "
                "Macro xịt/rửa 1.0x giữa video (S04) -> Wide Finish 50-100% -> Macro đối xứng sạch bóng + Toàn cảnh vòng lặp không màn đen. "
                "Không lời chào, không thoại, không phụ đề."
            ),
        },
    },
    "story_horizontal": {
        "template_id": "story_horizontal",
        "name": "Kiến thức 16:9",
        "description": "Video ngang kiểu YouTube kể chuyện, phụ đề theo câu dễ đọc.",
        "visual_style_prompt": (
            "Cinematic 16:9 documentary photography, balanced composition, clean natural lighting, "
            "zero text, zero watermarks"
        ),
        "default_params": {
            "video_aspect": "16:9",
            "video_fit_mode": "cover",
            "image_motion": "zoom",
            "video_concat_mode": "sequential",
            "video_transition_mode": None,
            "video_clip_duration": 6,
            "video_clip_speed": 1.0,
            "match_materials_to_script": True,
            "video_source": "pexels",
            "video_language": "vi",
            "voice_name": "vi-VN-NamMinhNeural-Male",
            "voice_volume": 1.0,
            "voice_rate": 1.0,
            "bgm_type": "random",
            "bgm_volume": 0.12,
            "subtitle_enabled": True,
            "subtitle_position": "bottom",
            "subtitle_display_mode": "sentence",
            "subtitle_animation": "none",
            "font_name": "BeVietnamPro-Bold.ttf",
            "font_size": 52,
            "paragraph_number": 3,
            "video_script_prompt": "Triển khai rõ ràng theo bố cục mở bài đặt vấn đề, 3 luận điểm chính và kết luận.",
            "custom_system_prompt": (
                "Bạn là biên kịch kênh chia sẻ kiến thức YouTube. Giọng điệu điềm đạm, logic, "
                "dễ nghe liên tục nhiều phút."
            ),
        },
    },
    "puppet_2d": {
        "template_id": "puppet_2d",
        "name": "Hoạt hình 2D",
        "description": "Hoạt hình nhân vật 2D tự cử động, nhép môi đa giọng đọc từ kịch bản hoặc truyện dài.",
        "target_duration_sec": 180,
        "default_video_generator": "puppet_2d",
        "default_execution_mode": "parallel",
        "visual_style_prompt": (
            "Clean 2D cel-shaded comic animation, expressive character heads, crisp outlines"
        ),
        "default_params": {
            "video_aspect": "9:16",
            "video_fit_mode": "cover",
            "image_motion": "none",
            "video_concat_mode": "sequential",
            "video_transition_mode": None,
            "video_clip_duration": 8,
            "video_clip_speed": 1.0,
            "match_materials_to_script": False,
            "video_source": "local",
            "video_language": "vi",
            "voice_name": "vi-VN-HoaiMyNeural-Female",
            "voice_volume": 1.0,
            "voice_rate": 1.05,
            "bgm_type": "random",
            "bgm_volume": 0.14,
            "subtitle_enabled": True,
            "subtitle_position": "bottom",
            "subtitle_y_pct": 80.0,
            "subtitle_max_width_pct": 86.0,
            "subtitle_display_mode": "word_by_word",
            "subtitle_animation": "pop_spring",
            "font_name": "BeVietnamPro-Bold.ttf",
            "font_size": 62,
            "paragraph_number": 1,
            "video_script_prompt": "",
            "custom_system_prompt": "",
        },
    },
    "blank": {
        "template_id": "blank",
        "name": "Tùy chỉnh",
        "description": "Mẫu cơ bản để bạn tự thiết lập toàn bộ thông số từ đầu.",
        "visual_style_prompt": "",
        "default_params": {
            "video_aspect": "9:16",
            "video_fit_mode": "cover",
            "image_motion": "zoom",
            "video_concat_mode": "random",
            "video_transition_mode": None,
            "video_clip_duration": 5,
            "video_clip_speed": 1.0,
            "match_materials_to_script": False,
            "video_source": "pexels",
            "video_language": "",
            "voice_name": "vi-VN-HoaiMyNeural-Female",
            "voice_volume": 1.0,
            "voice_rate": 1.0,
            "bgm_type": "random",
            "bgm_volume": 0.2,
            "subtitle_enabled": True,
            "subtitle_position": "bottom",
            "subtitle_display_mode": "sentence",
            "subtitle_animation": "none",
            "font_name": "BeVietnamPro-Bold.ttf",
            "font_size": 60,
            "paragraph_number": 1,
            "video_script_prompt": "",
            "custom_system_prompt": "",
        },
    },
}


def _studio_dir() -> Path:
    return (paths.storage_root() / "studio").resolve()


def _db_path() -> Path:
    return _studio_dir() / "projects_db.json"


def _db_lock(db_path: Path) -> FileLock:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    return FileLock(str(db_path.with_suffix(".lock")), timeout=5.0)


def _ingredients_media_root() -> Path:
    return _studio_dir() / "ingredients"


def _sanitize_resolution(raw: Any) -> str:
    val = str(raw or "1080p").strip().lower()
    return val if val in VALID_RESOLUTIONS else "1080p"


def _sanitize_target_duration(raw: Any, fallback: int = 60) -> int:
    try:
        val = int(round(float(raw)))
    except (TypeError, ValueError):
        return fallback
    return max(10, min(3600, val))


_CUSTOM_FLOW_GEN_RE = re.compile(r"^custom_video_[a-z0-9][a-z0-9_-]{0,48}$")


def _sanitize_flow_generator(raw: Any) -> str:
    val = str(raw or "manual").strip().lower()
    if val in VALID_FLOW_GENERATORS or _CUSTOM_FLOW_GEN_RE.match(val):
        return val
    return "manual"


def _sanitize_execution_mode(raw: Any, template_id: str = "blank") -> str:
    val = str(raw or "").strip().lower()
    if val in VALID_EXECUTION_MODES:
        return val
    return "chained" if template_id in {"timelapse_makeover", "shopee_ai_kol"} else "parallel"


def _default_social_defaults() -> dict[str, Any]:
    return {
        "youtube_channel_id": "",
        "youtube_privacy": "private",
        "facebook_page_id": "",
        "facebook_mode": "auto",
        "default_description": "",
        "default_hashtags": [],
    }


def _sanitize_social_defaults(raw: Any) -> dict[str, Any]:
    base = _default_social_defaults()
    if not isinstance(raw, dict):
        return base
    base["youtube_channel_id"] = str(raw.get("youtube_channel_id") or "").strip()[:128]
    privacy = str(raw.get("youtube_privacy") or "private").strip().lower()
    base["youtube_privacy"] = privacy if privacy in VALID_YOUTUBE_PRIVACY else "private"
    base["facebook_page_id"] = str(raw.get("facebook_page_id") or "").strip()[:128]
    fb_mode = str(raw.get("facebook_mode") or "auto").strip().lower()
    base["facebook_mode"] = fb_mode if fb_mode in VALID_FACEBOOK_MODES else "auto"
    base["default_description"] = (
        str(raw.get("default_description") or "").replace("\r\n", "\n").strip()[:2000]
    )
    tags: list[str] = []
    seen: set[str] = set()
    for item in raw.get("default_hashtags") or []:
        text = str(item or "").strip().lstrip("#").replace(" ", "")[:48]
        if text and text.lower() not in seen:
            seen.add(text.lower())
            tags.append(text)
        if len(tags) >= 15:
            break
    base["default_hashtags"] = tags
    return base


def _seed_default_project(now: float | None = None) -> dict[str, Any]:
    ts = now if now is not None else time.time()
    tpl = PROJECT_TEMPLATES["blank"]
    return {
        "id": "default",
        "name": "Mặc định",
        "template_id": "blank",
        "description": "Dự án khởi tạo mặc định.",
        "visual_style_prompt": "",
        "flow_instructions": "",
        "default_params": copy.deepcopy(tpl["default_params"]),
        "target_duration_sec": 60,
        "resolution": "1080p",
        "default_video_generator": "manual",
        "default_execution_mode": "parallel",
        "pinned_ingredient_ids": [],
        "social_defaults": _default_social_defaults(),
        "created_at": ts,
        "updated_at": ts,
    }


def _default_db() -> dict[str, Any]:
    default_proj = _seed_default_project()
    return {
        "version": 1,
        "active_project_id": default_proj["id"],
        "projects": {default_proj["id"]: default_proj},
        "ingredients": {},
        "task_links": {},
    }


def _normalize_store(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        return _default_db()
    projects: dict[str, dict[str, Any]] = {}
    raw_projects = raw.get("projects")
    if isinstance(raw_projects, dict):
        for pid, proj in raw_projects.items():
            if not isinstance(proj, dict):
                continue
            key = str(proj.get("id") or pid).strip()
            if not key:
                continue
            tpl_id = str(proj.get("template_id") or "blank")
            if tpl_id not in PROJECT_TEMPLATES:
                tpl_id = "blank"
            defaults = copy.deepcopy(PROJECT_TEMPLATES[tpl_id]["default_params"])
            if isinstance(proj.get("default_params"), dict):
                defaults.update(proj["default_params"])
            projects[key] = {
                "id": key,
                "name": str(proj.get("name") or "Dự án").strip()[:80] or "Dự án",
                "template_id": tpl_id,
                "description": str(proj.get("description") or "").strip()[:240],
                "visual_style_prompt": str(proj.get("visual_style_prompt") or "").strip()[:1000],
                "flow_instructions": str(proj.get("flow_instructions") or "").strip()[:4000],
                "default_params": defaults,
                "target_duration_sec": _sanitize_target_duration(proj.get("target_duration_sec"), 60),
                "resolution": _sanitize_resolution(proj.get("resolution")),
                "default_video_generator": _sanitize_flow_generator(proj.get("default_video_generator")),
                "default_execution_mode": _sanitize_execution_mode(
                    proj.get("default_execution_mode"), tpl_id
                ),
                "pinned_ingredient_ids": [
                    str(item).strip()
                    for item in (proj.get("pinned_ingredient_ids") or [])
                    if str(item).strip()
                ],
                "social_defaults": _sanitize_social_defaults(proj.get("social_defaults")),
                "created_at": float(proj.get("created_at") or time.time()),
                "updated_at": float(proj.get("updated_at") or time.time()),
            }
    if not projects:
        default_proj = _seed_default_project()
        projects[default_proj["id"]] = default_proj

    active_id = str(raw.get("active_project_id") or "").strip()
    if active_id not in projects:
        active_id = "default" if "default" in projects else next(iter(projects))

    ingredients: dict[str, dict[str, Any]] = {}
    raw_ingredients = raw.get("ingredients")
    if isinstance(raw_ingredients, dict):
        for iid, item in raw_ingredients.items():
            if not isinstance(item, dict):
                continue
            key = str(item.get("id") or iid).strip()
            if not key:
                continue
            kind = str(item.get("kind") or "character").strip().lower()
            if kind not in VALID_INGREDIENT_KINDS:
                kind = "character"
            scope = str(item.get("scope") or "project").strip().lower()
            if scope not in VALID_SCOPES:
                scope = "project"
            proj_id = str(item.get("project_id") or "").strip()
            if scope == "global":
                proj_id = ""
            elif proj_id not in projects:
                proj_id = active_id

            raw_assets = [a for a in (item.get("reference_assets") or []) if isinstance(a, dict)]
            assets = _normalize_reference_assets(raw_assets[:MAX_REF_ASSETS_PER_INGREDIENT])
            ingredients[key] = {
                "id": key,
                "tag": str(item.get("tag") or "asset").strip()[:32],
                "name": str(item.get("name") or "Nguyên liệu").strip()[:80] or "Nguyên liệu",
                "kind": kind,
                "scope": scope,
                "project_id": proj_id,
                "anchor_prompt": str(item.get("anchor_prompt") or "").strip()[:1500],
                "facts": _normalize_facts(item.get("facts")),
                "voice_name": str(item.get("voice_name") or "").strip()[:128],
                "voice_rate": _optional_float(item.get("voice_rate"), 0.5, 2.0),
                "bgm_file": str(item.get("bgm_file") or "").strip()[:256],
                "bgm_volume": _optional_float(item.get("bgm_volume"), 0.0, 1.0),
                "local_material_files": _normalize_str_list(item.get("local_material_files"), 24),
                "puppet_rig": _normalize_puppet_rig(item.get("puppet_rig")),
                "reference_assets": assets,
                "quality_warnings": _collect_asset_warnings(assets),
                "created_at": float(item.get("created_at") or time.time()),
                "updated_at": float(item.get("updated_at") or time.time()),
            }

    for proj in projects.values():
        proj["pinned_ingredient_ids"] = [
            iid for iid in proj["pinned_ingredient_ids"] if iid in ingredients
        ]

    task_links: dict[str, dict[str, Any]] = {}
    raw_links = raw.get("task_links")
    if isinstance(raw_links, dict):
        for tid, entry in raw_links.items():
            if not isinstance(entry, dict):
                continue
            task_key = str(entry.get("task_id") or tid).strip()
            if not task_key:
                continue
            pid = str(entry.get("project_id") or "").strip()
            if pid not in projects:
                pid = active_id
            task_links[task_key] = {
                "task_id": task_key,
                "project_id": pid,
                "ingredient_ids": [
                    str(i).strip()
                    for i in (entry.get("ingredient_ids") or [])
                    if str(i).strip() in ingredients
                ],
                "params_snapshot": (
                    copy.deepcopy(entry.get("params_snapshot"))
                    if isinstance(entry.get("params_snapshot"), dict)
                    else {}
                ),
                "publish_draft": _sanitize_publish_draft(
                    entry.get("publish_draft"), trust_stored_approval=True
                ),
                "created_at": float(entry.get("created_at") or time.time()),
            }

    return {
        "version": 1,
        "active_project_id": active_id,
        "projects": projects,
        "ingredients": ingredients,
        "task_links": task_links,
    }


def _optional_float(value: Any, min_val: float, max_val: float) -> float | None:
    if value is None or value == "":
        return None
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None
    return max(min_val, min(max_val, num))


def _normalize_puppet_rig(raw: Any) -> dict[str, Any]:
    data = raw if isinstance(raw, dict) else {}
    body = str(data.get("body_preset") or "suit_male").strip().lower()
    if body not in VALID_PUPPET_BODIES:
        body = "suit_male"
    facing = str(data.get("facing") or "right").strip().lower()
    if facing not in VALID_PUPPET_FACINGS:
        facing = "right"
    try:
        scale = float(data.get("head_scale") if data.get("head_scale") is not None else 1.0)
    except (TypeError, ValueError):
        scale = 1.0
    scale = round(max(0.6, min(1.6, scale)), 2)
    return {
        "body_preset": body,
        "facing": facing,
        "head_scale": scale,
    }


def _normalize_facts(raw: Any) -> list[str]:
    if isinstance(raw, str):
        items = raw.splitlines()
    elif isinstance(raw, list):
        items = raw
    else:
        return []
    out: list[str] = []
    for entry in items:
        text = str(entry or "").strip()[:MAX_FACT_LENGTH]
        if text:
            out.append(text)
        if len(out) >= MAX_FACTS_PER_INGREDIENT:
            break
    return out


def _normalize_str_list(raw: Any, limit: int) -> list[str]:
    if not isinstance(raw, list):
        return []
    out: list[str] = []
    seen: set[str] = set()
    for entry in raw:
        text = str(entry or "").strip()
        if text and text not in seen:
            seen.add(text)
            out.append(text)
        if len(out) >= limit:
            break
    return out


def _normalize_reference_assets(raw_assets: list[dict[str, Any]]) -> list[dict[str, Any]]:
    normalized: list[dict[str, Any]] = []
    primary_idx = -1
    for entry in raw_assets:
        item = copy.deepcopy(entry)
        item["stage_label"] = str(item.get("stage_label") or "").strip()[:60]
        item["parent_asset_id"] = str(item.get("parent_asset_id") or "").strip()[:32]
        is_primary = bool(item.get("is_primary", False))
        item["is_primary"] = is_primary
        item["created_at"] = float(item.get("created_at") or time.time())
        if is_primary:
            primary_idx = len(normalized)
        normalized.append(item)
    if normalized:
        if primary_idx < 0:
            primary_idx = 0
        for idx, item in enumerate(normalized):
            item["is_primary"] = idx == primary_idx
    return normalized


VALID_APPROVAL_STATES = frozenset(
    {"pending", "approved", "scheduling", "scheduled", "published", "schedule_failed"}
)
_DRAFT_CONTENT_KEYS = (
    "platforms",
    "title",
    "description",
    "tags",
    "youtube_privacy",
    "youtube_made_for_kids",
    "facebook_page_id",
    "facebook_mode",
    "video_file",
    "platform_copy",
    "scheduled_at",
    "first_comment",
)


def _normalize_optional_draft_schedule(raw_sched: Any) -> str:
    cleaned = str(raw_sched or "").strip()
    if not cleaned:
        return ""
    from studio.backend import social_publishers

    utc_iso, _ = social_publishers.parse_and_validate_scheduled_at(cleaned)
    return utc_iso


def compute_file_sha256_and_size(path: Path) -> tuple[str, int]:
    """Stream SHA-256 and byte length for a file; returns ('', 0) if missing."""
    if not path.is_file():
        return ("", 0)
    digest = hashlib.sha256()
    total = 0
    with path.open("rb") as handle:
        while True:
            chunk = handle.read(256 * 1024)
            if not chunk:
                break
            digest.update(chunk)
            total += len(chunk)
    return (digest.hexdigest(), total)


def resolve_task_media_digests(
    task_id: str, video_file: str = "", *, ensure_thumb: bool = False
) -> dict[str, Any]:
    """Resolve final task video + thumbnail-1.jpg digests for media-bound approval."""
    from app.services import state as sm
    from studio.backend import export_bundle, r2_storage, social_publishers

    task = sm.state.get_task(task_id)
    if task is None:
        raise StudioHttpError(404, "Không tìm thấy tác vụ", "TASK_NOT_FOUND")
    if int(task.get("state") or 0) != 1:
        raise StudioHttpError(400, "Video chưa render xong", "TASK_NOT_COMPLETED")

    target_video = social_publishers._resolve_task_video_file(task_id, task, video_file)
    thumb_file = target_video.parent / "thumbnail-1.jpg"
    if ensure_thumb:
        tl_id = str(
            task.get("timeline_id")
            or ((get_task_link(task_id) or {}).get("params_snapshot") or {}).get("timeline_id")
            or ""
        ).strip()
        export_bundle.ensure_task_thumbnail(task_id, target_video, timeline_id=tl_id)
    if not thumb_file.is_file() and r2_storage.is_r2_enabled():
        try:
            r2_storage.download_to_path(
                r2_storage.build_r2_key("task", task_id, "thumbnail-1.jpg"),
                thumb_file,
            )
        except StudioHttpError:
            pass

    v_sha, v_size = compute_file_sha256_and_size(target_video)
    t_sha, t_size = compute_file_sha256_and_size(thumb_file)
    return {
        "resolved_video_name": target_video.name,
        "video_sha256": v_sha,
        "video_size_bytes": v_size,
        "thumbnail_sha256": t_sha,
        "thumbnail_size_bytes": t_size,
    }


def compute_publish_draft_fingerprint(
    draft: dict[str, Any], media_digests: dict[str, Any]
) -> str:
    """Compute canonical SHA-256 fingerprint over draft content and actual media bytes."""
    canonical = {
        "platforms": list(draft.get("platforms") or []),
        "title": str(draft.get("title") or ""),
        "description": str(draft.get("description") or ""),
        "tags": list(draft.get("tags") or []),
        "youtube_privacy": str(draft.get("youtube_privacy") or "private"),
        "youtube_made_for_kids": draft.get("youtube_made_for_kids"),
        "facebook_page_id": str(draft.get("facebook_page_id") or ""),
        "facebook_mode": str(draft.get("facebook_mode") or "auto"),
        "platform_copy": draft.get("platform_copy") or {},
        "scheduled_at": str(draft.get("scheduled_at") or ""),
        "first_comment": str(draft.get("first_comment") or ""),
        "resolved_video_name": str(media_digests.get("resolved_video_name") or ""),
        "video_sha256": str(media_digests.get("video_sha256") or ""),
        "video_size_bytes": int(media_digests.get("video_size_bytes") or 0),
        "thumbnail_sha256": str(media_digests.get("thumbnail_sha256") or ""),
        "thumbnail_size_bytes": int(media_digests.get("thumbnail_size_bytes") or 0),
    }
    blob = json.dumps(
        canonical, sort_keys=True, separators=(",", ":"), ensure_ascii=False
    ).encode("utf-8")
    return hashlib.sha256(blob).hexdigest()


def _sanitize_stored_media_digests(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        return {}
    return {
        "resolved_video_name": str(raw.get("resolved_video_name") or "")[:255],
        "video_sha256": str(raw.get("video_sha256") or "")[:64],
        "video_size_bytes": int(raw.get("video_size_bytes") or 0),
        "thumbnail_sha256": str(raw.get("thumbnail_sha256") or "")[:64],
        "thumbnail_size_bytes": int(raw.get("thumbnail_size_bytes") or 0),
    }


def _draft_content_slice(draft: dict[str, Any]) -> dict[str, Any]:
    return {k: draft.get(k) for k in _DRAFT_CONTENT_KEYS}


def _clear_draft_approval_fields(draft: dict[str, Any]) -> None:
    draft["approval_state"] = "pending"
    draft["approved_at"] = None
    draft["approved_by"] = ""
    draft["approved_fingerprint"] = ""
    draft["media_digests"] = {}
    draft["scheduled_by"] = ""


def _sanitize_publish_draft(raw: Any, *, trust_stored_approval: bool = False) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    platforms = [
        str(p).strip().lower()
        for p in (raw.get("platforms") or [])
        if str(p).strip().lower() in {"youtube", "facebook"}
    ]
    if not platforms:
        return None
    dedup_platforms: list[str] = []
    for p in platforms:
        if p not in dedup_platforms:
            dedup_platforms.append(p)
    privacy = str(raw.get("youtube_privacy") or "private").strip().lower()
    if privacy not in VALID_YOUTUBE_PRIVACY:
        privacy = "private"
    fb_mode = str(raw.get("facebook_mode") or "auto").strip().lower()
    if fb_mode not in VALID_FACEBOOK_MODES:
        fb_mode = "auto"
    tags = _normalize_str_list(raw.get("tags") or [], 30)
    made_for_kids = raw.get("youtube_made_for_kids")
    raw_copy = raw.get("platform_copy")
    platform_copy: dict[str, dict[str, Any]] = {}
    if isinstance(raw_copy, dict):
        for plat_key in ("youtube", "facebook"):
            entry = raw_copy.get(plat_key)
            if not isinstance(entry, dict):
                continue
            entry_tags = _normalize_str_list(entry.get("hashtags") or [], 30)
            entry_sched = str(entry.get("scheduled_at") or "").strip()[:64]
            plat_dict: dict[str, Any] = {
                "title": str(entry.get("title") or "").strip()[:255],
                "description": str(entry.get("description") or "").strip()[:5000],
                "hashtags": [t.lstrip("#")[:64] for t in entry_tags if t.lstrip("#")],
            }
            if entry_sched:
                plat_dict["scheduled_at"] = entry_sched
            platform_copy[plat_key] = plat_dict
    raw_first_comment = re.sub(
        r"[\x00-\x08\x0b-\x1f\x7f-\x9f]+", " ", str(raw.get("first_comment") or "")
    ).strip()[:1000]
    sanitized: dict[str, Any] = {
        "platforms": dedup_platforms,
        "title": str(raw.get("title") or "").strip()[:255],
        "description": str(raw.get("description") or "").strip()[:5000],
        "tags": [t.lstrip("#")[:64] for t in tags if t.lstrip("#")],
        "youtube_privacy": privacy,
        "youtube_made_for_kids": bool(made_for_kids) if made_for_kids is not None else None,
        "facebook_page_id": str(raw.get("facebook_page_id") or "").strip()[:128],
        "facebook_mode": fb_mode,
        "video_file": str(raw.get("video_file") or "").strip()[:1024],
        "platform_copy": platform_copy,
        "first_comment": raw_first_comment,
        "staged_by": str(raw.get("staged_by") or "mcp").strip()[:64] or "mcp",
        "staged_at": float(raw.get("staged_at") or time.time()),
        "approval_state": "pending",
        "approved_at": None,
        "approved_by": "",
        "approved_fingerprint": "",
        "media_digests": {},
        "scheduled_at": str(raw.get("scheduled_at") or "").strip()[:64],
        "scheduled_by": "",
    }
    if trust_stored_approval:
        a_state = str(raw.get("approval_state") or "pending").strip().lower()
        sanitized["approval_state"] = a_state if a_state in VALID_APPROVAL_STATES else "pending"
        raw_at = raw.get("approved_at")
        try:
            sanitized["approved_at"] = float(raw_at) if raw_at is not None else None
        except (TypeError, ValueError):
            sanitized["approved_at"] = None
        sanitized["approved_by"] = str(raw.get("approved_by") or "")[:64]
        sanitized["approved_fingerprint"] = str(raw.get("approved_fingerprint") or "")[:64]
        sanitized["media_digests"] = _sanitize_stored_media_digests(raw.get("media_digests"))
        sanitized["scheduled_at"] = str(raw.get("scheduled_at") or "").strip()[:64]
        sanitized["scheduled_by"] = str(raw.get("scheduled_by") or "")[:96]
    return sanitized


def _collect_asset_warnings(assets: list[dict[str, Any]]) -> list[str]:
    warnings: list[str] = []
    seen: set[str] = set()
    for asset in assets:
        for msg in asset.get("warnings") or []:
            text = str(msg or "").strip()
            if text and text not in seen:
                seen.add(text)
                warnings.append(text)
    return warnings


def _slugify_ascii_slug(raw: str, max_len: int = 28) -> str:
    decomposed = unicodedata.normalize("NFD", str(raw or "").strip())
    stripped = "".join(ch for ch in decomposed if unicodedata.category(ch) != "Mn")
    ascii_base = stripped.replace("đ", "d").replace("Đ", "d").lower()
    return re.sub(r"[^a-z0-9]+", "_", ascii_base).strip("_")[:max_len].rstrip("_")


def _sync_ingredient_asset_filenames_locked(
    ing: dict[str, Any],
    renamed_out: list[tuple[str, str]] | None = None,
) -> bool:
    """Rename reference assets atomically to `<tag><ext>` (primary) and `<tag>_<stage><ext>`."""
    iid = str(ing.get("id") or "").strip()
    assets = ing.get("reference_assets")
    if not iid or not isinstance(assets, list) or not assets:
        return False

    base_tag = (
        _slugify_ascii_slug(str(ing.get("tag") or ""), max_len=32)
        or _slugify_ascii_slug(str(ing.get("name") or ""), max_len=28)
        or "asset"
    )
    primary_idx = next((i for i, a in enumerate(assets) if a.get("is_primary")), 0)

    def _pick_ext(raw_fname: str) -> str:
        ext = Path(raw_fname).suffix.lower()
        return ext if ext in SUPPORTED_REF_EXTENSIONS else ".jpg"

    desired_by_idx: dict[int, str] = {}
    used_names: set[str] = set()

    primary_ext = _pick_ext(str(assets[primary_idx].get("filename") or ""))
    primary_name = f"{base_tag[:96]}{primary_ext}"
    desired_by_idx[primary_idx] = primary_name
    used_names.add(primary_name.lower())

    for idx, entry in enumerate(assets):
        if idx == primary_idx:
            continue
        ext = _pick_ext(str(entry.get("filename") or ""))
        stage_slug = _slugify_ascii_slug(str(entry.get("stage_label") or ""), max_len=28)
        stem = f"{base_tag}_{stage_slug}" if stage_slug else base_tag
        stem = stem[:96].rstrip("_") or base_tag
        candidate = f"{stem}{ext}"
        suffix = 2
        while candidate.lower() in used_names:
            candidate = f"{stem[:88].rstrip('_')}_{suffix}{ext}"
            suffix += 1
        desired_by_idx[idx] = candidate
        used_names.add(candidate.lower())

    asset_dir = (_ingredients_media_root() / iid).resolve()
    changed = False
    staged: list[tuple[int, Path, Path, str, bool]] = []

    for idx, entry in enumerate(assets):
        desired = desired_by_idx[idx]
        old_fname = str(entry.get("filename") or "").strip()
        dest_path = asset_dir / desired
        if old_fname == desired:
            expected_url = f"/api/studio/ingredients/media/{iid}/{desired}"
            if entry.get("media_url") != expected_url or entry.get("local_path") != str(dest_path):
                entry["media_url"] = expected_url
                entry["local_path"] = str(dest_path)
                changed = True
            continue
        if not old_fname or not _SAFE_FILENAME_RE.match(old_fname):
            continue
        src_path = (asset_dir / old_fname).resolve()
        if not src_path.is_relative_to(asset_dir) or not src_path.is_file():
            continue
        tmp_path = asset_dir / f".ren_{uuid.uuid4().hex[:8]}_{desired}"
        copy_only = old_fname == str(entry.get("thumb_filename") or "").strip()
        staged.append((idx, src_path, tmp_path, desired, copy_only))

    if not staged:
        return changed

    moved_to_tmp: list[tuple[int, Path, Path, Path, str, bool]] = []
    try:
        for idx, src_path, tmp_path, desired, copy_only in staged:
            if copy_only:
                shutil.copy2(src_path, tmp_path)
            else:
                os.replace(src_path, tmp_path)
            moved_to_tmp.append((idx, src_path, tmp_path, asset_dir / desired, desired, copy_only))
        for idx, src_path, tmp_path, dest_path, desired, copy_only in moved_to_tmp:
            os.replace(tmp_path, dest_path)
            entry = assets[idx]
            old_fname = str(entry.get("filename") or "").strip()
            entry["filename"] = desired
            entry["media_url"] = f"/api/studio/ingredients/media/{iid}/{desired}"
            entry["local_path"] = str(dest_path)
            if renamed_out is not None and not copy_only and old_fname and old_fname != desired:
                renamed_out.append((old_fname, desired))
            changed = True
    except Exception:
        for _idx, src_path, tmp_path, _dest_path, _desired, copy_only in moved_to_tmp:
            if tmp_path.exists():
                if copy_only:
                    tmp_path.unlink(missing_ok=True)
                elif not src_path.exists():
                    os.replace(tmp_path, src_path)
        raise

    return changed


def _read_locked(db_path: Path) -> dict[str, Any]:
    raw = db.kv_get("projects", "store")
    from_legacy = False
    if raw is None:
        if db_path.is_file():
            try:
                raw = json.loads(db_path.read_text(encoding="utf-8"))
                from_legacy = True
            except (OSError, UnicodeError, ValueError):
                raw = None
        if raw is None:
            default_data = _default_db()
            db.kv_set("projects", "store", default_data)
            return default_data

    store = _normalize_store(raw)
    migrated = from_legacy
    for ing in store["ingredients"].values():
        if _sync_ingredient_asset_filenames_locked(ing):
            migrated = True
    if migrated:
        _write_locked(db_path, store)
    return store


def _write_locked(db_path: Path, data: dict[str, Any]) -> None:
    db.kv_set("projects", "store", data)


def _normalize_tag_slug(raw: str, existing_tags: set[str]) -> str:
    base = _slugify_ascii_slug(raw, max_len=28)
    if len(base) < 2:
        base = "asset"
    candidate = base
    suffix = 2
    while candidate in existing_tags:
        tail = f"_{suffix}"
        candidate = f"{base[: 32 - len(tail)]}{tail}"
        suffix += 1
    return candidate


def get_store_counts() -> dict[str, Any]:
    """Return active project ID plus project and ingredient totals for bootstrap."""
    path = _db_path()
    with _db_lock(path):
        store = _read_locked(path)
        return {
            "active_project_id": store["active_project_id"],
            "project_count": len(store["projects"]),
            "ingredient_count": len(store["ingredients"]),
        }


def list_projects_payload() -> dict[str, Any]:
    """Return all projects, templates, active ID, and task counts per project."""
    path = _db_path()
    with _db_lock(path):
        store = _read_locked(path)
        if not path.is_file():
            _write_locked(path, store)
        task_counts: dict[str, int] = {pid: 0 for pid in store["projects"]}
        for link in store["task_links"].values():
            pid = link.get("project_id", "")
            if pid in task_counts:
                task_counts[pid] += 1
        ordered = sorted(
            store["projects"].values(),
            key=lambda p: (0 if p["id"] == "default" else 1, -p["updated_at"]),
        )
        cost_map = cost_ledger.summarize_projects_costs()
        projects_out = []
        for proj in ordered:
            item = copy.deepcopy(proj)
            item["cost_summary"] = cost_map.get(proj["id"], cost_ledger.empty_cost_summary())
            projects_out.append(item)
        return {
            "active_project_id": store["active_project_id"],
            "projects": projects_out,
            "templates": [copy.deepcopy(t) for t in PROJECT_TEMPLATES.values()],
            "task_counts": task_counts,
        }


def create_project(
    *,
    name: str,
    template_id: str = "blank",
    description: str = "",
    visual_style_prompt: str | None = None,
    flow_instructions: str | None = None,
    default_params: dict[str, Any] | None = None,
    target_duration_sec: int | None = None,
    resolution: str = "1080p",
    default_video_generator: str = "manual",
    default_execution_mode: str = "",
    pinned_ingredient_ids: list[str] | None = None,
    social_defaults: dict[str, Any] | None = None,
    set_active: bool = True,
) -> dict[str, Any]:
    """Create a project initialized from an archetype template."""
    clean_name = name.strip()[:80]
    if not clean_name:
        raise StudioHttpError(400, "Tên dự án không được để trống", "INVALID_PROJECT_NAME")
    tpl_key = template_id if template_id in PROJECT_TEMPLATES else "blank"
    tpl = PROJECT_TEMPLATES[tpl_key]

    now = time.time()
    proj_id = f"proj_{uuid.uuid4().hex[:8]}"
    params = copy.deepcopy(tpl["default_params"])
    if isinstance(default_params, dict):
        params.update(default_params)

    eff_gen = (
        str(default_video_generator or "").strip()
        or str(tpl.get("default_video_generator") or "manual")
    )
    eff_mode = (
        str(default_execution_mode or "").strip()
        or str(tpl.get("default_execution_mode") or "")
    )

    path = _db_path()
    with _db_lock(path):
        store = _read_locked(path)
        valid_pins = [
            str(iid).strip()
            for iid in (pinned_ingredient_ids or [])
            if str(iid).strip() in store["ingredients"]
        ]
        project = {
            "id": proj_id,
            "name": clean_name,
            "template_id": tpl_key,
            "description": description.strip()[:240],
            "visual_style_prompt": (
                visual_style_prompt.strip()[:1000]
                if isinstance(visual_style_prompt, str) and visual_style_prompt.strip()
                else tpl["visual_style_prompt"]
            ),
            "flow_instructions": (
                flow_instructions.strip()[:4000]
                if isinstance(flow_instructions, str) and flow_instructions.strip()
                else str(tpl.get("flow_instructions") or "").strip()[:4000]
            ),
            "default_params": params,
            "target_duration_sec": _sanitize_target_duration(
                target_duration_sec, int(tpl.get("target_duration_sec") or 60)
            ),
            "resolution": _sanitize_resolution(resolution),
            "default_video_generator": _sanitize_flow_generator(eff_gen),
            "default_execution_mode": _sanitize_execution_mode(eff_mode, tpl_key),
            "pinned_ingredient_ids": valid_pins,
            "social_defaults": _sanitize_social_defaults(
                social_defaults if social_defaults is not None else tpl.get("social_defaults")
            ),
            "created_at": now,
            "updated_at": now,
        }
        store["projects"][proj_id] = project
        if set_active:
            store["active_project_id"] = proj_id
        _write_locked(path, store)
    return copy.deepcopy(project)


def set_active_project(project_id: str) -> dict[str, Any]:
    """Switch the active studio project ID."""
    pid = project_id.strip()
    path = _db_path()
    with _db_lock(path):
        store = _read_locked(path)
        if pid not in store["projects"]:
            raise StudioHttpError(404, "Không tìm thấy dự án", "PROJECT_NOT_FOUND")
        store["active_project_id"] = pid
        _write_locked(path, store)
        return copy.deepcopy(store["projects"][pid])


def update_project(project_id: str, patch: dict[str, Any]) -> dict[str, Any]:
    """Partially update project metadata, defaults, pinned ingredients, or social defaults."""
    pid = project_id.strip()
    path = _db_path()
    with _db_lock(path):
        store = _read_locked(path)
        proj = store["projects"].get(pid)
        if proj is None:
            raise StudioHttpError(404, "Không tìm thấy dự án", "PROJECT_NOT_FOUND")

        if "name" in patch and patch["name"] is not None:
            next_name = str(patch["name"]).strip()[:80]
            if not next_name:
                raise StudioHttpError(400, "Tên dự án không được để trống", "INVALID_PROJECT_NAME")
            proj["name"] = next_name
        if "template_id" in patch and patch["template_id"] is not None:
            cand_tpl = str(patch["template_id"]).strip()
            if cand_tpl in PROJECT_TEMPLATES:
                proj["template_id"] = cand_tpl
        if "description" in patch and patch["description"] is not None:
            proj["description"] = str(patch["description"]).strip()[:240]
        if "visual_style_prompt" in patch and patch["visual_style_prompt"] is not None:
            proj["visual_style_prompt"] = str(patch["visual_style_prompt"]).strip()[:1000]
        if "flow_instructions" in patch and patch["flow_instructions"] is not None:
            proj["flow_instructions"] = str(patch["flow_instructions"]).strip()[:4000]
        if isinstance(patch.get("default_params"), dict):
            proj["default_params"] = {**proj["default_params"], **patch["default_params"]}
        if "target_duration_sec" in patch and patch["target_duration_sec"] is not None:
            proj["target_duration_sec"] = _sanitize_target_duration(
                patch["target_duration_sec"], int(proj.get("target_duration_sec") or 60)
            )
        if "resolution" in patch and patch["resolution"] is not None:
            proj["resolution"] = _sanitize_resolution(patch["resolution"])
        if "default_video_generator" in patch and patch["default_video_generator"] is not None:
            proj["default_video_generator"] = _sanitize_flow_generator(
                patch["default_video_generator"]
            )
        if "default_execution_mode" in patch and patch["default_execution_mode"] is not None:
            proj["default_execution_mode"] = _sanitize_execution_mode(
                patch["default_execution_mode"], proj.get("template_id", "blank")
            )
        if isinstance(patch.get("pinned_ingredient_ids"), list):
            proj["pinned_ingredient_ids"] = [
                str(iid).strip()
                for iid in patch["pinned_ingredient_ids"]
                if str(iid).strip() in store["ingredients"]
            ]
        if isinstance(patch.get("social_defaults"), dict):
            merged_social = {**proj["social_defaults"], **patch["social_defaults"]}
            proj["social_defaults"] = _sanitize_social_defaults(merged_social)

        proj["updated_at"] = time.time()
        _write_locked(path, store)
        return copy.deepcopy(proj)


def delete_project(project_id: str) -> dict[str, Any]:
    """Delete a non-last project, reassigning task links to fallback and pruning local ingredients."""
    pid = project_id.strip()
    path = _db_path()
    dirs_to_remove: list[Path] = []
    with _db_lock(path):
        store = _read_locked(path)
        if pid not in store["projects"]:
            raise StudioHttpError(404, "Không tìm thấy dự án", "PROJECT_NOT_FOUND")
        if len(store["projects"]) <= 1:
            raise StudioHttpError(400, "Phải giữ lại ít nhất một dự án", "LAST_PROJECT")

        del store["projects"][pid]
        fallback_id = "default" if "default" in store["projects"] else next(iter(store["projects"]))
        if store["active_project_id"] == pid:
            store["active_project_id"] = fallback_id

        for link in store["task_links"].values():
            if link.get("project_id") == pid:
                link["project_id"] = fallback_id

        removed_ing_ids = [
            iid
            for iid, ing in store["ingredients"].items()
            if ing.get("scope") == "project" and ing.get("project_id") == pid
        ]
        for iid in removed_ing_ids:
            del store["ingredients"][iid]
            dirs_to_remove.append(_ingredients_media_root() / iid)

        for link in store["task_links"].values():
            link["ingredient_ids"] = [
                iid for iid in link.get("ingredient_ids") or [] if iid in store["ingredients"]
            ]

        _write_locked(path, store)
        active_id = store["active_project_id"]

    from studio.backend import r2_storage

    for iid in removed_ing_ids:
        r2_storage.delete_entity_objects("ingredient", iid)
    for target_dir in dirs_to_remove:
        shutil.rmtree(target_dir, ignore_errors=True)
    cost_ledger.delete_project_costs(pid)
    return {"deleted_id": pid, "active_project_id": active_id}


def _hydrate_ingredient_assets_from_r2(ingredient_id: str) -> None:
    from studio.backend import r2_storage

    if not r2_storage.is_r2_enabled():
        return
    iid = ingredient_id.strip()
    try:
        ing = get_ingredient(iid)
    except StudioHttpError:
        return
    asset_dir = (_ingredients_media_root() / iid).resolve()
    asset_dir.mkdir(parents=True, exist_ok=True)
    for entry in ing.get("reference_assets") or []:
        for key in ("filename", "thumb_filename"):
            fname = str(entry.get(key) or "").strip()
            if fname and _SAFE_FILENAME_RE.match(fname):
                dest = asset_dir / fname
                if not dest.is_file():
                    try:
                        r2_key = r2_storage.build_r2_key("ingredient", iid, fname)
                        r2_storage.download_to_path(r2_key, dest)
                    except StudioHttpError:
                        pass


def _sync_r2_after_asset_change(
    ingredient_id: str,
    *,
    renamed: list[tuple[str, str]],
    upload_names: list[str] | None = None,
    removed_names: list[str] | None = None,
) -> None:
    from studio.backend import r2_storage

    if not r2_storage.is_r2_enabled():
        return
    iid = ingredient_id.strip()
    asset_dir = (_ingredients_media_root() / iid).resolve()
    to_upload: list[str] = list(upload_names or [])
    to_delete: list[str] = list(removed_names or [])
    for old_name, new_name in renamed:
        if new_name not in to_upload:
            to_upload.append(new_name)
        if old_name not in to_delete:
            to_delete.append(old_name)
    # Upload new canonical names before deleting old keys so readers never see a gap.
    for fname in to_upload:
        if not fname or not _SAFE_FILENAME_RE.match(fname):
            continue
        fpath = asset_dir / fname
        if fpath.is_file():
            r2_key = r2_storage.build_r2_key("ingredient", iid, fname)
            r2_storage.upload_file(fpath, r2_key, category="ingredient", entity_id=iid)
    uploaded_set = set(to_upload)
    for fname in to_delete:
        if not fname or fname in uploaded_set or not _SAFE_FILENAME_RE.match(fname):
            continue
        r2_key = r2_storage.build_r2_key("ingredient", iid, fname)
        r2_storage.delete_object(r2_key)


def get_ingredient(ingredient_id: str) -> dict[str, Any]:
    """Return a single Ingredient by ID or raise 404 INGREDIENT_NOT_FOUND."""
    iid = ingredient_id.strip()
    path = _db_path()
    with _db_lock(path):
        store = _read_locked(path)
        ing = store["ingredients"].get(iid)
        if ing is None:
            raise StudioHttpError(404, "Không tìm thấy nguyên liệu", "INGREDIENT_NOT_FOUND")
        return copy.deepcopy(ing)


def list_ingredients(
    *, project_id: str = "", include_global: bool = True, kind: str = ""
) -> list[dict[str, Any]]:
    """List ingredients optionally filtered by project scope and kind."""
    clean_pid = project_id.strip()
    clean_kind = kind.strip().lower()
    path = _db_path()
    with _db_lock(path):
        store = _read_locked(path)
        items: list[dict[str, Any]] = []
        for ing in store["ingredients"].values():
            if clean_kind and ing["kind"] != clean_kind:
                continue
            if clean_pid:
                in_project = ing["scope"] == "project" and ing["project_id"] == clean_pid
                is_global = ing["scope"] == "global" and include_global
                if not (in_project or is_global):
                    continue
            items.append(copy.deepcopy(ing))
        items.sort(key=lambda x: -x["updated_at"])
        return items


def create_ingredient(payload: dict[str, Any]) -> dict[str, Any]:
    """Create a named Ingredient with an auto-deduplicated @tag slug."""
    name = str(payload.get("name") or "").strip()[:80]
    if not name:
        raise StudioHttpError(400, "Tên nguyên liệu không được để trống", "INVALID_INGREDIENT_NAME")
    kind = str(payload.get("kind") or "character").strip().lower()
    if kind not in VALID_INGREDIENT_KINDS:
        raise StudioHttpError(400, "Loại nguyên liệu không hợp lệ", "INVALID_INGREDIENT_KIND")
    scope = str(payload.get("scope") or "project").strip().lower()
    if scope not in VALID_SCOPES:
        scope = "project"

    now = time.time()
    ing_id = f"ing_{uuid.uuid4().hex[:8]}"
    path = _db_path()
    with _db_lock(path):
        store = _read_locked(path)
        req_pid = str(payload.get("project_id") or "").strip()
        if scope == "global":
            proj_id = ""
        else:
            proj_id = req_pid or store["active_project_id"]
            if proj_id not in store["projects"]:
                raise StudioHttpError(404, "Không tìm thấy dự án đích", "PROJECT_NOT_FOUND")

        existing_tags = {ing["tag"] for ing in store["ingredients"].values()}
        raw_tag = str(payload.get("tag") or "").strip() or name
        tag = _normalize_tag_slug(raw_tag, existing_tags)

        ing = {
            "id": ing_id,
            "tag": tag,
            "name": name,
            "kind": kind,
            "scope": scope,
            "project_id": proj_id,
            "anchor_prompt": str(payload.get("anchor_prompt") or "").strip()[:1500],
            "facts": _normalize_facts(payload.get("facts")),
            "voice_name": str(payload.get("voice_name") or "").strip()[:128],
            "voice_rate": _optional_float(payload.get("voice_rate"), 0.5, 2.0),
            "bgm_file": str(payload.get("bgm_file") or "").strip()[:256],
            "bgm_volume": _optional_float(payload.get("bgm_volume"), 0.0, 1.0),
            "local_material_files": _normalize_str_list(payload.get("local_material_files"), 24),
            "puppet_rig": _normalize_puppet_rig(payload.get("puppet_rig")),
            "reference_assets": [],
            "quality_warnings": [],
            "created_at": now,
            "updated_at": now,
        }
        store["ingredients"][ing_id] = ing
        _write_locked(path, store)
        return copy.deepcopy(ing)


def update_ingredient(ingredient_id: str, patch: dict[str, Any]) -> dict[str, Any]:
    """Update Ingredient metadata, facts, bindings, or @tag."""
    iid = ingredient_id.strip()
    if "tag" in patch or "name" in patch:
        _hydrate_ingredient_assets_from_r2(iid)
    renamed: list[tuple[str, str]] = []
    path = _db_path()
    with _db_lock(path):
        store = _read_locked(path)
        ing = store["ingredients"].get(iid)
        if ing is None:
            raise StudioHttpError(404, "Không tìm thấy nguyên liệu", "INGREDIENT_NOT_FOUND")

        if "name" in patch and patch["name"] is not None:
            next_name = str(patch["name"]).strip()[:80]
            if not next_name:
                raise StudioHttpError(
                    400, "Tên nguyên liệu không được để trống", "INVALID_INGREDIENT_NAME"
                )
            ing["name"] = next_name
        if "tag" in patch and patch["tag"] is not None:
            existing_tags = {
                other["tag"] for oid, other in store["ingredients"].items() if oid != iid
            }
            ing["tag"] = _normalize_tag_slug(str(patch["tag"]), existing_tags)
        if "kind" in patch and patch["kind"] is not None:
            next_kind = str(patch["kind"]).strip().lower()
            if next_kind not in VALID_INGREDIENT_KINDS:
                raise StudioHttpError(400, "Loại nguyên liệu không hợp lệ", "INVALID_INGREDIENT_KIND")
            ing["kind"] = next_kind
        if "scope" in patch and patch["scope"] is not None:
            next_scope = str(patch["scope"]).strip().lower()
            if next_scope in VALID_SCOPES:
                ing["scope"] = next_scope
        if ing["scope"] == "global":
            ing["project_id"] = ""
        else:
            req_pid = str(patch.get("project_id") or ing["project_id"] or store["active_project_id"])
            if req_pid not in store["projects"]:
                raise StudioHttpError(404, "Không tìm thấy dự án đích", "PROJECT_NOT_FOUND")
            ing["project_id"] = req_pid

        if "anchor_prompt" in patch and patch["anchor_prompt"] is not None:
            ing["anchor_prompt"] = str(patch["anchor_prompt"]).strip()[:1500]
        if "facts" in patch and patch["facts"] is not None:
            ing["facts"] = _normalize_facts(patch["facts"])
        if "voice_name" in patch and patch["voice_name"] is not None:
            ing["voice_name"] = str(patch["voice_name"]).strip()[:128]
        if "voice_rate" in patch:
            ing["voice_rate"] = _optional_float(patch.get("voice_rate"), 0.5, 2.0)
        if "bgm_file" in patch and patch["bgm_file"] is not None:
            ing["bgm_file"] = str(patch["bgm_file"]).strip()[:256]
        if "bgm_volume" in patch:
            ing["bgm_volume"] = _optional_float(patch.get("bgm_volume"), 0.0, 1.0)
        if "local_material_files" in patch and patch["local_material_files"] is not None:
            ing["local_material_files"] = _normalize_str_list(patch["local_material_files"], 24)
        if "puppet_rig" in patch and patch["puppet_rig"] is not None:
            merged_rig = {**(_normalize_puppet_rig(ing.get("puppet_rig"))), **(patch["puppet_rig"] if isinstance(patch["puppet_rig"], dict) else {})}
            ing["puppet_rig"] = _normalize_puppet_rig(merged_rig)

        _sync_ingredient_asset_filenames_locked(ing, renamed_out=renamed)
        ing["updated_at"] = time.time()
        _write_locked(path, store)
        result = copy.deepcopy(ing)
    if renamed:
        _sync_r2_after_asset_change(iid, renamed=renamed)
    return result


def delete_ingredient(ingredient_id: str) -> dict[str, Any]:
    """Delete an Ingredient, unpin it from projects/links, and clean up its media directory."""
    iid = ingredient_id.strip()
    path = _db_path()
    with _db_lock(path):
        store = _read_locked(path)
        if iid not in store["ingredients"]:
            raise StudioHttpError(404, "Không tìm thấy nguyên liệu", "INGREDIENT_NOT_FOUND")
        del store["ingredients"][iid]
        for proj in store["projects"].values():
            proj["pinned_ingredient_ids"] = [p for p in proj["pinned_ingredient_ids"] if p != iid]
        for link in store["task_links"].values():
            link["ingredient_ids"] = [p for p in link.get("ingredient_ids") or [] if p != iid]
        _write_locked(path, store)

    from studio.backend import r2_storage

    r2_storage.delete_entity_objects("ingredient", iid)
    shutil.rmtree(_ingredients_media_root() / iid, ignore_errors=True)
    return {"deleted_id": iid}


def _evaluate_image_warnings(width: int, height: int) -> list[str]:
    warnings: list[str] = []
    if min(width, height) < 512:
        warnings.append("Ảnh độ phân giải thấp (<512px), dễ lệch chi tiết")
    ratio = max(width / max(1, height), height / max(1, width))
    if ratio > 2.4:
        warnings.append("Tỷ lệ ảnh quá dẹt, tránh dùng ảnh ghép nhiều ô nhỏ")
    return warnings


def _save_image_asset_files(ingredient_id: str, original_ext: str, raw_bytes: bytes) -> dict[str, Any]:
    if len(raw_bytes) > MAX_REF_ASSET_BYTES:
        raise StudioHttpError(400, "Ảnh vượt quá giới hạn 20 MB", "ASSET_TOO_LARGE")
    ext = original_ext.lower()
    if ext not in SUPPORTED_REF_EXTENSIONS:
        raise StudioHttpError(
            400, "Chỉ hỗ trợ ảnh JPG, PNG hoặc WebP", "UNSUPPORTED_ASSET_FORMAT"
        )

    try:
        with Image.open(io.BytesIO(raw_bytes)) as opened:
            opened.load()
            img = ImageOps.exif_transpose(opened)
            width, height = img.size
            thumb_img = img.copy()
    except (UnidentifiedImageError, OSError, ValueError) as exc:
        raise StudioHttpError(400, "Tệp ảnh không hợp lệ hoặc bị hỏng", "CORRUPT_IMAGE") from exc

    if thumb_img.mode in {"RGBA", "LA", "P"}:
        rgba = thumb_img.convert("RGBA")
        bg = Image.new("RGB", rgba.size, (243, 244, 246))
        bg.paste(rgba, mask=rgba.split()[3])
        thumb_img = bg
    elif thumb_img.mode != "RGB":
        thumb_img = thumb_img.convert("RGB")
    thumb_img.thumbnail((360, 360), Image.Resampling.LANCZOS)

    asset_hex = uuid.uuid4().hex[:8]
    filename = f"ref_{asset_hex}{ext}"
    thumb_name = f"thumb_{asset_hex}.jpg"
    asset_dir = (_ingredients_media_root() / ingredient_id).resolve()
    asset_dir.mkdir(parents=True, exist_ok=True)
    raw_path = asset_dir / filename
    thumb_path = asset_dir / thumb_name

    raw_path.write_bytes(raw_bytes)
    thumb_img.save(thumb_path, format="JPEG", quality=82, optimize=True)

    return {
        "id": f"asset_{asset_hex}",
        "filename": filename,
        "thumb_filename": thumb_name,
        "width": int(width),
        "height": int(height),
        "warnings": _evaluate_image_warnings(int(width), int(height)),
        "media_url": f"/api/studio/ingredients/media/{ingredient_id}/{filename}",
        "thumb_url": f"/api/studio/ingredients/media/{ingredient_id}/{thumb_name}",
        "local_path": str(raw_path),
        "stage_label": "",
        "parent_asset_id": "",
        "is_primary": False,
        "created_at": time.time(),
    }


def _asset_files_to_remove(ingredient_id: str, entry: dict[str, Any]) -> list[Path]:
    base_dir = (_ingredients_media_root() / ingredient_id).resolve()
    targets: list[Path] = []
    for key in ("filename", "thumb_filename"):
        fname = str(entry.get(key) or "").strip()
        if fname and _SAFE_FILENAME_RE.match(fname):
            candidate = (base_dir / fname).resolve()
            if candidate.is_relative_to(base_dir):
                targets.append(candidate)
    return targets


def _clamp_factor(raw: Any, default: float, min_val: float, max_val: float) -> float:
    try:
        parsed = float(raw)
    except (TypeError, ValueError):
        return default
    return max(min_val, min(max_val, parsed))


def add_ingredient_reference_asset(
    ingredient_id: str,
    original_filename: str,
    raw_bytes: bytes,
    *,
    stage_label: str = "",
    replace_asset_id: str = "",
    make_primary: bool = False,
    keep_history: bool = True,
) -> dict[str, Any]:
    """Validate and save one reference image + thumbnail onto an Ingredient."""
    iid = ingredient_id.strip()
    ext = Path(original_filename or "image.png").suffix.lower() or ".png"
    clean_stage = str(stage_label or "").strip()[:60]
    replace_aid = str(replace_asset_id or "").strip()
    path = _db_path()
    with _db_lock(path):
        store = _read_locked(path)
        ing = store["ingredients"].get(iid)
        if ing is None:
            raise StudioHttpError(404, "Không tìm thấy nguyên liệu", "INGREDIENT_NOT_FOUND")
        if replace_aid and not any(a.get("id") == replace_aid for a in ing["reference_assets"]):
            raise StudioHttpError(404, "Không tìm thấy ảnh tham chiếu cần thay", "ASSET_NOT_FOUND")
        if (
            not replace_aid
            and len(ing["reference_assets"]) >= MAX_REF_ASSETS_PER_INGREDIENT
        ):
            raise StudioHttpError(
                400,
                f"Tối đa {MAX_REF_ASSETS_PER_INGREDIENT} ảnh tham chiếu mỗi nguyên liệu",
                "MAX_ASSETS_REACHED",
            )

    _hydrate_ingredient_assets_from_r2(iid)
    asset = _save_image_asset_files(iid, ext, raw_bytes)
    files_to_delete: list[Path] = []
    removed_names: list[str] = []
    renamed: list[tuple[str, str]] = []

    with _db_lock(path):
        store = _read_locked(path)
        ing = store["ingredients"].get(iid)
        if ing is None:
            shutil.rmtree(_ingredients_media_root() / iid, ignore_errors=True)
            raise StudioHttpError(404, "Không tìm thấy nguyên liệu", "INGREDIENT_NOT_FOUND")

        assets_list: list[dict[str, Any]] = list(ing["reference_assets"])
        if replace_aid:
            idx = next((i for i, a in enumerate(assets_list) if a.get("id") == replace_aid), -1)
            if idx < 0:
                files_to_delete.extend(_asset_files_to_remove(iid, asset))
                for target in files_to_delete:
                    target.unlink(missing_ok=True)
                raise StudioHttpError(404, "Không tìm thấy ảnh tham chiếu cần thay", "ASSET_NOT_FOUND")
            old_asset = assets_list[idx]
            asset["parent_asset_id"] = replace_aid
            asset["stage_label"] = clean_stage or "Bản cập nhật"
            asset["is_primary"] = True if (make_primary or old_asset.get("is_primary")) else False
            if keep_history:
                if not old_asset.get("stage_label"):
                    old_asset["stage_label"] = "Bản gốc"
                if asset["is_primary"]:
                    for existing in assets_list:
                        existing["is_primary"] = False
                if len(assets_list) >= MAX_REF_ASSETS_PER_INGREDIENT:
                    drop_idx = next(
                        (i for i, a in enumerate(assets_list) if not a.get("is_primary") and a.get("id") != replace_aid),
                        next((i for i, a in enumerate(assets_list) if a.get("id") != replace_aid), 0),
                    )
                    dropped = assets_list.pop(drop_idx)
                    files_to_delete.extend(_asset_files_to_remove(iid, dropped))
                    idx = next((i for i, a in enumerate(assets_list) if a.get("id") == replace_aid), len(assets_list) - 1)
                assets_list.insert(idx + 1, asset)
            else:
                if asset["is_primary"]:
                    for existing in assets_list:
                        existing["is_primary"] = False
                assets_list[idx] = asset
                files_to_delete.extend(_asset_files_to_remove(iid, old_asset))
        else:
            if len(assets_list) >= MAX_REF_ASSETS_PER_INGREDIENT:
                files_to_delete.extend(_asset_files_to_remove(iid, asset))
                for target in files_to_delete:
                    target.unlink(missing_ok=True)
                raise StudioHttpError(
                    400,
                    f"Tối đa {MAX_REF_ASSETS_PER_INGREDIENT} ảnh tham chiếu mỗi nguyên liệu",
                    "MAX_ASSETS_REACHED",
                )
            asset["stage_label"] = clean_stage
            should_primary = bool(make_primary) or len(assets_list) == 0
            if should_primary:
                for existing in assets_list:
                    existing["is_primary"] = False
            asset["is_primary"] = should_primary
            assets_list.append(asset)

        ing["reference_assets"] = _normalize_reference_assets(assets_list)
        ing["quality_warnings"] = _collect_asset_warnings(ing["reference_assets"])
        # Remove replaced/dropped files before syncing so canonical `<tag><ext>` names aren't unlinked afterwards.
        for target in files_to_delete:
            removed_names.append(target.name)
            target.unlink(missing_ok=True)
        files_to_delete.clear()
        _sync_ingredient_asset_filenames_locked(ing, renamed_out=renamed)
        ing["updated_at"] = time.time()
        _write_locked(path, store)
        updated_asset = next(
            (copy.deepcopy(a) for a in ing["reference_assets"] if a.get("id") == asset["id"]),
            copy.deepcopy(asset),
        )
        result = {"ingredient": copy.deepcopy(ing), "asset": updated_asset}

    upload_names = [
        str(n)
        for n in (updated_asset.get("filename"), updated_asset.get("thumb_filename"))
        if isinstance(n, str) and n
    ]
    _sync_r2_after_asset_change(
        iid,
        renamed=renamed,
        upload_names=upload_names,
        removed_names=removed_names,
    )
    return result


def update_ingredient_reference_asset(
    ingredient_id: str,
    asset_id: str,
    *,
    stage_label: str | None = None,
    make_primary: bool | None = None,
) -> dict[str, Any]:
    """Update stage label or primary flag of an existing Ingredient reference asset."""
    iid = ingredient_id.strip()
    aid = asset_id.strip()
    _hydrate_ingredient_assets_from_r2(iid)
    renamed: list[tuple[str, str]] = []
    path = _db_path()
    with _db_lock(path):
        store = _read_locked(path)
        ing = store["ingredients"].get(iid)
        if ing is None:
            raise StudioHttpError(404, "Không tìm thấy nguyên liệu", "INGREDIENT_NOT_FOUND")
        found = None
        for entry in ing["reference_assets"]:
            if entry.get("id") == aid:
                found = entry
                break
        if found is None:
            raise StudioHttpError(404, "Không tìm thấy ảnh tham chiếu", "ASSET_NOT_FOUND")
        if stage_label is not None:
            found["stage_label"] = str(stage_label).strip()[:60]
        if make_primary is True:
            for entry in ing["reference_assets"]:
                entry["is_primary"] = entry.get("id") == aid
        elif make_primary is False and found.get("is_primary"):
            found["is_primary"] = False
        ing["reference_assets"] = _normalize_reference_assets(ing["reference_assets"])
        _sync_ingredient_asset_filenames_locked(ing, renamed_out=renamed)
        ing["updated_at"] = time.time()
        _write_locked(path, store)
        result = copy.deepcopy(ing)
    if renamed:
        _sync_r2_after_asset_change(iid, renamed=renamed)
    return result


def resolve_ingredient_asset_file(ingredient_id: str, asset_id: str = "") -> tuple[dict[str, Any], dict[str, Any], Path]:
    """Resolve the requested (or primary) reference asset metadata and local file path."""
    iid = ingredient_id.strip()
    aid = asset_id.strip()
    path = _db_path()
    with _db_lock(path):
        store = _read_locked(path)
        ing = store["ingredients"].get(iid)
        if ing is None:
            raise StudioHttpError(404, "Không tìm thấy nguyên liệu", "INGREDIENT_NOT_FOUND")
        assets = ing.get("reference_assets") or []
        if not assets:
            raise StudioHttpError(404, "Nguyên liệu chưa có ảnh tham chiếu", "ASSET_NOT_FOUND")
        target = (
            next((a for a in assets if a.get("id") == aid), None)
            if aid
            else next((a for a in assets if a.get("is_primary")), assets[0])
        )
        if target is None:
            raise StudioHttpError(404, "Không tìm thấy ảnh tham chiếu", "ASSET_NOT_FOUND")
        ing_copy = copy.deepcopy(ing)
        asset_copy = copy.deepcopy(target)
    file_path = resolve_ingredient_media_file(iid, str(asset_copy.get("filename") or ""))
    return ing_copy, asset_copy, file_path


def _apply_channel_color_match(source_img: Image.Image, ref_img: Image.Image, strength: float) -> Image.Image:
    src_small = source_img.resize((64, 64), Image.Resampling.BILINEAR).convert("RGB")
    ref_small = ref_img.resize((64, 64), Image.Resampling.BILINEAR).convert("RGB")
    src_bytes = src_small.tobytes()
    ref_bytes = ref_small.tobytes()
    n_px = 64 * 64

    src_means = [0.0, 0.0, 0.0]
    ref_means = [0.0, 0.0, 0.0]
    src_sq = [0.0, 0.0, 0.0]
    ref_sq = [0.0, 0.0, 0.0]
    for i in range(0, len(src_bytes), 3):
        for c in range(3):
            sv = src_bytes[i + c]
            rv = ref_bytes[i + c]
            src_means[c] += sv
            ref_means[c] += rv
            src_sq[c] += sv * sv
            ref_sq[c] += rv * rv

    src_m = [v / n_px for v in src_means]
    ref_m = [v / n_px for v in ref_means]
    src_std = [max(8.0, ((sq / n_px) - (m * m)) ** 0.5) for sq, m in zip(src_sq, src_m, strict=True)]
    ref_std = [max(8.0, ((sq / n_px) - (m * m)) ** 0.5) for sq, m in zip(ref_sq, ref_m, strict=True)]

    r_band, g_band, b_band = source_img.split()
    bands_out = []
    for c, band in enumerate((r_band, g_band, b_band)):
        scale = max(0.55, min(1.65, ref_std[c] / src_std[c]))
        blend_scale = 1.0 + (scale - 1.0) * strength
        shift = (ref_m[c] - src_m[c] * blend_scale) * strength
        lut = [
            max(0, min(255, round(val * blend_scale + shift)))
            for val in range(256)
        ]
        bands_out.append(band.point(lut))
    return Image.merge("RGB", tuple(bands_out))


def _flood_exterior_bg_mask(cand_bg: np.ndarray) -> np.ndarray:
    """Flood-fill candidate background pixels strictly from the image borders so interior whites (eyes/teeth) stay opaque."""
    h, w = cand_bg.shape
    if h == 0 or w == 0:
        return cand_bg
    step = max(1, (max(h, w) + 319) // 320)
    if step > 1:
        hs = h // step
        ws = w // step
        small_cand = (
            cand_bg[: hs * step, : ws * step]
            .reshape(hs, step, ws, step)
            .all(axis=(1, 3))
        )
    else:
        hs, ws = h, w
        small_cand = cand_bg

    visited = np.zeros((hs, ws), dtype=bool)
    q: deque[tuple[int, int]] = deque()
    for x in range(ws):
        if small_cand[0, x]:
            visited[0, x] = True
            q.append((0, x))
        if hs > 1 and small_cand[hs - 1, x]:
            visited[hs - 1, x] = True
            q.append((hs - 1, x))
    for y in range(1, hs - 1):
        if small_cand[y, 0]:
            visited[y, 0] = True
            q.append((y, 0))
        if ws > 1 and small_cand[y, ws - 1]:
            visited[y, ws - 1] = True
            q.append((y, ws - 1))

    while q:
        cy, cx = q.popleft()
        if cy > 0 and small_cand[cy - 1, cx] and not visited[cy - 1, cx]:
            visited[cy - 1, cx] = True
            q.append((cy - 1, cx))
        if cy + 1 < hs and small_cand[cy + 1, cx] and not visited[cy + 1, cx]:
            visited[cy + 1, cx] = True
            q.append((cy + 1, cx))
        if cx > 0 and small_cand[cy, cx - 1] and not visited[cy, cx - 1]:
            visited[cy, cx - 1] = True
            q.append((cy, cx - 1))
        if cx + 1 < ws and small_cand[cy, cx + 1] and not visited[cy, cx + 1]:
            visited[cy, cx + 1] = True
            q.append((cy, cx + 1))

    if step == 1:
        return visited

    full_mask = np.zeros((h, w), dtype=bool)
    full_mask[: hs * step, : ws * step] = np.repeat(np.repeat(visited, step, axis=0), step, axis=1)
    # Seed 1px borders directly at full resolution and grow into cand_bg across coarse block boundaries.
    full_mask[0, :] |= cand_bg[0, :]
    full_mask[h - 1, :] |= cand_bg[h - 1, :]
    full_mask[:, 0] |= cand_bg[:, 0]
    full_mask[:, w - 1] |= cand_bg[:, w - 1]
    for _ in range(step + 2):
        grown = full_mask.copy()
        grown[1:, :] |= full_mask[:-1, :]
        grown[:-1, :] |= full_mask[1:, :]
        grown[:, 1:] |= full_mask[:, :-1]
        grown[:, :-1] |= full_mask[:, 1:]
        full_mask = grown & cand_bg
    return full_mask


def remove_background_rgba(
    img: Image.Image,
    mode: str = "auto",
    *,
    trim_transparent: bool = True,
) -> Image.Image:
    """Cut out solid/green/white studio backgrounds into clean 32-bit RGBA without punching holes inside subjects."""
    rgba = img.convert("RGBA")
    arr = np.asarray(rgba, dtype=np.uint8).copy()
    h, w = arr.shape[:2]
    clean_mode = (mode or "auto").strip().lower()
    if clean_mode not in {"auto", "white", "green"}:
        clean_mode = "auto"

    alpha = arr[:, :, 3]
    corner_alpha = int(min(alpha[0, 0], alpha[0, w - 1], alpha[h - 1, 0], alpha[h - 1, w - 1]))
    if clean_mode == "auto" and corner_alpha < 128 and float(np.mean(alpha < 32)) > 0.05:
        if trim_transparent:
            bbox = rgba.getbbox()
            if bbox:
                pad_x = max(2, int((bbox[2] - bbox[0]) * 0.04))
                pad_y = max(2, int((bbox[3] - bbox[1]) * 0.04))
                crop_box = (
                    max(0, bbox[0] - pad_x),
                    max(0, bbox[1] - pad_y),
                    min(w, bbox[2] + pad_x),
                    min(h, bbox[3] + pad_y),
                )
                return rgba.crop(crop_box)
        return rgba

    rgb = arr[:, :, :3].astype(np.int16)
    r, g, b = rgb[:, :, 0], rgb[:, :, 1], rgb[:, :, 2]
    is_green = False

    if clean_mode == "green":
        cand_bg = (g > 85) & ((g - np.maximum(r, b)) > 24)
        is_green = True
    elif clean_mode == "white":
        max_c = np.maximum(np.maximum(r, g), b)
        min_c = np.minimum(np.minimum(r, g), b)
        cand_bg = (r > 224) & (g > 224) & (b > 224) & ((max_c - min_c) < 28)
    else:
        strip = max(1, min(4, min(h, w) // 20))
        border_rgb = np.concatenate(
            [
                rgb[:strip, :, :].reshape(-1, 3),
                rgb[h - strip :, :, :].reshape(-1, 3),
                rgb[:, :strip, :].reshape(-1, 3),
                rgb[:, w - strip :, :].reshape(-1, 3),
            ],
            axis=0,
        )
        bg_dom_g = (border_rgb[:, 1] > 85) & (
            (border_rgb[:, 1] - np.maximum(border_rgb[:, 0], border_rgb[:, 2])) > 24
        )
        if float(np.mean(bg_dom_g)) > 0.45:
            cand_bg = (g > 85) & ((g - np.maximum(r, b)) > 24)
            is_green = True
        else:
            bg_rgb = np.median(border_rgb, axis=0).astype(np.float32)
            dist = np.linalg.norm(rgb.astype(np.float32) - bg_rgb, axis=2)
            cand_bg = dist <= 40.0

    exterior_bg = _flood_exterior_bg_mask(cand_bg)
    if float(np.mean(exterior_bg)) > 0.98:
        # Never erase the entire image on accidental uniform solid colors.
        return rgba

    hard_alpha = np.where(exterior_bg, 0, alpha).astype(np.uint8)
    soft = Image.fromarray(hard_alpha, mode="L").filter(ImageFilter.GaussianBlur(radius=0.8))
    soft_arr = np.asarray(soft, dtype=np.uint8)
    final_alpha = np.where(exterior_bg, 0, np.minimum(hard_alpha, soft_arr))

    if is_green:
        edge_zone = (final_alpha > 0) & (
            np.roll(exterior_bg, 1, axis=0)
            | np.roll(exterior_bg, -1, axis=0)
            | np.roll(exterior_bg, 1, axis=1)
            | np.roll(exterior_bg, -1, axis=1)
        )
        arr[edge_zone, 1] = np.minimum(
            arr[edge_zone, 1], np.maximum(arr[edge_zone, 0], arr[edge_zone, 2]) + 4
        )

    arr[:, :, 3] = final_alpha
    out_rgba = Image.fromarray(arr, mode="RGBA")
    if trim_transparent:
        bbox = out_rgba.getbbox()
        if bbox:
            pad_x = max(2, int((bbox[2] - bbox[0]) * 0.04))
            pad_y = max(2, int((bbox[3] - bbox[1]) * 0.04))
            out_rgba = out_rgba.crop(
                (
                    max(0, bbox[0] - pad_x),
                    max(0, bbox[1] - pad_y),
                    min(w, bbox[2] + pad_x),
                    min(h, bbox[3] + pad_y),
                )
            )
    return out_rgba


def transform_ingredient_reference_asset(
    ingredient_id: str,
    asset_id: str,
    options: dict[str, Any],
) -> dict[str, Any]:
    """Apply lossless/non-destructive PIL transforms to an Ingredient asset and save version."""
    _, _, src_path = resolve_ingredient_asset_file(ingredient_id, asset_id)
    match_asset_id = str(options.get("match_asset_id") or "").strip()
    match_ingredient_id = str(options.get("match_ingredient_id") or ingredient_id).strip()
    match_path: Path | None = None
    if match_asset_id:
        _, _, match_path = resolve_ingredient_asset_file(match_ingredient_id, match_asset_id)

    remove_bg_mode = str(options.get("remove_bg") or "").strip().lower()
    crop_aspect = str(options.get("crop_aspect") or "").strip()

    with Image.open(src_path) as opened:
        opened.load()
        img = ImageOps.exif_transpose(opened)
        source_has_alpha = False
        if img.mode in {"RGBA", "LA", "P"}:
            rgba_src = img.convert("RGBA")
            alpha_ext = rgba_src.getchannel("A").getextrema()
            source_has_alpha = bool(alpha_ext and alpha_ext[0] < 250)
            if remove_bg_mode in {"auto", "white", "green"} or source_has_alpha:
                img = rgba_src
            else:
                bg = Image.new("RGB", rgba_src.size, (243, 244, 246))
                bg.paste(rgba_src, mask=rgba_src.split()[3])
                img = bg
        elif img.mode != "RGB":
            img = img.convert("RGB")

    if remove_bg_mode in {"auto", "white", "green"}:
        img = remove_background_rgba(
            img, remove_bg_mode, trim_transparent=(crop_aspect not in {"9:16", "16:9", "1:1"})
        )

    keep_rgba = img.mode == "RGBA"
    alpha_band = img.getchannel("A") if keep_rgba else None
    rgb_img = img.convert("RGB") if keep_rgba else img

    if bool(options.get("flip_horizontal", False)):
        rgb_img = ImageOps.mirror(rgb_img)
        if alpha_band is not None:
            alpha_band = ImageOps.mirror(alpha_band)

    if crop_aspect in {"9:16", "16:9", "1:1"}:
        w, h = rgb_img.size
        ratio_map = {"9:16": 9.0 / 16.0, "16:9": 16.0 / 9.0, "1:1": 1.0}
        target_ratio = ratio_map[crop_aspect]
        cur_ratio = w / max(1, h)
        if cur_ratio > target_ratio:
            new_w = max(64, int(round(h * target_ratio)))
            new_h = h
        else:
            new_w = w
            new_h = max(64, int(round(w / target_ratio)))
        rgb_img = ImageOps.fit(rgb_img, (new_w, new_h), method=Image.Resampling.LANCZOS)
        if alpha_band is not None:
            alpha_band = ImageOps.fit(alpha_band, (new_w, new_h), method=Image.Resampling.LANCZOS)

    resize_max = options.get("resize_max")
    if resize_max is not None:
        max_dim = max(256, min(4096, int(resize_max)))
        if max(rgb_img.size) > max_dim:
            rgb_img.thumbnail((max_dim, max_dim), Image.Resampling.LANCZOS)
            if alpha_band is not None:
                alpha_band = alpha_band.resize(rgb_img.size, Image.Resampling.LANCZOS)

    if match_path is not None:
        strength = _clamp_factor(options.get("match_strength"), 0.75, 0.1, 1.0)
        with Image.open(match_path) as m_open:
            m_open.load()
            ref_img = ImageOps.exif_transpose(m_open).convert("RGB")
        rgb_img = _apply_channel_color_match(rgb_img, ref_img, strength)

    brightness = _clamp_factor(options.get("brightness"), 1.0, 0.5, 1.8)
    contrast = _clamp_factor(options.get("contrast"), 1.0, 0.5, 1.8)
    saturation = _clamp_factor(options.get("saturation"), 1.0, 0.0, 2.0)
    warmth = _clamp_factor(options.get("warmth"), 0.0, -1.0, 1.0)

    if abs(brightness - 1.0) > 1e-3:
        rgb_img = ImageEnhance.Brightness(rgb_img).enhance(brightness)
    if abs(contrast - 1.0) > 1e-3:
        rgb_img = ImageEnhance.Contrast(rgb_img).enhance(contrast)
    if abs(saturation - 1.0) > 1e-3:
        rgb_img = ImageEnhance.Color(rgb_img).enhance(saturation)
    if abs(warmth) > 1e-3:
        delta = round(18.0 * warmth)
        r_b, g_b, b_b = rgb_img.split()
        r_lut = [max(0, min(255, v + delta)) for v in range(256)]
        b_lut = [max(0, min(255, v - delta)) for v in range(256)]
        rgb_img = Image.merge("RGB", (r_b.point(r_lut), g_b, b_b.point(b_lut)))

    out_buf = io.BytesIO()
    if keep_rgba and alpha_band is not None:
        r_b, g_b, b_b = rgb_img.split()
        Image.merge("RGBA", (r_b, g_b, b_b, alpha_band)).save(out_buf, format="PNG", optimize=True)
        out_filename = "transformed.png"
    else:
        rgb_img.save(out_buf, format="JPEG", quality=92, optimize=True)
        out_filename = "transformed.jpg"

    replace_existing = bool(options.get("replace", True))
    keep_history = bool(options.get("keep_history", True))
    make_primary = bool(options.get("make_primary", True))
    stage_label = str(options.get("stage_label") or "Đã chỉnh sửa").strip()[:60]
    return add_ingredient_reference_asset(
        ingredient_id,
        out_filename,
        out_buf.getvalue(),
        stage_label=stage_label,
        replace_asset_id=asset_id if replace_existing else "",
        make_primary=make_primary,
        keep_history=keep_history,
    )


def delete_ingredient_reference_asset(ingredient_id: str, asset_id: str) -> dict[str, Any]:
    """Remove a reference image asset and update quality warnings."""
    iid = ingredient_id.strip()
    aid = asset_id.strip()
    _hydrate_ingredient_assets_from_r2(iid)
    files_to_delete: list[Path] = []
    removed_names: list[str] = []
    renamed: list[tuple[str, str]] = []
    path = _db_path()
    with _db_lock(path):
        store = _read_locked(path)
        ing = store["ingredients"].get(iid)
        if ing is None:
            raise StudioHttpError(404, "Không tìm thấy nguyên liệu", "INGREDIENT_NOT_FOUND")
        remaining: list[dict[str, Any]] = []
        removed = False
        for entry in ing["reference_assets"]:
            if entry.get("id") == aid:
                removed = True
                files_to_delete.extend(_asset_files_to_remove(iid, entry))
            else:
                remaining.append(entry)
        if not removed:
            raise StudioHttpError(404, "Không tìm thấy ảnh tham chiếu", "ASSET_NOT_FOUND")
        ing["reference_assets"] = _normalize_reference_assets(remaining)
        ing["quality_warnings"] = _collect_asset_warnings(ing["reference_assets"])
        for target in files_to_delete:
            removed_names.append(target.name)
            target.unlink(missing_ok=True)
        files_to_delete.clear()
        _sync_ingredient_asset_filenames_locked(ing, renamed_out=renamed)
        ing["updated_at"] = time.time()
        _write_locked(path, store)
        result = copy.deepcopy(ing)

    _sync_r2_after_asset_change(iid, renamed=renamed, removed_names=removed_names)
    return result


def resolve_ingredient_media_file(ingredient_id: str, filename: str) -> Path:
    """Resolve an uploaded ingredient image safely inside its asset directory."""
    if not _SAFE_FILENAME_RE.match(ingredient_id or "") or not _SAFE_FILENAME_RE.match(filename or ""):
        raise StudioHttpError(404, "Không tìm thấy tệp", "ASSET_NOT_FOUND")
    base_dir = (_ingredients_media_root() / ingredient_id).resolve()
    candidate = (base_dir / filename).resolve()
    if not candidate.is_relative_to(base_dir):
        raise StudioHttpError(404, "Không tìm thấy tệp", "ASSET_NOT_FOUND")
    if not candidate.is_file():
        from studio.backend import r2_storage

        if r2_storage.is_r2_enabled():
            r2_key = r2_storage.build_r2_key("ingredient", ingredient_id, filename)
            r2_storage.download_to_path(r2_key, candidate)
    if not candidate.is_file():
        raise StudioHttpError(404, "Không tìm thấy tệp", "ASSET_NOT_FOUND")
    return candidate


def _extract_video_poster(video_path: Path, ingredient_id: str) -> dict[str, Any] | None:
    ffmpeg_bin = utils.get_ffmpeg_binary()
    if not ffmpeg_bin or (ffmpeg_bin != "ffmpeg" and not os.path.isfile(ffmpeg_bin)):
        return None
    asset_hex = uuid.uuid4().hex[:8]
    thumb_name = f"thumb_{asset_hex}.jpg"
    asset_dir = (_ingredients_media_root() / ingredient_id).resolve()
    asset_dir.mkdir(parents=True, exist_ok=True)
    thumb_path = asset_dir / thumb_name

    for seek_sec in ("0.5", "0"):
        try:
            proc = subprocess.run(
                [
                    ffmpeg_bin,
                    "-y",
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-ss",
                    seek_sec,
                    "-i",
                    str(video_path),
                    "-frames:v",
                    "1",
                    "-vf",
                    "scale=360:-2",
                    str(thumb_path),
                ],
                capture_output=True,
                timeout=15,
                check=False,
            )
            if proc.returncode == 0 and thumb_path.is_file() and thumb_path.stat().st_size > 0:
                with Image.open(thumb_path) as img:
                    w, h = img.size
                return {
                    "id": f"asset_{asset_hex}",
                    "filename": thumb_name,
                    "thumb_filename": thumb_name,
                    "width": int(w),
                    "height": int(h),
                    "warnings": [],
                    "media_url": f"/api/studio/ingredients/media/{ingredient_id}/{thumb_name}",
                    "thumb_url": f"/api/studio/ingredients/media/{ingredient_id}/{thumb_name}",
                    "local_path": str(thumb_path),
                    "stage_label": "Poster",
                    "parent_asset_id": "",
                    "is_primary": True,
                    "created_at": time.time(),
                }
        except (OSError, subprocess.TimeoutExpired, UnidentifiedImageError):
            thumb_path.unlink(missing_ok=True)
    return None


def create_ingredient_from_material(payload: dict[str, Any]) -> dict[str, Any]:
    """Promote an existing local material or rendered task video into an Ingredient."""
    source_type = str(payload.get("source_type") or "").strip().lower()
    raw_filename = Path(str(payload.get("filename") or "").strip()).name
    if not raw_filename or raw_filename in {".", ".."}:
        raise StudioHttpError(400, "Tên tệp không hợp lệ", "INVALID_FILENAME")

    local_videos_dir = Path(utils.storage_dir("local_videos", create=True)).resolve()
    if source_type == "local_material":
        source_path = (local_videos_dir / raw_filename).resolve()
        if not source_path.is_relative_to(local_videos_dir) or not source_path.is_file():
            raise StudioHttpError(404, "Không tìm thấy tệp trong kho máy chủ", "MATERIAL_NOT_FOUND")
        stored_material_name = raw_filename
    elif source_type == "task_video":
        task_id = str(payload.get("task_id") or "").strip()
        if not _SAFE_FILENAME_RE.match(task_id):
            raise StudioHttpError(400, "Mã tác vụ không hợp lệ", "INVALID_TASK_ID")
        task_base = Path(utils.task_dir(task_id)).resolve()
        source_path = (task_base / raw_filename).resolve()
        if not source_path.is_relative_to(task_base) or not source_path.is_file():
            raise StudioHttpError(404, "Không tìm thấy video của tác vụ", "TASK_MEDIA_NOT_FOUND")
        stored_material_name = ""
    else:
        raise StudioHttpError(400, "Loại nguồn không hợp lệ", "INVALID_SOURCE_TYPE")

    ext = source_path.suffix.lower()
    if ext not in SUPPORTED_REF_EXTENSIONS and ext not in SUPPORTED_VIDEO_EXTENSIONS:
        raise StudioHttpError(400, "Định dạng tệp không được hỗ trợ", "UNSUPPORTED_FORMAT")

    default_name = str(payload.get("name") or source_path.stem).strip()[:80] or "Tư liệu"
    default_kind = str(payload.get("kind") or ("footage" if ext in SUPPORTED_VIDEO_EXTENSIONS else "location")).strip().lower()
    ing = create_ingredient(
        {
            "name": default_name,
            "tag": str(payload.get("tag") or default_name),
            "kind": default_kind if default_kind in VALID_INGREDIENT_KINDS else "footage",
            "scope": str(payload.get("scope") or "project"),
            "project_id": str(payload.get("project_id") or ""),
            "anchor_prompt": str(payload.get("anchor_prompt") or ""),
        }
    )

    try:
        if ext in SUPPORTED_REF_EXTENSIONS:
            raw_bytes = source_path.read_bytes()
            res = add_ingredient_reference_asset(ing["id"], source_path.name, raw_bytes)
            ing = res["ingredient"]
            if source_type == "local_material":
                ing = update_ingredient(ing["id"], {"local_material_files": [raw_filename]})
        else:
            if not stored_material_name:
                stored_material_name = f"{uuid.uuid4().hex}{ext}"
                dest_path = local_videos_dir / stored_material_name
                tmp_dest = local_videos_dir / f".promote-{uuid.uuid4().hex}.tmp"
                shutil.copy2(source_path, tmp_dest)
                os.replace(tmp_dest, dest_path)
            poster = _extract_video_poster(source_path, ing["id"])
            renamed_poster: list[tuple[str, str]] = []
            path = _db_path()
            with _db_lock(path):
                store = _read_locked(path)
                target = store["ingredients"][ing["id"]]
                target["local_material_files"] = [stored_material_name]
                if poster is not None:
                    target["reference_assets"] = [poster]
                _sync_ingredient_asset_filenames_locked(target, renamed_out=renamed_poster)
                target["updated_at"] = time.time()
                _write_locked(path, store)
                ing = copy.deepcopy(target)
            from studio.backend import r2_storage

            if r2_storage.is_r2_enabled():
                mat_file = local_videos_dir / stored_material_name
                if mat_file.is_file():
                    r2_storage.upload_file(
                        mat_file,
                        r2_storage.build_r2_key("material", "local_videos", stored_material_name),
                        category="material",
                        entity_id="local_videos",
                    )
                if poster is not None:
                    p_assets = ing.get("reference_assets") or []
                    p_names = [
                        str(n)
                        for a in p_assets
                        for n in (a.get("filename"), a.get("thumb_filename"))
                        if isinstance(n, str) and n
                    ]
                    _sync_r2_after_asset_change(ing["id"], renamed=renamed_poster, upload_names=p_names)
    except Exception:
        delete_ingredient(ing["id"])
        raise

    return ing


def compile_project_plan(
    project_id: str,
    *,
    video_subject: str = "",
    video_script: str = "",
    ingredient_ids: list[str] | None = None,
    amount: int = 5,
    custom_system_prompt: str = "",
    video_script_prompt: str = "",
) -> dict[str, Any]:
    """Compile @tags, pinned ingredients, facts, and project style into generation prompts."""
    pid = project_id.strip()
    path = _db_path()
    with _db_lock(path):
        store = _read_locked(path)
        proj = store["projects"].get(pid) or store["projects"].get(store["active_project_id"])
        if proj is None:
            raise StudioHttpError(404, "Không tìm thấy dự án", "PROJECT_NOT_FOUND")

        visible_ingredients = {
            iid: ing
            for iid, ing in store["ingredients"].items()
            if ing["scope"] == "global" or ing["project_id"] == proj["id"]
        }
        tag_lookup = {ing["tag"].lower(): iid for iid, ing in visible_ingredients.items()}

        ordered_ids: list[str] = []
        seen_ids: set[str] = set()

        def _add_id(candidate: str) -> None:
            cid = candidate.strip()
            if cid in visible_ingredients and cid not in seen_ids:
                seen_ids.add(cid)
                ordered_ids.append(cid)

        for cid in ingredient_ids or []:
            _add_id(cid)
        for cid in proj.get("pinned_ingredient_ids") or []:
            _add_id(cid)
        combined_text = f"{video_subject}\n{video_script}"
        for match in _TAG_RE.finditer(combined_text):
            matched_id = tag_lookup.get(match.group(1).lower())
            if matched_id:
                _add_id(matched_id)

        active_ingredients = [copy.deepcopy(visible_ingredients[iid]) for iid in ordered_ids]

    def _replace_tags(text: str) -> str:
        if not text:
            return ""
        by_lower_tag = {ing["tag"].lower(): ing["name"] for ing in active_ingredients}
        return _TAG_RE.sub(
            lambda m: by_lower_tag.get(m.group(1).lower(), m.group(0)),
            text,
        ).strip()

    clean_subject = _replace_tags(video_subject)
    clean_script = _replace_tags(video_script)

    default_params = proj.get("default_params") or {}
    merged_system_prompt = custom_system_prompt.strip() or str(
        default_params.get("custom_system_prompt") or ""
    ).strip()

    base_script_prompt = video_script_prompt.strip() or str(
        default_params.get("video_script_prompt") or ""
    ).strip()

    fact_lines: list[str] = []
    anchor_blocks: list[str] = []
    suggested_voice_name = ""
    suggested_voice_rate: float | None = None
    suggested_bgm_file = ""
    suggested_bgm_volume: float | None = None
    suggested_local_materials: list[str] = []
    seen_materials: set[str] = set()

    for ing in active_ingredients:
        if ing["anchor_prompt"] and ing["kind"] in {"character", "location", "product"}:
            anchor_blocks.append(ing["anchor_prompt"])
        if ing["facts"] or (ing["kind"] == "character" and ing["anchor_prompt"]):
            fact_text = "; ".join(ing["facts"]) if ing["facts"] else ing["anchor_prompt"]
            fact_lines.append(f"- {ing['name']} (@{ing['tag']}): {fact_text}")
        if ing["kind"] == "character" and ing["voice_name"] and not suggested_voice_name:
            suggested_voice_name = ing["voice_name"]
            suggested_voice_rate = ing.get("voice_rate")
        if ing["kind"] == "audio" and ing["bgm_file"] and not suggested_bgm_file:
            suggested_bgm_file = ing["bgm_file"]
            suggested_bgm_volume = ing.get("bgm_volume")
        for fname in ing.get("local_material_files") or []:
            if fname not in seen_materials:
                seen_materials.add(fname)
                suggested_local_materials.append(fname)

    prompt_sections = [p for p in (base_script_prompt,) if p]
    if fact_lines:
        prompt_sections.append(
            "Thông tin nguyên liệu cần bám sát (không bịa thêm):\n" + "\n".join(fact_lines)
        )
    merged_script_prompt = "\n\n".join(prompt_sections)[:MAX_SCRIPT_PROMPT_LEN]

    sentences = [
        s.strip()
        for s in re.split(r"(?<=[.!?\n])\s+", clean_script)
        if s.strip()
    ]
    beat_count = max(1, min(16, int(amount or 5)))
    if not sentences:
        base_topic = clean_subject or proj["name"]
        sentences = (
            [base_topic]
            if beat_count == 1
            else [f"{base_topic} - part {idx}" for idx in range(1, beat_count + 1)]
        )

    identity_prefix = ", ".join(anchor_blocks)
    visual_style = str(proj.get("visual_style_prompt") or "").strip()
    scenes: list[dict[str, Any]] = []
    video_terms: list[str] = []
    for idx, beat in enumerate(sentences[:20], start=1):
        parts = [p for p in (identity_prefix, f"Scene {idx}: {beat}", visual_style) if p]
        compiled_prompt = " | ".join(parts)
        scenes.append({"index": idx, "beat": beat, "prompt": compiled_prompt})
        video_terms.append(compiled_prompt)

    return {
        "project": copy.deepcopy(proj),
        "resolved_ingredient_ids": ordered_ids,
        "ingredients": active_ingredients,
        "clean_subject": clean_subject,
        "clean_script": clean_script,
        "custom_system_prompt": merged_system_prompt,
        "video_script_prompt": merged_script_prompt,
        "scenes": scenes,
        "video_terms": video_terms,
        "suggested_voice_name": suggested_voice_name,
        "suggested_voice_rate": suggested_voice_rate,
        "suggested_bgm_file": suggested_bgm_file,
        "suggested_bgm_volume": suggested_bgm_volume,
        "suggested_local_materials": suggested_local_materials,
    }


def list_task_links() -> dict[str, dict[str, Any]]:
    """Return all saved task-to-project mappings and parameter snapshots."""
    path = _db_path()
    with _db_lock(path):
        store = _read_locked(path)
        return copy.deepcopy(store["task_links"])


def get_task_link(task_id: str) -> dict[str, Any] | None:
    """Return the link record (including optional publish draft) for one task ID."""
    tid = task_id.strip()
    if not tid:
        return None
    path = _db_path()
    with _db_lock(path):
        store = _read_locked(path)
        entry = store["task_links"].get(tid)
        return copy.deepcopy(entry) if entry is not None else None


def _normalize_platform_copy_schedules(
    sanitized: dict[str, Any], *, keep_raw_when_complete: bool = False
) -> list[str]:
    raw_copy = sanitized.get("platform_copy")
    if not isinstance(raw_copy, dict):
        return []
    selected_set = set(sanitized.get("platforms") or [])
    normalized_isos: list[str] = []
    for plat_key in ("youtube", "facebook"):
        entry = raw_copy.get(plat_key)
        if not isinstance(entry, dict):
            continue
        raw_p_sched = str(entry.get("scheduled_at") or "").strip()
        if not raw_p_sched:
            entry.pop("scheduled_at", None)
            continue
        norm_p = (
            raw_p_sched if keep_raw_when_complete else _normalize_optional_draft_schedule(raw_p_sched)
        )
        if norm_p:
            entry["scheduled_at"] = norm_p
            if not selected_set or plat_key in selected_set:
                normalized_isos.append(norm_p)
        else:
            entry.pop("scheduled_at", None)
    return normalized_isos


def save_task_publish_draft(task_id: str, draft_payload: dict[str, Any]) -> dict[str, Any]:
    """Attach or replace a human-review publish draft; always drops approval on change or MCP write."""
    from app.services import state as sm

    tid = task_id.strip()
    if not tid:
        raise StudioHttpError(400, "Mã tác vụ không được để trống", "INVALID_TASK_ID")
    sanitized = _sanitize_publish_draft(draft_payload, trust_stored_approval=False)
    if sanitized is None:
        raise StudioHttpError(
            400, "Bản nháp phải chọn ít nhất youtube hoặc facebook", "INVALID_PUBLISH_DRAFT"
        )
    task = sm.state.get_task(tid) or {}
    cross_sched = (
        str(task.get("cross_post_scheduled_at") or "").strip()
        if task.get("cross_post_state") == "complete"
        else ""
    )
    plat_sched_isos = _normalize_platform_copy_schedules(
        sanitized, keep_raw_when_complete=bool(cross_sched)
    )
    raw_sched = str(sanitized.get("scheduled_at") or "").strip()
    if cross_sched and (not raw_sched or raw_sched == cross_sched):
        sanitized["scheduled_at"] = cross_sched
    elif raw_sched:
        sanitized["scheduled_at"] = _normalize_optional_draft_schedule(raw_sched)
    elif plat_sched_isos:
        sanitized["scheduled_at"] = min(plat_sched_isos)
    else:
        sanitized["scheduled_at"] = ""
    path = _db_path()
    with _db_lock(path):
        store = _read_locked(path)
        link = store["task_links"].get(tid)
        if link is None:
            link = {
                "task_id": tid,
                "project_id": store["active_project_id"],
                "ingredient_ids": [],
                "params_snapshot": {},
                "publish_draft": None,
                "created_at": time.time(),
            }
            store["task_links"][tid] = link
        existing = link.get("publish_draft")
        if sanitized.get("staged_by") == "mcp" and (
            task.get("cross_post_state") == "complete"
            or (
                isinstance(existing, dict)
                and existing.get("approval_state") in {"scheduling", "scheduled", "published"}
            )
        ):
            raise StudioHttpError(
                409,
                "Tác vụ đã được hẹn giờ hoặc xuất bản, MCP không thể ghi đè nháp",
                "TASK_ALREADY_PUBLISHED",
            )
        if (
            isinstance(existing, dict)
            and sanitized.get("staged_by") != "mcp"
            and existing.get("approval_state") in {"approved", "scheduled", "published"}
            and _draft_content_slice(existing) == _draft_content_slice(sanitized)
        ):
            for field in (
                "approval_state",
                "approved_at",
                "approved_by",
                "approved_fingerprint",
                "media_digests",
                "scheduled_at",
                "scheduled_by",
            ):
                sanitized[field] = copy.deepcopy(existing.get(field))
        if cross_sched:
            sanitized["approval_state"] = "scheduled"
            sanitized["scheduled_at"] = sanitized["scheduled_at"] or cross_sched
            sanitized["scheduled_by"] = str(
                (existing or {}).get("scheduled_by") or "web-session"
            )[:96]
            sanitized["approved_at"] = None
            sanitized["approved_by"] = ""
            sanitized["approved_fingerprint"] = ""
            sanitized["media_digests"] = {}
        elif isinstance(existing, dict) and existing.get("approval_state") == "published":
            sanitized["approval_state"] = "published"
            sanitized["approved_at"] = None
            sanitized["approved_by"] = ""
            sanitized["approved_fingerprint"] = ""
            sanitized["media_digests"] = {}
        link["publish_draft"] = sanitized
        _write_locked(path, store)
        return copy.deepcopy(link)


def approve_task_publish_draft(
    task_id: str,
    draft_payload: dict[str, Any] | None,
    *,
    actor: str,
    client_ip: str = "",
) -> dict[str, Any]:
    """Approve a publish draft bound to exact SHA-256 digests of final video + thumbnail-1.jpg."""
    from studio.backend.log_buffer import log_buffer

    tid = task_id.strip()
    if not tid:
        raise StudioHttpError(400, "Mã tác vụ không được để trống", "INVALID_TASK_ID")

    path = _db_path()
    expected_updated_at: Any = None
    if draft_payload is not None:
        draft = _sanitize_publish_draft(draft_payload, trust_stored_approval=False)
        if draft is None:
            raise StudioHttpError(
                400, "Bản nháp phải chọn ít nhất youtube hoặc facebook", "INVALID_PUBLISH_DRAFT"
            )
    else:
        with _db_lock(path):
            store = _read_locked(path)
            existing = (store["task_links"].get(tid) or {}).get("publish_draft")
            expected_updated_at = existing.get("updated_at") if isinstance(existing, dict) else None
            draft = _sanitize_publish_draft(existing, trust_stored_approval=False)
        if draft is None:
            raise StudioHttpError(400, "Chưa có bản nháp để duyệt", "PUBLISH_DRAFT_MISSING")

    digests = resolve_task_media_digests(tid, draft["video_file"], ensure_thumb=True)
    plat_sched_isos = _normalize_platform_copy_schedules(draft)
    raw_sched = str(draft.get("scheduled_at") or "").strip()
    if raw_sched:
        draft["scheduled_at"] = _normalize_optional_draft_schedule(raw_sched)
    elif plat_sched_isos:
        draft["scheduled_at"] = min(plat_sched_isos)
    else:
        draft["scheduled_at"] = ""
    fingerprint = compute_publish_draft_fingerprint(draft, digests)
    now = time.time()
    draft["approval_state"] = "approved"
    draft["approved_at"] = now
    draft["approved_by"] = str(actor or "owner")[:64]
    draft["approved_fingerprint"] = fingerprint
    draft["media_digests"] = digests
    draft["scheduled_by"] = ""

    with _db_lock(path):
        store = _read_locked(path)
        link = store["task_links"].get(tid)
        if draft_payload is None:
            cur_draft = link.get("publish_draft") if isinstance(link, dict) else None
            if not isinstance(cur_draft, dict) or cur_draft.get("updated_at") != expected_updated_at:
                raise StudioHttpError(
                    409,
                    "Bản nháp đã thay đổi trong lúc duyệt, vui lòng kiểm tra lại",
                    "DRAFT_CONCURRENTLY_MODIFIED",
                )
        if link is None:
            link = {
                "task_id": tid,
                "project_id": store["active_project_id"],
                "ingredient_ids": [],
                "params_snapshot": {},
                "publish_draft": None,
                "created_at": now,
            }
            store["task_links"][tid] = link
        link["publish_draft"] = draft
        _write_locked(path, store)
        result = copy.deepcopy(link)

    log_buffer.append(
        tid,
        "INFO",
        f"[Audit] Đã duyệt cho phép hẹn giờ bởi {draft['approved_by']} "
        f"(ip={client_ip or 'local'}, fp={fingerprint[:12]})",
    )
    return result


def revoke_task_publish_approval(
    task_id: str, *, actor: str = "system", reason: str = ""
) -> dict[str, Any] | None:
    """Revoke any pending human approval on task_id (e.g., manual revoke or media update)."""
    from studio.backend.log_buffer import log_buffer

    tid = task_id.strip()
    if not tid:
        return None
    path = _db_path()
    revoked = False
    with _db_lock(path):
        store = _read_locked(path)
        link = store["task_links"].get(tid)
        if link is None:
            return None
        draft = link.get("publish_draft")
        if isinstance(draft, dict) and draft.get("approval_state") == "approved":
            _clear_draft_approval_fields(draft)
            _write_locked(path, store)
            revoked = True
        result = copy.deepcopy(link)
    if revoked:
        suffix = f": {reason}" if reason else ""
        log_buffer.append(tid, "INFO", f"[Audit] Đã hủy duyệt hẹn giờ ({actor}{suffix})")
    return result


def consume_task_publish_approval_for_schedule(
    task_id: str,
    *,
    requested_platforms: list[str] | None,
    scheduled_at_utc: str,
    actor: str,
    client_ip: str = "",
) -> tuple[dict[str, Any], list[str]]:
    """Verify media-bound fingerprint and atomically consume one-time scheduling approval."""
    from app.services import state as sm
    from studio.backend.log_buffer import log_buffer

    tid = task_id.strip()
    path = _db_path()
    with _db_lock(path):
        store = _read_locked(path)
        link = store["task_links"].get(tid)
        initial_draft = link.get("publish_draft") if isinstance(link, dict) else None
        if not isinstance(initial_draft, dict):
            raise StudioHttpError(
                403, "Bản nháp chưa được người dùng duyệt để hẹn giờ", "PUBLISH_DRAFT_NOT_APPROVED"
            )
        state = str(initial_draft.get("approval_state") or "pending")
        if state in {"scheduling", "scheduled", "published"}:
            raise StudioHttpError(
                409,
                "Bản nháp này đã được sử dụng để hẹn giờ; vui lòng duyệt lại nếu muốn đặt lịch mới",
                "PUBLISH_ALREADY_SCHEDULED",
            )
        if (
            state != "approved"
            or not initial_draft.get("approved_at")
            or not initial_draft.get("approved_fingerprint")
        ):
            raise StudioHttpError(
                403, "Bản nháp chưa được người dùng duyệt để hẹn giờ", "PUBLISH_DRAFT_NOT_APPROVED"
            )
        video_file_hint = str(initial_draft.get("video_file") or "")

    live_digests = resolve_task_media_digests(tid, video_file_hint, ensure_thumb=False)

    with _db_lock(path):
        store = _read_locked(path)
        link = store["task_links"].get(tid)
        draft = link.get("publish_draft") if isinstance(link, dict) else None
        if not isinstance(draft, dict):
            raise StudioHttpError(
                403, "Bản nháp chưa được người dùng duyệt để hẹn giờ", "PUBLISH_DRAFT_NOT_APPROVED"
            )
        state = str(draft.get("approval_state") or "pending")
        if state in {"scheduling", "scheduled", "published"}:
            raise StudioHttpError(
                409,
                "Bản nháp này đã được sử dụng để hẹn giờ; vui lòng duyệt lại nếu muốn đặt lịch mới",
                "PUBLISH_ALREADY_SCHEDULED",
            )
        if state != "approved" or not draft.get("approved_at") or not draft.get("approved_fingerprint"):
            raise StudioHttpError(
                403, "Bản nháp chưa được người dùng duyệt để hẹn giờ", "PUBLISH_DRAFT_NOT_APPROVED"
            )

        locked_sched = str(draft.get("scheduled_at") or "").strip()
        if locked_sched and scheduled_at_utc != locked_sched:
            raise StudioHttpError(
                403,
                "Thời gian hẹn giờ không khớp với lịch đã được người dùng duyệt",
                "SCHEDULE_TIME_LOCKED_BY_APPROVAL",
            )

        expected_fp = str(draft.get("approved_fingerprint") or "")
        actual_fp = compute_publish_draft_fingerprint(draft, live_digests)
        if actual_fp != expected_fp:
            _clear_draft_approval_fields(draft)
            _write_locked(path, store)
            log_buffer.append(
                tid,
                "WARN",
                f"[Audit] Từ chối hẹn giờ do media/nội dung thay đổi sau khi duyệt (actor={actor})",
            )
            raise StudioHttpError(
                403,
                "Tệp video, ảnh bìa hoặc nội dung đã thay đổi sau khi duyệt. Vui lòng duyệt lại trên giao diện Web.",
                "MEDIA_OR_DRAFT_MODIFIED_AFTER_APPROVAL",
            )

        task = sm.state.get_task(tid) or {}
        already_done = {
            str(entry.get("platform"))
            for entry in (task.get("cross_post_results") or [])
            if isinstance(entry, dict) and entry.get("success") is True
        }
        approved_platforms = list(draft.get("platforms") or [])
        if requested_platforms:
            selected: list[str] = []
            for p in requested_platforms:
                norm = str(p).strip().lower()
                if norm not in {"youtube", "facebook"}:
                    raise StudioHttpError(400, f"Nền tảng không hợp lệ: {norm}", "INVALID_PLATFORM")
                if norm not in approved_platforms:
                    raise StudioHttpError(
                        403,
                        f"Nền tảng {norm} chưa được người dùng duyệt cho tác vụ này",
                        "UNAPPROVED_PLATFORM",
                    )
                if norm not in selected:
                    selected.append(norm)
            if not selected:
                selected = [p for p in approved_platforms if p not in already_done]
                if not selected:
                    raise StudioHttpError(
                        409,
                        f"Nền tảng đã được đăng/hẹn trước đó: {', '.join(approved_platforms)}",
                        "PLATFORM_ALREADY_PUBLISHED",
                    )
            dup = [p for p in selected if p in already_done]
            if dup:
                raise StudioHttpError(
                    409,
                    f"Nền tảng đã được đăng/hẹn trước đó: {', '.join(dup)}",
                    "PLATFORM_ALREADY_PUBLISHED",
                )
        else:
            selected = [p for p in approved_platforms if p not in already_done]
            if not selected:
                raise StudioHttpError(
                    409,
                    f"Nền tảng đã được đăng/hẹn trước đó: {', '.join(approved_platforms)}",
                    "PLATFORM_ALREADY_PUBLISHED",
                )

        draft["approval_state"] = "scheduling"
        draft["scheduled_at"] = scheduled_at_utc
        draft["scheduled_by"] = str(actor or "unknown")[:96]
        _write_locked(path, store)
        snapshot = copy.deepcopy(draft)

    log_buffer.append(
        tid,
        "INFO",
        f"[Audit] Tiêu thụ vé duyệt & bắt đầu hẹn giờ ({scheduled_at_utc}) bởi {snapshot['scheduled_by']} "
        f"(ip={client_ip or 'local'}, fp={str(snapshot['approved_fingerprint'])[:12]})",
    )
    return snapshot, selected


def finalize_scheduled_draft_state(task_id: str, *, success: bool) -> None:
    """Transition a consumed scheduling approval to scheduled or schedule_failed."""
    tid = task_id.strip()
    if not tid:
        return
    path = _db_path()
    with _db_lock(path):
        store = _read_locked(path)
        link = store["task_links"].get(tid)
        draft = link.get("publish_draft") if isinstance(link, dict) else None
        if isinstance(draft, dict) and draft.get("approval_state") == "scheduling":
            draft["approval_state"] = "scheduled" if success else "schedule_failed"
            _write_locked(path, store)


def mark_draft_scheduled_from_direct_publish(
    task_id: str, *, scheduled_at_utc: str, actor: str = "web-session"
) -> None:
    """Mark an existing draft as scheduled after a direct 1-click UI schedule succeeds."""
    tid = task_id.strip()
    sched = scheduled_at_utc.strip()
    if not tid or not sched:
        return
    path = _db_path()
    with _db_lock(path):
        store = _read_locked(path)
        link = store["task_links"].get(tid)
        draft = link.get("publish_draft") if isinstance(link, dict) else None
        if isinstance(draft, dict):
            draft["approval_state"] = "scheduled"
            draft["scheduled_at"] = sched
            draft["scheduled_by"] = str(actor or "web-session")[:96]
            draft["approved_fingerprint"] = ""
            _write_locked(path, store)


def mark_draft_published_from_sync(task_id: str) -> bool:
    """Promote a scheduled draft to published once upstream APIs confirm live release."""
    tid = task_id.strip()
    if not tid:
        return False
    path = _db_path()
    with _db_lock(path):
        store = _read_locked(path)
        link = store["task_links"].get(tid)
        draft = link.get("publish_draft") if isinstance(link, dict) else None
        if isinstance(draft, dict) and draft.get("approval_state") == "scheduled":
            draft["approval_state"] = "published"
            draft["scheduled_at"] = ""
            draft["approved_fingerprint"] = ""
            _write_locked(path, store)
            return True
    return False


def update_draft_schedule_from_sync(task_id: str, scheduled_at_utc: str) -> bool:
    """Keep a scheduled/published draft timestamp aligned with remote YouTube/Facebook schedule."""
    tid = task_id.strip()
    sched = scheduled_at_utc.strip()
    if not tid or not sched:
        return False
    path = _db_path()
    with _db_lock(path):
        store = _read_locked(path)
        link = store["task_links"].get(tid)
        draft = link.get("publish_draft") if isinstance(link, dict) else None
        if isinstance(draft, dict) and draft.get("approval_state") in {"scheduled", "published"}:
            if draft.get("approval_state") != "scheduled" or draft.get("scheduled_at") != sched:
                draft["approval_state"] = "scheduled"
                draft["scheduled_at"] = sched
                draft["approved_fingerprint"] = ""
                _write_locked(path, store)
                return True
    return False


def clear_task_publish_draft(task_id: str) -> dict[str, Any] | None:
    """Clear any staged publish draft from a task link."""
    tid = task_id.strip()
    if not tid:
        return None
    path = _db_path()
    with _db_lock(path):
        store = _read_locked(path)
        link = store["task_links"].get(tid)
        if link is None:
            return None
        link["publish_draft"] = None
        _write_locked(path, store)
        return copy.deepcopy(link)


def delete_task_link(task_id: str) -> bool:
    """Delete a task-to-project link entry if present."""
    tid = task_id.strip()
    if not tid:
        return False
    path = _db_path()
    with _db_lock(path):
        store = _read_locked(path)
        if tid not in store["task_links"]:
            return False
        store["task_links"].pop(tid, None)
        _write_locked(path, store)
        return True


def link_task_to_project(
    *,
    task_id: str,
    project_id: str = "",
    ingredient_ids: list[str] | None = None,
    params_snapshot: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Attach a queued task ID to its project, ingredients, and parameter snapshot."""
    tid = task_id.strip()
    if not tid:
        raise StudioHttpError(400, "Mã tác vụ không được để trống", "INVALID_TASK_ID")
    path = _db_path()
    with _db_lock(path):
        store = _read_locked(path)
        pid = project_id.strip() or store["active_project_id"]
        if pid not in store["projects"]:
            pid = store["active_project_id"]
        valid_ings = [
            iid.strip()
            for iid in (ingredient_ids or [])
            if iid.strip() in store["ingredients"]
        ]
        existing = store["task_links"].get(tid) or {}
        record = {
            "task_id": tid,
            "project_id": pid,
            "ingredient_ids": valid_ings,
            "params_snapshot": (
                copy.deepcopy(params_snapshot) if isinstance(params_snapshot, dict) else {}
            ),
            "publish_draft": existing.get("publish_draft"),
            "created_at": time.time(),
        }
        store["task_links"][tid] = record
        if len(store["task_links"]) > MAX_TASK_LINKS:
            ordered = sorted(
                store["task_links"].items(),
                key=lambda item: float(item[1].get("created_at") or 0.0),
                reverse=True,
            )[:MAX_TASK_LINKS]
            store["task_links"] = dict(ordered)
        _write_locked(path, store)
        return copy.deepcopy(record)
