"""Sidecar bootstrap status endpoint."""

from __future__ import annotations

import os

from fastapi import APIRouter

from app import __version__, desktop_storage, paths
from app.config import config
from app.services import state as sm
from app.utils import utils

router = APIRouter()


@router.get("/bootstrap")
def get_bootstrap() -> dict[str, object]:
    """Return runtime status, active defaults, and local storage locations."""
    configured_dir = desktop_storage.configured_directory()
    ffmpeg_bin = utils.get_ffmpeg_binary()
    ffmpeg_ready = bool(
        ffmpeg_bin and (ffmpeg_bin == "ffmpeg" or os.path.isfile(ffmpeg_bin))
    )
    app_snapshot = config.snapshot_config_with_pending(config.app)
    ui_snapshot = config.snapshot_config_with_pending(config.ui)

    task_ids = sm.state.list_task_ids(scan_count=100)
    active_count = 0
    for task_id in task_ids:
        task = sm.state.get_task(task_id)
        if task and task.get("state") == 4:
            active_count += 1

    return {
        "app_name": "MoneyPrinterProMaxPlus",
        "upstream_version": __version__,
        "runtime_root": str(paths.runtime_root()),
        "storage_root": str(paths.storage_root()),
        "configured_storage_dir": str(configured_dir) if configured_dir else "",
        "desktop_mode": os.environ.get("MPT_DESKTOP") == "1",
        "ffmpeg_ready": ffmpeg_ready,
        "ffmpeg_path": ffmpeg_bin,
        "redis_enabled": bool(app_snapshot.get("enable_redis", False)),
        "active_task_count": active_count,
        "total_task_count": len(task_ids),
        "active_llm_provider": str(app_snapshot.get("llm_provider") or "moonshot"),
        "active_voice_name": str(ui_snapshot.get("voice_name") or ""),
    }
