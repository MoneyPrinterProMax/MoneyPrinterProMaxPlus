"""Multi-engine Flow scene runner supporting parallel generation and End-Frame chained continuity."""

from __future__ import annotations

import base64
import io
import logging
import mimetypes
import re
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any
from urllib.parse import quote

import requests
from PIL import Image, UnidentifiedImageError

from app.config import config
from app.models.schema import VideoAspect
from app.services import material as material_service
from studio.backend import (
    animal_cover,
    cost_ledger,
    flow_bridge,
    project_store,
    provider_registry,
    r2_storage,
    stage_2d,
    timeline_store,
)
from studio.backend.errors import StudioHttpError
from studio.backend.modules import muse2api_manager, wavespeed_manager

_JOBS_LOCK = threading.Lock()
_ACTIVE_JOBS: dict[str, threading.Event] = {}
_LOGGER = logging.getLogger(__name__)
_IMAGE_GENERATORS = frozenset({"gemini_image", "muse2api_image"})
_FLOW_STAGE_TAG_RE = re.compile(r"\[(?:I2V[^\]]*|2\.5D[^\]]*)\]\s*", re.IGNORECASE)
_FLOW_BRACKET_PREFIX_RE = re.compile(r"^(?:\s*\[[^\]]{1,80}\]\s*)+")
_MUSE_AT_TAG_RE = re.compile(r"@([A-Za-z0-9_-]+)")
_MUSE_IMAGE_REF_RE = re.compile(r"^image(\d+)$", re.IGNORECASE)
_VIETNAMESE_CHAR_RE = re.compile(
    r"[\u0102\u0103\u00c2\u00e2\u0110\u0111\u00ca\u00ea\u00d4\u00f4\u01a0\u01a1\u01af\u01b0\u1ea0-\u1ef9]"
)
_DAY_BADGE_RE = re.compile(r"\bday\s*\d+(?:\s*/\s*\d+)?\b", re.IGNORECASE)

FLOW_GENERATOR_SPECS: tuple[dict[str, Any], ...] = (
    {
        "id": "manual",
        "label": "Tự tải file lên (Thủ công)",
        "requires_key": False,
        "supports_start_frame": True,
        "settings_section": "",
        "hint_vi": "Tự tạo clip/ảnh từ bất kỳ công cụ nào rồi tải file lên cảnh",
    },
    {
        "id": "puppet_2d",
        "label": "Hoạt hình 2D",
        "requires_key": False,
        "supports_start_frame": False,
        "settings_section": "",
        "hint_vi": "Ghép mặt nhân vật vào khung xương 2D, tự cử động và nhép môi theo thoại",
    },
    {
        "id": "gemini_image",
        "label": "Gemini Image (Khóa nhân vật)",
        "requires_key": True,
        "supports_start_frame": True,
        "settings_section": "llm",
        "hint_vi": "Sinh đồng loạt ảnh khóa nhân vật từ @Nguyên liệu (Manhwa / Storyboard)",
    },
    {
        "id": "gemini_veo",
        "label": "Gemini Video (Omni / Veo)",
        "requires_key": True,
        "supports_start_frame": True,
        "settings_section": "llm",
        "hint_vi": "Dùng khóa Gemini API (hỗ trợ gemini-omni-1.2-flash & Veo), nhận khung đầu 0% và cuối 100%",
    },
    {
        "id": "muse2api_image",
        "label": "muse.ai Image (Module)",
        "requires_key": True,
        "supports_start_frame": True,
        "settings_section": "modules",
        "hint_vi": "Sinh ảnh khóa nhân vật qua module muse2api",
    },
    {
        "id": "muse2api_video",
        "label": "muse.ai Video (Module)",
        "requires_key": True,
        "supports_start_frame": True,
        "settings_section": "modules",
        "hint_vi": "Sinh video từ văn bản hoặc khung đầu qua module muse2api",
    },
    {
        "id": "wavespeed",
        "label": "WaveSpeed AI (Module)",
        "requires_key": True,
        "supports_start_frame": True,
        "settings_section": "modules",
        "hint_vi": "Sinh video I2V khung đầu & T2V qua module WaveSpeed AI",
    },
    {
        "id": "volcengine_seedance",
        "label": "Volcano Seedance",
        "requires_key": True,
        "supports_start_frame": False,
        "settings_section": "system",
        "hint_vi": "Dùng khóa Volcano Ark Seedance trong config.toml",
    },
    {
        "id": "metaso_minimax",
        "label": "MiniMax Hailuo",
        "requires_key": True,
        "supports_start_frame": False,
        "settings_section": "system",
        "hint_vi": "Dùng khóa Metaso MiniMax trong config.toml",
    },
    {
        "id": "pexels",
        "label": "Pexels Stock Video",
        "requires_key": True,
        "supports_start_frame": False,
        "settings_section": "tts",
        "hint_vi": "Tìm clip có sẵn từ Pexels theo từng cảnh (miễn phí)",
    },
)


def _has_list_key(app_key: str) -> bool:
    raw = config.app.get(app_key)
    if isinstance(raw, list):
        return any(str(v).strip() for v in raw)
    return bool(str(raw or "").strip())


def _is_generator_configured(generator_id: str) -> bool:
    gid = generator_id.strip().lower()
    if gid in {"manual", "puppet_2d"}:
        return True
    if gid in {"gemini_veo", "gemini_image"}:
        return bool(str(config.app.get("gemini_api_key") or "").strip())
    if gid in {"muse2api_image", "muse2api_video"}:
        return muse2api_manager.is_ready()
    if gid == "wavespeed":
        return wavespeed_manager.is_ready()
    if gid == "pexels":
        return _has_list_key("pexels_api_keys")
    if gid == "volcengine_seedance":
        try:
            from app.services import volcengine_seedance

            return bool(str(volcengine_seedance.get_api_key() or "").strip())
        except Exception:
            return False
    if gid == "metaso_minimax":
        try:
            from app.services import metaso_minimax

            return bool(str(metaso_minimax.get_api_key() or "").strip())
        except Exception:
            return False
    if gid.startswith("custom_video_"):
        return provider_registry.is_custom_provider_ready(gid)
    return False


def list_flow_generators() -> list[dict[str, Any]]:
    """Return available Flow video generators paired with built-in and custom API readiness."""
    rows: list[dict[str, Any]] = [
        {**spec, "configured": _is_generator_configured(spec["id"]), "is_custom": False}
        for spec in FLOW_GENERATOR_SPECS
    ]
    for prof in provider_registry.list_provider_profiles(category="video"):
        if not prof.get("enabled"):
            continue
        if prof.get("adapter") not in provider_registry.VALID_PROVIDER_ADAPTERS["video"]:
            continue
        cfg = prof.get("config") or {}
        rows.append(
            {
                "id": prof["id"],
                "label": prof["label"],
                "requires_key": bool(cfg.get("requires_api_key", False)),
                "configured": provider_registry.is_custom_provider_ready(prof["id"]),
                "supports_start_frame": bool(cfg.get("supports_start_frame", False)),
                "settings_section": "providers",
                "hint_vi": f"Custom Video API ({prof['adapter']})",
                "is_custom": True,
            }
        )
    return rows


def _aspect_enum(aspect: str) -> VideoAspect:
    if aspect == "16:9":
        return VideoAspect.landscape
    if aspect == "1:1":
        return VideoAspect.square
    return VideoAspect.portrait


def _download_url_to_file(url: str, dest_path: Path) -> None:
    provider_registry.download_media_to_path(url, dest_path)


def _candidate_ingredient_ids(tl: dict[str, Any], slot: dict[str, Any]) -> tuple[list[dict[str, Any]], list[str]]:
    all_ing = project_store.list_ingredients(project_id=tl.get("project_id") or "", include_global=True)
    by_id = {str(i.get("id") or ""): i for i in all_ing}
    by_tag = {str(i.get("tag") or "").lower(): str(i.get("id") or "") for i in all_ing if i.get("tag")}
    anchor_id = str(slot.get("anchor_ingredient_id") or "").strip()
    explicit_tags = [str(t).strip().lower() for t in (slot.get("ingredient_tags") or []) if str(t).strip()]

    candidate_ing_ids: list[str] = []
    if explicit_tags:
        tag_ids = [by_tag[t] for t in explicit_tags if t in by_tag]
        if anchor_id and anchor_id in tag_ids:
            candidate_ing_ids.append(anchor_id)
        for iid in tag_ids:
            if iid not in candidate_ing_ids:
                candidate_ing_ids.append(iid)
    elif anchor_id and anchor_id in by_id:
        candidate_ing_ids.append(anchor_id)

    if not candidate_ing_ids:
        if isinstance(tl.get("flow_ingredient_ids"), list):
            flow_ings = tl["flow_ingredient_ids"]
        else:
            proj_list = project_store.list_projects_payload().get("projects") or []
            proj = next((p for p in proj_list if p.get("id") == tl.get("project_id")), {})
            flow_ings = proj.get("pinned_ingredient_ids") or []
        for iid in flow_ings:
            if iid and iid not in candidate_ing_ids:
                candidate_ing_ids.append(iid)
    return all_ing, candidate_ing_ids


