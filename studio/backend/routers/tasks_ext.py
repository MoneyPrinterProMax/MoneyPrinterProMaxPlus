"""Live task telemetry, incremental log cursor, voice preview, and OAuth routes."""

from __future__ import annotations

import asyncio
import os
import tempfile
from collections import OrderedDict
from pathlib import Path
from typing import Any
from urllib.parse import quote

import anyio
import edge_tts
from fastapi import APIRouter, Query
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel, Field
from starlette.background import BackgroundTask

from app.config import config
from app.services import chatgpt_auth, codex_oauth, kimi_code_oauth
from app.services import state as sm
from app.services import voice as voice_service
from app.utils import utils
from studio.backend import export_bundle, project_store
from studio.backend.errors import StudioHttpError
from studio.backend.log_buffer import GLOBAL_LOG_KEY, log_buffer

router = APIRouter()

_SUPPORTED_AUDIO_MIME = {
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".m4a": "audio/mp4",
    ".ogg": "audio/ogg",
}
# shortcut: single-process RAM OAuth flow maps; move to Redis if >= 2 API workers
_ACTIVE_CODEX_FLOWS: dict[str, dict[str, Any]] = {}
_ACTIVE_CHATGPT_FLOWS: dict[str, dict[str, Any]] = {}


# shortcut: single-process RAM preview cache (24 clips); clear on process restart
_PREVIEW_AUDIO_CACHE: OrderedDict[tuple[str, str, str], bytes] = OrderedDict()
_PREVIEW_CACHE_MAX_ITEMS = 24
_EDGE_PREVIEW_ATTEMPTS: tuple[tuple[str, float], ...] = (
    ("SentenceBoundary", 0.0),
    ("WordBoundary", 0.35),
    ("SentenceBoundary", 0.7),
    ("WordBoundary", 1.1),
)


def clear_voice_preview_cache() -> None:
    """Clear the bounded in-memory Edge TTS voice preview cache."""
    _PREVIEW_AUDIO_CACHE.clear()


def _default_preview_text(voice_name: str) -> str:
    lowered = voice_name.lower()
    if lowered.startswith("vi-"):
        return "Xin chào, đây là giọng đọc thử tiếng Việt."
    if lowered.startswith("zh-"):
        return "你好，这是语音试听示例。"
    if lowered.startswith("ja-"):
        return "こんにちは、音声プレビューのサンプルです。"
    if lowered.startswith("ko-"):
        return "안녕하세요, 음성 미리듣기 샘플입니다."
    return "Hello, this is a sample voice preview."


def _unlink_silent(file_path: str) -> None:
    try:
        os.unlink(file_path)
    except OSError:
        pass


class VoicePreviewRequest(BaseModel):
    voice_name: str = Field(min_length=1, max_length=256)
    voice_rate: float = Field(default=1.0, ge=0.5, le=2.0)
    text: str = Field(default="", max_length=400)


class OAuthActionRequest(BaseModel):
    flow_id: str = ""
    region: str = "global"


