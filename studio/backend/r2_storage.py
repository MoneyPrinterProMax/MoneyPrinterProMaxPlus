"""Cloudflare R2 (S3v4) object storage adapter with local filesystem fallback."""

from __future__ import annotations

import mimetypes
import os
import re
import threading
import time
import uuid
from pathlib import Path
from typing import Any
from urllib.parse import quote

import boto3
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError

from app import paths
from app.utils import utils
from studio.backend import db
from studio.backend.errors import StudioHttpError

_SAFE_SEGMENT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
_CLIENT_CACHE: tuple[tuple[str, str, str], Any] | None = None


def _r2_config() -> dict[str, str]:
    account_id = os.environ.get("R2_ACCOUNT_ID", "").strip()
    endpoint = os.environ.get("R2_ENDPOINT_URL", "").strip()
    if not endpoint and account_id:
        endpoint = f"https://{account_id}.r2.cloudflarestorage.com"
    return {
        "account_id": account_id,
        "endpoint_url": endpoint.rstrip("/"),
        "access_key_id": os.environ.get("R2_ACCESS_KEY_ID", "").strip(),
        "secret_access_key": os.environ.get("R2_SECRET_ACCESS_KEY", "").strip(),
        "bucket": os.environ.get("R2_BUCKET_NAME", "").strip(),
        "public_base_url": os.environ.get("R2_PUBLIC_BASE_URL", "").strip().rstrip("/"),
    }


def is_r2_enabled() -> bool:
    """Return True when Cloudflare R2 credentials and bucket name are configured."""
    cfg = _r2_config()
    return bool(cfg["endpoint_url"] and cfg["access_key_id"] and cfg["secret_access_key"] and cfg["bucket"])


def r2_status_summary() -> dict[str, Any]:
    cfg = _r2_config()
    return {
        "enabled": is_r2_enabled(),
        "bucket": cfg["bucket"],
        "endpoint_configured": bool(cfg["endpoint_url"]),
        "public_base_url": cfg["public_base_url"],
    }


def _presign_ttl() -> int:
    try:
        val = int(os.environ.get("R2_PRESIGN_TTL_SECONDS", "3600") or "3600")
    except ValueError:
        val = 3600
    return max(60, min(86400, val))


def get_s3_client():
    """Return a cached boto3 S3v4 client bound to the configured Cloudflare R2 endpoint."""
    global _CLIENT_CACHE
    cfg = _r2_config()
    if not is_r2_enabled():
        raise StudioHttpError(503, "Chưa cấu hình Cloudflare R2", "R2_NOT_CONFIGURED")
    cache_key = (cfg["endpoint_url"], cfg["access_key_id"], cfg["secret_access_key"])
    if _CLIENT_CACHE is not None and _CLIENT_CACHE[0] == cache_key:
        return _CLIENT_CACHE[1]
    client = boto3.client(
        "s3",
        endpoint_url=cfg["endpoint_url"],
        aws_access_key_id=cfg["access_key_id"],
        aws_secret_access_key=cfg["secret_access_key"],
        region_name="auto",
        config=Config(signature_version="s3v4", s3={"addressing_style": "path"}),
    )
    _CLIENT_CACHE = (cache_key, client)
    return client


def _safe_segment(raw: str, label: str = "segment") -> str:
    cleaned = str(raw or "").strip()
    if not _SAFE_SEGMENT_RE.match(cleaned) or cleaned in {".", ".."}:
        raise StudioHttpError(400, f"{label} không hợp lệ", "INVALID_IDENTIFIER")
    return cleaned


def sanitize_storage_filename(raw: str, label: str = "filename") -> str:
    """Strip directory components and normalize unsafe characters for storage object keys."""
    name = Path(str(raw or "").replace("\\", "/")).name
    name = re.sub(r"[\x00-\x1f\x7f]+", "", name).strip()
    if not name or name in {".", ".."}:
        raise StudioHttpError(400, f"{label} không hợp lệ", "INVALID_FILENAME")
    stem = re.sub(r"[^A-Za-z0-9_-]+", "_", Path(name).stem).strip("._-")[:96] or "file"
    ext = re.sub(r"[^A-Za-z0-9.]+", "", Path(name).suffix.lower())[:16]
    cleaned = f"{stem}{ext}"
    if not _SAFE_SEGMENT_RE.match(cleaned) or cleaned in {".", ".."}:
        raise StudioHttpError(400, f"{label} không hợp lệ", "INVALID_FILENAME")
    return cleaned


