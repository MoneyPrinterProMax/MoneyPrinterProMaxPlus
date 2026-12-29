"""Persistent Multi-Track Timeline Store, layout calculator, and per-beat TTS compiler."""

from __future__ import annotations

import asyncio
import copy
import hashlib
import json
import re
import shutil
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

from urllib.parse import quote

from filelock import FileLock

from app.services import voice as voice_service
from studio.backend import continuity, cost_ledger, db, project_store, stage_compiler
from studio.backend.errors import StudioHttpError
from studio.backend.routers import tasks_ext

VALID_ASPECTS = frozenset({"9:16", "16:9", "1:1"})
VALID_FIT_MODES = frozenset({"cover", "contain"})
VALID_MOTIONS = frozenset(
    {"none", "zoom_in", "zoom_out", "pan_up", "pan_down", "pan_left", "pan_right", "shake"}
)
VALID_TRANSITIONS = frozenset({"none", "xfade"})
VALID_TRACKS = frozenset({"v1", "v2", "t1", "a1", "a2"})
VALID_FLOW_MODES = frozenset({"ingredients", "frame_relay", "scene_break"})
VALID_FLOW_STATUSES = frozenset({"missing", "generating", "matched", "duration_short", "failed"})
VALID_ANIMAL_STYLES = frozenset({"anthro_2legs", "natural_4legs"})
VALID_COVER_AUDIO_MODES = frozenset({"keep_original", "ai_generated"})
VALID_COVER_MODES = frozenset({"auto", "muse_v2v", "keyframe_fallback"})


def _normalize_animal_cover(raw: Any, *, timeline_id: str) -> dict[str, Any]:
    src = raw if isinstance(raw, dict) else {}
    ref_file = str(src.get("reference_video_file") or "").strip()[:128]
    if ref_file and ("/" in ref_file or "\\" in ref_file or ".." in ref_file):
        ref_file = ""
    animal_style = str(src.get("animal_style") or "anthro_2legs").strip().lower()
    if animal_style not in VALID_ANIMAL_STYLES:
        animal_style = "anthro_2legs"
    audio_mode = str(src.get("audio_mode") or "keep_original").strip().lower()
    if audio_mode not in VALID_COVER_AUDIO_MODES:
        audio_mode = "keep_original"
    cover_mode = str(src.get("cover_mode") or "auto").strip().lower()
    if cover_mode not in VALID_COVER_MODES:
        cover_mode = "auto"
    ref_url = (
        f"/api/studio/timelines/media/{quote(timeline_id, safe='')}/cover_refs/{quote(ref_file, safe='')}"
        if timeline_id and ref_file
        else ""
    )
    return {
        "enabled": bool(src.get("enabled", False)),
        "reference_video_file": ref_file,
        "reference_video_url": ref_url,
        "source_url": str(src.get("source_url") or "").strip()[:2048],
        "reference_duration_sec": round(
            _clamp_num(src.get("reference_duration_sec"), 0.0, 0.0, 600.0), 2
        ),
        "animal_subject": str(
            src.get("animal_subject") or "golden retriever dog and orange tabby cat"
        ).strip()[:240],
        "animal_style": animal_style,
        "audio_mode": audio_mode,
        "cover_mode": cover_mode,
    }
_MUSE_THREAD_URL_RE = re.compile(r"^https://muse\.ai/thread/(?!new$)[A-Za-z0-9_-]+$", re.IGNORECASE)
_A1_SLOT_ID_RE = re.compile(r"^a1_s0*(\d+)_")
_V1_PART1_SLOT_ID_RE = re.compile(r"^v1_s0*(\d+)_1_")


def _timeline_json_path(timeline_id: str) -> Path:
    return continuity.timeline_dir(timeline_id) / "timeline.json"


def _timeline_lock(timeline_id: str) -> FileLock:
    tdir = continuity.timeline_dir(timeline_id)
    tdir.mkdir(parents=True, exist_ok=True)
    return FileLock(str(tdir / "timeline.lock"), timeout=5.0)


def _clamp_num(value: Any, default: float, min_val: float, max_val: float) -> float:
    try:
        num = float(value)
    except (TypeError, ValueError):
        return default
    return max(min_val, min(max_val, num))


def _sanitize_color_adjust(raw: Any) -> dict[str, float]:
    if not isinstance(raw, dict):
        return {"brightness": 0.0, "contrast": 1.0, "red_shift": 0.0, "blue_shift": 0.0}
    return {
        "brightness": round(_clamp_num(raw.get("brightness"), 0.0, -0.35, 0.35), 3),
        "contrast": round(_clamp_num(raw.get("contrast"), 1.0, 0.65, 1.45), 3),
        "red_shift": round(_clamp_num(raw.get("red_shift"), 0.0, -0.3, 0.3), 3),
        "blue_shift": round(_clamp_num(raw.get("blue_shift"), 0.0, -0.3, 0.3), 3),
    }


def _default_subtitle_style(project_defaults: dict[str, Any] | None = None) -> dict[str, Any]:
    defaults = project_defaults or {}
    pos = str(defaults.get("subtitle_position") or "bottom").strip().lower()
    default_y = 82.0 if pos == "bottom" else (50.0 if pos == "center" else 16.0)
    y_pct = round(_clamp_num(defaults.get("subtitle_y_pct"), default_y, 8.0, 92.0), 2)
    max_w = round(_clamp_num(defaults.get("subtitle_max_width_pct"), 86.0, 30.0, 96.0), 2)
    raw_mode = str(defaults.get("subtitle_display_mode") or "sentence").strip().lower()
    raw_anim = str(defaults.get("subtitle_animation") or "none").strip().lower()
    return {
        "enabled": bool(defaults.get("subtitle_enabled", True)),
        "font_name": str(defaults.get("font_name") or "BeVietnamPro-Bold.ttf")[:128],
        "font_size": int(_clamp_num(defaults.get("font_size"), 58, 24, 120)),
        "text_color": str(defaults.get("text_foreground_color") or "#FFFFFF")[:16],
        "stroke_color": str(defaults.get("stroke_color") or "#000000")[:16],
        "stroke_width": int(_clamp_num(defaults.get("stroke_width"), 4, 0, 12)),
        "x_pct": 50.0,
        "y_pct": y_pct,
        "max_width_pct": max_w,
        "display_mode": "word_by_word" if raw_mode == "word_by_word" else "sentence",
        "animation": "pop_spring" if raw_anim in {"pop_spring", "spring", "pop"} else "none",
    }


def _normalize_subtitle_style(raw: Any, fallback: dict[str, Any] | None = None) -> dict[str, Any]:
    base = _default_subtitle_style(fallback)
    if not isinstance(raw, dict):
        return base
    raw_mode = str(raw.get("display_mode") or raw.get("subtitle_display_mode") or base["display_mode"]).strip().lower()
    raw_anim = str(raw.get("animation") or raw.get("subtitle_animation") or base["animation"]).strip().lower()
    return {
        "enabled": bool(raw.get("enabled", base["enabled"])),
        "font_name": str(raw.get("font_name") or base["font_name"]).strip()[:128] or "BeVietnamPro-Bold.ttf",
        "font_size": int(_clamp_num(raw.get("font_size"), base["font_size"], 24, 120)),
        "text_color": str(raw.get("text_color") or base["text_color"]).strip()[:16] or "#FFFFFF",
        "stroke_color": str(raw.get("stroke_color") or base["stroke_color"]).strip()[:16] or "#000000",
        "stroke_width": int(_clamp_num(raw.get("stroke_width"), base["stroke_width"], 0, 12)),
        "x_pct": round(_clamp_num(raw.get("x_pct"), base["x_pct"], 5.0, 95.0), 2),
        "y_pct": round(_clamp_num(raw.get("y_pct"), base["y_pct"], 8.0, 92.0), 2),
        "max_width_pct": round(_clamp_num(raw.get("max_width_pct"), base["max_width_pct"], 30.0, 96.0), 2),
        "display_mode": "word_by_word" if raw_mode == "word_by_word" else "sentence",
        "animation": "pop_spring" if raw_anim in {"pop_spring", "spring", "pop"} else "none",
    }


