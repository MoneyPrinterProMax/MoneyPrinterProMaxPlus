"""Unified provider registry supporting built-in providers and custom LLM, Video, Image, and TTS APIs."""

from __future__ import annotations

import base64
import copy
import ipaddress
import json
import os
import re
import socket
import threading
import time
import unicodedata
from datetime import timedelta
from pathlib import Path
from typing import Any
from urllib.parse import quote, urljoin, urlparse

import edge_tts
import httpx
import jmespath
import requests
from edge_tts.submaker import Subtitle

from app.config import config
from studio.backend import db, r2_storage, security
from studio.backend.errors import StudioHttpError
from studio.backend.routers.catalogs import clear_catalog_cache

MASK_SENTINEL = "__MASKED__"
VALID_PROVIDER_CATEGORIES = frozenset({"llm", "video", "image", "tts"})
VALID_PROVIDER_ADAPTERS: dict[str, frozenset[str]] = {
    "llm": frozenset({"openai_compatible"}),
    "video": frozenset({"async_rest_poll", "sync_json"}),
    "image": frozenset({"openai_images", "rest_json"}),
    "tts": frozenset({"openai_speech"}),
}

_ORIGINAL_LLM_GENERATE = None
_ORIGINAL_VOICE_TTS = None
_INSTALL_LOCK = threading.Lock()


def _slugify_id(category: str, raw_label: str) -> str:
    decomposed = unicodedata.normalize("NFD", str(raw_label or "").strip())
    stripped = "".join(ch for ch in decomposed if unicodedata.category(ch) != "Mn")
    ascii_base = stripped.replace("đ", "d").replace("Đ", "d").lower()
    slug = re.sub(r"[^a-z0-9]+", "_", ascii_base).strip("_")[:36] or "provider"
    return f"custom_{category}_{slug}"


_MAX_MEDIA_DOWNLOAD_BYTES = 512 * 1024 * 1024
_MAX_IMAGE_DOWNLOAD_BYTES = 32 * 1024 * 1024


def _is_forbidden_ip(addr: ipaddress.IPv4Address | ipaddress.IPv6Address, *, untrusted_hop: bool) -> bool:
    if addr.is_link_local or addr.is_multicast or addr.is_unspecified:
        return True
    prod = os.environ.get("STUDIO_ENV", "").strip().lower() == "production"
    allow_priv = os.environ.get("STUDIO_ALLOW_PRIVATE_PROVIDERS", "").strip() == "1"
    if untrusted_hop or (prod and not allow_priv):
        if addr.is_loopback:
            return True
        if addr.is_private:
            # Allow Tailnet CGNAT (100.64.0.0/10) only for explicitly configured provider endpoints, never redirects.
            if not untrusted_hop and isinstance(addr, ipaddress.IPv4Address) and addr in ipaddress.ip_network("100.64.0.0/10"):
                return False
            return True
    return False


def _validate_outbound_url(raw_url: str, label: str = "URL", *, untrusted_hop: bool = False) -> str:
    cleaned = str(raw_url or "").strip()
    if not cleaned:
        return ""
    parsed = urlparse(cleaned)
    host = (parsed.hostname or "").strip()
    if parsed.scheme not in {"http", "https"} or not host:
        raise StudioHttpError(400, f"{label} phải bắt đầu bằng http:// hoặc https://", "INVALID_PROVIDER_URL")
    prod = os.environ.get("STUDIO_ENV", "").strip().lower() == "production"
    allow_priv = os.environ.get("STUDIO_ALLOW_PRIVATE_PROVIDERS", "").strip() == "1"
    if (untrusted_hop or (prod and not allow_priv)) and host.lower() == "localhost":
        raise StudioHttpError(400, f"{label} không được trỏ tới địa chỉ nội bộ", "INVALID_PROVIDER_URL")
    try:
        lit_ip = ipaddress.ip_address(host)
    except ValueError:
        lit_ip = None
    if lit_ip is not None:
        if _is_forbidden_ip(lit_ip, untrusted_hop=untrusted_hop):
            raise StudioHttpError(400, f"{label} không được trỏ tới địa chỉ nội bộ", "INVALID_PROVIDER_URL")
        return cleaned
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except socket.gaierror as exc:
        if prod:
            raise StudioHttpError(400, f"Không phân giải được tên miền {label}", "INVALID_PROVIDER_URL") from exc
        return cleaned
    for info in infos:
        ip_str = info[4][0]
        try:
            addr = ipaddress.ip_address(ip_str)
        except ValueError:
            continue
        if _is_forbidden_ip(addr, untrusted_hop=untrusted_hop):
            raise StudioHttpError(400, f"{label} không được trỏ tới địa chỉ nội bộ", "INVALID_PROVIDER_URL")
    return cleaned


