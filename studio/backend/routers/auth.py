"""Web/PWA authentication routes: Username/Password (Argon2id), WebAuthn Passkeys, TOTP 2FA, and API tokens."""

from __future__ import annotations

import ipaddress
import os
import secrets
import threading
import time
import uuid
from collections import OrderedDict
from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, Request, Response
from pydantic import BaseModel, Field

from studio.backend import db, mfa_client, security
from studio.backend.errors import StudioHttpError

router = APIRouter()

SESSION_COOKIE_NAME = "studio_session"
_TAURI_ORIGINS = frozenset(
    {
        "http://tauri.localhost",
        "https://tauri.localhost",
        "tauri://localhost",
        "http://127.0.0.1:23261",
        "http://localhost:23261",
    }
)
_SESSION_TTL_SECONDS = 30 * 24 * 3600
_MAX_FAILED_LOGIN_ATTEMPTS = 5
_LOCKOUT_SECONDS = 15 * 60
_MAX_THROTTLE_KEYS = 2048
_LOGIN_IP_THROTTLE: OrderedDict[tuple[str, str], dict[str, float]] = OrderedDict()
_LOGIN_THROTTLE_LOCK = threading.Lock()


def _record_ip_login_failure(username: str, ip: str, now: float) -> float:
    key = (username, ip)
    with _LOGIN_THROTTLE_LOCK:
        entry = _LOGIN_IP_THROTTLE.get(key)
        if entry is None:
            entry = {"count": 0.0, "locked_until": 0.0}
            _LOGIN_IP_THROTTLE[key] = entry
        else:
            _LOGIN_IP_THROTTLE.move_to_end(key)
        if entry["locked_until"] <= now and entry["count"] >= _MAX_FAILED_LOGIN_ATTEMPTS:
            entry["count"] = 0.0
        entry["count"] += 1.0
        if entry["count"] >= _MAX_FAILED_LOGIN_ATTEMPTS:
            entry["count"] = 0.0
            entry["locked_until"] = now + _LOCKOUT_SECONDS
        while len(_LOGIN_IP_THROTTLE) > _MAX_THROTTLE_KEYS:
            _LOGIN_IP_THROTTLE.popitem(last=False)
        return entry["locked_until"]


def _clear_user_throttle_entries(username: str) -> None:
    with _LOGIN_THROTTLE_LOCK:
        for k in [k for k in _LOGIN_IP_THROTTLE if k[0] == username]:
            _LOGIN_IP_THROTTLE.pop(k, None)


def _is_trusted_proxy_peer(peer: str) -> bool:
    if peer == "testclient":
        return True
    try:
        addr = ipaddress.ip_address(peer.strip().strip("[]"))
        return addr.is_loopback or addr.is_private or addr.is_link_local
    except ValueError:
        return False


class LoginRequest(BaseModel):
    username: str = Field(min_length=1, max_length=64)
    password: str = Field(min_length=1, max_length=256)


class MfaTotpVerifyRequest(BaseModel):
    mfa_token: str = Field(min_length=10, max_length=2048)
    code: str = Field(min_length=4, max_length=32)
    allow_recovery: bool = True


class MfaPasskeyOptionsRequest(BaseModel):
    mfa_token: str = Field(min_length=10, max_length=2048)


class MfaPasskeyVerifyRequest(BaseModel):
    mfa_token: str = Field(min_length=10, max_length=2048)
    challenge_id: str = Field(min_length=1, max_length=256)
    credential: dict[str, Any]


class PasskeyLoginVerifyRequest(BaseModel):
    challenge_id: str = Field(min_length=1, max_length=256)
    credential: dict[str, Any]


class PasswordChangeRequest(BaseModel):
    current_password: str = Field(min_length=1, max_length=256)
    new_password: str = Field(min_length=8, max_length=256)


class CurrentPasswordRequest(BaseModel):
    current_password: str = Field(min_length=1, max_length=256)


class TotpEnableRequest(BaseModel):
    setup_token: str = Field(min_length=1, max_length=1024)
    code: str = Field(min_length=6, max_length=16)


class TotpActionCodeRequest(BaseModel):
    current_password: str = Field(min_length=1, max_length=256)
    code: str = Field(min_length=4, max_length=32)


class PasskeyRegisterVerifyRequest(BaseModel):
    challenge_id: str = Field(min_length=1, max_length=256)
    name: str = Field(default="Thiết bị của tôi", max_length=80)
    credential: dict[str, Any]


class PasskeyRenameRequest(BaseModel):
    name: str = Field(min_length=1, max_length=80)


class PasskeyDeleteRequest(BaseModel):
    current_password: str = Field(min_length=1, max_length=256)


class CreateApiTokenRequest(BaseModel):
    name: str = Field(min_length=1, max_length=64)
    kind: str = Field(default="mcp", max_length=16)
    current_password: str = Field(default="", max_length=256)
    expires_days: int | None = Field(default=None, ge=1, le=3650)