def _normalize_v1_clip(raw: dict[str, Any], idx: int) -> dict[str, Any]:
    trim_start = round(_clamp_num(raw.get("trim_start"), 0.0, 0.0, 36000.0), 3)
    raw_end = raw.get("trim_end")
    dur_hint = _clamp_num(raw.get("duration"), 4.5, 0.4, 3600.0)
    trim_end = round(
        max(trim_start + 0.4, _clamp_num(raw_end, trim_start + dur_hint, trim_start + 0.4, 36000.0)),
        3,
    )
    natural_dur = round(
        max(trim_end, _clamp_num(raw.get("natural_duration"), trim_end, 0.4, 36000.0)),
        3,
    )
    fit_mode = str(raw.get("fit_mode") or "cover").strip().lower()
    motion = str(raw.get("motion") or "zoom_in").strip().lower()
    if motion == "camera_shake":
        motion = "shake"
    trans_in = str(raw.get("transition_in") or ("xfade" if idx > 0 else "none")).strip().lower()
    return {
        "id": str(raw.get("id") or f"v1_{uuid.uuid4().hex[:8]}").strip()[:64],
        "label": str(raw.get("label") or f"Cảnh {idx + 1}").strip()[:80] or f"Cảnh {idx + 1}",
        "source_type": str(raw.get("source_type") or "local_material").strip().lower(),
        "filename": str(raw.get("filename") or "").strip()[:256],
        "ingredient_id": str(raw.get("ingredient_id") or "").strip()[:64],
        "asset_id": str(raw.get("asset_id") or "").strip()[:64],
        "task_id": str(raw.get("task_id") or "").strip()[:128],
        "media_kind": str(raw.get("media_kind") or ("image" if raw.get("is_image") else "video")),
        "is_image": bool(raw.get("is_image", False)),
        "natural_duration": natural_dur,
        "trim_start": trim_start,
        "trim_end": trim_end,
        "speed": round(_clamp_num(raw.get("speed"), 1.0, 0.5, 2.0), 2),
        "volume": round(_clamp_num(raw.get("volume"), 0.0 if raw.get("is_image") else 1.0, 0.0, 2.0), 2),
        "fit_mode": fit_mode if fit_mode in VALID_FIT_MODES else "cover",
        "motion": motion if motion in VALID_MOTIONS else "none",
        "transition_in": (
            trans_in if (idx > 0 and trans_in in VALID_TRANSITIONS) else "none"
        ),
        "transition_duration": round(_clamp_num(raw.get("transition_duration"), 0.35, 0.1, 1.5), 2),
        "anchor_ingredient_id": str(raw.get("anchor_ingredient_id") or "").strip()[:64],
        "linked_prev_end_frame": bool(raw.get("linked_prev_end_frame", False)),
        "intentional_scene_break": bool(raw.get("intentional_scene_break", False)),
        "auto_color_match": bool(raw.get("auto_color_match", False)),
        "color_adjust": _sanitize_color_adjust(raw.get("color_adjust")),
        "prompt": str(raw.get("prompt") or "").strip()[:1500],
        "beat_text": str(raw.get("beat_text") or "").strip()[:1000],
        "first_frame_url": str(raw.get("first_frame_url") or ""),
        "last_frame_url": str(raw.get("last_frame_url") or ""),
    }


def _normalize_v2_clip(raw: dict[str, Any], idx: int) -> dict[str, Any]:
    start_sec = round(_clamp_num(raw.get("start_sec"), 0.0, 0.0, 36000.0), 3)
    duration = round(_clamp_num(raw.get("duration"), 3.0, 0.3, 600.0), 3)
    trim_start = round(_clamp_num(raw.get("trim_start"), 0.0, 0.0, 36000.0), 3)
    return {
        "id": str(raw.get("id") or f"v2_{uuid.uuid4().hex[:8]}").strip()[:64],
        "label": str(raw.get("label") or f"Lớp phủ {idx + 1}").strip()[:80] or f"Lớp phủ {idx + 1}",
        "source_type": str(raw.get("source_type") or "ingredient").strip().lower(),
        "filename": str(raw.get("filename") or "").strip()[:256],
        "ingredient_id": str(raw.get("ingredient_id") or "").strip()[:64],
        "asset_id": str(raw.get("asset_id") or "").strip()[:64],
        "task_id": str(raw.get("task_id") or "").strip()[:128],
        "is_image": bool(raw.get("is_image", True)),
        "start_sec": start_sec,
        "duration": duration,
        "trim_start": trim_start,
        "x_pct": round(_clamp_num(raw.get("x_pct"), 72.0, 5.0, 95.0), 2),
        "y_pct": round(_clamp_num(raw.get("y_pct"), 22.0, 5.0, 95.0), 2),
        "width_pct": round(_clamp_num(raw.get("width_pct"), 32.0, 10.0, 90.0), 2),
        "opacity": round(_clamp_num(raw.get("opacity"), 1.0, 0.1, 1.0), 2),
    }


def _normalize_t1_item(raw: dict[str, Any]) -> dict[str, Any]:
    start_sec = round(_clamp_num(raw.get("start_sec"), 0.0, 0.0, 36000.0), 3)
    end_sec = round(max(start_sec + 0.2, _clamp_num(raw.get("end_sec"), start_sec + 3.0, 0.2, 36000.0)), 3)
    return {
        "id": str(raw.get("id") or f"t1_{uuid.uuid4().hex[:8]}").strip()[:64],
        "text": str(raw.get("text") or "").strip()[:500],
        "start_sec": start_sec,
        "end_sec": end_sec,
        "linked_a1_id": str(raw.get("linked_a1_id") or "").strip()[:64],
        "linked_v1_id": str(raw.get("linked_v1_id") or "").strip()[:64],
    }


def _normalize_a1_clip(raw: dict[str, Any], idx: int) -> dict[str, Any]:
    start_sec = round(_clamp_num(raw.get("start_sec"), 0.0, 0.0, 36000.0), 3)
    duration = round(_clamp_num(raw.get("duration"), 3.5, 0.2, 600.0), 3)
    trim_start = round(_clamp_num(raw.get("trim_start"), 0.0, 0.0, 600.0), 3)
    trim_end = round(max(trim_start + 0.2, _clamp_num(raw.get("trim_end"), trim_start + duration, 0.2, 600.0)), 3)
    return {
        "id": str(raw.get("id") or f"a1_{uuid.uuid4().hex[:8]}").strip()[:64],
        "label": str(raw.get("label") or f"Thoại {idx + 1}").strip()[:80] or f"Thoại {idx + 1}",
        "text": str(raw.get("text") or "").strip()[:1000],
        "voice_name": str(raw.get("voice_name") or "").strip()[:128],
        "voice_rate": round(_clamp_num(raw.get("voice_rate"), 1.0, 0.5, 2.0), 2),
        "source_type": str(raw.get("source_type") or "timeline_media").strip().lower(),
        "filename": str(raw.get("filename") or "").strip()[:256],
        "start_sec": start_sec,
        "duration": duration,
        "trim_start": trim_start,
        "trim_end": trim_end,
        "volume": round(_clamp_num(raw.get("volume"), 1.0, 0.0, 2.0), 2),
        "linked_v1_id": str(raw.get("linked_v1_id") or "").strip()[:64],
    }


def _normalize_a2_clip(raw: dict[str, Any], idx: int) -> dict[str, Any]:
    start_sec = round(_clamp_num(raw.get("start_sec"), 0.0, 0.0, 36000.0), 3)
    duration = round(_clamp_num(raw.get("duration"), 30.0, 0.1, 36000.0), 3)
    loop_flag = bool(raw.get("loop", True))
    return {
        "id": str(raw.get("id") or f"a2_{uuid.uuid4().hex[:8]}").strip()[:64],
        "label": str(raw.get("label") or f"Nhạc nền {idx + 1}").strip()[:80] or f"Nhạc nền {idx + 1}",
        "source_type": str(raw.get("source_type") or "bgm").strip().lower(),
        "filename": str(raw.get("filename") or "").strip()[:256],
        "start_sec": start_sec,
        "duration": duration,
        "trim_start": round(_clamp_num(raw.get("trim_start"), 0.0, 0.0, 36000.0), 3),
        "volume": round(_clamp_num(raw.get("volume"), 0.18, 0.0, 2.0), 2),
        "fade_in": round(_clamp_num(raw.get("fade_in"), 0.6, 0.0, 5.0), 2),
        "fade_out": round(_clamp_num(raw.get("fade_out"), 1.2, 0.0, 8.0), 2),
        "loop": loop_flag,
        "duck_under_voice": bool(raw.get("duck_under_voice", loop_flag)),
    }


def _sanitize_id_list(raw: Any) -> list[str]:
    """Normalize a list of safe entity IDs preserving insertion order."""
    if not isinstance(raw, list):
        return []
    out: list[str] = []
    seen: set[str] = set()
    for item in raw[:32]:
        clean = str(item or "").strip()[:64]
        if clean and clean not in seen:
            seen.add(clean)
            out.append(clean)
    return out


def _optional_num(value: Any) -> float | None:
    if value is None or value == "":
        return None
    try:
        return round(float(value), 1)
    except (TypeError, ValueError):
        return None


def _normalize_chat_message(raw: dict[str, Any], idx: int) -> dict[str, Any]:
    role = str(raw.get("role") or "user").strip().lower()
    if role not in {"user", "assistant"}:
        role = "user"
    raw_slots = raw.get("proposed_slots")
    proposed = (
        [
            _normalize_flow_slot(item, i)
            for i, item in enumerate(raw_slots[:80])
            if isinstance(item, dict)
        ]
        if isinstance(raw_slots, list)
        else []
    )
    return {
        "id": str(raw.get("id") or f"msg_{idx}_{uuid.uuid4().hex[:6]}").strip()[:64],
        "role": role,
        "content": str(raw.get("content") or "").strip()[:4000],
        "idea_summary": str(raw.get("idea_summary") or "").strip()[:1000],
        "proposed_slots": proposed,
        "created_at": float(raw.get("created_at") or time.time()),
    }


