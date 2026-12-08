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
- `23262`: `studio/backend` FastAPI dev server (release Tauri desktop binds dynamic `127.0.0.1:0`)

## Commands

- Dev (Web + Sidecar): `.\studio\scripts\dev.ps1`
- Dev (Tauri Desktop): `.\studio\scripts\dev.ps1 -Desktop`
- Sync Upstream: `.\studio\scripts\sync-upstream.ps1`
- Build Tauri Installer (NSIS): `.\studio\scripts\build-windows.ps1 -Installer` (auto-caches pinned BtbN Win64 GPL Shared FFmpeg or accepts `-MediaToolsDirectory`, dynamically prunes the unused Streamlit stack & headless stdlib extras from staged Python 3.12, and compresses NSIS with solid `lzma` into `build-output/release/bundle/nsis/`, `~249 MiB` setup / `~782 MB` installed)
- Build Windows Portable: `.\studio\scripts\build-windows.ps1` (uses the same cached shared GPL FFmpeg + dynamic Python pruning pipeline or explicit `-MediaToolsDirectory`; defaults to `build-output/`)
- Backend Checks: `uv run --python 3.12 ruff check studio/backend` and `uv run --python 3.12 pytest studio/backend/tests/test_studio_api.py test/services/test_packaging.py`
- Frontend Checks: `pnpm --dir studio/web format:check && pnpm --dir studio/web typecheck && pnpm --dir studio/web test --run && pnpm --dir studio/web build`
- Tauri Check: `cargo check --manifest-path studio/src-tauri/Cargo.toml`

## Repository Map

- `app/`, `webui/`, `desktop/`, `resource/`: untouched upstream core
- `studio/backend/`: FastAPI sidecar (`/api/studio/*` + `app.asgi.get_application()`)
- `studio/web/`: React 19 + Vite + Tailwind v4 UI
- `studio/src-tauri/`: Tauri v2 desktop host
- `studio/branding/`: Brand SVG/PNG master & icon generator
- `studio/scripts/`: Dev, build, OpenAPI codegen, and upstream sync scripts
- `build-output/`: Tauri installer (`release/bundle/nsis/`) and Windows portable outputs (gitignored via `build-output/.gitignore`)
