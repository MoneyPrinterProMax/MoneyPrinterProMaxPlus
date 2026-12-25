"""Official YouTube Data API v3 and Meta Graph API v26.0 Fanpage video publishers."""

from __future__ import annotations

import base64
import hashlib
import hmac
import re
import secrets
import threading
import time
from collections import OrderedDict
from concurrent.futures import Future, ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable
from urllib.parse import parse_qs, urlencode, urlsplit

import requests

from app.services import state as sm
from app.utils import utils
from studio.backend import r2_storage, social_store
from studio.backend.errors import StudioHttpError
from studio.backend.log_buffer import log_buffer

YOUTUBE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth"
YOUTUBE_TOKEN_URL = "https://oauth2.googleapis.com/token"
YOUTUBE_CHANNELS_URL = "https://www.googleapis.com/youtube/v3/channels"
YOUTUBE_PLAYLIST_ITEMS_URL = "https://www.googleapis.com/youtube/v3/playlistItems"
YOUTUBE_VIDEOS_URL = "https://www.googleapis.com/youtube/v3/videos"
YOUTUBE_COMMENT_THREADS_URL = "https://www.googleapis.com/youtube/v3/commentThreads"
YOUTUBE_ANALYTICS_URL = "https://youtubeanalytics.googleapis.com/v2/reports"
YOUTUBE_UPLOAD_URL = "https://www.googleapis.com/upload/youtube/v3/videos"
YOUTUBE_SCOPES = (
    "https://www.googleapis.com/auth/youtube.upload "
    "https://www.googleapis.com/auth/youtube.readonly "
    "https://www.googleapis.com/auth/yt-analytics.readonly "
    "https://www.googleapis.com/auth/youtube.force-ssl"
)
YOUTUBE_CHUNK_BYTES = 8 * 1024 * 1024

FB_GRAPH_VERSION = "v26.0"
FB_GRAPH_BASE = f"https://graph.facebook.com/{FB_GRAPH_VERSION}"
FB_GRAPH_VIDEO_BASE = f"https://graph-video.facebook.com/{FB_GRAPH_VERSION}"

MIN_SCHEDULE_LEAD_SEC = 15 * 60
MAX_SCHEDULE_HORIZON_SEC = 28 * 86400
_ANALYTICS_CACHE_TTL_SEC = 120.0
_ANALYTICS_MIN_REFRESH_AGE_SEC = 15.0
_TIER1_COUNTRY_CODES = frozenset({"US", "GB", "CA", "AU", "NZ"})
_FB_REEL_CORE_METRICS = (
    "blue_reels_play_count",
    "fb_reels_replay_count",
    "fb_reels_total_plays",
)
_FB_REEL_EXTENDED_METRICS = (
    "post_video_avg_time_watched",
    "total_video_avg_time_watched",
    "post_video_view_time",
    "total_video_view_total_time",
    "total_video_views",
)
VALID_REMOTE_STATUSES = ("scheduled", "published", "private", "removed")
_SAFE_TASK_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_SYNC_FORCE_COOLDOWN_SEC = 15.0
_SYNC_OVERDUE_TTL_SEC = 60.0
_SYNC_FUTURE_TTL_SEC = 300.0
_MAX_SYNC_CACHE_KEYS = 512
_ISO8601_DURATION_RE = re.compile(r"^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$")
_ALLOWED_SOCIAL_PERMALINK_DOMAINS = (
    "youtube.com",
    "youtu.be",
    "facebook.com",
    "fb.watch",
)
_CONTROL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f-\x9f]+")
_COMMENT_CONTROL_RE = re.compile(r"[\x00-\x08\x0b-\x1f\x7f-\x9f]+")
_WS_RE = re.compile(r"\s+")
_FIRST_COMMENT_MAX_LEN = 1000
_FIRST_COMMENT_MAX_ATTEMPTS = 3
_FIRST_COMMENT_RETRY_DELAYS_SEC: tuple[float, ...] = (1.5, 3.0)
_FB_COMMENT_RETRY_DELAYS_SEC: tuple[float, ...] = (2.0, 4.0)
_YOUTUBE_OAUTH_CALLBACK_PATH = "/api/studio/social/youtube/oauth/callback"

_OAUTH_FLOW_TTL_SECONDS = 600.0
_MAX_PENDING_FLOWS = 32
_RANGE_HEADER_RE = re.compile(r"bytes=\d+-(\d+)")

_pending_lock = threading.Lock()
_pending_yt_flows: dict[str, dict[str, Any]] = {}
_yt_token_lock = threading.Lock()
_analytics_lock = threading.Lock()
_analytics_cache: dict[tuple[str, int, int], tuple[float, dict[str, Any]]] = {}
_sync_lock = threading.Lock()
_last_task_sync_ts: OrderedDict[str, float] = OrderedDict()
_first_comment_lock = threading.Lock()
_active_first_comments: set[tuple[str, str]] = set()
_poller_lock = threading.Lock()
_poller_stop = threading.Event()
_poller_thread: threading.Thread | None = None

_publish_lock = threading.Lock()
_active_publishes: dict[str, Future[None]] = {}
_publish_executor = ThreadPoolExecutor(
    max_workers=2, thread_name_prefix="studio-social-publish"
)


def clear_analytics_cache() -> None:
    """Drop cached social analytics after account or default-page changes."""
    with _analytics_lock:
        _analytics_cache.clear()


def clear_runtime_state() -> None:
    """Clear in-memory pending OAuth flows, analytics cache, and publish trackers (for tests)."""
    from studio.backend import social_comments

    with _pending_lock:
        _pending_yt_flows.clear()
    with _publish_lock:
        _active_publishes.clear()
    with _sync_lock:
        _last_task_sync_ts.clear()
    with _first_comment_lock:
        _active_first_comments.clear()
    clear_analytics_cache()
    social_comments.clear_runtime_state()


def _assert_pinned_https_url(
    url: str, allowed_domains: tuple[str, ...], code: str = "UNTRUSTED_UPSTREAM_URL"
) -> str:
    clean = str(url or "").strip()
    parsed = urlsplit(clean)
    host = (parsed.hostname or "").lower().rstrip(".")
    if parsed.scheme != "https" or not host:
        raise StudioHttpError(502, "URL tải lên từ nền tảng không hợp lệ", code)
    if not any(host == d or host.endswith(f".{d}") for d in allowed_domains):
        raise StudioHttpError(
            502, f"Từ chối gửi token tới tên miền không nằm trong danh sách cho phép: {host}", code
        )
    return clean