def _normalize_muse_script_session(raw: Any) -> dict[str, Any]:
    data = raw if isinstance(raw, dict) else {}
    raw_url = str(data.get("thread_url") or "").strip().split("?", 1)[0].split("#", 1)[0].rstrip("/")
    thread_url = raw_url if _MUSE_THREAD_URL_RE.match(raw_url) else ""

    raw_msgs = [m for m in (data.get("messages") or []) if isinstance(m, dict)]
    sys_msgs = [m for m in raw_msgs if str(m.get("role") or "").strip().lower() == "system"][:1]
    conv_msgs = [m for m in raw_msgs if str(m.get("role") or "").strip().lower() in {"user", "assistant"}][-24:]
    norm_msgs: list[dict[str, str]] = []
    for m in [*sys_msgs, *conv_msgs]:
        role = str(m.get("role") or "user").strip().lower()
        content = str(m.get("content") or "").strip()[:48000]
        if content:
            norm_msgs.append({"role": role, "content": content})

    norm_turns: list[dict[str, Any]] = []
    for idx, t in enumerate([x for x in (data.get("turns") or []) if isinstance(x, dict)][-24:]):
        t_role = str(t.get("role") or "user").strip().lower()
        if t_role not in {"user", "assistant"}:
            t_role = "user"
        norm_turns.append(
            {
                "id": str(t.get("id") or f"mt_{idx}_{uuid.uuid4().hex[:6]}").strip()[:64],
                "role": t_role,
                "text": str(t.get("text") or "").strip()[:2000],
                "video_title": str(t.get("video_title") or "").strip()[:120],
                "scene_count": max(0, min(99, int(t.get("scene_count") or 0))),
                "account_id": str(t.get("account_id") or "").strip()[:64],
                "account_label": str(t.get("account_label") or "").strip()[:80],
                "migrated_from_label": str(t.get("migrated_from_label") or "").strip()[:80],
                "created_at": float(t.get("created_at") or time.time()),
            }
        )

    return {
        "account_id": str(data.get("account_id") or "").strip()[:64],
        "account_label": str(data.get("account_label") or "").strip()[:80],
        "thread_url": thread_url[:300],
        "messages": norm_msgs,
        "turns": norm_turns,
        "awaiting_review": bool(data.get("awaiting_review", False)),
        "auto_export_video": bool(data.get("auto_export_video", False)),
    }


def _normalize_flow_slot(raw: dict[str, Any], idx: int) -> dict[str, Any]:
    try:
        slot_index = max(1, min(99, int(raw.get("slot_index") or (idx + 1))))
    except (TypeError, ValueError):
        slot_index = max(1, min(99, idx + 1))

    flow_mode = str(raw.get("flow_mode") or ("ingredients" if slot_index == 1 else "frame_relay")).strip().lower()
    if flow_mode not in VALID_FLOW_MODES:
        flow_mode = "ingredients" if slot_index == 1 else "frame_relay"

    status = str(raw.get("status") or "missing").strip().lower()
    if status not in VALID_FLOW_STATUSES:
        status = "missing"

    default_slug = f"S{slot_index:02d}_scene_{slot_index:02d}.mp4"
    slug_filename = str(raw.get("slug_filename") or default_slug).strip()[:80] or default_slug

    try:
        rec_sec = max(5, min(180, int(raw.get("recommended_flow_seconds") or 5)))
    except (TypeError, ValueError):
        rec_sec = 5

    raw_stage_lines = raw.get("stage_lines")
    stage_lines: list[dict[str, Any]] = []
    if isinstance(raw_stage_lines, list):
        for s_idx, item in enumerate(raw_stage_lines[:32]):
            norm_line = stage_compiler.normalize_stage_line(item, s_idx)
            if norm_line is not None:
                stage_lines.append(norm_line)

    raw_timings = raw.get("line_timings")
    line_timings: list[dict[str, Any]] = []
    if isinstance(raw_timings, list):
        for item in raw_timings[:32]:
            if not isinstance(item, dict):
                continue
            t_start = round(_clamp_num(item.get("start_offset"), 0.0, 0.0, 600.0), 3)
            t_end = round(max(t_start + 0.05, _clamp_num(item.get("end_offset"), t_start + 0.5, 0.05, 600.0)), 3)
            t_txt = str(item.get("text") or "").strip()[:500]
            if t_txt:
                line_timings.append(
                    {
                        "speaker": str(item.get("speaker") or "narrator").strip()[:32],
                        "text": t_txt,
                        "start_offset": t_start,
                        "end_offset": t_end,
                    }
                )

    tags = [
        str(t).strip().lstrip("@")[:32]
        for t in (raw.get("ingredient_tags") or [])
        if str(t or "").strip()
    ][:8]
    matched_files = [
        str(f).strip()[:256]
        for f in (raw.get("matched_files") or [])
        if str(f or "").strip()
    ][:16]
    alternate_takes = [
        str(f).strip()[:256]
        for f in (raw.get("alternate_takes") or [])
        if str(f or "").strip()
    ][:16]

    raw_target_speed = raw.get("target_speed")
    target_speed = (
        round(_clamp_num(raw_target_speed, 1.0, 0.25, 4.0), 2)
        if raw_target_speed is not None and str(raw_target_speed).strip() != ""
        else None
    )
    raw_target_pb = raw.get("target_playback_sec")
    target_playback_sec = (
        round(_clamp_num(raw_target_pb, 0.0, 0.4, 30.0), 2)
        if raw_target_pb is not None and str(raw_target_pb).strip() != ""
        else None
    )
    raw_voice_rate = raw.get("voice_rate")
    voice_rate = (
        round(_clamp_num(raw_voice_rate, 1.0, 0.5, 2.0), 2)
        if raw_voice_rate is not None and str(raw_voice_rate).strip() != ""
        else None
    )
    pm_raw = str(raw.get("panel_motion") or raw.get("image_motion") or "").strip().lower()[:24]
    if pm_raw == "camera_shake":
        pm_raw = "shake"
    panel_motion = pm_raw if pm_raw in (VALID_MOTIONS | {"auto"}) else ""
    raw_clip_vol = raw.get("clip_volume")
    clip_volume = (
        round(_clamp_num(raw_clip_vol, 1.0, 0.0, 2.0), 2)
        if raw_clip_vol is not None and str(raw_clip_vol).strip() != ""
        else None
    )
    default_tts = 4.2 if str(raw.get("voiceover_vi") or "").strip() else 0.0

    return {
        "id": str(raw.get("id") or f"flow_s{slot_index:02d}").strip()[:64],
        "slot_index": slot_index,
        "title_vi": str(raw.get("title_vi") or f"Cảnh {slot_index}").strip()[:100] or f"Cảnh {slot_index}",
        "slug_filename": slug_filename,
        "voiceover_vi": str(raw.get("voiceover_vi") or "").strip()[:4000],
        "voice_name": str(raw.get("voice_name") or "").strip()[:128],
        "voice_rate": voice_rate,
        "veo_prompt_en": str(raw.get("veo_prompt_en") or "").strip()[:2000],
        "flow_mode": flow_mode,
        "camera_motion": str(raw.get("camera_motion") or "smooth tracking shot").strip()[:120],
        "panel_motion": panel_motion,
        "clip_volume": clip_volume,
        "hard_cut_parts": bool(raw.get("hard_cut_parts", False)),
        "anchor_ingredient_id": str(raw.get("anchor_ingredient_id") or "").strip()[:64],
        "start_asset_id": str(raw.get("start_asset_id") or "").strip()[:64],
        "end_asset_id": str(raw.get("end_asset_id") or "").strip()[:64],
        "ingredient_tags": tags,
        "tts_duration_sec": round(_clamp_num(raw.get("tts_duration_sec"), default_tts, 0.0, 300.0), 2),
        "recommended_flow_seconds": rec_sec,
        "target_speed": target_speed,
        "target_playback_sec": target_playback_sec,
        "extend_needed": bool(raw.get("extend_needed", False)),
        "stage_lines": stage_lines,
        "stage_vo_file": str(raw.get("stage_vo_file") or "").strip()[:128],
        "line_timings": line_timings,
        "status": status,
        "status_note": str(raw.get("status_note") or "").strip()[:240],
        "matched_files": matched_files,
        "selected_file": str(raw.get("selected_file") or "").strip()[:256],
        "alternate_takes": alternate_takes,
        "matched_duration_sec": round(_clamp_num(raw.get("matched_duration_sec"), 0.0, 0.0, 600.0), 2),
        "end_frame_url": str(raw.get("end_frame_url") or "")[:300],
        "prev_end_frame_url": str(raw.get("prev_end_frame_url") or "")[:300],
        "video_url": str(raw.get("video_url") or "")[:300],
        "audio_url": str(raw.get("audio_url") or "")[:300],
        "node_x": _optional_num(raw.get("node_x")),
        "node_y": _optional_num(raw.get("node_y")),
    }


