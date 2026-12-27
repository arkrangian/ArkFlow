"""DAT-01/04 · XLS-01. 합성 원본과 원장을 사용해 실제 호스트 파이프 경계를 검사한다."""

import _winapi
from io import BytesIO
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from uuid import uuid4
from xml.etree import ElementTree
from zipfile import ZipFile

from server.domain.documents import body_json
from server.storage import ntfs
from server.storage.journal import digest, encode
from server.tools import csv_export


def uid():
    return str(uuid4())


TEXT_PATH = "C" + ":" + r"\sample\a.csv"
SAMPLE = ("종류: 합성\n값=2\n\n시료,이름,수치,문자,경로\n"
          f"0012,가나다,-3.14,=1+1,{TEXT_PATH}\n"
          '0007,"안녕,\n세계",1.5e-3,@값,<가>&나\n').encode("cp949")


class CsvExportTests(unittest.TestCase):
    def setUp(self):
        profile = tempfile.TemporaryDirectory(prefix="csv-export-")
        self.addCleanup(profile.cleanup)
        self.root = Path(profile.name)
        self.project = uid()
        base = self.root / "Workspace/projects" / self.project
        self.data = base / "Data_Folder"
        self.records = base / ".internal/executions"
        self.data.mkdir(parents=True)
        self.records.mkdir(parents=True)

    def source(self, name, raw=SAMPLE):
        path = self.data / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(raw)
        with ntfs.pin(path) as (_, stamp):
            return dict(project_id=self.project, path=name, entry_version=stamp.version, format="sheet")

    def invoke(self, request, error=None):
        process = subprocess.run([sys.executable, "-I", "-B", "-m", "server.tools.csv_export",
                                  "--data-root", str(self.root)], input=encode(request),
                                 capture_output=True, timeout=20)
        if error:
            self.assertNotEqual(process.returncode, 0)
            self.assertEqual(process.stderr, error.encode() + b"\n")
        else:
            self.assertEqual(process.returncode, 0, process.stderr)
            self.assertEqual(process.stderr, b"")
        return process.stdout

    def sheet(self, request):
        result = json.loads(self.invoke(request))
        self.assertEqual(set(result), {"body", "warnings"})
        self.assertEqual(json.loads(body_json("sheet", result["body"])), result["body"])
        self.assertEqual(result["body"]["attachment_ids"], [])
        book = result["body"]["workbook"]
        self.assertEqual(book["sheetOrder"], ["s1"])
        return book["sheets"]["s1"], result["warnings"]

    def test_dat_04_sheet_cp949_preamble_numbers_and_formula_like_text(self):
        request = self.source("결과/일반.csv")
        sheet, warnings = self.sheet(request)
        self.assertEqual(sheet["name"], "일반")
        self.assertTrue(any("3줄" in msg for msg in warnings))
        cells = sheet["cellData"]
        self.assertEqual(cells["0"]["0"]["v"], "시료")
        self.assertEqual(cells["1"], {
            "0": {"t": 1, "v": "0012"}, "1": {"t": 1, "v": "가나다"}, "2": {"t": 2, "v": -3.14},
            "3": {"t": 1, "v": "=1+1"}, "4": {"t": 1, "v": TEXT_PATH},
        })
        self.assertEqual(cells["2"]["1"]["v"], "안녕,\n세계")
        self.assertEqual(cells["2"]["2"], {"t": 2, "v": 0.0015})
        self.assertEqual((self.data / request["path"]).read_bytes(), SAMPLE)

    def test_xls_01_actual_stdout_pipe_inline_strings_and_safe_names(self):
        request = self.source("['" + "나" * 30 + "😀].CSV")
        with ZipFile(BytesIO(self.invoke(dict(request, format="xlsx")))) as book:
            self.assertIsNone(book.testzip())
            self.assertEqual(set(book.namelist()), {"xl/workbook.xml", "xl/worksheets/sheet1.xml",
                             "xl/_rels/workbook.xml.rels", "_rels/.rels", "[Content_Types].xml"})
            for member in book.namelist():
                tree = ElementTree.fromstring(book.read(member))
                for elem in tree.iter():
                    self.assertNotIn(elem.tag.split("}")[-1], ("f", "definedName", "externalReference"))
                    self.assertNotEqual(elem.get("TargetMode"), "External")
                if member == "xl/workbook.xml":
                    self.assertEqual(tree.find(".//{*}sheet").get("name"), "나" * 30)
                if member == "xl/worksheets/sheet1.xml":
                    cells = {node.get("r"): node for node in tree.findall(".//{*}c")}
            self.assertEqual(float(cells["C2"].find("{*}v").text), -3.14)
            for key, value in {"A2": "0012", "B2": "가나다", "D2": "=1+1", "E2": TEXT_PATH,
                               "B3": "안녕,\n세계", "E3": "<가>&나"}.items():
                self.assertEqual(cells[key].get("t"), "inlineStr")
                self.assertEqual(cells[key].find("{*}is/{*}t").text, value)

    def test_dat_04_utf16_tsv_only_finite_strict_decimal_is_a_number(self):
        strings = ["+1", "-미정", "@값", "=2*3", "01", "1.", ".7", "3e999", "NaN", "1 ", " 2", "١"]
        numbers = ["0", "-3.14", "1.5E-3", "-0", "4e+2"]
        raw = ("\t".join(["열"] * (len(strings) + len(numbers))) + "\n" + "\t".join(strings + numbers))
        sheet, _ = self.sheet(self.source("검사.tsv", raw.encode("utf-16")))
        row = sheet["cellData"]["1"]
        for i, s in enumerate(strings):
            self.assertEqual(row[str(i)], {"v": s, "t": 1})
        for i, n in enumerate(numbers, len(strings)):
            self.assertEqual(row[str(i)], {"v": float(n), "t": 2})

    def test_dat_01_entry_version_traversal_parent_pin_junction_hardlink(self):
        request = self.source("자료/표.csv")
        path = self.data / request["path"]
        with csv_export._verified(self.root, request):
            with self.assertRaises(OSError):
                path.parent.rename(self.data / "다른이름")
            with self.assertRaises(OSError):
                path.write_bytes(b"blocked")
        path.write_bytes(b"a,b\n1,2\n")
        self.invoke(request, "VERSION_CONFLICT")
        for name in ("../표.csv", "자료\\표.csv", "자료/./표.csv"):
            self.invoke(dict(request, path=name), "INVALID_OUTPUT")
        alias = self.data / "별칭"
        _winapi.CreateJunction(str(path.parent), str(alias))
        try:
            self.invoke(dict(request, path="별칭/표.csv"), "INVALID_OUTPUT")
        finally:
            alias.rmdir()
        os.link(path, self.data / "연결.csv")
        self.invoke(request, "INVALID_OUTPUT")

    def test_dat_01_single_receipt_rejects_pending_tamper_and_missing_keys(self):
        eid = uid()
        request = self.source(f"output/{eid}/하위/결과.csv")
        folder = self.records / eid
        folder.mkdir()
        outputs = encode([dict(path="하위/결과.csv", size_bytes=len(SAMPLE), sha256=digest(SAMPLE))])
        record = folder / "state.json"
        state = dict(state="success", project_id=self.project, execution_id=eid, consumed_at=1,
                     proposal_id=uid(), code_sha256="a"*64, outputs_sha256=digest(outputs))
        (folder / "outputs.json").write_bytes(outputs)
        record.write_bytes(encode(state))
        self.sheet(request)
        self.assertTrue(self.invoke(dict(request, format="xlsx")).startswith(b"PK"))
        for change in (dict(state="publishing"), dict(project_id=uid()), dict(outputs_sha256="b"*64)):
            record.write_bytes(encode(dict(state, **change)))
            self.assertEqual(self.invoke(request, "INVALID_OUTPUT"), b"")
        record.write_bytes(encode({k: v for k, v in state.items() if k != "outputs_sha256"}))
        self.invoke(request, "INVALID_OUTPUT")
        record.write_bytes(encode(state))
        changed = self.source(request["path"], SAMPLE.replace(b"0012", b"0013"))
        self.invoke(changed, "INVALID_OUTPUT")

    def test_bat_02_only_confirmed_batch_items_and_resumed_approval(self):
        bid, eid, resumed = uid(), uid(), uid()
        keys = dict(batch_id=bid, project_id=self.project, tool_id="convert", config_sha256="a"*64,
                    manifest_sha256="b"*64, selection_sha256="c"*64, source_execution_id=uid())
        folder = self.records / bid
        folder.mkdir()
        (folder / "request.json").write_bytes(encode(dict(keys, first_execution_id=eid, skill_sha256=None)))
        items = []
        for index, attempt in enumerate((eid, resumed)):
            state = dict(keys, execution_id=attempt, proposal_id=uid(), consumed_at=1, state="failed")
            (self.records / attempt).mkdir()
            marker = self.records / attempt / "state.json"
            marker.write_bytes(encode(state))
            items.append(dict(execution_id=attempt, proposal_id=state["proposal_id"], pair_id=f"P{index}",
                              child_execution_id=uid(), state="success", sha256=digest(SAMPLE), size_bytes=len(SAMPLE)))
        items.append(dict(pair_id="P2", state="failed"))
        batch = folder / "batch.json"
        batch.write_bytes(encode(dict(keys, items=items)))
        request = self.source(f"output/{bid}/P1/result.csv")
        self.sheet(request)
        self.assertTrue(self.invoke(dict(request, format="xlsx")).startswith(b"PK"))
        self.invoke(self.source(f"output/{bid}/P2/result.csv"), "INVALID_OUTPUT")
        for patch in (dict(skill_sha256="d"*64), dict(config_sha256="e"*64), dict(proposal_id=uid())):
            marker.write_bytes(encode(dict(state, **patch)))
            self.invoke(request, "INVALID_OUTPUT")
        marker.write_bytes(encode(state))
        items[1]["sha256"] = "0"*64
        batch.write_bytes(encode(dict(keys, items=items)))
        self.invoke(request, "INVALID_OUTPUT")

    def test_dat_04_file_columns_text_body_and_cell_limits(self):
        for fmt, mib in (("sheet", 16), ("xlsx", 64)):
            path = self.data / "size.csv"
            with path.open("wb") as stream:
                stream.truncate((mib << 20) + 1)
            with ntfs.pin(path) as (_, stamp):
                request = dict(project_id=self.project, path=path.name, entry_version=stamp.version, format=fmt)
            self.invoke(request, "TOO_LARGE")
        self.invoke(self.source("wide.csv", b"x,"*16384 + b"x"), "TOO_LARGE")
        self.invoke(self.source("counts.csv", (b"x,"*999 + b"x\n")*201), "TOO_LARGE")
        oversized = self.source("encoded.csv", b"value\n" + (b"\\"*32015+b"\n")*524)
        self.assertEqual(self.invoke(oversized, "TOO_LARGE"), b"")
        self.invoke(dict(self.source("ok.csv", b"x\n" + b"a"*32767), format="xlsx"))
        self.invoke(dict(self.source("long.csv", b"x\n" + b"a"*32768), format="xlsx"), "TOO_LARGE")
        for raw in (b"", b"MZhello", b"key,value\n1,\"cut", b"key,value\n2,bad\x00"):
            self.invoke(self.source("invalid.csv", raw), "INVALID_CSV")
