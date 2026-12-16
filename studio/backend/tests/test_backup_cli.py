"""Tests for online SQLite WAL backup rotation and R2 upload."""

from __future__ import annotations

import gzip
import sqlite3
import time
from pathlib import Path

from studio.backend import backup_cli, db


class _FakeS3Client:
    def __init__(self) -> None:
        self.uploads: list[tuple[str, str, str]] = []

    def upload_file(self, filename: str, bucket: str, key: str, ExtraArgs: dict | None = None) -> None:
        assert Path(filename).is_file()
        assert ExtraArgs == {"ContentType": "application/gzip"}
        self.uploads.append((filename, bucket, key))


def test_sqlite_backup_rotates_local_archives_and_uploads_to_r2(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("MPT_HOME", str(tmp_path))
    monkeypatch.setenv("STUDIO_DB_PATH", str(tmp_path / "studio.db"))
    db.ensure_schema()

    now = time.time()
    with db.connect_db(write=True) as conn:
        conn.execute(
            "INSERT INTO users (id, username, display_name, password_hash, created_at, updated_at) "
            "VALUES ('u1', 'owner', 'Owner', 'hash', ?, ?)",
            (now, now),
        )

    backup_dir = tmp_path / "backups"
    backup_dir.mkdir(parents=True, exist_ok=True)
    for idx in range(3):
        (backup_dir / f"studio-db-2026010{idx}-000000Z.sqlite3.gz").write_bytes(b"old")

    fake_s3 = _FakeS3Client()
    res = backup_cli.create_sqlite_backup(
        keep_local=2,
        upload_r2=True,
        s3_client=fake_s3,
        bucket_override="mppmp-backup",
    )

    assert res["ok"] is True
    assert res["pruned_local"] == 2
    assert res["r2_uploaded"] is True
    assert res["r2_bucket"] == "mppmp-backup"
    assert len(list(backup_dir.glob("studio-db-*.sqlite3.gz"))) == 2
    assert len(fake_s3.uploads) == 1

    restored_db = tmp_path / "restored.db"
    with gzip.open(res["local_file"], "rb") as f_in:
        restored_db.write_bytes(f_in.read())
    check_conn = sqlite3.connect(str(restored_db))
    try:
        row = check_conn.execute("SELECT username FROM users WHERE id='u1'").fetchone()
        assert row is not None and row[0] == "owner"
    finally:
        check_conn.close()
