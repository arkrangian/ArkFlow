"""M1-A 프로젝트·문서 트리 및 조회 계약."""

import json
import sqlite3
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from pydantic import ValidationError

from server.api.tree import CreateDocument, DocumentQuery, MoveDocument, ProjectQuery, UpdateProject
from server.domain.errors import DomainError
from server.storage.database import Database
from server.storage.tree import TreeStore


class TreeTest(unittest.TestCase):
    def setUp(self):
        temporary = self.enterContext(tempfile.TemporaryDirectory())
        self.db = self.enterContext(Database(Path(temporary)))
        self.tree = TreeStore(self.db)
        self.project = self.tree.create_project("그룹 A")["id"]

    def reject(self, code, call, *args, **kwargs):
        with self.assertRaises(DomainError) as caught:
            call(*args, **kwargs)
        self.assertEqual(code, caught.exception.code)
        return caught.exception.details

    def folder(self, name, parent=None):
        return self.tree.create_document(self.project, "folder", name, parent)["id"]

    def test_prj_01_identifiers_and_normalized_project_names(self):
        self.assertRegex(self.project, r"^[a-f0-9-]{36}$")
        new = self.tree.create_project("  Cafe\u0301  ")
        self.assertEqual(new["name"], "Café")
        self.assertEqual(new["version"], 1)
        self.reject("NAME_CONFLICT", self.tree.create_project, "CAFÉ")
        self.reject("NAME_CONFLICT", self.tree.update_project, self.project, 1, name="café")
        self.assertEqual(
            self.tree.update_project(new["id"], 1, name=" Café "), new
        )
        self.assertEqual(len(self.tree.create_project("식" * 120)["name"]), 120)

    def test_prj_01_reserved_names_and_control_characters(self):
        for value in (
            "", "   ", ".", "..", "n. ", "/path", "a\\b", 'a"b', "a*b", "name:tag",
            "CON", "Con.txt", "nUl.csv", "com9", "COM¹", "Lpt1.a.b", "AUX .md",
            "한\x00글", "\t처음", "끝\r", "a\x7fb", "n" * 121,
        ):
            with self.subTest(value=value):
                self.reject("VALIDATION_ERROR", self.tree.create_project, value)
                self.reject("VALIDATION_ERROR", self.folder, value)
        self.reject("VALIDATION_ERROR", self.folder, " dAtA_FoLdEr ")
        group = self.folder("자료")
        nested = self.folder("Data_Folder", group)
        self.reject("VALIDATION_ERROR", self.tree.move_document, nested, 1, parent_id=None)
        self.assertEqual(group, self.tree.get_document(nested)["parent_id"])

    def test_prj_01_archive_revocation_and_restore(self):
        group = self.folder("평가")
        busy = {self.project}
        revoked = []
        tree = TreeStore(self.db, busy.__contains__, revoked.append)
        self.reject("BUSY", tree.update_project, self.project, 1, archived=True)
        self.assertFalse(revoked)
        busy.clear()
        saved = tree.update_project(self.project, 1, archived=True)
        self.assertEqual([self.project], revoked)
        self.assertIsInstance(saved["archived_at"], int)
        self.assertEqual(saved["version"], 2)
        self.assertEqual(tree.list_projects()["items"], [])
        self.assertEqual(tree.list_projects(archived=True)["items"], [saved])
        self.assertEqual(tree.list_documents(self.project)["items"][0]["id"], group)
        self.reject("NAME_CONFLICT", tree.create_project, "그룹 a")
        self.reject("STALE_SCOPE", tree.update_project, self.project, 2, name="다른 이름")
        self.reject("STALE_SCOPE", tree.create_document, self.project, "sheet", "읽기")
        self.reject("STALE_SCOPE", tree.move_document, group, 1, name="변경")
        self.reject("STALE_SCOPE", tree.delete_document, group, 1)
        self.reject("STALE_SCOPE", tree.get_document, group)
        self.reject("VERSION_CONFLICT", tree.update_project, self.project, 1, archived=False)
        restored = tree.update_project(self.project, 2, archived=False)
        self.assertIsNone(restored["archived_at"])
        self.assertEqual(tree.get_document(group)["id"], group)
        self.assertEqual([self.project], revoked)

    def test_prj_02_sibling_conflicts_and_soft_deletion(self):
        group = self.folder("자료")
        self.reject("NAME_CONFLICT", self.folder, " 자료 ")
        first = self.folder("A", group)
        other = self.folder("B", group)
        top = self.folder("a")
        self.reject("NAME_CONFLICT", self.tree.move_document, top, 1, parent_id=group)
        self.reject("NAME_CONFLICT", self.tree.move_document, other, 1, name="a")
        self.reject("NAME_CONFLICT", self.tree.create_document, self.project, "memo", "a", group)
        self.reject("BUSY", self.tree.delete_document, group, 1)
        self.tree.delete_document(first, 1)
        self.reject("NOT_FOUND", self.tree.get_document, first)
        self.reject("STALE_SCOPE", self.folder, "새 폴더", first)
        self.tree.delete_document(other, 1)
        self.tree.delete_document(group, 1)
        self.assertEqual([row["id"] for row in self.tree.list_documents(self.project)["items"]], [top])
        self.assertNotEqual(group, self.folder("자료"))
        retained = self.db.read(lambda conn: conn.execute(
            "SELECT count(*) FROM documents WHERE deleted_at IS NOT NULL"
        ).fetchone()[0])
        self.assertEqual(3, retained)

    def test_prj_02_parent_identity_and_cycle_guard(self):
        first = self.folder("가")
        second = self.folder("나", first)
        third = self.folder("다", second)
        other = self.tree.create_project("그룹 B")["id"]
        outside = self.tree.create_document(other, "folder", "다른 프로젝트")["id"]
        not_folder = self.tree.create_document(self.project, "sheet", "평가표")["id"]
        for parent in (first, second, third, outside, not_folder):
            with self.subTest(parent=parent):
                self.reject("STALE_SCOPE", self.tree.move_document, first, 1, parent_id=parent)
        self.reject("STALE_SCOPE", self.folder, "생성", outside)
        self.reject("STALE_SCOPE", self.folder, "생성", not_folder)
        self.reject("STALE_SCOPE", self.tree.list_documents, self.project, parent_id=outside)
        self.assertIsNone(self.tree.get_document(first)["parent_id"])

    def test_prj_02_depth_32_including_entire_subtree(self):
        path = []
        parent = None
        for index in range(32):
            parent = self.folder(str(index), parent)
            path.append(parent)
        details = self.reject("STALE_SCOPE", self.folder, "초과", parent)
        self.assertEqual(details["reason"], "DEPTH_LIMIT")
        branch = self.folder("가지")
        self.folder("잎", branch)
        self.reject("STALE_SCOPE", self.tree.move_document, branch, 1, parent_id=path[30])
        moved = self.tree.move_document(branch, 1, parent_id=path[29])
        self.assertEqual(moved["version"], 2)

    def test_prj_02_version_noop_and_optimistic_conflict(self):
        folder = self.folder("원본")
        unchanged = self.tree.move_document(folder, 1, parent_id=None)
        self.assertEqual(unchanged["version"], 1)
        changed = self.tree.move_document(folder, 1, name="수정")
        self.assertEqual(changed["version"], 2)
        details = self.reject("VERSION_CONFLICT", self.tree.move_document, folder, 1, name="수정")
        self.assertEqual(details, {"current_version": 2})
        self.reject("VERSION_CONFLICT", self.tree.delete_document, folder, 1)

        def move(new_name):
            try:
                return self.tree.move_document(folder, 2, name=new_name)["version"]
            except DomainError as error:
                return error.code

        with ThreadPoolExecutor(max_workers=2) as workers:
            self.assertCountEqual(list(workers.map(move, ["하나", "둘"])), [3, "VERSION_CONFLICT"])

    def test_prj_02_revisions_and_rollback(self):
        memo = self.tree.create_document(self.project, "memo", "노트", body={"text": "첫 문장"})
        document_id = memo["id"]
        self.assertEqual(self.tree.get_document(document_id)["body"], {"text": "첫 문장"})
        for version in range(1, 27):
            self.tree.move_document(document_id, version, name=f"노트 {version}")
        snapshots = self.db.read(lambda conn: conn.execute(
            "SELECT snapshot_json FROM revisions WHERE document_id=? ORDER BY version",
            (document_id,),
        ).fetchall())
        self.assertEqual(len(snapshots), 25)
        self.assertEqual(json.loads(snapshots[-1][0])["name"], "노트 26")
        self.db.write(lambda conn: conn.execute(
            """CREATE TRIGGER fail_history BEFORE INSERT ON revisions
               BEGIN SELECT RAISE(ABORT,'fault'); END;"""
        ))
        with self.assertRaises(sqlite3.IntegrityError):
            self.tree.move_document(document_id, 27, name="실패")
        self.assertEqual(self.tree.get_document(document_id)["version"], 27)

    def test_api_02_snapshot_cursor_and_project_scope(self):
        self.tree.create_project("그룹 C")
        self.tree.create_project("그룹 B")
        first = self.tree.list_projects(limit=1)
        cursor = first["next_cursor"]
        self.assertEqual(first["items"][0]["name"], "그룹 A")
        second = self.tree.list_projects(cursor=cursor)
        self.assertEqual([row["name"] for row in second["items"]], ["그룹 B", "그룹 C"])
        self.assertIsNone(second["next_cursor"])
        self.reject("STALE_CURSOR", self.tree.list_projects, archived=True, cursor=cursor)
        self.reject("STALE_CURSOR", self.tree.list_projects, cursor=cursor + "a")
        self.reject("STALE_CURSOR", self.tree.list_documents, self.project, cursor=cursor)
        self.tree.create_project("그룹 D")
        self.reject("STALE_CURSOR", self.tree.list_projects, cursor=cursor)

    def test_api_02_cursor_for_search_name_key_and_hidden_children(self):
        parent = self.folder("상위")
        self.folder("100%a", parent)
        second = self.folder("100%A")
        self.folder("1000")
        nested = self.tree.list_documents(self.project, q="100%a", limit=1)
        cursor = nested["next_cursor"]
        self.assertIsNotNone(cursor)
        next_page = self.tree.list_documents(self.project, q="100%A", cursor=cursor)
        ids = [row["id"] for row in nested["items"] + next_page["items"]]
        self.assertEqual(ids, sorted(ids))
        self.assertIn(second, ids)
        self.reject("STALE_CURSOR", self.tree.list_documents, self.project, q="100", cursor=cursor)
        self.tree.delete_document(second, 1)
        self.reject("STALE_CURSOR", self.tree.list_documents, self.project, q="100%a", cursor=cursor)

    def test_api_02_validated_initial_body(self):
        create = self.tree.create_document
        for kind, body in (("memo", {"text": 1}), ("sheet", {"workbook": {}, "attachment_ids": ["x"]}),
                           ("folder", {"other": True})):
            self.reject("VALIDATION_ERROR", create, self.project, kind, "샘플", body=body)
        self.reject("TOO_LARGE", create, self.project, "memo", "메모", body={"text": "한" * 700000})
        self.assertEqual(self.tree.list_documents(self.project)["items"], [])

    def test_api_02_no_unknown_or_coerced_fields(self):
        for model, data in (
            (CreateDocument, {"kind": "folder", "name": "A", "body": None}),
            (UpdateProject, {"archived": "false", "expected_version": 1}),
            (UpdateProject, {"name": None, "expected_version": 1}),
            (MoveDocument, {"expected_version": 1}),
            (MoveDocument, {"expected_version": True, "parent_id": None}),
            (MoveDocument, {"expected_version": 1, "parent_id": "bad"}),
            (MoveDocument, {"expected_version": "1", "name": "x"}),
            (ProjectQuery, {"archived": "yes"}),
            (DocumentQuery, {"limit": "1.0"}),
            (DocumentQuery, {"page": 1}),
            (DocumentQuery, {"limit": "201"}),
        ):
            with self.subTest(model=model.__name__, data=data), self.assertRaises(ValidationError):
                model.model_validate(data)
