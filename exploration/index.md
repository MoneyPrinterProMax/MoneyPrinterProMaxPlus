# MoneyPrinterProMaxPlus Architecture Decisions (ADR)

## 1. Zero-Touch Upstream Boundary
- **Decision:** Keep `app/`, `webui/`, `desktop/`, `resource/`, `docs/`, `scripts/`, `test/`, `main.py`, `cli.py`, `pyproject.toml`, `uv.lock`, and root `.gitignore` `100%` identical to `harry0703/MoneyPrinterTurbo`. All custom desktop, UI, and adapter code lives exclusively under `studio/`.
- **Why:** Upstream commits frequently to `webui/Main.py` and `app/services/`. Keeping zero diff on upstream files allows clean `git merge upstream/main` without UI merge conflicts.

## 2. FastAPI Sidecar Composition (`app.asgi.get_application()`)
- **Decision:** In `studio/backend/server.py`, invoke `app.asgi.get_application()` instead of importing `app.asgi.app`.
- **Why:** `app/asgi.py` mounts `StaticFiles` at `"/"` at import time. Attaching `/api/studio/*` routers onto `app.asgi.app` would place them after `"/"` and return `404`. `get_application()` returns the FastAPI instance with `application_lifespan`, `/ping`, `/api/v1/*`, and exception handlers before `"/"` is mounted.

## 3. Session Token Isolation (`StudioAuthMiddleware` vs `config.toml`)
- **Decision:** Enforce per-launch `STUDIO_SESSION_TOKEN` in RAM inside `StudioAuthMiddleware` (`x-studio-token` header + `?studio_token=` query param limited to `GET`/`HEAD` media routes `/api/v1/stream/`, `/api/v1/download/`, `/tasks/`) and NEVER set `config.app["api_key"]`.
- **Why:** `app/config/config.py:save_config()` serializes the entire `config.app` dictionary to `config.toml`. Writing an ephemeral token into `config.app["api_key"]` would persist it to disk on the first settings save. Also `_normalize_allowed_origin` in `app/asgi.py` strips non-HTTP schemes such as `tauri://localhost`, so `CORSMiddleware` is attached directly in `studio/backend/server.py`.

## 4. Startup Order, Windows NumPy Safety & Python 3.12 Pin
- **Decision:** Configure `MPT_DESKTOP`, `MPT_HOME`, `desktop_storage.configure_at_startup`, and `IMAGEIO_FFMPEG_EXE` before importing `app.*`. On Windows, poll a session `shutdown` file rather than reading `stdin` (`numpy#24290`). Pin all `uv` invocations to `--python 3.12` because `av<19` and `faster-whisper` lack Python 3.14 wheels.

## 5. Gitignore & Dynamic Upstream UI Adoption
- **Decision:** Root `.gitignore` globally ignores `test_*.py` except `!test/services/test_*.py`. `studio/.gitignore` re-includes `!backend/tests/test_*.py` locally without touching root `.gitignore`.
- **Decision:** `/api/studio/catalogs` dynamically reads `LLM_PROVIDER_REGISTRY`, `app.services.voice` catalogs, `resource/fonts/`, `resource/songs/`, and `TaskVideoRequest.model_json_schema()`. `AdvancedSchemaFields.tsx` diffs incoming schema properties against known controls so newly merged upstream `VideoParams` fields appear in the UI automatically.

## 6. Build Output Directory & PMS Mapping
- **Decision:** Configure `studio/src-tauri/.cargo/config.toml` with `target-dir = "../../build-output"` (resolving to `build-output/` at repo root) and set default `$OutputRoot` in `studio/scripts/build-windows.ps1` to `build-output/`. Ignore generated artifacts via `build-output/.gitignore` instead of editing upstream root `.gitignore`.
- **Why:** Tauri NSIS installer (`build-output/release/bundle/nsis/`) and Windows portable packages (`build-output/`) land in one predictable repo-root folder using relative paths that remain portable across machines while preserving `0` diff against `upstream/main`.
- **PMS Binding:** Tracked under Pegacorn PMS project `MoneyPrinterProPlusMax` (`code: MPPP01`, `id: cmxedgpz30068rx01fuxelfhz`), attached to shared `common.*`, `webapp.*`, and `agent.coding-rules` knowledge items with `project.overview` and `project.design` synced to PMS docs.

## 7. Installer Footprint Optimization (Upstream-Safe Staging)
- **Decision:** Stage pinned BtbN Win64 GPL Shared FFmpeg (`ffmpeg.exe` + `ffprobe.exe` + shared `av*.dll`, excluding `ffplay.exe`) cached under `storage/studio-desktop/cache/` instead of duplicating static `full_build` binaries, strip the duplicate `imageio_ffmpeg/binaries/ffmpeg*.exe` (since `studio/backend/server.py` sets `IMAGEIO_FFMPEG_EXE` before importing `app.*`), dynamically prune distributions unreachable from `mpt` (excluding `streamlit`/`streamlit-tour`) and `ast.parse` imports of `app/` + `studio/backend/` + `cli.py`, remove headless-unused stdlib extras (`tcl`/Tkinter, `idlelib`, `ensurepip`, `venv`, `include`, `libs`) and `site-packages/**/tests`, and enable NSIS `/SOLID "lzma"` in `studio/src-tauri/tauri.conf.json`.
- **Why:** Cuts installed footprint from `1,346.2 MB` to `782.0 MB` (`-41.9%`) and NSIS `.exe` from `514.6 MiB` to `248.8 MiB` (`-51.7%`) with `0` upstream file diffs and automatic adaptation when future `sync-upstream.ps1` merges add or remove Python dependencies (rejected hardcoded deletion lists so new upstream imports cannot be stripped).

## 8. Decoupled Windows 11 Backend (RX 6600) + Tailnet Thin-Client + R2 Backup
- **Decision:** Keep the monorepo intact (`0` diff on upstream files) and split runtime via `studio/` adapters: (1) `studio/backend/hw_codec.py` wraps `FFMPEG_VideoWriter.__init__` only when `codec == "h264_amf"` to map MoviePy's hardcoded `-preset medium` -> `"balanced"` and enforce `-pix_fmt yuv420p` (otherwise `app/services/video.py` falls back to `libx264`); (2) `studio/backend/whisper_http.py` assigns `app.services.subtitle.model` when `STUDIO_WHISPER_URL` is configured, bridging local Vulkan `whisper-server.exe` (`PhoWhisper-large`, `whisper-large-v3`, port `23263`) or OpenAI-compatible `/v1/audio/transcriptions` with optional `faster-whisper` CPU fallback; (3) `studio/backend/server.py` adds `--remote`, fail-fast non-loopback token check, `STUDIO_CORS_ORIGINS`, `allow_private_network=True`, and single-worker proxy headers behind `tailscale serve`; (4) `studio/scripts/build-windows.ps1 -ThinClient` builds a lightweight Tauri v2 client (no Python/FFmpeg bundle, CSP allowing `https://*.ts.net`, runtime URL/token modal, and `/api/v1/download/` artifact downloads); (5) `studio/deploy/` + `studio/scripts/backup-r2.ps1` pair loopback-bound Valkey/Memurai persistence with `rclone` backups to Cloudflare R2 (`backup-status.json` surfaced in `/api/studio/bootstrap`).
- **Why:** Runs GPU encoding and high-accuracy Vietnamese ASR on the Windows 11 i5-12400F + RX 6600 host inside Tailscale without adding pip dependencies or risking merge conflicts on `git merge upstream/main`.