def build_r2_key(category: str, entity_id: str, filename: str, *, bucket: str = "inbox") -> str:
    """Build canonical Cloudflare R2 object keys matching local directory layout."""
    cat = category.strip().lower()
    fname = _safe_segment(Path(filename.replace("\\", "/")).name, "filename")
    if cat == "timeline":
        tid = _safe_segment(entity_id, "timeline_id")
        sub = bucket if bucket in {"inbox", "media", "frames", "end_frames"} else "inbox"
        return f"timelines/{tid}/{sub}/{fname}"
    if cat == "ingredient":
        iid = _safe_segment(entity_id, "ingredient_id")
        return f"ingredients/{iid}/{fname}"
    if cat == "task":
        tid = _safe_segment(entity_id, "task_id")
        return f"tasks/{tid}/{fname}"
    if cat == "material":
        sub = "bgm" if entity_id == "bgm" else ("tmp" if entity_id == "tmp" else "local_videos")
        return f"materials/{sub}/{fname}"
    raise StudioHttpError(400, f"Loại lưu trữ không hỗ trợ: {category}", "INVALID_STORAGE_CATEGORY")


def local_path_for_key(r2_key: str) -> Path:
    """Map canonical R2 object key back to local storage cache path."""
    parts = [p for p in r2_key.strip("/").split("/") if p]
    if any(p in {".", ".."} for p in parts):
        raise StudioHttpError(400, "Khóa đối tượng không hợp lệ", "INVALID_R2_KEY")
    if not parts:
        raise StudioHttpError(400, "Khóa đối tượng không hợp lệ", "INVALID_R2_KEY")
    root = parts[0]
    if root == "timelines":
        if len(parts) != 4:
            raise StudioHttpError(400, "Khóa timeline không hợp lệ", "INVALID_R2_KEY")
        tid = _safe_segment(parts[1], "timeline_id")
        sub = parts[2]
        fname = _safe_segment(parts[3], "filename")
        base = (paths.storage_root() / "studio" / "timelines" / tid).resolve()
        if sub == "end_frames":
            return (base / "inbox" / "end_frames" / fname).resolve()
        if sub in {"inbox", "media", "frames"}:
            return (base / sub / fname).resolve()
        raise StudioHttpError(400, "Thư mục timeline không hợp lệ", "INVALID_R2_KEY")
    if root == "ingredients":
        if len(parts) != 3:
            raise StudioHttpError(400, "Khóa nguyên liệu không hợp lệ", "INVALID_R2_KEY")
        iid = _safe_segment(parts[1], "ingredient_id")
        fname = _safe_segment(parts[2], "filename")
        return (paths.storage_root() / "studio" / "ingredients" / iid / fname).resolve()
    if root == "tasks":
        if len(parts) != 3:
            raise StudioHttpError(400, "Khóa tác vụ không hợp lệ", "INVALID_R2_KEY")
        tid = _safe_segment(parts[1], "task_id")
        fname = _safe_segment(parts[2], "filename")
        return (Path(utils.task_dir()).resolve() / tid / fname).resolve()
    if root == "materials":
        if len(parts) != 3 or parts[1] not in {"bgm", "local_videos", "tmp"}:
            raise StudioHttpError(400, "Khóa tư liệu không hợp lệ", "INVALID_R2_KEY")
        sub = parts[1]
        fname = _safe_segment(parts[2], "filename")
        if sub == "bgm":
            return (Path(paths.resource_directory("songs")).resolve() / fname).resolve()
        if sub == "tmp":
            return (Path(utils.storage_dir("temp", create=True)).resolve() / fname).resolve()
        return (Path(utils.storage_dir("local_videos", create=True)).resolve() / fname).resolve()
    raise StudioHttpError(400, "Nhóm đối tượng không hợp lệ", "INVALID_R2_KEY")


