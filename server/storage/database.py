"""DB-01~03. 작업공간별 단일 쓰기 큐, 읽기 스냅샷과 기동 시 스키마 검사."""

from __future__ import annotations

import sqlite3
import threading
from collections.abc import Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
from functools import cache
from pathlib import Path
from typing import TypeVar

MIN_SQLITE = (3, 51, 3)
SCHEMA_VERSION = 2
TABLES = ("projects", "documents", "ai_tables", "attachments", "revisions")
DATABASE_NAME = "arkflow.sqlite3"
RECOVERY_MARK = ".recovery-pending"
T = TypeVar("T")


class StorageError(RuntimeError):
    """경로·내부 SQL을 노출하지 않는 기동/관리 오류."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def _require_version(version: tuple[int, ...]) -> None:
    if version < MIN_SQLITE:
        raise StorageError("SQLITE_UNSUPPORTED", "SQLite 3.51.3 이상이 필요합니다.")


def _scalar(connection: sqlite3.Connection, sql: str):
    return connection.execute(sql).fetchone()[0]


def _configure(connection: sqlite3.Connection) -> None:
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA trusted_schema=OFF")
    connection.execute("PRAGMA foreign_keys=ON")
    connection.execute("PRAGMA busy_timeout=5000")
    connection.execute("PRAGMA synchronous=FULL")
    for key, expected in (("foreign_keys", 1), ("busy_timeout", 5000), ("synchronous", 2)):
        if _scalar(connection, f"PRAGMA {key}") != expected:
            raise StorageError("SQLITE_UNSUPPORTED", "SQLite 연결 안전 설정에 실패했습니다.")


def _catalog(connection: sqlite3.Connection) -> tuple:
    rows = connection.execute(
        "SELECT type, name, tbl_name, sql FROM sqlite_schema "
        "WHERE name NOT GLOB 'sqlite_*' ORDER BY type, name"
    )
    return tuple(tuple(row) for row in rows)


def _install(connection: sqlite3.Connection, ddl: str) -> None:
    # 트리거 내부의 세미콜론을 보존하고 executescript의 암묵 커밋을 피한다.
    statement = ""
    for line in ddl.splitlines(keepends=True):
        statement += line
        if sqlite3.complete_statement(statement):
            connection.execute(statement)
            statement = ""
    if statement.strip():
        raise StorageError("INVALID_SCHEMA", "스키마 명령이 완전하지 않습니다.")


@cache
def _schema() -> tuple[str, tuple]:
    return _reference(Path(__file__).with_name("schema.sql").read_text(encoding="utf-8"))


@cache
def _schema_v1() -> tuple[str, tuple]:
    ddl, _ = _schema()
    current = "CHECK(layout_type IN ('raw_grid','column_header','row_header','key_value'))"
    if ddl.count(current) != 1:
        raise StorageError("INVALID_SCHEMA", "이전 저장소의 기준 구조를 확인해 주세요.")
    return _reference(ddl.replace(current, "CHECK(layout_type IN ('column_header','row_header','key_value'))"))


def _reference(ddl: str) -> tuple[str, tuple]:
    # 같은 런타임에서 생성한 객체들과 비교하여 열·제약·인덱스·트리거 누락을 막는다.
    with closing(sqlite3.connect(":memory:", isolation_level=None)) as probe:
        _configure(probe)
        if _scalar(probe, "SELECT json_valid('{}')") != 1:
            raise StorageError("SQLITE_UNSUPPORTED", "JSON 함수가 필요합니다.")
        _install(probe, ddl)
        strict = {row["name"] for row in probe.execute("PRAGMA table_list") if row["strict"]}
        if strict != set(TABLES):
            raise StorageError("INVALID_SCHEMA", "STRICT 테이블 구성을 확인해 주세요.")
        return ddl, _catalog(probe)


def check_runtime() -> None:
    """버전·필수 기능 검사 완료 전에는 작업공간 경로를 만들지 않는다."""
    _require_version(sqlite3.sqlite_version_info)
    try:
        _schema()
        _schema_v1()
    except (sqlite3.Error, OSError) as exc:
        raise StorageError("SQLITE_UNSUPPORTED", "저장소 필수 기능을 준비하지 못했습니다.") from exc


def _check_entry(path: Path) -> None:
    """저장소·백업의 고정 경로에 외부 파일을 연결하지 않는다."""
    if path.is_symlink() or path.is_junction() or (path.is_file() and path.stat().st_nlink != 1):
        raise StorageError("UNSAFE_STORAGE", "저장소에 연결된 경로를 사용할 수 없습니다.")


def _workspace(root: Path) -> Path:
    base = Path(root).absolute()
    _check_entry(base)
    folder = base / "Workspace"
    _check_entry(folder)
    return folder


def _check_files(path: Path) -> None:
    for suffix in ("", "-wal", "-shm", "-journal"):
        _check_entry(path.with_name(path.name + suffix))


def _connect(path: Path, *, mode: str) -> sqlite3.Connection:
    _check_files(path)
    connection = sqlite3.connect(path.as_uri() + "?mode=" + mode, uri=True, isolation_level=None)
    try:
        _configure(connection)
        if mode == "ro":
            connection.execute("PRAGMA query_only=ON")
        return connection
    except BaseException:
        connection.close()
        raise


def _verify(connection: sqlite3.Connection) -> None:
    if _scalar(connection, "PRAGMA integrity_check") != "ok":
        raise StorageError("RECOVERY_REQUIRED", "저장소 무결성 검사에 실패했습니다.")
    if connection.execute("PRAGMA foreign_key_check").fetchone() is not None:
        raise StorageError("RECOVERY_REQUIRED", "저장소의 연결된 자료를 확인해 주세요.")


def _identify(connection: sqlite3.Connection) -> int:
    version = _scalar(connection, "PRAGMA user_version")
    objects = _catalog(connection)
    if version == 0 and not objects:
        return 0
    reference = {1: _schema_v1, SCHEMA_VERSION: _schema}.get(version)
    if reference is None or objects != reference()[1]:
        raise StorageError("UNKNOWN_SCHEMA", "호환되지 않는 저장소입니다. 원본을 보존합니다.")
    _verify(connection)
    return version


@contextmanager
def _transaction(connection: sqlite3.Connection, *, write: bool) -> Iterator[None]:
    connection.execute("BEGIN IMMEDIATE" if write else "BEGIN")
    try:
        yield
        connection.execute("COMMIT")
    except BaseException:
        if connection.in_transaction:
            connection.execute("ROLLBACK")
        raise


def _backup_before_upgrade(probe: sqlite3.Connection, path: Path) -> None:
    # 쓰기 연결을 열기 전에 백업을 확정해야 실패 시 저널 모드와 원본 바이트가 보존된다.
    from server.domain.errors import DomainError
    from .ntfs import guard, pin
    from .quota import check_backup_capacity
    from .recovery import create_backup

    root = path.parent.parent
    try:
        with guard(root, path.parent), pin(path, folder=False, freeze=True):
            size = _scalar(probe, "PRAGMA page_count") * _scalar(probe, "PRAGMA page_size")
            check_backup_capacity(root, size + 4096)
            with guard(root, path.parent / "backups", create=True):
                create_backup(probe, path)
    except DomainError as exc:
        if exc.code == "QUOTA_EXCEEDED":
            raise StorageError("BACKUP_SPACE", "이관 전 백업 공간이 부족합니다.") from exc
        raise StorageError("BACKUP_FAILED", "이관 전 저장소를 확인할 수 없습니다.") from exc
    except OSError as exc:
        raise StorageError("BACKUP_FAILED", "이관 전 백업을 만들지 못했습니다.") from exc


def _migrate_v1(writer: sqlite3.Connection) -> None:
    # 새 표를 리네임하면 SQLite가 식별자에 따옴표를 넣어 기준 카탈로그와 달라진다.
    # 기준 DDL의 표와 종속 객체를 원문 그대로 재생성한다.
    statements = {name: sql for _, name, table, sql in _schema()[1] if table == "ai_tables"}
    writer.execute("ALTER TABLE ai_tables RENAME TO ai_tables_v1")
    writer.execute("DROP TRIGGER tbl_owner")
    writer.execute("DROP TRIGGER tbl_owner_fixed")
    writer.execute("DROP INDEX tbl_sheet")
    writer.execute(statements["ai_tables"])
    # 소프트 삭제된 시트의 보존 행도 있으므로 소유권 트리거는 복사 후에 설치한다.
    columns = ("id,document_id,sheet_id,name,name_key,range_a1,layout_type,spec_json,"
               "attempted_version,good_version,result_json,error_code,updated_at")
    writer.execute(f"INSERT INTO ai_tables({columns}) SELECT {columns} FROM ai_tables_v1 ORDER BY rowid")
    writer.execute("DROP TABLE ai_tables_v1")
    for name in ("tbl_sheet", "tbl_owner", "tbl_owner_fixed"):
        writer.execute(statements[name])


def _open_writer(path: Path) -> sqlite3.Connection:
    if (path.parent / RECOVERY_MARK).exists():
        raise StorageError("RECOVERY_REQUIRED", "중단된 복구가 있습니다. 확인 후 다시 복구해 주세요.")
    if path.exists():
        # 알 수 없는 DB는 저널 모드도 바꾸지 않는다.
        with closing(_connect(path, mode="ro")) as probe:
            version = _identify(probe)
            if version == 1:
                _backup_before_upgrade(probe, path)
    else:
        if any(path.with_name(path.name + suffix).exists() for suffix in ("-wal", "-shm", "-journal")):
            raise StorageError("RECOVERY_REQUIRED", "원본 저장소 파일을 확인해 주세요.")
        version = 0

    writer = _connect(path, mode="rw" if path.exists() else "rwc")
    try:
        if _scalar(writer, "PRAGMA journal_mode=WAL") != "wal":
            raise StorageError("WAL_REQUIRED", "WAL을 사용할 수 없습니다.")
        if version < SCHEMA_VERSION:
            ddl, reference = _schema()
            with _transaction(writer, write=True):
                if _identify(writer) != version:
                    raise StorageError("UNKNOWN_SCHEMA", "준비 중 저장소 구조가 바뀌었습니다.")
                if version == 0:
                    _install(writer, ddl)
                else:
                    _migrate_v1(writer)
                if _catalog(writer) != reference:
                    raise StorageError("INVALID_SCHEMA", "스키마 생성 검사에 실패했습니다.")
                _verify(writer)
                writer.execute(f"PRAGMA user_version={SCHEMA_VERSION}")
        return writer
    except BaseException:
        writer.close()
        raise


class Database:
    """단일 호스트가 독점한 데이터 루트 아래에 SQLite 저장소를 연다."""

    def __init__(self, root: Path):
        check_runtime()
        folder = _workspace(root)
        folder.mkdir(parents=True, exist_ok=True)
        self.path = folder / DATABASE_NAME
        self._queue = ThreadPoolExecutor(max_workers=1, thread_name_prefix="workspace-write")
        self._lock = threading.Lock()
        self._closed = False
        try:
            self._writer = self._queue.submit(_open_writer, self.path).result()
        except BaseException as exc:
            self._queue.shutdown()
            if isinstance(exc, sqlite3.Error):
                raise StorageError("RECOVERY_REQUIRED", "저장소를 열 수 없습니다. 원본을 확인해 주세요.") from exc
            raise

    def _ensure_open(self) -> None:
        if self._closed:
            raise StorageError("CLOSED", "저장소가 닫혔습니다.")

    def read(self, operation: Callable[[sqlite3.Connection], T]) -> T:
        with self._lock:
            self._ensure_open()
        with closing(_connect(self.path, mode="ro")) as reader:
            if _scalar(reader, "PRAGMA journal_mode") != "wal":
                raise StorageError("WAL_REQUIRED", "저장소 저널 설정이 변경되었습니다.")
            with _transaction(reader, write=False):
                return operation(reader)

    def _submit(self, operation: Callable[[], T]) -> T:
        with self._lock:
            self._ensure_open()
            future = self._queue.submit(operation)
        return future.result()

    def write(self, operation: Callable[[sqlite3.Connection], T]) -> T:
        def commit() -> T:
            with _transaction(self._writer, write=True):
                return operation(self._writer)

        return self._submit(commit)

    def backup(self) -> Path:
        from .recovery import create_backup

        return self._submit(lambda: create_backup(self._writer, self.path))

    @staticmethod
    def recover(root: Path, backup: Path, *, confirmed: bool = False) -> Path:
        """앱 실행권을 확보하고 서버를 닫은 뒤 명시적으로만 호출한다."""
        from .recovery import restore_backup

        return restore_backup(root, backup, confirmed=confirmed)

    def close(self) -> None:
        with self._lock:
            if self._closed:
                return
            self._closed = True
            future = self._queue.submit(self._writer.close)
        try:
            future.result()
        finally:
            self._queue.shutdown()

    def __enter__(self) -> Database:
        return self

    def __exit__(self, *args) -> None:
        self.close()
