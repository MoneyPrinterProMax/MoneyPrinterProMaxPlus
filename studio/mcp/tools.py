"""MCP tool definitions and execution handlers backed by Studio HTTP endpoints."""

from __future__ import annotations

import asyncio
import mimetypes
import os
import re
import time
from pathlib import Path
from typing import Any, Protocol
from urllib.parse import quote, unquote

TASK_STATE_FAILED = -1
TASK_STATE_COMPLETE = 1
TASK_STATE_PROCESSING = 4

_MAX_UPLOAD_BYTES = 512 * 1024 * 1024
_SAFE_TASK_ID_RE = re.compile(r"^[A-Za-z0-9_.-]{1,128}$")
_STATE_LABELS = {
    TASK_STATE_FAILED: "failed",
    TASK_STATE_COMPLETE: "completed",
    TASK_STATE_PROCESSING: "processing",
}
_TOOL_MODULES_ALLOWLIST = frozenset({"video", "audio_only", "subtitle_only"})


class McpToolError(RuntimeError):
    """Actionable tool execution error surfaced as MCP isError=true text."""


class StudioRequester(Protocol):
    """Async transport abstraction implemented by both ASGI in-process and stdlib HTTP clients."""

    async def request_json(
        self,
        method: str,
        path: str,
        *,
        query: dict[str, Any] | None = None,
        json_body: Any = None,
        multipart_file: tuple[str, str, bytes, str] | None = None,
    ) -> Any: ...

    async def download_file(self, path: str, destination: Path) -> int: ...


def _clamp_int(value: Any, default: int, minimum: int, maximum: int) -> int:
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return default
    return max(minimum, min(maximum, parsed))


def _clamp_float(value: Any, default: float, minimum: float, maximum: float) -> float:
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return default
    return max(minimum, min(maximum, parsed))


def _validate_task_id(raw: Any) -> str:
    task_id = str(raw or "").strip()
    if not _SAFE_TASK_ID_RE.match(task_id) or task_id in {".", ".."}:
        raise McpToolError("Invalid task_id format")
    return task_id


def _unwrap_upstream(payload: Any) -> Any:
    """Unwrap upstream /api/v1 responses shaped as {status, message, data}."""
    if isinstance(payload, dict) and isinstance(payload.get("status"), int) and "data" in payload:
        status = payload["status"]
        if status >= 400:
            raise McpToolError(str(payload.get("message") or f"Upstream error {status}"))
        return payload["data"]
    return payload


def _state_label(state: Any) -> str:
    try:
        return _STATE_LABELS.get(int(state), "unknown")
    except (TypeError, ValueError):
        return "unknown"


def _absolute_url(base_url: str, path_or_url: str) -> str:
    if not path_or_url:
        return ""
    if path_or_url.startswith(("http://", "https://")):
        return path_or_url
    clean_base = base_url.rstrip("/")
    if not clean_base:
        return path_or_url
    if not path_or_url.startswith("/"):
        return f"{clean_base}/{path_or_url}"
    return f"{clean_base}{path_or_url}"


def _extract_task_relpath(url_or_path: str, task_id: str) -> str:
    cleaned = unquote(str(url_or_path or "").strip())
    marker = f"/tasks/{task_id}/"
    if marker in cleaned:
        return cleaned.split(marker, 1)[1].lstrip("/")
    if "\\" in cleaned or "/" in cleaned:
        norm = cleaned.replace("\\", "/")
        needle = f"/{task_id}/"
        if needle in norm:
            return norm.split(needle, 1)[1].lstrip("/")
    return Path(cleaned).name


def _summarize_task_live(
    live: dict[str, Any], task_id: str, public_base_url: str, log_limit: int
) -> dict[str, Any]:
    task = live.get("task") or {}
    state = task.get("state")
    video_urls = [str(u) for u in (live.get("video_urls") or []) if isinstance(u, str)]
    download_urls: list[str] = []
    seen_downloads: set[str] = set()
    for url in video_urls:
        rel = _extract_task_relpath(url, task_id)
        if not rel:
            continue
        dl_path = f"/api/v1/download/{quote(task_id, safe='')}/{quote(rel, safe='/')}"
        full_dl = _absolute_url(public_base_url, dl_path)
        if full_dl not in seen_downloads:
            seen_downloads.add(full_dl)
            download_urls.append(full_dl)

    lines = live.get("lines") or []
    recent_lines = lines[-log_limit:] if log_limit > 0 else []

    return {
        "task_id": task_id,
        "state": state,
        "state_label": _state_label(state),
        "progress": task.get("progress", 0),
        "video_subject": (task.get("params") or {}).get("video_subject", ""),
        "failed_stage": task.get("failed_stage"),
        "error": task.get("error"),
        "generation_activity": live.get("generation_activity") or task.get("generation_activity"),
        "task_dir": live.get("task_dir", ""),
        "local_files": live.get("local_files") or [],
        "stream_urls": [_absolute_url(public_base_url, u) for u in video_urls],
        "download_urls": download_urls,
        "cross_post_state": task.get("cross_post_state"),
        "cross_post_results": task.get("cross_post_results") or [],
        "cross_post_error": task.get("cross_post_error"),
        "recent_logs": recent_lines,
    }


def _clean_material_filenames(raw_files: Any) -> list[str]:
    if raw_files is None:
        return []
    if not isinstance(raw_files, list):
        raise McpToolError("local_files must be an array of filenames")
    cleaned: list[str] = []
    for entry in raw_files:
        name = str(entry or "").strip()
        if not name or "/" in name or "\\" in name or name in {".", ".."}:
            raise McpToolError(f"Invalid local material filename: {entry!r}")
        cleaned.append(name)
    return cleaned