def record_media_object(
    *,
    r2_key: str,
    category: str,
    entity_id: str,
    filename: str,
    mime_type: str = "",
    size_bytes: int = 0,
    storage_backend: str = "local",
    width: int | None = None,
    height: int | None = None,
    duration_sec: float | None = None,
) -> None:
    cfg = _r2_config()
    guessed = mime_type or mimetypes.guess_type(filename)[0] or "application/octet-stream"
    now = time.time()
    with db.connect_db(write=True) as conn:
        conn.execute(
            """
            INSERT INTO media_objects (
                r2_key, bucket, category, entity_id, filename, mime_type,
                size_bytes, width, height, duration_sec, storage_backend, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(r2_key) DO UPDATE SET
                bucket = excluded.bucket,
                mime_type = excluded.mime_type,
                size_bytes = excluded.size_bytes,
                width = COALESCE(excluded.width, media_objects.width),
                height = COALESCE(excluded.height, media_objects.height),
                duration_sec = COALESCE(excluded.duration_sec, media_objects.duration_sec),
                storage_backend = excluded.storage_backend
            """,
            (
                r2_key,
                cfg["bucket"] if storage_backend == "r2" else "",
                category,
                entity_id,
                filename,
                guessed,
                max(0, int(size_bytes)),
                width,
                height,
                duration_sec,
                storage_backend,
                now,
            ),
        )


def get_media_object(r2_key: str) -> dict[str, Any] | None:
    with db.connect_db(write=False) as conn:
        row = conn.execute("SELECT * FROM media_objects WHERE r2_key = ?", (r2_key,)).fetchone()
    return dict(row) if row is not None else None


def presign_upload(r2_key: str, *, content_type: str = "") -> dict[str, Any]:
    """Generate a presigned R2 PUT URL, or direct_post fallback URL when R2 is disabled."""
    ctype = content_type.strip() or mimetypes.guess_type(r2_key)[0] or "application/octet-stream"
    if not is_r2_enabled():
        return {
            "mode": "local_direct",
            "r2_key": r2_key,
            "method": "POST",
            "upload_url": "",
            "content_type": ctype,
            "expires_in": 0,
        }
    cfg = _r2_config()
    ttl = _presign_ttl()
    try:
        url = get_s3_client().generate_presigned_url(
            "put_object",
            Params={"Bucket": cfg["bucket"], "Key": r2_key, "ContentType": ctype},
            ExpiresIn=ttl,
        )
    except (BotoCoreError, ClientError) as exc:
        raise StudioHttpError(502, f"Không thể tạo URL upload R2: {exc}", "R2_PRESIGN_FAILED") from exc
    return {
        "mode": "r2_presigned_put",
        "r2_key": r2_key,
        "method": "PUT",
        "upload_url": url,
        "content_type": ctype,
        "expires_in": ttl,
    }


def verify_uploaded_object(r2_key: str) -> int:
    """Run HEAD on R2 object and return verified size in bytes."""
    cfg = _r2_config()
    try:
        head = get_s3_client().head_object(Bucket=cfg["bucket"], Key=r2_key)
        return int(head.get("ContentLength") or 0)
    except ClientError as exc:
        raise StudioHttpError(404, f"Chưa thấy tệp trên R2 ({r2_key})", "R2_OBJECT_NOT_FOUND") from exc
    except BotoCoreError as exc:
        raise StudioHttpError(502, f"Lỗi kiểm tra R2: {exc}", "R2_ERROR") from exc


