"""Routes for Projects, Google-Flow-style Ingredients, scene compilation, and task links."""

from __future__ import annotations

import base64
from typing import Any

from fastapi import APIRouter, File, Query, Request, UploadFile
from fastapi.responses import FileResponse, RedirectResponse
from pydantic import BaseModel, Field

from studio.backend import project_store, r2_storage, timeline_store
from studio.backend.errors import StudioHttpError
from studio.backend.routers import auth as auth_router

router = APIRouter()


class ProjectCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    template_id: str = Field(default="blank", max_length=40)
    description: str = Field(default="", max_length=240)
    visual_style_prompt: str | None = Field(default=None, max_length=1000)
    flow_instructions: str | None = Field(default=None, max_length=4000)
    default_params: dict[str, Any] | None = None
    target_duration_sec: int | None = Field(default=None, ge=10, le=600)
    resolution: str = Field(default="1080p", max_length=16)
    default_video_generator: str = Field(default="manual", max_length=64)
    default_execution_mode: str = Field(default="", max_length=16)
    pinned_ingredient_ids: list[str] | None = None
    social_defaults: dict[str, Any] | None = None
    set_active: bool = True


class ProjectActiveRequest(BaseModel):
    project_id: str = Field(min_length=1, max_length=64)


class ProjectUpdateRequest(BaseModel):
    name: str | None = Field(default=None, max_length=80)
    template_id: str | None = Field(default=None, max_length=40)
    description: str | None = Field(default=None, max_length=240)
    visual_style_prompt: str | None = Field(default=None, max_length=1000)
    flow_instructions: str | None = Field(default=None, max_length=4000)
    default_params: dict[str, Any] | None = None
    target_duration_sec: int | None = Field(default=None, ge=10, le=600)
    resolution: str | None = Field(default=None, max_length=16)
    default_video_generator: str | None = Field(default=None, max_length=64)
    default_execution_mode: str | None = Field(default=None, max_length=16)
    pinned_ingredient_ids: list[str] | None = None
    social_defaults: dict[str, Any] | None = None


class CompilePlanRequest(BaseModel):
    video_subject: str = Field(default="", max_length=500)
    video_script: str = Field(default="", max_length=20000)
    ingredient_ids: list[str] = Field(default_factory=list, max_length=32)
    amount: int = Field(default=5, ge=1, le=20)
    custom_system_prompt: str = Field(default="", max_length=8000)
    video_script_prompt: str = Field(default="", max_length=2000)


class IngredientCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    tag: str = Field(default="", max_length=32)
    kind: str = Field(default="character", max_length=32)
    scope: str = Field(default="project", max_length=16)
    project_id: str = Field(default="", max_length=64)
    anchor_prompt: str = Field(default="", max_length=1500)
    facts: list[str] | str = Field(default_factory=list)
    voice_name: str = Field(default="", max_length=128)
    voice_rate: float | None = Field(default=None, ge=0.5, le=2.0)
    bgm_file: str = Field(default="", max_length=256)
    bgm_volume: float | None = Field(default=None, ge=0.0, le=1.0)
    local_material_files: list[str] = Field(default_factory=list, max_length=24)


class IngredientUpdateRequest(BaseModel):
    name: str | None = Field(default=None, max_length=80)
    tag: str | None = Field(default=None, max_length=32)
    kind: str | None = Field(default=None, max_length=32)
    scope: str | None = Field(default=None, max_length=16)
    project_id: str | None = Field(default=None, max_length=64)
    anchor_prompt: str | None = Field(default=None, max_length=1500)
    facts: list[str] | str | None = None
    voice_name: str | None = Field(default=None, max_length=128)
    voice_rate: float | None = Field(default=None, ge=0.5, le=2.0)
    bgm_file: str | None = Field(default=None, max_length=256)
    bgm_volume: float | None = Field(default=None, ge=0.0, le=1.0)
    local_material_files: list[str] | None = None


class PromoteMaterialRequest(BaseModel):
    source_type: str = Field(min_length=1, max_length=32)
    filename: str = Field(min_length=1, max_length=256)
    task_id: str = Field(default="", max_length=128)
    name: str = Field(default="", max_length=80)
    tag: str = Field(default="", max_length=32)
    kind: str = Field(default="", max_length=32)
    scope: str = Field(default="project", max_length=16)
    project_id: str = Field(default="", max_length=64)
    anchor_prompt: str = Field(default="", max_length=1500)


class IngredientPreviewGenerateRequest(BaseModel):
    prompt: str = Field(min_length=1, max_length=2000)
    aspect_ratio: str = Field(default="9:16", max_length=16)


