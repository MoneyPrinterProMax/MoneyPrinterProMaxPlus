"""Google Flow Bridge: storyboard prompt compiler, forgiving Flow inbox parser, End-Frame Relay, and Smart-Fit assembler."""

from __future__ import annotations

import copy
import json
import os
import re
import threading
import time
import unicodedata
import uuid
from pathlib import Path
from typing import Any

from PIL import Image, ImageOps

from app.config import config
from app.models.llm_provider import get_llm_provider
from app.services import llm as llm_service
from studio.backend import continuity, db, project_store, r2_storage, stage_compiler, timeline_store
from studio.backend.errors import StudioHttpError

_INBOX_SYNC_GUARD = threading.Lock()
_INBOX_SYNC_LOCKS: dict[str, threading.RLock] = {}
_FLOW_SYNC_FIELDS = (
    "matched_files",
    "selected_file",
    "alternate_takes",
    "matched_duration_sec",
    "end_frame_url",
    "prev_end_frame_url",
    "status",
    "status_note",
    "tts_duration_sec",
    "recommended_flow_seconds",
    "extend_needed",
)
_AUTO_25D_MOTIONS = ("zoom_in", "pan_left", "zoom_out", "pan_up", "pan_right", "pan_down")


def _index_ingredients(ingredients: list[dict[str, Any]]) -> tuple[dict[str, dict[str, Any]], dict[str, dict[str, Any]]]:
    by_id: dict[str, dict[str, Any]] = {}
    by_tag: dict[str, dict[str, Any]] = {}
    for ing in ingredients:
        if not isinstance(ing, dict):
            continue
        iid = str(ing.get("id") or "").strip()
        if iid:
            by_id[iid] = ing
        tag = str(ing.get("tag") or "").strip().lstrip("@").lower()
        if tag:
            by_tag[tag] = ing
    return by_id, by_tag


def _resolve_slot_voice(
    slot_data: dict[str, Any],
    ings_by_id: dict[str, dict[str, Any]],
    ings_by_tag: dict[str, dict[str, Any]],
    *,
    existing_a1: dict[str, Any] | None = None,
    fallback_voice: str = "",
    fallback_rate: float = 1.0,
) -> tuple[str, float]:
    """Resolve per-slot voice and rate: slot -> character ingredient -> existing A1 -> fallback."""
    explicit_voice = str(slot_data.get("voice_name") or "").strip()
    char_ing: dict[str, Any] | None = None
    anchor_id = str(slot_data.get("anchor_ingredient_id") or "").strip()
    if anchor_id and anchor_id in ings_by_id:
        cand = ings_by_id[anchor_id]
        if cand.get("kind") == "character" and str(cand.get("voice_name") or "").strip():
            char_ing = cand
    if char_ing is None:
        for raw_tag in slot_data.get("ingredient_tags") or []:
            t = str(raw_tag or "").strip().lstrip("@").lower()
            cand = ings_by_tag.get(t)
            if cand and cand.get("kind") == "character" and str(cand.get("voice_name") or "").strip():
                char_ing = cand
                break

    existing_voice = str((existing_a1 or {}).get("voice_name") or "").strip()
    voice = (
        explicit_voice
        or (str(char_ing["voice_name"]).strip() if char_ing else "")
        or existing_voice
        or fallback_voice
    )

    raw_rate = slot_data.get("voice_rate")
    if raw_rate is not None and str(raw_rate).strip() != "":
        rate = float(raw_rate)
    elif not explicit_voice and char_ing and char_ing.get("voice_rate") is not None:
        rate = float(char_ing["voice_rate"])
    elif (existing_a1 or {}).get("voice_rate") is not None and (not explicit_voice or existing_voice == voice):
        rate = float((existing_a1 or {})["voice_rate"])
    else:
        rate = float(fallback_rate)

    return voice, round(max(0.5, min(2.0, rate)), 2)


def _infer_keyword_motion(slot: dict[str, Any]) -> str:
    hint = f"{slot.get('camera_motion') or ''} {slot.get('veo_prompt_en') or ''}".lower()
    if any(
        kw in hint
        for kw in (
            "camera_shake",
            "shake",
            "tremor",
            "impact",
            "slam",
            "slap",
            "punch",
            "shockwave",
            "rung",
            "giật",
            "đập bàn",
            "tát",
        )
    ):
        return "shake"
    if any(kw in hint for kw in ("zoom_out", "zoom out", "pull back", "pull-back")):
        return "zoom_out"
    if any(kw in hint for kw in ("pan_up", "pan up", "tilt up")):
        return "pan_up"
    if any(kw in hint for kw in ("pan_down", "pan down", "tilt down")):
        return "pan_down"
    if any(kw in hint for kw in ("pan_left", "pan left")):
        return "pan_left"
    if any(kw in hint for kw in ("pan_right", "pan right")):
        return "pan_right"
    if any(kw in hint for kw in ("static", "locked-off", "locked off", "tĩnh")):
        return "none"
    return "zoom_in"


def _resolve_part_motion(
    slot: dict[str, Any], proj_defaults: dict[str, Any], *, sidx: int, p_idx: int, is_image: bool
) -> str:
    if not is_image:
        return "none"
    pm = str(slot.get("panel_motion") or "").strip().lower()
    if pm == "camera_shake":
        pm = "shake"
    if pm in timeline_store.VALID_MOTIONS:
        return pm if p_idx == 0 else _AUTO_25D_MOTIONS[(sidx + p_idx) % len(_AUTO_25D_MOTIONS)]
    proj_motion = str(proj_defaults.get("image_motion") or "").strip().lower()
    if pm == "auto" or proj_motion == "auto_25d":
        return _AUTO_25D_MOTIONS[(sidx + p_idx) % len(_AUTO_25D_MOTIONS)]
    return _infer_keyword_motion(slot)


def _get_inbox_sync_lock(timeline_id: str) -> threading.RLock:
    with _INBOX_SYNC_GUARD:
        lock = _INBOX_SYNC_LOCKS.get(timeline_id)
        if lock is None:
            lock = threading.RLock()
            _INBOX_SYNC_LOCKS[timeline_id] = lock
        return lock


def _hydrate_inbox_from_r2(timeline_id: str, inbox_dir: Path, *, only_filename: str = "") -> None:
    if not r2_storage.is_r2_enabled():
        return
    inbox_dir.mkdir(parents=True, exist_ok=True)
    prefix = f"timelines/{timeline_id}/inbox/"
    with db.connect_db(write=False) as conn:
        rows = conn.execute(
            "SELECT r2_key, filename FROM media_objects WHERE category = 'timeline' AND entity_id = ? AND r2_key LIKE ?",
            (timeline_id, f"{prefix}%"),
        ).fetchall()
    for row in rows:
        fname = str(row["filename"] or "")
        if not fname or (only_filename and fname != only_filename):
            continue
        dest = (inbox_dir / fname).resolve()
        if not dest.is_relative_to(inbox_dir.resolve()) or dest.is_file():
            continue
        try:
            r2_storage.download_to_path(str(row["r2_key"]), dest)
        except StudioHttpError:
            continue

_FLOW_SLOT_RE = re.compile(
    r"^(?:s|sc|scene|canh|clip|shot)?[-_. ]*0*([1-9]\d*)(.*)$",
    re.IGNORECASE,
)
_SUBPART_PREFIX_RE = re.compile(r"^([a-h])(?:$|[-_. ])", re.IGNORECASE)
_SUBPART_TAG_RE = re.compile(
    r"(?:^|[-_. ])(?:part|phan|p)[-_. ]*([1-8])(?:$|[-_. ])",
    re.IGNORECASE,
)
_VERSION_PREFIX_RE = re.compile(r"^v\d+(?:$|[-_. ])", re.IGNORECASE)
_PREFERRED_TAKE_RE = re.compile(
    r"(?:^|[-_. ])(?:final|chon|ok|best)(?:$|[-_. ])",
    re.IGNORECASE,
)
_BGM_NAME_RE = re.compile(
    r"^(?:00[-_. ]*)?(?:bgm|nhac[-_. ]*nen|music)(?:$|[-_. ])",
    re.IGNORECASE,
)
_FENCED_JSON_RE = re.compile(r"```(?:json)?\s*([\s\S]*?)```", re.IGNORECASE)

_CAMERA_MOTIONS = (
    "slow dolly in",
    "smooth lateral tracking",
    "gentle tilt up",
    "steady eye-level push in",
    "slow orbit",
    "locked tripod pull back",
)


def fold_vi_ascii(text: str) -> str:
    """Fold Vietnamese diacritics cleanly into ASCII characters."""
    replaced = str(text or "").replace("đ", "d").replace("Đ", "D")
    decomposed = unicodedata.normalize("NFKD", replaced)
    return "".join(ch for ch in decomposed if unicodedata.category(ch) != "Mn")


def slugify_vi_filename(slot_index: int, label: str, ext: str = ".mp4") -> str:
    """Build a canonical S01_slug.mp4 filename matching continuity safe identifiers."""
    idx = max(1, min(99, int(slot_index or 1)))
    folded = fold_vi_ascii(label).lower()
    cleaned = re.sub(r"[^a-z0-9]+", "_", folded).strip("_")
    if len(cleaned) > 36:
        cleaned = cleaned[:36].rstrip("_")
    if not cleaned:
        cleaned = f"canh_{idx:02d}"
    clean_ext = ext if ext.startswith(".") else f".{ext}"
    return f"S{idx:02d}_{cleaned}{clean_ext}"


def sanitize_inbox_filename(raw_name: str) -> str:
    """Convert any local/upload filename into a safe ASCII Flow inbox basename."""
    base = Path(str(raw_name or "").replace("\\", "/")).name.strip()
    if not base or base in {".", ".."} or base.startswith("."):
        raise StudioHttpError(400, "Tên tệp không hợp lệ", "INVALID_FILENAME")
    ext = Path(base).suffix.lower()
    allowed_exts = continuity.VIDEO_EXTENSIONS | continuity.IMAGE_EXTENSIONS | continuity.AUDIO_EXTENSIONS
    if ext not in allowed_exts:
        raise StudioHttpError(
            400,
            f"Định dạng tệp không hỗ trợ trong Flow Inbox: {ext or 'không có đuôi'}",
            "UNSUPPORTED_MEDIA_FORMAT",
        )
    folded_stem = fold_vi_ascii(Path(base).stem)
    safe_stem = re.sub(r"[^A-Za-z0-9._-]+", "_", folded_stem).strip("._-")
    if not safe_stem or not safe_stem[0].isalnum():
        safe_stem = f"f_{safe_stem or 'clip'}"
    return f"{safe_stem[:96]}{ext}"


def parse_flow_filename(filename: str) -> dict[str, Any] | None:
    """Parse explicit numbered filenames (S01, 01, scene_03, S02a/b, bgm) case-insensitively."""
    name = Path(str(filename or "")).name.strip()
    if not name or name.startswith("."):
        return None
    ext = Path(name).suffix.lower()
    stem = fold_vi_ascii(Path(name).stem)

    if ext in continuity.AUDIO_EXTENSIONS:
        if _BGM_NAME_RE.match(stem):
            return {
                "kind": "bgm",
                "slot_index": 0,
                "part": "",
                "is_preferred_take": bool(_PREFERRED_TAKE_RE.search(stem)),
            }
        return None

    if ext not in continuity.VIDEO_EXTENSIONS and ext not in continuity.IMAGE_EXTENSIONS:
        return None

    m = _FLOW_SLOT_RE.match(stem)
    if not m:
        return None
    slot_index = int(m.group(1))
    if slot_index < 1 or slot_index > 99:
        return None

    rest = m.group(2) or ""
    if rest:
        valid_boundary = (
            rest[0] in "-_. ("
            or bool(_SUBPART_PREFIX_RE.match(rest))
            or bool(_VERSION_PREFIX_RE.match(rest))
        )
        if not valid_boundary:
            return None

    part = ""
    if rest:
        m_prefix = _SUBPART_PREFIX_RE.match(rest)
        if m_prefix:
            part = m_prefix.group(1).lower()
        else:
            m_tag = _SUBPART_TAG_RE.search(rest)
            if m_tag:
                part = chr(ord("a") + int(m_tag.group(1)) - 1)

    return {
        "kind": "slot",
        "slot_index": slot_index,
        "part": part,
        "is_preferred_take": bool(_PREFERRED_TAKE_RE.search(rest)),
    }


def flow_inbox_dir(timeline_id: str, *, create: bool = False) -> Path:
    """Return timelines/<id>/inbox path and optionally create inbox/ + inbox/end_frames/."""
    tdir = continuity.timeline_dir(timeline_id)
    inbox = (tdir / "inbox").resolve()
    if create:
        inbox.mkdir(parents=True, exist_ok=True)
        (inbox / "end_frames").mkdir(parents=True, exist_ok=True)
    return inbox


def normalize_inbox_directory(inbox_dir: Path) -> list[Path]:
    """Normalize any user-renamed files in inbox_dir to safe IDs and return media Paths."""
    if not inbox_dir.is_dir():
        return []
    supported = continuity.VIDEO_EXTENSIONS | continuity.IMAGE_EXTENSIONS | continuity.AUDIO_EXTENSIONS
    media_files: list[Path] = []
    for entry in sorted(inbox_dir.iterdir(), key=lambda p: p.name.lower()):
        if not entry.is_file():
            continue
        if entry.name.startswith(".") or ".tmp." in entry.name.lower() or entry.suffix.lower() == ".tmp" or entry.name.upper() == "SHOTLIST.MD":
            continue
        if entry.suffix.lower() not in supported:
            continue
        target = entry
        if not continuity._SAFE_ID_RE.match(entry.name):
            safe_name = sanitize_inbox_filename(entry.name)
            candidate = inbox_dir / safe_name
            if candidate.exists() and candidate.resolve() != entry.resolve():
                stem = Path(safe_name).stem[:80]
                ext = Path(safe_name).suffix
                candidate = inbox_dir / f"{stem}_{uuid.uuid4().hex[:4]}{ext}"
            os.replace(entry, candidate)
            target = candidate
        media_files.append(target)
    return media_files


