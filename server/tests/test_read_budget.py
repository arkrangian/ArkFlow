"""PAR-02 · BUD-01. 허용 도구, 정확한 최종 직렬화 비용, 불완전한 페이지 거절."""
import json
import unittest

from server.domain.errors import DomainError
from server.domain.harness.budget import MAX_UNITS, REMINDER, compose, fit_page, section, units
from server.domain.harness.protocol import EXECUTION_TOOLS, READ_TOOLS, parse


def request(name, meta):
    raw = json.dumps(meta)
    return parse(f'<arkflow_tool name="{name}">\n<meta>{raw}</meta>\n</arkflow_tool>')


def cost(page):
    return units(section("read_result", page))


class ReadMetadata(unittest.TestCase):
    def test_par_02_exact_registry_and_glob_bounds(self):
        self.assertEqual(READ_TOOLS, {"list_files", "read_columns", "read_csv_slice", "read_memo", "read_table"})
        self.assertEqual(EXECUTION_TOOLS, {"run_local_tool", "run_python"})
        self.assertTrue(READ_TOOLS.isdisjoint(EXECUTION_TOOLS))
        base = dict(input_id="src_01", offset=0, limit=2000, pattern="?" + "*" * 127)
        for name in ("list_files", "read_columns"):
            self.assertEqual(request(name, base).meta, base)
            for patch in (dict(limit=2001), dict(limit=0), dict(limit=True), dict(offset=False),
                          dict(offset=2**53), dict(pattern=1), dict(pattern=""), dict(pattern="a" * 129),
                          dict(pattern="\0"), dict(path="other"), dict(input_id=""), dict(explanation="제안")):
                with self.subTest(name=name, patch=patch), self.assertRaises(DomainError):
                    request(name, base | patch)
        for name in ("read_private", "list_other", "read_memo", "read_table", "list_files"):
            with self.subTest(name=name), self.assertRaises(DomainError):
                request(name, dict(base, file_ref="ref", limit=1))

    def test_par_02_slice_selector_types_and_omission(self):
        base = dict(input_id="src_01", row_offset=0, row_limit=50)
        for patch in ({}, dict(columns=["0", 0, "이름"], file_ref="ref"), dict(columns=list(range(20)))):
            self.assertEqual(request("read_csv_slice", base | patch).meta, base | patch)
        for patch in (dict(row_offset=-1), dict(row_offset=True), dict(row_limit=51), dict(row_limit=0),
                      dict(row_limit=1.0), dict(pattern="*"), dict(offset=0), dict(file_ref=None),
                      *(dict(columns=c) for c in ([], list(range(21)), [-1], [True], [1.5], [2**53],
                                                  [None], ["이름", "이름"], [0, 0], [""], [{}], "이름"))):
            with self.subTest(patch=patch), self.assertRaises(DomainError):
                request("read_csv_slice", base | patch)


class ReadBudget(unittest.TestCase):
    def test_bud_01_whole_items_exact_offsets_and_parallel_arrays(self):
        # 9 → 10에서 커서 자릿수가 늘어난다. 비 BMP 문자, JSON 이스케이프와 구분자 길이도 포함한다.
        names = ["이름🚀<&>\n\t\\" * 10, "열2" * 60, '"' * 80]
        base = dict(input_id="src_01", offset=8, has_more=False, next_offset=None,
                    truncated_reason=None, additional={"원본": "<&>"})
        for tool, key, values, extra in (
            ("list_files", "files", [{"path": text, "file_ref": str(i)} for i, text in enumerate(names)], {}),
            ("read_columns", "columns", names, dict(column_indices=[18, 150, 2030])),
            ("read_csv_slice", "rows", [[v, v] for v in names], dict(columns=["", ""], column_indices=[0, 9])),
        ):
            full = dict(base, tool=tool, **extra, **{key: values})
            expected = dict(full, has_more=True, next_offset=10, truncated_reason="budget", **{key: values[:2]})
            if key == "columns":
                expected["column_indices"] = [18, 150]
            cap = cost(expected)
            with self.subTest(tool=tool):
                self.assertEqual(fit_page(full, cap), expected)
                self.assertEqual(fit_page(full, cap - 1)["next_offset"], 9)
                self.assertEqual(fit_page(full, cost(full)), full)
                self.assertEqual(len(full[key]), 3)
                self.assertEqual(len(fit_page(full, cost(full) - 1)[key]), 2)
        with self.assertRaises(DomainError):
            fit_page(dict(base, tool="read_columns", columns=names, column_indices=[1, 2]), 1000)

    def test_bud_01_scan_limit_preserved_and_one_row_overflow_has_hint(self):
        page = dict(tool="read_csv_slice", input_id="src_01", offset=42, rows=[["줄"], ["&" * 10000]],
                    columns=["탭"], column_indices=[19], next_offset=None,
                    has_more=True, truncated_reason="scan_limit")
        self.assertEqual(fit_page(page, cost(page)), page)
        cut = fit_page(page, 500)
        self.assertEqual(cut["rows"], [["줄"]])
        self.assertEqual(cut["next_offset"], 43)
        self.assertEqual(cut["truncated_reason"], "budget")
        self.assertTrue(cut["scan_limit_reached"])
        empty = fit_page(dict(page, rows=page["rows"][1:]), 500)
        self.assertIn("요청 열 수", empty["hint"])
        self.assertEqual(empty["rows"], [])
        self.assertIsNone(empty["next_offset"])
        self.assertLessEqual(cost(empty), 500)
        with self.assertRaises(DomainError):
            fit_page(page, 1)

    def test_bud_01_required_read_never_displaced_by_omissions(self):
        skill = {"body": "🍀<&>"}
        page = dict(tool="list_files", files=[{"path": "한글.csv"}], offset=0, has_more=False,
                    next_offset=None, truncated_reason=None, input_id="src_01")
        result = section("read_result", page)
        base = compose([], "", skill, [result])
        question = "x" * (MAX_UNITS - base["utf16_units"])
        prompt = compose([], question, skill, [result], [("sample", "한글")])
        self.assertEqual(prompt["utf16_units"], MAX_UNITS)
        self.assertIn(result, prompt["text"])
        self.assertTrue(prompt["text"].endswith("\n" + REMINDER))
        self.assertEqual(prompt["omissions"][0]["section"], "sample")
        self.assertNotIn("<omissions>", prompt["text"])
        with self.assertRaises(DomainError):
            compose([], question + "x", skill, [result], [("sample", "한글")])
