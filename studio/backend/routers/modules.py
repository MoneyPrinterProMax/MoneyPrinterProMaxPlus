"""Extension module management routes (muse2api and WaveSpeed AI Video)."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Request, Response
from pydantic import BaseModel, Field

from studio.backend.modules import muse2api_manager, wavespeed_manager
from studio.backend.routers import auth as auth_router
from studio.backend.routers.catalogs import clear_catalog_cache

router = APIRouter()


class Muse2ApiConfigPatchRequest(BaseModel):
    enabled: bool | None = None
    execution_target: str | None = Field(default=None, max_length=16)
    external_api: dict[str, Any] | None = None


class Muse2ApiUpdateRequest(BaseModel):
    target_sha: str = Field(default="", max_length=64)


class Muse2ApiAccountCreateRequest(BaseModel):
    label: str = Field(default="", max_length=80)
    cookies: dict[str, Any] | str | list[dict[str, Any]]
    activate: bool | None = None


class Muse2ApiAccountBatchCreateRequest(BaseModel):
    accounts_text: str = Field(min_length=3, max_length=32768)
    label_prefix: str = Field(default="", max_length=40)
    activate: bool = True


class Muse2ApiAccountPatchRequest(BaseModel):
    label: str | None = Field(default=None, max_length=80)
    enabled: bool | None = None


class Muse2ApiProfileFocusRequest(BaseModel):
    minimize: bool = False


class WaveSpeedConfigPatchRequest(BaseModel):
    enabled: bool | None = None
    i2v_model: str | None = Field(default=None, max_length=160)
    t2v_model: str | None = Field(default=None, max_length=160)
    default_duration_mode: str | None = Field(default=None, max_length=16)
    max_concurrency: int | None = None


class WaveSpeedAccountCreateRequest(BaseModel):
    label: str = Field(default="", max_length=80)
    api_key: str = Field(min_length=8, max_length=512)
    activate: bool | None = None


@router.get("/modules")
def list_extension_modules() -> dict[str, Any]:
    """Return status payloads for all toggleable extension modules."""
    return {
        "modules": {
            "wavespeed": wavespeed_manager.get_module_status(),
            "muse2api": muse2api_manager.get_module_status(),
        }
    }


@router.get("/modules/muse2api/status")
def get_muse2api_status() -> dict[str, Any]:
    """Return masked module runtime state, 24h update check info, and account metadata."""
    return muse2api_manager.get_module_status()


@router.patch("/modules/muse2api/config")
def patch_muse2api_config(body: Muse2ApiConfigPatchRequest, request: Request) -> dict[str, Any]:
    """Enable/disable, switch execution target ('local' | 'worker' | 'external_api'), or update 3rd-party Muse API config."""
    if body.external_api is not None:
        auth_router.require_human_approval_session(request)
    status = muse2api_manager.patch_config(
        enabled=body.enabled,
        execution_target=body.execution_target,
        external_api=body.external_api,
    )
    clear_catalog_cache()
    return status


@router.post("/modules/muse2api/external-api/test")
def test_muse2api_external_api(request: Request) -> dict[str, Any]:
    """Verify configured 3rd-party Muse API reachability and credentials (human session only)."""
    auth_router.require_human_approval_session(request)
    res = muse2api_manager.test_external_api()
    clear_catalog_cache()
    return res


@router.get("/modules/muse2api/extension.zip")
def download_muse2api_extension(request: Request) -> Response:
    """Package and download MPPMP Muse Bridge MV3 extension with pre-filled Gateway URL."""
    gateway_url = muse2api_manager.gateway_origin_from_request(request)
    zip_bytes = muse2api_manager.build_extension_zip_bytes(gateway_url)
    return Response(
        content=zip_bytes,
        media_type="application/zip",
        headers={
            "Content-Disposition": 'attachment; filename="mppmp-muse-bridge.zip"',
            "Cache-Control": "no-store",
        },
    )


@router.post("/modules/muse2api/bridge-pairing")
def create_muse2api_bridge_pairing(request: Request) -> dict[str, Any]:
    """Enable worker mode and mint a 1-click pairing bundle for MPPMP Muse Bridge (human session only)."""
    auth_router.require_human_approval_session(request)
    res = muse2api_manager.issue_bridge_pairing(request)
    clear_catalog_cache()
    return res


@router.post("/modules/muse2api/check-update")
def check_muse2api_update() -> dict[str, Any]:
    """Trigger an immediate GitHub commit/tag check for www222fff/muse2api."""
    return muse2api_manager.check_upstream_update(force=True)


@router.post("/modules/muse2api/update")
def update_muse2api_module(body: Muse2ApiUpdateRequest | None = None) -> dict[str, Any]:
    """Install/update muse2api from www222fff/muse2api (intended for MCP Agent invocation)."""
    sha = body.target_sha if body else ""
    status = muse2api_manager.install_or_update_source(sha)
    clear_catalog_cache()
    return status


@router.post("/modules/muse2api/rollback")
def rollback_muse2api_module() -> dict[str, Any]:
    """Roll back muse2api to the previously installed commit directory."""
    status = muse2api_manager.rollback_source()
    clear_catalog_cache()
    return status


@router.post("/modules/muse2api/restart")
def restart_muse2api_module() -> dict[str, Any]:
    """Restart the loopback muse2api subprocess cleanly."""
    return muse2api_manager.restart_subprocess()


@router.post("/modules/muse2api/accounts/renew")
def renew_all_muse2api_accounts() -> dict[str, Any]:
    """Refresh session cookies for configured active muse.ai account(s)."""
    return muse2api_manager.renew_accounts("")


@router.post("/modules/muse2api/accounts/{account_id}/renew")
def renew_one_muse2api_account(account_id: str) -> dict[str, Any]:
    """Refresh session cookies for a single muse.ai account."""
    return muse2api_manager.renew_accounts(account_id)


@router.post("/modules/muse2api/accounts/test")
def test_active_muse2api_account() -> dict[str, Any]:
    """Verify active muse.ai session & zero-cost Usage quota via Chromium."""
    res = muse2api_manager.test_account("")
    clear_catalog_cache()
    return res


@router.post("/modules/muse2api/accounts/{account_id}/test")
def test_one_muse2api_account(account_id: str) -> dict[str, Any]:
    """Verify a specific muse.ai account session & zero-cost Usage quota via Chromium."""
    res = muse2api_manager.test_account(account_id)
    clear_catalog_cache()
    return res


@router.post("/modules/muse2api/accounts")
def add_muse2api_account(body: Muse2ApiAccountCreateRequest, request: Request) -> dict[str, Any]:
    """Store a muse.ai cookie session (human browser session only; blocked for MCP/workers)."""
    auth_router.require_human_approval_session(request)
    account = muse2api_manager.add_account(body.label, body.cookies, activate=body.activate)
    clear_catalog_cache()
    return {"account": account, "status": muse2api_manager.get_module_status()}


@router.post("/modules/muse2api/accounts/batch")
def add_muse2api_accounts_batch(
    body: Muse2ApiAccountBatchCreateRequest, request: Request
) -> dict[str, Any]:
    """Add batch `email | otp_url` accounts as isolated browser profiles (human session only)."""
    auth_router.require_human_approval_session(request)
    accounts = muse2api_manager.add_profile_accounts_batch(
        body.accounts_text,
        label_prefix=body.label_prefix,
        activate=body.activate,
    )
    clear_catalog_cache()
    return {"accounts": accounts, "status": muse2api_manager.get_module_status()}


@router.patch("/modules/muse2api/accounts/{account_id}")
def patch_muse2api_account(
    account_id: str, body: Muse2ApiAccountPatchRequest, request: Request
) -> dict[str, Any]:
    """Rename or enable/disable one muse.ai account/profile (human session only)."""
    auth_router.require_human_approval_session(request)
    account = muse2api_manager.patch_account(
        account_id,
        label=body.label,
        enabled=body.enabled,
    )
    clear_catalog_cache()
    return {"account": account, "status": muse2api_manager.get_module_status()}


@router.post("/modules/muse2api/accounts/{account_id}/login")
def login_muse2api_account(account_id: str, request: Request) -> dict[str, Any]:
    """Trigger automated OTP login for an isolated muse.ai browser profile (human session only)."""
    auth_router.require_human_approval_session(request)
    res = muse2api_manager.trigger_profile_login(account_id)
    clear_catalog_cache()
    return res


@router.post("/modules/muse2api/accounts/{account_id}/focus")
def focus_muse2api_account(
    account_id: str,
    request: Request,
    body: Muse2ApiProfileFocusRequest | None = None,
) -> dict[str, Any]:
    """Bring an isolated muse.ai profile window to the foreground for manual human verification."""
    auth_router.require_human_approval_session(request)
    return muse2api_manager.focus_profile_window(
        account_id, minimize=bool(body.minimize if body else False)
    )


@router.post("/modules/muse2api/accounts/{account_id}/select")
def select_muse2api_account(account_id: str) -> dict[str, Any]:
    """Activate one muse.ai account from the saved list while keeping others on standby."""
    status = muse2api_manager.select_account(account_id)
    clear_catalog_cache()
    account = next((a for a in status.get("accounts", []) if a.get("id") == account_id), None)
    return {"account": account, "status": status}


@router.delete("/modules/muse2api/accounts/{account_id}")
def delete_muse2api_account(account_id: str, request: Request) -> dict[str, Any]:
    """Remove a muse.ai cookie session (human browser session only; blocked for MCP/workers)."""
    auth_router.require_human_approval_session(request)
    res = muse2api_manager.delete_account(account_id)
    clear_catalog_cache()
    return {**res, "status": muse2api_manager.get_module_status()}


@router.get("/modules/wavespeed/status")
def get_wavespeed_status() -> dict[str, Any]:
    """Return WaveSpeed AI module config, curated presets, and masked API key balances."""
    return wavespeed_manager.get_module_status()


@router.patch("/modules/wavespeed/config")
def patch_wavespeed_config(body: WaveSpeedConfigPatchRequest) -> dict[str, Any]:
    """Update WaveSpeed module toggle, I2V/T2V models, duration mode, or Bronze concurrency."""
    status = wavespeed_manager.patch_config(
        enabled=body.enabled,
        i2v_model=body.i2v_model,
        t2v_model=body.t2v_model,
        default_duration_mode=body.default_duration_mode,
        max_concurrency=body.max_concurrency,
    )
    clear_catalog_cache()
    return status


@router.post("/modules/wavespeed/accounts")
def add_wavespeed_account(body: WaveSpeedAccountCreateRequest, request: Request) -> dict[str, Any]:
    """Encrypt and save a WaveSpeed API key (human browser session only; blocked for MCP/workers)."""
    auth_router.require_human_approval_session(request)
    account = wavespeed_manager.add_account(body.label, body.api_key, activate=body.activate)
    clear_catalog_cache()
    return {"account": account, "status": wavespeed_manager.get_module_status()}


@router.post("/modules/wavespeed/accounts/test")
def test_active_wavespeed_account() -> dict[str, Any]:
    """Probe active WaveSpeed API key balance via zero-cost /api/v3/balance."""
    res = wavespeed_manager.test_account("")
    clear_catalog_cache()
    return res


@router.post("/modules/wavespeed/accounts/{account_id}/test")
def test_one_wavespeed_account(account_id: str) -> dict[str, Any]:
    """Probe a specific WaveSpeed API key balance via zero-cost /api/v3/balance."""
    res = wavespeed_manager.test_account(account_id)
    clear_catalog_cache()
    return res


@router.post("/modules/wavespeed/accounts/{account_id}/select")
def select_wavespeed_account(account_id: str) -> dict[str, Any]:
    """Promote one saved WaveSpeed key as active primary key."""
    status = wavespeed_manager.select_account(account_id)
    clear_catalog_cache()
    account = next((a for a in status.get("accounts", []) if a.get("id") == account_id), None)
    return {"account": account, "status": status}


@router.delete("/modules/wavespeed/accounts/{account_id}")
def delete_wavespeed_account(account_id: str, request: Request) -> dict[str, Any]:
    """Delete a saved WaveSpeed API key (human browser session only; blocked for MCP/workers)."""
    auth_router.require_human_approval_session(request)
    res = wavespeed_manager.delete_account(account_id)
    clear_catalog_cache()
    return {**res, "status": wavespeed_manager.get_module_status()}
