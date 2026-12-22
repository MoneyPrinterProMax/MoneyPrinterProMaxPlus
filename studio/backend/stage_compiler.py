"""Dual deterministic + chunked LLM compiler mapping raw stories or screenplays into 2D puppet stage_lines."""

from __future__ import annotations

import json
import re
import unicodedata
from typing import Any

from loguru import logger

VALID_STAGE_EMOTIONS = frozenset(
    {"neutral", "angry", "smirk", "cry", "shock", "happy", "kneel"}
)
VALID_STAGE_ACTIONS = frozenset(
    {
        "idle",
        "enter_left",
        "enter_right",
        "exit_left",
        "exit_right",
        "step_forward",
        "step_back",
        "jump_angry",
        "tremble",
        "slap_strike",
        "fall_knees",
        "point",
    }
)
VALID_STAGE_VFX = frozenset(
    {
        "none",
        "anger_vein",
        "sweat_drop",
        "shock_lines",
        "slap_mark",
        "dark_gloom",
        "question_marks",
    }
)
VALID_STAGE_SFX = frozenset(
    {
        "none",
        "slap",
        "table_slam",
        "glass_shatter",
        "boom_sting",
        "thunder",
        "phone_ring",
        "crowd_gasp",
        "footsteps",
    }
)
VALID_STAGE_CAMERAS = frozenset(
    {"wide", "focus_speaker", "close_reaction", "impact_shake"}
)
VALID_STAGE_OUTFITS = frozenset(
    {
        "default",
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
    }
)
VALID_STAGE_PROPS = frozenset(
    {
        "none",
        "tea_cup",
        "contract",
        "black_card",
        "cash_stack",
        "phone",
        "mic",
        "crown",
        "bandage",
    }
)
VALID_STAGE_SIDES = frozenset({"left", "center", "right"})
_PROP_TAG_RE = re.compile(r"^[a-z0-9_]{2,32}$")

_SCENE_HEADER_RE = re.compile(
    r"^(?:#{1,4}\s*)?(?:cảnh|phan\s*canh|scene|chương|chuong|hồi|hoi|ep\s*\d+)\s*(\d+)?\s*[:.\-\]]?\s*(.*)$",
    re.IGNORECASE,
)
_AT_SCREENPLAY_RE = re.compile(
    r"^@([A-Za-z0-9_]{2,32})(?:\s*[\(\[]([^)\]]+)[\)\]])?\s*:\s*(.+)$"
)
_COLON_LINE_RE = re.compile(
    r"^([^\n:()\[\]]{2,40})(?:\s*[\(\[]([^)\]]+)[\)\]])?\s*:\s*(.+)$"
)
_QUOTE_DIALOGUE_RE = re.compile(r'(?:"([^"\n]{2,500})"|“([^”\n]{2,500})”|«([^»\n]{2,500})»)')
_INLINE_TAG_TOKEN_RE = re.compile(r"@([a-z0-9_]{2,32})", re.IGNORECASE)

_NARRATOR_ALIASES = frozenset(
    {"narrator", "dan_chuyen", "dẫn chuyện", "thuyết minh", "người dẫn", "kể"}
)


def _fold_text(text: str) -> str:
    decomposed = unicodedata.normalize("NFKD", str(text or "").replace("đ", "d").replace("Đ", "D"))
    ascii_only = "".join(ch for ch in decomposed if not unicodedata.combining(ch))
    return re.sub(r"\s+", " ", ascii_only).strip().lower()


