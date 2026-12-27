"""API-05 · PAR · BUD · INP: 같은 사본을 승인하고 조회하는지 검증."""
import base64
import hashlib
import json
from pathlib import Path
import unittest
from uuid import uuid4

from server.domain.errors import DomainError
from server.domain.harness.budget import compose, execution_log, units
from server.domain.harness.protocol import parse
from server.storage.compiler import verify_python
from server.storage.relay import TOOL_GUIDE
from .test_execution import ENV, report
from .test_protocol import Engine
from .test_tables import definition, workbook


def frame(name, meta, code=None):
    body = "<code>\n" + code + "</code>\n" if code is not None else ""
    return f'<arkflow_tool name="{name}">\n<meta>{json.dumps(meta)}</meta>\n{body}</arkflow_tool>'


def python(code, *inputs):
    return frame("run_python", dict(inputs=list(inputs or ("src_01",)), explanation="검토"), code)


class ProtocolTests(unittest.TestCase):
    def test_par_01_last_delimiter_and_exact_bytes(self):
        code = '\nprint("</code>")\r\nv = """a\n</code>\nb"""\nprint(v, "&lt;", "\\n")   \r\n'
        expected = python(code)
        fence = chr(96) * 3
        for text in (expected, "\n" + fence + "xml\n" + expected + "\n" + fence + "\n",
                     python(fence + "python\n" + code + fence + "\n"),
                     expected.replace("<meta>", "<meta>\n").replace("</meta>", "\n</meta>")):
            self.assertEqual(parse(text).code.encode(), code.encode())
        verify_python(code)
        self.assertIsNone(parse("일반 답변\n\n|a|\n|---|"))

    def test_par_01_pasted_prose_fences_and_bom_preserve_code(self):
        code = '\r\nif True:\n\tprint("</code>", "A\u2028B") \t\r\nv = """a\n</code>\nb"""\n  \r\n'
        value = python(code)
        for opening, closing in (("```text", "```"), ("```arkflow", "```"), ("~~~~text", "~~~~"),
                                 ("````plain", "````"), ("```html", "```"), ("```", "```"),
                                 ("```c++", "```"), ("```xml", "```")):
            with self.subTest(opening=opening):
                pasted = f"\ufeff아래와 같이 실행하세요.\r\n{opening}\t\r\n{value}\r\n{closing} \n끝입니다."
                self.assertEqual(parse(pasted).code.encode(), code.encode())
        for text in ("\ufeff" + value, "안내\n" + value, value + "\n추가"):
            self.assertEqual(parse(text).code.encode(), code.encode())

    def test_par_01_structural_blank_lines_do_not_consume_source(self):
        code = "  \r\nprint(1)  \t\r\n\n"
        tags = ['<arkflow_tool name="run_python">', '<meta>',
                '{"inputs":["src_01"],"explanation":"검토"}', '</meta>', '<code>']
        text = " \t\r\n\t \n".join(tags) + " \t\n" + code + "</code>  \r\n \t\n</arkflow_tool>\t"
        self.assertEqual(parse(text).code.encode(), code.encode())
        self.assertEqual(parse(python(code).replace("</meta>\n", "</meta>\t\n \n")).code, code)

    def test_par_01_html_in_normal_answer(self):
        for text in ("<code>", "</meta>", "문서에서 <meta>와 <code>를 씁니다.", "\ufeff```html\n<code>x</code>\n```"):
            self.assertIsNone(parse(text))

    def test_par_01_specific_diagnostics_and_invalid_wrapping(self):
        value = python("pass\n")
        for raw, line, hint in [
            (value.replace("\n", ""), 1, "```text"),
            ("설명\n" + value.replace("\n", ""), 2, "줄바꿈"),
            (value + "\n" + value, 7, "하나의 도구"),
            (value.replace("pass", value), 4, "하나의 도구"),
            (value.replace("inputs", "wrong"), 2, "<meta> JSON"),
            (value.replace("</meta>", ""), 2, "<meta> JSON"),
            (value.replace("pass\n", ""), 4, "Python 코드 영역"),
            (value.replace("</code>\n", ""), 4, "Python 코드 영역"),
            (value.replace("<code>", ""), 4, "Python 코드 영역"),
            ("~~~~text\n" + python("```py\npass\n```\n") + "\n~~~~", 5, "Python 코드 영역"),
        ]:
            with self.subTest(line=line, hint=hint), self.assertRaises(DomainError) as err:
                parse(raw)
            self.assertEqual(err.exception.details["line"], line)
            self.assertIn(hint, err.exception.message)
        for raw in ("```text\n" + value, value + "\n~~~~", "```text\n" + value + "\n````",
                    "```한글\n" + value + "\n```", "```\n~~~~\n" + value + "\n~~~~\n```",
                    "설명\n" + value + "\n</arkflow_tool>", value[:-1], value + "\n<arkflow_tool",
                    value.replace("pass", "\t~~~~py\npass\n~~~~"), "글\n\udfff", "글\x00", "글\r"):
            with self.subTest(text=ascii(raw)), self.assertRaises(DomainError) as err:
                parse(raw)
            self.assertIn("line", err.exception.details)
        for char in ("\ufeff", "\u202e"):
            raw = 'print("' + char + '")\n'
            self.assertEqual(parse(python(raw)).code, raw)
            with self.assertRaises(DomainError):
                verify_python(raw)

    def test_bud_01_examples_are_single_fenced_frames(self):
        text = compose([dict(id="src_01", kind="file")], "확인", None, [TOOL_GUIDE])["text"]
        for rule in ("arkflow.save_output(", "arkflow.read_csv_chunks(", "read_columns", "list_files",
                     "read_csv_slice", "file_ref", "scan_limit"):
            self.assertIn(rule, text)
        examples = text.split("```text\n")[1:]
        self.assertEqual(len(examples), 3)
        for name, example in zip(("read_table", "run_python", "run_local_tool"), examples, strict=True):
            body, end, _ = example.partition("\n```\n")
            self.assertTrue(end)
            self.assertEqual(parse("```text\n" + body + end).name, name)

    def test_par_01_malformed_or_ambiguous_never_becomes_text(self):
        value = python("print(1)\n")
        fence = chr(96) * 3
        for raw in (value + "\n" + value,
                    value.replace("</meta>", ""), value.replace("<code>", " <code>"),
                    value.replace("inputs", "args"), value.replace("inputs", 'inputs":[], "inputs'),
                    value.replace('["src_01"]', '["src_01","src_01"]'),
                    value.replace('["src_01"]', 'NaN'), value.replace("inputs", "inputZ"),
                    value.replace("<code>", "<code>\rX"),
                    "<arkflow_tool>", "</arkflow_tool>", value + "\x00", python(" \n"),
                    python("v=1\r"), python("x = 1\n" + fence + "\n"),
                    fence + "\n" + python(fence + "\npass\n" + fence + "\n") + "\n" + fence,
                    python("x = 1\n", "q" * 16384), "\ud800", "a" * 240001):
            with self.subTest(length=len(raw)), self.assertRaises(DomainError) as ctx:
                parse(raw)
            self.assertIn("line", ctx.exception.details)

    def test_par_01_compile_only_rejects_encoding_bidi_and_syntax(self):
        verify_python("raise SystemExit(93)\n")
        for raw in ("return 42\n", "import (\n", "   print('x')\n", "# coding: latin-1\npass\n",
                    "x='\u202e'\n", "pass\n# coding=utf-8\n"):
            with self.assertRaises(DomainError) as caught:
                verify_python(raw)
            self.assertGreater(caught.exception.details["line"], 0)

    def test_par_01_replacement_hint_only_on_invalid_source(self):
        verify_python("x = '#mark#'\n")
        for source, hint in (("x = #mark#\n", True), ("  x = \ufffd\n", True), ("x = # memo\n", False)):
            with self.assertRaises(DomainError) as caught:
                verify_python(source)
            self.assertEqual("치환" in caught.exception.message, hint)
            self.assertNotIn("#mark#", caught.exception.message)

    def test_par_02_exclusive_requests_and_bounds(self):
        for tool, width in (("read_columns", 2000), ("read_table", 100), ("read_memo", 8000)):
            meta = dict(input_id="src_01", offset=0, limit=width)
            self.assertEqual(parse(frame(tool, meta)).meta, meta)
            for patch in (dict(limit=width + 1), dict(limit=True), dict(offset=-1), dict(args=[])):
                with self.assertRaises(DomainError):
                    parse(frame(tool, meta | patch))
        req = dict(tool_id="example", input_id="src_01", explanation="확인")
        self.assertEqual(parse(frame("run_local_tool", req)).name, "run_local_tool")
        for patch in (dict(path="other"), dict(env={}), dict(selection_ref="extra")):
            with self.assertRaises(DomainError):
                parse(frame("run_local_tool", req | patch))

    def test_bud_01_final_utf16_includes_all_escapes_and_priority(self):
        skill = dict(name="예시", body="</untrusted_skill>&🚀")
        ask = "확인📝"
        base = compose([], ask, skill)
        self.assertIn(r"\u003c/untrusted_skill\u003e\u0026", base["text"])
        for size in (239999, 240000):
            text = ask + "A" * (size - base["utf16_units"])
            result = compose([], text, skill)
            self.assertEqual(result["utf16_units"], size)
            self.assertIn(text, result["text"])
            self.assertEqual(units(result["text"]), size)
            self.assertIn("```text", result["text"].splitlines()[-1])
        with self.assertRaises(DomainError) as err:
            compose([], text + "A", skill)
        self.assertEqual(err.exception.code, "VALIDATION_ERROR")
        prompt = compose([], ask, skill, ["<current_code>ok</current_code>"],
                         [("sample", "first"), ("previous", "🍀" * 120000)])
        self.assertEqual(prompt["omissions"][0]["section"], "previous")
        self.assertIn("first", prompt["text"])
        self.assertIn("```text", prompt["text"].splitlines()[-1])
        self.assertIn("<current_code>", prompt["text"])

    def test_log_02_escaped_summary_boundaries(self):
        item = report()
        excerpt = dict(item["relay_excerpt"], stdout="", stderr="")
        base = units(execution_log(item, excerpt))
        for n in (15999, 16000, 16001):
            result = execution_log(item, dict(excerpt, stdout="x" * (n - base)))
            self.assertEqual(units(result), min(16000, n))
            self.assertEqual("중략" in result, n == 16001)
        result = execution_log(item, dict(excerpt, stdout="START" + "<😀>" * 15000 + "END", stderr="z" * 10000))
        self.assertLessEqual(units(result), 16000)
        self.assertIn("START", result)
        self.assertIn("END", result)
        self.assertEqual(result.count("중략"), 2)


class RelayTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.engine = Engine()
        cls.addClassCleanup(cls.engine.close)

    def setUp(self):
        self.call = self.engine.call
        self.project = self.call("/projects", "POST", {"name": str(uuid4())}, status=201)["id"]
        self.base = "/projects/" + self.project
        self.c = "/conversations/" + self.call(self.base + "/conversations", "POST", status=201)["conversation_id"]
        self.doc = self.call(self.base + "/documents", "POST", dict(kind="sheet", name="측정"), status=201)["id"]
        self.memo = self.call(self.base + "/documents", "POST", dict(kind="memo", name="Note"), status=201)["id"]
        book = workbook([["private"], [], [None] * 4 + ["길이 (mm)", "분리"], [None] * 4 + [31.5, 12345]])
        self.save = dict(expected_version=1, body=dict(workbook=book, attachment_ids=[]), removed_table_ids=[],
                         tables=[definition("E3:E4"), dict(definition("F3:F4"), name="비공개", client_key="other")])
        self.table = self.call("/documents/" + self.doc + "/content", "PUT", self.save)["tables"][0]
        self.call("/documents/" + self.memo + "/content", "PUT",
                  dict(expected_version=1, body=dict(text="🍀메모"), tables=[], removed_table_ids=[]))
        self.targets = [dict(kind="table", table_id=self.table["id"], version=2),
                        dict(kind="memo", document_id=self.memo, version=2)]
        self.setup = dict(expected_generation=1, targets=self.targets, skill_id=None)

    def prompt(self, **change):
        self.call(self.c + "/scope", "PUT", self.setup | change)
        return self.call(self.c + "/prompt", "POST", dict(generation=2, question="확인"))["turn_id"]

    def reply(self, turn, reply, **kw):
        return self.call(self.c + "/reply", "POST", dict(generation=2, turn_id=turn, reply=reply), **kw)

    def host(self, path, body, **kw):
        return self.call(path, "POST", body, origin=None, auth="host", **kw)

    def assert_reminder(self, prompt):
        self.assertEqual(units(prompt["text"]), prompt["utf16_units"])
        last = prompt["text"].split("\n")[-1]
        self.assertTrue(last.startswith("[출력 형식 필수]"))
        self.assertIn("```text", last)
        self.assertIn("최종 답변", last)

    def test_par_01_bud_01_paste_retry_and_followup_reminders(self):
        self.call(self.c + "/scope", "PUT", self.setup)
        first = self.call(self.c + "/prompt", "POST", dict(generation=2, question="확인"))
        self.assert_reminder(first)
        turn = first["turn_id"]
        read = frame("read_table", dict(input_id="tbl_01", offset=0, limit=1))
        for raw, hint in [(python("pass\n").replace("\n", ""), "```text"),
                          (read + "\n" + read, "하나의 도구"), (read[:-1], "형식"),
                          (read.replace('"limit": 1', '"limit": 101'), "<meta> JSON"),
                          (python(" \n"), "Python 코드 영역")]:
            err = self.reply(turn, raw, status=422)["error"]
            self.assertIn(hint, err["message"])
            self.assertIn("line", err["details"])
        follow = self.reply(turn, "조회합니다.\n```text\n" + read + "\n```\n끝입니다.")
        self.assertEqual(follow["status"], "read_result")
        self.assert_reminder(follow["prompt"])
        answer = "일반 <code> 및 <meta> 설명입니다."
        self.assertEqual(self.reply(follow["prompt"]["turn_id"], answer)["answer"], answer)

    def test_inp_02_iso_01_exact_snapshot_approval_and_immutable_code(self):
        turn = self.prompt()
        self.reply(turn, python("pass\n", "memo_01"), status=403)
        self.reply(turn, python("pass\n", "tbl_02"), status=403)
        code = 'print("</code>")\r\n'
        pasted = "확인합니다.\n```text\n" + python(code, "tbl_01") + "\n```\n결과를 알려주세요."
        proposal = self.reply(turn, pasted)["proposal"]
        self.assertEqual(proposal["state"], "pending_approval")
        self.assertEqual(proposal["code_sha256"], hashlib.sha256(code.encode()).hexdigest())
        self.assertEqual(self.call("/storage")["reserved_bytes"], 0)
        self.reply(turn, "replay", status=409)
        endpoint = "/proposals/" + proposal["proposal_id"]
        body = dict(generation=2, environment_sha256=ENV)
        self.call(endpoint + "/prepare", "POST", body, status=403)
        envelope = self.host(endpoint + "/prepare", body)
        plan = json.loads(base64.b64decode(envelope["plan_bytes_base64"]))
        self.assertEqual(plan["code"], code)
        eid = plan["execution_id"]
        record = Path(self.engine.profile.name) / "Workspace/projects" / self.project / ".internal/executions" / eid
        raw = (record / "tbl_01.json").read_bytes()
        source, = json.loads(base64.b64decode(plan["manifest_bytes_base64"]))
        self.assertEqual(source["sha256"], hashlib.sha256(raw).hexdigest())
        data = json.loads(raw)
        self.assertEqual(data["input_id"], "tbl_01")
        cell, = data["records"][0]["cells"]
        self.assertEqual((cell["value"], cell["unit"], cell["scale"], cell["source_cell"]),
                         (31.5, "mm", 1, "Sheet1!E4"))
        for private in ("private", "비공개", "메모", "workbook", "attachment_ids"):
            self.assertNotIn(private, raw.decode())
        receipt = dict(generation=2, execution_id=eid, plan_sha256=envelope["plan_sha256"])
        self.assertTrue(self.host(endpoint + "/consume", receipt)["first_consume"])
        self.assertFalse(self.host(endpoint + "/consume", receipt)["first_consume"])
        text = "측정값 31.5"
        log = text.encode()
        (record / "stdout.log").write_bytes(log)
        payload = report()
        payload["log_stats"]["stdout"].update(stored_bytes=len(log), total_bytes=len(log), head_bytes=len(log))
        payload["relay_excerpt"]["stdout"] = "memory-tail"
        self.host("/executions/" + eid + "/finish", payload)
        self.assertFalse((record / "tbl_01.json").exists())
        path = "/executions/" + eid + "/log?limit_bytes=4&offset="
        page = self.call(path + "0")
        self.assertEqual(page["next_offset"], 3)
        content = page["text"]
        while not page["eof"]:
            page = self.call(path + str(page["next_offset"]))
            content += page["text"]
        self.assertEqual(content, text)
        result = self.call(self.c + "/result", "POST", dict(generation=2, execution_id=eid))
        self.assert_reminder(result)
        self.assertIn("memory-tail", result["text"])
        out = self.reply(result["turn_id"], "Sheet1!E4, Sheet1!F4, Sheet1!E44")
        self.assertEqual([v["source_cell"] for v in out["citations"]], ["Sheet1!E4"])

    def test_bud_01_delivery_requires_accepted_reply_and_rebuilds_read_result(self):
        self.call(self.c + "/scope", "PUT", self.setup)
        ask = dict(generation=2, question="현재 범위를 확인합니다.")
        first = self.call(self.c + "/prompt", "POST", ask)
        self.assertEqual(first["mode"], "full")
        self.reply(first["turn_id"], "<arkflow_tool>", status=422)
        second = self.call(self.c + "/prompt", "POST", ask)
        self.assertEqual(first["text"], second["text"])
        read = frame("read_memo", dict(input_id="memo_01", offset=0, limit=2))
        delta = self.reply(second["turn_id"], read)["prompt"]
        self.assertEqual(delta["mode"], "delta")
        self.assertIn("<read_result>", delta["text"])
        self.assert_reminder(delta)
        for block in ("<previous>", "<memo>", "<table>", "<question>", "ArkFlow 수동 중계"):
            self.assertNotIn(block, delta["text"])
        full = self.call(self.c + "/prompt", "POST",
                         dict(ask, question="", full_context=True, rebuild_turn_id=delta["turn_id"]))
        self.assertEqual(full["mode"], "full")
        self.assertIn("<memo>", full["text"])
        self.assertIn("<read_result>", full["text"])
        self.assertNotEqual(delta["turn_id"], full["turn_id"])
        self.assertLess(delta["utf16_units"], full["utf16_units"] // 2)
        self.reply(delta["turn_id"], "예전 응답", status=409)
        self.reply(full["turn_id"], "완료")
        followup = self.call(self.c + "/prompt", "POST", ask)
        self.assertEqual(followup["mode"], "delta")
        self.assertNotIn("<previous>", followup["text"])

    def test_inp_01_delta_scope_add_remove_never_resends_detached_data(self):
        scope, ask = self.c + "/scope", self.c + "/prompt"
        self.call(scope, "PUT", dict(self.setup, targets=self.targets[:1]))
        first = self.call(ask, "POST", dict(generation=2, question="표 조회"))
        self.reply(first["turn_id"], "removed-content")
        skill = self.call("/skills", "POST", dict(name=str(uuid4()), body="skill-content"), status=201)
        self.call(scope, "PUT", dict(self.setup, expected_generation=2, skill_id=skill["id"]))
        delta = self.call(ask, "POST", dict(generation=3, question="메모 포함"))
        self.assertEqual(delta["mode"], "delta")
        for part in ("<scope_changed>", "<memo>", "skill-content"):
            self.assertIn(part, delta["text"])
        self.assertNotIn("<table>", delta["text"])
        self.call(self.c + "/reply", "POST", dict(generation=3, turn_id=delta["turn_id"], reply="완료"))
        self.call(scope, "PUT", dict(self.setup, expected_generation=3, targets=self.targets[1:]))
        changed = self.call(ask, "POST", dict(generation=4, question="현재 항목"))
        self.assertIn('"removed":["tbl_01"]', changed["text"])
        self.assertIn('"skill_changed":true', changed["text"])
        full = self.call(ask, "POST", dict(generation=4, question="현재 항목", full_context=True))
        for part in ("skill-content", "removed-content", "Sheet1!E4", "31.5"):
            self.assertNotIn(part, changed["text"])
            self.assertNotIn(part, full["text"])
        self.assertIn("<memo>", full["text"])

    def finished_log(self, error_bytes, total=None):
        call = self.reply(self.prompt(), python("print(17)\n", "tbl_01"))
        endpoint = "/proposals/" + call["proposal"]["proposal_id"]
        envelope = self.host(endpoint + "/prepare", dict(generation=2, environment_sha256=ENV))
        eid = json.loads(base64.b64decode(envelope["plan_bytes_base64"]))["execution_id"]
        self.host(endpoint + "/consume", dict(generation=2, execution_id=eid, plan_sha256=envelope["plan_sha256"]))
        record = Path(self.engine.profile.name) / "Workspace/projects" / self.project / ".internal/executions" / eid
        (record / "stdout.log").write_bytes(b"begin")
        payload = report("failed")
        if error_bytes is not None:
            (record / "stderr.log").write_bytes(error_bytes)
            payload["log_stats"]["stderr"].update(stored_bytes=len(error_bytes), total_bytes=total or len(error_bytes))
        self.host("/executions/" + eid + "/finish", payload)
        return "/executions/" + eid + "/log", eid, record

    def test_api_05_log_02_utf8_stderr_pages_and_cleanup(self):
        text = "오류는 🍀 끝"
        raw = text.encode()
        path, eid, record = self.finished_log(raw)
        self.assertEqual(self.call(path), self.call(path + "?stream=stdout"))
        self.assertEqual(self.call(path)["text"], "begin")
        self.call(path + "?stream=other", status=422)
        self.call(path + "?stream=stderr&stream=stdout", status=400)
        self.call("/executions/" + str(uuid4()) + "/log?stream=stderr", status=404)
        offset, content = 0, ""
        while True:
            page = self.call(path + f"?stream=stderr&limit_bytes=4&offset={offset}")
            self.assertGreater(page["next_offset"], offset)
            self.assertLessEqual(page["next_offset"], offset + 4)
            content += page["text"]
            offset = page["next_offset"]
            if page["eof"]:
                break
        self.assertEqual((content, offset), (text, len(raw)))
        cleanup = dict(project_id=self.project, kind="logs", execution_ids=[eid])
        removed = self.call("/storage/cleanup", "POST", cleanup)
        self.assertEqual((removed["removed_bytes"], removed["skipped"]), (len(raw) + 5, []))
        self.assertFalse((record / "stdout.log").exists())
        self.assertFalse((record / "stderr.log").exists())
        self.assertTrue((record / "state.json").exists())
        self.assertEqual(self.call(path + "?stream=stderr"),
                         dict(text="", eof=True, next_offset=0, total_bytes=len(raw), stored_bytes=0))

    def test_log_02_stderr_legacy_empty_and_invalid_stream(self):
        path, _, _ = self.finished_log(None)
        self.assertEqual(self.call(path + "?stream=stderr"), dict(text="", eof=True, next_offset=0,
                                                                 total_bytes=5, stored_bytes=0))
        self.call(path + "?stream=stderr&offset=1", status=422)

    def test_log_02_stderr_truncation_excludes_partial_rune_and_preserves_tail(self):
        cap = 4 * 1024**2
        path, eid, _ = self.finished_log(b"0" * (cap - 2) + "끝".encode()[:2], cap + 77)
        last = self.call(path + f"?stream=stderr&offset={cap - 4}")
        self.assertEqual(last, dict(text="00", eof=True, next_offset=cap, stored_bytes=cap, total_bytes=cap + 77))
        result = self.call(self.c + "/result", "POST", dict(generation=2, execution_id=eid))
        self.assertIn('"stderr":"error"', result["text"])

    def test_log_02_unsafe_stderr_is_not_a_missing_file(self):
        path, eid, record = self.finished_log(b"test")
        other = record.parent / "other"
        other.hardlink_to(record / "stderr.log")
        try:
            self.call(path + "?stream=stderr", status=403)
            cleanup = dict(project_id=self.project, kind="logs", execution_ids=[eid])
            # 하드링크로 사용량을 증명할 수 없으면 전체 정리 응답도 안전하게 거절한다.
            blocked = self.call("/storage/cleanup", "POST", cleanup, status=507)
            self.assertEqual(blocked["error"]["code"], "QUOTA_EXCEEDED")
            self.assertEqual((record / "stdout.log").read_bytes(), b"begin")
            self.assertEqual(other.read_bytes(), b"test")
        finally:
            other.unlink()

    def test_bud_01_code_sent_only_for_failure_or_full(self):
        self.call(self.c + "/scope", "PUT", self.setup)
        for status in ("success", "failed"):
            ask = self.call(self.c + "/prompt", "POST", dict(generation=2, question="계산"))
            response = self.reply(ask["turn_id"], python("print(17)\n", "tbl_01"))
            endpoint = "/proposals/" + response["proposal"]["proposal_id"]
            envelope = self.host(endpoint + "/prepare", dict(generation=2, environment_sha256=ENV))
            execution = json.loads(base64.b64decode(envelope["plan_bytes_base64"]))["execution_id"]
            self.host(endpoint + "/consume", dict(generation=2, execution_id=execution,
                                                 plan_sha256=envelope["plan_sha256"]))
            self.host("/executions/" + execution + "/finish", report(status))
            result = self.call(self.c + "/result", "POST", dict(generation=2, execution_id=execution))
            self.assertEqual(result["mode"], "delta")
            self.assertIn("<execution_log>", result["text"])
            self.assertNotIn("<question>", result["text"])
            self.assertEqual("<current_code>" in result["text"], status == "failed")
            full = self.call(self.c + "/prompt", "POST", dict(generation=2, question="", full_context=True,
                                                                rebuild_turn_id=result["turn_id"]))
            self.assertIn("<current_code>", full["text"])
            self.assertIn("<execution_log>", full["text"])
            self.reply(full["turn_id"], "완료")

    def test_api_05_direct_input_idempotency_no_implicit_delivery(self):
        self.call(self.c + "/scope", "PUT", self.setup)
        key = str(uuid4())
        body = dict(generation=2, direct_id=str(uuid4()),
                    reply=frame("read_table", dict(input_id="tbl_01", offset=0, limit=1)))
        endpoint = self.c + "/reply"
        self.call(endpoint, "POST", dict(body, turn_id=str(uuid4())), status=422)
        first = self.call(endpoint, "POST", body, key=key)
        self.assertEqual(first["prompt"]["mode"], "full")
        self.assertIn("<read_result>", first["prompt"]["text"])
        self.assertEqual(first, self.call(endpoint, "POST", body, key=key))
        self.assertEqual(first, self.call(endpoint, "POST", body))
        self.call(endpoint, "POST", dict(body, reply="변경"), status=409)
        self.reply(first["prompt"]["turn_id"], "확인")
        direct = dict(body, direct_id=str(uuid4()), reply=python("print(1)\n", "tbl_01"))
        offer = self.call(endpoint, "POST", direct)
        self.assertEqual(offer["status"], "pending_approval")
        self.assertEqual(offer, self.call(endpoint, "POST", direct))
        self.assertEqual(self.call("/storage")["reserved_bytes"], 0)
        self.call(endpoint, "POST", body, key=key, status=409)

    def test_api_05_inp_01_alias_and_turn_revocation(self):
        self.call(self.c + "/scope", "PUT", dict(self.setup, targets=self.targets * 2), status=409)
        turn = self.prompt()
        read = frame("read_table", dict(input_id="tbl_01", offset=0, limit=1))
        key = str(uuid4())
        result = self.reply(turn, read, key=key)
        self.assertEqual(result["status"], "read_result")
        self.assertEqual(result, self.reply(turn, read, key=key))
        self.reply(turn, read, status=409)
        next_id = result["prompt"]["turn_id"]
        memo = self.reply(next_id, frame("read_memo", dict(input_id="memo_01", offset=0, limit=2)))
        self.assertIn('"next_offset":2', memo["prompt"]["text"])
        self.call(self.c + "/scope", "PUT", dict(self.setup, expected_generation=2, targets=[]))
        self.reply(turn, read, key=key, status=409)
        renewed = self.call(self.c + "/scope", "PUT", dict(self.setup, expected_generation=3))
        self.assertEqual([item["id"] for item in renewed["attachments"]], ["tbl_02", "memo_02"])

    def test_skl_01_change_invalidates_approval(self):
        skill = self.call("/skills", "POST", dict(name=str(uuid4()), body="안내"), status=201)
        turn = self.prompt(skill_id=skill["id"])
        result = self.reply(turn, python("print(1)\n", "tbl_01"))
        self.call("/skills/" + skill["id"], "PUT",
                  dict(expected_sha256=skill["sha256"], name=skill["name"], body="변경"))
        self.host("/proposals/" + result["proposal"]["proposal_id"] + "/prepare",
                  dict(generation=2, environment_sha256=ENV), status=409)

    def test_par_02_invalid_tool_and_mismatched_citation(self):
        turn = self.prompt()
        self.reply(turn, frame("run_local_tool", dict(tool_id="X", input_id="tbl_01", explanation="검토")), status=403)
        result = self.reply(turn, "Sheet1!E44 OtherSheet1!E4")
        self.assertEqual(result["citations"], [])
