"""Pure-Python VAPID Web Push (RFC 8291 aes128gcm + RFC 8292 ES256) using uv-locked deps."""

from __future__ import annotations

import base64
import ipaddress
import json
import logging
import os
import socket
import struct
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Callable
from urllib.parse import urlsplit

import httpx
import jwt
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from studio.backend import db, security
from studio.backend.errors import StudioHttpError

logger = logging.getLogger(__name__)

_KV_NAMESPACE = "notifications"
_VAPID_KEY_DOC = "vapid_keys"
_PREFS_DOC = "preferences"
_MAX_SUBSCRIPTIONS = 32
_MAX_PAYLOAD_BYTES = 3500
_PUSH_TIMEOUT_SEC = 10.0
_MAX_RECENT_EVENTS = 32

NOTIFICATION_CATEGORIES: tuple[dict[str, str], ...] = (
    {"id": "timeline_render", "label": "Xuất video hoàn chỉnh"},
    {"id": "flow_scene_generate", "label": "Sinh video cảnh AI"},
    {"id": "social_publish", "label": "Đăng & hẹn giờ kênh"},
    {"id": "flow_storyboard_tts", "label": "Đồng bộ & lồng tiếng"},
    {"id": "mcp_video_task", "label": "Tác vụ dựng từ Agent"},
    {"id": "module_update", "label": "Cập nhật module"},
)
VALID_CATEGORY_IDS = frozenset(item["id"] for item in NOTIFICATION_CATEGORIES)

_PUSH_EXECUTOR = ThreadPoolExecutor(max_workers=2, thread_name_prefix="studio-web-push")
_VAPID_LOCK = threading.Lock()
_EVENTS_LOCK = threading.Lock()
_RECENT_EVENTS: list[dict[str, Any]] = []
_EVENT_SEQ = 0


def _b64url_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _b64url_decode(raw: str) -> bytes:
    cleaned = str(raw or "").strip()
    if not cleaned:
        raise ValueError("Empty base64url value")
    pad = "=" * ((4 - len(cleaned) % 4) % 4)
    return base64.urlsafe_b64decode((cleaned + pad).encode("ascii"))


def _public_key_b64url(private_key: ec.EllipticCurvePrivateKey) -> str:
    pub_bytes = private_key.public_key().public_bytes(
        serialization.Encoding.X962,
        serialization.PublicFormat.UncompressedPoint,
    )
    return _b64url_encode(pub_bytes)


def _load_or_create_vapid_keypair() -> tuple[ec.EllipticCurvePrivateKey, str, str]:
    """Load VAPID EC P-256 keypair from env or encrypted SQLite KV, generating once if absent."""
    env_pub = os.environ.get("STUDIO_VAPID_PUBLIC_KEY", "").strip()
    env_priv = os.environ.get("STUDIO_VAPID_PRIVATE_KEY", "").strip()
    subject = os.environ.get("STUDIO_VAPID_SUBJECT", "").strip() or "mailto:admin@pegacorn.dev"

    if env_pub and env_priv:
        priv_obj = _parse_vapid_private_key(env_priv)
        return priv_obj, _public_key_b64url(priv_obj), subject

    with _VAPID_LOCK:
        stored = db.kv_get(_KV_NAMESPACE, _VAPID_KEY_DOC)
        if isinstance(stored, dict) and stored.get("private_pem_enc"):
            try:
                pem = security.decrypt_secret(str(stored["private_pem_enc"]))
                priv_obj = serialization.load_pem_private_key(pem.encode("utf-8"), password=None)
                if isinstance(priv_obj, ec.EllipticCurvePrivateKey):
                    return priv_obj, _public_key_b64url(priv_obj), subject
            except Exception:
                logger.warning("Stored VAPID keypair could not be loaded; regenerating")

        priv_obj = ec.generate_private_key(ec.SECP256R1())
        pem_str = priv_obj.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        ).decode("utf-8")
        pub_b64 = _public_key_b64url(priv_obj)
        db.kv_set(
            _KV_NAMESPACE,
            _VAPID_KEY_DOC,
            {
                "public_key": pub_b64,
                "private_pem_enc": security.encrypt_secret(pem_str),
                "created_at": time.time(),
            },
        )
        return priv_obj, pub_b64, subject