def normalize_stage_line(raw: dict[str, Any], idx: int = 0) -> dict[str, Any] | None:
    """Normalize a single 2D stage dialogue/action beat into canonical enums."""
    if not isinstance(raw, dict):
        return None
    raw_speaker = str(raw.get("speaker") or "").strip().lstrip("@").lower()[:32]
    if raw_speaker in _NARRATOR_ALIASES:
        raw_speaker = "narrator"
    text = str(raw.get("text") or raw.get("dialogue") or "").strip()[:500]
    sfx = str(raw.get("sfx") or "none").strip().lower()
    if sfx not in VALID_STAGE_SFX:
        sfx = "none"
    if not text and sfx == "none":
        return None

    emotion = str(raw.get("emotion") or "neutral").strip().lower()
    if emotion not in VALID_STAGE_EMOTIONS:
        emotion = "neutral"

    action = str(raw.get("action") or "idle").strip().lower()
    if action not in VALID_STAGE_ACTIONS:
        action = "idle"

    vfx = str(raw.get("vfx") or "none").strip().lower()
    if vfx not in VALID_STAGE_VFX:
        vfx = "none"

    camera = str(raw.get("camera") or ("wide" if not raw_speaker or raw_speaker == "narrator" else "focus_speaker")).strip().lower()
    if camera not in VALID_STAGE_CAMERAS:
        camera = "focus_speaker"

    default_side = "center" if raw_speaker in {"", "narrator"} else ("left" if idx % 2 == 0 else "right")
    side = str(raw.get("side") or default_side).strip().lower()
    if side not in VALID_STAGE_SIDES:
        side = default_side

    outfit = str(raw.get("outfit") or "default").strip().lower()
    if outfit not in VALID_STAGE_OUTFITS:
        outfit = "default"

    prop = str(raw.get("prop") or "none").strip().lstrip("@").lower()
    if prop not in VALID_STAGE_PROPS and not _PROP_TAG_RE.fullmatch(prop):
        prop = "none"

    try:
        pause_after = float(raw.get("pause_after") if raw.get("pause_after") is not None else 0.18)
    except (TypeError, ValueError):
        pause_after = 0.18
    pause_after = round(max(0.05, min(1.5, pause_after)), 2)

    return {
        "speaker": raw_speaker or "narrator",
        "side": side,
        "emotion": emotion,
        "action": action,
        "vfx": vfx,
        "sfx": sfx,
        "camera": camera,
        "outfit": outfit,
        "prop": prop,
        "text": text,
        "pause_after": pause_after,
    }


def infer_stage_cues(
    text: str,
    stage_hint: str = "",
    *,
    is_narrator: bool = False,
    prop_aliases: list[tuple[str, str]] | None = None,
) -> dict[str, str]:
    """Infer 2D emotion, action, VFX, SFX, camera, outfit, and prop from text and stage hints at $0 AI cost."""
    combined = _fold_text(f"{stage_hint} {text}")
    emotion = "neutral"
    action = "idle"
    vfx = "none"
    sfx = "none"
    camera = "wide" if is_narrator else "focus_speaker"
    outfit = "default"
    prop = "none"

    if any(k in combined for k in ("slap_strike", "bofetada", "bat tai", "an tat", "tat thang", "tat vao", "tat han", "tat co")):
        emotion, action, vfx, sfx, camera = "angry", "slap_strike", "slap_mark", "slap", "impact_shake"
    elif re.search(r"\b(tat|va|chat|slap)\b", combined):
        emotion, action, vfx, sfx, camera = "angry", "slap_strike", "slap_mark", "slap", "impact_shake"
    elif any(k in combined for k in ("table_slam", "dap ban", "vo ban", "dam ban", "slam")):
        emotion, action, vfx, sfx, camera = "angry", "jump_angry", "anger_vein", "table_slam", "impact_shake"
    elif any(k in combined for k in ("glass_shatter", "vo ly", "dap vo", "nem ly", "vo tan", "shatter")):
        emotion, action, vfx, sfx, camera = "shock", "step_back", "shock_lines", "glass_shatter", "impact_shake"
    elif any(k in combined for k in ("fall_knees", "quy xuong", "quy goi", "dap dau", "van xin", "cau xin", "kneel")):
        emotion, action, vfx, sfx, camera = "kneel", "fall_knees", "dark_gloom", "boom_sting", "close_reaction"
    elif any(k in combined for k in ("khoc", "nuoc mat", "nuc no", "nghen ngao", "toe khoc", "run ray", "tremble", "cry")):
        emotion, action, vfx = "cry", "tremble", "sweat_drop"
    elif any(k in combined for k in ("cuoi khay", "nhech mep", "cuoi lanh", "mia mai", "khinh bi", "smirk")):
        emotion, action = "smirk", "step_forward"
    elif any(k in combined for k in ("sung so", "khong the nao", "cai gi", "chet lang", "kinh ngac", "hoang hot", "shock")) or "!?" in text or "?!" in text:
        emotion, action, vfx, sfx, camera = "shock", "step_back", "shock_lines", "boom_sting", "close_reaction"
    elif any(k in combined for k in ("cuoi tuoi", "vui mung", "hanh phuc", "chuc mung", "tuyet voi", "happy")):
        emotion, action = "happy", "step_forward"
    elif any(k in combined for k in ("cut khoi", "khon nan", "im ngay", "im di", "do vo dung", "tuc gian", "gao len", "quat")):
        emotion, action, vfx = "angry", "point", "anger_vein"
    elif "!" in text:
        emotion, action, vfx = "angry", "point", "anger_vein"
    elif "?" in text:
        vfx = "question_marks"

    if any(k in combined for k in ("phone_ring", "dien thoai reo", "chuong dien thoai", "tieng chuong")):
        sfx = "phone_ring"
    elif any(k in combined for k in ("sam set", "tieng sam", "thunder")):
        sfx = "thunder"
    elif any(k in combined for k in ("buoc vao", "tien vao", "enter_left")):
        action = "enter_left"
        if sfx == "none":
            sfx = "footsteps"
    elif any(k in combined for k in ("exit_left", "bo di", "quay lung bo")):
        action = "exit_left"
    elif any(k in combined for k in ("chi tay", "chi mat", "point")):
        action = "point"

    if not is_narrator:
        for prop_key, keywords in (
            ("tea_cup", ("chen tra", "ly tra", "ly ruou", "chen canh", "hat nuoc")),
            ("contract", ("don ly hon", "giay tu hon", "hop dong", "xet nghiem", "giay kham")),
            ("black_card", ("the den", "the ngan hang", "quet the")),
            ("cash_stack", ("xap tien", "coc tien", "so do", "vali tien")),
            ("phone", ("dien thoai", "ghi am", "livestream")),
            ("mic", ("micro", "hop bao")),
            ("crown", ("vuong mien", "dang co")),
            ("bandage", ("bang dau", "quan bang", "bang gac")),
        ):
            if any(k in combined for k in keywords):
                prop = prop_key
                break
        if prop_aliases:
            for alias, ptag in prop_aliases:
                if alias in combined:
                    prop = ptag
                    break

    known_prop_tags = {ptag for _, ptag in (prop_aliases or [])}

    # Parse explicit stage directives inside hints like "(angry, outfit:gown_luxury, prop:tea_cup, sfx:slap)"
    for token in re.split(r"[,;/|]+", _fold_text(stage_hint)):
        tok = token.strip()
        if not tok:
            continue
        if ":" in tok:
            key, val = [p.strip() for p in tok.split(":", 1)]
            if key in {"emo", "emotion"}:
                if val in VALID_STAGE_EMOTIONS:
                    emotion = val
            elif key in {"act", "action"}:
                if val in VALID_STAGE_ACTIONS:
                    action = val
            elif key == "vfx" and val in VALID_STAGE_VFX:
                vfx = val
            elif key == "sfx" and val in VALID_STAGE_SFX:
                sfx = val
            elif key in {"cam", "camera"}:
                if val in VALID_STAGE_CAMERAS:
                    camera = val
            elif key in {"outfit", "body", "trang_phuc"}:
                if val in VALID_STAGE_OUTFITS:
                    outfit = val
            elif key in {"prop", "dao_cu", "item"}:
                clean_p = val.lstrip("@")
                if clean_p in VALID_STAGE_PROPS or _PROP_TAG_RE.fullmatch(clean_p):
                    prop = clean_p
            continue
        if tok in VALID_STAGE_EMOTIONS:
            emotion = tok
        elif tok in VALID_STAGE_ACTIONS:
            action = tok
        elif tok in VALID_STAGE_VFX:
            vfx = tok
        elif tok in VALID_STAGE_SFX:
            sfx = tok
        elif tok in VALID_STAGE_CAMERAS:
            camera = tok
        elif tok in VALID_STAGE_OUTFITS and tok != "default":
            outfit = tok
        elif tok in VALID_STAGE_PROPS and tok != "none":
            prop = tok
        elif tok.startswith("@") and tok[1:] in known_prop_tags:
            prop = tok[1:]

    return {
        "emotion": emotion,
        "action": action,
        "vfx": vfx,
        "sfx": sfx,
        "camera": camera,
        "outfit": outfit,
        "prop": prop,
    }


