"""Configuration management routes with secret masking and non-blocking saves."""

from __future__ import annotations

import copy
import os
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Request
from pydantic import BaseModel, Field

from app import desktop_storage, paths
from app.config import config
from app.models.llm_provider import get_llm_provider, normalize_provider_override
from app.services import llm as llm_service
from app.utils import logging_utils
from studio.backend.errors import StudioHttpError
from studio.backend.routers.catalogs import clear_catalog_cache

router = APIRouter()

MASK_SENTINEL = "__MASKED__"

_NON_SECRET_KEY_EXCEPTIONS = frozenset(
    {
        "api_key_url",
        "requires_api_key",
        "show_api_key",
        "upload_post_max_pending_tasks",
        "upload_post_username",
        "upload_post_enabled",
        "upload_post_platforms",
        "upload_post_auto_upload",
        "upload_post_youtube_privacy_status",
        "upload_post_youtube_made_for_kids",
    }
)
_SECRET_KEY_PARTS = (
    "api_key",
    "api_keys",
    "secret",
    "token",
    "password",
    "speech_key",
    "cookie",
)

_MCP_SAFE_SETTINGS_ALLOWLIST: dict[str, frozenset[str]] = {
    "app": frozenset(
        {
            "llm_provider",
            "vision_llm_provider",
            "video_source",
            "video_generator",
            "image_generator",
            "subtitle_provider",
            "openai_model_name",
            "gemini_model_name",
            "gemini_veo_model",
            "gemini_image_model",
            "gemini_vision_model_name",
            "wavespeed_i2v_model",
            "wavespeed_text_to_video_model",
            "deepseek_model_name",
            "qwen_model_name",
            "moonshot_model_name",
            "ollama_model_name",
            "pollinations_model_name",
            "azure_deployment_name",
            "siliconflow_model_name",
            "hide_config",
            "max_concurrent_tasks",
        }
    ),
    "ui": frozenset(
        {
            "language",
            "font_name",
            "font_size",
            "text_fore_color",
            "stroke_color",
            "stroke_width",
            "voice_name",
            "voice_rate",
            "voice_volume",
            "bgm_type",
            "bgm_file",
            "bgm_volume",
            "subtitle_enabled",
            "subtitle_position",
            "custom_position",
            "subtitle_display_mode",
            "subtitle_animation",
        }
    ),
    "whisper": frozenset({"model_size", "device", "compute_type"}),
}
_REMOTE_FORBIDDEN_PATH_KEYS = frozenset(
    {
        "ffmpeg_path",
        "ffprobe_path",
        "whisper_cpp_cli_path",
        "whisper_cpp_model_path",
        "claude_code_cli_path",
        "material_directory",
        "local_materials_dir",
    }
)

_EDITABLE_SECTIONS = {
    "app": lambda: config.app,
    "azure": lambda: config.azure,
    "siliconflow": lambda: config.siliconflow,
    "minimax_tts": lambda: config.minimax_tts,
    "elevenlabs": lambda: config.elevenlabs,
    "chatterbox": lambda: config.chatterbox,
    "kokoro": lambda: config.kokoro,
    "fish_audio": lambda: config.fish_audio,
    "voxcpm": lambda: config.voxcpm,
    "ui": lambda: config.ui,
    "diagnostics": lambda: config.diagnostics,
    "whisper": lambda: config._cfg.setdefault("whisper", config.whisper),
    "proxy": lambda: config._cfg.setdefault("proxy", config.proxy),
}


def is_secret_key(section: str, key: str) -> bool:
    """Return True if a config key holds credentials or proxy auth URLs."""
    lowered = key.lower()
    if lowered in _NON_SECRET_KEY_EXCEPTIONS:
        return False
    if section == "proxy" and lowered in {"http", "https"}:
        return True
    return any(part in lowered for part in _SECRET_KEY_PARTS)


def _mask_secret_value(value: Any) -> dict[str, Any]:
    if isinstance(value, list):
        items = [str(v).strip() for v in value if str(v).strip()]
        if not items:
            return {"configured": False, "masked": "", "count": 0}
        last = items[-1]
        tail = last[-4:] if len(last) >= 4 else "*" * len(last)
        return {
            "configured": True,
            "masked": f"...{tail} ({len(items)})" if len(items) > 1 else f"...{tail}",
            "count": len(items),
        }
    text = str(value or "").strip()
    if not text:
        return {"configured": False, "masked": "", "count": 0}
    tail = text[-4:] if len(text) >= 4 else "*" * len(text)
    return {"configured": True, "masked": f"...{tail}", "count": 1}