def _find_asset_path_across_ingredients(
    all_ing: list[dict[str, Any]],
    asset_id: str,
    preferred_ing_ids: list[str] | None = None,
) -> Path | None:
    clean_aid = str(asset_id or "").strip()
    if not clean_aid:
        return None
    by_id = {str(ing.get("id") or ""): ing for ing in all_ing}
    ordered_ids: list[str] = []
    for iid in preferred_ing_ids or []:
        if iid and iid not in ordered_ids:
            ordered_ids.append(iid)
    for iid in by_id:
        if iid and iid not in ordered_ids:
            ordered_ids.append(iid)
    for iid in ordered_ids:
        ing = by_id.get(iid)
        if not ing:
            continue
        assets = ing.get("reference_assets") or []
        if not any(str(a.get("id") or "") == clean_aid for a in assets):
            continue
        try:
            _, _, asset_path = project_store.resolve_ingredient_asset_file(iid, clean_aid)
            if asset_path.is_file() and asset_path.stat().st_size > 0:
                return asset_path
        except Exception:
            continue
    return None


def _resolve_chained_prev_end_frame(
    tl: dict[str, Any], slot: dict[str, Any], inbox_dir: Path, execution_mode: str
) -> Path | None:
    sidx = int(slot["slot_index"])
    if execution_mode == "chained" and sidx > 1 and slot.get("flow_mode") != "scene_break":
        prev_end = (inbox_dir / "end_frames" / f"S{sidx - 1:02d}_end_frame.png").resolve()
        if not prev_end.is_file() and r2_storage.is_r2_enabled():
            try:
                prev_key = r2_storage.build_r2_key(
                    "timeline", str(tl.get("id") or ""), prev_end.name, bucket="end_frames"
                )
                r2_storage.download_to_path(prev_key, prev_end)
            except StudioHttpError:
                pass
        if prev_end.is_file() and prev_end.stat().st_size > 0:
            return prev_end
    return None


def _resolve_slot_start_image(
    tl: dict[str, Any],
    slot: dict[str, Any],
    inbox_dir: Path,
    execution_mode: str,
) -> Path | None:
    all_ing, candidate_ing_ids = _candidate_ingredient_ids(tl, slot)
    explicit_start = _find_asset_path_across_ingredients(
        all_ing, str(slot.get("start_asset_id") or ""), candidate_ing_ids
    )
    if explicit_start:
        return explicit_start

    # Hybrid Panel -> Video I2V upgrade: use an existing image panel take on this slot as 0% start frame.
    sel = str(slot.get("selected_file") or "").strip()
    if (
        sel
        and project_store._SAFE_FILENAME_RE.match(sel)
        and Path(sel).suffix.lower() in {".png", ".jpg", ".jpeg", ".webp"}
    ):
        inbox_root = inbox_dir.resolve()
        panel_path = (inbox_root / sel).resolve()
        if panel_path.is_relative_to(inbox_root):
            if not panel_path.is_file() and r2_storage.is_r2_enabled():
                try:
                    p_key = r2_storage.build_r2_key(
                        "timeline", str(tl.get("id") or ""), sel, bucket="inbox"
                    )
                    r2_storage.download_to_path(p_key, panel_path)
                except StudioHttpError:
                    pass
            if panel_path.is_file() and panel_path.stat().st_size > 0:
                return panel_path

    prev_end = _resolve_chained_prev_end_frame(tl, slot, inbox_dir, execution_mode)
    if prev_end:
        return prev_end

    for iid in candidate_ing_ids:
        ing = next((i for i in all_ing if i["id"] == iid), None)
        if not ing:
            continue
        assets = ing.get("reference_assets") or []
        primary = next((a for a in assets if a.get("is_primary")), assets[0] if assets else None)
        if primary:
            try:
                _, _, asset_path = project_store.resolve_ingredient_asset_file(iid, primary["id"])
                if asset_path.is_file():
                    return asset_path
            except Exception:
                continue
    return None


def _resolve_slot_end_image(tl: dict[str, Any], slot: dict[str, Any]) -> Path | None:
    end_id = str(slot.get("end_asset_id") or "").strip()
    if not end_id:
        return None
    all_ing, candidate_ing_ids = _candidate_ingredient_ids(tl, slot)
    return _find_asset_path_across_ingredients(all_ing, end_id, candidate_ing_ids)


def _ingredient_id_for_asset(all_ing: list[dict[str, Any]], asset_id: str) -> str:
    clean_aid = str(asset_id or "").strip()
    if not clean_aid:
        return ""
    for ing in all_ing:
        assets = ing.get("reference_assets") or []
        if any(str(a.get("id") or "") == clean_aid for a in assets):
            return str(ing.get("id") or "").strip()
    return ""


def _resolve_slot_reference_images(
    tl: dict[str, Any],
    slot: dict[str, Any],
    *,
    exclude_paths: list[Path] | tuple[Path, ...] = (),
    exclude_ing_ids: set[str] | None = None,
    max_refs: int = 3,
) -> list[dict[str, Any]]:
    """Resolve primary images of attached non-audio ingredients excluding already-bound ones."""
    all_ing, candidate_ing_ids = _candidate_ingredient_ids(tl, slot)
    by_id = {str(ing.get("id") or ""): ing for ing in all_ing}
    excluded_resolved = {p.resolve() for p in exclude_paths if p and p.is_file()}
    excluded_ids = {i for i in (exclude_ing_ids or set()) if i}
    refs: list[dict[str, Any]] = []
    for iid in candidate_ing_ids:
        if len(refs) >= max_refs:
            break
        if iid in excluded_ids:
            continue
        ing = by_id.get(iid)
        if not ing or ing.get("kind") == "audio":
            continue
        assets = ing.get("reference_assets") or []
        primary = next((a for a in assets if a.get("is_primary")), assets[0] if assets else None)
        if not primary:
            continue
        try:
            _, _, asset_path = project_store.resolve_ingredient_asset_file(iid, primary["id"])
        except Exception:
            continue
        if not asset_path.is_file() or asset_path.stat().st_size <= 0:
            continue
        resolved = asset_path.resolve()
        if resolved in excluded_resolved:
            continue
        excluded_resolved.add(resolved)
        refs.append(
            {
                "id": iid,
                "tag": str(ing.get("tag") or "").strip(),
                "name": str(ing.get("name") or "").strip(),
                "kind": str(ing.get("kind") or "").strip(),
                "facts": [str(f).strip() for f in (ing.get("facts") or []) if str(f).strip()][:4],
                "anchor_prompt": str(ing.get("anchor_prompt") or "").strip()[:300],
                "path": asset_path,
            }
        )
    return refs


def _resolve_gemini_video_model() -> str:
    explicit_video = str(config.app.get("gemini_veo_model") or "").strip()
    if explicit_video:
        return explicit_video
    configured_llm = str(config.app.get("gemini_model_name") or "").strip()
    if configured_llm and ("omni" in configured_llm.lower() or "veo" in configured_llm.lower()):
        return configured_llm
    return "gemini-omni-1.2-flash"


def _extract_interaction_video_bytes(
    *,
    client: Any,
    interaction: Any,
    api_key: str,
) -> bytes:
    vid = getattr(interaction, "output_video", None)
    if vid is None:
        for step in reversed(getattr(interaction, "steps", None) or []):
            for item in reversed(getattr(step, "content", None) or []):
                if getattr(item, "type", None) == "video":
                    vid = item
                    break
            if vid is not None:
                break
    if vid is None:
        return b""

    raw_data = getattr(vid, "data", None)
    if isinstance(raw_data, (bytes, bytearray)):
        return bytes(raw_data)
    if isinstance(raw_data, str) and raw_data.strip():
        try:
            return base64.b64decode(raw_data.strip())
        except Exception:
            pass

    uri = str(getattr(vid, "uri", "") or "").strip()
    if uri:
        try:
            dl = client.files.download(file=uri)
            if dl:
                return dl
        except Exception:
            pass
        from studio.backend import social_publishers

        safe_uri = social_publishers._assert_pinned_https_url(
            uri, ("googleapis.com",), "GEMINI_INVALID_VIDEO_URI"
        )
        resp = requests.get(
            safe_uri,
            headers={"x-goog-api-key": api_key},
            allow_redirects=False,
            stream=True,
            timeout=120.0,
        )
        try:
            resp.raise_for_status()
            buf = bytearray()
            for chunk in resp.iter_content(chunk_size=1024 * 256):
                if chunk:
                    buf.extend(chunk)
                    if len(buf) > provider_registry._MAX_MEDIA_DOWNLOAD_BYTES:
                        raise StudioHttpError(
                            502, "Video tải về vượt quá giới hạn 512 MB", "DOWNLOAD_TOO_LARGE"
                        )
            return bytes(buf)
        finally:
            resp.close()
    return b""


