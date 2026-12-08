"""Sidecar bootstrap status endpoint."""

from __future__ import annotations

import json
import os
from pathlib import Path

from fastapi import APIRouter

from app import __version__, desktop_storage, paths
from app.config import config
from app.services import state as sm
from app.services import video as video_service
from app.utils import utils
from studio.backend import whisper_http

router = APIRouter()

_MAX_BACKUP_STATUS_BYTES = 16384


def _read_backup_status(runtime_root: Path) -> dict[str, object] | None:
    status_path = runtime_root / "backup-status.json"
    try:
        if not status_path.is_file() or status_path.stat().st_size > _MAX_BACKUP_STATUS_BYTES:
            return None
        raw = json.loads(status_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, ValueError):
        return None
    if not isinstance(raw, dict):
        return None
    return {
        "last_run_utc": str(raw.get("last_run_utc") or ""),
        "ok": bool(raw.get("ok", False)),
        "mode": str(raw.get("mode") or ""),
        "dry_run": bool(raw.get("dry_run", False)),
        "error": str(raw.get("error") or ""),
    }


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

    desktop_mode = os.environ.get("MPT_DESKTOP") == "1"
    remote_mode = os.environ.get("STUDIO_REMOTE_MODE") == "1"
    codec_configured = video_service._get_configured_video_codec()
    codec_effective = video_service._get_effective_video_codec()

    return {
        "app_name": "MoneyPrinterProMaxPlus",
        "upstream_version": __version__,
        "runtime_root": str(paths.runtime_root()),
        "storage_root": str(paths.storage_root()),
        "configured_storage_dir": str(configured_dir) if configured_dir else "",
        "desktop_mode": desktop_mode,
        "remote_mode": remote_mode,
        "ffmpeg_ready": ffmpeg_ready,
        "ffmpeg_path": ffmpeg_bin,
        "redis_enabled": bool(app_snapshot.get("enable_redis", False)),
        "active_task_count": active_count,
        "total_task_count": len(task_ids),
        "active_llm_provider": str(app_snapshot.get("llm_provider") or "moonshot"),
        "active_voice_name": str(ui_snapshot.get("voice_name") or ""),
        "video_codec_configured": codec_configured,
        "video_codec_effective": codec_effective,
        "video_codec_fallback": codec_configured != codec_effective,
        "whisper": whisper_http.get_whisper_status(),
        "last_backup": _read_backup_status(paths.runtime_root()),
        "capabilities": {
            "can_open_folder": not remote_mode,
            "can_edit_storage": desktop_mode and not remote_mode,
            "chatgpt_oauth_supported": not remote_mode,
        },
    }
