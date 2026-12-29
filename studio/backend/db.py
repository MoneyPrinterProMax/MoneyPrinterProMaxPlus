"""SQLite WAL database manager for VPS Gateway and local studio persistence."""

from __future__ import annotations

import json
import os
import sqlite3
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

from app import paths

_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT UNIQUE NOT NULL,
    display_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'owner',
    active INTEGER NOT NULL DEFAULT 1,
    token_version INTEGER NOT NULL DEFAULT 1,
    must_change_password INTEGER NOT NULL DEFAULT 0,
    two_factor_required INTEGER NOT NULL DEFAULT 0,
    totp_enabled_at REAL,
    passkey_count INTEGER NOT NULL DEFAULT 0,
    failed_attempts INTEGER NOT NULL DEFAULT 0,
    locked_until REAL,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT UNIQUE NOT NULL,
    user_agent TEXT NOT NULL DEFAULT '',
    ip_address TEXT NOT NULL DEFAULT '',
    expires_at REAL NOT NULL,
    revoked_at REAL,
    token_version INTEGER NOT NULL DEFAULT 1,
    created_at REAL NOT NULL,
    last_seen_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_token ON auth_sessions(token_hash);

CREATE TABLE IF NOT EXISTS api_tokens (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    prefix TEXT NOT NULL,
    token_hash TEXT UNIQUE NOT NULL,
    kind TEXT NOT NULL DEFAULT 'mcp',
    last_used_at REAL,
    expires_at REAL,
    revoked_at REAL,
    created_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_api_tokens_hash ON api_tokens(token_hash);

CREATE TABLE IF NOT EXISTS kv_documents (
    namespace TEXT NOT NULL,
    doc_key TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    updated_at REAL NOT NULL,
    PRIMARY KEY (namespace, doc_key)
);

CREATE TABLE IF NOT EXISTS tasks (
    task_id TEXT PRIMARY KEY,
    state INTEGER NOT NULL,
    progress INTEGER NOT NULL DEFAULT 0,
    payload_json TEXT NOT NULL,
    owner_key TEXT NOT NULL DEFAULT '',
    owner_token TEXT NOT NULL DEFAULT '',
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tasks_updated_at ON tasks(updated_at DESC);

CREATE TABLE IF NOT EXISTS task_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    level TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at REAL NOT NULL,
    UNIQUE(task_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_task_logs_task_seq ON task_logs(task_id, seq);

CREATE TABLE IF NOT EXISTS provider_profiles (
    id TEXT PRIMARY KEY,
    category TEXT NOT NULL,
    adapter TEXT NOT NULL,
    label TEXT NOT NULL,
    is_custom INTEGER NOT NULL DEFAULT 1,
    enabled INTEGER NOT NULL DEFAULT 1,
    is_default INTEGER NOT NULL DEFAULT 0,
    config_json TEXT NOT NULL,
    secret_ciphertext TEXT NOT NULL DEFAULT '',
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_provider_category ON provider_profiles(category, is_custom);

CREATE TABLE IF NOT EXISTS media_objects (
    r2_key TEXT PRIMARY KEY,
    bucket TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL,
    entity_id TEXT NOT NULL DEFAULT '',
    filename TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL DEFAULT 0,
    width INTEGER,
    height INTEGER,
    duration_sec REAL,
    storage_backend TEXT NOT NULL DEFAULT 'local',
    created_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_media_entity ON media_objects(category, entity_id);

CREATE TABLE IF NOT EXISTS mcp_sessions (
    session_id TEXT PRIMARY KEY,
    transport TEXT NOT NULL,
    client_name TEXT NOT NULL,
    client_version TEXT NOT NULL DEFAULT '',
    protocol_version TEXT NOT NULL DEFAULT '',
    connected_at REAL NOT NULL,
    last_seen_at REAL NOT NULL,
    disconnected_at REAL,
    last_activity TEXT NOT NULL DEFAULT '',
    call_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS mcp_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    ts REAL NOT NULL,
    session_id TEXT NOT NULL,
    transport TEXT NOT NULL,
    client_name TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    phase TEXT NOT NULL,
    summary TEXT NOT NULL,
    entity_type TEXT NOT NULL DEFAULT '',
    entity_id TEXT NOT NULL DEFAULT '',
    project_id TEXT NOT NULL DEFAULT '',
    task_id TEXT NOT NULL DEFAULT '',
    progress_pct INTEGER
);

CREATE TABLE IF NOT EXISTS worker_nodes (
    worker_id TEXT PRIMARY KEY,
    hostname TEXT NOT NULL,
    tailnet_ip TEXT NOT NULL DEFAULT '',
    capabilities_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'online',
    active_job_id TEXT NOT NULL DEFAULT '',
    last_heartbeat_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS worker_jobs (
    job_id TEXT PRIMARY KEY,
    job_type TEXT NOT NULL,
    task_id TEXT NOT NULL DEFAULT '',
    timeline_id TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'queued',
    worker_id TEXT NOT NULL DEFAULT '',
    payload_json TEXT NOT NULL,
    result_json TEXT NOT NULL DEFAULT '{}',
    error TEXT NOT NULL DEFAULT '',
    progress INTEGER NOT NULL DEFAULT 0,
    created_at REAL NOT NULL,
    claimed_at REAL,
    completed_at REAL
);
CREATE INDEX IF NOT EXISTS idx_worker_jobs_status ON worker_jobs(status, created_at);

CREATE TABLE IF NOT EXISTS action_jobs (
    job_id TEXT PRIMARY KEY,
    action_type TEXT NOT NULL,
    scope_type TEXT NOT NULL DEFAULT 'global',
    scope_id TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'running',
    progress INTEGER NOT NULL DEFAULT 0,
    label TEXT NOT NULL DEFAULT '',
    payload_json TEXT NOT NULL DEFAULT '{}',
    result_json TEXT NOT NULL DEFAULT '{}',
    error TEXT NOT NULL DEFAULT '',
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL,
    completed_at REAL
);
CREATE INDEX IF NOT EXISTS idx_action_jobs_active ON action_jobs(status, scope_type, scope_id);

CREATE TABLE IF NOT EXISTS push_subscriptions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL DEFAULT 'local',
    endpoint TEXT UNIQUE NOT NULL,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    user_agent TEXT NOT NULL DEFAULT '',
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS generation_costs (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL DEFAULT '',
    timeline_id TEXT NOT NULL DEFAULT '',
    timeline_name TEXT NOT NULL DEFAULT '',
    slot_index INTEGER NOT NULL DEFAULT 0,
    slot_title TEXT NOT NULL DEFAULT '',
    filename TEXT NOT NULL DEFAULT '',
    media_kind TEXT NOT NULL DEFAULT 'video',
    generator_id TEXT NOT NULL DEFAULT '',
    model_id TEXT NOT NULL DEFAULT '',
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    video_tokens INTEGER NOT NULL DEFAULT 0,
    thought_tokens INTEGER NOT NULL DEFAULT 0,
    duration_sec REAL NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0,
    pricing_source TEXT NOT NULL DEFAULT 'usage_tokens',
    created_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gen_costs_project ON generation_costs(project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_gen_costs_timeline ON generation_costs(timeline_id, slot_index, created_at DESC);

CREATE TABLE IF NOT EXISTS social_comments (
    id TEXT PRIMARY KEY,
    platform TEXT NOT NULL,
    task_id TEXT NOT NULL DEFAULT '',
    timeline_id TEXT NOT NULL DEFAULT '',
    project_id TEXT NOT NULL DEFAULT '',
    video_id TEXT NOT NULL,
    target_channel_id TEXT NOT NULL DEFAULT '',
    comment_id TEXT NOT NULL,
    author_name TEXT NOT NULL DEFAULT '',
    author_id TEXT NOT NULL DEFAULT '',
    comment_text TEXT NOT NULL,
    comment_published_at TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'draft_ready',
    classification TEXT NOT NULL DEFAULT '',
    reply_text TEXT NOT NULL DEFAULT '',
    reply_comment_id TEXT NOT NULL DEFAULT '',
    due_at REAL,
    replied_at REAL,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT NOT NULL DEFAULT '',
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL,
    UNIQUE(platform, comment_id)
);
CREATE INDEX IF NOT EXISTS idx_social_comments_status_due ON social_comments(status, due_at, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_social_comments_video ON social_comments(platform, video_id);

CREATE TABLE IF NOT EXISTS radar_channels (
    channel_id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT '',
    country TEXT NOT NULL DEFAULT '',
    subscribers INTEGER NOT NULL DEFAULT 0,
    video_count INTEGER NOT NULL DEFAULT 0,
    published_at TEXT NOT NULL DEFAULT '',
    uploads_playlist_id TEXT NOT NULL DEFAULT '',
    median_views REAL NOT NULL DEFAULT 0,
    ai_style TEXT NOT NULL DEFAULT '',
    watched INTEGER NOT NULL DEFAULT 1,
    last_checked_at REAL NOT NULL DEFAULT 0,
    created_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_radar_channels_watched ON radar_channels(watched, last_checked_at);

CREATE TABLE IF NOT EXISTS radar_videos (
    video_id TEXT PRIMARY KEY,
    channel_id TEXT NOT NULL DEFAULT '',
    channel_title TEXT NOT NULL DEFAULT '',
    channel_subs INTEGER NOT NULL DEFAULT 0,
    channel_age_days INTEGER NOT NULL DEFAULT 0,
    region TEXT NOT NULL DEFAULT 'US',
    format TEXT NOT NULL DEFAULT 'long',
    title TEXT NOT NULL DEFAULT '',
    title_vi TEXT NOT NULL DEFAULT '',
    description_snippet TEXT NOT NULL DEFAULT '',
    tags_json TEXT NOT NULL DEFAULT '[]',
    category_id TEXT NOT NULL DEFAULT '',
    thumbnail_url TEXT NOT NULL DEFAULT '',
    published_at TEXT NOT NULL DEFAULT '',
    duration_sec INTEGER NOT NULL DEFAULT 0,
    views INTEGER NOT NULL DEFAULT 0,
    likes INTEGER NOT NULL DEFAULT 0,
    comments INTEGER NOT NULL DEFAULT 0,
    views_per_hour REAL NOT NULL DEFAULT 0,
    delta_views_24h INTEGER NOT NULL DEFAULT 0,
    breakout_ratio REAL NOT NULL DEFAULT 0,
    outlier_score REAL NOT NULL DEFAULT 0,
    viral_score REAL NOT NULL DEFAULT 0,
    ai_replicable_score INTEGER NOT NULL DEFAULT 0,
    ai_format_tag TEXT NOT NULL DEFAULT 'unknown',
    ai_exclude_reason TEXT NOT NULL DEFAULT '',
    suggested_mode TEXT NOT NULL DEFAULT 'flow',
    key_phrase TEXT NOT NULL DEFAULT '',
    hook_angle_vi TEXT NOT NULL DEFAULT '',
    source_kind TEXT NOT NULL DEFAULT 'search',
    first_seen_at REAL NOT NULL,
    last_seen_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_radar_videos_score ON radar_videos(viral_score DESC, last_seen_at DESC);
CREATE INDEX IF NOT EXISTS idx_radar_videos_region_fmt ON radar_videos(region, format, viral_score DESC);

CREATE TABLE IF NOT EXISTS radar_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    video_id TEXT NOT NULL,
    captured_at REAL NOT NULL,
    views INTEGER NOT NULL DEFAULT 0,
    likes INTEGER NOT NULL DEFAULT 0,
    comments INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_radar_snapshots_vid ON radar_snapshots(video_id, captured_at DESC);
"""

_DB_LOCK = threading.RLock()
_INITIALIZED_PATHS: set[Path] = set()


def get_db_path() -> Path:
    """Resolve active SQLite database path dynamically from STUDIO_DB_PATH or storage_root()."""
    override = os.environ.get("STUDIO_DB_PATH", "").strip()
    if override:
        return Path(override).expanduser().resolve()
    return (paths.storage_root() / "studio" / "studio.db").resolve()


def reset_db_cache() -> None:
    """Clear initialized-path cache when tests switch storage_root()."""
    with _DB_LOCK:
        _INITIALIZED_PATHS.clear()


def _configure_connection(conn: sqlite3.Connection) -> None:
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA synchronous=NORMAL;")
    conn.execute("PRAGMA busy_timeout=5000;")
    conn.execute("PRAGMA foreign_keys=ON;")


def ensure_schema(db_path: Path | None = None) -> Path:
    target = db_path or get_db_path()
    with _DB_LOCK:
        if target in _INITIALIZED_PATHS and target.is_file():
            return target
        target.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(target), timeout=30.0, check_same_thread=False)
        try:
            _configure_connection(conn)
            conn.executescript(_SCHEMA_SQL)
            cols = {
                str(r["name"])
                for r in conn.execute("PRAGMA table_info(auth_sessions)").fetchall()
            }
            if "token_version" not in cols:
                conn.execute(
                    "ALTER TABLE auth_sessions ADD COLUMN token_version INTEGER NOT NULL DEFAULT 1"
                )
            conn.commit()
        finally:
            conn.close()
        _INITIALIZED_PATHS.add(target)
        return target


@contextmanager
def connect_db(*, write: bool = False) -> Iterator[sqlite3.Connection]:
    """Open a short-lived WAL SQLite connection; serialized under lock when write=True."""
    target = ensure_schema()
    if write:
        with _DB_LOCK:
            conn = sqlite3.connect(str(target), timeout=30.0, check_same_thread=False)
            try:
                _configure_connection(conn)
                yield conn
                conn.commit()
            except Exception:
                conn.rollback()
                raise
            finally:
                conn.close()
        return

    conn = sqlite3.connect(str(target), timeout=30.0, check_same_thread=False)
    try:
        _configure_connection(conn)
        yield conn
    finally:
        conn.close()


def kv_get(namespace: str, doc_key: str) -> Any | None:
    """Read and JSON-decode a document stored in kv_documents."""
    with connect_db(write=False) as conn:
        row = conn.execute(
            "SELECT payload_json FROM kv_documents WHERE namespace = ? AND doc_key = ?",
            (namespace, doc_key),
        ).fetchone()
    if row is None:
        return None
    try:
        return json.loads(row["payload_json"])
    except ValueError:
        return None


def kv_set(namespace: str, doc_key: str, value: Any) -> None:
    """Atomically upsert a JSON document into kv_documents."""
    payload = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    now = time.time()
    with connect_db(write=True) as conn:
        conn.execute(
            """
            INSERT INTO kv_documents (namespace, doc_key, payload_json, updated_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(namespace, doc_key) DO UPDATE SET
                payload_json = excluded.payload_json,
                updated_at = excluded.updated_at
            """,
            (namespace, doc_key, payload, now),
        )


def kv_delete(namespace: str, doc_key: str) -> bool:
    """Delete a document from kv_documents."""
    with connect_db(write=True) as conn:
        cur = conn.execute(
            "DELETE FROM kv_documents WHERE namespace = ? AND doc_key = ?",
            (namespace, doc_key),
        )
        return cur.rowcount > 0


def kv_list(namespace: str) -> list[tuple[str, Any]]:
    """List (doc_key, payload) pairs inside a namespace ordered by updated_at DESC."""
    with connect_db(write=False) as conn:
        rows = conn.execute(
            "SELECT doc_key, payload_json FROM kv_documents WHERE namespace = ? ORDER BY updated_at DESC",
            (namespace,),
        ).fetchall()
    out: list[tuple[str, Any]] = []
    for row in rows:
        try:
            out.append((str(row["doc_key"]), json.loads(row["payload_json"])))
        except ValueError:
            continue
    return out


def db_stats() -> dict[str, Any]:
    """Return DB path, file size, and row counts for status/health diagnostics."""
    target = ensure_schema()
    size_bytes = target.stat().st_size if target.is_file() else 0
    with connect_db(write=False) as conn:
        counts = {}
        for table in ("tasks", "task_logs", "provider_profiles", "media_objects", "worker_nodes", "worker_jobs"):
            row = conn.execute(f"SELECT COUNT(*) AS cnt FROM {table}").fetchone()
            counts[table] = int(row["cnt"]) if row else 0
    return {
        "engine": "sqlite-wal",
        "path": str(target),
        "size_bytes": int(size_bytes),
        "counts": counts,
    }
