"""문서 본문과 동일 읽기 스냅샷에서 이력과 AI 표 상태를 확인한다."""

import json

from server.domain.documents import references
from server.domain.errors import DomainError
from server.domain.paging import page
from server.domain.tree import name_key
from .tree_rules import _NODE, _project

_TABLE = ("t.id,t.document_id,t.sheet_id,t.name,t.range_a1,t.layout_type,t.spec_json,"
          "t.attempted_version,t.good_version,t.error_code")


def _table(row):
    table = dict(row)
    table["spec"] = json.loads(table.pop("spec_json"))
    return table


def node(conn, doc_id, *, body=False):
    columns = _NODE + (",body_json" if body else "")
    row = conn.execute(f"SELECT {columns} FROM documents WHERE id=? AND deleted_at IS NULL",
                       (doc_id,)).fetchone()
    if row is None:
        raise DomainError("NOT_FOUND", "문서를 찾을 수 없습니다.")
    _project(conn, row["project_id"])
    return dict(row)


def load(conn, doc_id, *, with_results=False):
    doc = node(conn, doc_id, body=True)
    doc["body"] = json.loads(doc.pop("body_json"))
    doc["attachment_ids"] = references(doc["kind"], doc["body"])
    doc["tables"] = []
    columns = _TABLE + (",t.result_json" if with_results else "")
    rows = conn.execute(f"SELECT {columns} FROM ai_tables t WHERE document_id=? ORDER BY rowid", (doc_id,))
    doc["tables"] = [_table(row) for row in rows]
    return doc


class DocumentQueries:
    def get_document(self, document_id):
        return self.db.read(lambda conn: load(conn, document_id))

    def list_revisions(self, document_id, limit=50, cursor=None):
        def read(conn):
            doc = node(conn, document_id)
            rows = conn.execute(
                "SELECT version,created_at FROM revisions WHERE document_id=? ORDER BY version DESC",
                (document_id,),
            )
            # 문서 안에서 불변인 버전을 36자리 커서 위치로 사용한다.
            items = (dict(row, id=f"{row['version']:036d}") for row in rows)
            result = page(items, ("revisions", document_id, doc["version"]), limit, cursor)
            for item in result["items"]:
                del item["id"]
            return result
        return self.db.read(read)

    def list_tables(self, project_id, document_id=None, q=None, limit=50, cursor=None):
        term = name_key(q.strip()) if q is not None else None
        if term == "":
            raise DomainError("VALIDATION_ERROR", "검색어를 입력해 주세요.")

        def read(conn):
            project = _project(conn, project_id)
            if document_id and node(conn, document_id)["project_id"] != project_id:
                raise DomainError("NOT_FOUND", "프로젝트에 해당 문서가 없습니다.")
            rows = conn.execute(
                f"""SELECT {_TABLE} FROM ai_tables t JOIN documents d ON d.id=t.document_id
                    WHERE d.project_id=? AND d.deleted_at IS NULL AND (? IS NULL OR d.id=?)
                    AND (? IS NULL OR instr(t.name_key,?)>0) ORDER BY t.name_key,t.id""",
                (project_id, document_id, document_id, term, term),
            )
            scope = ("tables", project_id, project["version"], document_id, term)
            items = (dict(_table(row), version=row["attempted_version"]) for row in rows)
            result = page(items, scope, limit, cursor)
            for item in result["items"]:
                del item["version"]
            return result
        return self.db.read(read)

    def get_table(self, table_id):
        def read(conn):
            row = conn.execute(f"SELECT {_TABLE},t.result_json FROM ai_tables t WHERE t.id=?",
                               (table_id,)).fetchone()
            if row is None:
                raise DomainError("NOT_FOUND", "표를 찾을 수 없습니다.")
            table = _table(row)
            doc = node(conn, table["document_id"])
            raw = table.pop("result_json")
            current = table["good_version"] == table["attempted_version"] == doc["version"]
            return {"table": table, "result": json.loads(raw) if raw else None, "stale": not current}
        return self.db.read(read)
