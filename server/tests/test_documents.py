"""문서·이력·표를 동시에 확정하는 단위와 실제 로컬 계약 검증."""

from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

from server.domain.documents import definition as saved_definition
from server.domain.errors import DomainError
from server.storage.database import Database
from server.storage.tree import TreeStore
from .test_protocol import Engine
from .test_tables import definition, workbook


def body(value=3, **meta):
    return dict(workbook=workbook([["조건", "값"], [value, 30]], **meta), attachment_ids=[])


class DocumentTests(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.db = self.enterContext(Database(root))
        self.store = TreeStore(self.db)
        self.project = self.store.create_project("문서")["id"]
        self.d = self.store.create_document(self.project, "sheet", "시트")["id"]
        self.a = definition("A1:A2")
        self.b = {**definition("B1:B2"), "name": "조건", "client_key": "b"}

    def save(self, version, tables, value=3, removed=None):
        return self.store.save_document(self.d, version, body(value), tables, removed or [])

    def raw(self, identifier):
        return self.db.read(lambda conn: conn.execute(
            "SELECT cast(result_json AS BLOB) FROM ai_tables WHERE id=?", (identifier,)
        ).fetchone()[0])

    def test_doc_01_reordered_body_unchanged_but_boolean_differs(self):
        self.save(1, [], 0)
        reordered = dict(reversed(list(body(0).items())))
        result = self.store.save_document(self.d, 2, reordered, [], [])
        self.assertEqual(result["version"], 2)
        changed = self.save(2, [], False)
        self.assertEqual(changed["version"], 3)

    def test_doc_01_compare_before_noop_and_history_25(self):
        first = self.save(1, [self.a])
        item = saved_definition(first["tables"][0])
        self.assertEqual(first["tables"][0]["client_key"], "draft")
        self.assertNotIn("client_key", self.save(2, [item])["tables"][0])
        with self.assertRaises(DomainError) as error:
            self.save(1, [item])
        self.assertEqual(error.exception.details["current_version"], 2)
        for i in range(2, 28):
            self.save(i, [item], i * 10)
        revisions = self.store.list_revisions(self.d)["items"]
        self.assertEqual([r["version"] for r in revisions], list(range(28, 3, -1)))

    def test_doc_01_removed_ids_and_invalid_replacements(self):
        saved = self.save(1, [self.a])
        item = saved_definition(saved["tables"][0])
        for tables, removed in [([], []), ([item], [item["id"]]), ([self.a] * 2, [item["id"]]),
                                ([{**item, "id": str(uuid4())}], [item["id"]])]:
            with self.assertRaises(DomainError):
                self.save(2, tables, removed=removed)
        self.assertEqual(self.save(2, [], removed=[item["id"]])["tables"], [])
        with self.assertRaises(DomainError):
            self.store.get_table(item["id"])

    def test_doc_01_restore_preserves_current_location_and_name(self):
        saved = self.save(1, [self.a])
        item = saved_definition(saved["tables"][0])
        self.save(2, [], removed=[item["id"]])
        folder = self.store.create_document(self.project, "folder", "분류")
        self.store.move_document(self.d, 3, name="현재", parent_id=folder["id"])
        restored = self.store.restore_revision(self.d, 4, 2)
        self.assertEqual((restored["name"], restored["parent_id"]), ("현재", folder["id"]))
        self.assertEqual(restored["tables"][0]["good_version"], 5)
        self.assertEqual(self.store.get_table(item["id"])["result"]["version"], 5)
        self.store.move_document(self.d, 5, name="변경")
        self.assertEqual(self.store.get_table(item["id"])["result"]["version"], 6)
        self.store.delete_document(self.d, 6)
        self.assertFalse(self.store.list_tables(self.project)["items"])
        with self.assertRaises(DomainError):
            self.store.get_table(item["id"])
        self.assertIsNotNone(self.raw(item["id"]))

    def test_doc_02_concurrent_save_one_winner(self):
        def commit(v):
            try:
                return self.save(1, [self.a], v)["version"]
            except DomainError as exc:
                return exc.code
        with ThreadPoolExecutor(2) as pool:
            self.assertCountEqual(list(pool.map(commit, [7, 8])), [2, "VERSION_CONFLICT"])
        self.assertEqual(len(self.store.list_revisions(self.d)["items"]), 2)
        self.assertEqual(len(self.store.list_tables(self.project)["items"]), 1)

    def test_doc_02_internal_error_or_history_failure_rolls_back(self):
        saved = self.save(1, [self.a])
        item = saved_definition(saved["tables"][0])
        before = self.raw(item["id"])
        with patch("server.domain.documents.extract", side_effect=RuntimeError), self.assertRaises(RuntimeError):
            self.save(2, [item], 10)
        self.db.write(lambda conn: conn.execute(
            "CREATE TRIGGER fail BEFORE INSERT ON revisions BEGIN SELECT RAISE(ABORT,'test'); END"
        ))
        with self.assertRaises(sqlite3.IntegrityError):
            self.save(2, [item], 11)
        self.assertEqual(self.raw(item["id"]), before)
        self.assertEqual(self.store.get_document(self.d)["version"], 2)

    def test_doc_02_serialization_never_in_write_transaction(self):
        real = json.dumps

        def observed(*args, **kwargs):
            self.assertFalse(self.db._writer.in_transaction)
            return real(*args, **kwargs)
        with patch("json.dumps", side_effect=observed):
            first = self.save(1, [self.a])
            self.save(2, [saved_definition(first["tables"][0])], 20)
            self.store.move_document(self.d, 3, name="수정")
            self.store.delete_document(self.d, 4)

    def test_tbl_03_one_bad_table_preserves_exact_previous_result(self):
        a, b = map(saved_definition, self.save(1, [self.a, self.b])["tables"])
        before = self.raw(a["id"])
        bad, good = self.save(2, [a, b], {"f": "=1"})["tables"]
        self.assertEqual((bad["attempted_version"], bad["good_version"], bad["error_code"]),
                         (3, 2, "CALC_PENDING"))
        self.assertEqual(self.raw(a["id"]), before)
        self.assertEqual(good["good_version"], 3)
        self.assertTrue(self.store.get_table(a["id"])["stale"])
        self.assertFalse(self.store.get_table(b["id"])["stale"])
        self.assertEqual(self.save(3, [a, b], {"f": "=1", "v": 1})["tables"][0]["good_version"], 4)

    def test_tbl_04_source_unknown_and_needs_review_undo(self):
        first = self.save(1, [{**self.a, "sheet_id": "missing"}])["tables"][0]
        self.assertEqual(first["error_code"], "SOURCE_UNKNOWN")
        self.assertIsNone(self.store.get_table(first["id"])["result"])
        item = {**saved_definition(first), "sheet_id": "s1"}
        self.save(2, [item])
        self.save(3, [{**item, "spec": {"needs_review": True}}])
        self.assertEqual(self.store.get_table(first["id"])["table"]["error_code"], "STRUCTURE")
        self.assertEqual(self.save(4, [item])["tables"][0]["good_version"], 5)