_BASE_TOOLS: list[dict[str, Any]] = [
    {
        "name": "studio_get_status",
        "description": (
            "Inspect MoneyPrinterProMaxPlus runtime status: FFmpeg, active hardware encoder, "
            "Whisper ASR mode, active LLM/voice defaults, active task counts, and masked "
            "YouTube / Facebook Fanpage connection state."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {},
            "additionalProperties": False,
        },
        "annotations": {
            "readOnlyHint": True,
            "destructiveHint": False,
            "idempotentHint": True,
            "openWorldHint": False,
        },
    },
    {
        "name": "studio_list_catalogs",
        "description": (
            "List filtered voices, fonts, BGM files, video sources, LLM providers, or uploaded "
            "local materials. Use kind='summary' first or filter with language/search to keep output concise."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "kind": {
                    "type": "string",
                    "enum": [
                        "summary",
                        "voices",
                        "fonts",
                        "bgm",
                        "video_sources",
                        "local_materials",
                        "llm_providers",
                    ],
                    "default": "summary",
                },
                "language": {
                    "type": "string",
                    "description": "Optional language prefix such as 'vi', 'en', or 'zh'.",
                    "default": "",
                },
                "search": {
                    "type": "string",
                    "description": "Case-insensitive substring filter.",
                    "default": "",
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 200,
                    "default": 40,
                },
                "refresh": {
                    "type": "boolean",
                    "default": False,
                },
            },
            "additionalProperties": False,
        },
        "annotations": {
            "readOnlyHint": True,
            "destructiveHint": False,
            "idempotentHint": True,
            "openWorldHint": False,
        },
    },
    {
        "name": "studio_generate_script",
        "description": (
            "Generate a narration script (and optionally stock-video search terms) from a topic "
            "using the Studio's configured LLM."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "video_subject": {"type": "string", "minLength": 1},
                "video_language": {"type": "string", "default": ""},
                "paragraph_number": {"type": "integer", "minimum": 1, "maximum": 10, "default": 1},
                "video_script_prompt": {"type": "string", "default": ""},
                "include_terms": {"type": "boolean", "default": True},
                "terms_amount": {"type": "integer", "minimum": 1, "maximum": 20, "default": 5},
            },
            "required": ["video_subject"],
            "additionalProperties": False,
        },
        "annotations": {
            "readOnlyHint": False,
            "destructiveHint": False,
            "idempotentHint": False,
            "openWorldHint": True,
        },
    },
    {
        "name": "studio_generate_social_metadata",
        "description": (
            "Generate title, caption/description, and hashtags for youtube, facebook_reels, "
            "tiktok, or instagram using the Studio's configured LLM."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "video_subject": {"type": "string", "minLength": 1},
                "video_script": {"type": "string", "default": ""},
                "platform": {
                    "type": "string",
                    "enum": ["youtube", "facebook_reels", "tiktok", "instagram"],
                    "default": "youtube",
                },
                "language": {"type": "string", "default": ""},
            },
            "required": ["video_subject"],
            "additionalProperties": False,
        },
        "annotations": {
            "readOnlyHint": False,
            "destructiveHint": False,
            "idempotentHint": False,
            "openWorldHint": True,
        },
    },
    {
        "name": "studio_create_video",
        "description": (
            "Queue a video, audio-only, or subtitle-only render task. Inherits active Studio "
            "voice/font defaults (preferring Vietnamese defaults when video_language starts with 'vi'). "
            "Paid AI video sources require explicit confirm_paid_source=true after user approval. "
            "Set wait=true to block until rendering completes."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "mode": {
                    "type": "string",
                    "enum": ["video", "audio_only", "subtitle_only"],
                    "default": "video",
                },
                "video_subject": {"type": "string", "default": ""},
                "video_script": {"type": "string", "default": ""},
                "video_terms": {
                    "oneOf": [
                        {"type": "string"},
                        {"type": "array", "items": {"type": "string"}},
                    ]
                },
                "video_language": {"type": "string", "default": ""},
                "video_aspect": {
                    "type": "string",
                    "enum": ["9:16", "16:9", "1:1"],
                    "default": "9:16",
                },
                "video_source": {"type": "string", "default": ""},
                "local_files": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Uploaded filenames from studio_list_catalogs(kind='local_materials').",
                },
                "video_concat_mode": {
                    "type": "string",
                    "enum": ["random", "sequential"],
                    "description": "Clip concatenation order. Defaults to sequential when 2+ local_files are passed, else random.",
                },
                "video_transition_mode": {
                    "type": "string",
                    "enum": ["None", "Shuffle", "FadeIn", "FadeOut", "SlideIn", "SlideOut", "ZoomIn", "ZoomOut"],
                    "default": "None",
                },
                "image_motion": {
                    "type": "string",
                    "enum": ["static", "zoom"],
                    "default": "zoom",
                },
                "video_clip_duration": {"type": "integer", "minimum": 1, "maximum": 15, "default": 5},
                "video_count": {"type": "integer", "minimum": 1, "maximum": 5, "default": 1},
                "paragraph_number": {"type": "integer", "minimum": 1, "maximum": 10, "default": 1},
                "voice_name": {"type": "string", "default": ""},
                "voice_rate": {"type": "number", "minimum": 0.5, "maximum": 2.0, "default": 1.0},
                "voice_volume": {"type": "number", "minimum": 0.0, "maximum": 2.0, "default": 1.0},
                "bgm_type": {"type": "string", "default": "random"},
                "bgm_file": {"type": "string", "default": ""},
                "bgm_volume": {"type": "number", "minimum": 0.0, "maximum": 1.0, "default": 0.2},
                "subtitle_enabled": {"type": "boolean", "default": True},
                "subtitle_position": {"type": "string", "default": ""},
                "subtitle_display_mode": {
                    "type": "string",
                    "enum": ["sentence", "word_by_word"],
                },
                "subtitle_animation": {
                    "type": "string",
                    "enum": ["none", "pop_spring"],
                },
                "font_name": {"type": "string", "default": ""},
                "font_size": {"type": "integer", "minimum": 12, "maximum": 200},
                "n_threads": {"type": "integer", "minimum": 1, "maximum": 16},
                "confirm_paid_source": {
                    "type": "boolean",
                    "default": False,
                    "description": "Only set true after user explicitly approves paid AI source charges.",
                },
                "wait": {"type": "boolean", "default": False},
                "timeout_seconds": {"type": "integer", "minimum": 10, "maximum": 1200, "default": 600},
            },
            "additionalProperties": False,
        },
        "annotations": {
            "readOnlyHint": False,
            "destructiveHint": False,
            "idempotentHint": False,
            "openWorldHint": True,
        },
    },
    {
        "name": "studio_get_task",
        "description": (
            "Fetch current task progress, output file paths, download/stream URLs, social upload "
            "status, and recent log lines."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "task_id": {"type": "string", "minLength": 1},
                "log_limit": {"type": "integer", "minimum": 0, "maximum": 100, "default": 30},
            },
            "required": ["task_id"],
            "additionalProperties": False,
        },
        "annotations": {
            "readOnlyHint": True,
            "destructiveHint": False,
            "idempotentHint": True,
            "openWorldHint": False,
        },
    },
    {
        "name": "studio_wait_for_task",
        "description": (
            "Wait until a render task (or social publish when wait_for_publish=true) finishes or "
            "fails, avoiding repetitive polling loops."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "task_id": {"type": "string", "minLength": 1},
                "timeout_seconds": {"type": "integer", "minimum": 5, "maximum": 1200, "default": 300},
                "poll_interval_seconds": {"type": "number", "minimum": 1.0, "maximum": 10.0, "default": 2.5},
                "wait_for_publish": {"type": "boolean", "default": False},
            },
            "required": ["task_id"],
            "additionalProperties": False,
        },
        "annotations": {
            "readOnlyHint": True,
            "destructiveHint": False,
            "idempotentHint": True,
            "openWorldHint": False,
        },
    },
    {
        "name": "studio_list_tasks",
        "description": "List recent render tasks with state, progress, subject, videos, and social publish links.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "page": {"type": "integer", "minimum": 1, "default": 1},
                "page_size": {"type": "integer", "minimum": 1, "maximum": 50, "default": 10},
            },
            "additionalProperties": False,
        },
        "annotations": {
            "readOnlyHint": True,
            "destructiveHint": False,
            "idempotentHint": True,
            "openWorldHint": False,
        },
    },
    {
        "name": "studio_delete_task",
        "description": "Delete a completed or failed render task and its files from Studio storage.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "task_id": {"type": "string", "minLength": 1},
            },
            "required": ["task_id"],
            "additionalProperties": False,
        },
        "annotations": {
            "readOnlyHint": False,
            "destructiveHint": True,
            "idempotentHint": False,
            "openWorldHint": False,
        },
    },
    {
        "name": "studio_publish_video",
        "description": (
            "Upload a completed task video to connected YouTube and/or Facebook Fanpage. "
            "Only call this tool when the user explicitly requests publishing. "
            "Defaults youtube_privacy to 'private' unless specified."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "task_id": {"type": "string", "minLength": 1},
                "platforms": {
                    "type": "array",
                    "minItems": 1,
                    "items": {"type": "string", "enum": ["youtube", "facebook"]},
                },
                "title": {"type": "string", "default": ""},
                "description": {"type": "string", "default": ""},
                "tags": {"type": "array", "items": {"type": "string"}, "default": []},
                "youtube_privacy": {
                    "type": "string",
                    "enum": ["private", "unlisted", "public"],
                    "default": "private",
                },
                "youtube_made_for_kids": {"type": "boolean"},
                "facebook_page_id": {"type": "string", "default": ""},
                "facebook_mode": {
                    "type": "string",
                    "enum": ["auto", "reels", "video"],
                    "default": "auto",
                },
                "video_file": {"type": "string", "default": ""},
                "wait": {"type": "boolean", "default": True},
                "timeout_seconds": {"type": "integer", "minimum": 10, "maximum": 1200, "default": 300},
            },
            "required": ["task_id", "platforms"],
            "additionalProperties": False,
        },
        "annotations": {
            "readOnlyHint": False,
            "destructiveHint": False,
            "idempotentHint": False,
            "openWorldHint": True,
        },
    },
]