def _build_ingredient_matchers(
    ingredients: list[dict[str, Any]],
) -> tuple[dict[str, dict[str, Any]], list[tuple[str, str]], list[tuple[str, str]], list[tuple[str, str]]]:
    by_tag: dict[str, dict[str, Any]] = {}
    char_aliases: list[tuple[str, str]] = []
    loc_aliases: list[tuple[str, str]] = []
    prop_aliases: list[tuple[str, str]] = []
    for ing in ingredients or []:
        if not isinstance(ing, dict):
            continue
        tag = str(ing.get("tag") or "").strip().lower()
        if not tag:
            continue
        by_tag[tag] = ing
        kind = str(ing.get("kind") or "").strip().lower()
        name = str(ing.get("name") or "").strip()
        aliases = {tag, tag.replace("_", " ")}
        if name:
            aliases.add(_fold_text(name))
            # Also support short honorific or given name >= 3 chars if unambiguous later
        target_list = (
            char_aliases
            if kind == "character"
            else (loc_aliases if kind == "location" else (prop_aliases if kind == "product" else None))
        )
        if target_list is not None:
            for al in aliases:
                if len(al) >= 2:
                    target_list.append((al, tag))
    char_aliases.sort(key=lambda pair: -len(pair[0]))
    loc_aliases.sort(key=lambda pair: -len(pair[0]))
    prop_aliases.sort(key=lambda pair: -len(pair[0]))
    return by_tag, char_aliases, loc_aliases, prop_aliases