def extract_slot_end_frame(src_path: Path, dest_png: Path) -> bool:
    """Extract full-resolution end-frame PNG from a video or image clip for Flow Frames-to-Video relay."""
    dest_png.parent.mkdir(parents=True, exist_ok=True)
    ext = src_path.suffix.lower()
    if ext in continuity.IMAGE_EXTENSIONS:
        try:
            with Image.open(src_path) as opened:
                opened.load()
                img = ImageOps.exif_transpose(opened).convert("RGB")
                img.save(dest_png, format="PNG")
            return dest_png.is_file() and dest_png.stat().st_size > 0
        except OSError:
            return False

    if not src_path.is_file():
        return False

    try:
        probed = continuity.probe_media_file(src_path)
        dur = float(probed.get("duration") or 0.0)
    except StudioHttpError:
        dur = 0.0
    seek_at = max(0.0, dur - 0.08)

    return continuity.extract_video_frame(
        src_path,
        dest_png,
        seek_sec=seek_at,
        min_seek=0.0,
        fallback_offsets=(0.0, 0.12, 0.40),
        try_sseof=True,
        timeout=25,
    )


def _has_configured_llm() -> bool:
    provider_id = str(config.app.get("llm_provider") or "").strip().lower()
    if not provider_id:
        return False
    provider = get_llm_provider(provider_id)
    if provider is None:
        return False
    if provider.requires_api_key:
        return bool(str(config.app.get(provider.config_key("api_key")) or "").strip())
    if provider_id == "ollama":
        return bool(
            str(
                config.app.get(provider.config_key("base_url"))
                or config.app.get(provider.config_key("model_name"))
                or ""
            ).strip()
        )
    return True


def _extract_json_array(raw_text: str) -> list[dict[str, Any]] | None:
    text = str(raw_text or "").strip()
    if not text or text.startswith("Error:"):
        return None
    fenced = _FENCED_JSON_RE.search(text)
    if fenced:
        text = fenced.group(1).strip()
    start = text.find("[")
    end = text.rfind("]")
    if start < 0 or end <= start:
        return None
    try:
        parsed = json.loads(text[start : end + 1])
    except ValueError:
        return None
    if not isinstance(parsed, list):
        return None
    rows = [item for item in parsed if isinstance(item, dict)]
    return rows or None


def _is_silent_voice_project(
    proj: dict[str, Any],
    compiled: dict[str, Any] | None = None,
    explicit_voice: str = "",
) -> bool:
    if str(explicit_voice or "").strip():
        return False
    meta = fold_vi_ascii(
        " ".join(
            [
                str(proj.get("flow_instructions") or ""),
                str(proj.get("visual_style_prompt") or ""),
                str(proj.get("description") or ""),
                str(proj.get("name") or ""),
            ]
        )
    )
    if any(
        kw in meta
        for kw in (
            "khong thoai",
            "khong loi thoai",
            "khong tieng nguoi",
            "no speech",
            "no talking",
            "no voiceover",
            "no dialogue",
            "silent asmr",
        )
    ):
        return True
    if compiled and str(compiled.get("suggested_voice_name") or "").strip():
        return False
    defaults = proj.get("default_params") or {}
    return "voice_name" in defaults and str(defaults.get("voice_name") or "").strip() == ""


def _list_existing_project_episodes(project_id: str, exclude_timeline_id: str = "") -> str:
    rows: list[str] = []
    for item in timeline_store.list_timelines(project_id)[:10]:
        if item.get("id") == exclude_timeline_id:
            continue
        idea_hint = ""
        try:
            full = timeline_store.get_timeline(str(item["id"]), run_audit=False)
            idea_hint = str(full.get("flow_idea") or "").strip()[:160]
        except Exception:
            pass
        suffix = f" ({idea_hint})" if idea_hint else ""
        rows.append(f"- {item.get('name', 'Timeline')}{suffix}")
    return "\n".join(rows) if rows else "- Chưa có tập nào trước đó"


_SILENT_TIMELAPSE_BOOKEND_RULE = (
    "Enforce Action-First v3 8-Scene ASMR structure (~26s, flash_hook_sec 0.0, zero muted intro, zero static wide freeze): "
    "when scene_count >= 8, Scene 1 (flow_mode 'ingredients', camera_motion 'macro close-up first stroke', target_speed 1.0, recommended_flow_seconds 5, target_playback_sec 1.8) MUST start in-media-res at frame 0.0s with the tool already touching the dirty/mossy surface (zero pause, zero dissolve), peeling/spraying the first bright clean stripe with sharp close-mic ASMR audio (volume 1.0); "
    "Scenes 2-3 (medium-wide 3-4m locked static tripod filling 70-75% of vertical frame, target_playback_sec null, recommended_flow_seconds 8) begin active clearing immediately at frame 1 (Scene 2 flow_mode 'scene_break', 1.9x, 0->25%) and foaming/pressure-washing a bold clean line (Scene 3 flow_mode 'frame_relay', 1.7x, 25->50%); "
    "Scene 4 (flow_mode 'scene_break', camera_motion 'macro close-up first stroke', target_speed 1.0, recommended_flow_seconds 5, target_playback_sec 2.5) is a mid-video Macro ASMR Pattern Interrupt washing/rinsing Scene 1 hero items (M1->M2) at real-time speed to prevent visual fatigue; "
    "Scenes 5-6 (return to exact Scene 2 medium-wide locked static tripod, target_playback_sec null, recommended_flow_seconds 8) restore surfaces (Scene 5 flow_mode 'scene_break', 2.0x, 50->75%) and finish decor plus warm golden lighting (Scene 6 flow_mode 'frame_relay', 1.85x, 75->100%); "
    "Scene 7 (flow_mode 'scene_break', camera_motion 'ultra-slow macro close-up glide', target_speed 0.95, recommended_flow_seconds 5, target_playback_sec 2.0) slowly inspects the exact spotless Scene 1 items; "
    "and Final Scene 8 (flow_mode 'scene_break', camera_motion 'static locked tripod', target_speed 1.0, recommended_flow_seconds 5, target_playback_sec 3.1) returns to exact Scene 2 framing at golden hour, hard cut for seamless looping. "
    "If 6 <= scene_count < 8, keep Scene 1 (1.8s @ 1.0x macro hook), middle scenes uncut 8s hyper-timelapse, Scene N-1 (2.0s @ 0.95x macro payoff), and Final Scene N (3.1s @ 1.0x wide loop). "
    "If scene_count < 6, keep target_playback_sec null and blend slow untouched wide + small-item hook in Scene 1 (1.0x), continuous 0%->100% timelapse in middle scenes (1.6x, 8s), and restored macro + wide reveal in Final Scene (1.0x)."
)


_SHOPEE_AI_KOL_RULE = (
    "Enforce Hybrid 4-Scene Shopee Fashion KOL structure (~16s total, vertical 9:16 for FB Reels Affiliate Partnerships & Shopee Video, target_speed null so Smart-Fit locks V1 to spoken A1): "
    "Scene 1 (flow_mode 'ingredients', recommended_flow_seconds 5, target_playback_sec 3.0, voiceover_vi 7-8 spoken Vietnamese words): Full-outfit hook stating body measurements & fit advantage with a gentle 1-step mirror or daylight stance; "
    "Scene 2 (flow_mode 'frame_relay', recommended_flow_seconds 5, target_playback_sec 5.0, voiceover_vi 9-11 spoken Vietnamese words): Seamless continuation tilting gently 30 degrees to show fabric drape (NEVER 360-degree spin when only front garment image exists), framing subject slightly left so right-side V2 PiP real fabric & size-chart close-up stays unobstructed; "
    "Scene 3 (flow_mode 'scene_break', recommended_flow_seconds 5, target_playback_sec 5.0, voiceover_vi 9-11 spoken Vietnamese words): Deliberate styling cut keeping the hero garment while swapping outer layer/accessories into a second cross-brand daily look; "
    "Scene 4 (flow_mode 'frame_relay', recommended_flow_seconds 5, target_playback_sec 3.0, voiceover_vi 7-9 spoken Vietnamese words): Seamless full-body closing with 1 honest sizing/stretch tip to prevent returns and a subtle downward cue toward the product tag."
)


def _build_storyboard_prompt_context(
    *,
    aspect: str,
    project: dict[str, Any],
    compiled_plan: dict[str, Any],
    silent_mode: bool = False,
    existing_episodes: str = "",
) -> tuple[str, str, str, str, str, str]:
    anchor_summary = "\n".join(
        f"- @{ing['tag']} ({ing['name']}, {ing['kind']}): {ing.get('anchor_prompt') or '; '.join(ing.get('facts') or [])}"
        for ing in compiled_plan.get("ingredients") or []
    )
    style_hint = str(project.get("visual_style_prompt") or "").strip()
    flow_instructions = str(project.get("flow_instructions") or "").strip()
    aspect_desc = "vertical 9:16" if aspect == "9:16" else ("square 1:1" if aspect == "1:1" else "horizontal 16:9")
    ep_block = (
        f"Existing Episodes (DO NOT repeat setting, cleaning order, or target clean outcome):\n{existing_episodes}\n"
        if existing_episodes
        else ""
    )
    is_shopee_kol = not silent_mode and str(project.get("template_id") or "") == "shopee_ai_kol"
    voice_rule = (
        "3. SILENT NO-SPEECH ASMR MODE: voiceover_vi MUST ALWAYS BE \"\" (empty string). No human talking, narration, or dialogue. "
        f"{_SILENT_TIMELAPSE_BOOKEND_RULE} Choose a fresh setting, shuffled cleaning sequence, and distinct target goal vs Existing Episodes."
        if silent_mode
        else (
            f"3. voiceover_vi: natural spoken Vietnamese without banned absolute claims. {_SHOPEE_AI_KOL_RULE}"
            if is_shopee_kol
            else "3. voiceover_vi: concise natural spoken Vietnamese (10-18 words per scene, fits cleanly inside 4-8 seconds)."
        )
    )
    return aspect_desc, style_hint, flow_instructions, anchor_summary, ep_block, voice_rule


def _compile_llm_flow_slots(
    *,
    idea: str,
    scene_count: int,
    aspect: str,
    project: dict[str, Any],
    compiled_plan: dict[str, Any],
    silent_mode: bool = False,
    existing_episodes: str = "",
) -> list[dict[str, Any]] | None:
    if not _has_configured_llm():
        return None

    aspect_desc, style_hint, flow_instructions, anchor_summary, ep_block, voice_rule = (
        _build_storyboard_prompt_context(
            aspect=aspect,
            project=project,
            compiled_plan=compiled_plan,
            silent_mode=silent_mode,
            existing_episodes=existing_episodes,
        )
    )

    prompt = (
        f"You are an expert Vietnamese video director and Google Flow (Veo) prompt engineer.\n"
        f"Create a cohesive {scene_count}-scene video storyboard for this idea:\n"
        f"Idea: {idea}\n"
        f"Project Template: {project.get('name', '')} | Aspect: {aspect_desc}\n"
        f"Visual Style: {style_hint or 'Photorealistic, natural lighting, cinematic depth'}\n"
        f"Project Instructions: {flow_instructions or 'Use Visual Style & Locked Ingredients'}\n"
        f"{ep_block}"
        f"Locked Ingredients:\n{anchor_summary or '- None specified'}\n\n"
        f"Rules:\n"
        f"1. Output ONLY a valid JSON array with exactly {scene_count} objects.\n"
        f"2. Each object must have keys: title_vi, voiceover_vi, flow_mode, camera_motion, target_speed, target_playback_sec, recommended_flow_seconds, veo_prompt_en.\n"
        f"{voice_rule}\n"
        f"4. flow_mode: 'ingredients' for scene 1 or new location shifts; 'frame_relay' when the next shot seamlessly continues from the previous clip's final frame (Google Flow Frames-to-Video); 'scene_break' only for deliberate chapter jumps.\n"
        f"5. veo_prompt_en: Assume Google Flow Project Instructions already lock the global visual style and each @tag's identity, and Google Flow Ingredients are named identically to each tag (max 3 @tag refs per scene). Reference active ingredients directly by their exact @<tag> token (e.g. @nha_hoang), focus veo_prompt_en concisely on shot framing, subject action, camera motion, and lighting without repeating full biographies, specify zero speech / physical SFX only in silent ASMR mode, and end with 'no text, no subtitles, no watermarks'.\n"
    )
    try:
        raw = llm_service._generate_response(prompt=prompt, request_timeout=45.0, max_retries=1)
    except Exception:
        return None
    return _extract_json_array(raw)


_SCENE_COUNT_RE = re.compile(r"\b(\d{1,2})\s*(?:canh|scene|shots?|clip|doan)\b", re.IGNORECASE)


def _extract_json_object(raw_text: str) -> dict[str, Any] | None:
    text = str(raw_text or "").strip()
    if not text or text.startswith("Error:"):
        return None
    fenced = _FENCED_JSON_RE.search(text)
    if fenced:
        text = fenced.group(1).strip()
    start = text.find("{")
    end = text.rfind("}")
    if start < 0 or end <= start:
        return None
    try:
        parsed = json.loads(text[start : end + 1])
    except ValueError:
        return None
    return parsed if isinstance(parsed, dict) else None