def user_count() -> int:
    with db.connect_db(write=False) as conn:
        row = conn.execute("SELECT COUNT(*) AS cnt FROM users").fetchone()
    return int(row["cnt"]) if row else 0


def ensure_seed_admin() -> None:
    """Seed the initial owner user when STUDIO_ADMIN_USERNAME + STUDIO_ADMIN_PASSWORD are set."""
    username = os.environ.get("STUDIO_ADMIN_USERNAME", "").strip().lower()
    password = os.environ.get("STUDIO_ADMIN_PASSWORD", "")
    if not username or not password:
        return
    if len(password) < 8:
        raise ValueError("STUDIO_ADMIN_PASSWORD must be at least 8 characters")
    with db.connect_db(write=True) as conn:
        row = conn.execute("SELECT COUNT(*) AS cnt FROM users").fetchone()
        if row and int(row["cnt"]) > 0:
            return
        now = time.time()
        uid = f"usr_{uuid.uuid4().hex[:12]}"
        display_name = os.environ.get("STUDIO_ADMIN_DISPLAY_NAME", "").strip() or username
        enforce_2fa = 1 if os.environ.get("STUDIO_ENFORCE_2FA", "").strip() == "1" else 0
        conn.execute(
            """
            INSERT INTO users (
                id, username, display_name, password_hash, role, active,
                token_version, must_change_password, two_factor_required,
                created_at, updated_at
            ) VALUES (?, ?, ?, ?, 'owner', 1, 1, 0, ?, ?, ?)
            """,
            (uid, username, display_name, security.hash_password(password), enforce_2fa, now, now),
        )


