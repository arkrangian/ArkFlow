"""프로젝트와 문서 트리의 스냅샷 조회 및 원자적 변경."""

import sqlite3
from collections.abc import Callable
from uuid import uuid4

from server.domain.errors import DomainError
from server.domain.paging import page, stale_cursor
from server.domain.tree import check_version, name_key, normalized_name

from .database import Database, SCHEMA_VERSION
from .documents import DocumentWrites
from .document_queries import DocumentQueries
from .tree_rules import _NODE, _PROJECT, _ensure_updated, _now, _parent_depth, _project


class TreeStore(DocumentQueries, DocumentWrites):
    storage = None
    revoke_document = None
    schema_version = SCHEMA_VERSION

    def __init__(
        self,
        db: Database,
        project_in_use: Callable[[str], bool] | None = None,
        revoke_project: Callable[[str], None] | None = None,
    ):
        self.db = db
        self.project_in_use = project_in_use
        self.revoke_project = revoke_project

    def _write(self, operation):
        # 이름 중복은 DB의 고유 제약으로 판정한다. 다른 무결성 오류는 감추지 않는다.
        try:
            return self.db.write(operation)
        except sqlite3.IntegrityError as error:
            if error.sqlite_errorcode == sqlite3.SQLITE_CONSTRAINT_UNIQUE:
                raise DomainError("NAME_CONFLICT", "이미 사용 중인 이름입니다.") from error
            raise

    def list_projects(self, archived: bool = False, limit: int = 50, cursor: str | None = None):
        def read(conn):
            rows = conn.execute(
                f"SELECT {_PROJECT} FROM projects WHERE (archived_at IS NOT NULL)=? ORDER BY name_key,id",
                (archived,),
            )
            return page(map(dict, rows), ("projects", archived), limit, cursor)

        return self.db.read(read)

    def create_project(self, name: str) -> dict:
        name, key = normalized_name(name)
        project_id = str(uuid4())

        def create(conn):
            now = _now()
            conn.execute(
                "INSERT INTO projects(id,name,name_key,created_at,updated_at) VALUES(?,?,?,?,?)",
                (project_id, name, key, now, now),
            )
            return _project(conn, project_id)

        return self._write(create)

    def update_project(self, project_id: str, expected_version: int, **changes) -> dict:
        def update(conn):
            old = _project(conn, project_id, active=False)
            check_version(old["version"], expected_version)
            was_archived = old["archived_at"] is not None
            archived = changes.get("archived", was_archived)
            if was_archived and "name" in changes:
                raise DomainError("STALE_SCOPE", "복원 후 이름을 변경해 주세요.", reason="ARCHIVED")
            name, key = normalized_name(changes.get("name", old["name"]))
            if name == old["name"] and archived == was_archived:
                return old, False
            if archived and self.project_in_use and self.project_in_use(project_id):
                raise DomainError("BUSY", "작업 중인 프로젝트는 보관할 수 없습니다.")
            now = _now()
            result = conn.execute(
                """UPDATE projects SET name=?,name_key=?,archived_at=?,updated_at=?,version=version+1
                   WHERE id=? AND version=?""",
                (name, key, now if archived else None, now, project_id, expected_version),
            )
            _ensure_updated(result, expected_version)
            return _project(conn, project_id, active=False), archived

        saved, revoke = self._write(update)
        if revoke and self.revoke_project:
            self.revoke_project(project_id)
        return saved

    def list_documents(
        self,
        project_id: str,
        parent_id: str | None = None,
        q: str | None = None,
        limit: int = 50,
        cursor: str | None = None,
    ) -> dict:
        term = name_key(q.strip()) if q is not None else None
        if term == "":
            raise DomainError("VALIDATION_ERROR", "검색어를 입력해 주세요.", field="q")

        def read(conn):
            project = _project(conn, project_id, active=False)
            try:
                _parent_depth(conn, project_id, parent_id)
            except DomainError as error:
                if cursor is not None:
                    raise stale_cursor() from error
                raise
            if term is None:
                clause, value = "parent_id IS ?", parent_id
            else:
                clause, value = "instr(name_key,?)>0", term
            rows = conn.execute(
                f"""SELECT {_NODE} FROM documents WHERE project_id=? AND deleted_at IS NULL
                    AND {clause} ORDER BY name_key,id""",
                (project_id, value),
            )
            scope = ("documents", project_id, project["version"], parent_id, term)
            return page(map(dict, rows), scope, limit, cursor)

        return self.db.read(read)
