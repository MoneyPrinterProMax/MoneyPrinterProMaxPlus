"""Append-only SQLite AI generation cost ledger and provider usage calculators."""

from __future__ import annotations

import json
import math
import re
import threading
import time
import uuid
from pathlib import Path
from typing import Any

import jmespath

from studio.backend import db

# Official paid-tier pricing rates (USD per 1M tokens)
_OMNI_INPUT_PER_M = 1.50
_OMNI_VIDEO_PER_M = 12.00
_OMNI_TEXT_PER_M = 9.00
_OMNI_FALLBACK_PER_SEC: dict[str, float] = {
    "360p": 0.023,
    "720p": 0.070,
    "1080p": 0.104,
    "4k": 0.209,
}

_IMG_FLASH_RATES = (0.30, 30.00, 2.50)  # input, output, thought per 1M tokens
_IMG_PRO_RATES = (2.00, 120.00, 12.00)

_BACKFILL_LOCK = threading.Lock()
_BACKFILL_MARKER_KEY = "cost_ledger_backfill_v1"
_SERVER_TAKE_RE = re.compile(
    r"^S0*([1-9]\d*)_take0*(\d+)_([A-Za-z0-9_-]+)\.(mp4|mov|webm|mkv|png|jpg|jpeg|webp)$",
    re.IGNORECASE,
)
_BACKFILL_PAID_GENERATORS = frozenset(
    {
        "gemini_veo",
        "gemini_image",
        "muse2api_image",
        "muse2api_video",
        "wavespeed",
        "volcengine_seedance",
        "metaso_minimax",
    }
)


def _field(obj: Any, name: str, default: Any = None) -> Any:
    if obj is None:
        return default
    if isinstance(obj, dict):
        return obj.get(name, default)
    return getattr(obj, name, default)


def _safe_int(val: Any) -> int:
    try:
        num = int(val or 0)
        return max(0, num)
    except (TypeError, ValueError):
        return 0


def _safe_float(val: Any) -> float | None:
    if isinstance(val, bool) or val is None or val == "":
        return None
    try:
        num = float(val)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(num) or num < 0:
        return None
    return num


def empty_cost_summary() -> dict[str, Any]:
    """Return zero-initialized summary dict for timelines and projects."""
    return {
        "total_cost_usd": 0.0,
        "active_cost_usd": 0.0,
        "regen_cost_usd": 0.0,
        "image_cost_usd": 0.0,
        "video_cost_usd": 0.0,
        "run_count": 0,
        "regen_count": 0,
        "image_count": 0,
        "video_count": 0,
        "entries": [],
    }


def compute_gemini_omni_cost(
    interaction: Any, model_id: str, duration_sec: float, resolution: str
) -> dict[str, Any]:
    """Compute exact USD cost from Gemini Omni Interactions usage tokens or duration fallback."""
    usage = _field(interaction, "usage")
    input_tokens = _safe_int(_field(usage, "total_input_tokens", 0))
    total_out = _safe_int(_field(usage, "total_output_tokens", 0))
    thought_tokens = _safe_int(_field(usage, "total_thought_tokens", 0))

    video_tokens = 0
    for item in _field(usage, "output_tokens_by_modality") or []:
        mod = str(_field(item, "modality", "") or "").lower()
        if "video" in mod:
            video_tokens += _safe_int(_field(item, "tokens", 0))
    if video_tokens == 0 and total_out > 0:
        video_tokens = total_out
    text_out = max(0, total_out - video_tokens)

    clean_dur = max(0.0, float(duration_sec or 0.0))
    if input_tokens > 0 or total_out > 0:
        cost_usd = (
            input_tokens * _OMNI_INPUT_PER_M
            + video_tokens * _OMNI_VIDEO_PER_M
            + (text_out + thought_tokens) * _OMNI_TEXT_PER_M
        ) / 1_000_000.0
        pricing_source = "usage_tokens"
    else:
        res_key = str(resolution or "720p").strip().lower()
        rate = _OMNI_FALLBACK_PER_SEC.get(res_key, 0.070)
        cost_usd = clean_dur * rate
        pricing_source = "rate_estimate"

    return {
        "media_kind": "video",
        "model_id": str(model_id or "gemini-omni-1.2-flash").strip()[:120],
        "input_tokens": input_tokens,
        "output_tokens": total_out,
        "video_tokens": video_tokens,
        "thought_tokens": thought_tokens,
        "duration_sec": round(clean_dur, 2),
        "cost_usd": round(cost_usd, 6),
        "pricing_source": pricing_source,
    }


