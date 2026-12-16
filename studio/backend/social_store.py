"""Encrypted credential vault (SQLite + AES-256-GCM across Windows & Linux) for YouTube and Facebook publishing."""

from __future__ import annotations

import copy
import ctypes
import json
import os
import tempfile
import time
from pathlib import Path
from typing import Any

from filelock import FileLock

from app import paths
from studio.backend import db, security
from studio.backend.errors import StudioHttpError

MASK_SENTINEL = "__MASKED__"
VALID_YOUTUBE_PRIVACY = frozenset({"private", "unlisted", "public"})
VALID_FACEBOOK_MODES = frozenset({"auto", "reels", "video"})
_KV_NAMESPACE = "social"
_KV_KEY = "publishers"


def _default_store() -> dict[str, Any]:
    return {
        "version": 1,
        "youtube": {
            "client_id": "",
            "client_secret": "",
            "access_token": "",
            "refresh_token": "",
            "expires_at": 0.0,
            "channel_id": "",
            "channel_title": "",
            "default_privacy": "private",
            "made_for_kids": False,
        },
        "facebook": {
            "app_id": "",
            "app_secret": "",
            "pages": [],
            "default_page_id": "",
            "default_mode": "auto",
        },
    }


def _vault_path() -> Path:
    return paths.runtime_root() / "storage" / "auth" / "social_publishers.bin"


def _vault_lock(vault_path: Path) -> FileLock:
    vault_path.parent.mkdir(parents=True, exist_ok=True)
    return FileLock(str(vault_path.with_suffix(".lock")), timeout=5.0)


def _protect_bytes(data: bytes, decrypt: bool = False) -> bytes:
    if os.name != "nt":
        return data
    from ctypes import wintypes

    class _DataBlob(ctypes.Structure):
        _fields_ = [
            ("cbData", wintypes.DWORD),
            ("pbData", ctypes.POINTER(ctypes.c_ubyte)),
        ]

    buffer = ctypes.create_string_buffer(data)
    source = _DataBlob(
        len(data), ctypes.cast(buffer, ctypes.POINTER(ctypes.c_ubyte))
    )
    target = _DataBlob()

    crypt32 = ctypes.WinDLL("crypt32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.LocalFree.argtypes = [ctypes.c_void_p]
    kernel32.LocalFree.restype = ctypes.c_void_p

    fn = crypt32.CryptUnprotectData if decrypt else crypt32.CryptProtectData
    fn.argtypes = [
        ctypes.POINTER(_DataBlob),
        ctypes.c_void_p,
        ctypes.c_void_p,
        ctypes.c_void_p,
        ctypes.c_void_p,
        wintypes.DWORD,
        ctypes.POINTER(_DataBlob),
    ]
    fn.restype = wintypes.BOOL

    if not fn(ctypes.byref(source), None, None, None, None, 1, ctypes.byref(target)):
        raise StudioHttpError(
            500, "Không thể đọc kho khóa đăng tải", "SOCIAL_STORE_ERROR"
        )
    try:
        return ctypes.string_at(target.pbData, target.cbData)
    finally:
        if target.pbData:
            kernel32.LocalFree(target.pbData)


def _merge_defaults(raw: Any) -> dict[str, Any]:
    merged = _default_store()
    if not isinstance(raw, dict):
        return merged

    raw_yt = raw.get("youtube")
    if isinstance(raw_yt, dict):
        yt = merged["youtube"]
        for key in (
            "client_id",
            "client_secret",
            "access_token",
            "refresh_token",
            "channel_id",
            "channel_title",
        ):
            yt[key] = str(raw_yt.get(key) or "")
        privacy = str(raw_yt.get("default_privacy") or "private").strip().lower()
        yt["default_privacy"] = (
            privacy if privacy in VALID_YOUTUBE_PRIVACY else "private"
        )
        yt["made_for_kids"] = bool(raw_yt.get("made_for_kids", False))
        try:
            yt["expires_at"] = float(raw_yt.get("expires_at") or 0.0)
        except (TypeError, ValueError):
            yt["expires_at"] = 0.0

    raw_fb = raw.get("facebook")
    if isinstance(raw_fb, dict):
        fb = merged["facebook"]
        fb["app_id"] = str(raw_fb.get("app_id") or "")
        fb["app_secret"] = str(raw_fb.get("app_secret") or "")
        pages: list[dict[str, str]] = []
        seen: set[str] = set()
        for entry in raw_fb.get("pages") or []:
            if not isinstance(entry, dict):
                continue
            pid = str(entry.get("id") or "").strip()
            pname = str(entry.get("name") or "").strip() or pid
            ptoken = str(entry.get("access_token") or "").strip()
            if pid and ptoken and pid not in seen:
                seen.add(pid)
                pages.append({"id": pid, "name": pname, "access_token": ptoken})
        fb["pages"] = pages
        default_page = str(raw_fb.get("default_page_id") or "").strip()
        if default_page and any(p["id"] == default_page for p in pages):
            fb["default_page_id"] = default_page
        else:
            fb["default_page_id"] = pages[0]["id"] if pages else ""
        mode = str(raw_fb.get("default_mode") or "auto").strip().lower()
        fb["default_mode"] = mode if mode in VALID_FACEBOOK_MODES else "auto"

    return merged


def _read_locked(path: Path) -> dict[str, Any]:
    raw_doc = db.kv_get(_KV_NAMESPACE, _KV_KEY)
    if isinstance(raw_doc, dict) and isinstance(raw_doc.get("ciphertext"), str):
        try:
            plaintext = security.decrypt_secret(raw_doc["ciphertext"])
            parsed = json.loads(plaintext)
            return _merge_defaults(parsed)
        except StudioHttpError:
            raise
        except Exception as exc:
            raise StudioHttpError(
                500, "Không thể đọc kho khóa đăng tải", "SOCIAL_STORE_ERROR"
            ) from exc

    if not path.is_file():
        return _default_store()
    try:
        encrypted = path.read_bytes()
        if not encrypted:
            return _default_store()
        if encrypted.startswith(b"k1:"):
            parsed = json.loads(security.decrypt_secret(encrypted.decode("utf-8")))
        else:
            plaintext = _protect_bytes(encrypted, decrypt=True)
            parsed = json.loads(plaintext.decode("utf-8"))
    except StudioHttpError:
        raise
    except Exception as exc:
        raise StudioHttpError(
            500, "Không thể đọc kho khóa đăng tải", "SOCIAL_STORE_ERROR"
        ) from exc
    merged = _merge_defaults(parsed)
    _write_locked(path, merged)
    return merged


def _write_locked(path: Path, data: dict[str, Any]) -> None:
    normalized = _merge_defaults(data)
    raw = json.dumps(normalized, ensure_ascii=False, separators=(",", ":"))
    ciphertext = security.encrypt_secret(raw)
    db.kv_set(_KV_NAMESPACE, _KV_KEY, {"version": 2, "ciphertext": ciphertext})

    # Keep encrypted .bin mirror for local backup/compatibility without ever writing plaintext.
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".social-", dir=path.parent)
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(ciphertext.encode("utf-8"))
        if os.name != "nt":
            os.chmod(tmp_path, 0o600)
        os.replace(tmp_path, path)
    finally:
        tmp_path.unlink(missing_ok=True)


