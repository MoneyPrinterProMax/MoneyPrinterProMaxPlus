"""Multi-key WaveSpeed AI Video module manager with AES-GCM storage and USD balance probing."""

from __future__ import annotations

import logging
import re
import threading
import time
import uuid
from typing import Any

import requests

from app.config import config
from app.services import material as material_service
from studio.backend import db, security
from studio.backend.errors import StudioHttpError

logger = logging.getLogger(__name__)

MODULE_ID = "wavespeed"
WAVESPEED_API_BASE = "https://api.wavespeed.ai/api/v3"
DEFAULT_I2V_MODEL = "wavespeed-ai/wan-2.2/i2v-5b-720p"
DEFAULT_T2V_MODEL = "alibaba/wan-3.0/text-to-video"
SAFE_MODEL_RE = re.compile(r"^[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+){1,3}$")
_SAFE_ACCOUNT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_KV_NAMESPACE = "modules"
_KV_DOC_KEY = "wavespeed"
_MAX_ACCOUNTS = 32
_VALID_DURATION_MODES = frozenset({"auto", "5", "8"})

I2V_MODEL_PRESETS: tuple[dict[str, str], ...] = (
    {
        "id": "wavespeed-ai/wan-2.2/i2v-5b-720p",
        "label": "Wan 2.2 5B 720p ($0.05/clip)",
        "price_hint": "$0.05 / clip 5s",
    },
    {
        "id": "wavespeed-ai/wan-2.2/i2v-480p-ultra-fast",
        "label": "Wan 2.2 480p Fast ($0.01/s)",
        "price_hint": "$0.05 / 5s · $0.08 / 8s",
    },
    {
        "id": "wavespeed-ai/wan-2.2/i2v-720p-ultra-fast",
        "label": "Wan 2.2 720p Fast ($0.02/s)",
        "price_hint": "$0.10 / 5s · $0.16 / 8s",
    },
    {
        "id": "vidu/q2-pro/image-to-video-fast",
        "label": "Vidu Q2 Pro Fast ($0.015/s)",
        "price_hint": "$0.08 / 5s · $0.12 / 8s",
    },
    {
        "id": "bytedance/seedance-v1.5-pro/image-to-video-fast",
        "label": "Seedance 1.5 Pro Fast ($0.02/s)",
        "price_hint": "$0.10 / 5s · $0.16 / 8s",
    },
    {
        "id": "kwaivgi/kling-v2.6-std/image-to-video",
        "label": "Kling 2.6 Std ($0.042/s)",
        "price_hint": "$0.21 / 5s",
    },
)

T2V_MODEL_PRESETS: tuple[dict[str, str], ...] = (
    {"id": "alibaba/wan-3.0/text-to-video", "label": "Wan 3.0 Text-to-Video"},
    {"id": "wavespeed-ai/wan-2.2/t2v-720p-ultra-fast", "label": "Wan 2.2 T2V 720p Fast"},
    {"id": "wavespeed-ai/wan-2.2/t2v-480p-ultra-fast", "label": "Wan 2.2 T2V 480p Fast"},
)

_STATE_LOCK = threading.RLock()


def _default_state() -> dict[str, Any]:
    return {
        "enabled": True,
        "i2v_model": DEFAULT_I2V_MODEL,
        "t2v_model": DEFAULT_T2V_MODEL,
        "default_duration_mode": "auto",
        "max_concurrency": 2,
        "migrated_legacy_keys": False,
        "accounts": [],
    }


def _mask_key(raw: str) -> str:
    clean = str(raw or "").strip()
    if not clean:
        return ""
    tail = clean[-4:] if len(clean) >= 4 else "*" * len(clean)
    return f"...{tail}"


def _decrypt_account_key(acc: dict[str, Any]) -> str:
    cipher = str(acc.get("api_key_enc") or "").strip()
    if not cipher:
        return ""
    try:
        return str(security.decrypt_secret(cipher) or "").strip()
    except Exception:
        return ""


def _legacy_keys_from_config() -> list[str]:
    raw = config.app.get("wavespeed_api_keys")
    items = raw if isinstance(raw, list) else ([raw] if isinstance(raw, str) else [])
    seen: set[str] = set()
    out: list[str] = []
    for item in items:
        clean = str(item or "").strip()
        if clean and clean not in seen:
            seen.add(clean)
            out.append(clean)
    return out


