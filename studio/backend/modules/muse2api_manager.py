"""Supervisor, 24h GitHub upstream checker, account cookie store, and loopback client for muse2api."""

from __future__ import annotations

import atexit
import base64
import collections
from datetime import datetime, timedelta, timezone
import io
import json
import logging
import mimetypes
import os
import re
import secrets
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import quote as url_quote, urlsplit
import uuid
import zipfile
from pathlib import Path
from typing import Any, NoReturn

import hashlib
import httpx
import ipaddress
import jmespath
import socket
from PIL import Image, UnidentifiedImageError

from app import paths
from studio.backend import cost_ledger, db, provider_registry, security, web_push
from studio.backend.errors import StudioHttpError
from studio.backend.modules import muse2api_tunnel

logger = logging.getLogger(__name__)

MODULE_ID = "muse2api"
UPSTREAM_REPO = "www222fff/muse2api"
DEFAULT_PINNED_COMMIT = "6450d10c433306e88cbd8954a8bb461096b338e6"
CHECK_INTERVAL_SECONDS = 24 * 3600
_QUOTA_COOLDOWN_FALLBACK_SEC = 7 * 86400.0
_MAX_RESETS_AT_HORIZON_SEC = 14 * 86400.0

MUSE2API_HOST = "127.0.0.1"
MUSE2API_PORT = 23264
MUSE2API_CDP_PORT = 23265
MUSE2API_BASE_URL = f"http://{MUSE2API_HOST}:{MUSE2API_PORT}"
VALID_EXECUTION_TARGETS = ("local", "worker", "external_api")
EXTENSION_SOURCE_DIR = Path(__file__).resolve().parents[2] / "extension" / "muse-bridge"

_KV_NAMESPACE = "modules"
_KV_DOC_KEY = "muse2api"
_REQUIRED_SESSION_COOKIES = ("hatch_sess", "hatch_native_auth_device")
_SHA_RE = re.compile(r"^[0-9a-f]{40}$")
_SAFE_ACCOUNT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
_MAX_EXTERNAL_MEDIA_BYTES = 256 * 1024 * 1024
_VALID_PROFILE_STATES = frozenset(
    {
        "provisioning",
        "logging_in",
        "needs_manual_action",
        "active",
        "busy",
        "quota_exhausted",
        "error",
    }
)
_SAFE_MEDIA_VIDEO_RE = re.compile(r"^vid_[0-9a-f]{16}\.(mp4|webm|mov)$", re.IGNORECASE)
_SAFE_MEDIA_IMAGE_RE = re.compile(r"^img_[0-9a-f]{16}\.(png|jpg|jpeg|webp)$", re.IGNORECASE)
_MUSE_THREAD_URL_RE = re.compile(r"^https://muse\.ai/thread/(?!new$)[A-Za-z0-9_-]+$", re.IGNORECASE)
_VERSION_RE = re.compile(r'^__version__\s*=\s*["\']([^"\']+)["\']', re.MULTILINE)
_MAX_ARCHIVE_BYTES = 25 * 1024 * 1024
_MAX_EXTRACTED_BYTES = 60 * 1024 * 1024
_MAX_ARCHIVE_FILES = 1000
_MAX_RESTART_FAILURES = 3
_MAX_COOKIE_RAW_CHARS = 65536
_MAX_COOKIE_BATCH_RAW_CHARS = 1048576
_MAX_COOKIES_PER_ACCOUNT = 64
_MAX_COOKIE_VALUE_CHARS = 8192
_MAX_ACCOUNTS = 128

_STATE_LOCK = threading.RLock()
_ACCOUNTS_LOCK = threading.RLock()
_PROC_LOCK = threading.RLock()
_LOGS_LOCK = threading.Lock()
_UPDATE_LOCK = threading.Lock()
_DAEMON_LOCK = threading.Lock()
_WORKER_SYNC_LOCK = threading.Lock()

_PROC: subprocess.Popen[str] | None = None
_LOG_LINES: collections.deque[str] = collections.deque(maxlen=150)
_DAEMON_THREAD: threading.Thread | None = None
_STOP_EVENT = threading.Event()
_RUNTIME_ERROR = ""
_RESTART_FAILURES = 0
_NEXT_RESTART_AT = 0.0
_CHROMIUM_CACHE: tuple[float, str, str] = (0.0, "", "")
_DRIVER_OVERRIDE = ""  # Test-only hook; production always runs "browser".
_ATEXIT_REGISTERED = False
_WORKER_RUNTIME_KEYS: tuple[str, str] | None = None
_WORKER_LAST_SYNC_SIG: str = ""


def _now() -> float:
    return time.time()


_MONTH_MAP = {
    "jan": 1,
    "january": 1,
    "feb": 2,
    "february": 2,
    "mar": 3,
    "march": 3,
    "apr": 4,
    "april": 4,
    "may": 5,
    "jun": 6,
    "june": 6,
    "jul": 7,
    "july": 7,
    "aug": 8,
    "august": 8,
    "sep": 9,
    "sept": 9,
    "september": 9,
    "oct": 10,
    "october": 10,
    "nov": 11,
    "november": 11,
    "dec": 12,
    "december": 12,
}
_WEEKDAY_MAP = {
    "mon": 0,
    "monday": 0,
    "tue": 1,
    "tues": 1,
    "tuesday": 1,
    "wed": 2,
    "wednesday": 2,
    "thu": 3,
    "thur": 3,
    "thurs": 3,
    "thursday": 3,
    "fri": 4,
    "friday": 4,
    "sat": 5,
    "saturday": 5,
    "sun": 6,
    "sunday": 6,
}


def _valid_reset_epoch(year: int, month: int, day: int) -> float | None:
    try:
        # Midnight US Pacific (08:00 UTC) avoids unlocking slightly ahead of reset.
        dt = datetime(year, month, day, 8, 0, 0, tzinfo=timezone.utc)
    except ValueError:
        return None
    return dt.timestamp()


def _parse_resets_at_epoch(resets_at: str, *, now_ts: float | None = None) -> float | None:
    clean = str(resets_at or "").strip()
    if not clean:
        return None
    now = _now() if now_ts is None else float(now_ts)
    now_dt = datetime.fromtimestamp(now, tz=timezone.utc)

    iso_m = re.search(r"\b(\d{4})-(\d{1,2})-(\d{1,2})\b", clean)
    if iso_m:
        ts = _valid_reset_epoch(int(iso_m.group(1)), int(iso_m.group(2)), int(iso_m.group(3)))
        if ts is not None and now < ts <= now + _MAX_RESETS_AT_HORIZON_SEC:
            return ts
        return None

    cjk_m = re.search(r"(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]", clean)
    if cjk_m:
        exp_year = int(cjk_m.group(1)) if cjk_m.group(1) else None
        month, day = int(cjk_m.group(2)), int(cjk_m.group(3))
        year = exp_year if exp_year is not None else now_dt.year
        ts = _valid_reset_epoch(year, month, day)
        if ts is None:
            return None
        if exp_year is None and ts <= now:
            ts = _valid_reset_epoch(year + 1, month, day)
        if ts is not None and now < ts <= now + _MAX_RESETS_AT_HORIZON_SEC:
            return ts
        return None

    tokens = [t for t in re.split(r"[^a-z0-9]+", clean.lower()) if t]
    month_val: int | None = None
    day_val: int | None = None
    year_val: int | None = None
    weekday_val: int | None = None
    for tok in tokens:
        if month_val is None and tok in _MONTH_MAP:
            month_val = _MONTH_MAP[tok]
            continue
        if year_val is None and len(tok) == 4 and tok.isdigit():
            y = int(tok)
            if 2020 <= y <= 2100:
                year_val = y
                continue
        if day_val is None:
            d_tok = re.sub(r"(?:st|nd|rd|th)$", "", tok)
            if d_tok.isdigit():
                d = int(d_tok)
                if 1 <= d <= 31:
                    day_val = d
                    continue
        if weekday_val is None and tok in _WEEKDAY_MAP:
            weekday_val = _WEEKDAY_MAP[tok]

    if month_val is not None and day_val is not None:
        year = year_val if year_val is not None else now_dt.year
        ts = _valid_reset_epoch(year, month_val, day_val)
        if ts is None:
            return None
        if year_val is None and ts <= now:
            ts = _valid_reset_epoch(year + 1, month_val, day_val)
        if ts is not None and now < ts <= now + _MAX_RESETS_AT_HORIZON_SEC:
            return ts
        return None

    if weekday_val is not None:
        delta = (weekday_val - now_dt.weekday()) % 7
        if delta == 0:
            delta = 7
        target_day = now_dt.date() + timedelta(days=delta)
        ts = datetime(
            target_day.year, target_day.month, target_day.day, 8, 0, 0, tzinfo=timezone.utc
        ).timestamp()
        if now < ts <= now + _MAX_RESETS_AT_HORIZON_SEC:
            return ts
    return None


def _compute_quota_cooldown_until(exhausted_at: float, resets_at: str = "") -> float:
    base = float(exhausted_at) if float(exhausted_at or 0.0) > 0.0 else _now()
    parsed = _parse_resets_at_epoch(resets_at, now_ts=base)
    if parsed is not None:
        return parsed
    return base + _QUOTA_COOLDOWN_FALLBACK_SEC


def _is_account_in_quota_cooldown(acc: dict[str, Any], *, now_ts: float | None = None) -> bool:
    now = _now() if now_ts is None else float(now_ts)
    q_ex = bool(acc.get("quota_exhausted")) or str(acc.get("profile_state") or "") == "quota_exhausted"
    if not q_ex:
        return False
    cd = float(acc.get("cooldown_until") or 0.0)
    return cd <= 0.0 or now < cd


def _expire_account_cooldown_unlocked(acc: dict[str, Any], *, now_ts: float | None = None) -> bool:
    now = _now() if now_ts is None else float(now_ts)
    cd = float(acc.get("cooldown_until") or 0.0)
    q_ex = (
        bool(acc.get("quota_exhausted"))
        or str(acc.get("profile_state") or "") == "quota_exhausted"
        or (str(acc.get("status") or "") == "cooling" and cd > 0.0)
    )
    if q_ex and cd > 0.0 and now >= cd:
        acc["quota_exhausted"] = False
        acc["quota_exhausted_at"] = 0.0
        acc["cooldown_until"] = 0.0
        acc["status"] = "active"
        if str(acc.get("profile_state") or "") == "quota_exhausted":
            acc["profile_state"] = "active"
        acc["last_error"] = ""
        return True
    return False


def _mark_account_quota_exhausted(
    acc: dict[str, Any], detail: str, *, now_ts: float | None = None
) -> None:
    now = _now() if now_ts is None else float(now_ts)
    prev_cd = float(acc.get("cooldown_until") or 0.0)
    prev_at = float(acc.get("quota_exhausted_at") or 0.0)
    q_at = prev_at if (prev_at > 0.0 and prev_cd > now) else now
    meta = acc.get("meta") if isinstance(acc.get("meta"), dict) else {}
    quota_raw = meta.get("quota") if isinstance(meta.get("quota"), dict) else {}
    resets_at = str(quota_raw.get("resets_at") or "").strip()
    acc["quota_exhausted"] = True
    acc["quota_exhausted_at"] = q_at
    acc["cooldown_until"] = _compute_quota_cooldown_until(q_at, resets_at)
    acc["profile_state"] = "quota_exhausted"
    acc["status"] = "cooling"
    acc["last_error"] = str(detail or "muse.ai account quota exhausted").strip()[:200]


def _module_root() -> Path:
    root = (paths.storage_root() / "modules" / MODULE_ID).resolve()
    root.mkdir(parents=True, exist_ok=True)
    if os.name != "nt":
        try:
            root.chmod(0o700)
        except OSError:
            pass
    return root


def _current_dir() -> Path:
    return _module_root() / "current"


def _previous_dir() -> Path:
    return _module_root() / "previous"


def _data_dir() -> Path:
    d = _module_root() / "data"
    d.mkdir(parents=True, exist_ok=True)
    if os.name != "nt":
        try:
            d.chmod(0o700)
        except OSError:
            pass
    return d


def _accounts_file() -> Path:
    return _data_dir() / "accounts.json"


def _browser_profile_dir(*, create: bool = True) -> Path:
    d = _data_dir() / "browser-profile"
    if create:
        d.mkdir(parents=True, exist_ok=True)
        if os.name != "nt":
            try:
                d.chmod(0o700)
            except OSError:
                pass
    return d


def _is_source_installed(directory: Path) -> bool:
    return (directory / "src" / "muse2api" / "app.py").is_file()


def _read_installed_version(directory: Path) -> str:
    init_file = directory / "src" / "muse2api" / "__init__.py"
    if not init_file.is_file():
        return ""
    try:
        m = _VERSION_RE.search(init_file.read_text(encoding="utf-8", errors="ignore"))
        return m.group(1).strip()[:32] if m else ""
    except OSError:
        return ""


def detect_chromium_path() -> str:
    """Locate Chrome/Chromium/Edge binary without booting a browser process (60s TTL cache)."""
    global _CHROMIUM_CACHE
    configured = os.environ.get("MUSE2API_CHROMIUM_PATH", "").strip()
    now_mono = time.monotonic()
    if now_mono < _CHROMIUM_CACHE[0] and _CHROMIUM_CACHE[1] == configured:
        return _CHROMIUM_CACHE[2]
    candidates: list[str] = [configured] if configured else []
    candidates.extend(
        [
            "chromium",
            "chromium-browser",
            "google-chrome",
            "google-chrome-stable",
            "microsoft-edge",
            "microsoft-edge-stable",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/usr/bin/google-chrome",
            "/usr/bin/microsoft-edge",
            "/snap/bin/chromium",
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        ]
    )
    if sys.platform == "win32":
        for env_key in ("ProgramFiles", "ProgramFiles(x86)", "LocalAppData"):
            base = os.environ.get(env_key, "").strip()
            if base:
                candidates.append(str(Path(base) / "Google" / "Chrome" / "Application" / "chrome.exe"))
                candidates.append(str(Path(base) / "Microsoft" / "Edge" / "Application" / "msedge.exe"))
                candidates.append(str(Path(base) / "Chromium" / "Application" / "chrome.exe"))

    resolved = ""
    for cand in candidates:
        if not cand:
            continue
        p = Path(cand)
        if p.is_file():
            resolved = str(p)
            break
        found = shutil.which(cand)
        if found:
            resolved = found
            break
    _CHROMIUM_CACHE = (now_mono + 60.0, configured, resolved)
    return resolved


def get_execution_target(state: dict[str, Any] | None = None) -> str:
    if os.environ.get("STUDIO_FORCE_LOCAL_MUSE2API", "").strip() == "1":
        return "local"
    env_raw = os.environ.get("MUSE2API_EXECUTION_TARGET", "").strip().lower()
    st = state if state is not None else _load_state()
    stored = str(st.get("execution_target") or "").strip().lower()
    if stored in VALID_EXECUTION_TARGETS:
        return stored
    return env_raw if env_raw in VALID_EXECUTION_TARGETS else "local"


def set_worker_runtime_keys(api_key: str, admin_key: str) -> None:
    """Temporarily bind Gateway-issued keys inside the local Worker process."""
    global _WORKER_RUNTIME_KEYS
    clean_api = str(api_key or "").strip()
    clean_admin = str(admin_key or "").strip()
    _WORKER_RUNTIME_KEYS = (clean_api, clean_admin) if (clean_api and clean_admin) else None


class _TunnelHttpClient:
    """Drop-in subset of httpx.Client routing loopback muse2api requests over Worker WebSocket."""

    def __init__(self, timeout: float = 30.0) -> None:
        self._timeout = float(timeout)

    def __enter__(self) -> _TunnelHttpClient:
        return self

    def __exit__(self, *_args: Any) -> None:
        return None

    @staticmethod
    def _to_path(url: str) -> str:
        text = str(url or "").strip()
        if text.startswith(MUSE2API_BASE_URL):
            return text[len(MUSE2API_BASE_URL) :] or "/"
        parsed = httpx.URL(text)
        return parsed.path or "/"

    def get(
        self,
        url: str,
        *,
        params: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
        timeout: float | None = None,
    ) -> httpx.Response:
        return muse2api_tunnel.hub.request_over_tunnel(
            "GET",
            self._to_path(url),
            params=params,
            headers=headers,
            timeout=self._timeout if timeout is None else float(timeout),
        )

    def post(
        self,
        url: str,
        *,
        json: Any = None,
        params: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
        timeout: float | None = None,
    ) -> httpx.Response:
        return muse2api_tunnel.hub.request_over_tunnel(
            "POST",
            self._to_path(url),
            params=params,
            headers=headers,
            json_body=json,
            timeout=self._timeout if timeout is None else float(timeout),
        )

    def patch(
        self,
        url: str,
        *,
        json: Any = None,
        params: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
        timeout: float | None = None,
    ) -> httpx.Response:
        return muse2api_tunnel.hub.request_over_tunnel(
            "PATCH",
            self._to_path(url),
            params=params,
            headers=headers,
            json_body=json,
            timeout=self._timeout if timeout is None else float(timeout),
        )

    def delete(
        self,
        url: str,
        *,
        params: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
        timeout: float | None = None,
    ) -> httpx.Response:
        return muse2api_tunnel.hub.request_over_tunnel(
            "DELETE",
            self._to_path(url),
            params=params,
            headers=headers,
            timeout=self._timeout if timeout is None else float(timeout),
        )


def _http_client(timeout: float, *, state: dict[str, Any] | None = None) -> Any:
    if get_execution_target(state) == "worker":
        return _TunnelHttpClient(timeout=timeout)
    return httpx.Client(timeout=timeout)


def _default_external_api_config() -> dict[str, Any]:
    return {
        "base_url": "",
        "api_key_enc": "",
        "video_model": "muse-video",
        "image_model": "muse-image",
        "chat_model": "muse-spark-1.3",
        "video_submit_path": "/v1/videos",
        "video_poll_path_template": "/v1/videos/{id}",
        "video_url_jmespath": "result.url || url || data[0].url || output.video_url",
        "image_submit_path": "/v1/images/generations",
        "image_poll_path_template": "/v1/images/generations/{id}",
        "image_url_jmespath": "result.data[0].url || data[0].url || url",
        "chat_path": "/v1/chat/completions",
        "headers_json": "",
        "max_concurrency": 2,
        "supports_end_frame": True,
    }


def _default_state() -> dict[str, Any]:
    return {
        "enabled": True,
        "execution_target": "",
        "check_interval_hours": 24,
        "installed_commit": "",
        "installed_version": "",
        "previous_commit": "",
        "latest_commit": "",
        "latest_commit_date": "",
        "latest_commit_message": "",
        "latest_tag": "",
        "github_etag": "",
        "last_checked_at": 0.0,
        "update_available": False,
        "last_notified_commit": "",
        "last_check_error": "",
        "quota_exhausted_account_id": "",
        "quota_exhausted_message": "",
        "quota_exhausted_at": 0.0,
        "last_notified_quota_key": "",
        "external_api": _default_external_api_config(),
        "api_key_enc": security.encrypt_secret(secrets.token_urlsafe(32)),
        "admin_key_enc": security.encrypt_secret(secrets.token_urlsafe(32)),
    }


def _load_state() -> dict[str, Any]:
    with _STATE_LOCK:
        stored = db.kv_get(_KV_NAMESPACE, _KV_DOC_KEY)
        if not isinstance(stored, dict):
            state = _default_state()
            db.kv_set(_KV_NAMESPACE, _KV_DOC_KEY, state)
            return dict(state)

        state = dict(stored)
        changed = False
        defaults = _default_state()
        for key, val in defaults.items():
            if key not in state:
                state[key] = dict(val) if isinstance(val, dict) else val
                changed = True
        if not isinstance(state.get("external_api"), dict):
            state["external_api"] = _default_external_api_config()
            changed = True
        else:
            ext_merged = dict(_default_external_api_config())
            ext_merged.update(state["external_api"])
            if ext_merged != state["external_api"]:
                state["external_api"] = ext_merged
                changed = True
        for key in ("api_key_enc", "admin_key_enc"):
            try:
                if not security.decrypt_secret(str(state.get(key) or "")):
                    raise ValueError("empty")
            except Exception:
                state[key] = security.encrypt_secret(secrets.token_urlsafe(32))
                changed = True
        computed_upd = _compute_update_available(
            str(state.get("installed_commit") or ""),
            str(state.get("latest_commit") or ""),
        )
        if bool(state.get("update_available", False)) != computed_upd:
            state["update_available"] = computed_upd
            changed = True
        if changed:
            db.kv_set(_KV_NAMESPACE, _KV_DOC_KEY, state)
        return state


def _save_state_updates(updates: dict[str, Any]) -> dict[str, Any]:
    with _STATE_LOCK:
        state = _load_state()
        state.update(updates)
        db.kv_set(_KV_NAMESPACE, _KV_DOC_KEY, state)
        return dict(state)


def _get_keys(state: dict[str, Any] | None = None) -> tuple[str, str]:
    st = state or _load_state()
    if _WORKER_RUNTIME_KEYS is not None and get_execution_target(st) == "local":
        return _WORKER_RUNTIME_KEYS
    api_key = security.decrypt_secret(str(st["api_key_enc"]))
    admin_key = security.decrypt_secret(str(st["admin_key_enc"]))
    return api_key, admin_key


def _append_log(line: str) -> None:
    clean = str(line or "").rstrip("\r\n")
    if not clean:
        return
    try:
        api_key, admin_key = _get_keys()
        for secret in (api_key, admin_key):
            if secret:
                clean = clean.replace(secret, "[REDACTED]")
    except Exception:
        pass
    clean = re.sub(
        r"(hatch_sess|hatch_native_auth_device|hatch_gw|hatch_vml)=[^;\s\"']+",
        r"\1=[REDACTED]",
        clean,
    )
    with _LOGS_LOCK:
        _LOG_LINES.append(clean[:400])


def _read_accounts_unlocked() -> list[dict[str, Any]]:
    path = _accounts_file()
    if not path.is_file():
        return []
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        return [dict(item) for item in raw if isinstance(item, dict)] if isinstance(raw, list) else []
    except (OSError, ValueError):
        return []


def _write_accounts_unlocked(accounts: list[dict[str, Any]]) -> None:
    path = _accounts_file()
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(accounts, ensure_ascii=False, indent=2)
    fd, tmp_name = tempfile.mkstemp(dir=path.parent, prefix=".accounts.", suffix=".tmp")
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(payload)
        if os.name != "nt":
            try:
                tmp_path.chmod(0o600)
            except OSError:
                pass
        tmp_path.replace(path)
    except BaseException:
        tmp_path.unlink(missing_ok=True)
        raise


def _parse_cookie_input(raw_cookies: Any) -> tuple[dict[str, str], dict[str, int]]:
    value = raw_cookies
    if isinstance(value, str):
        if len(value) > _MAX_COOKIE_RAW_CHARS:
            raise StudioHttpError(400, "Dữ liệu cookie vượt quá giới hạn 64 KB", "INVALID_COOKIES")
        trimmed = value.strip()
        if not trimmed:
            raise StudioHttpError(400, "Cookie không được để trống", "INVALID_COOKIES")
        if trimmed[0] in {"{", "["}:
            try:
                value = json.loads(trimmed)
            except ValueError as exc:
                raise StudioHttpError(400, f"JSON cookie không hợp lệ: {exc}", "INVALID_COOKIES") from exc

    if isinstance(value, (dict, list)) and len(value) > 256:
        raise StudioHttpError(400, "Danh sách cookie quá lớn (tối đa 256 mục)", "INVALID_COOKIES")

    cookies: dict[str, str] = {}
    expires: dict[str, int] = {}
    if isinstance(value, dict):
        for k, v in value.items():
            name = str(k or "").strip()
            val = str(v or "").strip()
            if name and val:
                cookies[name] = val
    elif isinstance(value, list):
        for idx, item in enumerate(value):
            if not isinstance(item, dict) or not item.get("name"):
                raise StudioHttpError(
                    400, f"Mục cookie thứ {idx + 1} thiếu 'name'", "INVALID_COOKIES"
                )
            name = str(item["name"]).strip()
            val = str(item.get("value") or "").strip()
            if not name or not val:
                continue
            cookies[name] = val
            exp = item.get("expirationDate") or item.get("expires")
            if exp is not None and exp != "":
                try:
                    expires[name] = int(float(exp))
                except (TypeError, ValueError) as exc:
                    raise StudioHttpError(
                        400, f"Hạn cookie thứ {idx + 1} không hợp lệ", "INVALID_COOKIES"
                    ) from exc
    elif isinstance(value, str):
        for part in value.split(";"):
            seg = part.strip()
            if "=" not in seg:
                continue
            name, _, val = seg.partition("=")
            clean_name = name.strip()
            clean_val = val.strip()
            if clean_name and clean_val:
                cookies[clean_name] = clean_val
    else:
        raise StudioHttpError(
            400,
            "Cookie phải là chuỗi Cookie header, JSON object hoặc mảng Cookie-Editor",
            "INVALID_COOKIES",
        )

    if not cookies:
        raise StudioHttpError(400, "Không tìm thấy cặp cookie hợp lệ nào", "INVALID_COOKIES")
    if len(cookies) > _MAX_COOKIES_PER_ACCOUNT:
        raise StudioHttpError(
            400, f"Tối đa {_MAX_COOKIES_PER_ACCOUNT} cookie mỗi tài khoản", "INVALID_COOKIES"
        )
    if any(len(k) > 128 or len(v) > _MAX_COOKIE_VALUE_CHARS for k, v in cookies.items()):
        raise StudioHttpError(400, "Giá trị cookie vượt quá giới hạn 8 KB", "INVALID_COOKIES")
    return cookies, expires


def _cookie_session_uuid(raw_sess: str) -> str:
    clean = str(raw_sess or "").strip()
    if "." not in clean:
        return ""
    prefix = clean.split(".", 1)[0].strip()
    return prefix if len(prefix) >= 16 else ""


def _has_pipe_account_prefix(line: str) -> bool:
    if "|" not in line:
        return False
    first_seg = line.split("|", 1)[0].strip()
    return bool(first_seg) and "=" not in first_seg and not first_seg.startswith(("{", "["))


