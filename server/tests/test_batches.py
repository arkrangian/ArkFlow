"""TOOL-01/02 · BAT-01/02 · SEL-01. 실제 임시 서버에서 호스트 기록과 재개를 대조한다."""
import base64
from datetime import datetime
from io import BytesIO
import json
from pathlib import Path
import unittest
from uuid import uuid4

from server.domain.errors import DomainError
from server.domain.harness.selection import decode_pairs, verify_csv
from server.storage.batch_journal import BatchRecord, selection
from server.storage.database import Database
from server.storage.execution import ExecutionService
from server.storage.files import Storage
from server.storage.journal import digest, encode
from .test_execution import ENV, report
from .test_harness import frame, python
from .test_protocol import Engine

HEAD = dict(tool_id="sample_convert", label="표본 변환", extensions=[".bin"], config_sha256="a" * 64)


def pair(index):
    return dict(pair_id=f"P{index:03}", source=dict(input_id="src_01", path=f"{index}.csv"),
                tool_input=dict(input_id="src_02", path=f"{index}.bin"))


def output(path, data):
    return dict(path=path, size_bytes=len(data), sha256=digest(data))


def read_plan(envelope):
    raw = base64.b64decode(envelope["plan_bytes_base64"])
    if digest(raw) != envelope["plan_sha256"]:
        raise AssertionError("제안 원문 손상")
    return json.loads(raw)


def tool(**fields):
    return frame("run_local_tool", dict(tool_id=HEAD["tool_id"], explanation="변환", **fields))


class SelectionTests(unittest.TestCase):
    def test_sel_01_strict_schema_size_count_and_unique_keys(self):
        rows = [pair(i) for i in range(200)]
        self.assertEqual(decode_pairs(encode(dict(schema=2, pairs=rows))), rows)
        raw = encode(dict(schema=2, pairs=[rows[0]]))
        for broken in (b" " * ((1 << 20) - len(raw) + 1) + raw, raw.replace(b'"schema":2', b'"schema":2.0'),
                       raw.replace(b'"path":', b'"path":"other","path":'), raw + b"{}",
                       encode(dict(schema=2, pairs=[])), encode(dict(schema=2, pairs=rows + [pair(201)])),
                       encode(dict(schema=2, pairs=[rows[0], dict(rows[1], pair_id="p000")])),
                       encode(dict(schema=2, pairs=[dict(rows[0], pair_id="..")])),
                       encode(dict(schema=2, pairs=[dict(rows[0], extra=1)])),
                       encode(dict(schema=2, pairs=[dict(rows[0], source={"path": "x"})]))):
            with self.assertRaises(DomainError):
                decode_pairs(broken)

    def test_sel_01_outside_folder_table_cross_role_duplicate(self):
        snapshots = [dict(id=f"src_0{i}", path=key, kind="folder",
                          files=[dict(relative_path=f"1.{ext}")])
                     for i, (key, ext) in enumerate((("A", "csv"), ("B", "bin")), start=1)]
        for role in (dict(input_id="src_01", path="1.csv"), dict(input_id="src_03", path="1.bin"),
                     dict(input_id="src_02", path="../1.bin"), dict(input_id="src_02", path="other.bin")):
            with self.assertRaises(DomainError):
                selection(encode(dict(schema=2, pairs=[dict(pair(1), tool_input=role)])), snapshots)
        for patch in (dict(kind="table"), dict(kind="file"), dict(path="output/other"), dict(view_id="view")):
            with self.assertRaises(DomainError):
                selection(encode(dict(schema=2, pairs=[pair(1)])), [snapshots[0] | patch, snapshots[1]])

    def test_bat_01_csv_has_header_consistent_columns_and_nonblank_record(self):
        for raw in (b"", b"x\n", b" , \n3,4", b"x,y\n1", b'x\n"unterminated', b"x\n\0", b"a,b\n,"):
            with self.assertRaises(DomainError):
                verify_csv(BytesIO(raw))
        verify_csv(BytesIO(b'\xef\xbb\xbfa,b\r\n"a,b",3\r\n'))


