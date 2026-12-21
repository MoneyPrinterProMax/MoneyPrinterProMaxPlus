# MoneyPrinterProMaxPlus

Desktop + Web studio (Tauri v2 thin-client + React 19 + standalone FastAPI backend) wrapping `harry0703/MoneyPrinterTurbo`.

## Pegacorn PMS

- Project: `MoneyPrinterProPlusMax` (`code: MPPP01`, `id: cmxedgpz30068rx01fuxelfhz`)
- Repository: `MoneyPrinterProMax/MoneyPrinterProMaxPlus` (link manually in PMS UI if `repos` is unset)

## Hard Invariants

- **Zero-Touch Upstream:** NEVER edit `app/`, `webui/`, `desktop/`, `resource/`, `docs/`, `scripts/`, `test/`, `main.py`, `cli.py`, `pyproject.toml`, `uv.lock`, or root `.gitignore`. Check with:
  `git diff upstream/main -- app/ webui/ desktop/ cli.py main.py pyproject.toml uv.lock .gitignore`
- **No Secrets in Git:** Public repo. Never commit `config.toml`, `.env`, API keys, or tokens. Push on `upstream` is disabled.
- **Python 3.12:** Always run `uv` with `--python 3.12` (system Python 3.14 lacks wheels for `av<19` / `faster-whisper`). Zero new pip dependencies outside `uv.lock`.
- **Thin-Client Desktop Only:** Desktop builds MUST be Thin-Client (never bundle Python 3.12 or FFmpeg inside the Tauri NSIS installer or portable desktop binary). Always build desktop packages in Thin-Client mode; run the backend standalone via `.\studio\scripts\run-backend.ps1` (locally on `127.0.0.1:23262` or remotely over Tailnet).

## Port Registry (`2326x` per PMS `common.ports`)

- `23261`: `studio/web` Vite dev server (proxies `/api`, `/tasks`, `/ping`, `/mcp` to `23262`)
- `23262`: `studio/backend` FastAPI server + Streamable HTTP `/mcp` (local `127.0.0.1:23262`; Tailnet via `tailscale serve`)
- `23263`: Optional `whisper-server.exe` (Vulkan) local HTTP endpoint (`127.0.0.1:23263`)
- `23264`: Optional `muse2api` module loopback HTTP endpoint (`127.0.0.1:23264`)
- `23265`: Optional `muse2api` headless Chromium CDP port (`127.0.0.1:23265`)

## Commands

- Dev (Web + Standalone Backend): `.\studio\scripts\dev.ps1`
- Dev (Tauri Thin-Client + Standalone Backend): `.\studio\scripts\dev.ps1 -Desktop`
- 1-Click Start Backend (Auto Local/Remote): `.\start-backend.bat`
- Run Windows Backend (Local): `.\studio\scripts\run-backend.ps1 -Local -AllowUnauthenticated`
- Run Windows Backend (Remote/Tailnet): `.\studio\scripts\run-backend.ps1`
- Run Whisper Vulkan Server: `.\studio\scripts\run-whisper-vulkan.ps1 -ModelPath <ggml.bin>`
- Run MCP Server (stdio): `uv run --python 3.12 python studio/mcp/server.py` (or `python studio/mcp/server.py`)
- Run VPS Gateway (Docker / Coolify): `studio/deploy/Dockerfile.gateway` (`STUDIO_ROLE=gateway`, SQLite WAL `/data/studio.db`)
- Run Windows Worker Pull Agent: `uv run --python 3.12 python studio/backend/worker_agent.py`
- Backup State & Media to Cloudflare R2: `.\studio\scripts\backup-r2.ps1 -Bucket <name> [-DryRun]`
- Sync Upstream: `.\studio\scripts\sync-upstream.ps1`
- Build Tauri Thin-Client Installer (NSIS): `.\studio\scripts\build-windows.ps1 -Installer [-BackendOrigin <url>]`
- Build Tauri Thin-Client Portable: `.\studio\scripts\build-windows.ps1 [-BackendOrigin <url>]`
- Backend Checks: `uv run --python 3.12 ruff check studio/backend studio/mcp` and `uv run --python 3.12 pytest studio/backend/tests test/services/test_packaging.py`
- Frontend Checks: `pnpm --dir studio/web format:check && pnpm --dir studio/web typecheck && pnpm --dir studio/web test --run && pnpm --dir studio/web build`
- Tauri Check: `cargo check --manifest-path studio/src-tauri/Cargo.toml`

## Repository Map

- `app/`, `webui/`, `desktop/`, `resource/`: untouched upstream core
- `studio/backend/`: Standalone FastAPI server (`/api/studio/*`, `/mcp`, and `app.asgi.get_application()`)
- `studio/backend/modules/`: Toggleable extension module supervisors (`muse2api`)
- `studio/mcp/`: Pure-stdlib MCP server core + `stdio` bridge for local AI agents
- `studio/web/`: React 19 + Vite + Tailwind v4 UI
- `studio/src-tauri/`: Tauri v2 thin-client desktop host
- `studio/deploy/`: Windows 11 RX 6600 config, Valkey compose, and Tailnet/R2 runbook
- `studio/branding/`: Brand SVG/PNG master & icon generator
- `studio/scripts/`: Dev, remote backend, Whisper Vulkan, R2 backup, build, and upstream sync scripts
- `build-output/`: Tauri thin-client installer (`release/bundle/nsis/`) and Windows portable outputs (gitignored via `build-output/.gitignore`)