_LOCAL_FILE_TOOLS: list[dict[str, Any]] = [
    {
        "name": "studio_upload_local_file",
        "description": (
            "Upload a video/image clip or BGM audio file from the client machine into Studio "
            "storage and return its stored filename."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "file_path": {"type": "string", "minLength": 1},
                "kind": {
                    "type": "string",
                    "enum": ["video_material", "bgm"],
                    "default": "video_material",
                },
            },
            "required": ["file_path"],
            "additionalProperties": False,
        },
        "annotations": {
            "readOnlyHint": False,
            "destructiveHint": False,
            "idempotentHint": False,
            "openWorldHint": False,
        },
    },
    {
        "name": "studio_download_artifact",
        "description": (
            "Download a rendered task video/audio/subtitle artifact from Studio onto the client "
            "machine directory."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "task_id": {"type": "string", "minLength": 1},
                "output_dir": {"type": "string", "minLength": 1},
                "filename": {
                    "type": "string",
                    "description": "Optional filename such as 'final-1.mp4'. Defaults to primary output.",
                    "default": "",
                },
            },
            "required": ["task_id", "output_dir"],
            "additionalProperties": False,
        },
        "annotations": {
            "readOnlyHint": False,
            "destructiveHint": False,
            "idempotentHint": True,
            "openWorldHint": False,
        },
    },
]


