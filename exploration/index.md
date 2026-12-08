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
