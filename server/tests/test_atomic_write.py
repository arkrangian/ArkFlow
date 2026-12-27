"""DAT-01. 실제 NTFS 공유 위반과 권한 오류를 구별한다."""

from contextlib import contextmanager
import ctypes
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch

from server.domain.errors import DomainError
from server.storage import ntfs
from server.storage.database import Database
from server.storage.files import Storage


class AtomicWriteTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))

    def test_dat_01_first_start_temporary_reader_releases_settings(self):
        actual = ntfs.pin
        attempts, timers = [], []

        @contextmanager
        def hold(path, **options):
            if path.suffix == ".part" and path.parent.name == "Settings" and options.get("mutation"):
                attempts.append(path.name)
                if len(attempts) == 1:
                    reader = path.open("rb")
                    timer = threading.Timer(0.060, reader.close)
                    timers.append(timer)
                    timer.start()
            with actual(path, **options) as value:
                yield value

        with Database(self.root) as db, patch.object(ntfs, "pin", hold):
            try:
                storage = Storage(db)
            finally:
                for timer in timers:
                    timer.join()
            self.assertEqual(storage.usage()["limit_bytes"], 30_000_000_000)
        self.assertGreaterEqual(len(attempts), 2)
        self.assertEqual(len(set(attempts)), 1)
        self.assertEqual([p.name for p in (self.root / "Settings").iterdir()], ["storage.json"])

    def test_dat_01_retry_only_for_sharing_violation_and_bounded(self):
        for code, expected in ((32, 6), (5, 1)):
            destination = self.root / str(code)
            with patch.object(ntfs, "pin", side_effect=ctypes.WinError(code)) as opening:
                with patch.object(ntfs.time, "sleep") as sleep, self.assertRaises(OSError) as raised:
                    ntfs.atomic_write(destination, b"data")
            self.assertEqual(raised.exception.winerror, code)
            self.assertEqual(opening.call_count, expected)
            self.assertEqual(sleep.call_count, expected - 1)
            self.assertFalse(destination.exists())

    def test_dat_01_replaced_temp_file_is_not_published(self):
        destination = self.root / "note"
        actual = ntfs.pin

        @contextmanager
        def swap(path, **options):
            path.rename(self.root / "original")
            path.write_bytes(b"fake")
            with actual(path, **options) as value:
                yield value

        with patch.object(ntfs, "pin", swap), self.assertRaises(DomainError):
            ntfs.atomic_write(destination, b"data")
        self.assertFalse(destination.exists())
        self.assertEqual((self.root / "original").read_bytes(), b"data")