def _normalize_model(raw: Any, fallback: str) -> str:
    clean = str(raw or "").strip().strip("/")
    if clean and SAFE_MODEL_RE.match(clean):
        return clean
    return fallback


def _normalize_duration_mode(raw: Any) -> str:
    clean = str(raw or "auto").strip().lower()
    return clean if clean in _VALID_DURATION_MODES else "auto"


def _normalize_concurrency(raw: Any) -> int:
    try:
        val = int(raw)
    except (TypeError, ValueError):
        return 2
    return max(1, min(4, val))


def _sync_runtime_config(state: dict[str, Any]) -> None:
    config.app["wavespeed_i2v_model"] = _normalize_model(state.get("i2v_model"), DEFAULT_I2V_MODEL)
    config.app["wavespeed_text_to_video_model"] = _normalize_model(state.get("t2v_model"), DEFAULT_T2V_MODEL)
    accounts = list(state.get("accounts") or [])
    if accounts:
        if not state.get("enabled", True):
            config.app["wavespeed_api_keys"] = []
        else:
            ordered = sorted(accounts, key=lambda a: (0 if a.get("is_active") else 1))
            keys = [
                _decrypt_account_key(acc)
                for acc in ordered
                if not acc.get("credit_exhausted")
            ]
            config.app["wavespeed_api_keys"] = [k for k in keys if k]


def _persist_builtin_snapshot_best_effort() -> None:
    try:
        from studio.backend.routers.settings import persist_builtin_settings_snapshot

        persist_builtin_settings_snapshot()
    except Exception:
        pass


def _normalize_accounts_list(raw_accounts: Any) -> tuple[list[dict[str, Any]], bool]:
    changed = False
    out: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    active_seen = False
    for raw in raw_accounts if isinstance(raw_accounts, list) else []:
        if not isinstance(raw, dict):
            changed = True
            continue
        aid = str(raw.get("id") or "").strip()
        if not aid or not _SAFE_ACCOUNT_ID_RE.match(aid) or aid in seen_ids:
            aid = f"ws_{uuid.uuid4().hex[:8]}"
            changed = True
        seen_ids.add(aid)
        cipher = str(raw.get("api_key_enc") or "").strip()
        if not cipher:
            changed = True
            continue
        is_active = bool(raw.get("is_active"))
        if is_active:
            if active_seen:
                is_active = False
                changed = True
            else:
                active_seen = True
        bal_raw = raw.get("balance_usd")
        try:
            balance_usd = round(float(bal_raw), 6) if bal_raw is not None else None
        except (TypeError, ValueError):
            balance_usd = None
        out.append(
            {
                "id": aid,
                "label": str(raw.get("label") or aid).strip()[:80] or aid,
                "api_key_enc": cipher,
                "masked_key": str(raw.get("masked_key") or "****").strip()[:16],
                "is_active": is_active,
                "credit_exhausted": bool(raw.get("credit_exhausted", False)),
                "balance_usd": balance_usd,
                "currency": str(raw.get("currency") or "USD").strip()[:16] or "USD",
                "checked_at": float(raw.get("checked_at") or 0.0),
                "last_used_at": float(raw.get("last_used_at") or 0.0),
                "last_error": str(raw.get("last_error") or "").strip()[:240],
                "success_count": max(0, int(raw.get("success_count") or 0)),
                "fail_count": max(0, int(raw.get("fail_count") or 0)),
            }
        )
    if out and not active_seen:
        candidate = next((a for a in out if not a["credit_exhausted"]), out[0])
        candidate["is_active"] = True
        changed = True
    return out, changed


def _migrate_legacy_into_state(state: dict[str, Any]) -> bool:
    if state.get("migrated_legacy_keys"):
        return False
    state["migrated_legacy_keys"] = True
    if state.get("accounts"):
        return True
    legacy_keys = _legacy_keys_from_config()
    if not legacy_keys:
        return True
    migrated: list[dict[str, Any]] = []
    for idx, raw_key in enumerate(legacy_keys[:_MAX_ACCOUNTS]):
        migrated.append(
            {
                "id": f"ws_{uuid.uuid4().hex[:8]}",
                "label": "ws-main" if idx == 0 else f"ws-{idx + 1}",
                "api_key_enc": security.encrypt_secret(raw_key),
                "masked_key": _mask_key(raw_key),
                "is_active": idx == 0,
                "credit_exhausted": False,
                "balance_usd": None,
                "currency": "USD",
                "checked_at": 0.0,
                "last_used_at": 0.0,
                "last_error": "",
                "success_count": 0,
                "fail_count": 0,
            }
        )
    state["accounts"] = migrated
    legacy_i2v = str(config.app.get("wavespeed_i2v_model") or "").strip().strip("/")
    if legacy_i2v and SAFE_MODEL_RE.match(legacy_i2v):
        state["i2v_model"] = legacy_i2v
    legacy_t2v = str(config.app.get("wavespeed_text_to_video_model") or "").strip().strip("/")
    if legacy_t2v and SAFE_MODEL_RE.match(legacy_t2v):
        state["t2v_model"] = legacy_t2v
    return True


