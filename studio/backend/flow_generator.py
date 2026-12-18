"""Multi-engine Flow scene runner supporting parallel generation and End-Frame chained continuity."""

from __future__ import annotations

import base64
import mimetypes
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import requests

from app.config import config
from app.models.schema import VideoAspect
from app.services import material as material_service
from studio.backend import flow_bridge, project_store, provider_registry, r2_storage, timeline_store
from studio.backend.errors import StudioHttpError

_JOBS_LOCK = threading.Lock()
_ACTIVE_JOBS: dict[str, threading.Event] = {}

FLOW_GENERATOR_SPECS: tuple[dict[str, Any], ...] = (
    {
        "id": "manual",
        "label": "Thủ công (Google Flow web)",
        "requires_key": False,
        "supports_start_frame": True,
        "settings_section": "",
        "hint_vi": "Hiện nút Copy Prompt và Upload file trên từng Node cảnh",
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
        "id": "wavespeed",
        "label": "WaveSpeed AI Video",
        "requires_key": True,
        "supports_start_frame": False,
        "settings_section": "tts",
        "hint_vi": "Dùng khóa WaveSpeed AI Video trong mục Giọng đọc & Nguồn",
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
    if gid == "manual":
        return True
    if gid == "gemini_veo":
        return bool(str(config.app.get("gemini_api_key") or "").strip())
    if gid == "wavespeed":
        return _has_list_key("wavespeed_api_keys")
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

    sidx = int(slot["slot_index"])
    if execution_mode == "chained" and sidx > 1 and slot.get("flow_mode") != "scene_break":
        prev_end = (inbox_dir / "end_frames" / f"S{sidx - 1:02d}_end_frame.png").resolve()
        if not prev_end.is_file() and r2_storage.is_r2_enabled():
            try:
                prev_key = r2_storage.build_r2_key("timeline", str(tl.get("id") or ""), prev_end.name, bucket="end_frames")
                r2_storage.download_to_path(prev_key, prev_end)
            except StudioHttpError:
                pass
        if prev_end.is_file() and prev_end.stat().st_size > 0:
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
    start_image: Path | None,
    end_image: Path | None,
    reference_images: list[dict[str, Any]] | None = None,
    dest_path: Path,
    cancel_event: threading.Event,
) -> None:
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
) -> None:
    from google import genai
    from google.genai import types

    api_key = str(config.app.get("gemini_api_key") or "").strip()
    if not api_key:
        raise StudioHttpError(400, "Thiếu gemini_api_key để chạy Gemini Video", "GENERATOR_KEY_MISSING")

    client = genai.Client(api_key=api_key)
    model_id = _resolve_gemini_video_model()
    if "veo" not in model_id.lower():
        _run_gemini_omni_interaction(
            client=client,
            api_key=api_key,
            model_id=model_id,
            prompt=prompt,
            duration_sec=duration_sec,
            aspect=aspect,
            start_image=start_image,
            end_image=end_image,
            reference_images=reference_images,
            dest_path=dest_path,
            cancel_event=cancel_event,
        )
        return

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


def _run_material_adapter(
    *,
    generator_id: str,
    prompt: str,
    title_vi: str,
    duration_sec: int,
    aspect: str,
    dest_path: Path,
) -> None:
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
    start_img = _resolve_slot_start_image(tl, slot, inbox_dir, execution_mode)
    end_img = _resolve_slot_end_image(tl, slot)
    all_ing, _ = _candidate_ingredient_ids(tl, slot)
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
        start_img
        and not use_multi_refs
        and execution_mode == "chained"
        and "continue seamlessly" not in prompt.lower()
    ):
        prompt = f"Continue seamlessly from the reference start frame. {prompt}"
    dur_sec = max(4, int(slot.get("recommended_flow_seconds") or 5))
    dest_path = flow_bridge.reserve_slot_take_path(inbox_dir, slot_index, generator_id, ".mp4")

    try:
        if generator_id.startswith("custom_video_"):
            provider_registry.run_custom_video_provider(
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
            _run_gemini_veo(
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
        else:
            _run_material_adapter(
                generator_id=generator_id,
                prompt=prompt,
                title_vi=str(slot.get("title_vi") or ""),
                duration_sec=dur_sec,
                aspect=tl["aspect"],
                dest_path=dest_path,
            )

        if r2_storage.is_r2_enabled() and dest_path.is_file():
            r2_key = r2_storage.build_r2_key("timeline", timeline_id, dest_path.name, bucket="inbox")
            r2_storage.upload_file(dest_path, r2_key, category="timeline", entity_id=timeline_id)

        with timeline_store._timeline_lock(timeline_id):
            latest_tl = timeline_store._read_timeline_locked(timeline_id)
            for item in latest_tl["flow_slots"]:
                if int(item["slot_index"]) == slot_index:
                    item["selected_file"] = dest_path.name
                    item["status"] = "matched"
                    item["status_note"] = ""
                    break
            latest_tl["updated_at"] = time.time()
            timeline_store._write_timeline_locked(timeline_id, latest_tl)

        flow_bridge.sync_flow_inbox(
            timeline_id,
            pace_mode="smart_fit",
            auto_harmonize=True,
            auto_synthesize_tts=auto_synthesize_tts,
        )
    except Exception as exc:
        raw_msg = getattr(exc, "message", None)
        msg = str(raw_msg if raw_msg else exc).strip()[:240]
        if r2_storage.is_r2_enabled() and dest_path.is_file():
            r2_key = r2_storage.build_r2_key("timeline", timeline_id, dest_path.name, bucket="inbox")
            r2_storage.upload_file(dest_path, r2_key, category="timeline", entity_id=timeline_id)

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
            "Đang chọn Thủ công Google Flow - dùng Copy Prompt & Upload file hoặc chọn nguồn API AI",
            "GENERATOR_KEY_MISSING",
        )
    if not _is_generator_configured(use_gen):
        raise StudioHttpError(
            400,
            f"Nguồn '{use_gen}' chưa có khóa API trong Cài đặt",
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
                with ThreadPoolExecutor(max_workers=min(3, len(target_indices))) as pool:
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
            if not cancel_event.is_set():
                try:
                    from studio.backend import web_push

                    done_tl = timeline_store.get_timeline(timeline_id, run_audit=False)
                    target_lookup = set(target_indices)
                    done_slots = [
                        s
                        for s in (done_tl.get("flow_slots") or [])
                        if int(s.get("slot_index") or 0) in target_lookup
                    ]
                    matched = sum(
                        1 for s in done_slots if s.get("status") in {"matched", "duration_short"}
                    )
                    failed = sum(1 for s in done_slots if s.get("status") == "error")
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