def _run_gemini_omni_interaction(
    *,
    client: Any,
    api_key: str,
    model_id: str,
    prompt: str,
    duration_sec: int,
    aspect: str,
    resolution: str = "720p",
    start_image: Path | None,
    end_image: Path | None,
    reference_images: list[dict[str, Any]] | None = None,
    dest_path: Path,
    cancel_event: threading.Event,
) -> dict[str, Any]:
    has_start = bool(start_image and start_image.is_file())
    has_distinct_end = bool(
        end_image
        and end_image.is_file()
        and (not has_start or end_image.resolve() != start_image.resolve())  # type: ignore[union-attr]
    )
    omni_dur = (
        max(3, min(10, int(duration_sec or 8)))
        if has_distinct_end
        else max(3, min(15, int(duration_sec or 8)))
    )
    omni_aspect = aspect if aspect in {"16:9", "9:16"} else "9:16"

    parts: list[dict[str, Any]] = []
    seen_paths: set[Path] = set()
    ref_labels: list[tuple[int, str, str]] = []

    if has_start:
        assert start_image is not None
        start_mime = mimetypes.guess_type(str(start_image))[0] or "image/png"
        start_b64 = base64.b64encode(start_image.read_bytes()).decode("ascii")
        parts.append({"type": "image", "data": start_b64, "mime_type": start_mime})
        seen_paths.add(start_image.resolve())

    if has_distinct_end:
        assert end_image is not None
        end_mime = mimetypes.guess_type(str(end_image))[0] or "image/png"
        end_b64 = base64.b64encode(end_image.read_bytes()).decode("ascii")
        parts.append({"type": "image", "data": end_b64, "mime_type": end_mime})
        seen_paths.add(end_image.resolve())

    for item in reference_images or []:
        if len(parts) >= 6:
            break
        p = item.get("path")
        if not isinstance(p, Path) or not p.is_file():
            continue
        resolved = p.resolve()
        if resolved in seen_paths:
            continue
        seen_paths.add(resolved)
        ref_mime = mimetypes.guess_type(str(p))[0] or "image/png"
        ref_b64 = base64.b64encode(p.read_bytes()).decode("ascii")
        parts.append({"type": "image", "data": ref_b64, "mime_type": ref_mime})
        ref_labels.append(
            (
                len(parts),
                str(item.get("tag") or "").strip(),
                str(item.get("name") or "").strip(),
            )
        )

    if parts:
        if not ref_labels:
            text_prompt = prompt
            if (
                has_start
                and has_distinct_end
                and "second image" not in prompt.lower()
                and "last frame" not in prompt.lower()
            ):
                text_prompt = (
                    "Use the first image as the exact opening start frame (0%) and the second image "
                    f"as the exact closing end frame (100%). {prompt}"
                )
        else:
            prefix_parts: list[str] = []
            if has_start and has_distinct_end:
                prefix_parts.append(
                    "Image 1 is the exact opening start frame (0%). "
                    "Image 2 is the exact closing end frame (100%)."
                )
            elif has_start:
                prefix_parts.append("Image 1 is the opening scene/frame reference.")
            ref_desc = ", ".join(
                f"Image {idx} is @{tag}" + (f" ({name})" if name and name != tag else "")
                for idx, tag, name in ref_labels
            )
            prefix_parts.append(
                f"Reference ingredients: {ref_desc}. "
                "Preserve the exact visual identity of all reference ingredients."
            )
            text_prompt = " ".join([*prefix_parts, prompt])
        parts.append({"type": "text", "text": text_prompt})
        input_payload: Any = parts
    else:
        input_payload = prompt

    interaction = client.interactions.create(
        model=model_id,
        input=input_payload,
        response_modalities=["video"],
        response_format={
            "type": "video",
            "aspect_ratio": omni_aspect,
            "duration": f"{omni_dur}s",
        },
        background=True,
        store=True,
    )

    deadline = time.monotonic() + 600.0
    interaction_id = str(getattr(interaction, "id", "") or "").strip()
    while True:
        status = str(getattr(interaction, "status", "") or "").strip().lower()
        if status in {"completed"} or getattr(interaction, "output_video", None) is not None:
            break
        if status in {"failed", "cancelled", "incomplete", "budget_exceeded"}:
            err_detail = str(
                getattr(interaction, "error", None) or getattr(interaction, "output_text", "") or ""
            ).strip()
            msg = f"Gemini Omni ({model_id}) {status}" + (f": {err_detail}" if err_detail else "")
            raise StudioHttpError(502, msg[:240], "EMPTY_GENERATED_VIDEO")
        if cancel_event.is_set():
            if interaction_id:
                try:
                    client.interactions.cancel(id=interaction_id)
                except Exception:
                    pass
            raise StudioHttpError(499, "Đã hủy sinh cảnh", "GENERATION_CANCELLED")
        if time.monotonic() > deadline:
            raise StudioHttpError(504, f"Gemini Omni ({model_id}) quá thời gian chờ", "GENERATOR_TIMEOUT")
        if not interaction_id:
            break
        time.sleep(4.0)
        interaction = client.interactions.get(id=interaction_id)

    video_bytes = _extract_interaction_video_bytes(client=client, interaction=interaction, api_key=api_key)
    if not video_bytes:
        raise StudioHttpError(502, f"Gemini Omni ({model_id}) không trả về video", "EMPTY_GENERATED_VIDEO")
    dest_path.parent.mkdir(parents=True, exist_ok=True)
    dest_path.write_bytes(video_bytes)
    return cost_ledger.compute_gemini_omni_cost(interaction, model_id, omni_dur, resolution)


def _compile_image_panel_request(
    *,
    tl: dict[str, Any],
    slot: dict[str, Any],
    prompt: str,
    aspect: str,
    start_image: Path | None,
    max_total_refs: int = 5,
) -> tuple[str, str, list[Path]]:
    clean_aspect = aspect if aspect in {"9:16", "16:9", "1:1"} else "9:16"
    proj_list = project_store.list_projects_payload().get("projects") or []
    proj = next((p for p in proj_list if p.get("id") == tl.get("project_id")), {})
    visual_style = str(proj.get("visual_style_prompt") or "").strip()[:600]
    flow_inst = str(proj.get("flow_instructions") or "").strip()[:1000]

    has_start = bool(start_image and start_image.is_file())
    max_ing_refs = max(0, max_total_refs - (1 if has_start else 0))
    refs = _resolve_slot_reference_images(
        tl,
        slot,
        exclude_paths=[start_image] if has_start and start_image else (),
        max_refs=max_ing_refs,
    )

    ref_paths: list[Path] = []
    prompt_lines: list[str] = []
    img_idx = 1
    if has_start and start_image is not None:
        ref_paths.append(start_image)
        prompt_lines.append(
            f"Image {img_idx} is a scene composition and lighting continuity reference from the previous frame."
        )
        img_idx += 1

    if refs:
        ref_descs: list[str] = []
        for item in refs:
            ref_paths.append(item["path"])
            desc = f"Image {img_idx} is @{item['tag']}"
            if item.get("name") and item["name"] != item["tag"]:
                desc += f" ({item['name']})"
            if item.get("facts"):
                desc += f" [{'; '.join(item['facts'])}]"
            elif item.get("anchor_prompt"):
                desc += f" [{item['anchor_prompt'][:120]}]"
            ref_descs.append(desc)
            img_idx += 1
        prompt_lines.append(
            "Character & location reference sheets: "
            + ", ".join(ref_descs)
            + ". Strictly lock the exact facial features, eye color, hairstyle, outfit, and proportions from these @tag sheets, "
            "and compose ONE brand-new full-bleed single-panel scene instead of copying turnaround grids or white borders."
        )

    if visual_style:
        prompt_lines.append(f"Visual style: {visual_style}")
    if flow_inst:
        prompt_lines.append(f"Project instructions: {flow_inst}")
    prompt_lines.append(f"Scene direction ({clean_aspect}): {prompt}")
    prompt_lines.append(
        f"Hard rules: full-bleed {clean_aspect} single panel edge-to-edge, zero speech bubbles, zero dialogue boxes, "
        "no text overlay, no captions, no subtitles, no logos, no watermarks."
    )
    return clean_aspect, "\n".join(prompt_lines), ref_paths


