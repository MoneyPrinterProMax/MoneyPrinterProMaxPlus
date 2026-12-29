"""Official YouTube and Facebook Fanpage configuration and video publishing routes."""

from __future__ import annotations

import html
import json
from typing import Any

from fastapi import APIRouter, Query, Request
from fastapi.responses import HTMLResponse, PlainTextResponse
from pydantic import BaseModel, ConfigDict, Field

from studio.backend import project_store, social_comments, social_publishers, social_store
from studio.backend.errors import StudioHttpError
from studio.backend.routers import auth as auth_router

router = APIRouter()


class YoutubeConfigRequest(BaseModel):
    client_id: str = Field(default="", max_length=256)
    client_secret: str = Field(default="", max_length=512)
    api_key: str | None = Field(default=None, max_length=256)
    default_privacy: str = Field(default="private", max_length=32)
    made_for_kids: bool = False


class YoutubeOAuthStartRequest(BaseModel):
    redirect_uri: str = Field(min_length=1, max_length=512)


class YoutubeOAuthExchangeRequest(BaseModel):
    callback_url: str = Field(min_length=1, max_length=2048)


class FacebookConnectRequest(BaseModel):
    access_token: str = Field(default="", max_length=2048)
    app_id: str = Field(default="", max_length=128)
    app_secret: str = Field(default="", max_length=512)
    default_page_id: str = Field(default="", max_length=128)
    default_mode: str = Field(default="auto", max_length=32)


class FacebookDefaultsRequest(BaseModel):
    default_page_id: str = Field(default="", max_length=128)
    default_mode: str = Field(default="auto", max_length=32)


class PlatformCopyOverride(BaseModel):
    title: str | None = Field(default=None, max_length=255)
    description: str | None = Field(default=None, max_length=5000)
    tags: list[str] | None = Field(default=None, max_length=30)
    scheduled_at: str | None = Field(default=None, max_length=64)


class PublishTaskRequest(BaseModel):
    platforms: list[str] = Field(min_length=1)
    title: str = Field(default="", max_length=255)
    description: str = Field(default="", max_length=5000)
    tags: list[str] = Field(default_factory=list, max_length=30)
    youtube_channel_id: str = Field(default="", max_length=128)
    youtube_privacy: str = Field(default="", max_length=32)
    youtube_made_for_kids: bool | None = None
    facebook_page_id: str = Field(default="", max_length=128)
    facebook_mode: str = Field(default="", max_length=32)
    video_file: str = Field(default="", max_length=1024)
    scheduled_at: str = Field(default="", max_length=64)
    first_comment: str = Field(default="", max_length=1000)
    platform_overrides: dict[str, PlatformCopyOverride] = Field(default_factory=dict)


class ScheduleApprovedPublishRequest(BaseModel):
    scheduled_at: str = Field(default="", max_length=64)
    platforms: list[str] = Field(default_factory=list, max_length=2)


class PostFirstCommentRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    platforms: list[str] = Field(default_factory=list, max_length=2)
    first_comment: str = Field(default="", max_length=1000)


class SyncPublishStatusRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    task_ids: list[str] = Field(default_factory=list, max_length=20)
    force: bool = False


class AutoReplyConfigRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    mode: str | None = Field(default=None, max_length=32)
    platforms: list[str] | None = Field(default=None, max_length=4)
    lookback_days: int | None = Field(default=None, ge=1, le=30)
    min_delay_sec: int | None = Field(default=None, ge=60, le=3600)
    max_delay_sec: int | None = Field(default=None, ge=60, le=7200)
    max_replies_per_hour: int | None = Field(default=None, ge=1, le=30)
    tone_instructions: str | None = Field(default=None, max_length=500)


class CommentReplyRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    reply_text: str = Field(default="", max_length=500)


class FacebookWebhookSubscribeRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    callback_origin: str = Field(default="", max_length=512)


def _request_origin(request: Request) -> str:
    proto = (
        request.headers.get("x-forwarded-proto", "").split(",")[0].strip().lower()
        or request.url.scheme.strip().lower()
    )
    host = request.headers.get("host", "").strip() or request.url.netloc
    return f"{proto}://{host}".rstrip("/") if host else ""