def _load_state() -> dict[str, Any]:
    with _STATE_LOCK:
        stored = db.kv_get(_KV_NAMESPACE, _KV_DOC_KEY)
        defaults = _default_state()
        if not isinstance(stored, dict):
            state = dict(defaults)
            _migrate_legacy_into_state(state)
            db.kv_set(_KV_NAMESPACE, _KV_DOC_KEY, state)
            return state

        state = dict(stored)
        changed = False
        for k, v in defaults.items():
            if k not in state:
                state[k] = v
                changed = True
        norm_i2v = _normalize_model(state.get("i2v_model"), DEFAULT_I2V_MODEL)
        if state.get("i2v_model") != norm_i2v:
            state["i2v_model"] = norm_i2v
            changed = True
        norm_t2v = _normalize_model(state.get("t2v_model"), DEFAULT_T2V_MODEL)
        if state.get("t2v_model") != norm_t2v:
            state["t2v_model"] = norm_t2v
            changed = True
        norm_dur = _normalize_duration_mode(state.get("default_duration_mode"))
        if state.get("default_duration_mode") != norm_dur:
            state["default_duration_mode"] = norm_dur
            changed = True
        norm_conc = _normalize_concurrency(state.get("max_concurrency"))
        if state.get("max_concurrency") != norm_conc:
            state["max_concurrency"] = norm_conc
            changed = True
        norm_accounts, acc_changed = _normalize_accounts_list(state.get("accounts"))
        state["accounts"] = norm_accounts
        if acc_changed:
            changed = True
        if _migrate_legacy_into_state(state):
            changed = True
        if changed:
            db.kv_set(_KV_NAMESPACE, _KV_DOC_KEY, state)
        return state


def install_wavespeed_module() -> None:
    """Initialize persisted WaveSpeed module state, migrate legacy keys, and sync runtime config."""
    with _STATE_LOCK:
        state = _load_state()
        _sync_runtime_config(state)


def _reset_for_tests() -> None:
    """No-op hook paired with test fixture DB resets to mirror muse2api_manager."""
    return None


def _summarize_account(acc: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": acc["id"],
        "label": acc["label"],
        "masked_key": acc["masked_key"],
        "is_active": bool(acc.get("is_active")),
        "credit_exhausted": bool(acc.get("credit_exhausted")),
        "balance_usd": acc.get("balance_usd"),
        "currency": str(acc.get("currency") or "USD"),
        "checked_at": float(acc.get("checked_at") or 0.0),
        "last_used_at": float(acc.get("last_used_at") or 0.0),
        "last_error": str(acc.get("last_error") or ""),
        "success_count": int(acc.get("success_count") or 0),
        "fail_count": int(acc.get("fail_count") or 0),
    }


def _compute_runtime_status(state: dict[str, Any]) -> dict[str, Any]:
    accounts = list(state.get("accounts") or [])
    legacy_keys = [] if accounts else _legacy_keys_from_config()
    enabled = bool(state.get("enabled", True))
    active = next((a for a in accounts if a.get("is_active")), accounts[0] if accounts else None)
    standby_usable = [a for a in accounts if a is not active and not a.get("credit_exhausted")]
    has_usable_account = any(not a.get("credit_exhausted") for a in accounts) or bool(legacy_keys)
    all_exhausted = bool(accounts) and not has_usable_account

    if not enabled:
        rt_state = "disabled"
        ready = False
    elif not accounts and not legacy_keys:
        rt_state = "awaiting_key"
        ready = False
    elif all_exhausted:
        rt_state = "credit_exhausted"
        ready = False
    else:
        rt_state = "ready"
        ready = True

    credit_msg = ""
    if all_exhausted and active:
        credit_msg = active.get("last_error") or f"Khóa '{active['label']}' đã hết số dư USD"

    return {
        "enabled": enabled,
        "state": rt_state,
        "ready": ready,
        "active": active,
        "standby_count": len(standby_usable),
        "all_exhausted": all_exhausted,
        "credit_msg": credit_msg,
        "legacy_count": len(legacy_keys),
    }