class IngredientAssetGenerateRequest(BaseModel):
    prompt: str = Field(default="", max_length=2000)
    aspect_ratio: str = Field(default="9:16", max_length=16)
    stage_label: str = Field(default="", max_length=60)
    reference_asset_id: str = Field(default="", max_length=64)
    make_primary: bool = False


class TaskLinkRequest(BaseModel):
    project_id: str = Field(default="", max_length=64)
    ingredient_ids: list[str] = Field(default_factory=list, max_length=32)
    params_snapshot: dict[str, Any] = Field(default_factory=dict)


class IngredientAssetPatchRequest(BaseModel):
    stage_label: str | None = Field(default=None, max_length=60)
    make_primary: bool | None = None


class IngredientAssetTransformRequest(BaseModel):
    crop_aspect: str = Field(default="", max_length=16)
    flip_horizontal: bool = False
    resize_max: int | None = Field(default=None, ge=256, le=4096)
    brightness: float = Field(default=1.0, ge=0.5, le=1.8)
    contrast: float = Field(default=1.0, ge=0.5, le=1.8)
    saturation: float = Field(default=1.0, ge=0.0, le=2.0)
    warmth: float = Field(default=0.0, ge=-1.0, le=1.0)
    match_asset_id: str = Field(default="", max_length=64)
    match_ingredient_id: str = Field(default="", max_length=64)
    match_strength: float = Field(default=0.75, ge=0.1, le=1.0)
    stage_label: str = Field(default="", max_length=60)
    replace: bool = True
    make_primary: bool = True
    keep_history: bool = True


class PlatformCopyDraft(BaseModel):
    title: str = Field(default="", max_length=255)
    description: str = Field(default="", max_length=5000)
    hashtags: list[str] = Field(default_factory=list, max_length=30)


class TaskPublishDraftRequest(BaseModel):
    platforms: list[str] = Field(min_length=1, max_length=2)
    title: str = Field(default="", max_length=255)
    description: str = Field(default="", max_length=5000)
    tags: list[str] = Field(default_factory=list, max_length=30)
    youtube_privacy: str = Field(default="private", max_length=32)
    youtube_made_for_kids: bool | None = None
    facebook_page_id: str = Field(default="", max_length=128)
    facebook_mode: str = Field(default="auto", max_length=32)
    video_file: str = Field(default="", max_length=1024)
    scheduled_at: str = Field(default="", max_length=64)
    platform_copy: dict[str, PlatformCopyDraft] = Field(default_factory=dict)
    staged_by: str = Field(default="mcp", max_length=64)


@router.get("/projects")
def get_projects() -> dict[str, Any]:
    """List studio projects, active project ID, templates, and task counts."""
    return project_store.list_projects_payload()


@router.post("/projects")
def create_project(body: ProjectCreateRequest) -> dict[str, Any]:
    """Create a new project from a template and optionally activate it."""
    created = project_store.create_project(
        name=body.name,
        template_id=body.template_id,
        description=body.description,
        visual_style_prompt=body.visual_style_prompt,
        flow_instructions=body.flow_instructions,
        default_params=body.default_params,
        target_duration_sec=body.target_duration_sec,
        resolution=body.resolution,
        default_video_generator=body.default_video_generator,
        default_execution_mode=body.default_execution_mode,
        pinned_ingredient_ids=body.pinned_ingredient_ids,
        social_defaults=body.social_defaults,
        set_active=body.set_active,
    )
    payload = project_store.list_projects_payload()
    return {"project": created, **payload}


@router.put("/projects/active")
def set_active_project(body: ProjectActiveRequest) -> dict[str, Any]:
    """Set the active project ID."""
    active = project_store.set_active_project(body.project_id)
    return {"active_project_id": active["id"], "project": active}


@router.patch("/projects/{project_id}")
def update_project(project_id: str, body: ProjectUpdateRequest) -> dict[str, Any]:
    """Partially update an existing project."""
    patch = body.model_dump(exclude_unset=True)
    prev_resolution = ""
    if "resolution" in patch and patch["resolution"] is not None:
        prev_proj = next(
            (
                p
                for p in project_store.list_projects_payload().get("projects", [])
                if p.get("id") == project_id.strip()
            ),
            None,
        )
        if prev_proj:
            prev_resolution = str(prev_proj.get("resolution") or "")
    updated = project_store.update_project(project_id, patch)
    if prev_resolution and updated.get("resolution") and updated["resolution"] != prev_resolution:
        timeline_store.sync_project_timelines_resolution(
            updated["id"],
            str(updated["resolution"]),
            previous_resolution=prev_resolution,
        )
    return {"project": updated}


