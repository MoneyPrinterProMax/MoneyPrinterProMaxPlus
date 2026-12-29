"""Tests for YouTube Viral Radar across high-payout regions + Vietnam and AI/AI-KOL filters."""

from __future__ import annotations

import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from app.config import config
from studio.backend import db, social_publishers, social_store, youtube_radar
from studio.backend.server import create_studio_app

SESSION_TOKEN = "radar-test-token-789"
HEADERS = {"x-studio-token": SESSION_TOKEN}


@pytest.fixture()
def radar_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    tmp_config = tmp_path / "config.toml"
    tmp_config.write_text("", encoding="utf-8")
    monkeypatch.setenv("MPT_HOME", str(tmp_path))
    monkeypatch.setenv("STUDIO_DB_PATH", str(tmp_path / "studio.db"))
    monkeypatch.setattr(config, "root_dir", str(tmp_path))
    monkeypatch.setattr(config, "config_file", str(tmp_config))

    db.reset_db_cache()
    social_publishers.clear_runtime_state()
    youtube_radar.clear_runtime_state()

    app = create_studio_app(session_token=SESSION_TOKEN)
    with TestClient(app) as client:
        yield client, tmp_path

    social_publishers.clear_runtime_state()
    youtube_radar.clear_runtime_state()
    db.reset_db_cache()


def test_classify_ai_replicable_rules():
    excluded_news = youtube_radar.classify_ai_replicable(
        {
            "title": "Breaking News Press Conference Live Stream",
            "category_id": "25",
            "tags": ["news"],
        }
    )
    assert excluded_news["ai_format_tag"] == "excluded"
    assert excluded_news["ai_replicable_score"] <= 20

    excluded_mv = youtube_radar.classify_ai_replicable(
        {
            "title": "Artist - Hit Song (Official Music Video)",
            "channel_title": "ArtistVEVO",
            "category_id": "10",
        }
    )
    assert excluded_mv["ai_format_tag"] == "excluded"

    faceless = youtube_radar.classify_ai_replicable(
        {
            "title": "7 Ancient Civilizations Secret History Facts Explained",
            "category_id": "27",
            "tags": ["history", "facts"],
        }
    )
    assert faceless["ai_format_tag"] == "faceless_broll"
    assert faceless["ai_replicable_score"] >= 80
    assert faceless["suggested_mode"] == "flow"

    anim = youtube_radar.classify_ai_replicable(
        {
            "title": "Hoạt hình tổng tài drama kể chuyện tập 1",
            "category_id": "1",
        }
    )
    assert anim["ai_format_tag"] == "ai_animation"
    assert anim["suggested_mode"] == "puppet_2d"

    kol = youtube_radar.classify_ai_replicable(
        {
            "title": "Morning Skincare Routine Review & Tips",
            "category_id": "26",
        }
    )
    assert kol["ai_format_tag"] == "ai_kol"
    assert kol["suggested_mode"] == "ai_kol"