def _run_gemini_image(
    *,
    tl: dict[str, Any],
    slot: dict[str, Any],
    prompt: str,
    aspect: str,
    start_image: Path | None,
    dest_path: Path,
    cancel_event: threading.Event,
) -> dict[str, Any]:
    from google import genai
    from google.genai import types

    if cancel_event.is_set():
        raise StudioHttpError(499, "Đã hủy sinh cảnh", "GENERATION_CANCELLED")

    api_key = str(config.app.get("gemini_api_key") or "").strip()
    if not api_key:
        raise StudioHttpError(400, "Thiếu gemini_api_key để chạy Gemini Image", "GENERATOR_KEY_MISSING")

    clean_aspect, compiled_prompt, ref_paths = _compile_image_panel_request(
        tl=tl,
        slot=slot,
        prompt=prompt,
        aspect=aspect,
        start_image=start_image,
        max_total_refs=5,
    )
    contents: list[Any] = [
        types.Part.from_bytes(
            data=p.read_bytes(),
            mime_type=mimetypes.guess_type(str(p))[0] or "image/png",
        )
        for p in ref_paths
    ]
    contents.append(compiled_prompt)

    configured_model = str(config.app.get("gemini_image_model") or "").strip()
    candidates = [
        m for m in dict.fromkeys((configured_model, "gemini-2.5-flash-image", "gemini-3.1-flash-image")) if m
    ]
    client = genai.Client(api_key=api_key)
    gen_config = types.GenerateContentConfig(
        response_modalities=["IMAGE"],
        image_config=types.ImageConfig(aspect_ratio=clean_aspect),
    )

    response = None
    used_model = candidates[0]
    for idx, model_id in enumerate(candidates):
        if cancel_event.is_set():
            raise StudioHttpError(499, "Đã hủy sinh cảnh", "GENERATION_CANCELLED")
        used_model = model_id
        try:
            response = client.models.generate_content(
                model=model_id,
                contents=contents,
                config=gen_config,
            )
            break
        except Exception as exc:
            msg_lower = str(exc).lower()
            if "429" in msg_lower or "resource_exhausted" in msg_lower or "quota" in msg_lower:
                raise StudioHttpError(
                    429,
                    "Hết hạn mức Gemini Image API, vui lòng thử lại sau",
                    "GEMINI_QUOTA_EXCEEDED",
                ) from None
            is_missing = "404" in msg_lower or "not_found" in msg_lower or "not found" in msg_lower
            if is_missing and idx + 1 < len(candidates):
                continue
            raise StudioHttpError(502, "Không thể tạo ảnh từ Gemini API", "GEMINI_IMAGE_FAILED") from None

    if cancel_event.is_set():
        raise StudioHttpError(499, "Đã hủy sinh cảnh", "GENERATION_CANCELLED")

    img_bytes = b""
    for cand in getattr(response, "candidates", None) or []:
        content = getattr(cand, "content", None)
        for part in getattr(content, "parts", None) or []:
            inline = getattr(part, "inline_data", None)
            raw_data = getattr(inline, "data", None) if inline else None
            if not raw_data:
                continue
            decoded = base64.b64decode(raw_data) if isinstance(raw_data, str) else bytes(raw_data)
            if decoded:
                img_bytes = decoded
                break
        if img_bytes:
            break

    if not img_bytes:
        raise StudioHttpError(502, "Gemini không trả về ảnh cảnh", "EMPTY_GENERATED_IMAGE")
    if len(img_bytes) > project_store.MAX_REF_ASSET_BYTES:
        raise StudioHttpError(502, "Ảnh sinh từ Gemini vượt giới hạn 20 MB", "INVALID_GENERATED_IMAGE")

    try:
        with Image.open(io.BytesIO(img_bytes)) as verified:
            verified.verify()
        with Image.open(io.BytesIO(img_bytes)) as opened:
            w, h = opened.size
            if w < 64 or h < 64:
                raise StudioHttpError(502, "Ảnh sinh từ Gemini không hợp lệ", "INVALID_GENERATED_IMAGE")
            out_img = opened.convert("RGBA") if "A" in opened.getbands() else opened.convert("RGB")
            dest_path.parent.mkdir(parents=True, exist_ok=True)
            out_img.save(dest_path, format="PNG")
    except StudioHttpError:
        raise
    except (UnidentifiedImageError, OSError, ValueError) as exc:
        raise StudioHttpError(502, "Ảnh sinh từ Gemini bị hỏng", "INVALID_GENERATED_IMAGE") from exc

    return cost_ledger.compute_gemini_image_cost(response, used_model)


def _run_muse2api_image(
    *,
    tl: dict[str, Any],
    slot: dict[str, Any],
    prompt: str,
    aspect: str,
    start_image: Path | None,
    dest_path: Path,
    cancel_event: threading.Event,
) -> dict[str, Any]:
    clean_aspect, compiled_prompt, ref_paths = _compile_image_panel_request(
        tl=tl,
        slot=slot,
        prompt=prompt,
        aspect=aspect,
        start_image=start_image,
        max_total_refs=4,
    )
    return muse2api_manager.generate_image(
        prompt=compiled_prompt,
        aspect=clean_aspect,
        reference_paths=ref_paths,
        dest_path=dest_path,
        cancel_event=cancel_event,
    )


def _strip_flow_prompt_tags(
    tl: dict[str, Any] | None,
    prompt: str,
    *,
    preserve_image_refs: bool = False,
) -> str:
    """Strip internal [I2V]/[2.5D] tags and resolve @ingredient handles to plain names."""
    cleaned = str(prompt or "").strip()
    cleaned = cleaned.removeprefix("Continue seamlessly from the reference start frame.").strip()
    cleaned = _FLOW_BRACKET_PREFIX_RE.sub("", _FLOW_STAGE_TAG_RE.sub("", cleaned)).strip()
    proj_id = str((tl or {}).get("project_id") or "")
    by_tag = {
        str(ing.get("tag") or "").strip().lower(): ing
        for ing in project_store.list_ingredients(project_id=proj_id, include_global=True)
        if ing.get("tag")
    }

    def _replace_at_tag(match: re.Match[str]) -> str:
        raw_tag = match.group(1)
        if preserve_image_refs:
            img_m = _MUSE_IMAGE_REF_RE.match(raw_tag)
            if img_m:
                return f"@Image{img_m.group(1)}"
        ing = by_tag.get(raw_tag.lower())
        if isinstance(ing, dict):
            raw_name = str(ing.get("name") or "").lstrip("@").strip()
            is_clean_name = bool(
                raw_name
                and "_" not in raw_name
                and not _VIETNAMESE_CHAR_RE.search(raw_name)
                and not _DAY_BADGE_RE.search(raw_name)
            )
            if is_clean_name:
                return raw_name
            kind = str(ing.get("kind") or "").strip().lower()
            if kind == "location":
                return "the outdoor stone area"
            if kind == "character":
                return "the operator"
            return ""
        return raw_tag.replace("_", " ")

    replaced = _MUSE_AT_TAG_RE.sub(_replace_at_tag, cleaned)
    return re.sub(r" {2,}", " ", replaced).strip()


def _compile_muse2api_video_prompt(
    tl: dict[str, Any] | None,
    prompt: str,
    *,
    has_start_image: bool,
    has_end_image: bool = False,
) -> str:
    """Strip internal [I2V] tags and @ingredient handles so muse.ai sees @Image1/@Image2 instead of @username."""
    cleaned = _strip_flow_prompt_tags(tl, prompt, preserve_image_refs=True)
    if has_start_image and has_end_image and "@image2" not in cleaned.lower():
        return (
            "Use @Image1 as the exact opening first frame (0%) and @Image2 as the exact closing end frame (100%) "
            "on a locked stationary tripod camera. Keep background architecture, foliage, lighting geometry, and "
            "unwashed surfaces strictly fixed without morphing or dissolving; change surface cleanliness ONLY "
            "where the active spray physically hits, and keep any handheld tool continuously anchored to the "
            "foreground frame edge from entry until clean retraction before @Image2: "
            f"{cleaned}"
        )
    if has_start_image and "@image1" not in cleaned.lower():
        return (
            "Animate @Image1 as the opening first frame with smooth, natural motion "
            f"and consistent visual style: {cleaned}"
        )
    return cleaned


def _run_muse2api_video(
    *,
    tl: dict[str, Any] | None = None,
    prompt: str,
    duration_sec: int,
    aspect: str,
    start_image: Path | None,
    end_image: Path | None = None,
    dest_path: Path,
    cancel_event: threading.Event,
) -> dict[str, Any]:
    has_start = bool(start_image and start_image.is_file())
    use_end = bool(end_image and end_image.is_file() and muse2api_manager.supports_video_end_frame())
    compiled_prompt = _compile_muse2api_video_prompt(
        tl,
        prompt,
        has_start_image=has_start,
        has_end_image=use_end,
    )
    return muse2api_manager.generate_video(
        prompt=compiled_prompt,
        aspect=aspect,
        duration_sec=duration_sec,
        start_image=start_image,
        end_image=end_image if use_end else None,
        dest_path=dest_path,
        cancel_event=cancel_event,
    )


