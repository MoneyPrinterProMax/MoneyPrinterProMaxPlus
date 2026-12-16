"""Unified Studio error contract matching Pegacorn PMS HTTP backend rules."""

from __future__ import annotations

import logging

from fastapi import Request
from fastapi.responses import JSONResponse

_logger = logging.getLogger("studio.backend")


class StudioHttpError(Exception):
    """Domain error emitted by /api/studio/* endpoints."""

    def __init__(self, status_code: int, message: str, code: str | None = None) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.message = message
        self.code = code


async def studio_exception_handler(_: Request, exc: StudioHttpError) -> JSONResponse:
    """Return consistent { code?, message } JSON with no-store cache headers."""
    payload: dict[str, str] = {"message": exc.message}
    if exc.code:
        payload["code"] = exc.code
    return JSONResponse(
        status_code=exc.status_code,
        content=payload,
        headers={
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "X-Frame-Options": "DENY",
            "Referrer-Policy": "strict-origin-when-cross-origin",
        },
    )


async def unexpected_exception_handler(request: Request, exc: Exception) -> JSONResponse:
    """Hide internal tracebacks and secrets on unhandled 500 errors."""
    _logger.error(
        "Unhandled error (%s) on %s %s",
        type(exc).__name__,
        request.method,
        request.url.path,
    )
    return JSONResponse(
        status_code=500,
        content={"code": "INTERNAL_ERROR", "message": "Lỗi hệ thống nội bộ"},
        headers={
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "X-Frame-Options": "DENY",
            "Referrer-Policy": "strict-origin-when-cross-origin",
        },
    )