def _fb_proof_params(token: str, app_secret: str) -> dict[str, str]:
    clean_secret = str(app_secret or "").strip()
    clean_tok = str(token or "").strip()
    if not clean_secret or not clean_tok:
        return {}
    proof = hmac.new(
        clean_secret.encode("utf-8"),
        clean_tok.encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    return {"appsecret_proof": proof}


def _sanitize_untrusted_label(value: Any, max_len: int = 120) -> str:
    text = _CONTROL_CHARS_RE.sub(" ", str(value or ""))
    text = _WS_RE.sub(" ", text).strip()
    return text[:max_len]


def sanitize_first_comment(value: Any) -> str:
    """Normalize a first-comment body, preserving newlines while capping length."""
    text = _COMMENT_CONTROL_RE.sub(" ", str(value or ""))
    return text.strip()[:_FIRST_COMMENT_MAX_LEN]


def _validate_youtube_redirect_uri(redirect_uri: str, *, extra_origin: str = "") -> str:
    clean_redirect = redirect_uri.strip()
    parsed = urlsplit(clean_redirect)
    if (
        parsed.scheme not in {"http", "https"}
        or not parsed.netloc
        or parsed.path != _YOUTUBE_OAUTH_CALLBACK_PATH
        or parsed.query
        or parsed.fragment
    ):
        raise StudioHttpError(
            400,
            f"Redirect URI phải có đường dẫn {_YOUTUBE_OAUTH_CALLBACK_PATH} và không chứa tham số",
            "INVALID_REDIRECT_URI",
        )
    host = (parsed.hostname or "").lower().strip("[]")
    if host in {"127.0.0.1", "localhost", "::1"}:
        return clean_redirect
    from studio.backend.server import _build_allowed_origins

    origin = f"{parsed.scheme}://{parsed.netloc}".rstrip("/").lower()
    allowed = {o.rstrip("/").lower() for o in _build_allowed_origins() if o and o != "*"}
    if extra_origin:
        allowed.add(extra_origin.rstrip("/").lower())
    if origin in allowed:
        return clean_redirect
    raise StudioHttpError(
        400,
        "Redirect URI không thuộc tên miền được phép của Studio",
        "INVALID_REDIRECT_URI",
    )


def parse_and_validate_scheduled_at(raw_value: str) -> tuple[str, int]:
    """Parse timezone-aware ISO-8601 scheduled_at and enforce [+15m, +28d] window."""
    raw = str(raw_value or "").strip()
    if not raw:
        raise StudioHttpError(400, "Thiếu thời gian hẹn giờ đăng", "INVALID_SCHEDULE_TIME")
    normalized = f"{raw[:-1]}+00:00" if raw.endswith(("Z", "z")) else raw
    try:
        dt = datetime.fromisoformat(normalized)
    except ValueError as exc:
        raise StudioHttpError(
            400, "Thời gian hẹn giờ phải theo chuẩn ISO-8601 có múi giờ", "INVALID_SCHEDULE_TIME"
        ) from exc
    if dt.tzinfo is None or dt.utcoffset() is None:
        raise StudioHttpError(
            400,
            "Thời gian hẹn giờ bắt buộc kèm múi giờ (ví dụ Z hoặc +07:00)",
            "INVALID_SCHEDULE_TIME",
        )
    dt_utc = dt.astimezone(timezone.utc)
    ts = dt_utc.timestamp()
    delta = ts - time.time()
    if delta < MIN_SCHEDULE_LEAD_SEC or delta > MAX_SCHEDULE_HORIZON_SEC:
        raise StudioHttpError(
            400,
            "Thời gian hẹn giờ phải cách hiện tại từ 15 phút đến 28 ngày",
            "SCHEDULE_TIME_OUT_OF_RANGE",
        )
    dt_whole = dt_utc.replace(microsecond=0)
    utc_iso = dt_whole.isoformat().replace("+00:00", "Z")
    return utc_iso, int(dt_whole.timestamp())


def _resolve_youtube_channel(
    store: dict[str, Any], channel_id: str = ""
) -> dict[str, Any] | None:
    """Resolve a specific YouTube channel from vault or fallback when exactly 1 channel exists."""
    yt = store.get("youtube") or {}
    channels = [c for c in (yt.get("channels") or []) if isinstance(c, dict) and c.get("id")]
    wanted = channel_id.strip()
    if wanted:
        return next((c for c in channels if c.get("id") == wanted), None)
    if len(channels) == 1:
        return channels[0]
    return None


def _resolve_projects_social_map() -> tuple[dict[str, dict[str, Any]], dict[str, str], str]:
    from studio.backend import project_store

    payload = project_store.list_projects_payload()
    projects_social: dict[str, dict[str, Any]] = {}
    for proj in payload.get("projects") or []:
        if isinstance(proj, dict) and proj.get("id"):
            social = proj.get("social_defaults")
            projects_social[str(proj["id"])] = dict(social) if isinstance(social, dict) else {}
    links = project_store.list_task_links()
    task_to_proj: dict[str, str] = {
        tid: str((entry or {}).get("project_id") or "")
        for tid, entry in links.items()
    }
    return projects_social, task_to_proj, str(payload.get("active_project_id") or "")


def wait_for_publish(task_id: str, timeout: float = 10.0) -> None:
    """Wait for an active background publish job on task_id to complete."""
    with _publish_lock:
        fut = _active_publishes.get(task_id)
    if fut is not None:
        fut.result(timeout=timeout)


def _extract_error_message(response: requests.Response) -> str:
    try:
        payload = response.json()
    except ValueError:
        text = (response.text or "").strip()
        return text[:280] if text else f"HTTP {response.status_code}"

    if isinstance(payload, dict):
        err = payload.get("error")
        if isinstance(err, dict):
            user_msg = str(err.get("error_user_msg") or "").strip()
            msg = str(err.get("message") or "").strip()
            return user_msg or msg or f"HTTP {response.status_code}"
        desc = str(payload.get("error_description") or "").strip()
        if desc:
            return desc
        if isinstance(err, str) and err.strip():
            return err.strip()
        msg = str(payload.get("message") or "").strip()
        if msg:
            return msg
    return f"HTTP {response.status_code}"


def _prune_pending_flows(now: float) -> None:
    expired = [
        key
        for key, item in _pending_yt_flows.items()
        if float(item.get("expires_at") or 0.0) <= now
    ]
    for key in expired:
        _pending_yt_flows.pop(key, None)
    while len(_pending_yt_flows) >= _MAX_PENDING_FLOWS:
        oldest = next(iter(_pending_yt_flows))
        _pending_yt_flows.pop(oldest, None)


def start_youtube_oauth(redirect_uri: str, *, extra_origin: str = "") -> dict[str, Any]:
    """Create a single-use PKCE OAuth authorization URL for Google/YouTube."""
    clean_redirect = _validate_youtube_redirect_uri(redirect_uri, extra_origin=extra_origin)

    store = social_store.load_store()
    yt = store["youtube"]
    client_id = str(yt.get("client_id") or "").strip()
    client_secret = str(yt.get("client_secret") or "").strip()
    if not client_id or not client_secret:
        raise StudioHttpError(
            400,
            "Vui lòng lưu Client ID và Client Secret trước khi kết nối YouTube",
            "YOUTUBE_CONFIG_MISSING",
        )

    state = secrets.token_urlsafe(32)
    verifier = secrets.token_urlsafe(48)
    challenge = (
        base64.urlsafe_b64encode(hashlib.sha256(verifier.encode("ascii")).digest())
        .rstrip(b"=")
        .decode("ascii")
    )
    now = time.time()
    expires_at = now + _OAUTH_FLOW_TTL_SECONDS

    with _pending_lock:
        _prune_pending_flows(now)
        _pending_yt_flows[state] = {
            "code_verifier": verifier,
            "redirect_uri": clean_redirect,
            "expires_at": expires_at,
        }

    query = urlencode(
        {
            "client_id": client_id,
            "redirect_uri": clean_redirect,
            "response_type": "code",
            "scope": YOUTUBE_SCOPES,
            "access_type": "offline",
            "prompt": "consent select_account",
            "include_granted_scopes": "true",
            "state": state,
            "code_challenge": challenge,
            "code_challenge_method": "S256",
        }
    )
    return {
        "state": state,
        "redirect_uri": clean_redirect,
        "authorize_url": f"{YOUTUBE_AUTH_URL}?{query}",
        "expires_at": expires_at,
    }


def complete_youtube_oauth(*, code: str, state: str) -> dict[str, Any]:
    """Exchange Google OAuth authorization code for tokens and save encrypted channel info."""
    clean_code = code.strip()
    clean_state = state.strip()
    if not clean_code or not clean_state:
        raise StudioHttpError(
            400,
            "Thiếu mã xác thực hoặc state từ Google",
            "YOUTUBE_OAUTH_MISSING_PARAMS",
        )

    with _pending_lock:
        flow = _pending_yt_flows.pop(clean_state, None)
    if not flow or float(flow.get("expires_at") or 0.0) <= time.time():
        raise StudioHttpError(
            400,
            "Phiên đăng nhập YouTube không hợp lệ hoặc đã hết hạn",
            "YOUTUBE_OAUTH_INVALID_STATE",
        )

    store = social_store.load_store()
    yt = store["youtube"]
    client_id = str(yt.get("client_id") or "").strip()
    client_secret = str(yt.get("client_secret") or "").strip()
    if not client_id or not client_secret:
        raise StudioHttpError(
            400,
            "Thiếu Client ID hoặc Client Secret YouTube",
            "YOUTUBE_CONFIG_MISSING",
        )

    try:
        token_resp = requests.post(
            YOUTUBE_TOKEN_URL,
            data={
                "client_id": client_id,
                "client_secret": client_secret,
                "code": clean_code,
                "code_verifier": str(flow["code_verifier"]),
                "redirect_uri": str(flow["redirect_uri"]),
                "grant_type": "authorization_code",
            },
            timeout=20,
            allow_redirects=False,
        )
    except requests.RequestException as exc:
        raise StudioHttpError(
            502, f"Không thể kết nối Google OAuth: {exc}", "YOUTUBE_OAUTH_NETWORK"
        ) from exc

    if token_resp.status_code != 200:
        raise StudioHttpError(
            400,
            f"Google từ chối cấp token: {_extract_error_message(token_resp)}",
            "YOUTUBE_OAUTH_FAILED",
        )

    token_data = token_resp.json()
    access_token = str(token_data.get("access_token") or "").strip()
    refresh_token = str(token_data.get("refresh_token") or "").strip()
    expires_in = float(token_data.get("expires_in") or 3600)
    if not access_token:
        raise StudioHttpError(
            502, "Google không trả về access_token", "YOUTUBE_OAUTH_INVALID_RESPONSE"
        )

    try:
        ch_resp = requests.get(
            YOUTUBE_CHANNELS_URL,
            params={"part": "snippet", "mine": "true"},
            headers={"Authorization": f"Bearer {access_token}"},
            timeout=15,
            allow_redirects=False,
        )
    except requests.RequestException as exc:
        raise StudioHttpError(
            502, f"Không thể lấy thông tin kênh YouTube: {exc}", "YOUTUBE_CHANNEL_NETWORK"
        ) from exc

    if ch_resp.status_code != 200:
        raise StudioHttpError(
            400,
            f"Không thể đọc kênh YouTube: {_extract_error_message(ch_resp)}",
            "YOUTUBE_CHANNEL_ERROR",
        )

    items = (ch_resp.json() or {}).get("items") or []
    if not items:
        raise StudioHttpError(
            400,
            "Tài khoản Google này chưa có kênh YouTube",
            "YOUTUBE_NO_CHANNEL",
        )
    channel = items[0]
    channel_id = str(channel.get("id") or "").strip()
    snippet = channel.get("snippet") or {}
    channel_title = str(snippet.get("title") or channel_id).strip()

    updated = social_store.save_youtube_tokens(
        access_token=access_token,
        refresh_token=refresh_token,
        expires_at=time.time() + max(60.0, expires_in),
        channel_id=channel_id,
        channel_title=channel_title,
    )
    clear_analytics_cache()
    return social_store.get_public_summary(updated)


def exchange_youtube_callback_url(callback_url: str) -> dict[str, Any]:
    """Parse a manually pasted Google OAuth callback URL and complete authorization."""
    raw = callback_url.strip()
    if not raw.startswith(("http://", "https://")):
        raise StudioHttpError(
            400,
            "Vui lòng dán đầy đủ URL callback (chứa code và state)",
            "YOUTUBE_INVALID_CALLBACK_URL",
        )
    parsed = urlsplit(raw)
    qs = parse_qs(parsed.query)
    if qs.get("error"):
        err_msg = str(qs["error"][0])
        raise StudioHttpError(
            400, f"Google OAuth bị từ chối: {err_msg}", "YOUTUBE_OAUTH_DENIED"
        )
    code = (qs.get("code") or [""])[0]
    state = (qs.get("state") or [""])[0]
    return complete_youtube_oauth(code=code, state=state)


def ensure_youtube_access_token(
    *, channel_id: str = "", force_refresh: bool = False
) -> str:
    """Return a valid YouTube access_token for channel_id, refreshing via refresh_token if needed."""
    with _yt_token_lock:
        store = social_store.load_store()
        yt = store["youtube"]
        channels = [
            c for c in (yt.get("channels") or []) if isinstance(c, dict) and c.get("id")
        ]
        wanted_id = channel_id.strip()
        ch = _resolve_youtube_channel(store, wanted_id)
        if ch is None:
            if not channels:
                raise RuntimeError("Chưa kết nối tài khoản YouTube hợp lệ")
            if wanted_id:
                raise RuntimeError("Kênh YouTube của dự án chưa được kết nối trong Cài đặt")
            raise RuntimeError("Dự án chưa gán kênh YouTube (vào Thiết lập dự án để chọn kênh)")

        access_token = str(ch.get("access_token") or "").strip()
        expires_at = float(ch.get("expires_at") or 0.0)
        if not force_refresh and access_token and (expires_at - time.time()) > 600.0:
            return access_token

        refresh_token = str(ch.get("refresh_token") or "").strip()
        client_id = str(yt.get("client_id") or "").strip()
        client_secret = str(yt.get("client_secret") or "").strip()
        if not refresh_token or not client_id or not client_secret:
            raise RuntimeError("Chưa kết nối tài khoản YouTube hợp lệ")

        resp = requests.post(
            YOUTUBE_TOKEN_URL,
            data={
                "client_id": client_id,
                "client_secret": client_secret,
                "refresh_token": refresh_token,
                "grant_type": "refresh_token",
            },
            timeout=20,
            allow_redirects=False,
        )
        if resp.status_code != 200:
            raise RuntimeError(
                f"Làm mới token YouTube thất bại: {_extract_error_message(resp)}"
            )
        payload = resp.json()
        new_token = str(payload.get("access_token") or "").strip()
        if not new_token:
            raise RuntimeError("Google không trả về access_token mới")
        expires_in = float(payload.get("expires_in") or 3600)
        social_store.save_youtube_tokens(
            access_token=new_token,
            refresh_token=str(payload.get("refresh_token") or ""),
            expires_at=time.time() + max(60.0, expires_in),
            channel_id=str(ch.get("id") or ""),
            channel_title=str(ch.get("title") or ""),
        )
        return new_token


def _normalize_youtube_tags(tags: list[str] | None) -> list[str]:
    cleaned: list[str] = []
    seen: set[str] = set()
    total_chars = 0
    for raw in tags or []:
        tag = str(raw).strip().lstrip("#").strip()
        if not tag or "<" in tag or ">" in tag:
            continue
        key = tag.lower()
        if key in seen:
            continue
        added_len = len(tag) + (1 if cleaned else 0)
        if total_chars + added_len > 450 or len(cleaned) >= 25:
            break
        seen.add(key)
        cleaned.append(tag)
        total_chars += added_len
    return cleaned


def _parse_committed_offset(range_header: str | None) -> int | None:
    if not range_header:
        return None
    match = _RANGE_HEADER_RE.search(range_header)
    if not match:
        return None
    return int(match.group(1)) + 1


_YT_PROCESSING_POLL_INTERVAL_SEC = 3.0
_YT_PROCESSING_MAX_WAIT_SEC = 180.0
_YT_THUMB_RETRY_DELAYS_SEC: tuple[float, ...] = (2.0, 4.0)
_VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")


def _wait_for_youtube_processing(
    video_id: str, token: str, *, channel_id: str = ""
) -> tuple[str, bool]:
    """Poll YouTube videos.list until Shorts transcoding & auto-thumbnails finish so thumbnails.set is not overwritten."""
    started = time.monotonic()
    refreshed = False
    while (time.monotonic() - started) < _YT_PROCESSING_MAX_WAIT_SEC:
        try:
            resp = requests.get(
                YOUTUBE_VIDEOS_URL,
                params={"part": "processingDetails,status", "id": video_id},
                headers={"Authorization": f"Bearer {token}"},
                timeout=15,
                allow_redirects=False,
            )
        except Exception:
            return token, False
        if resp.status_code == 401 and not refreshed:
            refreshed = True
            try:
                token = ensure_youtube_access_token(channel_id=channel_id, force_refresh=True)
            except Exception:
                return token, False
            continue
        if resp.status_code != 200:
            return token, False
        try:
            items = (resp.json() or {}).get("items") or []
        except ValueError:
            return token, False
        if not items or not isinstance(items[0], dict):
            return token, False

        item = items[0]
        proc = item.get("processingDetails") or {}
        st = item.get("status") or {}
        proc_status = str(proc.get("processingStatus") or "").strip().lower()
        thumbs_avail = str(proc.get("thumbnailsAvailability") or "").strip().lower()
        upload_status = str(st.get("uploadStatus") or "").strip().lower()

        if proc_status in {"failed", "terminated"} or upload_status in {"failed", "rejected", "deleted"}:
            return token, False
        if proc_status == "succeeded" and thumbs_avail != "inprogress":
            return token, True
        if not proc_status and upload_status == "processed" and thumbs_avail != "inprogress":
            return token, True
        time.sleep(_YT_PROCESSING_POLL_INTERVAL_SEC)
    return token, False


def post_youtube_comment_json(
    url: str,
    payload: dict[str, Any],
    *,
    channel_id: str = "",
    allow_processing_retry: bool = True,
) -> dict[str, Any]:
    """Send an authenticated YouTube comment write (top-level thread or reply) with 401 refresh & retries."""
    try:
        token = ensure_youtube_access_token(channel_id=channel_id)
    except Exception as exc:
        return {
            "ok": False,
            "comment_id": "",
            "error": _sanitize_untrusted_label(str(exc), 180) or "Lỗi xác thực YouTube",
            "retryable": False,
        }

    refreshed = False
    last_error = "Không thể đăng bình luận YouTube"
    last_retryable = False
    attempt = 0
    max_attempts = len(_FIRST_COMMENT_RETRY_DELAYS_SEC) + 1
    while attempt < max_attempts:
        try:
            resp = requests.post(
                url,
                params={"part": "snippet"},
                headers={
                    "Authorization": f"Bearer {token}",
                    "Content-Type": "application/json; charset=UTF-8",
                },
                json=payload,
                timeout=20,
                allow_redirects=False,
            )
        except requests.RequestException as exc:
            last_error = _sanitize_untrusted_label(str(exc), 180) or "Lỗi mạng YouTube"
            last_retryable = True
            if attempt < len(_FIRST_COMMENT_RETRY_DELAYS_SEC):
                time.sleep(_FIRST_COMMENT_RETRY_DELAYS_SEC[attempt])
            attempt += 1
            continue

        if resp.status_code == 401 and not refreshed:
            refreshed = True
            try:
                token = ensure_youtube_access_token(channel_id=channel_id, force_refresh=True)
            except Exception as exc:
                return {
                    "ok": False,
                    "comment_id": "",
                    "error": _sanitize_untrusted_label(str(exc), 180) or "Hết hạn token YouTube",
                    "retryable": False,
                }
            continue

        if 200 <= resp.status_code < 300:
            try:
                body = resp.json() or {}
            except ValueError:
                body = {}
            return {
                "ok": True,
                "comment_id": str(body.get("id") or "").strip(),
                "error": "",
                "retryable": False,
            }

        try:
            err_obj = (resp.json() or {}).get("error") or {}
        except ValueError:
            err_obj = {}
        err_items = err_obj.get("errors") if isinstance(err_obj, dict) else []
        reasons = {
            str(it.get("reason") or "").strip()
            for it in (err_items or [])
            if isinstance(it, dict)
        }
        msg_lower = _extract_error_message(resp).lower()

        if resp.status_code == 403:
            if allow_processing_retry and "processingFailure" in reasons:
                last_error = "YouTube đang hoàn tất xử lý video trước khi nhận bình luận"
                last_retryable = True
            elif (
                "insufficientPermissions" in reasons
                or "forbidden" in reasons
                or "insufficient" in msg_lower
                or "scope" in msg_lower
                or "permission" in msg_lower
            ):
                return {
                    "ok": False,
                    "comment_id": "",
                    "error": "Thiếu quyền bình luận YouTube (kết nối lại kênh trong Cài đặt để cấp quyền youtube.force-ssl)",
                    "retryable": False,
                }
            else:
                return {
                    "ok": False,
                    "comment_id": "",
                    "error": _sanitize_untrusted_label(_extract_error_message(resp), 180),
                    "retryable": False,
                }
        elif resp.status_code in {404, 429, 500, 502, 503, 504}:
            last_error = _sanitize_untrusted_label(_extract_error_message(resp), 180)
            last_retryable = True
        else:
            return {
                "ok": False,
                "comment_id": "",
                "error": _sanitize_untrusted_label(_extract_error_message(resp), 180),
                "retryable": False,
            }

        if attempt < len(_FIRST_COMMENT_RETRY_DELAYS_SEC):
            time.sleep(_FIRST_COMMENT_RETRY_DELAYS_SEC[attempt])
        attempt += 1

    return {"ok": False, "comment_id": "", "error": last_error, "retryable": last_retryable}


def post_youtube_top_level_comment(
    video_id: str,
    text: str,
    *,
    channel_id: str = "",
) -> dict[str, Any]:
    """Post a top-level comment on a public/unlisted YouTube video via commentThreads.insert."""
    clean_vid = str(video_id or "").strip()
    clean_text = sanitize_first_comment(text)
    if not clean_vid or not _VIDEO_ID_RE.fullmatch(clean_vid) or not clean_text:
        return {"ok": False, "comment_id": "", "error": "Thiếu video_id hoặc nội dung bình luận", "retryable": False}

    return post_youtube_comment_json(
        YOUTUBE_COMMENT_THREADS_URL,
        {
            "snippet": {
                "videoId": clean_vid,
                "topLevelComment": {"snippet": {"textOriginal": clean_text}},
            }
        },
        channel_id=channel_id,
        allow_processing_retry=True,
    )


def post_facebook_video_comment(
    video_id: str,
    text: str,
    *,
    page_token: str,
    app_secret: str = "",
    allow_propagation_retry: bool = False,
) -> dict[str, Any]:
    """Post a top-level comment on a published Facebook video or Reel via Graph API."""
    clean_vid = str(video_id or "").strip()
    clean_tok = str(page_token or "").strip()
    clean_text = sanitize_first_comment(text)
    if not clean_vid or not clean_tok or not _VIDEO_ID_RE.fullmatch(clean_vid) or not clean_text:
        return {"ok": False, "comment_id": "", "error": "Thiếu video_id, token hoặc nội dung bình luận", "retryable": False}

    proof_params = _fb_proof_params(clean_tok, app_secret) or None
    url = f"{FB_GRAPH_BASE}/{clean_vid}/comments"
    max_attempts = len(_FB_COMMENT_RETRY_DELAYS_SEC) + 1
    last_error = "Không thể đăng bình luận Facebook"
    last_retryable = False

    for attempt in range(max_attempts):
        try:
            resp = requests.post(
                url,
                headers={"Authorization": f"Bearer {clean_tok}"},
                params=proof_params,
                data={"message": clean_text},
                timeout=20,
                allow_redirects=False,
            )
        except requests.RequestException as exc:
            last_error = _sanitize_untrusted_label(str(exc), 180) or "Lỗi mạng Facebook"
            last_retryable = True
            if attempt < len(_FB_COMMENT_RETRY_DELAYS_SEC):
                time.sleep(_FB_COMMENT_RETRY_DELAYS_SEC[attempt])
            continue

        if 200 <= resp.status_code < 300:
            try:
                body = resp.json() or {}
            except ValueError:
                body = {}
            return {
                "ok": True,
                "comment_id": str(body.get("id") or "").strip(),
                "error": "",
                "retryable": False,
            }

        try:
            err_obj = (resp.json() or {}).get("error") or {}
        except ValueError:
            err_obj = {}
        err_code = err_obj.get("code") if isinstance(err_obj, dict) else None
        raw_msg = _extract_error_message(resp)
        msg_lower = raw_msg.lower()

        if err_code in {10, 200} or "pages_manage_engagement" in msg_lower:
            return {
                "ok": False,
                "comment_id": "",
                "error": "Thiếu quyền pages_manage_engagement trên Fanpage (cập nhật token mới trong Cài đặt)",
                "retryable": False,
            }

        retryable = resp.status_code in {429, 500, 502, 503, 504} or (
            allow_propagation_retry and resp.status_code == 400
        )
        if retryable:
            last_error = _sanitize_untrusted_label(raw_msg, 180)
            last_retryable = True
            if attempt < len(_FB_COMMENT_RETRY_DELAYS_SEC):
                time.sleep(_FB_COMMENT_RETRY_DELAYS_SEC[attempt])
            continue

        return {
            "ok": False,
            "comment_id": "",
            "error": _sanitize_untrusted_label(raw_msg, 180),
            "retryable": False,
        }

    return {"ok": False, "comment_id": "", "error": last_error, "retryable": last_retryable}


def set_youtube_video_thumbnail(
    video_id: str,
    thumb_path: Path,
    *,
    wait_for_processing: bool = True,
    channel_id: str = "",
) -> bool:
    """Best-effort YouTube thumbnails.set call after Shorts processing finishes."""
    clean_vid = str(video_id or "").strip()
    if not clean_vid or not _VIDEO_ID_RE.fullmatch(clean_vid) or not thumb_path.is_file():
        return False
    try:
        thumb_bytes = thumb_path.read_bytes()
    except OSError:
        return False
    if not thumb_bytes:
        return False
    try:
        token = ensure_youtube_access_token(channel_id=channel_id)
        if wait_for_processing:
            token, _ = _wait_for_youtube_processing(clean_vid, token, channel_id=channel_id)
        mime = "image/png" if thumb_path.suffix.lower() == ".png" else "image/jpeg"
        refreshed = False
        max_attempts = len(_YT_THUMB_RETRY_DELAYS_SEC) + 1
        for attempt in range(max_attempts):
            try:
                resp = requests.post(
                    "https://www.googleapis.com/upload/youtube/v3/thumbnails/set",
                    params={"videoId": clean_vid, "uploadType": "media"},
                    headers={
                        "Authorization": f"Bearer {token}",
                        "Content-Type": mime,
                    },
                    data=thumb_bytes,
                    timeout=60,
                    allow_redirects=False,
                )
            except Exception:
                if attempt >= len(_YT_THUMB_RETRY_DELAYS_SEC):
                    return False
                time.sleep(_YT_THUMB_RETRY_DELAYS_SEC[attempt])
                continue
            if resp.status_code == 401 and not refreshed:
                refreshed = True
                token = ensure_youtube_access_token(channel_id=channel_id, force_refresh=True)
                continue
            if 200 <= resp.status_code < 300:
                return True
            if resp.status_code not in {429, 500, 502, 503, 504}:
                return False
            if attempt < len(_YT_THUMB_RETRY_DELAYS_SEC):
                time.sleep(_YT_THUMB_RETRY_DELAYS_SEC[attempt])
        return False
    except Exception:
        return False


def upload_to_youtube(
    file_path: Path,
    *,
    title: str,
    description: str,
    tags: list[str],
    privacy_status: str,
    made_for_kids: bool,
    publish_at_iso: str = "",
    channel_id: str = "",
    on_progress: Callable[[int], None] | None = None,
) -> dict[str, Any]:
    """Upload a local MP4 file to YouTube using resumable chunked uploads."""
    resolved_ch = _resolve_youtube_channel(social_store.load_store(), channel_id)
    target_channel_id = str((resolved_ch or {}).get("id") or channel_id or "")
    target_channel_title = str((resolved_ch or {}).get("title") or "")
    token = ensure_youtube_access_token(channel_id=target_channel_id)
    file_size = file_path.stat().st_size
    if file_size <= 0:
        raise RuntimeError("Tệp video rỗng")

    privacy = (privacy_status or "private").strip().lower()
    if privacy not in social_store.VALID_YOUTUBE_PRIVACY:
        privacy = "private"

    safe_title = (title.strip() or file_path.stem)[:100]
    safe_desc = description.strip()[:5000]
    safe_tags = _normalize_youtube_tags(tags)

    status_payload: dict[str, Any] = {
        "privacyStatus": "private" if publish_at_iso else privacy,
        "selfDeclaredMadeForKids": bool(made_for_kids),
        "containsSyntheticMedia": True,
    }
    if publish_at_iso:
        status_payload["publishAt"] = publish_at_iso

    metadata = {
        "snippet": {
            "title": safe_title,
            "description": safe_desc,
            **({"tags": safe_tags} if safe_tags else {}),
        },
        "status": status_payload,
    }

    init_resp = None
    for attempt in range(2):
        init_resp = requests.post(
            f"{YOUTUBE_UPLOAD_URL}?uploadType=resumable&part=snippet,status",
            headers={
                "Authorization": f"Bearer {token}",
                "Content-Type": "application/json; charset=UTF-8",
                "X-Upload-Content-Length": str(file_size),
                "X-Upload-Content-Type": "video/mp4",
            },
            json=metadata,
            timeout=30,
            allow_redirects=False,
        )
        if init_resp.status_code == 401 and attempt == 0:
            token = ensure_youtube_access_token(channel_id=target_channel_id, force_refresh=True)
            continue
        break
    assert init_resp is not None
    if init_resp.status_code not in (200, 201):
        raise RuntimeError(
            f"Không thể khởi tạo phiên upload YouTube: {_extract_error_message(init_resp)}"
        )

    session_uri = _assert_pinned_https_url(
        str(init_resp.headers.get("Location") or "").strip(),
        ("googleapis.com",),
        "YOUTUBE_INVALID_SESSION_URI",
    )

    offset = 0
    transient_failures = 0
    token_refreshed = False
    last_pct = -1

    def _finish_yt_upload(body: dict[str, Any]) -> dict[str, Any]:
        video_id = str(body.get("id") or "").strip()
        if not video_id:
            raise RuntimeError("YouTube không trả về video id")
        if on_progress:
            on_progress(100)
        result_item: dict[str, Any] = {
            "platform": "youtube",
            "channel_id": target_channel_id,
            "channel_title": target_channel_title,
            "success": True,
            "video_id": video_id,
            "url": f"https://youtu.be/{video_id}",
            "privacy_status": "scheduled" if publish_at_iso else privacy,
            "remote_status": (
                "scheduled"
                if publish_at_iso
                else ("published" if privacy in {"public", "unlisted"} else "private")
            ),
        }
        if publish_at_iso:
            result_item["scheduled_at"] = publish_at_iso
        return result_item

    with file_path.open("rb") as handle:
        while offset < file_size:
            handle.seek(offset)
            chunk = handle.read(YOUTUBE_CHUNK_BYTES)
            if not chunk:
                break
            end = offset + len(chunk) - 1
            headers = {
                "Content-Length": str(len(chunk)),
                "Content-Range": f"bytes {offset}-{end}/{file_size}",
                "Content-Type": "video/mp4",
            }
            if session_uri.startswith("https://www.googleapis.com/"):
                headers["Authorization"] = f"Bearer {token}"

            try:
                put_resp = requests.put(
                    session_uri,
                    headers=headers,
                    data=chunk,
                    timeout=180,
                    allow_redirects=False,
                )
            except requests.RequestException as exc:
                transient_failures += 1
                if transient_failures > 3:
                    raise RuntimeError(
                        f"Mất kết nối khi tải video lên YouTube: {exc}"
                    ) from exc
                time.sleep(min(4.0, 0.5 * transient_failures))
                probed_offset, completed_body = _probe_youtube_offset(session_uri, file_size, token, offset)
                if completed_body is not None:
                    return _finish_yt_upload(completed_body)
                offset = probed_offset
                continue

            if put_resp.status_code in (200, 201):
                body = put_resp.json() if put_resp.content else {}
                return _finish_yt_upload(body)

            if put_resp.status_code == 401 and not token_refreshed:
                token_refreshed = True
                token = ensure_youtube_access_token(channel_id=target_channel_id, force_refresh=True)
                continue

            if put_resp.status_code == 308:
                transient_failures = 0
                committed = _parse_committed_offset(put_resp.headers.get("Range"))
                offset = committed if committed is not None else end + 1
                pct = min(99, int(offset * 100 / file_size))
                if on_progress and pct != last_pct:
                    last_pct = pct
                    on_progress(pct)
                continue

            if put_resp.status_code in (500, 502, 503, 504):
                transient_failures += 1
                if transient_failures > 3:
                    raise RuntimeError(
                        f"YouTube lỗi máy chủ ({put_resp.status_code}): {_extract_error_message(put_resp)}"
                    )
                time.sleep(min(4.0, 0.5 * transient_failures))
                probed_offset, completed_body = _probe_youtube_offset(session_uri, file_size, token, offset)
                if completed_body is not None:
                    return _finish_yt_upload(completed_body)
                offset = probed_offset
                continue

            raise RuntimeError(
                f"YouTube từ chối upload ({put_resp.status_code}): {_extract_error_message(put_resp)}"
            )

    raise RuntimeError("Upload YouTube kết thúc trước khi hoàn tất tệp")


def _probe_youtube_offset(
    session_uri: str, file_size: int, token: str, fallback_offset: int
) -> tuple[int, dict[str, Any] | None]:
    headers = {"Content-Length": "0", "Content-Range": f"bytes */{file_size}"}
    if session_uri.startswith("https://www.googleapis.com/"):
        headers["Authorization"] = f"Bearer {token}"
    try:
        resp = requests.put(session_uri, headers=headers, timeout=30, allow_redirects=False)
    except requests.RequestException:
        return fallback_offset, None
    if resp.status_code in (200, 201):
        try:
            body = resp.json() if resp.content else {}
        except ValueError:
            body = {}
        return file_size, body
    if resp.status_code == 308:
        committed = _parse_committed_offset(resp.headers.get("Range"))
        return (committed if committed is not None else 0), None
    return fallback_offset, None


def connect_facebook(
    *,
    access_token: str,
    app_id: str = "",
    app_secret: str = "",
    default_page_id: str = "",
    default_mode: str = "auto",
) -> dict[str, Any]:
    """Exchange User/System token when App credentials exist and store Page tokens."""
    existing = social_store.load_store()["facebook"]
    clean_token = access_token.strip()
    clean_app_id = app_id.strip() or str(existing.get("app_id") or "")
    if app_secret == social_store.MASK_SENTINEL:
        clean_app_secret = str(existing.get("app_secret") or "")
    else:
        clean_app_secret = app_secret.strip()

    if not clean_token:
        if existing.get("pages"):
            updated = social_store.save_facebook_connection(
                app_id=clean_app_id,
                app_secret=app_secret,
                pages=list(existing["pages"]),
                default_page_id=default_page_id,
                default_mode=default_mode,
            )
            clear_analytics_cache()
            return social_store.get_public_summary(updated)
        raise StudioHttpError(
            400, "Vui lòng nhập Facebook Access Token", "FB_TOKEN_REQUIRED"
        )

    working_token = clean_token
    if clean_app_id and clean_app_secret:
        try:
            exchange_resp = requests.post(
                f"{FB_GRAPH_BASE}/oauth/access_token",
                data={
                    "grant_type": "fb_exchange_token",
                    "client_id": clean_app_id,
                    "client_secret": clean_app_secret,
                    "fb_exchange_token": clean_token,
                },
                timeout=15,
                allow_redirects=False,
            )
            if exchange_resp.status_code == 200:
                exchanged = str((exchange_resp.json() or {}).get("access_token") or "").strip()
                if exchanged:
                    working_token = exchanged
        except requests.RequestException:
            # Token may already be a System User or Page token; proceed directly to /me/accounts.
            pass

    pages: list[dict[str, str]] = []
    try:
        acct_resp = requests.get(
            f"{FB_GRAPH_BASE}/me/accounts",
            params={
                "fields": "id,name,access_token",
                "limit": "100",
                **_fb_proof_params(working_token, clean_app_secret),
            },
            headers={"Authorization": f"Bearer {working_token}"},
            timeout=15,
            allow_redirects=False,
        )
    except requests.RequestException as exc:
        raise StudioHttpError(
            502, f"Không thể kết nối Meta Graph API: {exc}", "FB_NETWORK_ERROR"
        ) from exc

    if acct_resp.status_code == 200:
        for item in (acct_resp.json() or {}).get("data") or []:
            if not isinstance(item, dict):
                continue
            pid = str(item.get("id") or "").strip()
            pname = str(item.get("name") or pid).strip()
            ptoken = str(item.get("access_token") or "").strip()
            if pid and ptoken:
                pages.append({"id": pid, "name": pname, "access_token": ptoken})
    else:
        # Support pasting a direct Page Access Token (where /me/accounts returns 400 on a Page node).
        try:
            me_resp = requests.get(
                f"{FB_GRAPH_BASE}/me",
                params={
                    "fields": "id,name,category",
                    **_fb_proof_params(working_token, clean_app_secret),
                },
                headers={"Authorization": f"Bearer {working_token}"},
                timeout=15,
                allow_redirects=False,
            )
        except requests.RequestException as exc:
            raise StudioHttpError(
                502, f"Không thể kết nối Meta Graph API: {exc}", "FB_NETWORK_ERROR"
            ) from exc
        if me_resp.status_code == 200:
            me = me_resp.json() or {}
            if me.get("id") and me.get("category"):
                pages.append(
                    {
                        "id": str(me["id"]).strip(),
                        "name": str(me.get("name") or me["id"]).strip(),
                        "access_token": working_token,
                    }
                )
        if not pages:
            raise StudioHttpError(
                400,
                f"Token Facebook không hợp lệ: {_extract_error_message(acct_resp)}",
                "FB_INVALID_TOKEN",
            )

    if not pages:
        raise StudioHttpError(
            400,
            "Không tìm thấy Fanpage nào từ token này (cần quyền pages_show_list, pages_manage_posts)",
            "FB_NO_PAGES",
        )

    updated = social_store.save_facebook_connection(
        app_id=clean_app_id,
        app_secret=app_secret,
        pages=pages,
        default_page_id=default_page_id,
        default_mode=default_mode,
    )
    clear_analytics_cache()
    return social_store.get_public_summary(updated)


def probe_video_stream(file_path: Path) -> tuple[int, int, float]:
    """Read (width, height, duration_seconds) via continuity.probe_media_file without raising."""
    from studio.backend import continuity

    try:
        info = continuity.probe_media_file(file_path)
        return (
            int(info.get("width") or 0),
            int(info.get("height") or 0),
            float(info.get("duration") or 0.0),
        )
    except Exception:
        return (0, 0, 0.0)


def resolve_facebook_mode(
    requested_mode: str, width: int, height: int, duration: float
) -> str:
    """Choose Facebook Reels vs standard Page video automatically from aspect and length."""
    cleaned = (requested_mode or "auto").strip().lower()
    if cleaned in {"reels", "video"}:
        return cleaned
    if (
        width > 0
        and height > width
        and (width / height) <= 0.65
        and 3.0 <= duration <= 90.0
    ):
        return "reels"
    return "video"


_FB_THUMB_RETRY_DELAYS_SEC: tuple[float, ...] = (1.5, 3.0)


def set_facebook_video_thumbnail(
    video_id: str,
    thumb_path: Path,
    *,
    page_token: str,
    app_secret: str = "",
) -> bool:
    """Best-effort Meta Graph API /{video_id}/thumbnails upload with is_preferred=true."""
    clean_vid = str(video_id or "").strip()
    clean_tok = str(page_token or "").strip()
    if not clean_vid or not clean_tok or not _VIDEO_ID_RE.fullmatch(clean_vid):
        return False
    if not thumb_path.is_file():
        return False
    try:
        thumb_bytes = thumb_path.read_bytes()
    except OSError:
        return False
    if not thumb_bytes:
        return False

    mime = "image/png" if thumb_path.suffix.lower() == ".png" else "image/jpeg"
    proof_params = _fb_proof_params(clean_tok, app_secret) or None
    url = f"{FB_GRAPH_BASE}/{clean_vid}/thumbnails"
    max_attempts = len(_FB_THUMB_RETRY_DELAYS_SEC) + 1
    for attempt in range(max_attempts):
        try:
            resp = requests.post(
                url,
                headers={"Authorization": f"Bearer {clean_tok}"},
                params=proof_params,
                data={"is_preferred": "true"},
                files={"source": (thumb_path.name, thumb_bytes, mime)},
                timeout=60,
                allow_redirects=False,
            )
            if 200 <= resp.status_code < 300:
                try:
                    body = resp.json()
                except ValueError:
                    return True
                return not (isinstance(body, dict) and body.get("success") is False)
            if resp.status_code not in {400, 429, 500, 502, 503, 504}:
                return False
        except Exception:
            if attempt >= len(_FB_THUMB_RETRY_DELAYS_SEC):
                return False
        if attempt < len(_FB_THUMB_RETRY_DELAYS_SEC):
            time.sleep(_FB_THUMB_RETRY_DELAYS_SEC[attempt])
    return False


def upload_to_facebook(
    file_path: Path,
    *,
    page_id: str,
    page_name: str,
    page_token: str,
    title: str,
    description: str,
    mode: str,
    scheduled_publish_ts: int | None = None,
    app_secret: str = "",
    on_progress: Callable[[int], None] | None = None,
) -> dict[str, Any]:
    """Publish or natively schedule an MP4 on a Facebook Fanpage as a Reel or standard video."""
    file_size = file_path.stat().st_size
    if file_size <= 0:
        raise RuntimeError("Tệp video rỗng")

    width, height, duration = probe_video_stream(file_path)
    effective_mode = resolve_facebook_mode(mode, width, height, duration)
    caption = description.strip() or title.strip() or file_path.stem
    proof_params = _fb_proof_params(page_token, app_secret) or None
    sched_iso = (
        datetime.fromtimestamp(scheduled_publish_ts, tz=timezone.utc)
        .replace(microsecond=0)
        .isoformat()
        .replace("+00:00", "Z")
        if scheduled_publish_ts
        else ""
    )

    if effective_mode == "reels":
        start_resp = requests.post(
            f"{FB_GRAPH_BASE}/{page_id}/video_reels",
            headers={"Authorization": f"Bearer {page_token}"},
            params=proof_params,
            json={"upload_phase": "start"},
            timeout=30,
            allow_redirects=False,
        )
        if start_resp.status_code != 200:
            raise RuntimeError(
                f"Facebook Reels start thất bại: {_extract_error_message(start_resp)}"
            )
        start_data = start_resp.json() or {}
        video_id = str(start_data.get("video_id") or "").strip()
        raw_upload_url = str(start_data.get("upload_url") or "").strip()
        if not video_id or not raw_upload_url:
            raise RuntimeError("Facebook không trả về video_id hoặc upload_url hợp lệ")
        upload_url = _assert_pinned_https_url(
            raw_upload_url, ("facebook.com",), "FB_UNTRUSTED_UPLOAD_URL"
        )

        if on_progress:
            on_progress(15)
        with file_path.open("rb") as handle:
            up_resp = requests.post(
                upload_url,
                headers={
                    "Authorization": f"OAuth {page_token}",
                    "offset": "0",
                    "file_size": str(file_size),
                    "Content-Type": "application/octet-stream",
                },
                data=handle,
                timeout=600,
                allow_redirects=False,
            )
        if up_resp.status_code not in (200, 201):
            raise RuntimeError(
                f"Tải video Reels thất bại: {_extract_error_message(up_resp)}"
            )
        if on_progress:
            on_progress(90)

        finish_data: dict[str, Any] = {
            "upload_phase": "finish",
            "video_id": video_id,
            "video_state": "SCHEDULED" if scheduled_publish_ts else "PUBLISHED",
            "description": caption[:2200],
            "is_ai_generated": "true",
        }
        if scheduled_publish_ts:
            finish_data["scheduled_publish_time"] = str(scheduled_publish_ts)

        ai_label_applied = True
        finish_resp = requests.post(
            f"{FB_GRAPH_BASE}/{page_id}/video_reels",
            headers={"Authorization": f"Bearer {page_token}"},
            params=proof_params,
            data=finish_data,
            timeout=60,
            allow_redirects=False,
        )
        if finish_resp.status_code != 200 or (finish_resp.json() or {}).get("success") is False:
            err_msg = _extract_error_message(finish_resp)
            if "is_ai_generated" in err_msg.lower():
                finish_data.pop("is_ai_generated", None)
                ai_label_applied = False
                finish_resp = requests.post(
                    f"{FB_GRAPH_BASE}/{page_id}/video_reels",
                    headers={"Authorization": f"Bearer {page_token}"},
                    params=proof_params,
                    data=finish_data,
                    timeout=60,
                    allow_redirects=False,
                )
        if finish_resp.status_code != 200 or (finish_resp.json() or {}).get("success") is False:
            raise RuntimeError(
                f"Xuất bản Facebook Reels thất bại: {_extract_error_message(finish_resp)}"
            )
        if on_progress:
            on_progress(100)
        reel_res: dict[str, Any] = {
            "platform": "facebook",
            "mode": "reels",
            "page_id": page_id,
            "page_name": page_name,
            "success": True,
            "video_id": video_id,
            "url": f"https://www.facebook.com/reel/{video_id}",
            "ai_label_applied": ai_label_applied,
            "remote_status": "scheduled" if scheduled_publish_ts else "published",
        }
        if scheduled_publish_ts:
            reel_res["video_state"] = "SCHEDULED"
            reel_res["scheduled_at"] = sched_iso
        return reel_res

    # Standard Page video 3-phase resumable chunk upload via graph-video.facebook.com
    start_resp = requests.post(
        f"{FB_GRAPH_VIDEO_BASE}/{page_id}/videos",
        headers={"Authorization": f"Bearer {page_token}"},
        params=proof_params,
        data={"upload_phase": "start", "file_size": str(file_size)},
        timeout=30,
        allow_redirects=False,
    )
    if start_resp.status_code != 200:
        raise RuntimeError(
            f"Facebook Video start thất bại: {_extract_error_message(start_resp)}"
        )
    start_data = start_resp.json() or {}
    session_id = str(start_data.get("upload_session_id") or "").strip()
    video_id = str(start_data.get("video_id") or "").strip()
    start_offset = int(start_data.get("start_offset") or 0)
    end_offset = int(start_data.get("end_offset") or 0)
    if not session_id:
        raise RuntimeError("Facebook không trả về upload_session_id")

    last_pct = -1
    with file_path.open("rb") as handle:
        while start_offset < end_offset and start_offset < file_size:
            handle.seek(start_offset)
            chunk = handle.read(end_offset - start_offset)
            if not chunk:
                break
            tr_resp = requests.post(
                f"{FB_GRAPH_VIDEO_BASE}/{page_id}/videos",
                headers={"Authorization": f"Bearer {page_token}"},
                params=proof_params,
                data={
                    "upload_phase": "transfer",
                    "upload_session_id": session_id,
                    "start_offset": str(start_offset),
                },
                files={
                    "video_file_chunk": (
                        "chunk.mp4",
                        chunk,
                        "application/octet-stream",
                    )
                },
                timeout=300,
                allow_redirects=False,
            )
            if tr_resp.status_code != 200:
                raise RuntimeError(
                    f"Facebook Video transfer thất bại: {_extract_error_message(tr_resp)}"
                )
            tr_data = tr_resp.json() or {}
            next_start = int(tr_data.get("start_offset") or end_offset)
            next_end = int(tr_data.get("end_offset") or next_start)
            if next_start <= start_offset and next_start < file_size:
                raise RuntimeError("Facebook trả về offset chunk không tiến triển")
            start_offset = next_start
            end_offset = next_end
            pct = min(95, int(start_offset * 100 / file_size))
            if on_progress and pct != last_pct:
                last_pct = pct
                on_progress(pct)

    vid_finish_data: dict[str, Any] = {
        "upload_phase": "finish",
        "upload_session_id": session_id,
        "title": (title.strip() or file_path.stem)[:255],
        "description": description.strip()[:5000],
        "published": "false" if scheduled_publish_ts else "true",
    }
    if scheduled_publish_ts:
        vid_finish_data["scheduled_publish_time"] = str(scheduled_publish_ts)

    finish_resp = requests.post(
        f"{FB_GRAPH_VIDEO_BASE}/{page_id}/videos",
        headers={"Authorization": f"Bearer {page_token}"},
        params=proof_params,
        data=vid_finish_data,
        timeout=60,
        allow_redirects=False,
    )
    if finish_resp.status_code != 200 or finish_resp.json().get("success") is False:
        raise RuntimeError(
            f"Xuất bản Facebook Video thất bại: {_extract_error_message(finish_resp)}"
        )
    if on_progress:
        on_progress(100)
    vid_res: dict[str, Any] = {
        "platform": "facebook",
        "mode": "video",
        "page_id": page_id,
        "page_name": page_name,
        "success": True,
        "video_id": video_id,
        "url": f"https://www.facebook.com/{page_id}/videos/{video_id}",
        "remote_status": "scheduled" if scheduled_publish_ts else "published",
    }
    if scheduled_publish_ts:
        vid_res["video_state"] = "SCHEDULED"
        vid_res["scheduled_at"] = sched_iso
    return vid_res


def _resolve_task_video_file(task_id: str, task: dict[str, Any], requested_file: str) -> Path:
    from studio.backend import r2_storage

    base_dir = Path(utils.task_dir()).resolve()
    task_root = (base_dir / task_id).resolve()
    if not task_root.is_relative_to(base_dir):
        raise StudioHttpError(404, "Không tìm thấy thư mục video", "TASK_DIR_NOT_FOUND")
    if not task_root.is_dir():
        if not r2_storage.is_r2_enabled():
            raise StudioHttpError(404, "Không tìm thấy thư mục video", "TASK_DIR_NOT_FOUND")
        task_root.mkdir(parents=True, exist_ok=True)

    cleaned_req = requested_file.strip()
    if cleaned_req:
        if cleaned_req.startswith("/tasks/"):
            rel = cleaned_req.removeprefix("/tasks/").lstrip("/")
            candidate = (base_dir / rel).resolve()
        else:
            raw_path = Path(cleaned_req)
            candidate = (
                raw_path.resolve()
                if raw_path.is_absolute()
                else (task_root / raw_path).resolve()
            )
        if not candidate.is_relative_to(task_root):
            raise StudioHttpError(
                403, "Đường dẫn tệp video nằm ngoài thư mục tác vụ", "FORBIDDEN_VIDEO_PATH"
            )
        if not candidate.is_file() and r2_storage.is_r2_enabled():
            r2_key = r2_storage.build_r2_key("task", task_id, candidate.name)
            r2_storage.download_to_path(r2_key, candidate)
        if not candidate.is_file():
            raise StudioHttpError(404, "Không tìm thấy tệp video đã chọn", "VIDEO_NOT_FOUND")
        return candidate

    candidates: list[Path] = []
    for key in ("videos", "combined_videos"):
        for item in task.get(key) or []:
            if not isinstance(item, str):
                continue
            if item.startswith("r2://"):
                fname = Path(item.removeprefix("r2://")).name
                p = (task_root / fname).resolve()
            elif item.startswith("/tasks/"):
                p = (base_dir / item.removeprefix("/tasks/").lstrip("/")).resolve()
            else:
                p = (task_root / Path(item.replace("\\", "/")).name).resolve() if not Path(item).is_file() else Path(item).resolve()
            if p.is_relative_to(task_root):
                if not p.is_file() and r2_storage.is_r2_enabled():
                    try:
                        r2_key = r2_storage.build_r2_key("task", task_id, p.name)
                        r2_storage.download_to_path(r2_key, p)
                    except StudioHttpError:
                        pass
                if p.is_file():
                    candidates.append(p)
    if not candidates:
        candidates = sorted(task_root.glob("final-*.mp4"))

    if not candidates:
        raise StudioHttpError(400, "Tác vụ chưa có tệp video hoàn tất", "VIDEO_NOT_READY")
    return candidates[0]


def _patch_task_fields(task_id: str, **fields: Any) -> None:
    if hasattr(sm.state, "patch_task"):
        sm.state.patch_task(task_id, **fields)
        return
    cur = sm.state.get_task(task_id) or {}
    sm.state.update_task(
        task_id,
        state=int(cur.get("state", 1)),
        progress=int(cur.get("progress", 100)),
        **fields,
    )


def _build_studio_video_lookup() -> dict[tuple[str, str], dict[str, str]]:
    from studio.backend import project_store

    lookup: dict[tuple[str, str], dict[str, str]] = {}
    links = project_store.list_task_links()
    tasks, _ = sm.state.get_all_tasks(1, 500)
    for task in tasks:
        tid = str(task.get("task_id") or "")
        link = links.get(tid) or {}
        snap = link.get("params_snapshot") or {}
        draft = link.get("publish_draft") or {}
        params = task.get("params") or {}
        tl_id = str(task.get("timeline_id") or snap.get("timeline_id") or "")
        proj_id = str(link.get("project_id") or "")
        ep_title = _sanitize_untrusted_label(
            draft.get("title") or snap.get("video_subject") or params.get("video_subject") or "",
            120,
        )
        sched_at = str(task.get("cross_post_scheduled_at") or draft.get("scheduled_at") or "").strip()
        for entry in task.get("cross_post_results") or []:
            if not isinstance(entry, dict) or not entry.get("success"):
                continue
            plat = str(entry.get("platform") or "").strip().lower()
            vid = str(entry.get("video_id") or "").strip()
            if plat in {"youtube", "facebook"} and vid:
                meta: dict[str, str] = {
                    "task_id": tid,
                    "timeline_id": tl_id,
                    "project_id": proj_id,
                }
                if ep_title:
                    meta["episode_title"] = ep_title
                if sched_at:
                    meta["scheduled_at"] = sched_at
                lookup[(plat, vid)] = meta
    return lookup


def _parse_int(val: Any) -> int:
    try:
        return int(float(val or 0))
    except (TypeError, ValueError):
        return 0


def _parse_float(val: Any) -> float:
    try:
        return round(float(val or 0.0), 2)
    except (TypeError, ValueError):
        return 0.0


def _parse_iso8601_duration_sec(raw: Any) -> float:
    match = _ISO8601_DURATION_RE.match(str(raw or "").strip().upper())
    if not match:
        return 0.0
    hours = int(match.group(1) or 0)
    minutes = int(match.group(2) or 0)
    seconds = float(match.group(3) or 0.0)
    return round(hours * 3600 + minutes * 60 + seconds, 2)


def _normalize_epoch_or_iso_utc(raw: Any) -> str:
    if isinstance(raw, bool) or raw is None:
        return ""
    if isinstance(raw, (int, float)):
        if raw <= 0:
            return ""
        return (
            datetime.fromtimestamp(float(raw), tz=timezone.utc)
            .replace(microsecond=0)
            .isoformat()
            .replace("+00:00", "Z")
        )
    text = str(raw).strip()
    if not text:
        return ""
    if text.isdigit():
        val = int(text)
        if val <= 0:
            return ""
        return (
            datetime.fromtimestamp(float(val), tz=timezone.utc)
            .replace(microsecond=0)
            .isoformat()
            .replace("+00:00", "Z")
        )
    return text


def _sanitize_social_permalink(raw_url: Any, fallback_url: str) -> str:
    clean = str(raw_url or "").strip()
    if not clean or _CONTROL_CHARS_RE.search(clean):
        return fallback_url
    if clean.startswith("/"):
        clean = f"https://www.facebook.com{clean}"
    parsed = urlsplit(clean)
    host = (parsed.hostname or "").lower().rstrip(".")
    if parsed.scheme != "https" or not host:
        return fallback_url
    if not any(host == d or host.endswith(f".{d}") for d in _ALLOWED_SOCIAL_PERMALINK_DOMAINS):
        return fallback_url
    return clean


def _fetch_youtube_analytics(
    store: dict[str, Any],
    *,
    days: int,
    limit: int,
    lookup: dict[tuple[str, str], dict[str, str]],
    channel_id: str = "",
    strict_target: bool = False,
) -> dict[str, Any]:
    yt = store["youtube"]
    channels = [c for c in (yt.get("channels") or []) if isinstance(c, dict) and c.get("id")]
    wanted = channel_id.strip()
    if wanted:
        ch = _resolve_youtube_channel(store, wanted)
        if ch is None:
            return {
                "connected": False,
                "analytics_warning": "Kênh YouTube của dự án chưa được kết nối",
            }
    elif strict_target:
        ch = _resolve_youtube_channel(store, "")
        if ch is None:
            return {
                "connected": False,
                "analytics_warning": "Dự án chưa gán kênh YouTube" if channels else "",
            }
    else:
        ch = _resolve_youtube_channel(store, "") or (channels[0] if channels else None)
    if ch is None:
        return {"connected": False}
    target_cid = str(ch.get("id") or "")
    token = ensure_youtube_access_token(channel_id=target_cid)
    headers = {"Authorization": f"Bearer {token}"}
    out: dict[str, Any] = {
        "connected": True,
        "channel_id": target_cid,
        "channel_title": _sanitize_untrusted_label(ch.get("title") or target_cid),
        "channel_totals": {},
        "period_metrics": {},
        "traffic_sources": [],
        "countries": [],
        "devices": [],
        "tier1_views_share_pct": 0.0,
        "analytics_lag_pending": False,
        "videos": [],
        "analytics_warning": "",
    }

    def _yt_get_with_refresh(url: str, *, params: dict[str, str], timeout: int) -> Any:
        nonlocal token, headers
        resp = requests.get(url, params=params, headers=headers, timeout=timeout, allow_redirects=False)
        if resp.status_code == 401:
            token = ensure_youtube_access_token(channel_id=target_cid, force_refresh=True)
            headers = {"Authorization": f"Bearer {token}"}
            resp = requests.get(url, params=params, headers=headers, timeout=timeout, allow_redirects=False)
        return resp

    def _yt_query_with_engaged_fallback(params: dict[str, str], fallback_metrics: str) -> Any:
        resp = _yt_get_with_refresh(YOUTUBE_ANALYTICS_URL, params=params, timeout=20)
        if resp.status_code == 400:
            resp = _yt_get_with_refresh(
                YOUTUBE_ANALYTICS_URL,
                params={**params, "metrics": fallback_metrics},
                timeout=20,
            )
        return resp

    uploads_playlist_id = ""
    try:
        ch_resp = _yt_get_with_refresh(
            YOUTUBE_CHANNELS_URL,
            params={"part": "snippet,statistics,contentDetails", "mine": "true"},
            timeout=15,
        )
        if ch_resp.status_code == 200:
            items = (ch_resp.json() or {}).get("items") or []
            if items:
                item0 = items[0]
                stats = item0.get("statistics") or {}
                out["channel_id"] = str(item0.get("id") or out["channel_id"])
                out["channel_title"] = _sanitize_untrusted_label(
                    (item0.get("snippet") or {}).get("title") or out["channel_title"]
                )
                out["channel_totals"] = {
                    "subscribers": _parse_int(stats.get("subscriberCount")),
                    "views": _parse_int(stats.get("viewCount")),
                    "videos": _parse_int(stats.get("videoCount")),
                }
                uploads_playlist_id = str(
                    (((item0.get("contentDetails") or {}).get("relatedPlaylists") or {}).get("uploads") or "")
                ).strip()
    except requests.RequestException as exc:
        out["analytics_warning"] = f"channel_stats_error: {str(exc)[:120]}"

    end_date = datetime.now(tz=timezone.utc).date()
    start_date = end_date - timedelta(days=max(0, days - 1))
    s_iso, e_iso = start_date.isoformat(), end_date.isoformat()

    period_video_metrics: dict[str, dict[str, Any]] = {}
    ov_fallback_metrics = (
        "views,estimatedMinutesWatched,averageViewDuration,"
        "averageViewPercentage,likes,comments,shares,"
        "subscribersGained,subscribersLost"
    )
    ov_primary_metrics = (
        "views,engagedViews,estimatedMinutesWatched,averageViewDuration,"
        "averageViewPercentage,likes,comments,shares,"
        "subscribersGained,subscribersLost"
    )
    try:
        ov_resp = _yt_query_with_engaged_fallback(
            {
                "ids": "channel==MINE",
                "startDate": s_iso,
                "endDate": e_iso,
                "metrics": ov_primary_metrics,
            },
            ov_fallback_metrics,
        )
        if ov_resp.status_code == 200:
            ov = ov_resp.json() or {}
            cols = [c.get("name") for c in (ov.get("columnHeaders") or [])]
            rows = ov.get("rows") or []
            if rows and cols:
                row_map = dict(zip(cols, rows[0]))
                period_metrics: dict[str, Any] = {
                    "views": _parse_int(row_map.get("views")),
                    "estimated_minutes_watched": _parse_float(row_map.get("estimatedMinutesWatched")),
                    "average_view_duration_sec": _parse_float(row_map.get("averageViewDuration")),
                    "average_view_percentage": _parse_float(row_map.get("averageViewPercentage")),
                    "likes": _parse_int(row_map.get("likes")),
                    "comments": _parse_int(row_map.get("comments")),
                    "shares": _parse_int(row_map.get("shares")),
                    "subscribers_gained": _parse_int(row_map.get("subscribersGained")),
                    "subscribers_lost": _parse_int(row_map.get("subscribersLost")),
                }
                if "engagedViews" in row_map and row_map.get("engagedViews") is not None:
                    engaged = _parse_int(row_map.get("engagedViews"))
                    period_metrics["engaged_views"] = engaged
                    if period_metrics["views"] > 0:
                        period_metrics["engaged_view_rate_pct"] = round(
                            engaged / period_metrics["views"] * 100.0, 1
                        )
                out["period_metrics"] = period_metrics
        elif ov_resp.status_code in (401, 403):
            out["analytics_warning"] = (
                "Thiếu quyền yt-analytics.readonly hoặc chưa bật YouTube Analytics API; "
                "hãy kết nối lại YouTube để xem chỉ số giữ chân."
            )
        else:
            out["analytics_warning"] = _sanitize_untrusted_label(
                _extract_error_message(ov_resp), 160
            )
    except requests.RequestException as exc:
        out["analytics_warning"] = f"analytics_network_error: {str(exc)[:120]}"

    if not out["analytics_warning"]:
        vid_fallback_metrics = (
            "views,estimatedMinutesWatched,averageViewDuration,"
            "averageViewPercentage,likes,comments,shares"
        )
        vid_primary_metrics = (
            "views,engagedViews,estimatedMinutesWatched,averageViewDuration,"
            "averageViewPercentage,likes,comments,shares"
        )
        try:
            vid_rep = _yt_query_with_engaged_fallback(
                {
                    "ids": "channel==MINE",
                    "startDate": s_iso,
                    "endDate": e_iso,
                    "dimensions": "video",
                    "metrics": vid_primary_metrics,
                    "sort": "-views",
                    "maxResults": str(limit),
                },
                vid_fallback_metrics,
            )
            if vid_rep.status_code == 200:
                vp = vid_rep.json() or {}
                vcols = [c.get("name") for c in (vp.get("columnHeaders") or [])]
                for row in vp.get("rows") or []:
                    rmap = dict(zip(vcols, row))
                    vid_id = str(rmap.get("video") or "").strip()
                    if vid_id:
                        v_metrics: dict[str, Any] = {
                            "views_period": _parse_int(rmap.get("views")),
                            "estimated_minutes_watched": _parse_float(rmap.get("estimatedMinutesWatched")),
                            "average_view_duration_sec": _parse_float(rmap.get("averageViewDuration")),
                            "average_view_percentage": _parse_float(rmap.get("averageViewPercentage")),
                            "likes_period": _parse_int(rmap.get("likes")),
                            "comments_period": _parse_int(rmap.get("comments")),
                            "shares_period": _parse_int(rmap.get("shares")),
                        }
                        if "engagedViews" in rmap and rmap.get("engagedViews") is not None:
                            engaged = _parse_int(rmap.get("engagedViews"))
                            v_metrics["engaged_views"] = engaged
                            if v_metrics["views_period"] > 0:
                                v_metrics["engaged_view_rate_pct"] = round(
                                    engaged / v_metrics["views_period"] * 100.0, 1
                                )
                        period_video_metrics[vid_id] = v_metrics
        except requests.RequestException:
            pass

        try:
            src_rep = _yt_get_with_refresh(
                YOUTUBE_ANALYTICS_URL,
                params={
                    "ids": "channel==MINE",
                    "startDate": s_iso,
                    "endDate": e_iso,
                    "dimensions": "insightTrafficSourceType",
                    "metrics": "views,estimatedMinutesWatched",
                    "sort": "-views",
                },
                timeout=20,
            )
            if src_rep.status_code == 200:
                sp = src_rep.json() or {}
                scols = [c.get("name") for c in (sp.get("columnHeaders") or [])]
                for row in (sp.get("rows") or [])[:12]:
                    rmap = dict(zip(scols, row))
                    out["traffic_sources"].append(
                        {
                            "source": _sanitize_untrusted_label(rmap.get("insightTrafficSourceType"), 64),
                            "views": _parse_int(rmap.get("views")),
                            "estimated_minutes_watched": _parse_float(rmap.get("estimatedMinutesWatched")),
                        }
                    )
        except requests.RequestException:
            pass

        try:
            country_rep = _yt_get_with_refresh(
                YOUTUBE_ANALYTICS_URL,
                params={
                    "ids": "channel==MINE",
                    "startDate": s_iso,
                    "endDate": e_iso,
                    "dimensions": "country",
                    "metrics": "views,estimatedMinutesWatched,averageViewDuration,averageViewPercentage",
                    "sort": "-views",
                    "maxResults": "15",
                },
                timeout=20,
            )
            if country_rep.status_code == 200:
                cp = country_rep.json() or {}
                ccols = [c.get("name") for c in (cp.get("columnHeaders") or [])]
                country_rows: list[dict[str, Any]] = []
                for row in (cp.get("rows") or [])[:15]:
                    rmap = dict(zip(ccols, row))
                    code = _sanitize_untrusted_label(rmap.get("country"), 8).upper()
                    if not code:
                        continue
                    country_rows.append(
                        {
                            "country": code,
                            "views": _parse_int(rmap.get("views")),
                            "estimated_minutes_watched": _parse_float(
                                rmap.get("estimatedMinutesWatched")
                            ),
                            "average_view_duration_sec": _parse_float(
                                rmap.get("averageViewDuration")
                            ),
                            "average_view_percentage": _parse_float(
                                rmap.get("averageViewPercentage")
                            ),
                        }
                    )
                denom = max(
                    _parse_int(out["period_metrics"].get("views")),
                    sum(item["views"] for item in country_rows),
                )
                for item in country_rows:
                    item["views_share_pct"] = (
                        round(item["views"] / denom * 100.0, 1) if denom > 0 else 0.0
                    )
                    out["countries"].append(item)
                tier1_views = sum(
                    c["views"] for c in out["countries"] if c["country"] in _TIER1_COUNTRY_CODES
                )
                out["tier1_views_share_pct"] = (
                    round(tier1_views / denom * 100.0, 1) if denom > 0 else 0.0
                )
        except requests.RequestException:
            pass

        try:
            dev_params = {
                "ids": "channel==MINE",
                "startDate": s_iso,
                "endDate": e_iso,
                "dimensions": "deviceType",
                "metrics": "views,estimatedMinutesWatched",
                "sort": "-views",
            }
            dev_rep = _yt_get_with_refresh(YOUTUBE_ANALYTICS_URL, params=dev_params, timeout=20)
            if dev_rep.status_code == 400:
                dev_params_no_sort = {k: v for k, v in dev_params.items() if k != "sort"}
                dev_rep = _yt_get_with_refresh(
                    YOUTUBE_ANALYTICS_URL, params=dev_params_no_sort, timeout=20
                )
            if dev_rep.status_code == 200:
                dp = dev_rep.json() or {}
                dcols = [c.get("name") for c in (dp.get("columnHeaders") or [])]
                dev_rows: list[dict[str, Any]] = []
                for row in dp.get("rows") or []:
                    rmap = dict(zip(dcols, row))
                    dtype = _sanitize_untrusted_label(rmap.get("deviceType"), 32).upper()
                    if not dtype:
                        continue
                    dev_rows.append(
                        {
                            "device_type": dtype,
                            "views": _parse_int(rmap.get("views")),
                            "estimated_minutes_watched": _parse_float(
                                rmap.get("estimatedMinutesWatched")
                            ),
                        }
                    )
                dev_rows.sort(key=lambda item: item["views"], reverse=True)
                dev_denom = sum(d["views"] for d in dev_rows)
                for item in dev_rows:
                    item["views_share_pct"] = (
                        round(item["views"] / dev_denom * 100.0, 1) if dev_denom > 0 else 0.0
                    )
                    out["devices"].append(item)
        except requests.RequestException:
            pass

    upload_vid_ids: list[str] = []
    # Only query uploads playlist when channels.list returned contentDetails.relatedPlaylists.uploads.
    if uploads_playlist_id:
        try:
            pl_resp = _yt_get_with_refresh(
                YOUTUBE_PLAYLIST_ITEMS_URL,
                params={
                    "part": "contentDetails",
                    "playlistId": uploads_playlist_id,
                    "maxResults": str(min(50, limit)),
                },
                timeout=15,
            )
            if pl_resp.status_code == 200:
                for it in (pl_resp.json() or {}).get("items") or []:
                    vid_id = str((it.get("contentDetails") or {}).get("videoId") or "").strip()
                    if vid_id:
                        upload_vid_ids.append(vid_id)
        except requests.RequestException:
            pass

    studio_yt_ids = [vid for (plat, vid) in lookup if plat == "youtube"]
    all_vid_ids: list[str] = []
    for vid in [*period_video_metrics.keys(), *studio_yt_ids, *upload_vid_ids]:
        if vid and vid not in all_vid_ids:
            all_vid_ids.append(vid)
    all_vid_ids = all_vid_ids[:limit]

    meta_by_id: dict[str, dict[str, Any]] = {}
    if all_vid_ids:
        try:
            v_resp = _yt_get_with_refresh(
                YOUTUBE_VIDEOS_URL,
                params={
                    "part": "snippet,statistics,status,contentDetails",
                    "id": ",".join(all_vid_ids),
                },
                timeout=15,
            )
            if v_resp.status_code == 200:
                for item in (v_resp.json() or {}).get("items") or []:
                    vid = str(item.get("id") or "").strip()
                    if not vid:
                        continue
                    sn = item.get("snippet") or {}
                    st = item.get("status") or {}
                    stat = item.get("statistics") or {}
                    cd = item.get("contentDetails") or {}
                    meta_by_id[vid] = {
                        "title": _sanitize_untrusted_label(sn.get("title"), 120),
                        "published_at": str(sn.get("publishedAt") or ""),
                        "publish_at": str(st.get("publishAt") or ""),
                        "privacy_status": str(st.get("privacyStatus") or ""),
                        "duration_sec": _parse_iso8601_duration_sec(cd.get("duration")),
                        "views_total": _parse_int(stat.get("viewCount")),
                        "likes_total": _parse_int(stat.get("likeCount")),
                        "comments_total": _parse_int(stat.get("commentCount")),
                    }
        except requests.RequestException:
            pass

    for vid in all_vid_ids:
        link_meta = lookup.get(("youtube", vid)) or {}
        fallback_url = f"https://youtu.be/{vid}"
        merged: dict[str, Any] = {
            "video_id": vid,
            "url": _sanitize_social_permalink(fallback_url, fallback_url),
            **meta_by_id.get(vid, {}),
            **period_video_metrics.get(vid, {}),
            **link_meta,
        }
        if not merged.get("title") and link_meta.get("episode_title"):
            merged["title"] = link_meta["episode_title"]
        out["videos"].append(merged)
    has_live_views = _parse_int(out["channel_totals"].get("views")) > 0 or any(
        _parse_int(v.get("views_total")) > 0 for v in out["videos"]
    )
    out["analytics_lag_pending"] = bool(
        not out["analytics_warning"]
        and _parse_int(out["period_metrics"].get("views")) == 0
        and has_live_views
    )
    return out


def _fetch_facebook_analytics(
    store: dict[str, Any],
    *,
    limit: int,
    lookup: dict[tuple[str, str], dict[str, str]],
    page_id: str = "",
    strict_target: bool = False,
) -> dict[str, Any]:
    fb = store["facebook"]
    pages = fb.get("pages") or []
    wanted = page_id.strip()
    if wanted:
        page = next((p for p in pages if p["id"] == wanted), None)
        if page is None:
            return {
                "connected": False,
                "analytics_warning": "Fanpage của dự án chưa được kết nối",
            }
    elif strict_target:
        page = pages[0] if len(pages) == 1 else None
        if page is None:
            return {
                "connected": False,
                "analytics_warning": "Dự án chưa gán Fanpage" if pages else "",
            }
    else:
        default_id = str(fb.get("default_page_id") or "")
        page = next((p for p in pages if p["id"] == default_id), None) or (
            pages[0] if pages else None
        )
    if page is None:
        return {"connected": False}

    page_id = str(page["id"])
    page_tok = str(page["access_token"])
    app_secret = str(fb.get("app_secret") or "")
    headers = {"Authorization": f"Bearer {page_tok}"}
    proof = _fb_proof_params(page_tok, app_secret)
    out: dict[str, Any] = {
        "connected": True,
        "page_id": page_id,
        "page_name": _sanitize_untrusted_label(page.get("name") or page_id),
        "page_totals": {},
        "summary_totals": {},
        "videos": [],
        "analytics_warning": "",
    }
    try:
        pg_resp = requests.get(
            f"{FB_GRAPH_BASE}/{page_id}",
            params={"fields": "id,name,followers_count,fan_count", **proof},
            headers=headers,
            timeout=15,
            allow_redirects=False,
        )
        if pg_resp.status_code == 200:
            pg = pg_resp.json() or {}
            out["page_name"] = _sanitize_untrusted_label(pg.get("name") or out["page_name"])
            out["page_totals"] = {
                "followers_count": _parse_int(pg.get("followers_count")),
                "fan_count": _parse_int(pg.get("fan_count")),
            }
    except requests.RequestException as exc:
        out["analytics_warning"] = f"page_stats_error: {str(exc)[:120]}"

    fb_fields = (
        "id,title,description,created_time,length,permalink_url,"
        "published,scheduled_publish_time,views,likes.summary(true),comments.summary(true)"
    )
    vid_ids: list[str] = []
    video_meta: dict[str, dict[str, Any]] = {}

    def _ingest_fb_item(item: dict[str, Any], default_kind: str) -> None:
        vid = str(item.get("id") or "").strip()
        if not vid:
            return
        if vid not in vid_ids:
            vid_ids.append(vid)
        fallback_url = (
            f"https://www.facebook.com/reel/{vid}"
            if default_kind == "reel"
            else f"https://www.facebook.com/watch/?v={vid}"
        )
        prev = video_meta.get(vid, {})
        raw_title = item.get("title") or item.get("description") or ""
        merged: dict[str, Any] = {
            **prev,
            "title": _sanitize_untrusted_label(raw_title, 120) or prev.get("title", ""),
            "created_time": str(item.get("created_time") or prev.get("created_time") or ""),
            "length_sec": _parse_float(item.get("length") or prev.get("length_sec")),
            "url": _sanitize_social_permalink(
                item.get("permalink_url") or prev.get("url"), fallback_url
            ),
            "published": bool(item.get("published", prev.get("published", True))),
            "scheduled_publish_time": (
                _normalize_epoch_or_iso_utc(item.get("scheduled_publish_time"))
                or str(prev.get("scheduled_publish_time") or "")
            ),
        }
        if "views" in item:
            merged["views_count"] = _parse_int(item.get("views"))
        if "likes" in item:
            merged["likes_count"] = _parse_int(
                ((item.get("likes") or {}).get("summary") or {}).get("total_count")
            )
        if "comments" in item:
            merged["comments_count"] = _parse_int(
                ((item.get("comments") or {}).get("summary") or {}).get("total_count")
            )
        video_meta[vid] = merged

    for edge, default_kind in (("video_reels", "reel"), ("videos", "video")):
        try:
            list_resp = requests.get(
                f"{FB_GRAPH_BASE}/{page_id}/{edge}",
                params={
                    "fields": fb_fields,
                    "limit": str(limit),
                    **proof,
                },
                headers=headers,
                timeout=15,
                allow_redirects=False,
            )
            if list_resp.status_code == 200:
                for item in (list_resp.json() or {}).get("data") or []:
                    if isinstance(item, dict):
                        _ingest_fb_item(item, default_kind)
            elif list_resp.status_code in (401, 403) and not out["analytics_warning"]:
                out["analytics_warning"] = (
                    "Thiếu quyền read_insights hoặc pages_read_engagement trên token Facebook."
                )
        except requests.RequestException:
            pass

    for (plat, vid) in lookup:
        if plat == "facebook" and vid and vid not in vid_ids:
            vid_ids.append(vid)
    vid_ids = vid_ids[:limit]

    def _parse_fb_metrics(payload: Any) -> dict[str, int | float]:
        metrics: dict[str, int | float] = {}
        rows = (payload or {}).get("data") or [] if isinstance(payload, dict) else []
        for row in rows:
            if not isinstance(row, dict):
                continue
            mname = str(row.get("name") or "").strip()
            vals = row.get("values") or []
            raw_val = vals[0].get("value") if vals and isinstance(vals[0], dict) else None
            if mname and isinstance(raw_val, (int, float)) and not isinstance(raw_val, bool):
                metrics[mname] = raw_val
        return metrics

    def _request_video_insights(vid: str, metric_csv: str) -> tuple[int, dict[str, int | float]]:
        try:
            ins_r = requests.get(
                f"{FB_GRAPH_BASE}/{vid}/video_insights",
                params={"metric": metric_csv, **proof},
                headers=headers,
                timeout=15,
                allow_redirects=False,
            )
            if ins_r.status_code == 200:
                return 200, _parse_fb_metrics(ins_r.json())
            return int(ins_r.status_code), {}
        except requests.RequestException:
            return 0, {}

    def _discover_and_fetch_first_insight(
        vid: str,
    ) -> tuple[int, dict[str, int | float], list[str]]:
        # Meta rejects or empties batches on unsupported metrics; probe once on video 1.
        all_candidates = (*_FB_REEL_CORE_METRICS, *_FB_REEL_EXTENDED_METRICS)
        st, metrics = _request_video_insights(vid, ",".join(all_candidates))
        if st in (401, 403) or st == 0:
            return st, {}, []
        if st == 200 and metrics:
            return 200, metrics, [m for m in all_candidates if m in metrics]

        active: list[str] = []
        merged: dict[str, int | float] = {}
        core_st, core_m = _request_video_insights(vid, ",".join(_FB_REEL_CORE_METRICS))
        if core_st in (401, 403) or core_st == 0:
            return core_st, merged, active
        if core_st == 200 and core_m:
            active.extend(m for m in _FB_REEL_CORE_METRICS if m in core_m)
            merged.update(core_m)
        else:
            for metric in _FB_REEL_CORE_METRICS:
                m_st, m_vals = _request_video_insights(vid, metric)
                if m_st in (401, 403) or m_st == 0:
                    return m_st, merged, active
                if m_st == 200 and m_vals:
                    active.append(metric)
                    merged.update(m_vals)

        for metric in _FB_REEL_EXTENDED_METRICS:
            m_st, m_vals = _request_video_insights(vid, metric)
            if m_st in (401, 403) or m_st == 0:
                return m_st, merged, active
            if m_st == 200 and m_vals:
                active.append(metric)
                merged.update(m_vals)
        return 200, merged, active

    entries_by_vid: dict[str, dict[str, Any]] = {}
    published_vids: list[str] = []
    for vid in vid_ids:
        meta = video_meta.get(vid, {})
        link_meta = lookup.get(("facebook", vid)) or {}
        fallback_url = f"https://www.facebook.com/reel/{vid}"
        entry: dict[str, Any] = {
            "video_id": vid,
            "url": _sanitize_social_permalink(meta.get("url") or fallback_url, fallback_url),
            "published": bool(meta.get("published", True)),
            "scheduled_publish_time": str(meta.get("scheduled_publish_time") or ""),
            **meta,
            **link_meta,
            "metrics": {},
        }
        # Only hit /{vid} when the list response lacked the video or omitted likes summary.
        if vid not in video_meta or "likes_count" not in meta:
            try:
                meta_r = requests.get(
                    f"{FB_GRAPH_BASE}/{vid}",
                    params={"fields": fb_fields, **proof},
                    headers=headers,
                    timeout=15,
                    allow_redirects=False,
                )
                if meta_r.status_code == 200:
                    md = meta_r.json() or {}
                    if not entry.get("title"):
                        entry["title"] = _sanitize_untrusted_label(
                            md.get("title") or md.get("description"), 120
                        )
                    entry["created_time"] = str(
                        md.get("created_time") or entry.get("created_time") or ""
                    )
                    entry["length_sec"] = _parse_float(md.get("length") or entry.get("length_sec"))
                    if md.get("permalink_url"):
                        entry["url"] = _sanitize_social_permalink(
                            md.get("permalink_url"), entry["url"]
                        )
                    if "published" in md:
                        entry["published"] = bool(md.get("published"))
                    sched = _normalize_epoch_or_iso_utc(md.get("scheduled_publish_time"))
                    if sched:
                        entry["scheduled_publish_time"] = sched
                    if "views" in md:
                        entry["views_count"] = _parse_int(md.get("views"))
                    entry["likes_count"] = _parse_int(
                        ((md.get("likes") or {}).get("summary") or {}).get("total_count")
                    )
                    entry["comments_count"] = _parse_int(
                        ((md.get("comments") or {}).get("summary") or {}).get("total_count")
                    )
            except requests.RequestException:
                pass
        if not entry.get("title") and entry.get("episode_title"):
            entry["title"] = entry["episode_title"]
        entries_by_vid[vid] = entry
        if entry.get("published") is not False:
            published_vids.append(vid)
        out["videos"].append(entry)

    # Probe the first published video so missing read_insights short-circuits immediately.
    if published_vids:
        first_vid = published_vids[0]
        first_status, first_metrics, active_metrics = _discover_and_fetch_first_insight(first_vid)
        entries_by_vid[first_vid]["metrics"] = first_metrics
        if first_status in (401, 403):
            if not out["analytics_warning"]:
                out["analytics_warning"] = (
                    "Token Facebook thiếu quyền read_insights để đọc thống kê video."
                )
        elif active_metrics and len(published_vids) > 1:
            active_csv = ",".join(active_metrics)
            core_fallback_csv = ",".join(
                m for m in ("blue_reels_play_count", "fb_reels_replay_count") if m in active_metrics
            )

            def _fetch_remaining_insight(vid: str) -> tuple[int, dict[str, int | float]]:
                st_code, metrics = _request_video_insights(vid, active_csv)
                if (
                    (st_code != 200 or not metrics)
                    and st_code not in (401, 403, 0)
                    and core_fallback_csv
                    and core_fallback_csv != active_csv
                ):
                    return _request_video_insights(vid, core_fallback_csv)
                return st_code, metrics

            remaining = published_vids[1:]
            with ThreadPoolExecutor(max_workers=4, thread_name_prefix="studio-fb-insights") as pool:
                for vid, (st_code, metrics) in zip(
                    remaining, pool.map(_fetch_remaining_insight, remaining)
                ):
                    entries_by_vid[vid]["metrics"] = metrics
                    if st_code in (401, 403) and not out["analytics_warning"]:
                        out["analytics_warning"] = (
                            "Token Facebook thiếu quyền read_insights để đọc thống kê video."
                        )

    total_plays = 0
    total_replays = 0
    total_reach = 0
    total_views_3s = 0
    total_likes = 0
    total_comments = 0
    weighted_watch_ms = 0.0
    weighted_plays = 0
    published_count = 0
    scheduled_count = 0
    for v in out["videos"]:
        m = v.get("metrics") or {}
        plays = _parse_int(
            m.get("blue_reels_play_count")
            or m.get("fb_reels_total_plays")
            or v.get("views_count")
            or 0
        )
        replays = _parse_int(m.get("fb_reels_replay_count") or 0)
        avg_watch_ms = _parse_float(
            m.get("post_video_avg_time_watched") or m.get("total_video_avg_time_watched") or 0
        )
        total_watch_ms = _parse_float(
            m.get("post_video_view_time") or m.get("total_video_view_total_time") or 0
        )
        if avg_watch_ms <= 0 and total_watch_ms > 0 and plays > 0:
            avg_watch_ms = total_watch_ms / plays
        views_3s = _parse_int(m.get("total_video_views") or 0)
        reach = _parse_int(
            m.get("post_total_media_view_unique") or m.get("post_impressions_unique") or 0
        )
        if avg_watch_ms > 0:
            v["avg_watch_time_sec"] = round(avg_watch_ms / 1000.0, 2)
            weight = max(1, plays)
            weighted_watch_ms += avg_watch_ms * weight
            weighted_plays += weight
        if total_watch_ms > 0:
            v["total_watch_time_sec"] = round(total_watch_ms / 1000.0, 1)
        if views_3s > 0:
            v["views_3s"] = views_3s
            if plays > 0:
                v["hold_3s_pct"] = round(views_3s / plays * 100.0, 1)
        if plays > 0 and replays > 0:
            v["replay_rate_pct"] = round(replays / plays * 100.0, 1)
        if reach > 0:
            v["reach"] = reach
        total_plays += plays
        total_replays += replays
        total_reach += reach
        total_views_3s += views_3s
        total_likes += _parse_int(v.get("likes_count") or 0)
        total_comments += _parse_int(v.get("comments_count") or 0)
        if v.get("published") is False:
            scheduled_count += 1
        else:
            published_count += 1
    summary_totals: dict[str, int | float] = {
        "plays": total_plays,
        "replays": total_replays,
        "reach": total_reach,
        "likes": total_likes,
        "comments": total_comments,
        "published_count": published_count,
        "scheduled_count": scheduled_count,
    }
    if weighted_plays > 0:
        summary_totals["avg_watch_time_sec"] = round((weighted_watch_ms / weighted_plays) / 1000.0, 2)
    if total_views_3s > 0:
        summary_totals["views_3s"] = total_views_3s
    out["summary_totals"] = summary_totals
    return out


def get_social_analytics(
    *,
    days: int = 28,
    platforms: list[str] | None = None,
    limit: int = 20,
    project_id: str = "",
    force_refresh: bool = False,
) -> dict[str, Any]:
    """Read numeric-only YouTube & Facebook analytics with 120s cache and injection stripping."""
    clamped_days = max(1, min(90, int(days)))
    clamped_limit = max(1, min(50, int(limit)))
    clean_pid = str(project_id or "").strip()
    wanted: list[str] = []
    for raw in platforms or ["youtube", "facebook"]:
        norm = str(raw).strip().lower()
        if norm in {"youtube", "facebook"} and norm not in wanted:
            wanted.append(norm)
    if not wanted:
        wanted = ["youtube", "facebook"]

    cache_key = (",".join(sorted(wanted)), clamped_days, clamped_limit, clean_pid)
    now = time.time()
    with _analytics_lock:
        cached_entry = _analytics_cache.get(cache_key)
        if cached_entry is not None:
            age = now - cached_entry[0]
            ttl = _ANALYTICS_MIN_REFRESH_AGE_SEC if force_refresh else _ANALYTICS_CACHE_TTL_SEC
            if age < ttl:
                return {**cached_entry[1], "cached": True}

    store = social_store.load_store()
    lookup = _build_studio_video_lookup()
    projects_social, _task_to_proj, active_pid = _resolve_projects_social_map()
    target_social = projects_social.get(clean_pid, {}) if clean_pid else projects_social.get(active_pid, {})
    target_yt_cid = str(target_social.get("youtube_channel_id") or "").strip()
    target_fb_pid = str(target_social.get("facebook_page_id") or "").strip()
    strict_target = bool(clean_pid)

    result: dict[str, Any] = {
        "window_days": clamped_days,
        "generated_at": datetime.now(tz=timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z"),
        "cached": False,
        "untrusted_external_metadata": True,
    }
    if "youtube" in wanted:
        result["youtube"] = _fetch_youtube_analytics(
            store,
            days=clamped_days,
            limit=clamped_limit,
            lookup=lookup,
            channel_id=target_yt_cid,
            strict_target=strict_target,
        )
    if "facebook" in wanted:
        result["facebook"] = _fetch_facebook_analytics(
            store,
            limit=clamped_limit,
            lookup=lookup,
            page_id=target_fb_pid,
            strict_target=strict_target,
        )

    # Zero-extra-quota piggyback: reconcile Studio task publish status from already-fetched items.
    piggyback_obs: dict[tuple[str, str], dict[str, str]] = {}
    affected_tids: list[str] = []
    for yv in (result.get("youtube") or {}).get("videos") or []:
        if not isinstance(yv, dict):
            continue
        vid = str(yv.get("video_id") or "").strip()
        tid = str(yv.get("task_id") or "").strip()
        if not vid or not tid or not yv.get("privacy_status"):
            continue
        r_status, p_status, s_iso = _classify_youtube_remote_status(
            {"privacyStatus": yv.get("privacy_status"), "publishAt": yv.get("publish_at")}
        )
        piggyback_obs[("youtube", vid)] = {
            "remote_status": r_status,
            "privacy_status": p_status,
            "scheduled_at": s_iso,
        }
        if tid not in affected_tids:
            affected_tids.append(tid)
    for fv in (result.get("facebook") or {}).get("videos") or []:
        if not isinstance(fv, dict):
            continue
        vid = str(fv.get("video_id") or "").strip()
        tid = str(fv.get("task_id") or "").strip()
        if not vid or not tid or "published" not in fv:
            continue
        r_status, s_iso, raw_url = _classify_facebook_remote_status(
            {
                "published": fv.get("published"),
                "scheduled_publish_time": fv.get("scheduled_publish_time"),
                "permalink_url": fv.get("url"),
            }
        )
        piggyback_obs[("facebook", vid)] = {
            "remote_status": r_status,
            "scheduled_at": s_iso,
            "url": raw_url,
        }
        if tid not in affected_tids:
            affected_tids.append(tid)
    if piggyback_obs:
        for tid in affected_tids:
            try:
                _apply_reconciled_task_observations(tid, piggyback_obs, now=now)
            except Exception:
                pass

    with _analytics_lock:
        _analytics_cache[cache_key] = (now, result)
    return result


def _parse_iso_epoch_utc(raw: Any) -> float:
    text = str(raw or "").strip()
    if not text:
        return 0.0
    normalized = f"{text[:-1]}+00:00" if text.endswith(("Z", "z")) else text
    try:
        dt = datetime.fromisoformat(normalized)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.timestamp()
    except ValueError:
        return 0.0


def _classify_youtube_remote_status(status_obj: dict[str, Any] | None) -> tuple[str, str, str]:
    if status_obj is None:
        return ("removed", "", "")
    upload_st = str(status_obj.get("uploadStatus") or "").strip().lower()
    privacy = str(status_obj.get("privacyStatus") or "").strip().lower()
    pub_at = _normalize_epoch_or_iso_utc(status_obj.get("publishAt"))
    if upload_st in {"failed", "rejected", "deleted"}:
        return ("removed", privacy, "")
    if privacy == "private" and pub_at:
        return ("scheduled", "scheduled", pub_at)
    if privacy in {"public", "unlisted"}:
        return ("published", privacy, "")
    return ("private", privacy or "private", "")


def _classify_facebook_remote_status(meta_obj: dict[str, Any] | None) -> tuple[str, str, str]:
    if meta_obj is None:
        return ("removed", "", "")
    st_block = meta_obj.get("status") if isinstance(meta_obj.get("status"), dict) else {}
    vid_status = str(st_block.get("video_status") or "").strip().lower()
    if vid_status == "error":
        return ("removed", "", "")
    is_pub = meta_obj.get("published")
    sched_iso = _normalize_epoch_or_iso_utc(meta_obj.get("scheduled_publish_time"))
    permalink = str(meta_obj.get("permalink_url") or "").strip()
    if is_pub is False:
        return ("scheduled", sched_iso, permalink)
    return ("published", "", permalink)


def _apply_reconciled_task_observations(
    task_id: str,
    observations: dict[tuple[str, str], dict[str, str]],
    *,
    now: float,
) -> bool:
    from studio.backend import project_store

    with _publish_lock:
        active = _active_publishes.get(task_id)
        if active is not None and not active.done():
            return False

    task = sm.state.get_task(task_id)
    if not isinstance(task, dict) or task.get("cross_post_state") in {"pending", "processing"}:
        return False

    entries = task.get("cross_post_results") or []
    new_entries: list[dict[str, Any]] = []
    entries_changed = False
    observed_any = False

    for raw in entries:
        if not isinstance(raw, dict):
            continue
        entry = dict(raw)
        if entry.get("success") is True:
            plat = str(entry.get("platform") or "").strip().lower()
            vid = str(entry.get("video_id") or "").strip()
            obs = observations.get((plat, vid)) if plat in {"youtube", "facebook"} and vid else None
            if obs is not None and obs.get("remote_status") in VALID_REMOTE_STATUSES:
                observed_any = True
                before = dict(entry)
                r_status = obs["remote_status"]
                entry["remote_status"] = r_status
                entry["remote_checked_at"] = round(now, 3)
                if r_status == "scheduled":
                    if obs.get("scheduled_at"):
                        entry["scheduled_at"] = obs["scheduled_at"]
                    if plat == "youtube":
                        entry["privacy_status"] = "scheduled"
                    else:
                        entry["video_state"] = "SCHEDULED"
                else:
                    entry.pop("scheduled_at", None)
                    if plat == "youtube":
                        if obs.get("privacy_status"):
                            entry["privacy_status"] = obs["privacy_status"]
                    else:
                        entry["video_state"] = (
                            "PUBLISHED" if r_status == "published" else r_status.upper()
                        )
                if obs.get("url"):
                    entry["url"] = _sanitize_social_permalink(
                        obs["url"], str(entry.get("url") or "")
                    )
                if {
                    k: entry.get(k)
                    for k in ("remote_status", "scheduled_at", "privacy_status", "video_state", "url")
                } != {
                    k: before.get(k)
                    for k in ("remote_status", "scheduled_at", "privacy_status", "video_state", "url")
                }:
                    entries_changed = True
        new_entries.append(entry)

    if not observed_any:
        return False

    remaining_schedules = [
        str(e.get("scheduled_at") or "").strip()
        for e in new_entries
        if e.get("success") is True
        and (
            e.get("remote_status") == "scheduled"
            or ("remote_status" not in e and bool(e.get("scheduled_at")))
        )
        and str(e.get("scheduled_at") or "").strip()
    ]
    next_scheduled_at = min(remaining_schedules) if remaining_schedules else None
    prev_sched = task.get("cross_post_scheduled_at") or None
    sched_changed = prev_sched != next_scheduled_at

    _patch_task_fields(
        task_id,
        cross_post_results=new_entries,
        cross_post_scheduled_at=next_scheduled_at,
        cross_post_synced_at=round(now, 3),
    )

    draft_changed = False
    if next_scheduled_at:
        draft_changed = project_store.update_draft_schedule_from_sync(task_id, next_scheduled_at)
    elif any(
        e.get("success") is True and e.get("remote_status") == "published" for e in new_entries
    ):
        draft_changed = project_store.mark_draft_published_from_sync(task_id)

    return entries_changed or sched_changed or draft_changed


def _task_has_scheduled_state(task: dict[str, Any], link: dict[str, Any] | None) -> bool:
    if task.get("cross_post_scheduled_at"):
        return True
    draft = (link or {}).get("publish_draft")
    if isinstance(draft, dict) and draft.get("approval_state") == "scheduled":
        return True
    for e in task.get("cross_post_results") or []:
        if not isinstance(e, dict) or e.get("success") is not True:
            continue
        if e.get("remote_status") == "scheduled":
            return True
        if "remote_status" not in e and bool(e.get("scheduled_at")):
            return True
    return False


def _task_has_pending_first_comment(task: dict[str, Any]) -> bool:
    for e in task.get("cross_post_results") or []:
        if not isinstance(e, dict) or e.get("success") is not True:
            continue
        if (
            e.get("first_comment_status") == "pending"
            and int(e.get("first_comment_attempts") or 0) < _FIRST_COMMENT_MAX_ATTEMPTS
            and e.get("remote_status") not in {"private", "removed"}
        ):
            return True
    return False


def _apply_comment_outcome_to_entry(
    entry: dict[str, Any],
    outcome: dict[str, Any],
    *,
    attempt_num: int,
    manual: bool,
) -> None:
    if outcome.get("ok"):
        entry["first_comment_status"] = "posted"
        entry["first_comment_id"] = str(outcome.get("comment_id") or "")
        entry["first_comment_posted_at"] = round(time.time(), 3)
        entry["first_comment_attempts"] = attempt_num
        entry.pop("first_comment_error", None)
        return
    entry["first_comment_attempts"] = attempt_num
    entry["first_comment_error"] = str(outcome.get("error") or "Không thể đăng bình luận")
    should_retry = (
        not manual
        and bool(outcome.get("retryable"))
        and attempt_num < _FIRST_COMMENT_MAX_ATTEMPTS
    )
    entry["first_comment_status"] = "pending" if should_retry else "failed"


def _resolve_comment_target_creds(
    task_id: str,
    platform: str,
    entry: dict[str, Any],
    store: dict[str, Any],
    projects_social: dict[str, dict[str, Any]],
    task_to_proj: dict[str, str],
    active_pid: str,
) -> tuple[dict[str, str] | None, str]:
    proj_social = projects_social.get(task_to_proj.get(task_id) or active_pid, {})
    if platform == "youtube":
        yt_channels = [
            c for c in ((store.get("youtube") or {}).get("channels") or [])
            if isinstance(c, dict) and c.get("id")
        ]
        if not yt_channels:
            return None, "Chưa kết nối kênh YouTube để bình luận"
        req_cid = str(entry.get("channel_id") or "").strip() or str(
            proj_social.get("youtube_channel_id") or ""
        ).strip()
        if req_cid:
            if any(str(c["id"]) == req_cid for c in yt_channels):
                return {"channel_id": req_cid}, ""
            return None, "Kênh YouTube của video chưa được kết nối để bình luận"
        if len(yt_channels) == 1:
            return {"channel_id": str(yt_channels[0]["id"])}, ""
        return None, "Chưa xác định kênh YouTube của video để bình luận"

    fb = store.get("facebook") or {}
    pages_by_id = {
        str(p["id"]): p
        for p in (fb.get("pages") or [])
        if isinstance(p, dict) and p.get("id") and p.get("access_token")
    }
    if not pages_by_id:
        return None, "Chưa kết nối Fanpage Facebook để bình luận"
    req_pid = str(entry.get("page_id") or "").strip() or str(
        proj_social.get("facebook_page_id") or ""
    ).strip()
    if req_pid:
        page = pages_by_id.get(req_pid)
        if page is None:
            return None, "Fanpage của bài đăng không còn kết nối để bình luận"
    elif len(pages_by_id) == 1:
        page = next(iter(pages_by_id.values()))
    else:
        return None, "Chưa xác định Fanpage của bài đăng để bình luận"
    return {
        "page_token": str(page["access_token"]),
        "app_secret": str(fb.get("app_secret") or ""),
    }, ""


def _post_first_comment_for_entry(
    task_id: str,
    platform: str,
    *,
    text_override: str = "",
    manual: bool = False,
) -> dict[str, Any]:
    from studio.backend import project_store

    tid = task_id.strip()
    plat = platform.strip().lower()
    lock_key = (tid, plat)
    with _first_comment_lock:
        if lock_key in _active_first_comments:
            return {"platform": plat, "status": "in_progress", "comment_id": "", "error": "", "updated": False}
        _active_first_comments.add(lock_key)

    try:
        task = sm.state.get_task(tid)
        if not isinstance(task, dict):
            return {"platform": plat, "status": "failed", "comment_id": "", "error": "Không tìm thấy tác vụ", "updated": False}
        link = project_store.get_task_link(tid)
        draft_comment = ((link or {}).get("publish_draft") or {}).get("first_comment")
        comment_text = sanitize_first_comment(
            text_override or task.get("cross_post_first_comment") or draft_comment or ""
        )
        if not comment_text:
            return {"platform": plat, "status": "failed", "comment_id": "", "error": "Chưa có nội dung bình luận đầu", "updated": False}

        entries = task.get("cross_post_results") or []
        target_entry = next(
            (
                e for e in entries
                if isinstance(e, dict)
                and e.get("success") is True
                and str(e.get("platform") or "").strip().lower() == plat
                and _VIDEO_ID_RE.fullmatch(str(e.get("video_id") or "").strip())
            ),
            None,
        )
        if target_entry is None:
            return {"platform": plat, "status": "failed", "comment_id": "", "error": f"Chưa có video {plat} để bình luận", "updated": False}

        if target_entry.get("first_comment_status") == "posted":
            return {
                "platform": plat,
                "status": "posted",
                "comment_id": str(target_entry.get("first_comment_id") or ""),
                "error": "",
                "updated": False,
            }

        remote_st = str(target_entry.get("remote_status") or "").strip().lower()
        if remote_st in {"scheduled", "removed"} or (plat == "youtube" and remote_st == "private"):
            return {
                "platform": plat,
                "status": str(target_entry.get("first_comment_status") or "pending"),
                "comment_id": "",
                "error": "Video chưa công khai trên kênh nên chưa thể đăng bình luận đầu",
                "updated": False,
            }

        store = social_store.load_store()
        projects_social, task_to_proj, active_pid = _resolve_projects_social_map()
        creds, cred_err = _resolve_comment_target_creds(
            tid, plat, target_entry, store, projects_social, task_to_proj, active_pid
        )
        attempt_num = int(target_entry.get("first_comment_attempts") or 0) + 1
        vid = str(target_entry["video_id"]).strip()

        if creds is None:
            outcome = {"ok": False, "comment_id": "", "error": cred_err, "retryable": False}
        elif plat == "youtube":
            outcome = post_youtube_top_level_comment(
                vid, comment_text, channel_id=creds["channel_id"]
            )
        else:
            outcome = post_facebook_video_comment(
                vid,
                comment_text,
                page_token=creds["page_token"],
                app_secret=creds["app_secret"],
                allow_propagation_retry=manual,
            )

        fresh_task = sm.state.get_task(tid) or task
        updated_entries: list[dict[str, Any]] = []
        result_entry: dict[str, Any] = {}
        for raw in fresh_task.get("cross_post_results") or []:
            if not isinstance(raw, dict):
                continue
            item = dict(raw)
            if (
                item.get("success") is True
                and str(item.get("platform") or "").strip().lower() == plat
            ):
                _apply_comment_outcome_to_entry(
                    item, outcome, attempt_num=attempt_num, manual=manual
                )
                result_entry = item
            updated_entries.append(item)

        _patch_task_fields(
            tid,
            cross_post_results=updated_entries,
            cross_post_first_comment=comment_text,
        )
        if outcome.get("ok"):
            log_buffer.append(
                tid,
                "INFO",
                f"[Publish] Đã tự đăng bình luận đầu lên {plat} ({result_entry.get('first_comment_id', '')})",
            )
        else:
            log_buffer.append(
                tid,
                "WARN",
                f"[Publish] Không đăng được bình luận đầu trên {plat}: {result_entry.get('first_comment_error', '')}",
            )
        return {
            "platform": plat,
            "status": str(result_entry.get("first_comment_status") or "failed"),
            "comment_id": str(result_entry.get("first_comment_id") or ""),
            "error": str(result_entry.get("first_comment_error") or ""),
            "updated": True,
        }
    finally:
        with _first_comment_lock:
            _active_first_comments.discard(lock_key)


def post_task_first_comment(
    task_id: str,
    *,
    platforms: list[str] | None = None,
    text: str = "",
) -> dict[str, Any]:
    """Post or retry the task's first comment on YouTube and/or Facebook on demand."""
    from studio.backend import project_store

    tid = task_id.strip()
    if not _SAFE_TASK_ID_RE.fullmatch(tid):
        raise StudioHttpError(400, "Mã tác vụ không hợp lệ", "INVALID_TASK_ID")
    task = sm.state.get_task(tid)
    if not isinstance(task, dict):
        raise StudioHttpError(404, "Không tìm thấy tác vụ", "TASK_NOT_FOUND")

    link = project_store.get_task_link(tid)
    draft_comment = ((link or {}).get("publish_draft") or {}).get("first_comment")
    clean_text = sanitize_first_comment(
        text or task.get("cross_post_first_comment") or draft_comment or ""
    )
    if not clean_text:
        raise StudioHttpError(400, "Chưa có nội dung bình luận đầu", "FIRST_COMMENT_REQUIRED")

    available_plats: list[str] = []
    for raw in task.get("cross_post_results") or []:
        if (
            isinstance(raw, dict)
            and raw.get("success") is True
            and str(raw.get("platform") or "").strip().lower() in {"youtube", "facebook"}
            and _VIDEO_ID_RE.fullmatch(str(raw.get("video_id") or "").strip())
        ):
            p = str(raw["platform"]).strip().lower()
            if p not in available_plats:
                available_plats.append(p)

    requested = [
        str(p).strip().lower()
        for p in (platforms or [])
        if str(p).strip().lower() in {"youtube", "facebook"}
    ]
    targets = [p for p in requested if p in available_plats] if requested else available_plats
    if not targets:
        raise StudioHttpError(400, "Chưa có bài đăng thành công để bình luận", "NO_PUBLISHED_VIDEO")

    results = [
        _post_first_comment_for_entry(tid, plat, text_override=clean_text, manual=True)
        for plat in targets
    ]
    return {
        "task_id": tid,
        "first_comment": clean_text,
        "results": results,
    }


def sync_social_publish_status(
    *,
    task_ids: list[str] | None = None,
    force: bool = False,
) -> dict[str, Any]:
    """Reconcile Studio publish/schedule states against YouTube Data API v3 and Meta Graph API."""
    from studio.backend import project_store

    now = time.time()
    links = project_store.list_task_links()
    candidates: list[dict[str, Any]] = []

    if task_ids:
        seen: set[str] = set()
        for raw_tid in task_ids:
            tid = str(raw_tid or "").strip()
            if not _SAFE_TASK_ID_RE.fullmatch(tid):
                raise StudioHttpError(400, "Mã tác vụ không hợp lệ", "INVALID_TASK_ID")
            if tid in seen:
                continue
            seen.add(tid)
            task = sm.state.get_task(tid)
            if isinstance(task, dict):
                candidates.append(task)
            if len(candidates) >= 20:
                break
    else:
        tasks, _ = sm.state.get_all_tasks(1, 100)
        for task in tasks:
            tid = str(task.get("task_id") or "").strip()
            if not _SAFE_TASK_ID_RE.fullmatch(tid):
                continue
            has_vid = any(
                isinstance(e, dict)
                and e.get("success") is True
                and str(e.get("platform") or "").strip().lower() in {"youtube", "facebook"}
                and bool(str(e.get("video_id") or "").strip())
                for e in (task.get("cross_post_results") or [])
            )
            if not has_vid:
                continue
            if not force and not _task_has_scheduled_state(task, links.get(tid)) and not _task_has_pending_first_comment(task):
                continue
            candidates.append(task)
            if len(candidates) >= 20:
                break

    eligible_tasks: list[dict[str, Any]] = []
    throttled_count = 0
    with _sync_lock:
        for task in candidates:
            tid = str(task.get("task_id") or "").strip()
            if task.get("cross_post_state") in {"pending", "processing"}:
                continue
            with _publish_lock:
                active = _active_publishes.get(tid)
                if active is not None and not active.done():
                    continue
            if force:
                last_ts = float(_last_task_sync_ts.get(tid, 0.0))
                cooldown = _SYNC_FORCE_COOLDOWN_SEC
            else:
                sched_ts = _parse_iso_epoch_utc(task.get("cross_post_scheduled_at"))
                is_overdue = bool(sched_ts > 0 and sched_ts <= now) or any(
                    isinstance(e, dict)
                    and e.get("success") is True
                    and e.get("remote_status") == "published"
                    and e.get("first_comment_status") == "pending"
                    for e in (task.get("cross_post_results") or [])
                )
                cooldown = _SYNC_OVERDUE_TTL_SEC if is_overdue else _SYNC_FUTURE_TTL_SEC
                last_ts = max(
                    float(task.get("cross_post_synced_at") or 0.0),
                    float(_last_task_sync_ts.get(tid, 0.0)),
                )
            if last_ts > 0 and (now - last_ts) < cooldown:
                throttled_count += 1
                continue
            eligible_tasks.append(task)

    yt_targets: list[tuple[str, str]] = []
    yt_seen: set[str] = set()
    fb_targets: list[tuple[str, str]] = []
    fb_seen: set[str] = set()
    projects_social, task_to_proj, active_pid = _resolve_projects_social_map()
    for task in eligible_tasks:
        tid = str(task.get("task_id") or "").strip()
        proj_social = projects_social.get(task_to_proj.get(tid) or active_pid, {})
        proj_yt_cid = str(proj_social.get("youtube_channel_id") or "").strip()
        proj_fb_pid = str(proj_social.get("facebook_page_id") or "").strip()
        for e in task.get("cross_post_results") or []:
            if not isinstance(e, dict) or e.get("success") is not True:
                continue
            plat = str(e.get("platform") or "").strip().lower()
            vid = str(e.get("video_id") or "").strip()
            if not _VIDEO_ID_RE.fullmatch(vid):
                continue
            if plat == "youtube" and vid not in yt_seen:
                yt_seen.add(vid)
                yt_targets.append((vid, str(e.get("channel_id") or "").strip() or proj_yt_cid))
            elif plat == "facebook" and vid not in fb_seen:
                fb_seen.add(vid)
                fb_targets.append((vid, str(e.get("page_id") or "").strip() or proj_fb_pid))

    store = social_store.load_store()
    observations: dict[tuple[str, str], dict[str, str]] = {}
    warnings: list[str] = []

    if yt_targets:
        yt = store["youtube"]
        yt_channels = [
            c for c in (yt.get("channels") or []) if isinstance(c, dict) and c.get("id")
        ]
        if yt_channels:
            by_cid: dict[str, list[str]] = {}
            default_cid = str(yt_channels[0]["id"])
            known_cids = {str(c["id"]) for c in yt_channels}
            for vid, req_cid in yt_targets:
                if req_cid:
                    if req_cid in known_cids:
                        resolved_cid = req_cid
                    else:
                        warn = "Kênh YouTube của video chưa được kết nối để đối soát trạng thái"
                        if warn not in warnings:
                            warnings.append(warn)
                        continue
                elif len(yt_channels) == 1:
                    resolved_cid = default_cid
                else:
                    warn = "Chưa xác định kênh YouTube của video để đối soát trạng thái"
                    if warn not in warnings:
                        warnings.append(warn)
                    continue
                by_cid.setdefault(resolved_cid, []).append(vid)

            for cid, vids_for_ch in by_cid.items():
                batch_vids = vids_for_ch[:50]
                try:
                    token = ensure_youtube_access_token(channel_id=cid)
                    resp = requests.get(
                        YOUTUBE_VIDEOS_URL,
                        params={"part": "status", "id": ",".join(batch_vids)},
                        headers={"Authorization": f"Bearer {token}"},
                        timeout=15,
                        allow_redirects=False,
                    )
                    if resp.status_code == 401:
                        token = ensure_youtube_access_token(channel_id=cid, force_refresh=True)
                        resp = requests.get(
                            YOUTUBE_VIDEOS_URL,
                            params={"part": "status", "id": ",".join(batch_vids)},
                            headers={"Authorization": f"Bearer {token}"},
                            timeout=15,
                            allow_redirects=False,
                        )
                    if resp.status_code == 200:
                        found_items = {
                            str(it.get("id") or "").strip(): (it.get("status") or {})
                            for it in ((resp.json() or {}).get("items") or [])
                            if isinstance(it, dict)
                        }
                        for vid in batch_vids:
                            if vid in found_items:
                                r_st, p_st, s_iso = _classify_youtube_remote_status(found_items[vid])
                            else:
                                r_st, p_st, s_iso = ("removed", "", "")
                            observations[("youtube", vid)] = {
                                "remote_status": r_st,
                                "privacy_status": p_st,
                                "scheduled_at": s_iso,
                            }
                    else:
                        warnings.append(
                            f"YouTube ({resp.status_code}): {_sanitize_untrusted_label(_extract_error_message(resp), 160)}"
                        )
                except Exception as exc:
                    warnings.append(f"YouTube: {_sanitize_untrusted_label(str(exc), 160)}")
        else:
            warnings.append("Chưa kết nối kênh YouTube để đối soát trạng thái")

    if fb_targets:
        fb = store["facebook"]
        pages_by_id = {
            str(p["id"]): p
            for p in (fb.get("pages") or [])
            if isinstance(p, dict) and p.get("id") and p.get("access_token")
        }
        app_secret = str(fb.get("app_secret") or "")
        if pages_by_id:

            def _probe_fb_video(
                target: tuple[str, str],
            ) -> tuple[str, dict[str, str] | None, str]:
                vid, req_page_id = target
                if not _VIDEO_ID_RE.fullmatch(vid):
                    return (vid, None, "")
                if req_page_id:
                    page = pages_by_id.get(req_page_id)
                    if page is None:
                        return (
                            vid,
                            None,
                            "Fanpage của bài đăng không còn kết nối để đối soát trạng thái",
                        )
                elif len(pages_by_id) == 1:
                    page = next(iter(pages_by_id.values()))
                else:
                    return (vid, None, "Chưa xác định Fanpage của bài đăng để đối soát trạng thái")
                page_tok = str(page["access_token"])
                try:
                    resp = requests.get(
                        f"{FB_GRAPH_BASE}/{vid}",
                        params={
                            "fields": "id,published,scheduled_publish_time,permalink_url,status",
                            **_fb_proof_params(page_tok, app_secret),
                        },
                        headers={"Authorization": f"Bearer {page_tok}"},
                        timeout=15,
                        allow_redirects=False,
                    )
                except Exception as exc:
                    return (vid, None, f"Facebook: {_sanitize_untrusted_label(str(exc), 160)}")
                if resp.status_code == 200:
                    r_st, s_iso, raw_url = _classify_facebook_remote_status(resp.json() or {})
                    return (
                        vid,
                        {
                            "remote_status": r_st,
                            "scheduled_at": s_iso,
                            "url": raw_url,
                        },
                        "",
                    )
                if resp.status_code in {400, 404}:
                    try:
                        err = ((resp.json() or {}).get("error") or {})
                    except ValueError:
                        err = {}
                    err_code = err.get("code")
                    err_sub = err.get("error_subcode")
                    err_msg = str(err.get("message") or "").lower()
                    if err_code == 100 and (
                        err_sub == 33
                        or "exist" in err_msg
                        or "unsupported get request" in err_msg
                    ):
                        return (vid, {"remote_status": "removed", "scheduled_at": "", "url": ""}, "")
                return (
                    vid,
                    None,
                    f"Facebook ({resp.status_code}): {_sanitize_untrusted_label(_extract_error_message(resp), 160)}",
                )

            with ThreadPoolExecutor(max_workers=4, thread_name_prefix="studio-fb-sync") as pool:
                for vid, obs, warn in pool.map(_probe_fb_video, fb_targets):
                    if obs is not None:
                        observations[("facebook", vid)] = obs
                    elif warn and warn not in warnings:
                        warnings.append(warn)
        else:
            warnings.append("Chưa kết nối Fanpage Facebook để đối soát trạng thái")

    updated_tids: list[str] = []
    eligible_tids: list[str] = []
    for task in eligible_tasks:
        tid = str(task.get("task_id") or "").strip()
        eligible_tids.append(tid)
        if _apply_reconciled_task_observations(tid, observations, now=now):
            updated_tids.append(tid)
        fresh_task = sm.state.get_task(tid) or {}
        for entry in fresh_task.get("cross_post_results") or []:
            if not isinstance(entry, dict) or entry.get("success") is not True:
                continue
            plat = str(entry.get("platform") or "").strip().lower()
            if (
                plat in {"youtube", "facebook"}
                and entry.get("remote_status") == "published"
                and entry.get("first_comment_status") == "pending"
                and int(entry.get("first_comment_attempts") or 0) < _FIRST_COMMENT_MAX_ATTEMPTS
            ):
                fc_res = _post_first_comment_for_entry(tid, plat, manual=False)
                if fc_res.get("updated") and tid not in updated_tids:
                    updated_tids.append(tid)
                fc_err = str(fc_res.get("error") or "").strip()
                if fc_err:
                    warn = f"{plat} bình luận đầu: {fc_err}"
                    if warn not in warnings:
                        warnings.append(warn)

    with _sync_lock:
        for tid in eligible_tids:
            _last_task_sync_ts[tid] = now
            _last_task_sync_ts.move_to_end(tid)
        while len(_last_task_sync_ts) > _MAX_SYNC_CACHE_KEYS:
            _last_task_sync_ts.popitem(last=False)

    if updated_tids:
        clear_analytics_cache()

    return {
        "checked_count": len(eligible_tids),
        "updated_count": len(updated_tids),
        "updated_task_ids": updated_tids,
        "throttled_count": throttled_count,
        "warnings": warnings[:5],
        "synced_at": round(now, 3),
    }


def start_scheduled_publish_poller(interval_sec: float = 300.0) -> bool:
    """Start a background daemon syncing scheduled videos & pending first comments."""
    global _poller_thread
    with _poller_lock:
        if _poller_thread is not None and _poller_thread.is_alive():
            return False
        _poller_stop.clear()

        def _loop() -> None:
            from studio.backend import social_comments

            _poller_stop.wait(min(interval_sec, 45.0))
            while not _poller_stop.is_set():
                try:
                    sync_social_publish_status(force=False)
                except Exception:
                    pass
                try:
                    social_comments.run_background_auto_reply_tick()
                except Exception:
                    pass
                _poller_stop.wait(interval_sec)

        _poller_thread = threading.Thread(
            target=_loop, name="studio-social-sync-poller", daemon=True
        )
        _poller_thread.start()
        return True


def stop_scheduled_publish_poller() -> None:
    """Signal the scheduled publish sync daemon to stop (primarily for tests)."""
    _poller_stop.set()


def schedule_task_publish(
    task_id: str,
    *,
    platforms: list[str],
    title: str,
    description: str,
    tags: list[str] | None = None,
    youtube_channel_id: str = "",
    youtube_privacy: str = "",
    youtube_made_for_kids: bool | None = None,
    facebook_page_id: str = "",
    facebook_mode: str = "",
    video_file: str = "",
    platform_overrides: dict[str, dict[str, Any]] | None = None,
    scheduled_at: str = "",
    first_comment: str = "",
    finalize_draft_approval: bool = False,
    force_republish: bool = False,
) -> dict[str, Any]:
    """Validate target platforms, project channel bindings, schedule window & video path."""
    clean_first_comment = sanitize_first_comment(first_comment)
    publish_at_iso = ""
    scheduled_ts: int | None = None
    if str(scheduled_at or "").strip():
        publish_at_iso, scheduled_ts = parse_and_validate_scheduled_at(scheduled_at)

    task = sm.state.get_task(task_id)
    if task is None:
        raise StudioHttpError(404, "Không tìm thấy tác vụ", "TASK_NOT_FOUND")
    if int(task.get("state") or 0) != 1:
        raise StudioHttpError(400, "Video chưa render xong", "TASK_NOT_COMPLETED")

    selected: list[str] = []
    for plat in platforms:
        norm = str(plat).strip().lower()
        if norm in {"youtube", "facebook"} and norm not in selected:
            selected.append(norm)
    if not selected:
        raise StudioHttpError(
            400, "Vui lòng chọn ít nhất một nền tảng đăng", "NO_PLATFORMS_SELECTED"
        )

    plat_schedules: dict[str, tuple[str, int | None]] = {}
    for plat in selected:
        ovr = (platform_overrides.get(plat) if isinstance(platform_overrides, dict) else None) or {}
        if "scheduled_at" in ovr and ovr.get("scheduled_at") is not None:
            raw_p_sched = str(ovr.get("scheduled_at") or "").strip()
            plat_schedules[plat] = (
                parse_and_validate_scheduled_at(raw_p_sched) if raw_p_sched else ("", None)
            )
        else:
            plat_schedules[plat] = (publish_at_iso, scheduled_ts)
    earliest_scheduled_iso = min((iso for iso, _ in plat_schedules.values() if iso), default="")

    target_file = _resolve_task_video_file(task_id, task, video_file)
    store = social_store.load_store()
    projects_social, task_to_proj, active_pid = _resolve_projects_social_map()
    proj_social = projects_social.get(task_to_proj.get(task_id) or active_pid, {})

    chosen_yt_channel: dict[str, Any] | None = None
    if "youtube" in selected:
        yt_channels = [
            c for c in (store["youtube"].get("channels") or []) if isinstance(c, dict) and c.get("id")
        ]
        if not yt_channels:
            raise StudioHttpError(400, "Chưa kết nối kênh YouTube", "YOUTUBE_NOT_CONNECTED")
        wanted_yt_id = str(proj_social.get("youtube_channel_id") or "").strip() or youtube_channel_id.strip()
        if wanted_yt_id:
            chosen_yt_channel = next((c for c in yt_channels if c.get("id") == wanted_yt_id), None)
            if chosen_yt_channel is None:
                raise StudioHttpError(
                    400, "Kênh YouTube gán cho dự án không còn kết nối", "YOUTUBE_CHANNEL_NOT_FOUND"
                )
        elif len(yt_channels) == 1:
            chosen_yt_channel = yt_channels[0]
        else:
            raise StudioHttpError(
                400,
                "Dự án chưa gán kênh YouTube. Vui lòng chọn kênh trong Thiết lập dự án.",
                "PROJECT_YOUTUBE_CHANNEL_REQUIRED",
            )

    chosen_fb_page: dict[str, str] | None = None
    fb_app_secret = str(store["facebook"].get("app_secret") or "")
    if "facebook" in selected:
        fb = store["facebook"]
        pages = [p for p in (fb.get("pages") or []) if isinstance(p, dict) and p.get("id")]
        if not pages:
            raise StudioHttpError(
                400, "Chưa kết nối Fanpage Facebook hợp lệ", "FACEBOOK_NOT_CONNECTED"
            )
        wanted_fb_id = str(proj_social.get("facebook_page_id") or "").strip() or facebook_page_id.strip()
        if wanted_fb_id:
            chosen_fb_page = next((p for p in pages if p["id"] == wanted_fb_id), None)
            if chosen_fb_page is None:
                raise StudioHttpError(
                    400, "Fanpage gán cho dự án không còn kết nối", "FACEBOOK_PAGE_NOT_FOUND"
                )
        elif len(pages) == 1:
            chosen_fb_page = pages[0]
        else:
            raise StudioHttpError(
                400,
                "Dự án chưa gán Fanpage Facebook. Vui lòng chọn Fanpage trong Thiết lập dự án.",
                "PROJECT_FACEBOOK_PAGE_REQUIRED",
            )

    yt_privacy = (
        youtube_privacy.strip().lower()
        or str(proj_social.get("youtube_privacy") or "")
        or str(store["youtube"].get("default_privacy") or "private")
    )
    yt_kids = (
        bool(store["youtube"].get("made_for_kids", False))
        if youtube_made_for_kids is None
        else bool(youtube_made_for_kids)
    )
    fb_mode = (
        facebook_mode.strip().lower()
        or str(proj_social.get("facebook_mode") or "")
        or str(store["facebook"].get("default_mode") or "auto")
    )

    prior_success: dict[str, dict[str, Any]] = {}
    for entry in task.get("cross_post_results") or []:
        if (
            isinstance(entry, dict)
            and entry.get("success") is True
            and isinstance(entry.get("platform"), str)
        ):
            prior_success[entry["platform"]] = entry

    with _publish_lock:
        existing_future = _active_publishes.get(task_id)
        if existing_future is not None and not existing_future.done():
            raise StudioHttpError(
                409, "Video đang được tải lên nền tảng khác", "PUBLISH_IN_PROGRESS"
            )

        _patch_task_fields(
            task_id, cross_post_state="pending", cross_post_error=None
        )

        def _worker() -> None:
            run_results: list[dict[str, Any]] = []
            errors: list[str] = []
            try:
                _patch_task_fields(
                    task_id, cross_post_state="processing", cross_post_error=None
                )
                for plat in selected:
                    if not force_republish and plat in prior_success:
                        log_buffer.append(
                            task_id,
                            "INFO",
                            f"[Publish] Bỏ qua {plat} (đã đăng thành công trước đó)",
                        )
                        continue
                    log_buffer.append(
                        task_id, "INFO", f"[Publish] Bắt đầu tải lên {plat}: {target_file.name}"
                    )
                    last_logged = -1

                    def _log_pct(pct: int, platform_name: str = plat) -> None:
                        nonlocal last_logged
                        if pct == 100 or pct - last_logged >= 25:
                            last_logged = pct
                            log_buffer.append(
                                task_id,
                                "INFO",
                                f"[Publish] {platform_name}: {pct}%",
                            )

                    ovr = (
                        platform_overrides.get(plat)
                        if isinstance(platform_overrides, dict)
                        else None
                    ) or {}
                    ovr_title = ovr.get("title")
                    ovr_desc = ovr.get("description")
                    ovr_tags = ovr.get("tags")
                    plat_title = (
                        str(ovr_title).strip()
                        if ovr_title is not None and str(ovr_title).strip()
                        else title
                    )
                    plat_desc = (
                        str(ovr_desc).strip()
                        if ovr_desc is not None and str(ovr_desc).strip()
                        else description
                    )
                    plat_tags = (
                        [str(t) for t in ovr_tags]
                        if isinstance(ovr_tags, list)
                        else (tags or [])
                    )

                    plat_publish_iso, plat_scheduled_ts = plat_schedules[plat]
                    try:
                        if plat == "youtube":
                            assert chosen_yt_channel is not None
                            yt_kwargs: dict[str, Any] = {
                                "title": plat_title,
                                "description": plat_desc,
                                "tags": plat_tags,
                                "privacy_status": yt_privacy,
                                "made_for_kids": yt_kids,
                                "channel_id": str(chosen_yt_channel["id"]),
                                "on_progress": _log_pct,
                            }
                            if plat_publish_iso:
                                yt_kwargs["publish_at_iso"] = plat_publish_iso
                            res = upload_to_youtube(target_file, **yt_kwargs)
                        else:
                            assert chosen_fb_page is not None
                            fb_kwargs: dict[str, Any] = {
                                "page_id": chosen_fb_page["id"],
                                "page_name": chosen_fb_page["name"],
                                "page_token": chosen_fb_page["access_token"],
                                "title": plat_title,
                                "description": plat_desc,
                                "mode": fb_mode,
                                "on_progress": _log_pct,
                            }
                            if plat_scheduled_ts is not None:
                                fb_kwargs["scheduled_publish_ts"] = plat_scheduled_ts
                            if fb_app_secret:
                                fb_kwargs["app_secret"] = fb_app_secret
                            res = upload_to_facebook(target_file, **fb_kwargs)
                        if isinstance(res, dict) and res.get("success"):
                            res["published_at"] = time.time()
                            if res.get("video_id") and plat in {"youtube", "facebook"}:
                                thumb_file = target_file.parent / "thumbnail-1.jpg"
                                if not finalize_draft_approval:
                                    from studio.backend import export_bundle, project_store

                                    tl_id = str(
                                        task.get("timeline_id")
                                        or (
                                            (project_store.get_task_link(task_id) or {}).get(
                                                "params_snapshot"
                                            )
                                            or {}
                                        ).get("timeline_id")
                                        or ""
                                    ).strip()
                                    export_bundle.ensure_task_thumbnail(
                                        task_id, target_file, timeline_id=tl_id
                                    )
                                if not thumb_file.is_file() and r2_storage.is_r2_enabled():
                                    try:
                                        r2_storage.download_to_path(
                                            r2_storage.build_r2_key("task", task_id, "thumbnail-1.jpg"),
                                            thumb_file,
                                        )
                                    except StudioHttpError:
                                        pass
                                if thumb_file.is_file():
                                    if plat == "youtube":
                                        assert chosen_yt_channel is not None
                                        log_buffer.append(
                                            task_id,
                                            "INFO",
                                            "[Publish] Chờ YouTube xử lý xong Shorts trước khi gắn ảnh bìa...",
                                        )
                                        thumb_ok = set_youtube_video_thumbnail(
                                            str(res["video_id"]),
                                            thumb_file,
                                            channel_id=str(chosen_yt_channel["id"]),
                                        )
                                        plat_label = "YouTube"
                                    else:
                                        assert chosen_fb_page is not None
                                        thumb_ok = set_facebook_video_thumbnail(
                                            str(res["video_id"]),
                                            thumb_file,
                                            page_token=chosen_fb_page["access_token"],
                                            app_secret=fb_app_secret,
                                        )
                                        plat_label = "Facebook"
                                    res["thumbnail_uploaded"] = thumb_ok
                                    if not thumb_ok:
                                        log_buffer.append(
                                            task_id,
                                            "WARN",
                                            f"[Publish] Không đặt được thumbnail tự động cho {plat_label} (video vẫn đăng thành công)",
                                        )
                            if clean_first_comment:
                                is_deferred = (
                                    plat == "youtube"
                                    and (bool(plat_publish_iso) or yt_privacy == "private")
                                ) or (plat == "facebook" and plat_scheduled_ts is not None)
                                if is_deferred:
                                    res["first_comment_status"] = "pending"
                                    log_buffer.append(
                                        task_id,
                                        "INFO",
                                        f"[Publish] Đã xếp hàng bình luận đầu cho {plat} khi video công khai",
                                    )
                                else:
                                    if plat == "youtube":
                                        assert chosen_yt_channel is not None
                                        fc_out = post_youtube_top_level_comment(
                                            str(res["video_id"]),
                                            clean_first_comment,
                                            channel_id=str(chosen_yt_channel["id"]),
                                        )
                                    else:
                                        assert chosen_fb_page is not None
                                        fc_out = post_facebook_video_comment(
                                            str(res["video_id"]),
                                            clean_first_comment,
                                            page_token=chosen_fb_page["access_token"],
                                            app_secret=fb_app_secret,
                                            allow_propagation_retry=True,
                                        )
                                    _apply_comment_outcome_to_entry(
                                        res, fc_out, attempt_num=1, manual=False
                                    )
                                    if fc_out.get("ok"):
                                        log_buffer.append(
                                            task_id,
                                            "INFO",
                                            f"[Publish] Đã tự đăng bình luận đầu lên {plat} ({res.get('first_comment_id', '')})",
                                        )
                                    else:
                                        log_buffer.append(
                                            task_id,
                                            "WARN",
                                            f"[Publish] Không đăng được bình luận đầu trên {plat}: {res.get('first_comment_error', '')}",
                                        )
                        run_results.append(res)
                        log_buffer.append(
                            task_id, "INFO", f"[Publish] {plat} hoàn tất: {res.get('url', '')}"
                        )
                    except Exception as exc:
                        msg = str(exc) or f"{plat} upload failed"
                        errors.append(f"{plat}: {msg}")
                        run_results.append(
                            {"platform": plat, "success": False, "error": msg}
                        )
                        log_buffer.append(task_id, "ERROR", f"[Publish] {plat} lỗi: {msg}")

                merged_map = {**prior_success}
                for item in run_results:
                    plat_key = str(item["platform"])
                    if plat_key in prior_success and item.get("success") is not True:
                        continue
                    merged_map[plat_key] = item
                ordered_keys = [k for k in ("youtube", "facebook") if k in merged_map]
                merged_results = [merged_map[k] for k in ordered_keys]

                if errors:
                    err_fields: dict[str, Any] = {
                        "cross_post_state": "failed",
                        "cross_post_results": merged_results,
                        "cross_post_error": "; ".join(errors),
                    }
                    if clean_first_comment:
                        err_fields["cross_post_first_comment"] = clean_first_comment
                    _patch_task_fields(task_id, **err_fields)
                    if finalize_draft_approval:
                        from studio.backend import project_store

                        project_store.finalize_scheduled_draft_state(task_id, success=False)
                    from studio.backend import web_push

                    web_push.notify_action_event_async(
                        "social_publish",
                        title="Đăng kênh thất bại",
                        body=f"{title}: {'; '.join(errors)}"[:180],
                        url="/?tab=tasks",
                        tag=f"publish-{task_id}",
                    )
                else:
                    done_fields: dict[str, Any] = {
                        "cross_post_state": "complete",
                        "cross_post_results": merged_results,
                        "cross_post_error": None,
                        "cross_post_published_at": time.time(),
                    }
                    if clean_first_comment:
                        done_fields["cross_post_first_comment"] = clean_first_comment
                    if earliest_scheduled_iso:
                        done_fields["cross_post_scheduled_at"] = earliest_scheduled_iso
                    _patch_task_fields(task_id, **done_fields)
                    if finalize_draft_approval:
                        from studio.backend import project_store

                        project_store.finalize_scheduled_draft_state(task_id, success=True)
                    elif earliest_scheduled_iso:
                        from studio.backend import project_store

                        project_store.mark_draft_scheduled_from_direct_publish(
                            task_id, scheduled_at_utc=earliest_scheduled_iso, actor="web-session"
                        )
                    from studio.backend import web_push

                    plat_names = ", ".join(p.upper() for p in selected)
                    web_push.notify_action_event_async(
                        "social_publish",
                        title="Đã hẹn giờ đăng kênh" if earliest_scheduled_iso else "Đã đăng video lên kênh",
                        body=f"{title} ({plat_names})"[:180],
                        url="/?tab=tasks",
                        tag=f"publish-{task_id}",
                    )
            finally:
                with _publish_lock:
                    if _active_publishes.get(task_id) is future:
                        _active_publishes.pop(task_id, None)

        future = _publish_executor.submit(_worker)
        _active_publishes[task_id] = future

    out_payload: dict[str, Any] = {
        "task_id": task_id,
        "platforms": selected,
        "video_file": target_file.name,
        "cross_post_state": "pending",
    }
    if earliest_scheduled_iso:
        out_payload["scheduled_at"] = earliest_scheduled_iso
    return out_payload