def _run_wavespeed_i2v(
    *,
    tl: dict[str, Any] | None,
    prompt: str,
    duration_sec: int,
    start_image: Path,
    dest_path: Path,
    cancel_event: threading.Event,
) -> dict[str, Any]:
    """Run Image-to-Video on WaveSpeed /api/v3 with module presets, duration mode, and standby failover."""
    if cancel_event.is_set():
        raise StudioHttpError(499, "Đã hủy sinh cảnh", "GENERATION_CANCELLED")

    candidates = wavespeed_manager.get_candidates_for_generation()
    if not candidates:
        raise StudioHttpError(400, wavespeed_manager.unready_reason_vi(), "GENERATOR_KEY_MISSING")

    model_id = wavespeed_manager.get_effective_i2v_model()
    dur_mode = wavespeed_manager.get_default_duration_mode()
    start_img_url, tmp_r2_key = provider_registry._prepare_start_image_reference(start_image)
    try:
        clean_prompt = (
            _strip_flow_prompt_tags(tl, prompt, preserve_image_refs=False)
            or "Smooth natural cinematic motion"
        )
        payload: dict[str, Any] = {"prompt": clean_prompt, "image": start_img_url, "seed": -1}
        if "i2v-5b" in model_id.lower():
            eff_dur = 5
        else:
            eff_dur = (
                5
                if dur_mode == "5"
                else (8 if dur_mode == "8" else (8 if duration_sec >= 7 else 5))
            )
            payload["duration"] = eff_dur

        last_exhausted_err: StudioHttpError | None = None
        for acc_id, api_key in candidates:
            if cancel_event.is_set():
                raise StudioHttpError(499, "Đã hủy sinh cảnh", "GENERATION_CANCELLED")

            def _redact_ws(text: str, *, _k: str = api_key) -> str:
                return str(text or "").replace(_k, "***") if _k else str(text or "")

            try:
                submit_resp = requests.post(
                    f"{wavespeed_manager.WAVESPEED_API_BASE}/{model_id}",
                    json=payload,
                    headers={"Authorization": f"Bearer {api_key}"},
                    proxies=config.proxy,
                    verify=material_service._get_tls_verify(),
                    timeout=(30, 60),
                    allow_redirects=False,
                )
            except Exception as exc:
                raise StudioHttpError(
                    502,
                    f"WaveSpeed lỗi kết nối ({type(exc).__name__}): {_redact_ws(str(exc))}",
                    "WAVESPEED_SUBMIT_FAILED",
                ) from exc

            http_status = int(getattr(submit_resp, "status_code", 0) or 0)
            try:
                body = submit_resp.json()
            except ValueError:
                body = None
            body_code = body.get("code") if isinstance(body, dict) else None
            if http_status != 200 or body_code != 200:
                raw_err = (
                    (body.get("message") or body.get("error"))
                    if isinstance(body, dict)
                    else getattr(submit_resp, "text", "")[:200]
                )
                detail = _redact_ws(str(raw_err or "")).strip() or f"HTTP {http_status}"
                low_detail = detail.lower()
                err_code = body_code if isinstance(body_code, int) and body_code >= 400 else http_status
                if err_code in {401, 403}:
                    raise StudioHttpError(
                        400,
                        f"WaveSpeed từ chối khóa API hoặc model '{model_id}': {detail}",
                        "WAVESPEED_AUTH_FAILED",
                    )
                is_paid_org_gate = any(
                    tok in low_detail
                    for tok in ("paid organization", "paid account", "upgrade", "top-up required to access")
                )
                is_balance_exhausted = (
                    err_code == 402
                    or any(tok in low_detail for tok in ("insufficient", "balance", "credit", "top-up", "paid"))
                ) and not is_paid_org_gate
                if is_balance_exhausted or is_paid_org_gate:
                    err_obj = StudioHttpError(
                        402,
                        f"WaveSpeed thiếu credit hoặc model '{model_id}' cần nạp tiền: {detail}",
                        "WAVESPEED_INSUFFICIENT_CREDIT",
                    )
                    if is_balance_exhausted and acc_id:
                        wavespeed_manager.mark_account_exhausted_and_failover(acc_id, detail)
                        last_exhausted_err = err_obj
                        continue
                    raise err_obj
                if err_code == 429:
                    raise StudioHttpError(
                        429,
                        f"WaveSpeed vượt giới hạn song song (Bronze tối đa 2 tác vụ): {detail}",
                        "WAVESPEED_RATE_LIMIT",
                    )
                raise StudioHttpError(
                    502,
                    f"WaveSpeed từ chối yêu cầu ({http_status}): {detail}",
                    "WAVESPEED_SUBMIT_FAILED",
                )

            data_obj = body.get("data") if isinstance(body, dict) else None
            prediction_id = str(data_obj.get("id") or "").strip() if isinstance(data_obj, dict) else ""
            if not prediction_id:
                raise StudioHttpError(502, "WaveSpeed không trả về prediction id", "WAVESPEED_NO_PREDICTION_ID")

            poll_url = f"{wavespeed_manager.WAVESPEED_API_BASE}/predictions/{quote(prediction_id, safe='')}/result"
            deadline = time.monotonic() + 600.0
            transient_failures = 0
            while True:
                if time.monotonic() > deadline:
                    raise StudioHttpError(504, "WaveSpeed quá thời gian chờ", "GENERATOR_TIMEOUT")
                if cancel_event.wait(3.0):
                    raise StudioHttpError(499, "Đã hủy sinh cảnh", "GENERATION_CANCELLED")
                try:
                    poll_resp = requests.get(
                        poll_url,
                        headers={"Authorization": f"Bearer {api_key}"},
                        proxies=config.proxy,
                        verify=material_service._get_tls_verify(),
                        timeout=(20, 30),
                        allow_redirects=False,
                    )
                    poll_status = int(getattr(poll_resp, "status_code", 0) or 0)
                    if 300 <= poll_status < 400:
                        raise StudioHttpError(
                            502,
                            "WaveSpeed poll không được chuyển hướng (3xx)",
                            "WAVESPEED_POLL_FAILED",
                        )
                    if poll_status in {408, 429, 500, 502, 503, 504}:
                        raise requests.RequestException(f"HTTP {poll_status}")
                    if 400 <= poll_status < 500:
                        raise StudioHttpError(
                            502,
                            f"WaveSpeed từ chối kiểm tra tiến độ (HTTP {poll_status})",
                            "WAVESPEED_POLL_FAILED",
                        )
                    poll_resp.raise_for_status()
                    poll_json = poll_resp.json()
                    transient_failures = 0
                except StudioHttpError:
                    raise
                except (requests.RequestException, ValueError) as exc:
                    transient_failures += 1
                    if transient_failures > 3:
                        raise StudioHttpError(
                            502,
                            f"WaveSpeed lỗi kiểm tra tiến độ: {_redact_ws(str(exc))}",
                            "WAVESPEED_POLL_FAILED",
                        ) from exc
                    continue

                data = (
                    poll_json.get("data")
                    if isinstance(poll_json, dict) and isinstance(poll_json.get("data"), dict)
                    else (poll_json if isinstance(poll_json, dict) else {})
                )
                st = str(data.get("status") or "").strip().lower()
                if st == "completed":
                    outputs = data.get("outputs") if isinstance(data.get("outputs"), list) else []
                    video_url = next(
                        (
                            str(u).strip()
                            for u in outputs
                            if isinstance(u, str) and str(u).strip().startswith(("http://", "https://"))
                        ),
                        "",
                    )
                    if not video_url:
                        raise StudioHttpError(502, "WaveSpeed không trả về URL video", "EMPTY_GENERATED_VIDEO")
                    _download_url_to_file(video_url, dest_path)
                    wavespeed_manager.record_account_success(acc_id)
                    return cost_ledger.compute_wavespeed_i2v_cost(model_id, float(eff_dur))
                if st in {"failed", "cancelled", "canceled", "timeout", "deleted"}:
                    err_txt = _redact_ws(str(data.get("error") or st)).strip() or st
                    raise StudioHttpError(
                        502,
                        f"WaveSpeed lỗi sinh video ({st}): {err_txt}",
                        "WAVESPEED_PREDICTION_FAILED",
                    )

        assert last_exhausted_err is not None
        raise last_exhausted_err
    finally:
        if tmp_r2_key:
            r2_storage.delete_object(tmp_r2_key)