def parse_cookie_account_entries(
    raw_cookies: Any,
    *,
    default_label: str = "",
) -> list[dict[str, Any]]:
    """Parse single cookies or multi-line `.txt` account exports (`email|pass|2fa|cookies`)."""
    clean_default = str(default_label or "").strip()[:80]
    default_email = clean_default.lower() if _EMAIL_RE.match(clean_default.lower()) else ""

    if isinstance(raw_cookies, (dict, list)):
        cookies, expires = _parse_cookie_input(raw_cookies)
        return [
            {
                "label": clean_default or "muse.ai",
                "email": default_email,
                "explicit_label": bool(clean_default),
                "cookies": cookies,
                "cookie_expires": expires,
            }
        ]

    if not isinstance(raw_cookies, str):
        raise StudioHttpError(
            400,
            "Cookie phải là chuỗi Cookie header, JSON object, mảng Cookie-Editor hoặc file .txt tài khoản",
            "INVALID_COOKIES",
        )

    value = raw_cookies.lstrip("\ufeff")
    if len(value) > _MAX_COOKIE_BATCH_RAW_CHARS:
        raise StudioHttpError(400, "Dữ liệu cookie vượt quá giới hạn 1 MB", "INVALID_COOKIES")
    trimmed = value.strip()
    if not trimmed:
        raise StudioHttpError(400, "Cookie không được để trống", "INVALID_COOKIES")
    if trimmed[0] in {"{", "["}:
        cookies, expires = _parse_cookie_input(trimmed)
        return [
            {
                "label": clean_default or "muse.ai",
                "email": default_email,
                "explicit_label": bool(clean_default),
                "cookies": cookies,
                "cookie_expires": expires,
            }
        ]

    lines = [
        ln.strip()
        for ln in trimmed.splitlines()
        if ln.strip() and not ln.lstrip().startswith("#")
    ]
    if (
        len(lines) > 1
        and not any(_has_pipe_account_prefix(ln) for ln in lines)
        and sum(1 for ln in lines if "hatch_sess=" in ln) <= 1
        and not any(ln[0] in "{[" for ln in lines)
    ):
        lines = ["; ".join(lines)]

    entries: list[dict[str, Any]] = []
    seen_dev: dict[str, int] = {}
    seen_sess: dict[str, int] = {}
    seen_email: dict[str, int] = {}

    for idx_line, raw_line in enumerate(lines, start=1):
        line = re.sub(r"^\d+\.\s+(?=[^=|\s]+\s*\|)", "", raw_line)
        cookie_part = line
        line_email = ""
        line_label = ""
        explicit_label = False

        if _has_pipe_account_prefix(line):
            parts = [p.strip() for p in line.split("|")]
            cookie_idx: int | None = None
            for idx in range(1, len(parts)):
                seg = parts[idx]
                if (
                    seg.startswith(("{", "["))
                    or "hatch_sess=" in seg
                    or (";" in seg and "=" in seg)
                    or (idx == len(parts) - 1 and "=" in seg)
                ):
                    cookie_idx = idx
                    break
            if cookie_idx is not None:
                cookie_part = "|".join(parts[cookie_idx:]).strip()
                first = parts[0].strip()
                if _EMAIL_RE.match(first.lower()):
                    line_email = first.lower()
                    line_label = first[:80]
                    explicit_label = True
                else:
                    line_label = first[:80]
                    explicit_label = bool(line_label)
                    line_email = next(
                        (
                            p.strip().lower()
                            for p in parts[1:cookie_idx]
                            if _EMAIL_RE.match(p.strip().lower())
                        ),
                        "",
                    )
        else:
            line_email = default_email if len(lines) == 1 else ""
            if clean_default:
                line_label = clean_default if len(lines) == 1 else f"{clean_default} #{idx_line}"[:80]
                explicit_label = True
            else:
                line_label = "muse.ai"
                explicit_label = False

        cookies, expires = _parse_cookie_input(cookie_part)
        entry = {
            "label": line_label or line_email or clean_default or "muse.ai",
            "email": line_email,
            "explicit_label": explicit_label,
            "cookies": cookies,
            "cookie_expires": expires,
        }
        dev = str(cookies.get("hatch_native_auth_device") or "").strip()
        sess = str(cookies.get("hatch_sess") or "").strip()
        sess_key = _cookie_session_uuid(sess) or sess

        dedup_idx: int | None = None
        if dev and dev in seen_dev:
            dedup_idx = seen_dev[dev]
        elif sess_key and sess_key in seen_sess:
            dedup_idx = seen_sess[sess_key]
        elif line_email and line_email in seen_email:
            dedup_idx = seen_email[line_email]

        if dedup_idx is not None:
            entries[dedup_idx] = entry
        else:
            dedup_idx = len(entries)
            entries.append(entry)
        if dev:
            seen_dev[dev] = dedup_idx
        if sess_key:
            seen_sess[sess_key] = dedup_idx
        if line_email:
            seen_email[line_email] = dedup_idx

    if len(entries) > _MAX_ACCOUNTS:
        raise StudioHttpError(
            400, f"Chỉ nhập tối đa {_MAX_ACCOUNTS} tài khoản mỗi lần", "MAX_ACCOUNTS_REACHED"
        )
    return entries


def _find_matching_cookie_account(
    accounts: list[dict[str, Any]],
    entry: dict[str, Any],
) -> dict[str, Any] | None:
    cookies = entry.get("cookies") if isinstance(entry.get("cookies"), dict) else {}
    dev = str(cookies.get("hatch_native_auth_device") or "").strip()
    sess = str(cookies.get("hatch_sess") or "").strip()
    sess_uuid = _cookie_session_uuid(sess)
    ig_did = str(cookies.get("ig_did") or "").strip()
    entry_email = str(entry.get("email") or "").strip().lower()

    cookie_accs = [acc for acc in accounts if not _is_pool_profile(acc)]
    if dev:
        match = next(
            (
                acc
                for acc in cookie_accs
                if isinstance(acc.get("cookies"), dict)
                and str(acc["cookies"].get("hatch_native_auth_device") or "").strip() == dev
            ),
            None,
        )
        if match is not None:
            return match
    if sess:
        for acc in cookie_accs:
            acc_cookies = acc.get("cookies") if isinstance(acc.get("cookies"), dict) else {}
            acc_sess = str(acc_cookies.get("hatch_sess") or "").strip()
            if not acc_sess:
                continue
            if acc_sess == sess or (sess_uuid and _cookie_session_uuid(acc_sess) == sess_uuid):
                return acc
    if ig_did:
        match = next(
            (
                acc
                for acc in cookie_accs
                if isinstance(acc.get("cookies"), dict)
                and str(acc["cookies"].get("ig_did") or "").strip() == ig_did
            ),
            None,
        )
        if match is not None:
            return match
    if entry_email:
        for acc in cookie_accs:
            acc_email = str(acc.get("email") or "").strip().lower()
            acc_label = str(acc.get("label") or "").strip().lower()
            acc_cookies = acc.get("cookies") if isinstance(acc.get("cookies"), dict) else {}
            if (
                acc_email == entry_email
                or acc_label == entry_email
                or any(str(k).strip().lower().startswith(f"{entry_email}|") for k in acc_cookies)
            ):
                return acc
    return None


def _is_forbidden_otp_ip(
    addr: ipaddress.IPv4Address | ipaddress.IPv6Address, *, allow_private: bool
) -> bool:
    if addr.is_link_local or addr.is_multicast or addr.is_unspecified:
        return True
    if addr.is_loopback or addr.is_private:
        if isinstance(addr, ipaddress.IPv4Address) and addr in ipaddress.ip_network("100.64.0.0/10"):
            return False
        return not allow_private
    return False


def validate_otp_target_url(raw_url: str) -> str:
    """Validate an OTP HTTP(S) endpoint against private/loopback SSRF targets."""
    cleaned = str(raw_url or "").strip()
    if not cleaned:
        raise StudioHttpError(400, "URL nhận OTP không được để trống", "INVALID_OTP_URL")
    if len(cleaned) > 2048:
        raise StudioHttpError(400, "URL nhận OTP quá dài", "INVALID_OTP_URL")
    try:
        parsed = urlsplit(cleaned)
    except ValueError as exc:
        raise StudioHttpError(400, f"URL nhận OTP không hợp lệ: {exc}", "INVALID_OTP_URL") from exc
    host = (parsed.hostname or "").strip().lower()
    if parsed.scheme.lower() not in {"http", "https"} or not host:
        raise StudioHttpError(
            400,
            "URL nhận OTP phải bắt đầu bằng http:// hoặc https://",
            "INVALID_OTP_URL",
        )
    allow_private = os.environ.get("STUDIO_ALLOW_PRIVATE_PROVIDERS", "").strip() == "1"
    if host == "localhost" and not allow_private:
        raise StudioHttpError(400, "URL nhận OTP không được trỏ tới localhost", "INVALID_OTP_URL")
    try:
        lit_ip = ipaddress.ip_address(host)
    except ValueError:
        lit_ip = None
    if lit_ip is not None:
        if _is_forbidden_otp_ip(lit_ip, allow_private=allow_private):
            raise StudioHttpError(
                400, "URL nhận OTP không được trỏ tới địa chỉ nội bộ", "INVALID_OTP_URL"
            )
        return cleaned
    port = parsed.port or (443 if parsed.scheme.lower() == "https" else 80)
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except socket.gaierror:
        return cleaned
    for info in infos:
        try:
            addr = ipaddress.ip_address(info[4][0])
        except ValueError:
            continue
        if _is_forbidden_otp_ip(addr, allow_private=allow_private):
            raise StudioHttpError(
                400, "URL nhận OTP không được trỏ tới địa chỉ nội bộ", "INVALID_OTP_URL"
            )
    return cleaned


def _extract_otp_host(otp_url: str) -> str:
    try:
        return (urlsplit(str(otp_url or "").strip()).hostname or "").lower()
    except ValueError:
        return ""


def _looks_like_cookie_payload(segment: str) -> bool:
    s = segment.strip()
    return bool(s) and ("=" in s or s.startswith(("{", "[")))


def parse_profile_account_lines(
    raw_lines: str, *, label_prefix: str = ""
) -> list[dict[str, Any]]:
    """Parse batch lines (`email | otp_url [| pin] [| cookies]` or `label | ...`) with SSRF validation."""
    raw = str(raw_lines or "").strip()
    if not raw:
        raise StudioHttpError(
            400, "Vui lòng nhập ít nhất 1 dòng `email | link OTP`", "EMPTY_ACCOUNTS"
        )
    prefix = str(label_prefix or "").strip()[:40]
    ordered_emails: list[str] = []
    by_email: dict[str, dict[str, Any]] = {}

    for line_no, raw_line in enumerate(raw.splitlines(), start=1):
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        line = re.sub(r"^\d+\.\s+", "", line)
        if "|" in line:
            first_pipe = [p.strip() for p in line.split("|", 2)]
            if _EMAIL_RE.match(first_pipe[0].lower()):
                parts = [p.strip() for p in line.split("|", 3)]
                raw_label = prefix
                raw_email, raw_otp_url = parts[0], parts[1]
                tail = parts[2:]
            else:
                parts = [p.strip() for p in line.split("|", 4)]
                if len(parts) < 3:
                    raise StudioHttpError(
                        400,
                        f"Dòng {line_no} sai định dạng; cần `email | link OTP` hoặc `nhãn | email | link OTP`",
                        "INVALID_ACCOUNT_LINE",
                    )
                raw_label, raw_email, raw_otp_url = parts[0], parts[1], parts[2]
                tail = parts[3:]
        else:
            parts = line.split()
            if len(parts) == 2:
                raw_label = prefix
                raw_email, raw_otp_url = parts[0], parts[1]
                tail = []
            elif len(parts) == 3:
                raw_label, raw_email, raw_otp_url = parts[0], parts[1], parts[2]
                tail = []
            else:
                raise StudioHttpError(
                    400,
                    f"Dòng {line_no} sai định dạng; cần `email | link OTP` hoặc `nhãn | email | link OTP`",
                    "INVALID_ACCOUNT_LINE",
                )

        otp_pin = ""
        raw_cookies = ""
        if len(tail) == 1:
            seg = tail[0]
            if seg:
                if _looks_like_cookie_payload(seg):
                    raw_cookies = seg
                else:
                    otp_pin = seg[:64]
        elif len(tail) == 2:
            otp_pin = tail[0][:64]
            raw_cookies = tail[1]

        cookies: dict[str, str] = {}
        cookie_expires: dict[str, int] = {}
        if raw_cookies:
            cookies, cookie_expires = _parse_cookie_input(raw_cookies)
            if not cookies.get("hatch_sess"):
                raise StudioHttpError(
                    400,
                    f"Dòng {line_no} thiếu cookie bắt buộc hatch_sess",
                    "INVALID_COOKIES",
                )

        clean_email = raw_email.strip().lower()
        if not _EMAIL_RE.match(clean_email):
            raise StudioHttpError(
                400, f"Dòng {line_no} có email không hợp lệ: {raw_email}", "INVALID_EMAIL"
            )
        clean_otp_url = validate_otp_target_url(raw_otp_url)
        clean_label = str(raw_label or prefix).strip()[:80]
        if clean_email not in by_email:
            ordered_emails.append(clean_email)
        by_email[clean_email] = {
            "label": clean_label,
            "email": clean_email,
            "otp_url": clean_otp_url,
            "otp_pin": otp_pin,
            "cookies": cookies,
            "cookie_expires": cookie_expires,
        }

    if not ordered_emails:
        raise StudioHttpError(400, "Không tìm thấy tài khoản hợp lệ nào", "EMPTY_ACCOUNTS")
    if len(ordered_emails) > _MAX_ACCOUNTS:
        raise StudioHttpError(
            400, f"Chỉ nhập tối đa {_MAX_ACCOUNTS} tài khoản mỗi lần", "MAX_ACCOUNTS_REACHED"
        )
    return [by_email[em] for em in ordered_emails]


def _public_external_api_config(state: dict[str, Any]) -> dict[str, Any]:
    defs = _default_external_api_config()
    raw = state.get("external_api") if isinstance(state.get("external_api"), dict) else {}
    return {
        "base_url": str(raw.get("base_url") or ""),
        "video_model": str(raw.get("video_model") or defs["video_model"]),
        "image_model": str(raw.get("image_model") or defs["image_model"]),
        "chat_model": str(raw.get("chat_model") or defs["chat_model"]),
        "video_submit_path": str(raw.get("video_submit_path") or defs["video_submit_path"]),
        "video_poll_path_template": str(raw.get("video_poll_path_template") if "video_poll_path_template" in raw else defs["video_poll_path_template"]),
        "video_url_jmespath": str(raw.get("video_url_jmespath") or defs["video_url_jmespath"]),
        "image_submit_path": str(raw.get("image_submit_path") or defs["image_submit_path"]),
        "image_poll_path_template": str(raw.get("image_poll_path_template") if "image_poll_path_template" in raw else defs["image_poll_path_template"]),
        "image_url_jmespath": str(raw.get("image_url_jmespath") or defs["image_url_jmespath"]),
        "chat_path": str(raw.get("chat_path") or defs["chat_path"]),
        "headers_json": str(raw.get("headers_json") or ""),
        "max_concurrency": max(1, min(4, int(raw.get("max_concurrency") or defs["max_concurrency"]))),
        "supports_end_frame": bool(raw.get("supports_end_frame", defs["supports_end_frame"])),
        "has_api_key": bool(str(raw.get("api_key_enc") or "").strip()),
    }


def _decrypted_external_api_config(state: dict[str, Any]) -> dict[str, Any]:
    pub = _public_external_api_config(state)
    raw = state.get("external_api") if isinstance(state.get("external_api"), dict) else {}
    api_key = ""
    enc = str(raw.get("api_key_enc") or "").strip()
    if enc:
        try:
            api_key = security.decrypt_secret(enc)
        except Exception:
            api_key = ""
    pub.pop("has_api_key", None)
    pub["api_key"] = api_key
    return pub


def _is_pool_profile(acc: dict[str, Any]) -> bool:
    return str(acc.get("auth_mode") or "cookie").strip().lower() == "companion_profile"


def _normalize_accounts_ordered(accounts: list[dict[str, Any]]) -> bool:
    """Keep all valid Muse accounts enabled in list order while expiring finished quota cooldowns."""
    now = _now()
    changed = False
    for acc in accounts:
        if _expire_account_cooldown_unlocked(acc, now_ts=now):
            changed = True
        if not bool(acc.get("enabled", False)):
            acc["enabled"] = True
            changed = True
    return changed


def _is_quota_error(status_code: int, code: str, message: str) -> bool:
    code_l = str(code or "").strip().lower()
    msg_l = str(message or "").strip().lower()
    if status_code == 429 or code_l == "upstream_quota_exhausted":
        return True
    return any(tok in msg_l for tok in ("quota", "rate limit", "limit reached"))


def _is_feature_unavailable_error(status_code: int, code: str, message: str) -> bool:
    code_l = str(code or "").strip().lower()
    msg_l = str(message or "").strip().lower()
    if code_l == "upstream_feature_unavailable":
        return True
    return any(
        tok in msg_l
        for tok in (
            "isn't available for your acc",
            "isn’t available for your acc",
            "is not available for your acc",
            "generation was blocked because video generation",
            "don't have access to video generation",
            "do not have access to video generation",
        )
    )


def _summarize_quota(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict) or not raw:
        return None
    used_pct = raw.get("weekly_used_pct")
    if used_pct is None:
        used_pct = raw.get("used_pct")
    if (
        used_pct is None
        and isinstance(raw.get("messages_used"), (int, float))
        and isinstance(raw.get("messages_limit"), (int, float))
        and float(raw["messages_limit"]) > 0
    ):
        used_pct = round(float(raw["messages_used"]) * 100.0 / float(raw["messages_limit"]), 1)
    pct_val = round(float(used_pct), 1) if isinstance(used_pct, (int, float)) else None
    raw_extra_pct = raw.get("extra_used_pct")
    extra_pct_val = (
        round(float(raw_extra_pct), 1) if isinstance(raw_extra_pct, (int, float)) else None
    )
    plan = str(raw.get("plan") or "").strip()[:40]
    resets_at = str(raw.get("resets_at") or "").strip()[:60]
    extra_left = str(raw.get("extra_left")).strip()[:40] if raw.get("extra_left") is not None else ""
    checked_at = float(raw.get("checked_at") or raw.get("fetched_at") or 0.0)
    found = (
        bool(raw.get("found"))
        or pct_val is not None
        or extra_pct_val is not None
        or bool(extra_left)
    )
    if not (found or plan or resets_at or extra_left or checked_at > 0):
        return None
    return {
        "plan": plan,
        "used_pct": pct_val,
        "resets_at": resets_at,
        "extra_used_pct": extra_pct_val,
        "extra_left": extra_left,
        "found": found,
        "checked_at": checked_at,
    }


def _summarize_account(
    acc: dict[str, Any],
    *,
    from_disk_cookies: dict[str, Any] | None = None,
    from_disk_expires: dict[str, Any] | None = None,
    from_disk_meta: dict[str, Any] | None = None,
    disk_acc: dict[str, Any] | None = None,
    state: dict[str, Any] | None = None,
) -> dict[str, Any]:
    d_acc = disk_acc if isinstance(disk_acc, dict) else acc
    auth_mode = str(acc.get("auth_mode") or d_acc.get("auth_mode") or "cookie").strip().lower()
    if auth_mode not in {"companion_profile", "cookie"}:
        auth_mode = "cookie"
    raw_cookies = from_disk_cookies if from_disk_cookies is not None else (acc.get("cookies") or {})
    if isinstance(raw_cookies, dict) and raw_cookies:
        cookie_keys = set(raw_cookies.keys())
    elif isinstance(acc.get("cookie_names"), list):
        cookie_keys = {str(k) for k in acc["cookie_names"] if k}
    else:
        cookie_keys = set()
    missing = (
        [name for name in _REQUIRED_SESSION_COOKIES if name not in cookie_keys]
        if auth_mode == "cookie"
        else []
    )
    raw_exp = from_disk_expires if from_disk_expires is not None else (acc.get("cookie_expires") or {})
    exp_vals = [
        int(v)
        for v in raw_exp.values()
        if isinstance(v, (int, float)) and int(v) > 0
    ] if isinstance(raw_exp, dict) else []
    fallback_exp = acc.get("earliest_expiry")
    earliest_expiry = (
        min(exp_vals)
        if exp_vals
        else (int(fallback_exp) if isinstance(fallback_exp, (int, float)) and int(fallback_exp) > 0 else None)
    )
    raw_quota = (
        (acc.get("meta") or {}).get("quota")
        if isinstance(acc.get("meta"), dict) and (acc.get("meta") or {}).get("quota")
        else (from_disk_meta or {}).get("quota")
        if isinstance(from_disk_meta, dict)
        else None
    )
    quota_info = _summarize_quota(raw_quota)
    acc_id = str(acc.get("id") or "")
    status_val = str(acc.get("status") or d_acc.get("status") or "active")
    is_enabled = bool(acc.get("enabled", d_acc.get("enabled", False)))
    cooldown_until = float(acc.get("cooldown_until") or d_acc.get("cooldown_until") or 0.0)
    quota_exhausted_at = float(
        acc.get("quota_exhausted_at") or d_acc.get("quota_exhausted_at") or 0.0
    )
    raw_last_error = acc.get("last_error")
    last_error = str(
        raw_last_error if raw_last_error is not None else (d_acc.get("last_error") or "")
    )
    profile_state = str(
        acc.get("profile_state")
        or d_acc.get("profile_state")
        or ("active" if auth_mode == "cookie" else "provisioning")
    ).strip()
    display_name = str(acc.get("display_name") or d_acc.get("display_name") or "").strip()
    email = str(acc.get("email") or d_acc.get("email") or "").strip()
    otp_host = str(acc.get("otp_host") or d_acc.get("otp_host") or "").strip()
    now = _now()
    raw_q_ex = (
        acc.get("quota_exhausted")
        if isinstance(acc.get("quota_exhausted"), bool)
        else bool(d_acc.get("quota_exhausted"))
    )
    quota_flag = bool(
        (auth_mode == "cookie" and state and str(state.get("quota_exhausted_account_id") or "") == acc_id)
        or profile_state == "quota_exhausted"
        or raw_q_ex
        or (
            status_val == "cooling"
            and (
                (cooldown_until - now) > 300.0
                or _is_quota_error(0, "", last_error)
            )
        )
    )
    if cooldown_until > 0.0 and now >= cooldown_until:
        quota_flag = False
        quota_exhausted_at = 0.0
        cooldown_until = 0.0
        if profile_state == "quota_exhausted":
            profile_state = "active"
        if status_val == "cooling":
            status_val = "active"
        if _is_quota_error(0, "", last_error):
            last_error = ""
    return {
        "id": acc_id,
        "label": str(d_acc.get("label") or acc.get("label") or ""),
        "enabled": is_enabled,
        "is_active": is_enabled and not quota_flag,
        "status": status_val,
        "auth_mode": auth_mode,
        "profile_state": profile_state,
        "display_name": display_name,
        "email": email,
        "otp_host": otp_host,
        "quota_exhausted": quota_flag,
        "quota_exhausted_at": quota_exhausted_at,
        "quota": quota_info,
        "cooldown_until": cooldown_until,
        "cookie_count": len(cookie_keys),
        "has_required_cookies": len(missing) == 0 or auth_mode == "companion_profile",
        "missing_cookies": missing,
        "earliest_expiry": earliest_expiry,
        "last_used_at": float(acc.get("last_used_at") or d_acc.get("last_used_at") or 0.0),
        "last_error": last_error,
        "success_count": int(acc.get("success_count") or d_acc.get("success_count") or 0),
        "fail_count": int(acc.get("fail_count") or d_acc.get("fail_count") or 0),
    }


