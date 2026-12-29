"""YouTube Viral Radar across high-payout regions and Vietnam for AI & AI-KOL video niches."""

from __future__ import annotations

import json
import math
import os
import re
import threading
import time
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from typing import Any
from urllib.parse import urlsplit

import requests
from loguru import logger

from app.services import llm as llm_service
from studio.backend import db, project_store, social_publishers, social_store, timeline_store
from studio.backend.errors import StudioHttpError

HIGH_PAYOUT_REGIONS = ("US", "GB", "AU", "CA", "DE", "JP", "VN")
EXTRA_REGIONS = ("ES", "MX", "FR", "KR", "BR", "TH", "LA")
ALL_VALID_REGIONS = frozenset((*HIGH_PAYOUT_REGIONS, *EXTRA_REGIONS))
DEFAULT_REGIONS = ["US", "GB", "AU", "CA", "DE", "JP", "VN"]

# Relative ad payout multipliers used purely as a heuristic ranking weight across regions.
RPM_WEIGHTS: dict[str, float] = {
    "US": 1.35,
    "AU": 1.30,
    "CA": 1.25,
    "GB": 1.20,
    "DE": 1.15,
    "JP": 1.10,
    "FR": 1.05,
    "KR": 1.00,
    "ES": 0.90,
    "MX": 0.85,
    "BR": 0.85,
    "TH": 0.80,
    "VN": 0.75,
    "LA": 0.70,
}

_REGION_LANG: dict[str, str] = {
    "US": "en",
    "GB": "en",
    "AU": "en",
    "CA": "en",
    "DE": "de",
    "JP": "ja",
    "VN": "vi",
    "FR": "fr",
    "ES": "es",
    "MX": "es",
    "KR": "ko",
    "BR": "pt",
    "TH": "th",
    "LA": "lo",
}

_CURATED_QUERIES_BY_LANG: dict[str, list[str]] = {
    "en": [
        "history mystery explained",
        "psychology dark facts",
        "amazing animal rescue story",
        "satisfying restoration cleaning",
        "stoicism life lessons",
        "ancient civilizations secret",
        "weird science facts",
        "luxury tiny home design",
        "funny short comedy skit",
        "absurd nonsense joke shorts",
    ],
    "de": [
        "unglaubliche fakten geschichte",
        "psychologie fakten einfach erklaert",
        "geheimnisse der geschichte",
    ],
    "ja": [
        "雑学 ゆっくり解説",
        "驚きの事実 歴史",
        "心理学 豆知識",
    ],
    "vi": [
        "bí ẩn lịch sử sự thật",
        "câu chuyện drama hoạt hình",
        "kiến thức tâm lý học thú vị",
        "mẹo đồ gia dụng thông minh",
        "tiểu phẩm hài vô tri ngắn",
        "clip hài bựa ngắn",
    ],
    "es": [
        "datos curiosos historia",
        "psicologia hechos reales",
        "misterios sin resolver",
    ],
    "fr": [
        "faits incroyables histoire",
        "psychologie astuces",
    ],
}

_ANIMAL_COVER_QUERIES_BY_LANG: dict[str, list[str]] = {
    "en": [
        "funny short comedy skit",
        "absurd nonsense joke shorts",
        "relatable funny moment sketch",
        "hilarious dog cat meme parody",
    ],
    "vi": [
        "tiểu phẩm hài vô tri ngắn",
        "clip hài bựa ngắn",
        "tình huống hài hước meme",
    ],
    "ja": [
        "おもしろ コント ショート",
        "シュール ネタ ショート",
    ],
    "de": [
        "lustige sketche kurz",
    ],
    "es": [
        "sketch comedia absurda",
    ],
    "fr": [
        "sketch drole court",
    ],
}

YOUTUBE_SEARCH_URL = "https://www.googleapis.com/youtube/v3/search"
YOUTUBE_VIDEOS_URL = "https://www.googleapis.com/youtube/v3/videos"
YOUTUBE_CHANNELS_URL = "https://www.googleapis.com/youtube/v3/channels"
YOUTUBE_PLAYLIST_ITEMS_URL = "https://www.googleapis.com/youtube/v3/playlistItems"
GOOGLE_TRENDS_RSS_URL = "https://trends.google.com/trending/rss"

_ALLOWED_HOSTS = frozenset({"www.googleapis.com", "trends.google.com"})
_ISO8601_DURATION_RE = re.compile(r"^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$")
_CTRL_RE = re.compile(r"[\x00-\x1f\x7f-\x9f]+")
_HASHTAG_RE = re.compile(r"#[^\s#]+")
_NON_WORD_EDGE_RE = re.compile(r"^[\W_]+|[\W_]+$")
_STOP_WORDS = frozenset(
    {
        "the",
        "a",
        "an",
        "and",
        "or",
        "of",
        "in",
        "on",
        "to",
        "for",
        "with",
        "this",
        "that",
        "how",
        "why",
        "what",
        "you",
        "your",
        "is",
        "are",
        "from",
        "about",
        "most",
        "top",
        "shorts",
        "short",
        "video",
        "videos",
        "viral",
        "trending",
        "của",
        "và",
        "là",
        "cho",
        "với",
        "những",
        "các",
        "một",
        "tại",
    }
)

_EXCLUDED_PATTERNS = re.compile(
    r"(?:"
    r"official\s+music\s+video|official\s+mv|official\s+audio|vevo|lyric\s+video|"
    r"full\s+match|match\s+highlights|live\s+stream|livestream|press\s+conference|"
    r"breaking\s+news|live\s+news|street\s+interview|full\s+podcast|"
    r"gameplay\s+walkthrough|trực\s+tiếp|bóng\s+đá|thời\s+sự|ca\s+nhạc|official\s+trailer|"
    r"\bfancam\b|\bunboxing\s+live\b"
    r")",
    re.IGNORECASE,
)

_ANIMAL_COVER_PATTERNS = re.compile(
    r"(?:"
    r"comedy\s+skit|funny\s+skit|sketch|nonsense|absurd|hilarious|funny\s+fail|"
    r"funny\s+moment|pov\s+comedy|parody|\bmeme\b|\bprank\b|try\s+not\s+to\s+laugh|"
    r"hài\s*vô\s*tri|tiểu\s*phẩm\s*hài|hài\s*bựa|cười\s*xỉu|\btroll\b|\bbựa\b|"
    r"おもしろ|コント|シュール|lustige|comedia\s+absurda|sketch\s+drole"
    r")",
    re.IGNORECASE,
)

_ANIMATION_PATTERNS = re.compile(
    r"(?:"
    r"animation|animated|cartoon|comic|manhwa|anime\s+story|reddit\s+story|"
    r"horror\s+story|folklore|short\s+story|2d\s+story|puppet|"
    r"hoạt\s*hình|truyện\s*ngắn|kể\s*chuyện|drama|tổng\s*tài"
    r")",
    re.IGNORECASE,
)

_AI_KOL_PATTERNS = re.compile(
    r"(?:"
    r"review|skincare|beauty|fashion|outfit|makeup|haircare|gadget|product|"
    r"routine|health\s+tips|wellness|diet|weight\s+loss|anti[- ]aging|motivation|"
    r"advice|life\s+tips|ai\s+influencer|virtual\s+kol|speaking\s+avatar|"
    r"đánh\s*giá|mỹ\s*phẩm|thời\s*trang|mẹo\s*vặt|chăm\s*sóc|sản\s*phẩm"
    r")",
    re.IGNORECASE,
)