def _validate_http_url(raw_url: str, label: str = "URL") -> str:
    cleaned = _validate_outbound_url(raw_url, label=label, untrusted_hop=False)
    return cleaned.rstrip("/")


def _safe_get_response(
    url: str,
    *,
    headers: dict[str, str] | None = None,
    stream: bool = False,
    timeout: Any = 30,
    untrusted_hop: bool = True,
) -> Any:
    cur_url = _validate_outbound_url(url, untrusted_hop=untrusted_hop)
    cur_headers = dict(headers or {})
    for _ in range(4):
        resp = requests.get(
            cur_url,
            headers=cur_headers,
            stream=stream,
            timeout=timeout,
            proxies=config.proxy,
            allow_redirects=False,
        )
        status = int(getattr(resp, "status_code", 200))
        if status in {301, 302, 303, 307, 308}:
            resp_headers = getattr(resp, "headers", None) or {}
            loc = str(resp_headers.get("Location") or resp_headers.get("location") or "").strip()
            if hasattr(resp, "close"):
                resp.close()
            if not loc:
                raise StudioHttpError(502, "Phản hồi chuyển hướng thiếu Location", "CUSTOM_PROVIDER_REDIRECT")
            next_url = _validate_outbound_url(urljoin(cur_url, loc), untrusted_hop=True)
            if urlparse(next_url).netloc.lower() != urlparse(cur_url).netloc.lower():
                cur_headers = {
                    k: v
                    for k, v in cur_headers.items()
                    if k.lower() not in {"authorization", "x-api-key", "x-goog-api-key", "api-key", "proxy-authorization"}
                }
            cur_url = next_url
            continue
        resp.raise_for_status()
        return resp
    raise StudioHttpError(502, "Quá nhiều bước chuyển hướng khi tải media", "CUSTOM_PROVIDER_REDIRECT")


def _safe_post_response(
    url: str,
    *,
    json_body: Any,
    headers: dict[str, str] | None = None,
    timeout: Any = 30,
) -> Any:
    clean_url = _validate_outbound_url(url, untrusted_hop=False)
    resp = requests.post(
        clean_url,
        json=json_body,
        headers=headers,
        timeout=timeout,
        proxies=config.proxy,
        allow_redirects=False,
    )
    status = int(getattr(resp, "status_code", 200))
    if 300 <= status < 400:
        if hasattr(resp, "close"):
            resp.close()
        raise StudioHttpError(502, "Provider endpoint không được phép chuyển hướng (3xx)", "CUSTOM_PROVIDER_REDIRECT")
    resp.raise_for_status()
    return resp


def _sync_settings_snapshot_best_effort() -> None:
    try:
        from studio.backend.routers.settings import persist_builtin_settings_snapshot

        persist_builtin_settings_snapshot()
    except Exception:
        pass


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


def is_custom_provider_ready(provider_id: str) -> bool:
    prof = get_provider_profile(provider_id, include_raw_secrets=True)
    if not prof or not prof["enabled"]:
        return False
    cat = prof["category"]
    if prof["adapter"] not in VALID_PROVIDER_ADAPTERS.get(cat, frozenset()):
        return False
    cfg = prof["config"]
    if cat in {"llm", "video", "image", "tts"}:
        return bool(cfg.get("base_url") or cfg.get("submit_url"))
    return False