def get_module_status() -> dict[str, Any]:
    """Return full non-secret status, presets, model configuration, and masked accounts."""
    with _STATE_LOCK:
        state = _load_state()
        rt = _compute_runtime_status(state)
        active = rt["active"]
        return {
            "module_id": MODULE_ID,
            "enabled": rt["enabled"],
            "state": rt["state"],
            "ready": rt["ready"],
            "i2v_model": state["i2v_model"],
            "t2v_model": state["t2v_model"],
            "default_duration_mode": state["default_duration_mode"],
            "max_concurrency": int(state["max_concurrency"]),
            "i2v_presets": [dict(item) for item in I2V_MODEL_PRESETS],
            "t2v_presets": [dict(item) for item in T2V_MODEL_PRESETS],
            "active_account_id": active["id"] if active else "",
            "active_account_label": active["label"] if active else "",
            "active_balance_usd": active.get("balance_usd") if active else None,
            "standby_account_count": rt["standby_count"],
            "credit_exhausted": rt["all_exhausted"],
            "credit_message": rt["credit_msg"],
            "accounts": [_summarize_account(a) for a in state.get("accounts") or []],
        }


def get_bootstrap_summary() -> dict[str, Any]:
    """Return lightweight module summary for /api/studio/bootstrap."""
    with _STATE_LOCK:
        state = _load_state()
        rt = _compute_runtime_status(state)
        active = rt["active"]
        accounts = list(state.get("accounts") or [])
        return {
            "enabled": rt["enabled"],
            "state": rt["state"],
            "ready": rt["ready"],
            "i2v_model": state["i2v_model"],
            "account_count": len(accounts) if accounts else rt["legacy_count"],
            "active_account_label": active["label"] if active else "",
            "active_balance_usd": active.get("balance_usd") if active else None,
            "standby_account_count": rt["standby_count"],
            "credit_exhausted": rt["all_exhausted"],
        }


def is_ready() -> bool:
    """Return True when WaveSpeed module is enabled and has at least one usable key."""
    with _STATE_LOCK:
        state = _load_state()
        return bool(_compute_runtime_status(state)["ready"])


def unready_reason_vi() -> str:
    """Return user-facing Vietnamese explanation when WaveSpeed is unavailable."""
    with _STATE_LOCK:
        state = _load_state()
        rt = _compute_runtime_status(state)
        if not rt["enabled"]:
            return "Module WaveSpeed đang tắt trong Cài đặt -> Module"
        if rt["all_exhausted"]:
            return "Tất cả khóa WaveSpeed đã hết số dư USD - vui lòng nạp thêm hoặc thêm khóa mới"
        return "Module WaveSpeed chưa có khóa API trong Cài đặt -> Module"


def get_effective_i2v_model() -> str:
    with _STATE_LOCK:
        state = _load_state()
        override = str(config.app.get("wavespeed_i2v_model") or "").strip().strip("/")
        if override:
            if not SAFE_MODEL_RE.match(override):
                raise StudioHttpError(400, f"Tên model WaveSpeed không hợp lệ: '{override}'", "INVALID_GENERATOR")
            return override
        return _normalize_model(state.get("i2v_model"), DEFAULT_I2V_MODEL)


def get_default_duration_mode() -> str:
    with _STATE_LOCK:
        state = _load_state()
        return _normalize_duration_mode(state.get("default_duration_mode"))


def get_max_concurrency() -> int:
    with _STATE_LOCK:
        state = _load_state()
        return _normalize_concurrency(state.get("max_concurrency"))


def get_candidates_for_generation() -> list[tuple[str, str]]:
    """Return [(account_id, raw_key), ...] with active key first followed by standby keys."""
    with _STATE_LOCK:
        state = _load_state()
        if not state.get("enabled", True):
            return []
        accounts = list(state.get("accounts") or [])
        if not accounts:
            return [("", key) for key in _legacy_keys_from_config()]
        ordered = sorted(accounts, key=lambda a: (0 if a.get("is_active") else 1))
        out: list[tuple[str, str]] = []
        for acc in ordered:
            if acc.get("credit_exhausted"):
                continue
            raw_key = _decrypt_account_key(acc)
            if raw_key:
                out.append((acc["id"], raw_key))
        return out


