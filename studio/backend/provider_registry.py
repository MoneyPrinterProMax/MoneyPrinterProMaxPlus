"""Unified provider registry supporting built-in providers and custom LLM, Video, Image, and TTS APIs."""

from __future__ import annotations

import base64
import copy
import hashlib
import json
import mimetypes
import os
import re
import shutil
import threading
import time
import unicodedata
from datetime import timedelta
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlparse
from urllib.request import url2pathname

import edge_tts
import jmespath
import requests
from edge_tts.submaker import Subtitle

from app.config import config
from studio.backend import db, r2_storage, security
from studio.backend.errors import StudioHttpError
from studio.backend.routers.catalogs import clear_catalog_cache

MASK_SENTINEL = "__MASKED__"
VALID_PROVIDER_CATEGORIES = frozenset({"llm", "video", "image", "tts"})

_ORIGINAL_LLM_GENERATE = None
_ORIGINAL_VOICE_TTS = None
_INSTALL_LOCK = threading.Lock()
_FLOWKIT_LOCK = threading.Lock()
_FLOWKIT_MEDIA_CACHE: dict[tuple[str, str, str], tuple[str, str]] = {}
_FLOWKIT_LAST_SUBMIT_TS: dict[str, float] = {}


def _slugify_id(category: str, raw_label: str) -> str:
    decomposed = unicodedata.normalize("NFD", str(raw_label or "").strip())
    stripped = "".join(ch for ch in decomposed if unicodedata.category(ch) != "Mn")
    ascii_base = stripped.replace("đ", "d").replace("Đ", "d").lower()
    slug = re.sub(r"[^a-z0-9]+", "_", ascii_base).strip("_")[:36] or "provider"
    return f"custom_{category}_{slug}"


def _validate_http_url(raw_url: str, label: str = "URL") -> str:
    cleaned = str(raw_url or "").strip()
    if not cleaned:
        return ""
    parsed = urlparse(cleaned)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise StudioHttpError(400, f"{label} phải bắt đầu bằng http:// hoặc https://", "INVALID_PROVIDER_URL")
    return cleaned.rstrip("/")


