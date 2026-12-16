"""Official YouTube and Facebook Fanpage configuration and video publishing routes."""

from __future__ import annotations

import html
from typing import Any

from fastapi import APIRouter, Query
from fastapi.responses import HTMLResponse
from pydantic import BaseModel, Field

from studio.backend import social_publishers, social_store
from studio.backend.errors import StudioHttpError

router = APIRouter()


class YoutubeConfigRequest(BaseModel):
    client_id: str = Field(default="", max_length=256)
    client_secret: str = Field(default="", max_length=512)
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


class PublishTaskRequest(BaseModel):
    platforms: list[str] = Field(min_length=1)
    title: str = Field(default="", max_length=255)
    description: str = Field(default="", max_length=5000)
    tags: list[str] = Field(default_factory=list, max_length=30)
    youtube_privacy: str = Field(default="", max_length=32)
    youtube_made_for_kids: bool | None = None
    facebook_page_id: str = Field(default="", max_length=128)
    facebook_mode: str = Field(default="", max_length=32)
    video_file: str = Field(default="", max_length=1024)
    platform_overrides: dict[str, PlatformCopyOverride] = Field(default_factory=dict)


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


@router.put("/social/youtube/config")
def save_youtube_config(body: YoutubeConfigRequest) -> dict[str, Any]:
    """Save GCP OAuth Client ID/Secret and default YouTube upload settings."""
    store = social_store.update_youtube_config(
        client_id=body.client_id,
        client_secret=body.client_secret,
        default_privacy=body.default_privacy,
        made_for_kids=body.made_for_kids,
    )
    return social_store.get_public_summary(store)


@router.post("/social/youtube/oauth/start")
def start_youtube_oauth(body: YoutubeOAuthStartRequest) -> dict[str, Any]:
    """Start Google OAuth 2.0 PKCE flow for the configured GCP OAuth client."""
    return social_publishers.start_youtube_oauth(body.redirect_uri)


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
def exchange_youtube_callback(body: YoutubeOAuthExchangeRequest) -> dict[str, Any]:
    """Complete Google OAuth flow when the user manually pastes a callback URL."""
    return social_publishers.exchange_youtube_callback_url(body.callback_url)


@router.post("/social/youtube/disconnect")
def disconnect_youtube() -> dict[str, Any]:
    """Disconnect stored YouTube tokens while preserving saved GCP client ID/secret."""
    store = social_store.disconnect_youtube()
    return social_store.get_public_summary(store)


@router.post("/social/facebook/connect")
def connect_facebook(body: FacebookConnectRequest) -> dict[str, Any]:
    """Validate Facebook access token (exchanging long-lived when possible) and save Page tokens."""
    return social_publishers.connect_facebook(
        access_token=body.access_token,
        app_id=body.app_id,
        app_secret=body.app_secret,
        default_page_id=body.default_page_id,
        default_mode=body.default_mode,
    )


@router.patch("/social/facebook/defaults")
def patch_facebook_defaults(body: FacebookDefaultsRequest) -> dict[str, Any]:
    """Update default Facebook Fanpage and Reels/Video upload mode."""
    store = social_store.update_facebook_defaults(
        default_page_id=body.default_page_id,
        default_mode=body.default_mode,
    )
    return social_store.get_public_summary(store)


@router.post("/social/facebook/disconnect")
def disconnect_facebook() -> dict[str, Any]:
    """Clear stored Facebook Fanpage tokens."""
    store = social_store.disconnect_facebook()
    return social_store.get_public_summary(store)


@router.post("/tasks/{task_id}/publish")
def publish_task(task_id: str, body: PublishTaskRequest) -> dict[str, Any]:
    """Queue a background upload of a completed task video to YouTube and/or Facebook Page."""
    return social_publishers.schedule_task_publish(
        task_id,
        platforms=body.platforms,
        title=body.title,
        description=body.description,
        tags=body.tags,
        youtube_privacy=body.youtube_privacy,
        youtube_made_for_kids=body.youtube_made_for_kids,
        facebook_page_id=body.facebook_page_id,
        facebook_mode=body.facebook_mode,
        video_file=body.video_file,
        platform_overrides={
            key: val.model_dump(exclude_none=True)
            for key, val in body.platform_overrides.items()
        },
    )