def compute_gemini_image_cost(response: Any, model_id: str) -> dict[str, Any]:
    """Compute USD cost for Gemini multimodal image generation from usage_metadata."""
    um = _field(response, "usage_metadata")
    input_tokens = _safe_int(_field(um, "prompt_token_count", 0))
    output_tokens = _safe_int(_field(um, "candidates_token_count", 0))
    thought_tokens = _safe_int(_field(um, "thoughts_token_count", 0))

    clean_model = str(model_id or "gemini-2.5-flash-image").strip()[:120]
    is_pro = "pro" in clean_model.lower()
    in_rate, out_rate, th_rate = _IMG_PRO_RATES if is_pro else _IMG_FLASH_RATES

    if output_tokens > 0:
        cost_usd = (
            input_tokens * in_rate + output_tokens * out_rate + thought_tokens * th_rate
        ) / 1_000_000.0
        pricing_source = "usage_tokens"
    else:
        cost_usd = 0.134 if is_pro else 0.039
        pricing_source = "rate_estimate"

    return {
        "media_kind": "image",
        "model_id": clean_model,
        "input_tokens": input_tokens,
        "output_tokens": output_tokens,
        "video_tokens": 0,
        "thought_tokens": thought_tokens,
        "duration_sec": 0.0,
        "cost_usd": round(cost_usd, 6),
        "pricing_source": pricing_source,
    }


def compute_veo_cost(model_id: str, duration_sec: float, resolution: str) -> dict[str, Any]:
    """Compute per-second Veo cost based on model tier and output resolution."""
    m = str(model_id or "veo-2.0-generate-001").strip()
    ml = m.lower()
    res = str(resolution or "1080p").strip().lower()
    if "lite" in ml:
        rate = 0.08 if res == "1080p" else 0.05
    elif "fast" in ml:
        rate = 0.30 if res == "4k" else (0.12 if res == "1080p" else 0.10)
    elif "veo-3" in ml:
        rate = 0.60 if res == "4k" else 0.40
    else:
        rate = 0.50

    clean_dur = max(0.0, float(duration_sec or 0.0))
    return {
        "media_kind": "video",
        "model_id": m[:120],
        "input_tokens": 0,
        "output_tokens": 0,
        "video_tokens": 0,
        "thought_tokens": 0,
        "duration_sec": round(clean_dur, 2),
        "cost_usd": round(clean_dur * rate, 6),
        "pricing_source": "rate_estimate",
    }


def compute_custom_provider_cost(
    cfg: dict[str, Any], payload_json: Any, duration_sec: float
) -> dict[str, Any]:
    """Extract custom Video API cost from JMESPath expression or configured unit rates."""
    clean_dur = max(0.0, float(duration_sec or 0.0))
    cost_expr = str(cfg.get("cost_expr") or "").strip()
    cost_usd = 0.0
    pricing_source = "unconfigured"

    if cost_expr and payload_json is not None:
        try:
            raw_val = jmespath.search(cost_expr, payload_json)
            parsed = _safe_float(raw_val)
            if parsed is not None:
                cost_usd = parsed
                pricing_source = "provider_json"
        except Exception:
            pass

    if pricing_source == "unconfigured":
        per_sec = _safe_float(cfg.get("cost_per_sec_usd")) or 0.0
        per_run = _safe_float(cfg.get("cost_per_run_usd")) or 0.0
        if per_sec > 0:
            cost_usd = clean_dur * per_sec
            pricing_source = "rate_estimate"
        elif per_run > 0:
            cost_usd = per_run
            pricing_source = "rate_estimate"

    return {
        "media_kind": "video",
        "model_id": str(cfg.get("model") or "").strip()[:120],
        "input_tokens": 0,
        "output_tokens": 0,
        "video_tokens": 0,
        "thought_tokens": 0,
        "duration_sec": round(clean_dur, 2),
        "cost_usd": round(cost_usd, 6),
        "pricing_source": pricing_source,
    }


def compute_muse2api_cost(
    media_kind: str, model_id: str, duration_sec: float = 0.0
) -> dict[str, Any]:
    """Record zero USD spend for muse.ai web-session quota runs."""
    return {
        "media_kind": "image" if media_kind == "image" else "video",
        "model_id": str(model_id or ("muse-image" if media_kind == "image" else "muse-video"))[:120],
        "input_tokens": 0,
        "output_tokens": 0,
        "video_tokens": 0,
        "thought_tokens": 0,
        "duration_sec": 0.0 if media_kind == "image" else round(max(0.0, float(duration_sec or 0.0)), 2),
        "cost_usd": 0.0,
        "pricing_source": "module_quota",
    }


def compute_material_adapter_cost(generator_id: str, duration_sec: float) -> dict[str, Any] | None:
    """Estimate cost for built-in material video adapters; returns None for free stock sources."""
    gid = str(generator_id or "").strip().lower()
    if gid == "pexels":
        return None
    rate_map = {
        "wavespeed": 0.05,
        "volcengine_seedance": 0.05,
        "metaso_minimax": 0.06,
    }
    rate = rate_map.get(gid)
    if rate is None:
        return None
    clean_dur = max(0.0, float(duration_sec or 0.0))
    return {
        "media_kind": "video",
        "model_id": gid[:120],
        "input_tokens": 0,
        "output_tokens": 0,
        "video_tokens": 0,
        "thought_tokens": 0,
        "duration_sec": round(clean_dur, 2),
        "cost_usd": round(clean_dur * rate, 6),
        "pricing_source": "rate_estimate",
    }


