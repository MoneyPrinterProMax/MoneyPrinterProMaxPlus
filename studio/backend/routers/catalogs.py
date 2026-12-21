"""Dynamic catalog endpoints backed directly by upstream registries and assets."""

from __future__ import annotations

import ipaddress
import socket
import threading
import time
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from fastapi import APIRouter, Query

from app import paths
from app.config import config
from app.models.llm_provider import LLM_PROVIDER_REGISTRY
from app.models.schema import TaskVideoRequest
from app.services import bgm as bgm_service
from app.services import task as tm
from app.services import voice as voice_service

router = APIRouter()

_FONT_EXTENSIONS = {".ttf", ".ttc", ".otf"}
_VIETNAMESE_FONT_PREFIXES = ("bevietnampro", "utm kabel", "charm")
_PAID_CONFIRM_FIELDS = {
    "aigei": "confirm_aigei_charge",
    "modelflare": "confirm_modelflare_charge",
}
_SOURCE_CATEGORIES = {
    "pexels": "stock_video",
    "pixabay": "stock_video",
    "coverr": "stock_video",
    "aigei": "stock_video",
    "local": "local",
    "openai_image": "ai_image",
    "codex_image": "ai_image",
}

_CATALOG_TTL_SECONDS = 300.0
_catalog_lock = threading.RLock()
_catalog_cache: tuple[float, dict[str, Any]] | None = None


def clear_catalog_cache() -> None:
    """Clear the short-lived in-memory catalog cache."""
    with _catalog_lock:
        global _catalog_cache
        _catalog_cache = None


def _serialize_llm_providers() -> list[dict[str, Any]]:
    providers: list[dict[str, Any]] = []
    for spec in LLM_PROVIDER_REGISTRY:
        endpoints = [
            {
                "endpoint_id": ep.endpoint_id,
                "default_label": ep.default_label,
                "base_url": ep.base_url,
                "api_key_url": ep.api_key_url,
                "model_docs_url": getattr(ep, "model_docs_url", ""),
            }
            for ep in getattr(spec, "service_endpoints", ())
        ]
        extra_fields = [
            {
                "config_suffix": field.config_suffix,
                "label_key": field.label_key,
                "required": field.required,
                "secret": field.secret,
                "default_value": field.default_value,
            }
            for field in getattr(spec, "extra_fields", ())
        ]
        providers.append(
            {
                "provider_id": spec.provider_id,
                "default_label": spec.default_label,
                "adapter": spec.adapter,
                "api_key_url": spec.api_key_url,
                "default_model": spec.default_model,
                "default_base_url": getattr(
                    spec, "effective_default_base_url", spec.default_base_url
                ),
                "model_docs_url": spec.model_docs_url,
                "requires_api_key": spec.requires_api_key,
                "requires_model_name": spec.requires_model_name,
                "requires_base_url": spec.requires_base_url,
                "show_api_key": spec.show_api_key,
                "show_base_url": spec.show_base_url,
                "extra_fields": extra_fields,
                "endpoints": endpoints,
                "default_endpoint_id": getattr(spec, "default_service_endpoint_id", ""),
                "international_endpoint_id": getattr(
                    spec, "international_service_endpoint_id", ""
                ),
            }
        )
    from studio.backend import provider_registry
    from studio.backend.modules import muse2api_manager

    if muse2api_manager.is_ready():
        providers.append(
            {
                "provider_id": "muse2api",
                "default_label": "muse.ai Chat (Module)",
                "adapter": "openai_compatible",
                "api_key_url": "",
                "default_model": "muse-spark-1.3",
                "default_base_url": "",
                "model_docs_url": "",
                "requires_api_key": False,
                "requires_model_name": True,
                "requires_base_url": False,
                "show_api_key": False,
                "show_base_url": False,
                "extra_fields": [],
                "endpoints": [],
                "default_endpoint_id": "",
                "international_endpoint_id": "",
                "is_custom": True,
            }
        )

    for prof in provider_registry.list_provider_profiles(category="llm"):
        if not prof.get("enabled"):
            continue
        cfg = prof.get("config") or {}
        providers.append(
            {
                "provider_id": prof["id"],
                "default_label": prof["label"],
                "adapter": prof["adapter"],
                "api_key_url": "",
                "default_model": str(cfg.get("default_model") or "gpt-4o-mini"),
                "default_base_url": str(cfg.get("base_url") or ""),
                "model_docs_url": "",
                "requires_api_key": True,
                "requires_model_name": True,
                "requires_base_url": True,
                "show_api_key": True,
                "show_base_url": True,
                "extra_fields": [],
                "endpoints": [],
                "default_endpoint_id": "",
                "international_endpoint_id": "",
                "is_custom": True,
            }
        )
    return providers