def reserve_slot_take_path(
    inbox_dir: Path, slot_index: int, suffix_tag: str = "clip", ext: str = ".mp4"
) -> Path:
    """Return a deterministic S0k_takeNN_<tag><ext> path inside inbox_dir without overwriting existing takes."""
    idx = max(1, min(99, int(slot_index or 1)))
    inbox_dir.mkdir(parents=True, exist_ok=True)
    # Hydrate R2 inbox entries on cold disk so take numbering never collides.
    try:
        _hydrate_inbox_from_r2(inbox_dir.parent.name, inbox_dir)
    except Exception:
        pass
    existing_count = 0
    for item in inbox_dir.iterdir():
        if not item.is_file():
            continue
        parsed = parse_flow_filename(item.name)
        if parsed and parsed["kind"] == "slot" and int(parsed["slot_index"]) == idx:
            existing_count += 1
    take_num = existing_count + 1
    clean_tag = re.sub(r"[^A-Za-z0-9_-]+", "_", fold_vi_ascii(suffix_tag)).strip("._-")[:28] or "clip"
    clean_ext = ext if ext.startswith(".") else f".{ext}"
    return (inbox_dir / f"S{idx:02d}_take{take_num:02d}_{clean_tag}{clean_ext}").resolve()


def _deterministic_flow_slots(
    *,
    idea: str,
    scene_count: int,
    aspect: str,
    project: dict[str, Any],
    compiled_plan: dict[str, Any],
    silent_mode: bool = False,
) -> list[dict[str, Any]]:
    clean_idea = str(idea or "").strip() or str(project.get("name") or "Video ngắn mới")
    lines = [
        line.strip()
        for line in re.split(r"(?<=[.!?\n])\s+|\n+", clean_idea)
        if line.strip()
    ]

    tpl = str(project.get("template_id") or "")
    ingredients = compiled_plan.get("ingredients") or []
    visual_tags = [str(ing["tag"]) for ing in ingredients if ing.get("tag") and ing.get("kind") != "audio"][:3]
    ref_clause = f"Ingredients: {', '.join('@' + t for t in visual_tags)}." if visual_tags else ""
    aspect_desc = "vertical 9:16" if aspect == "9:16" else ("square 1:1" if aspect == "1:1" else "horizontal 16:9")

    timelapse_beats = [
        ("Hồi 1: Macro nhát dọn đầu tiên (Action Hook 0s)", "Vào thẳng giữa động tác (in media res) ngay 0.0s trên vật điểm nhấn bẩn/bám rêu: dụng cụ đang chạm bề mặt, cạo hoặc xịt tia nước bóc vệt sáng sạch kèm ASMR cận mic."),
        ("Hồi 2.1: Góc rộng vào dọn thô ngay 0-25%", "Cắt thẳng sang góc rộng vừa (3-4m) khóa chân máy nhưng thợ đã vào dọn thô ngay từ frame đầu (không đứng tĩnh), kéo bỏ cỏ rác/dây leo lộ bề mặt gốc."),
        ("Hồi 2.2: Xịt bọt & cao áp mở vệt sạch 25-50%", "Tua nhanh khóa chân máy phủ bọt và xịt áp lực cao cắt đường ranh sạch rõ rệt ngang bề mặt chính kèm ASMR tia nước."),
        ("Hồi 2.3: Cận cảnh xịt rửa chi tiết 1.0x (ASMR Interrupt)", "Đổi góc cận cảnh tốc độ thực 1.0x xịt bọt và xả nước cuốn sạch đúng món đồ điểm nhấn ở cảnh 1 để cắt mỏi mắt giữa video."),
        ("Hồi 2.4: Góc rộng phục chế bề mặt 50-75%", "Quay lại đúng góc rộng chân máy khóa để hoàn tất làm sạch, chà sáng và phục chế toàn bộ bề mặt."),
        ("Hồi 2.5: Hoàn thiện bày trí & lên đèn ấm 75-100%", "Tua nhanh sắp đặt lại không gian hoàn thiện và thắp sáng hệ đèn vàng ấm đạt 100%."),
        ("Hồi 3A: Macro soi chi tiết nhỏ sạch bóng", "Quay chậm cận cảnh macro đối xứng cảnh 1, soi lại từng món đồ nhỏ và bề mặt nay đã sạch bóng sắc nét."),
        ("Hồi 3B: Toàn cảnh ánh đèn ấm & vòng lặp", "Trở lại đúng góc rộng khóa chân máy khớp cảnh 2 dưới ánh đèn vàng ấm lúc chạng vạng, cắt gọn không fade đen để lặp mượt."),
    ]
    compact_timelapse_beats = [
        ("Hiện trạng ban đầu", "Khung cảnh lúc đầu còn ngổn ngang và cần được cải tạo lại toàn bộ."),
        ("Thu dọn bề mặt", "Bắt đầu thu gom vật dụng thừa, quét dọn sạch sẽ để lộ không gian gốc."),
        ("Làm sạch chi tiết", "Xử lý kỹ từng mảng tường, sàn và góc khuất cho gọn gàng."),
        ("Sắp xếp kết cấu", "Bố trí lại các chi tiết chính theo đúng vị trí cân đối và thoáng sáng."),
        ("Hoàn thiện ánh sáng", "Ánh sáng tự nhiên lan tỏa làm nổi bật không gian sạch sẽ hẳn lên."),
        ("Thành quả lột xác", "Góc nhìn hoàn chỉnh sau khi lột xác hoàn toàn từ bước đầu tới cuối."),
    ]
    short_subj = " ".join(lines[0].split()[:4])
    shopee_kol_beats = [
        ("Hook số đo & lên dáng", f"Dáng mình mặc {short_subj} lên gọn hẳn."),
        ("Đối chiếu chất vải thật", "Cận chất vải và đường may thật đứng phom đẹp."),
        ("Biến tấu cách phối 2", "Giữ món chính đổi nhẹ phụ kiện ra set mới."),
        ("Lưu ý chọn size & thẻ mua", "Eo ít giãn, xem kỹ bảng size bên dưới."),
    ]
    koc_beats = [
        ("Mở đầu giữ chân", f"Nhìn thực tế điều bất ngờ ngay ở giây đầu tiên về {lines[0]}."),
        ("Nêu vấn đề", "Trước đây phần này rất dễ gặp bất tiện nếu chọn sai giải pháp."),
        ("Cận cảnh trải nghiệm", "Cầm trực tiếp trên tay, chi tiết hoàn thiện gọn và chắc chắn."),
        ("Kiểm chứng thực tế", "Thử ngay trong tình huống sử dụng hằng ngày để thấy rõ khác biệt."),
        ("Điểm nổi bật", "Từng thao tác mượt, tiện gọn và giữ được vẻ tự nhiên."),
        ("Tổng kết gợi ý", "Một lựa chọn đáng cân nhắc nếu bạn đang cần giải pháp gọn gàng."),
    ]
    generic_beats = [
        ("Mở đầu ấn tượng", f"Khoảnh khắc mở đầu nổi bật giới thiệu chủ đề {lines[0]}."),
        ("Bối cảnh chi tiết", "Tiến lại gần quan sát rõ bối cảnh, nhân vật và chuyển động chính."),
        ("Diễn biến trọng tâm", "Cao trào diễn biến tiếp nối mượt mà từ khung hình trước đó."),
        ("Cận cảnh chất liệu", "Góc cận tập trung vào chi tiết ánh sáng và biểu cảm chân thực."),
        ("Bước chuyển tiếp", "Nhịp hình chuyển tiếp liền mạch dẫn tới kết quả cuối cùng."),
        ("Khung hình kết", "Góc rộng khép lại trọn vẹn câu chuyện với cảm giác hài hòa."),
    ]
    is_shopee_kol = not silent_mode and tpl == "shopee_ai_kol"
    if tpl == "timelapse_makeover" or silent_mode:
        arc = timelapse_beats if scene_count >= 6 else compact_timelapse_beats
    elif is_shopee_kol:
        arc = shopee_kol_beats
    elif tpl == "koc_review":
        arc = koc_beats
    else:
        arc = generic_beats

    visual_ing = next(
        (ing for ing in ingredients if ing.get("kind") in {"character", "location", "product"}),
        None,
    )
    anchor_id = str(visual_ing["id"]) if visual_ing else ""
    tags = [str(ing["tag"]) for ing in ingredients if ing.get("tag")]
    use_split_macro = silent_mode and scene_count >= 6
    wide_speeds = (1.9, 1.7, 2.0, 1.85)
    wide_stage_idx = 0

    rows: list[dict[str, Any]] = []
    for i in range(scene_count):
        is_mid_macro = False
        if use_split_macro:
            is_open_macro = i == 0
            is_open_wide = False
            is_mid_macro = scene_count >= 8 and i == 3
            is_close_macro = i == scene_count - 2
            is_close_wide = i == scene_count - 1
        else:
            is_open_wide = silent_mode and i == 0
            is_open_macro = False
            is_close_macro = False
            is_close_wide = silent_mode and i == scene_count - 1 and scene_count >= 2
        is_bookend = is_open_wide or is_open_macro or is_mid_macro or is_close_macro or is_close_wide

        if len(lines) >= scene_count:
            action_text = lines[i]
            title_vi = action_text[:60] if silent_mode else f"Cảnh {i + 1}"
            vo = "" if silent_mode else action_text
        elif len(lines) > 1 and i < len(lines):
            action_text = lines[i]
            title_vi = arc[min(i, len(arc) - 1)][0]
            vo = "" if silent_mode else action_text
        else:
            if is_open_macro:
                tmpl_title, tmpl_action = arc[0]
                action_text = f"{tmpl_action} Chủ thể: {lines[0]}."
            elif is_open_wide:
                tmpl_title = "Hồi 1B: Toàn cảnh hoang tàn nhất (Scale Shock)" if use_split_macro else "Hồi 1: Hiện trạng chậm & chi tiết 1.0x"
                action_text = (
                    f"Cắt nhanh sang toàn cảnh góc rộng hoang tàn và bẩn nhất của {lines[0]}, tiếng gió gắt và lá khô lay mạnh để chốt quy mô."
                    if use_split_macro
                    else f"Quay chậm chân máy tĩnh hiện trạng ban đầu kèm soi cận các chi tiết nhỏ xuống cấp của {lines[0]}, chưa có ai đụng tới, tiếng gió và côn trùng."
                )
            elif is_close_macro:
                tmpl_title, tmpl_action = arc[-2]
                action_text = f"{tmpl_action} Chủ thể: {lines[0]}."
            elif is_close_wide:
                tmpl_title = "Hồi 3B: Toàn cảnh kết & Loop" if use_split_macro else "Hồi 3: Cận chi tiết & Thành quả 1.0x"
                action_text = (
                    f"Khớp chính xác góc rộng chân máy tĩnh ở nhịp 1.0x khoe thành quả sạch đẹp của {lines[0]} lúc hoàng hôn ấm, cắt gọn để loop mượt về đầu."
                    if use_split_macro
                    else f"Quay chậm 1.0x soi cận các chi tiết nhỏ sạch bóng rồi khớp góc rộng thành quả hoàn chỉnh của {lines[0]}, nắng ấm và tiếng chim hót."
                )
            else:
                beat_idx = min(i, len(arc) - 1)
                tmpl_title, tmpl_action = arc[beat_idx]
                action_text = tmpl_action
            title_vi = tmpl_title if scene_count <= len(arc) else f"{tmpl_title} {i + 1}"
            vo = "" if silent_mode else action_text

        target_playback_sec: float | None = None
        if silent_mode and use_split_macro:
            if is_open_macro:
                target_speed: float | None = 1.0
                rec_sec: int | None = 5
                target_playback_sec = 1.8
            elif is_mid_macro:
                target_speed = 1.0
                rec_sec = 5
                target_playback_sec = 2.5
            elif is_close_macro:
                target_speed = 0.95
                rec_sec = 5
                target_playback_sec = 2.0
            elif is_close_wide:
                target_speed = 1.0
                rec_sec = 5
                target_playback_sec = 3.1
            else:
                target_speed = (
                    wide_speeds[wide_stage_idx] if wide_stage_idx < len(wide_speeds) else 1.85
                )
                wide_stage_idx += 1
                rec_sec = 8
        elif silent_mode:
            target_speed = 1.0 if is_bookend else 1.6
            rec_sec = 5 if is_bookend else 8
        elif is_shopee_kol:
            target_speed = None
            rec_sec = 5
            target_playback_sec = (3.0, 5.0, 5.0, 3.0)[i] if scene_count == 4 and i < 4 else (3.0 if i in (0, scene_count - 1) else 5.0)
        else:
            target_speed = None
            rec_sec = None

        if i == 0:
            flow_mode = "ingredients"
        elif use_split_macro and (
            i == 1
            or is_mid_macro
            or (scene_count >= 8 and i == 4)
            or is_close_macro
            or is_close_wide
        ):
            flow_mode = "scene_break"
        elif is_shopee_kol and scene_count >= 4 and i == 2:
            flow_mode = "scene_break"
        else:
            flow_mode = "frame_relay"

        if is_open_macro or is_mid_macro:
            motion = "macro close-up first stroke" if use_split_macro else "ultra-slow macro close-up glide"
        elif is_close_macro:
            motion = "ultra-slow macro close-up glide"
        elif is_bookend:
            motion = "static locked tripod"
        elif silent_mode:
            motion = "static locked tripod hyper-timelapse"
        elif is_shopee_kol:
            shopee_motions = (
                "gentle full-body 1-step stance",
                "subtle 30-degree drape angle, left-third framing for PiP, no 360 spin",
                "medium full-outfit second cross-brand styling",
                "natural full-body stance with subtle downward tag cue",
            )
            motion = shopee_motions[min(i, len(shopee_motions) - 1)]
        else:
            motion = _CAMERA_MOTIONS[i % len(_CAMERA_MOTIONS)]

        if silent_mode:
            if is_open_macro:
                continuity_clause = (
                    "Act 1 Action-First Cold Open at 1.0x speed starting in-media-res at frame 0.0s with the tool already touching the dirty/mossy surface (zero introductory pause, zero dissolve), shallow depth of field inspecting 2-3 small weathered, rusty, or mossy objects while peeling or pressure-washing a clean bright stripe, amplified close-mic ASMR SFX at full volume from 0.0s, zero talking."
                )
            elif is_mid_macro:
                continuity_clause = (
                    "Act 2 Mid-Video Macro ASMR Pattern Interrupt at 1.0x real-time speed focusing tightly on the Scene 1 small items being scrubbed with thick white active foam and rinsed sparkling clean by crisp water spray, amplified close-mic foam and rushing water SFX only, zero talking."
                )
            elif is_open_wide:
                continuity_clause = (
                    "Act 1 Slow Opening on locked static tripod with unhurried close-up inspection of small weathered items at 1.0x speed, untouched scene, pure ambient nature audio, zero talking."
                )
            elif is_close_macro:
                continuity_clause = (
                    "Act 3A Slow Macro Close-Up glide at 0.95x speed matching Act 1A items, inspecting those exact small objects and surfaces now spotless, gleaming, and freshly restored in warm lighting, subtle close ASMR SFX only, zero talking."
                )
            elif is_close_wide:
                continuity_clause = (
                    "Act 3B Final Wide Reveal matching exact Scene 2 locked tripod framing at 1.0x speed, spotless finished makeover in warm golden dusk light, peaceful bird and breeze sounds, hard cut ready for seamless loop, zero talking."
                    if use_split_macro
                    else "Act 3 Slow Final Reveal inspecting restored small details and matching opening locked tripod framing at 1.0x speed, spotless clean result, calm ambient bird and breeze sounds, zero talking."
                )
            else:
                continuity_clause = "Act 2 Locked static tripod Hyper-Timelapse moving continuously from start frame (0%) to clean stage completion (100%) across full clip without cuts, fast worker motion blur, physical cleaning tool SFX only, zero talking."
        else:
            continuity_clause = (
                "Establishing key shot anchoring consistent subject identity and setting geometry."
                if flow_mode == "ingredients"
                else "Seamlessly continuing from the previous shot final frame with identical subject identity, lighting, and environment geometry."
            )
        veo_parts = [
            f"Shot {i + 1} of {scene_count} ({title_vi}), {aspect_desc}.",
            continuity_clause,
            ref_clause,
            f"Action beat: {fold_vi_ascii(action_text)}.",
            f"Camera movement: {motion}.",
            "Photorealistic motion, coherent physics, no text, no subtitles, no watermarks.",
        ]
        row: dict[str, Any] = {
            "slot_index": i + 1,
            "title_vi": title_vi,
            "voiceover_vi": vo,
            "flow_mode": flow_mode,
            "camera_motion": motion,
            "anchor_ingredient_id": anchor_id,
            "ingredient_tags": tags,
            "veo_prompt_en": " ".join(part for part in veo_parts if part),
        }
        if target_speed is not None:
            row["target_speed"] = target_speed
        if target_playback_sec is not None:
            row["target_playback_sec"] = target_playback_sec
        if rec_sec is not None:
            row["recommended_flow_seconds"] = rec_sec
        rows.append(row)
    return rows


