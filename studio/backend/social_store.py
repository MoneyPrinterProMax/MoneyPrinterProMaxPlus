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
            "api_key": "",
            "channels": [],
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


def _sync_youtube_legacy_scalars(yt: dict[str, Any]) -> None:
    channels = yt.get("channels") or []
    if channels:
        first = channels[0]
        yt["channel_id"] = str(first.get("id") or "")
        yt["channel_title"] = str(first.get("title") or first.get("id") or "")
        yt["access_token"] = str(first.get("access_token") or "")
        yt["refresh_token"] = str(first.get("refresh_token") or "")
        try:
            yt["expires_at"] = float(first.get("expires_at") or 0.0)
        except (TypeError, ValueError):
            yt["expires_at"] = 0.0
    else:
        yt["channel_id"] = ""
        yt["channel_title"] = ""
        yt["access_token"] = ""
        yt["refresh_token"] = ""
        yt["expires_at"] = 0.0


def _merge_defaults(raw: Any) -> dict[str, Any]:
    merged = _default_store()
    if not isinstance(raw, dict):
        return merged

    raw_yt = raw.get("youtube")
    if isinstance(raw_yt, dict):
        yt = merged["youtube"]
        yt["client_id"] = str(raw_yt.get("client_id") or "")
        yt["client_secret"] = str(raw_yt.get("client_secret") or "")
        yt["api_key"] = str(raw_yt.get("api_key") or "").strip()
        privacy = str(raw_yt.get("default_privacy") or "private").strip().lower()
        yt["default_privacy"] = (
            privacy if privacy in VALID_YOUTUBE_PRIVACY else "private"
        )
        yt["made_for_kids"] = bool(raw_yt.get("made_for_kids", False))

        channels: list[dict[str, Any]] = []
        seen_ch: set[str] = set()
        for entry in raw_yt.get("channels") or []:
            if not isinstance(entry, dict):
                continue
            cid = str(entry.get("id") or "").strip()
            ctitle = str(entry.get("title") or "").strip() or cid
            acc = str(entry.get("access_token") or "").strip()
            ref = str(entry.get("refresh_token") or "").strip()
            try:
                exp = float(entry.get("expires_at") or 0.0)
            except (TypeError, ValueError):
                exp = 0.0
            if cid and (ref or acc) and cid not in seen_ch:
                seen_ch.add(cid)
                channels.append(
                    {
                        "id": cid,
                        "title": ctitle,
                        "access_token": acc,
                        "refresh_token": ref,
                        "expires_at": exp,
                    }
                )

        # Auto-migrate legacy single-channel YouTube vault data seamlessly.
        if not channels:
            legacy_cid = str(raw_yt.get("channel_id") or "").strip()
            legacy_acc = str(raw_yt.get("access_token") or "").strip()
            legacy_ref = str(raw_yt.get("refresh_token") or "").strip()
            if legacy_cid and (legacy_ref or legacy_acc):
                try:
                    legacy_exp = float(raw_yt.get("expires_at") or 0.0)
                except (TypeError, ValueError):
                    legacy_exp = 0.0
                channels.append(
                    {
                        "id": legacy_cid,
                        "title": str(raw_yt.get("channel_title") or "").strip() or legacy_cid,
                        "access_token": legacy_acc,
                        "refresh_token": legacy_ref,
                        "expires_at": legacy_exp,
                    }
                )

        yt["channels"] = channels
        _sync_youtube_legacy_scalars(yt)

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


