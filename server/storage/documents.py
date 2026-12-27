"""DOC-01/02. 불변 스냅샷을 준비한 후 버전 대조·본문·표·이력만 직렬 확정한다."""

from contextlib import nullcontext
import json
from uuid import uuid4

from server.domain.documents import body_json, definition, encode, evaluate, identify, references
from server.domain.errors import DomainError
from server.domain.tree import check_depth, check_version, initial_body, name_key, normalized_name
from .document_queries import load, node
from .images import read_object
from .tree_rules import _ensure_updated, _height, _now, _parent_depth, _project


def _same_body(left, right):
    # 객체 속성 순서는 의미가 없지만 false와 0은 서로 다른 값이다.
    if type(left) is not type(right):
        return False
    if isinstance(left, dict):
        return left.keys() == right.keys() and all(_same_body(v, right[k]) for k, v in left.items())
    if isinstance(left, list):
        return len(left) == len(right) and all(_same_body(a, b) for a, b in zip(left, right))
    return left == right


def _revision(conn, doc_id, version, snapshot, now):
    conn.execute(
        "INSERT INTO revisions(document_id,version,snapshot_json,created_at) VALUES(?,?,?,?)",
        (doc_id, version, snapshot, now),
    )
    conn.execute("DELETE FROM revisions WHERE document_id=? AND version<=?", (doc_id, version - 25))


def _historical(conn, doc_id, version):
    row = conn.execute("SELECT snapshot_json FROM revisions WHERE document_id=? AND version=?",
                       (doc_id, version)).fetchone()
    if row is None:
        raise DomainError("NOT_FOUND", "해당 버전이 남아 있지 않습니다.")
    return json.loads(row[0])


def _owners(conn, doc_id, refs):
    if not refs:
        return []
    rows = conn.execute("SELECT id,sha256,size_bytes FROM attachments WHERE document_id=?", (doc_id,))
    wanted = set(refs)
    found = [dict(row) for row in rows if row["id"] in wanted]
    if len(found) != len(wanted):
        raise DomainError("VALIDATION_ERROR", "이 문서에 속한 이미지만 사용할 수 있습니다.")
    return found


def _table_rows(document, definitions, history, now):
    data, snapshot = [], []
    for table, result in evaluate(document, definitions, history):
        document["tables"].append(table)
        snapshot.append({**table, "result_json": result})
        data.append((table["id"], document["id"], table["sheet_id"], table["name"],
                     name_key(table["name"]), table["range_a1"], table["layout_type"],
                     encode(table["spec"]), table["attempted_version"], table["good_version"],
                     result, table["error_code"], now))
    return data, snapshot


_INSERT_TABLE = """INSERT INTO ai_tables(
    id,document_id,sheet_id,name,name_key,range_a1,layout_type,spec_json,attempted_version,
    good_version,result_json,error_code,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)"""


