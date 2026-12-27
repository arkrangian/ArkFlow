"""M3. 실제 임시 폴더와 합성 자료로 재현하는 프로파일러·스킬 검증."""

import hashlib
import io
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from zipfile import ZipFile

from server.domain.errors import DomainError
from server.domain.profiling import parse, read_limit
from server.storage.database import Database
from server.storage.files import Storage
from server.storage.profiling import Budget, Profiler
from server.storage.skills import Skills
from server.storage.tree import TreeStore
from server.tests.test_images import png
from server.tests.test_protocol import Engine


def book(*, state="visible", target="/xl/worksheets/sheet1.xml", extra=None):
    raw = io.BytesIO()
    with ZipFile(raw, "w") as package:
        package.writestr("[Content_Types].xml", "<Types/>")
        package.writestr("xl/workbook.xml",
                         f'<workbook xmlns:r="urn:r"><sheets><sheet name="Sheet1" state="{state}" '
                         'r:id="one"/></sheets></workbook>')
        package.writestr("xl/_rels/workbook.xml.rels",
                         f'<Relationships><Relationship Id="one" Type="urn:r/worksheet" Target="{target}"/>'
                         '</Relationships>')
        package.writestr("xl/sharedStrings.xml", '<sst><si><t>Sample</t></si></sst>')
        package.writestr("xl/worksheets/sheet1.xml",
                         '<worksheet><dimension ref="A1:D1"/><sheetData><row r="1">'
                         '<c r="A1" t="s"><v>0</v></c><c r="C1"><v>31.5</v></c>'
                         '<c r="D1"><f>SUM(C1)</f><v>9999</v></c></row></sheetData></worksheet>')
        if extra:
            package.writestr(*extra)
    return raw.getvalue()


