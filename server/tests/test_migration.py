"""DB-03. v1 원본을 실제 DDL로 만들고 백업·이관·복원 전후를 대조한다."""

import base64
from contextlib import closing
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from server.backup import backup_existing
from server.domain.documents import definition as saved_definition
from server.domain.errors import DomainError
from server.storage import database, quota, recovery
from server.storage.database import Database, StorageError
from server.storage.execution import ExecutionService
from server.storage.files import Storage
from server.storage.images import get_image, put_image
from server.storage.tree import TreeStore
from .test_execution import ENV
from .test_images import png
from .test_tables import definition, workbook


def contents(conn):
    return {name: [tuple(row) for row in conn.execute(f"SELECT * FROM {name} ORDER BY rowid")]
            for name in database.TABLES}


def version(path):
    with closing(database._connect(path, mode="ro")) as conn:
        return database._identify(conn)


class MigrationTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(TemporaryDirectory(prefix="ArkFlow-Migration-")))
        self.path = self.root / "Workspace" / database.DATABASE_NAME
        self.path.parent.mkdir()
        self.backups = self.path.parent / "backups"
        ddl, _ = database._schema_v1()
        # v1.1.2 원문을 LF로 정규화한 SHA-256. 시험 대상과 기준이 함께 달라지는 것을 막는다.
        self.assertEqual(sha256(ddl.encode()).hexdigest(),
                         "b0acdec902180966c502dcc8dc2b2e1c32e2cd51e92909bfd0edbd0761237bfd")
        with closing(database._connect(self.path, mode="rwc")) as conn:
            conn.execute("PRAGMA journal_mode=WAL")
            database._install(conn, ddl)
            conn.execute("PRAGMA user_version=1")
            self.assertEqual(database._identify(conn), 1)

    def seed(self):
        # v2 기동기를 호출하지 않고 v1 연결에 문서·이미지 저장 코드를 적용한다.
        with closing(database._connect(self.path, mode="rw")) as conn:
            def write(operation):
                with database._transaction(conn, write=True):
                    return operation(conn)

            db = SimpleNamespace(path=self.path, read=lambda operation: operation(conn), write=write)
            tree = TreeStore(db)
            tree.storage = Storage(db)
            self.project = tree.create_project("이관")["id"]
            memo = tree.create_document(self.project, "memo", "메모")["id"]
            data = png()
            self.image = put_image(tree, memo, ("그림.png", sha256(data).hexdigest(), BytesIO(data)))["id"]
            tree.save_document(memo, 1, {"text": f"![그림](attachment:{self.image})"}, [], [])
            self.doc = tree.create_document(self.project, "sheet", "평가")["id"]
            body = dict(workbook=workbook([["높이", None, "길이", 19, None, "너비", 23], [17]]),
                        attachment_ids=[])
            definitions = [
                definition("A1:A2"),
                dict(definition("C1:D1", "row_header"), name="행", client_key="row"),
                dict(definition("F1:G1", "key_value", pairs=[dict(key_col=0, value_col=1)]),
                     name="항목", client_key="pair"),
            ]
            self.tables = tree.save_document(self.doc, 1, body, definitions, [])["tables"]
            deleted = tree.create_document(self.project, "sheet", "삭제")["id"]
            self.hidden = tree.save_document(deleted, 1, body, definitions[:1], [])["tables"][0]["id"]
            tree.delete_document(deleted, 2)
            self.expected = contents(conn)
            self.assertEqual(len(self.expected["ai_tables"]), 4)
            self.assertEqual(len(self.expected["revisions"]), 7)
            self.assertEqual(database._identify(conn), 1)

    def test_db_03_v1_all_rows_soft_deleted_image_history_and_triggers(self):
        self.seed()
        with Database(self.root) as db:
            self.assertEqual(db.read(database._identify), 2)
            self.assertEqual(db.read(database._catalog), database._schema()[1])
            self.assertEqual(db.read(contents), self.expected)
            self.assertEqual(len(list(self.backups.glob("*.sqlite3"))), 1)
            store = TreeStore(db)
            store.storage = Storage(db)
            self.assertEqual(get_image(store, self.image), (png(), "image/png"))
            with self.assertRaises(DomainError):
                store.get_table(self.hidden)
            with self.assertRaisesRegex(sqlite3.IntegrityError, "INVALID_SHEET"):
                db.write(lambda c: c.execute("INSERT INTO ai_tables SELECT * FROM ai_tables WHERE id=?",
                                             (self.hidden,)))
            with self.assertRaisesRegex(sqlite3.IntegrityError, "IMMUTABLE"):
                db.write(lambda c: c.execute("UPDATE ai_tables SET document_id=? WHERE id=?",
                                             (self.doc, self.hidden)))
            doc = store.get_document(self.doc)
            unchanged = store.save_document(self.doc, 2, doc["body"], list(map(saved_definition, self.tables)), [])
            self.assertEqual(unchanged["version"], 2)
            self.assertEqual(db.read(contents), self.expected)
        with Database(self.root) as db:
            self.assertEqual(db.read(contents), self.expected)
            self.assertEqual(len(list(self.backups.glob("*.sqlite3"))), 1)

    def test_db_03_inp_02_old_tables_attach_citations_and_python_snapshots(self):
        self.seed()
        with Database(self.root) as db:
            storage = Storage(db)
            service = ExecutionService(storage, db)
            cid = service.create(self.project)["conversation_id"]
            targets = [dict(kind="table", table_id=t["id"], version=2) for t in self.tables]
            response = service.set_scope(cid, 1, targets)
            aliases = [item["id"] for item in response["attachments"]]
            self.assertEqual(aliases, ["tbl_01", "tbl_02", "tbl_03"])
            cells = {"Sheet1!A2": 17, "Sheet1!D1": 19, "Sheet1!G1": 23}
            prompt = service.prompt(cid, 2, "위치를 확인해 주세요.")
            final = service.reply(cid, 2, prompt["turn_id"], ", ".join(cells))
            self.assertCountEqual([item["source_cell"] for item in final["citations"]], list(cells))
            proposal = service.propose(cid, 2, aliases, "print(1)\n", "표 확인")
            envelope = service.prepare(proposal["proposal_id"], 2, ENV)
            plan = json.loads(base64.b64decode(envelope["plan_bytes_base64"]))
            record = storage.base(self.project) / ".internal" / "executions" / plan["execution_id"]
            for alias, target, (address, value) in zip(aliases, targets, cells.items(), strict=True):
                result = TreeStore(db).get_table(target["table_id"])["result"]
                snapshot = json.loads((record / (alias + ".json")).read_bytes())
                self.assertEqual(snapshot, dict(result, input_id=alias))
                self.assertEqual(snapshot["schema"], 1)
                cell, = snapshot["records"][0]["cells"]
                self.assertEqual((cell["source_cell"], cell["value"]), (address, value))

    def test_db_03_pkg_02_v1_and_v2_backup_restore(self):
        self.seed()
        original = self.path.read_bytes()
        v1 = backup_existing(self.root)
        self.assertEqual(self.path.read_bytes(), original)
        self.assertEqual(version(self.path), 1)
        with Database(self.root) as db:
            v2 = db.backup()
        self.assertEqual(len(list(self.backups.glob("*.sqlite3"))), 3)
        for path in self.backups.glob("*.sqlite3"):
            info = json.loads(path.with_suffix(".sqlite3.json").read_bytes())
            wanted = 2 if path == v2 else 1
            self.assertEqual(version(path), wanted)
            self.assertEqual(info["schema_version"], wanted)
            self.assertEqual(info["sha256"], sha256(path.read_bytes()).hexdigest())
            self.assertEqual(info["rows"], {key: len(rows) for key, rows in self.expected.items()})
        for path, wanted in ((v1, 1), (v2, 2)):
            self.path.write_bytes(b"damaged")
            saved = Database.recover(self.root, path, confirmed=True)
            self.assertEqual((saved / self.path.name).read_bytes(), b"damaged")
            self.assertEqual(version(self.path), wanted)
            with Database(self.root) as db:
                self.assertEqual(db.read(database._identify), 2)
                self.assertEqual(db.read(contents), self.expected)

    def test_db_03_v1_backup_failure_blocks_before_any_write(self):
        self.seed()
        original = self.path.read_bytes()
        for code, fault in (
            ("BACKUP_SPACE", patch.object(quota.shutil, "disk_usage", return_value=SimpleNamespace(free=0))),
            ("BACKUP_FAILED", patch.object(recovery, "_write_record", side_effect=OSError)),
        ):
            with self.subTest(code), fault, self.assertRaises(StorageError) as blocked:
                Database(self.root)
            self.assertEqual(blocked.exception.code, code)
            self.assertEqual(self.path.read_bytes(), original)
            self.assertEqual(version(self.path), 1)
            self.assertFalse(list(self.backups.glob("*")))

    def test_db_03_v1_crash_before_commit_rolls_back_and_retries(self):
        self.seed()
        child = """
import os, sys
from pathlib import Path
from server.storage import database

migrate = database._migrate_v1
def interrupt(conn):
    migrate(conn)
    assert conn.in_transaction and database._catalog(conn) == database._schema()[1]
    os._exit(37)
database._migrate_v1 = interrupt
database.Database(Path(sys.argv[1]))
"""
        result = subprocess.run([sys.executable, "-I", "-B", "-c", child, str(self.root)],
                                timeout=15, capture_output=True)
        self.assertEqual(result.returncode, 37, result.stderr)
        self.assertEqual(version(self.path), 1)
        with Database(self.root) as db:
            self.assertEqual(db.read(contents), self.expected)
            self.assertEqual(db.read(database._identify), 2)
        self.assertEqual(len(list(self.backups.glob("*.sqlite3"))), 2)

    def test_db_03_v1_mismatched_catalog_refused_before_backup(self):
        for sql in ("PRAGMA user_version=2", "PRAGMA user_version=3", "DROP TRIGGER tbl_owner_fixed"):
            with closing(database._connect(self.path, mode="rw")) as conn:
                conn.execute("PRAGMA user_version=1")
                conn.execute(sql)
            original = self.path.read_bytes()
            with self.subTest(sql), self.assertRaises(StorageError) as rejected:
                Database(self.root)
            self.assertEqual(rejected.exception.code, "UNKNOWN_SCHEMA")
            self.assertEqual(self.path.read_bytes(), original)
            self.assertFalse(self.backups.exists())