def _sanitize_section(
    section_name: str, raw: dict[str, Any]
) -> tuple[dict[str, Any], dict[str, Any]]:
    clean: dict[str, Any] = {}
    secrets_meta: dict[str, Any] = {}
    for key, value in raw.items():
        if is_secret_key(section_name, key):
            meta = _mask_secret_value(value)
            secrets_meta[key] = meta
            clean[key] = (
                [MASK_SENTINEL]
                if isinstance(value, list) and meta["configured"]
                else (
                    MASK_SENTINEL
                    if meta["configured"]
                    else ([] if isinstance(value, list) else "")
                )
            )
        else:
            clean[key] = copy.deepcopy(value)
    return clean, secrets_meta


def _is_remote_mode() -> bool:
    return (
        os.environ.get("STUDIO_REMOTE_MODE") == "1"
        or os.environ.get("STUDIO_ROLE", "").strip().lower() == "gateway"
    )


def _read_all_settings() -> dict[str, Any]:
    sections_out: dict[str, dict[str, Any]] = {}
    secrets_out: dict[str, dict[str, Any]] = {}
    for name, getter in _EDITABLE_SECTIONS.items():
        section_obj = getter()
        snapshot = config.snapshot_config_with_pending(section_obj)
        clean, meta = _sanitize_section(name, snapshot)
        sections_out[name] = clean
        if meta:
            secrets_out[name] = meta

    configured_dir = desktop_storage.configured_directory()
    return {
        "sections": sections_out,
        "secrets": secrets_out,
        "storage": {
            "active_directory": str(paths.storage_root()),
            "configured_directory": str(configured_dir) if configured_dir else "",
            "can_pick_directory": (
                desktop_storage.can_pick_directory() and not _is_remote_mode()
            ),
        },
        "config_file": config.config_file,
    }


class SettingsPatchRequest(BaseModel):
    sections: dict[str, dict[str, Any]] = Field(default_factory=dict)


class StorageDirectoryRequest(BaseModel):
    path: str = Field(min_length=1, max_length=1024)


@router.get("/settings")
def get_settings(request: Request) -> dict[str, Any]:
    """Return all config sections with credentials replaced by masked metadata."""
    data = _read_all_settings()
    is_mcp = (
        getattr(request.state, "auth_kind", "") == "mcp"
        or request.headers.get("x-studio-mcp-internal", "").strip() == "1"
    )
    if is_mcp:
        redacted_secrets: dict[str, dict[str, Any]] = {}
        for sec_name, keys in (data.get("secrets") or {}).items():
            if isinstance(keys, dict):
                redacted_secrets[sec_name] = {
                    key: {
                        "configured": bool((meta or {}).get("configured")),
                        "masked": "***" if (meta or {}).get("configured") else "",
                    }
                    for key, meta in keys.items()
                }
        data["secrets"] = redacted_secrets
        data["config_file"] = ""
        if isinstance(data.get("storage"), dict):
            data["storage"]["active_directory"] = ""
            data["storage"]["configured_directory"] = ""
    return data


def _normalize_app_field(key: str, value: Any, pending_app: dict[str, Any]) -> Any:
    if key.endswith("_model_name") or key.endswith("_base_url"):
        provider_id = key.removesuffix("_model_name").removesuffix("_base_url")
        spec = get_llm_provider(provider_id)
        if spec is not None and isinstance(value, str):
            default_val = (
                spec.default_model
                if key.endswith("_model_name")
                else spec.effective_default_base_url
            )
            return normalize_provider_override(value, default_val)
    if key == "llm_provider" and isinstance(value, str):
        return value.strip().lower()
    return value