def _parse_vapid_private_key(raw_priv: str) -> ec.EllipticCurvePrivateKey:
    if "BEGIN " in raw_priv:
        loaded = serialization.load_pem_private_key(raw_priv.encode("utf-8"), password=None)
        if not isinstance(loaded, ec.EllipticCurvePrivateKey):
            raise RuntimeError("STUDIO_VAPID_PRIVATE_KEY must be an EC P-256 private key")
        return loaded
    raw_bytes = _b64url_decode(raw_priv)
    if len(raw_bytes) == 32:
        return ec.derive_private_key(int.from_bytes(raw_bytes, "big"), ec.SECP256R1())
    loaded = serialization.load_der_private_key(raw_bytes, password=None)
    if not isinstance(loaded, ec.EllipticCurvePrivateKey):
        raise RuntimeError("STUDIO_VAPID_PRIVATE_KEY must be an EC P-256 private key")
    return loaded


def get_vapid_public_key_b64url() -> str:
    _, pub_b64, _ = _load_or_create_vapid_keypair()
    return pub_b64


def get_notification_preferences() -> dict[str, bool]:
    raw = db.kv_get(_KV_NAMESPACE, _PREFS_DOC)
    saved = raw if isinstance(raw, dict) else {}
    return {cat["id"]: bool(saved.get(cat["id"], True)) for cat in NOTIFICATION_CATEGORIES}


def update_notification_preferences(patch: dict[str, bool]) -> dict[str, bool]:
    current = get_notification_preferences()
    for key, val in patch.items():
        if key not in VALID_CATEGORY_IDS:
            raise StudioHttpError(
                400, f"Loại thông báo không hợp lệ: {key}", "INVALID_NOTIFICATION_CATEGORY"
            )
        current[key] = bool(val)
    db.kv_set(_KV_NAMESPACE, _PREFS_DOC, current)
    return current


def validate_push_endpoint(endpoint: str) -> str:
    """Enforce HTTPS-only public push endpoints to prevent SSRF."""
    clean = str(endpoint or "").strip()
    parsed = urlsplit(clean)
    host = (parsed.hostname or "").strip().lower()
    if parsed.scheme != "https" or not host or host == "localhost":
        raise StudioHttpError(
            400, "Endpoint thông báo đẩy phải là địa chỉ HTTPS công khai", "INVALID_PUSH_ENDPOINT"
        )
    if len(clean) > 2048:
        raise StudioHttpError(400, "Endpoint thông báo đẩy quá dài", "INVALID_PUSH_ENDPOINT")

    def _reject_if_non_public(addr: ipaddress.IPv4Address | ipaddress.IPv6Address) -> None:
        if (
            addr.is_loopback
            or addr.is_private
            or addr.is_link_local
            or addr.is_multicast
            or addr.is_unspecified
            or addr.is_reserved
        ):
            raise StudioHttpError(
                400, "Không chấp nhận endpoint nội bộ cho Web Push", "INVALID_PUSH_ENDPOINT"
            )

    try:
        lit = ipaddress.ip_address(host.strip("[]"))
    except ValueError:
        lit = None
    if lit is not None:
        _reject_if_non_public(lit)
        return clean

    port = parsed.port or 443
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except socket.gaierror as exc:
        raise StudioHttpError(
            400, "Không phân giải được tên miền endpoint Web Push", "INVALID_PUSH_ENDPOINT"
        ) from exc
    if not infos:
        raise StudioHttpError(400, "Endpoint Web Push không hợp lệ", "INVALID_PUSH_ENDPOINT")
    for info in infos:
        try:
            addr = ipaddress.ip_address(info[4][0])
        except ValueError:
            continue
        _reject_if_non_public(addr)
    return clean