@router.get("/tasks/{task_id}/live")
def get_task_live(task_id: str, after: int = Query(default=0, ge=0)) -> dict[str, Any]:
    """Return task progress, generation activity, local output directory, and log delta."""
    task = None if task_id == GLOBAL_LOG_KEY else sm.state.get_task(task_id)
    next_seq, lines = log_buffer.get_since(task_id, after)
    if task is None and task_id != GLOBAL_LOG_KEY and next_seq == 0:
        raise StudioHttpError(404, "Task not found", "TASK_NOT_FOUND")

    task_dir = ""
    local_files: list[str] = []
    video_urls: list[str] = []
    if task is not None:
        base_dir = Path(utils.task_dir()).resolve()
        candidate = (base_dir / task_id).resolve()
        if candidate.is_relative_to(base_dir) and candidate.is_dir():
            task_dir = str(candidate)
        for key in ("videos", "combined_videos"):
            for item in task.get(key) or []:
                if not isinstance(item, str):
                    continue
                if item.startswith(("http://", "https://", "/tasks/")):
                    if item not in video_urls:
                        video_urls.append(item)
                    continue
                if item.startswith("r2://"):
                    fname = Path(item.removeprefix("r2://")).name
                    url = f"/tasks/{quote(task_id, safe='')}/{quote(fname, safe='')}"
                    if url not in video_urls:
                        video_urls.append(url)
                    continue
                try:
                    resolved = Path(item).resolve()
                except OSError:
                    continue
                if resolved.is_file():
                    local_files.append(item)
                    if resolved.is_relative_to(base_dir):
                        rel = resolved.relative_to(base_dir).as_posix()
                        url = f"/tasks/{quote(rel, safe='/')}"
                        if url not in video_urls:
                            video_urls.append(url)
                else:
                    fname = Path(item.replace("\\", "/")).name
                    if fname:
                        url = f"/tasks/{quote(task_id, safe='')}/{quote(fname, safe='')}"
                        if url not in video_urls:
                            video_urls.append(url)

    link_record = project_store.get_task_link(task_id) if task_id != GLOBAL_LOG_KEY else None
    thumbnail_url = ""
    if task is not None:
        base_dir = Path(utils.task_dir()).resolve()
        candidate = (base_dir / task_id).resolve()
        task_thumb = (
            candidate / export_bundle.THUMBNAIL_FILENAME
            if candidate.parent == base_dir
            else None
        )
        task_thumb_mtime = (
            task_thumb.stat().st_mtime
            if task_thumb is not None and task_thumb.is_file() and task_thumb.stat().st_size > 0
            else 0.0
        )
        tl_id = str(
            task.get("timeline_id")
            or ((link_record or {}).get("params_snapshot") or {}).get("timeline_id")
            or ""
        ).strip()
        tl_custom_url = ""
        tl_custom_ts = 0.0
        tl_fallback_url = ""
        if tl_id:
            from studio.backend import timeline_store

            try:
                tl_rec = timeline_store.get_timeline(tl_id, run_audit=False)
                tl_last_tid = str(tl_rec.get("last_task_id") or "").strip()
                if not tl_last_tid or tl_last_tid == task_id:
                    tl_fallback_url = str(tl_rec.get("thumbnail_url") or "")
                    if tl_rec.get("custom_thumbnail_filename"):
                        tl_custom_url = tl_fallback_url
                        tl_custom_ts = float(tl_rec.get("custom_thumbnail_updated_at") or 0.0)
            except StudioHttpError:
                pass
        if tl_custom_url and (task_thumb_mtime <= 0.0 or tl_custom_ts > task_thumb_mtime + 0.001):
            thumbnail_url = tl_custom_url
        elif task_thumb_mtime > 0.0:
            thumbnail_url = (
                f"/tasks/{quote(task_id, safe='')}/{export_bundle.THUMBNAIL_FILENAME}"
                f"?v={int(task_thumb_mtime * 1000)}"
            )
        elif tl_fallback_url:
            thumbnail_url = tl_fallback_url
        elif int(task.get("state") or 0) == 1 and video_urls:
            from studio.backend import db, r2_storage

            if r2_storage.is_r2_enabled():
                r2_key = r2_storage.build_r2_key("task", task_id, export_bundle.THUMBNAIL_FILENAME)
                with db.connect_db(write=False) as conn:
                    row = conn.execute(
                        "SELECT created_at FROM media_objects WHERE r2_key = ? LIMIT 1",
                        (r2_key,),
                    ).fetchone()
                if row is not None:
                    thumbnail_url = (
                        f"/tasks/{quote(task_id, safe='')}/{export_bundle.THUMBNAIL_FILENAME}"
                        f"?v={int(float(row['created_at'] or 0.0) * 1000)}"
                    )

    return {
        "task_id": task_id,
        "task": task,
        "generation_activity": (task or {}).get("generation_activity"),
        "task_dir": task_dir,
        "local_files": local_files,
        "video_urls": video_urls,
        "thumbnail_url": thumbnail_url,
        "publish_draft": link_record.get("publish_draft") if link_record else None,
        "next_seq": next_seq,
        "lines": lines,
    }