_FACELESS_PATTERNS = re.compile(
    r"(?:"
    r"history|mystery|facts|psychology|stoicism|science|finance|explained|"
    r"documentary|ancient|civilization|asmr|restoration|cleaning|timelapse|"
    r"architecture|garden|tiny\s+home|space|universe|animals|rescue|nature|"
    r"quotes|did\s+you\s+know|bí\s*ẩn|lịch\s*sử|sự\s*thật|kiến\s*thức|tâm\s*lý|"
    r"khoa\s*học|tài\s*chính|cải\s*tạo|雑学|解説|豆知識|fakten|geschichte"
    r")",
    re.IGNORECASE,
)

_SCAN_LOCK = threading.Lock()
_CURSOR_IDX = 0
_DAILY_SEARCH_WARN = 70
_LLM_ENRICH_MAX_ITEMS = 15


def clear_runtime_state() -> None:
    """Reset in-memory rotating query cursor (for tests)."""
    global _CURSOR_IDX
    _CURSOR_IDX = 0


def _assert_safe_url(url: str) -> str:
    parsed = urlsplit(str(url or "").strip())
    host = (parsed.hostname or "").lower().rstrip(".")
    if parsed.scheme != "https" or host not in _ALLOWED_HOSTS:
        raise StudioHttpError(502, f"Từ chối gọi URL ngoài danh sách cho phép: {host}", "UNTRUSTED_HOST")
    return str(url)


def _clean_text(value: Any, max_len: int = 300) -> str:
    text = _CTRL_RE.sub(" ", str(value or ""))
    return re.sub(r"\s+", " ", text).strip()[:max_len]


def _parse_iso8601_duration(raw: str) -> int:
    match = _ISO8601_DURATION_RE.match(str(raw or "").strip())
    if not match:
        return 0
    hours = int(match.group(1) or 0)
    minutes = int(match.group(2) or 0)
    seconds = int(float(match.group(3) or 0))
    return max(0, hours * 3600 + minutes * 60 + seconds)


def _parse_iso_epoch(raw: str) -> float:
    text = str(raw or "").strip()
    if not text:
        return 0.0
    try:
        dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.timestamp()
    except ValueError:
        return 0.0


def _classify_video_format(duration_sec: int) -> str:
    if duration_sec <= 65:
        return "short"
    if duration_sec >= 480:
        return "long"
    return "mid"


def _extract_fallback_key_phrase(title: str, tags: list[str] | None = None) -> str:
    no_tags = _HASHTAG_RE.sub(" ", str(title or ""))
    words: list[str] = []
    for tok in re.split(r"[\s|/:\u2014\u2013-]+", no_tags):
        cleaned = _NON_WORD_EDGE_RE.sub("", tok).lower()
        if not cleaned or len(cleaned) < 2 or cleaned in _STOP_WORDS:
            continue
        words.append(cleaned)
        if len(words) >= 4:
            break
    if not words and tags:
        for t in tags:
            ct = _clean_text(t, 40).lower()
            if ct and ct not in _STOP_WORDS:
                return ct
    return " ".join(words[:4]) or _clean_text(title, 48).lower()


def classify_ai_replicable(video_meta: dict[str, Any]) -> dict[str, Any]:
    """Deterministically score whether a YouTube video fits pure AI or AI-KOL production at $0."""
    title = _clean_text(video_meta.get("title"), 240)
    desc = _clean_text(video_meta.get("description_snippet"), 500)
    channel_title = _clean_text(video_meta.get("channel_title"), 120)
    tags = [str(t or "") for t in (video_meta.get("tags") or []) if str(t or "").strip()]
    cat_id = str(video_meta.get("category_id") or "").strip()
    combined = " ".join([title, desc[:240], channel_title, *tags[:10]])

    excl_match = _EXCLUDED_PATTERNS.search(combined)
    if excl_match:
        return {
            "ai_replicable_score": 12,
            "ai_format_tag": "excluded",
            "ai_exclude_reason": f"Khớp mẫu người thật / bản quyền ({excl_match.group(0)})",
            "suggested_mode": "flow",
        }
    if cat_id in {"10", "17", "25"} and not re.search(
        r"\b(ai|lofi|ambient|story|explained|history|documentary)\b", combined, re.IGNORECASE
    ):
        cat_names = {"10": "Âm nhạc/MV", "17": "Thể thao", "25": "Tin tức trực tiếp"}
        return {
            "ai_replicable_score": 18,
            "ai_format_tag": "excluded",
            "ai_exclude_reason": f"Danh mục {cat_names.get(cat_id, cat_id)} ít phù hợp làm lại bằng AI",
            "suggested_mode": "flow",
        }

    if _ANIMAL_COVER_PATTERNS.search(combined):
        return {
            "ai_replicable_score": 86,
            "ai_format_tag": "animal_cover",
            "ai_exclude_reason": "",
            "suggested_mode": "animal_cover",
        }
    if _ANIMATION_PATTERNS.search(combined):
        return {
            "ai_replicable_score": 88,
            "ai_format_tag": "ai_animation",
            "ai_exclude_reason": "",
            "suggested_mode": "puppet_2d",
        }
    if _FACELESS_PATTERNS.search(combined):
        return {
            "ai_replicable_score": 90,
            "ai_format_tag": "faceless_broll",
            "ai_exclude_reason": "",
            "suggested_mode": "flow",
        }
    if _AI_KOL_PATTERNS.search(combined):
        return {
            "ai_replicable_score": 80,
            "ai_format_tag": "ai_kol",
            "ai_exclude_reason": "",
            "suggested_mode": "ai_kol",
        }
    try:
        dur_sec = int(video_meta.get("duration_sec") or 0)
    except (TypeError, ValueError):
        dur_sec = 0
    if cat_id in {"23", "15"} or (cat_id == "24" and 0 < dur_sec <= 65):
        return {
            "ai_replicable_score": 78,
            "ai_format_tag": "animal_cover",
            "ai_exclude_reason": "",
            "suggested_mode": "animal_cover",
        }
    # Education (27), Science & Tech (28), Film & Animation (1) remain broadly AI-adaptable.
    if cat_id in {"1", "27", "28"}:
        return {
            "ai_replicable_score": 72,
            "ai_format_tag": "faceless_broll",
            "ai_exclude_reason": "",
            "suggested_mode": "flow",
        }
    return {
        "ai_replicable_score": 52,
        "ai_format_tag": "general",
        "ai_exclude_reason": "",
        "suggested_mode": "flow",
    }


def _resolve_youtube_auth() -> tuple[dict[str, str], dict[str, str], str]:
    """Use shared YouTube OAuth from Settings first, falling back to optional API Key."""
    store = social_store.load_store()
    yt = store.get("youtube") or {}
    channels = [c for c in (yt.get("channels") or []) if isinstance(c, dict) and c.get("id")]
    if channels:
        try:
            token = social_publishers.ensure_youtube_access_token(
                channel_id=str(channels[0]["id"])
            )
            if token:
                return {"Authorization": f"Bearer {token}"}, {}, "oauth"
        except Exception as exc:
            logger.debug(f"Shared YouTube OAuth unavailable for Radar, checking API key: {exc}")

    api_key = (
        str(yt.get("api_key") or "").strip()
        or os.environ.get("YOUTUBE_API_KEY", "").strip()
    )
    if api_key:
        return {}, {"key": api_key}, "api_key"

    raise StudioHttpError(
        400,
        "Chưa kết nối YouTube trong Cài đặt -> Đăng tải (hoặc chưa nhập YouTube API Key)",
        "YOUTUBE_NOT_CONNECTED",
    )