def validate_push_keys(p256dh: str, auth: str) -> tuple[str, str]:
    """Validate Web Push ECDH P-256 public key (65 bytes) and auth secret (16 bytes)."""
    try:
        ua_pub = _b64url_decode(p256dh)
        auth_bytes = _b64url_decode(auth)
    except Exception as exc:
        raise StudioHttpError(400, "Khóa Web Push không hợp lệ", "INVALID_PUSH_KEYS") from exc
    if len(ua_pub) != 65 or ua_pub[0] != 0x04 or len(auth_bytes) != 16:
        raise StudioHttpError(400, "Kích thước khóa Web Push không hợp lệ", "INVALID_PUSH_KEYS")
    try:
        ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), ua_pub)
    except ValueError as exc:
        raise StudioHttpError(400, "Khóa công khai P-256 không hợp lệ", "INVALID_PUSH_KEYS") from exc
    return _b64url_encode(ua_pub), _b64url_encode(auth_bytes)


def encrypt_web_push_payload(plaintext: bytes, p256dh: str, auth: str) -> bytes:
    """Encrypt a Web Push message using RFC 8291 (aes128gcm content encoding)."""
    ua_pub_bytes = _b64url_decode(p256dh)
    auth_secret = _b64url_decode(auth)
    ua_pub_key = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), ua_pub_bytes)

    as_priv = ec.generate_private_key(ec.SECP256R1())
    as_pub_bytes = as_priv.public_key().public_bytes(
        serialization.Encoding.X962,
        serialization.PublicFormat.UncompressedPoint,
    )
    ecdh_secret = as_priv.exchange(ec.ECDH(), ua_pub_key)

    ikm = HKDF(
        algorithm=hashes.SHA256(),
        length=32,
        salt=auth_secret,
        info=b"WebPush: info\x00" + ua_pub_bytes + as_pub_bytes,
    ).derive(ecdh_secret)

    salt = os.urandom(16)
    cek = HKDF(
        algorithm=hashes.SHA256(),
        length=16,
        salt=salt,
        info=b"Content-Encoding: aes128gcm\x00",
    ).derive(ikm)
    nonce = HKDF(
        algorithm=hashes.SHA256(),
        length=12,
        salt=salt,
        info=b"Content-Encoding: nonce\x00",
    ).derive(ikm)

    ciphertext = AESGCM(cek).encrypt(nonce, plaintext + b"\x02", None)
    header = salt + struct.pack("!IB", 4096, len(as_pub_bytes)) + as_pub_bytes
    return header + ciphertext


def build_vapid_authorization(endpoint: str) -> str:
    """Sign an RFC 8292 ES256 VAPID Authorization header for the target push origin."""
    priv_key, pub_b64, subject = _load_or_create_vapid_keypair()
    parsed = urlsplit(endpoint)
    origin = f"{parsed.scheme}://{parsed.netloc}"
    token = jwt.encode(
        {
            "aud": origin,
            "exp": int(time.time()) + 12 * 3600,
            "sub": subject,
        },
        priv_key,
        algorithm="ES256",
    )
    return f"vapid t={token}, k={pub_b64}"


def upsert_subscription(
    *,
    endpoint: str,
    p256dh: str,
    auth: str,
    user_agent: str = "",
    user_id: str = "local",
) -> dict[str, Any]:
    clean_ep = validate_push_endpoint(endpoint)
    clean_p256dh, clean_auth = validate_push_keys(p256dh, auth)
    clean_ua = str(user_agent or "").strip()[:240]
    clean_uid = str(user_id or "local").strip()[:64] or "local"
    now = time.time()
    sub_id = f"psub_{uuid.uuid4().hex[:12]}"
    with db.connect_db(write=True) as conn:
        conn.execute(
            """
            INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, user_agent, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(endpoint) DO UPDATE SET
                user_id = excluded.user_id,
                p256dh = excluded.p256dh,
                auth = excluded.auth,
                user_agent = excluded.user_agent,
                updated_at = excluded.updated_at
            """,
            (sub_id, clean_uid, clean_ep, clean_p256dh, clean_auth, clean_ua, now, now),
        )
        # Keep only the most recent _MAX_SUBSCRIPTIONS devices.
        conn.execute(
            """
            DELETE FROM push_subscriptions WHERE id NOT IN (
                SELECT id FROM push_subscriptions ORDER BY updated_at DESC LIMIT ?
            )
            """,
            (_MAX_SUBSCRIPTIONS,),
        )
        row = conn.execute(
            "SELECT id, endpoint, user_agent, updated_at FROM push_subscriptions WHERE endpoint = ?",
            (clean_ep,),
        ).fetchone()
    return dict(row) if row else {"id": sub_id, "endpoint": clean_ep, "updated_at": now}