def _schedule_actor_label(request: Request) -> str:
    auth_kind = str(getattr(request.state, "auth_kind", "") or "unknown")
    user = getattr(request.state, "auth_user", None)
    if isinstance(user, dict):
        if auth_kind == "mcp":
            return f"mcp:{user.get('prefix') or user.get('id') or 'token'}"
        return f"session:{user.get('username') or user.get('id') or 'owner'}"
    if request.headers.get("x-studio-mcp-internal", "").strip() == "1":
        return "mcp:internal"
    return auth_kind


def _callback_html(title: str, detail: str, ok: bool) -> HTMLResponse:
    accent = "#16a34a" if ok else "#dc2626"
    body = f"""<!doctype html>
<html lang="vi">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>{html.escape(title)}</title>
  <style>
    body {{
      margin: 0; font-family: system-ui, -apple-system, sans-serif;
      background: #0e1013; color: #f1f3f5;
      display: grid; place-items: center; min-height: 100vh;
    }}
    .card {{
      background: #171a20; border: 1px solid #242933; border-radius: 12px;
      padding: 24px 28px; max-width: 440px; text-align: center;
    }}
    h1 {{ font-size: 18px; margin: 0 0 8px; color: {accent}; }}
    p {{ font-size: 14px; margin: 0; color: #949ca8; line-height: 1.5; }}
  </style>
</head>
<body>
  <div class="card">
    <h1>{html.escape(title)}</h1>
    <p>{html.escape(detail)}</p>
  </div>
</body>
</html>"""
    return HTMLResponse(
        content=body,
        status_code=200 if ok else 400,
        headers={
            "Cache-Control": "no-store",
            "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
        },
    )


@router.get("/social/accounts")
def get_social_accounts() -> dict[str, Any]:
    """Return masked connection summaries for YouTube and Facebook Fanpage publishing."""
    return social_store.get_public_summary()


@router.get("/social/analytics")
def get_social_analytics(
    days: int = Query(default=28, ge=1, le=90),
    platforms: str = Query(default="youtube,facebook", max_length=64),
    limit: int = Query(default=20, ge=1, le=50),
    refresh: bool = Query(default=False),
    project_id: str = Query(default="", max_length=64),
) -> dict[str, Any]:
    """Read numeric-only YouTube & Facebook analytics mapped back to Studio tasks."""
    wanted = [p.strip().lower() for p in platforms.split(",") if p.strip()]
    return social_publishers.get_social_analytics(
        days=days,
        platforms=wanted,
        limit=limit,
        force_refresh=refresh,
        project_id=project_id,
    )


@router.post("/social/sync-status")
def sync_social_status(body: SyncPublishStatusRequest, request: Request) -> dict[str, Any]:
    """Reconcile scheduled/published status of Studio tasks against YouTube and Facebook APIs."""
    auth_router.require_human_approval_session(request)
    return social_publishers.sync_social_publish_status(
        task_ids=body.task_ids,
        force=body.force,
    )


@router.put("/social/youtube/config")
def save_youtube_config(body: YoutubeConfigRequest, request: Request) -> dict[str, Any]:
    """Save GCP OAuth Client ID/Secret and default YouTube upload settings."""
    auth_router.require_human_approval_session(request)
    store = social_store.update_youtube_config(
        client_id=body.client_id,
        client_secret=body.client_secret,
        api_key=body.api_key,
        default_privacy=body.default_privacy,
        made_for_kids=body.made_for_kids,
    )
    return social_store.get_public_summary(store)


@router.post("/social/youtube/oauth/start")
def start_youtube_oauth(body: YoutubeOAuthStartRequest, request: Request) -> dict[str, Any]:
    """Start Google OAuth 2.0 PKCE flow for the configured GCP OAuth client."""
    auth_router.require_human_approval_session(request)
    proto = (
        request.headers.get("x-forwarded-proto", "").split(",")[0].strip().lower()
        or request.url.scheme.strip().lower()
    )
    host = request.headers.get("host", "").strip() or request.url.netloc
    self_origin = f"{proto}://{host}".rstrip("/") if host else ""
    return social_publishers.start_youtube_oauth(body.redirect_uri, extra_origin=self_origin)


