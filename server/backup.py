"""PKG-02. 호스트가 실행권과 경로를 고정한 뒤 호출하는 설치 전 백업 도우미."""

import argparse
from contextlib import closing
from pathlib import Path
import sys

from server.storage.database import (
    DATABASE_NAME, RECOVERY_MARK, SCHEMA_VERSION, StorageError,
    _connect, _identify, _scalar, check_runtime,
)
from server.storage.ntfs import guard, pin, validate_root
from server.storage.quota import check_backup_capacity
from server.storage.recovery import create_backup


def backup_existing(root: Path) -> Path:
    """기존 DB만 읽는다. 설치 단계에서 새 DB 초기화와 이관은 금지한다."""
    check_runtime()
    root = validate_root(root)
    workspace = root / "Workspace"
    source = workspace / DATABASE_NAME
    with guard(root, workspace), pin(source, folder=False, freeze=True):
        if (workspace / RECOVERY_MARK).exists():
            raise StorageError("RECOVERY_REQUIRED", "중단된 복구가 있습니다.")
        with closing(_connect(source, mode="ro")) as db:
            if _identify(db) not in (1, SCHEMA_VERSION) or _scalar(db, "PRAGMA journal_mode") != "wal":
                raise StorageError("BACKUP_INVALID", "백업 대상의 버전 또는 저널을 확인해 주세요.")
            size = _scalar(db, "PRAGMA page_count") * _scalar(db, "PRAGMA page_size")
            # DB-03 사본과 함께 기록되는 검증 정보의 상한도 미리 확보한다.
            check_backup_capacity(root, size + 4096)
            with guard(root, workspace / "backups", create=True):
                return create_backup(db, source)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--data-root", type=Path, required=True)
    args = parser.parse_args()
    try:
        backup_existing(args.data_root)
    except Exception:
        print("기존 데이터베이스를 백업하지 못했습니다.", file=sys.stderr)
        return 1
    sys.stdout.buffer.write(b"BACKUP_OK\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