def _mask_secrets(raw_secrets: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for k, v in raw_secrets.items():
        text = str(v or "").strip()
        if not text:
            out[k] = {"configured": False, "masked": ""}
        else:
            tail = text[-4:] if len(text) >= 4 else "*" * len(text)
            out[k] = {"configured": True, "masked": f"...{tail}"}
    return out


def _decrypt_profile_row(row: Any, *, include_raw_secrets: bool = False) -> dict[str, Any]:
    d = dict(row)
    try:
        cfg = json.loads(d.get("config_json") or "{}")
    except ValueError:
        cfg = {}
    if not isinstance(cfg, dict):
        cfg = {}
    raw_secrets: dict[str, Any] = {}
    cipher = str(d.get("secret_ciphertext") or "").strip()
    if cipher:
        try:
            decoded = json.loads(security.decrypt_secret(cipher))
            if isinstance(decoded, dict):
                raw_secrets = decoded
        except Exception:
            raw_secrets = {}
    result: dict[str, Any] = {
        "id": str(d["id"]),
        "category": str(d["category"]),
        "adapter": str(d["adapter"]),
        "label": str(d["label"]),
        "is_custom": bool(d["is_custom"]),
        "enabled": bool(d["enabled"]),
        "is_default": bool(d["is_default"]),
        "config": cfg,
        "secrets": _mask_secrets(raw_secrets),
        "created_at": float(d["created_at"]),
        "updated_at": float(d["updated_at"]),
    }
    if include_raw_secrets:
        result["_raw_secrets"] = raw_secrets
    return result


def list_provider_profiles(category: str = "", *, include_raw_secrets: bool = False) -> list[dict[str, Any]]:
    """List saved custom (and synced) provider profiles optionally filtered by category."""
    cat = category.strip().lower()
    with db.connect_db(write=False) as conn:
        if cat:
            rows = conn.execute(
                "SELECT * FROM provider_profiles WHERE category = ? ORDER BY is_default DESC, updated_at DESC",
                (cat,),
            ).fetchall()
        else:
            rows = conn.execute(
                "SELECT * FROM provider_profiles ORDER BY category ASC, is_default DESC, updated_at DESC"
            ).fetchall()
    return [_decrypt_profile_row(r, include_raw_secrets=include_raw_secrets) for r in rows]


def get_provider_profile(provider_id: str, *, include_raw_secrets: bool = False) -> dict[str, Any] | None:
    pid = provider_id.strip().lower()
    if not pid:
        return None
    with db.connect_db(write=False) as conn:
        row = conn.execute("SELECT * FROM provider_profiles WHERE id = ?", (pid,)).fetchone()
    return _decrypt_profile_row(row, include_raw_secrets=include_raw_secrets) if row else None


def is_flowkit_provider(provider_id: str) -> bool:
    """Return True if provider_id resolves to a Flow Kit video profile."""
    prof = get_provider_profile(provider_id)
    return bool(prof and prof["category"] == "video" and prof["adapter"] == "flowkit")


def is_custom_provider_ready(provider_id: str) -> bool:
    prof = get_provider_profile(provider_id, include_raw_secrets=True)
    if not prof or not prof["enabled"]:
        return False
    cat = prof["category"]
    cfg = prof["config"]
    secrets = prof.get("_raw_secrets") or {}
    if cat == "llm":
        return bool(cfg.get("base_url"))
    if cat == "video":
        has_url = bool(cfg.get("base_url") or cfg.get("submit_url"))
        req_key = bool(cfg.get("requires_api_key", prof["adapter"] != "flowkit"))
        return has_url and (not req_key or bool(secrets.get("api_key")))
    if cat in {"image", "tts"}:
        return bool(cfg.get("base_url") or cfg.get("submit_url"))
    return False


def _sanitize_provider_config(category: str, adapter: str, raw: dict[str, Any]) -> dict[str, Any]:
    cfg = copy.deepcopy(raw) if isinstance(raw, dict) else {}
    if category == "llm":
        base_url = _validate_http_url(str(cfg.get("base_url") or ""), "Base URL")
        if not base_url:
            raise StudioHttpError(400, "Custom LLM bắt buộc có Base URL", "MISSING_BASE_URL")
        extra_headers = cfg.get("extra_headers") if isinstance(cfg.get("extra_headers"), dict) else {}
        return {
            "base_url": base_url,
            "default_model": str(cfg.get("default_model") or "gpt-4o-mini").strip()[:160],
            "extra_headers": {str(k)[:64]: str(v)[:512] for k, v in extra_headers.items() if str(k).strip()},
            "timeout_sec": max(10, min(600, int(cfg.get("timeout_sec") or 120))),
        }

    if category == "video":
        if adapter == "flowkit":
            base_url = _validate_http_url(str(cfg.get("base_url") or cfg.get("submit_url") or ""), "Flow Kit Base URL")
            if not base_url:
                raise StudioHttpError(400, "Flow Kit bắt buộc có Base URL", "MISSING_BASE_URL")
            raw_family = str(
                cfg.get("model_family") or ("veo" if "veo" in str(cfg.get("model") or "").lower() else "omni_flash")
            ).strip().lower()
            model_family = "veo" if raw_family == "veo" else "omni_flash"
            omni_version = "1.1" if str(cfg.get("omni_version") or "").strip() == "1.1" else "1.2"
            flow_project_id = str(cfg.get("flow_project_id") or "").strip()[:120]
            extra_headers = cfg.get("extra_headers") if isinstance(cfg.get("extra_headers"), dict) else {}
            return {
                "base_url": base_url,
                "submit_url": base_url,
                "auth_header": str(cfg.get("auth_header") or "Authorization").strip()[:64],
                "auth_prefix": str(cfg.get("auth_prefix") if cfg.get("auth_prefix") is not None else "Bearer ")[:32],
                "requires_api_key": bool(cfg.get("requires_api_key", False)),
                "extra_headers": {str(k)[:64]: str(v)[:512] for k, v in extra_headers.items() if str(k).strip()},
                "model_family": model_family,
                "omni_version": omni_version,
                "flow_project_id": flow_project_id,
                "supports_start_frame": True,
                "poll_interval_sec": max(2.0, min(30.0, float(cfg.get("poll_interval_sec") or 4.0))),
                "timeout_sec": max(30, min(900, int(cfg.get("timeout_sec") or 480))),
            }
        submit_url = _validate_http_url(str(cfg.get("submit_url") or ""), "Submit URL")
        if not submit_url:
            raise StudioHttpError(400, "Custom Video API bắt buộc có Submit URL", "MISSING_SUBMIT_URL")
        poll_tpl = str(cfg.get("poll_url_template") or "").strip()
        if poll_tpl and not poll_tpl.startswith(("http://", "https://")):
            raise StudioHttpError(400, "Poll URL template phải bắt đầu bằng http:// hoặc https://", "INVALID_PROVIDER_URL")
        extra_headers = cfg.get("extra_headers") if isinstance(cfg.get("extra_headers"), dict) else {}
        return {
            "submit_url": submit_url,
            "poll_url_template": poll_tpl,
            "auth_header": str(cfg.get("auth_header") or "Authorization").strip()[:64],
            "auth_prefix": str(cfg.get("auth_prefix") if cfg.get("auth_prefix") is not None else "Bearer ")[:32],
            "requires_api_key": bool(cfg.get("requires_api_key", True)),
            "extra_headers": {str(k)[:64]: str(v)[:512] for k, v in extra_headers.items() if str(k).strip()},
            "model": str(cfg.get("model") or "").strip()[:160],
            "request_template": (
                cfg["request_template"]
                if isinstance(cfg.get("request_template"), dict)
                else {"model": "{{model}}", "prompt": "{{prompt}}", "aspect_ratio": "{{aspect}}", "duration": "{{duration}}"}
            ),
            "job_id_expr": str(cfg.get("job_id_expr") or "id").strip()[:120],
            "status_expr": str(cfg.get("status_expr") or "status").strip()[:120],
            "success_statuses": [str(s).strip().lower() for s in (cfg.get("success_statuses") or ["succeeded", "completed", "done"]) if str(s).strip()],
            "failure_statuses": [str(s).strip().lower() for s in (cfg.get("failure_statuses") or ["failed", "error", "canceled"]) if str(s).strip()],
            "error_expr": str(cfg.get("error_expr") or "error").strip()[:120],
            "video_url_expr": str(cfg.get("video_url_expr") or "output.video_url").strip()[:160],
            "supports_start_frame": bool(cfg.get("supports_start_frame", False)),
            "poll_interval_sec": max(1.0, min(30.0, float(cfg.get("poll_interval_sec") or 4.0))),
            "timeout_sec": max(15, min(900, int(cfg.get("timeout_sec") or 360))),
        }

    if category == "image":
        base_url = _validate_http_url(str(cfg.get("base_url") or cfg.get("submit_url") or ""), "Image Base URL")
        if not base_url:
            raise StudioHttpError(400, "Custom Image API bắt buộc có Base URL", "MISSING_BASE_URL")
        extra_headers = cfg.get("extra_headers") if isinstance(cfg.get("extra_headers"), dict) else {}
        return {
            "base_url": base_url,
            "model": str(cfg.get("model") or "gpt-image-1").strip()[:160],
            "extra_headers": {str(k)[:64]: str(v)[:512] for k, v in extra_headers.items() if str(k).strip()},
            "image_url_expr": str(cfg.get("image_url_expr") or "data[0].url").strip()[:160],
            "image_b64_expr": str(cfg.get("image_b64_expr") or "data[0].b64_json").strip()[:160],
            "timeout_sec": max(10, min(300, int(cfg.get("timeout_sec") or 120))),
        }

    # tts
    base_url = _validate_http_url(str(cfg.get("base_url") or ""), "TTS Base URL")
    if not base_url:
        raise StudioHttpError(400, "Custom TTS API bắt buộc có Base URL", "MISSING_BASE_URL")
    raw_voices = cfg.get("voices") or ["alloy", "nova"]
    voices = [str(v).strip()[:80] for v in (raw_voices if isinstance(raw_voices, list) else str(raw_voices).split(",")) if str(v).strip()]
    return {
        "base_url": base_url,
        "model": str(cfg.get("model") or "tts-1").strip()[:160],
        "voices": voices or ["alloy"],
        "response_format": str(cfg.get("response_format") or "mp3").strip().lower() or "mp3",
        "supports_rate": bool(cfg.get("supports_rate", True)),
        "timeout_sec": max(10, min(180, int(cfg.get("timeout_sec") or 60))),
    }


def create_custom_provider(
    *,
    category: str,
    label: str,
    adapter: str = "",
    config_data: dict[str, Any] | None = None,
    secrets_data: dict[str, str] | None = None,
    enabled: bool = True,
    set_default: bool = False,
) -> dict[str, Any]:
    """Create and persist an encrypted custom provider profile."""
    cat = category.strip().lower()
    if cat not in VALID_PROVIDER_CATEGORIES:
        raise StudioHttpError(400, f"Loại provider không hợp lệ: {category}", "INVALID_PROVIDER_CATEGORY")
    clean_label = str(label or "").strip()[:80]
    if not clean_label:
        raise StudioHttpError(400, "Tên provider không được để trống", "EMPTY_PROVIDER_LABEL")
    default_adapter = {
        "llm": "openai_compatible",
        "video": "async_rest_poll",
        "image": "openai_images",
        "tts": "openai_speech",
    }[cat]
    clean_adapter = str(adapter or default_adapter).strip().lower()
    clean_cfg = _sanitize_provider_config(cat, clean_adapter, config_data or {})

    raw_secrets = {
        str(k).strip(): str(v).strip()
        for k, v in (secrets_data or {}).items()
        if str(k).strip() and str(v).strip() and str(v).strip() != MASK_SENTINEL
    }
    cipher = security.encrypt_secret(json.dumps(raw_secrets, ensure_ascii=False)) if raw_secrets else ""

    base_id = _slugify_id(cat, clean_label)
    now = time.time()
    with db.connect_db(write=True) as conn:
        pid = base_id
        idx = 2
        while conn.execute("SELECT 1 FROM provider_profiles WHERE id = ?", (pid,)).fetchone() is not None:
            pid = f"{base_id[:44]}_{idx}"
            idx += 1
        if set_default:
            conn.execute("UPDATE provider_profiles SET is_default = 0 WHERE category = ?", (cat,))
        conn.execute(
            """
            INSERT INTO provider_profiles (
                id, category, adapter, label, is_custom, enabled, is_default,
                config_json, secret_ciphertext, created_at, updated_at
            ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)
            """,
            (
                pid,
                cat,
                clean_adapter,
                clean_label,
                1 if enabled else 0,
                1 if set_default else 0,
                json.dumps(clean_cfg, ensure_ascii=False),
                cipher,
                now,
                now,
            ),
        )
    if set_default and cat == "llm":
        config.app["llm_provider"] = pid
        config.save_config()
    clear_catalog_cache()
    return get_provider_profile(pid) or {}


def update_custom_provider(
    provider_id: str,
    *,
    label: str | None = None,
    adapter: str | None = None,
    config_data: dict[str, Any] | None = None,
    secrets_data: dict[str, str] | None = None,
    enabled: bool | None = None,
    set_default: bool | None = None,
) -> dict[str, Any]:
    """Update a custom provider profile while preserving masked secrets."""
    pid = provider_id.strip().lower()
    existing = get_provider_profile(pid, include_raw_secrets=True)
    if existing is None:
        raise StudioHttpError(404, "Không tìm thấy provider", "PROVIDER_NOT_FOUND")
    cat = existing["category"]
    next_label = str(label if label is not None else existing["label"]).strip()[:80] or existing["label"]
    next_adapter = str(adapter if adapter is not None else existing["adapter"]).strip().lower()
    merged_cfg = {**existing["config"], **(config_data or {})}
    clean_cfg = _sanitize_provider_config(cat, next_adapter, merged_cfg)

    merged_secrets = dict(existing.get("_raw_secrets") or {})
    if secrets_data is not None:
        for k, v in secrets_data.items():
            clean_v = str(v or "").strip()
            if clean_v == MASK_SENTINEL:
                continue
            if clean_v:
                merged_secrets[k] = clean_v
            else:
                merged_secrets.pop(k, None)
    cipher = security.encrypt_secret(json.dumps(merged_secrets, ensure_ascii=False)) if merged_secrets else ""

    next_enabled = existing["enabled"] if enabled is None else bool(enabled)
    next_default = existing["is_default"] if set_default is None else bool(set_default)
    now = time.time()
    with db.connect_db(write=True) as conn:
        if next_default:
            conn.execute("UPDATE provider_profiles SET is_default = 0 WHERE category = ?", (cat,))
        conn.execute(
            """
            UPDATE provider_profiles SET
                adapter = ?, label = ?, enabled = ?, is_default = ?,
                config_json = ?, secret_ciphertext = ?, updated_at = ?
            WHERE id = ?
            """,
            (
                next_adapter,
                next_label,
                1 if next_enabled else 0,
                1 if next_default else 0,
                json.dumps(clean_cfg, ensure_ascii=False),
                cipher,
                now,
                pid,
            ),
        )
    if next_default and cat == "llm":
        config.app["llm_provider"] = pid
        config.save_config()
    clear_catalog_cache()
    return get_provider_profile(pid) or {}


def delete_custom_provider(provider_id: str) -> dict[str, str]:
    pid = provider_id.strip().lower()
    with db.connect_db(write=True) as conn:
        cur = conn.execute("DELETE FROM provider_profiles WHERE id = ? AND is_custom = 1", (pid,))
    if cur.rowcount == 0:
        raise StudioHttpError(404, "Không tìm thấy custom provider cần xóa", "PROVIDER_NOT_FOUND")
    if str(config.app.get("llm_provider") or "").lower() == pid:
        config.app["llm_provider"] = "moonshot"
        config.save_config()
    clear_catalog_cache()
    return {"deleted_id": pid}


def _interpolate_value(node: Any, variables: dict[str, Any]) -> Any:
    if isinstance(node, dict):
        return {k: _interpolate_value(v, variables) for k, v in node.items()}
    if isinstance(node, list):
        return [_interpolate_value(v, variables) for v in node]
    if isinstance(node, str):
        stripped = node.strip()
        if stripped.startswith("{{") and stripped.endswith("}}") and stripped.count("{{") == 1:
            key = stripped[2:-2].strip()
            if key in variables and variables[key] is not None:
                return variables[key]
        out = node
        for k, v in variables.items():
            out = out.replace(f"{{{{{k}}}}}", str("" if v is None else v))
        return out
    return node


def _build_custom_auth_headers(cfg: dict[str, Any], secrets: dict[str, Any]) -> dict[str, str]:
    headers: dict[str, str] = {"Content-Type": "application/json"}
    for k, v in (cfg.get("extra_headers") or {}).items():
        headers[str(k)] = str(v)
    api_key = str(secrets.get("api_key") or "").strip()
    auth_header = str(cfg.get("auth_header") or "Authorization").strip()
    auth_prefix = str(cfg.get("auth_prefix") if cfg.get("auth_prefix") is not None else "Bearer ")
    if api_key and auth_header:
        headers[auth_header] = f"{auth_prefix}{api_key}"
    return headers


def run_custom_llm(
    provider_id: str,
    prompt: str,
    *,
    request_timeout: float | None = None,
) -> str:
    """Invoke a custom OpenAI-compatible LLM endpoint."""
    from openai import OpenAI

    prof = get_provider_profile(provider_id, include_raw_secrets=True)
    if prof is None or not prof["enabled"] or prof["category"] != "llm":
        return f"Error: Custom LLM provider '{provider_id}' not found or disabled"
    cfg = prof["config"]
    secrets = prof.get("_raw_secrets") or {}
    timeout = float(request_timeout or cfg.get("timeout_sec") or 120.0)
    try:
        client = OpenAI(
            api_key=str(secrets.get("api_key") or "sk-none"),
            base_url=str(cfg["base_url"]),
            default_headers=cfg.get("extra_headers") or None,
            timeout=timeout,
        )
        completion = client.chat.completions.create(
            model=str(cfg.get("default_model") or "gpt-4o-mini"),
            messages=[{"role": "user", "content": prompt}],
        )
        choices = getattr(completion, "choices", None) or []
        if not choices or not getattr(choices[0], "message", None):
            return f"Error: [{provider_id}] returned empty choices"
        content = str(choices[0].message.content or "").strip()
        return content or f"Error: [{provider_id}] returned empty content"
    except Exception as exc:
        return f"Error: {exc}"


def _prepare_start_image_reference(start_image: Path | None) -> str:
    if start_image is None or not start_image.is_file():
        return ""
    if r2_storage.is_r2_enabled():
        try:
            key = f"materials/tmp/{int(time.time())}_{start_image.name}"
            r2_storage.upload_file(start_image, key, category="material", entity_id="tmp")
            signed = r2_storage.presign_read_url(key)
            if signed:
                return signed
        except Exception:
            pass
    ext = start_image.suffix.lower().lstrip(".") or "png"
    mime = "image/jpeg" if ext in {"jpg", "jpeg"} else f"image/{ext}"
    b64 = base64.b64encode(start_image.read_bytes()).decode("ascii")
    return f"data:{mime};base64,{b64}"


def _sleep_cancelable(seconds: float, deadline: float, cancel_event: threading.Event | None) -> None:
    end = min(deadline, time.monotonic() + max(0.0, seconds))
    while time.monotonic() < end:
        if cancel_event is not None and cancel_event.is_set():
            raise StudioHttpError(409, "Đã hủy tạo cảnh video", "FLOW_GENERATION_CANCELLED")
        time.sleep(min(0.5, max(0.05, end - time.monotonic())))


def _extract_flowkit_media_id(payload: Any, _depth: int = 0) -> str:
    if _depth > 5 or payload is None:
        return ""
    if isinstance(payload, dict):
        for key in (
            "media_id",
            "mediaId",
            "mediaGenerationId",
            "primaryMediaId",
            "primary_media_id",
            "mediaKey",
            "media_key",
        ):
            val = payload.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
            if isinstance(val, dict):
                nested = _extract_flowkit_media_id(val, _depth + 1)
                if nested:
                    return nested
        for nested_key in ("media", "image", "video", "result", "data", "item", "imageInput"):
            if nested_key in payload:
                nested = _extract_flowkit_media_id(payload[nested_key], _depth + 1)
                if nested:
                    return nested
        for v in payload.values():
            if isinstance(v, (dict, list)):
                nested = _extract_flowkit_media_id(v, _depth + 1)
                if nested:
                    return nested
    elif isinstance(payload, list):
        for item in payload:
            nested = _extract_flowkit_media_id(item, _depth + 1)
            if nested:
                return nested
    return ""


def _format_flowkit_http_error(prefix: str, resp: Any) -> str:
    detail = ""
    try:
        err_body = resp.json()
        detail = str(err_body.get("detail") or err_body.get("error") or err_body) if isinstance(err_body, dict) else str(err_body)
    except Exception:
        detail = str(getattr(resp, "text", "") or "")
    detail = detail.strip()[:220]
    hint = " - kiểm tra và làm mới tab flow.google.com đang kết nối Flow Kit" if "CAPTCHA_FAILED" in detail else ""
    code = getattr(resp, "status_code", "?")
    return f"{prefix} HTTP {code}: {detail or 'Lỗi không xác định'}{hint}"


def _upload_flowkit_image(
    base_url: str,
    img_path: Path,
    *,
    project_id: str,
    headers: dict[str, str],
) -> tuple[str, str]:
    raw_bytes = img_path.read_bytes()
    sha = hashlib.sha256(raw_bytes).hexdigest()
    with _FLOWKIT_LOCK:
        cached = _FLOWKIT_MEDIA_CACHE.get((base_url, project_id, sha))
        if cached:
            return cached

    mime = mimetypes.guess_type(str(img_path))[0] or "image/png"
    b64 = base64.b64encode(raw_bytes).decode("ascii")
    try:
        resp = requests.post(
            f"{base_url}/api/flow/upload-image",
            json={
                "image_base64": b64,
                "mime_type": mime,
                "file_name": img_path.name,
                "project_id": project_id,
            },
            headers=headers,
            timeout=60,
            proxies=config.proxy,
        )
    except Exception as exc:
        raise StudioHttpError(502, f"Flow Kit upload-image thất bại: {exc}", "FLOWKIT_UPLOAD_FAILED") from exc
    if resp.status_code < 200 or resp.status_code >= 300:
        raise StudioHttpError(
            502,
            _format_flowkit_http_error("Flow Kit upload-image lỗi", resp),
            "FLOWKIT_UPLOAD_FAILED",
        )
    try:
        resp_json = resp.json()
    except Exception as exc:
        raise StudioHttpError(502, f"Flow Kit upload-image trả về JSON không hợp lệ: {exc}", "FLOWKIT_UPLOAD_FAILED") from exc

    media_id = _extract_flowkit_media_id(resp_json)
    if not media_id:
        raise StudioHttpError(502, "Flow Kit upload-image không trả về media_id", "FLOWKIT_UPLOAD_FAILED")
    eff_pid = project_id
    if isinstance(resp_json, dict):
        eff_pid = str(
            resp_json.get("project_id") or resp_json.get("projectId") or resp_json.get("flow_project_id") or project_id
        ).strip()

    entry = (media_id, eff_pid)
    with _FLOWKIT_LOCK:
        if len(_FLOWKIT_MEDIA_CACHE) > 512:
            oldest_key = next(iter(_FLOWKIT_MEDIA_CACHE), None)
            if oldest_key is not None:
                _FLOWKIT_MEDIA_CACHE.pop(oldest_key, None)
        _FLOWKIT_MEDIA_CACHE[(base_url, eff_pid, sha)] = entry
        _FLOWKIT_MEDIA_CACHE[(base_url, project_id, sha)] = entry
    return entry


def _post_flowkit_submit(
    base_url: str,
    path: str,
    payload: dict[str, Any],
    *,
    headers: dict[str, str],
    deadline: float,
    cancel_event: threading.Event | None,
) -> dict[str, Any]:
    url = f"{base_url}{path}"
    for attempt in range(5):
        if cancel_event is not None and cancel_event.is_set():
            raise StudioHttpError(409, "Đã hủy tạo cảnh video", "FLOW_GENERATION_CANCELLED")
        with _FLOWKIT_LOCK:
            now = time.monotonic()
            last_ts = _FLOWKIT_LAST_SUBMIT_TS.get(base_url, 0.0)
            next_slot = max(now, last_ts + 3.0)
            wait_needed = next_slot - now
            _FLOWKIT_LAST_SUBMIT_TS[base_url] = next_slot
        if wait_needed > 0:
            _sleep_cancelable(wait_needed, deadline, cancel_event)
        try:
            resp = requests.post(url, json=payload, headers=headers, timeout=45, proxies=config.proxy)
        except Exception as exc:
            raise StudioHttpError(502, f"Gửi lệnh Flow Kit thất bại: {exc}", "CUSTOM_VIDEO_SUBMIT_FAILED") from exc

        if resp.status_code == 429 and attempt < 4:
            delay = 5.0
            retry_hdr = resp.headers.get("Retry-After") if hasattr(resp, "headers") else None
            if retry_hdr:
                try:
                    delay = float(retry_hdr)
                except ValueError:
                    pass
            else:
                try:
                    err_json = resp.json()
                    if isinstance(err_json, dict):
                        val = err_json.get("retryAfterSec") or err_json.get("cooldown_remaining_s")
                        if val is not None:
                            delay = float(val)
                except Exception:
                    pass
            delay = max(1.0, delay)
            if delay > 90.0 or time.monotonic() + delay >= deadline:
                raise StudioHttpError(429, f"Flow Kit đang bận/cooldown ({round(delay)}s)", "FLOWKIT_RATE_LIMITED")
            _sleep_cancelable(delay, deadline, cancel_event)
            continue

        if resp.status_code < 200 or resp.status_code >= 300:
            raise StudioHttpError(
                502,
                _format_flowkit_http_error("Flow Kit lỗi", resp),
                "CUSTOM_VIDEO_SUBMIT_FAILED",
            )
        try:
            body = resp.json()
        except Exception as exc:
            raise StudioHttpError(502, f"Flow Kit trả về JSON không hợp lệ: {exc}", "CUSTOM_VIDEO_SUBMIT_FAILED") from exc
        return body if isinstance(body, dict) else {"data": body}
    raise StudioHttpError(502, "Flow Kit quá số lần thử lại", "FLOWKIT_RATE_LIMITED")


def _inspect_flowkit_poll(payload: Any) -> tuple[str, str, str, str, str]:
    urls: list[str] = []
    b64s: list[str] = []
    errors: list[str] = []
    flags = {"pending": False, "success": False, "failed": False}

    def _walk(node: Any, parent_key: str = "") -> None:
        if isinstance(node, dict):
            if "done" in node:
                if node["done"] is False:
                    flags["pending"] = True
                elif node["done"] is True:
                    flags["success"] = True
            err_val = node.get("error")
            if err_val not in (None, "", {}, []):
                flags["failed"] = True
                errors.append(str(err_val.get("message") or err_val) if isinstance(err_val, dict) else str(err_val))
            for st_key in ("status", "mediaGenerationStatus", "state"):
                st_raw = node.get(st_key)
                if isinstance(st_raw, str) and st_raw.strip():
                    up = st_raw.strip().upper()
                    if any(tok in up for tok in ("FAILED", "ERROR", "CANCEL", "REJECT", "BLOCK")):
                        flags["failed"] = True
                        errors.append(st_raw.strip())
                    elif any(tok in up for tok in ("PENDING", "ACTIVE", "PROCESSING", "RUNNING", "QUEUED", "IN_PROGRESS")):
                        flags["pending"] = True
                    elif any(tok in up for tok in ("SUCCESS", "SUCCEEDED", "COMPLETED", "DONE")):
                        flags["success"] = True
            for u_key in ("fifeUrl", "videoUrl", "video_url", "output_url", "downloadUrl", "download_url", "signed_url"):
                u_val = node.get(u_key)
                if isinstance(u_val, str) and u_val.strip().startswith(("http://", "https://", "file://")):
                    urls.append(u_val.strip())
            if parent_key in {"video", "generatedVideo", "media"} and isinstance(node.get("url"), str):
                u_val = node["url"].strip()
                if u_val.startswith(("http://", "https://", "file://")):
                    urls.append(u_val)
            for b_key in ("encodedVideo", "video_base64"):
                b_val = node.get(b_key)
                if isinstance(b_val, str) and b_val.strip():
                    b64s.append(b_val.strip())
            for k, v in node.items():
                if isinstance(v, (dict, list)):
                    _walk(v, k)
        elif isinstance(node, list):
            for item in node:
                _walk(item, parent_key)

    _walk(payload)
    mid = _extract_flowkit_media_id(payload)
    if flags["failed"]:
        return ("failed", urls[0] if urls else "", b64s[0] if b64s else "", mid, errors[0] if errors else "Flow Kit tạo video thất bại")
    if flags["pending"]:
        return ("pending", "", "", mid, "")
    if urls or b64s or (flags["success"] and mid):
        return ("done", urls[0] if urls else "", b64s[0] if b64s else "", mid, "")
    return ("pending", "", "", mid, "")


def _poll_flowkit_until_done(
    base_url: str,
    submit_json: dict[str, Any],
    *,
    fallback_project_id: str,
    headers: dict[str, str],
    poll_interval: float,
    deadline: float,
    cancel_event: threading.Event | None,
) -> tuple[str, str, str, dict[str, Any]]:
    polling_meta = submit_json.get("flowkitPolling") if isinstance(submit_json.get("flowkitPolling"), dict) else {}
    operations = (
        polling_meta.get("operations")
        or submit_json.get("operations")
        or ([submit_json["operation"]] if isinstance(submit_json.get("operation"), dict) else [])
    )
    workflows = polling_meta.get("workflows") or submit_json.get("workflows")
    poll_pid = str(
        polling_meta.get("project_id")
        or polling_meta.get("projectId")
        or submit_json.get("project_id")
        or submit_json.get("projectId")
        or fallback_project_id
        or ""
    ).strip()

    check_payload: dict[str, Any] = {
        "operations": operations if isinstance(operations, list) else [],
        "project_id": poll_pid,
        "include_encoded_video": False,
    }
    if isinstance(workflows, list) and workflows:
        check_payload["workflows"] = workflows

    state, v_url, b64, mid, err_msg = _inspect_flowkit_poll(submit_json)
    if state == "failed":
        raise StudioHttpError(502, f"Flow Kit báo lỗi: {err_msg}", "CUSTOM_VIDEO_FAILED")
    if state == "done":
        return v_url, b64, mid, check_payload

    if not check_payload["operations"] and not check_payload.get("workflows"):
        raise StudioHttpError(502, "Flow Kit không trả về operations hoặc workflows để theo dõi", "FLOWKIT_NO_POLL_HANDLE")

    while True:
        if time.monotonic() >= deadline:
            raise StudioHttpError(504, "Hết thời gian chờ Flow Kit tạo video", "CUSTOM_VIDEO_TIMEOUT")
        _sleep_cancelable(poll_interval, deadline, cancel_event)
        try:
            poll_resp = requests.post(
                f"{base_url}/api/flow/check-status",
                json=check_payload,
                headers=headers,
                timeout=30,
                proxies=config.proxy,
            )
            poll_resp.raise_for_status()
            poll_json = poll_resp.json()
        except Exception as exc:
            raise StudioHttpError(502, f"Lỗi kiểm tra trạng thái Flow Kit: {exc}", "CUSTOM_VIDEO_POLL_FAILED") from exc

        state, v_url, b64, poll_mid, err_msg = _inspect_flowkit_poll(poll_json)
        if poll_mid:
            mid = poll_mid
        if state == "failed":
            raise StudioHttpError(502, f"Flow Kit báo lỗi: {err_msg}", "CUSTOM_VIDEO_FAILED")
        if state == "done":
            return v_url, b64, mid, check_payload


def _write_flowkit_video_file(dest_path: Path, *, video_url: str, encoded_b64: str) -> None:
    dest_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest_path.with_suffix(".tmp")
    try:
        if encoded_b64:
            clean_b64 = encoded_b64.split(",", 1)[1] if encoded_b64.startswith("data:") and "," in encoded_b64 else encoded_b64
            tmp.write_bytes(base64.b64decode(clean_b64))
        elif video_url.startswith("file://"):
            local_path = Path(url2pathname(urlparse(video_url).path))
            if not local_path.is_file():
                raise StudioHttpError(502, f"Không tìm thấy tệp Flow Kit cục bộ: {local_path}", "EMPTY_GENERATED_VIDEO")
            with local_path.open("rb") as src_f, tmp.open("wb") as dst_f:
                shutil.copyfileobj(src_f, dst_f)
        else:
            dl = requests.get(video_url.strip(), stream=True, timeout=(20, 180), proxies=config.proxy)
            dl.raise_for_status()
            with tmp.open("wb") as fh:
                for chunk in dl.iter_content(chunk_size=1024 * 256):
                    if chunk:
                        fh.write(chunk)
        if not tmp.is_file() or tmp.stat().st_size <= 0:
            raise StudioHttpError(502, "Tệp video Flow Kit tải về bị rỗng", "EMPTY_GENERATED_VIDEO")
        os.replace(tmp, dest_path)
    finally:
        tmp.unlink(missing_ok=True)


def _run_flowkit_video_provider(
    prof: dict[str, Any],
    *,
    prompt: str,
    duration_sec: int,
    aspect: str,
    resolution: str,
    start_image: Path | None,
    end_image: Path | None,
    reference_images: list[Path] | None,
    use_frame_conditioning: bool,
    scene_id: str,
    dest_path: Path,
    cancel_event: threading.Event | None,
) -> None:
    cfg = prof["config"]
    secrets = prof.get("_raw_secrets") or {}
    base_url = str(cfg.get("base_url") or cfg.get("submit_url") or "").rstrip("/")
    headers = _build_custom_auth_headers(cfg, secrets)
    model_family = "veo" if str(cfg.get("model_family") or "").lower() == "veo" else "omni_flash"
    omni_version = "1.1" if str(cfg.get("omni_version") or "") == "1.1" else "1.2"
    aspect_ratio = "VIDEO_ASPECT_RATIO_LANDSCAPE" if aspect == "16:9" else "VIDEO_ASPECT_RATIO_PORTRAIT"
    if model_family == "veo":
        duration_s = 8
    elif duration_sec <= 4:
        duration_s = 4
    elif duration_sec <= 6:
        duration_s = 6
    elif duration_sec <= 8:
        duration_s = 8
    else:
        duration_s = 10
    base_res = "360p" if str(resolution).lower() == "360p" else "720p"
    eff_scene_id = scene_id or f"mppmp_{int(time.time() * 1000)}"
    eff_pid = str(cfg.get("flow_project_id") or "").strip()

    deadline = time.monotonic() + float(cfg.get("timeout_sec") or 480)
    poll_interval = float(cfg.get("poll_interval_sec") or 4.0)

    has_start = bool(start_image is not None and start_image.is_file())
    has_end = bool(end_image is not None and end_image.is_file())
    ref_candidates: list[Path] = []
    seen_ref_paths: set[str] = set()
    for p in list(reference_images or []) + ([start_image] if start_image is not None else []):
        if p is None or not p.is_file():
            continue
        key = str(p.resolve())
        if key not in seen_ref_paths:
            seen_ref_paths.add(key)
            ref_candidates.append(p)
        if len(ref_candidates) >= 3:
            break

    if has_start and (use_frame_conditioning or has_end):
        assert start_image is not None
        start_mid, eff_pid = _upload_flowkit_image(base_url, start_image, project_id=eff_pid, headers=headers)
        body: dict[str, Any] = {
            "start_image_media_id": start_mid,
            "prompt": prompt,
            "project_id": eff_pid,
            "scene_id": eff_scene_id,
            "aspect_ratio": aspect_ratio,
            "model_family": model_family,
            "duration_s": duration_s,
            "resolution": base_res,
            "omni_version": omni_version,
        }
        if has_end:
            assert end_image is not None
            if end_image.resolve() != start_image.resolve():
                end_mid, eff_pid = _upload_flowkit_image(base_url, end_image, project_id=eff_pid, headers=headers)
                body["end_image_media_id"] = end_mid
                body["project_id"] = eff_pid
            else:
                body["end_image_media_id"] = start_mid
        submit_json = _post_flowkit_submit(
            base_url,
            "/api/flow/generate-video",
            body,
            headers=headers,
            deadline=deadline,
            cancel_event=cancel_event,
        )
    elif ref_candidates:
        ref_mids: list[str] = []
        for ref_p in ref_candidates:
            mid, eff_pid = _upload_flowkit_image(base_url, ref_p, project_id=eff_pid, headers=headers)
            ref_mids.append(mid)
        body = {
            "reference_media_ids": ref_mids,
            "prompt": prompt,
            "project_id": eff_pid,
            "scene_id": eff_scene_id,
            "aspect_ratio": aspect_ratio,
            "model_family": model_family,
            "duration_s": duration_s,
            "resolution": base_res,
        }
        submit_json = _post_flowkit_submit(
            base_url,
            "/api/flow/generate-video-refs",
            body,
            headers=headers,
            deadline=deadline,
            cancel_event=cancel_event,
        )
    else:
        body = {
            "prompt": prompt,
            "project_id": eff_pid,
            "scene_id": eff_scene_id,
            "duration_s": duration_s,
            "resolution": base_res,
            "aspect_ratio": aspect_ratio,
            "omni_version": omni_version,
        }
        submit_json = _post_flowkit_submit(
            base_url,
            "/api/flow/generate-video-omni-text",
            body,
            headers=headers,
            deadline=deadline,
            cancel_event=cancel_event,
        )

    video_url, encoded_b64, media_id, check_payload = _poll_flowkit_until_done(
        base_url,
        submit_json,
        fallback_project_id=eff_pid,
        headers=headers,
        poll_interval=poll_interval,
        deadline=deadline,
        cancel_event=cancel_event,
    )

    if str(resolution).lower() == "4k" and media_id:
        try:
            up_submit = _post_flowkit_submit(
                base_url,
                "/api/flow/upscale-video",
                {
                    "media_id": media_id,
                    "scene_id": eff_scene_id,
                    "aspect_ratio": aspect_ratio,
                    "resolution": "VIDEO_RESOLUTION_4K",
                },
                headers=headers,
                deadline=deadline,
                cancel_event=cancel_event,
            )
            up_url, up_b64, up_mid, up_chk = _poll_flowkit_until_done(
                base_url,
                up_submit,
                fallback_project_id=eff_pid,
                headers=headers,
                poll_interval=poll_interval,
                deadline=deadline,
                cancel_event=cancel_event,
            )
            if up_url or up_b64 or up_mid:
                video_url, encoded_b64, media_id, check_payload = up_url, up_b64, up_mid or media_id, up_chk
        except StudioHttpError as exc:
            if exc.code == "FLOW_GENERATION_CANCELLED":
                raise
        except Exception:
            pass

    if not video_url and not encoded_b64 and media_id:
        try:
            m_resp = requests.get(
                f"{base_url}/api/flow/media/{quote(media_id, safe='')}",
                headers=headers,
                timeout=30,
                proxies=config.proxy,
            )
            m_resp.raise_for_status()
            _, video_url, encoded_b64, _, _ = _inspect_flowkit_poll(m_resp.json())
        except Exception:
            pass

    if not video_url and not encoded_b64:
        try:
            enc_resp = requests.post(
                f"{base_url}/api/flow/check-status",
                json={**check_payload, "include_encoded_video": True},
                headers=headers,
                timeout=45,
                proxies=config.proxy,
            )
            enc_resp.raise_for_status()
            _, video_url, encoded_b64, _, _ = _inspect_flowkit_poll(enc_resp.json())
        except Exception:
            pass

    if not video_url and not encoded_b64:
        raise StudioHttpError(502, f"Flow Kit '{prof['label']}' không trả về URL hoặc dữ liệu video", "EMPTY_GENERATED_VIDEO")

    _write_flowkit_video_file(dest_path, video_url=video_url, encoded_b64=encoded_b64)


def run_custom_video_provider(
    provider_id: str,
    *,
    prompt: str,
    duration_sec: int,
    aspect: str,
    resolution: str,
    start_image: Path | None,
    end_image: Path | None = None,
    reference_images: list[Path] | None = None,
    use_frame_conditioning: bool = False,
    scene_id: str = "",
    dest_path: Path,
    cancel_event: threading.Event | None = None,
) -> None:
    """Invoke a generic Custom Video REST API (sync, async polling with JMESPath, or Flow Kit)."""
    prof = get_provider_profile(provider_id, include_raw_secrets=True)
    if prof is None or not prof["enabled"] or prof["category"] != "video":
        raise StudioHttpError(400, f"Custom Video provider '{provider_id}' không tồn tại hoặc đã tắt", "INVALID_GENERATOR")
    if prof["adapter"] == "flowkit":
        _run_flowkit_video_provider(
            prof,
            prompt=prompt,
            duration_sec=duration_sec,
            aspect=aspect,
            resolution=resolution,
            start_image=start_image,
            end_image=end_image,
            reference_images=reference_images,
            use_frame_conditioning=use_frame_conditioning,
            scene_id=scene_id,
            dest_path=dest_path,
            cancel_event=cancel_event,
        )
        return
    cfg = prof["config"]
    secrets = prof.get("_raw_secrets") or {}
    headers = _build_custom_auth_headers(cfg, secrets)

    start_img_url = _prepare_start_image_reference(start_image) if cfg.get("supports_start_frame") else ""
    variables: dict[str, Any] = {
        "prompt": prompt,
        "duration": int(duration_sec),
        "aspect": aspect,
        "resolution": resolution,
        "model": str(cfg.get("model") or ""),
        "start_image_url": start_img_url,
    }
    body = _interpolate_value(cfg.get("request_template") or {}, variables)

    try:
        submit_resp = requests.post(
            str(cfg["submit_url"]),
            json=body,
            headers=headers,
            timeout=30,
            proxies=config.proxy,
        )
        submit_resp.raise_for_status()
        submit_json = submit_resp.json()
    except Exception as exc:
        raise StudioHttpError(502, f"Gửi lệnh tới '{prof['label']}' thất bại: {exc}", "CUSTOM_VIDEO_SUBMIT_FAILED") from exc

    video_url = jmespath.search(str(cfg.get("video_url_expr") or "output.video_url"), submit_json)
    if not video_url and prof["adapter"] == "async_rest_poll":
        job_id = jmespath.search(str(cfg.get("job_id_expr") or "id"), submit_json)
        if not job_id:
            raise StudioHttpError(502, f"API '{prof['label']}' không trả về job_id", "CUSTOM_VIDEO_NO_JOB_ID")
        poll_tpl = str(cfg.get("poll_url_template") or "").strip()
        if not poll_tpl:
            poll_url = f"{str(cfg['submit_url']).rstrip('/')}/{job_id}"
        else:
            poll_url = poll_tpl.replace("{{job_id}}", str(job_id))

        deadline = time.monotonic() + float(cfg.get("timeout_sec") or 360)
        poll_interval = float(cfg.get("poll_interval_sec") or 4.0)
        success_set = {s.lower() for s in (cfg.get("success_statuses") or ["succeeded", "completed", "done"])}
        fail_set = {s.lower() for s in (cfg.get("failure_statuses") or ["failed", "error", "canceled"])}

        while True:
            if cancel_event is not None and cancel_event.is_set():
                raise StudioHttpError(409, "Đã hủy tạo cảnh video", "FLOW_GENERATION_CANCELLED")
            if time.monotonic() >= deadline:
                raise StudioHttpError(504, f"Hết thời gian chờ API '{prof['label']}'", "CUSTOM_VIDEO_TIMEOUT")
            try:
                poll_resp = requests.get(poll_url, headers=headers, timeout=20, proxies=config.proxy)
                poll_resp.raise_for_status()
                poll_json = poll_resp.json()
            except Exception as exc:
                raise StudioHttpError(502, f"Lỗi kiểm tra trạng thái '{prof['label']}': {exc}", "CUSTOM_VIDEO_POLL_FAILED") from exc

            status_val = str(jmespath.search(str(cfg.get("status_expr") or "status"), poll_json) or "").strip().lower()
            candidate_url = jmespath.search(str(cfg.get("video_url_expr") or "output.video_url"), poll_json)
            if status_val in fail_set:
                err_msg = jmespath.search(str(cfg.get("error_expr") or "error"), poll_json) or status_val
                raise StudioHttpError(502, f"'{prof['label']}' báo lỗi: {err_msg}", "CUSTOM_VIDEO_FAILED")
            if candidate_url and (not status_val or status_val in success_set):
                video_url = candidate_url
                break
            time.sleep(poll_interval)

    if not isinstance(video_url, str) or not video_url.strip():
        raise StudioHttpError(502, f"API '{prof['label']}' không trả về URL video", "EMPTY_GENERATED_VIDEO")

    dest_path.parent.mkdir(parents=True, exist_ok=True)
    dl = requests.get(video_url.strip(), stream=True, timeout=(20, 180), proxies=config.proxy)
    dl.raise_for_status()
    tmp = dest_path.with_suffix(".tmp")
    with tmp.open("wb") as fh:
        for chunk in dl.iter_content(chunk_size=1024 * 256):
            if chunk:
                fh.write(chunk)
    os.replace(tmp, dest_path)


def run_custom_image_provider(
    provider_id: str,
    *,
    prompt: str,
    aspect_ratio: str = "9:16",
) -> tuple[bytes, str, str]:
    """Generate reference PNG/JPEG bytes via OpenAI-compatible /images/generations or custom REST JSON."""
    prof = get_provider_profile(provider_id, include_raw_secrets=True)
    if prof is None or not prof["enabled"] or prof["category"] != "image":
        raise StudioHttpError(400, f"Custom Image provider '{provider_id}' không hợp lệ", "INVALID_IMAGE_PROVIDER")
    cfg = prof["config"]
    secrets = prof.get("_raw_secrets") or {}
    headers = _build_custom_auth_headers(cfg, secrets)
    size = "1024x1792" if aspect_ratio == "9:16" else ("1792x1024" if aspect_ratio == "16:9" else "1024x1024")
    endpoint = str(cfg["base_url"]).rstrip("/")
    if not endpoint.endswith("/images/generations"):
        endpoint = f"{endpoint}/images/generations"
    resp = requests.post(
        endpoint,
        json={"model": str(cfg.get("model") or "gpt-image-1"), "prompt": prompt, "size": size, "n": 1},
        headers=headers,
        timeout=float(cfg.get("timeout_sec") or 120),
        proxies=config.proxy,
    )
    resp.raise_for_status()
    payload = resp.json()
    b64_val = jmespath.search(str(cfg.get("image_b64_expr") or "data[0].b64_json"), payload)
    if isinstance(b64_val, str) and b64_val.strip():
        return base64.b64decode(b64_val.strip()), "image/png", ".png"
    url_val = jmespath.search(str(cfg.get("image_url_expr") or "data[0].url"), payload)
    if isinstance(url_val, str) and url_val.strip():
        img_resp = requests.get(url_val.strip(), timeout=30, proxies=config.proxy)
        img_resp.raise_for_status()
        ctype = img_resp.headers.get("content-type", "image/png").split(";", 1)[0].strip().lower()
        ext = ".jpg" if "jpeg" in ctype or "jpg" in ctype else ".png"
        return img_resp.content, ctype, ext
    raise StudioHttpError(502, f"'{prof['label']}' không trả về dữ liệu ảnh", "CUSTOM_IMAGE_EMPTY")


def run_custom_tts(
    provider_id: str,
    voice: str,
    *,
    text: str,
    voice_rate: float,
    voice_file: str,
) -> edge_tts.SubMaker:
    """Synthesize speech via OpenAI-compatible /audio/speech custom TTS provider."""
    prof = get_provider_profile(provider_id, include_raw_secrets=True)
    if prof is None or not prof["enabled"] or prof["category"] != "tts":
        raise StudioHttpError(400, f"Custom TTS '{provider_id}' không tồn tại hoặc đã tắt", "INVALID_VOICE")
    cfg = prof["config"]
    secrets = prof.get("_raw_secrets") or {}
    headers = _build_custom_auth_headers(cfg, secrets)
    endpoint = str(cfg["base_url"]).rstrip("/")
    if not endpoint.endswith("/audio/speech"):
        endpoint = f"{endpoint}/audio/speech"
    resp = requests.post(
        endpoint,
        json={
            "model": str(cfg.get("model") or "tts-1"),
            "input": text,
            "voice": voice or (cfg.get("voices") or ["alloy"])[0],
            "speed": float(voice_rate or 1.0),
            "response_format": str(cfg.get("response_format") or "mp3"),
        },
        headers=headers,
        timeout=float(cfg.get("timeout_sec") or 60),
        proxies=config.proxy,
    )
    resp.raise_for_status()
    dest = Path(voice_file)
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_bytes(resp.content)

    est_dur = max(1.0, len(text.split()) * 0.42 / max(0.5, float(voice_rate or 1.0)))
    sub_maker = edge_tts.SubMaker()
    sub_maker.cues = [
        Subtitle(index=1, start=timedelta(seconds=0), end=timedelta(seconds=est_dur), content=text)
    ]
    sub_maker.duration = est_dur
    return sub_maker


def test_custom_provider(provider_id: str) -> dict[str, Any]:
    """Run a live connectivity check against a custom provider."""
    prof = get_provider_profile(provider_id, include_raw_secrets=True)
    if prof is None:
        raise StudioHttpError(404, "Không tìm thấy provider", "PROVIDER_NOT_FOUND")
    cat = prof["category"]
    cfg = prof["config"]
    started = time.perf_counter()
    if cat == "llm":
        reply = run_custom_llm(provider_id, "Reply with exactly: OK", request_timeout=20.0)
        elapsed_ms = round((time.perf_counter() - started) * 1000)
        ok = bool(reply) and not reply.startswith("Error:")
        return {
            "ok": ok,
            "provider_id": provider_id,
            "latency_ms": elapsed_ms,
            "message": "Kết nối LLM thành công" if ok else reply,
        }
    if cat == "video" and prof["adapter"] == "flowkit":
        base_url = str(cfg.get("base_url") or cfg.get("submit_url") or "").rstrip("/")
        headers = _build_custom_auth_headers(cfg, prof.get("_raw_secrets") or {})
        try:
            resp = requests.get(f"{base_url}/api/flow/status", headers=headers, timeout=10, proxies=config.proxy)
            elapsed_ms = round((time.perf_counter() - started) * 1000)
            if resp.status_code >= 500:
                return {"ok": False, "provider_id": provider_id, "latency_ms": elapsed_ms, "message": f"Lỗi máy chủ HTTP {resp.status_code}"}
            resp.raise_for_status()
            data = resp.json()
            if not isinstance(data, dict):
                return {"ok": False, "provider_id": provider_id, "latency_ms": elapsed_ms, "message": "Phản hồi trạng thái không hợp lệ"}
            connected = bool(data.get("connected"))
            throttle = data.get("generation_throttle") if isinstance(data.get("generation_throttle"), dict) else {}
            cooldown = bool(throttle.get("cooldown_active"))
            rem = round(float(throttle.get("cooldown_remaining_s") or 0))
            transport = str(data.get("transport") or "flow")
            if cooldown:
                return {"ok": False, "provider_id": provider_id, "latency_ms": elapsed_ms, "message": f"Đang tạm khóa cooldown ({rem}s)"}
            if not connected:
                return {"ok": False, "provider_id": provider_id, "latency_ms": elapsed_ms, "message": "Flow Extension chưa kết nối"}
            return {"ok": True, "provider_id": provider_id, "latency_ms": elapsed_ms, "message": f"Flow Kit sẵn sàng ({transport})"}
        except Exception as exc:
            return {
                "ok": False,
                "provider_id": provider_id,
                "latency_ms": round((time.perf_counter() - started) * 1000),
                "message": str(exc),
            }
    target_url = str(cfg.get("base_url") or cfg.get("submit_url") or "")
    headers = _build_custom_auth_headers(cfg, prof.get("_raw_secrets") or {})
    try:
        resp = requests.head(target_url, headers=headers, timeout=10, proxies=config.proxy)
        elapsed_ms = round((time.perf_counter() - started) * 1000)
        reachable = resp.status_code < 500
        return {
            "ok": reachable,
            "provider_id": provider_id,
            "latency_ms": elapsed_ms,
            "message": f"HTTP {resp.status_code}" if reachable else f"Lỗi máy chủ HTTP {resp.status_code}",
        }
    except Exception as exc:
        return {
            "ok": False,
            "provider_id": provider_id,
            "latency_ms": round((time.perf_counter() - started) * 1000),
            "message": str(exc),
        }


def save_builtin_settings_snapshot(sections: dict[str, dict[str, Any]]) -> None:
    """Persist encrypted snapshot of built-in config sections into SQLite for ephemeral VPS containers."""
    try:
        raw = json.dumps(sections, ensure_ascii=False, separators=(",", ":"), default=str)
        db.kv_set("settings", "encrypted_sections", {"ciphertext": security.encrypt_secret(raw)})
    except Exception:
        pass


def hydrate_builtin_settings_into_config() -> None:
    """Restore encrypted built-in section overrides from SQLite into app.config.config in memory."""
    doc = db.kv_get("settings", "encrypted_sections")
    if not isinstance(doc, dict) or not isinstance(doc.get("ciphertext"), str):
        return
    try:
        parsed = json.loads(security.decrypt_secret(doc["ciphertext"]))
    except Exception:
        return
    if not isinstance(parsed, dict):
        return
    section_map = {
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
    for sec_name, changes in parsed.items():
        getter = section_map.get(sec_name)
        if getter is None or not isinstance(changes, dict):
            continue
        sec_obj = getter()
        for k, v in changes.items():
            if v is not None:
                sec_obj[k] = v


def install_provider_registry() -> None:
    """Hydrate saved settings and wrap upstream llm._generate_response and voice.tts once."""
    global _ORIGINAL_LLM_GENERATE, _ORIGINAL_VOICE_TTS
    hydrate_builtin_settings_into_config()
    from app.services import llm as llm_service
    from app.services import voice as voice_service

    with _INSTALL_LOCK:
        if _ORIGINAL_LLM_GENERATE is None:
            _ORIGINAL_LLM_GENERATE = llm_service._generate_response

            def _wrapped_generate_response(
                prompt: str,
                app_config: Any = None,
                request_timeout: float | None = None,
                max_retries: int | None = None,
            ) -> str:
                runtime_cfg = app_config if app_config is not None else config.app
                provider_id = str(runtime_cfg.get("llm_provider") or "").strip().lower()
                if provider_id.startswith("custom_llm_"):
                    return run_custom_llm(provider_id, prompt, request_timeout=request_timeout)
                assert _ORIGINAL_LLM_GENERATE is not None
                return _ORIGINAL_LLM_GENERATE(
                    prompt,
                    app_config=app_config,
                    request_timeout=request_timeout,
                    max_retries=max_retries,
                )

            llm_service._generate_response = _wrapped_generate_response  # type: ignore[assignment]

        if _ORIGINAL_VOICE_TTS is None:
            _ORIGINAL_VOICE_TTS = voice_service.tts

            def _wrapped_tts(
                text: str,
                voice_name: str,
                voice_rate: float,
                voice_file: str,
                voice_volume: float = 1.0,
                voxcpm_reference_audio: bytes | None = None,
                voxcpm_prompt_audio: bytes | None = None,
                voxcpm_prompt_text: str = "",
            ):
                cleaned = str(voice_name or "").strip()
                if cleaned.startswith("custom_tts_"):
                    pid, _, vname = cleaned.partition(":")
                    return run_custom_tts(
                        pid.lower(),
                        vname,
                        text=text,
                        voice_rate=voice_rate,
                        voice_file=voice_file,
                    )
                assert _ORIGINAL_VOICE_TTS is not None
                return _ORIGINAL_VOICE_TTS(
                    text=text,
                    voice_name=voice_name,
                    voice_rate=voice_rate,
                    voice_file=voice_file,
                    voice_volume=voice_volume,
                    voxcpm_reference_audio=voxcpm_reference_audio,
                    voxcpm_prompt_audio=voxcpm_prompt_audio,
                    voxcpm_prompt_text=voxcpm_prompt_text,
                )

            voice_service.tts = _wrapped_tts  # type: ignore[assignment]