def test_shared_oauth_and_optional_api_key_auth_masking(
    radar_env: tuple[TestClient, Path], monkeypatch: pytest.MonkeyPatch
):
    client, _ = radar_env

    # 1. Optional API key saves encrypted, returns masked has_api_key=True, never leaks plaintext
    res = client.put(
        "/api/studio/social/youtube/config",
        headers=HEADERS,
        json={
            "client_id": "cid-1",
            "client_secret": "csec-1",
            "api_key": "AIza-secret-radar-key",
        },
    )
    assert res.status_code == 200
    body = res.json()
    assert body["youtube"]["has_api_key"] is True
    assert "AIza-secret-radar-key" not in res.text

    _, params, mode = youtube_radar._resolve_youtube_auth()
    assert mode == "api_key"
    assert params["key"] == "AIza-secret-radar-key"

    # Preserves api_key when __MASKED__ is sent on subsequent saves
    client.put(
        "/api/studio/social/youtube/config",
        headers=HEADERS,
        json={
            "client_id": "cid-1",
            "client_secret": social_store.MASK_SENTINEL,
            "api_key": social_store.MASK_SENTINEL,
        },
    )
    assert social_store.get_youtube_api_key() == "AIza-secret-radar-key"

    # 2. Shared YouTube OAuth works seamlessly even when 2+ channels are connected
    future_exp = time.time() + 7200
    social_store.save_youtube_tokens(
        access_token="tok-ch-1",
        refresh_token="ref-1",
        expires_at=future_exp,
        channel_id="UC_CH1",
        channel_title="Channel 1",
    )
    social_store.save_youtube_tokens(
        access_token="tok-ch-2",
        refresh_token="ref-2",
        expires_at=future_exp,
        channel_id="UC_CH2",
        channel_title="Channel 2",
    )
    monkeypatch.setattr(social_publishers, "ensure_youtube_access_token", lambda channel_id="": f"bearer-{channel_id}")
    headers, params, mode = youtube_radar._resolve_youtube_auth()
    assert mode == "oauth"
    assert headers["Authorization"] == "Bearer bearer-UC_CH1"
    assert params == {}


