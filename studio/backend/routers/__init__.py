"""Combined router for /api/studio/* endpoints."""

from __future__ import annotations

from fastapi import APIRouter

from studio.backend.routers import (
    auth,
    bootstrap,
    catalogs,
    jobs,
    modules,
    notifications,
    projects,
    providers,
    radar,
    settings,
    social,
    storage_r2,
    tasks_ext,
    timelines,
    worker,
)

studio_router = APIRouter(prefix="/api/studio", tags=["Studio"])
studio_router.include_router(auth.router)
studio_router.include_router(bootstrap.router)
studio_router.include_router(catalogs.router)
studio_router.include_router(jobs.router)
studio_router.include_router(modules.router)
studio_router.include_router(notifications.router)
studio_router.include_router(projects.router)
studio_router.include_router(providers.router)
studio_router.include_router(radar.router)
studio_router.include_router(settings.router)
studio_router.include_router(social.router)
studio_router.include_router(storage_r2.router)
studio_router.include_router(tasks_ext.router)
studio_router.include_router(timelines.router)
studio_router.include_router(worker.router)