def compute_v1_layout(v1_clips: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], float]:
    """Compute exact playback start/end timestamps accounting for speed and xfade overlaps."""
    layout: list[dict[str, Any]] = []
    cursor = 0.0
    for idx, clip in enumerate(v1_clips):
        speed = max(0.5, float(clip.get("speed") or 1.0))
        eff_dur = max(0.25, (float(clip["trim_end"]) - float(clip["trim_start"])) / speed)
        overlap = 0.0
        if idx > 0 and clip.get("transition_in") == "xfade" and layout:
            prev_dur = layout[-1]["effective_duration"]
            req_overlap = float(clip.get("transition_duration") or 0.35)
            overlap = round(min(req_overlap, prev_dur * 0.45, eff_dur * 0.45), 3)
        start_sec = round(max(0.0, cursor - overlap), 3)
        end_sec = round(start_sec + eff_dur, 3)
        cursor = end_sec
        layout.append(
            {
                "clip_id": clip["id"],
                "index": idx,
                "start_sec": start_sec,
                "end_sec": end_sec,
                "effective_duration": round(eff_dur, 3),
                "overlap_in_sec": overlap,
            }
        )

    return layout, round(cursor, 3)


def _normalize_timeline(raw: dict[str, Any], *, project_defaults: dict[str, Any] | None = None) -> dict[str, Any]:
    aspect = str(raw.get("aspect") or (project_defaults or {}).get("video_aspect") or "9:16").strip()
    if aspect not in VALID_ASPECTS:
        aspect = "9:16"
    v1 = [_normalize_v1_clip(c, i) for i, c in enumerate(raw.get("v1_clips") or []) if isinstance(c, dict)]
    v2 = [_normalize_v2_clip(c, i) for i, c in enumerate(raw.get("v2_clips") or []) if isinstance(c, dict)]
    t1 = [_normalize_t1_item(c) for c in (raw.get("t1_items") or []) if isinstance(c, dict)]
    a1 = [_normalize_a1_clip(c, i) for i, c in enumerate(raw.get("a1_clips") or []) if isinstance(c, dict)]
    a2 = [_normalize_a2_clip(c, i) for i, c in enumerate(raw.get("a2_clips") or []) if isinstance(c, dict)]
    flow_slots = sorted(
        [_normalize_flow_slot(s, i) for i, s in enumerate(raw.get("flow_slots") or []) if isinstance(s, dict)],
        key=lambda item: int(item["slot_index"]),
    )
    raw_muted = raw.get("track_muted") if isinstance(raw.get("track_muted"), dict) else {}
    track_muted = {t: bool(raw_muted.get(t, False)) for t in ("v1", "v2", "t1", "a1", "a2")}
    v1_layout, v1_total = compute_v1_layout(v1)
    max_other = max(
        [v1_total]
        + [float(c["start_sec"]) + float(c["duration"]) for c in v2]
        + [float(c["end_sec"]) for c in t1]
        + [float(c["start_sec"]) + float(c["duration"]) for c in a1],
    )
    now = time.time()
    tl_id = str(raw.get("id") or f"tl_{uuid.uuid4().hex[:8]}").strip()[:64]
    a1_by_slot_idx: dict[int, str] = {}
    a1_by_voice_text: dict[tuple[str, str], str] = {}
    a1_by_text: dict[str, str] = {}
    for c in a1:
        fname = str(c.get("filename") or "").strip()
        if not fname:
            continue
        m_slot = _A1_SLOT_ID_RE.match(str(c.get("id") or ""))
        if m_slot:
            a1_by_slot_idx.setdefault(int(m_slot.group(1)), fname)
        t_txt = str(c.get("text") or "").strip()
        v_name = str(c.get("voice_name") or "").strip()
        if t_txt:
            a1_by_text.setdefault(t_txt, fname)
            if v_name:
                a1_by_voice_text.setdefault((v_name, t_txt), fname)
    for slot in flow_slots:
        sel = str(slot.get("selected_file") or "").strip()
        if not sel and slot.get("matched_files"):
            sel = str(slot["matched_files"][0] or "").strip()
            slot["selected_file"] = sel
        slot["video_url"] = (
            f"/api/studio/timelines/media/{tl_id}/inbox/{quote(sel, safe='')}"
            if sel
            else ""
        )
        vo_text = str(slot.get("voiceover_vi") or "").strip()
        slot_voice = str(slot.get("voice_name") or "").strip()
        stage_vo = str(slot.get("stage_vo_file") or "").strip()
        audio_fname = (
            stage_vo
            or (
                (
                    a1_by_slot_idx.get(int(slot["slot_index"]))
                    or a1_by_voice_text.get((slot_voice, vo_text))
                    or a1_by_text.get(vo_text, "")
                )
                if vo_text
                else ""
            )
        )
        slot["audio_url"] = (
            f"/api/studio/timelines/media/{tl_id}/media/{quote(audio_fname, safe='')}"
            if audio_fname
            else ""
        )

    raw_chat = raw.get("flow_chat_messages") or []
    chat_messages = [
        _normalize_chat_message(msg, i)
        for i, msg in enumerate(raw_chat[-40:])
        if isinstance(msg, dict)
    ]

    raw_flow_ings = raw.get("flow_ingredient_ids")
    flow_ingredient_ids = _sanitize_id_list(raw_flow_ings) if isinstance(raw_flow_ings, list) else None

    raw_flash = raw.get("flash_hook_sec")
    if raw_flash is None:
        raw_flash = (project_defaults or {}).get("flash_hook_sec", 0.0)
    flash_hook_sec = round(_clamp_num(raw_flash, 0.0, 0.0, 1.5), 2)

    last_task_id = str(raw.get("last_task_id") or "").strip()[:128]
    exported_video_filename = str(raw.get("exported_video_filename") or "").strip()[:128]
    if last_task_id and not exported_video_filename:
        exported_video_filename = "final-1.mp4"
    exported_thumbnail_filename = str(raw.get("exported_thumbnail_filename") or "").strip()[:128]
    exported_video_url = (
        f"/tasks/{quote(last_task_id, safe='')}/{quote(exported_video_filename, safe='')}"
        if last_task_id and exported_video_filename
        else ""
    )
    exported_thumbnail_url = (
        f"/tasks/{quote(last_task_id, safe='')}/{quote(exported_thumbnail_filename, safe='')}"
        if last_task_id and exported_thumbnail_filename
        else ""
    )
    custom_thumbnail_filename = str(raw.get("custom_thumbnail_filename") or "").strip()[:128]
    custom_thumbnail_updated_at = float(raw.get("custom_thumbnail_updated_at") or 0.0)
    custom_thumbnail_url = (
        f"/api/studio/timelines/media/{quote(tl_id, safe='')}/media/{quote(custom_thumbnail_filename, safe='')}"
        + (f"?v={int(custom_thumbnail_updated_at * 1000)}" if custom_thumbnail_updated_at > 0 else "")
        if tl_id and custom_thumbnail_filename
        else ""
    )
    thumbnail_url = custom_thumbnail_url or exported_thumbnail_url

    return {
        "id": tl_id,
        "project_id": str(raw.get("project_id") or "default").strip()[:64] or "default",
        "name": str(raw.get("name") or "Timeline mới").strip()[:80] or "Timeline mới",
        "aspect": aspect,
        "resolution": project_store._sanitize_resolution(raw.get("resolution")),
        "target_duration_sec": project_store._sanitize_target_duration(
            raw.get("target_duration_sec"), 60
        ),
        "flash_hook_sec": flash_hook_sec,
        "fps": 30,
        "strict_continuity": bool(raw.get("strict_continuity", True)),
        "auto_duck_bgm": bool(raw.get("auto_duck_bgm", True)),
        "subtitle_style": _normalize_subtitle_style(raw.get("subtitle_style"), project_defaults),
        "track_muted": track_muted,
        "v1_clips": v1,
        "v2_clips": v2,
        "t1_items": t1,
        "a1_clips": a1,
        "a2_clips": a2,
        "flow_idea": str(raw.get("flow_idea") or "").strip()[:120000],
        "flow_voice_name": str(raw.get("flow_voice_name") or "").strip()[:128],
        "flow_generator": project_store._sanitize_flow_generator(raw.get("flow_generator")),
        "flow_execution_mode": project_store._sanitize_execution_mode(raw.get("flow_execution_mode")),
        "flow_ingredient_ids": flow_ingredient_ids,
        "flow_chat_messages": chat_messages,
        "muse_script_session": _normalize_muse_script_session(raw.get("muse_script_session")),
        "animal_cover": _normalize_animal_cover(raw.get("animal_cover"), timeline_id=tl_id),
        "flow_slots": flow_slots,
        "v1_layout": v1_layout,
        "total_duration": round(max_other, 3),
        "last_task_id": last_task_id,
        "preview_task_id": str(raw.get("preview_task_id") or "").strip()[:128],
        "preview_filename": str(raw.get("preview_filename") or "").strip()[:128],
        "exported_video_filename": exported_video_filename,
        "exported_thumbnail_filename": exported_thumbnail_filename,
        "exported_video_url": exported_video_url,
        "exported_thumbnail_url": exported_thumbnail_url,
        "custom_thumbnail_filename": custom_thumbnail_filename,
        "custom_thumbnail_updated_at": custom_thumbnail_updated_at,
        "thumbnail_url": thumbnail_url,
        "exported_at": float(raw.get("exported_at") or 0.0),
        "exported_size_bytes": max(0, int(raw.get("exported_size_bytes") or 0)),
        "exported_duration_sec": round(max(0.0, float(raw.get("exported_duration_sec") or 0.0)), 2),
        "created_at": float(raw.get("created_at") or now),
        "updated_at": float(raw.get("updated_at") or now),
    }


