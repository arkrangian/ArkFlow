"""설치 전 백업은 합성 DB와 전용 임시 경로만 사용한다."""

import hashlib
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import _winapi

from server.backup import backup_existing
from server.domain.errors import DomainError
from server.storage import quota
from server.storage.database import Database, StorageError


class BackupTests(unittest.TestCase):
    def setUp(self):
        self.base = Path(self.enterContext(TemporaryDirectory(prefix="ArkFlow-Backup-")))
        self.root = self.base / "한글 저장 위치"
        self.root.mkdir()
        self.workspace = self.root / "Workspace"
        self.source = self.workspace / "arkflow.sqlite3"
        self.copies = self.workspace / "backups"

    def run_helper(self):
        return subprocess.run([sys.executable, "-I", "-B", "-m", "server.backup",
                               "--data-root", str(self.root)], capture_output=True, timeout=20)

    def test_pkg_02_headless_verified_copy_and_no_initialization(self):
        self.assertNotEqual(self.run_helper().returncode, 0)
        self.assertFalse(self.workspace.exists())
        with Database(self.root) as db:
            db.write(lambda c: c.execute("INSERT INTO projects VALUES('p','A','a',1,1,1,NULL)"))
        original = self.source.read_bytes()
        result = self.run_helper()
        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, b"BACKUP_OK\n", b""))
        self.assertEqual(original, self.source.read_bytes())
        self.assertFalse((self.root / "Settings").exists())
        copy, = self.copies.glob("*.sqlite3")
        record = json.loads(copy.with_suffix(".sqlite3.json").read_bytes())
        self.assertEqual(record["rows"]["projects"], 1)
        self.assertEqual(record["sha256"], hashlib.sha256(copy.read_bytes()).hexdigest())
        self.assertEqual(record["schema_version"], 2)
        self.assertFalse(list(self.copies.glob("*.partial")))

    def test_pkg_02_busy_corrupt_and_newer_database_stop_replacement(self):
        with Database(self.root) as db:
            with self.assertRaises(OSError):
                backup_existing(self.root)
            db.write(lambda c: c.execute("PRAGMA user_version=3"))
        original = self.source.read_bytes()
        with self.assertRaises(StorageError):
            backup_existing(self.root)
        self.assertEqual(original, self.source.read_bytes())
        for data in (b"", b"damaged"):
            self.source.write_bytes(data)
            result = self.run_helper()
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse(result.stdout)
            self.assertNotIn(str(self.root).encode(), result.stderr)
            self.assertEqual(data, self.source.read_bytes())
        self.assertFalse(self.copies.exists())

    def test_pkg_02_disk_space_quota_and_pending_recovery_stop_replacement(self):
        with Database(self.root):
            pass
        original = self.source.read_bytes()
        with patch.object(quota.shutil, "disk_usage", return_value=SimpleNamespace(free=quota.MIN_FREE)):
            with self.assertRaises(DomainError) as error:
                backup_existing(self.root)
            self.assertEqual(error.exception.code, "QUOTA_EXCEEDED")
        settings = self.root / "Settings" / "storage.json"
        settings.parent.mkdir()
        settings.write_bytes(quota._settings(1, 1))
        with self.assertRaises(DomainError) as error:
            backup_existing(self.root)
        self.assertEqual(error.exception.code, "QUOTA_EXCEEDED")
        settings.write_bytes(quota._settings(2, quota.DEFAULT_LIMIT))
        (self.workspace / ".recovery-pending").touch()
        with self.assertRaises(StorageError):
            backup_existing(self.root)
        self.assertEqual(original, self.source.read_bytes())
        self.assertFalse(self.copies.exists())

    def test_pkg_02_unreadable_usage_never_counts_as_empty(self):
        with Database(self.root):
            pass
        lstat = Path.lstat

        def probe(path):
            if path == self.root / "Skills":
                raise PermissionError
            return lstat(path)

        with patch.object(Path, "lstat", probe), self.assertRaises(PermissionError):
            backup_existing(self.root)
        self.assertFalse(self.copies.exists())

    def test_pkg_02_junction_and_hardlink_never_followed(self):
        with Database(self.root):
            pass
        outside = self.base / "other"
        outside.mkdir()
        _winapi.CreateJunction(str(outside), str(self.copies))
        try:
            with self.assertRaises(DomainError):
                backup_existing(self.root)
            self.assertFalse(list(outside.iterdir()))
        finally:
            self.copies.rmdir()
        os.link(self.source, outside / "linked")
        with self.assertRaises(DomainError):
            backup_existing(self.root)
        self.assertFalse(self.copies.exists())

    def test_pkg_02_includes_committed_wal_after_process_exit(self):
        child = """
import os, sys
from pathlib import Path
from server.storage.database import Database
db = Database(Path(sys.argv[1]))
db.write(lambda c: c.execute("INSERT INTO projects VALUES('p','A','a',1,1,1,NULL)"))
os._exit(17)
"""
        result = subprocess.run([sys.executable, "-I", "-B", "-c", child, str(self.root)],
                                capture_output=True, timeout=10)
        self.assertEqual(result.returncode, 17)
        self.assertGreater((self.workspace / "arkflow.sqlite3-wal").stat().st_size, 0)
        copy = backup_existing(self.root)
        db = sqlite3.connect(copy)
        try:
            self.assertEqual(db.execute("SELECT name FROM projects").fetchall(), [("A",)])
        finally:
            db.close()
