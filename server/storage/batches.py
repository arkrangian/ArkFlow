"""TOOL-01/02, SEL-01, BAT-01/02. 네이티브 설정 원문이나 실행 권한을 보관하지 않는다."""
import json
from pathlib import PurePosixPath
from uuid import uuid4

from server.domain.errors import DomainError
from server.domain.harness.selection import verify_csv
from .batch_journal import (BatchRecord, bounded, make_views, manifest_bytes, read_selection,
                            selection, stale, views)
from .journal import digest, encode
from .quota import MIN_FREE

TOOL_LIMITS = dict(memory_bytes=1 << 30, cpu_ms=60000, wall_ms=600000,
                   output_bytes=1 << 30, max_files=20)


def _validate(tool):
    label = tool["label"]
    blocked = {".exe", ".dll", ".bat", ".cmd", ".com", ".ps1", ".vbs", ".lnk", ".msi", ".scr", ".js", ".sys"}
    extensions = {ext.casefold() for ext in tool["extensions"]}
    if (not label.strip() or label.strip() != label or any(not ch.isprintable() or ch in r'\/:<>' for ch in label)
            or extensions & blocked or len(extensions) != len(tool["extensions"])):
        raise DomainError("VALIDATION_ERROR", "도구 표시 이름과 확장자를 확인해 주세요.")


def _extension(head, path):
    if PurePosixPath(path).suffix.casefold() not in {ext.casefold() for ext in head["extensions"]}:
        raise DomainError("SCOPE_DENIED", "등록된 도구의 입력 확장자를 확인해 주세요.")


def result_ref(scope, label, checksum, kind="result"):
    return dict(reference_id=str(uuid4()), label=label, kind=kind,
                manifest_sha256=checksum, expires_at=None)


def test_manifest(head):
    name = "sample" + head["extensions"][0]
    checksum = digest(b"1")
    return encode([dict(id="src_01", label=name, path=name, entry_version=checksum, kind="file",
                        sha256=checksum, files=[dict(relative_path=name, size_bytes=1, sha256=checksum)])])