def _import_legacy_timelines_if_needed() -> None:
    root = continuity.timelines_root()
    if not root.is_dir():
        return
    existing_ids = {k for k, _ in db.kv_list("timelines")}
    for entry in root.iterdir():
        if not entry.is_dir() or entry.name in existing_ids:
            continue
        jpath = entry / "timeline.json"
        if not jpath.is_file():
            continue
        try:
            raw = json.loads(jpath.read_text(encoding="utf-8"))
            norm = _normalize_timeline(raw)
            db.kv_set("timelines", entry.name, norm)
        except Exception:
            continue


def _read_timeline_locked(timeline_id: str) -> dict[str, Any]:
    tid = continuity.validate_safe_id(timeline_id, "timeline_id")
    raw = db.kv_get("timelines", tid)
    if raw is not None:
        return _normalize_timeline(raw)

    jpath = _timeline_json_path(tid)
    if not jpath.is_file():
        raise StudioHttpError(404, "Không tìm thấy Timeline", "TIMELINE_NOT_FOUND")
    try:
        raw = json.loads(jpath.read_text(encoding="utf-8"))
    except (OSError, ValueError, UnicodeError) as exc:
        raise StudioHttpError(500, "Tệp Timeline bị hỏng", "CORRUPT_TIMELINE") from exc
    normalized = _normalize_timeline(raw)
    db.kv_set("timelines", tid, normalized)
    return normalized


def _write_timeline_locked(timeline_id: str, data: dict[str, Any]) -> None:
    tid = continuity.validate_safe_id(timeline_id, "timeline_id")
    normalized = _normalize_timeline(data)
    db.kv_set("timelines", tid, normalized)


def list_timelines(project_id: str = "") -> list[dict[str, Any]]:
    """Return lightweight Timeline summaries sorted by most recently updated."""
    _import_legacy_timelines_if_needed()
    clean_pid = project_id.strip()
    summaries: list[dict[str, Any]] = []
    for tid, raw_tl in db.kv_list("timelines"):
        try:
            tl = _normalize_timeline(raw_tl)
        except Exception:
            continue
        if clean_pid and tl["project_id"] != clean_pid:
            continue
        summaries.append(
            {
                "id": tl["id"] or tid,
                "project_id": tl["project_id"],
                "name": tl["name"],
                "aspect": tl["aspect"],
                "resolution": tl["resolution"],
                "target_duration_sec": tl["target_duration_sec"],
                "flow_generator": tl["flow_generator"],
                "flow_execution_mode": tl["flow_execution_mode"],
                "flow_ingredient_ids": tl["flow_ingredient_ids"],
                "v1_count": len(tl["v1_clips"]),
                "a1_count": len(tl["a1_clips"]),
                "flow_slots_count": len(tl["flow_slots"]),
                "flow_matched_count": sum(
                    1 for s in tl["flow_slots"] if s.get("status") in {"matched", "duration_short"}
                ),
                "total_duration": tl["total_duration"],
                "strict_continuity": tl["strict_continuity"],
                "last_task_id": tl["last_task_id"],
                "exported_video_filename": tl["exported_video_filename"],
                "exported_thumbnail_filename": tl["exported_thumbnail_filename"],
                "exported_video_url": tl["exported_video_url"],
                "exported_thumbnail_url": tl["exported_thumbnail_url"],
                "custom_thumbnail_filename": tl["custom_thumbnail_filename"],
                "custom_thumbnail_updated_at": tl["custom_thumbnail_updated_at"],
                "thumbnail_url": tl["thumbnail_url"],
                "exported_at": tl["exported_at"],
                "exported_size_bytes": tl["exported_size_bytes"],
                "exported_duration_sec": tl["exported_duration_sec"],
                "created_at": tl["created_at"],
                "updated_at": tl["updated_at"],
            }
        )
    summaries.sort(key=lambda item: -float(item["updated_at"]))
    cost_map = cost_ledger.summarize_timelines_costs([s["id"] for s in summaries])
    for item in summaries:
        item["cost_summary"] = cost_map.get(item["id"], cost_ledger.empty_cost_summary())
    return summaries


def _enrich_clip_probe(clip: dict[str, Any], *, timeline_id: str) -> dict[str, Any]:
    enriched = copy.deepcopy(clip)
    try:
        src_path, media_kind = continuity.resolve_clip_source_path(enriched, timeline_id=timeline_id)
        probed = continuity.probe_media_file(src_path)
        enriched["media_kind"] = media_kind
        enriched["is_image"] = bool(probed["is_image"])
        nat_dur = round(float(probed["duration"]), 3)
        enriched["natural_duration"] = nat_dur
        if enriched.get("trim_end") is None:
            default_dur = 4.5 if probed["is_image"] else max(0.5, nat_dur)
            enriched["trim_end"] = round(float(enriched.get("trim_start") or 0.0) + default_dur, 3)
        if not probed["is_image"] and nat_dur > 0:
            clamped_end = min(float(enriched["trim_end"]), nat_dur)
            clamped_start = min(
                max(0.0, float(enriched.get("trim_start") or 0.0)),
                max(0.0, clamped_end - 0.25),
            )
            enriched["trim_start"] = round(clamped_start, 3)
            enriched["trim_end"] = round(clamped_end, 3)
        if not enriched.get("label"):
            enriched["label"] = src_path.stem[:40]
        if enriched["is_image"] and "volume" not in clip:
            enriched["volume"] = 0.0
    except StudioHttpError:
        pass
    return enriched


def get_timeline(timeline_id: str, *, run_audit: bool = True) -> dict[str, Any]:
    """Read timeline JSON and optionally run continuity seam audit."""
    with _timeline_lock(timeline_id):
        tl = _read_timeline_locked(timeline_id)
    cost_ledger.attach_timeline_costs(tl)
    audit = continuity.audit_timeline_continuity(tl) if run_audit else None
    if audit is not None:
        tl["continuity"] = audit
    return tl


def _apply_timeline_ops(tl: dict[str, Any], ops: list[dict[str, Any]]) -> None:
    track_keys = {"v1": "v1_clips", "v2": "v2_clips", "t1": "t1_items", "a1": "a1_clips", "a2": "a2_clips"}
    for raw_op in ops:
        if not isinstance(raw_op, dict):
            continue
        op = str(raw_op.get("op") or "").strip().lower()
        track = str(raw_op.get("track") or "v1").strip().lower()
        if op == "set_subtitle_style" and isinstance(raw_op.get("subtitle_style"), dict):
            tl["subtitle_style"] = _normalize_subtitle_style(
                {**tl["subtitle_style"], **raw_op["subtitle_style"]}
            )
            continue
        if track not in VALID_TRACKS:
            raise StudioHttpError(400, f"Track không hợp lệ: {track}", "INVALID_TRACK")
        arr_key = track_keys[track]
        items: list[dict[str, Any]] = list(tl.get(arr_key) or [])

        if op == "clear_track":
            tl[arr_key] = []
        elif op == "add_clip":
            clip = raw_op.get("clip")
            if not isinstance(clip, dict):
                raise StudioHttpError(400, "Thiếu dữ liệu clip", "INVALID_CLIP")
            enriched = _enrich_clip_probe(clip, timeline_id=tl["id"]) if track in {"v1", "v2", "a2"} else copy.deepcopy(clip)
            idx = raw_op.get("index")
            if isinstance(idx, int) and 0 <= idx <= len(items):
                items.insert(idx, enriched)
            else:
                items.append(enriched)
            tl[arr_key] = items
        elif op == "update_clip":
            cid = str(raw_op.get("clip_id") or "").strip()
            fields = raw_op.get("fields")
            if not isinstance(fields, dict):
                continue
            for idx, entry in enumerate(items):
                if entry.get("id") == cid:
                    merged = {**entry, **fields}
                    if any(k in fields for k in ("source_type", "filename", "ingredient_id", "asset_id", "task_id")):
                        merged = _enrich_clip_probe(merged, timeline_id=tl["id"])
                    items[idx] = merged
                    break
            tl[arr_key] = items
        elif op == "remove_clip":
            cid = str(raw_op.get("clip_id") or "").strip()
            tl[arr_key] = [entry for entry in items if entry.get("id") != cid]
        elif op == "reorder_v1" and track == "v1":
            ordered_ids = [str(x) for x in (raw_op.get("ordered_ids") or [])]
            by_id = {entry["id"]: entry for entry in items}
            reordered = [by_id[cid] for cid in ordered_ids if cid in by_id]
            for entry in items:
                if entry["id"] not in ordered_ids:
                    reordered.append(entry)
            tl["v1_clips"] = reordered
        elif op == "split_clip":
            cid = str(raw_op.get("clip_id") or "").strip()
            at_sec = float(raw_op.get("at_sec") or 0.0)
            target_idx = next((i for i, e in enumerate(items) if e.get("id") == cid), -1)
            if target_idx < 0:
                continue
            orig = copy.deepcopy(items[target_idx])
            if track == "v1":
                layout, _ = compute_v1_layout(items)
                slot = layout[target_idx]
                local_offset = (
                    at_sec * float(orig.get("speed") or 1.0)
                    if bool(raw_op.get("is_local_offset", False))
                    else (at_sec - float(slot["start_sec"])) * float(orig.get("speed") or 1.0)
                )
                split_pt = float(orig["trim_start"]) + local_offset
                if float(orig["trim_start"]) + 0.4 <= split_pt <= float(orig["trim_end"]) - 0.4:
                    left = copy.deepcopy(orig)
                    right = copy.deepcopy(orig)
                    left["trim_end"] = round(split_pt, 3)
                    right["id"] = f"v1_{uuid.uuid4().hex[:8]}"
                    right["label"] = f"{orig['label']} (2)"[:80]
                    right["trim_start"] = round(split_pt, 3)
                    right["transition_in"] = "none"
                    right["linked_prev_end_frame"] = True
                    items[target_idx : target_idx + 1] = [left, right]
                    tl[arr_key] = items
            elif track == "t1":
                if float(orig["start_sec"]) + 0.25 <= at_sec <= float(orig["end_sec"]) - 0.25:
                    left = copy.deepcopy(orig)
                    right = copy.deepcopy(orig)
                    left["end_sec"] = round(at_sec, 3)
                    right["id"] = f"t1_{uuid.uuid4().hex[:8]}"
                    right["start_sec"] = round(at_sec, 3)
                    items[target_idx : target_idx + 1] = [left, right]
                    tl[arr_key] = items
            else:
                clip_end = float(orig["start_sec"]) + float(orig["duration"])
                if float(orig["start_sec"]) + 0.3 <= at_sec <= clip_end - 0.3:
                    left_dur = round(at_sec - float(orig["start_sec"]), 3)
                    right_dur = round(clip_end - at_sec, 3)
                    left = copy.deepcopy(orig)
                    right = copy.deepcopy(orig)
                    left["duration"] = left_dur
                    right["id"] = f"{track}_{uuid.uuid4().hex[:8]}"
                    right["start_sec"] = round(at_sec, 3)
                    right["duration"] = right_dur
                    right["trim_start"] = round(float(orig.get("trim_start") or 0.0) + left_dur, 3)
                    items[target_idx : target_idx + 1] = [left, right]
                    tl[arr_key] = items


