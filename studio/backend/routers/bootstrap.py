"""Sidecar bootstrap status endpoint."""

from __future__ import annotations

import json
import os
import platform
import socket
import sys
from pathlib import Path

from fastapi import APIRouter

from app import __version__, desktop_storage, paths
from app.config import config
from app.services import state as sm
from app.services import video as video_service
from app.utils import utils
from studio.backend import hw_codec, project_store, r2_storage, whisper_http
from studio.backend.modules import muse2api_manager, wavespeed_manager
from studio.backend.routers import auth as auth_router
from studio.backend.routers import worker as worker_router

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
    """Return runtime status, active defaults, machine capabilities, and storage locations."""
    configured_dir = desktop_storage.configured_directory()
    ffmpeg_bin = utils.get_ffmpeg_binary()
    ffmpeg_ready = bool(
        ffmpeg_bin and (ffmpeg_bin == "ffmpeg" or os.path.isfile(ffmpeg_bin))
    )
    app_snapshot = config.snapshot_config_with_pending(config.app)
    ui_snapshot = config.snapshot_config_with_pending(config.ui)
    whisper_snapshot = config.snapshot_config_with_pending(
        config._cfg.get("whisper", config.whisper)
    )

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

    cpu_threads = max(1, int(os.cpu_count() or 2))
    recommended_n_threads = min(8, max(2, cpu_threads // 2))
    hostname = platform.node() or socket.gethostname() or "localhost"
    available_codecs, codecs_probed = (
        hw_codec.get_video_codec_capabilities(ffmpeg_bin)
        if ffmpeg_ready
        else (["libx264"], False)
    )
    raw_bgm_volume = ui_snapshot.get("bgm_volume")
    bgm_volume = (
        float(raw_bgm_volume)
        if isinstance(raw_bgm_volume, (int, float))
        else 0.2
    )

    whisper_info = {
        **whisper_http.get_whisper_status(),
        "model_size": str(whisper_snapshot.get("model_size") or "large-v3"),
        "device": str(whisper_snapshot.get("device") or "cpu"),
    }
    store_counts = project_store.get_store_counts()
    studio_role = os.environ.get("STUDIO_ROLE", "standalone").strip().lower() or "standalone"

    return {
        "app_name": "MoneyPrinterProMaxPlus",
        "upstream_version": __version__,
        "studio_role": studio_role,
        "auth_enabled": (
            auth_router.user_count() > 0
            or bool(os.environ.get("STUDIO_SESSION_TOKEN", "").strip())
            or os.environ.get("STUDIO_REQUIRE_AUTH", "").strip() == "1"
        ),
        "runtime_root": str(paths.runtime_root()),
        "storage_root": str(paths.storage_root()),
        "configured_storage_dir": str(configured_dir) if configured_dir else "",
        "desktop_mode": desktop_mode,
        "remote_mode": remote_mode,
        "r2": r2_storage.r2_status_summary(),
        "workers": worker_router.get_worker_summary(),
        "modules": {
            "wavespeed": wavespeed_manager.get_bootstrap_summary(),
            "muse2api": muse2api_manager.get_bootstrap_summary(),
        },
        "ffmpeg_ready": ffmpeg_ready,
        "ffmpeg_path": ffmpeg_bin,
        "redis_enabled": bool(app_snapshot.get("enable_redis", False)),
        "active_task_count": active_count,
        "total_task_count": len(task_ids),
        "active_project_id": store_counts["active_project_id"],
        "project_count": store_counts["project_count"],
        "ingredient_count": store_counts["ingredient_count"],
        "active_llm_provider": str(app_snapshot.get("llm_provider") or "moonshot"),
        "active_voice_name": str(ui_snapshot.get("voice_name") or ""),
        "video_codec_configured": codec_configured,
        "video_codec_effective": codec_effective,
        "video_codec_fallback": codec_configured != codec_effective,
        "whisper": whisper_info,
        "machine": {
            "hostname": hostname,
            "os_platform": sys.platform,
            "cpu_threads": cpu_threads,
            "recommended_n_threads": recommended_n_threads,
            "available_video_codecs": available_codecs,
            "codecs_probed": codecs_probed,
            "cuda_available": hw_codec.is_cuda_available(),
            "subtitle_provider": str(app_snapshot.get("subtitle_provider") or "edge"),
            "defaults": {
                "video_source": str(app_snapshot.get("video_source") or "pexels"),
                "voice_name": str(ui_snapshot.get("voice_name") or ""),
                "font_name": str(ui_snapshot.get("font_name") or ""),
                "bgm_type": str(ui_snapshot.get("bgm_type") or "random"),
                "bgm_volume": bgm_volume,
                "subtitle_enabled": bool(ui_snapshot.get("subtitle_enabled", True)),
                "subtitle_position": str(ui_snapshot.get("subtitle_position") or "bottom"),
                "subtitle_display_mode": str(
                    ui_snapshot.get("subtitle_display_mode") or "sentence"
                ),
                "subtitle_animation": str(
                    ui_snapshot.get("subtitle_animation") or "none"
                ),
            },
        },
        "last_backup": _read_backup_status(paths.runtime_root()),
        "capabilities": {
            "can_open_folder": not remote_mode and studio_role != "gateway",
            "can_edit_storage": desktop_mode and not remote_mode and studio_role != "gateway",
            "chatgpt_oauth_supported": not remote_mode and studio_role != "gateway",
        },
    }