def get_tool_definitions(*, include_local_file_tools: bool) -> list[dict[str, Any]]:
    """Return tool schemas exposed for the current MCP transport."""
    if include_local_file_tools:
        return [*_BASE_TOOLS, *_LOCAL_FILE_TOOLS]
    return list(_BASE_TOOLS)


def _known_tool_names(*, include_local_file_tools: bool) -> set[str]:
    return {t["name"] for t in get_tool_definitions(include_local_file_tools=include_local_file_tools)}


def _is_terminal_render(task_summary: dict[str, Any]) -> bool:
    return task_summary.get("state") in {TASK_STATE_COMPLETE, TASK_STATE_FAILED}


def _is_terminal_publish(task_summary: dict[str, Any]) -> bool:
    return task_summary.get("cross_post_state") not in {"pending", "processing"}


async def _wait_for_task(
    requester: StudioRequester,
    task_id: str,
    *,
    public_base_url: str,
    timeout_seconds: int,
    poll_interval_seconds: float,
    wait_for_publish: bool,
) -> dict[str, Any]:
    deadline = time.monotonic() + timeout_seconds
    latest: dict[str, Any] = {}
    while True:
        live = await requester.request_json(
            "GET",
            f"/api/studio/tasks/{quote(task_id, safe='')}/live",
            query={"after": 0},
        )
        latest = _summarize_task_live(live, task_id, public_base_url, log_limit=30)
        done_render = _is_terminal_render(latest)
        done_pub = (not wait_for_publish) or _is_terminal_publish(latest)
        if done_render and done_pub:
            return {**latest, "timed_out": False}
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return {**latest, "timed_out": True}
        await asyncio.sleep(min(poll_interval_seconds, remaining))


async def _handle_get_status(requester: StudioRequester, _args: dict[str, Any]) -> dict[str, Any]:
    bootstrap = await requester.request_json("GET", "/api/studio/bootstrap")
    social = await requester.request_json("GET", "/api/studio/social/accounts")
    yt = social.get("youtube") or {}
    fb = social.get("facebook") or {}
    machine = bootstrap.get("machine") or {}
    return {
        "app_name": bootstrap.get("app_name", "MoneyPrinterProMaxPlus"),
        "upstream_version": bootstrap.get("upstream_version", ""),
        "remote_mode": bool(bootstrap.get("remote_mode", False)),
        "ffmpeg_ready": bool(bootstrap.get("ffmpeg_ready", False)),
        "video_codec_configured": bootstrap.get("video_codec_configured", ""),
        "video_codec_effective": bootstrap.get("video_codec_effective", ""),
        "whisper": bootstrap.get("whisper") or {},
        "active_llm_provider": bootstrap.get("active_llm_provider", ""),
        "active_voice_name": bootstrap.get("active_voice_name", ""),
        "active_task_count": bootstrap.get("active_task_count", 0),
        "total_task_count": bootstrap.get("total_task_count", 0),
        "storage_root": bootstrap.get("storage_root", ""),
        "machine": {
            "hostname": machine.get("hostname", ""),
            "cpu_threads": machine.get("cpu_threads"),
            "recommended_n_threads": machine.get("recommended_n_threads"),
            "available_video_codecs": machine.get("available_video_codecs") or [],
            "defaults": machine.get("defaults") or {},
        },
        "social": {
            "youtube": {
                "connected": bool(yt.get("connected")),
                "channel_title": yt.get("channel_title", ""),
                "default_privacy": yt.get("default_privacy", "private"),
            },
            "facebook": {
                "connected": bool(fb.get("connected")),
                "default_page_id": fb.get("default_page_id", ""),
                "default_mode": fb.get("default_mode", "auto"),
                "pages": [
                    {"id": p.get("id", ""), "name": p.get("name", "")}
                    for p in (fb.get("pages") or [])
                    if isinstance(p, dict)
                ],
            },
        },
    }


def _flatten_voices(voice_groups: list[dict[str, Any]], language: str, search: str) -> list[dict[str, Any]]:
    lang_norm = language.strip().lower()
    search_norm = search.strip().lower()
    rows: list[dict[str, Any]] = []
    for group in voice_groups:
        provider = str(group.get("provider") or "")
        label = str(group.get("label") or provider)
        supports_rate = bool(group.get("supports_rate", True))
        for raw_voice in group.get("voices") or []:
            voice = str(raw_voice)
            voice_l = voice.lower()
            if lang_norm:
                lang_hit = (
                    voice_l.startswith(f"{lang_norm}-")
                    or voice_l.startswith(f"{lang_norm}_")
                    or f":{lang_norm}" in voice_l
                    or lang_norm in label.lower()
                )
                if not lang_hit:
                    continue
            if search_norm and search_norm not in voice_l and search_norm not in label.lower():
                continue
            rows.append(
                {
                    "voice": voice,
                    "provider": provider,
                    "provider_label": label,
                    "supports_rate": supports_rate,
                }
            )
    if not lang_norm or lang_norm.startswith("vi"):
        rows.sort(
            key=lambda r: (
                not r["voice"].lower().startswith("vi-"),
                r["provider"],
                r["voice"].lower(),
            )
        )
    return rows