def _parse_iso_timestamp(raw: Any) -> float | None:
    if raw is None or raw == "":
        return None
    if isinstance(raw, (int, float)):
        return float(raw)
    try:
        dt = datetime.fromisoformat(str(raw).strip().replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.timestamp()
    except ValueError:
        return None


def _cookie_secure(request: Request) -> bool:
    raw = os.environ.get("STUDIO_COOKIE_SECURE", "").strip().lower()
    if raw in {"1", "true", "yes"}:
        return True
    if raw in {"0", "false", "no"}:
        return False
    proto = request.headers.get("x-forwarded-proto", "").split(",")[0].strip().lower()
    if not proto:
        proto = request.url.scheme.strip().lower()
    return proto == "https"


def _public_user(row: Any) -> dict[str, Any]:
    d = dict(row)
    return {
        "id": d["id"],
        "username": d["username"],
        "display_name": d["display_name"],
        "role": d["role"],
        "must_change_password": bool(d["must_change_password"]),
        "two_factor_required": bool(d["two_factor_required"]),
        "totp_enabled": bool(d["totp_enabled_at"]),
        "totp_enabled_at": d["totp_enabled_at"],
        "passkey_count": int(d.get("passkey_count") or 0),
    }


def _set_session_cookie(response: Response, request: Request, raw_token: str) -> None:
    response.set_cookie(
        key=SESSION_COOKIE_NAME,
        value=raw_token,
        max_age=_SESSION_TTL_SECONDS,
        httponly=True,
        samesite="lax",
        secure=_cookie_secure(request),
        path="/",
    )


def _is_tauri_desktop_request(request: Request) -> bool:
    origin = request.headers.get("origin", "").strip().rstrip("/")
    return (
        request.headers.get("x-tauri-desktop", "").strip() == "1"
        and origin in _TAURI_ORIGINS
    )


def _issue_session_with_token(
    request: Request, response: Response, user_row: dict[str, Any]
) -> tuple[dict[str, Any], str]:
    raw_token = f"mppm_sess_{secrets.token_urlsafe(32)}"
    token_hash = security.hash_token(raw_token)
    now = time.time()
    sid = f"sess_{uuid.uuid4().hex[:16]}"
    token_version = int(user_row.get("token_version") or 1)
    ua = request.headers.get("user-agent", "")[:240]
    ip = client_ip_from_request(request)
    with db.connect_db(write=True) as conn:
        conn.execute(
            "DELETE FROM auth_sessions WHERE expires_at < ? OR (revoked_at IS NOT NULL AND revoked_at < ?)",
            (now, now - 86400),
        )
        conn.execute(
            """
            INSERT INTO auth_sessions (
                id, user_id, token_hash, user_agent, ip_address, expires_at,
                token_version, created_at, last_seen_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (sid, user_row["id"], token_hash, ua, ip, now + _SESSION_TTL_SECONDS, token_version, now, now),
        )
    _set_session_cookie(response, request, raw_token)
    return _public_user(user_row), raw_token


def _issue_session(request: Request, response: Response, user_row: dict[str, Any]) -> dict[str, Any]:
    public_user, _ = _issue_session_with_token(request, response, user_row)
    return public_user


def authenticate_cookie_token(raw_token: str) -> dict[str, Any] | None:
    """Validate an HttpOnly cookie session token and return joined user dict or None."""
    if not raw_token:
        return None
    thash = security.hash_token(raw_token)
    now = time.time()
    with db.connect_db(write=False) as conn:
        row = conn.execute(
            """
            SELECT u.*, s.id AS session_id, s.expires_at, s.revoked_at,
                   s.token_version AS session_token_version
            FROM auth_sessions s
            JOIN users u ON u.id = s.user_id
            WHERE s.token_hash = ?
            """,
            (thash,),
        ).fetchone()
    if row is None:
        return None
    if row["revoked_at"] is not None or float(row["expires_at"]) <= now or not bool(row["active"]):
        return None
    if int(row["session_token_version"]) != int(row["token_version"]):
        return None
    return dict(row)


def authenticate_api_token(raw_token: str) -> dict[str, Any] | None:
    """Validate a persistent bearer token (mppm_mcp_... / mppm_wrk_...) stored in api_tokens."""
    if not raw_token:
        return None
    thash = security.hash_token(raw_token)
    now = time.time()
    with db.connect_db(write=False) as conn:
        row = conn.execute(
            """
            SELECT t.id AS token_id, t.kind AS token_kind, t.expires_at, t.revoked_at, t.last_used_at, u.*
            FROM api_tokens t
            JOIN users u ON u.id = t.user_id
            WHERE t.token_hash = ?
            """,
            (thash,),
        ).fetchone()
    if row is None:
        return None
    if row["revoked_at"] is not None or not bool(row["active"]):
        return None
    if row["expires_at"] is not None and float(row["expires_at"]) <= now:
        return None
    last_used = row["last_used_at"]
    if last_used is None or (now - float(last_used)) >= 60.0:
        with db.connect_db(write=True) as conn:
            conn.execute("UPDATE api_tokens SET last_used_at = ? WHERE id = ?", (now, row["token_id"]))
    return dict(row)


def client_ip_from_request(request: Request) -> str:
    peer = (request.client.host if request.client else "").strip()
    if _is_trusted_proxy_peer(peer):
        real_ip = request.headers.get("x-real-ip", "").strip()
        if real_ip:
            return real_ip[:64]
        xff = request.headers.get("x-forwarded-for", "").strip()
        if xff:
            return xff.split(",")[-1].strip()[:64]
    return peer[:64]


def require_human_approval_session(request: Request) -> str:
    """Block MCP/worker tokens and require a browser session cookie on gateway/user deployments."""
    auth_kind = getattr(request.state, "auth_kind", "")
    is_mcp_internal = request.headers.get("x-studio-mcp-internal", "").strip() == "1"
    if auth_kind in {"mcp", "worker"} or is_mcp_internal:
        raise StudioHttpError(
            403,
            "MCP không có quyền thực hiện thao tác duyệt hoặc cấu hình nhạy cảm",
            "FORBIDDEN_MCP_ACTION",
        )
    if os.environ.get("STUDIO_ROLE", "").strip().lower() == "gateway" or user_count() > 0:
        user = getattr(request.state, "auth_user", None)
        if auth_kind != "session" or not isinstance(user, dict):
            raise StudioHttpError(
                403,
                "Thao tác nhạy cảm trên máy chủ yêu cầu đăng nhập trực tiếp trên trình duyệt Web",
                "HUMAN_WEB_SESSION_REQUIRED",
            )
        return str(user.get("username") or user.get("id") or "owner")
    return "local_owner"


def require_session_or_mcp(request: Request) -> str:
    """Allow owner browser/Tauri sessions and authenticated MCP agents, while blocking worker tokens."""
    auth_kind = getattr(request.state, "auth_kind", "")
    is_mcp_internal = request.headers.get("x-studio-mcp-internal", "").strip() == "1"
    if auth_kind == "worker":
        raise StudioHttpError(
            403,
            "Token worker không có quyền quản lý tài khoản hoặc cấu hình module",
            "FORBIDDEN_TOKEN_SCOPE",
        )
    if auth_kind == "mcp" or is_mcp_internal:
        return "mcp_agent"
    if os.environ.get("STUDIO_ROLE", "").strip().lower() == "gateway" or user_count() > 0:
        user = getattr(request.state, "auth_user", None)
        if auth_kind != "session" or not isinstance(user, dict):
            raise StudioHttpError(
                403,
                "Thao tác này trên máy chủ yêu cầu phiên đăng nhập hoặc MCP hợp lệ",
                "HUMAN_WEB_SESSION_REQUIRED",
            )
        return str(user.get("username") or user.get("id") or "owner")
    return "local_owner"


def _require_web_session_user(request: Request) -> dict[str, Any]:
    user = getattr(request.state, "auth_user", None)
    auth_kind = getattr(request.state, "auth_kind", "")
    if not isinstance(user, dict) or auth_kind != "session":
        raise StudioHttpError(
            403,
            "Thao tác bảo mật yêu cầu đăng nhập phiên Web trực tiếp",
            "WEB_SESSION_REQUIRED",
        )
    return user


def _load_active_user(user_id: str) -> dict[str, Any]:
    with db.connect_db(write=False) as conn:
        row = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
    if row is None or not bool(row["active"]):
        raise StudioHttpError(401, "Tài khoản không tồn tại hoặc đã bị khóa", "UNAUTHORIZED")
    return dict(row)


@router.get("/auth/status")
def get_auth_status(request: Request) -> dict[str, Any]:
    """Return current authentication state and MFA availability (read-only)."""
    total_users = user_count()
    env_session_token = bool(os.environ.get("STUDIO_SESSION_TOKEN", "").strip())
    require_auth = os.environ.get("STUDIO_REQUIRE_AUTH", "").strip() == "1"
    auth_enabled = total_users > 0 or env_session_token or require_auth
    cookie_raw = request.cookies.get(SESSION_COOKIE_NAME, "")
    session_user = authenticate_cookie_token(cookie_raw)
    authenticated = session_user is not None
    if not authenticated:
        auth_header = request.headers.get("authorization", "")
        bearer = auth_header[7:].strip() if auth_header.lower().startswith("bearer ") else ""
        provided = request.headers.get("x-studio-token", "").strip() or bearer
        expected_env = os.environ.get("STUDIO_SESSION_TOKEN", "").strip()
        if provided and expected_env and secrets.compare_digest(provided.encode("utf-8"), expected_env.encode("utf-8")):
            authenticated = True
        elif provided.startswith("mppm_sess_"):
            sess_user = authenticate_cookie_token(provided)
            if sess_user is not None:
                authenticated = True
                session_user = sess_user
        elif provided:
            token_user = authenticate_api_token(provided)
            if token_user is not None:
                authenticated = True
                session_user = token_user
    return {
        "auth_enabled": auth_enabled,
        "registration_disabled": True,
        "user_count": total_users,
        "mfa_service_configured": mfa_client.is_mfa_configured(),
        "enforce_2fa": os.environ.get("STUDIO_ENFORCE_2FA", "").strip() == "1",
        "authenticated": authenticated,
        "user": _public_user(session_user) if session_user else None,
    }


@router.post("/auth/login")
def login_with_password(body: LoginRequest, request: Request, response: Response) -> dict[str, Any]:
    """Authenticate username/password (Argon2id), enforcing per-IP 5-attempt lockout and fail-closed 2FA."""
    clean_user = body.username.strip().lower()
    ip = client_ip_from_request(request) or "local"
    now = time.time()
    with db.connect_db(write=False) as conn:
        row = conn.execute("SELECT * FROM users WHERE username = ?", (clean_user,)).fetchone()
    if row is not None and float(row["locked_until"] or 0.0) <= now and int(row["failed_attempts"] or 0) == 0:
        _clear_user_throttle_entries(clean_user)

    with _LOGIN_THROTTLE_LOCK:
        ip_entry = _LOGIN_IP_THROTTLE.get((clean_user, ip))
        user_has_ip_entry = any(k[0] == clean_user for k in _LOGIN_IP_THROTTLE)
        ip_locked_until = float(ip_entry["locked_until"]) if ip_entry else 0.0
    if (
        ip_locked_until <= now
        and not user_has_ip_entry
        and row is not None
        and float(row["locked_until"] or 0.0) > now
    ):
        ip_locked_until = float(row["locked_until"] or 0.0)
    if ip_locked_until > now:
        wait_min = max(1, int((ip_locked_until - now + 59) // 60))
        raise StudioHttpError(
            429,
            f"Tài khoản đang bị tạm khóa, vui lòng thử lại sau {wait_min} phút",
            "ACCOUNT_LOCKED",
        )

    if row is None or not bool(row["active"]):
        security.dummy_verify_password(body.password)
        _record_ip_login_failure(clean_user, ip, now)
        raise StudioHttpError(401, "Sai tên đăng nhập hoặc mật khẩu", "INVALID_CREDENTIALS")
    user_row = dict(row)
    # Run Argon2id verification outside the SQLite write transaction to avoid blocking writers.
    if not security.verify_password(body.password, str(user_row["password_hash"])):
        _record_ip_login_failure(clean_user, ip, now)
        with db.connect_db(write=True) as conn:
            conn.execute(
                """
                UPDATE users
                SET failed_attempts = CASE WHEN failed_attempts + 1 >= ? THEN 0 ELSE failed_attempts + 1 END,
                    locked_until = CASE WHEN failed_attempts + 1 >= ? THEN ? ELSE locked_until END,
                    updated_at = ?
                WHERE id = ?
                """,
                (_MAX_FAILED_LOGIN_ATTEMPTS, _MAX_FAILED_LOGIN_ATTEMPTS, now + _LOCKOUT_SECONDS, now, user_row["id"]),
            )
        raise StudioHttpError(401, "Sai tên đăng nhập hoặc mật khẩu", "INVALID_CREDENTIALS")
    with _LOGIN_THROTTLE_LOCK:
        _LOGIN_IP_THROTTLE.pop((clean_user, ip), None)
        other_locked = any(
            k[0] == clean_user and float(v.get("locked_until") or 0.0) > now
            for k, v in _LOGIN_IP_THROTTLE.items()
        )
    if not other_locked:
        with db.connect_db(write=True) as conn:
            conn.execute(
                "UPDATE users SET failed_attempts = 0, locked_until = NULL, updated_at = ? WHERE id = ?",
                (now, user_row["id"]),
            )

    has_totp = bool(user_row.get("totp_enabled_at"))
    has_passkey = int(user_row.get("passkey_count") or 0) > 0
    if has_totp or has_passkey:
        if not mfa_client.is_mfa_configured():
            raise StudioHttpError(
                503,
                "Dịch vụ xác thực 2FA tạm thời không khả dụng",
                "MFA_NOT_CONFIGURED",
            )
        methods = []
        if has_totp:
            methods.append("totp")
        if has_passkey:
            methods.append("passkey")
        mfa_token = security.issue_mfa_token(user_row["id"], int(user_row["token_version"]))
        return {
            "authenticated": False,
            "mfa_required": True,
            "mfa_token": mfa_token,
            "methods": methods,
            "user": _public_user(user_row),
        }

    public_user, raw_token = _issue_session_with_token(request, response, user_row)
    payload: dict[str, Any] = {"authenticated": True, "mfa_required": False, "user": public_user}
    if _is_tauri_desktop_request(request):
        payload["session_token"] = raw_token
    return payload


@router.post("/auth/logout")
def logout_session(request: Request, response: Response) -> dict[str, bool]:
    """Revoke current Web or Tauri desktop session token."""
    cookie_raw = request.cookies.get(SESSION_COOKIE_NAME, "").strip()
    header_raw = request.headers.get("x-studio-token", "").strip()
    if not header_raw:
        auth_header = request.headers.get("authorization", "").strip()
        if auth_header.lower().startswith("bearer "):
            header_raw = auth_header[7:].strip()
    tokens_to_revoke: list[str] = []
    if cookie_raw:
        tokens_to_revoke.append(cookie_raw)
    if header_raw.startswith("mppm_sess_") and header_raw not in tokens_to_revoke:
        tokens_to_revoke.append(header_raw)
    if tokens_to_revoke:
        now = time.time()
        with db.connect_db(write=True) as conn:
            for tok in tokens_to_revoke:
                conn.execute(
                    "UPDATE auth_sessions SET revoked_at = ? WHERE token_hash = ?",
                    (now, security.hash_token(tok)),
                )
    response.delete_cookie(
        SESSION_COOKIE_NAME,
        path="/",
        httponly=True,
        samesite="lax",
        secure=_cookie_secure(request),
    )
    return {"ok": True}


@router.post("/auth/mfa/totp")
def verify_mfa_totp(body: MfaTotpVerifyRequest, request: Request, response: Response) -> dict[str, Any]:
    """Complete step-2 login via TOTP code or 1-time recovery code on Pegacorn MFA."""
    claims = security.verify_mfa_token(body.mfa_token)
    user_row = _load_active_user(str(claims["sub"]))
    if int(user_row["token_version"]) != int(claims.get("tv") or 0):
        raise StudioHttpError(401, "Phiên đăng nhập không còn hợp lệ", "MFA_TOKEN_INVALID")

    res = mfa_client.totp_verify(
        user_row["id"], code=body.code.strip(), allow_recovery=body.allow_recovery
    )
    if not res.get("verified"):
        raise StudioHttpError(400, "Mã xác thực không đúng", "INVALID_CODE")

    public_user, raw_token = _issue_session_with_token(request, response, user_row)
    payload: dict[str, Any] = {
        "authenticated": True,
        "method": res.get("method", "totp"),
        "recoveryCodesRemaining": res.get("recoveryCodesRemaining"),
        "user": public_user,
    }
    if _is_tauri_desktop_request(request):
        payload["session_token"] = raw_token
    return payload


@router.post("/auth/mfa/passkey/options")
def mfa_passkey_step2_options(body: MfaPasskeyOptionsRequest) -> dict[str, Any]:
    """Fetch WebAuthn assertion options bound strictly to the user from step-1 mfa_token."""
    claims = security.verify_mfa_token(body.mfa_token)
    user_row = _load_active_user(str(claims["sub"]))
    if int(user_row["token_version"]) != int(claims.get("tv") or 0):
        raise StudioHttpError(401, "Phiên đăng nhập không còn hợp lệ", "MFA_TOKEN_INVALID")
    return mfa_client.passkey_login_options(user_id=user_row["id"], strict_subject=True)


@router.post("/auth/mfa/passkey/verify")
def mfa_passkey_step2_verify(
    body: MfaPasskeyVerifyRequest, request: Request, response: Response
) -> dict[str, Any]:
    """Verify WebAuthn step-2 assertion against Pegacorn MFA and verify subject match."""
    claims = security.verify_mfa_token(body.mfa_token)
    user_row = _load_active_user(str(claims["sub"]))
    if int(user_row["token_version"]) != int(claims.get("tv") or 0):
        raise StudioHttpError(401, "Phiên đăng nhập không còn hợp lệ", "MFA_TOKEN_INVALID")

    verified = mfa_client.passkey_login_verify(
        challenge_id=body.challenge_id, credential=body.credential
    )
    if str(verified.get("externalUserId") or "") != user_row["id"]:
        raise StudioHttpError(403, "Passkey không khớp tài khoản đang đăng nhập", "PASSKEY_SUBJECT_MISMATCH")

    public_user, raw_token = _issue_session_with_token(request, response, user_row)
    payload: dict[str, Any] = {"authenticated": True, "user": public_user}
    if _is_tauri_desktop_request(request):
        payload["session_token"] = raw_token
    return payload


@router.post("/auth/passkey/login/options")
def passkey_one_tap_options() -> dict[str, Any]:
    """Fetch discoverable resident-key WebAuthn options for 1-tap login."""
    return mfa_client.passkey_login_options(user_id=None, strict_subject=False)


@router.post("/auth/passkey/login/verify")
def passkey_one_tap_verify(
    body: PasskeyLoginVerifyRequest, request: Request, response: Response
) -> dict[str, Any]:
    """Verify 1-tap Passkey signature and issue a Web session cookie."""
    verified = mfa_client.passkey_login_verify(
        challenge_id=body.challenge_id, credential=body.credential
    )
    user_id = str(verified.get("externalUserId") or "").strip()
    if not user_id:
        raise StudioHttpError(401, "Không xác định được tài khoản từ Passkey", "PASSKEY_INVALID")
    user_row = _load_active_user(user_id)
    public_user, raw_token = _issue_session_with_token(request, response, user_row)
    payload: dict[str, Any] = {"authenticated": True, "user": public_user}
    if _is_tauri_desktop_request(request):
        payload["session_token"] = raw_token
    return payload


@router.get("/auth/security")
def get_security_overview(request: Request) -> dict[str, Any]:
    """Fetch synchronized MFA status (TOTP + Passkeys) and API tokens for current Web user."""
    user = _require_web_session_user(request)
    uid = user["id"]
    mfa_configured = mfa_client.is_mfa_configured()
    subject: dict[str, Any] = {
        "totpEnabled": bool(user.get("totp_enabled_at")),
        "totpEnabledAt": user.get("totp_enabled_at"),
        "recoveryCodesRemaining": 0,
        "passkeyCount": int(user.get("passkey_count") or 0),
        "passkeys": [],
    }
    if mfa_configured:
        try:
            remote_sub = mfa_client.get_subject(uid)
            totp_enabled = bool(remote_sub.get("totpEnabled"))
            parsed_totp_at = _parse_iso_timestamp(remote_sub.get("totpEnabledAt")) if totp_enabled else None
            next_totp_at = (
                parsed_totp_at
                if parsed_totp_at is not None
                else (
                    (float(user["totp_enabled_at"]) if user.get("totp_enabled_at") else time.time())
                    if totp_enabled
                    else None
                )
            )
            pk_count = int(remote_sub.get("passkeyCount") or len(remote_sub.get("passkeys") or []))
            with db.connect_db(write=True) as conn:
                conn.execute(
                    "UPDATE users SET totp_enabled_at = ?, passkey_count = ?, updated_at = ? WHERE id = ?",
                    (
                        next_totp_at,
                        pk_count,
                        time.time(),
                        uid,
                    ),
                )
            subject = {
                "totpEnabled": bool(remote_sub.get("totpEnabled")),
                "totpEnabledAt": remote_sub.get("totpEnabledAt"),
                "recoveryCodesRemaining": int(remote_sub.get("recoveryCodesRemaining") or 0),
                "passkeyCount": pk_count,
                "passkeys": remote_sub.get("passkeys") or [],
                "lockedUntil": remote_sub.get("lockedUntil"),
            }
            user = _load_active_user(uid)
        except StudioHttpError as exc:
            subject["mfaError"] = exc.message

    with db.connect_db(write=False) as conn:
        tokens = [
            {
                "id": str(r["id"]),
                "name": str(r["name"]),
                "prefix": str(r["prefix"]),
                "kind": str(r["kind"]),
                "last_used_at": r["last_used_at"],
                "expires_at": r["expires_at"],
                "created_at": r["created_at"],
            }
            for r in conn.execute(
                """
                SELECT id, name, prefix, kind, last_used_at, expires_at, created_at
                FROM api_tokens
                WHERE user_id = ? AND revoked_at IS NULL
                ORDER BY created_at DESC
                """,
                (uid,),
            ).fetchall()
        ]

    return {
        "user": _public_user(user),
        "mfa_service_configured": mfa_configured,
        "subject": subject,
        "tokens": tokens,
    }


@router.post("/auth/password")
def change_password(body: PasswordChangeRequest, request: Request, response: Response) -> dict[str, Any]:
    """Change current user password, increment tokenVersion, revoke old sessions, and re-issue cookie."""
    user = _require_web_session_user(request)
    if not security.verify_password(body.current_password, str(user["password_hash"])):
        raise StudioHttpError(400, "Mật khẩu hiện tại không đúng", "INVALID_CURRENT_PASSWORD")
    now = time.time()
    next_hash = security.hash_password(body.new_password)
    with db.connect_db(write=True) as conn:
        conn.execute(
            """
            UPDATE users
            SET password_hash = ?, token_version = token_version + 1, must_change_password = 0, updated_at = ?
            WHERE id = ?
            """,
            (next_hash, now, user["id"]),
        )
        conn.execute("UPDATE auth_sessions SET revoked_at = ? WHERE user_id = ?", (now, user["id"]))
        fresh_user = dict(conn.execute("SELECT * FROM users WHERE id = ?", (user["id"],)).fetchone())
    public_user, raw_token = _issue_session_with_token(request, response, fresh_user)
    payload: dict[str, Any] = {"ok": True, "user": public_user}
    if _is_tauri_desktop_request(request):
        payload["session_token"] = raw_token
    return payload


@router.post("/auth/totp/setup")
def setup_totp(body: CurrentPasswordRequest, request: Request) -> dict[str, Any]:
    """Verify currentPassword and request a 10-minute TOTP secret/otpauthUrl from Pegacorn MFA."""
    user = _require_web_session_user(request)
    if not security.verify_password(body.current_password, str(user["password_hash"])):
        raise StudioHttpError(400, "Mật khẩu hiện tại không đúng", "INVALID_CURRENT_PASSWORD")
    return mfa_client.totp_setup(
        user["id"], username_hint=user["username"], display_name_hint=user["display_name"]
    )


@router.post("/auth/totp/enable")
def enable_totp(body: TotpEnableRequest, request: Request) -> dict[str, Any]:
    """Confirm 6-digit TOTP code to activate 2FA and update local mirror column totp_enabled_at."""
    user = _require_web_session_user(request)
    res = mfa_client.totp_enable(user["id"], setup_token=body.setup_token, code=body.code.strip())
    enabled_at = _parse_iso_timestamp(res.get("totpEnabledAt")) or time.time()
    with db.connect_db(write=True) as conn:
        conn.execute(
            "UPDATE users SET totp_enabled_at = ?, updated_at = ? WHERE id = ?",
            (enabled_at, time.time(), user["id"]),
        )
    return res


@router.post("/auth/totp/recovery/regenerate")
def regenerate_recovery_codes(body: TotpActionCodeRequest, request: Request) -> dict[str, Any]:
    """Verify currentPassword + 6-digit TOTP and generate a fresh set of 8 recovery codes."""
    user = _require_web_session_user(request)
    if not security.verify_password(body.current_password, str(user["password_hash"])):
        raise StudioHttpError(400, "Mật khẩu hiện tại không đúng", "INVALID_CURRENT_PASSWORD")
    return mfa_client.totp_regenerate_recovery(user["id"], code=body.code.strip())


@router.post("/auth/totp/disable")
def disable_totp(body: TotpActionCodeRequest, request: Request) -> dict[str, Any]:
    """Verify currentPassword + TOTP/recovery code and disable TOTP (clears totp_enabled_at mirror)."""
    user = _require_web_session_user(request)
    if not security.verify_password(body.current_password, str(user["password_hash"])):
        raise StudioHttpError(400, "Mật khẩu hiện tại không đúng", "INVALID_CURRENT_PASSWORD")
    res = mfa_client.totp_disable(user["id"], code=body.code.strip())
    with db.connect_db(write=True) as conn:
        conn.execute(
            "UPDATE users SET totp_enabled_at = NULL, updated_at = ? WHERE id = ?",
            (time.time(), user["id"]),
        )
    return res


@router.post("/auth/passkeys/register/options")
def register_passkey_options(body: CurrentPasswordRequest, request: Request) -> dict[str, Any]:
    """Verify currentPassword and request WebAuthn registration options from Pegacorn MFA."""
    user = _require_web_session_user(request)
    if not security.verify_password(body.current_password, str(user["password_hash"])):
        raise StudioHttpError(400, "Mật khẩu hiện tại không đúng", "INVALID_CURRENT_PASSWORD")
    return mfa_client.passkey_register_options(
        user["id"], username_hint=user["username"], display_name_hint=user["display_name"]
    )


@router.post("/auth/passkeys/register/verify", status_code=201)
def register_passkey_verify(body: PasskeyRegisterVerifyRequest, request: Request) -> dict[str, Any]:
    """Store newly verified Passkey on Pegacorn MFA and update mirror passkey_count."""
    user = _require_web_session_user(request)
    res = mfa_client.passkey_register_verify(
        user["id"],
        challenge_id=body.challenge_id,
        name=body.name.strip() or "Thiết bị của tôi",
        credential=body.credential,
    )
    with db.connect_db(write=True) as conn:
        conn.execute(
            "UPDATE users SET passkey_count = passkey_count + 1, updated_at = ? WHERE id = ?",
            (time.time(), user["id"]),
        )
    return res


@router.patch("/auth/passkeys/{passkey_id}")
def rename_passkey(passkey_id: str, body: PasskeyRenameRequest, request: Request) -> dict[str, Any]:
    """Rename a registered Passkey."""
    user = _require_web_session_user(request)
    return mfa_client.passkey_rename(passkey_id, user_id=user["id"], name=body.name.strip())


@router.delete("/auth/passkeys/{passkey_id}")
def remove_passkey(
    passkey_id: str,
    request: Request,
    body: PasskeyDeleteRequest | None = None,
) -> dict[str, bool]:
    """Verify currentPassword and remove a Passkey from Pegacorn MFA."""
    user = _require_web_session_user(request)
    pwd = (body.current_password if body else "") or request.headers.get("x-current-password", "")
    if not pwd or not security.verify_password(pwd, str(user["password_hash"])):
        raise StudioHttpError(400, "Mật khẩu hiện tại không đúng", "INVALID_CURRENT_PASSWORD")
    mfa_client.passkey_delete(passkey_id, user_id=user["id"])
    with db.connect_db(write=True) as conn:
        conn.execute(
            "UPDATE users SET passkey_count = MAX(0, passkey_count - 1), updated_at = ? WHERE id = ?",
            (time.time(), user["id"]),
        )
    return {"ok": True}


@router.post("/auth/tokens")
def create_api_token(body: CreateApiTokenRequest, request: Request) -> dict[str, Any]:
    """Issue a scoped persistent token for MCP Agents (kind='mcp') or Windows Worker (kind='worker')."""
    user = _require_web_session_user(request)
    if body.current_password and not security.verify_password(body.current_password, str(user["password_hash"])):
        raise StudioHttpError(400, "Mật khẩu hiện tại không đúng", "INVALID_CURRENT_PASSWORD")
    kind = body.kind.strip().lower()
    if kind not in {"mcp", "worker"}:
        raise StudioHttpError(400, "Loại token phải là 'mcp' hoặc 'worker'", "INVALID_TOKEN_KIND")
    prefix_tag = "mppm_wrk_" if kind == "worker" else "mppm_mcp_"
    raw_token = f"{prefix_tag}{secrets.token_urlsafe(30)}"
    token_hash = security.hash_token(raw_token)
    now = time.time()
    expires_at = (now + body.expires_days * 86400) if body.expires_days else None
    tid = f"tok_{uuid.uuid4().hex[:12]}"
    with db.connect_db(write=True) as conn:
        conn.execute(
            """
            INSERT INTO api_tokens (
                id, user_id, name, prefix, token_hash, kind, expires_at, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                tid,
                user["id"],
                body.name.strip()[:64],
                raw_token[:16],
                token_hash,
                kind,
                expires_at,
                now,
            ),
        )
    return {
        "token": {
            "id": tid,
            "name": body.name.strip()[:64],
            "prefix": raw_token[:16],
            "kind": kind,
            "expires_at": expires_at,
            "created_at": now,
        },
        "raw_token": raw_token,
    }


@router.delete("/auth/tokens/{token_id}")
def revoke_api_token(token_id: str, request: Request) -> dict[str, bool]:
    """Revoke an existing MCP or Worker API token."""
    user = _require_web_session_user(request)
    with db.connect_db(write=True) as conn:
        cur = conn.execute(
            "UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL",
            (time.time(), token_id, user["id"]),
        )
    if cur.rowcount == 0:
        raise StudioHttpError(404, "Không tìm thấy token cần thu hồi", "TOKEN_NOT_FOUND")
    return {"ok": True}