def record_account_success(account_id: str) -> None:
    if not account_id:
        return
    with _STATE_LOCK:
        state = _load_state()
        accounts = list(state.get("accounts") or [])
        target = next((a for a in accounts if a["id"] == account_id), None)
        if not target:
            return
        target["success_count"] = int(target.get("success_count") or 0) + 1
        target["last_used_at"] = time.time()
        target["last_error"] = ""
        target["credit_exhausted"] = False
        db.kv_set(_KV_NAMESPACE, _KV_DOC_KEY, state)


def mark_account_exhausted_and_failover(account_id: str, error_msg: str) -> str | None:
    """Mark a key exhausted and promote the first non-exhausted standby key if available."""
    if not account_id:
        return None
    with _STATE_LOCK:
        state = _load_state()
        accounts = list(state.get("accounts") or [])
        target = next((a for a in accounts if a["id"] == account_id), None)
        if not target:
            return None
        target["credit_exhausted"] = True
        target["balance_usd"] = 0.0
        target["fail_count"] = int(target.get("fail_count") or 0) + 1
        target["last_error"] = str(error_msg or "").strip()[:200]
        target["checked_at"] = time.time()
        standby = next((a for a in accounts if a["id"] != account_id and not a.get("credit_exhausted")), None)
        if standby is not None:
            for acc in accounts:
                acc["is_active"] = acc["id"] == standby["id"]
        db.kv_set(_KV_NAMESPACE, _KV_DOC_KEY, state)
        _sync_runtime_config(state)
        return str(standby["label"] or standby["id"]) if standby else None


def patch_config(
    *,
    enabled: bool | None = None,
    i2v_model: str | None = None,
    t2v_model: str | None = None,
    default_duration_mode: str | None = None,
    max_concurrency: int | None = None,
) -> dict[str, Any]:
    """Update WaveSpeed module configuration cleanly and persist in SQLite KV."""
    with _STATE_LOCK:
        state = _load_state()
        if enabled is not None:
            state["enabled"] = bool(enabled)
        if i2v_model is not None:
            clean_i2v = str(i2v_model or "").strip().strip("/")
            if not SAFE_MODEL_RE.match(clean_i2v):
                raise StudioHttpError(
                    400,
                    f"Mã model I2V không hợp lệ: '{clean_i2v}'",
                    "INVALID_WAVESPEED_MODEL",
                )
            state["i2v_model"] = clean_i2v
        if t2v_model is not None:
            clean_t2v = str(t2v_model or "").strip().strip("/")
            if not SAFE_MODEL_RE.match(clean_t2v):
                raise StudioHttpError(
                    400,
                    f"Mã model T2V không hợp lệ: '{clean_t2v}'",
                    "INVALID_WAVESPEED_MODEL",
                )
            state["t2v_model"] = clean_t2v
        if default_duration_mode is not None:
            clean_dur = str(default_duration_mode or "").strip().lower()
            if clean_dur not in _VALID_DURATION_MODES:
                raise StudioHttpError(
                    400,
                    "Chế độ thời lượng phải là auto, 5 hoặc 8",
                    "INVALID_WAVESPEED_CONFIG",
                )
            state["default_duration_mode"] = clean_dur
        if max_concurrency is not None:
            if not isinstance(max_concurrency, int) or max_concurrency < 1 or max_concurrency > 4:
                raise StudioHttpError(
                    400,
                    "Số luồng song song phải từ 1 đến 4",
                    "INVALID_WAVESPEED_CONFIG",
                )
            state["max_concurrency"] = max_concurrency

        db.kv_set(_KV_NAMESPACE, _KV_DOC_KEY, state)
        _sync_runtime_config(state)
    return get_module_status()