@router.get("/social/youtube/oauth/callback")
def youtube_oauth_callback(
    code: str = Query(default=""),
    state: str = Query(default=""),
    error: str = Query(default=""),
) -> HTMLResponse:
    """Browser callback endpoint receiving Google's OAuth code and validating state."""
    if error:
        return _callback_html(
            "Không thể kết nối YouTube",
            f"Google đã hủy hoặc từ chối quyền: {error}",
            False,
        )
    try:
        summary = social_publishers.complete_youtube_oauth(code=code, state=state)
        channel = summary["youtube"].get("channel_title") or "YouTube"
        return _callback_html(
            "Đã kết nối YouTube",
            f"Kênh {channel} đã được lưu. Bạn có thể đóng tab này và quay lại MPPMP.",
            True,
        )
    except StudioHttpError as exc:
        return _callback_html("Kết nối YouTube thất bại", exc.message, False)


@router.post("/social/youtube/oauth/exchange")
def exchange_youtube_callback(
    body: YoutubeOAuthExchangeRequest, request: Request
) -> dict[str, Any]:
    """Complete Google OAuth flow when the user manually pastes a callback URL."""
    auth_router.require_human_approval_session(request)
    return social_publishers.exchange_youtube_callback_url(body.callback_url)


@router.post("/social/youtube/disconnect")
def disconnect_youtube(request: Request) -> dict[str, Any]:
    """Disconnect stored YouTube tokens while preserving saved GCP client ID/secret."""
    auth_router.require_human_approval_session(request)
    store = social_store.disconnect_youtube()
    social_publishers.clear_analytics_cache()
    return social_store.get_public_summary(store)


@router.delete("/social/youtube/channels/{channel_id}")
def remove_youtube_channel(channel_id: str, request: Request) -> dict[str, Any]:
    """Remove one connected YouTube channel while keeping remaining connected channels."""
    auth_router.require_human_approval_session(request)
    store = social_store.remove_youtube_channel(channel_id)
    social_publishers.clear_analytics_cache()
    return social_store.get_public_summary(store)


@router.post("/social/facebook/connect")
def connect_facebook(body: FacebookConnectRequest, request: Request) -> dict[str, Any]:
    """Validate Facebook access token (exchanging long-lived when possible) and save Page tokens."""
    auth_router.require_human_approval_session(request)
    return social_publishers.connect_facebook(
        access_token=body.access_token,
        app_id=body.app_id,
        app_secret=body.app_secret,
        default_page_id=body.default_page_id,
        default_mode=body.default_mode,
    )


@router.patch("/social/facebook/defaults")
def patch_facebook_defaults(body: FacebookDefaultsRequest, request: Request) -> dict[str, Any]:
    """Update default Facebook Fanpage and Reels/Video upload mode."""
    auth_router.require_human_approval_session(request)
    store = social_store.update_facebook_defaults(
        default_page_id=body.default_page_id,
        default_mode=body.default_mode,
    )
    social_publishers.clear_analytics_cache()
    return social_store.get_public_summary(store)


@router.post("/social/facebook/disconnect")
def disconnect_facebook(request: Request) -> dict[str, Any]:
    """Clear stored Facebook Fanpage tokens."""
    auth_router.require_human_approval_session(request)
    store = social_store.disconnect_facebook()
    social_publishers.clear_analytics_cache()
    return social_store.get_public_summary(store)


@router.delete("/social/facebook/pages/{page_id}")
def remove_facebook_page(page_id: str, request: Request) -> dict[str, Any]:
    """Remove one connected Facebook Fanpage while keeping remaining pages."""
    auth_router.require_human_approval_session(request)
    store = social_store.remove_facebook_page(page_id)
    social_publishers.clear_analytics_cache()
    return social_store.get_public_summary(store)


@router.post("/tasks/{task_id}/publish")
def publish_task(task_id: str, body: PublishTaskRequest, request: Request) -> dict[str, Any]:
    """Queue a background upload or native schedule of a completed task video (Web session only)."""
    auth_router.require_human_approval_session(request)
    return social_publishers.schedule_task_publish(
        task_id,
        platforms=body.platforms,
        title=body.title,
        description=body.description,
        tags=body.tags,
        youtube_channel_id=body.youtube_channel_id,
        youtube_privacy=body.youtube_privacy,
        youtube_made_for_kids=body.youtube_made_for_kids,
        facebook_page_id=body.facebook_page_id,
        facebook_mode=body.facebook_mode,
        video_file=body.video_file,
        scheduled_at=body.scheduled_at,
        first_comment=body.first_comment,
        platform_overrides={
            key: val.model_dump(exclude_none=True)
            for key, val in body.platform_overrides.items()
        },
    )


