"""Combined router for /api/studio/* endpoints."""

from __future__ import annotations

from fastapi import APIRouter

from studio.backend.routers import bootstrap, catalogs, projects, settings, social, tasks_ext, timelines

studio_router = APIRouter(prefix="/api/studio", tags=["Studio"])
studio_router.include_router(bootstrap.router)
studio_router.include_router(catalogs.router)
studio_router.include_router(projects.router)
studio_router.include_router(settings.router)
studio_router.include_router(social.router)
studio_router.include_router(tasks_ext.router)
studio_router.include_router(timelines.router)
