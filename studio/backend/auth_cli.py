"""CLI for seeding/resetting the owner account and emergency 2FA resets."""

from __future__ import annotations

import argparse
import os
import sys
import time
import uuid

from studio.backend import db, security


def _cmd_seed_admin(args: argparse.Namespace) -> int:
    username = os.environ.get("STUDIO_ADMIN_USERNAME", "admin").strip().lower()
    if len(username) < 2:
        sys.stderr.write("STUDIO_ADMIN_USERNAME must be at least 2 characters.\n")
        return 1

    if args.password_stdin:
        password = sys.stdin.read().rstrip("\r\n")
    else:
        password = os.environ.get("STUDIO_ADMIN_PASSWORD", "")

    if len(password) < 8:
        sys.stderr.write("Password must be at least 8 characters.\n")
        return 1

    display_name = os.environ.get("STUDIO_ADMIN_DISPLAY_NAME", "").strip() or username
    if args.enforce_2fa is not None:
        two_factor_required = 1 if args.enforce_2fa else 0
    else:
        default_enforce = "1" if os.environ.get("MFA_SERVICE_URL", "").strip() else "0"
        two_factor_required = 0 if os.environ.get("STUDIO_ENFORCE_2FA", default_enforce).strip() == "0" else 1

    db.ensure_schema()
    now = time.time()
    pw_hash = security.hash_password(password)

    with db.connect_db(write=True) as conn:
        existing = conn.execute(
            "SELECT id, username FROM users WHERE username = ?",
            (username,),
        ).fetchone()
        if existing is not None:
            if not args.reset_password:
                print(f"Admin user '{username}' already exists (id={existing['id']}). Use --reset-password to rotate.")
                return 0
            conn.execute(
                """
                UPDATE users
                SET password_hash = ?,
                    token_version = token_version + 1,
                    failed_attempts = 0,
                    locked_until = NULL,
                    two_factor_required = ?,
                    updated_at = ?
                WHERE id = ?
                """,
                (pw_hash, two_factor_required, now, existing["id"]),
            )
            conn.execute(
                "UPDATE auth_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
                (now, existing["id"]),
            )
            conn.execute(
                "UPDATE api_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
                (now, existing["id"]),
            )
            print(f"Rotated password and revoked sessions and API tokens for '{username}' (id={existing['id']}).")
            return 0

        uid = f"usr_{uuid.uuid4().hex[:12]}"
        conn.execute(
            """
            INSERT INTO users (
                id, username, display_name, password_hash, role, active,
                token_version, must_change_password, two_factor_required,
                created_at, updated_at
            ) VALUES (?, ?, ?, ?, 'owner', 1, 1, 0, ?, ?, ?)
            """,
            (uid, username, display_name, pw_hash, two_factor_required, now, now),
        )
        print(f"Created owner user '{username}' (id={uid}, two_factor_required={bool(two_factor_required)}).")
        return 0


def _cmd_reset_2fa(args: argparse.Namespace) -> int:
    username = args.username.strip().lower()
    if not username:
        sys.stderr.write("Username is required.\n")
        return 1

    db.ensure_schema()
    now = time.time()
    with db.connect_db(write=True) as conn:
        existing = conn.execute(
            "SELECT id, username FROM users WHERE username = ?",
            (username,),
        ).fetchone()
        if existing is None:
            sys.stderr.write(f"User '{username}' not found.\n")
            return 1
        uid = str(existing["id"])
        conn.execute(
            """
            UPDATE users
            SET totp_enabled_at = NULL,
                passkey_count = 0,
                token_version = token_version + 1,
                failed_attempts = 0,
                locked_until = NULL,
                updated_at = ?
            WHERE id = ?
            """,
            (now, uid),
        )
        conn.execute(
            "UPDATE auth_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
            (now, uid),
        )
        conn.execute(
            "UPDATE api_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
            (now, uid),
        )
    print(f"Reset local 2FA mirror and revoked sessions and API tokens for '{username}' (id={uid}).")
    print(f"Also run on pegacorn-mfa: docker exec pegacorn-mfa pnpm subject:reset mppmp {uid} [--clear-passkeys]")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="MPPMP Studio auth administration CLI")
    sub = parser.add_subparsers(dest="command", required=True)

    seed = sub.add_parser("seed-admin", help="Seed or rotate the owner account from env or stdin")
    seed.add_argument("--reset-password", action="store_true", help="Rotate password and revoke sessions if user exists")
    seed.add_argument("--password-stdin", action="store_true", help="Read password from stdin instead of STUDIO_ADMIN_PASSWORD")
    tfa_group = seed.add_mutually_exclusive_group()
    tfa_group.add_argument("--enforce-2fa", dest="enforce_2fa", action="store_true", default=None)
    tfa_group.add_argument("--no-enforce-2fa", dest="enforce_2fa", action="store_false", default=None)
    seed.set_defaults(func=_cmd_seed_admin)

    reset = sub.add_parser("reset-2fa", help="Clear local 2FA mirror, bump token_version, and revoke sessions")
    reset.add_argument("username", help="Username to reset 2FA for")
    reset.set_defaults(func=_cmd_reset_2fa)

    args = parser.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