def add_account(label: str, api_key: str, *, activate: bool | None = None) -> dict[str, Any]:
    """Encrypt and save a new WaveSpeed API key into multi-account store."""
    raw_key = str(api_key or "").strip()
    if len(raw_key) < 8 or len(raw_key) > 512 or any(ch.isspace() for ch in raw_key):
        raise StudioHttpError(
            400,
            "Khóa WaveSpeed không hợp lệ (8-512 ký tự, không khoảng trắng)",
            "INVALID_API_KEY",
        )

    with _STATE_LOCK:
        state = _load_state()
        accounts = list(state.get("accounts") or [])
        if len(accounts) >= _MAX_ACCOUNTS:
            raise StudioHttpError(400, "Đã đạt giới hạn 32 khóa WaveSpeed", "MAX_ACCOUNTS_REACHED")
        for existing in accounts:
            if _decrypt_account_key(existing) == raw_key:
                raise StudioHttpError(400, "Khóa API này đã tồn tại trong danh sách", "DUPLICATE_API_KEY")

        default_label = "ws-main" if not accounts else f"ws-{len(accounts) + 1}"
        clean_label = str(label or "").strip()[:80] or default_label
        all_exhausted = bool(accounts) and all(a.get("credit_exhausted") for a in accounts)
        make_active = (
            bool(activate)
            if activate is not None
            else (len(accounts) == 0 or all_exhausted)
        )
        if make_active:
            for existing in accounts:
                existing["is_active"] = False

        new_acc: dict[str, Any] = {
            "id": f"ws_{uuid.uuid4().hex[:8]}",
            "label": clean_label,
            "api_key_enc": security.encrypt_secret(raw_key),
            "masked_key": _mask_key(raw_key),
            "is_active": make_active,
            "credit_exhausted": False,
            "balance_usd": None,
            "currency": "USD",
            "checked_at": 0.0,
            "last_used_at": 0.0,
            "last_error": "",
            "success_count": 0,
            "fail_count": 0,
        }
        accounts.append(new_acc)
        state["accounts"] = accounts
        state["migrated_legacy_keys"] = True
        db.kv_set(_KV_NAMESPACE, _KV_DOC_KEY, state)
        _sync_runtime_config(state)
        return _summarize_account(new_acc)


def select_account(account_id: str) -> dict[str, Any]:
    clean_id = str(account_id or "").strip()
    if not _SAFE_ACCOUNT_ID_RE.match(clean_id):
        raise StudioHttpError(400, "Mã khóa WaveSpeed không hợp lệ", "INVALID_ACCOUNT_ID")
    with _STATE_LOCK:
        state = _load_state()
        accounts = list(state.get("accounts") or [])
        if not any(a["id"] == clean_id for a in accounts):
            raise StudioHttpError(404, "Không tìm thấy khóa WaveSpeed", "ACCOUNT_NOT_FOUND")
        for acc in accounts:
            acc["is_active"] = acc["id"] == clean_id
        db.kv_set(_KV_NAMESPACE, _KV_DOC_KEY, state)
        _sync_runtime_config(state)
    return get_module_status()


def delete_account(account_id: str) -> dict[str, str]:
    clean_id = str(account_id or "").strip()
    if not _SAFE_ACCOUNT_ID_RE.match(clean_id):
        raise StudioHttpError(400, "Mã khóa WaveSpeed không hợp lệ", "INVALID_ACCOUNT_ID")
    with _STATE_LOCK:
        state = _load_state()
        accounts = list(state.get("accounts") or [])
        idx = next((i for i, a in enumerate(accounts) if a["id"] == clean_id), -1)
        if idx < 0:
            raise StudioHttpError(404, "Không tìm thấy khóa WaveSpeed", "ACCOUNT_NOT_FOUND")
        removed = accounts.pop(idx)
        if removed.get("is_active") and accounts:
            nxt = next((a for a in accounts if not a.get("credit_exhausted")), accounts[0])
            nxt["is_active"] = True
        state["accounts"] = accounts
        state["migrated_legacy_keys"] = True
        db.kv_set(_KV_NAMESPACE, _KV_DOC_KEY, state)
        if not accounts:
            config.app["wavespeed_api_keys"] = []
            _persist_builtin_snapshot_best_effort()
        else:
            _sync_runtime_config(state)
    return {"deleted": clean_id}