def compute_wavespeed_i2v_cost(model_id: str, duration_sec: float) -> dict[str, Any]:
    """Compute WaveSpeed I2V cost from the configured WaveSpeed model tier."""
    mid = str(model_id or "wavespeed-ai/wan-2.2/i2v-5b-720p").strip().lower()
    clean_dur = max(1.0, float(duration_sec or 5.0))
    if "i2v-5b" in mid:
        eff_dur = 5.0
        cost_usd = 0.05
    elif "i2v-480p-ultra-fast" in mid:
        eff_dur = clean_dur
        cost_usd = 0.01 * clean_dur
    elif "i2v-720p-ultra-fast" in mid:
        eff_dur = clean_dur
        cost_usd = 0.02 * clean_dur
    elif "vidu/q2-pro/image-to-video-fast" in mid:
        eff_dur = clean_dur
        cost_usd = 0.015 * clean_dur
    elif "seedance-v1.5-pro" in mid:
        eff_dur = clean_dur
        cost_usd = 0.02 * clean_dur
    elif "kling-v2.6-std" in mid:
        eff_dur = clean_dur
        cost_usd = 0.042 * clean_dur
    else:
        eff_dur = clean_dur
        cost_usd = 0.03 * clean_dur
    return {
        "media_kind": "video",
        "model_id": str(model_id or mid).strip()[:120],
        "input_tokens": 0,
        "output_tokens": 0,
        "video_tokens": 0,
        "thought_tokens": 0,
        "duration_sec": round(eff_dur, 2),
        "cost_usd": round(cost_usd, 6),
        "pricing_source": "model_rate",
    }