class Batches:
    def sync_tools(self, tools):
        with self.lock:
            heads = {}
            for tool in tools:
                _validate(tool)
                heads[tool["tool_id"]] = tool
            if len({key.casefold() for key in heads}) != len(tools):
                raise DomainError("VALIDATION_ERROR", "도구 ID가 중복되었습니다.")
            for item in self.pending.values():
                if (item.proposal["kind"] == "run_local_tool" and item.state in ("pending_approval", "prepared")
                        and heads.get(item.proposal["tool_id"]) != item.tool):
                    self._release(item, "invalidated")
            self.tools = heads
            return dict(count=len(heads))

    def propose_test(self, project, tool, fixture_id):
        with self.lock:
            if fixture_id != "sample":
                raise DomainError("SCOPE_DENIED", "지정된 합성 표본만 선택해 주세요.")
            _validate(tool)
            scope = self._test_scope(project)
            return self._register(scope, test_manifest(tool), tool=tool,
                                  kind="tool_test", inputs=["src_01"], explanation="합성 표본으로 동작 확인",
                                  limits=TOOL_LIMITS, tool_id=tool["tool_id"], config_sha256=tool["config_sha256"])

    def propose_tool(self, scope, meta):
        tool = self.tools.get(meta["tool_id"])
        if not tool:
            raise DomainError("SCOPE_DENIED", "검증된 로컬 도구를 선택해 주세요.")
        if "input_id" in meta:
            alias = meta["input_id"]
            target = scope.items.get(alias)
            if not target or target["kind"] != "file":
                raise DomainError("SCOPE_DENIED", "개별 파일만 단일 입력으로 사용할 수 있습니다.")
            _extension(tool, target["path"])
            return self._register(scope, self._manifest(scope, [alias]), tool=tool,
                                  kind="run_local_tool", inputs=[alias], explanation=meta["explanation"],
                                  limits=TOOL_LIMITS, tool_id=tool["tool_id"], config_sha256=tool["config_sha256"])

        for source in self.executions.values():
            if (source.scope is scope and source.state == "success"
                    and source.plan["generation"] == scope.generation and source.selection_sha256
                    and any(ref["kind"] == "selection" and ref["reference_id"] == meta["selection_ref"]
                            for ref in source.references)):
                return self._batch(scope, tool, meta["explanation"], str(uuid4()), meta["selection_ref"],
                                   source.plan["execution_id"], source.selection_sha256, source.manifest)
        raise DomainError("SCOPE_DENIED", "이 대화에서 만든 선별 목록만 사용할 수 있습니다.")

    def _batch(self, scope, tool, explanation, batch_id, selection_ref, origin, checksum, raw, owner=None):
        pairs, rows = read_selection(self.storage, scope.project, origin, checksum, json.loads(raw))
        for row in rows:
            _extension(tool, row["tool_input"]["relative_path"])
        chosen = {pair[role]["input_id"] for pair in pairs for role in ("source", "tool_input")}
        inputs = [src["id"] for src in json.loads(raw) if src["id"] in chosen]
        manifest = self._manifest(scope, inputs)
        if encode([src for src in json.loads(raw) if src["id"] in chosen]) != manifest:
            raise stale()
        extra = dict(pairs=pairs, source_execution_id=origin, selection_sha256=checksum, completed=[])
        if owner:
            if owner["manifest_sha256"] != digest(manifest):
                raise stale()
            ledger = BatchRecord(self.storage, scope.project, batch_id)
            completed = ledger.completed(dict(owner, pairs=pairs))
            if len(completed) == len(rows):
                raise stale()
            extra["completed"] = completed
        size = sum(row["source"]["size_bytes"] for row in rows)
        size += sum(len(manifest_bytes(v)) for v in views(rows, batch_id).values())
        size += sum(len(self.table_bytes(scope, key)) for key, t in scope.items.items() if t["kind"] == "table")
        done = sum(entry["size_bytes"] for entry in extra["completed"])
        # 직렬 자식 하나의 입력 사본만 필요하다. 전체 입력 폴더의 중복 예약을 피한다.
        largest = max(row["tool_input"]["size_bytes"] for row in rows[len(extra["completed"]):])
        available = self.storage.usage()
        free = min(available["limit_bytes"] - available["used_bytes"], available["free_bytes"] - MIN_FREE)
        overhead = largest + len(manifest) + (20 << 20)
        ceiling = min((4 << 30) - size, done + free - overhead - available["reserved_bytes"])
        if ceiling <= done:
            raise DomainError("QUOTA_EXCEEDED", "확정된 결과를 보존하고 추가 게시를 중단합니다.")
        limits = dict(memory_bytes=1 << 30, cpu_ms=1800000, wall_ms=1800000,
                      output_bytes=ceiling, max_files=len(pairs))
        return self._register(scope, manifest, tool=tool, extra=extra, batch_reservation=overhead + ceiling - done,
                              resuming=owner is not None, kind="run_local_tool", inputs=inputs,
                              explanation=explanation, tool_id=tool["tool_id"], config_sha256=tool["config_sha256"],
                              selection_ref=selection_ref, batch_id=batch_id, total_count=len(pairs),
                              completed_count=len(extra["completed"]), limits=limits)

    def resume(self, batch_id, cid, generation):
        with self.lock:
            scope = self._get(cid, generation)
            self.check_inputs(scope)
            ledger = BatchRecord(self.storage, scope.project, batch_id)
            owner, manifest = ledger.original()
            tool = self.tools.get(owner["tool_id"])
            if (not tool or tool["config_sha256"] != owner["config_sha256"]
                    or scope.skill_sha256 != owner["skill_sha256"] or self.active):
                raise stale()
            self._invalidate(scope)
            proposal = self._batch(scope, tool, "완료된 항목을 제외한 나머지 변환", batch_id, str(uuid4()),
                                   owner["source_execution_id"], owner["selection_sha256"], manifest, owner)
            scope.awaiting = False
            scope.question = scope.question or "변환 결과를 확인해 주세요."
            return proposal

    def _check_tool(self, item):
        if item.proposal["kind"] == "tool_test":
            if item.journal:
                path = item.journal.record / json.loads(item.manifest)[0]["path"]
                if bounded(self.storage, path, 1) != b"1":
                    raise stale()
            return
        if self._manifest(item.scope, item.proposal["inputs"]) != item.manifest:
            raise stale()
        if item.tool and self.tools.get(item.proposal["tool_id"]) != item.tool:
            raise stale()
        if "batch_id" in item.proposal:
            extra, project = item.extra, item.scope.project
            pairs, _ = read_selection(self.storage, project, extra["source_execution_id"],
                                      extra["selection_sha256"], json.loads(item.manifest))
            if pairs != extra["pairs"]:
                raise stale()
            if item.resuming:
                ledger = BatchRecord(self.storage, project, item.proposal["batch_id"])
                owner, manifest = ledger.original()
                if (manifest != item.manifest or owner["skill_sha256"] != item.scope.skill_sha256
                        or owner["config_sha256"] != item.proposal["config_sha256"]
                        or owner["selection_sha256"] != extra["selection_sha256"]
                        or ledger.completed(dict(owner, pairs=pairs), starting=item.plan) != extra["completed"]):
                    raise stale()

    def _finish_batch(self, item, report, outputs):
        plan = item.plan
        ledger = BatchRecord(self.storage, plan["project_id"], plan["batch_id"])
        done = ledger.completed(plan)
        if (sorted(done, key=lambda row: row["path"]) != outputs or done[:len(plan["completed"])] != plan["completed"]
                or sum(result["size_bytes"] for result in done) > plan["limits"]["output_bytes"]):
            raise stale()
        if report["state"] != "success":
            return
        if len(done) != len(plan["pairs"]):
            raise stale()
        _, rows = read_selection(self.storage, plan["project_id"], plan["source_execution_id"],
                                 plan["selection_sha256"], json.loads(item.manifest))
        if self._manifest(item.scope, plan["inputs"]) != item.manifest:
            raise stale()
        item.views = make_views(self.storage, plan["project_id"], plan["batch_id"], rows, done)
        item.references = [result_ref(item.scope, key, target["entry_version"]) for key, target in item.views.items()]

    def _finish_outputs(self, item, outputs):
        selected = None
        if item.proposal["kind"] == "run_local_tool":
            if len(outputs) != 1 or outputs[0]["path"] != "result.csv":
                raise DomainError("VALIDATION_ERROR", "검증된 CSV 한 개만 게시할 수 있습니다.")
            with self.storage.reader(item.journal.stage / "output/result.csv") as stream:
                verify_csv(stream)
        if item.proposal["kind"] == "run_python" and any(row["path"] == "selection.json" for row in outputs):
            if self._manifest(item.scope, item.plan["inputs"]) != item.manifest:
                raise stale()
            raw = bounded(self.storage, item.journal.stage / "output" / "selection.json")
            selection(raw, json.loads(item.manifest))
            selected = digest(raw)
            if not any(o["path"] == "selection.json" and o["sha256"] == selected for o in outputs):
                raise stale()
        item.journal.publish(outputs)
        if selected:
            item.selection_sha256 = selected
            item.references = [result_ref(item.scope, "selection.json", item.plan["manifest_sha256"], "selection")]
        else:
            label = "결과 " + item.plan["execution_id"][:8]
            item.references = [result_ref(item.scope, label, digest(encode(outputs)))]