@router.delete("/projects/{project_id}")
def remove_project(project_id: str) -> dict[str, Any]:
    """Delete a non-last project and return fallback active project ID."""
    return project_store.delete_project(project_id)


@router.post("/projects/{project_id}/compile")
def compile_project(project_id: str, body: CompilePlanRequest) -> dict[str, Any]:
    """Compile active project defaults, @tag ingredients, and scene prompts."""
    return project_store.compile_project_plan(
        project_id,
        video_subject=body.video_subject,
        video_script=body.video_script,
        ingredient_ids=body.ingredient_ids,
        amount=body.amount,
        custom_system_prompt=body.custom_system_prompt,
        video_script_prompt=body.video_script_prompt,
    )


@router.get("/ingredients")
def get_ingredients(
    project_id: str = Query(default=""),
    include_global: bool = Query(default=True),
    kind: str = Query(default=""),
) -> dict[str, Any]:
    """List Ingredients filtered by project scope and kind."""
    items = project_store.list_ingredients(
        project_id=project_id,
        include_global=include_global,
        kind=kind,
    )
    return {"ingredients": items}


@router.post("/ingredients")
def create_ingredient(body: IngredientCreateRequest) -> dict[str, Any]:
    """Create a named Ingredient."""
    created = project_store.create_ingredient(body.model_dump())
    return {"ingredient": created}


@router.post("/ingredients/from-material")
def promote_material(body: PromoteMaterialRequest) -> dict[str, Any]:
    """Promote an uploaded local material or task video into a reusable Ingredient."""
    created = project_store.create_ingredient_from_material(body.model_dump())
    return {"ingredient": created}


@router.post("/ingredients/generate-preview")
def generate_ingredient_preview(body: IngredientPreviewGenerateRequest) -> dict[str, Any]:
    """Generate a temporary AI reference image preview before saving a new Ingredient."""
    raw_bytes, mime_type, ext = project_store.generate_gemini_reference_image(
        prompt=body.prompt,
        aspect_ratio=body.aspect_ratio,
    )
    return {
        "mime_type": mime_type,
        "filename": f"ai_ref{ext}",
        "image_base64": base64.b64encode(raw_bytes).decode("ascii"),
    }


@router.get("/ingredients/media/{ingredient_id}/{filename}")
def get_ingredient_media(
    ingredient_id: str,
    filename: str,
    download: bool = Query(default=False),
) -> Any:
    """Serve stored reference image or poster (307 to R2 for non-download reads; same-origin attachment on ?download=1)."""
    if not download and r2_storage.is_r2_enabled():
        r2_key = r2_storage.build_r2_key("ingredient", ingredient_id, filename)
        r2_url = r2_storage.presign_read_url(r2_key)
        if r2_url:
            return RedirectResponse(url=r2_url, status_code=307, headers={"Cache-Control": "private, max-age=300"})
    target = project_store.resolve_ingredient_media_file(ingredient_id, filename)
    headers = {"Cache-Control": "private, no-cache"}
    if download:
        return FileResponse(
            target,
            filename=target.name,
            content_disposition_type="attachment",
            headers=headers,
        )
    return FileResponse(target, headers=headers)


@router.patch("/ingredients/{ingredient_id}")
def update_ingredient(ingredient_id: str, body: IngredientUpdateRequest) -> dict[str, Any]:
    """Update Ingredient metadata or bindings."""
    updated = project_store.update_ingredient(
        ingredient_id,
        body.model_dump(exclude_unset=True),
    )
    return {"ingredient": updated}


@router.delete("/ingredients/{ingredient_id}")
def remove_ingredient(ingredient_id: str) -> dict[str, Any]:
    """Delete an Ingredient and its uploaded reference media."""
    return project_store.delete_ingredient(ingredient_id)


@router.post("/ingredients/{ingredient_id}/assets")
async def upload_ingredient_asset(
    ingredient_id: str,
    file: UploadFile = File(...),
    stage_label: str = Query(default="", max_length=60),
    replace_asset_id: str = Query(default="", max_length=64),
    make_primary: bool = Query(default=False),
    keep_history: bool = Query(default=True),
) -> dict[str, Any]:
    """Upload, quality-check, and thumbnail one reference image for an Ingredient."""
    raw = await file.read(project_store.MAX_REF_ASSET_BYTES + 1)
    if len(raw) > project_store.MAX_REF_ASSET_BYTES:
        raise StudioHttpError(400, "Ảnh vượt quá giới hạn 20 MB", "ASSET_TOO_LARGE")
    return project_store.add_ingredient_reference_asset(
        ingredient_id,
        file.filename or "reference.png",
        raw,
        stage_label=stage_label,
        replace_asset_id=replace_asset_id,
        make_primary=make_primary,
        keep_history=keep_history,
    )