async def _handle_list_catalogs(requester: StudioRequester, args: dict[str, Any]) -> dict[str, Any]:
    kind = str(args.get("kind") or "summary").strip().lower()
    language = str(args.get("language") or "").strip()
    search = str(args.get("search") or "").strip()
    limit = _clamp_int(args.get("limit"), 40, 1, 200)
    refresh = bool(args.get("refresh", False))

    if kind == "local_materials":
        raw = await requester.request_json("GET", "/api/v1/video_materials")
        data = _unwrap_upstream(raw) or {}
        files = data.get("files") or []
        if search:
            q = search.lower()
            files = [f for f in files if q in str(f.get("name", "")).lower()]
        return {
            "kind": "local_materials",
            "total_matched": len(files),
            "files": files[:limit],
        }

    catalogs = await requester.request_json(
        "GET", "/api/studio/catalogs", query={"refresh": "true" if refresh else "false"}
    )
    voice_groups = catalogs.get("voice_groups") or []
    fonts = catalogs.get("fonts") or []
    bgm_files = catalogs.get("bgm_files") or []
    video_sources = catalogs.get("video_sources") or []
    llm_providers = catalogs.get("llm_providers") or []

    if kind == "summary":
        vi_voices = _flatten_voices(voice_groups, "vi", search)[:12]
        return {
            "kind": "summary",
            "counts": {
                "voice_providers": len(voice_groups),
                "total_voices": sum(len(g.get("voices") or []) for g in voice_groups),
                "fonts": len(fonts),
                "bgm_files": len(bgm_files),
                "video_sources": len(video_sources),
                "llm_providers": len(llm_providers),
            },
            "sample_vietnamese_voices": [v["voice"] for v in vi_voices],
            "fonts": fonts[:limit],
            "bgm_files": bgm_files[:limit],
            "video_sources": video_sources,
            "llm_providers": [
                {
                    "provider_id": p.get("provider_id"),
                    "label": p.get("default_label"),
                    "default_model": p.get("default_model"),
                }
                for p in llm_providers
            ],
        }

    if kind == "voices":
        matched = _flatten_voices(voice_groups, language, search)
        return {
            "kind": "voices",
            "total_matched": len(matched),
            "voices": matched[:limit],
        }

    if kind == "fonts":
        filtered = list(fonts)
        if search:
            q = search.lower()
            filtered = [f for f in filtered if q in str(f.get("label", "")).lower()]
        if not language or language.lower().startswith("vi"):
            filtered.sort(key=lambda f: (not bool(f.get("vietnamese_ready")), str(f.get("label", "")).lower()))
        return {"kind": "fonts", "total_matched": len(filtered), "fonts": filtered[:limit]}

    if kind == "bgm":
        filtered = list(bgm_files)
        if search:
            q = search.lower()
            filtered = [b for b in filtered if q in str(b.get("name", "")).lower()]
        return {"kind": "bgm", "total_matched": len(filtered), "bgm_files": filtered[:limit]}

    if kind == "video_sources":
        filtered = list(video_sources)
        if search:
            q = search.lower()
            filtered = [s for s in filtered if q in str(s.get("id", "")).lower()]
        return {"kind": "video_sources", "total_matched": len(filtered), "video_sources": filtered[:limit]}

    if kind == "llm_providers":
        filtered = [
            {
                "provider_id": p.get("provider_id"),
                "label": p.get("default_label"),
                "default_model": p.get("default_model"),
                "requires_api_key": p.get("requires_api_key"),
            }
            for p in llm_providers
            if not search
            or search.lower() in str(p.get("provider_id", "")).lower()
            or search.lower() in str(p.get("default_label", "")).lower()
        ]
        return {"kind": "llm_providers", "total_matched": len(filtered), "llm_providers": filtered[:limit]}

    raise McpToolError(f"Unsupported catalog kind: {kind}")


async def _handle_generate_script(requester: StudioRequester, args: dict[str, Any]) -> dict[str, Any]:
    subject = str(args.get("video_subject") or "").strip()
    if not subject:
        raise McpToolError("video_subject is required")
    language = str(args.get("video_language") or "").strip()
    paragraph_number = _clamp_int(args.get("paragraph_number"), 1, 1, 10)
    script_prompt = str(args.get("video_script_prompt") or "")

    script_resp = _unwrap_upstream(
        await requester.request_json(
            "POST",
            "/api/v1/scripts",
            json_body={
                "video_subject": subject,
                "video_language": language,
                "paragraph_number": paragraph_number,
                "video_script_prompt": script_prompt,
            },
        )
    )
    video_script = str((script_resp or {}).get("video_script") or "")
    terms: list[str] = []
    if args.get("include_terms", True):
        amount = _clamp_int(args.get("terms_amount"), 5, 1, 20)
        terms_resp = _unwrap_upstream(
            await requester.request_json(
                "POST",
                "/api/v1/terms",
                json_body={
                    "video_subject": subject,
                    "video_script": video_script,
                    "amount": amount,
                },
            )
        )
        terms = list((terms_resp or {}).get("video_terms") or [])
    return {
        "video_subject": subject,
        "video_script": video_script,
        "video_terms": terms,
    }


async def _handle_generate_social_metadata(requester: StudioRequester, args: dict[str, Any]) -> dict[str, Any]:
    subject = str(args.get("video_subject") or "").strip()
    if not subject:
        raise McpToolError("video_subject is required")
    platform = str(args.get("platform") or "youtube").strip()
    language = str(args.get("language") or "").strip() or "auto"
    raw = await requester.request_json(
        "POST",
        "/api/v1/social-metadata",
        json_body={
            "video_subject": subject,
            "video_script": str(args.get("video_script") or ""),
            "language": language,
            "platform": platform,
        },
    )
    return _unwrap_upstream(raw)