class DocumentWrites:
    def create_document(self, project_id, kind, name, parent_id=None, body=None):
        name, key = normalized_name(name, top_document=parent_id is None)
        content = json.loads(initial_body(kind, body))
        encoded = body_json(kind, content)
        if references(kind, content):
            raise DomainError("VALIDATION_ERROR", "문서를 만든 후 이미지를 첨부해 주세요.")
        doc_id = str(uuid4())
        created = dict(id=doc_id, project_id=project_id, parent_id=parent_id, name=name,
                       kind=kind, version=1, body=content, attachment_ids=[], tables=[])
        snapshot = encode({**created, "deleted_at": None})

        def create(conn):
            _project(conn, project_id)
            check_depth(_parent_depth(conn, project_id, parent_id), 1)
            now = _now()
            conn.execute(
                """INSERT INTO documents
                   (id,project_id,parent_id,kind,name,name_key,body_json,created_at,updated_at)
                   VALUES(?,?,?,?,?,?,?,?,?)""",
                (doc_id, project_id, parent_id, kind, name, key, encoded, now, now),
            )
            _revision(conn, doc_id, 1, snapshot, now)
            return created
        return self._write(create)

    def save_document(self, document_id, expected_version, body, tables, removed_table_ids):
        return self._change(document_id, expected_version, body=body, tables=tables, removed=removed_table_ids)

    def move_document(self, document_id, expected_version, **changes):
        return self._change(document_id, expected_version, **changes)

    def delete_document(self, document_id, expected_version):
        self._change(document_id, expected_version, deleted=True)

    def restore_revision(self, document_id, expected_version, version):
        return self._change(document_id, expected_version, restore=version)

    def _change(self, doc_id, expected, *, deleted=False, restore=None, **changes):
        def read(conn):
            old = load(conn, doc_id, with_results=True)
            check_version(old["version"], expected)
            target = _historical(conn, doc_id, restore) if restore is not None else None
            return old, target

        old, target = self.db.read(read)
        current = {t["id"]: definition(t) for t in old["tables"]}
        history = {t["id"]: (t["good_version"], t.pop("result_json")) for t in old["tables"]}
        parent = changes.get("parent_id", old["parent_id"])
        name, key = normalized_name(changes.get("name", old["name"]), top_document=parent is None)
        kind, project = old["kind"], old["project_id"]
        keys = {}
        if target:
            content = target["body"]
            definitions = [definition(t) for t in target["tables"]]
            for t in target["tables"]:
                history.setdefault(t["id"], (t["good_version"], t["result_json"]))
        else:
            content = changes.get("body", old["body"])
            definitions, keys = identify(changes.get("tables", current.values()), current.keys(),
                                         changes.get("removed", []))
        if kind != "sheet" and definitions:
            raise DomainError("VALIDATION_ERROR", "표는 시트 문서에만 지정할 수 있습니다.")
        encoded = body_json(kind, content)
        refs = references(kind, content)
        attachments = self.db.read(lambda c: _owners(c, doc_id, refs))
        if attachments:
            for item in attachments:
                read_object(self.storage, doc_id, item)
        same = (not deleted and name == old["name"] and parent == old["parent_id"]
                and _same_body(content, old["body"]) and definitions == list(current.values()))
        now = _now()
        doc = {**old, "body": content, "name": name, "parent_id": parent,
               "version": expected + 1, "tables": [], "attachment_ids": refs}
        data, table_snapshot = _table_rows(doc, definitions, history, now)
        if same:
            # 동일한 본문이라도 오류의 해소 또는 새 계산 오류는 실질 변경이다.
            same = [t["error_code"] for t in old["tables"]] == [t["error_code"] for t in doc["tables"]]
        deleted_at = now if deleted else None
        snapshot = encode({**doc, "tables": table_snapshot, "deleted_at": deleted_at})
        growth = len(snapshot.encode()) * 4 + 65536

        def commit(conn):
            row = node(conn, doc_id)
            check_version(row["version"], expected)
            if attachments != _owners(conn, doc_id, refs):
                raise DomainError("STALE_SCOPE", "이미지 참조가 변경되었습니다.")
            if same:
                return old
            if deleted and conn.execute(
                "SELECT 1 FROM documents WHERE parent_id=? AND deleted_at IS NULL LIMIT 1", (doc_id,)
            ).fetchone():
                raise DomainError("BUSY", "비어 있지 않은 폴더입니다.", reason="NOT_EMPTY")
            if parent != row["parent_id"]:
                check_depth(_parent_depth(conn, project, parent, doc_id), _height(conn, doc_id))
            # 삭제 시에도 표 소유 트리거가 활성 문서를 검증하도록 표를 먼저 확정한다.
            # 한 문서 안에서 표의 이름을 서로 맞바꾸는 경우도 허용한다.
            conn.execute("DELETE FROM ai_tables WHERE document_id=?", (doc_id,))
            conn.executemany(_INSERT_TABLE, data)
            updated = conn.execute(
                """UPDATE documents SET parent_id=?,name=?,name_key=?,body_json=?,version=version+1,
                   updated_at=?,deleted_at=? WHERE id=? AND version=? AND deleted_at IS NULL""",
                (parent, name, key, encoded, now, deleted_at, doc_id, expected),
            )
            _ensure_updated(updated, expected)
            _revision(conn, doc_id, expected + 1, snapshot, now)
            return doc

        with self.storage.lock if self.storage else nullcontext():
            if self.storage and not same:
                self.storage.require(growth)
            saved = self._write(commit)
            if not same and self.revoke_document:
                self.revoke_document(doc_id)
        for table in saved["tables"]:
            if table["id"] in keys:
                table["client_key"] = keys[table["id"]]
        return saved