@router.get("/tasks/{task_id}/export-zip")
def download_task_export_zip(
    task_id: str, video_file: str = Query(default="", max_length=1024)
) -> FileResponse:
    """Package `<slug>.mp4`, `thumbnail-1.jpg`, and YouTube/Facebook `metadata.md` as `<slug>.zip`."""
    zip_path, zip_filename = export_bundle.build_task_export_zip(task_id, video_file=video_file)
    return FileResponse(
        path=zip_path,
        media_type="application/zip",
        filename=zip_filename,
        background=BackgroundTask(_unlink_silent, str(zip_path)),
        headers={"Cache-Control": "no-store"},
    )


def _read_proxy_setting() -> tuple[bool, str | None]:
    with config.try_runtime_config_lock() as acquired:
        if not acquired:
            return False, None
        proxy_cfg = config.snapshot_config_with_pending(config.proxy)
        proxy_url = (
            str(proxy_cfg.get("https") or proxy_cfg.get("http") or "").strip() or None
        )
        return True, proxy_url


async def _synthesize_edge_preview_bytes(
    text: str, voice_name: str, voice_rate: float, proxy_url: str | None = None
) -> bytes:
    raw_voice = voice_service.parse_voice_name(voice_name)
    rate_str = voice_service.convert_rate_to_percent(voice_rate)
    cache_key = (raw_voice, rate_str, text)
    cached = _PREVIEW_AUDIO_CACHE.get(cache_key)
    if cached is not None:
        _PREVIEW_AUDIO_CACHE.move_to_end(cache_key)
        return cached

    target_voice = raw_voice
    script_regex = getattr(voice_service, "_EDGE_SCRIPT_SUBTAG_VOICE", None)
    if script_regex is not None:
        matched = script_regex.match(raw_voice)
        if matched:
            locale, short_name = matched.groups()
            target_voice = (
                f"Microsoft Server Speech Text to Speech Voice ({locale}, {short_name})"
            )

    last_error: Exception | None = None
    for boundary, delay in _EDGE_PREVIEW_ATTEMPTS:
        if delay > 0:
            await asyncio.sleep(delay)

        async def _collect_stream(active_boundary: str) -> bytes:
            audio_buf = bytearray()
            communicate = edge_tts.Communicate(
                text,
                target_voice,
                rate=rate_str,
                boundary=active_boundary,  # type: ignore[arg-type]
                proxy=proxy_url,
            )
            async for chunk in communicate.stream():
                if chunk.get("type") == "audio":
                    audio_buf.extend(chunk["data"])
            return bytes(audio_buf)

        try:
            audio_bytes = await asyncio.wait_for(
                _collect_stream(boundary), timeout=12.0
            )
            if audio_bytes:
                _PREVIEW_AUDIO_CACHE[cache_key] = audio_bytes
                while len(_PREVIEW_AUDIO_CACHE) > _PREVIEW_CACHE_MAX_ITEMS:
                    _PREVIEW_AUDIO_CACHE.popitem(last=False)
                return audio_bytes
            last_error = RuntimeError("Empty audio stream")
        except Exception as exc:
            last_error = exc

    raise StudioHttpError(
        status_code=502,
        message=f"Không thể kết nối dịch vụ Edge TTS ({last_error}). Vui lòng thử lại sau vài giây.",
        code="VOICE_PREVIEW_FAILED",
    )


def _synthesize_sync_preview_file(
    text: str, voice_name: str, voice_rate: float
) -> str:
    with config.try_runtime_config_lock() as acquired:
        if not acquired:
            raise StudioHttpError(
                status_code=409,
                message="Đang có tác vụ video giữ khóa cấu hình, vui lòng thử lại sau",
                code="RUNTIME_CONFIG_BUSY",
            )
        fd, tmp_path = tempfile.mkstemp(prefix="mppm-voice-", suffix=".mp3")
        os.close(fd)
        try:
            sub_maker = voice_service.tts(
                text=text,
                voice_name=voice_name,
                voice_rate=voice_rate,
                voice_file=tmp_path,
                voice_volume=1.0,
            )
        except Exception as exc:
            _unlink_silent(tmp_path)
            raise StudioHttpError(
                status_code=502,
                message=f"Không thể tổng hợp giọng đọc thử: {exc}",
                code="VOICE_PREVIEW_FAILED",
            ) from exc

    if (
        sub_maker is None
        or not os.path.isfile(tmp_path)
        or os.path.getsize(tmp_path) == 0
    ):
        _unlink_silent(tmp_path)
        raise StudioHttpError(
            status_code=502,
            message="Nhà cung cấp TTS không trả về âm thanh mẫu",
            code="VOICE_PREVIEW_EMPTY",
        )
    return tmp_path