def create_timeline(payload: dict[str, Any]) -> dict[str, Any]:
    """Create a multi-track Timeline sequence, optionally scaffolding from script/beats."""
    proj_payload = project_store.list_projects_payload()
    projects_by_id = {p["id"]: p for p in proj_payload["projects"]}
    pid = str(payload.get("project_id") or "").strip() or proj_payload["active_project_id"]
    if pid not in projects_by_id:
        raise StudioHttpError(404, "Không tìm thấy dự án", "PROJECT_NOT_FOUND")
    project = projects_by_id[pid]
    proj_defaults = project.get("default_params") or {}

    tl_id = f"tl_{uuid.uuid4().hex[:8]}"
    v1_clips: list[dict[str, Any]] = [
        _enrich_clip_probe(c, timeline_id=tl_id)
        for c in (payload.get("v1_clips") or [])
        if isinstance(c, dict)
    ]
    v2_clips: list[dict[str, Any]] = [
        _enrich_clip_probe(c, timeline_id=tl_id)
        for c in (payload.get("v2_clips") or [])
        if isinstance(c, dict)
    ]
    t1_items: list[dict[str, Any]] = [
        copy.deepcopy(c) for c in (payload.get("t1_items") or []) if isinstance(c, dict)
    ]
    a1_clips: list[dict[str, Any]] = [
        copy.deepcopy(c) for c in (payload.get("a1_clips") or []) if isinstance(c, dict)
    ]
    a2_clips: list[dict[str, Any]] = [
        _enrich_clip_probe(c, timeline_id=tl_id)
        for c in (payload.get("a2_clips") or [])
        if isinstance(c, dict)
    ]

    raw_beats = payload.get("beats") or []
    raw_script = str(payload.get("script") or "").strip()
    if not raw_beats and raw_script:
        compiled = project_store.compile_project_plan(
            pid,
            video_subject=str(payload.get("name") or project["name"]),
            video_script=raw_script,
            ingredient_ids=[str(x) for x in (payload.get("ingredient_ids") or [])],
        )
        ing_tags = {ing["tag"].lower(): ing for ing in compiled["ingredients"]}
        raw_beats = []
        for scene in compiled["scenes"]:
            raw_beats.append({"text": scene["beat"], "prompt": scene["prompt"]})
        if not v1_clips and compiled["ingredients"]:
            # Assign available visual ingredients/local files across beats when caller did not provide clips.
            fallback_ing = next(
                (i for i in compiled["ingredients"] if i.get("reference_assets") or i.get("local_material_files")),
                next(iter(ing_tags.values()), None),
            )
            if fallback_ing is not None:
                for beat in raw_beats:
                    beat["clip"] = {
                        "source_type": "ingredient",
                        "ingredient_id": fallback_ing["id"],
                        "anchor_ingredient_id": fallback_ing["id"],
                    }

    if raw_beats and not a1_clips:
        cursor = 0.0
        default_voice = str(payload.get("voice_name") or proj_defaults.get("voice_name") or "vi-VN-HoaiMyNeural-Female")
        default_rate = float(payload.get("voice_rate") or proj_defaults.get("voice_rate") or 1.0)
        for idx, item in enumerate(raw_beats):
            if not isinstance(item, dict):
                continue
            text = str(item.get("text") or "").strip()
            est_dur = round(max(2.2, min(14.0, len(text.split()) * 0.42 or 4.0)), 2)
            v1_id = ""
            if isinstance(item.get("clip"), dict):
                v1_id = str(item["clip"].get("id") or f"v1_{uuid.uuid4().hex[:8]}")
                v1_entry = _enrich_clip_probe(
                    {
                        "id": v1_id,
                        "label": f"Cảnh {idx + 1}",
                        "duration": est_dur,
                        "beat_text": text,
                        "prompt": str(item.get("prompt") or ""),
                        **item["clip"],
                    },
                    timeline_id=tl_id,
                )
                v1_clips.append(v1_entry)
            a1_id = f"a1_{uuid.uuid4().hex[:8]}"
            if text:
                a1_clips.append(
                    {
                        "id": a1_id,
                        "label": f"Thoại {idx + 1}",
                        "text": text,
                        "voice_name": str(item.get("voice_name") or default_voice),
                        "voice_rate": float(item.get("voice_rate") or default_rate),
                        "start_sec": round(cursor, 3),
                        "duration": est_dur,
                        "linked_v1_id": v1_id,
                    }
                )
                t1_items.append(
                    {
                        "id": f"t1_{uuid.uuid4().hex[:8]}",
                        "text": text,
                        "start_sec": round(cursor, 3),
                        "end_sec": round(cursor + est_dur, 3),
                        "linked_a1_id": a1_id,
                        "linked_v1_id": v1_id,
                    }
                )
            cursor += est_dur

    if isinstance(payload.get("flow_ingredient_ids"), list):
        initial_flow_ings: list[str] | None = _sanitize_id_list(payload.get("flow_ingredient_ids"))
    elif isinstance(payload.get("ingredient_ids"), list) and payload.get("ingredient_ids"):
        initial_flow_ings = _sanitize_id_list(payload.get("ingredient_ids"))
    else:
        initial_flow_ings = list(project.get("pinned_ingredient_ids") or [])

    now = time.time()
    draft = {
        "id": tl_id,
        "project_id": pid,
        "name": str(payload.get("name") or f"{project['name']} - Timeline").strip()[:80],
        "aspect": str(payload.get("aspect") or proj_defaults.get("video_aspect") or "9:16"),
        "resolution": str(payload.get("resolution") or project.get("resolution") or "1080p"),
        "target_duration_sec": payload.get("target_duration_sec") or project.get("target_duration_sec") or 60,
        "flash_hook_sec": (
            proj_defaults.get("flash_hook_sec", 0.0)
            if payload.get("flash_hook_sec") is None
            else payload.get("flash_hook_sec")
        ),
        "flow_generator": str(payload.get("flow_generator") or project.get("default_video_generator") or "manual"),
        "flow_execution_mode": str(payload.get("flow_execution_mode") or project.get("default_execution_mode") or "parallel"),
        "flow_ingredient_ids": initial_flow_ings,
        "flow_idea": str(payload.get("flow_idea") or "").strip()[:120000],
        "animal_cover": payload.get("animal_cover"),
        "flow_slots": payload.get("flow_slots") if isinstance(payload.get("flow_slots"), list) else [],
        "strict_continuity": payload.get("strict_continuity", True),
        "auto_duck_bgm": payload.get("auto_duck_bgm", True),
        "subtitle_style": payload.get("subtitle_style"),
        "track_muted": payload.get("track_muted"),
        "v1_clips": v1_clips,
        "v2_clips": v2_clips,
        "t1_items": t1_items,
        "a1_clips": a1_clips,
        "a2_clips": a2_clips,
        "created_at": now,
        "updated_at": now,
    }
    normalized = _normalize_timeline(draft, project_defaults=proj_defaults)
    with _timeline_lock(tl_id):
        _write_timeline_locked(tl_id, normalized)
    return get_timeline(tl_id, run_audit=True)


