"""MoneyPrinterProMaxPlus FastAPI sidecar entrypoint.

Important: configure desktop storage and FFmpeg environment variables BEFORE importing app.*
because app.config.config evaluates config.toml and IMAGEIO_FFMPEG_EXE on module import.
"""

from __future__ import annotations

import argparse
import ipaddress
import os
import secrets
import signal
import socket
import sys
import threading
import time
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from starlette.middleware.base import BaseHTTPMiddleware

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

_ALLOWED_ORIGINS = [
    "http://tauri.localhost",
    "https://tauri.localhost",
    "tauri://localhost",
    "http://localhost:23261",
    "http://127.0.0.1:23261",
]
_MEDIA_QUERY_AUTH_PREFIXES = (
    "/api/v1/stream/",
    "/api/v1/download/",
    "/tasks/",
    "/api/studio/ingredients/media/",
    "/api/studio/timelines/media/",
    "/api/studio/media/stream/",
    "/api/studio/storage/presign-read",
)
_PUBLIC_AUTH_PATHS = frozenset(
    {
        "/api/studio/auth/status",
        "/api/studio/auth/login",
        "/api/studio/auth/logout",
        "/api/studio/auth/mfa/totp",
        "/api/studio/auth/mfa/passkey/options",
        "/api/studio/auth/mfa/passkey/verify",
        "/api/studio/auth/passkey/login/options",
        "/api/studio/auth/passkey/login/verify",
    }
)
_ALLOW_PASSWORD_CHANGE_PATHS = frozenset(
    {
        "/api/studio/auth/status",
        "/api/studio/auth/logout",
        "/api/studio/auth/password",
    }
)
_ALLOW_2FA_SETUP_PATHS = frozenset(
    {
        "/api/studio/auth/status",
        "/api/studio/auth/logout",
        "/api/studio/auth/security",
        "/api/studio/auth/totp/setup",
        "/api/studio/auth/totp/enable",
        "/api/studio/auth/passkeys/register/options",
        "/api/studio/auth/passkeys/register/verify",
    }
)
_MUTATING_METHODS = frozenset({"POST", "PUT", "PATCH", "DELETE"})
_WORKER_ALLOWED_PREFIXES = (
    "/ping",
    "/api/studio/bootstrap",
    "/api/studio/worker/",
    "/api/studio/storage/",
    "/api/studio/timelines/",
    "/api/studio/ingredients/",
    "/api/v1/download/",
    "/api/v1/stream/",
    "/tasks/",
)


def _is_loopback_host(host: str) -> bool:
    cleaned = host.strip().strip("[]").lower()
    if cleaned == "localhost":
        return True
    try:
        return ipaddress.ip_address(cleaned).is_loopback
    except ValueError:
        return False


def _build_allowed_origins() -> list[str]:
    from app.asgi import parse_cors_allowed_origins

    origins = list(_ALLOWED_ORIGINS)
    for origin in parse_cors_allowed_origins(
        os.environ.get("STUDIO_CORS_ORIGINS", "")
    ):
        if origin not in origins:
            origins.append(origin)
    return origins


def _configure_runtime_env(*, desktop: bool, storage_default: str = "") -> None:
    if desktop:
        os.environ["MPT_DESKTOP"] = "1"
    from app import desktop_storage

    if desktop:
        desktop_storage.configure_at_startup(storage_default)

    ffmpeg_name = "ffmpeg.exe" if sys.platform == "win32" else "ffmpeg"
    for media_tools in (
        Path(__file__).resolve().parent / "tools",
        REPO_ROOT / "desktop" / "tools",
    ):
        bundled_ffmpeg = media_tools / ffmpeg_name
        if bundled_ffmpeg.is_file():
            os.environ["PATH"] = (
                str(media_tools) + os.pathsep + os.environ.get("PATH", "")
            )
            os.environ.setdefault("IMAGEIO_FFMPEG_EXE", str(bundled_ffmpeg))
            break


