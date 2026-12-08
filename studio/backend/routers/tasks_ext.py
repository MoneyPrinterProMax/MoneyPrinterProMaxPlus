"""Live task telemetry, incremental log cursor, voice preview, and OAuth routes."""

from __future__ import annotations

import os
import tempfile
from pathlib import Path
from typing import Any
from urllib.parse import quote

from fastapi import APIRouter, Query
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field
from starlette.background import BackgroundTask

from app.config import config
from app.services import chatgpt_auth, codex_oauth, kimi_code_oauth
from app.services import state as sm
from app.services import voice as voice_service
from app.utils import utils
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


def _default_preview_text(voice_name: str) -> str:
    lowered = voice_name.lower()
    if lowered.startswith("vi-"):
        return "Xin chào, đây là giọng đọc thử của MoneyPrinterProMaxPlus."
    if lowered.startswith("zh-"):
        return "你好，这是 MoneyPrinterProMaxPlus 的语音试听示例。"
    if lowered.startswith("ja-"):
        return "こんにちは、MoneyPrinterProMaxPlus の音声プレビューです。"
    if lowered.startswith("ko-"):
        return "안녕하세요, MoneyPrinterProMaxPlus 음성 미리듣기입니다."
    return "Hello, this is a voice preview from MoneyPrinterProMaxPlus."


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
                    video_urls.append(item)
                    continue
                try:
                    resolved = Path(item).resolve()
                except OSError:
                    continue
                if resolved.is_file():
                    local_files.append(item)
                    if resolved.is_relative_to(base_dir):
                        rel = resolved.relative_to(base_dir).as_posix()
                        video_urls.append(f"/tasks/{quote(rel, safe='/')}")

    return {
        "task_id": task_id,
        "task": task,
        "generation_activity": (task or {}).get("generation_activity"),
        "task_dir": task_dir,
        "local_files": local_files,
        "video_urls": video_urls,
        "next_seq": next_seq,
        "lines": lines,
    }


@router.post("/voices/preview")
def preview_voice(body: VoicePreviewRequest) -> FileResponse:
    """Synthesize a short sample clip for the selected TTS voice."""
    voice_name = body.voice_name.strip()
    if not voice_name or voice_service.is_no_voice(voice_name):
        raise StudioHttpError(
            status_code=400,
            message="Vui lòng chọn giọng đọc hợp lệ",
            code="INVALID_VOICE",
        )

    text = body.text.strip() or _default_preview_text(voice_name)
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
                voice_rate=body.voice_rate,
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
        return {"disconnected": True}
    raise StudioHttpError(
        400, f"Unsupported OAuth provider: {provider}", "UNSUPPORTED_OAUTH_PROVIDER"
    )