@router.post("/voices/preview")
async def preview_voice(body: VoicePreviewRequest) -> Response:
    """Synthesize a short sample clip for the selected TTS voice."""
    voice_name = body.voice_name.strip()
    if not voice_name or voice_service.is_no_voice(voice_name):
        raise StudioHttpError(
            status_code=400,
            message="Vui lòng chọn giọng đọc hợp lệ",
            code="INVALID_VOICE",
        )

    text = body.text.strip() or _default_preview_text(voice_name)
    if voice_service.is_azure_v1_voice(voice_name):
        acquired, proxy_url = _read_proxy_setting()
        if not acquired:
            raise StudioHttpError(
                status_code=409,
                message="Đang có tác vụ video giữ khóa cấu hình, vui lòng thử lại sau",
                code="RUNTIME_CONFIG_BUSY",
            )
        audio_bytes = await _synthesize_edge_preview_bytes(
            text=text,
            voice_name=voice_name,
            voice_rate=body.voice_rate,
            proxy_url=proxy_url,
        )
        return Response(
            content=audio_bytes,
            media_type="audio/mpeg",
            headers={"Cache-Control": "no-store"},
        )

    tmp_path = await anyio.to_thread.run_sync(
        _synthesize_sync_preview_file,
        text,
        voice_name,
        body.voice_rate,
    )
    suffix = Path(tmp_path).suffix.lower()
    media_type = _SUPPORTED_AUDIO_MIME.get(suffix, "audio/mpeg")
    return FileResponse(
        path=tmp_path,
        media_type=media_type,
        filename=f"preview{suffix}",
        headers={"Cache-Control": "no-store"},
        background=BackgroundTask(_unlink_silent, tmp_path),
    )


@router.get("/oauth/status")
def get_oauth_status() -> dict[str, Any]:
    """Return connection status for ChatGPT, Codex, and Kimi Code OAuth providers."""
    chatgpt_info: dict[str, Any] = {"authorized": False, "email": ""}
    try:
        details = chatgpt_auth.account_details()
        chatgpt_info = {
            "authorized": bool(details.get("authorized")),
            "connected": bool(details.get("connected")),
            "email": str(details.get("email") or ""),
        }
    except Exception as exc:
        chatgpt_info["error"] = str(exc)

    codex_authorized = False
    try:
        codex_authorized = bool(codex_oauth.account_status())
    except Exception:
        codex_authorized = False

    kimi_authorized = False
    kimi_region = ""
    try:
        kimi_authorized = bool(kimi_code_oauth.is_authorized())
        kimi_region = str(kimi_code_oauth.authorized_region() or "")
    except Exception:
        kimi_authorized = False

    return {
        "openai_chatgpt": chatgpt_info,
        "openai_codex": {"authorized": codex_authorized},
        "kimi_code": {"authorized": kimi_authorized, "region": kimi_region},
    }


def _prune_expired_flows(store: dict[str, dict[str, Any]]) -> None:
    import time

    now = time.time()
    for key in [k for k, v in store.items() if float(v.get("expires_at") or 0) <= now]:
        store.pop(key, None)


