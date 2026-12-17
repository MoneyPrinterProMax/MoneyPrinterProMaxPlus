"""Standalone pure-stdlib stdio MCP bridge for MoneyPrinterProMaxPlus."""

from __future__ import annotations

import argparse
import asyncio
import ipaddress
import json
import os
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path
from typing import Any, Callable

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from studio.mcp.protocol import McpProtocolServer, inspect_jsonrpc_activity  # noqa: E402
from studio.mcp.tools import McpToolError  # noqa: E402

_HTTP_TIMEOUT_SECONDS = 120.0
_AUTO_START_WAIT_SECONDS = 25.0
_USER_AGENT = "MoneyPrinterProMaxPlus-MCP/1.0"


def _load_dotenv_defaults(env_path: Path) -> None:
    """Load simple KEY=VALUE lines from studio/.env without overriding process env."""
    if not env_path.is_file():
        return
    try:
        lines = env_path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return
    for raw_line in lines:
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, val = line.partition("=")
        key = key.strip()
        val = val.strip().strip('"').strip("'")
        if key and key not in os.environ:
            os.environ[key] = val


def _is_loopback_hostname(host: str) -> bool:
    cleaned = host.strip().strip("[]").lower()
    if cleaned == "localhost":
        return True
    try:
        return ipaddress.ip_address(cleaned).is_loopback
    except ValueError:
        return False


def _ping_backend(base_url: str, timeout: float = 1.0) -> bool:
    req = urllib.request.Request(
        f"{base_url.rstrip('/')}/ping",
        headers={"User-Agent": _USER_AGENT},
        method="GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status == 200
    except Exception:
        return False


def _resolve_uv_executable() -> str | None:
    found = shutil.which("uv")
    if found:
        return found
    home = Path.home()
    candidates = [
        home / ".local" / "bin" / ("uv.exe" if sys.platform == "win32" else "uv"),
        home / ".cargo" / "bin" / ("uv.exe" if sys.platform == "win32" else "uv"),
    ]
    local_app = os.environ.get("LOCALAPPDATA", "")
    if local_app and sys.platform == "win32":
        candidates.append(Path(local_app) / "Microsoft" / "WinGet" / "Links" / "uv.exe")
    for candidate in candidates:
        if candidate.is_file():
            return str(candidate)
    return None


def _ensure_local_backend_running(base_url: str) -> None:
    """Start the local FastAPI backend in the background if configured on loopback."""
    parsed = urllib.parse.urlparse(base_url)
    host = parsed.hostname or ""
    if not _is_loopback_hostname(host):
        return
    if _ping_backend(base_url, timeout=1.0):
        return

    backend_script = REPO_ROOT / "studio" / "backend" / "server.py"
    if not backend_script.is_file():
        return

    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    uv_exe = _resolve_uv_executable()
    if uv_exe:
        cmd = [
            uv_exe,
            "run",
            "--python",
            "3.12",
            "python",
            str(backend_script),
            "--host",
            host,
            "--port",
            str(port),
        ]
    else:
        cmd = [sys.executable, str(backend_script), "--host", host, "--port", str(port)]

    child_env = os.environ.copy()
    ffmpeg_candidates = []
    if child_env.get("MPT_HOME"):
        ffmpeg_candidates.append(
            Path(child_env["MPT_HOME"])
            / "studio-desktop"
            / "cache"
            / "ffmpeg-btbn-win64-gpl-shared"
            / "bin"
        )
    ffmpeg_candidates.append(
        REPO_ROOT / "storage" / "studio-desktop" / "cache" / "ffmpeg-btbn-win64-gpl-shared" / "bin"
    )
    ffmpeg_bin = "ffmpeg.exe" if sys.platform == "win32" else "ffmpeg"
    for candidate_dir in ffmpeg_candidates:
        exe_path = candidate_dir / ffmpeg_bin
        if exe_path.is_file():
            child_env["PATH"] = f"{candidate_dir}{os.pathsep}{child_env.get('PATH', '')}"
            child_env.setdefault("IMAGEIO_FFMPEG_EXE", str(exe_path))
            break

    log_dir = REPO_ROOT / "storage" / "logs"
    log_dir.mkdir(parents=True, exist_ok=True)
    log_file = (log_dir / "mcp-backend.log").open("ab")

    creationflags = 0
    if sys.platform == "win32":
        creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0) | getattr(
            subprocess, "DETACHED_PROCESS", 0
        )

    proc: subprocess.Popen[bytes] | None = None
    try:
        proc = subprocess.Popen(
            cmd,
            cwd=str(REPO_ROOT),
            env=child_env,
            stdin=subprocess.DEVNULL,
            stdout=log_file,
            stderr=subprocess.STDOUT,
            creationflags=creationflags,
            start_new_session=(sys.platform != "win32"),
        )
    except OSError as exc:
        print(f"[studio-mcp] failed to auto-start backend: {exc}", file=sys.stderr, flush=True)
        return
    finally:
        log_file.close()

    deadline = time.monotonic() + _AUTO_START_WAIT_SECONDS
    while time.monotonic() < deadline:
        if _ping_backend(base_url, timeout=0.8):
            return
        if proc.poll() is not None:
            print(
                f"[studio-mcp] auto-started backend exited early with code {proc.returncode}",
                file=sys.stderr,
                flush=True,
            )
            return
        time.sleep(0.4)