def remove_subscription(endpoint: str) -> bool:
    clean_ep = str(endpoint or "").strip()
    if not clean_ep:
        return False
    with db.connect_db(write=True) as conn:
        cur = conn.execute("DELETE FROM push_subscriptions WHERE endpoint = ?", (clean_ep,))
        return cur.rowcount > 0


def remove_subscription_by_id(sub_id: str) -> bool:
    clean_id = str(sub_id or "").strip()[:64]
    if not clean_id:
        return False
    with db.connect_db(write=True) as conn:
        cur = conn.execute("DELETE FROM push_subscriptions WHERE id = ?", (clean_id,))
        return cur.rowcount > 0


def _summarize_user_agent(ua: str) -> str:
    ua_l = str(ua or "").lower()
    if "iphone" in ua_l or "ipad" in ua_l:
        return "iPhone / iPad"
    if "android" in ua_l:
        return "Android"
    os_name = (
        "Windows"
        if "windows" in ua_l
        else "macOS"
        if ("mac os" in ua_l or "macintosh" in ua_l)
        else "Linux"
        if "linux" in ua_l
        else ""
    )
    browser = (
        "Edge"
        if "edg/" in ua_l
        else "Firefox"
        if "firefox/" in ua_l
        else "Chrome"
        if "chrome/" in ua_l
        else "Safari"
        if "safari/" in ua_l
        else ""
    )
    if os_name and browser:
        return f"{os_name} · {browser}"
    return os_name or browser or "Trình duyệt Web"


def count_subscriptions() -> int:
    with db.connect_db(write=False) as conn:
        row = conn.execute("SELECT COUNT(*) AS cnt FROM push_subscriptions").fetchone()
    return int(row["cnt"]) if row else 0


def list_subscriptions() -> list[dict[str, Any]]:
    with db.connect_db(write=False) as conn:
        rows = conn.execute(
            "SELECT id, user_id, endpoint, p256dh, auth, user_agent, updated_at FROM push_subscriptions ORDER BY updated_at DESC"
        ).fetchall()
    return [dict(r) for r in rows]


def _default_post(url: str, *, content: bytes, headers: dict[str, str]) -> int:
    with httpx.Client(timeout=_PUSH_TIMEOUT_SEC, follow_redirects=False) as client:
        resp = client.post(url, content=content, headers=headers)
        return int(resp.status_code)


def _sanitize_notification_url(raw_url: str) -> str:
    clean = str(raw_url or "/").strip()
    if not clean.startswith("/") or clean.startswith("//"):
        return "/"
    return clean[:300]


def _record_desktop_event(
    *,
    category: str,
    title: str,
    body: str,
    url: str,
    tag: str,
) -> dict[str, Any]:
    global _EVENT_SEQ
    with _EVENTS_LOCK:
        _EVENT_SEQ += 1
        item = {
            "seq": _EVENT_SEQ,
            "event_id": f"evt_{_EVENT_SEQ}_{uuid.uuid4().hex[:8]}",
            "ts": time.time(),
            "category": str(category or "").strip()[:64],
            "title": str(title or "MPPMP").strip()[:80],
            "body": str(body or "").strip()[:180],
            "url": _sanitize_notification_url(url),
            "tag": str(tag or "").strip()[:80],
        }
        _RECENT_EVENTS.append(item)
        if len(_RECENT_EVENTS) > _MAX_RECENT_EVENTS:
            del _RECENT_EVENTS[:-_MAX_RECENT_EVENTS]
        return dict(item)


def get_recent_events(*, after_seq: int = 0) -> dict[str, Any]:
    with _EVENTS_LOCK:
        latest_seq = _EVENT_SEQ
        events = [dict(ev) for ev in _RECENT_EVENTS if int(ev.get("seq") or 0) > after_seq]
    return {"latest_seq": latest_seq, "events": events}