def _run_gemini_veo(
    *,
    prompt: str,
    duration_sec: int,
    aspect: str,
    resolution: str,
    start_image: Path | None,
    end_image: Path | None = None,
    reference_images: list[dict[str, Any]] | None = None,
    prefer_reference_images: bool = False,
    dest_path: Path,
    cancel_event: threading.Event,
) -> dict[str, Any]:
    from google import genai
    from google.genai import types

    api_key = str(config.app.get("gemini_api_key") or "").strip()
    if not api_key:
        raise StudioHttpError(400, "Thiếu gemini_api_key để chạy Gemini Video", "GENERATOR_KEY_MISSING")

    client = genai.Client(api_key=api_key)
    model_id = _resolve_gemini_video_model()
    if "veo" not in model_id.lower():
        return _run_gemini_omni_interaction(
            client=client,
            api_key=api_key,
            model_id=model_id,
            prompt=prompt,
            duration_sec=duration_sec,
            aspect=aspect,
            resolution=resolution,
            start_image=start_image,
            end_image=end_image,
            reference_images=reference_images,
            dest_path=dest_path,
            cancel_event=cancel_event,
        )

    veo_aspect = aspect if aspect in {"16:9", "9:16"} else "16:9"
    has_start = bool(start_image and start_image.is_file())
    has_distinct_end = bool(
        end_image
        and end_image.is_file()
        and (not has_start or end_image.resolve() != start_image.resolve())  # type: ignore[union-attr]
    )

    valid_ref_paths: list[Path] = []
    seen_ref_paths: set[Path] = set()
    for item in reference_images or []:
        p = item.get("path")
        if not isinstance(p, Path) or not p.is_file():
            continue
        resolved = p.resolve()
        if resolved in seen_ref_paths:
            continue
        seen_ref_paths.add(resolved)
        valid_ref_paths.append(p)
        if len(valid_ref_paths) >= 3:
            break

    # Veo 3.1 disallows combining reference_images with image/last_frame, and requires 8s for both.
    use_veo_refs = (
        "veo-3" in model_id.lower()
        and bool(valid_ref_paths)
        and (prefer_reference_images or (not has_start and not has_distinct_end))
    )

    image_arg = None
    cfg_kwargs: dict[str, Any] = {
        "aspect_ratio": veo_aspect,
    }
    if use_veo_refs:
        cfg_kwargs["duration_seconds"] = 8
        cfg_kwargs["reference_images"] = [
            types.VideoGenerationReferenceImage(
                image=types.Image(
                    image_bytes=p.read_bytes(),
                    mime_type=mimetypes.guess_type(str(p))[0] or "image/png",
                ),
                reference_type=types.VideoGenerationReferenceType.ASSET,
            )
            for p in valid_ref_paths
        ]
    else:
        cfg_kwargs["duration_seconds"] = 8 if (duration_sec >= 6 or (has_start and has_distinct_end)) else 5
        if has_start:
            assert start_image is not None
            mime = mimetypes.guess_type(str(start_image))[0] or "image/png"
            image_arg = types.Image(image_bytes=start_image.read_bytes(), mime_type=mime)
            if has_distinct_end:
                assert end_image is not None
                end_mime = mimetypes.guess_type(str(end_image))[0] or "image/png"
                cfg_kwargs["last_frame"] = types.Image(
                    image_bytes=end_image.read_bytes(),
                    mime_type=end_mime,
                )

    if resolution in {"720p", "1080p"} and "veo-3" in model_id.lower():
        cfg_kwargs["resolution"] = resolution

    op = client.models.generate_videos(
        model=model_id,
        prompt=prompt,
        image=image_arg,
        config=types.GenerateVideosConfig(**cfg_kwargs),
    )
    deadline = time.monotonic() + 600.0
    while not op.done:
        if cancel_event.is_set():
            raise StudioHttpError(499, "Đã hủy sinh cảnh", "GENERATION_CANCELLED")
        if time.monotonic() > deadline:
            raise StudioHttpError(504, "Gemini Veo quá thời gian chờ", "GENERATOR_TIMEOUT")
        time.sleep(6.0)
        op = client.operations.get(op)

    videos = (op.response.generated_videos if op.response else None) or []
    if not videos or not videos[0].video:
        raise StudioHttpError(502, "Gemini Veo không trả về video", "EMPTY_GENERATED_VIDEO")

    video_bytes = client.files.download(file=videos[0])
    if not video_bytes:
        raise StudioHttpError(502, "Tệp video Veo bị rỗng", "EMPTY_GENERATED_VIDEO")
    dest_path.parent.mkdir(parents=True, exist_ok=True)
    dest_path.write_bytes(video_bytes)
    return cost_ledger.compute_veo_cost(model_id, float(cfg_kwargs["duration_seconds"]), resolution)


def _run_material_adapter(
    *,
    generator_id: str,
    prompt: str,
    title_vi: str,
    duration_sec: int,
    aspect: str,
    dest_path: Path,
) -> dict[str, Any] | None:
    aspect_enum = _aspect_enum(aspect)
    search_term = prompt if generator_id != "pexels" else flow_bridge.fold_vi_ascii(title_vi or prompt[:60])

    if generator_id == "wavespeed":
        items = material_service.generate_videos_wavespeed(search_term, duration_sec, aspect_enum)
    elif generator_id == "volcengine_seedance":
        from app.services import volcengine_seedance

        items = volcengine_seedance.generate_videos(search_term, duration_sec, aspect_enum)
    elif generator_id == "metaso_minimax":
        from app.services import metaso_minimax

        items = metaso_minimax.generate_videos(search_term, duration_sec, aspect_enum)
    elif generator_id == "pexels":
        items = material_service.search_videos_pexels(search_term, max(3, duration_sec), aspect_enum)
    else:
        raise StudioHttpError(400, f"Nguồn sinh video không hỗ trợ: {generator_id}", "INVALID_GENERATOR")

    if not items or not getattr(items[0], "url", ""):
        raise StudioHttpError(502, f"Nguồn {generator_id} không trả về clip nào", "EMPTY_GENERATED_VIDEO")
    _download_url_to_file(items[0].url, dest_path)
    return cost_ledger.compute_material_adapter_cost(generator_id, duration_sec)


