"""Atomic online SQLite WAL backup CLI with local rotation and Cloudflare R2 upload."""

from __future__ import annotations

import argparse
import gzip
import json
import os
import shutil
import sqlite3
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import boto3
from botocore.config import Config

from app import paths
from studio.backend import db


def _backup_r2_client() -> tuple[Any, str]:
    bucket = (
        os.environ.get("R2_BACKUP_BUCKET_NAME", "").strip()
        or "mppmp-backup"
    )
    account_id = os.environ.get("R2_ACCOUNT_ID", "").strip()
    endpoint = os.environ.get("R2_ENDPOINT_URL", "").strip().rstrip("/")
    if not endpoint and account_id:
        endpoint = f"https://{account_id}.r2.cloudflarestorage.com"
    access_key = (
        os.environ.get("R2_BACKUP_ACCESS_KEY_ID", "").strip()
        or os.environ.get("R2_ACCESS_KEY_ID", "").strip()
    )
    secret_key = (
        os.environ.get("R2_BACKUP_SECRET_ACCESS_KEY", "").strip()
        or os.environ.get("R2_SECRET_ACCESS_KEY", "").strip()
    )
    if not (endpoint and access_key and secret_key and bucket):
        raise RuntimeError(
            "Missing R2 backup credentials (set R2_ACCOUNT_ID + R2_ACCESS_KEY_ID/R2_SECRET_ACCESS_KEY "
            "or R2_BACKUP_ACCESS_KEY_ID/R2_BACKUP_SECRET_ACCESS_KEY)"
        )
    client = boto3.client(
        "s3",
        endpoint_url=endpoint,
        aws_access_key_id=access_key,
        aws_secret_access_key=secret_key,
        region_name="auto",
        config=Config(signature_version="s3v4", s3={"addressing_style": "path"}),
    )
    return client, bucket


def create_sqlite_backup(
    *,
    keep_local: int = 7,
    upload_r2: bool = True,
    s3_client: Any | None = None,
    bucket_override: str = "",
) -> dict[str, Any]:
    """Snapshot SQLite WAL database atomically, rotate local archives, and upload to R2."""
    src_path = db.ensure_schema()
    backup_dir = (paths.runtime_root() / "backups").resolve()
    backup_dir.mkdir(parents=True, exist_ok=True)

    stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%SZ")
    archive_name = f"studio-db-{stamp}.sqlite3.gz"
    archive_path = backup_dir / archive_name

    with tempfile.TemporaryDirectory(dir=str(backup_dir)) as tmp_dir:
        raw_snapshot = Path(tmp_dir) / "studio.sqlite3"
        src_conn = sqlite3.connect(str(src_path), timeout=30.0)
        dst_conn = sqlite3.connect(str(raw_snapshot))
        try:
            src_conn.backup(dst_conn)
        finally:
            dst_conn.close()
            src_conn.close()

        tmp_gz = Path(tmp_dir) / archive_name
        with raw_snapshot.open("rb") as f_in, gzip.open(tmp_gz, "wb", compresslevel=6) as f_out:
            shutil.copyfileobj(f_in, f_out)
        os.replace(tmp_gz, archive_path)

    existing = sorted(backup_dir.glob("studio-db-*.sqlite3.gz"))
    keep_cnt = max(1, int(keep_local))
    pruned = 0
    for stale in existing[:-keep_cnt]:
        stale.unlink(missing_ok=True)
        pruned += 1

    r2_bucket = ""
    r2_key = ""
    if upload_r2:
        client, resolved_bucket = (
            (s3_client, bucket_override or "mppmp-backup")
            if s3_client is not None
            else _backup_r2_client()
        )
        r2_bucket = bucket_override or resolved_bucket
        r2_key = f"db/{archive_name}"
        client.upload_file(
            str(archive_path),
            r2_bucket,
            r2_key,
            ExtraArgs={"ContentType": "application/gzip"},
        )

    return {
        "ok": True,
        "local_file": str(archive_path),
        "size_bytes": archive_path.stat().st_size,
        "pruned_local": pruned,
        "r2_uploaded": bool(upload_r2),
        "r2_bucket": r2_bucket,
        "r2_key": r2_key,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="MPPMP SQLite WAL -> Cloudflare R2 backup CLI")
    parser.add_argument("--keep-local", type=int, default=7, help="Number of local .sqlite3.gz files to retain")
    parser.add_argument("--local-only", action="store_true", help="Skip Cloudflare R2 upload")
    args = parser.parse_args(argv)
    try:
        result = create_sqlite_backup(keep_local=args.keep_local, upload_r2=not args.local_only)
    except Exception as exc:
        sys.stderr.write(f"Backup failed: {exc}\n")
        return 1
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