def load_store() -> dict[str, Any]:
    """Load and decrypt the stored YouTube and Facebook publishing credentials."""
    path = _vault_path()
    with _vault_lock(path):
        return _read_locked(path)


def save_store(data: dict[str, Any]) -> None:
    """Encrypt and atomically persist publishing credentials."""
    path = _vault_path()
    with _vault_lock(path):
        _write_locked(path, data)


def update_youtube_config(
    *,
    client_id: str,
    client_secret: str,
    default_privacy: str = "private",
    made_for_kids: bool = False,
) -> dict[str, Any]:
    """Save GCP OAuth client configuration while preserving masked secrets."""
    path = _vault_path()
    privacy = (default_privacy or "private").strip().lower()
    if privacy not in VALID_YOUTUBE_PRIVACY:
        privacy = "private"

    with _vault_lock(path):
        store = _read_locked(path)
        yt = store["youtube"]
        next_id = client_id.strip()
        if yt["client_id"] and next_id != yt["client_id"]:
            yt["access_token"] = ""
            yt["refresh_token"] = ""
            yt["expires_at"] = 0.0
            yt["channel_id"] = ""
            yt["channel_title"] = ""
        yt["client_id"] = next_id
        if client_secret != MASK_SENTINEL:
            yt["client_secret"] = client_secret.strip()
        yt["default_privacy"] = privacy
        yt["made_for_kids"] = bool(made_for_kids)
        _write_locked(path, store)
        return copy.deepcopy(store)


def save_youtube_tokens(
    *,
    access_token: str,
    refresh_token: str,
    expires_at: float,
    channel_id: str,
    channel_title: str,
) -> dict[str, Any]:
    """Persist refreshed or newly granted YouTube OAuth tokens and channel metadata."""
    path = _vault_path()
    with _vault_lock(path):
        store = _read_locked(path)
        yt = store["youtube"]
        yt["access_token"] = access_token.strip()
        if refresh_token.strip():
            yt["refresh_token"] = refresh_token.strip()
        yt["expires_at"] = float(expires_at)
        yt["channel_id"] = channel_id.strip()
        yt["channel_title"] = channel_title.strip()
        _write_locked(path, store)
        return copy.deepcopy(store)


