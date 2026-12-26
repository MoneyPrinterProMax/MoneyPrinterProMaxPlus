"""Standalone Windows Tailnet worker pull-loop agent (Phase 2 runner skeleton)."""

from __future__ import annotations

import argparse
import asyncio
import base64
import json
import os
import platform
import socket
import sys
import threading
import time
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit, urlunsplit

import httpx
from websockets.asyncio.client import connect as ws_connect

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


def _gateway_ws_tunnel_url(gateway_url: str) -> str:
    parsed = urlsplit(gateway_url.strip().rstrip("/"))
    scheme = "wss" if parsed.scheme == "https" else "ws"
    base_path = parsed.path.rstrip("/")
    return urlunsplit((scheme, parsed.netloc, f"{base_path}/api/studio/worker/muse2api-tunnel", "", ""))


async def _handle_worker_control_path(
    path: str,
    json_body: Any,
) -> tuple[int, dict[str, str], bytes]:
    from studio.backend.modules import muse2api_manager

    body = json_body if isinstance(json_body, dict) else {}
    if path == "/__worker__/status":
        info = await asyncio.to_thread(muse2api_manager.get_worker_runtime_info)
    elif path == "/__worker__/sync":
        info = await asyncio.to_thread(muse2api_manager.apply_worker_sync_payload, body)
    elif path == "/__worker__/update":
        sha = str(body.get("target_sha") or "").strip()
        await asyncio.to_thread(muse2api_manager.install_or_update_source, sha)
        info = await asyncio.to_thread(muse2api_manager.get_worker_runtime_info)
    elif path == "/__worker__/rollback":
        await asyncio.to_thread(muse2api_manager.rollback_source)
        info = await asyncio.to_thread(muse2api_manager.get_worker_runtime_info)
    elif path == "/__worker__/restart":
        await asyncio.to_thread(muse2api_manager.restart_subprocess)
        info = await asyncio.to_thread(muse2api_manager.get_worker_runtime_info)
    elif path == "/__worker__/browsers/close-idle":
        return (
            200,
            {"content-type": "application/json"},
            json.dumps({"ok": True, "closed": 0}, ensure_ascii=False).encode("utf-8"),
        )
    else:
        return 404, {"content-type": "application/json"}, json.dumps(
            {"error": {"code": "NOT_FOUND", "message": f"Unknown control route: {path}"}}
        ).encode("utf-8")
    raw = json.dumps({"ok": True, "info": info}, ensure_ascii=False).encode("utf-8")
    return 200, {"content-type": "application/json"}, raw


async def _handle_tunnel_request_frame(
    ws: Any,
    local_http: httpx.AsyncClient,
    send_lock: asyncio.Lock,
    frame: dict[str, Any],
) -> None:
    from studio.backend.modules import muse2api_manager, muse2api_tunnel

    req_id = str(frame.get("req_id") or "")
    if not req_id:
        return
    method = str(frame.get("method") or "GET").upper()
    path = str(frame.get("path") or "/")
    params = frame.get("params") if isinstance(frame.get("params"), dict) else None
    headers = frame.get("headers") if isinstance(frame.get("headers"), dict) else None
    json_body = frame.get("json")

    try:
        clean_path = muse2api_tunnel.validate_tunnel_path(path)
        if clean_path.startswith("/__worker__/"):
            status, resp_headers, raw = await _handle_worker_control_path(clean_path, json_body)
        else:
            req_kwargs: dict[str, Any] = {}
            if params:
                req_kwargs["params"] = params
            if headers:
                req_kwargs["headers"] = {str(k): str(v) for k, v in headers.items()}
            if json_body is not None and method not in {"GET", "HEAD", "DELETE"}:
                req_kwargs["json"] = json_body
            resp = await local_http.request(
                method,
                f"{muse2api_manager.MUSE2API_BASE_URL}{clean_path}",
                **req_kwargs,
            )
            status = resp.status_code
            resp_headers = {
                k: v
                for k, v in resp.headers.items()
                if k.lower() in {"content-type", "cache-control"}
            }
            raw = resp.content
        out = {
            "type": "http_response",
            "req_id": req_id,
            "status": status,
            "headers": resp_headers,
            "body_b64": base64.b64encode(raw).decode("ascii") if raw else "",
        }
    except Exception as exc:
        err_msg = str(getattr(exc, "message", exc) or type(exc).__name__)[:400]
        out = {"type": "http_error", "req_id": req_id, "error": err_msg}

    async with send_lock:
        await ws.send(json.dumps(out, ensure_ascii=False))


