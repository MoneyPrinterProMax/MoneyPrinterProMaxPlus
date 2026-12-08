"""Unified Studio error contract matching Pegacorn PMS HTTP backend rules."""

from __future__ import annotations

from fastapi import Request
from fastapi.responses import JSONResponse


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
        headers={"Cache-Control": "no-store"},
    )