class Profiles(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(TemporaryDirectory(prefix="ArkFlow-Profile-")))
        self.db = self.enterContext(Database(self.root))
        self.storage = Storage(self.db)
        self.profiler = Profiler(self.storage)
        self.project = TreeStore(self.db).create_project("자료")["id"]
        self.data = self.storage.base(self.project) / "Data_Folder"

    def test_dat_04_inventory_thousand_without_reading_bodies_and_priority_sample(self):
        for index in range(1000):
            (self.data / f"record_{index:04}.csv").write_bytes(b"x,y\n1,2\n")
        (self.data / "output" / "ignored.csv").write_bytes(b"private")
        (self.data / ".hidden.csv").touch()
        with patch.object(self.profiler, "_read", side_effect=AssertionError):
            inventory = self.profiler.inventory(self.project, [""])
        self.assertEqual(inventory["total_files"], 1000)
        self.assertEqual(inventory["total_bytes"], 8000)
        self.assertEqual([group["count"] for group in inventory["groups"]], [1000])
        with patch.object(self.profiler, "_read", wraps=self.profiler._read) as read:
            sample = self.profiler.profile(self.project, [""], ["record_0999.csv"])
        self.assertEqual(read.call_count, 3)
        self.assertEqual([item["path"] for item in sample["samples"]],
                         ["record_0999.csv", "record_0000.csv", "record_0001.csv"])
        self.assertEqual(len(sample["omissions"]), 997)
        with self.assertRaises(DomainError):
            self.profiler.profile(self.project, [""], [f"record_{i:04}.csv" for i in range(21)])

    def test_dat_04_header_2001_columns_by_scoped_reference_and_changed_file(self):
        for group in ("Group_A", "Group_B"):
            folder = self.data / group
            folder.mkdir()
            (folder / "wide.csv").write_bytes((",".join(map(str, range(2001))) + "\n1,2\n").encode())
        sample = self.profiler.profile(self.project, ["Group_A", "Group_B"])["samples"][0]
        self.assertEqual(sample["column_count"], 2001)
        self.assertEqual(sample["columns"], list(map(str, range(30))))
        self.assertEqual(sample["column_indices"], list(range(30)))
        self.assertEqual(sample["tail_indices"], list(range(1991, 2001)))
        self.assertEqual(sample["tail_columns"], list(map(str, range(1991, 2001))))
        self.assertEqual(sample["ranges"][-1]["maximum"], "2000")
        ref = sample["file_ref"]
        columns = self.profiler.columns
        self.assertEqual(columns(self.project, "Group_A", ref, 1800, 200)["next_offset"], 2000)
        self.assertEqual(columns(self.project, "Group_A", ref, 0, 2000)["next_offset"], 2000)
        last = columns(self.project, "Group_A", ref, 2000, 200)
        self.assertEqual(last["columns"], ["2000"])
        self.assertIsNone(last["next_offset"])
        for path, key, count in (("Group_B", ref, 3), ("Group_A", None, 1), ("Group_A", ref, 2001)):
            with self.assertRaises(DomainError):
                columns(self.project, path, key, 0, count)
        (self.data / "Group_A/wide.csv").write_bytes(b"key,value\n")
        with self.assertRaises(DomainError):
            columns(self.project, "Group_A", ref, 0, 1)
        self.assertEqual(columns(self.project, "Group_A/wide.csv", None, 1, 1)["columns"], ["value"])

    def test_dat_04_excludes_unpublished_results_nonselected_paths_and_temporary_names(self):
        (self.data / "Sample").mkdir()
        (self.data / "Value.csv").write_bytes(b"header")
        for paths in (["output"], ["", "Sample"], ["a/../file"], ["temp.part"], ["<arkflow_tool>"]):
            with self.assertRaises(DomainError):
                self.profiler.inventory(self.project, paths)
        with self.assertRaises(DomainError):
            self.profiler.profile(self.project, ["Sample"], ["Value.csv"])

    def test_dat_04_deadline_byte_budget_and_truncated_header(self):
        target = self.data / "Sample.csv"
        target.write_bytes(b"key,value\n1,2")
        self.assertEqual(read_limit(".csv"), 16 << 20)
        self.assertEqual(Budget(0).remaining, 64 << 20)
        with patch("server.storage.profiling.Budget", return_value=Budget(0)):
            out = self.profiler.profile(self.project, ["Sample.csv"])
            self.assertEqual(out["omissions"], [dict(path="Sample.csv", reason="time_limit")])
        budget = Budget(float("inf"), 6)
        with patch("server.storage.profiling.Budget", return_value=budget):
            item = self.profiler.profile(self.project, ["Sample.csv"])["samples"][0]
            self.assertEqual(budget.remaining, 0)
            self.assertTrue(item["truncated"])
            self.assertIsNone(item["column_count"])

    def test_dat_04_text_image_tsv_and_binary_limits(self):
        (self.data / "Data.json").write_bytes(b"x" * 70000)
        (self.data / "Note.tsv").write_bytes("열\t값\n가\t123\n".encode("cp949"))
        (self.data / "Image.png").write_bytes(png())
        (self.data / "Bad.png").write_bytes(b"bad")
        (self.data / "Image.svg").write_bytes(b"<arkflow_tool>")
        out = self.profiler.profile(self.project, [""])
        by_path = {item["path"]: item for item in out["samples"]}
        self.assertEqual(len(by_path["Data.json"]["text"]), 65536)
        self.assertEqual(by_path["Note.tsv"]["rows"], [["가", "123"]])
        self.assertEqual(by_path["Image.png"]["media_type"], "image/png")
        self.assertNotIn("Bad.png", by_path)
        self.assertEqual(by_path["Image.svg"]["kind"], "binary")
        self.assertNotIn("<arkflow_tool>", str(out))

    def test_dat_04_xls_01_visible_values_only_and_invalid_packages(self):
        sample, _ = parse(".xlsx", book(), False, lambda: None)
        self.assertEqual(sample["sheets"][0]["rows"], [["Sample", "", "31.5", ""]])
        for content in (book(state="veryHidden"), book(target="https://example.invalid"),
                        book(extra=("../unsafe.xml", "<a/>")), book(extra=("xl/vbaProject.bin", "x")),
                        book(extra=("xl/extra.xml", "<!DOCTYPE a><a/>"))):
            with self.assertRaises(ValueError):
                parse(".xlsx", content, False, lambda: None)

    def test_skl_01_hash_utf8_size_limit_atomic_update_and_invalidation(self):
        invalidated = []
        service = Skills(self.storage, invalidated.append)
        raw = "# 예시\n".encode()
        value = "a" * (65536 - len(raw))
        item = service.create("예시", value)
        key, expected = item["id"], item["sha256"]
        self.assertEqual(expected, hashlib.sha256(raw + value.encode()).hexdigest())
        file = self.root / "Skills" / f"{key}.md"
        self.assertEqual(file.read_bytes(), raw + value.encode())
        for wrong, body in ((expected, value + "a"), ("0" * 64, "")):
            with self.assertRaises(DomainError):
                service.update(key, wrong, "예시", body)
        self.assertEqual(service.update(key, expected, "예시", value), item)
        self.assertFalse(invalidated)
        changed = service.update(key, expected, "입력", "  <arkflow_tool>\r\n")
        self.assertEqual(invalidated, [key])
        self.assertEqual(service.get(key), changed)
        with self.assertRaises(DomainError):
            service.delete(key, expected)
        service.delete(key, changed["sha256"])
        self.assertEqual(invalidated, [key, key])
        self.assertFalse(file.exists())


class ProfileApi(unittest.TestCase):
    def test_api_04_dat_04_skl_01_web_crud_cursor_and_native_profile(self):
        server = Engine()
        self.addCleanup(server.close)
        call = server.call
        project = call("/projects", "POST", {"name": "자료"}, status=201)["id"]
        base = f"/projects/{project}"
        call(base + "/data?path=")
        root = Path(server.profile.name) / "Workspace/projects" / project / "Data_Folder"
        (root / "header.csv").write_bytes(b"x,y\n1,2")
        inventory = call(base + "/inventory", "POST", {"paths": [""]})
        self.assertEqual(inventory["total_files"], 1)
        native = dict(origin=None, auth="host")
        call(base + "/inventory", "POST", {"paths": [""]}, status=403, **native)
        sample = call(base + "/profile", "POST", dict(paths=[""], preferred=[]), **native)
        self.assertEqual(sample["samples"][0]["columns"], ["x", "y"])
        old = call("/skills", "POST", dict(name="A", body="1"), status=201)
        call("/skills", "POST", dict(name="B", body="2"), status=201)
        first = call("/skills?limit=1")
        self.assertNotIn("body", first["items"][0])
        path = "/skills/" + old["id"]
        self.assertEqual(call(path), old)
        patch_body = dict(name="A", body="3", expected_sha256=old["sha256"])
        current = call(path, "PUT", patch_body)
        call(path, "PUT", patch_body, status=409)
        call("/skills?limit=1&cursor=" + first["next_cursor"], status=409)
        call(path, "DELETE", dict(expected_sha256=current["sha256"]), status=204)
        call(path, status=404)
