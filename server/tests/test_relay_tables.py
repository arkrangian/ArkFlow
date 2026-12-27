"""INP-02 · BUD-01. 표의 전체 사본, 전송 표본, 페이지, 출처를 구분한다."""
import base64
import hashlib
import json
from pathlib import Path
import re
import unittest
from uuid import uuid4

from server.domain.harness.budget import fit_page, section, units
from .test_execution import ENV, report
from .test_harness import frame, python
from .test_protocol import Engine
from .test_tables import definition, merge, workbook


def sections(prompt, tag):
    return [json.loads(text) for text in re.findall(f"<{tag}>(.*?)</{tag}>", prompt["text"])]


class TableRelayTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.engine = Engine()
        cls.addClassCleanup(cls.engine.close)

    def setUp(self):
        self.call = self.engine.call
        self.pid = self.call("/projects", "POST", {"name": str(uuid4())}, status=201)["id"]
        self.base = "/projects/" + self.pid
        self.cid = "/conversations/" + self.call(self.base + "/conversations", "POST", status=201)["conversation_id"]

    def save(self, book, table):
        doc = self.call(self.base + "/documents", "POST", dict(kind="sheet", name=str(uuid4())), status=201)
        payload = dict(expected_version=1, body=dict(workbook=book, attachment_ids=[]),
                       removed_table_ids=[], tables=[table])
        table, = self.call("/documents/" + doc["id"] + "/content", "PUT", payload)["tables"]
        self.assertFalse(table.get("error_code"))
        return dict(kind="table", table_id=table["id"], version=2)

    def start(self, *targets):
        self.call(self.cid + "/scope", "PUT", dict(expected_generation=1, targets=targets, skill_id=None))
        return self.call(self.cid + "/prompt", "POST", dict(generation=2, question="표 확인"))

    def reply(self, prompt, text):
        return self.call(self.cid + "/reply", "POST", dict(generation=2, turn_id=prompt["turn_id"], reply=text))

    def page(self, prompt, alias="tbl_01", offset=0, limit=100):
        read = frame("read_table", dict(input_id=alias, offset=offset, limit=limit))
        prompt = self.reply(prompt, read)["prompt"]
        self.assertEqual(prompt["utf16_units"], units(prompt["text"]))
        self.assertLessEqual(prompt["utf16_units"], 240000)
        page, = sections(prompt, "read_result")
        return prompt, page

    def test_inp_02_sample_splits_metadata_and_rows_without_mutating_python_snapshot(self):
        book = workbook([["외부", "행" + str(i)] for i in range(101)],
                        *(merge(i, 1, i, 2) for i in range(101)))
        prompt = self.start(self.save(book, definition("B1:C101", "raw_grid", note=" <확인> ")))
        head, = sections(prompt, "table")
        self.assertEqual((head["schema"], head["cols"], head["note"], head["total"]), (2, ["B", "C"], "<확인>", 101))
        self.assertNotIn("rows", head)
        self.assertNotIn("<확인>", prompt["text"])
        self.assertTrue(head["merges_truncated"])
        self.assertEqual(len(head["merges"]), 100)
        rows = sections(prompt, "row")
        self.assertEqual(len(rows), 30)
        self.assertEqual(rows[29], dict(input_id="tbl_01", row=dict(r=30, v=["행29", None])))
        prompt, page = self.page(prompt)
        self.assertEqual(page["next_offset"], 100)
        self.assertEqual(len(page["rows"]), 100)
        self.assertNotIn("<table>", prompt["text"])
        prompt, last = self.page(prompt, offset=page["next_offset"])
        self.assertEqual(last["rows"], [dict(r=101, v=["행100", None])])
        self.assertIsNone(last["next_offset"])
        offer = self.reply(prompt, python("print(1)\n", "tbl_01"))["proposal"]
        self.assertEqual(offer["state"], "pending_approval")
        path = "/proposals/" + offer["proposal_id"]
        host = dict(origin=None, auth="host")
        approval = self.call(path + "/prepare", "POST", dict(generation=2, environment_sha256=ENV), **host)
        plan = json.loads(base64.b64decode(approval["plan_bytes_base64"]))
        source, = json.loads(base64.b64decode(plan["manifest_bytes_base64"]))
        eid = plan["execution_id"]
        record = Path(self.engine.profile.name) / "Workspace/projects" / self.pid / ".internal/executions" / eid
        raw = (record / "tbl_01.json").read_bytes()
        self.assertEqual(hashlib.sha256(raw).hexdigest(), source["sha256"])
        data = json.loads(raw)
        self.assertEqual(len(data["merges"]), 101)
        self.assertNotIn("merges_truncated", data)
        self.assertEqual(data["rows"], page["rows"] + last["rows"])
        self.assertNotIn("외부", raw.decode())
        self.assertNotIn("workbook", data)
        receipt = dict(generation=2, execution_id=eid, plan_sha256=approval["plan_sha256"])
        self.assertTrue(self.call(path + "/consume", "POST", receipt, **host)["first_consume"])
        (record / "stdout.log").write_bytes(b"begin")
        self.call("/executions/" + eid + "/finish", "POST", report(), **host)
        self.assertFalse((record / "tbl_01.json").exists())

    def test_bud_01_read_table_utf16_pages_and_oversized_row_do_not_lose_table_header(self):
        text = "🍀<&>" * 4000
        target = self.save(workbook([[text], [], [text], [text], ["&" * 42000]]),
                           definition("A1:A5", "raw_grid"))
        first = self.start(target)
        self.assertEqual(len(sections(first, "table")), 1)
        self.assertEqual(len(sections(first, "row")), 2)
        self.assertEqual(first["omissions"][0]["section"], "row")
        second, page = self.page(first)
        self.assertNotIn("<table>", second["text"])
        self.assertEqual([row["r"] for row in page["rows"]], [1, 3])
        self.assertEqual((page["truncated_reason"], page["next_offset"]), ("budget", 2))
        third, page = self.page(second, offset=2)
        self.assertEqual((page["rows"][0]["r"], page["next_offset"]), (4, 3))
        _, page = self.page(third, offset=3)
        self.assertEqual(page["rows"], [])
        self.assertIsNone(page["next_offset"])
        self.assertIn("Python", page["hint"])
        self.assertNotIn("columns", page)
        self.assertNotIn("column_indices", page)

    def test_inp_02_quotes_exact_coordinates_gaps_and_ambiguous_sources(self):
        name = "A's 결과 (x+1)"
        a = self.save(workbook([[1, 2], [], [0, False]], name=name), definition("A1:B3", "raw_grid"))
        b = self.save(workbook([["측정"], [1]], name=name), definition("A1:A2"))
        c = self.save(workbook([[1]], name=name), definition("A1:A1", "raw_grid"))
        prompt = self.start(a, b, c)
        answer = ("'A''s 결과 (x+1)'!A1, A's 결과 (x+1)!B1, 'A''s 결과 (x+1)'!b1, "
                  "A's 결과 (x+1)!A2, A's 결과 (x+1)!B2, 'A''s 결과 (x+1)'!A3, "
                  "A's 결과 (x+1)!A30, A's 결과 (x+1)!C3, A's 결과 (x+1)!B3Z")
        cites = self.reply(prompt, answer)["citations"]
        self.assertEqual([(c["attachment_id"], c["source_cell"]) for c in cites], [
            ("tbl_01", "'A''s 결과 (x+1)'!B1"), ("tbl_01", "'A''s 결과 (x+1)'!A3"),
            ("tbl_02", "'A''s 결과 (x+1)'!A2")])

    def test_bud_01_three_record_layouts_keep_records_and_anchor_citations(self):
        targets = [
            self.save(workbook([["항목"], [11]], name="C"), definition("A1:A2")),
            self.save(workbook([["값", 12]], name="R"), definition("A1:B1", "row_header")),
            self.save(workbook([["값", 13]], name="K"),
                      definition("A1:B1", "key_value", pairs=[dict(key_col=0, value_col=1)]))
        ]
        prompt = self.start(*targets)
        self.assertEqual(len(sections(prompt, "record")), 3)
        for i in range(1, 4):
            prompt, page = self.page(prompt, f"tbl_{i:02}")
            self.assertEqual(page["schema"], 1)
            self.assertEqual(page["records"][0]["cells"][0]["value"], i + 10)
        cites = self.reply(prompt, "C!A2, R!B1, K!B1, R!A1")["citations"]
        self.assertEqual([c["source_cell"] for c in cites], ["C!A2", "R!B1", "K!B1"])

    def test_bud_01_table_pages_match_exact_final_serialized_cost_for_both_schemas(self):
        for key, cell in (("records", dict(cells=[dict(value="🍀<&>" * 100)])),
                          ("rows", dict(r=10, v=["🍀<&>" * 100]))):
            page = dict(tool="read_table", input_id="tbl_01", offset=9, next_offset=None,
                        has_more=False, truncated_reason=None, **{key: [cell, cell]})
            part = dict(page, next_offset=10, has_more=True, truncated_reason="budget", **{key: [cell]})
            exact = units(section("read_result", part))
            self.assertEqual(fit_page(page, exact), part)
            empty = fit_page(page, exact - 1)
            self.assertEqual(empty[key], [])
            self.assertIn("Python", empty["hint"])
            self.assertEqual(fit_page(page, units(section("read_result", page))), page)
