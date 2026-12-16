"""Standalone Windows Tailnet worker pull-loop agent (Phase 2 runner skeleton)."""

from __future__ import annotations

import argparse
import os
import platform
import socket
import sys
import time
from pathlib import Path
from typing import Any

import httpx

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))


def _api_call(client: httpx.Client, method: str, path: str, body: dict[str, Any] | None = None) -> Any:
    resp = client.request(method.upper(), path, json=body)
    resp.raise_for_status()
    return resp.json() if resp.content else {}


def _execute_claimed_job(client: httpx.Client, worker_id: str, job: dict[str, Any]) -> None:
    from studio.backend import r2_storage, timeline_renderer, timeline_store

    job_id = str(job["job_id"])
    job_type = str(job["job_type"])
    timeline_id = str(job.get("timeline_id") or "")
    payload = dict(job.get("payload") or {})

    if job_type != "timeline_render" or not timeline_id:
        _api_call(
            client,
            "POST",
            f"/api/studio/worker/jobs/{job_id}/complete",
            {"worker_id": worker_id, "success": False, "error": f"Unsupported job_type: {job_type}"},
        )
        return

    try:
        _api_call(
            client,
            "POST",
            f"/api/studio/worker/jobs/{job_id}/progress",
            {
                "worker_id": worker_id,
                "progress": 20,
                "logs": [{"level": "INFO", "text": f"Worker đang tải Timeline {timeline_id}..."}],
            },
        )
        res = timeline_renderer.start_timeline_render(
            timeline_id,
            quality=str(payload.get("quality") or "final"),
            force_bypass_continuity=bool(payload.get("force_bypass_continuity", False)),
            wait=True,
        )
        local_video = Path(str(res.get("video_path") or ""))
        out_keys: list[str] = []
        if local_video.is_file() and r2_storage.is_r2_enabled():
            target_tid = str(job["task_id"] or res["task_id"])
            r2_key = r2_storage.build_r2_key("task", target_tid, local_video.name)
            r2_storage.upload_file(local_video, r2_key, category="task", entity_id=target_tid)
            out_keys.append(r2_key)
            local_thumb = local_video.parent / "thumbnail-1.jpg"
            if local_thumb.is_file():
                thumb_key = r2_storage.build_r2_key("task", target_tid, local_thumb.name)
                r2_storage.upload_file(local_thumb, thumb_key, category="task", entity_id=target_tid)
                out_keys.append(thumb_key)
        tl = timeline_store.get_timeline(timeline_id, run_audit=False)
        _api_call(
            client,
            "POST",
            f"/api/studio/worker/jobs/{job_id}/complete",
            {
                "worker_id": worker_id,
                "success": True,
                "output_r2_keys": out_keys,
                "preview_filename": str(tl.get("preview_filename") or ""),
                "result": res,
            },
        )
    except Exception as exc:
        _api_call(
            client,
            "POST",
            f"/api/studio/worker/jobs/{job_id}/complete",
            {"worker_id": worker_id, "success": False, "error": str(exc)[:500]},
        )


def run_worker_loop(*, gateway_url: str, token: str, worker_id: str, poll_seconds: float = 5.0) -> None:
    """Continuously heartbeat and claim queued heavy-render jobs from VPS Gateway."""
    headers = {"Authorization": f"Bearer {token.strip()}"} if token.strip() else {}
    hostname = platform.node() or socket.gethostname() or "windows-worker"
    with httpx.Client(base_url=gateway_url.rstrip("/"), headers=headers, timeout=30.0) as client:
        while True:
            try:
                _api_call(
                    client,
                    "POST",
                    "/api/studio/worker/heartbeat",
                    {
                        "worker_id": worker_id,
                        "hostname": hostname,
                        "capabilities": {"platform": sys.platform, "hw_codec": True},
                        "status": "online",
                    },
                )
                claimed = _api_call(client, "POST", "/api/studio/worker/jobs/claim", {"worker_id": worker_id})
                job = (claimed or {}).get("job")
                if isinstance(job, dict):
                    _execute_claimed_job(client, worker_id, job)
                    continue
            except Exception as exc:
                print(f"[mppmp-worker] poll error: {exc}", file=sys.stderr, flush=True)
            time.sleep(max(2.0, poll_seconds))


def main() -> None:
    parser = argparse.ArgumentParser(description="MoneyPrinterProMaxPlus Windows Tailnet Worker Agent")
    parser.add_argument("--gateway-url", default=os.environ.get("STUDIO_GATEWAY_URL", "http://127.0.0.1:23262"))
    parser.add_argument("--token", default=os.environ.get("STUDIO_WORKER_TOKEN", ""))
    parser.add_argument("--worker-id", default=os.environ.get("STUDIO_WORKER_ID", platform.node() or "win-worker-1"))
    parser.add_argument("--poll-seconds", type=float, default=5.0)
    args = parser.parse_args()
    run_worker_loop(
        gateway_url=args.gateway_url,
        token=args.token,
        worker_id=args.worker_id,
        poll_seconds=args.poll_seconds,
    )


if __name__ == "__main__":
    main()