def record_generation_cost(
    *,
    project_id: str,
    timeline_id: str,
    timeline_name: str = "",
    slot_index: int = 0,
    slot_title: str = "",
    filename: str = "",
    media_kind: str = "video",
    generator_id: str = "",
    model_id: str = "",
    input_tokens: int = 0,
    output_tokens: int = 0,
    video_tokens: int = 0,
    thought_tokens: int = 0,
    duration_sec: float = 0.0,
    cost_usd: float = 0.0,
    pricing_source: str = "usage_tokens",
    created_at: float | None = None,
) -> dict[str, Any]:
    """Append an immutable AI generation cost entry to SQLite."""
    row_id = f"cost_{uuid.uuid4().hex[:12]}"
    ts = float(created_at if created_at is not None else time.time())
    clean_kind = "image" if str(media_kind or "").strip().lower() == "image" else "video"
    clean_cost = round(max(0.0, float(cost_usd or 0.0)), 6)
    record = {
        "id": row_id,
        "project_id": str(project_id or "").strip()[:64],
        "timeline_id": str(timeline_id or "").strip()[:64],
        "timeline_name": str(timeline_name or "").strip()[:100],
        "slot_index": max(0, int(slot_index or 0)),
        "slot_title": str(slot_title or "").strip()[:100],
        "filename": str(filename or "").strip()[:256],
        "media_kind": clean_kind,
        "generator_id": str(generator_id or "").strip()[:64],
        "model_id": str(model_id or "").strip()[:120],
        "input_tokens": _safe_int(input_tokens),
        "output_tokens": _safe_int(output_tokens),
        "video_tokens": _safe_int(video_tokens),
        "thought_tokens": _safe_int(thought_tokens),
        "duration_sec": round(max(0.0, float(duration_sec or 0.0)), 2),
        "cost_usd": clean_cost,
        "pricing_source": str(pricing_source or "usage_tokens").strip()[:32],
        "created_at": ts,
    }
    with db.connect_db(write=True) as conn:
        conn.execute(
            """
            INSERT INTO generation_costs (
                id, project_id, timeline_id, timeline_name, slot_index, slot_title,
                filename, media_kind, generator_id, model_id,
                input_tokens, output_tokens, video_tokens, thought_tokens,
                duration_sec, cost_usd, pricing_source, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                record["id"],
                record["project_id"],
                record["timeline_id"],
                record["timeline_name"],
                record["slot_index"],
                record["slot_title"],
                record["filename"],
                record["media_kind"],
                record["generator_id"],
                record["model_id"],
                record["input_tokens"],
                record["output_tokens"],
                record["video_tokens"],
                record["thought_tokens"],
                record["duration_sec"],
                record["cost_usd"],
                record["pricing_source"],
                record["created_at"],
            ),
        )
    return record


def _format_entry(row: Any, *, is_active_take: bool = False, slot_deleted: bool = False) -> dict[str, Any]:
    d = dict(row)
    return {
        "id": str(d["id"]),
        "project_id": str(d.get("project_id") or ""),
        "timeline_id": str(d.get("timeline_id") or ""),
        "timeline_name": str(d.get("timeline_name") or ""),
        "slot_index": int(d.get("slot_index") or 0),
        "slot_title": str(d.get("slot_title") or ""),
        "filename": str(d.get("filename") or ""),
        "media_kind": str(d.get("media_kind") or "video"),
        "generator_id": str(d.get("generator_id") or ""),
        "model_id": str(d.get("model_id") or ""),
        "input_tokens": int(d.get("input_tokens") or 0),
        "output_tokens": int(d.get("output_tokens") or 0),
        "video_tokens": int(d.get("video_tokens") or 0),
        "thought_tokens": int(d.get("thought_tokens") or 0),
        "duration_sec": round(float(d.get("duration_sec") or 0.0), 2),
        "cost_usd": round(float(d.get("cost_usd") or 0.0), 6),
        "pricing_source": str(d.get("pricing_source") or "usage_tokens"),
        "created_at": float(d.get("created_at") or 0.0),
        "is_active_take": bool(is_active_take),
        "slot_deleted": bool(slot_deleted),
    }


def _find_active_row_ids(
    rows: list[Any],
    active_file_by_slot: dict[int, str],
) -> set[str]:
    """Identify the newest ledger row matching each slot's currently selected take."""
    matched_id_by_slot: dict[int, str] = {}
    for row in rows:
        sidx = int(row["slot_index"] or 0)
        sel = active_file_by_slot.get(sidx, "")
        fname = str(row["filename"] or "").strip()
        if sel and fname and sel == fname:
            matched_id_by_slot[sidx] = str(row["id"])
    return set(matched_id_by_slot.values())


def attach_timeline_costs(tl: dict[str, Any]) -> dict[str, Any]:
    """Populate slot-level and timeline-level AI generation cost metrics onto a timeline dict."""
    tid = str(tl.get("id") or "").strip()
    slots = [s for s in (tl.get("flow_slots") or []) if isinstance(s, dict)]
    if not tid:
        tl["cost_summary"] = empty_cost_summary()
        return tl

    with db.connect_db(write=False) as conn:
        rows = conn.execute(
            "SELECT * FROM generation_costs WHERE timeline_id = ? ORDER BY created_at ASC, rowid ASC",
            (tid,),
        ).fetchall()

    slot_by_idx: dict[int, dict[str, Any]] = {}
    active_file_by_slot: dict[int, str] = {}
    for slot in slots:
        sidx = int(slot.get("slot_index") or 0)
        slot_by_idx[sidx] = slot
        active_file_by_slot[sidx] = str(slot.get("selected_file") or "").strip()
        slot["cost_usd"] = 0.0
        slot["active_take_cost_usd"] = 0.0
        slot["regen_cost_usd"] = 0.0
        slot["generation_runs"] = []

    if not rows:
        tl["cost_summary"] = empty_cost_summary()
        return tl

    active_ids = _find_active_row_ids(rows, active_file_by_slot)
    formatted_asc: list[dict[str, Any]] = []
    runs_by_slot: dict[int, list[dict[str, Any]]] = {}

    total_cost = 0.0
    active_cost = 0.0
    image_cost = 0.0
    video_cost = 0.0
    image_count = 0
    video_count = 0
    regen_count = 0

    for row in rows:
        sidx = int(row["slot_index"] or 0)
        rid = str(row["id"])
        is_active = rid in active_ids
        is_deleted = sidx not in slot_by_idx
        entry = _format_entry(row, is_active_take=is_active, slot_deleted=is_deleted)
        formatted_asc.append(entry)
        runs_by_slot.setdefault(sidx, []).append(entry)

        c = entry["cost_usd"]
        total_cost += c
        if is_active:
            active_cost += c
        else:
            regen_count += 1
        if entry["media_kind"] == "image":
            image_cost += c
            image_count += 1
        else:
            video_cost += c
            video_count += 1

    for sidx, slot in slot_by_idx.items():
        slot_runs = list(reversed(runs_by_slot.get(sidx, [])))
        slot_total = sum(r["cost_usd"] for r in slot_runs)
        slot_active = sum(r["cost_usd"] for r in slot_runs if r["is_active_take"])
        slot["cost_usd"] = round(slot_total, 6)
        slot["active_take_cost_usd"] = round(slot_active, 6)
        slot["regen_cost_usd"] = round(max(0.0, slot_total - slot_active), 6)
        slot["generation_runs"] = slot_runs

    tl["cost_summary"] = {
        "total_cost_usd": round(total_cost, 6),
        "active_cost_usd": round(active_cost, 6),
        "regen_cost_usd": round(max(0.0, total_cost - active_cost), 6),
        "image_cost_usd": round(image_cost, 6),
        "video_cost_usd": round(video_cost, 6),
        "run_count": len(formatted_asc),
        "regen_count": regen_count,
        "image_count": image_count,
        "video_count": video_count,
        "entries": list(reversed(formatted_asc)),
    }
    return tl


def _aggregate_group_rows(rows: list[Any], key_col: str) -> dict[str, dict[str, Any]]:
    out: dict[str, dict[str, Any]] = {}
    for row in rows:
        k = str(row[key_col] or "").strip()
        if not k:
            continue
        out[k] = {
            "total_cost_usd": round(float(row["total_cost_usd"] or 0.0), 6),
            "active_cost_usd": 0.0,
            "regen_cost_usd": 0.0,
            "image_cost_usd": round(float(row["image_cost_usd"] or 0.0), 6),
            "video_cost_usd": round(float(row["video_cost_usd"] or 0.0), 6),
            "run_count": int(row["run_count"] or 0),
            "regen_count": 0,
            "image_count": int(row["image_count"] or 0),
            "video_count": int(row["video_count"] or 0),
        }
    return out


def summarize_timelines_costs(timeline_ids: list[str]) -> dict[str, dict[str, Any]]:
    """Aggregate total AI spend per timeline in batched SQL queries."""
    clean_ids = [str(tid).strip() for tid in timeline_ids if str(tid).strip()]
    if not clean_ids:
        return {}
    out: dict[str, dict[str, Any]] = {}
    chunk_size = 400
    with db.connect_db(write=False) as conn:
        for i in range(0, len(clean_ids), chunk_size):
            chunk = clean_ids[i : i + chunk_size]
            placeholders = ",".join("?" for _ in chunk)
            rows = conn.execute(
                f"""
                SELECT
                    timeline_id,
                    COALESCE(SUM(cost_usd), 0) AS total_cost_usd,
                    COALESCE(SUM(CASE WHEN media_kind = 'image' THEN cost_usd ELSE 0 END), 0) AS image_cost_usd,
                    COALESCE(SUM(CASE WHEN media_kind != 'image' THEN cost_usd ELSE 0 END), 0) AS video_cost_usd,
                    COUNT(*) AS run_count,
                    COALESCE(SUM(CASE WHEN media_kind = 'image' THEN 1 ELSE 0 END), 0) AS image_count,
                    COALESCE(SUM(CASE WHEN media_kind != 'image' THEN 1 ELSE 0 END), 0) AS video_count
                FROM generation_costs
                WHERE timeline_id IN ({placeholders})
                GROUP BY timeline_id
                """,
                tuple(chunk),
            ).fetchall()
            out.update(_aggregate_group_rows(rows, "timeline_id"))
    return out


def summarize_projects_costs() -> dict[str, dict[str, Any]]:
    """Aggregate lifetime AI spend per project (including deleted draft timelines/scenes)."""
    with db.connect_db(write=False) as conn:
        rows = conn.execute(
            """
            SELECT
                project_id,
                COALESCE(SUM(cost_usd), 0) AS total_cost_usd,
                COALESCE(SUM(CASE WHEN media_kind = 'image' THEN cost_usd ELSE 0 END), 0) AS image_cost_usd,
                COALESCE(SUM(CASE WHEN media_kind != 'image' THEN cost_usd ELSE 0 END), 0) AS video_cost_usd,
                COUNT(*) AS run_count,
                COALESCE(SUM(CASE WHEN media_kind = 'image' THEN 1 ELSE 0 END), 0) AS image_count,
                COALESCE(SUM(CASE WHEN media_kind != 'image' THEN 1 ELSE 0 END), 0) AS video_count
            FROM generation_costs
            WHERE project_id != ''
            GROUP BY project_id
            """
        ).fetchall()
    return _aggregate_group_rows(rows, "project_id")


def get_project_cost_ledger(
    project_id: str,
    existing_timelines: dict[str, Any],
    *,
    limit: int = 200,
) -> dict[str, Any]:
    """Return full project cost summary, per-timeline breakdown (including deleted drafts), and recent runs."""
    clean_pid = str(project_id or "").strip()
    safe_limit = max(1, min(500, int(limit)))
    with db.connect_db(write=False) as conn:
        rows = conn.execute(
            "SELECT * FROM generation_costs WHERE project_id = ? ORDER BY created_at ASC, rowid ASC",
            (clean_pid,),
        ).fetchall()

    if not rows:
        return {
            "project_id": clean_pid,
            "cost_summary": empty_cost_summary(),
            "by_timeline": [],
            "entries": [],
        }

    # Build lookup of active filenames per surviving timeline
    tl_names: dict[str, str] = {}
    tl_active_files: dict[str, dict[int, str]] = {}
    for tid, val in existing_timelines.items():
        if isinstance(val, dict):
            tl_names[tid] = str(val.get("name") or tid)
            tl_active_files[tid] = {
                int(s.get("slot_index") or 0): str(s.get("selected_file") or "").strip()
                for s in (val.get("flow_slots") or [])
                if isinstance(s, dict)
            }
        else:
            tl_names[tid] = str(val or tid)
            tl_active_files[tid] = {}

    rows_by_tl: dict[str, list[Any]] = {}
    for row in rows:
        tid = str(row["timeline_id"] or "").strip() or "_unknown"
        rows_by_tl.setdefault(tid, []).append(row)

    active_ids: set[str] = set()
    for tid, tl_rows in rows_by_tl.items():
        if tid in tl_active_files:
            active_ids.update(_find_active_row_ids(tl_rows, tl_active_files[tid]))

    total_cost = 0.0
    active_cost = 0.0
    image_cost = 0.0
    video_cost = 0.0
    image_count = 0
    video_count = 0
    regen_count = 0
    formatted_asc: list[dict[str, Any]] = []
    by_timeline_map: dict[str, dict[str, Any]] = {}

    for row in rows:
        tid = str(row["timeline_id"] or "").strip()
        rid = str(row["id"])
        is_deleted_tl = bool(tid) and tid not in existing_timelines
        active_map = tl_active_files.get(tid, {})
        sidx = int(row["slot_index"] or 0)
        slot_deleted = is_deleted_tl or (sidx not in active_map)
        is_active = rid in active_ids
        entry = _format_entry(row, is_active_take=is_active, slot_deleted=slot_deleted)
        if tid and tid in tl_names and tl_names[tid]:
            entry["timeline_name"] = tl_names[tid]
        formatted_asc.append(entry)

        c = entry["cost_usd"]
        total_cost += c
        if is_active:
            active_cost += c
        else:
            regen_count += 1
        if entry["media_kind"] == "image":
            image_cost += c
            image_count += 1
        else:
            video_cost += c
            video_count += 1

        group_key = tid or "_unknown"
        grp = by_timeline_map.get(group_key)
        if grp is None:
            grp = {
                "timeline_id": tid,
                "timeline_name": entry["timeline_name"] or tid or "Video nháp",
                "is_deleted": is_deleted_tl,
                "total_cost_usd": 0.0,
                "active_cost_usd": 0.0,
                "regen_cost_usd": 0.0,
                "image_cost_usd": 0.0,
                "video_cost_usd": 0.0,
                "run_count": 0,
                "regen_count": 0,
                "last_run_at": 0.0,
            }
            by_timeline_map[group_key] = grp
        elif entry["timeline_name"] and grp["is_deleted"]:
            grp["timeline_name"] = entry["timeline_name"]
        grp["total_cost_usd"] += c
        if is_active:
            grp["active_cost_usd"] += c
        else:
            grp["regen_count"] += 1
        if entry["media_kind"] == "image":
            grp["image_cost_usd"] += c
        else:
            grp["video_cost_usd"] += c
        grp["run_count"] += 1
        grp["last_run_at"] = max(grp["last_run_at"], entry["created_at"])

    by_timeline: list[dict[str, Any]] = []
    for grp in by_timeline_map.values():
        t_tot = round(grp["total_cost_usd"], 6)
        t_act = round(grp["active_cost_usd"], 6)
        grp["total_cost_usd"] = t_tot
        grp["active_cost_usd"] = t_act
        grp["regen_cost_usd"] = round(max(0.0, t_tot - t_act), 6)
        grp["image_cost_usd"] = round(grp["image_cost_usd"], 6)
        grp["video_cost_usd"] = round(grp["video_cost_usd"], 6)
        by_timeline.append(grp)
    by_timeline.sort(key=lambda item: -float(item["last_run_at"]))

    summary = {
        "total_cost_usd": round(total_cost, 6),
        "active_cost_usd": round(active_cost, 6),
        "regen_cost_usd": round(max(0.0, total_cost - active_cost), 6),
        "image_cost_usd": round(image_cost, 6),
        "video_cost_usd": round(video_cost, 6),
        "run_count": len(formatted_asc),
        "regen_count": regen_count,
        "image_count": image_count,
        "video_count": video_count,
    }
    return {
        "project_id": clean_pid,
        "cost_summary": summary,
        "by_timeline": by_timeline,
        "entries": list(reversed(formatted_asc))[:safe_limit],
    }


def delete_project_costs(project_id: str) -> None:
    """Remove all AI generation cost rows when an entire project is deleted."""
    clean_pid = str(project_id or "").strip()
    if not clean_pid:
        return
    with db.connect_db(write=True) as conn:
        conn.execute("DELETE FROM generation_costs WHERE project_id = ?", (clean_pid,))


def _probe_video_duration_safe(file_path: Path, continuity_mod: Any) -> float:
    if not (file_path.is_file() and file_path.stat().st_size > 0):
        return 0.0
    try:
        return max(0.0, float(continuity_mod.probe_media_file(file_path).get("duration") or 0.0))
    except Exception:
        return 0.0


def _resolve_backfill_duration(
    *,
    fname: str,
    local_path: Path,
    slot: dict[str, Any],
    media_obj: dict[str, Any] | None,
    v1_dur_by_fname: dict[str, float],
    continuity_mod: Any,
    r2_mod: Any,
) -> float:
    dur = _probe_video_duration_safe(local_path, continuity_mod)
    if dur > 0:
        return dur
    if media_obj and float(media_obj.get("duration_sec") or 0.0) > 0:
        return float(media_obj["duration_sec"])
    if v1_dur_by_fname.get(fname, 0.0) > 0:
        return v1_dur_by_fname[fname]
    if (
        str(slot.get("selected_file") or "") == fname
        and len(slot.get("matched_files") or []) <= 1
        and float(slot.get("matched_duration_sec") or 0.0) > 0
    ):
        return float(slot["matched_duration_sec"])
    if media_obj and media_obj.get("r2_key") and r2_mod.is_r2_enabled():
        try:
            r2_mod.download_to_path(str(media_obj["r2_key"]), local_path)
            dur = _probe_video_duration_safe(local_path, continuity_mod)
            if dur > 0:
                return dur
        except Exception:
            pass
    return max(0.0, float(slot.get("recommended_flow_seconds") or 5.0))


def _resolve_backfill_created_at(
    *,
    local_path: Path,
    media_obj: dict[str, Any] | None,
    tl: dict[str, Any],
    slot_index: int,
    take_num: int,
) -> float:
    if media_obj and float(media_obj.get("created_at") or 0.0) > 0:
        base_ts = float(media_obj["created_at"])
    elif local_path.is_file():
        base_ts = float(local_path.stat().st_mtime)
    else:
        base_ts = float(tl.get("created_at") or time.time()) + slot_index * 1.0
    # Preserve take01 < take02 ordering when timestamps tie within the same second.
    return base_ts + take_num * 1e-4


def _compute_backfill_cost_meta(
    *,
    gen_tag: str,
    ext: str,
    duration_sec: float,
    resolution: str,
    gemini_video_model: str,
    gemini_image_model: str,
    custom_cfg_by_id: dict[str, dict[str, Any]],
    image_extensions: frozenset[str],
) -> dict[str, Any] | None:
    if gen_tag == "gemini_image":
        if ext not in image_extensions:
            return None
        return compute_gemini_image_cost(None, gemini_image_model)
    if gen_tag == "muse2api_image":
        if ext not in image_extensions:
            return None
        return compute_muse2api_cost("image", "muse-image")
    if ext in image_extensions:
        return None
    if gen_tag == "muse2api_video":
        return compute_muse2api_cost("video", "muse-video", duration_sec)
    if gen_tag == "gemini_veo":
        if "omni" in gemini_video_model.lower():
            return compute_gemini_omni_cost(None, gemini_video_model, duration_sec, resolution)
        return compute_veo_cost(gemini_video_model, duration_sec, resolution)
    if gen_tag in {"wavespeed", "volcengine_seedance", "metaso_minimax"}:
        return compute_material_adapter_cost(gen_tag, duration_sec)
    if gen_tag.startswith("custom_video_"):
        return compute_custom_provider_cost(custom_cfg_by_id.get(gen_tag, {}), None, duration_sec)
    return None


def backfill_historical_costs(*, force: bool = False) -> dict[str, Any]:
    """One-time idempotent backfill of pre-ledger server Flow takes into generation_costs."""
    with _BACKFILL_LOCK:
        if not force and db.kv_get("system", _BACKFILL_MARKER_KEY) is not None:
            return {"skipped": True, "inserted_count": 0, "scanned_timelines": 0}

        from app.config import config
        from studio.backend import continuity, flow_bridge, flow_generator, r2_storage, timeline_store

        timeline_store._import_legacy_timelines_if_needed()
        raw_timelines = db.kv_list("timelines")
        if not raw_timelines:
            # Skip writing the completion marker on empty DBs so later tests or imports still backfill.
            return {"skipped": True, "inserted_count": 0, "scanned_timelines": 0}

        with db.connect_db(write=False) as conn:
            existing_pairs = {
                (str(r["timeline_id"]), str(r["filename"]))
                for r in conn.execute("SELECT timeline_id, filename FROM generation_costs").fetchall()
            }
            media_rows = conn.execute(
                "SELECT entity_id, filename, duration_sec, size_bytes, created_at, r2_key "
                "FROM media_objects WHERE category = 'timeline' AND r2_key LIKE 'timelines/%/inbox/%'"
            ).fetchall()
            prof_rows = conn.execute(
                "SELECT id, config_json FROM provider_profiles WHERE category = 'video'"
            ).fetchall()

        media_by_tl_file: dict[tuple[str, str], dict[str, Any]] = {}
        media_files_by_tl: dict[str, set[str]] = {}
        for row in media_rows:
            tid = str(row["entity_id"] or "").strip()
            fname = str(row["filename"] or "").strip()
            if not tid or not fname:
                continue
            media_by_tl_file[(tid, fname)] = dict(row)
            media_files_by_tl.setdefault(tid, set()).add(fname)

        custom_cfg_by_id: dict[str, dict[str, Any]] = {}
        for row in prof_rows:
            pid = str(row["id"] or "").strip()
            if not pid:
                continue
            try:
                cfg = json.loads(row["config_json"] or "{}")
            except ValueError:
                cfg = {}
            if not isinstance(cfg, dict):
                cfg = {}
            custom_cfg_by_id[pid.lower()] = cfg
            # Match reserve_slot_take_path's 28-char sanitized filename tag truncation.
            trunc_key = re.sub(r"[^A-Za-z0-9_-]+", "_", pid)[:28].strip("._-").lower()
            if trunc_key:
                custom_cfg_by_id.setdefault(trunc_key, cfg)

        gemini_video_model = flow_generator._resolve_gemini_video_model()
        gemini_image_model = (
            str(config.app.get("gemini_image_model") or "").strip() or "gemini-2.5-flash-image"
        )

        inserted_count = 0
        for tid, raw_tl in raw_timelines:
            try:
                tl = timeline_store._normalize_timeline(raw_tl)
            except Exception:
                continue

            slot_by_idx = {
                int(s["slot_index"]): s
                for s in (tl.get("flow_slots") or [])
                if isinstance(s, dict) and int(s.get("slot_index") or 0) > 0
            }
            v1_dur_by_fname = {
                str(c.get("filename") or ""): float(c.get("natural_duration") or 0.0)
                for c in (tl.get("v1_clips") or [])
                if isinstance(c, dict)
                and not c.get("is_image")
                and str(c.get("filename") or "").strip()
                and float(c.get("natural_duration") or 0.0) > 0
            }

            candidate_names: set[str] = set(media_files_by_tl.get(tid, ()))
            for slot in slot_by_idx.values():
                for name in (
                    slot.get("selected_file"),
                    *(slot.get("matched_files") or ()),
                    *(slot.get("alternate_takes") or ()),
                ):
                    clean = str(name or "").strip()
                    if clean:
                        candidate_names.add(clean)

            inbox_dir = flow_bridge.flow_inbox_dir(tid, create=False)
            if inbox_dir.is_dir():
                for entry in inbox_dir.iterdir():
                    if entry.is_file():
                        candidate_names.add(entry.name)

            parsed_candidates: list[tuple[int, int, str, str, str]] = []
            for fname in candidate_names:
                if (tid, fname) in existing_pairs:
                    continue
                match = _SERVER_TAKE_RE.match(fname)
                if not match:
                    continue
                slot_idx = int(match.group(1))
                take_num = int(match.group(2))
                gen_tag = match.group(3).lower()
                ext = f".{match.group(4).lower()}"
                if gen_tag not in _BACKFILL_PAID_GENERATORS and not gen_tag.startswith("custom_video_"):
                    continue
                parsed_candidates.append((slot_idx, take_num, gen_tag, ext, fname))

            parsed_candidates.sort(key=lambda item: (item[0], item[1], item[4]))
            resolution = str(tl.get("resolution") or "720p")

            for slot_idx, take_num, gen_tag, ext, fname in parsed_candidates:
                slot = slot_by_idx.get(slot_idx, {})
                local_path = inbox_dir / fname
                media_obj = media_by_tl_file.get((tid, fname))
                created_at = _resolve_backfill_created_at(
                    local_path=local_path,
                    media_obj=media_obj,
                    tl=tl,
                    slot_index=slot_idx,
                    take_num=take_num,
                )
                duration_sec = (
                    0.0
                    if gen_tag in {"gemini_image", "muse2api_image"} or ext in continuity.IMAGE_EXTENSIONS
                    else _resolve_backfill_duration(
                        fname=fname,
                        local_path=local_path,
                        slot=slot,
                        media_obj=media_obj,
                        v1_dur_by_fname=v1_dur_by_fname,
                        continuity_mod=continuity,
                        r2_mod=r2_storage,
                    )
                )
                cost_meta = _compute_backfill_cost_meta(
                    gen_tag=gen_tag,
                    ext=ext,
                    duration_sec=duration_sec,
                    resolution=resolution,
                    gemini_video_model=gemini_video_model,
                    gemini_image_model=gemini_image_model,
                    custom_cfg_by_id=custom_cfg_by_id,
                    image_extensions=continuity.IMAGE_EXTENSIONS,
                )
                if not cost_meta:
                    continue
                record_generation_cost(
                    project_id=str(tl.get("project_id") or "default"),
                    timeline_id=tid,
                    timeline_name=str(tl.get("name") or ""),
                    slot_index=slot_idx,
                    slot_title=str(slot.get("title_vi") or f"Cảnh {slot_idx}"),
                    filename=fname,
                    generator_id=gen_tag,
                    created_at=created_at,
                    **cost_meta,
                )
                existing_pairs.add((tid, fname))
                inserted_count += 1

        summary = {
            "skipped": False,
            "completed_at": time.time(),
            "inserted_count": inserted_count,
            "scanned_timelines": len(raw_timelines),
        }
        db.kv_set("system", _BACKFILL_MARKER_KEY, summary)
        return summary