@router.post("/tasks/{task_id}/publish-scheduled")
def publish_task_scheduled_approved(
    task_id: str, body: ScheduleApprovedPublishRequest, request: Request
) -> dict[str, Any]:
    """Consume a human-approved media-bound draft and natively schedule on YouTube/Facebook."""
    existing_draft = (project_store.list_task_links().get(task_id.strip()) or {}).get(
        "publish_draft"
    ) or {}
    raw_sched = body.scheduled_at.strip()
    if not raw_sched:
        raw_sched = str(existing_draft.get("scheduled_at") or "").strip()
    if not raw_sched and isinstance(existing_draft.get("platform_copy"), dict):
        plat_isos = [
            social_publishers.parse_and_validate_scheduled_at(
                str((entry or {}).get("scheduled_at") or "").strip()
            )[0]
            for entry in existing_draft["platform_copy"].values()
            if isinstance(entry, dict) and str(entry.get("scheduled_at") or "").strip()
        ]
        if plat_isos:
            raw_sched = min(plat_isos)
    utc_iso, _ = social_publishers.parse_and_validate_scheduled_at(raw_sched)
    actor = _schedule_actor_label(request)
    client_ip = auth_router.client_ip_from_request(request)
    draft, selected_platforms = project_store.consume_task_publish_approval_for_schedule(
        task_id,
        requested_platforms=body.platforms or None,
        scheduled_at_utc=utc_iso,
        actor=actor,
        client_ip=client_ip,
    )
    overrides: dict[str, dict[str, Any]] = {}
    for plat_key, entry in (draft.get("platform_copy") or {}).items():
        if isinstance(entry, dict):
            ovr_item: dict[str, Any] = {
                "title": entry.get("title"),
                "description": entry.get("description"),
                "tags": entry.get("hashtags"),
            }
            p_sched = str(entry.get("scheduled_at") or "").strip()
            if p_sched:
                ovr_item["scheduled_at"] = p_sched
            overrides[plat_key] = ovr_item
    try:
        res = social_publishers.schedule_task_publish(
            task_id,
            platforms=selected_platforms,
            title=str(draft.get("title") or ""),
            description=str(draft.get("description") or ""),
            tags=list(draft.get("tags") or []),
            youtube_channel_id=str(draft.get("youtube_channel_id") or ""),
            youtube_privacy=str(draft.get("youtube_privacy") or "private"),
            youtube_made_for_kids=draft.get("youtube_made_for_kids"),
            facebook_page_id=str(draft.get("facebook_page_id") or ""),
            facebook_mode=str(draft.get("facebook_mode") or "auto"),
            video_file=str(draft.get("video_file") or ""),
            platform_overrides=overrides,
            scheduled_at=utc_iso,
            first_comment=str(draft.get("first_comment") or ""),
            finalize_draft_approval=True,
        )
    except Exception:
        project_store.finalize_scheduled_draft_state(task_id, success=False)
        raise
    return {**res, "scheduled_at": utc_iso}


@router.post("/tasks/{task_id}/first-comment")
def post_task_first_comment_route(
    task_id: str, body: PostFirstCommentRequest, request: Request
) -> dict[str, Any]:
    """Manually post or retry the task's first comment on published YouTube/Facebook videos."""
    auth_router.require_human_approval_session(request)
    return social_publishers.post_task_first_comment(
        task_id,
        platforms=body.platforms or None,
        text=body.first_comment,
    )


@router.get("/social/auto-reply")
def get_social_auto_reply() -> dict[str, Any]:
    """Return auto-reply configuration and numeric-only queue counts."""
    return social_comments.get_auto_reply_state()


@router.put("/social/auto-reply")
def update_social_auto_reply(
    body: AutoReplyConfigRequest, request: Request
) -> dict[str, Any]:
    """Save comment auto-reply settings (Web/Tauri human session only)."""
    auth_router.require_human_approval_session(request)
    social_comments.save_auto_reply_config(body.model_dump(exclude_none=True))
    return social_comments.get_auto_reply_state()