@router.patch("/settings")
def patch_settings(body: SettingsPatchRequest) -> dict[str, Any]:
    """Apply partial configuration updates without blocking on active renders."""
    unknown = [name for name in body.sections if name not in _EDITABLE_SECTIONS]
    if unknown:
        raise StudioHttpError(
            status_code=400,
            message=f"Unknown config section: {', '.join(unknown)}",
            code="INVALID_CONFIG_SECTION",
        )

    saved_immediately = True
    for section_name, changes in body.sections.items():
        if not isinstance(changes, dict):
            raise StudioHttpError(
                status_code=400,
                message=f"Section '{section_name}' must be an object",
                code="INVALID_CONFIG_VALUE",
            )
        section_obj = _EDITABLE_SECTIONS[section_name]()
        snapshot = config.snapshot_config_with_pending(section_obj)

        if section_name == "diagnostics":
            level = (
                str(
                    changes.get(
                        "log_level", snapshot.get("log_level", config.log_level)
                    )
                )
                .strip()
                .upper()
            )
            log_requests = bool(
                changes.get("log_requests", snapshot.get("log_requests", False))
            )
            try:
                logging_utils.set_logging_options(level, log_requests)
            except ValueError as exc:
                raise StudioHttpError(
                    status_code=400, message=str(exc), code="INVALID_LOG_OPTIONS"
                ) from exc

        to_update: dict[str, Any] = {}
        to_delete: list[str] = []

        for key, raw_value in changes.items():
            key_lower = key.lower()
            if _is_remote_mode() and (
                key_lower in _REMOTE_FORBIDDEN_PATH_KEYS
                or key_lower.endswith(("_path", "_dir", "_directory"))
            ):
                raise StudioHttpError(
                    status_code=403,
                    message=f"Không được phép đổi đường dẫn hệ thống '{section_name}.{key}' trên máy chủ từ xa",
                    code="REMOTE_PATH_FORBIDDEN",
                )
            if (
                _is_remote_mode()
                and isinstance(raw_value, str)
                and raw_value.strip()
                and (key_lower.endswith(("_base_url", "_url")) or section_name == "proxy")
            ):
                from studio.backend import provider_registry

                provider_registry._validate_outbound_url(
                    raw_value.strip(),
                    label=f"{section_name}.{key}",
                    untrusted_hop=(os.environ.get("STUDIO_ALLOW_PRIVATE_PROVIDERS", "").strip() != "1"),
                )
            if is_secret_key(section_name, key):
                if raw_value == MASK_SENTINEL or raw_value == [MASK_SENTINEL]:
                    continue
                if isinstance(raw_value, list) and any(
                    item == MASK_SENTINEL for item in raw_value
                ):
                    continue
            if raw_value is None:
                to_delete.append(key)
                continue
            value = (
                _normalize_app_field(key, raw_value, snapshot)
                if section_name == "app"
                else raw_value
            )
            to_update[key] = value

        for key in to_delete:
            if not config.delete_config_nonblocking(section_obj, key):
                saved_immediately = False
        if to_update:
            if not config.update_config_values_nonblocking(section_obj, to_update):
                saved_immediately = False

    if not config.try_save_config():
        saved_immediately = False

    from studio.backend import provider_registry

    provider_registry.save_builtin_settings_snapshot(
        {name: config.snapshot_config_with_pending(getter()) for name, getter in _EDITABLE_SECTIONS.items()}
    )

    clear_catalog_cache()
    result = _read_all_settings()
    result["saved_immediately"] = saved_immediately
    return result


@router.patch("/settings/non-secret")
def patch_non_secret_settings(body: SettingsPatchRequest) -> dict[str, Any]:
    """Update only non-secret settings; reject any attempt to read/write credential keys."""
    for section_name, changes in body.sections.items():
        if section_name not in _EDITABLE_SECTIONS:
            raise StudioHttpError(
                status_code=400,
                message=f"Unknown config section: {section_name}",
                code="INVALID_CONFIG_SECTION",
            )
        if not isinstance(changes, dict):
            raise StudioHttpError(
                status_code=400,
                message=f"Section '{section_name}' must be an object",
                code="INVALID_CONFIG_VALUE",
            )
        allowed_keys = _MCP_SAFE_SETTINGS_ALLOWLIST.get(section_name, frozenset())
        for key in changes:
            if is_secret_key(section_name, key):
                raise StudioHttpError(
                    status_code=403,
                    message=(
                        f"MCP không được phép truy cập hoặc sửa khóa bảo mật '{section_name}.{key}'"
                    ),
                    code="FORBIDDEN_SECRET_MUTATION",
                )
            if key not in allowed_keys:
                raise StudioHttpError(
                    status_code=403,
                    message=f"MCP không được phép sửa khóa cấu hình '{section_name}.{key}'",
                    code="FORBIDDEN_SECRET_MUTATION",
                )
    return patch_settings(body)


