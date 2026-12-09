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
from fastapi.responses import JSONResponse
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
    """Enforce per-session RAM-only token without touching config.app['api_key']."""

    def __init__(self, app: FastAPI, session_token: str | None) -> None:
        super().__init__(app)
        self._expected = (session_token or "").strip()

    async def dispatch(self, request: Request, call_next):
        path = request.url.path
        if (
            request.method == "OPTIONS"
            or path == "/ping"
            or (
                request.method == "GET"
                and path == "/api/studio/social/youtube/oauth/callback"
            )
        ):
            return await call_next(request)

        if self._expected:
            provided = request.headers.get("x-studio-token", "")
            if not provided:
                auth_values = (
                    request.headers.getlist("authorization")
                    if hasattr(request.headers, "getlist")
                    else (
                        [request.headers["authorization"]]
                        if "authorization" in request.headers
                        else []
                    )
                )
                if len(auth_values) == 1:
                    raw_auth = auth_values[0].strip()
                    if len(raw_auth) >= 7 and raw_auth[:7].lower() == "bearer ":
                        provided = raw_auth[7:].strip()
            if (
                not provided
                and request.method in {"GET", "HEAD"}
                and path.startswith(_MEDIA_QUERY_AUTH_PREFIXES)
            ):
                provided = request.query_params.get("studio_token", "")
            if not provided or not secrets.compare_digest(
                provided.encode("utf-8"), self._expected.encode("utf-8")
            ):
                return JSONResponse(
                    status_code=401,
                    content={
                        "code": "UNAUTHORIZED",
                        "message": "Invalid studio session token",
                    },
                    headers={"Cache-Control": "no-store"},
                )

        response = await call_next(request)
        if (
            path.startswith("/api/studio/") or path == "/mcp"
        ) and "cache-control" not in response.headers:
            response.headers["Cache-Control"] = "no-store"
        return response


def create_studio_app(session_token: str | None = None) -> FastAPI:
    """Build the FastAPI application before upstream Mount('/') shadows new routes."""
    from app.asgi import get_application
    from app.utils import utils
    from studio.backend import hw_codec, whisper_http
    from studio.backend.errors import StudioHttpError, studio_exception_handler
    from studio.backend.log_buffer import log_buffer
    from studio.backend.routers import studio_router
    from studio.backend.routers.mcp import create_mcp_router

    log_buffer.install()
    hw_codec.install()
    whisper_http.install()

    application = get_application()
    application.title = "MoneyPrinterProMaxPlus Sidecar"
    application.add_exception_handler(StudioHttpError, studio_exception_handler)
    application.include_router(studio_router)

    allowed_origins = _build_allowed_origins()
    application.include_router(create_mcp_router(allowed_origins))

    token = (
        session_token
        if session_token is not None
        else os.environ.get("STUDIO_SESSION_TOKEN", "")
    )
    application.add_middleware(StudioAuthMiddleware, session_token=token)
    application.add_middleware(
        CORSMiddleware,
        allow_origins=allowed_origins,
        allow_credentials=False,
        allow_methods=["*"],
        allow_headers=["*"],
        expose_headers=["Mcp-Session-Id"],
        allow_private_network="*" not in allowed_origins,
    )
    application.mount(
        "/tasks",
        StaticFiles(directory=utils.task_dir(), html=False),
        name="studio-tasks",
    )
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
        and not args.allow_unauthenticated
    ):
        sys.stderr.write(
            "Refusing to bind non-loopback host without STUDIO_SESSION_TOKEN. "
            "Set STUDIO_SESSION_TOKEN or pass --allow-unauthenticated.\n"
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