def _generate_one_slot_clip(
    timeline_id: str,
    slot_index: int,
    generator_id: str,
    execution_mode: str,
    cancel_event: threading.Event,
    auto_synthesize_tts: bool,
) -> None:
    if cancel_event.is_set():
        return

    with timeline_store._timeline_lock(timeline_id):
        tl = timeline_store._read_timeline_locked(timeline_id)
        slot = next((s for s in tl["flow_slots"] if int(s["slot_index"]) == slot_index), None)
        if slot is None:
            return
        slot["status"] = "generating"
        slot["status_note"] = f"Đang chạy {generator_id}..."
        tl["updated_at"] = time.time()
        timeline_store._write_timeline_locked(timeline_id, tl)

    inbox_dir = flow_bridge.flow_inbox_dir(timeline_id, create=True)
    all_ing, candidate_ing_ids = _candidate_ingredient_ids(tl, slot)
    if generator_id in _IMAGE_GENERATORS:
        start_img = _find_asset_path_across_ingredients(
            all_ing, str(slot.get("start_asset_id") or ""), candidate_ing_ids
        ) or _resolve_chained_prev_end_frame(tl, slot, inbox_dir, execution_mode)
    else:
        start_img = _resolve_slot_start_image(tl, slot, inbox_dir, execution_mode)
    end_img = _resolve_slot_end_image(tl, slot)
    represented_ing_ids = {
        iid
        for iid in (
            _ingredient_id_for_asset(all_ing, str(slot.get("start_asset_id") or "")),
            _ingredient_id_for_asset(all_ing, str(slot.get("end_asset_id") or "")),
        )
        if iid
    }
    extra_ref_images = _resolve_slot_reference_images(
        tl,
        slot,
        exclude_paths=[p for p in (start_img, end_img) if p],
        exclude_ing_ids=represented_ing_ids,
        max_refs=3,
    )
    prompt = str(slot.get("veo_prompt_en") or slot.get("title_vi") or f"Scene {slot_index}").strip()
    is_veo3_ingredients = (
        generator_id == "gemini_veo"
        and "veo-3" in _resolve_gemini_video_model().lower()
        and slot.get("flow_mode") == "ingredients"
        and not str(slot.get("start_asset_id") or "").strip()
        and not str(slot.get("end_asset_id") or "").strip()
        and not (execution_mode == "chained" and slot_index > 1)
    )
    all_ing_refs = _resolve_slot_reference_images(tl, slot, max_refs=3) if is_veo3_ingredients else []
    use_multi_refs = is_veo3_ingredients and len(all_ing_refs) >= 2
    if (
        generator_id not in _IMAGE_GENERATORS
        and start_img
        and not use_multi_refs
        and execution_mode == "chained"
        and "continue seamlessly" not in prompt.lower()
    ):
        prompt = f"Continue seamlessly from the reference start frame. {prompt}"
    dur_sec = max(4, int(slot.get("recommended_flow_seconds") or 5))
    ext = ".png" if generator_id in _IMAGE_GENERATORS else ".mp4"
    dest_path = flow_bridge.reserve_slot_take_path(inbox_dir, slot_index, generator_id, ext)

    try:
        cost_meta: dict[str, Any] | None = None
        puppet_slot_patch: dict[str, Any] | None = None
        if generator_id == "puppet_2d":
            puppet_res = stage_2d.render_puppet_2d_slot(
                tl=tl,
                slot=slot,
                ingredients=all_ing,
                timeline_id=timeline_id,
                dest_path=dest_path,
                cancel_event=cancel_event,
                auto_synthesize_tts=auto_synthesize_tts,
            )
            cost_meta = puppet_res.get("cost_meta")
            puppet_slot_patch = puppet_res.get("slot_patch")
        elif generator_id == "gemini_image":
            cost_meta = _run_gemini_image(
                tl=tl,
                slot=slot,
                prompt=prompt,
                aspect=tl["aspect"],
                start_image=start_img,
                dest_path=dest_path,
                cancel_event=cancel_event,
            )
        elif generator_id == "muse2api_image":
            cost_meta = _run_muse2api_image(
                tl=tl,
                slot=slot,
                prompt=prompt,
                aspect=tl["aspect"],
                start_image=start_img,
                dest_path=dest_path,
                cancel_event=cancel_event,
            )
        elif generator_id == "muse2api_video":
            cover_cfg = tl.get("animal_cover") if isinstance(tl.get("animal_cover"), dict) else {}
            if cover_cfg.get("enabled") and str(cover_cfg.get("reference_video_file") or "").strip():
                ref_seg = animal_cover.ensure_slot_reference_segment(timeline_id, slot_index, tl)
                if ref_seg is None:
                    raise StudioHttpError(
                        400,
                        "Không tìm thấy đoạn video tham chiếu cho Cover động vật",
                        "COVER_REF_MISSING",
                    )
                animal_img = start_img or (extra_ref_images[0] if extra_ref_images else None)
                cover_mode = str(cover_cfg.get("cover_mode") or "auto").strip().lower()
                use_keyframe_fb = cover_mode == "keyframe_fallback"
                if not use_keyframe_fb:
                    v2v_prompt = animal_cover.build_animal_cover_prompt(
                        cover_cfg,
                        prompt,
                        use_v2v=True,
                        has_animal_image=bool(animal_img),
                    )
                    try:
                        cost_meta = muse2api_manager.generate_video(
                            prompt=v2v_prompt,
                            aspect=tl["aspect"],
                            duration_sec=dur_sec,
                            start_image=animal_img,
                            reference_video=ref_seg,
                            dest_path=dest_path,
                            cancel_event=cancel_event,
                        )
                    except StudioHttpError as exc:
                        if (
                            cover_mode != "auto"
                            or exc.code
                            in {
                                "GENERATION_CANCELLED",
                                "MUSE2API_QUOTA_EXCEEDED",
                                "WORKER_OFFLINE",
                                "MODULE_DISABLED",
                            }
                            or exc.status_code in {401, 403, 429, 499}
                        ):
                            raise
                        _LOGGER.warning(
                            "Animal Cover @Video1 fallback to keyframes for %s S%02d: %s",
                            timeline_id,
                            slot_index,
                            exc.message,
                        )
                        use_keyframe_fb = True
                if use_keyframe_fb:
                    k_start, k_end = animal_cover.extract_segment_boundary_frames(
                        ref_seg, animal_cover.cover_refs_dir(timeline_id, create=True), slot_index
                    )
                    fb_prompt = animal_cover.build_animal_cover_prompt(
                        cover_cfg,
                        prompt,
                        use_v2v=False,
                        has_animal_image=bool(k_start or animal_img),
                    )
                    cost_meta = muse2api_manager.generate_video(
                        prompt=fb_prompt,
                        aspect=tl["aspect"],
                        duration_sec=dur_sec,
                        start_image=k_start or animal_img,
                        end_image=k_end,
                        dest_path=dest_path,
                        cancel_event=cancel_event,
                    )
                if (
                    str(cover_cfg.get("audio_mode") or "keep_original") == "keep_original"
                    and dest_path.is_file()
                ):
                    animal_cover.mux_original_audio_into_clip(dest_path, ref_seg, dest_path)
            else:
                cost_meta = _run_muse2api_video(
                    tl=tl,
                    prompt=prompt,
                    duration_sec=dur_sec,
                    aspect=tl["aspect"],
                    start_image=start_img,
                    end_image=end_img,
                    dest_path=dest_path,
                    cancel_event=cancel_event,
                )
        elif generator_id.startswith("custom_video_"):
            cost_meta = provider_registry.run_custom_video_provider(
                generator_id,
                prompt=prompt,
                duration_sec=dur_sec,
                aspect=tl["aspect"],
                resolution=tl["resolution"],
                start_image=start_img,
                dest_path=dest_path,
                cancel_event=cancel_event,
            )
        elif generator_id == "gemini_veo":
            cost_meta = _run_gemini_veo(
                prompt=prompt,
                duration_sec=dur_sec,
                aspect=tl["aspect"],
                resolution=tl["resolution"],
                start_image=start_img,
                end_image=end_img,
                reference_images=all_ing_refs if use_multi_refs else extra_ref_images,
                prefer_reference_images=use_multi_refs,
                dest_path=dest_path,
                cancel_event=cancel_event,
            )
        elif generator_id == "wavespeed" and start_img is not None and start_img.is_file():
            cost_meta = _run_wavespeed_i2v(
                tl=tl,
                prompt=prompt,
                duration_sec=dur_sec,
                start_image=start_img,
                dest_path=dest_path,
                cancel_event=cancel_event,
            )
        else:
            cost_meta = _run_material_adapter(
                generator_id=generator_id,
                prompt=prompt,
                title_vi=str(slot.get("title_vi") or ""),
                duration_sec=dur_sec,
                aspect=tl["aspect"],
                dest_path=dest_path,
            )

        if isinstance(cost_meta, dict) and dest_path.is_file() and dest_path.stat().st_size > 0:
            cost_ledger.record_generation_cost(
                project_id=str(tl.get("project_id") or ""),
                timeline_id=timeline_id,
                timeline_name=str(tl.get("name") or ""),
                slot_index=slot_index,
                slot_title=str(slot.get("title_vi") or f"Cảnh {slot_index}"),
                filename=dest_path.name,
                generator_id=generator_id,
                **cost_meta,
            )

        if r2_storage.is_r2_enabled() and dest_path.is_file():
            r2_key = r2_storage.build_r2_key("timeline", timeline_id, dest_path.name, bucket="inbox")
            r2_storage.upload_file(dest_path, r2_key, category="timeline", entity_id=timeline_id)

        with flow_bridge._get_inbox_sync_lock(timeline_id):
            with timeline_store._timeline_lock(timeline_id):
                latest_tl = timeline_store._read_timeline_locked(timeline_id)
                for idx_item, item in enumerate(latest_tl["flow_slots"]):
                    if int(item["slot_index"]) == slot_index:
                        item["selected_file"] = dest_path.name
                        if isinstance(puppet_slot_patch, dict):
                            item.update(puppet_slot_patch)
                            latest_tl["flow_slots"][idx_item] = timeline_store._normalize_flow_slot(
                                item, idx_item
                            )
                        break
                latest_tl["updated_at"] = time.time()
                timeline_store._write_timeline_locked(timeline_id, latest_tl)

            flow_bridge.sync_flow_inbox(
                timeline_id,
                pace_mode="smart_fit",
                auto_harmonize=True,
                auto_synthesize_tts=auto_synthesize_tts,
            )

            # Flip status to matched only after sync_flow_inbox finishes rebuilding V1/A1/T1.
            with timeline_store._timeline_lock(timeline_id):
                latest_tl = timeline_store._read_timeline_locked(timeline_id)
                for item in latest_tl["flow_slots"]:
                    if int(item["slot_index"]) == slot_index:
                        if item.get("status") not in {"matched", "duration_short"}:
                            item["status"] = "matched"
                            item["status_note"] = ""
                        break
                latest_tl["updated_at"] = time.time()
                timeline_store._write_timeline_locked(timeline_id, latest_tl)
    except Exception as exc:
        raw_msg = getattr(exc, "message", None)
        msg = str(raw_msg if raw_msg else exc).strip()[:240]
        if r2_storage.is_r2_enabled() and dest_path.is_file():
            r2_key = r2_storage.build_r2_key("timeline", timeline_id, dest_path.name, bucket="inbox")
            r2_storage.upload_file(dest_path, r2_key, category="timeline", entity_id=timeline_id)

        with flow_bridge._get_inbox_sync_lock(timeline_id):
            with timeline_store._timeline_lock(timeline_id):
                latest_tl = timeline_store._read_timeline_locked(timeline_id)
                for item in latest_tl["flow_slots"]:
                    if int(item["slot_index"]) == slot_index:
                        if item.get("matched_files"):
                            item["status"] = "matched"
                            item["status_note"] = f"Lỗi gen lại: {msg}"[:240]
                        else:
                            item["status"] = "failed"
                            item["status_note"] = msg
                        break
                latest_tl["updated_at"] = time.time()
                timeline_store._write_timeline_locked(timeline_id, latest_tl)
        if isinstance(exc, StudioHttpError):
            raise
        raise StudioHttpError(500, msg, "SCENE_GENERATION_FAILED") from exc


