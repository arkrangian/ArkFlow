"""DAT-04 · INP-01 · 합성 파일의 조회 범위, 원본 인덱스와 판독 한도를 검증한다."""
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from uuid import uuid4

from server.domain.errors import DomainError
from server.storage.database import Database
from server.storage.files import Storage
from server.storage.journal import Journal, digest
from server.storage.profiling import Profiler
from server.storage.tree import TreeStore


class ProfileQueries(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(TemporaryDirectory(prefix="ArkFlow-Read-")))
        db = self.enterContext(Database(root))
        self.storage = Storage(db)
        self.profiler = Profiler(self.storage)
        self.project = TreeStore(db).create_project("자료")["id"]
        self.data = self.storage.base(self.project) / "Data_Folder"

    def query(self, target, name, **meta):
        return self.profiler.query(self.project, target, name, meta)

    def test_inp_01_dat_04_list_relative_globs_and_cross_folder_reference(self):
        for group in ("First", "Second"):
            folder = self.data / group / "Folder"
            folder.mkdir(parents=True)
            for file in ("A1.csv", "a2.CSV", "B[1].csv", ".ignore.csv", "test.bin"):
                (folder / file).write_bytes(b"x,y\n1,2\n")
        target = dict(kind="folder", path="First")
        with patch.object(self.profiler, "_prefix", side_effect=AssertionError):
            first = self.query(target, "list_files", pattern="*a?.CSV", offset=0, limit=1)
            second = self.query(target, "list_files", pattern="*a?.CSV", offset=first["next_offset"], limit=1)
            brackets = self.query(target, "list_files", pattern="*/B[1]*", offset=0, limit=2000)
            hostile = self.query(target, "list_files", pattern="*?" * 50 + ".*(a+)+$", offset=0, limit=2)
        self.assertEqual(first["matched_count"], 2)
        self.assertEqual(set(first["files"][0]), {"path", "file_ref", "size_bytes", "extension"})
        self.assertEqual(first["files"][0]["path"], "Folder/A1.csv")
        self.assertTrue(first["has_more"])
        self.assertEqual(second["files"][0]["path"], "Folder/a2.CSV")
        self.assertEqual(second["files"][0]["extension"], ".csv")
        self.assertFalse(second["has_more"])
        self.assertIsNone(second["next_offset"])
        self.assertEqual(brackets["files"][0]["path"], "Folder/B[1].csv")
        self.assertFalse(hostile["files"])
        ref = first["files"][0]["file_ref"]
        self.assertEqual(self.query(target, "read_columns", file_ref=ref, offset=1, limit=1)["columns"], ["y"])
        for invalid, key in ((target, None), (dict(target, path="Second"), ref)):
            with self.assertRaises(DomainError) as denied:
                self.query(invalid, "read_csv_slice", file_ref=key, row_offset=0, row_limit=1)
            self.assertEqual(denied.exception.code, "SCOPE_DENIED")

    def test_dat_04_filtered_original_indices_duplicate_headers_and_mixed_selection(self):
        (self.data / "Input.csv").write_bytes(
            "\n형식=합성\n\n#순번|값|값||0\n1|가|나|다|라\n2|마|바|사|아\n3|자|차\n".encode("cp949"))
        target = dict(kind="file", path="Input.csv")
        page = self.query(target, "read_columns", pattern="값", offset=1, limit=1)
        self.assertEqual(page["column_count"], 5)
        self.assertEqual(page["columns"], ["값"])
        self.assertEqual(page["column_indices"], [2])
        self.assertEqual(page["matched_count"], 2)
        self.assertEqual(page["header_row_index"], 3)
        self.assertEqual(page["data_start_row"], 4)
        self.assertEqual(page["encoding"], "cp949")
        self.assertIsNone(page["next_offset"])
        refs = [2, "0", 3, "#순번"]
        first = self.query(target, "read_csv_slice", row_offset=0, row_limit=1, columns=refs)
        self.assertEqual(first["columns"], ["값", "0", "", "#순번"])
        self.assertEqual(first["column_indices"], [2, 4, 3, 0])
        self.assertEqual(first["rows"], [["나", "라", "다", "1"]])
        self.assertEqual(first["next_offset"], 1)
        last = self.query(target, "read_csv_slice", row_offset=first["next_offset"], row_limit=50, columns=refs)
        self.assertEqual(last["rows"], [["바", "아", "사", "2"], ["차", None, None, "3"]])
        self.assertFalse(last["has_more"])
        self.assertFalse(last["scan_limit_reached"])
        for invalid in (["값"], ["누락"], [5], [-1], [True], [4, "0"], list(range(21)), []):
            with self.subTest(invalid=invalid), self.assertRaises(DomainError):
                self.query(target, "read_csv_slice", columns=invalid, row_offset=0, row_limit=1)

    def test_dat_04_short_pages_and_multiline_records(self):
        source = self.data / "file.tsv"
        source.write_bytes(('A\tB\n1\t"abc\ndef"\n2\t"ghi"\n').encode("utf-16"))
        target = dict(kind="file", path=source.name)
        result = self.query(target, "read_csv_slice", row_offset=0, row_limit=1)
        self.assertEqual(result["rows"], [["1", "abc\ndef"]])
        self.assertEqual(result["next_offset"], 1)
        page = self.query(target, "read_csv_slice", row_offset=1, row_limit=1)
        self.assertEqual(page["rows"], [["2", "ghi"]])
        self.assertFalse(page["has_more"])
        self.assertIsNone(page["truncated_reason"])
        with self.assertRaises(DomainError):
            self.query(target, "read_csv_slice", row_offset=0, row_limit=51)
        with self.assertRaises(DomainError):
            self.query(target, "read_columns", offset=0, limit=1, pattern="*" * 129)

    def test_dat_04_large_published_output_full_hash_and_scan_limit(self):
        job = Journal(self.storage, self.project, str(uuid4()))
        job.begin(dict(proposal_id=str(uuid4())), "a" * 64, b"[]")
        folder = job.stage / "output"
        folder.mkdir()
        with (folder / "large.csv").open("wb") as stream:
            stream.write(b"index,value\n")
            for i in range(4096):
                stream.write((str(i) + ",").encode().ljust(4095, b"x") + b"\n")
        job.publish(self.storage.outputs(folder))
        job.write("success")
        self.assertTrue(job.cleanup())
        target = dict(kind="result", path="output/" + job.execution_id)
        sample, = self.profiler.profile(self.project, [target["path"]])["samples"]
        self.assertGreater(sample["size_bytes"], 16 << 20)
        self.assertEqual(sample["columns"], ["index", "value"])
        self.assertTrue(sample["truncated"])
        ref = sample["file_ref"]
        limited = self.query(target, "read_csv_slice", file_ref=ref, columns=["index"], row_offset=4094, row_limit=3)
        self.assertEqual(limited["rows"], [["4094"]])
        self.assertTrue(limited["scan_limit_reached"])
        self.assertTrue(limited["has_more"])
        self.assertIsNone(limited["next_offset"])
        self.assertEqual(limited["truncated_reason"], "scan_limit")
        # 표본과 파일 길이는 그대로 두고 16 MiB 뒤 한 바이트만 바꾼다.
        with (job.output / "large.csv").open("r+b") as stream:
            stream.seek(-2, 2)
            stream.write(b"y")
        current, = self.query(target, "list_files", offset=0, limit=1)["files"]
        with self.assertRaises(DomainError) as error:
            self.query(target, "read_columns", file_ref=current["file_ref"], offset=0, limit=2)
        self.assertEqual(error.exception.code, "VERSION_CONFLICT")
        with self.assertRaises(DomainError):
            self.profiler.profile(self.project, [target["path"]])

    def test_inp_01_virtual_folder_excludes_siblings_and_checks_approved_hash(self):
        folder = self.data / "Source"
        folder.mkdir()
        raw = b"index,value\n1,20\n"
        path = folder / "chosen.csv"
        path.write_bytes(raw)
        (folder / "unselected.csv").write_bytes(b"unused")
        target = dict(kind="result", view_id=str(uuid4()), path="selected_source", label="selected_source",
                      files=[dict(relative_path="P01.csv", source_path="Source/chosen.csv",
                                  size_bytes=len(raw), sha256=digest(raw)),
                             dict(relative_path="manifest.json", source_path="manifest.json")])
        row, = self.query(target, "list_files", offset=0, limit=2000)["files"]
        self.assertEqual(row["path"], "P01.csv")
        page = self.query(target, "read_csv_slice", file_ref=row["file_ref"], row_offset=0, row_limit=50)
        self.assertEqual(page["rows"], [["1", "20"]])
        self.assertEqual(page["path"], "P01.csv")
        self.assertEqual(self.profiler.view_profile(self.project, target)[0]["file_ref"], row["file_ref"])
        path.write_bytes(raw.replace(b"20", b"30"))
        with self.assertRaises(DomainError):
            self.query(target, "read_csv_slice", file_ref=row["file_ref"], row_offset=0, row_limit=50)