def persist_builtin_settings_snapshot() -> None:
    """Persist editable config sections into SQLite so gateway restarts retain OAuth/provider updates."""
    from studio.backend import provider_registry

    provider_registry.save_builtin_settings_snapshot(
        {name: config.snapshot_config_with_pending(getter()) for name, getter in _EDITABLE_SECTIONS.items()}
    )


@router.post("/settings/storage")
def update_storage_directory(body: StorageDirectoryRequest) -> dict[str, Any]:
    """Validate and persist desktop storage location."""
    if _is_remote_mode():
        raise StudioHttpError(
            status_code=400,
            message="Ở chế độ máy chủ từ xa, hãy cấu hình thư mục lưu trữ qua biến môi trường MPT_HOME",
            code="REMOTE_STORAGE_READONLY",
        )
    try:
        saved = desktop_storage.save_directory(body.path)
    except (OSError, ValueError) as exc:
        raise StudioHttpError(
            status_code=400,
            message=f"Thư mục không hợp lệ hoặc không có quyền ghi: {exc}",
            code="INVALID_STORAGE_PATH",
        ) from exc
    return {
        "path": str(saved),
        "restart_required": True,
    }


class OpenStorageDirectoryRequest(BaseModel):
    path: str = Field(default="", max_length=1024)


@router.post("/settings/storage/open")
def open_storage_directory(
    body: OpenStorageDirectoryRequest | None = None,
) -> dict[str, bool]:
    """Open the active desktop storage root or a validated subpath inside it."""
    if _is_remote_mode():
        raise StudioHttpError(
            status_code=403,
            message="Không hỗ trợ mở thư mục trên máy chủ từ xa",
            code="REMOTE_UNSUPPORTED",
        )
    allowed_roots = [paths.storage_root().resolve()]
    configured = desktop_storage.configured_directory()
    if configured:
        allowed_roots.append(configured.resolve())

    raw_path = (body.path if body else "").strip()
    if raw_path:
        try:
            candidate = Path(raw_path).resolve()
        except OSError as exc:
            raise StudioHttpError(
                status_code=400,
                message=f"Invalid directory path: {exc}",
                code="INVALID_STORAGE_PATH",
            ) from exc
        if not any(
            candidate == root or candidate.is_relative_to(root)
            for root in allowed_roots
        ):
            raise StudioHttpError(
                status_code=403,
                message="Requested path is outside active storage directories",
                code="FORBIDDEN_STORAGE_PATH",
            )
        target = candidate
    else:
        target = configured or paths.storage_root()

    target.mkdir(parents=True, exist_ok=True)
    desktop_storage.open_directory(target)
    return {"opened": True}


@router.post("/settings/test-llm")
def test_llm_connection() -> dict[str, Any]:
    """Run a fast bounded connection probe against the configured LLM provider."""
    app_snapshot = config.snapshot_config_with_pending(config.app)
    provider_id = str(app_snapshot.get("llm_provider") or "moonshot").lower()
    if provider_id == "muse2api":
        from studio.backend.modules import muse2api_manager

        return muse2api_manager.probe_chat_connection(
            model=str(app_snapshot.get("muse2api_model_name") or ""),
        )
    if provider_id.startswith("custom_llm_"):
        from studio.backend import provider_registry

        prof = provider_registry.get_provider_profile(provider_id)
        model_name = str(((prof or {}).get("config") or {}).get("default_model") or "")
        probe = provider_registry.test_custom_provider(provider_id)
        return {
            "ok": bool(probe.get("ok")),
            "provider": provider_id,
            "model": model_name,
            "latency_ms": int(probe.get("latency_ms") or 0),
            "message": "OK" if probe.get("ok") else str(probe.get("message") or "Connection failed"),
        }
    spec = get_llm_provider(provider_id)
    model_name = (
        spec.resolve_model_name(app_snapshot.get(spec.config_key("model_name")))
        if spec is not None
        else str(app_snapshot.get(f"{provider_id}_model_name") or "")
    )
    ok, error_message, elapsed = llm_service.test_connection()
    return {
        "ok": ok,
        "provider": provider_id,
        "model": model_name,
        "latency_ms": round(elapsed * 1000),
        "message": "OK" if ok else (error_message or "Connection failed"),
    }
