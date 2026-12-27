"""DB-03. 온라인 백업과 명시적 오프라인 복구."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import sqlite3
import uuid
from contextlib import closing
from datetime import UTC, datetime
from pathlib import Path

from .database import (
    DATABASE_NAME,
    RECOVERY_MARK,
    SCHEMA_VERSION,
    TABLES,
    StorageError,
    _check_entry,
    _check_files,
    _connect,
    _identify,
    _scalar,
    _transaction,
    _workspace,
    check_runtime,
)


def _stamp() -> str:
    return datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ-") + str(uuid.uuid4())


def _digest(path: Path) -> str:
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def _metadata(connection: sqlite3.Connection) -> dict:
    version = _identify(connection)
    if version not in (1, SCHEMA_VERSION):
        raise StorageError("BACKUP_INVALID", "백업 대상의 버전이 올바르지 않습니다.")
    return {
        "schema_version": version,
        "rows": {table: _scalar(connection, f"SELECT count(*) FROM {table}") for table in TABLES},
    }


def _write_record(path: Path, obj: dict) -> None:
    with path.open("xb") as output:
        output.write(json.dumps(obj, sort_keys=True).encode("utf-8"))
        output.flush()
        os.fsync(output.fileno())


def _copy_database(source: sqlite3.Connection, pending: Path) -> dict:
    """쓰기 큐가 비워진 시점의 읽기 스냅샷에 WAL의 변경도 포함한다."""
    def check_lock(status: int, remaining: int, total: int) -> None:
        if status in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
            raise StorageError("BACKUP_BUSY", "저장소가 사용 중입니다. 백업을 다시 시도해 주세요.")

    with _transaction(source, write=False):
        summary = _metadata(source)
        required = _scalar(source, "PRAGMA page_count") * _scalar(source, "PRAGMA page_size")
        if shutil.disk_usage(pending.parent).free < required:
            raise StorageError("BACKUP_SPACE", "백업 공간이 부족합니다.")
        with closing(_connect(pending, mode="rw")) as destination:
            source.backup(destination, pages=256, progress=check_lock)
            # 독립 배포 가능한 단일 파일로 확정한 후 해시를 기록한다.
            if _scalar(destination, "PRAGMA journal_mode=DELETE") != "delete":
                raise StorageError("BACKUP_INVALID", "백업 저널 확정에 실패했습니다.")
            if _metadata(destination) != summary:
                raise StorageError("BACKUP_INVALID", "백업의 행 수나 버전이 원본과 다릅니다.")
    summary["sha256"] = _digest(pending)
    return summary


def create_backup(connection: sqlite3.Connection, path: Path) -> Path:
    """해시 기록이 준비된 후에만 최종 이름이 나타난다."""
    folder = path.parent / "backups"
    _check_entry(folder)
    folder.mkdir(exist_ok=True)
    final = folder / (_stamp() + ".sqlite3")
    pending = final.with_suffix(".sqlite3.partial")
    sidecar = final.with_suffix(".sqlite3.json")
    pending.touch(exist_ok=False)
    try:
        summary = _copy_database(connection, pending)
        _write_record(sidecar, summary)
        pending.rename(final)
        return final
    except (OSError, sqlite3.Error) as exc:
        raise StorageError("BACKUP_FAILED", "백업 중 오류가 발생했습니다. 원본을 보존합니다.") from exc
    finally:
        pending.unlink(missing_ok=True)


def _stage_restore(source: Path, pending: Path) -> None:
    """읽은 백업 자체와 복구할 사본을 모두 확인한다."""
    record = source.with_suffix(".sqlite3.json")
    _check_entry(record)
    _check_entry(source)
    if record.stat().st_size > 4096:
        raise StorageError("BACKUP_INVALID", "백업 정보가 올바르지 않습니다.")
    expected = json.loads(record.read_bytes())
    with source.open("rb") as reader, pending.open("xb") as writer:
        shutil.copyfileobj(reader, writer, length=1024 * 1024)
        writer.flush()
        os.fsync(writer.fileno())
    if not isinstance(expected, dict) or _digest(pending) != expected.get("sha256"):
        raise StorageError("BACKUP_INVALID", "백업 해시가 일치하지 않습니다.")
    with closing(_connect(pending, mode="ro")) as copy:
        summary = _metadata(copy)
        if expected != {**summary, "sha256": _digest(pending)}:
            raise StorageError("BACKUP_INVALID", "백업 검사 정보가 일치하지 않습니다.")


def restore_backup(root: Path, backup: Path, *, confirmed: bool) -> Path:
    if confirmed is not True:
        raise StorageError("CONFIRM_REQUIRED", "원본 격리 및 백업 복구 확인이 필요합니다.")
    check_runtime()
    workspace = _workspace(root)
    folder = workspace / "backups"
    _check_entry(folder)
    source = Path(backup).absolute()
    if source.parent != folder or not re.fullmatch(r"[0-9]{8}T[0-9]{6}Z-[a-f0-9-]{36}\.sqlite3", source.name):
        raise StorageError("BACKUP_INVALID", "현재 작업공간의 확정된 백업을 선택해 주세요.")

    stamp = _stamp()
    pending = workspace / f".restore-{stamp}.partial"
    active = workspace / DATABASE_NAME
    marker = workspace / RECOVERY_MARK
    quarantine = workspace / "quarantine"
    _check_entry(quarantine)
    _check_entry(marker)
    _check_files(active)
    try:
        try:
            _stage_restore(source, pending)
        except (OSError, sqlite3.Error, ValueError) as exc:
            raise StorageError("BACKUP_INVALID", "백업이 손상되었거나 검증할 수 없습니다.") from exc

        # 중단 시 원본이 사라진 것으로 오인하여 새 DB를 만들지 않도록 먼저 표시한다.
        saved = quarantine / stamp
        saved.mkdir(parents=True)
        if not marker.exists():
            _write_record(marker, {"backup": source.name, "quarantine": stamp})
        for suffix in ("-wal", "-shm", "-journal", ""):
            item = active.with_name(active.name + suffix)
            if item.exists():
                item.rename(saved / item.name)
        pending.rename(active)
        marker.unlink()
        return saved
    except OSError as exc:
        raise StorageError("RECOVERY_REQUIRED", "복구가 중단되었습니다. 백업을 다시 확인해 주세요.") from exc
    finally:
        pending.unlink(missing_ok=True)
