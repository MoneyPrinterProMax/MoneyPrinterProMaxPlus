"""Standalone Windows Tailnet worker pull-loop agent (Phase 2 runner skeleton)."""

from __future__ import annotations

import argparse
import os
import platform
import socket
import sys
import threading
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


def _report_complete_with_retry(
    client: httpx.Client, job_id: str, payload: dict[str, Any], *, attempts: int = 3
) -> None:
    last_exc: Exception | None = None
    for idx in range(attempts):
        try:
            _api_call(client, "POST", f"/api/studio/worker/jobs/{job_id}/complete", payload)
            return
        except Exception as exc:
            last_exc = exc
            if idx + 1 < attempts:
                time.sleep(2.0 * (idx + 1))
    if last_exc is not None:
        raise last_exc


def _hydrate_job_state(client: httpx.Client, timeline_id: str) -> None:
    from studio.backend import project_store, timeline_store

    tl_resp = _api_call(client, "GET", f"/api/studio/timelines/{timeline_id}?audit=false")
    tl_doc = (tl_resp or {}).get("timeline")
    if isinstance(tl_doc, dict):
        with timeline_store._timeline_lock(timeline_id):
            timeline_store._write_timeline_locked(timeline_id, tl_doc)
    proj_resp = _api_call(client, "GET", "/api/studio/projects")
    ing_resp = _api_call(client, "GET", "/api/studio/ingredients?include_global=true")
    if isinstance(proj_resp, dict) or isinstance(ing_resp, dict):
        projects = (proj_resp or {}).get("projects") or [] if isinstance(proj_resp, dict) else []
        ingredients = (ing_resp or {}).get("ingredients") or [] if isinstance(ing_resp, dict) else []
        path = project_store._db_path()
        with project_store._db_lock(path):
            local_store = project_store._read_locked(path)
            for proj in projects:
                if isinstance(proj, dict) and proj.get("id"):
                    local_store["projects"][str(proj["id"])] = proj
            for ing in ingredients:
                if isinstance(ing, dict) and ing.get("id"):
                    local_store["ingredients"][str(ing["id"])] = ing
            project_store._write_locked(path, local_store)


def _execute_claimed_job(client: httpx.Client, worker_id: str, job: dict[str, Any]) -> None:
    from app.services import state as sm
    from studio.backend import r2_storage, timeline_renderer, timeline_store

    job_id = str(job["job_id"])
    job_type = str(job["job_type"])
    timeline_id = str(job.get("timeline_id") or "")
    target_tid = str(job.get("task_id") or "")
    payload = dict(job.get("payload") or {})

    if job_type != "timeline_render" or not timeline_id:
        _report_complete_with_retry(
            client,
            job_id,
            {"worker_id": worker_id, "success": False, "error": f"Unsupported job_type: {job_type}"},
        )
        return

    stop_hb = threading.Event()
    hostname = platform.node() or socket.gethostname() or "windows-worker"

    def _heartbeat_loop() -> None:
        while not stop_hb.wait(25.0):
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
                        "active_job_id": job_id,
                    },
                )
                local_task = sm.state.get_task(target_tid) if target_tid else None
                pct = max(15, min(95, int((local_task or {}).get("progress") or 20)))
                _api_call(
                    client,
                    "POST",
                    f"/api/studio/worker/jobs/{job_id}/progress",
                    {"worker_id": worker_id, "progress": pct, "logs": []},
                )
            except Exception:
                continue

    try:
        _api_call(
            client,
            "POST",
            f"/api/studio/worker/jobs/{job_id}/progress",
            {
                "worker_id": worker_id,
                "progress": 15,
                "logs": [{"level": "INFO", "text": f"Worker đang tải Timeline {timeline_id}..."}],
            },
        )
        _hydrate_job_state(client, timeline_id)
        hb_thread = threading.Thread(target=_heartbeat_loop, daemon=True)
        hb_thread.start()
        try:
            res = timeline_renderer.start_timeline_render(
                timeline_id,
                quality=str(payload.get("quality") or "final"),
                force_bypass_continuity=bool(payload.get("force_bypass_continuity", False)),
                wait=True,
                task_id=target_tid,
            )
        finally:
            stop_hb.set()
            hb_thread.join(timeout=2.0)

        local_video = Path(str(res.get("video_path") or ""))
        if not local_video.is_file():
            raise RuntimeError("Worker render không tạo ra tệp video đầu ra")
        out_keys: list[str] = []
        if r2_storage.is_r2_enabled():
            resolved_tid = target_tid or str(res["task_id"])
            r2_key = r2_storage.build_r2_key("task", resolved_tid, local_video.name)
            r2_storage.upload_file(local_video, r2_key, category="task", entity_id=resolved_tid)
            out_keys.append(r2_key)
            local_thumb = local_video.parent / "thumbnail-1.jpg"
            if local_thumb.is_file():
                thumb_key = r2_storage.build_r2_key("task", resolved_tid, local_thumb.name)
                r2_storage.upload_file(local_thumb, thumb_key, category="task", entity_id=resolved_tid)
                out_keys.append(thumb_key)
        else:
            boot = _api_call(client, "GET", "/api/studio/bootstrap")
            if ((boot or {}).get("r2") or {}).get("enabled"):
                raise RuntimeError(
                    "Gateway bật R2 nhưng Windows Worker thiếu cấu hình R2_* để tải video kết quả lên"
                )
        tl = timeline_store.get_timeline(timeline_id, run_audit=False)
        complete_payload: dict[str, Any] = {
            "worker_id": worker_id,
            "success": True,
            "output_r2_keys": out_keys,
            "preview_filename": str(tl.get("preview_filename") or ""),
            "result": res,
        }
    except Exception as exc:
        complete_payload = {
            "worker_id": worker_id,
            "success": False,
            "error": str(exc)[:500],
        }

    # Report completion outside the render try/except so transient network blips never mark a finished render failed.
    _report_complete_with_retry(client, job_id, complete_payload)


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