def test_account(account_id: str = "") -> dict[str, Any]:
    """Verify WaveSpeed API key and query remaining USD balance via zero-cost GET /api/v3/balance."""
    clean_id = str(account_id or "").strip()
    if clean_id and not _SAFE_ACCOUNT_ID_RE.match(clean_id):
        raise StudioHttpError(400, "Mã khóa WaveSpeed không hợp lệ", "INVALID_ACCOUNT_ID")

    with _STATE_LOCK:
        state = _load_state()
        accounts = list(state.get("accounts") or [])
        if clean_id:
            target = next((a for a in accounts if a["id"] == clean_id), None)
        else:
            target = next((a for a in accounts if a.get("is_active")), accounts[0] if accounts else None)
        if not target:
            raise StudioHttpError(400, "Chưa có khóa WaveSpeed nào để kiểm tra", "GENERATOR_KEY_MISSING")
        target_id = target["id"]
        target_label = target["label"]
        raw_key = _decrypt_account_key(target)
        if not raw_key:
            raise StudioHttpError(500, "Không giải mã được khóa WaveSpeed đã lưu", "SECRET_DECRYPT_FAILED")

    def _redact(txt: str) -> str:
        return str(txt or "").replace(raw_key, "***") if raw_key else str(txt or "")

    t0 = time.monotonic()
    ok = False
    balance_usd: float | None = None
    currency = "USD"
    err_msg = ""
    msg_vi = ""

    try:
        resp = requests.get(
            f"{WAVESPEED_API_BASE}/balance",
            headers={"Authorization": f"Bearer {raw_key}"},
            proxies=config.proxy,
            verify=material_service._get_tls_verify(),
            timeout=(10, 15),
            allow_redirects=False,
        )
        http_status = int(getattr(resp, "status_code", 0) or 0)
        try:
            body = resp.json()
        except ValueError:
            body = None
        body_code = body.get("code") if isinstance(body, dict) else None
        if http_status == 200 and body_code == 200 and isinstance(body, dict):
            data = body.get("data") if isinstance(body.get("data"), dict) else body
            raw_bal = data.get("balance")
            if raw_bal is None:
                raw_bal = data.get("credits")
            try:
                balance_usd = round(float(raw_bal), 6) if raw_bal is not None else None
            except (TypeError, ValueError):
                balance_usd = None
            currency = str(data.get("currency") or "USD").strip()[:16] or "USD"
            ok = True
            if balance_usd is not None:
                msg_vi = f"Khóa '{target_label}' hoạt động tốt · Số dư ${balance_usd:.2f} {currency}"
            else:
                msg_vi = f"Khóa '{target_label}' hoạt động tốt"
        elif http_status in {401, 403} or body_code in {401, 403}:
            err_msg = "Khóa API không hợp lệ hoặc đã thu hồi"
            msg_vi = f"Khóa '{target_label}': {err_msg}"
        else:
            raw_err = (
                (body.get("message") or body.get("error"))
                if isinstance(body, dict)
                else getattr(resp, "text", "")[:160]
            )
            detail = _redact(str(raw_err or "")).strip() or f"HTTP {http_status}"
            err_msg = f"Lỗi kiểm tra ({http_status}): {detail}"
            msg_vi = err_msg
    except Exception as exc:
        err_msg = f"Lỗi kết nối WaveSpeed ({type(exc).__name__}): {_redact(str(exc))}"[:240]
        msg_vi = err_msg

    latency_ms = max(1, int(round((time.monotonic() - t0) * 1000)))
    now_ts = time.time()
    promoted_label: str | None = None

    with _STATE_LOCK:
        state = _load_state()
        accounts = list(state.get("accounts") or [])
        saved = next((a for a in accounts if a["id"] == target_id), None)
        if saved:
            saved["checked_at"] = now_ts
            saved["currency"] = currency
            if ok:
                saved["balance_usd"] = balance_usd
                saved["last_error"] = ""
                if balance_usd is not None and balance_usd <= 0.0:
                    saved["credit_exhausted"] = True
                    msg_vi = f"Khóa '{target_label}' đã hết số dư ($0.00 {currency})"
                    if saved.get("is_active"):
                        standby = next(
                            (a for a in accounts if a["id"] != target_id and not a.get("credit_exhausted")),
                            None,
                        )
                        if standby is not None:
                            for acc in accounts:
                                acc["is_active"] = acc["id"] == standby["id"]
                            promoted_label = str(standby["label"] or standby["id"])
                else:
                    saved["credit_exhausted"] = False
            else:
                saved["last_error"] = err_msg
            db.kv_set(_KV_NAMESPACE, _KV_DOC_KEY, state)
            _sync_runtime_config(state)

    if promoted_label:
        msg_vi = f"{msg_vi} - đã chuyển sang '{promoted_label}'"

    return {
        "ok": ok,
        "account_id": target_id,
        "latency_ms": latency_ms,
        "balance_usd": balance_usd,
        "currency": currency,
        "message": msg_vi,
        "status": get_module_status(),
    }
