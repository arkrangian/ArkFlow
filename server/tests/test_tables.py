"""TBL-01~04. 자유 시트의 앵커, 레코드, 배율과 오류 구분."""

import unittest

from server.domain.errors import DomainError
from server.domain.tables.geometry import Box, TableProblem, validate_ranges
from server.domain.tables.extract import extract


def merge(r, c, y, x):
    return dict(startRow=r, startColumn=c, endRow=y, endColumn=x)


def workbook(rows, *merges, name="Sheet1", **metadata):
    cells = {str(r): {str(c): v if isinstance(v, dict) else {"v": v}
                     for c, v in enumerate(row) if v is not None}
             for r, row in enumerate(rows)}
    return dict(sheetOrder=["s1"], sheets={"s1": dict(id="s1", name=name, cellData=cells,
                                                     mergeData=list(merges))}, **metadata)


def definition(area, layout="column_header", **spec):
    return dict(client_key="draft", name="평가", sheet_id="s1", range_a1=area,
                layout_type=layout, spec=spec)


def records(book, area, layout="column_header", **spec):
    item = {"id": "t1", **definition(area, layout, **spec)}
    return extract(book, item, Box.parse(area), "d1", 8)["records"]


class TableTests(unittest.TestCase):
    def test_tbl_01_bounds_and_merge_cut(self):
        self.assertEqual(Box.parse("A1:XFD1048576").right, 16383)
        for text in ("A0:B2", "Z1:A2", "A2:A1", "A1:A1048577", "A1:XFE1", "$A1:B2", "A:C", "A1,A3:B5"):
            with self.subTest(text), self.assertRaises(DomainError):
                Box.parse(text)
        with self.assertRaises(DomainError):
            records(workbook([["Sample", None], [1, 2]], merge(0, 0, 0, 1)), "A1:A2")

    def test_tbl_01_column_title_paths_and_value_anchors(self):
        book = workbook([["Sample", "상태", None], [None, "조건", "조건"], ["A", 0, False],
                         [None, None, 4], [None, None, None]],
                        merge(0, 0, 1, 0), merge(0, 1, 0, 2), merge(2, 0, 3, 0))
        first, second = records(book, "A1:C5", header_depth=2)
        a, b, c = first["cells"]
        self.assertEqual((a["label"], a["label_cell"]), ("Sample", "Sheet1!A1"))
        self.assertEqual((b["label"], c["label"]), ("상태 / 조건",) * 2)
        self.assertNotEqual(b["key"], c["key"])
        self.assertIs(c["value"], False)
        self.assertEqual(b["value"], 0)
        self.assertIsNone(second["cells"][1]["value"])
        self.assertEqual(second["cells"][0]["source_cell"], "Sheet1!A3")

    def test_tbl_01_row_header_and_transpose(self):
        book = workbook([["조건", "길이 (mm)", 31.5, None], [None, "너비", 2, 3]],
                        merge(0, 0, 1, 0), merge(0, 2, 0, 3), name="A's data")
        one, two = records(book, "A1:D2", "row_header", header_depth=2)
        value = two["cells"][0]
        self.assertEqual((value["value"], value["unit"]), (31.5, "mm"))
        self.assertEqual(value["source_cell"], "'A''s data'!C1")
        self.assertEqual(one["cells"][1]["label_cell"], "'A''s data'!B2")

    def test_tbl_01_card_groups_and_occurrences(self):
        pairs = [dict(key_col=3, value_col=4), dict(key_col=1, value_col=2)]
        book = workbook([["S1", "길이 (mm)", 2, "온도 (°)", 45],
                         [None, "시간 (s)", 40, "온도 (°)", None],
                         ["S1", "길이 (mm)", 3]], merge(0, 0, 1, 0))
        one, two = records(book, "A1:E3", "key_value", pairs=pairs, group_col=0)
        self.assertEqual((one["group"], two["group"]), ("S1", "S1"))
        self.assertEqual((one["group_cell"], two["group_cell"]), ("Sheet1!A1", "Sheet1!A3"))
        a, b, c, d = one["cells"]
        self.assertEqual([x["unit"] for x in (a, b, c, d)], ["mm", "°", "s", "°"])
        self.assertEqual(c["source_cell"], "Sheet1!C2")
        self.assertNotEqual(b["key"], d["key"])
        self.assertEqual(a["key"], two["cells"][0]["key"])
        self.assertIsNone(d["value"])

    def test_tbl_01_unmerged_and_single_card(self):
        pairs = [dict(key_col=1, value_col=2)]
        book = workbook([["S1", "A", 1], [None, "B", 2]])
        with self.assertRaises(TableProblem):
            records(book, "A1:C2", "key_value", pairs=pairs, group_col=0)
        self.assertEqual(len(records(book, "A1:C2", "key_value", pairs=pairs, group_col=0, fill_down=True)), 1)
        self.assertEqual(len(records(book, "A1:C2", "key_value", pairs=pairs)), 1)
        for bad in ([], [dict(key_col=1, value_col=1)], [dict(key_col=0, value_col=5)]):
            with self.assertRaises(DomainError):
                records(book, "A1:C2", "key_value", pairs=bad)

    def test_tbl_02_units_raw_value_scale_and_address(self):
        book = workbook([[], [], [None]*4 + ["Distance (×100 mm)"],
                         [None]*4 + [{"v": 31.5, "f": "=1+30.5"}]])
        cell = records(book, "E3:E4")[0]["cells"][0]
        self.assertEqual((cell["unit"], cell["value"], cell["scale"]), ("mm", 31.5, 100))
        self.assertEqual((cell["source_cell"], cell["label_cell"]), ("Sheet1!E4", "Sheet1!E3"))
        field = dict(key="item", label="단위", unit="m", scale=0.5)
        alt = records(book, "E3:E4", fields=[field])[0]["cells"][0]
        self.assertEqual((alt["value"], alt["unit"], alt["scale"]), (31.5, "m", 0.5))

    def test_tbl_02_cell_format_dates_and_boolean(self):
        styles = {"stamp": {"n": {"pattern": "yyyy-mm-dd hh:mm:ss"}}}
        book = workbook([["날짜", "비율", "보유", "폭"], [{"v": 1.5, "s": "stamp"},
                         {"v": 0.25, "s": {"n": {"pattern": "0%"}}}, {"v": 0, "t": 3},
                         {"v": 5, "s": {"n": {"pattern": '0.0" mm"'}}}]], styles=styles)
        a, b, c, d = records(book, "A1:D2")[0]["cells"]
        self.assertEqual(a["value"], "1900-01-01T12:00:00")
        self.assertEqual((b["value"], b["unit"], b["scale"]), (0.25, "%", 100))
        self.assertIs(c["value"], False)
        self.assertEqual(d["unit"], "mm")
        book["date1904"] = True
        self.assertEqual(records(book, "A1:D2")[0]["cells"][0]["value"], "1904-01-02T12:00:00")

    def test_tbl_03_pending_and_unknown(self):
        for source, reason in ((workbook([["항목"], [{"f": "=1"}]]), "CALC_PENDING"),
                               (workbook([["항목"], [{"f": "=1", "v": 1}]], calc_pending=True), "CALC_PENDING"),
                               (workbook([["항목"], [{"f": "=1", "v": "#REF!"}]]), "STRUCTURE"),
                               ({}, "SOURCE_UNKNOWN")):
            with self.assertRaises(TableProblem) as caught:
                records(source, "A1:A2")
            self.assertEqual(caught.exception.code, reason)

    def test_tbl_02_latest_header_and_original_field_key(self):
        book = workbook([["새 제목 (m)"], [5]])
        cell = records(book, "A1:A2", fields=[{"key": "k1", "label": "이전 제목"}])[0]["cells"][0]
        self.assertEqual((cell["key"], cell["label"], cell["unit"]), ("k1", "새 제목 (m)", "m"))

    def test_tbl_04_review_ignored_by_overlap_checks(self):
        first = {"id": "a", **definition("A1:B2")}
        second = {"id": "b", **definition("B1:C2")}
        with self.assertRaises(DomainError):
            validate_ranges([first, second])
        first["spec"]["needs_review"] = True
        self.assertEqual(len(validate_ranges([first, second])), 2)
        with self.assertRaises(TableProblem):
            records(workbook([["항목"], [1]]), "A1:A2", needs_review=True)
