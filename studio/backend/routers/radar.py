"""Routes for YouTube Viral Radar across high-payout regions and Vietnam."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Query, Request
from pydantic import BaseModel, ConfigDict, Field

from studio.backend import youtube_radar
from studio.backend.routers import auth as auth_router

router = APIRouter()


class YoutubeRadarScanRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    regions: list[str] = Field(default_factory=list, max_length=14)
    format: str = Field(default="all", max_length=16)
    keywords: list[str] = Field(default_factory=list, max_length=10)
    niche: str = Field(default="", max_length=32)
    days: int = Field(default=14, ge=1, le=30)
    max_search_calls: int = Field(default=4, ge=0, le=10)
    include_trends: bool = True
    include_most_popular: bool = True
    include_watched_channels: bool = True
    use_llm: bool = True


class WatchChannelRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    watched: bool = True


class CreateTimelineFromRadarRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    project_id: str = Field(default="", max_length=64)
    mode: str = Field(default="", max_length=32)


@router.get("/radar/youtube")
def list_youtube_radar_route(
    request: Request,
    region: str = Query(default="all", max_length=16),
    format: str = Query(default="all", max_length=16),
    ai_only: bool = Query(default=True),
    ai_tag: str = Query(default="", max_length=32),
    min_breakout: float = Query(default=0.0, ge=0.0, le=10000.0),
    search: str = Query(default="", max_length=100),
    sort: str = Query(default="viral_score", max_length=32),
    limit: int = Query(default=60, ge=1, le=150),
) -> dict[str, Any]:
    """List clustered viral keywords, breakout videos, watched channels, and Trends."""
    auth_router.require_session_or_mcp(request)
    return youtube_radar.list_viral_radar(
        region=region,
        format_filter=format,
        ai_only=ai_only,
        ai_tag=ai_tag,
        min_breakout=min_breakout,
        search=search,
        sort=sort,
        limit=limit,
    )


@router.post("/radar/youtube/scan")
def scan_youtube_radar_route(
    body: YoutubeRadarScanRequest, request: Request
) -> dict[str, Any]:
    """Trigger a quota-safe YouTube Viral Radar scan across target regions."""
    auth_router.require_session_or_mcp(request)
    return youtube_radar.scan_youtube_viral(
        regions=body.regions or None,
        format_filter=body.format,
        keywords=body.keywords or None,
        niche=body.niche,
        days=body.days,
        include_trends=body.include_trends,
        include_most_popular=body.include_most_popular,
        include_watched_channels=body.include_watched_channels,
        max_search_calls=body.max_search_calls,
        use_llm=body.use_llm,
    )


@router.post("/radar/youtube/channels/{channel_id}/watch")
def toggle_radar_channel_watch_route(
    channel_id: str, body: WatchChannelRequest, request: Request
) -> dict[str, Any]:
    """Toggle watchlist status for a discovered breakout YouTube channel."""
    auth_router.require_session_or_mcp(request)
    return youtube_radar.toggle_watched_channel(channel_id, watched=body.watched)


@router.post("/radar/youtube/videos/{video_id}/create-timeline")
def create_timeline_from_radar_route(
    video_id: str, body: CreateTimelineFromRadarRequest, request: Request
) -> dict[str, Any]:
    """Create a pre-seeded Studio Timeline from a viral YouTube Radar hit."""
    auth_router.require_session_or_mcp(request)
    return youtube_radar.create_timeline_from_radar(
        video_id,
        project_id=body.project_id,
        mode=body.mode,
    )