def disconnect_youtube() -> dict[str, Any]:
    """Revoke local YouTube tokens while keeping saved GCP client credentials."""
    path = _vault_path()
    with _vault_lock(path):
        store = _read_locked(path)
        yt = store["youtube"]
        yt["access_token"] = ""
        yt["refresh_token"] = ""
        yt["expires_at"] = 0.0
        yt["channel_id"] = ""
        yt["channel_title"] = ""
        _write_locked(path, store)
        return copy.deepcopy(store)


def save_facebook_connection(
    *,
    app_id: str,
    app_secret: str,
    pages: list[dict[str, str]],
    default_page_id: str = "",
    default_mode: str = "auto",
) -> dict[str, Any]:
    """Persist Facebook App metadata and encrypted Fanpage tokens."""
    path = _vault_path()
    mode = (default_mode or "auto").strip().lower()
    if mode not in VALID_FACEBOOK_MODES:
        mode = "auto"

    with _vault_lock(path):
        store = _read_locked(path)
        fb = store["facebook"]
        fb["app_id"] = app_id.strip()
        if app_secret != MASK_SENTINEL:
            fb["app_secret"] = app_secret.strip()
        fb["pages"] = [
            {
                "id": str(item["id"]).strip(),
                "name": str(item.get("name") or item["id"]).strip(),
                "access_token": str(item["access_token"]).strip(),
            }
            for item in pages
            if item.get("id") and item.get("access_token")
        ]
        chosen_page = default_page_id.strip() or fb["default_page_id"]
        if chosen_page and any(p["id"] == chosen_page for p in fb["pages"]):
            fb["default_page_id"] = chosen_page
        else:
            fb["default_page_id"] = fb["pages"][0]["id"] if fb["pages"] else ""
        fb["default_mode"] = mode
        _write_locked(path, store)
        return copy.deepcopy(store)


def update_facebook_defaults(
    *, default_page_id: str, default_mode: str
) -> dict[str, Any]:
    """Update preferred Fanpage target and Reels/Video upload mode."""
    path = _vault_path()
    mode = (default_mode or "auto").strip().lower()
    if mode not in VALID_FACEBOOK_MODES:
        mode = "auto"

    with _vault_lock(path):
        store = _read_locked(path)
        fb = store["facebook"]
        requested_page = default_page_id.strip()
        if requested_page and any(p["id"] == requested_page for p in fb["pages"]):
            fb["default_page_id"] = requested_page
        elif fb["pages"] and not any(
            p["id"] == fb["default_page_id"] for p in fb["pages"]
        ):
            fb["default_page_id"] = fb["pages"][0]["id"]
        fb["default_mode"] = mode
        _write_locked(path, store)
        return copy.deepcopy(store)


def disconnect_facebook() -> dict[str, Any]:
    """Clear stored Facebook Fanpage tokens while keeping App ID and mode preference."""
    path = _vault_path()
    with _vault_lock(path):
        store = _read_locked(path)
        fb = store["facebook"]
        fb["pages"] = []
        fb["default_page_id"] = ""
        _write_locked(path, store)
        return copy.deepcopy(store)


def get_public_summary(store: dict[str, Any] | None = None) -> dict[str, Any]:
    """Return UI-safe social connection state without exposing raw secrets or tokens."""
    data = store if store is not None else load_store()
    yt = data["youtube"]
    fb = data["facebook"]
    return {
        "youtube": {
            "connected": bool(
                yt.get("refresh_token")
                or (yt.get("access_token") and float(yt.get("expires_at") or 0.0) > time.time())
            ),
            "client_id": yt.get("client_id", ""),
            "has_client_secret": bool(yt.get("client_secret")),
            "channel_id": yt.get("channel_id", ""),
            "channel_title": yt.get("channel_title", ""),
            "default_privacy": yt.get("default_privacy", "private"),
            "made_for_kids": bool(yt.get("made_for_kids", False)),
        },
        "facebook": {
            "connected": bool(fb.get("pages")),
            "app_id": fb.get("app_id", ""),
            "has_app_secret": bool(fb.get("app_secret")),
            "default_page_id": fb.get("default_page_id", ""),
            "default_mode": fb.get("default_mode", "auto"),
            "pages": [
                {"id": page["id"], "name": page["name"]}
                for page in fb.get("pages") or []
            ],
        },
    }