class BatchApiTests(unittest.TestCase):
    def setUp(self):
        self.engine = Engine()
        self.addCleanup(self.engine.close)
        self.call = self.engine.call
        self.project = self.call("/projects", "POST", {"name": str(uuid4())}, status=201)["id"]
        self.base = "/projects/" + self.project
        self.home = Path(self.engine.profile.name) / "Workspace/projects" / self.project
        self.data = self.home / "Data_Folder"
        self.executions = self.home / ".internal/executions"
        self.call(self.base + "/data?path=")
        self.catalog([HEAD])
        self.conversation()

    def conversation(self):
        self.cid = self.call(self.base + "/conversations", "POST", status=201)["conversation_id"]
        self.c = "/conversations/" + self.cid
        self.generation = 1

    def native(self, path, body, status=200, method="POST", **kw):
        return self.call(path, method, body, origin=None, auth="host", status=status, **kw)

    def catalog(self, tools, status=200):
        return self.native("/tools/catalog", dict(tools=tools), status=status, method="PUT")

    def attach(self, entries, status=200):
        body = dict(expected_generation=self.generation, targets=entries, skill_id=None)
        result = self.call(self.c + "/scope", "PUT", body, status=status)
        if status == 200:
            self.generation = result["generation"]
        return result

    def sources(self):
        result = self.call(self.base + "/data?path=")
        return [dict(path=row["path"], kind=row["kind"], entry_version=row["entry_version"])
                for row in result["items"] if row["name"] != "output"]

    def ask(self):
        return self.call(self.c + "/prompt", "POST", dict(generation=self.generation, question="합성 입력 분석"))

    def reply(self, prompt, text, status=200):
        return self.call(self.c + "/reply", "POST", dict(generation=self.generation, turn_id=prompt["turn_id"],
                                                         reply=text), status=status)

    def result(self, eid):
        return self.call(self.c + "/result", "POST", dict(generation=self.generation, execution_id=eid))

    def prepare(self, proposal, *, consume=True):
        path = "/proposals/" + proposal["proposal_id"]
        data = dict(generation=proposal["generation"])
        if proposal["kind"] == "run_python":
            data["environment_sha256"] = ENV
        env = self.native(path + "/prepare", data)
        self.plan = plan = read_plan(env)
        self.eid = plan["execution_id"]
        self.stage = self.home / ".internal/staging" / self.eid
        self.record = self.executions / self.eid
        self.plan_path = path
        self.receipt = dict(generation=proposal["generation"], execution_id=self.eid,
                            plan_sha256=env["plan_sha256"])
        if consume:
            self.consume()

    def consume(self):
        for first in (True, False):
            answer = self.native(self.plan_path + "/consume", self.receipt)
            self.assertIs(answer["first_consume"], first)

    def finish(self, payload, status=200):
        return self.native("/executions/" + self.eid + "/finish", payload, status=status)

    def candidate(self, path, raw):
        folder = self.stage / "output"
        folder.mkdir(exist_ok=True)
        (folder / path).write_bytes(raw)
        return report(outputs=[output(path, raw)])

    def result_folder(self, eid):
        listing = self.call(self.base + "/data?path=output")
        row, = [item for item in listing["items"] if item["name"] == eid]
        self.assertEqual(row["path"], "output/" + eid)
        return row

    def test_dat_01_display_name_uses_verified_receipt_not_untrusted_explanation_or_mtime(self):
        self.select()
        saved = json.loads((self.record / "state.json").read_bytes())
        stamp = datetime.fromtimestamp(saved["consumed_at"] // 1000)
        self.assertEqual(self.result_folder(self.eid)["display_name"], f"{stamp:%m-%d %H:%M} · Python 분석 · 결과 1개")
        (self.record / "outputs.json").write_bytes(b"[]")
        self.assertIsNone(self.result_folder(self.eid)["display_name"])
        unknown = str(uuid4())
        (self.data / "output" / unknown).mkdir()
        self.assertIsNone(self.result_folder(unknown)["display_name"])

    def test_bat_02_display_name_checks_project_and_successful_children(self):
        self.begin(3)
        self.finish(self.publish(2, "failed"))
        self.assertTrue(self.result_folder(self.bid)["display_name"].endswith("일괄 변환 · 2개 완료"))
        record = self.batch / "batch.json"
        record.write_bytes(encode(dict(self.journal, project_id=str(uuid4()))))
        self.assertIsNone(self.result_folder(self.bid)["display_name"])
        self.journal["items"][1]["child_execution_id"] = self.journal["items"][0]["child_execution_id"]
        record.write_bytes(encode(self.journal))
        self.assertIsNone(self.result_folder(self.bid)["display_name"])

    def test_tool_01_api_05_catalog_native_and_no_command_or_unsafe_extension(self):
        path = "/tools/catalog"
        self.call(path, "PUT", dict(tools=[HEAD]), status=403)
        self.catalog([HEAD, dict(HEAD, tool_id=HEAD["tool_id"].upper())], 422)
        for patch in (dict(argv=["x"]), dict(label="a/b"), dict(extensions=[".cmd"]), dict(extensions=[".bin", ".BIN"]),
                      dict(config_sha256="x"), dict(tool_id="/x"), dict(extensions=["a"])):
            self.catalog([HEAD | patch], 422)
        self.assertEqual(self.catalog([HEAD]), {"count": 1})

    def test_tool_02_native_synthetic_fixture_without_analysis_or_user_data(self):
        self.catalog([])
        endpoint = self.base + "/tools/test-proposals"
        body = dict(tool=HEAD, fixture_id="sample")
        self.call(endpoint, "POST", body, status=403)
        self.native(endpoint, dict(body, fixture_id="other"), 422)
        pending = self.native(endpoint, body, 201)
        self.assertEqual(pending["kind"], "tool_test")
        self.assertNotEqual(pending["conversation_id"], self.cid)
        self.assertNotIn("code", pending)
        self.assertNotIn(HEAD["tool_id"], self.ask()["text"])
        self.prepare(pending, consume=False)
        self.assertNotIn("environment_sha256", self.plan)
        test = self.record / "sample.bin"
        self.assertEqual(test.read_bytes(), b"1")
        self.consume()
        self.finish(report())
        self.assertFalse(test.exists())
        self.assertFalse((self.data / "output" / self.eid).exists())
        self.assertNotIn(HEAD["tool_id"], self.ask()["text"])
        self.native(endpoint, body, 201)

    def test_tool_02_par_02_catalog_changes_and_single_input(self):
        (self.data / "one.bin").write_bytes(b"1")
        self.attach(self.sources())
        question = self.ask()
        self.assertIn(HEAD["tool_id"], question["text"])
        self.assertNotIn(HEAD["config_sha256"], question["text"])
        self.reply(question, tool(input_id="src_01", args=[]), 422)
        self.reply(question, tool(input_id="src_02"), 403)
        approved = self.reply(question, tool(input_id="src_01"))["proposal"]
        self.assertEqual(approved["kind"], "run_local_tool")
        self.native("/proposals/" + approved["proposal_id"] + "/prepare",
                    dict(generation=self.generation, environment_sha256=ENV), 409)
        self.prepare(self.reply(self.ask(), tool(input_id="src_01"))["proposal"], consume=False)
        self.catalog([dict(HEAD, config_sha256="b" * 64)])
        self.native(self.plan_path + "/consume", self.receipt, 409)
        self.catalog([HEAD])
        self.prepare(self.reply(self.ask(), tool(input_id="src_01"))["proposal"], consume=False)
        self.catalog([HEAD])
        self.consume()
        self.finish(report(), 422)
        self.finish(self.candidate("result.csv", b"a,b\n2"), 422)
        finished = self.finish(self.candidate("result.csv", b"a,b\n2,3"))
        self.assertEqual(finished["state"], "success")
        self.assertTrue(self.result_folder(self.eid)["display_name"].endswith("로컬 도구 · 결과 1개"))
        self.assertEqual(finished["references"][0]["kind"], "result")
        self.assertIn("execution", self.result(self.eid)["text"])

    def select(self, count=1):
        a, b = self.data / "A", self.data / "B"
        a.mkdir()
        b.mkdir()
        for i in range(1, count * 2 + 1):
            (a / f"{i}.csv").write_bytes(f"sample,value\n{i},{i * 2}".encode())
            (b / f"{i}.bin").write_bytes(str(i).encode())
        self.targets = self.sources()
        self.attach(self.targets)
        self.prepare(self.reply(self.ask(), python("pass\n", "src_01", "src_02"))["proposal"])
        self.raw = encode(dict(schema=2, pairs=[pair(i) for i in range(1, count + 1)]))
        self.finish(self.candidate("selection.json", encode(dict(schema=2, pairs=[pair(1)] * 2))), 422)
        result = self.finish(self.candidate("selection.json", self.raw))
        self.ref, = result["references"]
        self.assertEqual(self.ref["kind"], "selection")
        self.selection_ref = self.ref["reference_id"]
        self.selected = self.result(self.eid)
        self.assertIn('"selection_ref":"' + self.selection_ref + '"', self.selected["text"])

    def begin(self, count=1):
        self.select(count)
        proposal = self.reply(self.selected, tool(selection_ref=self.selection_ref))["proposal"]
        self.assertEqual((proposal["total_count"], proposal["completed_count"]), (count, 0))
        self.bid = proposal["batch_id"]
        self.prepare(proposal)
        self.batch = self.executions / self.bid
        self.outputs = []
        self.journal = {key: self.plan[key] for key in BatchRecord.KEYS}
        self.journal["items"] = [dict(pair_id=p["pair_id"], state="pending") for p in self.plan["pairs"]]

    def publish(self, n, state="success", raw=None):
        for index in range(len(self.outputs), n):
            row = self.journal["items"][index]
            path = row["pair_id"] + "/result.csv"
            file = self.data / "output" / self.bid / path
            file.parent.mkdir(parents=True)
            value = raw if raw is not None else f"sample,computed\n{index + 1},{index * 3}".encode()
            file.write_bytes(value)
            self.outputs.append(output(path, value))
            row.update(state="success", size_bytes=len(value), sha256=digest(value), execution_id=self.eid,
                       proposal_id=self.plan["proposal_id"], child_execution_id=str(uuid4()))
        if n < len(self.journal["items"]):
            self.journal["items"][n]["state"] = state
        (self.batch / "batch.json").write_bytes(encode(self.journal))
        return dict(report(state, self.outputs), batch_id=self.bid)

    def resume(self, status=201, key=None):
        return self.call("/batches/" + self.bid + "/resume", "POST",
                         dict(conversation_id=self.cid, generation=self.generation), status=status, key=key)

    def test_sel_01_reject_selection_as_result_cross_conversation_and_changed_scope(self):
        self.select()
        self.attach([dict(kind="result", reference_id=self.selection_ref)], 409)
        self.attach(self.targets)
        self.reply(self.ask(), tool(selection_ref=self.selection_ref), 403)
        self.conversation()
        self.attach(self.targets)
        self.reply(self.ask(), tool(selection_ref=self.selection_ref), 403)

    def test_bat_01_bat_02_partial_resume_views_and_third_approval(self):
        self.begin(30)
        self.assertLess(self.plan["limits"]["output_bytes"], 4 << 30)
        self.assertNotIn("environment_sha256", self.plan)
        quota = self.call("/storage")
        payload = self.publish(14, "failed")
        self.assertEqual(quota["reserved_bytes"] - self.call("/storage")["reserved_bytes"],
                         sum(row["size_bytes"] for row in self.outputs))
        entry = self.finish(payload)
        self.assertEqual(len(entry["report"]["outputs"]), 14)
        started = self.result_folder(self.bid)["display_name"]
        self.assertTrue(started.endswith("일괄 변환 · 14개 완료"))
        self.assertFalse(entry["references"])
        self.assertFalse(self.stage.exists())
        for raw in (self.batch / "request.json", self.record / "state.json", self.batch / "batch.json"):
            for key in (b"argv", b"exe_path", b"command", b"template", b"token", b"selection_ref"):
                self.assertNotIn(key, raw.read_bytes())
        self.conversation()
        self.attach(self.targets)
        key = str(uuid4())
        resumed = self.resume(key=key)
        self.assertEqual(resumed, self.resume(key=key))
        self.assertNotEqual(resumed["selection_ref"], self.selection_ref)
        self.assertEqual(resumed["batch_id"], self.bid)
        self.assertEqual(resumed["total_count"] - resumed["completed_count"], 16)
        self.prepare(resumed, consume=False)
        row = self.journal["items"][14]
        row.update(state="running", child_execution_id=str(uuid4()), proposal_id=self.plan["proposal_id"],
                   execution_id=self.eid)
        (self.batch / "batch.json").write_bytes(encode(self.journal))
        self.consume()
        self.resume(409, key)
        self.assertEqual(self.plan["completed"], self.outputs)
        quota = self.call("/storage")
        payload = self.publish(30)
        self.assertEqual(quota["reserved_bytes"] - self.call("/storage")["reserved_bytes"],
                         sum(row["size_bytes"] for row in self.outputs[14:]))
        item = self.journal["items"][0]
        before = item["child_execution_id"]
        item["child_execution_id"] = item["proposal_id"]
        (self.batch / "batch.json").write_bytes(encode(self.journal))
        self.finish(payload, 409)
        item["child_execution_id"] = before
        (self.batch / "batch.json").write_bytes(encode(self.journal))
        result = self.finish(payload)
        self.assertEqual(len(result["report"]["outputs"]), 30)
        self.assertEqual(self.result_folder(self.bid)["display_name"], started.replace("14개 완료", "30개 완료"))
        self.assertEqual([r["label"] for r in result["references"]], ["selected_source", "converted_results"])
        self.assertIn("computed", self.result(self.eid)["text"])
        new = [dict(kind="result", reference_id=ref["reference_id"]) for ref in result["references"]]
        self.attach(new[:1], 403)
        scope = self.attach(new)
        aliases = [item["id"] for item in scope["attachments"]]
        self.assertEqual(aliases, ["src_03", "src_04"])
        prompt = self.ask()
        self.assertIn("P030", prompt["text"])
        self.assertIn("computed", prompt["text"])
        self.assertNotIn("31.bin", prompt["text"])
        self.prepare(self.reply(prompt, python("print(30)\n", *aliases))["proposal"])
        first, second = json.loads(base64.b64decode(self.plan["manifest_bytes_base64"]))
        for folder in (first, second):
            self.assertEqual(folder["view_id"], self.bid)
            self.assertEqual(len(folder["files"]), 31)
            raw = (self.batch / "views" / folder["path"] / "manifest.json").read_bytes()
            self.assertEqual(folder["files"][-1]["sha256"], digest(raw))
            for row in json.loads(raw)["files"]:
                self.assertEqual(row["source_sha256"], digest((self.data / row["source_path"]).read_bytes()))
        self.finish(report())
        self.assertEqual(self.call("/storage")["reserved_bytes"], 0)

    def test_bat_02_stop_revalidate_configuration_and_previously_published_hashes(self):
        self.begin(2)
        self.call("/executions/" + self.eid + "/stop", "POST", status=202)
        stopped = self.finish(self.publish(1, "stopped"))
        self.assertEqual(stopped["state"], "stopped")
        self.assertEqual(len(stopped["report"]["outputs"]), 1)
        self.catalog([dict(HEAD, config_sha256="c" * 64)])
        self.resume(409)
        self.catalog([HEAD])
        self.prepare(self.resume(), consume=False)
        (self.data / "output" / self.bid / self.outputs[0]["path"]).write_bytes(b"sample,computed\n1,7")
        self.native(self.plan_path + "/consume", self.receipt, 409)
        self.assertEqual(self.call("/storage")["reserved_bytes"], 0)

    def test_bat_01_reject_wrong_count_batch_identity_empty_and_malformed_csv(self):
        self.begin()
        payload = self.publish(1, raw=b"value\n")
        self.finish(payload | dict(batch_id=str(uuid4())), 409)
        self.finish(payload, 422)
        self.finish(payload | dict(outputs=[]), 422)
        file = self.data / "output" / self.bid / self.outputs[0]["path"]
        file.unlink()
        self.outputs.clear()
        self.journal["items"][0] = dict(pair_id="P001", state="failed")
        self.finish(self.publish(0, "failed"))

    def test_tool_02_limit_and_stop_remove_temporary_fixture_without_publication(self):
        endpoint = self.base + "/tools/test-proposals"
        body = dict(tool=HEAD, fixture_id="sample")
        for state in ("failed", "stopped"):
            pending = self.native(endpoint, body, 201)
            self.prepare(pending)
            test = self.record / "sample.bin"
            self.assertTrue(test.is_file())
            self.finish(self.candidate("result.csv", b"sample\n1"), 422)
            result = self.finish(dict(report(state), exit_code=None, error_code="LIMIT" if state == "failed" else "STOPPED"))
            self.assertEqual(result["state"], state)
            self.assertFalse(result["references"] or result["report"]["outputs"])
            self.assertFalse(test.exists() or self.stage.exists() or (self.data / "output" / self.eid).exists())
            self.assertEqual(self.call("/storage")["reserved_bytes"], 0)

    def test_bat_01_limit_keeps_published_prefix_and_rejects_wrong_owner(self):
        self.begin(2)
        error = dict(self.publish(1, "failed"), error_code="LIMIT", exit_code=None)
        result = self.finish(error)
        self.assertEqual(result["report"]["error_code"], "LIMIT")
        self.assertEqual(len(result["report"]["outputs"]), 1)
        self.assertTrue((self.data / "output" / self.bid / "P001/result.csv").is_file())
        other = self.call("/projects", "POST", {"name": str(uuid4())}, status=201)["id"]
        owner = self.call("/projects/" + other + "/conversations", "POST", status=201)
        self.call("/batches/" + self.bid + "/resume", "POST",
                  dict(conversation_id=owner["conversation_id"], generation=1), status=409)
        self.assertEqual(self.resume()["completed_count"], 1)

    def test_bat_02_refuse_changed_selection_unapproved_source_and_journal_injection(self):
        self.begin(2)
        self.finish(self.publish(1, "failed"))
        journal = self.batch / "batch.json"
        journal.write_bytes(encode(dict(self.journal, argv=["unexpected"])))
        self.resume(409)
        journal.write_bytes(encode(self.journal))
        original = self.data / "output" / self.plan["source_execution_id"] / "selection.json"
        original.write_bytes(self.raw + b" ")
        self.resume(409)
        original.write_bytes(self.raw)
        source = self.data / "B/1.bin"
        source.write_bytes(b"2")
        self.resume(409)

    def test_sel_01_view_only_approved_files_and_original_tamper_denied(self):
        self.begin()
        result = self.finish(self.publish(1))
        refs = [dict(kind="result", reference_id=r["reference_id"]) for r in result["references"]]
        (self.data / "A/2.csv").write_bytes(b"private,value\n2,9")
        self.attach(refs)
        prompt = self.ask()
        self.assertNotIn("private", prompt["text"])
        # 철회 별칭은 사용 금지 안내에 정확히 한 번씩만 남는다.
        changed = json.loads(prompt["text"].split("<scope_changed>")[1].split("</scope_changed>")[0])
        self.assertCountEqual(changed["removed"], ["src_01", "src_02"])
        self.assertCountEqual(changed["added"], ["src_03", "src_04"])
        self.assertEqual(prompt["text"].count("src_01"), 1)
        self.assertEqual(prompt["text"].count("src_02"), 1)
        self.assertNotIn("<arkflow_tool name=\"run_local_tool\">", prompt["text"])
        self.assertNotIn("2.bin", prompt["text"])
        block = prompt["text"].split("<representative>")[-1].split("</representative>")[0]
        key = json.loads(block)["samples"][0]["file_ref"]
        meta = dict(input_id="src_04", offset=0, limit=1, file_ref=key)
        self.reply(prompt, frame("read_columns", dict(meta, input_id="src_03")), 403)
        read = self.reply(prompt, frame("read_columns", meta))
        self.assertEqual(read["status"], "read_result")
        (self.data / "A/1.csv").write_bytes(b"sample,value\n1,7")
        self.reply(read["prompt"], python("pass\n", "src_03", "src_04"), 409)

    def test_iso_04_bat_02_new_process_recovers_interrupted_execution_and_resumes_without_stale_ref(self):
        # 실제 별도 서버 프로세스를 EOF로 종료하고 같은 합성 저장소에서 새 서비스를 시작한다.
        self.begin(2)
        self.publish(1, "stopped")
        self.engine.child.stdin.close()
        self.assertEqual(self.engine.child.wait(5), 0)
        with Database(Path(self.engine.profile.name)) as db:
            store = Storage(db)
            service = ExecutionService(store, db)
            service.recover()
            self.assertFalse(service.blocked)
            self.assertFalse(service.executions)
            self.assertFalse(self.stage.exists())
            self.assertEqual(json.loads((self.record / "state.json").read_bytes())["error_code"], "INTERRUPTED")
            service.sync_tools([HEAD])
            scope = service.create(self.project)
            cid = scope["conversation_id"]
            service.set_scope(cid, 1, self.targets)
            result = service.resume(self.bid, cid, 2)
            self.assertEqual(result["completed_count"], 1)
            self.assertNotEqual(result["selection_ref"], self.selection_ref)
            self.assertNotEqual(result["proposal_id"], self.plan["proposal_id"])
            self.assertEqual(result["state"], "pending_approval")
            self.assertFalse(store.in_use(self.project))
