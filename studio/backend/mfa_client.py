"""HTTP client adapter for Headless Multi-Tenant Pegacorn MFA Service (TOTP + WebAuthn Passkeys)."""

from __future__ import annotations

import os
from typing import Any
from urllib.parse import quote

import httpx

from studio.backend.errors import StudioHttpError

_MFA_CODE_MESSAGES_VI: dict[str, tuple[int, str]] = {
    "MFA_LOCKED": (429, "Xác thực bị tạm khóa 15 phút do nhập sai nhiều lần"),
    "INVALID_CODE": (400, "Mã xác thực 2FA hoặc mã khôi phục không đúng"),
    "CHALLENGE_INVALID": (400, "Phiên xác thực đã hết hạn hoặc không hợp lệ, vui lòng thử lại"),
    "PASSKEY_LIMIT_REACHED": (400, "Đã đạt giới hạn tối đa 10 Passkey trên tài khoản"),
    "PASSKEY_INVALID": (400, "Chữ ký Passkey không hợp lệ"),
    "PASSKEY_NOT_FOUND": (404, "Không tìm thấy Passkey đã chọn"),
    "PASSKEY_SUBJECT_MISMATCH": (403, "Passkey không thuộc tài khoản đang đăng nhập"),
    "DUPLICATE_PASSKEY": (409, "Passkey này đã được đăng ký trước đó"),
    "NO_PASSKEY": (400, "Tài khoản này chưa đăng ký Passkey nào"),
    "NO_TENANT_PASSKEYS": (400, "Hệ thống chưa có Passkey nào được đăng ký"),
    "MFA_NOT_ENABLED": (400, "Xác thực 2FA chưa được kích hoạt"),
    "VALIDATION_ERROR": (400, "Dữ liệu xác thực 2FA không hợp lệ"),
    "UNAUTHORIZED": (502, "Khóa kết nối tới dịch vụ Pegacorn MFA không hợp lệ"),
}


def is_mfa_configured() -> bool:
    """Return True when both MFA_SERVICE_URL and MFA_API_KEY are set."""
    return bool(
        os.environ.get("MFA_SERVICE_URL", "").strip()
        and os.environ.get("MFA_API_KEY", "").strip()
    )


def _service_headers() -> dict[str, str]:
    api_key = os.environ.get("MFA_API_KEY", "").strip()
    headers: dict[str, str] = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
    }
    cf_id = os.environ.get("MFA_CF_CLIENT_ID", "").strip()
    cf_secret = os.environ.get("MFA_CF_CLIENT_SECRET", "").strip()
    if cf_id and cf_secret:
        headers["CF-Access-Client-Id"] = cf_id
        headers["CF-Access-Client-Secret"] = cf_secret
    return headers


def _request(
    method: str,
    path: str,
    *,
    json_body: dict[str, Any] | None = None,
    params: dict[str, str] | None = None,
    require_auth: bool = True,
) -> Any:
    base_url = os.environ.get("MFA_SERVICE_URL", "").strip().rstrip("/")
    if not base_url or (require_auth and not os.environ.get("MFA_API_KEY", "").strip()):
        raise StudioHttpError(
            503,
            "Dịch vụ xác thực Pegacorn MFA chưa được cấu hình (MFA_SERVICE_URL / MFA_API_KEY)",
            "MFA_NOT_CONFIGURED",
        )
    headers = _service_headers() if require_auth else {}
    url = f"{base_url}{path}"
    try:
        with httpx.Client(timeout=8.0) as client:
            resp = client.request(method.upper(), url, json=json_body, params=params, headers=headers)
    except httpx.HTTPError as exc:
        raise StudioHttpError(
            503,
            f"Không thể kết nối dịch vụ Pegacorn MFA ({type(exc).__name__})",
            "MFA_SERVICE_UNAVAILABLE",
        ) from exc

    if resp.status_code == 204:
        return {}
    try:
        payload = resp.json() if resp.content else {}
    except ValueError:
        payload = {"message": resp.text.strip()}

    if resp.status_code >= 400:
        code = str((payload or {}).get("code") or (payload or {}).get("error") or "").strip().upper()
        if code in _MFA_CODE_MESSAGES_VI:
            mapped_status, mapped_msg = _MFA_CODE_MESSAGES_VI[code]
            raise StudioHttpError(mapped_status, mapped_msg, code)
        raw_msg = str((payload or {}).get("message") or f"Lỗi dịch vụ MFA (HTTP {resp.status_code})")
        raise StudioHttpError(resp.status_code if resp.status_code < 500 else 502, raw_msg, code or "MFA_ERROR")

    return payload


