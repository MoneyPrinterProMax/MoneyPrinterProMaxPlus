"""Cryptographic primitives for secret encryption, Argon2id passwords, and short-lived MFA tokens."""

from __future__ import annotations

import base64
import hashlib
import hmac
import os
import secrets
import threading
import time
from pathlib import Path
from typing import Any

import jwt
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.argon2 import Argon2id
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from app import paths
from studio.backend.errors import StudioHttpError

_CIPHER_PREFIX = "k1:"
_ARGON_TIME_COST = 3
_ARGON_MEMORY_COST = 65536
_ARGON_LANES = 4
_ARGON_LENGTH = 32
_DUMMY_PASSWORD_HASH: str | None = None
_DUMMY_LOCK = threading.Lock()
_ARGON_SEMAPHORE = threading.BoundedSemaphore(4)


def validate_production_secrets() -> None:
    """Fail fast in production when required cryptographic secrets are missing or weak."""
    if os.environ.get("STUDIO_ENV", "").strip().lower() != "production":
        return
    master_key = os.environ.get("STUDIO_MASTER_KEY", "").strip()
    if len(master_key) < 32:
        raise RuntimeError("STUDIO_MASTER_KEY (>= 32 chars) is required in production")
    mfa_jwt_secret = os.environ.get("STUDIO_MFA_JWT_SECRET", "").strip()
    if mfa_jwt_secret and len(mfa_jwt_secret) < 32:
        raise RuntimeError("STUDIO_MFA_JWT_SECRET must be at least 32 characters in production")


def _master_key_file() -> Path:
    return paths.storage_root() / "studio" / ".master.key"


def _decode_key_material(raw: str) -> bytes:
    cleaned = raw.strip()
    try:
        decoded = base64.urlsafe_b64decode(cleaned.encode("ascii") + b"===")
        if len(decoded) >= 16:
            return decoded
    except Exception:
        pass
    return hashlib.sha256(cleaned.encode("utf-8")).digest()


def _get_master_key_bytes() -> bytes:
    env_key = os.environ.get("STUDIO_MASTER_KEY", "").strip()
    if env_key:
        return _decode_key_material(env_key)

    if os.environ.get("STUDIO_ENV", "").strip().lower() == "production":
        raise StudioHttpError(
            500,
            "Thiếu biến môi trường STUDIO_MASTER_KEY cho chế độ production",
            "MISSING_MASTER_KEY",
        )

    key_file = _master_key_file()
    if key_file.is_file():
        stored = key_file.read_text(encoding="utf-8").strip()
        if stored:
            return _decode_key_material(stored)

    key_file.parent.mkdir(parents=True, exist_ok=True)
    generated = base64.urlsafe_b64encode(secrets.token_bytes(32)).decode("ascii")
    try:
        key_file.write_text(generated, encoding="utf-8")
        if os.name != "nt":
            os.chmod(key_file, 0o600)
    except OSError:
        pass
    return _decode_key_material(generated)


def _derive_subkey(info: bytes) -> bytes:
    master = _get_master_key_bytes()
    return HKDF(
        algorithm=hashes.SHA256(),
        length=32,
        salt=b"mppmp-vault-v1",
        info=info,
    ).derive(master)


def encrypt_secret(plaintext: str) -> str:
    """Encrypt sensitive config/token strings with AES-256-GCM across Windows and Linux."""
    raw = str(plaintext or "")
    if not raw:
        return ""
    key = _derive_subkey(b"studio-secrets")
    nonce = os.urandom(12)
    ciphertext = AESGCM(key).encrypt(nonce, raw.encode("utf-8"), None)
    ct_body, tag = ciphertext[:-16], ciphertext[-16:]
    return f"{_CIPHER_PREFIX}{nonce.hex()}:{tag.hex()}:{ct_body.hex()}"


def decrypt_secret(payload: str) -> str:
    """Decrypt AES-256-GCM secret payload; raise StudioHttpError on tamper/wrong key."""
    cleaned = str(payload or "").strip()
    if not cleaned:
        return ""
    if not cleaned.startswith(_CIPHER_PREFIX):
        return cleaned
    parts = cleaned[len(_CIPHER_PREFIX) :].split(":")
    if len(parts) != 3:
        raise StudioHttpError(500, "Định dạng dữ liệu mã hóa không hợp lệ", "SECRET_DECRYPT_FAILED")
    try:
        nonce = bytes.fromhex(parts[0])
        tag = bytes.fromhex(parts[1])
        ct_body = bytes.fromhex(parts[2])
        key = _derive_subkey(b"studio-secrets")
        plain = AESGCM(key).decrypt(nonce, ct_body + tag, None)
        return plain.decode("utf-8")
    except Exception as exc:
        raise StudioHttpError(500, "Không thể giải mã bí mật đã lưu", "SECRET_DECRYPT_FAILED") from exc