def _sanitize_provider_config(category: str, adapter: str, raw: dict[str, Any]) -> dict[str, Any]:
    if adapter not in VALID_PROVIDER_ADAPTERS.get(category, frozenset()):
        raise StudioHttpError(
            400,
            f"Giao thức không được hỗ trợ cho {category}: {adapter}",
            "INVALID_PROVIDER_ADAPTER",
        )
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
        submit_url = _validate_http_url(str(cfg.get("submit_url") or ""), "Submit URL")
        if not submit_url:
            raise StudioHttpError(400, "Custom Video API bắt buộc có Submit URL", "MISSING_SUBMIT_URL")
        poll_tpl = str(cfg.get("poll_url_template") or "").strip()
        if poll_tpl:
            _validate_outbound_url(
                poll_tpl.replace("{{job_id}}", "job_probe"),
                "Poll URL template",
                untrusted_hop=False,
            )
        extra_headers = cfg.get("extra_headers") if isinstance(cfg.get("extra_headers"), dict) else {}
        return {
            "submit_url": submit_url,
            "poll_url_template": poll_tpl,
            "auth_header": str(cfg.get("auth_header") or "Authorization").strip()[:64],
            "auth_prefix": str(cfg.get("auth_prefix") if cfg.get("auth_prefix") is not None else "Bearer ")[:32],
            "requires_api_key": bool(cfg.get("requires_api_key", False)),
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
        _sync_settings_snapshot_best_effort()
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
        _sync_settings_snapshot_best_effort()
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
        _sync_settings_snapshot_best_effort()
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
    http_client: httpx.Client | None = None
    try:
        clean_base = _validate_outbound_url(str(cfg["base_url"]), label="base_url", untrusted_hop=False)
        http_client = httpx.Client(follow_redirects=False, timeout=timeout)
        client = OpenAI(
            api_key=str(secrets.get("api_key") or "sk-none"),
            base_url=clean_base,
            default_headers=cfg.get("extra_headers") or None,
            timeout=timeout,
            http_client=http_client,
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
    finally:
        if http_client is not None:
            http_client.close()


def _prepare_start_image_reference(start_image: Path | None) -> tuple[str, str]:
    if start_image is None or not start_image.is_file():
        return "", ""
    if r2_storage.is_r2_enabled():
        try:
            key = f"materials/tmp/{int(time.time())}_{start_image.name}"
            r2_storage.upload_file(start_image, key, category="material", entity_id="tmp")
            signed = r2_storage.presign_read_url(key)
            if signed:
                return signed, key
        except Exception:
            pass
    ext = start_image.suffix.lower().lstrip(".") or "png"
    mime = "image/jpeg" if ext in {"jpg", "jpeg"} else f"image/{ext}"
    b64 = base64.b64encode(start_image.read_bytes()).decode("ascii")
    return f"data:{mime};base64,{b64}", ""


def download_media_to_path(url: str, dest_path: Path) -> None:
    """Safely download remote media with SSRF/redirect guards and byte cap."""
    dest_path.parent.mkdir(parents=True, exist_ok=True)
    dl = _safe_get_response(str(url or "").strip(), stream=True, timeout=(20, 180), untrusted_hop=True)
    tmp = dest_path.with_suffix(".tmp")
    written = 0
    try:
        with tmp.open("wb") as fh:
            for chunk in dl.iter_content(chunk_size=1024 * 256):
                if chunk:
                    written += len(chunk)
                    if written > _MAX_MEDIA_DOWNLOAD_BYTES:
                        raise StudioHttpError(502, "Video tải về vượt quá giới hạn 512 MB", "DOWNLOAD_TOO_LARGE")
                    fh.write(chunk)
        if written <= 0:
            raise StudioHttpError(502, "Tệp video tải về bị rỗng", "EMPTY_GENERATED_VIDEO")
        os.replace(tmp, dest_path)
    except Exception:
        tmp.unlink(missing_ok=True)
        raise
    finally:
        if hasattr(dl, "close"):
            dl.close()


def run_custom_video_provider(
    provider_id: str,
    *,
    prompt: str,
    duration_sec: int,
    aspect: str,
    resolution: str,
    start_image: Path | None,
    dest_path: Path,
    cancel_event: threading.Event | None = None,
) -> None:
    """Invoke a generic Custom Video REST API (sync or async polling with JMESPath)."""
    prof = get_provider_profile(provider_id, include_raw_secrets=True)
    if prof is None or not prof["enabled"] or prof["category"] != "video":
        raise StudioHttpError(400, f"Custom Video provider '{provider_id}' không tồn tại hoặc đã tắt", "INVALID_GENERATOR")
    if prof["adapter"] not in VALID_PROVIDER_ADAPTERS["video"]:
        raise StudioHttpError(
            400,
            f"Custom Video provider '{provider_id}' có giao thức không hợp lệ",
            "INVALID_GENERATOR",
        )
    cfg = prof["config"]
    secrets = prof.get("_raw_secrets") or {}
    headers = _build_custom_auth_headers(cfg, secrets)

    start_img_url, tmp_r2_key = (
        _prepare_start_image_reference(start_image) if cfg.get("supports_start_frame") else ("", "")
    )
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
        try:
            submit_resp = _safe_post_response(
                str(cfg["submit_url"]),
                json_body=body,
                headers=headers,
                timeout=30,
            )
            submit_json = submit_resp.json()
        except StudioHttpError:
            raise
        except Exception as exc:
            raise StudioHttpError(502, f"Gửi lệnh tới '{prof['label']}' thất bại: {exc}", "CUSTOM_VIDEO_SUBMIT_FAILED") from exc

        video_url = jmespath.search(str(cfg.get("video_url_expr") or "output.video_url"), submit_json)
        if not video_url and prof["adapter"] == "async_rest_poll":
            job_id = jmespath.search(str(cfg.get("job_id_expr") or "id"), submit_json)
            if not job_id:
                raise StudioHttpError(502, f"API '{prof['label']}' không trả về job_id", "CUSTOM_VIDEO_NO_JOB_ID")
            safe_job_id = quote(str(job_id), safe="")
            poll_tpl = str(cfg.get("poll_url_template") or "").strip()
            if not poll_tpl:
                poll_url = f"{str(cfg['submit_url']).rstrip('/')}/{safe_job_id}"
            else:
                poll_url = poll_tpl.replace("{{job_id}}", safe_job_id)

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
                    poll_resp = _safe_get_response(
                        poll_url, headers=headers, stream=False, timeout=20, untrusted_hop=False
                    )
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

        download_media_to_path(video_url.strip(), dest_path)
    finally:
        if tmp_r2_key:
            r2_storage.delete_object(tmp_r2_key)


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
    resp = _safe_post_response(
        endpoint,
        json_body={"model": str(cfg.get("model") or "gpt-image-1"), "prompt": prompt, "size": size, "n": 1},
        headers=headers,
        timeout=float(cfg.get("timeout_sec") or 120),
    )
    payload = resp.json()
    b64_val = jmespath.search(str(cfg.get("image_b64_expr") or "data[0].b64_json"), payload)
    if isinstance(b64_val, str) and b64_val.strip():
        return base64.b64decode(b64_val.strip()), "image/png", ".png"
    url_val = jmespath.search(str(cfg.get("image_url_expr") or "data[0].url"), payload)
    if isinstance(url_val, str) and url_val.strip():
        img_resp = _safe_get_response(url_val.strip(), stream=True, timeout=30, untrusted_hop=True)
        try:
            chunks: list[bytes] = []
            total = 0
            for chunk in img_resp.iter_content(chunk_size=65536):
                if chunk:
                    total += len(chunk)
                    if total > _MAX_IMAGE_DOWNLOAD_BYTES:
                        raise StudioHttpError(502, "Ảnh tải về vượt quá giới hạn 32 MB", "DOWNLOAD_TOO_LARGE")
                    chunks.append(chunk)
            ctype = img_resp.headers.get("content-type", "image/png").split(";", 1)[0].strip().lower()
            ext = ".jpg" if "jpeg" in ctype or "jpg" in ctype else ".png"
            return b"".join(chunks), ctype, ext
        finally:
            if hasattr(img_resp, "close"):
                img_resp.close()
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
    resp = _safe_post_response(
        endpoint,
        json_body={
            "model": str(cfg.get("model") or "tts-1"),
            "input": text,
            "voice": voice or (cfg.get("voices") or ["alloy"])[0],
            "speed": float(voice_rate or 1.0),
            "response_format": str(cfg.get("response_format") or "mp3"),
        },
        headers=headers,
        timeout=float(cfg.get("timeout_sec") or 60),
    )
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
    target_url = str(cfg.get("base_url") or cfg.get("submit_url") or "")
    headers = _build_custom_auth_headers(cfg, prof.get("_raw_secrets") or {})
    try:
        clean_url = _validate_outbound_url(target_url, untrusted_hop=False)
        resp = requests.head(
            clean_url,
            headers=headers,
            timeout=10,
            proxies=config.proxy,
            allow_redirects=False,
        )
        try:
            elapsed_ms = round((time.perf_counter() - started) * 1000)
            status = int(resp.status_code)
            reachable = not (300 <= status < 400) and status < 500
            return {
                "ok": reachable,
                "provider_id": provider_id,
                "latency_ms": elapsed_ms,
                "message": (
                    f"HTTP {status} (không cho phép chuyển hướng)"
                    if 300 <= status < 400
                    else (f"HTTP {status}" if reachable else f"Lỗi máy chủ HTTP {status}")
                ),
            }
        finally:
            if hasattr(resp, "close"):
                resp.close()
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
    from studio.backend.routers.settings import _EDITABLE_SECTIONS

    for sec_name, changes in parsed.items():
        getter = _EDITABLE_SECTIONS.get(sec_name)
        if getter is None or not isinstance(changes, dict):
            continue
        sec_obj = getter()
        for k, v in changes.items():
            if v is not None:
                sec_obj[k] = v


def purge_legacy_flowkit_providers() -> int:
    """Remove legacy flowkit profiles and reset timelines/projects referencing flowkit or useapi_flow to manual."""
    from studio.backend import project_store

    removed_ids: set[str] = set()
    now = time.time()
    with db.connect_db(write=True) as conn:
        rows = conn.execute("SELECT id FROM provider_profiles WHERE adapter = 'flowkit'").fetchall()
        removed_ids = {str(r["id"]) for r in rows}
        if removed_ids:
            conn.execute("DELETE FROM provider_profiles WHERE adapter = 'flowkit'")
        marker = conn.execute(
            "SELECT 1 FROM kv_documents WHERE namespace = 'settings' AND doc_key = 'flowkit_purged_v1'"
        ).fetchone()
        if not removed_ids and marker is not None:
            return 0

        stale_ids = removed_ids | {"useapi_flow"}
        tl_rows = conn.execute(
            "SELECT doc_key, payload_json FROM kv_documents WHERE namespace = 'timelines'"
        ).fetchall()
        for row in tl_rows:
            try:
                doc = json.loads(row["payload_json"])
            except ValueError:
                continue
            if isinstance(doc, dict) and str(doc.get("flow_generator") or "").strip().lower() in stale_ids:
                doc["flow_generator"] = "manual"
                conn.execute(
                    "UPDATE kv_documents SET payload_json = ?, updated_at = ? WHERE namespace = 'timelines' AND doc_key = ?",
                    (json.dumps(doc, ensure_ascii=False, separators=(",", ":")), now, str(row["doc_key"])),
                )
        conn.execute(
            """
            INSERT INTO kv_documents (namespace, doc_key, payload_json, updated_at)
            VALUES ('settings', 'flowkit_purged_v1', '1', ?)
            ON CONFLICT(namespace, doc_key) DO UPDATE SET updated_at = excluded.updated_at
            """,
            (now,),
        )

    stale_ids = removed_ids | {"useapi_flow"}
    proj_path = project_store._db_path()
    with project_store._db_lock(proj_path):
        store = project_store._read_locked(proj_path)
        raw_projects = store.get("projects")
        items = (
            raw_projects.values()
            if isinstance(raw_projects, dict)
            else (raw_projects if isinstance(raw_projects, list) else [])
        )
        changed = False
        for proj in items:
            if isinstance(proj, dict) and str(proj.get("default_video_generator") or "").strip().lower() in stale_ids:
                proj["default_video_generator"] = "manual"
                changed = True
        if changed:
            project_store._write_locked(proj_path, store)

    if removed_ids:
        clear_catalog_cache()
    return len(removed_ids)


def install_provider_registry() -> None:
    """Hydrate saved settings, purge legacy flowkit rows, and wrap upstream llm._generate_response and voice.tts once."""
    global _ORIGINAL_LLM_GENERATE, _ORIGINAL_VOICE_TTS
    hydrate_builtin_settings_into_config()
    purge_legacy_flowkit_providers()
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