def get_health() -> dict[str, Any]:
    if not os.environ.get("MFA_SERVICE_URL", "").strip():
        return {"configured": False, "ok": False}
    try:
        data = _request("GET", "/health", require_auth=False)
        return {"configured": True, "ok": bool((data or {}).get("ok", True))}
    except StudioHttpError as exc:
        return {"configured": True, "ok": False, "error": exc.message}


def get_subject(user_id: str) -> dict[str, Any]:
    data = _request("GET", f"/v1/subjects/{quote(str(user_id), safe='')}")
    return dict((data or {}).get("subject") or data or {})


def totp_setup(user_id: str, *, username_hint: str, display_name_hint: str = "") -> dict[str, Any]:
    return dict(
        _request(
            "POST",
            "/v1/totp/setup",
            json_body={
                "externalUserId": user_id,
                "usernameHint": username_hint,
                "displayNameHint": display_name_hint or username_hint,
            },
        )
        or {}
    )


def totp_enable(user_id: str, *, setup_token: str, code: str) -> dict[str, Any]:
    return dict(
        _request(
            "POST",
            "/v1/totp/enable",
            json_body={"externalUserId": user_id, "setupToken": setup_token, "code": code},
        )
        or {}
    )


def totp_verify(user_id: str, *, code: str, allow_recovery: bool = True) -> dict[str, Any]:
    return dict(
        _request(
            "POST",
            "/v1/totp/verify",
            json_body={"externalUserId": user_id, "code": code, "allowRecovery": allow_recovery},
        )
        or {}
    )


def totp_regenerate_recovery(user_id: str, *, code: str) -> dict[str, Any]:
    return dict(
        _request(
            "POST",
            "/v1/totp/recovery/regenerate",
            json_body={"externalUserId": user_id, "code": code},
        )
        or {}
    )


def totp_disable(user_id: str, *, code: str) -> dict[str, Any]:
    return dict(
        _request(
            "POST",
            "/v1/totp/disable",
            json_body={"externalUserId": user_id, "code": code},
        )
        or {}
    )


def passkey_register_options(user_id: str, *, username_hint: str, display_name_hint: str = "") -> dict[str, Any]:
    return dict(
        _request(
            "POST",
            "/v1/passkeys/register/options",
            json_body={
                "externalUserId": user_id,
                "usernameHint": username_hint,
                "displayNameHint": display_name_hint or username_hint,
            },
        )
        or {}
    )


def passkey_register_verify(user_id: str, *, challenge_id: str, name: str, credential: dict[str, Any]) -> dict[str, Any]:
    return dict(
        _request(
            "POST",
            "/v1/passkeys/register/verify",
            json_body={
                "externalUserId": user_id,
                "challengeId": challenge_id,
                "name": name,
                "credential": credential,
            },
        )
        or {}
    )


def passkey_login_options(*, user_id: str | None = None, strict_subject: bool = False) -> dict[str, Any]:
    body: dict[str, Any] = {"strictSubject": strict_subject}
    if user_id:
        body["externalUserId"] = user_id
    return dict(_request("POST", "/v1/passkeys/login/options", json_body=body) or {})


def passkey_login_verify(*, challenge_id: str, credential: dict[str, Any]) -> dict[str, Any]:
    return dict(
        _request(
            "POST",
            "/v1/passkeys/login/verify",
            json_body={"challengeId": challenge_id, "credential": credential},
        )
        or {}
    )


def passkey_rename(passkey_id: str, *, user_id: str, name: str) -> dict[str, Any]:
    return dict(
        _request(
            "PATCH",
            f"/v1/passkeys/{quote(str(passkey_id), safe='')}",
            json_body={"externalUserId": user_id, "name": name},
        )
        or {}
    )


def passkey_delete(passkey_id: str, *, user_id: str) -> None:
    _request("DELETE", f"/v1/passkeys/{quote(str(passkey_id), safe='')}", params={"externalUserId": user_id})