async def _handle_create_video(
    requester: StudioRequester, args: dict[str, Any], *, public_base_url: str
) -> dict[str, Any]:
    mode = str(args.get("mode") or "video").strip().lower()
    if mode not in _TOOL_MODULES_ALLOWLIST:
        raise McpToolError(f"Unsupported mode: {mode}")

    subject = str(args.get("video_subject") or "").strip()
    script = str(args.get("video_script") or "").strip()
    language = str(args.get("video_language") or "").strip()

    if mode == "video" and not subject:
        raise McpToolError("video_subject is required when mode='video'")
    if mode in {"audio_only", "subtitle_only"} and not script:
        raise McpToolError("video_script is required when mode is audio_only or subtitle_only")

    bootstrap = await requester.request_json("GET", "/api/studio/bootstrap")
    machine = bootstrap.get("machine") or {}
    defaults = machine.get("defaults") or {}

    voice_name = str(args.get("voice_name") or "").strip() or str(defaults.get("voice_name") or "").strip()
    if not voice_name and language.lower().startswith("vi"):
        voice_name = "vi-VN-HoaiMyNeural-Female"

    font_name = str(args.get("font_name") or "").strip() or str(defaults.get("font_name") or "").strip()
    if not font_name and language.lower().startswith("vi"):
        font_name = "BeVietnamPro-Bold.ttf"

    local_files = _clean_material_filenames(args.get("local_files"))
    video_source = str(args.get("video_source") or "").strip()
    if not video_source:
        video_source = "local" if local_files else str(defaults.get("video_source") or "pexels")

    confirm_paid = bool(args.get("confirm_paid_source", False))
    if video_source in {"aigei", "modelflare"} and not confirm_paid:
        raise McpToolError(
            f"video_source='{video_source}' creates paid charges. Ask the user to confirm before setting confirm_paid_source=true."
        )

    bgm_file = str(args.get("bgm_file") or "").strip()
    bgm_type = str(args.get("bgm_type") or defaults.get("bgm_type") or "random").strip()
    if bgm_file and bgm_type == "random":
        bgm_type = "custom"

    if mode == "audio_only":
        endpoint = "/api/v1/audio"
        body: dict[str, Any] = {
            "video_script": script,
            "video_language": language,
            "voice_volume": _clamp_float(args.get("voice_volume"), 1.0, 0.0, 2.0),
            "voice_rate": _clamp_float(args.get("voice_rate"), 1.0, 0.5, 2.0),
            "bgm_type": bgm_type,
            "bgm_file": bgm_file,
            "bgm_volume": _clamp_float(args.get("bgm_volume"), float(defaults.get("bgm_volume") or 0.2), 0.0, 1.0),
            "video_source": video_source,
        }
        if voice_name:
            body["voice_name"] = voice_name
    elif mode == "subtitle_only":
        endpoint = "/api/v1/subtitle"
        body = {
            "video_script": script,
            "video_language": language,
            "voice_volume": _clamp_float(args.get("voice_volume"), 1.0, 0.0, 2.0),
            "voice_rate": _clamp_float(args.get("voice_rate"), 1.0, 0.5, 2.0),
            "bgm_type": bgm_type,
            "bgm_file": bgm_file,
            "bgm_volume": _clamp_float(args.get("bgm_volume"), float(defaults.get("bgm_volume") or 0.2), 0.0, 1.0),
            "subtitle_enabled": bool(args.get("subtitle_enabled", True)),
            "subtitle_position": str(args.get("subtitle_position") or defaults.get("subtitle_position") or "bottom"),
            "subtitle_display_mode": str(
                args.get("subtitle_display_mode") or defaults.get("subtitle_display_mode") or "sentence"
            ),
            "subtitle_animation": str(
                args.get("subtitle_animation") or defaults.get("subtitle_animation") or "none"
            ),
            "font_size": _clamp_int(args.get("font_size"), 60, 12, 200),
            "video_source": video_source,
        }
        if voice_name:
            body["voice_name"] = voice_name
        if font_name:
            body["font_name"] = font_name
    else:
        endpoint = "/api/v1/videos"
        recommended_threads = machine.get("recommended_n_threads") or 2
        concat_mode = str(args.get("video_concat_mode") or "").strip().lower()
        if concat_mode not in {"random", "sequential"}:
            concat_mode = "sequential" if len(local_files) >= 2 else "random"
        raw_transition = str(args.get("video_transition_mode") or "None").strip().lower()
        transition_map = {
            m.lower(): m for m in ("None", "Shuffle", "FadeIn", "FadeOut", "SlideIn", "SlideOut", "ZoomIn", "ZoomOut")
        }
        transition_mode = transition_map.get(raw_transition, "None")
        image_motion = str(args.get("image_motion") or "zoom").strip().lower()
        if image_motion not in {"static", "zoom"}:
            image_motion = "zoom"
        body = {
            "video_subject": subject,
            "video_script": script,
            "video_aspect": str(args.get("video_aspect") or "9:16"),
            "video_source": video_source,
            "video_language": language,
            "video_clip_duration": _clamp_int(args.get("video_clip_duration"), 5, 1, 15),
            "video_count": _clamp_int(args.get("video_count"), 1, 1, 5),
            "paragraph_number": _clamp_int(args.get("paragraph_number"), 1, 1, 10),
            "video_concat_mode": concat_mode,
            "video_transition_mode": transition_mode,
            "image_motion": image_motion,
            "voice_volume": _clamp_float(args.get("voice_volume"), 1.0, 0.0, 2.0),
            "voice_rate": _clamp_float(args.get("voice_rate"), 1.0, 0.5, 2.0),
            "bgm_type": bgm_type,
            "bgm_file": bgm_file,
            "bgm_volume": _clamp_float(args.get("bgm_volume"), float(defaults.get("bgm_volume") or 0.2), 0.0, 1.0),
            "subtitle_enabled": bool(args.get("subtitle_enabled", defaults.get("subtitle_enabled", True))),
            "subtitle_position": str(args.get("subtitle_position") or defaults.get("subtitle_position") or "bottom"),
            "subtitle_display_mode": str(
                args.get("subtitle_display_mode") or defaults.get("subtitle_display_mode") or "sentence"
            ),
            "subtitle_animation": str(
                args.get("subtitle_animation") or defaults.get("subtitle_animation") or "none"
            ),
            "font_size": _clamp_int(args.get("font_size"), 60, 12, 200),
            "n_threads": _clamp_int(args.get("n_threads"), int(recommended_threads), 1, 16),
        }
        if voice_name:
            body["voice_name"] = voice_name
        if font_name:
            body["font_name"] = font_name
        if args.get("video_terms") is not None:
            body["video_terms"] = args["video_terms"]
        if local_files:
            body["video_materials"] = [
                {"provider": "local", "url": filename, "duration": 0}
                for filename in local_files
            ]
        if video_source == "aigei" and confirm_paid:
            body["confirm_aigei_charge"] = True
        if video_source == "modelflare" and confirm_paid:
            body["confirm_modelflare_charge"] = True

    created = _unwrap_upstream(await requester.request_json("POST", endpoint, json_body=body))
    task_id = str((created or {}).get("task_id") or "").strip()
    if not task_id:
        raise McpToolError("Backend did not return a task_id")

    if bool(args.get("wait", False)):
        timeout = _clamp_int(args.get("timeout_seconds"), 600, 10, 1200)
        waited = await _wait_for_task(
            requester,
            task_id,
            public_base_url=public_base_url,
            timeout_seconds=timeout,
            poll_interval_seconds=2.5,
            wait_for_publish=False,
        )
        return {"queued": True, "mode": mode, **waited}

    return {"queued": True, "mode": mode, "task_id": task_id}