class StudioAuthMiddleware(BaseHTTPMiddleware):
    """Enforce cookie session, CSRF Origin check, Argon2id + MFA gates, and scoped tokens."""

    def __init__(
        self,
        app: FastAPI,
        session_token: str | None,
        *,
        has_web_dist: bool = False,
        allowed_origins: list[str] | None = None,
    ) -> None:
        super().__init__(app)
        self._expected = (session_token or "").strip()
        self._has_web_dist = has_web_dist
        self._allowed_origins = {o.rstrip("/") for o in (allowed_origins or []) if o}

    @staticmethod
    def _apply_security_headers(response):
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        response.headers.setdefault("X-Frame-Options", "DENY")
        response.headers.setdefault("Referrer-Policy", "strict-origin-when-cross-origin")
        return response

    def _is_origin_allowed(self, request: Request) -> bool:
        origin = request.headers.get("origin", "").strip().rstrip("/")
        if not origin or "*" in self._allowed_origins:
            return True
        if origin in self._allowed_origins:
            return True
        proto = (
            request.headers.get("x-forwarded-proto", "").split(",")[0].strip().lower()
            or request.url.scheme.strip().lower()
        )
        host = request.headers.get("host", "").strip() or request.url.netloc
        self_origin = f"{proto}://{host}".rstrip("/") if host else ""
        return bool(self_origin and origin == self_origin)

    @classmethod
    def _forbidden(cls, code: str, message: str) -> JSONResponse:
        return cls._apply_security_headers(
            JSONResponse(
                status_code=403,
                content={"code": code, "message": message},
                headers={"Cache-Control": "no-store"},
            )
        )

    @classmethod
    def _unauthorized(cls, message: str = "Invalid studio session token") -> JSONResponse:
        return cls._apply_security_headers(
            JSONResponse(
                status_code=401,
                content={"code": "UNAUTHORIZED", "message": message},
                headers={"Cache-Control": "no-store"},
            )
        )

    async def dispatch(self, request: Request, call_next):
        from studio.backend.routers import auth as auth_router

        path = request.url.path
        if (
            path in _PUBLIC_AUTH_PATHS
            and request.method in _MUTATING_METHODS
            and not self._is_origin_allowed(request)
        ):
            return self._forbidden("FORBIDDEN_ORIGIN", "Origin không được phép")

        if (
            request.method == "OPTIONS"
            or path == "/ping"
            or path in _PUBLIC_AUTH_PATHS
            or (
                request.method == "GET"
                and path == "/api/studio/social/youtube/oauth/callback"
            )
            or (
                self._has_web_dist
                and request.method in {"GET", "HEAD"}
                and not path.startswith(("/api/", "/mcp", "/tasks/"))
                and path != "/mcp"
            )
        ):
            response = await call_next(request)
            if path.startswith("/api/studio/") or path == "/mcp":
                response.headers.setdefault("Cache-Control", "no-store")
            return self._apply_security_headers(response)

        # Reject duplicate Authorization headers deterministically.
        auth_values = (
            request.headers.getlist("authorization")
            if hasattr(request.headers, "getlist")
            else ([request.headers["authorization"]] if "authorization" in request.headers else [])
        )
        if len(auth_values) > 1:
            return self._unauthorized("Duplicate authorization headers")

        provided = request.headers.get("x-studio-token", "").strip()
        if not provided and len(auth_values) == 1:
            raw_auth = auth_values[0].strip()
            if len(raw_auth) >= 7 and raw_auth[:7].lower() == "bearer ":
                provided = raw_auth[7:].strip()
        if (
            not provided
            and request.method in {"GET", "HEAD"}
            and path.startswith(_MEDIA_QUERY_AUTH_PREFIXES)
        ):
            provided = request.query_params.get("studio_token", "").strip()

        cookie_raw = request.cookies.get(auth_router.SESSION_COOKIE_NAME, "").strip()
        worker_env_token = os.environ.get("STUDIO_WORKER_TOKEN", "").strip()

        authenticated = False
        if provided and self._expected and secrets.compare_digest(
            provided.encode("utf-8"), self._expected.encode("utf-8")
        ):
            request.state.auth_kind = "session_token"
            request.state.auth_user = None
            authenticated = True
        elif provided and worker_env_token and secrets.compare_digest(
            provided.encode("utf-8"), worker_env_token.encode("utf-8")
        ):
            request.state.auth_kind = "worker"
            request.state.auth_user = None
            authenticated = True
        elif provided:
            token_user = auth_router.authenticate_api_token(provided)
            if token_user is not None:
                request.state.auth_kind = str(token_user.get("token_kind") or "mcp")
                request.state.auth_user = token_user
                authenticated = True
            else:
                return self._unauthorized()
        elif cookie_raw:
            sess_user = auth_router.authenticate_cookie_token(cookie_raw)
            if sess_user is not None:
                request.state.auth_kind = "session"
                request.state.auth_user = sess_user
                authenticated = True

        if authenticated:
            kind = getattr(request.state, "auth_kind", "")
            user = getattr(request.state, "auth_user", None)
            if (
                kind == "session"
                and request.method in _MUTATING_METHODS
                and not self._is_origin_allowed(request)
            ):
                return self._forbidden("FORBIDDEN_ORIGIN", "Origin không được phép")
            if kind == "worker" and not path.startswith(_WORKER_ALLOWED_PREFIXES):
                return self._forbidden(
                    "FORBIDDEN_TOKEN_SCOPE",
                    "Token worker chỉ được truy cập API hàng đợi và lưu trữ",
                )
            if kind == "mcp" and path.startswith("/api/studio/auth/"):
                return self._forbidden(
                    "FORBIDDEN_TOKEN_SCOPE",
                    "MCP token không có quyền thay đổi mật khẩu, 2FA hoặc API token",
                )
            if isinstance(user, dict):
                if user.get("must_change_password") and (
                    kind != "session" or path not in _ALLOW_PASSWORD_CHANGE_PATHS
                ):
                    return self._forbidden(
                        "PASSWORD_CHANGE_REQUIRED",
                        "Bạn cần đổi mật khẩu trước khi tiếp tục sử dụng",
                    )
                enforce_2fa = os.environ.get("STUDIO_ENFORCE_2FA", "").strip() == "1"
                has_mfa = bool(user.get("totp_enabled_at")) or int(user.get("passkey_count") or 0) > 0
                if (enforce_2fa or user.get("two_factor_required")) and not has_mfa and (
                    kind != "session" or path not in _ALLOW_2FA_SETUP_PATHS
                ):
                    return self._forbidden(
                        "TWO_FACTOR_SETUP_REQUIRED",
                        "Tài khoản yêu cầu thiết lập xác thực 2FA hoặc Passkey trước khi dùng",
                    )
        else:
            require_auth = (
                bool(self._expected)
                or auth_router.user_count() > 0
                or os.environ.get("STUDIO_REQUIRE_AUTH", "").strip() == "1"
            )
            if require_auth:
                return self._unauthorized()

        response = await call_next(request)
        if (
            path.startswith("/api/studio/") or path == "/mcp"
        ) and "cache-control" not in response.headers:
            response.headers["Cache-Control"] = "no-store"
        return self._apply_security_headers(response)


