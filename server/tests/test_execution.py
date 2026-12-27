"""INP-01 · ISO-01 · ISO-04. 합성 NTFS와 실행 기록으로 승인·복구 경계를 검증한다."""
import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import hashlib
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Barrier
import unittest
from unittest.mock import patch
from uuid import uuid4

from server.domain.errors import DomainError
from server.storage.database import Database
from server.storage.execution import ENV_LOCK, LIMITS, ExecutionService
from server.storage.files import Storage
from server.storage.tree import TreeStore

ENV = json.loads(ENV_LOCK.read_bytes())["environment_sha256"]
CODE = 'print("합성 기록")\n'


def sha(content):
    return hashlib.sha256(content).hexdigest()


def report(state="success", outputs=()):
    stats = dict(total_bytes=5, head_bytes=5, tail_bytes=0, stored_bytes=5,
                 disk_error=False, drain_incomplete=False)
    return dict(state=state, exit_code=0 if state == "success" else 1, outputs=list(outputs),
                error_code=None if state == "success" else "FAILED",
                log_stats=dict(stdout=stats, stderr=dict(stats, stored_bytes=0)),
                relay_excerpt=dict(stdout="begin", stderr="error", stdout_omitted_bytes=0, stderr_omitted_bytes=0))


class ExecutionTests(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(TemporaryDirectory(prefix="ArkFlow-Run-")))
        self.db = self.enterContext(Database(root))
        self.store = Storage(self.db)
        self.service = ExecutionService(self.store, self.db)
        self.tree = TreeStore(self.db, self.store.in_use, self.service.revoke)
        self.pid = self.tree.create_project("표본")["id"]
        self.base = self.store.base(self.pid)
        self.data = self.base / "Data_Folder"
        for folder, value in (("Group_A", b"17"), ("Group_B", b"29")):
            (self.data / folder).mkdir()
            (self.data / folder / "sample.csv").write_bytes(value)
        self.cid = self.service.create(self.pid)["conversation_id"]
        self.generation = 1

    @contextmanager
    def error(self, code):
        with self.assertRaises(DomainError) as caught:
            yield
        self.assertEqual(caught.exception.code, code)

    def source(self, path):
        entry = self.store.entry(self.pid, path)
        return dict(kind=entry["kind"], path=path, entry_version=entry["entry_version"])

    def attach(self, *items):
        targets = [self.source(item) if isinstance(item, str) else item for item in items]
        result = self.service.set_scope(self.cid, self.generation, targets)
        self.generation = result["generation"]
        self.ids = [item["id"] for item in result["attachments"]]
        return result

    def propose(self, inputs=None, **kwargs):
        return self.service.propose(self.cid, self.generation, self.ids if inputs is None else inputs,
                                    CODE, "합성 분석", **kwargs)

    def prepare(self, *items):
        self.attach(*(items or ("Group_A", "Group_B")))
        self.proposal = self.propose()
        self.ref = self.proposal["proposal_id"]
        self.envelope = self.service.prepare(self.ref, self.generation, ENV)
        raw = base64.b64decode(self.envelope["plan_bytes_base64"])
        self.plan_hash = sha(raw)
        self.assertEqual(self.plan_hash, self.envelope["plan_sha256"])
        self.plan = json.loads(raw)
        self.eid = self.plan["execution_id"]
        self.stage = self.base / ".internal/staging" / self.eid
        self.record = self.base / ".internal/executions" / self.eid
        self.output = self.data / "output" / self.eid
        self.assertTrue(self.store.in_use(self.pid))

    def consume(self):
        return self.service.consume(self.ref, self.generation, self.plan_hash, self.eid)

    def state(self):
        return json.loads((self.record / "state.json").read_bytes())

    def candidate(self, name="sample.csv", content=b"value\n46"):
        folder = self.stage / "output"
        folder.mkdir(exist_ok=True)
        (folder / name).write_bytes(content)
        return report(outputs=[dict(path=name, size_bytes=len(content), sha256=sha(content))])

    def recover(self):
        service = ExecutionService(Storage(self.db), self.db)
        service.recover()
        self.assertIsNone(service.active)
        self.assertFalse(service.executions)
        return service

    def test_inp_01_duplicate_overlap_generation_revocation_and_close(self):
        for pair in (("Group_A", "Group_A"), ("Group_B/sample.csv", "Group_B"),
                     ("Group_A", "Group_A/sample.csv"), ("", "Group_B")):
            with self.subTest(pair=pair), self.error("STALE_SCOPE"):
                self.attach(*pair)
        with self.error("TOO_LARGE"):
            self.attach(*(["Group_A"] * 21))
        old = self.attach("Group_A")
        self.assertEqual(self.ids, ["src_01"])
        with self.error("STALE_SCOPE"):
            self.propose(self.ids * 2)
        ref = self.propose()["proposal_id"]
        self.attach()
        with self.error("STALE_SCOPE"):
            self.service.prepare(ref, old["generation"], ENV)
        with self.error("STALE_SCOPE"):
            self.service.check_cached(old)
        self.attach("Group_B")
        self.assertEqual(self.ids, ["src_02"])
        with self.error("SCOPE_DENIED"):
            self.propose(["src_01"])
        self.service.close(self.cid, self.generation)
        with self.error("STALE_SCOPE"):
            self.propose()

    def test_inp_01_memo_is_read_only_and_scoped_to_its_project(self):
        def memo(pid):
            doc = self.tree.create_document(pid, "memo", "노트")
            return dict(kind="memo", document_id=doc["id"], version=doc["version"])
        foreign = memo(self.tree.create_project("기타")["id"])
        with self.error("STALE_SCOPE"):
            self.attach(foreign)
        local = memo(self.pid)
        with self.error("STALE_SCOPE"):
            self.attach(local, local)
        self.attach(local, "Group_A")
        with self.error("SCOPE_DENIED"):
            self.propose(self.ids[:1])
        proposal = self.propose(self.ids[1:])
        self.tree.move_document(local["document_id"], 1, name="변경")
        with self.error("STALE_SCOPE"):
            self.service.prepare(proposal["proposal_id"], self.generation, ENV)

    def test_inp_01_archive_withdraws_permissions_and_never_revives_old_scope(self):
        self.attach("Group_A")
        self.tree.update_project(self.pid, 1, archived=True)
        self.tree.update_project(self.pid, 2, archived=False)
        with self.error("STALE_SCOPE"):
            self.propose()

    def test_inp_01_folder_and_result_are_distinct_authorities(self):
        self.prepare()
        self.consume()
        done = self.service.finish(self.eid, self.candidate())
        result = dict(kind="result", reference_id=done["references"][0]["reference_id"])
        with self.error("SCOPE_DENIED"):
            self.attach("output/" + self.eid)
        other = self.service.create(self.pid)["conversation_id"]
        with self.error("STALE_SCOPE"):
            self.service.set_scope(other, 1, [result])
        self.attach("", result)
        self.propose()
        self.attach("Group_A")
        with self.error("STALE_SCOPE"):
            self.attach(result)

    def test_dat_04_confirmed_output_checks_bytes_beyond_scan_limit(self):
        self.prepare()
        self.consume()
        content = b"sequence,value\n" + (b"1," + b"2" * 900 + b"\n") * 19000
        self.assertGreater(len(content), 16 << 20)
        completed = self.service.finish(self.eid, self.candidate(content=content))
        self.attach(dict(kind="result", reference_id=completed["references"][0]["reference_id"]))
        source = self.service.scopes[self.cid].items[self.ids[0]]
        query = self.service.profiler.query
        files = query(self.pid, source, "list_files", dict(offset=0, limit=10))
        ref = files["files"][0]["file_ref"]
        request = dict(file_ref=ref, columns=["sequence"], row_offset=0, row_limit=1)
        page = query(self.pid, source, "read_csv_slice", request)
        self.assertEqual(page["rows"], [["1"]])
        with (self.output / "sample.csv").open("r+b") as stream:
            stream.seek(-2, 2)
            stream.write(b"3")
        # 변경 후 다시 열거한 참조도 게시 당시 본문 해시를 만족해야 한다.
        with self.assertRaises(DomainError):
            current = query(self.pid, source, "list_files", dict(offset=0, limit=10))
            query(self.pid, source, "read_csv_slice", dict(request, file_ref=current["files"][0]["file_ref"]))

    def test_inp_01_result_content_change_invalidates_reference(self):
        self.prepare()
        self.consume()
        completed = self.service.finish(self.eid, self.candidate())
        reference = completed["references"][0]["reference_id"]
        (self.output / "sample.csv").write_bytes(b"changed")
        with self.error("STALE_SCOPE"):
            self.attach(dict(kind="result", reference_id=reference))

    def test_iso_01_verified_plan_preserves_same_names_and_approval_order(self):
        self.prepare("Group_B", "Group_A")
        self.assertEqual(self.service.prepare(self.ref, self.generation, ENV), self.envelope)
        self.assertEqual(self.plan["code_sha256"], sha(CODE.encode()))
        self.assertEqual(self.plan["environment_sha256"], ENV)
        self.assertEqual(self.plan["limits"], LIMITS)
        raw = base64.b64decode(self.plan["manifest_bytes_base64"])
        self.assertEqual(self.plan["manifest_sha256"], sha(raw))
        self.assertEqual((self.record / "inputs.json").read_bytes(), raw)
        self.assertEqual([(item["id"], item["label"], item["files"][0]) for item in json.loads(raw)], [
            (id_, label, dict(relative_path="sample.csv", size_bytes=2, entry_version=version, sha256=version))
            for id_, label in (("src_01", "Group_B"), ("src_02", "Group_A"))
            for version in [self.source(label + "/sample.csv")["entry_version"]]])
        self.assertEqual(self.state()["state"], "prepared")
        with self.error("NOT_FOUND"):
            self.service.execution(self.eid)
        self.service.reject(self.ref, self.generation)
        self.assertFalse(self.stage.exists())
        self.assertFalse(self.store.in_use(self.pid))
        with self.error("STALE_SCOPE"):
            self.consume()

    def test_iso_01_maximum_expanded_count_applies_across_groups(self):
        for index in range(499):
            (self.data / "Group_A" / f"file_{index}.txt").write_bytes(b"row")
        self.attach("Group_A", "Group_B")
        self.assertEqual(self.propose(self.ids[:1])["state"], "pending_approval")
        with self.error("TOO_LARGE"):
            self.propose()

    def test_iso_01_stale_generation_cannot_revoke_valid_preparation(self):
        self.prepare()
        with self.error("STALE_SCOPE"):
            self.service.prepare(self.ref, self.generation - 1, "0" * 64)
        self.assertEqual(self.service.prepare(self.ref, self.generation, ENV), self.envelope)
        self.assertTrue(self.consume()["first_consume"])
        self.service.finish(self.eid, report("failed"))

    def test_iso_01_environment_mismatch_and_invalid_limits(self):
        self.attach("Group_A")
        self.assertEqual(LIMITS, dict(memory_bytes=2 << 30, cpu_ms=600_000, wall_ms=600_000,
                                      max_files=200, output_bytes=4 << 30))
        for limits in (dict(LIMITS, cpu_ms=0), dict(LIMITS, wall_ms=600_001), dict(LIMITS, cpu_ms=600_001),
                       dict(LIMITS, memory_bytes=(2 << 30) + 1), dict(LIMITS, max_files=201)):
            with self.error("VALIDATION_ERROR"):
                self.propose(limits=limits)
        proposal = self.propose()
        with self.error("STALE_SCOPE"):
            self.service.prepare(proposal["proposal_id"], self.generation, "f" * 64)
        self.assertFalse(self.store.in_use(self.pid))

    def test_iso_01_expiry_before_and_after_preparation(self):
        scope = self.attach("Group_A")
        self.prepare()
        with patch("server.storage.execution.now", return_value=self.proposal["expires_at"]):
            with self.error("EXPIRED"):
                self.consume()
            self.assertFalse(self.store.in_use(self.pid))
            self.assertEqual(self.state()["state"], "expired")
        self.prepare()
        self.assertIsNone(scope["expires_at"])
        with patch("server.storage.execution.now", return_value=self.proposal["expires_at"] + 3600000):
            self.service.expire()
            self.assertFalse(self.stage.exists())
            self.assertEqual(self.state()["state"], "expired")
            self.assertEqual(self.propose()["state"], "pending_approval")

    def test_inp_01_session_and_dataset_survive_elapsed_hour_then_close(self):
        self.prepare()
        self.consume()
        done = self.service.finish(self.eid, self.candidate())
        reference, = done["references"]
        self.assertIsNone(reference["expires_at"])
        with patch("server.storage.execution.now", return_value=self.proposal["expires_at"] + 3600000):
            self.service.expire()
            self.assertEqual(self.service.execution(self.eid)["references"], [reference])
            self.attach(dict(kind="result", reference_id=reference["reference_id"]))
            self.assertEqual(self.propose()["state"], "pending_approval")
        self.service.close(self.cid, self.generation)
        self.assertFalse(self.service.executions or self.service.pending or self.service.scopes)

    def test_inp_01_no_raw_body_reads_across_scope_proposal_prepare_and_consume(self):
        nested = self.data / "Group_A" / "nested"
        nested.mkdir()
        (nested / "other.csv").write_bytes(b"value")
        original = Path.open

        def reject_raw_read(path, *args, **kwargs):
            if path.is_relative_to(self.data):
                self.fail("일반 입력의 본문을 다시 열었습니다.")
            return original(path, *args, **kwargs)

        with patch.object(Path, "open", reject_raw_read), patch("hashlib.file_digest", side_effect=AssertionError):
            self.prepare("Group_A", "Group_B/sample.csv")
            self.assertEqual(self.service.proposal(self.ref), self.proposal | dict(state="prepared"))
            self.assertTrue(self.consume()["first_consume"])
        folder, single = json.loads(base64.b64decode(self.plan["manifest_bytes_base64"]))
        self.assertEqual([entry["relative_path"] for entry in folder["files"]], ["nested/other.csv", "sample.csv"])
        self.assertEqual(single["entry_version"], single["files"][0]["sha256"])
        self.assertEqual(single["entry_version"], single["files"][0]["entry_version"])
        self.service.finish(self.eid, report("failed"))

    def test_log_02_python_reserves_twenty_mib_in_addition_to_journal(self):
        with patch.object(self.store, "reserve", wraps=self.store.reserve) as reserve:
            self.prepare("Group_A")
        manifest = base64.b64decode(self.plan["manifest_bytes_base64"])
        self.assertEqual(reserve.call_args.args[2], 2 + len(CODE.encode()) + len(manifest)
                         + LIMITS["output_bytes"] + (4 << 20) + (20 << 20))
        self.service.reject(self.ref, self.generation)

    def test_inp_01_nested_name_and_time_changes_block_approval(self):
        import os
        nested = self.data / "Group_A/sub"
        nested.mkdir()
        path = nested / "before.csv"
        path.write_bytes(b"1")
        self.prepare("Group_A")
        stamp = path.stat()
        os.utime(path, ns=(stamp.st_atime_ns, stamp.st_mtime_ns - 10_000_000_000))
        with self.error("STALE_SCOPE"):
            self.consume()
        self.cid = self.service.create(self.pid)["conversation_id"]
        self.generation = 1
        self.prepare("Group_A")
        path.rename(nested / "after.csv")
        with self.error("STALE_SCOPE"):
            self.consume()

    def test_inp_01_source_metadata_rechecked_even_for_unselected_file(self):
        for operation in ("cached", "proposal", "prepare", "consume", "retain"):
            with self.subTest(operation=operation):
                self.cid = self.service.create(self.pid)["conversation_id"]
                self.generation = 1
                path = self.data / "Group_B/sample.csv"
                path.write_bytes(b"29")
                scope = self.attach("Group_A", "Group_B")
                ref = self.propose(self.ids[:1])["proposal_id"]
                if operation == "consume":
                    plan = self.service.prepare(ref, self.generation, ENV)
                    eid = json.loads(base64.b64decode(plan["plan_bytes_base64"]))["execution_id"]
                path.write_bytes(b"30")
                with self.error("STALE_SCOPE"):
                    if operation == "retain":
                        self.attach("Group_B")
                    elif operation == "consume":
                        self.service.consume(ref, self.generation, plan["plan_sha256"], eid)
                    elif operation == "prepare":
                        self.service.prepare(ref, self.generation, ENV)
                    elif operation == "proposal":
                        self.service.proposal(ref)
                    else:
                        self.service.check_cached(scope)
                self.assertNotIn(self.cid, self.service.scopes)
                self.assertFalse(self.store.in_use(self.pid))

    def test_inp_01_addition_keeps_history_removal_clears_details(self):
        self.attach("Group_A")
        scope = self.service.scopes[self.cid]
        scope.history.append({"text": "표본"})
        scope.question = "질문"
        scope.delivered_items = {"src_01": "지문"}
        scope.delivered_rules = scope.awaiting = True
        scope.directs["id"] = (self.generation, "지문")
        scope.turn_id = "turn"
        scope.direct_response = ("id", {})
        scope.rebuild = scope.pending_prompt = {"text": "표본"}
        self.attach("Group_A", "Group_B")
        self.assertTrue(scope.history and scope.question and scope.delivered_rules and scope.directs)
        self.assertFalse(scope.rebuild or scope.pending_prompt or scope.turn_id or scope.awaiting or scope.direct_response)
        self.attach("Group_B")
        self.assertFalse(scope.history or scope.question)
        self.assertEqual(scope.delivered_items, {"src_01": "지문"})
        self.assertEqual(self.ids, ["src_02"])

    def test_iso_01_expired_proposal_cannot_be_replayed(self):
        self.attach("Group_A")
        with patch("server.storage.execution.now", return_value=0):
            proposal = self.propose()
        self.assertEqual(proposal["expires_at"], 300000)
        with patch("server.storage.execution.now", return_value=300000), self.error("EXPIRED"):
            self.service.proposal(proposal["proposal_id"])

    def test_iso_01_delayed_handle_release_after_scope_revocation(self):
        from server.storage.ntfs import pin
        self.prepare()
        with pin(self.stage, folder=True):
            self.service.reject(self.ref, self.generation)
            self.assertEqual(self.state()["state"], "rejected")
            self.assertTrue(self.stage.exists())
            self.assertFalse(self.store.in_use(self.pid))
            with self.error("STALE_SCOPE"):
                self.consume()
        self.service.expire()
        self.assertFalse(self.stage.exists())
        self.assertFalse(self.service.blocked)

    def test_iso_01_same_length_content_change_invalidates_approval(self):
        self.prepare()
        (self.data / "Group_A/sample.csv").write_bytes(b"23")
        with self.error("STALE_SCOPE"):
            self.consume()
        self.assertEqual(self.state()["state"], "invalidated")
        self.assertFalse(self.stage.exists())
        self.assertFalse(self.store.in_use(self.pid))
        with self.error("STALE_SCOPE"):
            self.propose()

    def test_iso_01_racing_consume_returns_one_receipt_and_busy_while_running(self):
        self.prepare()
        for sha_, eid, generation in [(sha(b"bad"), self.eid, 2), (self.plan_hash, str(uuid4()), 2),
                                      (self.plan_hash, self.eid, 1)]:
            with self.error("STALE_SCOPE"):
                self.service.consume(self.ref, generation, sha_, eid)
        gate = Barrier(4)
        def approve(_):
            gate.wait(timeout=5)
            return self.consume()
        with ThreadPoolExecutor(max_workers=4) as worker:
            results = list(worker.map(approve, range(4)))
        self.assertEqual(sum(row["first_consume"] for row in results), 1)
        self.assertEqual({row["execution_id"] for row in results}, {self.eid})
        with self.error("BUSY"):
            self.attach()
        with self.error("BUSY"):
            self.service.create(self.pid)
        with self.error("BUSY"):
            self.tree.update_project(self.pid, 1, archived=True)
        self.service.finish(self.eid, report("failed"))
        self.assertFalse(self.consume()["first_consume"])

    def test_iso_04_success_idempotent_finish_keeps_excerpt_off_disk(self):
        self.prepare()
        self.assertTrue(self.consume()["first_consume"])
        data = self.candidate()
        oversized = report()
        oversized["relay_excerpt"]["stdout"] = "😀" * 8000
        with self.error("TOO_LARGE"):
            self.service.finish(self.eid, oversized)
        first = self.service.finish(self.eid, data)
        self.assertEqual(self.service.executions[self.eid].relay_excerpt, data["relay_excerpt"])
        self.assertEqual(self.service.finish(self.eid, data), first)
        self.assertNotIn("relay_excerpt", first["report"])
        self.assertNotIn("begin", (self.record / "state.json").read_text(encoding="utf8"))
        self.assertEqual((self.output / "sample.csv").read_bytes(), b"value\n46")
        self.assertFalse(self.stage.exists())
        self.assertFalse(self.store.in_use(self.pid))
        with self.error("STALE_SCOPE"):
            self.service.finish(self.eid, report("failed"))

    def test_iso_04_failure_and_stop_cannot_publish(self):
        for stopped in (False, True):
            self.prepare()
            self.consume()
            data = self.candidate()
            if stopped:
                self.assertEqual(self.service.stop(self.eid), {"state": "stopping"})
            else:
                data.update(state="failed", exit_code=1)
                with self.error("VALIDATION_ERROR"):
                    self.service.finish(self.eid, data)
                data = report("failed")
            result = self.service.finish(self.eid, data)
            self.assertEqual(result["state"], "stopped" if stopped else "failed")
            self.assertFalse(result["references"])
            self.assertFalse(self.output.exists())
            self.assertFalse(self.stage.exists())

    def test_iso_04_tampered_malformed_or_incompletely_collected_output_denied(self):
        self.prepare()
        self.consume()
        data = self.candidate()
        data["log_stats"]["stderr"]["drain_incomplete"] = True
        with self.error("VALIDATION_ERROR"):
            self.service.finish(self.eid, data)
        data["log_stats"]["stderr"]["drain_incomplete"] = False
        (self.stage / "output/sample.csv").write_bytes(b"edited")
        with self.error("STALE_SCOPE"):
            self.service.finish(self.eid, data)
        for suffix, content in [("csv", b"MZ\0"), ("exe", b"binary"), ("json", b"NaN")]:
            (self.stage / "output/sample.csv").unlink(missing_ok=True)
            candidate = self.candidate("fake." + suffix, content)
            with self.error("VALIDATION_ERROR"):
                self.service.finish(self.eid, candidate)
            (self.stage / "output" / ("fake." + suffix)).unlink()
        self.service.finish(self.eid, report("failed"))
        self.assertFalse(self.output.exists())

    def test_iso_04_log_02_restart_preserves_bytes_but_expires_log_access(self):
        self.prepare()
        self.consume()
        payload = report("failed")
        path = self.record / "stderr.log"
        path.write_bytes(b"error")
        payload["log_stats"]["stderr"]["stored_bytes"] = 5
        self.service.finish(self.eid, payload)
        self.assertEqual(self.service.read_log(self.eid, 0, 8, "stderr")["text"], "error")
        recovered = self.recover()
        with self.error("NOT_FOUND"):
            recovered.read_log(self.eid, 0, 8, "stderr")
        self.assertEqual(path.read_bytes(), b"error")

    def test_iso_04_unfinished_run_never_restarts(self):
        self.prepare()
        self.consume()
        self.assertFalse(self.recover().blocked)
        self.assertEqual(self.state()["error_code"], "INTERRUPTED")
        self.assertFalse(self.stage.exists())
        self.assertFalse(self.recover().blocked)

    def test_iso_04_replaced_stage_is_never_erased(self):
        self.prepare()
        self.consume()
        self.stage.rename(self.stage.with_name("other"))
        self.stage.mkdir()
        marker = self.stage / "unknown"
        marker.write_bytes(b"safe")
        self.assertTrue(self.recover().blocked)
        self.assertEqual(marker.read_bytes(), b"safe")

    def test_iso_04_active_native_acl_record_preserved_until_detachment(self):
        self.prepare()
        self.consume()
        lock = self.record / "isolation.json"
        lock.write_bytes(b"{}")
        self.assertTrue(self.recover().blocked)
        self.assertTrue(self.stage.exists())
        self.assertEqual(self.state()["state"], "running")
        lock.unlink()
        self.assertFalse(self.recover().blocked)
        self.assertFalse(self.stage.exists())
        self.assertEqual(self.state()["state"], "failed")

    def test_iso_04_pending_publish_before_rename_recovers_failed(self):
        self.prepare()
        self.consume()
        data = self.candidate()
        with patch.object(self.store, "publish", side_effect=OSError), self.assertRaises(OSError):
            self.service.finish(self.eid, data)
        self.assertEqual(self.state()["state"], "publishing")
        self.assertFalse(self.recover().blocked)
        self.assertEqual(self.state()["state"], "failed")
        self.assertFalse(self.output.exists())
        self.assertFalse(self.stage.exists())

    def test_iso_04_pending_publish_after_rename_recovers_success(self):
        self.prepare()
        self.consume()
        data = self.candidate()
        def publish(*args):
            original(*args)
            raise OSError
        original = self.store.publish
        with patch.object(self.store, "publish", side_effect=publish), self.assertRaises(OSError):
            self.service.finish(self.eid, data)
        self.assertEqual(self.state()["state"], "publishing")
        saved = self.output / "sample.csv"
        saved.write_bytes(b"changed")
        self.assertTrue(self.recover().blocked)
        self.assertTrue(self.stage.exists())
        self.assertEqual(saved.read_bytes(), b"changed")
        saved.write_bytes(b"value\n46")
        self.assertFalse(self.recover().blocked)
        self.assertEqual(self.state()["state"], "success")
        self.assertFalse(self.stage.exists())
        self.assertEqual(saved.read_bytes(), b"value\n46")