async def _handle_get_task(
    requester: StudioRequester, args: dict[str, Any], *, public_base_url: str
) -> dict[str, Any]:
    task_id = _validate_task_id(args.get("task_id"))
    log_limit = _clamp_int(args.get("log_limit"), 30, 0, 100)
    live = await requester.request_json(
        "GET",
        f"/api/studio/tasks/{quote(task_id, safe='')}/live",
        query={"after": 0},
    )
    return _summarize_task_live(live, task_id, public_base_url, log_limit=log_limit)


async def _handle_wait_for_task(
    requester: StudioRequester, args: dict[str, Any], *, public_base_url: str
) -> dict[str, Any]:
    task_id = _validate_task_id(args.get("task_id"))
    timeout_seconds = _clamp_int(args.get("timeout_seconds"), 300, 5, 1200)
    poll_interval = _clamp_float(args.get("poll_interval_seconds"), 2.5, 1.0, 10.0)
    wait_for_publish = bool(args.get("wait_for_publish", False))
    return await _wait_for_task(
        requester,
        task_id,
        public_base_url=public_base_url,
        timeout_seconds=timeout_seconds,
        poll_interval_seconds=poll_interval,
        wait_for_publish=wait_for_publish,
    )


async def _handle_list_tasks(requester: StudioRequester, args: dict[str, Any]) -> dict[str, Any]:
    page = _clamp_int(args.get("page"), 1, 1, 1000)
    page_size = _clamp_int(args.get("page_size"), 10, 1, 50)
    raw = await requester.request_json(
        "GET", "/api/v1/tasks", query={"page": page, "page_size": page_size}
    )
    data = _unwrap_upstream(raw) or {}
    tasks = []
    for task in data.get("tasks") or []:
        if not isinstance(task, dict):
            continue
        params = task.get("params") or {}
        tasks.append(
            {
                "task_id": task.get("task_id"),
                "state": task.get("state"),
                "state_label": _state_label(task.get("state")),
                "progress": task.get("progress", 0),
                "video_subject": params.get("video_subject", ""),
                "videos": task.get("videos") or [],
                "combined_videos": task.get("combined_videos") or [],
                "cross_post_state": task.get("cross_post_state"),
                "cross_post_results": task.get("cross_post_results") or [],
                "error": task.get("error"),
            }
        )
    return {
        "tasks": tasks,
        "total": data.get("total", len(tasks)),
        "page": data.get("page", page),
        "page_size": data.get("page_size", page_size),
    }


async def _handle_delete_task(requester: StudioRequester, args: dict[str, Any]) -> dict[str, Any]:
    task_id = _validate_task_id(args.get("task_id"))
    _unwrap_upstream(
        await requester.request_json("DELETE", f"/api/v1/tasks/{quote(task_id, safe='')}")
    )
    return {"deleted": True, "task_id": task_id}


async def _handle_publish_video(
    requester: StudioRequester, args: dict[str, Any], *, public_base_url: str
) -> dict[str, Any]:
    task_id = _validate_task_id(args.get("task_id"))
    raw_platforms = args.get("platforms")
    if not isinstance(raw_platforms, list) or not raw_platforms:
        raise McpToolError("platforms must include at least one of 'youtube' or 'facebook'")

    platforms = [str(p).strip().lower() for p in raw_platforms if str(p).strip()]
    body: dict[str, Any] = {
        "platforms": platforms,
        "title": str(args.get("title") or ""),
        "description": str(args.get("description") or ""),
        "tags": [str(t) for t in (args.get("tags") or [])],
        "youtube_privacy": str(args.get("youtube_privacy") or "private").strip().lower(),
        "facebook_page_id": str(args.get("facebook_page_id") or ""),
        "facebook_mode": str(args.get("facebook_mode") or "auto").strip().lower(),
        "video_file": str(args.get("video_file") or ""),
    }
    if "youtube_made_for_kids" in args and args["youtube_made_for_kids"] is not None:
        body["youtube_made_for_kids"] = bool(args["youtube_made_for_kids"])

    queued = await requester.request_json(
        "POST",
        f"/api/studio/tasks/{quote(task_id, safe='')}/publish",
        json_body=body,
    )
    if bool(args.get("wait", True)):
        timeout = _clamp_int(args.get("timeout_seconds"), 300, 10, 1200)
        waited = await _wait_for_task(
            requester,
            task_id,
            public_base_url=public_base_url,
            timeout_seconds=timeout,
            poll_interval_seconds=2.0,
            wait_for_publish=True,
        )
        return {"queued": queued, **waited}
    return {"queued": queued}


