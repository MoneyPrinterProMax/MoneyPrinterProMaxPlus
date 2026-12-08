# MoneyPrinterProMaxPlus

Desktop + Web studio (Tauri v2 + React 19 + FastAPI sidecar) wrapping `harry0703/MoneyPrinterTurbo`.

## Pegacorn PMS

- Project: `MoneyPrinterProPlusMax` (`code: MPPP01`, `id: cmxedgpz30068rx01fuxelfhz`)
- Repository: `MoneyPrinterProMax/MoneyPrinterProMaxPlus` (link manually in PMS UI if `repos` is unset)

## Hard Invariants

- **Zero-Touch Upstream:** NEVER edit `app/`, `webui/`, `desktop/`, `resource/`, `docs/`, `scripts/`, `test/`, `main.py`, `cli.py`, `pyproject.toml`, `uv.lock`, or root `.gitignore`. Check with:
  `git diff upstream/main -- app/ webui/ desktop/ cli.py main.py pyproject.toml uv.lock .gitignore`
- **No Secrets in Git:** Public repo. Never commit `config.toml`, `.env`, API keys, or tokens. Push on `upstream` is disabled.
- **Python 3.12:** Always run `uv` with `--python 3.12` (system Python 3.14 lacks wheels for `av<19` / `faster-whisper`). Zero new pip dependencies outside `uv.lock`.

## Port Registry (`2326x` per PMS `common.ports`)

- `23261`: `studio/web` Vite dev server (proxies `/api`, `/tasks`, `/ping` to `23262`)
- `23262`: `studio/backend` FastAPI dev/server (release local Tauri binds `127.0.0.1:0`; Tailnet via `tailscale serve`)
- `23263`: Optional `whisper-server.exe` (Vulkan) local HTTP endpoint (`127.0.0.1:23263`)

## Commands

- Dev (Web + Sidecar): `.\studio\scripts\dev.ps1`
- Dev (Tauri Desktop): `.\studio\scripts\dev.ps1 -Desktop`
- Run Windows Backend (Remote/Tailnet): `.\studio\scripts\run-backend.ps1`
- Run Whisper Vulkan Server: `.\studio\scripts\run-whisper-vulkan.ps1 -ModelPath <ggml.bin>`
- Backup State & Media to Cloudflare R2: `.\studio\scripts\backup-r2.ps1 -Bucket <name> [-DryRun]`
- Sync Upstream: `.\studio\scripts\sync-upstream.ps1`
- Build Tauri Installer (NSIS): `.\studio\scripts\build-windows.ps1 -Installer` (auto-caches pinned BtbN Win64 GPL Shared FFmpeg or accepts `-MediaToolsDirectory`, dynamically prunes the unused Streamlit stack & headless stdlib extras from staged Python 3.12, and compresses NSIS with solid `lzma` into `build-output/release/bundle/nsis/`, `~249 MiB` setup / `~782 MB` installed)
- Build Windows Portable: `.\studio\scripts\build-windows.ps1` (uses the same cached shared GPL FFmpeg + dynamic Python pruning pipeline or explicit `-MediaToolsDirectory`; defaults to `build-output/`)
- Build Tauri Thin-Client (Remote Tailnet): `.\studio\scripts\build-windows.ps1 -ThinClient [-Installer] [-BackendOrigin <url>]`
- Backend Checks: `uv run --python 3.12 ruff check studio/backend` and `uv run --python 3.12 pytest studio/backend/tests test/services/test_packaging.py`
- Frontend Checks: `pnpm --dir studio/web format:check && pnpm --dir studio/web typecheck && pnpm --dir studio/web test --run && pnpm --dir studio/web build`
- Tauri Check: `cargo check --manifest-path studio/src-tauri/Cargo.toml`

## Repository Map

- `app/`, `webui/`, `desktop/`, `resource/`: untouched upstream core
- `studio/backend/`: FastAPI sidecar (`/api/studio/*` + `app.asgi.get_application()`)
- `studio/web/`: React 19 + Vite + Tailwind v4 UI
- `studio/src-tauri/`: Tauri v2 desktop host
- `studio/deploy/`: Windows 11 RX 6600 config, Valkey compose, and Tailnet/R2 runbook
- `studio/branding/`: Brand SVG/PNG master & icon generator
- `studio/scripts/`: Dev, remote backend, Whisper Vulkan, R2 backup, build, OpenAPI codegen, and upstream sync scripts
- `build-output/`: Tauri installer (`release/bundle/nsis/`) and Windows portable outputs (gitignored via `build-output/.gitignore`)