def _synthesize_or_estimate_beat(
    text: str,
    voice_name: str,
    voice_rate: float,
    media_dir: Path,
    *,
    allow_synth: bool,
    timeline_id: str = "",
) -> tuple[str, float, bool]:
    clean = str(text or "").strip()
    if not clean:
        return "", 4.0, False
    if allow_synth:
        try:
            fname, dur = timeline_store._synth_one_tts_clip(
                clean, voice_name, voice_rate, media_dir, timeline_id=timeline_id
            )
            return fname, dur, True
        except Exception:
            pass
    est = round(max(2.6, min(14.0, len(clean.split()) * 0.42)), 2)
    return "", est, False


def build_flow_project_instructions(
    project: dict[str, Any],
    ingredients: list[dict[str, Any]],
    *,
    aspect: str = "9:16",
    resolution: str = "1080p",
) -> str:
    """Compile Google Flow Project Instructions (format, global style, custom rules, exact @tag lock)."""
    aspect_desc = (
        "Vertical 9:16"
        if aspect == "9:16"
        else ("Square 1:1" if aspect == "1:1" else "Horizontal 16:9")
    )
    res_label = str(resolution or project.get("resolution") or "1080p").upper()
    proj_name = str(project.get("name") or "Studio Project").strip()
    desc = str(project.get("description") or "").strip()
    style = (
        str(project.get("visual_style_prompt") or "").strip()
        or "Photorealistic cinematic video, natural lighting, consistent geometry across shots"
    )
    extra_rules = str(project.get("flow_instructions") or "").strip()

    lines = [
        "[PROJECT FORMAT]",
        f"- Project: {proj_name}",
        f"- Output Format: {aspect_desc}, {res_label}",
    ]
    if desc:
        lines.append(f"- Premise: {desc}")

    lines.extend(
        [
            "",
            "[VISUAL STYLE & GLOBAL RULES]",
            f"- Visual Style: {style}",
            "- Continuity: Maintain coherent physics, consistent camera geometry on matched angles, and smooth lighting progression across sequential shots.",
            "- Clean Frame: No on-screen text, no subtitles, no watermarks, no logos.",
        ]
    )
    if extra_rules:
        lines.append(f"- Custom Instructions: {extra_rules}")

    visual_ings = [
        ing
        for ing in (ingredients or [])
        if isinstance(ing, dict) and ing.get("tag") and ing.get("kind") != "audio"
    ]
    if visual_ings:
        lines.extend(
            [
                "",
                "[LOCKED INGREDIENTS - MATCH EXACT NAME IN GOOGLE FLOW]",
            ]
        )
        for ing in visual_ings:
            detail = str(ing.get("anchor_prompt") or "").strip()
            facts = "; ".join(str(f).strip() for f in (ing.get("facts") or []) if str(f).strip())
            merged_detail = f"{detail} ({facts})" if (detail and facts) else (detail or facts or ing.get("name", ""))
            lines.append(
                f"- @{ing['tag']} (Flow Ingredient name: {ing['tag']} | {ing.get('kind', 'asset')} - {ing.get('name', '')}): {merged_detail}"
            )
        lines.append(
            "- Always match every @tag token in scene prompts to the Google Flow Ingredient with that exact same name and keep its appearance locked across shots."
        )

    return "\n".join(lines)


def write_flow_shotlist_markdown(tl: dict[str, Any], inbox_dir: Path) -> Path:
    """Write an offline human-friendly SHOTLIST.md inside the timeline's Flow Inbox."""
    inbox_dir.mkdir(parents=True, exist_ok=True)
    proj_payload = project_store.list_projects_payload()
    proj = next((p for p in proj_payload["projects"] if p["id"] == tl.get("project_id")), None)
    if proj is None:
        proj = proj_payload["projects"][0]
    resolved_ids = set(_resolve_flow_ingredient_ids(tl, proj))
    slot_tags = {
        str(tag).strip().lower()
        for s in (tl.get("flow_slots") or [])
        if isinstance(s, dict)
        for tag in (s.get("ingredient_tags") or [])
        if str(tag).strip()
    }
    all_ings = project_store.list_ingredients(project_id=proj["id"], include_global=True)
    active_ings = [
        ing
        for ing in all_ings
        if ing["id"] in resolved_ids or str(ing.get("tag") or "").lower() in slot_tags
    ]
    instructions_block = build_flow_project_instructions(
        proj,
        active_ings,
        aspect=str(tl.get("aspect") or "9:16"),
        resolution=str(tl.get("resolution") or proj.get("resolution") or "1080p"),
    )

    slots = tl.get("flow_slots") or []
    lines = [
        f"# Google Flow Shotlist - {tl.get('name', 'Timeline')}",
        "",
        f"- Timeline ID: `{tl.get('id', '')}`",
        f"- Tỷ lệ khung hình: `{tl.get('aspect', '9:16')}`",
        f"- Ý tưởng: {tl.get('flow_idea') or '(chưa nhập)'}",
        "",
        "## Google Flow Project Instructions",
        "```text",
        instructions_block,
        "```",
    ]
    visual_ings = [ing for ing in active_ings if ing.get("tag") and ing.get("kind") != "audio"]
    if visual_ings:
        lines.extend(["", "## Tên Ingredient đặt trùng trên Google Flow"])
        for ing in visual_ings:
            lines.append(f"- `{ing['tag']}` -> gọi `@{ing['tag']}` ({ing.get('name', '')})")

    lines.extend(
        [
            "",
            "## Quy tắc đặt tên tệp khi lưu vào thư mục này",
            "- Đánh số đầu tên tệp: `S01_...mp4`, `01.mp4`, `scene_02.mp4`, ...",
            "- Nhiều clip nối tiếp cho cùng 1 câu: `S02a.mp4`, `S02b.mp4`",
            "- Nhiều bản nháp cùng cảnh: đặt đuôi `_final` hoặc `_chon` cho bản muốn chọn (ví dụ `S02_final.mp4`)",
            "- Nhạc nền riêng cho chuỗi này: `bgm_nhac_nen.mp3`",
            "",
            "| # | Tên tệp gợi ý | Chế độ Google Flow | Thời lượng / Tốc độ | Trạng thái | Lời thoại (VI) | Prompt Veo (EN) |",
            "|---|---|---|---|---|---|---|",
        ]
    )
    for slot in slots:
        base_len = (
            "8s + Extend"
            if slot.get("extend_needed")
            else f"{int(slot.get('recommended_flow_seconds') or 5)}s"
        )
        spd = slot.get("target_speed")
        flow_len = f"{base_len} · {float(spd):.2g}x" if spd is not None else base_len
        mode_lbl = (
            "Ingredients to Video"
            if slot.get("flow_mode") == "ingredients"
            else ("Cắt cảnh mới" if slot.get("flow_mode") == "scene_break" else "Frames to Video (End-Frame)")
        )
        vo = str(slot.get("voiceover_vi") or "").replace("|", "/").replace("\n", " ") or "(Không thoại)"
        prompt = str(slot.get("veo_prompt_en") or "").replace("|", "/").replace("\n", " ")
        lines.append(
            f"| S{int(slot['slot_index']):02d} | `{slot.get('slug_filename', '')}` | {mode_lbl} | {flow_len} | "
            f"{slot.get('status', 'missing')} | {vo} | {prompt} |"
        )
    dest = inbox_dir / "SHOTLIST.md"
    dest.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return dest


def _resolve_flow_ingredient_ids(
    tl: dict[str, Any], proj: dict[str, Any], explicit_ids: list[str] | None = None
) -> list[str]:
    if explicit_ids:
        return timeline_store._sanitize_id_list(explicit_ids)
    if isinstance(tl.get("flow_ingredient_ids"), list):
        return list(tl["flow_ingredient_ids"])
    return list(proj.get("pinned_ingredient_ids") or [])