def send_push_to_subscriptions(
    *,
    title: str,
    body: str,
    url: str = "/",
    tag: str = "",
    category: str = "",
    only_endpoint: str = "",
    channel: str = "all",
    sender: Callable[..., int] | None = None,
) -> dict[str, int]:
    """Deliver a notification to browser Web Push endpoints and/or connected Desktop apps."""
    clean_channel = channel if channel in {"all", "web", "desktop"} else "all"
    clean_only = only_endpoint.strip()
    if clean_channel == "web" or clean_only:
        payload_obj = {
            "title": str(title or "MPPMP").strip()[:80],
            "body": str(body or "").strip()[:180],
            "url": _sanitize_notification_url(url),
            "tag": str(tag or "").strip()[:80],
        }
        desktop_sent = 0
    else:
        event = _record_desktop_event(
            category=category,
            title=title,
            body=body,
            url=url,
            tag=tag,
        )
        from studio.backend.modules import muse2api_tunnel

        desktop_sent = muse2api_tunnel.hub.send_desktop_notification(event)
        payload_obj = {
            "title": event["title"],
            "body": event["body"],
            "url": event["url"],
            "tag": event["tag"],
        }

    if clean_channel == "desktop":
        return {"sent": desktop_sent, "failed": 0, "pruned": 0}

    subs = list_subscriptions()
    if clean_only:
        subs = [s for s in subs if s["endpoint"] == clean_only]
    if not subs:
        return {"sent": desktop_sent, "failed": 0, "pruned": 0}
    plaintext = json.dumps(payload_obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if len(plaintext) > _MAX_PAYLOAD_BYTES:
        payload_obj["body"] = payload_obj["body"][:80]
        plaintext = json.dumps(payload_obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")

    post_fn = sender or _default_post
    sent = desktop_sent
    failed = 0
    pruned = 0
    for sub in subs:
        ep = str(sub["endpoint"])
        try:
            if sender is None:
                validate_push_endpoint(ep)
            encrypted = encrypt_web_push_payload(plaintext, str(sub["p256dh"]), str(sub["auth"]))
            headers = {
                "Authorization": build_vapid_authorization(ep),
                "Content-Encoding": "aes128gcm",
                "Content-Type": "application/octet-stream",
                "TTL": "86400",
                "Urgency": "normal",
            }
            status = post_fn(ep, content=encrypted, headers=headers)
            if 200 <= status < 300:
                sent += 1
            elif status in {404, 410}:
                remove_subscription(ep)
                pruned += 1
            else:
                failed += 1
                logger.warning("Web Push delivery to %s returned HTTP %s", urlsplit(ep).netloc, status)
        except Exception as exc:
            failed += 1
            logger.warning("Web Push delivery failed: %s", exc)
    return {"sent": sent, "failed": failed, "pruned": pruned}


def notify_action_event_async(
    category: str,
    *,
    title: str,
    body: str,
    url: str = "/",
    tag: str = "",
) -> None:
    """Queue a non-blocking Web Push + Desktop notification if the category toggle is enabled."""
    if category not in VALID_CATEGORY_IDS:
        return
    try:
        prefs = get_notification_preferences()
        if not prefs.get(category, True):
            return
        from studio.backend.modules import muse2api_tunnel

        if count_subscriptions() <= 0 and not muse2api_tunnel.hub.is_desktop_worker_connected():
            _record_desktop_event(category=category, title=title, body=body, url=url, tag=tag)
            return
        _PUSH_EXECUTOR.submit(
            send_push_to_subscriptions,
            title=title,
            body=body,
            url=url,
            tag=tag,
            category=category,
        )
    except Exception:
        logger.debug("Skipped notification dispatch", exc_info=True)


def get_public_config() -> dict[str, Any]:
    from studio.backend.modules import muse2api_tunnel

    subs = list_subscriptions()
    return {
        "vapid_public_key": get_vapid_public_key_b64url(),
        "preferences": get_notification_preferences(),
        "categories": list(NOTIFICATION_CATEGORIES),
        "subscription_count": len(subs),
        "desktop_connected": muse2api_tunnel.hub.is_desktop_worker_connected(),
        "devices": [
            {
                "id": str(s["id"]),
                "label": _summarize_user_agent(str(s.get("user_agent") or "")),
                "updated_at": float(s.get("updated_at") or 0.0),
            }
            for s in subs
        ],
    }