def create_studio_app(session_token: str | None = None) -> FastAPI:
    """Build the FastAPI application before upstream Mount('/') shadows new routes."""
    from app.asgi import get_application
    from app.utils import utils
    from studio.backend import (
        db_state,
        hw_codec,
        mfa_client,
        provider_registry,
        r2_storage,
        security,
        whisper_http,
    )
    from studio.backend.errors import (
        StudioHttpError,
        studio_exception_handler,
        unexpected_exception_handler,
    )
    from studio.backend.log_buffer import log_buffer
    from studio.backend.routers import auth as auth_router
    from studio.backend.routers import studio_router
    from studio.backend.routers.mcp import create_mcp_router

    allowed_origins = _build_allowed_origins()
    if os.environ.get("STUDIO_ENV", "").strip().lower() == "production":
        security.validate_production_secrets()
        if "*" in allowed_origins and os.environ.get("STUDIO_REQUIRE_AUTH", "").strip() == "1":
            raise RuntimeError(
                "STUDIO_CORS_ORIGINS cannot be '*' when STUDIO_REQUIRE_AUTH=1 in production"
            )
        if os.environ.get("STUDIO_ENFORCE_2FA", "").strip() == "1" and not mfa_client.is_mfa_configured():
            raise RuntimeError(
                "STUDIO_ENFORCE_2FA=1 requires MFA_SERVICE_URL and MFA_API_KEY in production"
            )

    db_state.install_sqlite_state()
    auth_router.ensure_seed_admin()
    log_buffer.install()
    hw_codec.install()
    whisper_http.install()
    provider_registry.install_provider_registry()

    dist_dir = (REPO_ROOT / "studio" / "web" / "dist").resolve()
    has_web_dist = (dist_dir / "index.html").is_file()

    application = get_application()
    application.title = "MoneyPrinterProMaxPlus Sidecar"
    application.add_exception_handler(StudioHttpError, studio_exception_handler)
    application.add_exception_handler(Exception, unexpected_exception_handler)
    application.include_router(studio_router)

    application.include_router(create_mcp_router(allowed_origins))

    token = (
        session_token
        if session_token is not None
        else os.environ.get("STUDIO_SESSION_TOKEN", "")
    )
    application.add_middleware(
        StudioAuthMiddleware,
        session_token=token,
        has_web_dist=has_web_dist,
        allowed_origins=allowed_origins,
    )
    application.add_middleware(
        CORSMiddleware,
        allow_origins=allowed_origins,
        allow_credentials=("*" not in allowed_origins),
        allow_methods=["*"],
        allow_headers=["*"],
        expose_headers=["Mcp-Session-Id"],
        allow_private_network="*" not in allowed_origins,
    )

    @application.get("/tasks/{task_id}/{file_path:path}")
    def serve_task_artifact(task_id: str, file_path: str):
        base_dir = Path(utils.task_dir()).resolve()
        candidate = (base_dir / task_id / file_path).resolve()
        if not candidate.is_relative_to(base_dir):
            return JSONResponse(status_code=403, content={"code": "FORBIDDEN_PATH", "message": "Forbidden"})
        if candidate.is_file():
            return FileResponse(candidate)
        if r2_storage.is_r2_enabled():
            clean_name = file_path.lstrip("/").split("/")[-1]
            r2_key = r2_storage.build_r2_key("task", task_id, clean_name)
            r2_url = r2_storage.presign_read_url(r2_key)
            if r2_url:
                return RedirectResponse(url=r2_url, status_code=307, headers={"Cache-Control": "private, max-age=300"})
        return JSONResponse(status_code=404, content={"code": "NOT_FOUND", "message": "Task file not found"})

    application.mount(
        "/tasks",
        StaticFiles(directory=utils.task_dir(), html=False),
        name="studio-tasks",
    )

    if has_web_dist:
        if (dist_dir / "assets").is_dir():
            application.mount("/assets", StaticFiles(directory=str(dist_dir / "assets")), name="pwa-assets")
        if (dist_dir / "icons").is_dir():
            application.mount("/icons", StaticFiles(directory=str(dist_dir / "icons")), name="pwa-icons")

        @application.get("/manifest.webmanifest")
        def serve_webmanifest():
            mf = dist_dir / "manifest.webmanifest"
            if not mf.is_file():
                return JSONResponse(status_code=404, content={"message": "Not found"})
            return FileResponse(mf, media_type="application/manifest+json")

        @application.get("/sw.js")
        def serve_service_worker():
            sw = dist_dir / "sw.js"
            if not sw.is_file():
                return JSONResponse(status_code=404, content={"message": "Not found"})
            return FileResponse(sw, media_type="application/javascript", headers={"Cache-Control": "no-cache"})

        @application.get("/{full_path:path}")
        def serve_pwa_spa(full_path: str):
            if full_path.startswith(("api/", "mcp", "tasks/", "ping")):
                return JSONResponse(status_code=404, content={"message": "Not found"})
            candidate = (dist_dir / full_path).resolve() if full_path else (dist_dir / "index.html")
            if full_path and candidate.is_relative_to(dist_dir) and candidate.is_file():
                return FileResponse(candidate)
            return FileResponse(dist_dir / "index.html", headers={"Cache-Control": "no-cache"})

    return application