def _safe_voice_list(fn: Any, *args: Any, **kwargs: Any) -> list[str]:
    try:
        values = fn(*args, **kwargs)
        return [str(v) for v in values] if values else []
    except Exception:
        return []


def _is_loopback_host(host: str) -> bool:
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def _safe_kokoro_voices() -> list[str]:
    default_voice = f"kokoro:{getattr(voice_service, 'KOKORO_DEFAULT_VOICE', 'af_heart')}"
    kokoro_cfg = config.snapshot_config_with_pending(config.kokoro)
    configured_voices = kokoro_cfg.get("voices")
    has_configured = (
        isinstance(configured_voices, str) and bool(configured_voices.strip())
    ) or (
        isinstance(configured_voices, list)
        and any(str(item).strip() for item in configured_voices)
    )
    if has_configured:
        return _safe_voice_list(voice_service.get_kokoro_voices, fallback=True)

    base_url = str(kokoro_cfg.get("base_url") or "").strip()
    if not base_url:
        return [default_voice]

    try:
        parsed = urlsplit(base_url)
        host = (parsed.hostname or "").strip().lower()
        port = parsed.port or (443 if parsed.scheme.lower() == "https" else 80)
    except ValueError:
        return [default_voice]

    if host and _is_loopback_host(host):
        try:
            with socket.create_connection((host, port), timeout=0.15):
                pass
        except OSError:
            return [default_voice]

    return _safe_voice_list(voice_service.get_kokoro_voices, fallback=True)


def _serialize_voice_groups() -> list[dict[str, Any]]:
    elevenlabs_key = str(
        config.snapshot_config_with_pending(config.elevenlabs).get("api_key", "") or ""
    ).strip()
    groups = [
        {
            "provider": "azure",
            "label": "Azure / Edge TTS",
            "supports_rate": True,
            "voices": _safe_voice_list(voice_service.get_all_azure_voices),
        },
        {
            "provider": "siliconflow",
            "label": "SiliconFlow",
            "supports_rate": True,
            "voices": _safe_voice_list(voice_service.get_siliconflow_voices),
        },
        {
            "provider": "gemini",
            "label": "Google Gemini TTS",
            "supports_rate": False,
            "voices": _safe_voice_list(voice_service.get_gemini_voices),
        },
        {
            "provider": "mimo",
            "label": "Xiaomi MiMo TTS",
            "supports_rate": False,
            "voices": _safe_voice_list(voice_service.get_mimo_voices),
        },
        {
            "provider": "minimax",
            "label": "MiniMax TTS",
            "supports_rate": True,
            "voices": _safe_voice_list(voice_service.get_minimax_voices),
        },
        {
            "provider": "elevenlabs",
            "label": "ElevenLabs",
            "supports_rate": True,
            "voices": _safe_voice_list(
                voice_service.get_elevenlabs_voices, elevenlabs_key
            )
            if elevenlabs_key
            else [],
        },
        {
            "provider": "chatterbox",
            "label": "Chatterbox",
            "supports_rate": True,
            "voices": _safe_voice_list(voice_service.get_chatterbox_voices),
        },
        {
            "provider": "kokoro",
            "label": "Kokoro TTS",
            "supports_rate": True,
            "voices": _safe_kokoro_voices(),
        },
        {
            "provider": "fish_audio",
            "label": "Fish Audio",
            "supports_rate": True,
            "voices": _safe_voice_list(voice_service.get_fish_audio_voices),
        },
        {
            "provider": "voxcpm",
            "label": "VoxCPM",
            "supports_rate": False,
            "voices": _safe_voice_list(voice_service.get_voxcpm_voices),
        },
    ]
    from studio.backend import provider_registry

    for prof in provider_registry.list_provider_profiles(category="tts"):
        if not prof.get("enabled"):
            continue
        cfg = prof.get("config") or {}
        voices = [f"{prof['id']}:{v}" for v in (cfg.get("voices") or ["alloy"]) if str(v).strip()]
        if voices:
            groups.append(
                {
                    "provider": prof["id"],
                    "label": prof["label"],
                    "supports_rate": bool(cfg.get("supports_rate", True)),
                    "voices": voices,
                }
            )
    return groups


