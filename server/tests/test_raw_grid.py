"""TBL-01~04 · INP-02. 닫힌 사각형의 값·표시 형식과 이전 표의 보존을 확인한다."""

import unittest
from unittest.mock import patch
from uuid import uuid4

from server.domain.documents import definition as saved_definition, encode
from server.domain.errors import DomainError
from server.domain.tables.extract import extract
from server.domain.tables.geometry import Box, TableProblem, sheet_prefix, validate_ranges

from .test_protocol import Engine
from .test_tables import definition, merge, workbook


def raw(book, area, **spec):
    table = dict(definition(area, "raw_grid", **spec), id="t1")
    return extract(book, table, Box.parse(area), "d1", 7)


class RawGridTests(unittest.TestCase):
    def test_tbl_01_single_cell_single_row_and_columns(self):
        result = raw(workbook([[0]]), "A1:A1")
        self.assertEqual(result, {
            "schema": 2, "table_id": "t1", "document_id": "d1", "version": 7, "sheet_id": "s1",
            "sheet_name": "Sheet1", "layout_type": "raw_grid", "range_a1": "A1:A1", "name": "평가",
            "note": None, "cols": ["A"], "merges": [], "rows": [{"r": 1, "v": [0]}],
        })
        self.assertIs(type(result["rows"][0]["v"][0]), int)
        book = workbook([[None] * 25 + ["행", 2, 3]])
        result = raw(book, "Z1:AB1")
        self.assertEqual(result["cols"], ["Z", "AA", "AB"])
        self.assertEqual(result["rows"], [{"r": 1, "v": ["행", 2, 3]}])
        self.assertEqual(raw(workbook([]), "XFD1048576:XFD1048576")["rows"], [])

    def test_tbl_01_reject_legacy_settings_even_on_review(self):
        for key, value in (("header_depth", 1), ("group_col", None), ("pairs", []),
                           ("fields", []), ("fill_down", False), ("extra", "")):
            for review in (True, False):
                with self.subTest(key=key, review=review), self.assertRaises(DomainError):
                    raw(workbook([[1]]), "A1:A1", needs_review=review, **{key: value})
        with self.assertRaises(TableProblem):
            raw(workbook([[1]]), "A1:A1", needs_review=True)

    def test_tbl_01_merge_boundaries_overlap_and_area(self):
        with self.assertRaises(DomainError):
            raw(workbook([[1, 2]], merge(0, 0, 0, 1)), "A1:A1")
        first = dict(definition("A1:B125000", "raw_grid"), id="t1")
        self.assertEqual(validate_ranges([first])["t1"].area, 250000)
        with self.assertRaises(DomainError) as caught:
            validate_ranges([first, dict(definition("C1:C1"), id="t2")])
        self.assertEqual(caught.exception.code, "TOO_LARGE")
        with self.assertRaises(DomainError):
            validate_ranges([dict(first, range_a1="A1:B2"), dict(definition("B2:C2"), id="t2")])

    def test_tbl_02_irregular_grid_merges_subtotals_and_excluded_cells(self):
        book = workbook([
            ["제외"],
            ["제외", "조건", "입력", "숨은 값", "결과", None, None, "비고"],
            [None, None, "열 1", "열 2", "값", "비율", "구분"],
            [None, "A", 60, 25, {"v": 31.5, "f": "=30+1.5"}, {"v": .028, "s": "pct"}, None, "", "제외"],
            [None, "   "],
            [None, "소계", None, None, 31.5],
            [None, {"t": 3, "v": 0}],
        ], merge(1, 4, 1, 6), merge(1, 1, 2, 1), merge(1, 2, 1, 3), merge(5, 1, 5, 3),
            name="Test's Grid", styles={"pct": {"n": {"pattern": "0.0%;[Red]-0.0%"}}})
        result = raw(book, "B2:H7", note="단위는 원본 참고")
        self.assertEqual(result["note"], "단위는 원본 참고")
        self.assertEqual(result["merges"], ["B2:B3", "B6:D6", "C2:D2", "E2:G2"])
        self.assertEqual(result["cols"], list("BCDEFGH"))
        rows = result["rows"]
        self.assertEqual([r["r"] for r in rows], [2, 3, 4, 6, 7])
        self.assertEqual(rows[0]["v"], ["조건", "입력", None, "결과", None, None, "비고"])
        self.assertIsNone(rows[1]["v"][0])
        self.assertEqual(rows[2], {"r": 4, "v": ["A", 60, 25, 31.5, .028, None, None],
                                   "fmt": {"4": "0.0%;[Red]-0.0%"}})
        self.assertEqual(rows[3]["v"], ["소계", None, None, 31.5, None, None, None])
        self.assertIs(rows[4]["v"][0], False)
        for text in ("숨은 값", "제외", "=30+1.5", "workbook"):
            self.assertNotIn(text, encode(result))
        self.assertEqual(sheet_prefix(result["sheet_name"]), "'Test''s Grid'!")
        self.assertEqual(sheet_prefix("시트1"), "시트1!")

    def test_tbl_02_dates_boolean_and_meaningful_formats(self):
        book = workbook([[{"v": 1.5, "s": "date"}, {"v": 1, "t": 3},
                          {"v": 30, "s": {"n": {"pattern": "General"}}},
                          {"v": 2, "s": {"n": {"pattern": ""}}}]],
                        styles={"date": {"n": {"pattern": "yyyy-mm-dd hh:mm:ss"}}})
        row, = raw(book, "A1:D1")["rows"]
        self.assertEqual(row["fmt"], {"0": "yyyy-mm-dd hh:mm:ss"})
        self.assertEqual(row["v"], ["1900-01-01T12:00:00", True, 30, 2])
        self.assertIs(row["v"][1], True)
        book["date1904"] = True
        self.assertEqual(raw(book, "A1:D1")["rows"][0]["v"][0], "1904-01-02T12:00:00")

    def test_tbl_03_pending_error_and_missing_style(self):
        for cell, reason in (({"f": "=1"}, "CALC_PENDING"), ({"f": "=1", "v": "#REF!"}, "STRUCTURE"),
                             ({"v": 5, "s": "missing"}, "SOURCE_UNKNOWN")):
            with self.subTest(reason=reason), self.assertRaises(TableProblem) as caught:
                raw(workbook([[cell]]), "A1:A1")
            self.assertEqual(caught.exception.code, reason)

    def test_inp_02_exact_serialized_utf8_budget(self):
        book = workbook([["한국어", {"v": 1.25, "s": {"n": {"pattern": '0.0" mm"'}}}]])
        result = raw(book, "A1:B1", note="한 줄")
        size = len(encode(result).encode())
        with patch("server.domain.tables.extract._MAX_BYTES", size):
            self.assertEqual(raw(book, "A1:B1", note="한 줄"), result)
            with self.assertRaises(DomainError) as caught:
                raw(book, "A1:B1", note="한 줄!")
            self.assertEqual(caught.exception.code, "TOO_LARGE")


class RawGridApiTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.engine = Engine()
        cls.addClassCleanup(cls.engine.close)

    def setUp(self):
        self.call = self.engine.call
        pid = self.call("/projects", "POST", {"name": str(uuid4())}, status=201)["id"]
        doc = self.call(f"/projects/{pid}/documents", "POST", {"kind": "sheet", "name": "자료"}, status=201)
        self.path = "/documents/" + doc["id"]

    def save(self, table, version=1, status=200, cell=3):
        data = dict(workbook=workbook([["항목"], [cell]]), attachment_ids=[])
        return self.call(self.path + "/content", "PUT", dict(expected_version=version, body=data,
                         tables=[table], removed_table_ids=[]), status=status)

    def test_api_03_note_trim_omit_and_noop_save(self):
        raw_table = definition("A1:A2", "raw_grid")
        for note in ("한" * 501, "\0", "줄\n바꿈", "\t안내", "\u0085", "한\u2028줄", "\u2029"):
            self.save(dict(raw_table, spec={"note": note}), status=422)
        self.save(dict(raw_table, spec={"fields": []}), status=422)
        self.assertEqual(self.call(self.path)["version"], 1)
        saved = self.save(dict(raw_table, spec={"note": "   "}))
        table = saved_definition(saved["tables"][0])
        self.assertEqual(table["spec"], {})
        for spec in ({}, {"note": None}, {"note": ""}, {"note": "  "}):
            self.assertEqual(self.save(dict(table, spec=spec), 2)["version"], 2)
        self.assertEqual(self.save(dict(table, spec={"note": "한" * 500}), 2)["version"], 3)
        self.assertEqual(self.save(dict(table, spec={"note": "  한 줄  "}), 3)["version"], 4)
        saved = self.save(dict(table, spec={"note": "한 줄"}), 4)
        self.assertEqual(saved["version"], 4)
        self.assertEqual(saved["tables"][0]["spec"], {"note": "한 줄"})
        self.assertEqual(self.call("/tables/" + table["id"])["result"]["note"], "한 줄")

    def test_tbl_03_convert_preserve_stale_and_restore_old_layout(self):
        previous = self.save(definition("A1:A2"))["tables"][0]
        key = previous["id"]
        endpoint = "/tables/" + key
        self.assertEqual(self.call(endpoint)["result"]["schema"], 1)
        raw_table = dict(saved_definition(previous), layout_type="raw_grid", spec={})
        self.save(raw_table, 2)
        good = self.call(endpoint)
        self.assertEqual((good["result"]["schema"], good["result"]["rows"][1]["v"]), (2, [3]))
        self.save(raw_table, 3, cell={"f": "=1"})
        blocked = self.call(endpoint)
        self.assertTrue(blocked["stale"])
        self.assertEqual(blocked["table"]["error_code"], "CALC_PENDING")
        self.assertEqual(blocked["result"], good["result"])
        restored = self.call(self.path + "/restore", "POST", {"expected_version": 4, "version": 2})
        self.assertEqual(restored["tables"][0]["id"], key)
        self.assertEqual(self.call(endpoint)["result"]["schema"], 1)