@router.get("/social/comments")
def list_social_comments_route(
    request: Request,
    status: str = Query(default="actionable", max_length=32),
    platform: str = Query(default="all", max_length=16),
    limit: int = Query(default=50, ge=1, le=100),
) -> dict[str, Any]:
    """List viewer comments and AI/queued replies for owner or MCP review."""
    auth_router.require_session_or_mcp(request)
    return social_comments.list_social_comments(
        status=status,
        platform=platform,
        limit=limit,
    )


@router.post("/social/comments/scan")
def scan_social_comments_route(request: Request) -> dict[str, Any]:
    """Immediately scan YouTube and Facebook videos for new viewer comments."""
    auth_router.require_session_or_mcp(request)
    summary = social_comments.scan_and_process_comments(force=True, dispatch_due=True)
    return {
        "scan": summary,
        "state": social_comments.get_auto_reply_state(),
    }


@router.post("/social/comments/{record_id}/reply")
def reply_social_comment_route(
    record_id: str, body: CommentReplyRequest, request: Request
) -> dict[str, Any]:
    """Immediately post an approved or edited reply to a viewer comment."""
    auth_router.require_session_or_mcp(request)
    return social_comments.send_comment_reply_now(
        record_id,
        reply_text=body.reply_text,
    )


@router.post("/social/comments/{record_id}/redraft")
def redraft_social_comment_route(record_id: str, request: Request) -> dict[str, Any]:
    """Regenerate AI draft reply for a viewer comment."""
    auth_router.require_session_or_mcp(request)
    return social_comments.redraft_comment_reply(record_id)


@router.post("/social/comments/{record_id}/ignore")
def ignore_social_comment_route(record_id: str, request: Request) -> dict[str, Any]:
    """Ignore a viewer comment so it leaves the actionable inbox."""
    auth_router.require_session_or_mcp(request)
    return social_comments.ignore_comment(record_id)


@router.get("/social/facebook/webhook")
def verify_facebook_webhook_route(
    mode: str = Query(default="", alias="hub.mode", max_length=32),
    verify_token: str = Query(default="", alias="hub.verify_token", max_length=128),
    challenge: str = Query(default="", alias="hub.challenge", max_length=256),
) -> PlainTextResponse:
    """Verify Meta Page webhook subscription handshake cleanly without Studio auth."""
    plain_challenge = social_comments.verify_facebook_webhook_challenge(
        mode=mode,
        verify_token=verify_token,
        challenge=challenge,
    )
    return PlainTextResponse(content=plain_challenge, status_code=200)


@router.post("/social/facebook/webhook")
async def receive_facebook_webhook_route(request: Request) -> dict[str, Any]:
    """Verify Meta X-Hub-Signature-256 and ingest Page feed comment events asynchronously."""
    raw_body = await request.body()
    sig = request.headers.get("x-hub-signature-256", "")
    social_comments.verify_facebook_webhook_signature(raw_body, sig)
    try:
        payload = json.loads(raw_body.decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as exc:
        raise StudioHttpError(400, "Payload JSON không hợp lệ", "INVALID_JSON") from exc
    if not isinstance(payload, dict):
        raise StudioHttpError(400, "Payload Webhook phải là JSON object", "INVALID_JSON")
    social_comments.enqueue_facebook_webhook_payload(payload)
    return {"received": True}


@router.get("/social/facebook/webhook/config")
def get_facebook_webhook_config_route(request: Request) -> dict[str, Any]:
    """Return Webhook URL, verify_token, and subscription state for authenticated UI."""
    auth_router.require_human_approval_session(request)
    return social_comments.get_facebook_webhook_admin_config(_request_origin(request))


@router.post("/social/facebook/webhook/subscribe")
def subscribe_facebook_webhook_route(
    body: FacebookWebhookSubscribeRequest, request: Request
) -> dict[str, Any]:
    """Subscribe Meta App + connected Fanpages to real-time feed comment webhooks."""
    auth_router.require_human_approval_session(request)
    origin = body.callback_origin.strip() or _request_origin(request)
    return social_comments.subscribe_facebook_webhook(callback_origin=origin)