def update_youtube_config(
    *,
    client_id: str,
    client_secret: str,
    api_key: str | None = None,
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
            yt["channels"] = []
            _sync_youtube_legacy_scalars(yt)
        yt["client_id"] = next_id
        if client_secret != MASK_SENTINEL:
            yt["client_secret"] = client_secret.strip()
        if api_key is not None and api_key != MASK_SENTINEL:
            yt["api_key"] = api_key.strip()
        yt["default_privacy"] = privacy
        yt["made_for_kids"] = bool(made_for_kids)
        _write_locked(path, store)
        return copy.deepcopy(store)


def get_youtube_api_key() -> str:
    """Return optional standalone YouTube Data API v3 key from the encrypted vault."""
    return str(load_store()["youtube"].get("api_key") or "").strip()


def save_youtube_tokens(
    *,
    access_token: str,
    refresh_token: str,
    expires_at: float,
    channel_id: str,
    channel_title: str,
) -> dict[str, Any]:
    """Upsert YouTube OAuth tokens for channel_id without overwriting other connected channels."""
    path = _vault_path()
    cid = channel_id.strip()
    ctitle = channel_title.strip() or cid
    acc = access_token.strip()
    ref = refresh_token.strip()
    exp = float(expires_at)

    with _vault_lock(path):
        store = _read_locked(path)
        yt = store["youtube"]
        channels: list[dict[str, Any]] = list(yt.get("channels") or [])
        existing_idx = next((i for i, ch in enumerate(channels) if ch.get("id") == cid), None)
        if existing_idx is not None:
            existing_ch = dict(channels[existing_idx])
            existing_ch["title"] = ctitle
            existing_ch["access_token"] = acc
            if ref:
                existing_ch["refresh_token"] = ref
            existing_ch["expires_at"] = exp
            channels[existing_idx] = existing_ch
        elif cid:
            channels.append(
                {
                    "id": cid,
                    "title": ctitle,
                    "access_token": acc,
                    "refresh_token": ref,
                    "expires_at": exp,
                }
            )
        yt["channels"] = channels
        _sync_youtube_legacy_scalars(yt)
        _write_locked(path, store)
        return copy.deepcopy(store)


def remove_youtube_channel(channel_id: str) -> dict[str, Any]:
    """Remove a single YouTube channel by ID while preserving other channels and GCP config."""
    path = _vault_path()
    target = channel_id.strip()
    with _vault_lock(path):
        store = _read_locked(path)
        if not target:
            return copy.deepcopy(store)
        yt = store["youtube"]
        yt["channels"] = [ch for ch in (yt.get("channels") or []) if ch.get("id") != target]
        _sync_youtube_legacy_scalars(yt)
        _write_locked(path, store)
        return copy.deepcopy(store)


def disconnect_youtube() -> dict[str, Any]:
    """Revoke all local YouTube channel tokens while keeping saved GCP client credentials."""
    path = _vault_path()
    with _vault_lock(path):
        store = _read_locked(path)
        yt = store["youtube"]
        yt["channels"] = []
        _sync_youtube_legacy_scalars(yt)
        _write_locked(path, store)
        return copy.deepcopy(store)


def save_facebook_connection(
    *,
    app_id: str,
    app_secret: str,
    pages: list[dict[str, str]],
    default_page_id: str = "",
    default_mode: str = "auto",
    merge_pages: bool = True,
) -> dict[str, Any]:
    """Persist Facebook App metadata and encrypted Fanpage tokens (merging by page ID)."""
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
        incoming_pages = [
            {
                "id": str(item["id"]).strip(),
                "name": str(item.get("name") or item["id"]).strip(),
                "access_token": str(item["access_token"]).strip(),
            }
            for item in pages
            if item.get("id") and item.get("access_token")
        ]
        if merge_pages:
            by_id: dict[str, dict[str, str]] = {
                str(p["id"]): dict(p)
                for p in (fb.get("pages") or [])
                if isinstance(p, dict) and p.get("id") and p.get("access_token")
            }
            for p in incoming_pages:
                by_id[p["id"]] = p
            fb["pages"] = list(by_id.values())
        else:
            fb["pages"] = incoming_pages
        chosen_page = default_page_id.strip() or fb["default_page_id"]
        if chosen_page and any(p["id"] == chosen_page for p in fb["pages"]):
            fb["default_page_id"] = chosen_page
        else:
            fb["default_page_id"] = fb["pages"][0]["id"] if fb["pages"] else ""
        fb["default_mode"] = mode
        _write_locked(path, store)
        return copy.deepcopy(store)


def remove_facebook_page(page_id: str) -> dict[str, Any]:
    """Remove a single connected Facebook Fanpage by ID, keeping remaining Fanpages."""
    path = _vault_path()
    target = page_id.strip()
    with _vault_lock(path):
        store = _read_locked(path)
        if not target:
            return copy.deepcopy(store)
        fb = store["facebook"]
        fb["pages"] = [p for p in (fb.get("pages") or []) if p.get("id") != target]
        if fb.get("default_page_id") == target or not any(
            p.get("id") == fb.get("default_page_id") for p in fb["pages"]
        ):
            fb["default_page_id"] = fb["pages"][0]["id"] if fb["pages"] else ""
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


def _youtube_channel_is_valid(ch: dict[str, Any], now: float) -> bool:
    return bool(
        ch.get("id")
        and (
            ch.get("refresh_token")
            or (ch.get("access_token") and float(ch.get("expires_at") or 0.0) > now)
        )
    )


def get_public_summary(store: dict[str, Any] | None = None) -> dict[str, Any]:
    """Return UI-safe social connection state without exposing raw secrets or tokens."""
    data = store if store is not None else load_store()
    yt = data["youtube"]
    fb = data["facebook"]
    now = time.time()
    yt_channels = [
        ch for ch in (yt.get("channels") or []) if isinstance(ch, dict) and _youtube_channel_is_valid(ch, now)
    ]
    return {
        "youtube": {
            "connected": bool(yt_channels),
            "client_id": yt.get("client_id", ""),
            "has_client_secret": bool(yt.get("client_secret")),
            "has_api_key": bool(yt.get("api_key")),
            "channel_id": yt_channels[0]["id"] if yt_channels else "",
            "channel_title": yt_channels[0]["title"] if yt_channels else "",
            "channels": [
                {"id": ch["id"], "title": ch["title"]}
                for ch in yt_channels
            ],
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
