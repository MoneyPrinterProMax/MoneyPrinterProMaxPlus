"""Google Flow Bridge: storyboard prompt compiler, forgiving Flow inbox parser, End-Frame Relay, and Smart-Fit assembler."""

from __future__ import annotations

import copy
import json
import os
import re
import subprocess
import time
import unicodedata
import uuid
from pathlib import Path
from typing import Any

from PIL import Image, ImageOps

from app.config import config
from app.models.llm_provider import get_llm_provider
from app.services import llm as llm_service
from app.utils import utils
from studio.backend import continuity, project_store, timeline_store
from studio.backend.errors import StudioHttpError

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
        if entry.name.startswith(".") or entry.name.upper() == "SHOTLIST.MD":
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

    ffmpeg_bin = utils.get_ffmpeg_binary()
    if not ffmpeg_bin or not src_path.is_file():
        return False

    try:
        probed = continuity.probe_media_file(src_path)
        dur = float(probed.get("duration") or 0.0)
    except StudioHttpError:
        dur = 0.0
    seek_at = max(0.0, dur - 0.08)

    for ss_val in (seek_at, 0.0):
        proc = subprocess.run(
            [
                ffmpeg_bin,
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-ss",
                f"{ss_val:.3f}",
                "-i",
                str(src_path),
                "-frames:v",
                "1",
                str(dest_png),
            ],
            timeout=25,
            **continuity.subprocess_hidden_kwargs(),
        )
        if proc.returncode == 0 and dest_png.is_file() and dest_png.stat().st_size > 0:
            return True
    return False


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