def get_auth_status_summary() -> dict[str, Any]:
    """Return non-secret auth status for Radar UI."""
    store = social_store.load_store()
    yt = store.get("youtube") or {}
    channels = [c for c in (yt.get("channels") or []) if isinstance(c, dict) and c.get("id")]
    has_key = bool(str(yt.get("api_key") or "").strip() or os.environ.get("YOUTUBE_API_KEY", "").strip())
    mode = "oauth" if channels else ("api_key" if has_key else "none")
    return {
        "configured": mode != "none",
        "mode": mode,
        "channel_count": len(channels),
        "has_api_key": has_key,
    }


def _quota_key_today() -> str:
    return f"quota_{datetime.now(timezone.utc).strftime('%Y-%m-%d')}"


def _read_today_quota() -> dict[str, Any]:
    today_key = _quota_key_today()
    raw = db.kv_get("radar", today_key)
    if not isinstance(raw, dict):
        return {"date": today_key.removeprefix("quota_"), "units_used": 0, "search_calls": 0, "daily_limit": 10000}
    return {
        "date": today_key.removeprefix("quota_"),
        "units_used": int(raw.get("units_used") or 0),
        "search_calls": int(raw.get("search_calls") or 0),
        "daily_limit": 10000,
    }


def _add_quota_usage(*, units: int, search_calls: int = 0) -> dict[str, Any]:
    today_key = _quota_key_today()
    cur = _read_today_quota()
    cur["units_used"] = int(cur["units_used"]) + max(0, int(units))
    cur["search_calls"] = int(cur["search_calls"]) + max(0, int(search_calls))
    db.kv_set("radar", today_key, cur)
    return cur


def _fetch_google_trends_rss(regions: list[str]) -> list[dict[str, str]]:
    """Fetch public Google Trends daily RSS topics at 0 YouTube quota cost."""
    trends: list[dict[str, str]] = []
    seen_titles: set[tuple[str, str]] = set()
    url = _assert_safe_url(GOOGLE_TRENDS_RSS_URL)
    for region in regions:
        try:
            resp = requests.get(
                url,
                params={"geo": region},
                headers={"User-Agent": "Mozilla/5.0 MPPMP-Radar/1.0"},
                timeout=8,
                allow_redirects=False,
            )
            if resp.status_code != 200 or not resp.text:
                continue
            root = ET.fromstring(resp.text)
            count = 0
            for item in root.findall(".//item"):
                title_el = item.find("title")
                traffic_el = item.find("{https://trends.google.com/trending/rss}approx_traffic")
                title = _clean_text(title_el.text if title_el is not None else "", 80)
                if not title or (region, title.lower()) in seen_titles:
                    continue
                seen_titles.add((region, title.lower()))
                trends.append(
                    {
                        "region": region,
                        "keyword": title,
                        "traffic": _clean_text(traffic_el.text if traffic_el is not None else "", 24),
                    }
                )
                count += 1
                if count >= 6:
                    break
        except Exception as exc:
            logger.debug(f"Google Trends RSS skipped for {region}: {exc}")
    if trends:
        db.kv_set("radar", "latest_trends", trends[:50])
    return trends[:50]


def _yt_get(
    url: str,
    *,
    params: dict[str, Any],
    headers: dict[str, str],
    auth_params: dict[str, str],
) -> dict[str, Any]:
    safe_url = _assert_safe_url(url)
    merged_params = {**params, **auth_params}
    resp = requests.get(
        safe_url,
        params=merged_params,
        headers=headers,
        timeout=20,
        allow_redirects=False,
    )
    if resp.status_code != 200:
        msg = social_publishers._extract_error_message(resp)
        raise StudioHttpError(
            502 if resp.status_code >= 500 else 400,
            f"YouTube Radar API lỗi ({resp.status_code}): {msg}",
            "YOUTUBE_RADAR_API_ERROR",
        )
    data = resp.json()
    return data if isinstance(data, dict) else {}


