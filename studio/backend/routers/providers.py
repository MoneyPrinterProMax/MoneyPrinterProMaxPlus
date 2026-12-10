"""Routes for managing custom LLM, Video, Image, and TTS API providers."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Query
from pydantic import BaseModel, Field

from studio.backend import provider_registry

router = APIRouter()


class CustomProviderCreateRequest(BaseModel):
    category: str = Field(min_length=2, max_length=16)  # llm | video | image | tts
    label: str = Field(min_length=1, max_length=80)
    adapter: str = Field(default="", max_length=40)
    config: dict[str, Any] = Field(default_factory=dict)
    secrets: dict[str, str] = Field(default_factory=dict)
    enabled: bool = True
    set_default: bool = False


class CustomProviderPatchRequest(BaseModel):
    label: str | None = Field(default=None, max_length=80)
    adapter: str | None = Field(default=None, max_length=40)
    config: dict[str, Any] | None = None
    secrets: dict[str, str] | None = None
    enabled: bool | None = None
    set_default: bool | None = None


@router.get("/providers")
def list_providers(category: str = Query(default="")) -> dict[str, Any]:
    """List custom API providers with secrets masked."""
    return {"providers": provider_registry.list_provider_profiles(category=category)}


@router.post("/providers")
def create_provider(body: CustomProviderCreateRequest) -> dict[str, Any]:
    """Create a new custom LLM, Video, Image, or TTS provider."""
    created = provider_registry.create_custom_provider(
        category=body.category,
        label=body.label,
        adapter=body.adapter,
        config_data=body.config,
        secrets_data=body.secrets,
        enabled=body.enabled,
        set_default=body.set_default,
    )
    return {"provider": created}


@router.patch("/providers/{provider_id}")
def patch_provider(provider_id: str, body: CustomProviderPatchRequest) -> dict[str, Any]:
    """Update a custom provider while preserving untouched __MASKED__ secrets."""
    updated = provider_registry.update_custom_provider(
        provider_id,
        label=body.label,
        adapter=body.adapter,
        config_data=body.config,
        secrets_data=body.secrets,
        enabled=body.enabled,
        set_default=body.set_default,
    )
    return {"provider": updated}


@router.delete("/providers/{provider_id}")
def remove_provider(provider_id: str) -> dict[str, str]:
    """Delete a custom provider profile."""
    return provider_registry.delete_custom_provider(provider_id)


@router.post("/providers/{provider_id}/test")
def test_provider(provider_id: str) -> dict[str, Any]:
    """Probe a custom provider endpoint."""
    return provider_registry.test_custom_provider(provider_id)
