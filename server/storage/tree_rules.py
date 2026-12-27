"""트리 조회 및 저장에 공유하는 활성 범위와 버전 검사."""

import sqlite3
import time

from server.domain.errors import DomainError
from server.domain.tree import MAX_DEPTH, check_depth

_PROJECT = "id, name, version, archived_at"
_NODE = "id, project_id, parent_id, name, version, kind"


def _now() -> int:
    return time.time_ns() // 1_000_000


def _ensure_updated(result: sqlite3.Cursor, expected: int) -> None:
    # 쓰기 트랜잭션에서 버전을 확인한 뒤에도 실제로 변경된 행이 하나여야 한다.
    if result.rowcount != 1:
        raise DomainError(
            "VERSION_CONFLICT", "변경된 행 수가 예상과 다릅니다. 다시 조회해 주세요.",
            current_version=expected,
        )


def _project(conn: sqlite3.Connection, project_id: str, *, active: bool = True) -> dict:
    row = conn.execute(f"SELECT {_PROJECT} FROM projects WHERE id=?", (project_id,)).fetchone()
    if row is None:
        raise DomainError("NOT_FOUND", "프로젝트를 찾을 수 없습니다.")
    if active and row["archived_at"] is not None:
        raise DomainError("STALE_SCOPE", "먼저 프로젝트를 복원해 주세요.", reason="ARCHIVED")
    return dict(row)


def _parent_depth(
    conn: sqlite3.Connection, project_id: str, parent_id: str | None, moving: str | None = None
) -> int:
    """부모부터 위로 올라가며 프로젝트, 삭제 여부, 폴더, 순환을 한 번에 확인한다."""
    ancestors = set()
    while parent_id is not None:
        if parent_id == moving or parent_id in ancestors:
            raise DomainError("STALE_SCOPE", "순환하는 폴더 이동입니다.", reason="CYCLE")
        if len(ancestors) >= MAX_DEPTH:
            check_depth(len(ancestors), 1)
        ancestors.add(parent_id)
        row = conn.execute(
            """SELECT parent_id FROM documents WHERE id=? AND project_id=?
               AND kind='folder' AND deleted_at IS NULL""",
            (parent_id, project_id),
        ).fetchone()
        if row is None:
            raise DomainError(
                "STALE_SCOPE", "같은 프로젝트 안의 활성 폴더를 지정해 주세요.",
                reason="INVALID_PARENT",
            )
        parent_id = row["parent_id"]
    return len(ancestors)


def _height(conn: sqlite3.Connection, document_id: str) -> int:
    return conn.execute(
        """WITH RECURSIVE children(id,height) AS (
               SELECT ?,1
               UNION ALL
               SELECT d.id,c.height+1 FROM documents d JOIN children c ON d.parent_id=c.id
               WHERE d.deleted_at IS NULL AND c.height<=?
           ) SELECT max(height) FROM children""",
        (document_id, MAX_DEPTH),
    ).fetchone()[0]