def _compile_llm_flow_slots(
    *,
    idea: str,
    scene_count: int,
    aspect: str,
    project: dict[str, Any],
    compiled_plan: dict[str, Any],
) -> list[dict[str, Any]] | None:
    if not _has_configured_llm():
        return None

    anchor_summary = "\n".join(
        f"- @{ing['tag']} ({ing['name']}, {ing['kind']}): {ing.get('anchor_prompt') or '; '.join(ing.get('facts') or [])}"
        for ing in compiled_plan.get("ingredients") or []
    )
    style_hint = str(project.get("visual_style_prompt") or "").strip()
    flow_instructions = str(project.get("flow_instructions") or "").strip()
    aspect_desc = "vertical 9:16" if aspect == "9:16" else ("square 1:1" if aspect == "1:1" else "horizontal 16:9")

    prompt = (
        f"You are an expert Vietnamese video director and Google Flow (Veo) prompt engineer.\n"
        f"Create a cohesive {scene_count}-scene video storyboard for this idea:\n"
        f"Idea: {idea}\n"
        f"Project Template: {project.get('name', '')} | Aspect: {aspect_desc}\n"
        f"Visual Style: {style_hint or 'Photorealistic, natural lighting, cinematic depth'}\n"
        f"Project Instructions: {flow_instructions or 'Use Visual Style & Locked Ingredients'}\n"
        f"Locked Ingredients:\n{anchor_summary or '- None specified'}\n\n"
        f"Rules:\n"
        f"1. Output ONLY a valid JSON array with exactly {scene_count} objects.\n"
        f"2. Each object must have keys: title_vi, voiceover_vi, flow_mode, camera_motion, veo_prompt_en.\n"
        f"3. voiceover_vi: concise natural spoken Vietnamese (10-18 words per scene, fits cleanly inside 4-8 seconds).\n"
        f"4. flow_mode: 'ingredients' for scene 1 or new location shifts; 'frame_relay' when the next shot seamlessly continues from the previous clip's final frame (Google Flow Frames-to-Video); 'scene_break' only for deliberate chapter jumps.\n"
        f"5. veo_prompt_en: Assume Google Flow Project Instructions already lock the global visual style and each @tag's identity, and Google Flow Ingredients are named identically to each tag (max 3 @tag refs per scene). Reference active ingredients directly by their exact @<tag> token (e.g. @nha_hoang), focus veo_prompt_en concisely on shot framing, subject action, camera motion, and lighting without repeating full biographies, and end with 'no text, no subtitles, no watermarks'.\n"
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
        ("Hiện trạng ban đầu", "Khung cảnh lúc đầu còn ngổn ngang và cần được cải tạo lại toàn bộ."),
        ("Thu dọn bề mặt", "Bắt đầu thu gom vật dụng thừa, quét dọn sạch sẽ để lộ không gian gốc."),
        ("Làm sạch chi tiết", "Xử lý kỹ từng mảng tường, sàn và góc khuất cho gọn gàng."),
        ("Sắp xếp kết cấu", "Bố trí lại các chi tiết chính theo đúng vị trí cân đối và thoáng sáng."),
        ("Hoàn thiện ánh sáng", "Ánh sáng tự nhiên lan tỏa làm nổi bật không gian sạch sẽ hẳn lên."),
        ("Thành quả lột xác", "Góc nhìn hoàn chỉnh sau khi lột xác hoàn toàn từ bước đầu tới cuối."),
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
    arc = timelapse_beats if tpl == "timelapse_makeover" else (koc_beats if tpl == "koc_review" else generic_beats)

    visual_ing = next(
        (ing for ing in ingredients if ing.get("kind") in {"character", "location", "product"}),
        None,
    )
    anchor_id = str(visual_ing["id"]) if visual_ing else ""
    tags = [str(ing["tag"]) for ing in ingredients if ing.get("tag")]

    rows: list[dict[str, Any]] = []
    for i in range(scene_count):
        if len(lines) >= scene_count:
            vo = lines[i]
            title_vi = f"Cảnh {i + 1}"
        elif len(lines) > 1 and i < len(lines):
            vo = lines[i]
            title_vi = arc[min(i, len(arc) - 1)][0]
        else:
            tmpl_title, tmpl_vo = arc[i % len(arc)]
            title_vi = tmpl_title if scene_count <= len(arc) else f"{tmpl_title} {i + 1}"
            vo = tmpl_vo

        flow_mode = "ingredients" if i == 0 else "frame_relay"
        motion = _CAMERA_MOTIONS[i % len(_CAMERA_MOTIONS)]
        continuity_clause = (
            "Establishing key shot anchoring consistent subject identity and setting geometry."
            if flow_mode == "ingredients"
            else "Seamlessly continuing from the previous shot final frame with identical subject identity, lighting, and environment geometry."
        )
        veo_parts = [
            f"Shot {i + 1} of {scene_count} ({title_vi}), {aspect_desc}.",
            continuity_clause,
            ref_clause,
            f"Action beat: {fold_vi_ascii(vo)}.",
            f"Camera movement: {motion}.",
            "Photorealistic motion, coherent physics, no text, no subtitles, no watermarks.",
        ]
        rows.append(
            {
                "slot_index": i + 1,
                "title_vi": title_vi,
                "voiceover_vi": vo,
                "flow_mode": flow_mode,
                "camera_motion": motion,
                "anchor_ingredient_id": anchor_id,
                "ingredient_tags": tags,
                "veo_prompt_en": " ".join(part for part in veo_parts if part),
            }
        )
    return rows


def _synthesize_or_estimate_beat(
    text: str,
    voice_name: str,
    voice_rate: float,
    media_dir: Path,
    *,
    allow_synth: bool,
) -> tuple[str, float, bool]:
    clean = str(text or "").strip()
    if not clean:
        return "", 4.0, False
    if allow_synth:
        try:
            fname, dur = timeline_store._synth_one_tts_clip(clean, voice_name, voice_rate, media_dir)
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
            "| # | Tên tệp gợi ý | Chế độ Google Flow | Thời lượng Flow | Trạng thái | Lời thoại (VI) | Prompt Veo (EN) |",
            "|---|---|---|---|---|---|---|",
        ]
    )
    for slot in slots:
        flow_len = (
            "8s + Extend"
            if slot.get("extend_needed")
            else f"{int(slot.get('recommended_flow_seconds') or 5)}s"
        )
        mode_lbl = (
            "Ingredients to Video"
            if slot.get("flow_mode") == "ingredients"
            else ("Cắt cảnh mới" if slot.get("flow_mode") == "scene_break" else "Frames to Video (End-Frame)")
        )
        vo = str(slot.get("voiceover_vi") or "").replace("|", "/").replace("\n", " ")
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
) -> dict[str, Any]:
    """Compile an idea or agent-authored scenes into Google Flow slots + measured Vietnamese TTS beats."""
    with timeline_store._timeline_lock(timeline_id):
        tl = timeline_store._read_timeline_locked(timeline_id)

    proj_payload = project_store.list_projects_payload()
    proj = next((p for p in proj_payload["projects"] if p["id"] == tl["project_id"]), None)
    if proj is None:
        proj = proj_payload["projects"][0]
    proj_defaults = proj.get("default_params") or {}

    count = max(1, min(20, int(scene_count or 6)))
    clean_idea = str(idea or tl.get("flow_idea") or "").strip()
    resolved_ing_ids = _resolve_flow_ingredient_ids(tl, proj, ingredient_ids)
    compiled = project_store.compile_project_plan(
        proj["id"],
        video_subject=clean_idea or tl.get("name") or proj["name"],
        video_script=clean_idea,
        ingredient_ids=resolved_ing_ids,
        amount=count,
    )

    use_voice = (
        str(voice_name or "").strip()
        or str(compiled.get("suggested_voice_name") or "").strip()
        or str(tl.get("flow_voice_name") or "").strip()
        or str(proj_defaults.get("voice_name") or "vi-VN-HoaiMyNeural-Female")
    )
    use_rate = float(
        voice_rate
        if voice_rate is not None
        else (compiled.get("suggested_voice_rate") or proj_defaults.get("voice_rate") or 1.0)
    )

    raw_rows: list[dict[str, Any]] | None = None
    if isinstance(slots_override, list) and slots_override:
        raw_rows = [copy.deepcopy(item) for item in slots_override if isinstance(item, dict)]
    if raw_rows is None:
        raw_rows = _compile_llm_flow_slots(
            idea=clean_idea,
            scene_count=count,
            aspect=tl["aspect"],
            project=proj,
            compiled_plan=compiled,
        )
    if raw_rows is None:
        raw_rows = _deterministic_flow_slots(
            idea=clean_idea,
            scene_count=count,
            aspect=tl["aspect"],
            project=proj,
            compiled_plan=compiled,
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
        vo = str(raw_row.get("voiceover_vi") or "").strip()[:1000]
        flow_mode = str(
            raw_row.get("flow_mode") or ("ingredients" if slot_index == 1 else "frame_relay")
        ).strip().lower()
        if flow_mode not in timeline_store.VALID_FLOW_MODES:
            flow_mode = "ingredients" if slot_index == 1 else "frame_relay"

        slug_hint = str(raw_row.get("slug_filename") or "").strip()
        slug_filename = slugify_vi_filename(slot_index, title_vi or slug_hint or f"canh_{slot_index}")
        if slug_hint and continuity._SAFE_ID_RE.match(slug_hint) and slug_hint.lower().endswith(".mp4"):
            slug_filename = slug_hint[:64]

        audio_file, beat_dur, synth_ok = _synthesize_or_estimate_beat(
            vo, use_voice, use_rate, media_dir, allow_synth=can_synth
        )
        if can_synth and vo and not synth_ok:
            # Trip circuit breaker on first TTS failure so offline environments don't stall on every slot.
            can_synth = False
        rec_sec = 5 if beat_dur <= 4.6 else 8
        extend_needed = beat_dur > 7.8

        prev_x, prev_y = existing_pos_by_idx.get(slot_index, (None, None))
        slot_obj = timeline_store._normalize_flow_slot(
            {
                "id": f"flow_s{slot_index:02d}",
                "slot_index": slot_index,
                "title_vi": title_vi,
                "slug_filename": slug_filename,
                "voiceover_vi": vo,
                "veo_prompt_en": str(raw_row.get("veo_prompt_en") or "").strip()[:2000],
                "flow_mode": flow_mode,
                "camera_motion": str(raw_row.get("camera_motion") or _CAMERA_MOTIONS[idx % len(_CAMERA_MOTIONS)]),
                "anchor_ingredient_id": str(raw_row.get("anchor_ingredient_id") or default_anchor_id),
                "ingredient_tags": raw_row.get("ingredient_tags") or default_tags,
                "tts_duration_sec": round(beat_dur, 2),
                "recommended_flow_seconds": rec_sec,
                "extend_needed": extend_needed,
                "status": "missing",
                "node_x": raw_row.get("node_x", prev_x),
                "node_y": raw_row.get("node_y", prev_y),
            },
            idx,
        )
        built_slots.append(slot_obj)

        if vo:
            a1_id = f"a1_s{slot_index:02d}_{uuid.uuid4().hex[:6]}"
            new_a1.append(
                {
                    "id": a1_id,
                    "label": f"S{slot_index:02d} · {title_vi[:24]}",
                    "text": vo,
                    "voice_name": use_voice,
                    "voice_rate": round(use_rate, 2),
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

    return sync_flow_inbox(
        timeline_id,
        pace_mode="smart_fit",
        auto_harmonize=True,
        auto_synthesize_tts=can_synth,
    )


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
) -> tuple[list[tuple[float, float, float]], bool]:
    """Compute (trim_start, trim_end, speed) for one or more sub-parts inside a slot."""
    total_raw = sum(max(0.4, float(p["duration"])) for p in parts_info)
    if pace_mode == "keep_raw":
        out = [
            (0.0, round(max(0.4, float(p["duration"])), 3), 1.0)
            for p in parts_info
        ]
        return out, False

    overlap_budget = 0.35 * max(0, len(parts_info) - 1)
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
    clip_audio_volume: float = 0.0,
    auto_synthesize_tts: bool = True,
) -> dict[str, Any]:
    """Scan timelines/<id>/inbox/, match S01..SN files, extract End-Frames, and Smart-Fit assemble V1/A1/T1/A2."""
    clean_pace = "keep_raw" if str(pace_mode).strip().lower() == "keep_raw" else "smart_fit"
    inbox_dir = flow_inbox_dir(timeline_id, create=True)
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
    use_voice = str(tl.get("flow_voice_name") or "vi-VN-HoaiMyNeural-Female")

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
            end_url = (
                f"/api/studio/timelines/media/{timeline_id}/end_frames/{end_png.name}"
                f"?v={int(end_png.stat().st_mtime)}"
            )

        slot["matched_files"] = chosen_names
        slot["selected_file"] = chosen_names[0]
        slot["alternate_takes"] = alt_names
        slot["matched_duration_sec"] = round(raw_total, 2)
        slot["end_frame_url"] = end_url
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
    existing_a1_by_text = {
        str(c.get("text") or "").strip(): c
        for c in (tl.get("a1_clips") or [])
        if str(c.get("text") or "").strip()
    }
    slot_audio: dict[int, tuple[str, float, dict[str, Any]]] = {}
    can_synth = bool(auto_synthesize_tts)
    for slot in updated_slots:
        vo = str(slot.get("voiceover_vi") or "").strip()
        if not vo:
            continue
        sidx = int(slot["slot_index"])
        existing_a1 = existing_a1_by_text.get(vo) or {}
        audio_file = str(existing_a1.get("filename") or "")
        beat_dur = float(existing_a1.get("duration") or slot.get("tts_duration_sec") or 0.0)
        if not existing_a1 or not audio_file or not (media_dir / audio_file).is_file():
            audio_file, beat_dur, synth_ok = _synthesize_or_estimate_beat(
                vo,
                str(existing_a1.get("voice_name") or use_voice),
                float(existing_a1.get("voice_rate") or 1.0),
                media_dir,
                allow_synth=can_synth,
            )
            if can_synth and not synth_ok:
                can_synth = False
        slot["tts_duration_sec"] = round(beat_dur, 2)
        slot["recommended_flow_seconds"] = 5 if beat_dur <= 4.6 else 8
        slot["extend_needed"] = beat_dur > 7.8
        slot_audio[sidx] = (audio_file, beat_dur, existing_a1)

    # Build Track V1 with Smart Fit overlap compensation.
    new_v1: list[dict[str, Any]] = []
    slot_v1_ids: dict[int, list[str]] = {}
    clip_vol = max(0.0, min(2.0, float(clip_audio_volume)))

    for m_idx, (slot, parts_info) in enumerate(matched_entries):
        sidx = int(slot["slot_index"])
        vo = str(slot.get("voiceover_vi") or "").strip()
        beat_dur = slot_audio[sidx][1] if sidx in slot_audio else float(slot.get("tts_duration_sec") or 0.0)
        has_next_xfade = (
            m_idx + 1 < len(matched_entries)
            and matched_entries[m_idx + 1][0]["flow_mode"] != "scene_break"
        )
        slot_target = (beat_dur if beat_dur > 0.2 else sum(p["duration"] for p in parts_info)) + (
            0.35 if has_next_xfade else 0.0
        )
        part_timings, any_short = _compute_part_durations(parts_info, slot_target, clean_pace)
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
            is_break = p_idx == 0 and slot["flow_mode"] == "scene_break"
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
                    "volume": 0.0 if part["is_image"] else clip_vol,
                    "fit_mode": "cover",
                    "motion": "zoom_in" if part["is_image"] else "none",
                    "transition_in": "none" if (is_first_overall or is_break) else "xfade",
                    "transition_duration": 0.35,
                    "anchor_ingredient_id": slot.get("anchor_ingredient_id") or "",
                    "linked_prev_end_frame": (slot["flow_mode"] == "frame_relay" or p_idx > 0),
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

    new_a2 = list(tl.get("a2_clips") or [])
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
        other_a2 = [c for c in new_a2 if c.get("source_type") != "flow_inbox"]
        new_a2 = [bgm_clip, *other_a2]

    with timeline_store._timeline_lock(timeline_id):
        tl = timeline_store._read_timeline_locked(timeline_id)
        tl["flow_slots"] = updated_slots
        if matched_entries or not tl["v1_clips"]:
            tl["v1_clips"] = new_v1
        if aligned_a1:
            tl["a1_clips"] = aligned_a1
            tl["t1_items"] = aligned_t1
        tl["a2_clips"] = new_a2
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


def chat_flow_director(
    timeline_id: str,
    *,
    message: str,
    auto_spawn: bool = False,
    auto_synthesize_tts: bool = True,
) -> dict[str, Any]:
    """Discuss/refine video idea with AI director using Project DNA and return proposed Scene Nodes."""
    clean_msg = str(message or "").strip()
    if not clean_msg:
        raise StudioHttpError(400, "Vui lòng nhập nội dung trao đổi", "EMPTY_CHAT_MESSAGE")

    with timeline_store._timeline_lock(timeline_id):
        tl = timeline_store._read_timeline_locked(timeline_id)

    proj_payload = project_store.list_projects_payload()
    proj = next((p for p in proj_payload["projects"] if p["id"] == tl["project_id"]), None)
    if proj is None:
        proj = proj_payload["projects"][0]

    target_dur = int(tl.get("target_duration_sec") or proj.get("target_duration_sec") or 60)
    count_match = _SCENE_COUNT_RE.search(fold_vi_ascii(clean_msg))
    if count_match:
        scene_count = max(2, min(16, int(count_match.group(1))))
    elif len(tl.get("flow_slots") or []) >= 2:
        scene_count = len(tl["flow_slots"])
    else:
        scene_count = max(2, min(14, round(target_dur / 6.5)))

    resolved_ing_ids = _resolve_flow_ingredient_ids(tl, proj)
    compiled = project_store.compile_project_plan(
        proj["id"],
        video_subject=clean_msg,
        video_script=clean_msg,
        ingredient_ids=resolved_ing_ids,
        amount=scene_count,
    )

    anchor_summary = "\n".join(
        f"- @{ing['tag']} ({ing['name']}, {ing['kind']}): {ing.get('anchor_prompt') or '; '.join(ing.get('facts') or [])}"
        for ing in compiled.get("ingredients") or []
    )
    history_lines = "\n".join(
        f"{'User' if m['role'] == 'user' else 'Director'}: {m['content'][:400]}"
        for m in (tl.get("flow_chat_messages") or [])[-6:]
    )
    current_scenes = "\n".join(
        f"- S{int(s['slot_index']):02d} ({s['title_vi']}): VO={s.get('voiceover_vi', '')}"
        for s in (tl.get("flow_slots") or [])
    )

    llm_result: dict[str, Any] | None = None
    if _has_configured_llm():
        director_prompt = (
            "You are a concise, practical Vietnamese Creative Video Director inside a Google Flow node canvas.\n"
            f"Project DNA: name='{proj.get('name', '')}', theme='{proj.get('description', '')}', "
            f"aspect='{tl.get('aspect', '9:16')}', resolution='{tl.get('resolution', '1080p')}', "
            f"target_duration=~{target_dur}s.\n"
            f"Visual Style: {proj.get('visual_style_prompt') or 'Photorealistic natural lighting'}\n"
            f"Project Instructions: {proj.get('flow_instructions') or 'Use Visual Style & Locked Ingredients'}\n"
            f"Locked Cast/Props:\n{anchor_summary or '- None specified'}\n"
            f"Current Scenes:\n{current_scenes or '- None yet'}\n"
            f"Recent Chat:\n{history_lines or '- New session'}\n"
            f"Latest User Message: {clean_msg}\n\n"
            "Output ONLY valid JSON with keys:\n"
            "- reply_vi: friendly direct Vietnamese response (2-4 short sentences reviewing/refining scenes and suggesting 1 follow-up option if helpful).\n"
            "- idea_summary: concise 1-line Vietnamese episode premise.\n"
            f"- scenes: JSON array of {scene_count} objects with keys: slot_index (1..N), title_vi, voiceover_vi (10-18 natural spoken Vietnamese words), flow_mode ('ingredients'|'frame_relay'|'scene_break'), camera_motion, veo_prompt_en (Assume Google Flow Project Instructions already lock global visual style and each @tag identity, and Google Flow Ingredients are named identically to each tag (max 3 @tag refs per scene). Reference active ingredients directly by exact @<tag> token (e.g. @nha_hoang), focus veo_prompt_en concisely on shot framing, subject action, camera motion, lighting, and end with 'no text, no subtitles, no watermarks').\n"
        )
        try:
            raw = llm_service._generate_response(
                prompt=director_prompt, request_timeout=45.0, max_retries=1
            )
            parsed_obj = _extract_json_object(raw)
            if isinstance(parsed_obj, dict) and isinstance(parsed_obj.get("scenes"), list) and parsed_obj["scenes"]:
                llm_result = parsed_obj
        except Exception:
            llm_result = None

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

    if llm_result:
        reply_vi = str(llm_result.get("reply_vi") or "").strip()
        idea_summary = str(llm_result.get("idea_summary") or clean_msg).strip()[:1000]
        raw_scenes = [row for row in llm_result["scenes"] if isinstance(row, dict)]
    else:
        raw_scenes = _deterministic_flow_slots(
            idea=clean_msg,
            scene_count=scene_count,
            aspect=tl["aspect"],
            project=proj,
            compiled_plan=compiled,
        )
        idea_summary = clean_msg[:1000]
        scene_preview = "\n".join(
            f"- S{idx + 1:02d}: {row['title_vi']} - {row['voiceover_vi']}"
            for idx, row in enumerate(raw_scenes[:6])
        )
        extra_note = f"\n(+{len(raw_scenes) - 6} cảnh)" if len(raw_scenes) > 6 else ""
        reply_vi = (
            f"Đã phác thảo {len(raw_scenes)} cảnh (~{target_dur}s · {tl['aspect']}):\n"
            f"{scene_preview}{extra_note}"
        )

    proposed_slots = [
        timeline_store._normalize_flow_slot(
            {
                "slot_index": row.get("slot_index") or (idx + 1),
                "title_vi": row.get("title_vi") or f"Cảnh {idx + 1}",
                "slug_filename": slugify_vi_filename(idx + 1, str(row.get("title_vi") or f"canh_{idx + 1}")),
                "voiceover_vi": row.get("voiceover_vi") or "",
                "veo_prompt_en": row.get("veo_prompt_en") or "",
                "flow_mode": row.get("flow_mode") or ("ingredients" if idx == 0 else "frame_relay"),
                "camera_motion": row.get("camera_motion") or _CAMERA_MOTIONS[idx % len(_CAMERA_MOTIONS)],
                "anchor_ingredient_id": row.get("anchor_ingredient_id") or default_anchor_id,
                "ingredient_tags": row.get("ingredient_tags") or default_tags,
            },
            idx,
        )
        for idx, row in enumerate(raw_scenes)
    ]

    now = time.time()
    user_msg = timeline_store._normalize_chat_message(
        {"role": "user", "content": clean_msg, "created_at": now}, 0
    )
    assistant_msg = timeline_store._normalize_chat_message(
        {
            "role": "assistant",
            "content": reply_vi or f"Đã lên xong {len(proposed_slots)} cảnh đề xuất.",
            "idea_summary": idea_summary,
            "proposed_slots": proposed_slots,
            "created_at": now + 0.01,
        },
        1,
    )

    with timeline_store._timeline_lock(timeline_id):
        tl = timeline_store._read_timeline_locked(timeline_id)
        msgs = list(tl.get("flow_chat_messages") or [])
        msgs.extend([user_msg, assistant_msg])
        tl["flow_chat_messages"] = msgs[-40:]
        if not tl.get("flow_idea"):
            tl["flow_idea"] = idea_summary
        tl["updated_at"] = time.time()
        timeline_store._write_timeline_locked(timeline_id, tl)

    if auto_spawn:
        spawned = generate_flow_storyboard(
            timeline_id,
            idea=idea_summary,
            scene_count=len(proposed_slots),
            slots_override=proposed_slots,
            auto_synthesize_tts=auto_synthesize_tts,
        )
        return {
            "timeline": spawned["timeline"],
            "reply_message": assistant_msg,
            "proposed_slots": proposed_slots,
            "spawned": True,
        }

    return {
        "timeline": timeline_store.get_timeline(timeline_id, run_audit=True),
        "reply_message": assistant_msg,
        "proposed_slots": proposed_slots,
        "spawned": False,
    }