def _scan_fonts() -> list[dict[str, Any]]:
    font_root = Path(paths.resource_directory("fonts"))
    if not font_root.is_dir():
        return []
    entries: list[dict[str, Any]] = []
    for path in font_root.rglob("*"):
        if not path.is_file() or path.name.startswith("."):
            continue
        if path.suffix.lower() not in _FONT_EXTENSIONS:
            continue
        rel = path.relative_to(font_root).as_posix()
        lower_name = path.name.lower()
        vietnamese_ready = lower_name.startswith(_VIETNAMESE_FONT_PREFIXES)
        entries.append(
            {
                "value": rel,
                "label": rel,
                "vietnamese_ready": vietnamese_ready,
            }
        )
    entries.sort(
        key=lambda item: (not item["vietnamese_ready"], item["label"].casefold())
    )
    return entries


def _scan_bgm() -> list[dict[str, Any]]:
    files: list[dict[str, Any]] = []
    try:
        bgm_paths = bgm_service.list_bgm_files()
    except Exception:
        bgm_paths = []
    for raw_path in bgm_paths:
        path = Path(raw_path)
        if not path.is_file():
            continue
        try:
            size = path.stat().st_size
        except OSError:
            size = 0
        files.append({"name": path.name, "file": path.name, "size": size})
    files.sort(key=lambda item: item["name"].casefold())
    return files


def _serialize_video_sources() -> list[dict[str, Any]]:
    raw_sources = getattr(
        tm,
        "_SUPPORTED_VIDEO_SOURCES",
        frozenset({"pexels", "pixabay", "coverr", "local"}),
    )
    filtered_sources = [s for s in raw_sources if s not in {"useapi", "useapi_image"}]
    preferred_order = [
        "pexels",
        "pixabay",
        "coverr",
        "aigei",
        "local",
        "metaso_minimax",
        "ofox",
        "loomloom",
        "volcengine_seedance",
        "infistar",
        "modelflare",
        "jalapeno",
        "wavespeed",
        "muapi",
        "openai_image",
        "codex_image",
    ]
    order_rank = {name: idx for idx, name in enumerate(preferred_order)}
    sorted_sources = sorted(
        filtered_sources, key=lambda name: (order_rank.get(name, 999), name)
    )
    items: list[dict[str, Any]] = [
        {
            "id": source_id,
            "category": _SOURCE_CATEGORIES.get(source_id, "ai_video"),
            "paid_confirm_field": _PAID_CONFIRM_FIELDS.get(source_id),
        }
        for source_id in sorted_sources
    ]
    seen_ids = {item["id"] for item in items}
    try:
        from studio.backend import provider_registry

        for prof in provider_registry.list_provider_profiles(category="video"):
            pid = str(prof.get("id") or "").strip()
            if prof.get("enabled") and pid and pid not in seen_ids:
                seen_ids.add(pid)
                items.append(
                    {
                        "id": pid,
                        "label": str(prof.get("label") or pid),
                        "category": "custom_video",
                        "paid_confirm_field": None,
                    }
                )
    except Exception:
        pass
    return items


def _build_catalogs() -> dict[str, Any]:
    return {
        "llm_providers": _serialize_llm_providers(),
        "voice_groups": _serialize_voice_groups(),
        "fonts": _scan_fonts(),
        "bgm_files": _scan_bgm(),
        "video_sources": _serialize_video_sources(),
        "task_video_schema": TaskVideoRequest.model_json_schema(),
    }


@router.get("/catalogs")
def get_catalogs(refresh: bool = Query(default=False)) -> dict[str, Any]:
    """Return dynamic upstream registries, asset lists, and Pydantic request schema."""
    # shortcut: single-process in-memory catalog TTL cache (60s); switch to shared store when >= 2 API workers
    global _catalog_cache
    now = time.monotonic()
    with _catalog_lock:
        if not refresh and _catalog_cache is not None:
            cached_at, payload = _catalog_cache
            if now - cached_at < _CATALOG_TTL_SECONDS:
                return payload
        payload = _build_catalogs()
        _catalog_cache = (now, payload)
        return payload