def generate_flow_storyboard(
    timeline_id: str,
    *,
    idea: str = "",
    scene_count: int = 6,
    voice_name: str = "",
    voice_rate: float | None = None,
    ingredient_ids: list[str] | None = None,
    slots_override: list[dict[str, Any]] | None = None,
    auto_synthesize_tts: bool = True,
    use_llm: bool = True,
) -> dict[str, Any]:
    """Compile an idea or agent-authored scenes into Google Flow slots + measured Vietnamese TTS beats."""
    with timeline_store._timeline_lock(timeline_id):
        tl = timeline_store._read_timeline_locked(timeline_id)

    proj_payload = project_store.list_projects_payload()
    proj = next((p for p in proj_payload["projects"] if p["id"] == tl["project_id"]), None)
    if proj is None:
        proj = proj_payload["projects"][0]
    proj_defaults = proj.get("default_params") or {}

    raw_sc = int(scene_count or 0)
    count = max(1, min(80, raw_sc if raw_sc > 0 else 6))
    clean_idea = str(idea or tl.get("flow_idea") or "").strip()
    resolved_ing_ids = _resolve_flow_ingredient_ids(tl, proj, ingredient_ids)
    eff_generator = str(tl.get("flow_generator") or proj.get("default_video_generator") or "manual").strip().lower()
    is_puppet_mode = eff_generator == "puppet_2d"
    all_proj_ings = project_store.list_ingredients(project_id=proj["id"], include_global=True)
    compiled = project_store.compile_project_plan(
        proj["id"],
        video_subject=(clean_idea[:300] if clean_idea else "") or tl.get("name") or proj["name"],
        video_script=clean_idea[:20000],
        ingredient_ids=resolved_ing_ids,
        amount=min(20, count),
    )

    silent_mode = _is_silent_voice_project(proj, compiled, voice_name)
    existing_episodes = _list_existing_project_episodes(proj["id"], exclude_timeline_id=timeline_id)
    use_voice = (
        ""
        if silent_mode
        else (
            str(voice_name or "").strip()
            or str(compiled.get("suggested_voice_name") or "").strip()
            or str(tl.get("flow_voice_name") or "").strip()
            or str(proj_defaults.get("voice_name") or "vi-VN-HoaiMyNeural-Female")
        )
    )
    use_rate = float(
        voice_rate
        if voice_rate is not None
        else (compiled.get("suggested_voice_rate") or proj_defaults.get("voice_rate") or 1.0)
    )

    raw_rows: list[dict[str, Any]] | None = None
    if isinstance(slots_override, list) and slots_override:
        raw_rows = [copy.deepcopy(item) for item in slots_override if isinstance(item, dict)]
    if raw_rows is None and is_puppet_mode and clean_idea:
        target_for_stage = raw_sc if raw_sc > 0 else None
        stage_ings = [*(all_proj_ings or []), *(compiled.get("ingredients") or [])]
        raw_rows = stage_compiler.compile_story_to_stage_slots(
            clean_idea,
            stage_ings,
            target_scene_count=target_for_stage,
            use_llm=use_llm,
        )
        if not raw_rows:
            raw_rows = None
    if raw_rows is None:
        raw_rows = _compile_llm_flow_slots(
            idea=clean_idea,
            scene_count=count,
            aspect=tl["aspect"],
            project=proj,
            compiled_plan=compiled,
            silent_mode=silent_mode,
            existing_episodes=existing_episodes,
        )
    if raw_rows is None:
        raw_rows = _deterministic_flow_slots(
            idea=clean_idea,
            scene_count=count,
            aspect=tl["aspect"],
            project=proj,
            compiled_plan=compiled,
            silent_mode=silent_mode,
        )

    visual_ing = next(
        (
            ing
            for ing in (compiled.get("ingredients") or [])
            if ing.get("kind") in {"character", "location", "product"}
        ),
        None,
    )
    default_anchor_id = str(visual_ing["id"]) if visual_ing else ""
    default_tags = [str(ing["tag"]) for ing in (compiled.get("ingredients") or []) if ing.get("tag")]
    ings_by_id, ings_by_tag = _index_ingredients([*(all_proj_ings or []), *(compiled.get("ingredients") or [])])

    media_dir = (continuity.timeline_dir(timeline_id) / "media").resolve()
    media_dir.mkdir(parents=True, exist_ok=True)
    inbox_dir = flow_inbox_dir(timeline_id, create=True)

    built_slots: list[dict[str, Any]] = []
    existing_pos_by_idx = {
        int(s["slot_index"]): (s.get("node_x"), s.get("node_y"))
        for s in (tl.get("flow_slots") or [])
        if isinstance(s, dict) and s.get("slot_index") is not None
    }
    new_a1: list[dict[str, Any]] = []
    new_t1: list[dict[str, Any]] = []
    cursor = 0.0
    can_synth = bool(auto_synthesize_tts)

    for idx, raw_row in enumerate(raw_rows):
        slot_index = idx + 1
        try:
            slot_index = max(1, min(99, int(raw_row.get("slot_index") or (idx + 1))))
        except (TypeError, ValueError):
            slot_index = idx + 1

        title_vi = str(raw_row.get("title_vi") or f"Cảnh {slot_index}").strip()[:100]
        raw_stage_lines = raw_row.get("stage_lines")
        has_multi_stage_lines = isinstance(raw_stage_lines, list) and len(raw_stage_lines) > 0
        vo = str(raw_row.get("voiceover_vi") or "").strip()[:4000]
        flow_mode = str(
            raw_row.get("flow_mode") or ("ingredients" if slot_index == 1 else "frame_relay")
        ).strip().lower()
        if flow_mode not in timeline_store.VALID_FLOW_MODES:
            flow_mode = "ingredients" if slot_index == 1 else "frame_relay"

        slug_hint = str(raw_row.get("slug_filename") or "").strip()
        slug_filename = slugify_vi_filename(slot_index, title_vi or slug_hint or f"canh_{slot_index}")
        if slug_hint and continuity._SAFE_ID_RE.match(slug_hint) and slug_hint.lower().endswith(".mp4"):
            slug_filename = slug_hint[:64]

        if is_puppet_mode and has_multi_stage_lines:
            # Multi-speaker 2D scenes synthesize & mix per-character voices when rendering the slot.
            slot_voice, slot_rate = use_voice, use_rate
            est_sec = max(
                2.5,
                sum(
                    max(1.2, len(str(ln.get("text") or "").split()) * 0.42) + 0.18
                    for ln in (raw_stage_lines or [])
                    if isinstance(ln, dict) and str(ln.get("text") or "").strip()
                ),
            )
            audio_file, beat_dur = "", round(est_sec, 2)
        elif vo:
            slot_voice, slot_rate = (
                ("", use_rate)
                if silent_mode
                else _resolve_slot_voice(
                    raw_row,
                    ings_by_id,
                    ings_by_tag,
                    fallback_voice=use_voice or "vi-VN-HoaiMyNeural-Female",
                    fallback_rate=use_rate,
                )
            )
            audio_file, beat_dur, synth_ok = _synthesize_or_estimate_beat(
                vo,
                slot_voice or "vi-VN-HoaiMyNeural-Female",
                slot_rate,
                media_dir,
                allow_synth=can_synth,
                timeline_id=timeline_id,
            )
            if can_synth and not synth_ok:
                # Trip circuit breaker on first TTS failure so offline environments don't stall on every slot.
                can_synth = False
        else:
            slot_voice, slot_rate = "", use_rate
            audio_file, beat_dur = "", 0.0

        slot_anchor_id = str(raw_row.get("anchor_ingredient_id") or "").strip()
        if not slot_anchor_id and isinstance(raw_row.get("ingredient_tags"), list):
            for raw_tag in raw_row["ingredient_tags"]:
                cand = ings_by_tag.get(str(raw_tag or "").strip().lstrip("@").lower())
                if cand and cand.get("kind") == "character":
                    slot_anchor_id = str(cand["id"])
                    break
            if not slot_anchor_id:
                for raw_tag in raw_row["ingredient_tags"]:
                    cand = ings_by_tag.get(str(raw_tag or "").strip().lstrip("@").lower())
                    if cand and cand.get("kind") != "audio":
                        slot_anchor_id = str(cand["id"])
                        break
        if not slot_anchor_id:
            slot_anchor_id = default_anchor_id

        raw_speed = raw_row.get("target_speed")
        try:
            speed_hint = float(raw_speed) if raw_speed is not None and str(raw_speed).strip() != "" else None
        except (TypeError, ValueError):
            speed_hint = None

        raw_rec = raw_row.get("recommended_flow_seconds")
        try:
            rec_sec = max(5, min(180, int(raw_rec))) if raw_rec is not None else None
        except (TypeError, ValueError):
            rec_sec = None
        if rec_sec is None:
            if is_puppet_mode:
                rec_sec = max(5, min(180, int(round(beat_dur))))
            elif not vo and speed_hint is not None and speed_hint >= 1.4:
                rec_sec = 8
            else:
                rec_sec = 5 if beat_dur <= 4.6 else 8
        extend_needed = False if is_puppet_mode else (beat_dur > 7.8)

        prev_x, prev_y = existing_pos_by_idx.get(slot_index, (None, None))
        slot_obj = timeline_store._normalize_flow_slot(
            {
                "id": f"flow_s{slot_index:02d}",
                "slot_index": slot_index,
                "title_vi": title_vi,
                "slug_filename": slug_filename,
                "voiceover_vi": vo,
                "voice_name": str(raw_row.get("voice_name") or "").strip()[:128],
                "voice_rate": raw_row.get("voice_rate"),
                "veo_prompt_en": str(raw_row.get("veo_prompt_en") or "").strip()[:2000],
                "flow_mode": flow_mode,
                "camera_motion": str(raw_row.get("camera_motion") or _CAMERA_MOTIONS[idx % len(_CAMERA_MOTIONS)]),
                "panel_motion": raw_row.get("panel_motion") if raw_row.get("panel_motion") is not None else raw_row.get("image_motion"),
                "clip_volume": raw_row.get("clip_volume"),
                "hard_cut_parts": bool(raw_row.get("hard_cut_parts", proj_defaults.get("hard_cut_image_parts", False))),
                "anchor_ingredient_id": slot_anchor_id,
                "start_asset_id": str(raw_row.get("start_asset_id") or ""),
                "end_asset_id": str(raw_row.get("end_asset_id") or ""),
                "ingredient_tags": raw_row.get("ingredient_tags") or default_tags,
                "tts_duration_sec": round(beat_dur, 2),
                "recommended_flow_seconds": rec_sec,
                "target_speed": raw_row.get("target_speed"),
                "target_playback_sec": raw_row.get("target_playback_sec"),
                "extend_needed": extend_needed,
                "stage_lines": raw_stage_lines,
                "status": "missing",
                "node_x": raw_row.get("node_x", prev_x),
                "node_y": raw_row.get("node_y", prev_y),
            },
            idx,
        )
        built_slots.append(slot_obj)

        if vo and audio_file:
            a1_id = f"a1_s{slot_index:02d}_{uuid.uuid4().hex[:6]}"
            new_a1.append(
                {
                    "id": a1_id,
                    "label": f"S{slot_index:02d} · {title_vi[:24]}",
                    "text": vo,
                    "voice_name": slot_voice,
                    "voice_rate": round(slot_rate, 2),
                    "source_type": "timeline_media",
                    "filename": audio_file,
                    "start_sec": round(cursor, 3),
                    "duration": round(beat_dur, 3),
                    "trim_start": 0.0,
                    "trim_end": round(beat_dur, 3),
                    "volume": 1.0,
                    "linked_v1_id": "",
                }
            )
            new_t1.append(
                {
                    "id": f"t1_s{slot_index:02d}_{uuid.uuid4().hex[:6]}",
                    "text": vo,
                    "start_sec": round(cursor, 3),
                    "end_sec": round(cursor + beat_dur, 3),
                    "linked_a1_id": a1_id,
                    "linked_v1_id": "",
                }
            )
            cursor += beat_dur

    with timeline_store._timeline_lock(timeline_id):
        tl = timeline_store._read_timeline_locked(timeline_id)
        tl["flow_idea"] = clean_idea
        tl["flow_voice_name"] = use_voice
        if ingredient_ids:
            tl["flow_ingredient_ids"] = list(
                compiled.get("resolved_ingredient_ids") or resolved_ing_ids
            )
        tl["flow_slots"] = built_slots
        tl["a1_clips"] = new_a1
        tl["t1_items"] = new_t1
        tl["updated_at"] = time.time()
        timeline_store._write_timeline_locked(timeline_id, tl)
        write_flow_shotlist_markdown(tl, inbox_dir)

    synced = sync_flow_inbox(
        timeline_id,
        pace_mode="smart_fit",
        auto_harmonize=True,
        auto_synthesize_tts=can_synth,
    )
    if built_slots:
        from studio.backend import web_push

        done_tl = synced.get("timeline") or tl
        web_push.notify_action_event_async(
            "flow_storyboard_tts",
            title="Đã xong phân cảnh & TTS",
            body=f"{done_tl.get('name') or 'video'} ({len(built_slots)} cảnh)",
            url=f"/?tab=projects&project={done_tl.get('project_id') or 'default'}&video={timeline_id}",
            tag=f"storyboard-{timeline_id}",
        )
    return synced


def _pick_preferred_take(candidates: list[Path], selected_name: str = "") -> Path:
    if selected_name:
        chosen = next((p for p in candidates if p.name == selected_name), None)
        if chosen is not None:
            return chosen
    preferred = [
        p
        for p in candidates
        if (parse_flow_filename(p.name) or {}).get("is_preferred_take")
    ]
    pool = preferred if preferred else candidates
    return max(pool, key=lambda p: (int(p.stat().st_mtime_ns), p.name.lower()))


def _compute_part_durations(
    parts_info: list[dict[str, Any]],
    slot_target_eff: float,
    pace_mode: str,
    target_speed: float | None = None,
    target_playback_sec: float | None = None,
    use_part_xfade: bool = True,
) -> tuple[list[tuple[float, float, float]], bool]:
    """Compute (trim_start, trim_end, speed) for one or more sub-parts inside a slot."""
    total_raw = sum(max(0.4, float(p["duration"])) for p in parts_info)
    if pace_mode == "keep_raw":
        out = [
            (0.0, round(max(0.4, float(p["duration"])), 3), 1.0)
            for p in parts_info
        ]
        return out, False

    if target_speed is not None:
        clamped_target = round(max(0.5, min(2.0, float(target_speed))), 2)
        if target_playback_sec is not None and float(target_playback_sec) >= 0.4:
            per_part_pb = float(target_playback_sec) / max(1, len(parts_info))
            out = [
                (
                    (0.0, round(max(0.4, per_part_pb), 3), 1.0)
                    if p["is_image"]
                    else (
                        0.0,
                        round(min(max(0.4, float(p["duration"])), max(0.4, per_part_pb * clamped_target)), 3),
                        clamped_target,
                    )
                )
                for p in parts_info
            ]
            return out, False
        out = [
            (
                (0.0, round(max(0.5, slot_target_eff / max(1, len(parts_info))), 3), 1.0)
                if p["is_image"]
                else (0.0, round(max(0.4, float(p["duration"])), 3), clamped_target)
            )
            for p in parts_info
        ]
        return out, False

    overlap_budget = (0.35 * max(0, len(parts_info) - 1)) if use_part_xfade else 0.0
    effective_target_sum = max(0.5 * len(parts_info), slot_target_eff + overlap_budget)
    any_short = False
    out: list[tuple[float, float, float]] = []

    for part in parts_info:
        raw_dur = max(0.4, float(part["duration"]))
        share = (raw_dur / total_raw) if total_raw > 0 else (1.0 / len(parts_info))
        part_target = max(0.45, effective_target_sum * share)
        if part["is_image"]:
            out.append((0.0, round(part_target, 3), 1.0))
        elif raw_dur >= part_target - 0.05:
            out.append((0.0, round(part_target, 3), 1.0))
        else:
            needed_speed = raw_dur / part_target
            clamped_speed = max(0.78, round(needed_speed, 2))
            if needed_speed < 0.78:
                any_short = True
            out.append((0.0, round(raw_dur, 3), clamped_speed))
    return out, any_short


