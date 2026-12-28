"""Routes for VAPID Web Push subscriptions and per-action notification toggles."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Request
from pydantic import BaseModel, Field

from studio.backend import web_push
from studio.backend.routers import auth as auth_router

router = APIRouter()


class PushKeysPayload(BaseModel):
    p256dh: str = Field(min_length=16, max_length=256)
    auth: str = Field(min_length=8, max_length=128)


class PushSubscribeRequest(BaseModel):
    endpoint: str = Field(min_length=10, max_length=2048)
    keys: PushKeysPayload
    user_agent: str = Field(default="", max_length=240)


class PushUnsubscribeRequest(BaseModel):
    endpoint: str = Field(min_length=10, max_length=2048)


class NotificationPreferencesPatch(BaseModel):
    preferences: dict[str, bool] = Field(default_factory=dict)


class PushTestRequest(BaseModel):
    endpoint: str = Field(default="", max_length=2048)
    channel: str = Field(default="all", max_length=16)


def _session_user_id(request: Request) -> str:
    user = getattr(request.state, "auth_user", None)
    if isinstance(user, dict) and user.get("id"):
        return str(user["id"])
    return "local"


@router.get("/notifications/config")
def get_notifications_config() -> dict[str, Any]:
    """Return VAPID public key, category definitions, toggle preferences, and device count."""
    return web_push.get_public_config()


@router.get("/notifications/events")
def get_notification_events(after_seq: int = 0) -> dict[str, Any]:
    """Poll recent notification events for local or standalone Desktop clients."""
    return web_push.get_recent_events(after_seq=max(0, int(after_seq)))


@router.post("/notifications/subscribe")
def subscribe_push_route(body: PushSubscribeRequest, request: Request) -> dict[str, Any]:
    """Register or refresh a browser/PWA PushSubscription endpoint."""
    auth_router.require_human_approval_session(request)
    ua = body.user_agent or request.headers.get("user-agent", "")
    sub = web_push.upsert_subscription(
        endpoint=body.endpoint,
        p256dh=body.keys.p256dh,
        auth=body.keys.auth,
        user_agent=ua,
        user_id=_session_user_id(request),
    )
    return {"subscription": sub, "subscription_count": web_push.count_subscriptions()}


@router.post("/notifications/unsubscribe")
def unsubscribe_push_route(body: PushUnsubscribeRequest, request: Request) -> dict[str, Any]:
    """Remove a registered PushSubscription endpoint."""
    auth_router.require_human_approval_session(request)
    deleted = web_push.remove_subscription(body.endpoint)
    return {"deleted": deleted, "subscription_count": web_push.count_subscriptions()}


@router.delete("/notifications/subscriptions/{sub_id}")
def delete_push_subscription_route(sub_id: str, request: Request) -> dict[str, Any]:
    """Remove a registered browser/PWA PushSubscription by masked ID."""
    auth_router.require_human_approval_session(request)
    deleted = web_push.remove_subscription_by_id(sub_id)
    return {"deleted": deleted, "subscription_count": web_push.count_subscriptions()}


@router.patch("/notifications/preferences")
def patch_notification_preferences_route(
    body: NotificationPreferencesPatch, request: Request
) -> dict[str, Any]:
    """Update per-action Web Push notification toggles."""
    auth_router.require_human_approval_session(request)
    prefs = web_push.update_notification_preferences(body.preferences)
    return {"preferences": prefs}


@router.post("/notifications/test")
def send_test_push_route(body: PushTestRequest, request: Request) -> dict[str, Any]:
    """Send a test notification to desktop app, web push, or all subscribed devices."""
    auth_router.require_human_approval_session(request)
    clean_channel = body.channel.strip().lower() if body.channel else "all"
    msg_body = (
        "Thông báo hệ thống Windows đã hoạt động"
        if clean_channel == "desktop"
        else "Thông báo đẩy đã hoạt động trên thiết bị này"
    )
    return web_push.send_push_to_subscriptions(
        title="MPPMP",
        body=msg_body,
        url="/?tab=settings",
        tag="mppm-test",
        only_endpoint=body.endpoint,
        channel=clean_channel,
    )