def update_timeline(timeline_id: str, patch: dict[str, Any]) -> dict[str, Any]:
    """Update Timeline metadata, track arrays, or apply granular NLE ops."""
    # Probe incoming clips before acquiring _timeline_lock so ffprobe never stalls lock waiters.
    pre_enriched: dict[str, list[dict[str, Any]]] = {}
    for key in ("v1_clips", "v2_clips", "a2_clips"):
        if key in patch and isinstance(patch[key], list):
            pre_enriched[key] = [
                _enrich_clip_probe(c, timeline_id=timeline_id)
                for c in patch[key]
                if isinstance(c, dict)
            ]

    with _timeline_lock(timeline_id):
        tl = _read_timeline_locked(timeline_id)
        if "name" in patch and patch["name"] is not None:
            clean_name = str(patch["name"]).strip()[:80]
            if clean_name:
                tl["name"] = clean_name
        for field in (
            "project_id",
            "aspect",
            "resolution",
            "target_duration_sec",
            "flow_idea",
            "flow_voice_name",
            "flow_generator",
            "flow_execution_mode",
        ):
            if field in patch and patch[field] is not None:
                tl[field] = patch[field]
        if "flow_ingredient_ids" in patch:
            raw_ings = patch["flow_ingredient_ids"]
            tl["flow_ingredient_ids"] = _sanitize_id_list(raw_ings) if isinstance(raw_ings, list) else None
        if isinstance(patch.get("flow_chat_messages"), list):
            tl["flow_chat_messages"] = [
                copy.deepcopy(m) for m in patch["flow_chat_messages"] if isinstance(m, dict)
            ]
        if isinstance(patch.get("muse_script_session"), dict):
            tl["muse_script_session"] = _normalize_muse_script_session(
                {**(tl.get("muse_script_session") or {}), **patch["muse_script_session"]}
            )
        if isinstance(patch.get("animal_cover"), dict):
            tl["animal_cover"] = _normalize_animal_cover(
                {**(tl.get("animal_cover") or {}), **patch["animal_cover"]},
                timeline_id=timeline_id,
            )
        if isinstance(patch.get("flow_slots"), list):
            normalized_slots = [
                _normalize_flow_slot(s, i)
                for i, s in enumerate(patch["flow_slots"])
                if isinstance(s, dict)
            ]
            tl["flow_slots"] = normalized_slots
            if "v1_clips" not in patch:
                motion_by_slot = {
                    int(s["slot_index"]): str(s.get("panel_motion") or "")
                    for s in normalized_slots
                    if str(s.get("panel_motion") or "") in VALID_MOTIONS
                }
                if motion_by_slot:
                    for clip in tl.get("v1_clips") or []:
                        is_img = bool(clip.get("is_image")) or str(clip.get("media_kind") or "") == "image"
                        if not is_img:
                            continue
                        m_slot = _V1_PART1_SLOT_ID_RE.match(str(clip.get("id") or ""))
                        if not m_slot:
                            continue
                        sidx = int(m_slot.group(1))
                        if sidx in motion_by_slot:
                            clip["motion"] = motion_by_slot[sidx]
        for bfield in ("strict_continuity", "auto_duck_bgm"):
            if bfield in patch and patch[bfield] is not None:
                tl[bfield] = bool(patch[bfield])
        if "flash_hook_sec" in patch and patch["flash_hook_sec"] is not None:
            tl["flash_hook_sec"] = round(_clamp_num(patch["flash_hook_sec"], 0.0, 0.0, 1.5), 2)
        if isinstance(patch.get("subtitle_style"), dict):
            tl["subtitle_style"] = _normalize_subtitle_style(
                {**tl["subtitle_style"], **patch["subtitle_style"]}
            )
        if isinstance(patch.get("track_muted"), dict):
            tl["track_muted"] = {**tl["track_muted"], **patch["track_muted"]}

        for key in ("v1_clips", "v2_clips", "t1_items", "a1_clips", "a2_clips"):
            if key in patch and isinstance(patch[key], list):
                if key in pre_enriched:
                    tl[key] = pre_enriched[key]
                else:
                    tl[key] = [copy.deepcopy(c) for c in patch[key] if isinstance(c, dict)]

        if isinstance(patch.get("ops"), list):
            _apply_timeline_ops(tl, patch["ops"])

        tl["updated_at"] = time.time()
        _write_timeline_locked(timeline_id, tl)
    return get_timeline(timeline_id, run_audit=True)


def delete_timeline(timeline_id: str) -> dict[str, Any]:
    """Delete a Timeline sequence from SQLite and remove its cached frames/media directory."""
    tid = continuity.validate_safe_id(timeline_id, "timeline_id")
    tdir = continuity.timeline_dir(tid)
    with _timeline_lock(tid):
        deleted_kv = db.kv_delete("timelines", tid)
        had_file = (tdir / "timeline.json").is_file()
        if not deleted_kv and not had_file:
            raise StudioHttpError(404, "Không tìm thấy Timeline", "TIMELINE_NOT_FOUND")
    from studio.backend import r2_storage

    r2_storage.delete_entity_objects("timeline", tid)
    shutil.rmtree(tdir, ignore_errors=True)
    return {"deleted_id": tid}


def sync_project_timelines_resolution(
    project_id: str,
    new_resolution: str,
    *,
    previous_resolution: str = "",
) -> int:
    """Propagate a project's resolution change to timelines still matching its prior default."""
    _import_legacy_timelines_if_needed()
    clean_pid = project_id.strip()
    clean_new = project_store._sanitize_resolution(new_resolution)
    clean_prev = project_store._sanitize_resolution(previous_resolution) if previous_resolution else ""
    updated_count = 0

    for tid, _ in db.kv_list("timelines"):
        try:
            with _timeline_lock(tid):
                tl = _read_timeline_locked(tid)
                if tl["project_id"] != clean_pid or tl["resolution"] == clean_new:
                    continue
                if clean_prev and tl["resolution"] != clean_prev:
                    continue
                tl["resolution"] = clean_new
                tl["updated_at"] = time.time()
                _write_timeline_locked(tid, tl)
                updated_count += 1
        except Exception:
            continue
    return updated_count


def harmonize_timeline(timeline_id: str) -> dict[str, Any]:
    """Auto-apply suggested exposure/color normalization and xfade transitions on non-seamless cuts."""
    with _timeline_lock(timeline_id):
        tl = _read_timeline_locked(timeline_id)
    audit_before = continuity.audit_timeline_continuity(tl, force_extract=True)
    seam_by_to_id = {s["to_clip_id"]: s for s in audit_before["seams"]}

    with _timeline_lock(timeline_id):
        tl = _read_timeline_locked(timeline_id)
        for clip in tl["v1_clips"]:
            seam = seam_by_to_id.get(clip["id"])
            if not seam or seam["status"] == "scene_break":
                continue
            if seam["status"] in {"warning", "broken"}:
                clip["auto_color_match"] = True
                clip["color_adjust"] = _sanitize_color_adjust(seam.get("suggested_color_adjust"))
                if clip.get("transition_in") == "none":
                    clip["transition_in"] = "xfade"
                    clip["transition_duration"] = 0.35
        tl["updated_at"] = time.time()
        _write_timeline_locked(timeline_id, tl)

    return get_timeline(timeline_id, run_audit=True)


def _run_coro_sync(coro: Any) -> Any:
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return asyncio.run(coro)
    with ThreadPoolExecutor(max_workers=1) as pool:
        return pool.submit(asyncio.run, coro).result()