def sync_flow_inbox(
    timeline_id: str,
    *,
    pace_mode: str = "smart_fit",
    auto_harmonize: bool = True,
    clip_audio_volume: float | None = None,
    auto_synthesize_tts: bool = True,
) -> dict[str, Any]:
    """Scan timelines/<id>/inbox/, match S01..SN files, extract End-Frames, and Smart-Fit assemble V1/A1/T1/A2."""
    with _get_inbox_sync_lock(timeline_id):
        return _sync_flow_inbox_locked(
            timeline_id,
            pace_mode=pace_mode,
            auto_harmonize=auto_harmonize,
            clip_audio_volume=clip_audio_volume,
            auto_synthesize_tts=auto_synthesize_tts,
        )


def _sync_flow_inbox_locked(
    timeline_id: str,
    *,
    pace_mode: str = "smart_fit",
    auto_harmonize: bool = True,
    clip_audio_volume: float | None = None,
    auto_synthesize_tts: bool = True,
) -> dict[str, Any]:
    clean_pace = "keep_raw" if str(pace_mode).strip().lower() == "keep_raw" else "smart_fit"
    inbox_dir = flow_inbox_dir(timeline_id, create=True)
    _hydrate_inbox_from_r2(timeline_id, inbox_dir)
    end_frames_dir = inbox_dir / "end_frames"
    media_files = normalize_inbox_directory(inbox_dir)

    slot_candidates: dict[int, dict[str, list[Path]]] = {}
    bgm_candidates: list[Path] = []
    unmatched_files: list[str] = []

    for fpath in media_files:
        parsed = parse_flow_filename(fpath.name)
        if parsed is None:
            unmatched_files.append(fpath.name)
            continue
        if parsed["kind"] == "bgm":
            bgm_candidates.append(fpath)
            continue
        sidx = int(parsed["slot_index"])
        part_key = str(parsed["part"] or "")
        slot_candidates.setdefault(sidx, {}).setdefault(part_key, []).append(fpath)

    with timeline_store._timeline_lock(timeline_id):
        tl = timeline_store._read_timeline_locked(timeline_id)

    slots = list(tl.get("flow_slots") or [])
    snapshot_selected_by_idx = {
        int(s["slot_index"]): str(s.get("selected_file") or "")
        for s in slots
    }
    if not slots and slot_candidates:
        max_idx = max(slot_candidates.keys())
        slots = [
            timeline_store._normalize_flow_slot(
                {
                    "slot_index": i,
                    "title_vi": f"Cảnh {i}",
                    "voiceover_vi": "",
                    "flow_mode": "ingredients" if i == 1 else "frame_relay",
                },
                i - 1,
            )
            for i in range(1, max_idx + 1)
        ]

    media_dir = (continuity.timeline_dir(timeline_id) / "media").resolve()
    media_dir.mkdir(parents=True, exist_ok=True)
    proj_payload = project_store.list_projects_payload()
    proj = next((p for p in proj_payload["projects"] if p["id"] == tl["project_id"]), None) or {}
    proj_defaults = proj.get("default_params") or {}
    ings_by_id, ings_by_tag = _index_ingredients(
        project_store.list_ingredients(project_id=str(tl.get("project_id") or ""), include_global=True)
    )
    use_voice = (
        str(tl.get("flow_voice_name") or proj_defaults.get("voice_name") or "vi-VN-HoaiMyNeural-Female").strip()
        or "vi-VN-HoaiMyNeural-Female"
    )
    use_rate = float(proj_defaults.get("voice_rate") or 1.0)

    updated_slots: list[dict[str, Any]] = []
    matched_entries: list[tuple[dict[str, Any], list[dict[str, Any]]]] = []

    for slot in slots:
        sidx = int(slot["slot_index"])
        parts_map = slot_candidates.get(sidx, {})
        all_for_slot = sorted(
            [p for plist in parts_map.values() for p in plist],
            key=lambda p: p.name.lower(),
        )
        if not all_for_slot:
            if slot.get("status") not in {"generating", "failed"}:
                slot["status"] = "missing"
                slot["status_note"] = ""
            slot["matched_files"] = []
            slot["alternate_takes"] = []
            slot["matched_duration_sec"] = 0.0
            slot["end_frame_url"] = ""
            updated_slots.append(slot)
            continue

        ordered_parts: list[Path] = []
        named_parts = sorted(k for k in parts_map.keys() if k)
        if named_parts:
            for pk in named_parts:
                ordered_parts.append(_pick_preferred_take(parts_map[pk]))
        else:
            ordered_parts.append(_pick_preferred_take(parts_map[""], str(slot.get("selected_file") or "")))

        chosen_names = [p.name for p in ordered_parts]
        chosen_set = set(chosen_names)
        alt_names = [p.name for p in all_for_slot if p.name not in chosen_set]

        probed_parts: list[dict[str, Any]] = []
        raw_total = 0.0
        for part_path in ordered_parts:
            probed = continuity.probe_media_file(part_path)
            raw_dur = 5.0 if probed["is_image"] else float(probed["duration"])
            raw_total += raw_dur
            probed_parts.append(
                {
                    "path": part_path,
                    "is_image": bool(probed["is_image"]),
                    "media_kind": probed["media_kind"],
                    "duration": raw_dur,
                }
            )

        end_png = end_frames_dir / f"S{sidx:02d}_end_frame.png"
        end_url = ""
        if extract_slot_end_frame(ordered_parts[-1], end_png):
            if r2_storage.is_r2_enabled():
                try:
                    end_key = r2_storage.build_r2_key("timeline", timeline_id, end_png.name, bucket="end_frames")
                    r2_storage.upload_file(end_png, end_key, category="timeline", entity_id=timeline_id)
                except StudioHttpError:
                    pass
            end_url = (
                f"/api/studio/timelines/media/{timeline_id}/end_frames/{end_png.name}"
                f"?v={int(end_png.stat().st_mtime)}"
            )

        slot["matched_files"] = chosen_names
        slot["selected_file"] = chosen_names[0]
        slot["alternate_takes"] = alt_names
        slot["matched_duration_sec"] = round(raw_total, 2)
        slot["end_frame_url"] = end_url
        if slot.get("status") != "generating":
            slot["status"] = "matched"
            slot["status_note"] = ""
        updated_slots.append(slot)
        matched_entries.append((slot, probed_parts))

    # Propagate End-Frame Relay hint to each subsequent slot.
    prev_end_url = ""
    for slot in updated_slots:
        slot["prev_end_frame_url"] = prev_end_url if slot["flow_mode"] != "scene_break" else ""
        prev_end_url = str(slot.get("end_frame_url") or "")

    # Resolve/refresh TTS audio and exact duration once per slot up front so Smart Fit stays locked to voiceover edits.
    existing_a1_by_slot: dict[int, dict[str, Any]] = {}
    existing_a1_by_voice_text: dict[tuple[str, str], dict[str, Any]] = {}
    existing_a1_by_text: dict[str, dict[str, Any]] = {}
    for c in tl.get("a1_clips") or []:
        m_slot = timeline_store._A1_SLOT_ID_RE.match(str(c.get("id") or ""))
        if m_slot:
            existing_a1_by_slot.setdefault(int(m_slot.group(1)), c)
        t_txt = str(c.get("text") or "").strip()
        v_nm = str(c.get("voice_name") or "").strip()
        if t_txt:
            existing_a1_by_text.setdefault(t_txt, c)
            if v_nm:
                existing_a1_by_voice_text.setdefault((v_nm, t_txt), c)

    slot_audio: dict[int, tuple[str, float, dict[str, Any]]] = {}
    can_synth = bool(auto_synthesize_tts)
    for slot in updated_slots:
        sidx = int(slot["slot_index"])
        vo = str(slot.get("voiceover_vi") or "").strip()
        stage_vo_file = str(slot.get("stage_vo_file") or "").strip()
        stage_vo_path = (media_dir / stage_vo_file) if stage_vo_file else None
        if stage_vo_path is not None and stage_vo_path.is_file():
            probed_vo = continuity.probe_media_file(stage_vo_path)
            stage_dur = round(
                float(probed_vo.get("duration") or slot.get("tts_duration_sec") or 0.0), 3
            )
            existing_a1 = existing_a1_by_slot.get(sidx) or {}
            slot["tts_duration_sec"] = round(stage_dur, 2)
            slot_audio[sidx] = (
                stage_vo_file,
                max(0.2, stage_dur),
                {
                    **existing_a1,
                    "voice_name": str(existing_a1.get("voice_name") or use_voice),
                    "voice_rate": float(existing_a1.get("voice_rate") or use_rate),
                },
            )
            continue

        if str(tl.get("flow_generator") or "").strip().lower() == "puppet_2d" and slot.get("stage_lines"):
            continue

        if not vo:
            continue
        existing_a1 = (
            existing_a1_by_slot.get(sidx)
            or existing_a1_by_voice_text.get((str(slot.get("voice_name") or "").strip(), vo))
            or existing_a1_by_text.get(vo)
            or {}
        )
        slot_voice, slot_rate = _resolve_slot_voice(
            slot,
            ings_by_id,
            ings_by_tag,
            existing_a1=existing_a1,
            fallback_voice=use_voice,
            fallback_rate=use_rate,
        )
        audio_file = str(existing_a1.get("filename") or "")
        beat_dur = float(existing_a1.get("duration") or slot.get("tts_duration_sec") or 0.0)
        prev_text = str(existing_a1.get("text") or "").strip()
        prev_voice = str(existing_a1.get("voice_name") or "").strip()
        prev_rate = float(existing_a1.get("voice_rate") or 1.0)
        can_reuse = (
            bool(existing_a1)
            and prev_text == vo
            and prev_voice == slot_voice
            and abs(prev_rate - slot_rate) < 0.01
            and bool(audio_file)
            and (media_dir / audio_file).is_file()
        )
        if not can_reuse:
            audio_file, beat_dur, synth_ok = _synthesize_or_estimate_beat(
                vo,
                slot_voice,
                slot_rate,
                media_dir,
                allow_synth=can_synth,
                timeline_id=timeline_id,
            )
            if can_synth and not synth_ok:
                can_synth = False
        slot["tts_duration_sec"] = round(beat_dur, 2)
        slot["recommended_flow_seconds"] = 5 if beat_dur <= 4.6 else 8
        slot["extend_needed"] = beat_dur > 7.8
        slot_audio[sidx] = (
            audio_file,
            beat_dur,
            {
                **existing_a1,
                "voice_name": slot_voice,
                "voice_rate": round(slot_rate, 2),
            },
        )

    # Build Track V1 preserving full timelapse completion and native ASMR audio when silent.
    new_v1: list[dict[str, Any]] = []
    slot_v1_ids: dict[int, list[str]] = {}
    has_any_vo = any(
        str(s.get("voiceover_vi") or "").strip() or str(s.get("stage_vo_file") or "").strip()
        for s in updated_slots
    )
    if clip_audio_volume is None:
        clip_vol = 0.0 if has_any_vo else 1.0
    else:
        clip_vol = max(0.0, min(2.0, float(clip_audio_volume)))

    for m_idx, (slot, parts_info) in enumerate(matched_entries):
        sidx = int(slot["slot_index"])
        vo = str(slot.get("voiceover_vi") or "").strip()
        beat_dur = slot_audio[sidx][1] if sidx in slot_audio else float(slot.get("tts_duration_sec") or 0.0)
        slot_speed = slot.get("target_speed")
        has_next_xfade = (
            m_idx + 1 < len(matched_entries)
            and matched_entries[m_idx + 1][0]["flow_mode"] != "scene_break"
        )
        raw_sum = sum(p["duration"] for p in parts_info)
        if vo and beat_dur > 0.2:
            slot_target = beat_dur + (0.35 if has_next_xfade else 0.0)
            eff_speed_override = float(slot_speed) if slot_speed is not None else None
        else:
            slot_target = raw_sum
            eff_speed_override = float(slot_speed) if slot_speed is not None else 1.0
        slot_hard_cut = bool(slot.get("hard_cut_parts") or proj_defaults.get("hard_cut_image_parts", False))
        # Avoid +6 dB audio doubling when stage_vo_file already supplies speech+SFX on A1.
        has_stage_vo_on_a1 = bool(str(slot.get("stage_vo_file") or "").strip()) and sidx in slot_audio
        if has_stage_vo_on_a1 and clip_audio_volume is None:
            slot_clip_vol = 0.0
        elif slot.get("clip_volume") is not None:
            slot_clip_vol = max(0.0, min(2.0, float(slot["clip_volume"])))
        else:
            slot_clip_vol = clip_vol
        part_timings, any_short = _compute_part_durations(
            parts_info,
            slot_target,
            clean_pace,
            target_speed=eff_speed_override,
            target_playback_sec=(None if vo else slot.get("target_playback_sec")),
            use_part_xfade=(not slot_hard_cut),
        )
        if any_short:
            slot["status"] = "duration_short"
            slot["status_note"] = (
                f"Clip ngắn ({slot['matched_duration_sec']:.1f}s) so với thoại ({beat_dur:.1f}s). "
                f"Thêm S{sidx:02d}b.mp4 hoặc rút gọn thoại."
            )

        slot_v1_ids[sidx] = []
        for p_idx, (part, (t_start, t_end, speed)) in enumerate(
            zip(parts_info, part_timings, strict=True)
        ):
            clip_id = f"v1_s{sidx:02d}_{p_idx + 1}_{uuid.uuid4().hex[:5]}"
            slot_v1_ids[sidx].append(clip_id)
            is_first_overall = len(new_v1) == 0
            is_break = (p_idx == 0 and slot["flow_mode"] == "scene_break") or (p_idx > 0 and slot_hard_cut)
            part_motion = _resolve_part_motion(
                slot,
                proj_defaults,
                sidx=sidx,
                p_idx=p_idx,
                is_image=bool(part["is_image"]),
            )
            new_v1.append(
                {
                    "id": clip_id,
                    "label": (
                        f"S{sidx:02d} · {slot['title_vi'][:24]}"
                        if len(parts_info) == 1
                        else f"S{sidx:02d}{chr(ord('a') + p_idx)} · {slot['title_vi'][:20]}"
                    ),
                    "source_type": "flow_inbox",
                    "filename": part["path"].name,
                    "ingredient_id": slot.get("anchor_ingredient_id") or "",
                    "asset_id": "",
                    "task_id": "",
                    "media_kind": part["media_kind"],
                    "is_image": part["is_image"],
                    "natural_duration": round(float(part["duration"]), 3),
                    "trim_start": t_start,
                    "trim_end": t_end,
                    "speed": speed,
                    "volume": 0.0 if part["is_image"] else slot_clip_vol,
                    "fit_mode": "cover",
                    "motion": part_motion,
                    "transition_in": "none" if (is_first_overall or is_break) else "xfade",
                    "transition_duration": 0.35,
                    "anchor_ingredient_id": slot.get("anchor_ingredient_id") or "",
                    "linked_prev_end_frame": False
                    if (p_idx > 0 and slot_hard_cut)
                    else (slot["flow_mode"] == "frame_relay" or p_idx > 0),
                    "intentional_scene_break": is_break,
                    "auto_color_match": False,
                    "color_adjust": {
                        "brightness": 0.0,
                        "contrast": 1.0,
                        "red_shift": 0.0,
                        "blue_shift": 0.0,
                    },
                    "prompt": slot.get("veo_prompt_en") or "",
                    "beat_text": vo,
                }
            )

    # Prepend automatic 0.45s Flash-Forward Hook (H0) from final reveal clip on silent >=6-scene timelines.
    flash_sec = float(tl.get("flash_hook_sec") or 0.0)
    if (
        flash_sec >= 0.25
        and not has_any_vo
        and len(updated_slots) >= 6
        and matched_entries
        and new_v1
        and matched_entries[-1][0]["slot_index"] == updated_slots[-1]["slot_index"]
    ):
        final_slot, final_parts = matched_entries[-1]
        final_part = final_parts[-1]
        f_dur = max(0.4, float(final_part["duration"]))
        clip_len = round(min(flash_sec, f_dur), 3)
        f_start = 0.0 if final_part["is_image"] else round(max(0.0, min(f_dur - clip_len, f_dur * 0.4)), 3)
        f_end = round(f_start + clip_len, 3)
        flash_clip = {
            "id": f"v1_flash_hook_{uuid.uuid4().hex[:5]}",
            "label": "H0 · Chớp thành quả",
            "source_type": "flow_inbox",
            "filename": final_part["path"].name,
            "ingredient_id": final_slot.get("anchor_ingredient_id") or "",
            "asset_id": "",
            "task_id": "",
            "media_kind": final_part["media_kind"],
            "is_image": final_part["is_image"],
            "natural_duration": round(float(final_part["duration"]), 3),
            "trim_start": f_start,
            "trim_end": f_end,
            "speed": 1.0,
            "volume": 0.0 if final_part["is_image"] else clip_vol,
            "fit_mode": "cover",
            "motion": _resolve_part_motion(
                final_slot,
                proj_defaults,
                sidx=int(final_slot["slot_index"]),
                p_idx=0,
                is_image=bool(final_part["is_image"]),
            ),
            "transition_in": "none",
            "transition_duration": 0.35,
            "anchor_ingredient_id": final_slot.get("anchor_ingredient_id") or "",
            "linked_prev_end_frame": False,
            "intentional_scene_break": True,
            "auto_color_match": False,
            "color_adjust": {
                "brightness": 0.0,
                "contrast": 1.0,
                "red_shift": 0.0,
                "blue_shift": 0.0,
            },
            "prompt": final_slot.get("veo_prompt_en") or "",
            "beat_text": "",
        }
        new_v1[0]["transition_in"] = "none"
        new_v1[0]["intentional_scene_break"] = True
        new_v1.insert(0, flash_clip)

    # Align A1 & T1 precisely to v1_layout slot starts so audio never drifts across cuts.
    v1_layout, _ = timeline_store.compute_v1_layout(new_v1)
    start_by_v1_id = {entry["clip_id"]: float(entry["start_sec"]) for entry in v1_layout}

    aligned_a1: list[dict[str, Any]] = []
    aligned_t1: list[dict[str, Any]] = []
    a1_cursor = 0.0

    for slot in updated_slots:
        sidx = int(slot["slot_index"])
        if sidx not in slot_audio:
            continue
        vo = str(slot.get("voiceover_vi") or "").strip()
        audio_file, beat_dur, existing_a1 = slot_audio[sidx]

        v1_ids = slot_v1_ids.get(sidx) or []
        linked_v1_id = v1_ids[0] if v1_ids else ""
        if linked_v1_id and linked_v1_id in start_by_v1_id:
            start_sec = max(a1_cursor, start_by_v1_id[linked_v1_id])
        else:
            start_sec = a1_cursor

        a1_id = str(existing_a1.get("id") or f"a1_s{sidx:02d}_{uuid.uuid4().hex[:6]}")
        aligned_a1.append(
            {
                "id": a1_id,
                "label": f"S{sidx:02d} · {slot['title_vi'][:24]}",
                "text": vo,
                "voice_name": str(existing_a1.get("voice_name") or use_voice),
                "voice_rate": float(existing_a1.get("voice_rate") or 1.0),
                "source_type": "timeline_media",
                "filename": audio_file,
                "start_sec": round(start_sec, 3),
                "duration": round(beat_dur, 3),
                "trim_start": 0.0,
                "trim_end": round(beat_dur, 3),
                "volume": 1.0,
                "linked_v1_id": linked_v1_id,
            }
        )
        line_timings = slot.get("line_timings") or []
        if slot.get("stage_vo_file") and isinstance(line_timings, list) and line_timings:
            for lt_idx, lt in enumerate(line_timings):
                if not isinstance(lt, dict) or not str(lt.get("text") or "").strip():
                    continue
                lt_start = round(start_sec + float(lt.get("start_offset") or 0.0), 3)
                lt_end = round(
                    max(lt_start + 0.15, start_sec + float(lt.get("end_offset") or beat_dur)),
                    3,
                )
                aligned_t1.append(
                    {
                        "id": f"t1_s{sidx:02d}_{lt_idx + 1}_{uuid.uuid4().hex[:5]}",
                        "text": str(lt["text"]).strip()[:500],
                        "start_sec": lt_start,
                        "end_sec": lt_end,
                        "linked_a1_id": a1_id,
                        "linked_v1_id": linked_v1_id,
                    }
                )
        else:
            aligned_t1.append(
                {
                    "id": f"t1_s{sidx:02d}_{uuid.uuid4().hex[:6]}",
                    "text": vo,
                    "start_sec": round(start_sec, 3),
                    "end_sec": round(start_sec + beat_dur, 3),
                    "linked_a1_id": a1_id,
                    "linked_v1_id": linked_v1_id,
                }
            )
        a1_cursor = round(start_sec + beat_dur, 3)

    bgm_clip: dict[str, Any] | None = None
    if bgm_candidates:
        best_bgm = _pick_preferred_take(bgm_candidates)
        bgm_probe = continuity.probe_media_file(best_bgm)
        bgm_clip = {
            "id": "a2_flow_bgm",
            "label": best_bgm.stem[:40],
            "source_type": "flow_inbox",
            "filename": best_bgm.name,
            "start_sec": 0.0,
            "duration": float(bgm_probe.get("duration") or 30.0),
            "trim_start": 0.0,
            "volume": 0.16,
            "fade_in": 0.6,
            "fade_out": 1.2,
            "loop": True,
        }

    with timeline_store._timeline_lock(timeline_id):
        tl = timeline_store._read_timeline_locked(timeline_id)
        if tl.get("flow_slots"):
            updated_by_idx = {int(s["slot_index"]): s for s in updated_slots}
            for live_slot in tl["flow_slots"]:
                sidx_live = int(live_slot["slot_index"])
                synced = updated_by_idx.get(sidx_live)
                if synced is None:
                    continue
                live_is_generating = live_slot.get("status") == "generating"
                live_sel = str(live_slot.get("selected_file") or "")
                sel_changed_concurrently = bool(
                    live_sel and live_sel != snapshot_selected_by_idx.get(sidx_live, "")
                )
                for field in _FLOW_SYNC_FIELDS:
                    if field not in synced:
                        continue
                    if live_is_generating and field in {"status", "status_note"}:
                        continue
                    if sel_changed_concurrently and field == "selected_file":
                        continue
                    live_slot[field] = synced[field]
        else:
            tl["flow_slots"] = updated_slots
        if matched_entries or not tl["v1_clips"]:
            tl["v1_clips"] = new_v1
        if aligned_a1:
            tl["a1_clips"] = aligned_a1
            tl["t1_items"] = aligned_t1
        elif updated_slots and not has_any_vo:
            tl["a1_clips"] = []
            tl["t1_items"] = []
        if bgm_clip is not None:
            live_a2 = list(tl.get("a2_clips") or [])
            other_a2 = [c for c in live_a2 if c.get("source_type") != "flow_inbox"]
            tl["a2_clips"] = [bgm_clip, *other_a2]
        tl["updated_at"] = time.time()
        timeline_store._write_timeline_locked(timeline_id, tl)
        shotlist_path = write_flow_shotlist_markdown(tl, inbox_dir)

    if auto_harmonize and len(new_v1) >= 2:
        final_tl = timeline_store.harmonize_timeline(timeline_id)
    else:
        final_tl = timeline_store.get_timeline(timeline_id, run_audit=True)

    missing_slots = [s["slot_index"] for s in updated_slots if s["status"] == "missing"]
    short_slots = [s["slot_index"] for s in updated_slots if s["status"] == "duration_short"]
    matched_count = sum(1 for s in updated_slots if s["status"] in {"matched", "duration_short"})

    return {
        "timeline": final_tl,
        "inbox_dir": str(inbox_dir),
        "shotlist_path": str(shotlist_path),
        "matched_count": matched_count,
        "total_slots": len(updated_slots),
        "missing_slots": missing_slots,
        "duration_short_slots": short_slots,
        "unmatched_files": unmatched_files,
    }