def upload_file(
    local_path: Path,
    r2_key: str,
    *,
    category: str,
    entity_id: str,
    content_type: str = "",
) -> dict[str, Any]:
    """Upload a local file to R2 when enabled, always recording media_objects metadata."""
    if not local_path.is_file():
        raise StudioHttpError(404, f"Không tìm thấy tệp cục bộ: {local_path.name}", "MEDIA_NOT_FOUND")
    size_bytes = local_path.stat().st_size
    ctype = content_type.strip() or mimetypes.guess_type(local_path.name)[0] or "application/octet-stream"
    backend = "local"
    if is_r2_enabled():
        cfg = _r2_config()
        try:
            get_s3_client().upload_file(
                str(local_path),
                cfg["bucket"],
                r2_key,
                ExtraArgs={"ContentType": ctype},
            )
            backend = "r2"
        except (BotoCoreError, ClientError) as exc:
            raise StudioHttpError(502, f"Tải tệp lên R2 thất bại: {exc}", "R2_UPLOAD_FAILED") from exc
    record_media_object(
        r2_key=r2_key,
        category=category,
        entity_id=entity_id,
        filename=local_path.name,
        mime_type=ctype,
        size_bytes=size_bytes,
        storage_backend=backend,
    )
    return {"r2_key": r2_key, "storage_backend": backend, "size_bytes": size_bytes}


def presign_read_url(r2_key: str, *, download_name: str = "") -> str | None:
    """Return a presigned GET URL if the object is stored on R2 (or R2 is active and object exists)."""
    if not is_r2_enabled():
        return None
    clean_key = str(r2_key or "").strip().lstrip("/")
    try:
        local_path_for_key(clean_key)
    except StudioHttpError:
        return None
    meta = get_media_object(clean_key)
    cfg = _r2_config()
    if meta is not None and meta.get("storage_backend") != "r2":
        return None
    if cfg["public_base_url"] and not download_name and meta is not None:
        return f"{cfg['public_base_url']}/{quote(clean_key, safe='/')}"
    params: dict[str, Any] = {"Bucket": cfg["bucket"], "Key": clean_key}
    if download_name:
        safe_dl = Path(download_name).name.replace('"', "")
        params["ResponseContentDisposition"] = f'attachment; filename="{safe_dl}"'
    try:
        if meta is None:
            get_s3_client().head_object(Bucket=cfg["bucket"], Key=clean_key)
            record_media_object(
                r2_key=clean_key,
                category=clean_key.split("/", 1)[0].rstrip("s"),
                entity_id="",
                filename=Path(clean_key).name,
                storage_backend="r2",
            )
        return get_s3_client().generate_presigned_url(
            "get_object",
            Params=params,
            ExpiresIn=_presign_ttl(),
        )
    except Exception:
        return None


def download_to_path(r2_key: str, destination: Path) -> Path:
    """Download an object from R2 into destination atomically."""
    if not is_r2_enabled():
        raise StudioHttpError(404, f"Không tìm thấy tệp '{destination.name}'", "MEDIA_NOT_FOUND")
    cfg = _r2_config()
    destination.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = destination.with_name(
        f".{destination.name}.{os.getpid()}.{threading.get_ident()}.{uuid.uuid4().hex[:6]}.part"
    )
    try:
        get_s3_client().download_file(cfg["bucket"], r2_key, str(tmp_path))
        os.replace(tmp_path, destination)
        return destination
    except (BotoCoreError, ClientError) as exc:
        tmp_path.unlink(missing_ok=True)
        raise StudioHttpError(404, f"Không tải được tệp từ R2 ({r2_key})", "MEDIA_NOT_FOUND") from exc


def delete_object(r2_key: str) -> None:
    """Best-effort delete of an object from Cloudflare R2 and its media_objects row."""
    clean_key = str(r2_key or "").strip().lstrip("/")
    if not clean_key:
        return
    if is_r2_enabled():
        cfg = _r2_config()
        try:
            get_s3_client().delete_object(Bucket=cfg["bucket"], Key=clean_key)
        except Exception:
            pass
    try:
        with db.connect_db(write=True) as conn:
            conn.execute("DELETE FROM media_objects WHERE r2_key = ?", (clean_key,))
    except Exception:
        pass


def delete_entity_objects(category: str, entity_id: str) -> int:
    """Best-effort delete of all R2 objects and media_objects rows for an entity."""
    cat = str(category or "").strip().lower()
    eid = str(entity_id or "").strip()
    if not cat or not eid:
        return 0
    with db.connect_db(write=False) as conn:
        rows = conn.execute(
            "SELECT r2_key FROM media_objects WHERE category = ? AND entity_id = ?",
            (cat, eid),
        ).fetchall()
    for row in rows:
        delete_object(str(row["r2_key"] or ""))
    return len(rows)