def _synth_one_tts_clip(
    text: str, voice_name: str, voice_rate: float, media_dir: Path, *, timeline_id: str = ""
) -> tuple[str, float]:
    from studio.backend import r2_storage

    cache_key = hashlib.sha256(f"{voice_name}|{voice_rate:.2f}|{text}".encode("utf-8")).hexdigest()[:16]
    dest_name = f"tts_{cache_key}.mp3"
    dest_path = media_dir / dest_name
    if not dest_path.is_file() and timeline_id and r2_storage.is_r2_enabled():
        try:
            r2_key = r2_storage.build_r2_key("timeline", timeline_id, dest_name, bucket="media")
            r2_storage.download_to_path(r2_key, dest_path)
        except StudioHttpError:
            pass
    if dest_path.is_file() and dest_path.stat().st_size > 0:
        probed = continuity.probe_media_file(dest_path)
        return dest_name, float(probed["duration"])

    clean_voice = voice_name.strip() or "vi-VN-HoaiMyNeural-Female"
    if voice_service.is_azure_v1_voice(clean_voice):
        acquired, proxy_url = tasks_ext._read_proxy_setting()
        if not acquired:
            raise StudioHttpError(409, "Cấu hình đang bận, thử lại sau giây lát", "RUNTIME_CONFIG_BUSY")
        audio_bytes = _run_coro_sync(
            tasks_ext._synthesize_edge_preview_bytes(
                text=text, voice_name=clean_voice, voice_rate=voice_rate, proxy_url=proxy_url
            )
        )
        dest_path.write_bytes(audio_bytes)
    else:
        tmp_path = Path(tasks_ext._synthesize_sync_preview_file(text, clean_voice, voice_rate))
        try:
            shutil.copy2(tmp_path, dest_path)
        finally:
            tmp_path.unlink(missing_ok=True)

    if timeline_id and dest_path.is_file() and r2_storage.is_r2_enabled():
        r2_key = r2_storage.build_r2_key("timeline", timeline_id, dest_name, bucket="media")
        r2_storage.upload_file(dest_path, r2_key, category="timeline", entity_id=timeline_id)

    probed = continuity.probe_media_file(dest_path)
    return dest_name, max(0.3, float(probed["duration"]))


def synthesize_timeline_beats(
    timeline_id: str,
    *,
    beat_ids: list[str] | None = None,
    voice_name: str = "",
    voice_rate: float | None = None,
    sync_v1_duration: bool = True,
    sync_t1_subtitle: bool = True,
) -> dict[str, Any]:
    """Synthesize per-beat TTS audio files on A1 and optionally align V1 + T1 timings."""
    with _timeline_lock(timeline_id):
        tl = _read_timeline_locked(timeline_id)
    proj_payload = project_store.list_projects_payload()
    proj = next((p for p in proj_payload["projects"] if p["id"] == tl["project_id"]), None)
    default_voice = str(voice_name or (proj or {}).get("default_params", {}).get("voice_name") or "vi-VN-HoaiMyNeural-Female")
    default_rate = float(voice_rate if voice_rate is not None else ((proj or {}).get("default_params", {}).get("voice_rate") or 1.0))

    media_dir = (continuity.timeline_dir(timeline_id) / "media").resolve()
    media_dir.mkdir(parents=True, exist_ok=True)
    target_set = {bid.strip() for bid in (beat_ids or []) if bid.strip()}

    synthesized: list[tuple[str, str, float]] = []
    for clip in tl["a1_clips"]:
        if target_set and clip["id"] not in target_set:
            continue
        text = str(clip.get("text") or "").strip()
        if not text:
            continue
        use_voice = voice_name.strip() or str(clip.get("voice_name") or default_voice)
        use_rate = float(voice_rate if voice_rate is not None else (clip.get("voice_rate") or default_rate))
        fname, dur = _synth_one_tts_clip(text, use_voice, use_rate, media_dir, timeline_id=timeline_id)
        synthesized.append((clip["id"], fname, dur))

    by_synth = {cid: (fname, dur) for cid, fname, dur in synthesized}

    with _timeline_lock(timeline_id):
        tl = _read_timeline_locked(timeline_id)
        v1_by_id = {c["id"]: c for c in tl["v1_clips"]}
        t1_by_a1 = {t["linked_a1_id"]: t for t in tl["t1_items"] if t.get("linked_a1_id")}
        cursor = 0.0

        for idx, clip in enumerate(tl["a1_clips"]):
            if clip["id"] in by_synth:
                fname, dur = by_synth[clip["id"]]
                clip["source_type"] = "timeline_media"
                clip["filename"] = fname
                clip["duration"] = round(dur, 3)
                clip["trim_start"] = 0.0
                clip["trim_end"] = round(dur, 3)
                if voice_name.strip():
                    clip["voice_name"] = voice_name.strip()
                if voice_rate is not None:
                    clip["voice_rate"] = round(voice_rate, 2)

            if idx == 0:
                clip["start_sec"] = round(float(clip.get("start_sec") or 0.0), 3)
                cursor = float(clip["start_sec"])
            else:
                clip["start_sec"] = round(cursor, 3)

            dur_now = float(clip["duration"])
            linked_v1 = v1_by_id.get(clip.get("linked_v1_id") or "")
            if sync_v1_duration and linked_v1 is not None:
                speed = max(0.5, float(linked_v1.get("speed") or 1.0))
                need_src = dur_now * speed
                if linked_v1.get("is_image") or float(linked_v1.get("natural_duration") or 0.0) >= float(linked_v1["trim_start"]) + need_src:
                    linked_v1["trim_end"] = round(float(linked_v1["trim_start"]) + max(0.5, need_src), 3)
            if sync_t1_subtitle and clip.get("text"):
                cue = t1_by_a1.get(clip["id"])
                if cue is not None:
                    cue["text"] = clip["text"]
                    cue["start_sec"] = round(cursor, 3)
                    cue["end_sec"] = round(cursor + dur_now, 3)
                else:
                    tl["t1_items"].append(
                        {
                            "id": f"t1_{uuid.uuid4().hex[:8]}",
                            "text": clip["text"],
                            "start_sec": round(cursor, 3),
                            "end_sec": round(cursor + dur_now, 3),
                            "linked_a1_id": clip["id"],
                            "linked_v1_id": clip.get("linked_v1_id") or "",
                        }
                    )
            cursor += dur_now

        tl["updated_at"] = time.time()
        _write_timeline_locked(timeline_id, tl)

    if synthesized:
        from studio.backend import web_push

        web_push.notify_action_event_async(
            "flow_storyboard_tts",
            title="Đã xong lồng tiếng",
            body=f"{tl.get('name') or 'video'} ({len(synthesized)} câu)",
            url=f"/?tab=projects&project={tl.get('project_id') or 'default'}&video={timeline_id}",
            tag=f"tts-{timeline_id}",
        )

    return get_timeline(timeline_id, run_audit=True)


def set_timeline_last_task(timeline_id: str, task_id: str) -> None:
    """Persist the currently running or latest final render task_id so reloads re-attach."""
    clean_tid = str(task_id or "").strip()[:128]
    if not clean_tid:
        return
    with _timeline_lock(timeline_id):
        try:
            tl = _read_timeline_locked(timeline_id)
        except StudioHttpError:
            return
        tl["last_task_id"] = clean_tid
        tl["updated_at"] = time.time()
        _write_timeline_locked(timeline_id, tl)


def record_timeline_render_result(
    timeline_id: str,
    *,
    task_id: str,
    quality: str = "",
    preview_filename: str = "",
    video_filename: str = "final-1.mp4",
    thumbnail_filename: str = "",
    size_bytes: int = 0,
    duration_sec: float = 0.0,
) -> None:
    """Persist final render artifacts or preview clip on a Timeline without preview overwriting final."""
    is_preview = quality.strip().lower() == "preview" or (not quality and bool(preview_filename))
    with _timeline_lock(timeline_id):
        try:
            tl = _read_timeline_locked(timeline_id)
        except StudioHttpError:
            return
        if is_preview:
            if task_id:
                tl["preview_task_id"] = task_id
            if preview_filename:
                tl["preview_filename"] = preview_filename
        else:
            if task_id:
                tl["last_task_id"] = task_id
            tl["exported_video_filename"] = (video_filename or "final-1.mp4").strip()[:128]
            tl["exported_thumbnail_filename"] = thumbnail_filename.strip()[:128]
            tl["exported_at"] = time.time()
            tl["exported_size_bytes"] = max(0, int(size_bytes or 0))
            tl["exported_duration_sec"] = round(max(0.0, float(duration_sec or 0.0)), 2)
        tl["updated_at"] = time.time()
        _write_timeline_locked(timeline_id, tl)


def record_timeline_custom_thumbnail(
    timeline_id: str,
    *,
    filename: str,
    also_mark_exported: bool = False,
) -> dict[str, Any]:
    """Persist custom cover thumbnail filename and timestamp on a Timeline."""
    now = time.time()
    with _timeline_lock(timeline_id):
        tl = _read_timeline_locked(timeline_id)
        tl["custom_thumbnail_filename"] = filename.strip()[:128]
        tl["custom_thumbnail_updated_at"] = now
        if also_mark_exported:
            tl["exported_thumbnail_filename"] = "thumbnail-1.jpg"
        tl["updated_at"] = now
        _write_timeline_locked(timeline_id, tl)
    return get_timeline(timeline_id, run_audit=False)


def cleanup_old_timeline_previews(timeline_id: str, keep_filename: str = "") -> None:
    """Remove obsolete preview_*.mp4 files from local timeline media and R2."""
    from studio.backend import r2_storage

    media_dir = continuity.timeline_dir(timeline_id) / "media"
    if not media_dir.is_dir():
        return
    keep = keep_filename.strip()
    for candidate in media_dir.glob("preview_*.mp4"):
        if keep and candidate.name == keep:
            continue
        candidate.unlink(missing_ok=True)
        if r2_storage.is_r2_enabled():
            try:
                key = r2_storage.build_r2_key("timeline", timeline_id, candidate.name, bucket="media")
                r2_storage.delete_object(key)
            except Exception:
                pass