def test_end_to_end_scan_deltas_clusters_mcp_and_create_timeline(
    radar_env: tuple[TestClient, Path], monkeypatch: pytest.MonkeyPatch
):
    client, _ = radar_env
    future_exp = time.time() + 7200
    social_store.save_youtube_tokens(
        access_token="tok-radar",
        refresh_token="ref-radar",
        expires_at=future_exp,
        channel_id="UC_MAIN",
        channel_title="Main Channel",
    )

    rss_xml = """<?xml version="1.0" encoding="UTF-8"?>
    <rss xmlns:ht="https://trends.google.com/trending/rss" version="2.0">
      <channel>
        <item>
          <title>Ancient Sumerian Tablet</title>
          <ht:approx_traffic>100K+</ht:approx_traffic>
        </item>
      </channel>
    </rss>"""

    scan_round = {"n": 0}
    pub_2d = (datetime.now(timezone.utc) - timedelta(days=2)).strftime("%Y-%m-%dT%H:%M:%SZ")
    ch_30d = (datetime.now(timezone.utc) - timedelta(days=30)).strftime("%Y-%m-%dT%H:%M:%SZ")

    def fake_get(url: str, params=None, headers=None, timeout=None, allow_redirects=False):
        if "trends.google.com" in url:
            return SimpleNamespace(status_code=200, text=rss_xml)
        if url.endswith("/search"):
            return SimpleNamespace(
                status_code=200,
                json=lambda: {
                    "items": [
                        {"id": {"videoId": "VID_LONG_AI"}},
                        {"id": {"videoId": "VID_NEWS_EXCL"}},
                    ]
                },
            )
        if url.endswith("/videos"):
            if (params or {}).get("chart") == "mostPopular":
                return SimpleNamespace(
                    status_code=200,
                    json=lambda: {"items": [{"id": "VID_SHORT_KOL"}]},
                )
            mult = 1 if scan_round["n"] == 1 else 2
            return SimpleNamespace(
                status_code=200,
                json=lambda: {
                    "items": [
                        {
                            "id": "VID_LONG_AI",
                            "snippet": {
                                "channelId": "UC_SMALL_AI",
                                "channelTitle": "Mystery Lore AI",
                                "title": "Ancient Sumerian Mystery Facts Explained",
                                "description": "Deep history documentary",
                                "publishedAt": pub_2d,
                                "categoryId": "27",
                                "tags": ["ancient mystery", "history facts"],
                                "thumbnails": {"medium": {"url": "https://i.ytimg.com/vi/VID_LONG_AI/mqdefault.jpg"}},
                            },
                            "contentDetails": {"duration": "PT11M20S"},
                            "statistics": {
                                "viewCount": str(180000 * mult),
                                "likeCount": "9500",
                                "commentCount": "410",
                            },
                        },
                        {
                            "id": "VID_SHORT_KOL",
                            "snippet": {
                                "channelId": "UC_KOL_VN",
                                "channelTitle": "Glow Review",
                                "title": "Skincare Routine Review Tips",
                                "description": "Beauty tips for summer",
                                "publishedAt": pub_2d,
                                "categoryId": "26",
                                "tags": ["skincare review"],
                            },
                            "contentDetails": {"duration": "PT42S"},
                            "statistics": {
                                "viewCount": str(95000 * mult),
                                "likeCount": "3200",
                                "commentCount": "90",
                            },
                        },
                        {
                            "id": "VID_NEWS_EXCL",
                            "snippet": {
                                "channelId": "UC_TV_NEWS",
                                "channelTitle": "World News Live",
                                "title": "Breaking News Press Conference Live Stream",
                                "description": "Live broadcast",
                                "publishedAt": pub_2d,
                                "categoryId": "25",
                            },
                            "contentDetails": {"duration": "PT15M00S"},
                            "statistics": {"viewCount": "600000", "likeCount": "1000", "commentCount": "50"},
                        },
                    ]
                },
            )
        if url.endswith("/channels"):
            return SimpleNamespace(
                status_code=200,
                json=lambda: {
                    "items": [
                        {
                            "id": "UC_SMALL_AI",
                            "snippet": {"title": "Mystery Lore AI", "country": "US", "publishedAt": ch_30d},
                            "statistics": {"subscriberCount": "8000", "viewCount": "320000", "videoCount": "6"},
                            "contentDetails": {"relatedPlaylists": {"uploads": "UU_SMALL_AI"}},
                        },
                        {
                            "id": "UC_KOL_VN",
                            "snippet": {"title": "Glow Review", "country": "VN", "publishedAt": ch_30d},
                            "statistics": {"subscriberCount": "5000", "viewCount": "120000", "videoCount": "5"},
                            "contentDetails": {"relatedPlaylists": {"uploads": "UU_KOL_VN"}},
                        },
                        {
                            "id": "UC_TV_NEWS",
                            "snippet": {"title": "World News Live", "country": "US", "publishedAt": ch_30d},
                            "statistics": {"subscriberCount": "2000000", "viewCount": "100000000", "videoCount": "5000"},
                            "contentDetails": {"relatedPlaylists": {"uploads": "UU_TV_NEWS"}},
                        },
                    ]
                },
            )
        if url.endswith("/playlistItems"):
            return SimpleNamespace(status_code=200, json=lambda: {"items": []})
        raise AssertionError(f"Unexpected URL: {url}")

    monkeypatch.setattr(youtube_radar.requests, "get", fake_get)

    # First scan
    scan_round["n"] = 1
    res1 = client.post(
        "/api/studio/radar/youtube/scan",
        headers=HEADERS,
        json={"regions": ["US", "VN"], "format": "all", "max_search_calls": 2, "use_llm": False},
    )
    assert res1.status_code == 200
    body1 = res1.json()
    assert body1["scan_summary"]["scanned_videos"] == 3
    assert body1["scan_summary"]["auth_mode"] == "oauth"
    assert len(body1["trends"]) == 2  # 1 trend x 2 regions
    vid_ids_ai = {v["video_id"] for v in body1["videos"]}
    assert "VID_LONG_AI" in vid_ids_ai
    assert "VID_SHORT_KOL" in vid_ids_ai
    assert "VID_NEWS_EXCL" not in vid_ids_ai  # Excluded by AI-only filter
    assert len(body1["watched_channels"]) == 2
    assert len(body1["keywords"]) >= 1

    # Simulate 2 hours elapsed on first snapshot, then re-scan to verify delta_views_24h tracking
    with db.connect_db(write=True) as conn:
        conn.execute("UPDATE radar_snapshots SET captured_at = ?", (time.time() - 7200,))

    scan_round["n"] = 2
    res2 = client.post(
        "/api/studio/radar/youtube/scan",
        headers=HEADERS,
        json={"regions": ["US"], "format": "long", "max_search_calls": 1, "use_llm": False},
    )
    assert res2.status_code == 200
    long_row = next(v for v in res2.json()["videos"] if v["video_id"] == "VID_LONG_AI")
    assert long_row["views"] == 360000
    assert long_row["delta_views_24h"] == 180000
    assert long_row["breakout_ratio"] == 45.0

    # Filtering by ai_only=false returns excluded video as well
    all_res = client.get("/api/studio/radar/youtube?ai_only=false", headers=HEADERS)
    assert all_res.status_code == 200
    assert "VID_NEWS_EXCL" in {v["video_id"] for v in all_res.json()["videos"]}

    # Toggle channel watch (and verify manually watched channels get derived UU uploads playlist)
    w_res = client.post(
        "/api/studio/radar/youtube/channels/UC_SMALL_AI/watch",
        headers=HEADERS,
        json={"watched": False},
    )
    assert w_res.status_code == 200
    assert w_res.json()["watched"] is False

    m_watch = client.post(
        "/api/studio/radar/youtube/channels/UC_MANUAL_WATCH_1/watch",
        headers=HEADERS,
        json={"watched": True},
    )
    assert m_watch.status_code == 200
    with db.connect_db(write=False) as conn:
        row_m = conn.execute(
            "SELECT watched, uploads_playlist_id FROM radar_channels WHERE channel_id = ?",
            ("UC_MANUAL_WATCH_1",),
        ).fetchone()
    assert row_m is not None
    assert int(row_m["watched"]) == 1
    assert row_m["uploads_playlist_id"] == "UU_MANUAL_WATCH_1"

    # 1-click Create Timeline from Radar hit
    tl_res = client.post(
        "/api/studio/radar/youtube/videos/VID_LONG_AI/create-timeline",
        headers=HEADERS,
        json={},
    )
    assert tl_res.status_code == 200
    created_tl = tl_res.json()["timeline"]
    assert created_tl["aspect"] == "16:9"
    assert created_tl["target_duration_sec"] == 540
    assert "Key viral:" in created_tl["flow_idea"]
    assert "VID_LONG_AI" in created_tl["flow_idea"]

    # MCP tools execute cleanly against /mcp
    mcp_res = client.post(
        "/mcp",
        headers={"Authorization": f"Bearer {SESSION_TOKEN}"},
        json={
            "jsonrpc": "2.0",
            "id": 99,
            "method": "tools/call",
            "params": {
                "name": "studio_list_youtube_viral",
                "arguments": {"region": "US", "format": "long", "ai_only": True},
            },
        },
    )
    assert mcp_res.status_code == 200
    assert mcp_res.json()["result"]["isError"] is False


