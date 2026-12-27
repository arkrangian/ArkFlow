"""DB-01~03. 매 시험은 전용 임시 루트에서 실행한다."""

import hashlib
import json
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

from server.storage import database, recovery
from server.storage.database import Database, StorageError


def insert_project(connection):
    connection.execute("INSERT INTO projects VALUES('p','A','a',1,1,1,NULL)")


def project_count(connection):
    return connection.execute("SELECT count(*) FROM projects").fetchone()[0]


class DatabaseTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name) / "합성 작업공간 #1"
        self.path = self.root / "Workspace" / "arkflow.sqlite3"

    def test_db_01_runtime_guard_precedes_disk_access(self):
        with patch.object(sqlite3, "sqlite_version_info", (3, 51, 2)):
            with self.assertRaises(StorageError) as error:
                Database(self.root)
            self.assertEqual(error.exception.code, "SQLITE_UNSUPPORTED")
            self.assertFalse(self.root.exists())
        database._require_version((3, 51, 3))
        database.check_runtime()
        self.assertGreaterEqual(sqlite3.sqlite_version_info, (3, 51, 3))

    def test_db_01_connections_and_read_only_snapshot(self):
        def settings(connection):
            self.assertTrue(connection.in_transaction)
            self.assertIs(connection.row_factory, sqlite3.Row)
            return tuple(
                connection.execute(f"PRAGMA {key}").fetchone()[0]
                for key in ("journal_mode", "foreign_keys", "synchronous", "busy_timeout", "query_only")
            )

        with Database(self.root) as db:
            self.assertEqual(db.read(settings), ("wal", 1, 2, 5000, 1))
            self.assertEqual(db.write(settings), ("wal", 1, 2, 5000, 0))
            with self.assertRaises(sqlite3.OperationalError):
                db.read(insert_project)

            def snapshot(connection):
                self.assertEqual(project_count(connection), 0)
                db.write(insert_project)
                self.assertEqual(project_count(connection), 0)

            db.read(snapshot)
            self.assertEqual(db.read(project_count), 1)

    def test_db_01_write_queue_rolls_back_and_serializes_updates(self):
        def increment(connection):
            original = connection.execute("SELECT version FROM projects").fetchone()[0]
            connection.execute("UPDATE projects SET version=?", (original + 1,))
            return original + 1

        def fail(connection):
            increment(connection)
            raise ValueError("중단")

        with Database(self.root) as db:
            db.write(insert_project)
            with self.assertRaises(ValueError):
                db.write(fail)
            with ThreadPoolExecutor(max_workers=6) as pool:
                futures = [pool.submit(db.write, increment) for _ in range(36)]
                versions = sorted(future.result(timeout=5) for future in futures)
            self.assertEqual(versions, list(range(2, 38)))
        with self.assertRaises(StorageError):
            db.write(increment)
        db.close()

    def test_db_02_schema_strict_and_indexes(self):
        def schema(connection):
            self.assertEqual(connection.execute("PRAGMA user_version").fetchone()[0], 2)
            objects = [row for row in connection.execute("PRAGMA table_list") if row["schema"] == "main"]
            tables = {row["name"] for row in objects if row["strict"]}
            self.assertEqual(tables, {"projects", "documents", "ai_tables", "attachments", "revisions"})
            self.assertEqual(len(objects), 6)  # SQLite 기본 카탈로그 포함
            self.assertEqual(
                {row[0] for row in connection.execute("SELECT name FROM sqlite_schema WHERE type='index' AND sql IS NOT NULL")},
                {"doc_siblings", "doc_children", "tbl_sheet", "rev_time"},
            )

        with Database(self.root) as db:
            db.read(schema)
            db.write(insert_project)
            with self.assertRaises(sqlite3.IntegrityError):
                db.write(lambda connection: connection.execute("UPDATE projects SET version='bad'"))

    def test_db_02_tree_triggers_and_generation_pair(self):
        def exercise(connection):
            def child(key, parent=None, kind="folder"):
                connection.execute(
                    "INSERT INTO documents VALUES(?,'p',?,?,?,?,1,'{}',1,1,NULL)",
                    (key, parent, kind, key, key),
                )

            insert_project(connection)
            child("a")
            child("b", "a")
            child("s", "b", "sheet")
            with self.assertRaisesRegex(sqlite3.IntegrityError, "INVALID_PARENT"):
                child("c", "s")
            with self.assertRaisesRegex(sqlite3.IntegrityError, "CYCLE"):
                connection.execute("UPDATE documents SET parent_id='b' WHERE id='a'")
            with self.assertRaisesRegex(sqlite3.IntegrityError, "NOT_EMPTY"):
                connection.execute("UPDATE documents SET deleted_at=1 WHERE id='a'")
            with self.assertRaisesRegex(sqlite3.IntegrityError, "IMMUTABLE"):
                connection.execute("UPDATE documents SET kind='memo' WHERE id='s'")
            statement = "INSERT INTO ai_tables VALUES('t',?,'s','A','a','A1:B2','column_header','{}',1,1,'{}',NULL,1)"
            with self.assertRaisesRegex(sqlite3.IntegrityError, "INVALID_SHEET"):
                connection.execute(statement, ("a",))
            connection.execute(statement, ("s",))
            connection.execute("UPDATE ai_tables SET attempted_version=2,error_code='STRUCTURE'")
            with self.assertRaises(sqlite3.IntegrityError):
                connection.execute("UPDATE ai_tables SET error_code=NULL")
            row = connection.execute("SELECT good_version,result_json FROM ai_tables").fetchone()
            self.assertEqual(tuple(row), (1, "{}"))

        with Database(self.root) as db:
            db.write(exercise)

    def test_db_03_interrupted_migration_reopens_without_partial_objects(self):
        database.check_runtime()

        def interrupt(connection, ddl):
            connection.execute(ddl.split(";", 1)[0])
            raise RuntimeError("모의 이관 중단")

        with patch.object(database, "_install", side_effect=interrupt):
            with self.assertRaisesRegex(RuntimeError, "모의 이관 중단"):
                Database(self.root)
        with closing(sqlite3.connect(self.path)) as probe:
            self.assertEqual(probe.execute("PRAGMA user_version").fetchone()[0], 0)
            self.assertEqual(probe.execute("SELECT count(*) FROM sqlite_schema").fetchone()[0], 0)
        with Database(self.root) as db:
            self.assertEqual(db.read(project_count), 0)

    def test_db_03_unknown_or_newer_schema_is_never_recreated(self):
        self.path.parent.mkdir(parents=True)
        with closing(sqlite3.connect(self.path)) as probe:
            probe.execute("CREATE TABLE unrelated(name TEXT)")
        for version in (0, 1, 2, 3):
            with self.subTest(version=version):
                with closing(sqlite3.connect(self.path)) as probe:
                    probe.execute(f"PRAGMA user_version={version}")
                original = self.path.read_bytes()
                with self.assertRaises(StorageError) as error:
                    Database(self.root)
                self.assertEqual(error.exception.code, "UNKNOWN_SCHEMA")
                self.assertEqual(self.path.read_bytes(), original)

    def test_db_03_missing_trigger_or_orphan_data_blocks_start(self):
        for variant in ("trigger", "foreign_key"):
            root = self.root / variant
            with Database(root) as db:
                target = db.path
            with closing(sqlite3.connect(target, isolation_level=None)) as probe:
                if variant == "trigger":
                    probe.execute("DROP TRIGGER doc_move")
                else:
                    probe.execute("PRAGMA foreign_keys=OFF")
                    probe.execute("INSERT INTO revisions VALUES('missing',1,'{}',1)")
            with self.assertRaises(StorageError):
                Database(root)

    def test_db_03_online_backup_includes_wal_and_quarantines_corruption(self):
        with Database(self.root) as db:
            db.write(insert_project)
            self.assertTrue(self.path.with_name("arkflow.sqlite3-wal").exists())
            backup = db.backup()
            self.assertEqual(backup.parent, self.path.parent / "backups")
            summary = json.loads(backup.with_suffix(".sqlite3.json").read_bytes())
            self.assertEqual(summary["sha256"], hashlib.sha256(backup.read_bytes()).hexdigest())
            self.assertEqual(summary["rows"]["projects"], 1)
            self.assertEqual(summary["schema_version"], 2)
            self.assertFalse(list(backup.parent.glob("*.partial")))

        self.path.write_bytes(b"damaged")
        with self.assertRaises(StorageError):
            Database(self.root)
        with self.assertRaises(StorageError):
            Database.recover(self.root, backup)
        self.assertEqual(self.path.read_bytes(), b"damaged")
        saved = Database.recover(self.root, backup, confirmed=True)
        self.assertEqual((saved / self.path.name).read_bytes(), b"damaged")
        with Database(self.root) as db:
            self.assertEqual(db.read(project_count), 1)

    def test_db_03_tampered_backup_and_manifest_keep_source(self):
        with Database(self.root) as db:
            db.write(insert_project)
            first = db.backup()
            second = db.backup()
        first.write_bytes(b"bad")
        sidecar = second.with_suffix(".sqlite3.json")
        report = json.loads(sidecar.read_bytes())
        report["rows"]["projects"] = 0
        sidecar.write_text(json.dumps(report), encoding="utf-8")
        original = self.path.read_bytes()
        for candidate in (first, second, self.path):
            with self.assertRaises(StorageError):
                Database.recover(self.root, candidate, confirmed=True)
            self.assertEqual(self.path.read_bytes(), original)
        self.assertFalse((self.path.parent / "quarantine").exists())

    def test_db_03_failed_backup_keeps_database_operational(self):
        with Database(self.root) as db:
            db.write(insert_project)
            with patch.object(recovery.shutil, "disk_usage") as usage:
                usage.return_value.free = 0
                with self.assertRaises(StorageError) as error:
                    db.backup()
                self.assertEqual(error.exception.code, "BACKUP_SPACE")
            self.assertEqual(db.read(project_count), 1)
            self.assertFalse(list((self.path.parent / "backups").glob("*")))

    def test_db_03_recovery_marker_prevents_accidental_blank_database(self):
        with Database(self.root) as db:
            db.write(insert_project)
            backup = db.backup()
        original = Path.rename

        def interrupt(path, target):
            if target == self.path:
                raise OSError("모의 복구 중단")
            return original(path, target)

        with patch.object(Path, "rename", interrupt):
            with self.assertRaises(StorageError):
                Database.recover(self.root, backup, confirmed=True)
        self.assertFalse(self.path.exists())
        with self.assertRaises(StorageError):
            Database(self.root)
        self.assertFalse(self.path.exists())
        Database.recover(self.root, backup, confirmed=True)
        with Database(self.root) as db:
            self.assertEqual(db.read(project_count), 1)

    def test_db_03_abrupt_exit_reopens_committed_wal_only(self):
        child = """
import os
import sys
from pathlib import Path
from server.storage.database import Database
from server.tests.test_database import insert_project

db = Database(Path(sys.argv[1]))
db.write(insert_project)

def interrupt(connection):
    connection.execute("UPDATE projects SET version=99")
    os._exit(37)

db.write(interrupt)
"""
        result = subprocess.run(
            [sys.executable, "-I", "-B", "-c", child, str(self.root)],
            timeout=10,
            capture_output=True,
        )
        self.assertEqual(result.returncode, 37, result.stderr)
        self.assertTrue(self.path.with_name("arkflow.sqlite3-wal").exists())
        with Database(self.root) as db:
            version = db.read(lambda connection: connection.execute("SELECT version FROM projects").fetchone()[0])
            self.assertEqual(version, 1)

    def test_db_03_backup_verification_failure_never_publishes(self):
        with Database(self.root) as db:
            db.write(insert_project)
            metadata = recovery._metadata

            def count_mismatch(connection):
                result = metadata(connection)
                if not connection.in_transaction:
                    result["rows"]["projects"] += 1
                return result

            with patch.object(recovery, "_metadata", side_effect=count_mismatch):
                with self.assertRaises(StorageError) as error:
                    db.backup()
                self.assertEqual(error.exception.code, "BACKUP_INVALID")
            self.assertEqual(db.read(project_count), 1)
            self.assertFalse(list((self.path.parent / "backups").glob("*")))