def swap_flow_slot_take(
    timeline_id: str,
    *,
    slot_index: int,
    filename: str,
    auto_synthesize_tts: bool = True,
) -> dict[str, Any]:
    """Select a specific alternate take in inbox/ for a Flow slot and re-sync timeline."""
    clean_name = continuity.validate_safe_id(Path(filename).name, "filename")
    inbox_dir = flow_inbox_dir(timeline_id, create=True)
    _hydrate_inbox_from_r2(timeline_id, inbox_dir, only_filename=clean_name)
    target = (inbox_dir / clean_name).resolve()
    if not target.is_relative_to(inbox_dir) or not target.is_file():
        raise StudioHttpError(404, f"Không tìm thấy bản nháp '{clean_name}' trong Flow Inbox", "MEDIA_NOT_FOUND")

    parsed = parse_flow_filename(clean_name)
    if not parsed or parsed["kind"] != "slot" or int(parsed["slot_index"]) != int(slot_index):
        raise StudioHttpError(400, f"Tệp '{clean_name}' không thuộc cảnh S{int(slot_index):02d}", "INVALID_FLOW_TAKE")

    with timeline_store._timeline_lock(timeline_id):
        tl = timeline_store._read_timeline_locked(timeline_id)
        found = False
        for slot in tl["flow_slots"]:
            if int(slot["slot_index"]) == int(slot_index):
                slot["selected_file"] = clean_name
                found = True
                break
        if not found:
            raise StudioHttpError(404, f"Không tìm thấy phân cảnh S{int(slot_index):02d}", "FLOW_SLOT_NOT_FOUND")
        tl["updated_at"] = time.time()
        timeline_store._write_timeline_locked(timeline_id, tl)

    return sync_flow_inbox(
        timeline_id,
        pace_mode="smart_fit",
        auto_harmonize=True,
        auto_synthesize_tts=auto_synthesize_tts,
    )


_DEFAULT_TIMELINE_NAME_RE = re.compile(
    r"^(?:Video \d+|.+ · Cut \d+|.+ - Timeline|Timeline mới)$"
)