def _extract_http_error(status: int, raw_body: bytes) -> str:
    text = raw_body.decode("utf-8", errors="replace").strip()
    if text:
        try:
            parsed = json.loads(text)
            if isinstance(parsed, dict):
                msg = parsed.get("message") or parsed.get("detail") or parsed.get("error")
                if msg:
                    return f"HTTP {status}: {msg}"
        except ValueError:
            pass
        return f"HTTP {status}: {text[:400]}"
    return f"HTTP {status}"


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Strip bearer/studio auth headers whenever a redirect crosses to a different host."""

    def redirect_request(self, req: Any, fp: Any, code: int, msg: str, headers: Any, newurl: str) -> Any:
        new_req = super().redirect_request(req, fp, code, msg, headers, newurl)
        if new_req is not None:
            orig_host = urllib.parse.urlparse(req.full_url).netloc.lower()
            next_host = urllib.parse.urlparse(newurl).netloc.lower()
            if orig_host != next_host:
                for hname in ("Authorization", "X-studio-token"):
                    new_req.headers.pop(hname, None)
                    new_req.unredirected_hdrs.pop(hname, None)
        return new_req


_SAFE_URL_OPENER = urllib.request.build_opener(_SafeRedirectHandler())


class StdlibHttpRequester:
    """Stdlib urllib HTTP client implementing StudioRequester."""

    def __init__(self, base_url: str, token: str = "", *, auto_start: bool = False) -> None:
        self._base_url = base_url.rstrip("/")
        self._token = token.strip()
        self._auto_start = auto_start

    def _auth_headers(self) -> dict[str, str]:
        # Explicit User-Agent avoids Cloudflare WAF rejecting default Python-urllib with HTTP 403.
        headers = {"User-Agent": _USER_AGENT, "x-studio-mcp-internal": "1"}
        if self._token:
            headers["x-studio-token"] = self._token
            headers["Authorization"] = f"Bearer {self._token}"
        return headers

    def _build_url(self, path: str, query: dict[str, Any] | None) -> str:
        target = f"{self._base_url}{path}"
        if query:
            qs = urllib.parse.urlencode(
                {k: v for k, v in query.items() if v is not None}, doseq=True
            )
            if qs:
                target = f"{target}?{qs}"
        return target

    def _open_with_retry(self, build_req: Callable[[], urllib.request.Request]) -> Any:
        for attempt in range(2):
            req = build_req()
            try:
                return _SAFE_URL_OPENER.open(req, timeout=_HTTP_TIMEOUT_SECONDS)
            except urllib.error.HTTPError as exc:
                body = exc.read()
                raise McpToolError(_extract_http_error(exc.code, body)) from exc
            except (TimeoutError, socket.timeout) as exc:
                raise McpToolError(
                    f"Timed out talking to Studio backend at {self._base_url}"
                ) from exc
            except urllib.error.URLError as exc:
                if attempt == 0 and self._auto_start:
                    _ensure_local_backend_running(self._base_url)
                    continue
                raise McpToolError(
                    f"Cannot reach Studio backend at {self._base_url}: {exc.reason}"
                ) from exc
        raise McpToolError(f"Cannot reach Studio backend at {self._base_url}")

    def _request_sync(
        self,
        method: str,
        path: str,
        query: dict[str, Any] | None,
        json_body: Any,
        multipart_file: tuple[str, str, bytes, str] | None,
    ) -> Any:
        url = self._build_url(path, query)
        headers = self._auth_headers()
        data: bytes | None = None

        if multipart_file is not None:
            field_name, filename, content_bytes, mime_type = multipart_file
            safe_filename = filename.replace("\r", "").replace("\n", "").replace('"', "_")
            boundary = f"----studio-mcp-{uuid.uuid4().hex}"
            parts = [
                (
                    f"--{boundary}\r\n"
                    f'Content-Disposition: form-data; name="{field_name}"; filename="{safe_filename}"\r\n'
                    f"Content-Type: {mime_type}\r\n\r\n"
                ).encode("utf-8"),
                content_bytes,
                f"\r\n--{boundary}--\r\n".encode("utf-8"),
            ]
            data = b"".join(parts)
            headers["Content-Type"] = f"multipart/form-data; boundary={boundary}"
        elif json_body is not None:
            data = json.dumps(json_body, ensure_ascii=False).encode("utf-8")
            headers["Content-Type"] = "application/json"

        def _make_req() -> urllib.request.Request:
            return urllib.request.Request(
                url, data=data, headers=dict(headers), method=method.upper()
            )

        with self._open_with_retry(_make_req) as resp:
            raw = resp.read()
            if not raw:
                return {}
            return json.loads(raw.decode("utf-8"))

    def _download_sync(self, path: str, destination: Path) -> int:
        url = self._build_url(path, None)
        total = 0

        def _make_req() -> urllib.request.Request:
            return urllib.request.Request(url, headers=self._auth_headers(), method="GET")

        with self._open_with_retry(_make_req) as resp:
            with destination.open("wb") as handle:
                while True:
                    chunk = resp.read(65536)
                    if not chunk:
                        break
                    handle.write(chunk)
                    total += len(chunk)
        return total

    async def request_json(
        self,
        method: str,
        path: str,
        *,
        query: dict[str, Any] | None = None,
        json_body: Any = None,
        multipart_file: tuple[str, str, bytes, str] | None = None,
    ) -> Any:
        return await asyncio.to_thread(
            self._request_sync, method, path, query, json_body, multipart_file
        )

    async def download_file(self, path: str, destination: Path) -> int:
        return await asyncio.to_thread(self._download_sync, path, destination)


class StdioSessionReporter:
    """Report stdio initialize/tool/disconnect signals and live tool events to backend."""

    def __init__(self, base_url: str, token: str = "") -> None:
        base = base_url.rstrip("/")
        self._url = f"{base}/api/studio/mcp/sessions/heartbeat"
        self._events_url = f"{base}/api/studio/mcp/events"
        self._token = token.strip()
        self._session_id = f"stdio-{uuid.uuid4().hex[:18]}"
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._initialized = False
        self._heartbeat_started = False
        self._client_name = "mcp-stdio-client"
        self._client_version = ""
        self._protocol_version = ""

    def _post_json_sync(self, url: str, payload: dict[str, Any], timeout: float = 0.8) -> None:
        headers = {"Content-Type": "application/json", "User-Agent": _USER_AGENT}
        if self._token:
            headers["x-studio-token"] = self._token
            headers["Authorization"] = f"Bearer {self._token}"
        req = urllib.request.Request(
            url,
            data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
            headers=headers,
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout):
                pass
        except Exception:
            pass

    def _send_sync(self, event: str, activity: str = "", timeout: float = 0.8) -> None:
        with self._lock:
            payload = {
                "session_id": self._session_id,
                "event": event,
                "transport": "stdio",
                "client_name": self._client_name,
                "client_version": self._client_version,
                "protocol_version": self._protocol_version,
                "activity": activity,
            }
        self._post_json_sync(self._url, payload, timeout=timeout)

    def _spawn_send(self, event: str, activity: str = "") -> None:
        threading.Thread(
            target=self._send_sync,
            args=(event, activity),
            daemon=True,
        ).start()

    def emit_event(self, event_dict: dict[str, Any]) -> None:
        """Forward structured stdio tool execution events asynchronously to backend UI telemetry."""
        with self._lock:
            payload = {
                "session_id": self._session_id,
                "transport": "stdio",
                "client_name": self._client_name,
                "tool_name": str(event_dict.get("tool_name") or "tool"),
                "phase": str(event_dict.get("phase") or "started"),
                "summary": str(event_dict.get("summary") or ""),
                "entity_type": str(event_dict.get("entity_type") or ""),
                "entity_id": str(event_dict.get("entity_id") or ""),
                "project_id": str(event_dict.get("project_id") or ""),
                "task_id": str(event_dict.get("task_id") or ""),
            }
        threading.Thread(
            target=self._post_json_sync,
            args=(self._events_url, payload, 0.8),
            daemon=True,
        ).start()

    def _heartbeat_loop(self) -> None:
        while not self._stop.wait(25.0):
            self._send_sync("heartbeat")

    def on_payload(self, payload: Any) -> None:
        info = inspect_jsonrpc_activity(payload)
        if info["has_initialize"]:
            with self._lock:
                self._initialized = True
                if info["client_name"]:
                    self._client_name = info["client_name"]
                if info["client_version"]:
                    self._client_version = info["client_version"]
                if info["protocol_version"]:
                    self._protocol_version = info["protocol_version"]
                should_start_loop = not self._heartbeat_started
                self._heartbeat_started = True
            self._spawn_send("connect", info["activity"] or "initialize")
            if should_start_loop:
                threading.Thread(target=self._heartbeat_loop, daemon=True).start()
        elif info["tool_call_count"] > 0:
            self._spawn_send("tool_call", info["activity"])

    def close(self) -> None:
        self._stop.set()
        with self._lock:
            initialized = self._initialized
        if initialized:
            self._send_sync("disconnect", timeout=0.4)


async def run_stdio_loop(
    server: McpProtocolServer, reporter: StdioSessionReporter | None = None
) -> None:
    """Read newline-delimited JSON-RPC messages from stdin and write replies to stdout."""
    while True:
        line = await asyncio.to_thread(sys.stdin.readline)
        if not line:
            break
        stripped = line.strip()
        if not stripped:
            continue

        try:
            payload = json.loads(stripped)
        except ValueError as exc:
            err_resp = {
                "jsonrpc": "2.0",
                "id": None,
                "error": {"code": -32700, "message": f"Parse error: {exc}"},
            }
            sys.stdout.write(json.dumps(err_resp, ensure_ascii=False) + "\n")
            sys.stdout.flush()
            continue

        if reporter is not None:
            reporter.on_payload(payload)

        response = await server.handle_payload(payload)
        if response is not None:
            sys.stdout.write(json.dumps(response, ensure_ascii=False) + "\n")
            sys.stdout.flush()


def main(argv: list[str] | None = None) -> None:
    _load_dotenv_defaults(REPO_ROOT / "studio" / ".env")

    default_host = os.environ.get("STUDIO_HOST", "127.0.0.1").strip() or "127.0.0.1"
    if default_host in {"0.0.0.0", "::", "[::]"}:
        default_host = "127.0.0.1"
    default_port = os.environ.get("STUDIO_PORT", "23262").strip() or "23262"
    default_url = (
        os.environ.get("STUDIO_API_URL", "").strip() or f"http://{default_host}:{default_port}"
    )

    parser = argparse.ArgumentParser(
        description="MoneyPrinterProMaxPlus stdio MCP server"
    )
    parser.add_argument("--url", default=default_url)
    parser.add_argument("--token", default=os.environ.get("STUDIO_SESSION_TOKEN", ""))
    parser.add_argument("--no-auto-start", action="store_true")
    args = parser.parse_args(argv)

    env_auto_start = os.environ.get("STUDIO_AUTO_START", "1").strip().lower() not in {
        "0",
        "false",
        "no",
    }
    auto_start = env_auto_start and not args.no_auto_start

    if hasattr(sys.stdin, "reconfigure"):
        sys.stdin.reconfigure(encoding="utf-8")
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")

    requester = StdlibHttpRequester(args.url, token=args.token, auto_start=auto_start)
    reporter = StdioSessionReporter(args.url, token=args.token)
    mcp_server = McpProtocolServer(
        requester,
        public_base_url=args.url,
        include_local_file_tools=True,
        event_sink=reporter.emit_event,
    )
    try:
        asyncio.run(run_stdio_loop(mcp_server, reporter=reporter))
    finally:
        reporter.close()


if __name__ == "__main__":
    main()