@router.post("/ingredients/{ingredient_id}/assets/generate")
def generate_ingredient_asset(
    ingredient_id: str, body: IngredientAssetGenerateRequest
) -> dict[str, Any]:
    """Generate an AI reference image via Gemini and attach it to an Ingredient."""
    return project_store.generate_ingredient_reference_asset(
        ingredient_id,
        prompt=body.prompt,
        aspect_ratio=body.aspect_ratio,
        stage_label=body.stage_label,
        reference_asset_id=body.reference_asset_id,
        make_primary=body.make_primary,
    )


@router.patch("/ingredients/{ingredient_id}/assets/{asset_id}")
def update_ingredient_asset(
    ingredient_id: str, asset_id: str, body: IngredientAssetPatchRequest
) -> dict[str, Any]:
    """Update stage label or primary status for an Ingredient reference image."""
    updated = project_store.update_ingredient_reference_asset(
        ingredient_id,
        asset_id,
        stage_label=body.stage_label,
        make_primary=body.make_primary,
    )
    return {"ingredient": updated}


@router.post("/ingredients/{ingredient_id}/assets/{asset_id}/transform")
def transform_ingredient_asset(
    ingredient_id: str, asset_id: str, body: IngredientAssetTransformRequest
) -> dict[str, Any]:
    """Apply lossless aspect crop, color/lighting match, or flip on an Ingredient image."""
    return project_store.transform_ingredient_reference_asset(
        ingredient_id, asset_id, body.model_dump()
    )


@router.delete("/ingredients/{ingredient_id}/assets/{asset_id}")
def remove_ingredient_asset(ingredient_id: str, asset_id: str) -> dict[str, Any]:
    """Delete one reference image from an Ingredient."""
    updated = project_store.delete_ingredient_reference_asset(ingredient_id, asset_id)
    return {"ingredient": updated}


@router.get("/tasks/links")
def get_task_links() -> dict[str, Any]:
    """Return all task-to-project links and parameter snapshots."""
    return {"links": project_store.list_task_links()}


@router.post("/tasks/{task_id}/link")
def link_task(task_id: str, body: TaskLinkRequest) -> dict[str, Any]:
    """Associate a task ID with its project, ingredients, and parameter snapshot."""
    record = project_store.link_task_to_project(
        task_id=task_id,
        project_id=body.project_id,
        ingredient_ids=body.ingredient_ids,
        params_snapshot=body.params_snapshot,
    )
    return {"link": record}


@router.post("/tasks/{task_id}/publish-draft")
def stage_task_publish_draft(task_id: str, body: TaskPublishDraftRequest) -> dict[str, Any]:
    """Save human-review publish metadata prepared by an MCP agent or UI draft."""
    record = project_store.save_task_publish_draft(task_id, body.model_dump())
    return {"link": record, "publish_draft": record.get("publish_draft")}


@router.post("/tasks/{task_id}/publish-draft/approve")
def approve_task_publish_draft(
    task_id: str, request: Request, body: TaskPublishDraftRequest | None = None
) -> dict[str, Any]:
    """Approve a publish draft bound to current media SHA-256 digests (human Web session only)."""
    actor = auth_router.require_human_approval_session(request)
    client_ip = auth_router.client_ip_from_request(request)
    record = project_store.approve_task_publish_draft(
        task_id,
        body.model_dump() if body is not None else None,
        actor=actor,
        client_ip=client_ip,
    )
    return {"link": record, "publish_draft": record.get("publish_draft")}


@router.post("/tasks/{task_id}/publish-draft/revoke")
def revoke_task_publish_draft_approval(task_id: str, request: Request) -> dict[str, Any]:
    """Revoke pending scheduling approval on a task draft (human Web session only)."""
    actor = auth_router.require_human_approval_session(request)
    record = project_store.revoke_task_publish_approval(
        task_id, actor=actor, reason="Người dùng thu hồi duyệt"
    )
    return {"link": record, "publish_draft": (record or {}).get("publish_draft")}


@router.delete("/tasks/{task_id}/publish-draft")
def delete_task_publish_draft(task_id: str) -> dict[str, Any]:
    """Clear a pending publish draft on a task link."""
    record = project_store.clear_task_publish_draft(task_id)
    return {"link": record}


@router.delete("/tasks/{task_id}/link")
def remove_task_link(task_id: str) -> dict[str, Any]:
    """Remove a task-to-project link record (e.g., orphan link cleanup)."""
    removed = project_store.delete_task_link(task_id)
    return {"deleted": removed, "task_id": task_id.strip()}