def _parse_muse_script_payload(raw_text: str) -> tuple[list[dict[str, Any]] | None, str, str]:
    obj = _extract_json_object(raw_text)
    if obj is not None:
        raw_scenes = obj.get("scenes") or obj.get("slots") or obj.get("storyboard")
        if isinstance(raw_scenes, list):
            scenes = [s for s in raw_scenes if isinstance(s, dict)]
            if scenes:
                title = str(
                    obj.get("video_title_vi") or obj.get("title_vi") or obj.get("title") or ""
                ).strip()[:80]
                summary = str(obj.get("summary_vi") or obj.get("summary") or "").strip()[:400]
                return scenes, title, summary
    arr = _extract_json_array(raw_text)
    if arr:
        return arr, "", ""
    return None, "", ""


def run_muse_script_turn(
    timeline_id: str,
    *,
    prompt: str = "",
    generator: str = "",
    execution_mode: str = "",
    scene_count: int = 0,
    ingredient_ids: list[str] | None = None,
    review_first: bool = True,
    auto_export_video: bool = False,
) -> dict[str, Any]:
    """Ask Muse in-session to write or revise a storyboard JSON and optionally start scene generation."""
    from studio.backend import flow_generator
    from studio.backend.modules import muse2api_manager

    if not muse2api_manager.is_ready():
        raise StudioHttpError(
            400,
            muse2api_manager.unready_reason_vi(),
            "GENERATOR_KEY_MISSING",
        )

    with timeline_store._timeline_lock(timeline_id):
        tl = timeline_store._read_timeline_locked(timeline_id)

    proj_payload = project_store.list_projects_payload()
    proj = next((p for p in proj_payload["projects"] if p["id"] == tl["project_id"]), None)
    if proj is None:
        proj = proj_payload["projects"][0]

    raw_gen = str(generator or tl.get("flow_generator") or proj.get("default_video_generator") or "").strip().lower()
    use_gen = "muse2api_image" if raw_gen == "muse2api_image" else "muse2api_video"
    use_mode = project_store._sanitize_execution_mode(
        execution_mode or tl.get("flow_execution_mode") or proj.get("default_execution_mode") or "parallel"
    )
    resolved_ing_ids = _resolve_flow_ingredient_ids(tl, proj, ingredient_ids)
    session = dict(tl.get("muse_script_session") or {})
    prev_conv_msgs = [
        m
        for m in (session.get("messages") or [])
        if isinstance(m, dict) and str(m.get("role") or "") in {"user", "assistant"}
    ]
    clean_prompt = str(prompt or "").strip()
    if not clean_prompt and not prev_conv_msgs:
        clean_prompt = str(tl.get("flow_idea") or "").strip()
    if not clean_prompt and not prev_conv_msgs:
        raise StudioHttpError(400, "Vui lòng nhập yêu cầu để Muse viết kịch bản", "EMPTY_MUSE_PROMPT")

    raw_sc = int(scene_count or 0)
    compiled = project_store.compile_project_plan(
        proj["id"],
        video_subject=(clean_prompt[:300] if clean_prompt else "") or tl.get("name") or proj["name"],
        video_script=(clean_prompt or str(tl.get("flow_idea") or ""))[:20000],
        ingredient_ids=resolved_ing_ids,
        amount=min(20, max(1, raw_sc if raw_sc > 0 else 8)),
    )
    silent_mode = _is_silent_voice_project(proj, compiled)
    existing_episodes = _list_existing_project_episodes(proj["id"], exclude_timeline_id=timeline_id)

    if raw_sc > 0:
        count = max(1, min(80, raw_sc))
    else:
        prompt_match = _SCENE_COUNT_RE.search(fold_vi_ascii(clean_prompt))
        if prompt_match:
            count = max(1, min(80, int(prompt_match.group(1))))
        elif prev_conv_msgs and tl.get("flow_slots"):
            count = max(1, min(80, len(tl["flow_slots"])))
        elif silent_mode or str(proj.get("template_id") or "") == "silent_timelapse":
            count = 8
        elif str(proj.get("template_id") or "") == "shopee_ai_kol":
            count = 4
        else:
            target_dur = int(tl.get("target_duration_sec") or proj.get("target_duration_sec") or 30)
            count = max(4, min(12, round(target_dur / 5)))

    aspect_desc, style_hint, flow_instructions, anchor_summary, ep_block, voice_rule = (
        _build_storyboard_prompt_context(
            aspect=tl["aspect"],
            project=proj,
            compiled_plan=compiled,
            silent_mode=silent_mode,
            existing_episodes=existing_episodes,
        )
    )
    media_mode_rule = (
        "6. Target engine is muse.ai IMAGE keyframes (static panels + panel_motion). "
        "Describe clear single-moment visual framing, lighting, @tag character/prop appearance, and set panel_motion cleanly (zoom_in, zoom_out, pan_left, pan_right, shake, or none)."
        if use_gen == "muse2api_image"
        else "6. Target engine is muse.ai VIDEO (with physics-safe camera/tool rules). "
        "For continuous restoration or frame_relay shots, keep tripod locked steady, avoid impossible instant teleporting, keep tools anchored from frame edge, and avoid text/watermarks."
    )
    system_prompt = (
        f"You are an expert Vietnamese video director and storyboard architect for MPPMP + muse.ai.\n"
        f"Project: {proj.get('name', '')} | Aspect: {aspect_desc} | Resolution: {tl.get('resolution', '1080p')}\n"
        f"Visual Style: {style_hint or 'Photorealistic, natural lighting, cinematic depth'}\n"
        f"Project Instructions: {flow_instructions or 'Use Visual Style & Locked Ingredients'}\n"
        f"{ep_block}"
        f"Locked Ingredients:\n{anchor_summary or '- None specified'}\n\n"
        f"STRICT OUTPUT CONTRACT:\n"
        f"1. Output ONLY ONE valid JSON object (no markdown commentary before or after it):\n"
        f'{{"video_title_vi":"...","summary_vi":"...","scenes":[{{"title_vi":"...","voiceover_vi":"...",'
        f'"flow_mode":"ingredients","camera_motion":"...","panel_motion":"zoom_in",'
        f'"target_speed":1.0,"target_playback_sec":3.0,"recommended_flow_seconds":5,'
        f'"ingredient_tags":["tag1"],"veo_prompt_en":"... no text, no subtitles, no watermarks"}}]}}\n'
        f"2. scenes MUST contain exactly {count} objects ordered from Scene 1 to Scene {count}.\n"
        f"{voice_rule}\n"
        f"4. flow_mode: 'ingredients' for Scene 1 or new location shifts; 'frame_relay' when continuing from previous scene's 100% end frame; 'scene_break' for deliberate hard cuts.\n"
        f"5. veo_prompt_en: vivid English visual prompt referencing exact active @tag tokens (max 3 per scene), ending with 'no text, no subtitles, no watermarks'.\n"
        f"{media_mode_rule}\n"
    )

    if prev_conv_msgs:
        if clean_prompt:
            user_turn_msg = (
                f"Yêu cầu chỉnh sửa / làm lại kịch bản từ bản trước:\n{clean_prompt}\n\n"
                f"Hãy xuất lại ĐẦY ĐỦ JSON object mới gồm đúng {count} cảnh (video_title_vi, summary_vi, scenes). "
                "Chỉ trả về JSON hợp lệ."
            )
            turn_display = clean_prompt
        else:
            user_turn_msg = (
                f"Hãy viết lại một phương án kịch bản hoàn toàn mới, hấp dẫn hơn cho cùng yêu cầu ban đầu "
                f"với đúng {count} cảnh (video_title_vi, summary_vi, scenes). Chỉ trả về JSON hợp lệ."
            )
            turn_display = "Gen lại phương án kịch bản mới"
    else:
        user_turn_msg = (
            f"Hãy viết kịch bản {count} cảnh cho yêu cầu sau và chỉ xuất JSON object hợp lệ:\n{clean_prompt}"
        )
        turn_display = clean_prompt

    outbound_messages: list[dict[str, str]] = [
        {"role": "system", "content": system_prompt},
        *prev_conv_msgs,
        {"role": "user", "content": user_turn_msg},
    ]

    chat_res = muse2api_manager.chat_session_completion(
        outbound_messages,
        preferred_account_id=str(session.get("account_id") or ""),
        thread_url=str(session.get("thread_url") or ""),
        request_timeout=180.0,
    )
    scenes, video_title_vi, summary_vi = _parse_muse_script_payload(chat_res["reply"])
    migrated_from_id = str(chat_res.get("migrated_from_account_id") or "")
    migrated_from_label = str(chat_res.get("migrated_from_account_label") or "")

    if not scenes:
        repair_msgs = [
            *outbound_messages,
            {"role": "assistant", "content": str(chat_res["reply"])[:12000]},
            {
                "role": "user",
                "content": (
                    f"Phản hồi vừa rồi chưa đúng cấu trúc JSON object có mảng 'scenes'. "
                    f"Hãy chỉ xuất duy nhất 1 JSON object hợp lệ gồm video_title_vi, summary_vi và scenes ({count} cảnh), không kèm chữ nào khác."
                ),
            },
        ]
        repair_res = muse2api_manager.chat_session_completion(
            repair_msgs,
            preferred_account_id=str(chat_res.get("account_id") or ""),
            thread_url=str(chat_res.get("thread_url") or ""),
            request_timeout=180.0,
        )
        scenes, video_title_vi, summary_vi = _parse_muse_script_payload(repair_res["reply"])
        if not migrated_from_id and repair_res.get("migrated_from_account_id"):
            migrated_from_id = str(repair_res.get("migrated_from_account_id") or "")
            migrated_from_label = str(repair_res.get("migrated_from_account_label") or "")
        chat_res = repair_res

    if not scenes:
        raise StudioHttpError(
            502,
            "Muse trả về kịch bản chưa đúng chuẩn JSON - vui lòng bấm Gen lại",
            "MUSE_INVALID_SCRIPT_JSON",
        )

    prev_idea = str(tl.get("flow_idea") or "").strip()
    if prev_conv_msgs and clean_prompt:
        effective_idea = (
            clean_prompt if not prev_idea or clean_prompt == prev_idea else f"{prev_idea}\n- {clean_prompt}"
        )[:4000]
    else:
        effective_idea = (clean_prompt or prev_idea)[:4000]

    generate_flow_storyboard(
        timeline_id,
        idea=effective_idea,
        scene_count=len(scenes),
        ingredient_ids=resolved_ing_ids,
        slots_override=scenes,
        auto_synthesize_tts=True,
        use_llm=False,
    )

    canonical_reply = json.dumps(
        {
            "video_title_vi": video_title_vi,
            "summary_vi": summary_vi,
            "scenes": scenes,
        },
        ensure_ascii=False,
    )
    prev_turns = list(session.get("turns") or [])
    prev_title = next(
        (str(t.get("video_title") or "") for t in reversed(prev_turns) if t.get("role") == "assistant" and t.get("video_title")),
        "",
    )
    now_ts = time.time()
    user_turn_entry = {
        "id": f"mtu_{uuid.uuid4().hex[:8]}",
        "role": "user",
        "text": turn_display,
        "video_title": "",
        "scene_count": len(scenes),
        "account_id": "",
        "account_label": "",
        "migrated_from_label": "",
        "created_at": now_ts,
    }
    assistant_turn_entry = {
        "id": f"mta_{uuid.uuid4().hex[:8]}",
        "role": "assistant",
        "text": summary_vi or f"Đã dựng kịch bản {len(scenes)} cảnh",
        "video_title": video_title_vi,
        "scene_count": len(scenes),
        "account_id": str(chat_res.get("account_id") or ""),
        "account_label": str(chat_res.get("account_label") or ""),
        "migrated_from_label": migrated_from_label,
        "created_at": now_ts,
    }

    with timeline_store._timeline_lock(timeline_id):
        cur_tl = timeline_store._read_timeline_locked(timeline_id)
        cur_name = str(cur_tl.get("name") or "")
        if (
            video_title_vi
            and not cur_tl.get("last_task_id")
            and (_DEFAULT_TIMELINE_NAME_RE.match(cur_name) or (prev_title and cur_name == prev_title))
        ):
            cur_tl["name"] = video_title_vi[:80]
        cur_tl["flow_generator"] = use_gen
        cur_tl["flow_execution_mode"] = use_mode
        cur_tl["muse_script_session"] = timeline_store._normalize_muse_script_session(
            {
                "account_id": str(chat_res.get("account_id") or ""),
                "account_label": str(chat_res.get("account_label") or ""),
                "thread_url": str(chat_res.get("thread_url") or ""),
                "messages": [*outbound_messages, {"role": "assistant", "content": canonical_reply}],
                "turns": [*prev_turns, user_turn_entry, assistant_turn_entry],
                "awaiting_review": bool(review_first),
                "auto_export_video": bool(auto_export_video),
            }
        )
        cur_tl["updated_at"] = time.time()
        timeline_store._write_timeline_locked(timeline_id, cur_tl)

    if not review_first:
        gen_res = flow_generator.start_flow_generation(
            timeline_id,
            generator=use_gen,
            execution_mode=use_mode,
            force_regenerate=True,
            wait=False,
            auto_export_video=bool(auto_export_video),
        )
        return {
            "timeline": gen_res["timeline"],
            "started_slots": gen_res["started_slots"],
            "awaiting_review": False,
            "account_label": str(chat_res.get("account_label") or ""),
            "migrated_from_label": migrated_from_label,
        }

    return {
        "timeline": timeline_store.get_timeline(timeline_id, run_audit=False),
        "started_slots": [],
        "awaiting_review": True,
        "account_label": str(chat_res.get("account_label") or ""),
        "migrated_from_label": migrated_from_label,
    }