def _match_speaker_tag(
    label: str,
    by_tag: dict[str, dict[str, Any]],
    char_aliases: list[tuple[str, str]],
) -> str:
    clean = label.strip().lstrip("@").lower()
    if clean in _NARRATOR_ALIASES:
        return "narrator"
    if clean in by_tag:
        return clean
    folded = _fold_text(label)
    for alias, tag in char_aliases:
        if alias in folded or folded == alias:
            return tag
    # Fallback safe ASCII slug for ad-hoc named speaker not yet saved as an Ingredient
    slug = re.sub(r"[^a-z0-9]+", "_", folded).strip("_")[:24]
    return slug or "narrator"


def _match_location_tag(text: str, loc_aliases: list[tuple[str, str]]) -> str:
    folded = _fold_text(text)
    for alias, tag in loc_aliases:
        if alias in folded:
            return tag
    return ""


def _parse_raw_lines_to_beats(
    text: str,
    by_tag: dict[str, dict[str, Any]],
    char_aliases: list[tuple[str, str]],
    loc_aliases: list[tuple[str, str]],
    prop_aliases: list[tuple[str, str]] | None = None,
) -> list[dict[str, Any]]:
    """Split raw story/screenplay text into preliminary scene buckets with unplaced stage beats."""
    clean = str(text or "").replace("\r\n", "\n").strip()
    if not clean:
        return []

    scenes: list[dict[str, Any]] = []
    current_title = ""
    current_loc = ""
    current_beats: list[dict[str, Any]] = []
    last_speaker = "narrator"

    def _flush_scene() -> None:
        nonlocal current_beats, current_title, current_loc
        if current_beats:
            scenes.append(
                {
                    "title_vi": current_title,
                    "location_tag": current_loc,
                    "beats": current_beats,
                }
            )
        current_beats = []
        current_title = ""
        current_loc = ""

    for raw_line in clean.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if re.fullmatch(r"[-=*_]{3,}", line):
            _flush_scene()
            continue

        m_hdr = _SCENE_HEADER_RE.match(line)
        if m_hdr and len(line) < 96:
            _flush_scene()
            hdr_tail = (m_hdr.group(2) or "").strip()
            current_title = hdr_tail or line.lstrip("# ").strip()
            current_loc = _match_location_tag(line, loc_aliases)
            continue

        # Screenplay format: `@tag (hint): dialogue` or `Name (hint): dialogue`
        m_at = _AT_SCREENPLAY_RE.match(line)
        if m_at:
            spk = _match_speaker_tag(m_at.group(1), by_tag, char_aliases)
            hint = m_at.group(2) or ""
            spoken = m_at.group(3).strip()
            cues = infer_stage_cues(
                spoken, hint, is_narrator=(spk == "narrator"), prop_aliases=prop_aliases
            )
            current_beats.append({"speaker": spk, "text": spoken, **cues})
            if spk != "narrator":
                last_speaker = spk
            if not current_loc:
                current_loc = _match_location_tag(f"{hint} {spoken}", loc_aliases)
            continue

        m_col = _COLON_LINE_RE.match(line)
        if m_col and not line.lower().startswith(("http://", "https://")):
            prefix = m_col.group(1).strip()
            hint = m_col.group(2) or ""
            spoken = m_col.group(3).strip()
            spk = _match_speaker_tag(prefix, by_tag, char_aliases)
            # Only treat `X: Y` as dialogue if X looks like a name (<= 5 words)
            if len(prefix.split()) <= 5:
                cues = infer_stage_cues(
                    spoken,
                    f"{prefix} {hint}",
                    is_narrator=(spk == "narrator"),
                    prop_aliases=prop_aliases,
                )
                current_beats.append({"speaker": spk, "text": spoken, **cues})
                if spk != "narrator":
                    last_speaker = spk
                if not current_loc:
                    current_loc = _match_location_tag(f"{hint} {spoken}", loc_aliases)
                continue

        # Fiction prose with quoted speech `"..."` or `“...”`
        quotes = list(_QUOTE_DIALOGUE_RE.finditer(line))
        if quotes:
            cursor = 0
            line_speaker = last_speaker
            for qm in quotes:
                pre = line[cursor : qm.start()].strip()
                spoken = next((g for g in qm.groups() if g), "").strip()
                # Check attribution inside leading narrative snippet
                matched_in_pre = ""
                if pre:
                    pre_folded = _fold_text(pre)
                    for alias, tag in char_aliases:
                        if alias in pre_folded:
                            matched_in_pre = tag
                            break
                    # Keep concise narrative setup if meaningful
                    if len(pre.split()) >= 5 and pre_folded not in _NARRATOR_ALIASES:
                        nar_cues = infer_stage_cues(pre, "", is_narrator=True)
                        current_beats.append({"speaker": "narrator", "text": pre, **nar_cues})
                spk = matched_in_pre or line_speaker or "narrator"
                if spk == "narrator" and char_aliases:
                    spk = char_aliases[0][1]
                cues = infer_stage_cues(
                    spoken, pre, is_narrator=(spk == "narrator"), prop_aliases=prop_aliases
                )
                current_beats.append({"speaker": spk, "text": spoken, **cues})
                if spk != "narrator":
                    last_speaker = spk
                    line_speaker = spk
                cursor = qm.end()
            tail = line[cursor:].strip(" ,;.")
            if tail and len(tail.split()) >= 5:
                tail_cues = infer_stage_cues(tail, "", is_narrator=True)
                current_beats.append({"speaker": "narrator", "text": tail, **tail_cues})
        else:
            # Dash dialogue (`- Cô nói đi!`) or pure narration paragraph
            if line.startswith(("- ", "– ")):
                spoken = line[2:].strip()
                # Alternate speakers across consecutive dash lines when 2+ chars exist
                chars_only = [tag for _, ing in by_tag.items() if ing.get("kind") == "character" for tag in [ing["tag"]]]
                if chars_only:
                    if last_speaker in chars_only and len(chars_only) > 1:
                        next_idx = (chars_only.index(last_speaker) + 1) % len(chars_only)
                        spk = chars_only[next_idx]
                    else:
                        spk = chars_only[0]
                    last_speaker = spk
                else:
                    spk = "narrator"
                cues = infer_stage_cues(
                    spoken, "", is_narrator=(spk == "narrator"), prop_aliases=prop_aliases
                )
                current_beats.append({"speaker": spk, "text": spoken, **cues})
            else:
                # Split long prose paragraphs into concise beats (~2 sentences max)
                sentences = [s.strip() for s in re.split(r"(?<=[.!?…])\s+", line) if s.strip()]
                buf = ""
                for sent in sentences or [line]:
                    cand = f"{buf} {sent}".strip() if buf else sent
                    if len(cand) > 220 and buf:
                        cues = infer_stage_cues(buf, "", is_narrator=True)
                        current_beats.append({"speaker": "narrator", "text": buf, **cues})
                        buf = sent
                    else:
                        buf = cand
                if buf:
                    cues = infer_stage_cues(buf, "", is_narrator=True)
                    current_beats.append({"speaker": "narrator", "text": buf, **cues})

        if not current_loc:
            current_loc = _match_location_tag(line, loc_aliases)

    _flush_scene()
    return scenes