def _llm_enrich_candidates(candidates: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    """Batch-enrich top candidate videos with Vietnamese titles, key phrases, and AI suitability."""
    if not candidates:
        return {}
    compact_rows = [
        {
            "id": c["video_id"],
            "region": c["region"],
            "fmt": c["format"],
            "title": c["title"][:120],
            "desc": c["description_snippet"][:180],
        }
        for c in candidates[:_LLM_ENRICH_MAX_ITEMS]
    ]
    prompt = "\n".join(
        [
            "Classify these YouTube videos for an AI video / AI-KOL creator (faceless AI, AI animation, single AI KOL talking-head, or 'animal_cover' for short funny/nonsense human comedy skits/jokes/pranks/memes that can be remade starring dogs/cats; live sports/news or music videos must be 'excluded').",
            "Return ONLY a JSON array matching each input id:",
            '[{"id":"...","title_vi":"short Vietnamese translation","key_phrase":"2-5 word core viral topic","ai_format_tag":"faceless_broll|ai_animation|ai_kol|animal_cover|excluded","ai_replicable_score":0-100,"hook_angle_vi":"1 short Vietnamese sentence explaining how to remake with AI"}]',
            json.dumps(compact_rows, ensure_ascii=False),
        ]
    )
    try:
        raw = str(llm_service._generate_response(prompt) or "").strip()
    except Exception as exc:
        logger.debug(f"Radar LLM enrich skipped (fallback to rule-based): {exc}")
        return {}

    if "```" in raw:
        m = re.search(r"```(?:json)?\s*([\s\S]*?)```", raw)
        if m:
            raw = m.group(1).strip()
    start = raw.find("[")
    end = raw.rfind("]")
    if start < 0 or end <= start:
        return {}
    try:
        parsed = json.loads(raw[start : end + 1])
    except (ValueError, TypeError):
        return {}
    if not isinstance(parsed, list):
        return {}

    enriched: dict[str, dict[str, Any]] = {}
    for item in parsed:
        if not isinstance(item, dict):
            continue
        vid = str(item.get("id") or "").strip()
        if not vid:
            continue
        tag = str(item.get("ai_format_tag") or "").strip().lower()
        if tag not in {"faceless_broll", "ai_animation", "ai_kol", "animal_cover", "excluded", "general"}:
            tag = "general"
        try:
            score = max(0, min(100, int(item.get("ai_replicable_score") or 50)))
        except (TypeError, ValueError):
            score = 50
        enriched[vid] = {
            "title_vi": _clean_text(item.get("title_vi"), 180),
            "key_phrase": _clean_text(item.get("key_phrase"), 80).lower(),
            "ai_format_tag": tag,
            "ai_replicable_score": score,
            "hook_angle_vi": _clean_text(item.get("hook_angle_vi"), 240),
        }
    return enriched


def _compute_viral_score(
    *,
    views: int,
    views_per_hour: float,
    breakout_ratio: float,
    outlier_score: float,
    channel_subs: int,
    channel_age_days: int,
    region: str,
    ai_replicable_score: int,
) -> float:
    vel_term = math.log10(max(1.0, views_per_hour) + 1.0) * 18.0
    breakout_term = min(35.0, breakout_ratio * 2.4)
    outlier_term = min(20.0, outlier_score * 2.0)
    small_bonus = 14.0 if 0 < channel_subs <= 50_000 else (7.0 if channel_subs <= 200_000 else 0.0)
    young_bonus = 10.0 if 0 < channel_age_days <= 180 else 0.0
    rpm_mult = RPM_WEIGHTS.get(region, 0.90)
    ai_mult = max(0.25, min(1.0, ai_replicable_score / 100.0))
    view_floor = 0.35 if views < 1000 else 1.0
    raw_score = (vel_term + breakout_term + outlier_term + small_bonus + young_bonus) * rpm_mult * ai_mult * view_floor
    return round(raw_score, 2)


def _normalize_regions(raw_regions: list[str] | None) -> list[str]:
    if not raw_regions:
        return list(DEFAULT_REGIONS)
    out: list[str] = []
    seen: set[str] = set()
    for r in raw_regions:
        code = str(r or "").strip().upper()
        if code in ALL_VALID_REGIONS and code not in seen:
            seen.add(code)
            out.append(code)
    return out or list(DEFAULT_REGIONS)


def scan_youtube_viral(
    *,
    regions: list[str] | None = None,
    format_filter: str = "all",
    keywords: list[str] | None = None,
    niche: str = "",
    days: int = 14,
    include_trends: bool = True,
    include_most_popular: bool = True,
    include_watched_channels: bool = True,
    max_search_calls: int = 4,
    use_llm: bool = True,
) -> dict[str, Any]:
    """Scan high-payout YouTube regions + Vietnam via quota-smart batching & persist snapshots."""
    global _CURSOR_IDX

    with _SCAN_LOCK:
        target_regions = _normalize_regions(regions)
        fmt = str(format_filter or "all").strip().lower()
        if fmt not in {"all", "short", "long"}:
            fmt = "all"
        clean_niche = str(niche or "").strip().lower()
        lookback_days = max(1, min(30, int(days or 14)))
        search_budget = max(0, min(10, int(max_search_calls if max_search_calls is not None else 4)))
        custom_queries = [_clean_text(k, 80) for k in (keywords or []) if _clean_text(k, 80)]

        headers, auth_params, auth_mode = _resolve_youtube_auth()
        quota_before = _read_today_quota()
        remaining_search_guard = max(0, _DAILY_SEARCH_WARN - int(quota_before["search_calls"]))
        search_budget = min(search_budget, remaining_search_guard)

        trends: list[dict[str, str]] = (
            _fetch_google_trends_rss(target_regions) if include_trends else []
        )

        discovered: dict[str, dict[str, str]] = {}
        units_spent = 0
        search_calls_spent = 0
        warnings: list[str] = []
        now = time.time()
        published_after_iso = datetime.fromtimestamp(
            now - lookback_days * 86400, tz=timezone.utc
        ).strftime("%Y-%m-%dT%H:%M:%SZ")

        def _add_candidate(vid: str, region: str, source_kind: str) -> None:
            clean_vid = str(vid or "").strip()
            if clean_vid and clean_vid not in discovered:
                discovered[clean_vid] = {"region": region, "source_kind": source_kind}

        # 1. Watchlist channels first (1 unit / channel, zero search cost)
        if include_watched_channels:
            with db.connect_db(write=False) as conn:
                watched_rows = conn.execute(
                    """
                    SELECT channel_id, country, uploads_playlist_id
                    FROM radar_channels
                    WHERE watched = 1 AND uploads_playlist_id != ''
                    ORDER BY last_checked_at ASC
                    LIMIT 12
                    """
                ).fetchall()
            checked_channel_ids: list[str] = []
            for row in watched_rows:
                try:
                    pl_res = _yt_get(
                        YOUTUBE_PLAYLIST_ITEMS_URL,
                        params={
                            "part": "contentDetails",
                            "playlistId": str(row["uploads_playlist_id"]),
                            "maxResults": 10,
                        },
                        headers=headers,
                        auth_params=auth_params,
                    )
                    units_spent += 1
                    checked_channel_ids.append(str(row["channel_id"]))
                    c_region = str(row["country"] or target_regions[0]).upper()
                    if c_region not in ALL_VALID_REGIONS:
                        c_region = target_regions[0]
                    for item in pl_res.get("items") or []:
                        vid = str((item.get("contentDetails") or {}).get("videoId") or "")
                        _add_candidate(vid, c_region, "watched_channel")
                except StudioHttpError as exc:
                    warnings.append(exc.message)
                    break
            if checked_channel_ids:
                with db.connect_db(write=True) as conn:
                    conn.executemany(
                        "UPDATE radar_channels SET last_checked_at = ? WHERE channel_id = ?",
                        [(now, cid) for cid in checked_channel_ids],
                    )

        # 2. Region Trending baseline (1 unit / region)
        if include_most_popular:
            for region in target_regions:
                try:
                    mp_res = _yt_get(
                        YOUTUBE_VIDEOS_URL,
                        params={
                            "part": "snippet,contentDetails,statistics",
                            "chart": "mostPopular",
                            "regionCode": region,
                            "maxResults": 25,
                        },
                        headers=headers,
                        auth_params=auth_params,
                    )
                    units_spent += 1
                    for item in mp_res.get("items") or []:
                        vid = str(item.get("id") or "")
                        _add_candidate(vid, region, "most_popular")
                except StudioHttpError as exc:
                    warnings.append(f"{region}: {exc.message}")

        # 3. Quota-capped search.list across rotated AI-friendly & trend queries (100 units / call)
        search_tasks: list[tuple[str, str, str]] = []
        if custom_queries:
            for q in custom_queries:
                for region in target_regions:
                    search_tasks.append((region, q, "keyword_search"))
        else:
            trend_by_region: dict[str, list[str]] = {}
            for tr in trends:
                trend_by_region.setdefault(tr["region"], []).append(tr["keyword"])
            for region in target_regions:
                lang = _REGION_LANG.get(region, "en")
                if clean_niche == "animal_cover":
                    pool = list(
                        _ANIMAL_COVER_QUERIES_BY_LANG.get(
                            lang, _ANIMAL_COVER_QUERIES_BY_LANG["en"]
                        )
                    )
                    src_tag = "animal_cover_discovery"
                else:
                    pool = list(_CURATED_QUERIES_BY_LANG.get(lang, _CURATED_QUERIES_BY_LANG["en"]))
                    if trend_by_region.get(region):
                        pool.insert(1, trend_by_region[region][0])
                    src_tag = "ai_discovery"
                q = pool[_CURSOR_IDX % len(pool)]
                search_tasks.append((region, q, src_tag))
            _CURSOR_IDX += 1

        for region, query_str, src_kind in search_tasks[:search_budget]:
            s_params: dict[str, Any] = {
                "part": "id",
                "type": "video",
                "q": query_str,
                "regionCode": region,
                "relevanceLanguage": _REGION_LANG.get(region, "en"),
                "publishedAfter": published_after_iso,
                "order": "viewCount",
                "maxResults": 25,
            }
            if fmt in {"short", "long"}:
                s_params["videoDuration"] = fmt
            elif clean_niche == "animal_cover":
                s_params["videoDuration"] = "short"
            try:
                s_res = _yt_get(
                    YOUTUBE_SEARCH_URL,
                    params=s_params,
                    headers=headers,
                    auth_params=auth_params,
                )
                units_spent += 100
                search_calls_spent += 1
                for item in s_res.get("items") or []:
                    vid = str((item.get("id") or {}).get("videoId") or "")
                    _add_candidate(vid, region, src_kind)
            except StudioHttpError as exc:
                warnings.append(f"search({region}): {exc.message}")
                break

        # 4. Hydrate video metadata + channel stats in batches of 50 (1 unit/batch)
        video_items: list[dict[str, Any]] = []
        vid_ids = list(discovered.keys())[:200]
        for idx in range(0, len(vid_ids), 50):
            batch = vid_ids[idx : idx + 50]
            try:
                v_res = _yt_get(
                    YOUTUBE_VIDEOS_URL,
                    params={
                        "part": "snippet,contentDetails,statistics",
                        "id": ",".join(batch),
                    },
                    headers=headers,
                    auth_params=auth_params,
                )
                units_spent += 1
                video_items.extend(v_res.get("items") or [])
            except StudioHttpError as exc:
                warnings.append(exc.message)
                break

        channel_ids = list(
            {
                str((item.get("snippet") or {}).get("channelId") or "").strip()
                for item in video_items
                if (item.get("snippet") or {}).get("channelId")
            }
        )
        channels_by_id: dict[str, dict[str, Any]] = {}
        for idx in range(0, len(channel_ids), 50):
            batch = channel_ids[idx : idx + 50]
            try:
                c_res = _yt_get(
                    YOUTUBE_CHANNELS_URL,
                    params={
                        "part": "snippet,statistics,contentDetails",
                        "id": ",".join(batch),
                    },
                    headers=headers,
                    auth_params=auth_params,
                )
                units_spent += 1
                for ch in c_res.get("items") or []:
                    cid = str(ch.get("id") or "").strip()
                    if cid:
                        channels_by_id[cid] = ch
            except StudioHttpError as exc:
                warnings.append(exc.message)
                break

        # Load prior snapshots for 24h delta + existing channel medians
        snap_baseline: dict[str, int] = {}
        if vid_ids:
            with db.connect_db(write=False) as conn:
                placeholders = ",".join("?" for _ in vid_ids)
                snap_rows = conn.execute(
                    f"""
                    SELECT video_id, views, captured_at
                    FROM radar_snapshots
                    WHERE video_id IN ({placeholders}) AND captured_at >= ?
                    ORDER BY captured_at ASC
                    """,
                    (*vid_ids, now - 36 * 3600),
                ).fetchall()
                for sr in snap_rows:
                    svid = str(sr["video_id"])
                    if svid not in snap_baseline and (now - float(sr["captured_at"])) >= 1800:
                        snap_baseline[svid] = int(sr["views"] or 0)

        prepared: list[dict[str, Any]] = []
        channel_upserts: list[dict[str, Any]] = []
        seen_ch_upsert: set[str] = set()

        for v in video_items:
            vid = str(v.get("id") or "").strip()
            if not vid:
                continue
            snip = v.get("snippet") or {}
            cdet = v.get("contentDetails") or {}
            stats = v.get("statistics") or {}
            ch_id = str(snip.get("channelId") or "").strip()
            ch_obj = channels_by_id.get(ch_id) or {}
            ch_snip = ch_obj.get("snippet") or {}
            ch_stats = ch_obj.get("statistics") or {}
            ch_rel = (ch_obj.get("contentDetails") or {}).get("relatedPlaylists") or {}

            duration_sec = _parse_iso8601_duration(str(cdet.get("duration") or ""))
            v_fmt = _classify_video_format(duration_sec)
            if fmt in {"short", "long"} and v_fmt != fmt:
                continue

            views = max(0, int(stats.get("viewCount") or 0))
            likes = max(0, int(stats.get("likeCount") or 0))
            comments = max(0, int(stats.get("commentCount") or 0))
            pub_iso = str(snip.get("publishedAt") or "")
            pub_epoch = _parse_iso_epoch(pub_iso)
            age_hours = max(1.0, (now - pub_epoch) / 3600.0) if pub_epoch > 0 else 48.0

            ch_subs = max(0, int(ch_stats.get("subscriberCount") or 0))
            ch_total_views = max(0, int(ch_stats.get("viewCount") or 0))
            ch_video_count = max(1, int(ch_stats.get("videoCount") or 1))
            ch_pub_iso = str(ch_snip.get("publishedAt") or "")
            ch_pub_epoch = _parse_iso_epoch(ch_pub_iso)
            ch_age_days = max(1, int((now - ch_pub_epoch) // 86400)) if ch_pub_epoch > 0 else 365
            ch_avg_views = max(500.0, ch_total_views / float(ch_video_count))

            meta = discovered.get(vid, {})
            region = str(meta.get("region") or ch_snip.get("country") or target_regions[0]).upper()
            if region not in ALL_VALID_REGIONS:
                region = target_regions[0]

            thumbs = snip.get("thumbnails") or {}
            raw_thumb = str(
                (thumbs.get("medium") or thumbs.get("high") or thumbs.get("default") or {}).get("url")
                or ""
            ).strip()
            thumb_url = (
                raw_thumb
                if raw_thumb.startswith("https://")
                else f"https://i.ytimg.com/vi/{vid}/mqdefault.jpg"
            )
            title = _clean_text(snip.get("title"), 220)
            desc = _clean_text(snip.get("description"), 500)
            tags = [str(t or "")[:40] for t in (snip.get("tags") or [])[:15] if str(t or "").strip()]
            cat_id = str(snip.get("categoryId") or "").strip()

            cls_info = classify_ai_replicable(
                {
                    "title": title,
                    "description_snippet": desc,
                    "channel_title": str(snip.get("channelTitle") or ""),
                    "tags": tags,
                    "category_id": cat_id,
                    "duration_sec": duration_sec,
                }
            )
            views_per_hour = round(views / age_hours, 1)
            breakout_ratio = round(views / float(max(100, ch_subs)), 2)
            outlier_score = round(views / ch_avg_views, 2)
            delta_24h = max(0, views - snap_baseline[vid]) if vid in snap_baseline else 0

            prepared.append(
                {
                    "video_id": vid,
                    "channel_id": ch_id,
                    "channel_title": _clean_text(snip.get("channelTitle") or ch_snip.get("title"), 120),
                    "channel_subs": ch_subs,
                    "channel_age_days": ch_age_days,
                    "region": region,
                    "format": v_fmt,
                    "title": title,
                    "title_vi": title if region == "VN" else "",
                    "description_snippet": desc,
                    "tags_json": json.dumps(tags, ensure_ascii=False),
                    "category_id": cat_id,
                    "thumbnail_url": thumb_url,
                    "published_at": pub_iso,
                    "duration_sec": duration_sec,
                    "views": views,
                    "likes": likes,
                    "comments": comments,
                    "views_per_hour": views_per_hour,
                    "delta_views_24h": delta_24h,
                    "breakout_ratio": breakout_ratio,
                    "outlier_score": outlier_score,
                    "ai_replicable_score": cls_info["ai_replicable_score"],
                    "ai_format_tag": cls_info["ai_format_tag"],
                    "ai_exclude_reason": cls_info["ai_exclude_reason"],
                    "suggested_mode": cls_info["suggested_mode"],
                    "key_phrase": _extract_fallback_key_phrase(title, tags),
                    "hook_angle_vi": "",
                    "source_kind": str(meta.get("source_kind") or "search"),
                    "uploads_playlist_id": str(ch_rel.get("uploads") or "").strip(),
                    "ch_country": str(ch_snip.get("country") or region).upper()[:8],
                    "ch_video_count": ch_video_count,
                    "ch_pub_iso": ch_pub_iso,
                    "ch_avg_views": ch_avg_views,
                }
            )

        # 5. LLM enrichment on top non-excluded candidates
        if use_llm and prepared:
            non_excluded = sorted(
                [p for p in prepared if p["ai_format_tag"] != "excluded"],
                key=lambda x: -(x["views_per_hour"] * max(1.0, x["breakout_ratio"])),
            )
            llm_map = _llm_enrich_candidates(non_excluded)
            for row in prepared:
                upd = llm_map.get(row["video_id"])
                if not upd:
                    continue
                if upd["title_vi"]:
                    row["title_vi"] = upd["title_vi"]
                if upd["key_phrase"]:
                    row["key_phrase"] = upd["key_phrase"]
                row["ai_format_tag"] = upd["ai_format_tag"]
                row["ai_replicable_score"] = upd["ai_replicable_score"]
                if upd["hook_angle_vi"]:
                    row["hook_angle_vi"] = upd["hook_angle_vi"]
                if row["ai_format_tag"] == "ai_animation":
                    row["suggested_mode"] = "puppet_2d"
                elif row["ai_format_tag"] == "ai_kol":
                    row["suggested_mode"] = "ai_kol"
                elif row["ai_format_tag"] == "animal_cover":
                    row["suggested_mode"] = "animal_cover"

        # 6. Compute final viral_score and persist to SQLite
        for row in prepared:
            row["viral_score"] = _compute_viral_score(
                views=row["views"],
                views_per_hour=row["views_per_hour"],
                breakout_ratio=row["breakout_ratio"],
                outlier_score=row["outlier_score"],
                channel_subs=row["channel_subs"],
                channel_age_days=row["channel_age_days"],
                region=row["region"],
                ai_replicable_score=row["ai_replicable_score"],
            )
            is_breakout_ch = (
                row["channel_id"]
                and row["uploads_playlist_id"]
                and row["channel_id"] not in seen_ch_upsert
                and row["channel_subs"] <= 100_000
                and row["breakout_ratio"] >= 2.5
                and row["ai_replicable_score"] >= 55
            )
            if is_breakout_ch:
                seen_ch_upsert.add(row["channel_id"])
                channel_upserts.append(row)

        with db.connect_db(write=True) as conn:
            for row in prepared:
                conn.execute(
                    """
                    INSERT INTO radar_videos (
                        video_id, channel_id, channel_title, channel_subs, channel_age_days,
                        region, format, title, title_vi, description_snippet, tags_json, category_id,
                        thumbnail_url, published_at, duration_sec, views, likes, comments,
                        views_per_hour, delta_views_24h, breakout_ratio, outlier_score, viral_score,
                        ai_replicable_score, ai_format_tag, ai_exclude_reason, suggested_mode,
                        key_phrase, hook_angle_vi, source_kind, first_seen_at, last_seen_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(video_id) DO UPDATE SET
                        channel_subs = excluded.channel_subs,
                        views = excluded.views,
                        likes = excluded.likes,
                        comments = excluded.comments,
                        views_per_hour = excluded.views_per_hour,
                        delta_views_24h = CASE WHEN excluded.delta_views_24h > 0 THEN excluded.delta_views_24h ELSE radar_videos.delta_views_24h END,
                        breakout_ratio = excluded.breakout_ratio,
                        outlier_score = excluded.outlier_score,
                        viral_score = excluded.viral_score,
                        title_vi = CASE WHEN excluded.title_vi != '' THEN excluded.title_vi ELSE radar_videos.title_vi END,
                        ai_replicable_score = excluded.ai_replicable_score,
                        ai_format_tag = excluded.ai_format_tag,
                        ai_exclude_reason = excluded.ai_exclude_reason,
                        suggested_mode = excluded.suggested_mode,
                        key_phrase = CASE WHEN excluded.key_phrase != '' THEN excluded.key_phrase ELSE radar_videos.key_phrase END,
                        hook_angle_vi = CASE WHEN excluded.hook_angle_vi != '' THEN excluded.hook_angle_vi ELSE radar_videos.hook_angle_vi END,
                        last_seen_at = excluded.last_seen_at
                    """,
                    (
                        row["video_id"],
                        row["channel_id"],
                        row["channel_title"],
                        row["channel_subs"],
                        row["channel_age_days"],
                        row["region"],
                        row["format"],
                        row["title"],
                        row["title_vi"],
                        row["description_snippet"],
                        row["tags_json"],
                        row["category_id"],
                        row["thumbnail_url"],
                        row["published_at"],
                        row["duration_sec"],
                        row["views"],
                        row["likes"],
                        row["comments"],
                        row["views_per_hour"],
                        row["delta_views_24h"],
                        row["breakout_ratio"],
                        row["outlier_score"],
                        row["viral_score"],
                        row["ai_replicable_score"],
                        row["ai_format_tag"],
                        row["ai_exclude_reason"],
                        row["suggested_mode"],
                        row["key_phrase"],
                        row["hook_angle_vi"],
                        row["source_kind"],
                        now,
                        now,
                    ),
                )
                conn.execute(
                    "INSERT INTO radar_snapshots (video_id, captured_at, views, likes, comments) VALUES (?, ?, ?, ?, ?)",
                    (row["video_id"], now, row["views"], row["likes"], row["comments"]),
                )
            for crow in channel_upserts:
                conn.execute(
                    """
                    INSERT INTO radar_channels (
                        channel_id, title, country, subscribers, video_count, published_at,
                        uploads_playlist_id, median_views, ai_style, watched, last_checked_at, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
                    ON CONFLICT(channel_id) DO UPDATE SET
                        subscribers = excluded.subscribers,
                        video_count = excluded.video_count,
                        uploads_playlist_id = excluded.uploads_playlist_id,
                        median_views = excluded.median_views,
                        ai_style = excluded.ai_style
                    """,
                    (
                        crow["channel_id"],
                        crow["channel_title"],
                        crow["ch_country"],
                        crow["channel_subs"],
                        crow["ch_video_count"],
                        crow["ch_pub_iso"],
                        crow["uploads_playlist_id"],
                        crow["ch_avg_views"],
                        crow["ai_format_tag"],
                        now,
                        now,
                    ),
                )

        quota_after = _add_quota_usage(units=units_spent, search_calls=search_calls_spent)
        db.kv_set("radar", "last_scan_at", {"ts": now, "auth_mode": auth_mode, "regions": target_regions})

        listed = list_viral_radar(format_filter=fmt)
        return {
            **listed,
            "scan_summary": {
                "scanned_videos": len(prepared),
                "ai_ready_count": sum(1 for r in prepared if r["ai_replicable_score"] >= 55),
                "new_watched_channels": len(channel_upserts),
                "units_spent": units_spent,
                "search_calls_spent": search_calls_spent,
                "trends_count": len(trends),
                "auth_mode": auth_mode,
                "warnings": warnings[:5],
            },
            "quota": quota_after,
        }


def _row_to_video_dict(row: Any, watched_set: set[str]) -> dict[str, Any]:
    tags: list[str] = []
    try:
        parsed_tags = json.loads(str(row["tags_json"] or "[]"))
        if isinstance(parsed_tags, list):
            tags = [str(t) for t in parsed_tags[:12]]
    except ValueError:
        tags = []
    vid = str(row["video_id"])
    ch_id = str(row["channel_id"] or "")
    return {
        "video_id": vid,
        "url": f"https://www.youtube.com/watch?v={vid}",
        "channel_id": ch_id,
        "channel_title": str(row["channel_title"] or ""),
        "channel_subs": int(row["channel_subs"] or 0),
        "channel_age_days": int(row["channel_age_days"] or 0),
        "channel_watched": ch_id in watched_set,
        "region": str(row["region"] or "US"),
        "format": str(row["format"] or "long"),
        "title": str(row["title"] or ""),
        "title_vi": str(row["title_vi"] or ""),
        "thumbnail_url": str(row["thumbnail_url"] or ""),
        "published_at": str(row["published_at"] or ""),
        "duration_sec": int(row["duration_sec"] or 0),
        "views": int(row["views"] or 0),
        "likes": int(row["likes"] or 0),
        "comments": int(row["comments"] or 0),
        "views_per_hour": float(row["views_per_hour"] or 0.0),
        "delta_views_24h": int(row["delta_views_24h"] or 0),
        "breakout_ratio": float(row["breakout_ratio"] or 0.0),
        "outlier_score": float(row["outlier_score"] or 0.0),
        "viral_score": float(row["viral_score"] or 0.0),
        "ai_replicable_score": int(row["ai_replicable_score"] or 0),
        "ai_format_tag": str(row["ai_format_tag"] or "general"),
        "ai_exclude_reason": str(row["ai_exclude_reason"] or ""),
        "suggested_mode": str(row["suggested_mode"] or "flow"),
        "key_phrase": str(row["key_phrase"] or ""),
        "hook_angle_vi": str(row["hook_angle_vi"] or ""),
        "tags": tags,
        "source_kind": str(row["source_kind"] or ""),
        "last_seen_at": float(row["last_seen_at"] or 0.0),
    }


def aggregate_viral_keywords(videos: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Cluster high-performing videos into ranked viral keyword themes."""
    buckets: dict[str, dict[str, Any]] = {}
    for v in videos:
        kw = _clean_text(v.get("key_phrase"), 80).lower()
        if not kw:
            continue
        b = buckets.get(kw)
        if b is None:
            b = {
                "keyword": kw,
                "keyword_vi": _clean_text(v.get("title_vi"), 80),
                "regions": [],
                "formats": [],
                "video_count": 0,
                "sum_breakout": 0.0,
                "sum_vph": 0.0,
                "max_views": 0,
                "max_viral_score": 0.0,
                "best_ai_format_tag": v["ai_format_tag"],
                "suggested_mode": v["suggested_mode"],
                "best_ai_score": int(v["ai_replicable_score"]),
                "sample_video_ids": [],
            }
            buckets[kw] = b
        b["video_count"] += 1
        if v["region"] not in b["regions"]:
            b["regions"].append(v["region"])
        if v["format"] not in b["formats"]:
            b["formats"].append(v["format"])
        b["sum_breakout"] += float(v["breakout_ratio"])
        b["sum_vph"] += float(v["views_per_hour"])
        b["max_views"] = max(b["max_views"], int(v["views"]))
        b["max_viral_score"] = max(b["max_viral_score"], float(v["viral_score"]))
        if int(v["ai_replicable_score"]) > b["best_ai_score"]:
            b["best_ai_score"] = int(v["ai_replicable_score"])
            b["best_ai_format_tag"] = v["ai_format_tag"]
            b["suggested_mode"] = v["suggested_mode"]
        if len(b["sample_video_ids"]) < 4:
            b["sample_video_ids"].append(v["video_id"])

    out: list[dict[str, Any]] = []
    for b in buckets.values():
        cnt = max(1, b["video_count"])
        cluster_score = round(b["max_viral_score"] + min(25.0, (cnt - 1) * 8.0), 2)
        out.append(
            {
                "keyword": b["keyword"],
                "keyword_vi": b["keyword_vi"],
                "regions": b["regions"],
                "formats": b["formats"],
                "video_count": cnt,
                "avg_breakout_ratio": round(b["sum_breakout"] / cnt, 2),
                "avg_views_per_hour": round(b["sum_vph"] / cnt, 1),
                "max_views": b["max_views"],
                "best_ai_format_tag": b["best_ai_format_tag"],
                "suggested_mode": b["suggested_mode"],
                "sample_video_ids": b["sample_video_ids"],
                "viral_score": cluster_score,
            }
        )
    out.sort(key=lambda item: (-item["viral_score"], -item["max_views"]))
    return out[:24]


def list_viral_radar(
    *,
    region: str = "all",
    format_filter: str = "all",
    ai_only: bool = True,
    ai_tag: str = "",
    min_breakout: float = 0.0,
    min_ai_score: int = 55,
    search: str = "",
    sort: str = "viral_score",
    limit: int = 60,
) -> dict[str, Any]:
    """Read filtered viral keywords, breakout videos, watched channels, and Trends from SQLite."""
    reg = str(region or "all").strip().upper()
    fmt = str(format_filter or "all").strip().lower()
    if fmt not in {"all", "short", "long", "mid"}:
        fmt = "all"
    lim = max(1, min(150, int(limit or 60)))
    sort_col = {
        "viral_score": "viral_score DESC",
        "breakout": "breakout_ratio DESC",
        "velocity": "views_per_hour DESC",
        "views": "views DESC",
    }.get(str(sort or "viral_score").strip().lower(), "viral_score DESC")

    clauses: list[str] = []
    params: list[Any] = []
    if reg == "TIER1":
        t1 = ("US", "GB", "AU", "CA", "DE", "JP")
        clauses.append(f"region IN ({','.join('?' for _ in t1)})")
        params.extend(t1)
    elif reg != "ALL" and reg in ALL_VALID_REGIONS:
        clauses.append("region = ?")
        params.append(reg)

    if fmt in {"short", "long", "mid"}:
        clauses.append("format = ?")
        params.append(fmt)

    clean_ai_tag = str(ai_tag or "").strip().lower()
    if clean_ai_tag in {"faceless_broll", "ai_animation", "ai_kol", "animal_cover", "general"}:
        clauses.append("ai_format_tag = ?")
        params.append(clean_ai_tag)
    elif ai_only:
        clauses.append("ai_format_tag != 'excluded' AND ai_replicable_score >= ?")
        params.append(int(min_ai_score))

    if min_breakout > 0:
        clauses.append("breakout_ratio >= ?")
        params.append(float(min_breakout))

    clean_q = _clean_text(search, 80).lower()
    if clean_q:
        like_pat = f"%{clean_q}%"
        clauses.append("(LOWER(title) LIKE ? OR LOWER(title_vi) LIKE ? OR LOWER(key_phrase) LIKE ? OR LOWER(channel_title) LIKE ?)")
        params.extend([like_pat, like_pat, like_pat, like_pat])

    where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""

    with db.connect_db(write=False) as conn:
        watched_rows = conn.execute(
            """
            SELECT channel_id, title, country, subscribers, ai_style, watched, last_checked_at
            FROM radar_channels
            WHERE watched = 1
            ORDER BY subscribers ASC, last_checked_at DESC
            LIMIT 40
            """
        ).fetchall()
        watched_set = {str(r["channel_id"]) for r in watched_rows}
        rows = conn.execute(
            f"""
            SELECT * FROM radar_videos
            {where_sql}
            ORDER BY {sort_col}, views_per_hour DESC
            LIMIT ?
            """,
            (*params, lim),
        ).fetchall()

    videos = [_row_to_video_dict(r, watched_set) for r in rows]
    keywords = aggregate_viral_keywords(videos)
    trends_raw = db.kv_get("radar", "latest_trends")
    trends = trends_raw if isinstance(trends_raw, list) else []
    last_meta = db.kv_get("radar", "last_scan_at")
    last_scan_at = float(last_meta.get("ts") or 0.0) if isinstance(last_meta, dict) else 0.0

    return {
        "keywords": keywords,
        "videos": videos,
        "trends": trends,
        "watched_channels": [
            {
                "channel_id": str(r["channel_id"]),
                "title": str(r["title"] or ""),
                "country": str(r["country"] or ""),
                "subscribers": int(r["subscribers"] or 0),
                "ai_style": str(r["ai_style"] or ""),
                "watched": bool(r["watched"]),
            }
            for r in watched_rows
        ],
        "quota": _read_today_quota(),
        "auth_status": get_auth_status_summary(),
        "last_scan_at": last_scan_at,
        "regions_available": list(HIGH_PAYOUT_REGIONS),
    }


def toggle_watched_channel(channel_id: str, *, watched: bool) -> dict[str, Any]:
    """Toggle whether a discovered breakout channel stays on the low-cost playlist watchlist."""
    cid = str(channel_id or "").strip()[:64]
    if not cid:
        raise StudioHttpError(400, "Thiếu channel_id", "INVALID_CHANNEL_ID")

    now = time.time()
    derived_uploads = f"UU{cid[2:]}" if cid.startswith("UC") else ""
    with db.connect_db(write=True) as conn:
        existing = conn.execute(
            "SELECT channel_id FROM radar_channels WHERE channel_id = ?",
            (cid,),
        ).fetchone()
        if existing is None:
            vrow = conn.execute(
                "SELECT channel_title, region, channel_subs, ai_format_tag FROM radar_videos WHERE channel_id = ? LIMIT 1",
                (cid,),
            ).fetchone()
            conn.execute(
                """
                INSERT INTO radar_channels (
                    channel_id, title, country, subscribers, uploads_playlist_id,
                    ai_style, watched, last_checked_at, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
                """,
                (
                    cid,
                    str(vrow["channel_title"]) if vrow else cid,
                    str(vrow["region"]) if vrow else "US",
                    int(vrow["channel_subs"]) if vrow else 0,
                    derived_uploads,
                    str(vrow["ai_format_tag"]) if vrow else "",
                    1 if watched else 0,
                    now,
                ),
            )
        else:
            conn.execute(
                """
                UPDATE radar_channels
                SET watched = ?,
                    uploads_playlist_id = CASE
                        WHEN uploads_playlist_id = '' THEN ?
                        ELSE uploads_playlist_id
                    END
                WHERE channel_id = ?
                """,
                (1 if watched else 0, derived_uploads, cid),
            )
    return {"channel_id": cid, "watched": bool(watched)}


def create_timeline_from_radar(
    video_id: str,
    *,
    project_id: str = "",
    mode: str = "",
) -> dict[str, Any]:
    """Create a pre-seeded Timeline in Studio from a viral YouTube Radar hit."""
    vid = str(video_id or "").strip()[:32]
    if not vid:
        raise StudioHttpError(400, "Thiếu video_id", "INVALID_VIDEO_ID")

    with db.connect_db(write=False) as conn:
        row = conn.execute("SELECT * FROM radar_videos WHERE video_id = ?", (vid,)).fetchone()
    if row is None:
        raise StudioHttpError(404, "Không tìm thấy video trong Radar", "RADAR_VIDEO_NOT_FOUND")

    proj_payload = project_store.list_projects_payload()
    pid = str(project_id or "").strip() or str(proj_payload["active_project_id"] or "default")
    proj = next((p for p in proj_payload["projects"] if p["id"] == pid), None)
    if proj is None:
        raise StudioHttpError(404, "Không tìm thấy dự án", "PROJECT_NOT_FOUND")

    v_fmt = str(row["format"] or "long")
    ai_tag = str(row["ai_format_tag"] or "faceless_broll")
    chosen_mode = str(mode or row["suggested_mode"] or "flow").strip().lower()
    is_animal_cover = chosen_mode == "animal_cover" or ai_tag == "animal_cover"
    aspect = "9:16" if (v_fmt == "short" or is_animal_cover) else "16:9"
    target_dur = (
        min(60, max(8, int(row["duration_sec"] or 15)))
        if is_animal_cover
        else (45 if v_fmt == "short" else 540)
    )
    flow_gen = (
        "muse2api_video"
        if is_animal_cover
        else (
            "puppet_2d"
            if chosen_mode == "puppet_2d"
            else str(proj.get("default_video_generator") or "manual")
        )
    )
    key_phrase = str(row["key_phrase"] or row["title"] or "Viral Key").strip()
    title_ref = str(row["title_vi"] or row["title"] or key_phrase).strip()
    hook_angle = str(row["hook_angle_vi"] or "").strip()
    format_hint = (
        "Cover động vật hài (thay người bằng chó/mèo, ưu tiên @Video1 trên Muse hoặc tách keyframe)"
        if is_animal_cover
        else (
            "AI KOL dẫn chuyện / review (chỉ dùng nhân vật AI KOL, giữ đồng nhất @ingredient)"
            if ai_tag == "ai_kol"
            else "Hoạt hình 2D đa giọng kể chuyện"
            if ai_tag == "ai_animation"
            else "Video AI Faceless B-roll + Voiceover (không lộ mặt người thật)"
        )
    )
    idea_lines = [
        f"Key viral: {key_phrase}",
        f"Tham chiếu YT ({row['region']} - {v_fmt} - {int(row['views'] or 0):,} view / {row['breakout_ratio']}x sub): {title_ref}",
        f"Hướng dựng AI: {format_hint}",
    ]
    if hook_angle:
        idea_lines.append(f"Góc triển khai đề xuất: {hook_angle}")
    idea_lines.append(f"Nguồn tham khảo: https://www.youtube.com/watch?v={vid}")

    tl_payload: dict[str, Any] = {
        "project_id": pid,
        "name": f"{'Cover' if is_animal_cover else 'Radar'} - {title_ref[:48]}",
        "aspect": aspect,
        "target_duration_sec": target_dur,
        "flow_generator": flow_gen,
        "flow_idea": "\n".join(idea_lines),
    }
    if is_animal_cover:
        rec_sec = min(10, max(5, int(row["duration_sec"] or 8)))
        tl_payload["animal_cover"] = {
            "enabled": True,
            "source_url": f"https://www.youtube.com/watch?v={vid}",
            "animal_subject": "golden retriever dog and orange tabby cat",
            "animal_style": "anthro_2legs",
            "audio_mode": "keep_original",
            "cover_mode": "auto",
        }
        tl_payload["flow_slots"] = [
            {
                "id": "flow_s01",
                "slot_index": 1,
                "title_vi": f"Cover S01 - {title_ref[:40]}",
                "recommended_flow_seconds": rec_sec,
                "flow_mode": "ingredients",
                "veo_prompt_en": (
                    f"Faithfully remake the exact comedic timing, framing, and absurd humor of '{key_phrase}' "
                    "replacing every human with expressive golden retriever dog and orange tabby cat performers."
                ),
            }
        ]
    tl = timeline_store.create_timeline(tl_payload)
    return {"timeline": tl, "project_id": pid}