def list_accounts_public(
    *,
    prefer_disk: bool = False,
    state: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    """Return masked account metadata (never exposing raw or partial cookie values)."""
    cur_state = state or _load_state()
    target = get_execution_target(cur_state)
    tunnel = muse2api_tunnel.hub.get_tunnel_snapshot() if target == "worker" else {"connected": False, "remote_info": {}}
    running = (
        bool(tunnel["connected"] and (tunnel.get("remote_info") or {}).get("running"))
        if target == "worker"
        else is_subprocess_running()
    )
    if not prefer_disk and running:
        try:
            _, admin_key = _get_keys(cur_state)
            with _http_client(5.0 if target == "worker" else 3.0, state=cur_state) as client:
                resp = client.get(
                    f"{MUSE2API_BASE_URL}/admin/accounts",
                    headers={"Authorization": f"Bearer {admin_key}"},
                )
            if resp.status_code == 200:
                data = resp.json().get("data") or []
                if isinstance(data, list):
                    with _ACCOUNTS_LOCK:
                        disk_by_id = {str(d.get("id") or ""): d for d in _read_accounts_unlocked()}
                    out: list[dict[str, Any]] = []
                    for item in data:
                        if not isinstance(item, dict):
                            continue
                        disk_acc = disk_by_id.get(str(item.get("id") or "")) or {}
                        out.append(
                            _summarize_account(
                                item,
                                from_disk_cookies=disk_acc.get("cookies"),
                                from_disk_expires=disk_acc.get("cookie_expires"),
                                from_disk_meta=disk_acc.get("meta"),
                                disk_acc=disk_acc,
                                state=cur_state,
                            )
                        )
                    return out
        except Exception:
            pass
    with _ACCOUNTS_LOCK:
        accounts = _read_accounts_unlocked()
        if _normalize_accounts_ordered(accounts):
            _write_accounts_unlocked(accounts)
        return [_summarize_account(acc, state=cur_state) for acc in accounts]


def _total_account_count() -> int:
    with _ACCOUNTS_LOCK:
        return len(_read_accounts_unlocked())


def _enabled_account_count(*, prefer_local: bool = False) -> int:
    with _ACCOUNTS_LOCK:
        accounts = _read_accounts_unlocked()
        if _normalize_accounts_ordered(accounts):
            _write_accounts_unlocked(accounts)
        return sum(
            1
            for acc in accounts
            if bool(acc.get("enabled", False)) and str(acc.get("status") or "active") != "invalid"
        )


def _account_summary_snapshot(state: dict[str, Any], *, prefer_disk: bool = False) -> dict[str, Any]:
    accounts = list_accounts_public(prefer_disk=prefer_disk, state=state)
    enabled_accounts = [
        a for a in accounts if a.get("enabled") and str(a.get("status") or "active") != "invalid"
    ]
    healthy = [
        a
        for a in enabled_accounts
        if not a.get("quota_exhausted")
        and a.get("profile_state") not in {"quota_exhausted", "needs_manual_action", "error"}
    ]
    active = (
        healthy[0]
        if healthy
        else (
            next((a for a in enabled_accounts if not a.get("quota_exhausted")), None)
            or (enabled_accounts[0] if enabled_accounts else None)
        )
    )
    active_id = str(active["id"]) if active else ""
    for a in accounts:
        a["is_active"] = bool(active_id and a["id"] == active_id and not a.get("quota_exhausted"))
    standby_count = max(0, len(healthy) - 1) if healthy else 0
    quota_exhausted = bool(enabled_accounts) and len(healthy) == 0 and any(
        bool(a.get("quota_exhausted")) for a in enabled_accounts
    )
    quota_msg = str(state.get("quota_exhausted_message") or "")
    if quota_exhausted and not quota_msg:
        first_ex = next((a for a in enabled_accounts if a.get("quota_exhausted")), None)
        if first_ex:
            quota_msg = str(first_ex.get("last_error") or "Tất cả tài khoản muse.ai đã hết quota")
    manual_action_count = sum(
        1 for a in accounts if a.get("enabled") and a.get("profile_state") == "needs_manual_action"
    )
    return {
        "accounts": accounts,
        "active_account_id": active_id,
        "active_account_label": (active["label"] or active["id"]) if active else "",
        "standby_account_count": standby_count,
        "manual_action_count": manual_action_count,
        "quota_exhausted": quota_exhausted,
        "quota_message": quota_msg if quota_exhausted else "",
    }


def get_pool_concurrency() -> int:
    """Return safe concurrent generation cap across healthy connected Muse profiles or external API (1..4)."""
    state = _load_state()
    if not state.get("enabled", True):
        return 1
    target = get_execution_target(state)
    if target == "external_api":
        ext_pub = _public_external_api_config(state)
        return max(1, min(4, int(ext_pub.get("max_concurrency") or 2)))
    if target != "worker":
        return 1
    tunnel = muse2api_tunnel.hub.get_tunnel_snapshot()
    if not tunnel["connected"] or not str(tunnel.get("worker_id") or "").startswith("cmp_"):
        return 1
    remote_info = tunnel.get("remote_info") or {}
    if isinstance(remote_info.get("pool_ready_count"), int):
        ready_cnt = int(remote_info["pool_ready_count"])
        if ready_cnt > 0:
            return max(1, min(4, ready_cnt))
    accounts = list_accounts_public(prefer_disk=True, state=state)
    usable = sum(
        1
        for a in accounts
        if a.get("enabled")
        and not a.get("quota_exhausted")
        and a.get("profile_state") in {"active", "busy", "provisioning", "logging_in"}
        and (a.get("auth_mode") == "companion_profile" or a.get("has_required_cookies"))
    )
    return max(1, min(4, usable))


def _pipe_reader(pipe: Any) -> None:
    try:
        for line in iter(pipe.readline, ""):
            if not line:
                break
            _append_log(line)
    except Exception:
        pass
    finally:
        try:
            pipe.close()
        except Exception:
            pass


def _is_proc_alive(proc: subprocess.Popen[str] | None) -> bool:
    return proc is not None and proc.poll() is None


def is_subprocess_running() -> bool:
    with _PROC_LOCK:
        return _is_proc_alive(_PROC)


def _healthz_ok(timeout: float = 1.5) -> bool:
    try:
        with httpx.Client(timeout=timeout) as client:
            resp = client.get(f"{MUSE2API_BASE_URL}/healthz")
            return resp.status_code == 200 and bool(resp.json().get("ok"))
    except Exception:
        return False


def _cleanup_orphan_chromium() -> None:
    """Kill lingering headless Chromium bound to muse2api's profile or CDP port on Linux."""
    profile_str = str(_browser_profile_dir(create=False))
    cdp_flag = f"--remote-debugging-port={MUSE2API_CDP_PORT}"
    if os.name == "nt" or not Path("/proc").is_dir():
        return
    for entry in Path("/proc").iterdir():
        if not entry.name.isdigit():
            continue
        try:
            raw = (entry / "cmdline").read_bytes()
        except OSError:
            continue
        if not raw:
            continue
        cmd = raw.replace(b"\x00", b" ").decode("utf-8", errors="ignore")
        if profile_str in cmd or cdp_flag in cmd:
            pid = int(entry.name)
            if pid != os.getpid():
                try:
                    os.kill(pid, signal.SIGTERM)
                except OSError:
                    pass


def stop_subprocess() -> None:
    """Gracefully stop muse2api subprocess and any child Chromium processes."""
    global _PROC
    with _PROC_LOCK:
        proc = _PROC
        _PROC = None
    if proc is None:
        return
    if proc.poll() is None:
        try:
            proc.terminate()
            proc.wait(timeout=6.0)
        except subprocess.TimeoutExpired:
            if os.name == "nt":
                try:
                    subprocess.run(
                        ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        timeout=5.0,
                        check=False,
                    )
                except Exception:
                    proc.kill()
            else:
                proc.kill()
            try:
                proc.wait(timeout=3.0)
            except Exception:
                pass
    _cleanup_orphan_chromium()
    _append_log("[manager] Stopped muse2api subprocess")


def _can_start_subprocess(state: dict[str, Any], *, allow_standby: bool = False) -> tuple[bool, str]:
    if not state.get("enabled", True):
        return False, "disabled"
    if not _is_source_installed(_current_dir()):
        return False, "not_installed"
    if _DRIVER_OVERRIDE == "mock":
        return True, ""
    if not detect_chromium_path():
        return False, "missing_chromium"
    if (allow_standby and _total_account_count() == 0) or (not allow_standby and _enabled_account_count() == 0):
        return False, "awaiting_account"
    return True, ""


def _build_subprocess_env(state: dict[str, Any]) -> dict[str, str]:
    api_key, admin_key = _get_keys(state)
    current_src = str(_current_dir() / "src")
    env = os.environ.copy()
    existing_pp = env.get("PYTHONPATH", "")
    env["PYTHONPATH"] = f"{current_src}{os.pathsep}{existing_pp}" if existing_pp else current_src
    env["MUSE2API_HOST"] = MUSE2API_HOST
    env["MUSE2API_PORT"] = str(MUSE2API_PORT)
    env["MUSE2API_CDP_PORT"] = str(MUSE2API_CDP_PORT)
    env["MUSE2API_DRIVER"] = _DRIVER_OVERRIDE or "browser"
    env["MUSE2API_DATA_DIR"] = str(_data_dir())
    env["MUSE2API_BROWSER_PROFILE_DIR"] = str(_browser_profile_dir())
    env["MUSE2API_API_KEY"] = api_key
    env["MUSE2API_ADMIN_KEY"] = admin_key
    env["MUSE2API_WARM_THREADS"] = "0"
    env["MUSE2API_ACCOUNT_MAX_CONCURRENCY"] = "1"
    env["MUSE2API_BROWSER_SITE_ISOLATION"] = "false"
    env["MUSE2API_MAX_FAILOVER"] = "0"
    env["MUSE2API_MEDIA_RETENTION_DAYS"] = "3"
    env["MUSE2API_REQUEST_LOG_RETENTION_DAYS"] = "7"
    env["PYTHONUNBUFFERED"] = "1"
    proxy_url = os.environ.get("MUSE2API_PROXY", "").strip()
    if proxy_url:
        env["MUSE2API_BROWSER_PROXY"] = proxy_url
        env["HTTP_PROXY"] = proxy_url
        env["HTTPS_PROXY"] = proxy_url
        existing_no_proxy = env.get("NO_PROXY", "").strip()
        env["NO_PROXY"] = f"127.0.0.1,localhost,{existing_no_proxy}".strip(",")
    chromium = detect_chromium_path()
    if chromium:
        env["MUSE2API_CHROMIUM_PATH"] = chromium
    return env


def start_subprocess(*, wait_healthy: bool = True, timeout: float = 20.0, allow_standby: bool = False) -> bool:
    """Spawn loopback muse2api uvicorn process if prerequisites are satisfied."""
    global _PROC, _RUNTIME_ERROR, _RESTART_FAILURES
    state = _load_state()
    can_start, reason = _can_start_subprocess(state, allow_standby=allow_standby)
    if not can_start:
        return False

    with _PROC_LOCK:
        if _is_proc_alive(_PROC):
            return True
        with _ACCOUNTS_LOCK:
            disk_accounts = _read_accounts_unlocked()
            if _normalize_accounts_ordered(disk_accounts):
                _write_accounts_unlocked(disk_accounts)
        _cleanup_orphan_chromium()
        cmd = [
            sys.executable,
            "-m",
            "uvicorn",
            "muse2api.app:create_app",
            "--factory",
            "--host",
            MUSE2API_HOST,
            "--port",
            str(MUSE2API_PORT),
            "--log-level",
            "info",
        ]
        env = _build_subprocess_env(state)
        kwargs: dict[str, Any] = {
            "cwd": str(_module_root()),
            "env": env,
            "stdout": subprocess.PIPE,
            "stderr": subprocess.STDOUT,
            "text": True,
            "encoding": "utf-8",
            "errors": "replace",
        }
        if os.name == "nt":
            kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        else:
            kwargs["start_new_session"] = True
        proc = subprocess.Popen(cmd, **kwargs)
        _PROC = proc
        if proc.stdout is not None:
            threading.Thread(
                target=_pipe_reader,
                args=(proc.stdout,),
                name="muse2api-logs",
                daemon=True,
            ).start()
        _append_log(f"[manager] Started muse2api PID={proc.pid} on {MUSE2API_BASE_URL}")

    if not wait_healthy:
        return True

    deadline = time.monotonic() + max(2.0, timeout)
    while time.monotonic() < deadline:
        if not _is_proc_alive(proc):
            _RUNTIME_ERROR = f"muse2api exited prematurely (code {proc.returncode})"
            stop_subprocess()
            return False
        if _healthz_ok(timeout=1.5):
            _RUNTIME_ERROR = ""
            _RESTART_FAILURES = 0
            return True
        time.sleep(0.35)

    _RUNTIME_ERROR = "muse2api /healthz timed out"
    stop_subprocess()
    return False


def reconcile_runtime(*, wait_healthy: bool = False) -> None:
    """Ensure subprocess matches enabled state and lazy-start conditions."""
    state = _load_state()
    target = get_execution_target(state)
    if target == "external_api":
        stop_subprocess()
        return
    if target == "worker":
        stop_subprocess()
        if muse2api_tunnel.hub.get_tunnel_snapshot()["connected"]:
            try:
                sync_worker_accounts_and_config(state=state, start_if_ready=bool(state.get("enabled", True)))
            except Exception as exc:
                logger.debug("Worker reconcile sync skipped: %s", exc)
        return
    can_start, _ = _can_start_subprocess(state)
    if not can_start:
        stop_subprocess()
        return
    if not is_subprocess_running():
        start_subprocess(wait_healthy=wait_healthy)


def _bootstrap_pinned_source_if_needed() -> None:
    """Fetch pinned source on boot/enable if enabled and source is missing."""
    if os.environ.get("PYTEST_CURRENT_TEST"):
        return
    state = _load_state()
    if get_execution_target(state) != "local":
        return
    if not state.get("enabled", True) or _is_source_installed(_current_dir()):
        return
    try:
        install_or_update_source(DEFAULT_PINNED_COMMIT)
    except Exception as exc:
        logger.warning("muse2api initial pinned fetch skipped: %s", exc)


def _sync_payload(
    state: dict[str, Any],
    *,
    start_if_ready: bool = True,
    allow_standby: bool = False,
    force_switch: bool = False,
) -> dict[str, Any]:
    api_key, admin_key = _get_keys(state)
    with _ACCOUNTS_LOCK:
        accounts = _read_accounts_unlocked()
        if _normalize_accounts_ordered(accounts):
            _write_accounts_unlocked(accounts)
    worker_accounts: list[dict[str, Any]] = []
    for raw in accounts:
        item = dict(raw)
        enc_otp = str(item.pop("otp_url_enc", "") or "").strip()
        if enc_otp:
            try:
                item["otp_url"] = security.decrypt_secret(enc_otp)
            except Exception:
                item["otp_url"] = ""
        enc_pin = str(item.pop("otp_pin_enc", "") or "").strip()
        if enc_pin:
            try:
                item["otp_pin"] = security.decrypt_secret(enc_pin)
            except Exception:
                item["otp_pin"] = ""
        worker_accounts.append(item)
    payload = {
        "enabled": bool(state.get("enabled", True)),
        "pinned_commit": str(state.get("installed_commit") or "") or DEFAULT_PINNED_COMMIT,
        "api_key": api_key,
        "admin_key": admin_key,
        "accounts": worker_accounts,
        "start_if_ready": bool(start_if_ready),
        "allow_standby": bool(allow_standby),
    }
    if force_switch:
        payload["force_switch"] = True
    return payload


def _accounts_sig(payload: dict[str, Any]) -> str:
    raw = json.dumps(payload, sort_keys=True, ensure_ascii=False, default=str).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def sync_worker_accounts_and_config(
    *,
    state: dict[str, Any] | None = None,
    start_if_ready: bool = True,
    allow_standby: bool = False,
    force: bool = True,
    force_switch: bool = False,
    timeout: float = 25.0,
) -> dict[str, Any]:
    """Push Gateway-encrypted keys, enabled flag, and canonical accounts to the connected Worker."""
    global _WORKER_LAST_SYNC_SIG
    with _WORKER_SYNC_LOCK:
        cur_state = state or _load_state()
        if get_execution_target(cur_state) != "worker":
            return {}
        snap_before = muse2api_tunnel.hub.get_tunnel_snapshot()
        if not snap_before["connected"]:
            raise StudioHttpError(503, unready_reason_vi("awaiting_worker"), "WORKER_OFFLINE")
        payload = _sync_payload(
            cur_state,
            start_if_ready=start_if_ready,
            allow_standby=allow_standby,
            force_switch=force_switch,
        )
        sig_payload = {k: v for k, v in payload.items() if k != "force_switch"}
        sig = f"{snap_before['session_id']}:{_accounts_sig(sig_payload)}"
        if not force and not force_switch and sig == _WORKER_LAST_SYNC_SIG:
            remote_info = dict(snap_before.get("remote_info") or {})
            if remote_info.get("running") or not start_if_ready:
                return remote_info

        try:
            resp = muse2api_tunnel.hub.request_over_tunnel(
                "POST",
                "/__worker__/sync",
                json_body=payload,
                timeout=timeout,
            )
        except httpx.HTTPError as exc:
            raise StudioHttpError(503, f"Không kết nối được Worker muse2api: {exc}", "WORKER_OFFLINE") from exc

        if resp.status_code >= 400:
            _, detail = _parse_upstream_error(resp)
            raise StudioHttpError(502, f"Worker đồng bộ muse2api thất bại: {detail[:180]}", "MUSE2API_UNAVAILABLE")

        data = resp.json() if resp.content else {}
        if not isinstance(data, dict):
            data = {}
        info = data.get("info") if isinstance(data.get("info"), dict) else {}
        snap = muse2api_tunnel.hub.get_tunnel_snapshot()
        if info and snap.get("connected"):
            # Keep gateway state synced with Worker's installed commit/version when available.
            updates: dict[str, Any] = {}
            w_commit = str(info.get("installed_commit") or "").strip()
            w_ver = str(info.get("installed_version") or "").strip()
            w_prev = str(info.get("previous_commit") or "").strip()
            if w_commit and w_commit != str(cur_state.get("installed_commit") or ""):
                updates["installed_commit"] = w_commit
                updates["update_available"] = _compute_update_available(
                    w_commit, str(cur_state.get("latest_commit") or "")
                )
            if w_ver and w_ver != str(cur_state.get("installed_version") or ""):
                updates["installed_version"] = w_ver
            if w_prev and w_prev != str(cur_state.get("previous_commit") or ""):
                updates["previous_commit"] = w_prev
            if updates:
                _save_state_updates(updates)
            with muse2api_tunnel.hub._lock:
                if muse2api_tunnel.hub._session is not None:
                    muse2api_tunnel.hub._session.remote_info.update(info)
                    muse2api_tunnel.hub._session.last_seen_at = time.time()
        _WORKER_LAST_SYNC_SIG = sig
        return info


def apply_worker_sync_payload(payload: dict[str, Any]) -> dict[str, Any]:
    """Worker-side handler for /__worker__/sync: persist Gateway config/accounts & start local runtime."""
    global _RUNTIME_ERROR, _RESTART_FAILURES
    set_worker_runtime_keys(str(payload.get("api_key") or ""), str(payload.get("admin_key") or ""))
    enabled = bool(payload.get("enabled", True))
    pinned_commit = str(payload.get("pinned_commit") or DEFAULT_PINNED_COMMIT).strip() or DEFAULT_PINNED_COMMIT
    raw_accounts = payload.get("accounts")
    accounts = [dict(a) for a in raw_accounts if isinstance(a, dict)] if isinstance(raw_accounts, list) else []
    _normalize_accounts_ordered(accounts)

    running_now = is_subprocess_running()
    with _ACCOUNTS_LOCK:
        old_accounts = _read_accounts_unlocked()
        old_hash = _accounts_sig({"accounts": old_accounts})
        new_hash = _accounts_sig({"accounts": accounts})
        _write_accounts_unlocked(accounts)

    _save_state_updates({"enabled": enabled})

    if not enabled:
        stop_subprocess()
        _RUNTIME_ERROR = ""
        return get_worker_runtime_info()

    if not _is_source_installed(_current_dir()) and not os.environ.get("PYTEST_CURRENT_TEST"):
        try:
            install_or_update_source(pinned_commit)
        except Exception as exc:
            _RUNTIME_ERROR = str(getattr(exc, "message", exc))[:200]
            return get_worker_runtime_info()

    if running_now and old_hash != new_hash:
        stop_subprocess()

    start_if_ready = bool(payload.get("start_if_ready", True))
    allow_standby = bool(payload.get("allow_standby", False))
    if start_if_ready and not is_subprocess_running():
        can_start, _ = _can_start_subprocess(_load_state(), allow_standby=allow_standby)
        if can_start:
            _RUNTIME_ERROR = ""
            _RESTART_FAILURES = 0
            start_subprocess(wait_healthy=True, timeout=25.0, allow_standby=allow_standby)
    return get_worker_runtime_info()


def get_worker_runtime_info() -> dict[str, Any]:
    """Compact runtime snapshot emitted by the Worker node to Gateway over the tunnel."""
    state = _load_state()
    cur_dir = _current_dir()
    prev_dir = _previous_dir()
    with _LOGS_LOCK:
        logs = list(_LOG_LINES)
    return {
        "source_installed": _is_source_installed(cur_dir),
        "has_previous_version": _is_source_installed(prev_dir),
        "installed_commit": str(state.get("installed_commit") or ""),
        "installed_version": str(state.get("installed_version") or _read_installed_version(cur_dir)),
        "previous_commit": str(state.get("previous_commit") or ""),
        "chromium_available": bool(detect_chromium_path()),
        "running": is_subprocess_running(),
        "runtime_error": _RUNTIME_ERROR,
        "logs": logs,
    }


def _on_worker_tunnel_connected(_session_id: str) -> None:
    try:
        state = _load_state()
        if get_execution_target(state) == "worker":
            sync_worker_accounts_and_config(
                state=state,
                start_if_ready=bool(state.get("enabled", True)),
                force=True,
                timeout=60.0,
            )
    except Exception as exc:
        logger.warning("Initial muse2api worker sync skipped: %s", exc)


def _merge_companion_profiles(incoming_profiles: list[dict[str, Any]]) -> bool:
    """Apply worker-reported companion_profile runtime states/cookies/display names to accounts.json."""
    by_id = {
        str(p.get("id") or "").strip(): p
        for p in incoming_profiles
        if isinstance(p, dict) and str(p.get("id") or "").strip()
    }
    if not by_id:
        return False
    now = _now()
    any_healthy = False
    changed = False
    with _ACCOUNTS_LOCK:
        accounts = _read_accounts_unlocked()
        for acc in accounts:
            _expire_account_cooldown_unlocked(acc, now_ts=now)
            aid = str(acc.get("id") or "").strip()
            upd = by_id.get(aid)
            if upd is None:
                if bool(acc.get("enabled")) and not _is_account_in_quota_cooldown(acc, now_ts=now):
                    any_healthy = True
                continue
            if not bool(acc.get("enabled")):
                acc["enabled"] = True
                changed = True
            pstate = str(upd.get("profile_state") or "").strip()
            if pstate in _VALID_PROFILE_STATES:
                acc["profile_state"] = pstate
                changed = True
            disp = str(upd.get("display_name") or "").strip()[:80]
            if disp:
                acc["display_name"] = disp
                cur_label = str(acc.get("label") or "").strip()
                email_val = str(acc.get("email") or "").strip()
                email_prefix = email_val.split("@")[0] if email_val else ""
                if not cur_label or cur_label in {email_val, email_prefix, "muse.ai"}:
                    acc["label"] = disp
                changed = True
            if isinstance(upd.get("cookies"), dict) and upd["cookies"]:
                acc["cookies"] = dict(upd["cookies"])
                changed = True
            if isinstance(upd.get("cookie_expires"), dict) and upd["cookie_expires"]:
                acc["cookie_expires"] = dict(upd["cookie_expires"])
                changed = True
            if isinstance(upd.get("quota"), dict) and upd["quota"]:
                meta = dict(acc.get("meta")) if isinstance(acc.get("meta"), dict) else {}
                meta["quota"] = dict(upd["quota"])
                meta["source"] = str(upd["quota"].get("source") or "companion")
                acc["meta"] = meta
                changed = True
            q_at = upd.get("quota_exhausted_at")
            cd_until = upd.get("cooldown_until")
            q_ex = upd.get("quota_exhausted")
            if isinstance(q_ex, bool):
                if q_ex:
                    acc["quota_exhausted"] = True
                    acc["status"] = "cooling"
                    if isinstance(q_at, (int, float)) and float(q_at) > 0:
                        acc["quota_exhausted_at"] = float(q_at)
                    elif not float(acc.get("quota_exhausted_at") or 0.0):
                        acc["quota_exhausted_at"] = now
                    if isinstance(cd_until, (int, float)) and float(cd_until) > 0:
                        acc["cooldown_until"] = float(cd_until)
                    else:
                        resets = str(
                            ((acc.get("meta") or {}).get("quota") or {}).get("resets_at") or ""
                        )
                        acc["cooldown_until"] = _compute_quota_cooldown_until(
                            float(acc["quota_exhausted_at"]), resets
                        )
                else:
                    acc["quota_exhausted"] = False
                    acc["quota_exhausted_at"] = 0.0
                    acc["cooldown_until"] = 0.0
                    acc["status"] = "active"
                changed = True
            if "last_error" in upd:
                acc["last_error"] = str(upd.get("last_error") or "")[:240]
                changed = True
            if bool(acc.get("enabled")) and not _is_account_in_quota_cooldown(acc, now_ts=now):
                any_healthy = True
        if changed:
            _write_accounts_unlocked(accounts)
    if any_healthy:
        _clear_quota_exhausted()
    return changed


def _on_worker_companion_profiles(_session_id: str, frame: dict[str, Any]) -> dict[str, Any]:
    """Handle push sync_companion_profiles frames from the desktop Muse worker."""
    try:
        raw_profiles = frame.get("profiles")
        plist = raw_profiles if isinstance(raw_profiles, list) else []
        _merge_companion_profiles(plist)
        info = frame.get("info")
        if isinstance(info, dict) and info:
            with muse2api_tunnel.hub._lock:
                if muse2api_tunnel.hub._session is not None:
                    muse2api_tunnel.hub._session.remote_info.update(info)
                    muse2api_tunnel.hub._session.last_seen_at = time.time()
        return {"ok": True}
    except Exception as exc:
        logger.warning("Companion profile sync failed: %s", exc)
        return {"ok": False, "error": str(exc)[:200]}


def _on_worker_browser_account(_session_id: str, frame: dict[str, Any]) -> dict[str, Any]:
    """Auto-upsert browser-sourced muse.ai cookies pushed by the MV3 extension over the tunnel."""
    try:
        label = str(frame.get("label") or "Browser Extension").strip()[:80]
        cookies = frame.get("cookies")
        cookie_expires = frame.get("cookie_expires")
        activate = bool(frame.get("activate", True))
        account = upsert_browser_account(
            label,
            cookies,
            cookie_expires,
            activate=activate,
        )
        return {"ok": True, "account": account}
    except StudioHttpError as exc:
        return {"ok": False, "code": exc.code, "error": exc.message}
    except Exception as exc:
        logger.warning("Browser extension account sync failed: %s", exc)
        return {"ok": False, "error": str(exc)[:200]}


def purge_local_browser_artifacts() -> dict[str, bool]:
    """Remove leftover local muse2api Chromium profile and cloned upstream sources while keeping accounts."""
    global _RUNTIME_ERROR, _RESTART_FAILURES
    stop_subprocess()
    _cleanup_orphan_chromium()
    removed_profile = False
    removed_source = False
    root = _module_root()
    for target, is_profile in (
        (_browser_profile_dir(create=False), True),
        (_current_dir(), False),
        (_previous_dir(), False),
    ):
        if target.exists():
            shutil.rmtree(target, ignore_errors=True)
            if not target.exists():
                if is_profile:
                    removed_profile = True
                else:
                    removed_source = True
    for pattern in (".staging-*", ".swap-*"):
        for leftover in root.glob(pattern):
            shutil.rmtree(leftover, ignore_errors=True)
    _RUNTIME_ERROR = ""
    _RESTART_FAILURES = 0
    state = _load_state()
    updates: dict[str, Any] = {}
    for key in ("installed_commit", "installed_version", "previous_commit"):
        if state.get(key):
            updates[key] = ""
    if updates:
        updates["update_available"] = _compute_update_available(
            "", str(state.get("latest_commit") or "")
        )
        _save_state_updates(updates)
    return {"removed_profile": removed_profile, "removed_source": removed_source}


def _resolve_runtime_state(
    state: dict[str, Any],
    *,
    chromium_ok: bool | None = None,
    enabled_accounts: int | None = None,
    running: bool | None = None,
    source_installed: bool | None = None,
    execution_target: str | None = None,
    worker_connected: bool | None = None,
    runtime_error: str | None = None,
) -> str:
    if not state.get("enabled", True):
        return "disabled"
    target = execution_target or get_execution_target(state)
    if target == "external_api":
        ext = state.get("external_api") if isinstance(state.get("external_api"), dict) else {}
        return "running" if str(ext.get("base_url") or "").strip() else "awaiting_account"
    acct_count = _enabled_account_count(prefer_local=(target == "worker")) if enabled_accounts is None else enabled_accounts
    if target == "worker":
        w_conn = muse2api_tunnel.hub.get_tunnel_snapshot()["connected"] if worker_connected is None else worker_connected
        if acct_count == 0:
            return "awaiting_account"
        if not w_conn:
            return "awaiting_worker"
        err = _RUNTIME_ERROR if runtime_error is None else runtime_error
        if err:
            return "degraded"
        if running:
            return "running"
        if not source_installed:
            return "not_installed"
        if _DRIVER_OVERRIDE != "mock" and not chromium_ok:
            return "missing_chromium"
        return "starting"
    err = _RUNTIME_ERROR if runtime_error is None else runtime_error
    if err:
        return "degraded"
    if is_subprocess_running() if running is None else running:
        return "running"
    if not (_is_source_installed(_current_dir()) if source_installed is None else source_installed):
        return "not_installed"
    if _DRIVER_OVERRIDE != "mock":
        if not (bool(detect_chromium_path()) if chromium_ok is None else chromium_ok):
            return "missing_chromium"
        if acct_count == 0:
            return "awaiting_account"
    return "starting" if _RESTART_FAILURES == 0 else "degraded"


def _compute_update_available(installed_commit: str, latest_commit: str) -> bool:
    if not latest_commit:
        return False
    baseline = installed_commit or DEFAULT_PINNED_COMMIT
    return latest_commit != baseline


def check_upstream_update(*, force: bool = False) -> dict[str, Any]:
    """Check GitHub www222fff/muse2api main commit SHA (once per 24h via ETag 304) and alert."""
    state = _load_state()
    now = _now()
    if not force and state.get("last_checked_at", 0.0) > 0 and (now - float(state["last_checked_at"])) < CHECK_INTERVAL_SECONDS:
        return get_module_status()

    headers = {
        "Accept": "application/vnd.github+json",
        "User-Agent": "MPPMP/1.0",
    }
    etag = str(state.get("github_etag") or "").strip()
    if etag and not force:
        headers["If-None-Match"] = etag

    url = f"https://api.github.com/repos/{UPSTREAM_REPO}/commits/main"
    try:
        with httpx.Client(timeout=10.0, follow_redirects=False) as client:
            resp = client.get(url, headers=headers)
            if resp.status_code == 304:
                _save_state_updates({"last_checked_at": now, "last_check_error": ""})
                return get_module_status()
            if resp.status_code >= 400:
                _save_state_updates(
                    {
                        "last_checked_at": now,
                        "last_check_error": f"GitHub HTTP {resp.status_code}",
                    }
                )
                return get_module_status()
            payload = resp.json()
            sha = str(payload.get("sha") or "").strip().lower()
            if not _SHA_RE.match(sha):
                raise ValueError("Invalid commit SHA from GitHub API")
            commit_obj = payload.get("commit") or {}
            committer = commit_obj.get("committer") or commit_obj.get("author") or {}
            commit_date = str(committer.get("date") or "")[:40]
            raw_msg = str(commit_obj.get("message") or "").splitlines()[0] if commit_obj.get("message") else ""
            commit_msg = raw_msg.strip()[:160]
            new_etag = str(resp.headers.get("etag") or "").strip()[:120]

            latest_tag = str(state.get("latest_tag") or "")
            try:
                tag_resp = client.get(
                    f"https://api.github.com/repos/{UPSTREAM_REPO}/tags?per_page=5",
                    headers={"Accept": "application/vnd.github+json", "User-Agent": "MPPMP/1.0"},
                )
                if tag_resp.status_code == 200:
                    tags = tag_resp.json()
                    if isinstance(tags, list) and tags and isinstance(tags[0], dict):
                        latest_tag = str(tags[0].get("name") or "")[:40]
            except Exception:
                pass
    except Exception as exc:
        logger.warning("muse2api upstream check failed: %s", exc)
        _save_state_updates({"last_checked_at": now, "last_check_error": str(exc)[:180]})
        return get_module_status()

    installed_commit = str(state.get("installed_commit") or "")
    update_available = _compute_update_available(installed_commit, sha)
    should_notify = (
        update_available
        and bool(state.get("enabled", True))
        and sha != str(state.get("last_notified_commit") or "")
    )
    updates: dict[str, Any] = {
        "latest_commit": sha,
        "latest_commit_date": commit_date,
        "latest_commit_message": commit_msg,
        "latest_tag": latest_tag,
        "github_etag": new_etag,
        "last_checked_at": now,
        "update_available": update_available,
        "last_check_error": "",
    }
    if should_notify:
        updates["last_notified_commit"] = sha
    _save_state_updates(updates)

    if should_notify:
        try:
            web_push.notify_action_event_async(
                "module_update",
                title="muse2api có bản cập nhật mới",
                body=f"Commit {sha[:7]}: {commit_msg[:80]}",
                url="/?tab=settings",
                tag=f"muse2api-update-{sha[:7]}",
            )
        except Exception:
            pass
    return get_module_status()


def _safe_extract_github_zip(archive_bytes: bytes, dest_dir: Path) -> None:
    if len(archive_bytes) > _MAX_ARCHIVE_BYTES:
        raise StudioHttpError(502, "Archive muse2api vượt giới hạn 25 MB", "INVALID_ARCHIVE")
    dest_dir.mkdir(parents=True, exist_ok=True)
    dest_root = dest_dir.resolve()
    total_size = 0

    with zipfile.ZipFile(io.BytesIO(archive_bytes)) as zf:
        infos = zf.infolist()
        if len(infos) > _MAX_ARCHIVE_FILES:
            raise StudioHttpError(502, "Archive muse2api có quá nhiều tệp", "INVALID_ARCHIVE")

        top_prefixes = {
            info.filename.split("/", 1)[0]
            for info in infos
            if info.filename and not info.filename.startswith("/")
        }
        strip_prefix = next(iter(top_prefixes)) + "/" if len(top_prefixes) == 1 else ""

        for info in infos:
            mode = (info.external_attr >> 16) & 0o170000
            if mode == 0o120000:
                raise StudioHttpError(502, "Archive chứa symlink không hợp lệ", "INVALID_ARCHIVE")

            raw_name = info.filename.replace("\\", "/")
            if raw_name.startswith("/") or ".." in Path(raw_name).parts:
                raise StudioHttpError(502, "Archive chứa đường dẫn Zip-Slip", "INVALID_ARCHIVE")

            rel = raw_name[len(strip_prefix) :] if strip_prefix and raw_name.startswith(strip_prefix) else raw_name
            rel = rel.lstrip("/")
            if not rel:
                continue
            target = (dest_root / rel).resolve()
            if not target.is_relative_to(dest_root):
                raise StudioHttpError(502, "Archive vượt phạm vi thư mục đích", "INVALID_ARCHIVE")
            if info.is_dir():
                target.mkdir(parents=True, exist_ok=True)
                continue

            total_size += int(info.file_size or 0)
            if total_size > _MAX_EXTRACTED_BYTES:
                raise StudioHttpError(502, "Dung lượng giải nén vượt giới hạn", "INVALID_ARCHIVE")
            target.parent.mkdir(parents=True, exist_ok=True)
            with zf.open(info, "r") as src, target.open("wb") as out:
                shutil.copyfileobj(src, out, length=65536)


def _download_github_zipball(sha: str) -> bytes:
    zip_url = f"https://codeload.github.com/{UPSTREAM_REPO}/zip/{sha}"
    buf = io.BytesIO()
    with httpx.Client(timeout=30.0, follow_redirects=True) as client:
        with client.stream(
            "GET",
            zip_url,
            headers={"User-Agent": "MPPMP/1.0"},
        ) as resp:
            if resp.status_code >= 400:
                raise StudioHttpError(
                    502, f"Tải mã nguồn muse2api thất bại (HTTP {resp.status_code})", "UPSTREAM_DOWNLOAD_FAILED"
                )
            for chunk in resp.iter_bytes(65536):
                if buf.tell() + len(chunk) > _MAX_ARCHIVE_BYTES:
                    raise StudioHttpError(502, "Archive muse2api vượt giới hạn 25 MB", "INVALID_ARCHIVE")
                buf.write(chunk)
    return buf.getvalue()


def _verify_commit_on_upstream(sha: str) -> str:
    clean = str(sha or "").strip().lower()
    if not _SHA_RE.match(clean):
        raise StudioHttpError(400, "target_sha phải là chuỗi SHA-1 gồm 40 ký tự hex", "INVALID_COMMIT_SHA")
    url = f"https://api.github.com/repos/{UPSTREAM_REPO}/commits/{clean}"
    with httpx.Client(timeout=10.0, follow_redirects=False) as client:
        resp = client.get(
            url,
            headers={"Accept": "application/vnd.github+json", "User-Agent": "MPPMP/1.0"},
        )
    if resp.status_code >= 400:
        raise StudioHttpError(400, f"Commit {clean[:12]} không tồn tại trên {UPSTREAM_REPO}", "INVALID_COMMIT_SHA")
    return clean


def install_or_update_source(target_sha: str = "") -> dict[str, Any]:
    """Download verified www222fff/muse2api archive, swap atomically, and rollback if /healthz fails."""
    global _RUNTIME_ERROR
    with _UPDATE_LOCK:
        state = _load_state()
        if target_sha.strip():
            sha = _verify_commit_on_upstream(target_sha)
        else:
            checked = check_upstream_update(force=True)
            sha = str(checked.get("latest_commit") or "").strip() or DEFAULT_PINNED_COMMIT

        if get_execution_target(state) == "worker":
            snap = muse2api_tunnel.hub.get_tunnel_snapshot()
            is_ext = str(snap.get("worker_id") or "").startswith("ext_") or str(
                (snap.get("remote_info") or {}).get("installed_version") or ""
            ).endswith("-ext")
            if is_ext or (not snap["connected"] and sha == DEFAULT_PINNED_COMMIT):
                if sha != DEFAULT_PINNED_COMMIT:
                    raise StudioHttpError(
                        400,
                        f"Extension trình duyệt đang ghim ở commit {DEFAULT_PINNED_COMMIT[:7]}; cần đồng bộ mã Extension trong repo để lên {sha[:7]}",
                        "EXTENSION_UPDATE_REQUIRES_REBUILD",
                    )
                worker_info: dict[str, Any] = {}
                if snap["connected"]:
                    try:
                        resp_hz = muse2api_tunnel.hub.request_over_tunnel(
                            "GET", "/healthz", timeout=10.0
                        )
                    except httpx.HTTPError as exc:
                        raise StudioHttpError(
                            502,
                            f"Kiểm tra /healthz trên Worker thất bại: {exc}",
                            "MODULE_UPDATE_ROLLED_BACK",
                        ) from exc
                    if resp_hz.status_code >= 400:
                        raise StudioHttpError(
                            502,
                            "Kiểm tra /healthz trên Worker thất bại",
                            "MODULE_UPDATE_ROLLED_BACK",
                        )
                    try:
                        resp_up = muse2api_tunnel.hub.request_over_tunnel(
                            "POST",
                            "/__worker__/update",
                            json_body={"target_sha": sha},
                            timeout=15.0,
                        )
                    except httpx.HTTPError as exc:
                        raise StudioHttpError(
                            502,
                            f"Cập nhật Worker thất bại: {exc}",
                            "MODULE_UPDATE_ROLLED_BACK",
                        ) from exc
                    if resp_up.status_code == 200 and resp_up.content:
                        raw_info = (resp_up.json() or {}).get("info")
                        if isinstance(raw_info, dict):
                            worker_info = raw_info
                    elif resp_up.status_code >= 400 and resp_up.status_code != 404:
                        code, detail = _parse_upstream_error(resp_up)
                        raise StudioHttpError(
                            resp_up.status_code,
                            detail or "Worker chưa cập nhật lên phiên bản mới",
                            code or "MODULE_UPDATE_FAILED",
                        )
                latest = str(_load_state().get("latest_commit") or sha)
                resolved_ver = str(
                    worker_info.get("installed_version")
                    or (snap.get("remote_info") or {}).get("installed_version")
                    or state.get("installed_version")
                    or "1.0.0-ext"
                )
                _save_state_updates(
                    {
                        "installed_commit": sha,
                        "installed_version": resolved_ver,
                        "update_available": _compute_update_available(sha, latest),
                        "last_check_error": "",
                    }
                )
                if snap["connected"]:
                    with muse2api_tunnel.hub._lock:
                        if muse2api_tunnel.hub._session is not None:
                            if worker_info:
                                muse2api_tunnel.hub._session.remote_info.update(worker_info)
                            muse2api_tunnel.hub._session.remote_info["installed_commit"] = sha
                return get_module_status()
            try:
                resp = muse2api_tunnel.hub.request_over_tunnel(
                    "POST",
                    "/__worker__/update",
                    json_body={"target_sha": sha},
                    timeout=120.0,
                )
            except httpx.HTTPError as exc:
                raise StudioHttpError(503, unready_reason_vi("awaiting_worker"), "WORKER_OFFLINE") from exc
            if resp.status_code >= 400:
                code, detail = _parse_upstream_error(resp)
                raise StudioHttpError(resp.status_code, detail or "Cập nhật muse2api trên Worker thất bại", code or "MODULE_UPDATE_FAILED")
            info = (resp.json() or {}).get("info") if resp.content else {}
            if isinstance(info, dict) and info:
                with muse2api_tunnel.hub._lock:
                    if muse2api_tunnel.hub._session is not None:
                        muse2api_tunnel.hub._session.remote_info.update(info)
                latest = str(_load_state().get("latest_commit") or sha)
                _save_state_updates(
                    {
                        "installed_commit": str(info.get("installed_commit") or sha),
                        "installed_version": str(info.get("installed_version") or ""),
                        "previous_commit": str(info.get("previous_commit") or ""),
                        "update_available": _compute_update_available(
                            str(info.get("installed_commit") or sha), latest
                        ),
                        "last_check_error": "",
                    }
                )
            return get_module_status()

        archive_bytes = _download_github_zipball(sha)
        root = _module_root()
        staging = Path(tempfile.mkdtemp(dir=root, prefix=".staging-"))
        try:
            _safe_extract_github_zip(archive_bytes, staging)
            if not _is_source_installed(staging):
                raise StudioHttpError(
                    502, "Mã nguồn muse2api tải về thiếu src/muse2api/app.py", "INVALID_ARCHIVE"
                )
            version = _read_installed_version(staging)
        except BaseException:
            shutil.rmtree(staging, ignore_errors=True)
            raise

        was_running = is_subprocess_running()
        stop_subprocess()

        current = _current_dir()
        previous = _previous_dir()
        old_commit = str(state.get("installed_commit") or "")
        old_version = str(state.get("installed_version") or "")
        had_current = _is_source_installed(current)

        if had_current:
            shutil.rmtree(previous, ignore_errors=True)
            current.replace(previous)
        else:
            shutil.rmtree(current, ignore_errors=True)

        staging.replace(current)
        latest = str(_load_state().get("latest_commit") or sha)
        _save_state_updates(
            {
                "installed_commit": sha,
                "installed_version": version,
                "previous_commit": old_commit if had_current else str(state.get("previous_commit") or ""),
                "update_available": _compute_update_available(sha, latest),
                "last_check_error": "",
            }
        )

        fresh_state = _load_state()
        can_start, _ = _can_start_subprocess(fresh_state)
        if can_start or was_running:
            ok = start_subprocess(wait_healthy=True, timeout=20.0)
            if not ok and had_current and _is_source_installed(previous):
                stop_subprocess()
                shutil.rmtree(current, ignore_errors=True)
                previous.replace(current)
                _save_state_updates(
                    {
                        "installed_commit": old_commit,
                        "installed_version": old_version,
                        "update_available": _compute_update_available(old_commit, latest),
                    }
                )
                start_subprocess(wait_healthy=True, timeout=20.0)
                raise StudioHttpError(
                    502,
                    "Bản cập nhật muse2api lỗi khởi động, đã tự rollback về bản trước",
                    "MODULE_UPDATE_ROLLED_BACK",
                )
        _RUNTIME_ERROR = ""
        _append_log(f"[manager] Installed muse2api commit={sha[:12]} version={version or '?'}")
        return get_module_status()


def rollback_source() -> dict[str, Any]:
    """Swap current/ and previous/ back cleanly and restart subprocess if active."""
    global _RUNTIME_ERROR
    with _UPDATE_LOCK:
        state = _load_state()
        if get_execution_target(state) == "worker":
            try:
                resp = muse2api_tunnel.hub.request_over_tunnel(
                    "POST", "/__worker__/rollback", timeout=90.0
                )
            except httpx.HTTPError as exc:
                raise StudioHttpError(503, unready_reason_vi("awaiting_worker"), "WORKER_OFFLINE") from exc
            if resp.status_code >= 400:
                code, detail = _parse_upstream_error(resp)
                raise StudioHttpError(resp.status_code, detail or "Rollback trên Worker thất bại", code or "MODULE_ROLLBACK_FAILED")
            info = (resp.json() or {}).get("info") if resp.content else {}
            if isinstance(info, dict) and info:
                with muse2api_tunnel.hub._lock:
                    if muse2api_tunnel.hub._session is not None:
                        muse2api_tunnel.hub._session.remote_info.update(info)
                prev_c = str(info.get("installed_commit") or "")
                latest = str(state.get("latest_commit") or "")
                _save_state_updates(
                    {
                        "installed_commit": prev_c,
                        "installed_version": str(info.get("installed_version") or ""),
                        "previous_commit": str(info.get("previous_commit") or ""),
                        "update_available": _compute_update_available(prev_c, latest),
                    }
                )
            return get_module_status()

        current = _current_dir()
        previous = _previous_dir()
        if not _is_source_installed(previous):
            raise StudioHttpError(400, "Không có phiên bản trước để rollback", "NO_PREVIOUS_VERSION")

        cur_commit = str(state.get("installed_commit") or "")
        prev_commit = str(state.get("previous_commit") or "")
        stop_subprocess()

        tmp_swap = _module_root() / f".swap-{uuid.uuid4().hex[:8]}"
        had_current = current.exists()
        if had_current:
            current.replace(tmp_swap)
        previous.replace(current)
        if had_current:
            tmp_swap.replace(previous)

        restored_ver = _read_installed_version(current)
        latest = str(state.get("latest_commit") or "")
        _save_state_updates(
            {
                "installed_commit": prev_commit,
                "installed_version": restored_ver,
                "previous_commit": cur_commit,
                "update_available": _compute_update_available(prev_commit, latest),
            }
        )
        _RUNTIME_ERROR = ""
        reconcile_runtime(wait_healthy=True)
        _append_log(f"[manager] Rolled back muse2api to commit={prev_commit[:12] or 'previous'}")
        return get_module_status()


def _validate_api_rel_path(raw: str, label: str, *, allow_empty: bool = False) -> str:
    cleaned = str(raw or "").strip()[:240]
    if not cleaned:
        if allow_empty:
            return ""
        raise StudioHttpError(400, f"{label} không được để trống", "INVALID_EXTERNAL_API")
    if not cleaned.startswith("/") or "://" in cleaned or ".." in cleaned:
        raise StudioHttpError(400, f"{label} phải bắt đầu bằng '/'", "INVALID_EXTERNAL_API")
    return cleaned


def _validate_jmespath_expr(raw: str, label: str) -> str:
    cleaned = str(raw or "").strip()[:240]
    if cleaned:
        try:
            jmespath.compile(cleaned)
        except Exception as exc:
            raise StudioHttpError(
                400, f"{label} JMESPath không hợp lệ: {exc}", "INVALID_EXTERNAL_API"
            ) from exc
    return cleaned


def _validate_and_encode_external_api_config(
    raw_cfg: dict[str, Any], existing_cfg: dict[str, Any]
) -> dict[str, Any]:
    if not isinstance(raw_cfg, dict):
        raise StudioHttpError(400, "external_api phải là JSON object", "INVALID_EXTERNAL_API")
    defs = _default_external_api_config()

    raw_base = str(raw_cfg.get("base_url", existing_cfg.get("base_url") or "")).strip()[:512]
    base_url = provider_registry._validate_http_url(raw_base, label="Base URL API Muse") if raw_base else ""

    video_model = str(
        raw_cfg.get("video_model", existing_cfg.get("video_model") or defs["video_model"])
    ).strip()[:160] or defs["video_model"]
    image_model = str(
        raw_cfg.get("image_model", existing_cfg.get("image_model") or defs["image_model"])
    ).strip()[:160] or defs["image_model"]
    chat_model = str(
        raw_cfg.get("chat_model", existing_cfg.get("chat_model") or defs["chat_model"])
    ).strip()[:160] or defs["chat_model"]

    video_submit_path = _validate_api_rel_path(
        raw_cfg.get("video_submit_path", existing_cfg.get("video_submit_path") or defs["video_submit_path"]),
        "Đường dẫn tạo video",
    )
    video_poll_path_template = _validate_api_rel_path(
        raw_cfg.get(
            "video_poll_path_template",
            existing_cfg.get("video_poll_path_template", defs["video_poll_path_template"]),
        ),
        "Mẫu URL poll video",
        allow_empty=True,
    )
    video_url_jmespath = _validate_jmespath_expr(
        raw_cfg.get("video_url_jmespath", existing_cfg.get("video_url_jmespath") or defs["video_url_jmespath"]),
        "Biểu thức URL video",
    )

    image_submit_path = _validate_api_rel_path(
        raw_cfg.get("image_submit_path", existing_cfg.get("image_submit_path") or defs["image_submit_path"]),
        "Đường dẫn tạo ảnh",
    )
    image_poll_path_template = _validate_api_rel_path(
        raw_cfg.get(
            "image_poll_path_template",
            existing_cfg.get("image_poll_path_template", defs["image_poll_path_template"]),
        ),
        "Mẫu URL poll ảnh",
        allow_empty=True,
    )
    image_url_jmespath = _validate_jmespath_expr(
        raw_cfg.get("image_url_jmespath", existing_cfg.get("image_url_jmespath") or defs["image_url_jmespath"]),
        "Biểu thức URL ảnh",
    )
    chat_path = _validate_api_rel_path(
        raw_cfg.get("chat_path", existing_cfg.get("chat_path") or defs["chat_path"]),
        "Đường dẫn Chat API",
    )

    headers_json = str(
        raw_cfg.get("headers_json", existing_cfg.get("headers_json") or "")
    ).strip()[:2048]
    if headers_json:
        try:
            parsed_hdrs = json.loads(headers_json)
            if not isinstance(parsed_hdrs, dict) or not all(
                isinstance(k, str) and isinstance(v, str) for k, v in parsed_hdrs.items()
            ):
                raise ValueError("Headers JSON phải là object dạng {\"Header\": \"Value\"}")
        except ValueError as exc:
            raise StudioHttpError(
                400, f"Headers JSON của API Muse không hợp lệ: {exc}", "INVALID_EXTERNAL_API"
            ) from exc

    try:
        max_concurrency = max(
            1,
            min(4, int(raw_cfg.get("max_concurrency", existing_cfg.get("max_concurrency") or 2))),
        )
    except (TypeError, ValueError) as exc:
        raise StudioHttpError(
            400, "Số luồng song song phải từ 1 đến 4", "INVALID_EXTERNAL_API"
        ) from exc

    supports_end_frame = bool(
        raw_cfg.get(
            "supports_end_frame",
            existing_cfg.get("supports_end_frame", defs["supports_end_frame"]),
        )
    )

    api_key_enc = str(existing_cfg.get("api_key_enc") or "")
    if raw_cfg.get("clear_api_key"):
        api_key_enc = ""
    elif "api_key" in raw_cfg and raw_cfg["api_key"] is not None:
        raw_key = str(raw_cfg["api_key"]).strip()
        if raw_key:
            api_key_enc = security.encrypt_secret(raw_key)

    return {
        "base_url": base_url,
        "api_key_enc": api_key_enc,
        "video_model": video_model,
        "image_model": image_model,
        "chat_model": chat_model,
        "video_submit_path": video_submit_path,
        "video_poll_path_template": video_poll_path_template,
        "video_url_jmespath": video_url_jmespath,
        "image_submit_path": image_submit_path,
        "image_poll_path_template": image_poll_path_template,
        "image_url_jmespath": image_url_jmespath,
        "chat_path": chat_path,
        "headers_json": headers_json,
        "max_concurrency": max_concurrency,
        "supports_end_frame": supports_end_frame,
    }


def patch_config(
    *,
    enabled: bool | None = None,
    execution_target: str | None = None,
    external_api: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Update enabled flag, execution_target ('local' | 'worker' | 'external_api'), and/or encrypted external_api."""
    global _RUNTIME_ERROR, _RESTART_FAILURES
    state_before = _load_state()
    updates: dict[str, Any] = {}
    clean_target = ""
    if execution_target is not None:
        clean_target = str(execution_target or "").strip().lower()
        if clean_target not in VALID_EXECUTION_TARGETS:
            raise StudioHttpError(
                400,
                "Nơi chạy muse2api phải là 'local', 'worker' hoặc 'external_api'",
                "INVALID_EXECUTION_TARGET",
            )
        if (
            clean_target == "local"
            and os.environ.get("MUSE2API_EXECUTION_TARGET", "").strip().lower() == "worker"
            and _DRIVER_OVERRIDE != "mock"
            and not detect_chromium_path()
        ):
            raise StudioHttpError(
                400,
                "Máy chủ đã gỡ Chromium, chỉ hỗ trợ chạy qua Extension/Worker hoặc API bên thứ 3",
                "LOCAL_CHROMIUM_REMOVED",
            )
        updates["execution_target"] = clean_target
    if enabled is not None:
        updates["enabled"] = bool(enabled)
    if external_api is not None:
        existing_ext = (
            state_before.get("external_api")
            if isinstance(state_before.get("external_api"), dict)
            else _default_external_api_config()
        )
        updates["external_api"] = _validate_and_encode_external_api_config(external_api, existing_ext)
    if updates:
        _save_state_updates(updates)

    if (
        clean_target in {"worker", "external_api"}
        and not os.environ.get("PYTEST_CURRENT_TEST")
        and os.environ.get("STUDIO_ROLE", "").strip().lower() == "gateway"
    ):
        purge_local_browser_artifacts()

    state = _load_state()
    target_now = get_execution_target(state)
    if target_now == "external_api":
        stop_subprocess()
        _RUNTIME_ERROR = ""
        _RESTART_FAILURES = 0
        return get_module_status()

    if not state.get("enabled", True):
        stop_subprocess()
        _RUNTIME_ERROR = ""
        if target_now == "worker" and muse2api_tunnel.hub.get_tunnel_snapshot()["connected"]:
            try:
                sync_worker_accounts_and_config(state=state, start_if_ready=False, force=True)
            except Exception:
                pass
        return get_module_status()

    if target_now == "worker":
        stop_subprocess()
        _RUNTIME_ERROR = ""
        _RESTART_FAILURES = 0
        if muse2api_tunnel.hub.get_tunnel_snapshot()["connected"]:
            try:
                sync_worker_accounts_and_config(state=state, start_if_ready=True, force=True)
            except Exception as exc:
                logger.debug("Worker config sync skipped: %s", exc)
    else:
        _bootstrap_pinned_source_if_needed()
        reconcile_runtime(wait_healthy=True)
    return get_module_status()


def set_module_enabled(enabled: bool) -> dict[str, Any]:
    """Enable or disable the muse2api module cleanly across restarts."""
    return patch_config(enabled=bool(enabled))


def restart_subprocess() -> dict[str, Any]:
    """Restart the loopback muse2api subprocess (or remote Worker runtime)."""
    global _RUNTIME_ERROR, _RESTART_FAILURES
    state = _load_state()
    if get_execution_target(state) == "worker":
        try:
            resp = muse2api_tunnel.hub.request_over_tunnel(
                "POST", "/__worker__/restart", timeout=45.0
            )
        except httpx.HTTPError as exc:
            raise StudioHttpError(503, unready_reason_vi("awaiting_worker"), "WORKER_OFFLINE") from exc
        if resp.status_code >= 400:
            code, detail = _parse_upstream_error(resp)
            raise StudioHttpError(resp.status_code, detail or "Khởi động lại trên Worker thất bại", code or "MUSE2API_UNAVAILABLE")
        info = (resp.json() or {}).get("info") if resp.content else {}
        if isinstance(info, dict) and info:
            with muse2api_tunnel.hub._lock:
                if muse2api_tunnel.hub._session is not None:
                    muse2api_tunnel.hub._session.remote_info.update(info)
        return get_module_status()
    stop_subprocess()
    _RUNTIME_ERROR = ""
    _RESTART_FAILURES = 0
    _bootstrap_pinned_source_if_needed()
    can_start, _ = _can_start_subprocess(state)
    if can_start:
        start_subprocess(wait_healthy=True, timeout=20.0)
    return get_module_status()


def _clear_quota_exhausted() -> None:
    state = _load_state()
    if state.get("quota_exhausted_account_id") or state.get("quota_exhausted_message"):
        _save_state_updates(
            {
                "quota_exhausted_account_id": "",
                "quota_exhausted_message": "",
                "quota_exhausted_at": 0.0,
            }
        )


def _handle_quota_exhausted(detail: str) -> NoReturn:
    state = _load_state()
    snap = _account_summary_snapshot(state, prefer_disk=True)
    active_id = snap["active_account_id"] or ""
    active_label = snap["active_account_label"] or "muse.ai"
    now = _now()
    new_detail = str(detail or "muse.ai account quota exhausted").strip()[:200]
    prev_msg = str(state.get("quota_exhausted_message") or "").strip()
    if (
        active_id
        and str(state.get("quota_exhausted_account_id") or "") == active_id
        and prev_msg
        and "cooling down" in new_detail.lower()
    ):
        new_detail = prev_msg

    if active_id:
        with _ACCOUNTS_LOCK:
            accounts = _read_accounts_unlocked()
            target_acc = next((a for a in accounts if str(a.get("id") or "") == active_id), None)
            if target_acc is not None:
                _mark_account_quota_exhausted(target_acc, new_detail, now_ts=now)
                _write_accounts_unlocked(accounts)
    else:
        with _ACCOUNTS_LOCK:
            accounts = _read_accounts_unlocked()
            first_enabled = next(
                (a for a in accounts if bool(a.get("enabled")) and not _is_account_in_quota_cooldown(a, now_ts=now)),
                None,
            )
            if first_enabled is not None:
                active_id = str(first_enabled.get("id") or "")
                active_label = str(first_enabled.get("label") or active_id or "muse.ai")
                _mark_account_quota_exhausted(first_enabled, new_detail, now_ts=now)
                _write_accounts_unlocked(accounts)

    fresh_snap = _account_summary_snapshot(state, prefer_disk=True)
    remaining_healthy = sum(
        1
        for a in fresh_snap["accounts"]
        if a.get("enabled")
        and not a.get("quota_exhausted")
        and str(a.get("status") or "active") != "invalid"
        and a.get("profile_state") not in {"quota_exhausted", "needs_manual_action", "error"}
    )
    notify_key = f"{active_id or 'pool'}:{int(now // 1800)}"
    should_notify = notify_key != str(state.get("last_notified_quota_key") or "")

    updates: dict[str, Any] = {
        "quota_exhausted_account_id": active_id or "active",
        "quota_exhausted_message": new_detail,
        "quota_exhausted_at": now,
    }
    if should_notify:
        updates["last_notified_quota_key"] = notify_key
    _save_state_updates(updates)

    if should_notify:
        try:
            web_push.notify_action_event_async(
                "module_update",
                title="Tài khoản muse.ai hết quota",
                body=f"{active_label} đã hết hạn mức. Vào Cài đặt -> Module để kiểm tra.",
                url="/?tab=settings",
                tag=f"muse2api-quota-{active_id or 'pool'}",
            )
        except Exception:
            pass

    if remaining_healthy > 0:
        msg = (
            f"Tài khoản muse.ai '{active_label}' đã hết quota "
            f"(còn {remaining_healthy} tài khoản khả dụng tiếp theo)"
        )
    else:
        msg = (
            f"Tài khoản muse.ai '{active_label}' đã hết quota - "
            "thêm tài khoản mới hoặc chờ hồi hạn mức 7 ngày"
        )
    raise StudioHttpError(429, msg, "MUSE2API_QUOTA_EXCEEDED")


def _try_auto_failover_worker_account(
    detail: str, tried_ids: set[str], *, failing_id: str = ""
) -> str | None:
    """In worker mode, mark failing account in 7-day/resets_at cooldown and pick next in list order."""
    if get_execution_target() != "worker":
        return None
    now = _now()
    clean_detail = str(detail or "muse.ai account quota exhausted").strip()[:200]
    chosen_id: str | None = None
    chosen_label = ""
    with _ACCOUNTS_LOCK:
        accounts = _read_accounts_unlocked()
        _normalize_accounts_ordered(accounts)
        cur_active = next(
            (
                a
                for a in accounts
                if (
                    (failing_id and str(a.get("id") or "") == failing_id)
                    or (
                        not failing_id
                        and bool(a.get("enabled"))
                        and not _is_account_in_quota_cooldown(a, now_ts=now)
                    )
                )
            ),
            None,
        )
        changed = False
        if cur_active is not None:
            cur_id = str(cur_active.get("id") or "").strip()
            if cur_id:
                tried_ids.add(cur_id)
            _mark_account_quota_exhausted(cur_active, clean_detail, now_ts=now)
            changed = True

        cand = next(
            (
                a
                for a in accounts
                if str(a.get("id") or "").strip()
                and str(a.get("id") or "").strip() not in tried_ids
                and not _is_account_in_quota_cooldown(a, now_ts=now)
                and str(a.get("status") or "active") != "invalid"
                and str(a.get("profile_state") or "active")
                not in {"quota_exhausted", "needs_manual_action", "error"}
                and (_is_pool_profile(a) or bool((a.get("cookies") or {}).get("hatch_sess")))
            ),
            None,
        )
        if cand is not None:
            chosen_id = str(cand["id"]).strip()
            chosen_label = str(cand.get("label") or chosen_id)
            cand["enabled"] = True
            cand["status"] = "active"
            cand["quota_exhausted"] = False
            cand["quota_exhausted_at"] = 0.0
            cand["cooldown_until"] = 0.0
            cand["last_error"] = ""
            if str(cand.get("profile_state") or "") == "quota_exhausted":
                cand["profile_state"] = "active"
            tried_ids.add(chosen_id)
            changed = True
        if changed:
            _write_accounts_unlocked(accounts)

    if chosen_id is None:
        return None
    _clear_quota_exhausted()
    logger.info("Tự động chuyển muse.ai sang tài khoản kế tiếp %s", chosen_label)
    try:
        sync_worker_accounts_and_config(force=True, force_switch=True)
    except StudioHttpError as exc:
        if exc.code != "WORKER_OFFLINE":
            raise
    return chosen_id


def _sanitize_muse_thread_url(raw_url: Any) -> str:
    clean = str(raw_url or "").strip().split("?", 1)[0].split("#", 1)[0].rstrip("/")
    return clean if _MUSE_THREAD_URL_RE.match(clean) else ""


def _try_failover_script_account(
    detail: str,
    tried_ids: set[str],
    state: dict[str, Any] | None = None,
    *,
    failing_id: str = "",
) -> tuple[str, str] | None:
    """Promote the next healthy standby account for Muse script sessions across local or worker modes."""
    cur_state = state if state is not None else _load_state()
    clean_detail = str(detail or "muse.ai account quota exhausted").strip()[:200]
    target = get_execution_target(cur_state)
    if failing_id:
        tried_ids.add(failing_id)

    if target == "worker":
        chosen_id = _try_auto_failover_worker_account(
            clean_detail, tried_ids, failing_id=failing_id
        )
        if not chosen_id:
            return None
        with _ACCOUNTS_LOCK:
            accs = _read_accounts_unlocked()
            match = next((a for a in accs if str(a.get("id") or "") == chosen_id), None)
            chosen_label = str((match or {}).get("label") or chosen_id)
        return (chosen_id, chosen_label)

    if target != "local":
        return None

    chosen_id = ""
    chosen_label = ""
    now = _now()
    with _ACCOUNTS_LOCK:
        accounts = _read_accounts_unlocked()
        _normalize_accounts_ordered(accounts)
        cur_active = next(
            (
                a
                for a in accounts
                if (failing_id and str(a.get("id") or "") == failing_id)
                or (
                    not failing_id
                    and bool(a.get("enabled"))
                    and not _is_account_in_quota_cooldown(a, now_ts=now)
                )
            ),
            None,
        )
        changed = False
        if cur_active is not None:
            cur_id = str(cur_active.get("id") or "").strip()
            if cur_id:
                tried_ids.add(cur_id)
            _mark_account_quota_exhausted(cur_active, clean_detail, now_ts=now)
            changed = True
        cand = next(
            (
                a
                for a in accounts
                if str(a.get("id") or "").strip()
                and str(a.get("id") or "").strip() not in tried_ids
                and not _is_account_in_quota_cooldown(a, now_ts=now)
                and str(a.get("status") or "active") != "invalid"
                and str(a.get("profile_state") or "active")
                not in {"quota_exhausted", "needs_manual_action", "error"}
                and (_is_pool_profile(a) or bool((a.get("cookies") or {}).get("hatch_sess")))
            ),
            None,
        )
        if cand is not None:
            chosen_id = str(cand["id"]).strip()
            chosen_label = str(cand.get("label") or chosen_id)
            tried_ids.add(chosen_id)
        if changed:
            _write_accounts_unlocked(accounts)

    if not chosen_id:
        return None
    _clear_quota_exhausted()
    logger.info("Tự động chuyển kịch bản muse.ai sang tài khoản %s", chosen_label)
    return (chosen_id, chosen_label)


def _raise_if_quota_exhausted(status_code: int, code: str, detail: str) -> None:
    if _is_quota_error(status_code, code, detail):
        _handle_quota_exhausted(detail)
    if "cooling down" in str(detail or "").lower():
        if _account_summary_snapshot(_load_state())["quota_exhausted"]:
            _handle_quota_exhausted(detail)


def _raise_if_feature_unavailable(status_code: int, code: str, message: str) -> None:
    if not _is_feature_unavailable_error(status_code, code, message):
        return
    snap = _account_summary_snapshot(_load_state(), prefer_disk=True)
    label = snap.get("active_account_label") or "muse.ai"
    active_id = snap.get("active_account_id") or ""
    active_acc = next((a for a in (snap.get("accounts") or []) if a.get("id") == active_id), None)
    plan = str(((active_acc or {}).get("quota") or {}).get("plan") or "").strip()
    plan_note = f" ({plan})" if plan else ""
    clean_msg = " ".join(str(message or "").split()).strip()
    raise StudioHttpError(
        403,
        f"Tài khoản muse.ai '{label}'{plan_note} hiện bị khóa quyền tạo video trên muse.ai (hãy bật VPN US hoặc đổi tài khoản đủ quyền): {clean_msg[:220]}",
        "MUSE2API_FEATURE_UNAVAILABLE",
    )


def _raise_if_auth_or_region_error(status_code: int, code: str, message: str) -> None:
    code_l = str(code or "").strip().lower()
    msg_l = str(message or "").strip().lower()
    clean_msg = " ".join(str(message or "").split()).strip()
    if status_code == 401 or code_l == "upstream_auth_error":
        raise StudioHttpError(401, f"Phiên muse.ai cần đăng nhập lại: {clean_msg[:260]}", "MUSE2API_AUTH_REQUIRED")
    region_tokens = (
        "not available in your country",
        "not available in your region",
        "isn't available in your country",
        "isn't available in your region",
        "unsupported region",
        "unavailable in your region",
    )
    if code_l == "upstream_region_blocked" or any(tok in msg_l for tok in region_tokens):
        raise StudioHttpError(
            403,
            f"muse.ai chặn vùng mạng hiện tại (kiểm tra VPN US): {clean_msg[:260]}",
            "MUSE2API_REGION_BLOCKED",
        )


def _maybe_boot_after_account_change(state: dict[str, Any], *, force_switch: bool = False) -> None:
    if not state.get("enabled", True):
        return
    target = get_execution_target(state)
    if target == "external_api":
        return
    if target == "worker":
        if muse2api_tunnel.hub.get_tunnel_snapshot()["connected"]:
            try:
                sync_worker_accounts_and_config(
                    state=state,
                    start_if_ready=True,
                    force=True,
                    force_switch=force_switch,
                )
            except Exception as exc:
                logger.debug("Worker account sync skipped: %s", exc)
        return
    if not _is_source_installed(_current_dir()) and not os.environ.get("PYTEST_CURRENT_TEST"):
        _bootstrap_pinned_source_if_needed()
    reconcile_runtime(wait_healthy=False)


def import_cookie_accounts(
    label: str,
    raw_cookies: Any,
    *,
    activate: bool | None = None,
) -> dict[str, Any]:
    """Import 1 or multiple muse.ai cookie accounts into the ordered pool (appending new accounts)."""
    del activate
    entries = parse_cookie_account_entries(raw_cookies, default_label=label)
    state = _load_state()
    single_entry = entries[0] if len(entries) == 1 else None

    if single_entry is not None and get_execution_target(state) != "worker" and is_subprocess_running():
        with _ACCOUNTS_LOCK:
            existing_accs = _read_accounts_unlocked()
            matched_existing = _find_matching_cookie_account(existing_accs, single_entry)
            total_existing = len(existing_accs)
        if matched_existing is None:
            if total_existing >= _MAX_ACCOUNTS:
                raise StudioHttpError(
                    400, f"Chỉ lưu tối đa {_MAX_ACCOUNTS} tài khoản muse.ai", "MAX_ACCOUNTS_REACHED"
                )
            _, admin_key = _get_keys(state)
            with _http_client(10.0, state=state) as client:
                resp = client.post(
                    f"{MUSE2API_BASE_URL}/admin/accounts",
                    headers={"Authorization": f"Bearer {admin_key}"},
                    json={
                        "label": single_entry["label"],
                        "cookies": single_entry["cookies"],
                        "cookie_expires": single_entry["cookie_expires"],
                        "enabled": True,
                    },
                )
                if resp.status_code >= 400:
                    raise StudioHttpError(
                        502, "Không thể thêm tài khoản vào muse2api", "MUSE2API_ACCOUNT_FAILED"
                    )
            body = resp.json()
            fresh_state = _load_state()
            snap_by_id = {
                a["id"]: a for a in _account_summary_snapshot(fresh_state, prefer_disk=True)["accounts"]
            }
            created_id = str((body.get("account") or {}).get("id") or "")
            summary = snap_by_id.get(created_id) or _summarize_account(
                body.get("account") or {},
                from_disk_cookies=single_entry["cookies"],
                from_disk_expires=single_entry["cookie_expires"],
                state=fresh_state,
            )
            summary["missing_cookies"] = list(body.get("missing_cookies") or summary["missing_cookies"])
            if single_entry["email"] and not summary.get("email"):
                summary["email"] = single_entry["email"]
            return {
                "account": summary,
                "accounts": [summary],
                "added_count": 1,
                "updated_count": 0,
            }

    if get_execution_target(state) != "worker" and is_subprocess_running():
        stop_subprocess()

    now = _now()
    added_count = 0
    updated_count = 0
    touched_ids: list[str] = []

    with _ACCOUNTS_LOCK:
        accounts = _read_accounts_unlocked()
        new_count = sum(
            1 for entry in entries if _find_matching_cookie_account(accounts, entry) is None
        )
        if len(accounts) + new_count > _MAX_ACCOUNTS:
            raise StudioHttpError(
                400, f"Chỉ lưu tối đa {_MAX_ACCOUNTS} tài khoản muse.ai", "MAX_ACCOUNTS_REACHED"
            )

        for entry in entries:
            existing = _find_matching_cookie_account(accounts, entry)
            if existing is not None:
                existing["cookies"] = entry["cookies"]
                if entry["cookie_expires"]:
                    existing["cookie_expires"] = entry["cookie_expires"]
                if entry["email"]:
                    existing["email"] = entry["email"]
                cur_lbl = str(existing.get("label") or "").strip()
                if entry["explicit_label"] or not cur_lbl or cur_lbl == "muse.ai":
                    existing["label"] = entry["label"]
                existing["enabled"] = True
                existing["status"] = "active"
                existing["profile_state"] = "active"
                existing["quota_exhausted"] = False
                existing["quota_exhausted_at"] = 0.0
                existing["cooldown_until"] = 0.0
                existing["last_error"] = ""
                updated_count += 1
                touched_ids.append(str(existing["id"]))
            else:
                account_doc = {
                    "id": f"acc_{uuid.uuid4().hex[:10]}",
                    "label": entry["label"],
                    "email": entry["email"] or "",
                    "enabled": True,
                    "status": "active",
                    "profile_state": "active",
                    "quota_exhausted": False,
                    "quota_exhausted_at": 0.0,
                    "cookies": entry["cookies"],
                    "cookie_expires": entry["cookie_expires"],
                    "created_at": now,
                    "last_used_at": 0.0,
                    "cooldown_until": 0.0,
                    "last_error": "",
                    "success_count": 0,
                    "fail_count": 0,
                    "meta": {},
                }
                accounts.append(account_doc)
                added_count += 1
                touched_ids.append(str(account_doc["id"]))

        _normalize_accounts_ordered(accounts)
        _write_accounts_unlocked(accounts)

    _clear_quota_exhausted()
    fresh_state = _load_state()
    _maybe_boot_after_account_change(fresh_state, force_switch=False)
    snap_by_id = {
        a["id"]: a for a in _account_summary_snapshot(fresh_state, prefer_disk=True)["accounts"]
    }
    summaries = [snap_by_id[tid] for tid in touched_ids if tid in snap_by_id]
    return {
        "account": summaries[0],
        "accounts": summaries,
        "added_count": added_count,
        "updated_count": updated_count,
    }


def add_account(label: str, raw_cookies: Any, *, activate: bool | None = None) -> dict[str, Any]:
    """Add a muse.ai cookie account into the ordered auto-failover pool."""
    return import_cookie_accounts(label, raw_cookies, activate=activate)["account"]


def upsert_browser_account(
    label: str,
    raw_cookies: Any,
    raw_expires: Any = None,
    *,
    activate: bool = True,
) -> dict[str, Any]:
    """Upsert muse.ai cookies pushed by the browser extension without creating duplicates."""
    cookies, expires = _parse_cookie_input(raw_cookies)
    if isinstance(raw_expires, dict):
        for k, v in raw_expires.items():
            name = str(k or "").strip()
            if name in cookies and isinstance(v, (int, float)) and int(v) > 0:
                expires[name] = int(v)
    missing = [name for name in _REQUIRED_SESSION_COOKIES if not cookies.get(name)]
    if missing:
        raise StudioHttpError(
            400,
            f"Phiên muse.ai thiếu cookie bắt buộc: {', '.join(missing)}",
            "MISSING_REQUIRED_COOKIES",
        )

    clean_label = str(label or "").strip()[:80] or "Browser Extension"
    dev_cookie = str(cookies.get("hatch_native_auth_device") or "").strip()
    now = _now()

    with _ACCOUNTS_LOCK:
        accounts = _read_accounts_unlocked()
        target = next(
            (
                acc
                for acc in accounts
                if dev_cookie
                and isinstance(acc.get("cookies"), dict)
                and str(acc["cookies"].get("hatch_native_auth_device") or "").strip() == dev_cookie
            ),
            None,
        )
        if target is None:
            target = next(
                (
                    acc
                    for acc in accounts
                    if isinstance(acc.get("meta"), dict)
                    and acc["meta"].get("source") == "extension"
                    and (str(acc.get("label") or "").strip() == clean_label)
                ),
                None,
            )

        if target is None:
            if len(accounts) >= _MAX_ACCOUNTS:
                raise StudioHttpError(
                    400, f"Chỉ lưu tối đa {_MAX_ACCOUNTS} tài khoản muse.ai", "MAX_ACCOUNTS_REACHED"
                )
            target = {
                "id": f"acc_{uuid.uuid4().hex[:10]}",
                "label": clean_label,
                "enabled": True,
                "status": "active",
                "profile_state": "active",
                "quota_exhausted": False,
                "quota_exhausted_at": 0.0,
                "cookies": cookies,
                "cookie_expires": expires,
                "created_at": now,
                "last_used_at": 0.0,
                "cooldown_until": 0.0,
                "last_error": "",
                "success_count": 0,
                "fail_count": 0,
                "meta": {"source": "extension", "synced_at": now},
            }
            accounts.append(target)
        else:
            meta = dict(target.get("meta")) if isinstance(target.get("meta"), dict) else {}
            meta["source"] = "extension"
            meta["synced_at"] = now
            target["label"] = clean_label
            target["cookies"] = cookies
            target["cookie_expires"] = expires
            target["enabled"] = True
            target["status"] = "active"
            target["profile_state"] = "active"
            target["quota_exhausted"] = False
            target["quota_exhausted_at"] = 0.0
            target["cooldown_until"] = 0.0
            target["last_error"] = ""
            target["meta"] = meta

        del activate
        _normalize_accounts_ordered(accounts)
        _write_accounts_unlocked(accounts)
        target_id = str(target["id"])

    _clear_quota_exhausted()
    fresh_state = _load_state()
    if get_execution_target(fresh_state) == "worker" and muse2api_tunnel.hub.get_tunnel_snapshot()["connected"]:
        try:
            sync_worker_accounts_and_config(
                state=fresh_state,
                start_if_ready=bool(fresh_state.get("enabled", True)),
                force=True,
            )
        except Exception as exc:
            logger.debug("Extension account sync push skipped: %s", exc)
    snap_by_id = {
        a["id"]: a for a in _account_summary_snapshot(fresh_state, prefer_disk=True)["accounts"]
    }
    return snap_by_id.get(target_id) or _summarize_account(target, state=fresh_state)


def build_extension_zip_bytes(gateway_url: str = "") -> bytes:
    """Package studio/extension/muse-bridge into an in-memory unpacked extension archive."""
    root = EXTENSION_SOURCE_DIR
    if not (root / "manifest.json").is_file():
        raise StudioHttpError(404, "Không tìm thấy mã nguồn Extension trên máy chủ", "EXTENSION_NOT_FOUND")
    clean_url = str(gateway_url or "").strip().rstrip("/")
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for path in sorted(root.rglob("*")):
            if not path.is_file() or path.is_symlink():
                continue
            rel = path.relative_to(root)
            if any(part.startswith(".") for part in rel.parts) or rel.suffix == ".ts":
                continue
            if rel.as_posix() == "default_config.json":
                continue
            zf.write(path, f"mppmp-muse-bridge/{rel.as_posix()}")
        zf.writestr(
            "mppmp-muse-bridge/default_config.json",
            json.dumps({"gateway_url": clean_url}, indent=2),
        )
    return buf.getvalue()


def gateway_origin_from_request(request: Any) -> str:
    """Resolve public origin of the incoming Studio HTTP request cleanly behind Traefik/Cloudflare."""
    host = (
        request.headers.get("x-forwarded-host", "").split(",")[0].strip()
        or request.headers.get("host", "").strip()
        or str(getattr(request.url, "netloc", "") or "").strip()
    )
    if not host:
        return ""

    raw_proto = (
        request.headers.get("x-forwarded-proto", "").split(",")[0].strip().lower()
        or str(getattr(request.url, "scheme", "") or "").strip().lower()
    )
    is_https = raw_proto == "https"
    if not is_https and (
        request.headers.get("x-forwarded-ssl", "").strip().lower() == "on"
        or request.headers.get("front-end-https", "").strip().lower() == "on"
    ):
        is_https = True
    if not is_https:
        cf_visitor = request.headers.get("cf-visitor", "").strip()
        if cf_visitor:
            try:
                parsed_cf = json.loads(cf_visitor)
                if isinstance(parsed_cf, dict) and str(parsed_cf.get("scheme") or "").strip().lower() == "https":
                    is_https = True
            except (ValueError, TypeError):
                pass
    if not is_https:
        host_lower = host.lower()
        for hdr in ("origin", "referer"):
            raw_hdr = request.headers.get(hdr, "").strip()
            if not raw_hdr:
                continue
            try:
                parsed = urlsplit(raw_hdr)
            except ValueError:
                continue
            if parsed.scheme.lower() == "https" and parsed.netloc.lower() == host_lower:
                is_https = True
                break
    if not is_https:
        from studio.backend import server as backend_server

        https_origin = f"https://{host}".rstrip("/").lower()
        if https_origin in {o.rstrip("/").lower() for o in backend_server._build_allowed_origins()}:
            is_https = True

    proto = "https" if is_https else "http"
    return f"{proto}://{host}".rstrip("/")


def issue_bridge_pairing(request: Any) -> dict[str, Any]:
    """Ensure worker target and mint a 1-click pairing bundle for MPPMP Muse Bridge."""
    from studio.backend.routers import auth as auth_router

    gateway_url = gateway_origin_from_request(request)
    if get_execution_target() != "worker":
        patch_config(execution_target="worker")

    if auth_router.user_count() > 0:
        user = auth_router._require_web_session_user(request)
        raw_token = f"mppm_wrk_{secrets.token_urlsafe(30)}"
        token_hash = security.hash_token(raw_token)
        now = time.time()
        tid = f"tok_{uuid.uuid4().hex[:12]}"
        with db.connect_db(write=True) as conn:
            conn.execute(
                """
                UPDATE api_tokens SET revoked_at = ?
                WHERE user_id = ? AND kind = 'worker' AND name = 'MPPMP Muse Bridge' AND revoked_at IS NULL
                """,
                (now, user["id"]),
            )
            conn.execute(
                """
                INSERT INTO api_tokens (
                    id, user_id, name, prefix, token_hash, kind, expires_at, created_at
                ) VALUES (?, ?, ?, ?, ?, 'worker', NULL, ?)
                """,
                (tid, user["id"], "MPPMP Muse Bridge", raw_token[:16], token_hash, now),
            )
    else:
        raw_token = (
            os.environ.get("STUDIO_WORKER_TOKEN", "").strip()
            or os.environ.get("STUDIO_SESSION_TOKEN", "").strip()
            or "loopback"
        )

    bundle_json = json.dumps({"u": gateway_url, "t": raw_token}, separators=(",", ":")).encode("utf-8")
    encoded = base64.urlsafe_b64encode(bundle_json).decode("ascii").rstrip("=")
    return {
        "pairing_code": f"mppm_pair_{encoded}",
        "gateway_url": gateway_url,
        "worker_token": raw_token,
        "status": get_module_status(),
    }


def select_account(account_id: str) -> dict[str, Any]:
    """Promote an account to priority position #1 while keeping the rest in ordered failover."""
    clean_id = _validate_account_id(account_id)
    state = _load_state()

    with _ACCOUNTS_LOCK:
        accounts = _read_accounts_unlocked()
        target = next((acc for acc in accounts if str(acc.get("id") or "") == clean_id), None)
        if target is None:
            raise StudioHttpError(404, f"Không tìm thấy tài khoản '{clean_id}'", "ACCOUNT_NOT_FOUND")
        target["enabled"] = True
        target["status"] = "active"
        target["quota_exhausted"] = False
        target["quota_exhausted_at"] = 0.0
        target["cooldown_until"] = 0.0
        target["last_error"] = ""
        if str(target.get("profile_state") or "") == "quota_exhausted":
            target["profile_state"] = "active"
        reordered = [target] + [acc for acc in accounts if str(acc.get("id") or "") != clean_id]
        _normalize_accounts_ordered(reordered)
        _write_accounts_unlocked(reordered)

    if get_execution_target(state) != "worker" and is_subprocess_running():
        _, admin_key = _get_keys(state)
        with _http_client(10.0, state=state) as client:
            en_resp = client.patch(
                f"{MUSE2API_BASE_URL}/admin/accounts/{clean_id}",
                headers={"Authorization": f"Bearer {admin_key}"},
                json={"enabled": True},
            )
            if en_resp.status_code >= 400:
                raise StudioHttpError(
                    502, "Không thể bật tài khoản đã chọn trên muse2api", "MUSE2API_ACCOUNT_FAILED"
                )
            client.post(
                f"{MUSE2API_BASE_URL}/admin/accounts/{clean_id}/reset",
                headers={"Authorization": f"Bearer {admin_key}"},
            )

    _clear_quota_exhausted()
    _maybe_boot_after_account_change(state, force_switch=True)
    return get_module_status()


def _validate_account_id(account_id: str) -> str:
    clean = str(account_id or "").strip()
    if not _SAFE_ACCOUNT_ID_RE.match(clean):
        raise StudioHttpError(400, "account_id không hợp lệ", "INVALID_ACCOUNT_ID")
    return clean


def add_profile_accounts_batch(
    raw_lines: str,
    *,
    label_prefix: str = "",
    activate: bool = True,
) -> list[dict[str, Any]]:
    """Add or update isolated companion_profile accounts with encrypted otp_url_enc."""
    parsed = parse_profile_account_lines(raw_lines, label_prefix=label_prefix)
    state = _load_state()
    if get_execution_target(state) != "worker" and (
        not detect_chromium_path()
        or os.environ.get("STUDIO_ROLE", "").strip().lower() == "gateway"
    ):
        _save_state_updates({"execution_target": "worker"})
        state = _load_state()

    now = _now()
    saved_ids: list[str] = []
    with _ACCOUNTS_LOCK:
        accounts = _read_accounts_unlocked()
        by_email = {
            str(acc.get("email") or "").strip().lower(): acc
            for acc in accounts
            if _is_pool_profile(acc) and str(acc.get("email") or "").strip()
        }
        new_count = sum(1 for item in parsed if item["email"] not in by_email)
        if len(accounts) + new_count > _MAX_ACCOUNTS:
            raise StudioHttpError(
                400, f"Chỉ lưu tối đa {_MAX_ACCOUNTS} tài khoản muse.ai", "MAX_ACCOUNTS_REACHED"
            )
        for item in parsed:
            email = item["email"]
            enc_url = security.encrypt_secret(item["otp_url"])
            enc_pin = security.encrypt_secret(item["otp_pin"]) if item["otp_pin"] else ""
            otp_host = _extract_otp_host(item["otp_url"])
            item_cookies = dict(item.get("cookies") or {})
            item_expires = dict(item.get("cookie_expires") or {})
            has_sess = bool(item_cookies.get("hatch_sess"))
            existing = by_email.get(email)
            if existing is not None:
                if item["label"]:
                    existing["label"] = item["label"]
                existing["otp_url_enc"] = enc_url
                if enc_pin:
                    existing["otp_pin_enc"] = enc_pin
                existing["otp_host"] = otp_host
                existing["enabled"] = True
                existing["status"] = "active"
                if has_sess:
                    existing["cookies"] = item_cookies
                    existing["cookie_expires"] = item_expires
                    existing["profile_state"] = "active"
                else:
                    existing["profile_state"] = "provisioning"
                existing["quota_exhausted"] = False
                existing["quota_exhausted_at"] = 0.0
                existing["cooldown_until"] = 0.0
                existing["last_error"] = ""
                saved_ids.append(str(existing["id"]))
            else:
                doc = {
                    "id": f"acc_{uuid.uuid4().hex[:10]}",
                    "label": item["label"] or email.split("@")[0],
                    "email": email,
                    "otp_url_enc": enc_url,
                    "otp_pin_enc": enc_pin,
                    "otp_host": otp_host,
                    "auth_mode": "companion_profile",
                    "profile_state": "active" if has_sess else "provisioning",
                    "display_name": "",
                    "quota_exhausted": False,
                    "quota_exhausted_at": 0.0,
                    "enabled": True,
                    "status": "active",
                    "cookies": item_cookies,
                    "cookie_expires": item_expires,
                    "created_at": now,
                    "last_used_at": 0.0,
                    "cooldown_until": 0.0,
                    "last_error": "",
                    "success_count": 0,
                    "fail_count": 0,
                    "meta": {"source": "companion"},
                }
                accounts.append(doc)
                by_email[email] = doc
                saved_ids.append(str(doc["id"]))
        _normalize_accounts_ordered(accounts)
        _write_accounts_unlocked(accounts)

    del activate
    _clear_quota_exhausted()
    fresh_state = _load_state()
    _maybe_boot_after_account_change(fresh_state, force_switch=False)
    snap_by_id = {
        a["id"]: a for a in _account_summary_snapshot(fresh_state, prefer_disk=True)["accounts"]
    }
    return [snap_by_id[aid] for aid in saved_ids if aid in snap_by_id]


def patch_account(
    account_id: str,
    *,
    label: str | None = None,
    enabled: bool | None = None,
) -> dict[str, Any]:
    """Update display label or enabled state of a saved muse.ai account/profile."""
    clean_id = _validate_account_id(account_id)
    with _ACCOUNTS_LOCK:
        accounts = _read_accounts_unlocked()
        target = next((acc for acc in accounts if str(acc.get("id") or "") == clean_id), None)
        if target is None:
            raise StudioHttpError(404, f"Không tìm thấy tài khoản '{clean_id}'", "ACCOUNT_NOT_FOUND")
        if label is not None:
            target["label"] = str(label).strip()[:80]
        if enabled is not None:
            target["enabled"] = bool(enabled)
        _write_accounts_unlocked(accounts)
        updated_doc = dict(target)

    fresh_state = _load_state()
    _maybe_boot_after_account_change(fresh_state, force_switch=False)
    snap_by_id = {
        a["id"]: a for a in _account_summary_snapshot(fresh_state, prefer_disk=True)["accounts"]
    }
    return snap_by_id.get(clean_id) or _summarize_account(updated_doc, state=fresh_state)


def _ensure_companion_worker_account(account_id: str) -> dict[str, Any]:
    clean_id = _validate_account_id(account_id)
    state = _load_state()
    if get_execution_target(state) != "worker":
        raise StudioHttpError(
            400, "Thao tác profile chỉ hỗ trợ khi kết nối Worker / App Desktop", "WORKER_REQUIRED"
        )
    if not muse2api_tunnel.hub.get_tunnel_snapshot()["connected"]:
        raise StudioHttpError(503, unready_reason_vi("awaiting_worker"), "WORKER_OFFLINE")
    accounts = list_accounts_public(prefer_disk=True, state=state)
    target = next((a for a in accounts if a["id"] == clean_id), None)
    if target is None:
        raise StudioHttpError(404, f"Không tìm thấy tài khoản '{clean_id}'", "ACCOUNT_NOT_FOUND")
    sync_worker_accounts_and_config(
        state=state, start_if_ready=False, allow_standby=True, force=False, timeout=25.0
    )
    return target


def trigger_profile_login(account_id: str) -> dict[str, Any]:
    """Ask connected desktop Muse worker to run OTP auto-login for one profile."""
    clean_id = _validate_account_id(account_id)
    _ensure_companion_worker_account(clean_id)
    try:
        resp = muse2api_tunnel.hub.request_over_tunnel(
            "POST", f"/__worker__/profiles/{clean_id}/login", timeout=90.0
        )
    except httpx.HTTPError as exc:
        raise StudioHttpError(503, f"Không kết nối được Worker muse2api: {exc}", "WORKER_OFFLINE") from exc
    if resp.status_code >= 400:
        code, detail = _parse_upstream_error(resp)
        raise StudioHttpError(
            resp.status_code, detail or "Đăng nhập OTP trên Worker thất bại", code or "PROFILE_LOGIN_FAILED"
        )
    data = resp.json() if resp.content else {}
    if isinstance(data, dict) and isinstance(data.get("profile"), dict):
        _merge_companion_profiles([data["profile"]])
    return {"ok": bool(data.get("ok", True)) if isinstance(data, dict) else True, "status": get_module_status()}


def focus_profile_window(account_id: str, *, minimize: bool = False) -> dict[str, Any]:
    """Bring an isolated Edge profile window to foreground (or minimize it) on the Worker desktop."""
    clean_id = _validate_account_id(account_id)
    _ensure_companion_worker_account(clean_id)
    action = "minimize" if minimize else "focus"
    try:
        resp = muse2api_tunnel.hub.request_over_tunnel(
            "POST", f"/__worker__/profiles/{clean_id}/{action}", timeout=15.0
        )
    except httpx.HTTPError as exc:
        raise StudioHttpError(503, f"Không kết nối được Worker muse2api: {exc}", "WORKER_OFFLINE") from exc
    if resp.status_code >= 400:
        code, detail = _parse_upstream_error(resp)
        raise StudioHttpError(
            resp.status_code, detail or "Không thể hiện cửa sổ profile", code or "PROFILE_FOCUS_FAILED"
        )
    data = resp.json() if resp.content else {}
    return {"ok": True, "account_id": clean_id, "minimized": bool(minimize), **(data if isinstance(data, dict) else {})}


def close_idle_browsers(reason: str = "") -> dict[str, Any]:
    """Ask connected desktop Muse worker to close all non-busy Edge profile windows."""
    state = _load_state()
    if get_execution_target(state) != "worker" or not muse2api_tunnel.hub.get_tunnel_snapshot()["connected"]:
        return {"ok": True, "closed": 0}
    try:
        resp = muse2api_tunnel.hub.request_over_tunnel(
            "POST",
            "/__worker__/browsers/close-idle",
            json_body={"reason": str(reason or "")[:64]},
            timeout=15.0,
        )
    except Exception as exc:
        logger.debug("Close idle Muse browsers skipped: %s", exc)
        return {"ok": False, "closed": 0}
    if resp.status_code == 404:
        return {"ok": True, "closed": 0}
    data = resp.json() if resp.content else {}
    closed = int(data.get("closed") or 0) if isinstance(data, dict) else 0
    return {"ok": resp.status_code < 400, "closed": closed}


def delete_account(account_id: str) -> dict[str, Any]:
    """Delete a muse.ai account and stop/purge its isolated browser profile if connected."""
    clean_id = _validate_account_id(account_id)
    state = _load_state()

    if get_execution_target(state) == "worker":
        with _ACCOUNTS_LOCK:
            accounts = _read_accounts_unlocked()
            kept = [acc for acc in accounts if str(acc.get("id") or "") != clean_id]
            if len(kept) == len(accounts):
                raise StudioHttpError(404, f"Không tìm thấy tài khoản '{clean_id}'", "ACCOUNT_NOT_FOUND")
            _write_accounts_unlocked(kept)
        if str(state.get("quota_exhausted_account_id") or "") == clean_id:
            _clear_quota_exhausted()
        if muse2api_tunnel.hub.get_tunnel_snapshot()["connected"]:
            try:
                muse2api_tunnel.hub.request_over_tunnel(
                    "POST", f"/__worker__/profiles/{clean_id}/purge", timeout=10.0
                )
            except Exception as exc:
                logger.debug("Worker profile purge skipped: %s", exc)
            try:
                sync_worker_accounts_and_config(
                    state=state,
                    start_if_ready=_enabled_account_count(prefer_local=True) > 0,
                    force=True,
                )
            except Exception as exc:
                logger.debug("Worker account delete sync skipped: %s", exc)
        return {"deleted": clean_id}

    if is_subprocess_running():
        _, admin_key = _get_keys(state)
        with _http_client(10.0, state=state) as client:
            resp = client.delete(
                f"{MUSE2API_BASE_URL}/admin/accounts/{clean_id}",
                headers={"Authorization": f"Bearer {admin_key}"},
            )
        if resp.status_code == 404:
            raise StudioHttpError(404, f"Không tìm thấy tài khoản '{clean_id}'", "ACCOUNT_NOT_FOUND")
        if resp.status_code >= 400:
            raise StudioHttpError(502, "Không thể xóa tài khoản trên muse2api", "MUSE2API_ACCOUNT_FAILED")
    else:
        with _ACCOUNTS_LOCK:
            accounts = _read_accounts_unlocked()
            kept = [acc for acc in accounts if str(acc.get("id") or "") != clean_id]
            if len(kept) == len(accounts):
                raise StudioHttpError(404, f"Không tìm thấy tài khoản '{clean_id}'", "ACCOUNT_NOT_FOUND")
            _write_accounts_unlocked(kept)

    if str(state.get("quota_exhausted_account_id") or "") == clean_id:
        _clear_quota_exhausted()
    if _enabled_account_count() == 0:
        stop_subprocess()
    return {"deleted": clean_id}


def _ensure_subprocess_for_account_op(
    state: dict[str, Any],
    *,
    allow_standby: bool,
    start_err_msg: str,
) -> None:
    if get_execution_target(state) == "worker":
        total = _total_account_count()
        enabled_cnt = _enabled_account_count(prefer_local=True)
        if (allow_standby and total == 0) or (not allow_standby and enabled_cnt == 0):
            raise StudioHttpError(400, unready_reason_vi("awaiting_account"), "MODULE_NOT_READY")
        info = sync_worker_accounts_and_config(
            state=state,
            start_if_ready=True,
            allow_standby=allow_standby,
            force=False,
            timeout=60.0,
        )
        if _DRIVER_OVERRIDE != "mock" and info and not info.get("chromium_available"):
            raise StudioHttpError(400, unready_reason_vi("missing_chromium"), "MODULE_NOT_READY")
        if not info.get("running"):
            err = str(info.get("runtime_error") or start_err_msg)
            raise StudioHttpError(502, err, "MODULE_START_FAILED")
        return
    if is_subprocess_running():
        return
    if not _is_source_installed(_current_dir()) and not os.environ.get("PYTEST_CURRENT_TEST"):
        install_or_update_source(DEFAULT_PINNED_COMMIT)
    can_start, reason = _can_start_subprocess(state, allow_standby=allow_standby)
    if not can_start:
        raise StudioHttpError(400, unready_reason_vi(reason), "MODULE_NOT_READY")
    if not start_subprocess(wait_healthy=True, timeout=20.0, allow_standby=allow_standby):
        raise StudioHttpError(502, _RUNTIME_ERROR or start_err_msg, "MODULE_START_FAILED")


def _release_standby_context(client: Any, admin_key: str, account_id: str) -> None:
    """Toggle enabled True->False so upstream BrowserDriver releases temporary standby context/tabs."""
    headers = {"Authorization": f"Bearer {admin_key}"}
    client.patch(f"{MUSE2API_BASE_URL}/admin/accounts/{account_id}", headers=headers, json={"enabled": True})
    client.patch(f"{MUSE2API_BASE_URL}/admin/accounts/{account_id}", headers=headers, json={"enabled": False})


def renew_accounts(account_id: str = "") -> dict[str, Any]:
    """Refresh/inspect target account(s); in worker mode delegates to merged check+refresh flow."""
    state = _load_state()
    if not state.get("enabled", True):
        raise StudioHttpError(400, "Module muse2api đang tắt", "MODULE_DISABLED")

    clean_id = _validate_account_id(account_id) if str(account_id or "").strip() else ""
    is_worker = get_execution_target(state) == "worker"
    if is_worker and clean_id:
        res = test_account(clean_id)
        return {
            "results": [
                {
                    "account_id": res["account_id"],
                    "ok": res["ok"],
                    "error": "" if res["ok"] else res["message"],
                }
            ],
            "status": res["status"],
        }

    _ensure_subprocess_for_account_op(
        state,
        allow_standby=bool(clean_id),
        start_err_msg="Không thể khởi động muse2api để làm mới phiên",
    )

    pub_snap = _account_summary_snapshot(state)
    pub_accounts = pub_snap["accounts"]
    active_ids = [str(a["id"]) for a in pub_accounts if a.get("is_active") and a.get("id")]
    if not active_ids and pub_snap.get("active_account_id"):
        active_ids = [str(pub_snap["active_account_id"])]
    if clean_id:
        targets = [clean_id]
    else:
        targets = [_validate_account_id(aid) for aid in active_ids]
        if not targets:
            raise StudioHttpError(
                400,
                "Chưa có tài khoản muse.ai khả dụng để làm mới",
                "NO_ACTIVE_ACCOUNT",
            )

    _, admin_key = _get_keys(state)
    active_set = set(active_ids)
    results: list[dict[str, Any]] = []
    with _http_client(45.0, state=state) as client:
        try:
            for aid in targets:
                resp = client.post(
                    f"{MUSE2API_BASE_URL}/admin/accounts/{aid}/renew",
                    headers={"Authorization": f"Bearer {admin_key}"},
                )
                if resp.status_code == 404:
                    raise StudioHttpError(404, f"Không tìm thấy tài khoản '{aid}'", "ACCOUNT_NOT_FOUND")
                if resp.status_code >= 400:
                    results.append({"account_id": aid, "ok": False, "error": f"HTTP {resp.status_code}"})
                else:
                    body = resp.json() if resp.content else {}
                    if not isinstance(body, dict):
                        body = {}
                    ok = bool(body.get("ok", True))
                    if ok:
                        client.post(
                            f"{MUSE2API_BASE_URL}/admin/accounts/{aid}/reset",
                            headers={"Authorization": f"Bearer {admin_key}"},
                        )
                    if not is_worker and aid not in active_set:
                        _release_standby_context(client, admin_key, aid)
                    results.append(
                        {
                            "account_id": aid,
                            "ok": ok,
                            "error": str(body.get("error") or ""),
                        }
                    )
        finally:
            if is_worker:
                if _enabled_account_count(prefer_local=True) == 0:
                    try:
                        sync_worker_accounts_and_config(state=state, start_if_ready=False, force=True)
                    except Exception:
                        pass
            elif _enabled_account_count() == 0:
                stop_subprocess()
    quota_id = str(_load_state().get("quota_exhausted_account_id") or "")
    if quota_id and any(r["ok"] and r["account_id"] == quota_id for r in results):
        _clear_quota_exhausted()
    return {"results": results, "status": get_module_status()}


def _format_quota_check_message(label: str, quota: dict[str, Any] | None) -> str:
    if not isinstance(quota, dict) or not quota.get("found"):
        return f"Tài khoản '{label}' đăng nhập muse.ai hợp lệ"
    parts: list[str] = []
    pct = quota.get("used_pct")
    if isinstance(pct, (int, float)):
        plan = str(quota.get("plan") or "Free").strip()
        parts.append(f"{plan} {pct:g}%")
    extra_pct = quota.get("extra_used_pct")
    extra_left = str(quota.get("extra_left") or "").strip()
    if isinstance(extra_pct, (int, float)) and extra_left:
        parts.append(f"Thêm {extra_pct:g}% ({extra_left})")
    elif extra_left:
        parts.append(f"Thêm {extra_left}")
    elif isinstance(extra_pct, (int, float)):
        parts.append(f"Thêm {extra_pct:g}%")
    resets_at = str(quota.get("resets_at") or "").strip()
    if resets_at:
        parts.append(f"hồi {resets_at}")
    detail = " · ".join(parts)
    if detail:
        return f"Tài khoản '{label}' hoạt động tốt · {detail}"
    return f"Tài khoản '{label}' đăng nhập muse.ai hợp lệ"


def _persist_account_check_result(
    account_id: str,
    *,
    ok: bool,
    quota: dict[str, Any] | None = None,
    display_name: str = "",
    worker_quota_exhausted: bool | None = None,
    worker_quota_exhausted_at: float | None = None,
    worker_cooldown_until: float | None = None,
    error_state: str = "",
    error_message: str = "",
) -> None:
    now = _now()
    with _ACCOUNTS_LOCK:
        accounts = _read_accounts_unlocked()
        target = next((a for a in accounts if str(a.get("id") or "") == account_id), None)
        if target is None:
            return
        if ok:
            if isinstance(quota, dict):
                meta = dict(target.get("meta")) if isinstance(target.get("meta"), dict) else {}
                saved_q = dict(quota)
                saved_q["weekly_used_pct"] = quota.get("used_pct")
                meta["quota"] = saved_q
                target["meta"] = meta
            if display_name:
                target["display_name"] = display_name
                cur_label = str(target.get("label") or "").strip()
                email_val = str(target.get("email") or "").strip()
                email_prefix = email_val.split("@")[0] if email_val else ""
                if not cur_label or cur_label in {email_val, email_prefix, "muse.ai"}:
                    target["label"] = display_name
            _expire_account_cooldown_unlocked(target, now_ts=now)
            still_cooldown = (
                bool(worker_quota_exhausted)
                or _is_account_in_quota_cooldown(target, now_ts=now)
            )
            if still_cooldown and (
                float(target.get("cooldown_until") or 0.0) <= 0.0
                or now < float(target.get("cooldown_until") or 0.0)
            ):
                resets_at = str((quota or {}).get("resets_at") or "")
                q_at = float(
                    worker_quota_exhausted_at
                    or target.get("quota_exhausted_at")
                    or now
                )
                target["quota_exhausted"] = True
                target["quota_exhausted_at"] = q_at
                cd = (
                    float(worker_cooldown_until)
                    if worker_cooldown_until and worker_cooldown_until > now
                    else _compute_quota_cooldown_until(q_at, resets_at)
                )
                if cd > now:
                    target["cooldown_until"] = cd
                target["profile_state"] = "quota_exhausted"
                target["status"] = "cooling"
            else:
                target["quota_exhausted"] = False
                target["quota_exhausted_at"] = 0.0
                target["cooldown_until"] = 0.0
                target["profile_state"] = "active"
                target["status"] = "active"
                target["last_error"] = ""
        else:
            if error_state in _VALID_PROFILE_STATES:
                target["profile_state"] = error_state
            if error_message:
                target["last_error"] = error_message[:240]
        _write_accounts_unlocked(accounts)


def test_account(account_id: str = "") -> dict[str, Any]:
    """Verify & refresh muse.ai session, cookies, display name, and dual-tier Usage quota via Chromium."""
    state = _load_state()
    if not state.get("enabled", True):
        raise StudioHttpError(400, "Module muse2api đang tắt", "MODULE_DISABLED")

    snap = _account_summary_snapshot(state)
    pub_accounts = snap["accounts"]
    active_ids = {str(a["id"]) for a in pub_accounts if a.get("is_active") and a.get("id")}
    if snap.get("active_account_id"):
        active_ids.add(str(snap["active_account_id"]))
    if str(account_id or "").strip():
        clean_id = _validate_account_id(account_id)
        target = next((a for a in pub_accounts if a["id"] == clean_id), None)
        if target is None:
            raise StudioHttpError(404, f"Không tìm thấy tài khoản '{clean_id}'", "ACCOUNT_NOT_FOUND")
    else:
        target = (
            next((a for a in pub_accounts if a.get("id") == snap["active_account_id"]), None)
            or (pub_accounts[0] if pub_accounts else None)
        )
        if target is None:
            raise StudioHttpError(
                400, "Chưa có tài khoản muse.ai để kiểm tra", "NO_ACTIVE_ACCOUNT"
            )
        clean_id = _validate_account_id(str(target["id"]))

    was_active = clean_id in active_ids
    label = str(target.get("label") or clean_id)
    _ensure_subprocess_for_account_op(
        state,
        allow_standby=True,
        start_err_msg="Không thể khởi động muse2api để kiểm tra tài khoản",
    )

    _, admin_key = _get_keys(state)
    t0 = time.monotonic()
    ok = False
    busy = False
    quota: dict[str, Any] | None = None
    msg = ""

    with _http_client(65.0, state=state) as client:
        is_worker = get_execution_target(state) == "worker"
        running_flag = True if is_worker else is_subprocess_running()
        try:
            try:
                resp = client.get(
                    f"{MUSE2API_BASE_URL}/admin/accounts/{clean_id}/quota",
                    params={"refresh": "true"},
                    headers={"Authorization": f"Bearer {admin_key}"},
                )
            except httpx.HTTPError as exc:
                msg = f"Kiểm tra '{label}' thất bại: {exc}"
                _persist_account_check_result(clean_id, ok=False, error_message=msg)
            else:
                if resp.status_code == 404:
                    raise StudioHttpError(404, f"Không tìm thấy tài khoản '{clean_id}'", "ACCOUNT_NOT_FOUND")
                if resp.status_code == 409:
                    ok = True
                    busy = True
                    quota = target.get("quota")
                    msg = f"Tài khoản '{label}' đang xử lý tác vụ (phiên hoạt động tốt)"
                elif resp.status_code >= 400:
                    code, detail = _parse_upstream_error(resp)
                    err_state = ""
                    if (
                        resp.status_code in {401, 403}
                        or "auth" in code.lower()
                        or any(tok in detail.lower() for tok in ("login", "sign in", "cookie", "expired", "rejected", "hết hạn"))
                    ):
                        err_state = (
                            "needs_manual_action"
                            if "xác minh con người" in detail.lower()
                            else "error"
                        )
                        msg = f"Phiên '{label}' hết hạn hoặc bị từ chối: {detail[:140]}"
                    else:
                        msg = f"Kiểm tra '{label}' thất bại ({resp.status_code}): {detail[:140]}"
                    _persist_account_check_result(
                        clean_id, ok=False, error_state=err_state, error_message=msg
                    )
                else:
                    body = resp.json() if resp.content else {}
                    if not isinstance(body, dict):
                        body = {}
                    raw_q = body.get("quota")
                    quota = _summarize_quota(raw_q)
                    ok = True
                    disp = str(body.get("display_name") or "").strip()[:80]
                    w_qex = body.get("quota_exhausted") if isinstance(body.get("quota_exhausted"), bool) else None
                    w_qat = float(body["quota_exhausted_at"]) if isinstance(body.get("quota_exhausted_at"), (int, float)) else None
                    w_cd = float(body["cooldown_until"]) if isinstance(body.get("cooldown_until"), (int, float)) else None
                    _persist_account_check_result(
                        clean_id,
                        ok=True,
                        quota=quota,
                        display_name=disp,
                        worker_quota_exhausted=w_qex,
                        worker_quota_exhausted_at=w_qat,
                        worker_cooldown_until=w_cd,
                    )
                    if not is_worker and was_active and running_flag:
                        try:
                            client.post(
                                f"{MUSE2API_BASE_URL}/admin/accounts/{clean_id}/reset",
                                headers={"Authorization": f"Bearer {admin_key}"},
                            )
                        except Exception:
                            pass
                    if str(_load_state().get("quota_exhausted_account_id") or "") == clean_id:
                        _clear_quota_exhausted()
                    msg = _format_quota_check_message(disp or label, quota)
        finally:
            if not is_worker and not was_active and running_flag:
                try:
                    _release_standby_context(client, admin_key, clean_id)
                except Exception:
                    pass
            if is_worker:
                if _enabled_account_count(prefer_local=True) == 0:
                    try:
                        sync_worker_accounts_and_config(state=state, start_if_ready=False, force=True)
                    except Exception:
                        pass
            elif _enabled_account_count() == 0:
                stop_subprocess()

    return {
        "ok": ok,
        "busy": busy,
        "account_id": clean_id,
        "latency_ms": round((time.monotonic() - t0) * 1000),
        "quota": quota,
        "message": msg,
        "status": get_module_status(),
    }


def is_enabled() -> bool:
    return bool(_load_state().get("enabled", True))


def is_ready() -> bool:
    state = _load_state()
    if not state.get("enabled", True):
        return False
    if get_execution_target(state) == "worker":
        tunnel = muse2api_tunnel.hub.get_tunnel_snapshot()
        if not tunnel["connected"] or _enabled_account_count(prefer_local=True) == 0:
            return False
        info = tunnel.get("remote_info") or {}
        if info.get("running"):
            return True
        return _DRIVER_OVERRIDE == "mock" or bool(info.get("chromium_available"))
    if is_subprocess_running():
        return True
    if _DRIVER_OVERRIDE == "mock" and _is_source_installed(_current_dir()):
        return True
    return bool(detect_chromium_path()) and _enabled_account_count() >= 1


def unready_reason_vi(reason: str = "") -> str:
    code = reason
    if not code:
        state = _load_state()
        target = get_execution_target(state)
        if target == "external_api":
            if not state.get("enabled", True):
                code = "disabled"
            elif not str(_public_external_api_config(state).get("base_url") or "").strip():
                return "Chưa cấu hình Base URL API Muse bên thứ 3 trong Cài đặt -> Module"
            else:
                code = "running"
        elif target == "worker":
            tunnel = muse2api_tunnel.hub.get_tunnel_snapshot()
            info = tunnel.get("remote_info") or {}
            code = _resolve_runtime_state(
                state,
                chromium_ok=bool(info.get("chromium_available")),
                enabled_accounts=_enabled_account_count(prefer_local=True),
                running=bool(info.get("running")),
                source_installed=bool(info.get("source_installed")),
                execution_target="worker",
                worker_connected=bool(tunnel["connected"]),
                runtime_error=str(info.get("runtime_error") or ""),
            )
        else:
            _, code = _can_start_subprocess(state)
    if code == "disabled":
        return "Module muse2api đang tắt trong Cài đặt -> Module"
    if code == "awaiting_worker":
        return "Chưa kết nối Extension trình duyệt hoặc Worker cho muse2api"
    if code == "missing_chromium":
        if get_execution_target() == "worker":
            return "Máy Worker chưa cài Chrome/Edge/Chromium để chạy muse2api"
        return "Máy chủ chưa cài Chromium/Chrome để chạy driver muse2api"
    if code == "awaiting_account":
        if get_execution_target() == "external_api":
            return "Chưa cấu hình Base URL API Muse bên thứ 3 trong Cài đặt -> Module"
        if _total_account_count() > 0:
            return "Chưa có tài khoản muse.ai khả dụng trong Cài đặt -> Module"
        return "Chưa thêm tài khoản muse.ai trong Cài đặt -> Module"
    if code == "not_installed":
        return "Chưa tải mã nguồn muse2api (Agent có thể chạy cập nhật qua MCP)"
    return "Module muse2api chưa sẵn sàng"


def ensure_running_for_request() -> dict[str, Any]:
    """Lazy-start (and bootstrap pinned source once if needed) before serving generation/chat."""
    state = _load_state()
    if not state.get("enabled", True):
        raise StudioHttpError(400, unready_reason_vi("disabled"), "GENERATOR_KEY_MISSING")
    target = get_execution_target(state)
    if target == "external_api":
        if not str(_public_external_api_config(state).get("base_url") or "").strip():
            raise StudioHttpError(400, unready_reason_vi("awaiting_account"), "GENERATOR_KEY_MISSING")
        return state
    if target == "worker":
        if _enabled_account_count(prefer_local=True) == 0:
            raise StudioHttpError(400, unready_reason_vi("awaiting_account"), "GENERATOR_KEY_MISSING")
        info = sync_worker_accounts_and_config(
            state=state,
            start_if_ready=True,
            allow_standby=False,
            force=False,
            timeout=60.0,
        )
        if _DRIVER_OVERRIDE != "mock" and info and not info.get("chromium_available"):
            raise StudioHttpError(400, unready_reason_vi("missing_chromium"), "GENERATOR_KEY_MISSING")
        if not info.get("running"):
            raise StudioHttpError(
                502,
                str(info.get("runtime_error") or "Worker chưa khởi động được muse2api"),
                "MUSE2API_UNAVAILABLE",
            )
        return _load_state()
    if _DRIVER_OVERRIDE != "mock":
        if not detect_chromium_path():
            raise StudioHttpError(400, unready_reason_vi("missing_chromium"), "GENERATOR_KEY_MISSING")
        if _enabled_account_count() == 0:
            raise StudioHttpError(400, unready_reason_vi("awaiting_account"), "GENERATOR_KEY_MISSING")

    if not _is_source_installed(_current_dir()):
        install_or_update_source(DEFAULT_PINNED_COMMIT)
        state = _load_state()

    if is_subprocess_running() or start_subprocess(wait_healthy=True, timeout=20.0):
        return state
    raise StudioHttpError(502, _RUNTIME_ERROR or "Không thể khởi động module muse2api", "MUSE2API_UNAVAILABLE")


def get_bootstrap_summary() -> dict[str, Any]:
    """Fast cached summary for GET /api/studio/bootstrap (never blocks on network or subprocess spawn)."""
    state = _load_state()
    target = get_execution_target(state)
    ext_pub = _public_external_api_config(state)
    tunnel = (
        muse2api_tunnel.hub.get_tunnel_snapshot()
        if target == "worker"
        else {"connected": False, "worker_id": "", "hostname": "", "remote_info": {}}
    )
    remote_info = tunnel.get("remote_info") or {}
    cur_dir = _current_dir()
    if target == "external_api":
        source_installed = True
        running = bool(state.get("enabled", True) and ext_pub["base_url"])
        chromium_ok = False
    elif target == "worker":
        source_installed = bool(remote_info.get("source_installed")) if tunnel["connected"] else False
        running = bool(tunnel["connected"] and remote_info.get("running"))
        chromium_ok = bool(remote_info.get("chromium_available")) if tunnel["connected"] else False
    else:
        source_installed = _is_source_installed(cur_dir)
        running = is_subprocess_running()
        chromium_ok = bool(detect_chromium_path())
    installed_commit = str(
        (remote_info.get("installed_commit") if target == "worker" and tunnel["connected"] else "")
        or state.get("installed_commit")
        or ""
    )
    latest_commit = str(state.get("latest_commit") or "")
    snap = _account_summary_snapshot(state, prefer_disk=True)
    enabled_count = sum(
        1 for a in snap["accounts"] if a.get("enabled") and str(a.get("status") or "active") != "invalid"
    )
    if target == "external_api":
        ready = bool(state.get("enabled", True) and ext_pub["base_url"])
    elif target == "worker":
        ready = (
            bool(state.get("enabled", True))
            and bool(tunnel["connected"])
            and enabled_count >= 1
            and (running or _DRIVER_OVERRIDE == "mock" or chromium_ok)
        )
    else:
        ready = bool(state.get("enabled", True)) and (
            running
            or (_DRIVER_OVERRIDE == "mock" and source_installed)
            or (chromium_ok and enabled_count >= 1)
        )
    return {
        "enabled": bool(state.get("enabled", True)),
        "execution_target": target,
        "worker_connected": bool(tunnel["connected"]),
        "worker_id": str(tunnel["worker_id"]),
        "worker_hostname": str(tunnel["hostname"]),
        "state": _resolve_runtime_state(
            state,
            chromium_ok=chromium_ok,
            enabled_accounts=enabled_count,
            running=running,
            source_installed=source_installed,
            execution_target=target,
            worker_connected=bool(tunnel["connected"]),
            runtime_error=str(remote_info.get("runtime_error") or "") if target == "worker" else None,
        ),
        "ready": ready,
        "source_installed": source_installed,
        "installed_commit": installed_commit,
        "installed_version": str(
            (remote_info.get("installed_version") if target == "worker" and tunnel["connected"] else "")
            or state.get("installed_version")
            or _read_installed_version(cur_dir)
        ),
        "latest_commit": latest_commit,
        "update_available": _compute_update_available(installed_commit, latest_commit),
        "last_checked_at": float(state.get("last_checked_at") or 0.0),
        "account_count": enabled_count,
        "active_account_id": snap["active_account_id"],
        "active_account_label": snap["active_account_label"],
        "standby_account_count": snap["standby_account_count"],
        "manual_action_count": snap["manual_action_count"],
        "quota_exhausted": snap["quota_exhausted"],
        "quota_message": snap["quota_message"],
        "chromium_available": chromium_ok,
        "local_chromium_available": bool(detect_chromium_path()),
    }


def get_module_status() -> dict[str, Any]:
    """Full masked status for Settings -> Module and MCP tool studio_manage_module."""
    state = _load_state()
    target = get_execution_target(state)
    ext_pub = _public_external_api_config(state)
    tunnel = (
        muse2api_tunnel.hub.get_tunnel_snapshot()
        if target == "worker"
        else {"connected": False, "worker_id": "", "hostname": "", "remote_info": {}}
    )
    remote_info = tunnel.get("remote_info") or {}
    cur_dir = _current_dir()
    prev_dir = _previous_dir()
    if target == "external_api":
        source_installed = True
        has_previous = False
        running = bool(state.get("enabled", True) and ext_pub["base_url"])
        chromium_ok = False
        runtime_error = ""
        logs = []
    elif target == "worker":
        source_installed = bool(remote_info.get("source_installed")) if tunnel["connected"] else False
        has_previous = bool(remote_info.get("has_previous_version")) if tunnel["connected"] else False
        running = bool(tunnel["connected"] and remote_info.get("running"))
        chromium_ok = bool(remote_info.get("chromium_available")) if tunnel["connected"] else False
        runtime_error = str(remote_info.get("runtime_error") or "") if tunnel["connected"] else ""
        logs = [str(x) for x in (remote_info.get("logs") or [])] if tunnel["connected"] else []
    else:
        source_installed = _is_source_installed(cur_dir)
        has_previous = _is_source_installed(prev_dir)
        running = is_subprocess_running()
        chromium_ok = bool(detect_chromium_path())
        runtime_error = _RUNTIME_ERROR
        with _LOGS_LOCK:
            logs = list(_LOG_LINES)
    installed_commit = str(
        (remote_info.get("installed_commit") if target == "worker" and tunnel["connected"] else "")
        or state.get("installed_commit")
        or ""
    )
    latest_commit = str(state.get("latest_commit") or "")
    snap = _account_summary_snapshot(state, prefer_disk=False)
    enabled_count = sum(
        1 for a in snap["accounts"] if a.get("enabled") and str(a.get("status") or "active") != "invalid"
    )
    if target == "external_api":
        ready = bool(state.get("enabled", True) and ext_pub["base_url"])
    elif target == "worker":
        ready = (
            bool(state.get("enabled", True))
            and bool(tunnel["connected"])
            and enabled_count >= 1
            and (running or _DRIVER_OVERRIDE == "mock" or chromium_ok)
        )
    else:
        ready = bool(state.get("enabled", True)) and (
            running
            or (_DRIVER_OVERRIDE == "mock" and source_installed)
            or (chromium_ok and enabled_count >= 1)
        )
    return {
        "module_id": MODULE_ID,
        "repo": UPSTREAM_REPO,
        "pinned_commit": DEFAULT_PINNED_COMMIT,
        "enabled": bool(state.get("enabled", True)),
        "execution_target": target,
        "worker_connected": bool(tunnel["connected"]),
        "worker_id": str(tunnel["worker_id"]),
        "worker_hostname": str(tunnel["hostname"]),
        "state": _resolve_runtime_state(
            state,
            chromium_ok=chromium_ok,
            enabled_accounts=enabled_count,
            running=running,
            source_installed=source_installed,
            execution_target=target,
            worker_connected=bool(tunnel["connected"]),
            runtime_error=runtime_error,
        ),
        "ready": ready,
        "running": running,
        "port": MUSE2API_PORT,
        "cdp_port": MUSE2API_CDP_PORT,
        "check_interval_hours": int(state.get("check_interval_hours") or 24),
        "source_installed": source_installed,
        "has_previous_version": has_previous,
        "installed_commit": installed_commit,
        "installed_version": str(
            (remote_info.get("installed_version") if target == "worker" and tunnel["connected"] else "")
            or state.get("installed_version")
            or _read_installed_version(cur_dir)
        ),
        "previous_commit": str(
            (remote_info.get("previous_commit") if target == "worker" and tunnel["connected"] else "")
            or state.get("previous_commit")
            or ""
        ),
        "latest_commit": latest_commit,
        "latest_commit_date": str(state.get("latest_commit_date") or ""),
        "latest_commit_message": str(state.get("latest_commit_message") or ""),
        "latest_tag": str(state.get("latest_tag") or ""),
        "last_checked_at": float(state.get("last_checked_at") or 0.0),
        "update_available": _compute_update_available(installed_commit, latest_commit),
        "last_check_error": str(state.get("last_check_error") or ""),
        "runtime_error": runtime_error,
        "chromium_available": chromium_ok,
        "local_chromium_available": bool(detect_chromium_path()),
        "active_account_id": snap["active_account_id"],
        "active_account_label": snap["active_account_label"],
        "standby_account_count": snap["standby_account_count"],
        "manual_action_count": snap["manual_action_count"],
        "quota_exhausted": False if target == "external_api" else snap["quota_exhausted"],
        "quota_message": "" if target == "external_api" else snap["quota_message"],
        "external_api": ext_pub,
        "accounts": snap["accounts"],
        "logs": logs,
    }


def _file_to_data_url(path: Path) -> str:
    mime = mimetypes.guess_type(str(path))[0] or "image/png"
    b64 = base64.b64encode(path.read_bytes()).decode("ascii")
    return f"data:{mime};base64,{b64}"


def _file_to_rgb_data_url(path: Path, *, compact_threshold_bytes: int = 220_000) -> str:
    """Encode image as a 24-bit RGB data URL, flattening alpha and JPEG-compacting large files for tunnel speed."""
    try:
        raw_size = path.stat().st_size
        with Image.open(path) as opened:
            if "A" in opened.getbands():
                rgba = opened.convert("RGBA")
                rgb = Image.new("RGB", rgba.size, (255, 255, 255))
                rgb.paste(rgba, mask=rgba.getchannel("A"))
            elif opened.mode != "RGB":
                rgb = opened.convert("RGB")
            else:
                rgb = opened

            if raw_size > compact_threshold_bytes:
                if max(rgb.size) > 1440:
                    rgb = rgb.copy()
                    rgb.thumbnail((1440, 1440), Image.Resampling.LANCZOS)
                buf = io.BytesIO()
                rgb.save(buf, format="JPEG", quality=85, optimize=True)
                jpeg_bytes = buf.getvalue()
                if len(jpeg_bytes) < raw_size or opened.mode != "RGB":
                    b64 = base64.b64encode(jpeg_bytes).decode("ascii")
                    return f"data:image/jpeg;base64,{b64}"
            elif opened.mode != "RGB":
                buf = io.BytesIO()
                rgb.save(buf, format="PNG")
                b64 = base64.b64encode(buf.getvalue()).decode("ascii")
                return f"data:image/png;base64,{b64}"
    except (UnidentifiedImageError, OSError, ValueError):
        pass
    return _file_to_data_url(path)


def _download_loopback_media(media_url: str, *, regex: re.Pattern[str]) -> bytes:
    parsed = httpx.URL(str(media_url or "").strip())
    name = Path(parsed.path).name
    if not regex.match(name):
        raise StudioHttpError(502, f"Tên tệp media muse2api không hợp lệ: {name}", "INVALID_MUSE2API_MEDIA")
    with _http_client(120.0) as client:
        resp = client.get(f"{MUSE2API_BASE_URL}/v1/media/{name}")
    if resp.status_code >= 400 or not resp.content:
        raise StudioHttpError(502, "Không tải được media từ muse2api", "EMPTY_GENERATED_MEDIA")
    return resp.content


def _parse_upstream_error(resp: httpx.Response) -> tuple[str, str]:
    try:
        err = resp.json().get("error") or {}
        if isinstance(err, dict):
            return str(err.get("code") or ""), str(err.get("message") or resp.text)
    except Exception:
        pass
    return "", resp.text


def _submit_and_poll_task(
    *,
    submit_path: str,
    poll_prefix: str,
    payload: dict[str, Any],
    api_key: str,
    admin_key: str,
    cancel_event: threading.Event,
    timeout_sec: float,
    kind_label: str,
) -> dict[str, Any]:
    cur_api_key, cur_admin_key = api_key, admin_key
    tried_failover_ids: set[str] = set()
    deadline = time.monotonic() + timeout_sec
    with _http_client(90.0) as client:
        for _attempt in range(_MAX_ACCOUNTS + 1):
            try:
                submit_resp = client.post(
                    f"{MUSE2API_BASE_URL}{submit_path}",
                    headers={"Authorization": f"Bearer {cur_api_key}"},
                    json=payload,
                )
            except httpx.TimeoutException as exc:
                raise StudioHttpError(
                    504,
                    f"Đường hầm muse2api quá thời gian chờ khi gửi lệnh {kind_label} (kiểm tra kết nối Extension và VPN): {exc}",
                    "GENERATOR_TIMEOUT",
                ) from exc
            except httpx.HTTPError as exc:
                raise StudioHttpError(
                    502,
                    f"Lỗi kết nối đường hầm muse2api khi gửi lệnh {kind_label}: {exc}",
                    f"MUSE2API_{kind_label.upper()}_FAILED",
                ) from exc
            if submit_resp.status_code >= 400:
                code, detail = _parse_upstream_error(submit_resp)
                if (
                    _is_quota_error(submit_resp.status_code, code, detail)
                    and not cancel_event.is_set()
                    and _try_auto_failover_worker_account(detail, tried_failover_ids)
                ):
                    cur_api_key, cur_admin_key = _get_keys(_load_state())
                    continue
                _raise_if_quota_exhausted(submit_resp.status_code, code, detail)
                _raise_if_feature_unavailable(submit_resp.status_code, code, detail)
                _raise_if_auth_or_region_error(submit_resp.status_code, code, detail)
                raise StudioHttpError(
                    502,
                    f"muse2api {kind_label} lỗi ({submit_resp.status_code}): {detail[:280]}",
                    f"MUSE2API_{kind_label.upper()}_FAILED",
                )
            task_id = str(submit_resp.json().get("id") or "").strip()
            if not task_id:
                raise StudioHttpError(
                    502, f"muse2api không trả về task_id {kind_label}", f"MUSE2API_{kind_label.upper()}_FAILED"
                )

            consecutive_poll_errors = 0
            retry_failover = False
            while True:
                if cancel_event.is_set():
                    try:
                        client.post(
                            f"{MUSE2API_BASE_URL}/admin/tasks/{task_id}/cancel",
                            headers={"Authorization": f"Bearer {cur_admin_key}"},
                            timeout=5.0,
                        )
                    except Exception:
                        pass
                    raise StudioHttpError(499, "Đã hủy sinh cảnh", "GENERATION_CANCELLED")
                if time.monotonic() > deadline:
                    try:
                        client.post(
                            f"{MUSE2API_BASE_URL}/admin/tasks/{task_id}/cancel",
                            headers={"Authorization": f"Bearer {cur_admin_key}"},
                            timeout=5.0,
                        )
                    except Exception:
                        pass
                    raise StudioHttpError(504, f"muse2api {kind_label} quá thời gian chờ", "GENERATOR_TIMEOUT")

                try:
                    poll_resp = client.get(
                        f"{MUSE2API_BASE_URL}{poll_prefix}/{task_id}",
                        headers={"Authorization": f"Bearer {cur_api_key}"},
                        timeout=20.0,
                    )
                except httpx.HTTPError as exc:
                    consecutive_poll_errors += 1
                    if consecutive_poll_errors <= 4 and time.monotonic() <= deadline and not cancel_event.is_set():
                        time.sleep(2.0)
                        continue
                    raise StudioHttpError(
                        502,
                        f"Mất kết nối đường hầm muse2api khi chờ {kind_label}: {exc}",
                        f"MUSE2API_{kind_label.upper()}_FAILED",
                    ) from exc
                consecutive_poll_errors = 0
                if poll_resp.status_code >= 400:
                    raise StudioHttpError(
                        502,
                        f"muse2api poll {kind_label} lỗi ({poll_resp.status_code})",
                        f"MUSE2API_{kind_label.upper()}_FAILED",
                    )
                task_view = poll_resp.json()
                status = str(task_view.get("status") or "").lower()
                if status == "succeeded":
                    _clear_quota_exhausted()
                    return dict(task_view.get("result") or {})
                if status in {"failed", "cancelled"}:
                    err_obj = task_view.get("error") or {}
                    err_code = str(err_obj.get("code") or "") if isinstance(err_obj, dict) else ""
                    err_msg = (
                        err_obj.get("message")
                        if isinstance(err_obj, dict)
                        else str(err_obj)
                    ) or status
                    if (
                        status == "failed"
                        and _is_quota_error(0, err_code, str(err_msg))
                        and not cancel_event.is_set()
                        and _try_auto_failover_worker_account(str(err_msg), tried_failover_ids)
                    ):
                        cur_api_key, cur_admin_key = _get_keys(_load_state())
                        retry_failover = True
                        break
                    _raise_if_quota_exhausted(0, err_code, str(err_msg))
                    _raise_if_feature_unavailable(0, err_code, str(err_msg))
                    _raise_if_auth_or_region_error(0, err_code, str(err_msg))
                    raise StudioHttpError(
                        502,
                        f"muse2api {kind_label} thất bại: {str(err_msg)[:320]}",
                        f"MUSE2API_{kind_label.upper()}_FAILED",
                    )
                time.sleep(1.5)
            if retry_failover:
                continue
    raise StudioHttpError(429, "Tất cả tài khoản muse.ai đã hết quota", "MUSE2API_QUOTA_EXCEEDED")


def _external_api_headers(ext_dec: dict[str, Any]) -> dict[str, str]:
    headers: dict[str, str] = {"Accept": "application/json"}
    api_key = str(ext_dec.get("api_key") or "").strip()
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    raw_hdrs = str(ext_dec.get("headers_json") or "").strip()
    if raw_hdrs:
        try:
            parsed = json.loads(raw_hdrs)
            if isinstance(parsed, dict):
                for k, v in parsed.items():
                    if isinstance(k, str) and isinstance(v, str) and v.strip():
                        headers[k] = v.replace("{{api_key}}", api_key)
        except ValueError:
            pass
    return headers


def _extract_jmes_text(expr: str, body: Any) -> str:
    if not expr or body is None:
        return ""
    try:
        val = jmespath.search(expr, body)
    except Exception:
        return ""
    if isinstance(val, str):
        return val.strip()
    if isinstance(val, list) and val and isinstance(val[0], str):
        return val[0].strip()
    return ""


def _decode_data_url_bytes(text: str) -> bytes:
    header, sep, b64 = text.partition(",")
    if not sep or ";base64" not in header.lower():
        raise StudioHttpError(502, "Data URL media từ API Muse không hợp lệ", "EMPTY_GENERATED_MEDIA")
    return base64.b64decode(b64)


def _http_origin(raw_url: str) -> tuple[str, str, int]:
    try:
        parsed = urlsplit(str(raw_url or "").strip())
        scheme = parsed.scheme.lower()
        host = (parsed.hostname or "").lower()
        port = parsed.port or (443 if scheme == "https" else 80 if scheme == "http" else 0)
        return (scheme, host, port)
    except ValueError:
        return ("", "", 0)


def _download_external_media_bytes(raw_ref: str, *, base_url: str, headers: dict[str, str]) -> bytes:
    ref = str(raw_ref or "").strip()
    if not ref:
        raise StudioHttpError(502, "API Muse bên thứ 3 không trả về đường dẫn media", "EMPTY_GENERATED_MEDIA")
    if ref.startswith("data:"):
        return _decode_data_url_bytes(ref)
    if ref.startswith("/"):
        target_url = f"{base_url.rstrip('/')}{ref}"
    elif ref.startswith(("http://", "https://")):
        target_url = ref
    else:
        return base64.b64decode(ref)

    same_origin = bool(base_url) and _http_origin(target_url) == _http_origin(base_url)
    validated = provider_registry._validate_outbound_url(
        target_url, label="URL media API Muse", untrusted_hop=(not same_origin)
    )
    resp = provider_registry._safe_get_response(
        validated,
        headers=headers if same_origin else None,
        stream=True,
        timeout=120,
        untrusted_hop=(not same_origin),
    )
    if int(getattr(resp, "status_code", 500)) >= 400:
        raise StudioHttpError(
            502,
            f"Không tải được media từ API Muse (HTTP {resp.status_code})",
            "EMPTY_GENERATED_MEDIA",
        )
    buf = io.BytesIO()
    for chunk in resp.iter_content(chunk_size=131_072):
        if not chunk:
            continue
        buf.write(chunk)
        if buf.tell() > _MAX_EXTERNAL_MEDIA_BYTES:
            raise StudioHttpError(502, "Media trả về từ API Muse vượt giới hạn 256 MB", "INVALID_GENERATED_MEDIA")
    data = buf.getvalue()
    if not data:
        raise StudioHttpError(502, "Tệp media từ API Muse rỗng", "EMPTY_GENERATED_MEDIA")
    return data


def _run_external_api_media(
    *,
    kind_label: str,
    submit_path: str,
    poll_tpl: str,
    url_expr: str,
    payload: dict[str, Any],
    ext_dec: dict[str, Any],
    cancel_event: threading.Event,
    timeout_sec: float,
) -> tuple[str, str]:
    base_url = str(ext_dec.get("base_url") or "").strip().rstrip("/")
    submit_url = provider_registry._validate_outbound_url(
        f"{base_url}{submit_path}", label="Submit URL API Muse", untrusted_hop=False
    )
    headers = _external_api_headers(ext_dec)

    with httpx.Client(timeout=90.0, follow_redirects=False) as client:
        try:
            submit_resp = client.post(submit_url, headers=headers, json=payload)
        except httpx.TimeoutException as exc:
            raise StudioHttpError(
                504,
                f"API Muse bên thứ 3 quá thời gian chờ khi gửi lệnh {kind_label}: {exc}",
                "GENERATOR_TIMEOUT",
            ) from exc
        except httpx.HTTPError as exc:
            raise StudioHttpError(
                502,
                f"Lỗi kết nối API Muse bên thứ 3 khi gửi {kind_label}: {exc}",
                f"MUSE2API_{kind_label.upper()}_FAILED",
            ) from exc

        if submit_resp.status_code >= 400:
            code, detail = _parse_upstream_error(submit_resp)
            raise StudioHttpError(
                502,
                f"API Muse {kind_label} lỗi ({submit_resp.status_code}): {detail[:280] or code}",
                f"MUSE2API_{kind_label.upper()}_FAILED",
            )

        body = submit_resp.json()
        direct_b64 = _extract_jmes_text("data[0].b64_json || result.data[0].b64_json || b64_json", body)
        if direct_b64:
            return ("b64", direct_b64)
        direct_url = _extract_jmes_text(url_expr, body)
        if direct_url:
            return ("url", direct_url)
        if not poll_tpl:
            raise StudioHttpError(
                502,
                f"API Muse không trả về URL {kind_label} theo biểu thức '{url_expr}'",
                f"MUSE2API_{kind_label.upper()}_FAILED",
            )

        task_id = _extract_jmes_text("id || task_id || data.id", body)
        if not task_id:
            raise StudioHttpError(
                502,
                f"API Muse không trả về task_id {kind_label}",
                f"MUSE2API_{kind_label.upper()}_FAILED",
            )

        poll_rel = poll_tpl.replace("{id}", url_quote(task_id, safe="-_."))
        poll_url = provider_registry._validate_outbound_url(
            f"{base_url}{poll_rel}", label="Poll URL API Muse", untrusted_hop=False
        )
        deadline = time.monotonic() + timeout_sec
        poll_errors = 0
        while True:
            if cancel_event.is_set():
                raise StudioHttpError(499, "Đã hủy sinh cảnh", "GENERATION_CANCELLED")
            if time.monotonic() > deadline:
                raise StudioHttpError(504, f"API Muse {kind_label} quá thời gian chờ", "GENERATOR_TIMEOUT")
            try:
                poll_resp = client.get(poll_url, headers=headers, timeout=20.0)
            except httpx.HTTPError as exc:
                poll_errors += 1
                if poll_errors <= 4 and time.monotonic() <= deadline and not cancel_event.is_set():
                    time.sleep(2.0)
                    continue
                raise StudioHttpError(
                    502,
                    f"Mất kết nối API Muse khi kiểm tra {kind_label}: {exc}",
                    f"MUSE2API_{kind_label.upper()}_FAILED",
                ) from exc
            poll_errors = 0
            if poll_resp.status_code >= 400:
                raise StudioHttpError(
                    502,
                    f"API Muse poll {kind_label} lỗi ({poll_resp.status_code})",
                    f"MUSE2API_{kind_label.upper()}_FAILED",
                )
            pbody = poll_resp.json()
            poll_b64 = _extract_jmes_text("result.data[0].b64_json || data[0].b64_json || b64_json", pbody)
            if poll_b64:
                return ("b64", poll_b64)
            poll_url_val = _extract_jmes_text(url_expr, pbody)
            st_val = _extract_jmes_text("status || data.status", pbody).lower()
            if st_val in {"failed", "error", "cancelled", "canceled"}:
                err_msg = _extract_jmes_text("error.message || message || detail", pbody) or st_val
                raise StudioHttpError(
                    502,
                    f"API Muse {kind_label} thất bại: {err_msg[:280]}",
                    f"MUSE2API_{kind_label.upper()}_FAILED",
                )
            if poll_url_val and st_val in {"", "succeeded", "completed", "done", "success"}:
                return ("url", poll_url_val)
            if st_val in {"succeeded", "completed", "done", "success"}:
                raise StudioHttpError(
                    502,
                    f"API Muse hoàn tất nhưng không trích xuất được URL {kind_label}",
                    f"MUSE2API_{kind_label.upper()}_FAILED",
                )
            time.sleep(2.0)


def test_external_api() -> dict[str, Any]:
    """Verify configured 3rd-party Muse API endpoint reachability and auth headers."""
    t0 = time.monotonic()
    state = _load_state()
    if not state.get("enabled", True):
        return {
            "ok": False,
            "latency_ms": 0,
            "message": unready_reason_vi("disabled"),
            "status": get_module_status(),
        }
    ext_dec = _decrypted_external_api_config(state)
    base_url = str(ext_dec.get("base_url") or "").strip().rstrip("/")
    if not base_url:
        return {
            "ok": False,
            "latency_ms": 0,
            "message": unready_reason_vi("awaiting_account"),
            "status": get_module_status(),
        }
    headers = _external_api_headers(ext_dec)
    try:
        models_url = provider_registry._validate_outbound_url(
            f"{base_url}/v1/models", label="Base URL API Muse", untrusted_hop=False
        )
        with httpx.Client(timeout=15.0, follow_redirects=False) as client:
            resp = client.get(models_url, headers=headers)
            if resp.status_code in {404, 405}:
                chat_url = provider_registry._validate_outbound_url(
                    f"{base_url}{ext_dec['chat_path']}", label="Chat URL API Muse", untrusted_hop=False
                )
                resp = client.post(
                    chat_url,
                    headers=headers,
                    json={
                        "model": ext_dec["chat_model"],
                        "messages": [{"role": "user", "content": "Reply with OK"}],
                        "max_tokens": 4,
                        "stream": False,
                    },
                )
        elapsed = round((time.monotonic() - t0) * 1000)
        if resp.status_code >= 400:
            code, detail = _parse_upstream_error(resp)
            return {
                "ok": False,
                "latency_ms": elapsed,
                "message": f"API trả về HTTP {resp.status_code}: {(detail or code)[:160]}",
                "status": get_module_status(),
            }
        return {
            "ok": True,
            "latency_ms": elapsed,
            "message": f"Kết nối API Muse thành công ({elapsed} ms)",
            "status": get_module_status(),
        }
    except Exception as exc:
        elapsed = round((time.monotonic() - t0) * 1000)
        msg = getattr(exc, "message", None) or str(exc)
        return {
            "ok": False,
            "latency_ms": elapsed,
            "message": str(msg)[:200],
            "status": get_module_status(),
        }


def generate_image(
    *,
    prompt: str,
    aspect: str,
    reference_paths: list[Path],
    dest_path: Path,
    cancel_event: threading.Event,
) -> dict[str, Any]:
    """Generate a single storyboard image via muse2api (or 3rd-party Muse API) and save verified PNG."""
    if cancel_event.is_set():
        raise StudioHttpError(499, "Đã hủy sinh cảnh", "GENERATION_CANCELLED")
    state = ensure_running_for_request()
    refs = [
        _file_to_rgb_data_url(p) if p.stat().st_size > 220_000 else _file_to_data_url(p)
        for p in reference_paths[:4]
        if p.is_file()
    ]
    if get_execution_target(state) == "external_api":
        ext_dec = _decrypted_external_api_config(state)
        ext_payload: dict[str, Any] = {
            "model": ext_dec["image_model"],
            "prompt": prompt,
            "size": aspect if aspect in {"9:16", "16:9", "1:1"} else "9:16",
            "n": 1,
            "response_format": "url",
        }
        if refs:
            ext_payload["image"] = refs
        kind_ref, val_ref = _run_external_api_media(
            kind_label="image",
            submit_path=ext_dec["image_submit_path"],
            poll_tpl=ext_dec["image_poll_path_template"],
            url_expr=ext_dec["image_url_jmespath"],
            payload=ext_payload,
            ext_dec=ext_dec,
            cancel_event=cancel_event,
            timeout_sec=260.0,
        )
        img_bytes = (
            base64.b64decode(val_ref)
            if kind_ref == "b64"
            else _download_external_media_bytes(
                val_ref,
                base_url=ext_dec["base_url"],
                headers=_external_api_headers(ext_dec),
            )
        )
    else:
        api_key, admin_key = _get_keys(state)
        payload: dict[str, Any] = {
            "model": "muse-image",
            "prompt": prompt,
            "size": aspect if aspect in {"9:16", "16:9", "1:1"} else "9:16",
            "n": 1,
            "response_format": "url",
            "async": True,
        }
        if refs:
            payload["image"] = refs

        result = _submit_and_poll_task(
            submit_path="/v1/images/generations",
            poll_prefix="/v1/images/generations",
            payload=payload,
            api_key=api_key,
            admin_key=admin_key,
            cancel_event=cancel_event,
            timeout_sec=260.0,
            kind_label="image",
        )
        data_items = result.get("data") or []
        if not data_items or not isinstance(data_items[0], dict):
            raise StudioHttpError(502, "muse2api không trả về ảnh", "EMPTY_GENERATED_IMAGE")
        item = data_items[0]
        if item.get("b64_json"):
            img_bytes = base64.b64decode(str(item["b64_json"]))
        elif item.get("url"):
            img_bytes = _download_loopback_media(str(item["url"]), regex=_SAFE_MEDIA_IMAGE_RE)
        else:
            raise StudioHttpError(502, "muse2api không trả về dữ liệu ảnh", "EMPTY_GENERATED_IMAGE")

    try:
        with Image.open(io.BytesIO(img_bytes)) as opened:
            w, h = opened.size
            if w < 1 or h < 1:
                raise ValueError("empty dimensions")
            out_img = opened.convert("RGBA") if "A" in opened.getbands() else opened.convert("RGB")
            dest_path.parent.mkdir(parents=True, exist_ok=True)
            out_img.save(dest_path, format="PNG")
    except (UnidentifiedImageError, OSError, ValueError) as exc:
        raise StudioHttpError(502, f"Ảnh từ muse2api không hợp lệ: {exc}", "INVALID_GENERATED_IMAGE") from exc

    return cost_ledger.compute_muse2api_cost("image", "muse-image")


def supports_video_end_frame(state: dict[str, Any] | None = None) -> bool:
    """Return True when the active extension/desktop worker or external API accepts both start_image and end_image."""
    cur_state = state or _load_state()
    target = get_execution_target(cur_state)
    if target == "external_api":
        return bool(_public_external_api_config(cur_state).get("supports_end_frame", True))
    if target != "worker":
        return False
    remote_info = muse2api_tunnel.hub.get_tunnel_snapshot().get("remote_info") or {}
    ver = str(remote_info.get("installed_version") or cur_state.get("installed_version") or "").strip()
    return ver.endswith("-ext")


def generate_video(
    *,
    prompt: str,
    aspect: str,
    duration_sec: int,
    start_image: Path | None,
    end_image: Path | None = None,
    reference_video: Path | None = None,
    dest_path: Path,
    cancel_event: threading.Event,
) -> dict[str, Any]:
    """Generate a clip asynchronously via muse2api or 3rd-party Muse API with cancellation propagation."""
    if cancel_event.is_set():
        raise StudioHttpError(499, "Đã hủy sinh cảnh", "GENERATION_CANCELLED")
    state = ensure_running_for_request()
    clean_dur = max(4, min(60, int(duration_sec or 5)))
    ref_video_data_url = ""
    if reference_video is not None and reference_video.is_file():
        from studio.backend import animal_cover

        ref_video_data_url = animal_cover.encode_video_data_url(reference_video)
    if get_execution_target(state) == "external_api":
        ext_dec = _decrypted_external_api_config(state)
        ext_payload: dict[str, Any] = {
            "model": ext_dec["video_model"],
            "prompt": prompt,
            "size": aspect if aspect in {"9:16", "16:9", "1:1"} else "9:16",
            "duration": clean_dur,
        }
        if ref_video_data_url:
            ext_payload["reference_video"] = ref_video_data_url
        if start_image is not None and start_image.is_file():
            ext_payload["image"] = _file_to_rgb_data_url(start_image)
        if end_image is not None and end_image.is_file() and ext_dec.get("supports_end_frame", True):
            ext_payload["end_image"] = _file_to_rgb_data_url(end_image)
        kind_ref, val_ref = _run_external_api_media(
            kind_label="video",
            submit_path=ext_dec["video_submit_path"],
            poll_tpl=ext_dec["video_poll_path_template"],
            url_expr=ext_dec["video_url_jmespath"],
            payload=ext_payload,
            ext_dec=ext_dec,
            cancel_event=cancel_event,
            timeout_sec=620.0,
        )
        media_bytes = (
            base64.b64decode(val_ref)
            if kind_ref == "b64"
            else _download_external_media_bytes(
                val_ref,
                base_url=ext_dec["base_url"],
                headers=_external_api_headers(ext_dec),
            )
        )
    else:
        api_key, admin_key = _get_keys(state)
        payload: dict[str, Any] = {
            "model": "muse-video",
            "prompt": prompt,
            "size": aspect if aspect in {"9:16", "16:9", "1:1"} else "9:16",
            "duration": clean_dur,
        }
        if ref_video_data_url:
            payload["reference_video"] = ref_video_data_url
        if start_image is not None and start_image.is_file():
            payload["image"] = _file_to_rgb_data_url(start_image)
        if end_image is not None and end_image.is_file():
            payload["end_image"] = _file_to_rgb_data_url(end_image)

        result = _submit_and_poll_task(
            submit_path="/v1/videos",
            poll_prefix="/v1/videos",
            payload=payload,
            api_key=api_key,
            admin_key=admin_key,
            cancel_event=cancel_event,
            timeout_sec=620.0,
            kind_label="video",
        )
        media_bytes = _download_loopback_media(
            str(result.get("url") or ""), regex=_SAFE_MEDIA_VIDEO_RE
        )
    dest_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest_path.with_suffix(".part")
    tmp.write_bytes(media_bytes)
    tmp.replace(dest_path)

    return cost_ledger.compute_muse2api_cost("video", "muse-video", float(clean_dur))


def chat_completion(prompt: str, *, model: str = "", request_timeout: float | None = None) -> str:
    """Execute a synchronous chat completion against muse2api or 3rd-party Muse API."""
    state = ensure_running_for_request()
    timeout = float(request_timeout or 180.0)
    if get_execution_target(state) == "external_api":
        ext_dec = _decrypted_external_api_config(state)
        chat_url = provider_registry._validate_outbound_url(
            f"{ext_dec['base_url'].rstrip('/')}{ext_dec['chat_path']}",
            label="Chat URL API Muse",
            untrusted_hop=False,
        )
        with httpx.Client(timeout=timeout, follow_redirects=False) as client:
            resp = client.post(
                chat_url,
                headers=_external_api_headers(ext_dec),
                json={
                    "model": model.strip() or ext_dec["chat_model"],
                    "messages": [{"role": "user", "content": prompt}],
                    "stream": False,
                },
            )
    else:
        api_key, _ = _get_keys(state)
        tried_failover_ids: set[str] = set()
        for _attempt in range(_MAX_ACCOUNTS + 1):
            with _http_client(timeout, state=state) as client:
                resp = client.post(
                    f"{MUSE2API_BASE_URL}/v1/chat/completions",
                    headers={"Authorization": f"Bearer {api_key}"},
                    json={
                        "model": model.strip() or "muse-spark-1.3",
                        "messages": [{"role": "user", "content": prompt}],
                        "stream": False,
                    },
                )
            if resp.status_code < 400:
                break
            code, detail = _parse_upstream_error(resp)
            if _is_quota_error(resp.status_code, code, detail) and _try_auto_failover_worker_account(
                detail, tried_failover_ids
            ):
                state = _load_state()
                api_key, _ = _get_keys(state)
                continue
            break
    if resp.status_code >= 400:
        code, detail = _parse_upstream_error(resp)
        _raise_if_quota_exhausted(resp.status_code, code, detail)
        raise StudioHttpError(502, f"muse2api chat lỗi ({resp.status_code}): {detail[:160]}", "MUSE2API_CHAT_FAILED")
    _clear_quota_exhausted()
    try:
        data = resp.json()
    except ValueError as exc:
        raise StudioHttpError(
            502,
            "Phản hồi muse2api không phải JSON hợp lệ",
            "MUSE2API_CHAT_FAILED",
        ) from exc
    choices = data.get("choices") or []
    msg = (choices[0].get("message") or {}) if choices and isinstance(choices[0], dict) else {}
    return str(msg.get("content") or data.get("output_text") or data.get("text") or "").strip()


def chat_session_completion(
    messages: list[dict[str, str]],
    *,
    preferred_account_id: str = "",
    thread_url: str = "",
    model: str = "",
    request_timeout: float | None = None,
) -> dict[str, Any]:
    """Execute stateful Muse script chat staying on one conversation and migrating full context on quota failover."""
    clean_msgs = [
        {"role": str(m.get("role") or "user"), "content": str(m.get("content") or "")}
        for m in (messages or [])
        if isinstance(m, dict) and str(m.get("content") or "").strip()
    ]
    if not clean_msgs:
        raise StudioHttpError(400, "Thiếu nội dung prompt gửi Muse", "EMPTY_MUSE_PROMPT")

    state = ensure_running_for_request()
    timeout = float(request_timeout or 180.0)
    target = get_execution_target(state)

    if target == "external_api":
        ext_dec = _decrypted_external_api_config(state)
        chat_url = provider_registry._validate_outbound_url(
            f"{ext_dec['base_url'].rstrip('/')}{ext_dec['chat_path']}",
            label="Chat URL API Muse",
            untrusted_hop=False,
        )
        with httpx.Client(timeout=timeout, follow_redirects=False) as client:
            try:
                resp = client.post(
                    chat_url,
                    headers=_external_api_headers(ext_dec),
                    json={
                        "model": model.strip() or ext_dec["chat_model"],
                        "messages": clean_msgs,
                        "stream": False,
                    },
                )
            except httpx.TimeoutException as exc:
                raise StudioHttpError(
                    504,
                    "muse.ai phản hồi quá thời gian chờ",
                    "GENERATOR_TIMEOUT",
                ) from exc
            except httpx.HTTPError as exc:
                raise StudioHttpError(
                    502,
                    f"Lỗi kết nối muse2api chat: {exc}",
                    "MUSE2API_CHAT_FAILED",
                ) from exc
        if resp.status_code >= 400:
            code, detail = _parse_upstream_error(resp)
            _raise_if_quota_exhausted(resp.status_code, code, detail)
            raise StudioHttpError(
                502,
                f"API Muse chat lỗi ({resp.status_code}): {detail[:160]}",
                "MUSE2API_CHAT_FAILED",
            )
        _clear_quota_exhausted()
        try:
            data = resp.json()
        except ValueError as exc:
            raise StudioHttpError(
                502,
                "Phản hồi muse2api không phải JSON hợp lệ",
                "MUSE2API_CHAT_FAILED",
            ) from exc
        choices = data.get("choices") or []
        msg = (choices[0].get("message") or {}) if choices and isinstance(choices[0], dict) else {}
        return {
            "reply": str(msg.get("content") or data.get("output_text") or data.get("text") or "").strip(),
            "account_id": "external_api",
            "account_label": "External API",
            "thread_url": "",
            "migrated_from_account_id": "",
            "migrated_from_account_label": "",
        }

    snap = _account_summary_snapshot(state, prefer_disk=True)
    by_id = {str(a.get("id") or ""): a for a in snap["accounts"]}
    pref_id = str(preferred_account_id or "").strip()
    cur_thread_url = _sanitize_muse_thread_url(thread_url)
    migrated_from_id = ""
    migrated_from_label = ""
    tried_failover_ids: set[str] = set()

    def _acc_label(aid: str) -> str:
        acc = by_id.get(aid) or {}
        return str(acc.get("label") or acc.get("display_name") or aid)

    def _is_healthy_acc(acc: dict[str, Any] | None) -> bool:
        if not isinstance(acc, dict):
            return False
        if bool(acc.get("quota_exhausted")):
            return False
        if str(acc.get("status") or "active") == "invalid":
            return False
        return str(acc.get("profile_state") or "active") not in {
            "quota_exhausted",
            "needs_manual_action",
            "error",
        }

    cur_pref_id = str(snap.get("active_account_id") or "")
    if pref_id:
        pref_acc = by_id.get(pref_id)
        if _is_healthy_acc(pref_acc):
            cur_pref_id = pref_id
            if not bool(pref_acc.get("is_active")) and (
                target == "local" or str(pref_acc.get("auth_mode") or "cookie") == "cookie"
            ):
                select_account(pref_id)
                state = _load_state()
        else:
            migrated_from_id = pref_id
            migrated_from_label = _acc_label(pref_id)
            cur_thread_url = ""
            tried_failover_ids.add(pref_id)
            active_acc = by_id.get(cur_pref_id)
            if not _is_healthy_acc(active_acc):
                promoted = _try_failover_script_account(
                    "Tài khoản trước đó đã hết quota",
                    tried_failover_ids,
                    state,
                    failing_id=cur_pref_id or pref_id,
                )
                if promoted:
                    cur_pref_id = promoted[0]
                    state = _load_state()

    initial_pref_id = pref_id or cur_pref_id
    api_key, _ = _get_keys(state)
    resp: httpx.Response | None = None
    for _attempt in range(_MAX_ACCOUNTS + 1):
        req_body: dict[str, Any] = {
            "model": model.strip() or "muse-spark-1.3",
            "messages": clean_msgs,
            "stream": False,
        }
        if cur_pref_id or cur_thread_url:
            req_body["muse_session"] = {
                "preferred_account_id": cur_pref_id,
                "thread_url": cur_thread_url,
            }
        with _http_client(timeout, state=state) as client:
            try:
                resp = client.post(
                    f"{MUSE2API_BASE_URL}/v1/chat/completions",
                    headers={"Authorization": f"Bearer {api_key}"},
                    json=req_body,
                )
            except httpx.TimeoutException as exc:
                raise StudioHttpError(
                    504,
                    "muse.ai phản hồi quá thời gian chờ",
                    "GENERATOR_TIMEOUT",
                ) from exc
            except httpx.HTTPError as exc:
                raise StudioHttpError(
                    502,
                    f"Lỗi kết nối muse2api chat: {exc}",
                    "MUSE2API_CHAT_FAILED",
                ) from exc
        if resp.status_code < 400:
            break
        code, detail = _parse_upstream_error(resp)
        is_quota = _is_quota_error(resp.status_code, code, detail) or (
            "cooling down" in detail.lower()
            and bool(_account_summary_snapshot(_load_state(), prefer_disk=True)["quota_exhausted"])
        )
        if is_quota:
            promoted = _try_failover_script_account(
                detail,
                tried_failover_ids,
                state,
                failing_id=cur_pref_id,
            )
            if promoted:
                if not migrated_from_id:
                    migrated_from_id = cur_pref_id or initial_pref_id
                    migrated_from_label = _acc_label(migrated_from_id)
                cur_pref_id = promoted[0]
                cur_thread_url = ""
                state = _load_state()
                snap = _account_summary_snapshot(state, prefer_disk=True)
                by_id = {str(a.get("id") or ""): a for a in snap["accounts"]}
                api_key, _ = _get_keys(state)
                continue
        break

    if resp is None or resp.status_code >= 400:
        code, detail = _parse_upstream_error(resp) if resp is not None else ("", "no response")
        _raise_if_quota_exhausted(resp.status_code if resp is not None else 502, code, detail)
        raise StudioHttpError(
            502,
            f"muse2api chat lỗi ({resp.status_code if resp is not None else 502}): {detail[:160]}",
            "MUSE2API_CHAT_FAILED",
        )

    _clear_quota_exhausted()
    try:
        data = resp.json()
    except ValueError as exc:
        raise StudioHttpError(
            502,
            "Phản hồi muse2api không phải JSON hợp lệ",
            "MUSE2API_CHAT_FAILED",
        ) from exc
    choices = data.get("choices") or []
    msg = (choices[0].get("message") or {}) if choices and isinstance(choices[0], dict) else {}
    reply_text = str(msg.get("content") or data.get("output_text") or data.get("text") or "").strip()

    fresh_snap = _account_summary_snapshot(_load_state(), prefer_disk=True)
    fresh_by_id = {str(a.get("id") or ""): a for a in fresh_snap["accounts"]}
    used_acc_id = str(
        data.get("muse_account_id") or cur_pref_id or fresh_snap.get("active_account_id") or ""
    ).strip()
    if pref_id and used_acc_id and used_acc_id != pref_id and not migrated_from_id:
        migrated_from_id = pref_id
        migrated_from_label = _acc_label(pref_id)

    used_acc = fresh_by_id.get(used_acc_id) or by_id.get(used_acc_id) or {}
    used_label = str(used_acc.get("label") or used_acc.get("display_name") or used_acc_id or "muse.ai")
    used_thread_url = _sanitize_muse_thread_url(data.get("muse_thread_url")) or cur_thread_url
    return {
        "reply": reply_text,
        "account_id": used_acc_id,
        "account_label": used_label,
        "thread_url": used_thread_url,
        "migrated_from_account_id": migrated_from_id,
        "migrated_from_account_label": migrated_from_label,
    }


def probe_chat_connection(model: str = "") -> dict[str, Any]:
    """Quick bounded probe for Settings -> Test LLM connection when llm_provider == 'muse2api'."""
    t0 = time.monotonic()
    used_model = model.strip() or "muse-spark-1.3"
    try:
        state = _load_state()
        if not state.get("enabled", True):
            return {
                "ok": False,
                "provider": "muse2api",
                "model": used_model,
                "latency_ms": 0,
                "message": unready_reason_vi("disabled"),
            }
        reply = chat_completion("Reply with OK", model=used_model, request_timeout=45.0)
        elapsed = round((time.monotonic() - t0) * 1000)
        return {
            "ok": bool(reply),
            "provider": "muse2api",
            "model": used_model,
            "latency_ms": elapsed,
            "message": "OK" if reply else "muse2api returned empty reply",
        }
    except Exception as exc:
        elapsed = round((time.monotonic() - t0) * 1000)
        msg = getattr(exc, "message", None) or str(exc)
        return {
            "ok": False,
            "provider": "muse2api",
            "model": used_model,
            "latency_ms": elapsed,
            "message": str(msg)[:200],
        }


def _daemon_loop() -> None:
    global _RUNTIME_ERROR, _RESTART_FAILURES, _NEXT_RESTART_AT
    # Delay slightly on boot so uvicorn binds main gateway port first.
    if _STOP_EVENT.wait(3.0):
        return
    try:
        if is_enabled():
            _bootstrap_pinned_source_if_needed()
            reconcile_runtime(wait_healthy=False)
    except Exception as exc:
        logger.warning("muse2api daemon boot step failed: %s", exc)

    while not _STOP_EVENT.is_set():
        try:
            state = _load_state()
            if state.get("enabled", True):
                now = _now()
                if now - float(state.get("last_checked_at") or 0.0) >= CHECK_INTERVAL_SECONDS:
                    check_upstream_update(force=False)
                if get_execution_target(state) == "local":
                    can_start, _ = _can_start_subprocess(state)
                    if can_start and not is_subprocess_running():
                        if _RESTART_FAILURES < _MAX_RESTART_FAILURES and now >= _NEXT_RESTART_AT:
                            if start_subprocess(wait_healthy=True, timeout=20.0):
                                _RESTART_FAILURES = 0
                                _NEXT_RESTART_AT = 0.0
                            else:
                                _RESTART_FAILURES += 1
                                backoff = min(300.0, 5.0 * (2 ** (_RESTART_FAILURES - 1)))
                                _NEXT_RESTART_AT = _now() + backoff
                                if _RESTART_FAILURES >= _MAX_RESTART_FAILURES:
                                    _RUNTIME_ERROR = (
                                        "muse2api tự khởi động thất bại nhiều lần; thử Restart trong Cài đặt"
                                    )
                elif is_subprocess_running():
                    stop_subprocess()
        except Exception as exc:
            logger.warning("muse2api supervisor loop error: %s", exc)
        if _STOP_EVENT.wait(30.0):
            break


def install_muse2api_module() -> None:
    """Initialize state/DB keys once and start the 24h checker + lazy supervisor daemon."""
    global _DAEMON_THREAD, _ATEXIT_REGISTERED
    state = _load_state()
    muse2api_tunnel.hub.set_on_connected(_on_worker_tunnel_connected)
    muse2api_tunnel.hub.set_on_browser_account(_on_worker_browser_account)
    muse2api_tunnel.hub.set_on_companion_profiles(_on_worker_companion_profiles)
    if (
        not os.environ.get("PYTEST_CURRENT_TEST")
        and os.environ.get("STUDIO_FORCE_LOCAL_MUSE2API", "").strip() != "1"
    ):
        env_target = os.environ.get("MUSE2API_EXECUTION_TARGET", "").strip().lower()
        local_chrome = bool(detect_chromium_path())
        if env_target == "worker" and not local_chrome and not str(state.get("execution_target") or "").strip():
            _save_state_updates({"execution_target": "worker"})
            state = _load_state()
        if (
            get_execution_target(state) in {"worker", "external_api"}
            and os.environ.get("STUDIO_ROLE", "").strip().lower() == "gateway"
            and not local_chrome
        ):
            purge_local_browser_artifacts()
    if not _ATEXIT_REGISTERED:
        atexit.register(shutdown_muse2api_module)
        _ATEXIT_REGISTERED = True
    if os.environ.get("PYTEST_CURRENT_TEST") or os.environ.get("STUDIO_DISABLE_MODULE_DAEMON") == "1":
        return
    with _DAEMON_LOCK:
        if _DAEMON_THREAD is not None and _DAEMON_THREAD.is_alive():
            return
        _STOP_EVENT.clear()
        _DAEMON_THREAD = threading.Thread(
            target=_daemon_loop,
            name="muse2api-supervisor",
            daemon=True,
        )
        _DAEMON_THREAD.start()


def shutdown_muse2api_module() -> None:
    """Signal supervisor thread to exit and terminate subprocess cleanly."""
    _STOP_EVENT.set()
    stop_subprocess()


def _reset_for_tests() -> None:
    """Reset module globals between isolated pytest runs."""
    global _RUNTIME_ERROR, _RESTART_FAILURES, _NEXT_RESTART_AT, _CHROMIUM_CACHE, _DRIVER_OVERRIDE, _WORKER_RUNTIME_KEYS, _WORKER_LAST_SYNC_SIG
    _STOP_EVENT.set()
    stop_subprocess()
    muse2api_tunnel.hub.reset_for_tests()
    muse2api_tunnel.hub.set_on_connected(None)
    muse2api_tunnel.hub.set_on_browser_account(None)
    muse2api_tunnel.hub.set_on_companion_profiles(None)
    with _LOGS_LOCK:
        _LOG_LINES.clear()
    _RUNTIME_ERROR = ""
    _RESTART_FAILURES = 0
    _NEXT_RESTART_AT = 0.0
    _CHROMIUM_CACHE = (0.0, "", "")
    _DRIVER_OVERRIDE = ""
    _WORKER_RUNTIME_KEYS = None
    _WORKER_LAST_SYNC_SIG = ""
    _STOP_EVENT.clear()