def _rebalance_scene_buckets(
    buckets: list[dict[str, Any]],
    target_scene_count: int | None,
) -> list[dict[str, Any]]:
    if not buckets:
        return []
    # If there was only 1 giant unstructured bucket with many beats, split into balanced 6-10 beat scenes
    all_beats = [b for sc in buckets for b in (sc.get("beats") or [])]
    if len(buckets) == 1 and len(all_beats) > 8:
        desired = (
            max(1, min(80, int(target_scene_count)))
            if target_scene_count and target_scene_count > 1
            else max(1, min(80, (len(all_beats) + 7) // 8))
        )
        per_scene = max(1, (len(all_beats) + desired - 1) // desired)
        out: list[dict[str, Any]] = []
        base_loc = buckets[0].get("location_tag") or ""
        for i in range(0, len(all_beats), per_scene):
            chunk = all_beats[i : i + per_scene]
            out.append(
                {
                    "title_vi": f"Phân đoạn {len(out) + 1}",
                    "location_tag": base_loc,
                    "beats": chunk,
                }
            )
        return out[:80]

    # If multiple buckets exceed 80, merge neighboring buckets gracefully
    while len(buckets) > 80:
        merged: list[dict[str, Any]] = []
        for i in range(0, len(buckets), 2):
            a = buckets[i]
            if i + 1 < len(buckets):
                b = buckets[i + 1]
                merged.append(
                    {
                        "title_vi": a.get("title_vi") or b.get("title_vi") or f"Cảnh {len(merged) + 1}",
                        "location_tag": a.get("location_tag") or b.get("location_tag") or "",
                        "beats": [*(a.get("beats") or []), *(b.get("beats") or [])][:32],
                    }
                )
            else:
                merged.append(a)
        buckets = merged

    # If caller explicitly asked for more scenes than single-beat splits when few buckets exist
    if (
        target_scene_count
        and len(buckets) < target_scene_count <= 80
        and len(all_beats) >= target_scene_count
    ):
        desired = min(80, int(target_scene_count))
        per_scene = max(1, (len(all_beats) + desired - 1) // desired)
        out_split: list[dict[str, Any]] = []
        for i in range(0, len(all_beats), per_scene):
            out_split.append(
                {
                    "title_vi": buckets[0].get("title_vi") if i == 0 else f"Cảnh {len(out_split) + 1}",
                    "location_tag": buckets[0].get("location_tag") or "",
                    "beats": all_beats[i : i + per_scene],
                }
            )
        return out_split[:80]

    return buckets[:80]


def _finalize_stage_slot(
    slot_index: int,
    bucket: dict[str, Any],
    by_tag: dict[str, dict[str, Any]],
    loc_aliases: list[tuple[str, str]],
) -> dict[str, Any]:
    raw_beats = list(bucket.get("beats") or [])[:24]
    char_sides: dict[str, str] = {}
    side_order = ("left", "right", "center")
    seen_in_scene: set[str] = set()
    stage_lines: list[dict[str, Any]] = []
    tags_seen: list[str] = []

    loc_tag = str(bucket.get("location_tag") or "").strip().lower()
    if not loc_tag and loc_aliases:
        loc_tag = _match_location_tag(str(bucket.get("title_vi") or ""), loc_aliases)

    for b_idx, raw_b in enumerate(raw_beats):
        spk = str(raw_b.get("speaker") or "narrator").strip().lstrip("@").lower()
        if spk == "narrator" or not spk:
            side = "center"
        else:
            if spk not in char_sides:
                char_sides[spk] = side_order[min(len(char_sides), len(side_order) - 1)]
            side = str(raw_b.get("side") or char_sides[spk])
            if spk not in seen_in_scene:
                seen_in_scene.add(spk)
                if raw_b.get("action") == "idle" and b_idx > 0:
                    raw_b = {
                        **raw_b,
                        "action": "enter_left" if char_sides[spk] == "left" else "enter_right",
                    }
            if spk in by_tag and spk not in tags_seen:
                tags_seen.append(spk)

        norm = normalize_stage_line({**raw_b, "speaker": spk, "side": side}, b_idx)
        if norm:
            stage_lines.append(norm)
            p_tag = str(norm.get("prop") or "")
            if p_tag in by_tag and by_tag[p_tag].get("kind") == "product" and p_tag not in tags_seen:
                tags_seen.append(p_tag)

    if loc_tag and loc_tag not in tags_seen:
        tags_seen.append(loc_tag)

    vo_joined = " ".join(ln["text"] for ln in stage_lines if ln.get("text"))[:3900]
    first_title = str(bucket.get("title_vi") or "").strip()
    if not first_title:
        first_txt = stage_lines[0]["text"] if stage_lines else f"Cảnh {slot_index}"
        first_title = first_txt[:42].rstrip(" ,.;:") or f"Cảnh {slot_index}"

    anchor_id = ""
    for tag in tags_seen:
        ing = by_tag.get(tag)
        if ing and ing.get("kind") == "character":
            anchor_id = str(ing["id"])
            break
    if not anchor_id:
        for tag in tags_seen:
            ing = by_tag.get(tag)
            if ing and ing.get("kind") != "audio":
                anchor_id = str(ing["id"])
                break

    words = sum(len(ln["text"].split()) for ln in stage_lines)
    est_sec = max(5, min(180, int(round(max(4.0, words * 0.42 + len(stage_lines) * 0.25)))))
    char_desc = ", ".join(f"@{t}" for t in tags_seen[:3]) or "2D story characters"
    return {
        "slot_index": slot_index,
        "title_vi": first_title[:100],
        "voiceover_vi": vo_joined,
        "flow_mode": "scene_break" if slot_index > 1 else "ingredients",
        "camera_motion": "2D staged camera",
        "panel_motion": "none",
        "clip_volume": None,
        "anchor_ingredient_id": anchor_id,
        "ingredient_tags": tags_seen[:8],
        "veo_prompt_en": f"2D animated story scene {slot_index} featuring {char_desc}.",
        "recommended_flow_seconds": est_sec,
        "stage_lines": stage_lines,
    }


def parse_story_deterministic(
    text: str,
    ingredients: list[dict[str, Any]],
    *,
    target_scene_count: int | None = None,
) -> list[dict[str, Any]]:
    """Parse explicit screenplays or long stories into structured 2D stage slots at $0 AI cost."""
    by_tag, char_aliases, loc_aliases, prop_aliases = _build_ingredient_matchers(ingredients)
    buckets = _parse_raw_lines_to_beats(text, by_tag, char_aliases, loc_aliases, prop_aliases)
    if not buckets:
        return []
    balanced = _rebalance_scene_buckets(buckets, target_scene_count)
    return [
        _finalize_stage_slot(idx + 1, bucket, by_tag, loc_aliases)
        for idx, bucket in enumerate(balanced)
    ]


def _looks_like_explicit_script(text: str) -> bool:
    lines = [ln.strip() for ln in str(text or "").splitlines() if ln.strip()]
    if not lines:
        return False
    tagged = sum(1 for ln in lines if _AT_SCREENPLAY_RE.match(ln) or _COLON_LINE_RE.match(ln))
    return (tagged / max(1, len(lines))) >= 0.35


def _chunk_long_text(text: str, max_chars: int = 2800) -> list[str]:
    paras = [p.strip() for p in re.split(r"\n+", str(text or "").strip()) if p.strip()]
    chunks: list[str] = []
    cur = ""
    for para in paras:
        if len(para) > max_chars:
            if cur:
                chunks.append(cur)
                cur = ""
            for i in range(0, len(para), max_chars):
                chunks.append(para[i : i + max_chars])
            continue
        cand = f"{cur}\n{para}".strip() if cur else para
        if len(cand) > max_chars and cur:
            chunks.append(cur)
            cur = para
        else:
            cur = cand
    if cur:
        chunks.append(cur)
    return chunks[:20]


def _extract_json_array(raw: str) -> list[dict[str, Any]] | None:
    cleaned = str(raw or "").strip()
    if "```" in cleaned:
        m = re.search(r"```(?:json)?\s*([\s\S]*?)```", cleaned)
        if m:
            cleaned = m.group(1).strip()
    start = cleaned.find("[")
    end = cleaned.rfind("]")
    if start < 0 or end <= start:
        return None
    try:
        parsed = json.loads(cleaned[start : end + 1])
    except (ValueError, TypeError):
        return None
    if isinstance(parsed, list) and all(isinstance(x, dict) for x in parsed):
        return parsed
    return None


def _compile_chunk_with_llm(
    chunk_text: str,
    ingredients: list[dict[str, Any]],
    chunk_scenes_target: int,
) -> list[dict[str, Any]] | None:
    from app.services import llm

    char_lines = [
        f"- @{ing['tag']}: {ing.get('name', '')}"
        for ing in ingredients
        if ing.get("kind") == "character" and ing.get("tag")
    ]
    loc_lines = [
        f"- @{ing['tag']}: {ing.get('name', '')}"
        for ing in ingredients
        if ing.get("kind") == "location" and ing.get("tag")
    ]
    product_lines = [
        f"- @{ing['tag']}: {ing.get('name', '')}"
        for ing in ingredients
        if ing.get("kind") == "product" and ing.get("tag")
    ]
    prompt = "\n".join(
        [
            "Convert this story excerpt into a JSON array of 2D animated story scenes.",
            f"Target ~{chunk_scenes_target} scene(s), each holding 4-10 dialogue/narration beats in `stage_lines`.",
            "Available character @tags (use exact tag without @ in `speaker`, or 'narrator' for narration):",
            *(char_lines or ["- narrator: Dẫn chuyện"]),
            "Available location @tags (put best match in `location_tag` or omit):",
            *(loc_lines or ["- none"]),
            "Available custom prop @tags (use exact tag without @ in `prop` when relevant):",
            *(product_lines or ["- none"]),
            "",
            f"Allowed `emotion`: {sorted(VALID_STAGE_EMOTIONS)}",
            f"Allowed `action`: {sorted(VALID_STAGE_ACTIONS)}",
            f"Allowed `vfx`: {sorted(VALID_STAGE_VFX)}",
            f"Allowed `sfx`: {sorted(VALID_STAGE_SFX)}",
            f"Allowed `camera`: {sorted(VALID_STAGE_CAMERAS)}",
            f"Allowed `outfit`: {sorted(VALID_STAGE_OUTFITS)}",
            f"Allowed `prop`: {sorted(VALID_STAGE_PROPS)} or any custom product tag above",
            "",
            "Output ONLY valid JSON array: "
            '[{"title_vi": "...", "location_tag": "...", "stage_lines": '
            '[{"speaker": "...", "emotion": "...", "action": "...", "vfx": "...", "sfx": "...", "camera": "...", "outfit": "default", "prop": "none", "text": "..."}]}]',
            "",
            "Story excerpt:",
            chunk_text,
        ]
    )
    try:
        raw = llm._generate_response(prompt)
    except Exception as exc:
        logger.debug(f"LLM 2D stage compile unavailable, falling back to deterministic parser: {exc}")
        return None
    return _extract_json_array(str(raw or ""))


def compile_story_to_stage_slots(
    text: str,
    ingredients: list[dict[str, Any]],
    *,
    target_scene_count: int | None = None,
    use_llm: bool = True,
) -> list[dict[str, Any]]:
    """Compile explicit scripts or long stories into Flow slots populated with 2D stage_lines."""
    clean = str(text or "").strip()
    if not clean:
        return []
    if not use_llm or _looks_like_explicit_script(clean):
        return parse_story_deterministic(
            clean, ingredients, target_scene_count=target_scene_count
        )

    by_tag, char_aliases, loc_aliases, prop_aliases = _build_ingredient_matchers(ingredients)
    chunks = _chunk_long_text(clean)
    all_buckets: list[dict[str, Any]] = []
    per_chunk_target = (
        max(1, min(10, (int(target_scene_count) + len(chunks) - 1) // len(chunks)))
        if target_scene_count
        else max(1, min(4, len(clean) // (600 * len(chunks)) + 1))
    )

    llm_ok = True
    for chunk in chunks:
        llm_scenes = (
            _compile_chunk_with_llm(chunk, ingredients, per_chunk_target)
            if llm_ok
            else None
        )
        if llm_scenes:
            for item in llm_scenes:
                beats = [
                    b
                    for b in (
                        normalize_stage_line(line, i)
                        for i, line in enumerate(item.get("stage_lines") or [])
                    )
                    if b is not None
                ]
                if beats:
                    all_buckets.append(
                        {
                            "title_vi": str(item.get("title_vi") or "").strip(),
                            "location_tag": str(item.get("location_tag") or "").strip().lower(),
                            "beats": beats,
                        }
                    )
        else:
            llm_ok = False  # Don't hammer failing LLM across remaining chunks
            all_buckets.extend(_parse_raw_lines_to_beats(chunk, by_tag, char_aliases, loc_aliases, prop_aliases))

    if not all_buckets:
        return parse_story_deterministic(
            clean, ingredients, target_scene_count=target_scene_count
        )
    balanced = _rebalance_scene_buckets(all_buckets, target_scene_count)
    return [
        _finalize_stage_slot(idx + 1, bucket, by_tag, loc_aliases)
        for idx, bucket in enumerate(balanced)
    ]


def ensure_slot_stage_lines(
    slot: dict[str, Any],
    ingredients: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Return normalized stage_lines for a slot, auto-deriving from voiceover_vi or title if empty."""
    existing = slot.get("stage_lines")
    if isinstance(existing, list) and existing:
        out = [
            norm
            for i, item in enumerate(existing[:32])
            for norm in [normalize_stage_line(item, i)]
            if norm is not None
        ]
        if out:
            return out

    fallback_text = str(slot.get("voiceover_vi") or "").strip() or str(slot.get("title_vi") or "").strip()
    if not fallback_text:
        return [
            {
                "speaker": "narrator",
                "side": "center",
                "emotion": "neutral",
                "action": "idle",
                "vfx": "none",
                "sfx": "none",
                "camera": "wide",
                "outfit": "default",
                "prop": "none",
                "text": str(slot.get("title_vi") or f"Scene {slot.get('slot_index', 1)}"),
                "pause_after": 0.2,
            }
        ]

    # Try parsing voiceover_vi directly using character tags attached to the slot/project
    slot_tags = {str(t or "").strip().lstrip("@").lower() for t in (slot.get("ingredient_tags") or [])}
    slot_chars = [
        ing
        for ing in (ingredients or [])
        if ing.get("kind") == "character"
        and (not slot_tags or str(ing.get("tag") or "").lower() in slot_tags)
    ]
    slot_ings = (
        slot_chars + [ing for ing in (ingredients or []) if ing.get("kind") in {"location", "product"}]
        if slot_chars
        else ingredients
    )
    parsed = parse_story_deterministic(fallback_text, slot_ings, target_scene_count=1)
    if parsed and parsed[0].get("stage_lines"):
        lines = parsed[0]["stage_lines"]
        # If narration ended up empty of characters when slot explicitly names a character, cast the anchor!
        if (
            len(lines) == 1
            and lines[0]["speaker"] == "narrator"
            and slot_chars
            and not _QUOTE_DIALOGUE_RE.search(fallback_text)
            and ":" not in fallback_text
        ):
            char_tag = str(slot_chars[0]["tag"]).lower()
            cues = infer_stage_cues(fallback_text, "", is_narrator=False)
            return [
                normalize_stage_line(
                    {"speaker": char_tag, "side": "left", "text": fallback_text, **cues},
                    0,
                )
            ]  # type: ignore[list-item]
        return lines

    cues = infer_stage_cues(fallback_text, "", is_narrator=True)
    return [normalize_stage_line({"speaker": "narrator", "side": "center", "text": fallback_text, **cues}, 0)]  # type: ignore[list-item]