async def _handle_upload_local_file(requester: StudioRequester, args: dict[str, Any]) -> dict[str, Any]:
    raw_path = str(args.get("file_path") or "").strip()
    if not raw_path:
        raise McpToolError("file_path is required")
    kind = str(args.get("kind") or "video_material").strip().lower()
    if kind not in {"video_material", "bgm"}:
        raise McpToolError("kind must be 'video_material' or 'bgm'")

    try:
        resolved = Path(raw_path).expanduser().resolve()
    except OSError as exc:
        raise McpToolError(f"Invalid file_path: {exc}") from exc

    if not resolved.is_file():
        raise McpToolError(f"File does not exist: {resolved}")
    size_bytes = resolved.stat().st_size
    if size_bytes <= 0:
        raise McpToolError("Cannot upload empty file")
    if size_bytes > _MAX_UPLOAD_BYTES:
        raise McpToolError(f"File exceeds 512 MiB upload limit ({size_bytes} bytes)")

    mime_type, _ = mimetypes.guess_type(resolved.name)
    data = resolved.read_bytes()
    endpoint = "/api/v1/video_materials" if kind == "video_material" else "/api/v1/musics"
    resp = _unwrap_upstream(
        await requester.request_json(
            "POST",
            endpoint,
            multipart_file=("file", resolved.name, data, mime_type or "application/octet-stream"),
        )
    )
    return {
        "kind": kind,
        "source_name": resolved.name,
        "stored_file": str((resp or {}).get("file") or ""),
        "size_bytes": size_bytes,
    }


async def _handle_download_artifact(
    requester: StudioRequester, args: dict[str, Any]
) -> dict[str, Any]:
    task_id = _validate_task_id(args.get("task_id"))
    raw_dir = str(args.get("output_dir") or "").strip()
    if not raw_dir:
        raise McpToolError("output_dir is required")

    try:
        out_dir = Path(raw_dir).expanduser().resolve()
    except OSError as exc:
        raise McpToolError(f"Invalid output_dir: {exc}") from exc

    requested_name = str(args.get("filename") or "").strip()
    if requested_name:
        if "/" in requested_name or "\\" in requested_name or requested_name in {".", ".."}:
            raise McpToolError(f"Invalid filename: {requested_name!r}")
        rel_path = requested_name
    else:
        live = await requester.request_json(
            "GET",
            f"/api/studio/tasks/{quote(task_id, safe='')}/live",
            query={"after": 0},
        )
        candidates = list(live.get("video_urls") or []) or list(live.get("local_files") or [])
        if not candidates:
            raise McpToolError(f"No output artifacts found for task {task_id}")
        preferred = next((c for c in candidates if "final-" in str(c)), candidates[0])
        rel_path = _extract_task_relpath(str(preferred), task_id)
        if not rel_path or rel_path in {".", ".."}:
            raise McpToolError("Could not resolve artifact filename")

    safe_basename = Path(rel_path).name
    if not safe_basename or safe_basename in {".", ".."}:
        raise McpToolError("Invalid artifact filename")

    out_dir.mkdir(parents=True, exist_ok=True)
    destination = out_dir / safe_basename
    part_path = out_dir / f".{safe_basename}.{os.getpid()}.part"

    download_path = f"/api/v1/download/{quote(task_id, safe='')}/{quote(rel_path, safe='/')}"
    try:
        written = await requester.download_file(download_path, part_path)
        part_path.replace(destination)
    except Exception:
        if part_path.exists():
            part_path.unlink(missing_ok=True)
        raise

    return {
        "task_id": task_id,
        "filename": safe_basename,
        "saved_path": str(destination),
        "size_bytes": written,
    }


async def call_tool(
    name: str,
    arguments: dict[str, Any],
    requester: StudioRequester,
    *,
    public_base_url: str = "",
    include_local_file_tools: bool = False,
) -> dict[str, Any]:
    """Dispatch a validated MCP tool call onto Studio HTTP APIs."""
    if name not in _known_tool_names(include_local_file_tools=include_local_file_tools):
        raise McpToolError(f"Tool '{name}' is not enabled on this transport")

    if name == "studio_get_status":
        return await _handle_get_status(requester, arguments)
    if name == "studio_list_catalogs":
        return await _handle_list_catalogs(requester, arguments)
    if name == "studio_generate_script":
        return await _handle_generate_script(requester, arguments)
    if name == "studio_generate_social_metadata":
        return await _handle_generate_social_metadata(requester, arguments)
    if name == "studio_create_video":
        return await _handle_create_video(requester, arguments, public_base_url=public_base_url)
    if name == "studio_get_task":
        return await _handle_get_task(requester, arguments, public_base_url=public_base_url)
    if name == "studio_wait_for_task":
        return await _handle_wait_for_task(requester, arguments, public_base_url=public_base_url)
    if name == "studio_list_tasks":
        return await _handle_list_tasks(requester, arguments)
    if name == "studio_delete_task":
        return await _handle_delete_task(requester, arguments)
    if name == "studio_publish_video":
        return await _handle_publish_video(requester, arguments, public_base_url=public_base_url)
    if name == "studio_upload_local_file":
        return await _handle_upload_local_file(requester, arguments)
    if name == "studio_download_artifact":
        return await _handle_download_artifact(requester, arguments)
    raise McpToolError(f"Unknown tool: {name}")