def hash_password(password: str) -> str:
    """Hash a user password using Argon2id."""
    if not password:
        raise ValueError("Password cannot be empty")
    salt = os.urandom(16)
    kdf = Argon2id(
        salt=salt,
        length=_ARGON_LENGTH,
        iterations=_ARGON_TIME_COST,
        lanes=_ARGON_LANES,
        memory_cost=_ARGON_MEMORY_COST,
    )
    with _ARGON_SEMAPHORE:
        digest = kdf.derive(password.encode("utf-8"))
    b64_salt = base64.b64encode(salt).decode("ascii").rstrip("=")
    b64_hash = base64.b64encode(digest).decode("ascii").rstrip("=")
    return f"$argon2id$v=19$m={_ARGON_MEMORY_COST},t={_ARGON_TIME_COST},p={_ARGON_LANES}${b64_salt}${b64_hash}"


def verify_password(password: str, encoded_hash: str) -> bool:
    """Constant-time Argon2id password verification."""
    if not password or not encoded_hash:
        return False
    parts = encoded_hash.split("$")
    if len(parts) != 6 or parts[1] != "argon2id":
        return False
    try:
        params = dict(item.split("=", 1) for item in parts[3].split(",") if "=" in item)
        mem = int(params["m"])
        iters = int(params["t"])
        lanes = int(params["p"])
        salt_b64 = parts[4] + "=" * ((4 - len(parts[4]) % 4) % 4)
        hash_b64 = parts[5] + "=" * ((4 - len(parts[5]) % 4) % 4)
        salt = base64.b64decode(salt_b64.encode("ascii"))
        expected = base64.b64decode(hash_b64.encode("ascii"))
        kdf = Argon2id(
            salt=salt,
            length=len(expected),
            iterations=iters,
            lanes=lanes,
            memory_cost=mem,
        )
        with _ARGON_SEMAPHORE:
            derived = kdf.derive(password.encode("utf-8"))
        return hmac.compare_digest(derived, expected)
    except Exception:
        return False


def _get_mfa_jwt_key() -> bytes:
    raw_jwt = os.environ.get("STUDIO_MFA_JWT_SECRET", "").strip()
    if raw_jwt:
        return HKDF(
            algorithm=hashes.SHA256(),
            length=32,
            salt=b"mppmp-vault-v1",
            info=b"studio-mfa-jwt",
        ).derive(_decode_key_material(raw_jwt))
    return _derive_subkey(b"studio-mfa-jwt")


def dummy_verify_password(password: str) -> None:
    """Spend comparable Argon2id CPU time when a username does not exist."""
    global _DUMMY_PASSWORD_HASH
    if _DUMMY_PASSWORD_HASH is None:
        with _DUMMY_LOCK:
            if _DUMMY_PASSWORD_HASH is None:
                _DUMMY_PASSWORD_HASH = hash_password(secrets.token_urlsafe(24))
    verify_password(password or "invalid", _DUMMY_PASSWORD_HASH)


def hash_token(raw_token: str) -> str:
    """Return SHA-256 hex digest for bearer/cookie session lookup."""
    return hashlib.sha256(raw_token.encode("utf-8")).hexdigest()


def issue_mfa_token(user_id: str, token_version: int, ttl_seconds: int = 300) -> str:
    """Issue short-lived JWT binding step-1 password login to step-2 MFA verification."""
    now = int(time.time())
    key = _get_mfa_jwt_key()
    payload = {
        "sub": user_id,
        "tv": int(token_version),
        "purpose": "mfa_login",
        "iat": now,
        "exp": now + max(60, int(ttl_seconds)),
    }
    return jwt.encode(payload, key, algorithm="HS256")


def verify_mfa_token(token: str) -> dict[str, Any]:
    """Decode and validate a step-2 mfa_login JWT."""
    key = _get_mfa_jwt_key()
    try:
        decoded = jwt.decode(token.strip(), key, algorithms=["HS256"])
    except jwt.PyJWTError as exc:
        raise StudioHttpError(401, "Phiên xác thực 2FA đã hết hạn, vui lòng đăng nhập lại", "MFA_TOKEN_INVALID") from exc
    if decoded.get("purpose") != "mfa_login" or not decoded.get("sub"):
        raise StudioHttpError(401, "Mã xác thực 2FA không hợp lệ", "MFA_TOKEN_INVALID")
    return dict(decoded)