async def _serve_muse2api_tunnel_once(
    *,
    ws_url: str,
    headers: dict[str, str],
    worker_id: str,
    hostname: str,
    stop_event: threading.Event,
) -> None:
    from studio.backend.modules import muse2api_manager

    os.environ["MUSE2API_EXECUTION_TARGET"] = "local"
    os.environ["STUDIO_FORCE_LOCAL_MUSE2API"] = "1"
    os.environ["STUDIO_DISABLE_MODULE_DAEMON"] = "1"
    async with ws_connect(
        ws_url,
        additional_headers=headers,
        max_size=134_217_728,
        ping_interval=20,
        ping_timeout=20,
        open_timeout=20,
    ) as ws:
        send_lock = asyncio.Lock()
        init_info = await asyncio.to_thread(muse2api_manager.get_worker_runtime_info)
        async with send_lock:
            await ws.send(
                json.dumps(
                    {
                        "type": "hello",
                        "worker_id": worker_id,
                        "hostname": hostname,
                        "info": init_info,
                    },
                    ensure_ascii=False,
                )
            )
        # trust_env=False keeps loopback 127.0.0.1:23264 calls direct even if system proxy env is set.
        async with httpx.AsyncClient(timeout=660.0, trust_env=False) as local_http:
            tasks: set[asyncio.Task[Any]] = set()

            async def _status_ticker() -> None:
                while not stop_event.is_set():
                    await asyncio.sleep(20.0)
                    info_now = await asyncio.to_thread(muse2api_manager.get_worker_runtime_info)
                    async with send_lock:
                        await ws.send(
                            json.dumps(
                                {"type": "status_report", "info": info_now},
                                ensure_ascii=False,
                            )
                        )

            ticker = asyncio.create_task(_status_ticker())
            try:
                async for raw in ws:
                    if stop_event.is_set():
                        break
                    try:
                        frame = json.loads(raw)
                    except ValueError:
                        continue
                    if not isinstance(frame, dict):
                        continue
                    if frame.get("type") == "http_request":
                        t = asyncio.create_task(
                            _handle_tunnel_request_frame(ws, local_http, send_lock, frame)
                        )
                        tasks.add(t)
                        t.add_done_callback(tasks.discard)
            finally:
                ticker.cancel()
                for t in list(tasks):
                    t.cancel()


def run_muse2api_tunnel_loop(
    *,
    gateway_url: str,
    token: str,
    worker_id: str,
    stop_event: threading.Event | None = None,
) -> None:
    """Keep an outbound WebSocket tunnel connected to Gateway for local muse2api + Chromium."""
    stopper = stop_event or threading.Event()
    ws_url = _gateway_ws_tunnel_url(gateway_url)
    headers = {"Authorization": f"Bearer {token.strip()}"} if token.strip() else {}
    hostname = platform.node() or socket.gethostname() or "windows-worker"
    backoff = 2.0
    while not stopper.is_set():
        try:
            asyncio.run(
                _serve_muse2api_tunnel_once(
                    ws_url=ws_url,
                    headers=headers,
                    worker_id=worker_id,
                    hostname=hostname,
                    stop_event=stopper,
                )
            )
            backoff = 2.0
        except Exception as exc:
            print(f"[mppmp-worker] muse2api tunnel disconnected: {exc}", file=sys.stderr, flush=True)
            backoff = min(15.0, backoff * 1.5)
        if stopper.wait(backoff):
            break


def run_worker_loop(
    *,
    gateway_url: str,
    token: str,
    worker_id: str,
    poll_seconds: float = 5.0,
    enable_muse2api_tunnel: bool = True,
) -> None:
    """Continuously heartbeat and claim queued heavy-render jobs from VPS Gateway."""
    headers = {"Authorization": f"Bearer {token.strip()}"} if token.strip() else {}
    hostname = platform.node() or socket.gethostname() or "windows-worker"
    stop_event = threading.Event()
    if enable_muse2api_tunnel:
        threading.Thread(
            target=run_muse2api_tunnel_loop,
            kwargs={
                "gateway_url": gateway_url,
                "token": token,
                "worker_id": worker_id,
                "stop_event": stop_event,
            },
            name="muse2api-tunnel-client",
            daemon=True,
        ).start()
    try:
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
                            "capabilities": {
                                "platform": sys.platform,
                                "hw_codec": True,
                                "muse2api": enable_muse2api_tunnel,
                            },
                            "status": "online",
                        },
                    )
                    claimed = _api_call(
                        client, "POST", "/api/studio/worker/jobs/claim", {"worker_id": worker_id}
                    )
                    job = (claimed or {}).get("job")
                    if isinstance(job, dict):
                        _execute_claimed_job(client, worker_id, job)
                        continue
                except Exception as exc:
                    print(f"[mppmp-worker] poll error: {exc}", file=sys.stderr, flush=True)
                time.sleep(max(2.0, poll_seconds))
    finally:
        stop_event.set()
        if enable_muse2api_tunnel:
            try:
                from studio.backend.modules import muse2api_manager

                muse2api_manager.stop_subprocess()
            except Exception:
                pass


def main() -> None:
    parser = argparse.ArgumentParser(description="MoneyPrinterProMaxPlus Windows Tailnet Worker Agent")
    parser.add_argument("--gateway-url", default=os.environ.get("STUDIO_GATEWAY_URL", "http://127.0.0.1:23262"))
    parser.add_argument("--token", default=os.environ.get("STUDIO_WORKER_TOKEN", ""))
    parser.add_argument("--worker-id", default=os.environ.get("STUDIO_WORKER_ID", platform.node() or "win-worker-1"))
    parser.add_argument("--poll-seconds", type=float, default=5.0)
    parser.add_argument(
        "--no-muse2api",
        action="store_true",
        default=os.environ.get("STUDIO_WORKER_MUSE2API", "1").strip() == "0",
        help="Disable the local muse2api + Chromium WebSocket tunnel.",
    )
    args = parser.parse_args()
    run_worker_loop(
        gateway_url=args.gateway_url,
        token=args.token,
        worker_id=args.worker_id,
        poll_seconds=args.poll_seconds,
        enable_muse2api_tunnel=not args.no_muse2api,
    )


if __name__ == "__main__":
    main()