@router.post("/oauth/{provider}/start")
def start_oauth_flow(provider: str, body: OAuthActionRequest) -> dict[str, Any]:
    """Start OAuth sign-in flow for supported subscription providers."""
    normalized = provider.strip().lower()
    _prune_expired_flows(_ACTIVE_CHATGPT_FLOWS)
    _prune_expired_flows(_ACTIVE_CODEX_FLOWS)
    try:
        if normalized == "openai_chatgpt":
            flow = chatgpt_auth.begin_login()
            _ACTIVE_CHATGPT_FLOWS[flow["id"]] = flow
            return {
                "provider": normalized,
                "mode": "browser",
                "flow_id": flow["id"],
                "authorize_url": flow["authorize_url"],
                "expires_at": flow["expires_at"],
            }
        if normalized == "openai_codex":
            flow = codex_oauth.request_device_code()
            flow_id = str(flow["device_auth_id"])
            _ACTIVE_CODEX_FLOWS[flow_id] = flow
            return {
                "provider": normalized,
                "mode": "device_code",
                "flow_id": flow_id,
                "user_code": flow["user_code"],
                "verification_uri": "https://auth.openai.com/codex/device",
                "expires_at": flow["expires_at"],
            }
        if normalized == "kimi_code":
            region = body.region or kimi_code_oauth.resolve_region()
            flow = kimi_code_oauth.request_device_code(region)
            return {
                "provider": normalized,
                "mode": "device_code",
                "flow_id": str(flow["device_code"]),
                "user_code": str(flow["user_code"]),
                "verification_uri": str(flow["verification_uri_complete"]),
            }
    except Exception as exc:
        raise StudioHttpError(
            status_code=502,
            message=f"Không thể khởi tạo đăng nhập OAuth ({normalized}): {exc}",
            code="OAUTH_START_FAILED",
        ) from exc

    raise StudioHttpError(
        status_code=400,
        message=f"Unsupported OAuth provider: {provider}",
        code="UNSUPPORTED_OAUTH_PROVIDER",
    )


@router.post("/oauth/{provider}/poll")
def poll_oauth_flow(provider: str, body: OAuthActionRequest) -> dict[str, Any]:
    """Poll pending OAuth completion state."""
    normalized = provider.strip().lower()
    if normalized == "openai_chatgpt":
        flow = _ACTIVE_CHATGPT_FLOWS.get(body.flow_id)
        if not flow:
            raise StudioHttpError(404, "OAuth flow expired", "OAUTH_FLOW_EXPIRED")
        try:
            done = bool(chatgpt_auth.poll_login(flow))
        except Exception as exc:
            _ACTIVE_CHATGPT_FLOWS.pop(body.flow_id, None)
            raise StudioHttpError(400, str(exc), "OAUTH_FAILED") from exc
        if done:
            _ACTIVE_CHATGPT_FLOWS.pop(body.flow_id, None)
        return {"authorized": done}

    if normalized == "openai_codex":
        flow = _ACTIVE_CODEX_FLOWS.get(body.flow_id)
        if not flow:
            raise StudioHttpError(404, "OAuth flow expired", "OAUTH_FLOW_EXPIRED")
        try:
            done = bool(codex_oauth.poll_login(flow))
        except Exception as exc:
            _ACTIVE_CODEX_FLOWS.pop(body.flow_id, None)
            raise StudioHttpError(400, str(exc), "OAUTH_FAILED") from exc
        if done:
            _ACTIVE_CODEX_FLOWS.pop(body.flow_id, None)
        return {"authorized": done}

    if normalized == "kimi_code":
        region = body.region or kimi_code_oauth.resolve_region()
        result = kimi_code_oauth.poll_token(region, body.flow_id)
        if result.get("access_token"):
            kimi_code_oauth.store_token_bundle(region, result)
            from studio.backend.routers.settings import persist_builtin_settings_snapshot

            persist_builtin_settings_snapshot()
            return {"authorized": True}
        if result.get("pending"):
            return {"authorized": False, "pending": True}
        raise StudioHttpError(
            400, "Kimi authorization declined or expired", "OAUTH_FAILED"
        )

    raise StudioHttpError(
        400, f"Unsupported OAuth provider: {provider}", "UNSUPPORTED_OAUTH_PROVIDER"
    )


@router.post("/oauth/{provider}/disconnect")
def disconnect_oauth(provider: str) -> dict[str, bool]:
    """Clear stored credentials for the selected OAuth provider."""
    normalized = provider.strip().lower()
    if normalized == "openai_chatgpt":
        chatgpt_auth.disconnect()
        return {"disconnected": True}
    if normalized == "openai_codex":
        codex_oauth.disconnect()
        return {"disconnected": True}
    if normalized == "kimi_code":
        kimi_code_oauth.clear_credentials()
        from studio.backend.routers.settings import persist_builtin_settings_snapshot

        persist_builtin_settings_snapshot()
        return {"disconnected": True}
    raise StudioHttpError(
        400, f"Unsupported OAuth provider: {provider}", "UNSUPPORTED_OAUTH_PROVIDER"
    )