def test_animal_cover_radar_classification_filter_and_timeline_seed(
    radar_env: tuple[TestClient, Path], monkeypatch: pytest.MonkeyPatch
):
    client, _ = radar_env
    future_exp = time.time() + 7200
    social_store.save_youtube_tokens(
        access_token="tok-radar",
        refresh_token="ref-radar",
        expires_at=future_exp,
        channel_id="UC_MAIN",
        channel_title="Main Channel",
    )

    cover_match = youtube_radar.classify_ai_replicable(
        {
            "title": "Absurd Nonsense Joke Shorts - Hilarious Comedy Skit",
            "category_id": "23",
            "duration_sec": 18,
            "tags": ["comedy skit", "meme"],
        }
    )
    assert cover_match["ai_format_tag"] == "animal_cover"
    assert cover_match["ai_replicable_score"] == 86
    assert cover_match["suggested_mode"] == "animal_cover"

    cover_cat = youtube_radar.classify_ai_replicable(
        {
            "title": "Funny evening surprise",
            "category_id": "24",
            "duration_sec": 35,
            "tags": [],
        }
    )
    assert cover_cat["ai_format_tag"] == "animal_cover"
    assert cover_cat["ai_replicable_score"] == 78

    pub_1d = (datetime.now(timezone.utc) - timedelta(days=1)).strftime("%Y-%m-%dT%H:%M:%SZ")
    ch_20d = (datetime.now(timezone.utc) - timedelta(days=20)).strftime("%Y-%m-%dT%H:%M:%SZ")

    def fake_get(url: str, params=None, headers=None, timeout=None, allow_redirects=False):
        if "trends.google.com" in url:
            return SimpleNamespace(status_code=200, text="<rss><channel></channel></rss>")
        if url.endswith("/search"):
            q = str((params or {}).get("q") or "").lower()
            assert "skit" in q or "joke" in q or "hài" in q or "meme" in q or "sketch" in q
            return SimpleNamespace(
                status_code=200,
                json=lambda: {"items": [{"id": {"videoId": "VID_COVER_1"}}]},
            )
        if url.endswith("/videos"):
            if (params or {}).get("chart") == "mostPopular":
                return SimpleNamespace(status_code=200, json=lambda: {"items": []})
            return SimpleNamespace(
                status_code=200,
                json=lambda: {
                    "items": [
                        {
                            "id": "VID_COVER_1",
                            "snippet": {
                                "channelId": "UC_SKIT",
                                "channelTitle": "Tiny Skit Lab",
                                "title": "Tiểu phẩm hài vô tri ngắn",
                                "description": "Funny absurd joke",
                                "publishedAt": pub_1d,
                                "categoryId": "23",
                                "tags": ["hài vô tri"],
                            },
                            "contentDetails": {"duration": "PT16S"},
                            "statistics": {"viewCount": "220000", "likeCount": "14000", "commentCount": "500"},
                        }
                    ]
                },
            )
        if url.endswith("/channels"):
            return SimpleNamespace(
                status_code=200,
                json=lambda: {
                    "items": [
                        {
                            "id": "UC_SKIT",
                            "snippet": {"title": "Tiny Skit Lab", "country": "VN", "publishedAt": ch_20d},
                            "statistics": {"subscriberCount": "4000", "viewCount": "400000", "videoCount": "8"},
                            "contentDetails": {"relatedPlaylists": {"uploads": "UU_SKIT"}},
                        }
                    ]
                },
            )
        if url.endswith("/playlistItems"):
            return SimpleNamespace(status_code=200, json=lambda: {"items": []})
        raise AssertionError(f"Unexpected URL: {url}")

    monkeypatch.setattr(youtube_radar.requests, "get", fake_get)

    scan_res = client.post(
        "/api/studio/radar/youtube/scan",
        headers=HEADERS,
        json={
            "regions": ["VN"],
            "format": "short",
            "niche": "animal_cover",
            "max_search_calls": 1,
            "include_trends": False,
            "include_most_popular": False,
            "use_llm": False,
        },
    )
    assert scan_res.status_code == 200

    filtered = client.get(
        "/api/studio/radar/youtube?ai_tag=animal_cover",
        headers=HEADERS,
    )
    assert filtered.status_code == 200
    assert [v["video_id"] for v in filtered.json()["videos"]] == ["VID_COVER_1"]

    tl_res = client.post(
        "/api/studio/radar/youtube/videos/VID_COVER_1/create-timeline",
        headers=HEADERS,
        json={},
    )
    assert tl_res.status_code == 200
    created_tl = tl_res.json()["timeline"]
    assert created_tl["flow_generator"] == "muse2api_video"
    assert created_tl["aspect"] == "9:16"
    assert created_tl["animal_cover"]["enabled"] is True
    assert created_tl["animal_cover"]["source_url"] == "https://www.youtube.com/watch?v=VID_COVER_1"
    assert len(created_tl["flow_slots"]) == 1
    assert created_tl["flow_slots"][0]["id"] == "flow_s01"