def _watch_desktop(server: object, ready_file: Path) -> None:
    if sys.platform == "win32":
        # Polling a shutdown file avoids blocking stdin reads during NumPy DLL init (numpy#24290).
        shutdown_file = ready_file.with_name("shutdown")
        while not shutdown_file.exists():
            time.sleep(0.1)
        server.should_exit = True
        return
    sys.stdin.buffer.read(1)
    pid = os.getpid()
    if os.getpgrp() == pid:
        os.killpg(pid, signal.SIGTERM)
    else:
        os.kill(pid, signal.SIGTERM)


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(
        description="MoneyPrinterProMaxPlus FastAPI sidecar"
    )
    parser.add_argument("--host", default=os.environ.get("STUDIO_HOST", "127.0.0.1"))
    parser.add_argument(
        "--port", type=int, default=int(os.environ.get("STUDIO_PORT", "23262"))
    )
    parser.add_argument("--desktop", action="store_true")
    parser.add_argument("--remote", action="store_true")
    parser.add_argument("--allow-unauthenticated", action="store_true")
    parser.add_argument("--ready-file", type=Path, default=None)
    args = parser.parse_args(argv)

    if args.remote:
        os.environ["STUDIO_REMOTE_MODE"] = "1"

    if (
        args.ready_file is None
        and not _is_loopback_host(args.host)
        and not os.environ.get("STUDIO_SESSION_TOKEN", "").strip()
        and os.environ.get("STUDIO_REQUIRE_AUTH", "").strip() != "1"
        and not args.allow_unauthenticated
    ):
        sys.stderr.write(
            "Refusing to bind non-loopback host without STUDIO_SESSION_TOKEN or STUDIO_REQUIRE_AUTH=1. "
            "Set auth env vars or pass --allow-unauthenticated.\n"
        )
        raise SystemExit(2)

    _configure_runtime_env(
        desktop=args.desktop,
        storage_default=os.environ.get("MPT_DESKTOP_STORAGE_DEFAULT", ""),
    )

    import uvicorn

    app = create_studio_app()
    if args.ready_file is not None:
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            port = listener.getsockname()[1]
            server = uvicorn.Server(
                uvicorn.Config(app, host="127.0.0.1", port=port, access_log=False)
            )
            temporary = args.ready_file.with_suffix(".tmp")
            temporary.write_text(str(port), encoding="ascii")
            temporary.replace(args.ready_file)
            threading.Thread(
                target=_watch_desktop, args=(server, args.ready_file), daemon=True
            ).start()
            server.run(sockets=[listener])
        return

    uvicorn.run(
        app,
        host=args.host,
        port=args.port,
        log_level="warning",
        proxy_headers=True,
        forwarded_allow_ips="127.0.0.1",
    )


if __name__ == "__main__":
    main()