def start_flow_generation(
    timeline_id: str,
    *,
    generator: str = "",
    execution_mode: str = "",
    slot_indices: list[int] | None = None,
    force_regenerate: bool = False,
    wait: bool = False,
    auto_synthesize_tts: bool = True,
    auto_export_video: bool | None = None,
) -> dict[str, Any]:
    """Run AI video generation across Flow Scene Nodes in parallel or chained End-Frame order."""
    with _JOBS_LOCK:
        active = _ACTIVE_JOBS.get(timeline_id)
        if active is not None and not active.is_set():
            raise StudioHttpError(409, "Flow đang sinh cảnh, vui lòng chờ", "GENERATION_ALREADY_RUNNING")

    with timeline_store._timeline_lock(timeline_id):
        tl = timeline_store._read_timeline_locked(timeline_id)

    slots = list(tl.get("flow_slots") or [])
    if not slots:
        raise StudioHttpError(400, "Chưa có Scene Node nào để chạy", "EMPTY_FLOW_SLOTS")

    use_gen = project_store._sanitize_flow_generator(generator or tl.get("flow_generator") or "manual")
    use_mode = project_store._sanitize_execution_mode(execution_mode or tl.get("flow_execution_mode") or "parallel")

    if use_gen == "manual":
        raise StudioHttpError(
            400,
            "Đang chọn Tự tải file lên (Thủ công) - dùng Copy Prompt & Upload file hoặc chọn nguồn API AI",
            "GENERATOR_KEY_MISSING",
        )
    if not _is_generator_configured(use_gen):
        err_msg = (
            muse2api_manager.unready_reason_vi()
            if use_gen in {"muse2api_image", "muse2api_video"}
            else wavespeed_manager.unready_reason_vi()
            if use_gen == "wavespeed"
            else f"Nguồn '{use_gen}' chưa có khóa API trong Cài đặt"
        )
        raise StudioHttpError(
            400,
            err_msg,
            "GENERATOR_KEY_MISSING",
        )

    requested_set = {int(i) for i in (slot_indices or []) if 1 <= int(i) <= 99}
    target_indices: list[int] = []
    for slot in sorted(slots, key=lambda s: int(s["slot_index"])):
        sidx = int(slot["slot_index"])
        if requested_set and sidx not in requested_set:
            continue
        if requested_set or force_regenerate or slot.get("status") not in {"matched", "duration_short"}:
            target_indices.append(sidx)

    if not target_indices:
        return {
            "timeline": timeline_store.get_timeline(timeline_id, run_audit=True),
            "started_slots": [],
            "generator": use_gen,
            "execution_mode": use_mode,
        }

    target_set = set(target_indices)
    with timeline_store._timeline_lock(timeline_id):
        tl = timeline_store._read_timeline_locked(timeline_id)
        tl["flow_generator"] = use_gen
        tl["flow_execution_mode"] = use_mode
        sess = dict(tl.get("muse_script_session") or {})
        sess["awaiting_review"] = False
        if auto_export_video is not None:
            sess["auto_export_video"] = bool(auto_export_video)
        tl["muse_script_session"] = timeline_store._normalize_muse_script_session(sess)
        for slot in tl["flow_slots"]:
            if int(slot["slot_index"]) in target_set:
                slot["status"] = "generating"
                slot["status_note"] = "Đang chờ chạy..."
        tl["updated_at"] = time.time()
        timeline_store._write_timeline_locked(timeline_id, tl)

    cancel_event = threading.Event()
    with _JOBS_LOCK:
        _ACTIVE_JOBS[timeline_id] = cancel_event

    def _run_job() -> None:
        try:
            if use_mode == "parallel" and len(target_indices) > 1:
                gen_cap = (
                    wavespeed_manager.get_max_concurrency()
                    if use_gen == "wavespeed"
                    else muse2api_manager.get_pool_concurrency()
                    if use_gen in {"muse2api_video", "muse2api_image"}
                    else 3
                )
                max_workers = min(gen_cap, len(target_indices))
                with ThreadPoolExecutor(max_workers=max_workers) as pool:
                    futures = [
                        pool.submit(
                            _generate_one_slot_clip,
                            timeline_id,
                            sidx,
                            use_gen,
                            use_mode,
                            cancel_event,
                            auto_synthesize_tts,
                        )
                        for sidx in target_indices
                    ]
                    for fut in futures:
                        try:
                            fut.result()
                        except Exception:
                            pass
            else:
                for sidx in target_indices:
                    if cancel_event.is_set():
                        break
                    try:
                        _generate_one_slot_clip(
                            timeline_id,
                            sidx,
                            use_gen,
                            use_mode,
                            cancel_event,
                            auto_synthesize_tts,
                        )
                    except Exception:
                        if len(target_indices) == 1 and wait:
                            raise
                        continue
        finally:
            with _JOBS_LOCK:
                if _ACTIVE_JOBS.get(timeline_id) is cancel_event:
                    _ACTIVE_JOBS.pop(timeline_id, None)
                no_active_flow_jobs = len(_ACTIVE_JOBS) == 0
            done_tl: dict[str, Any] | None = None
            all_slots: list[dict[str, Any]] = []
            if not cancel_event.is_set():
                done_tl = timeline_store.get_timeline(timeline_id, run_audit=False)
                all_slots = list(done_tl.get("flow_slots") or [])
            all_scenes_complete = len(all_slots) > 0 and all(
                s.get("status") in {"matched", "duration_short"} for s in all_slots
            )
            if (
                use_gen in {"muse2api_video", "muse2api_image"}
                and no_active_flow_jobs
                and (cancel_event.is_set() or not requested_set or all_scenes_complete)
            ):
                try:
                    muse2api_manager.close_idle_browsers(reason="flow_scenes_done")
                except Exception as exc:
                    _LOGGER.debug("Muse browser cleanup skipped: %s", exc)
            if not cancel_event.is_set() and done_tl is not None:
                should_auto_export = (
                    bool(auto_export_video)
                    if auto_export_video is not None
                    else (
                        not requested_set
                        and bool((done_tl.get("muse_script_session") or {}).get("auto_export_video"))
                    )
                )
                if (
                    should_auto_export
                    and len(all_slots) > 0
                    and all(s.get("status") in {"matched", "duration_short"} for s in all_slots)
                ):
                    try:
                        from studio.backend.routers import timelines as timelines_router

                        timelines_router.render_timeline_route(
                            timeline_id,
                            timelines_router.TimelineRenderRequest(
                                quality="final",
                                force_bypass_continuity=True,
                                render_target="auto",
                                wait=wait,
                            ),
                        )
                        with timeline_store._timeline_lock(timeline_id):
                            latest = timeline_store._read_timeline_locked(timeline_id)
                            latest["updated_at"] = time.time()
                            timeline_store._write_timeline_locked(timeline_id, latest)
                        done_tl = timeline_store.get_timeline(timeline_id, run_audit=False)
                    except Exception as exc:
                        _LOGGER.warning("Auto-export after flow generation failed for %s: %s", timeline_id, exc)
                try:
                    from studio.backend import web_push

                    target_lookup = set(target_indices)
                    done_slots = [
                        s
                        for s in (done_tl.get("flow_slots") or [])
                        if int(s.get("slot_index") or 0) in target_lookup
                    ]
                    matched = sum(
                        1 for s in done_slots if s.get("status") in {"matched", "duration_short"}
                    )
                    failed = sum(1 for s in done_slots if s.get("status") == "failed")
                    tl_name = str(done_tl.get("name") or "video")
                    proj_id = str(done_tl.get("project_id") or "default")
                    web_push.notify_action_event_async(
                        "flow_scene_generate",
                        title="Đã xong sinh cảnh AI" if failed == 0 else "Sinh cảnh AI hoàn tất một phần",
                        body=f"{tl_name}: {matched}/{len(target_indices)} cảnh"
                        + (f" ({failed} lỗi)" if failed else ""),
                        url=f"/?tab=projects&project={proj_id}&video={timeline_id}",
                        tag=f"flow-gen-{timeline_id}",
                    )
                except Exception:
                    pass

    if wait:
        _run_job()
        return {
            "timeline": timeline_store.get_timeline(timeline_id, run_audit=True),
            "started_slots": target_indices,
            "generator": use_gen,
            "execution_mode": use_mode,
        }

    thread = threading.Thread(target=_run_job, name=f"flow-gen-{timeline_id[:8]}", daemon=True)
    thread.start()
    return {
        "timeline": timeline_store.get_timeline(timeline_id, run_audit=False),
        "started_slots": target_indices,
        "generator": use_gen,
        "execution_mode": use_mode,
    }


def cancel_flow_generation(timeline_id: str) -> dict[str, Any]:
    """Cancel an active Scene Node generation run and clear pending spinners."""
    with _JOBS_LOCK:
        ev = _ACTIVE_JOBS.pop(timeline_id, None)
        if ev is not None:
            ev.set()

    with timeline_store._timeline_lock(timeline_id):
        tl = timeline_store._read_timeline_locked(timeline_id)
        for slot in tl["flow_slots"]:
            if slot.get("status") == "generating":
                slot["status"] = "matched" if slot.get("matched_files") else "missing"
                slot["status_note"] = ""
        tl["updated_at"] = time.time()
        timeline_store._write_timeline_locked(timeline_id, tl)

    return {"timeline": timeline_store.get_timeline(timeline_id, run_audit=True), "cancelled": True}
