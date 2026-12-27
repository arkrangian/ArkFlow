"""범위 세대, 1회 소비 및 격리 실행의 서버 소유 상태."""
import base64
from hashlib import sha256
import json
from dataclasses import dataclass, field
from pathlib import Path
import time
from uuid import uuid4

from server.domain.errors import DomainError
from server.domain.harness.budget import escaped
from .batches import Batches
from .batch_journal import BatchRecord, verify_view
from .compiler import verify_python
from .profiling import Profiler
from .skills import Skills
from .relay import Relay
from .journal import Journal, digest, encode, valid_id
from .tree import TreeStore, _project

LIMITS = dict(memory_bytes=2 << 30, cpu_ms=600_000, wall_ms=600_000,
              output_bytes=4 << 30, max_files=200)
_MISSING = object()
ENV_LOCK = Path(__file__).parents[1] / "analysis.lock.json"


def now():
    return time.time_ns() // 1_000_000


def stale():
    return DomainError("STALE_SCOPE", "첨부 범위가 변경되었습니다. 다시 선택해 주세요.")


def busy():
    return DomainError("BUSY", "진행 중인 실행을 먼저 종료해 주세요.")


def _attachment_key(target):
    # 전체 폴더 스냅샷은 output을 제외한다. 명시한 결과만 별도 권한으로 추가한다.
    if target["kind"] == "result":
        return ("result", target["reference_id"])
    parts = target["path"].casefold().split("/") if target["path"] else ()
    return ("source", *parts)


@dataclass
class Scope:
    project: str
    id: str = field(default_factory=lambda: str(uuid4()))
    generation: int = 1
    counters: dict = field(default_factory=dict)
    skill_id: str | None = None
    skill_sha256: str | None = None
    turn_id: str | None = None
    awaiting: bool = False
    question: str = ""
    history: list = field(default_factory=list)
    items: dict = field(default_factory=dict)
    test_only: bool = False
    proposal_id: str | None = None
    delivered_rules: bool = False
    delivered_skill_sha256: str | None = None
    delivered_items: dict = field(default_factory=dict)
    pending_prompt: dict | None = None
    rebuild: dict | None = None
    directs: dict = field(default_factory=dict)
    direct_response: tuple | None = None

    def public(self):
        return dict(conversation_id=self.id, project_id=self.project, generation=self.generation,
                    expires_at=None, skill_id=self.skill_id,
                    attachments=[dict(id=key, kind=value["kind"], label=value["label"])
                                 for key, value in self.items.items()])


@dataclass
class Pending:
    scope: Scope
    proposal: dict
    manifest: bytes
    plan: dict | None = None
    envelope: dict | None = None
    journal: Journal | None = None
    consumed: bool = False
    started: float = 0
    elapsed: int = 0
    cpu_percent: float = 0.0
    peak_memory_bytes: int = 0
    report: dict | None = None
    report_hash: str | None = None
    relay_excerpt: dict | None = None
    references: list = field(default_factory=list)
    tool: dict | None = None
    extra: dict = field(default_factory=dict)
    views: dict = field(default_factory=dict)
    selection_sha256: str | None = None
    resuming: bool = False
    batch_reservation: int | None = None

    @property
    def state(self):
        return self.proposal["state"]

    def execution(self):
        elapsed = self.elapsed if self.report or self.elapsed else int((time.monotonic() - self.started) * 1000)
        return dict(execution_id=self.plan["execution_id"], project_id=self.scope.project,
                    state=self.state, elapsed_ms=elapsed, cpu_percent=self.cpu_percent,
                    peak_memory_bytes=self.peak_memory_bytes,
                    report=self.report, references=self.references)


class ExecutionService(Batches, Relay):
    def __init__(self, storage, db):
        self.storage = storage
        self.db = db
        self.lock = storage.lock
        self.scopes = {}
        self.tools = {}
        self.pending = {}
        self.executions = {}
        self.active = None
        self.blocked = False
        self.next_expiry = 0
        self._retiring = {}
        self.skills = Skills(storage, self.invalidate_skill)
        self.profiler = Profiler(storage)

    def recover(self):
        with self.lock:
            projects = self.db.read(lambda con: [r[0] for r in con.execute(
                "SELECT id FROM projects WHERE archived_at IS NULL")])
            for project in projects:
                root = self.db.path.parent / "projects" / project / ".internal/executions"
                try:
                    if not valid_id(project) or not root.exists():
                        continue
                    with self.storage.guard(root):
                        for record in root.iterdir():
                            if not valid_id(record.name) or not Journal(
                                    self.storage, project, record.name).recover():
                                self.blocked = True
                except (OSError, DomainError, KeyError, TypeError, ValueError):
                    self.blocked = True
            if self.blocked:
                self.storage.diagnostic("recovery")

    def needs_expiry(self):
        return self.next_expiry <= time.monotonic()

    def expire(self):
        with self.lock:
            self.next_expiry = time.monotonic() + 1
            self._retire()
            for ref, item in list(self.pending.items()):
                if item.proposal["expires_at"] <= now() and item.state in ("prepared", "pending_approval"):
                    self._release(item, "expired")
                # 대화와 성공한 결과 참조는 세션 수명에 묶고 미소비 제안만 만료시킨다.
                if not item.consumed and item.state not in ("prepared", "pending_approval"):
                    self.pending.pop(ref, None)

    def _running(self, scope):
        return self.active and self.active.scope is scope and self.active.consumed

    def _retire(self):
        # 검토 중 철회·만료 시 호스트의 읽기 핸들이 아직 열려 있을 수 있다.
        # 실행권은 즉시 철회하고, 같은 파일 ID가 확인되는 임시 영역만 재확인한다.
        for eid, (journal, deadline) in list(self._retiring.items()):
            try:
                if journal.cleanup():
                    del self._retiring[eid]
                    continue
            except (OSError, DomainError):
                pass
            if time.monotonic() >= deadline:
                self.blocked = True
                del self._retiring[eid]

    def _release(self, item, state):
        item.proposal["state"] = state
        if item.journal:
            try:
                item.journal.write(state)
                self._retiring[item.plan["execution_id"]] = (item.journal, time.monotonic() + 300)
                self._retire()
            except (OSError, DomainError):
                self.blocked = True
            finally:
                self.storage.release(item.plan["reservation_id"])
        if self.active is item:
            self.active = None

    def _invalidate(self, scope):
        if self._running(scope):
            raise busy()
        item = self.pending.get(scope.proposal_id)
        if item and item.state in ("pending_approval", "prepared"):
            self._release(item, "invalidated")
        scope.proposal_id = None

    def _get(self, cid, generation, *, native=False):
        scope = self.scopes.get(cid)
        if scope is None or scope.generation != generation or scope.test_only and not native:
            raise stale()
        self.db.read(lambda con: _project(con, scope.project))
        return scope

    def check_cached(self, data):
        with self.lock:
            scope = self._get(data["conversation_id"], data["generation"])
            self.check_inputs(scope)

    def _discard(self, scope, retained=()):
        # 이전 세대의 미소비 제안·로그·선별 권한은 재사용하지 않는다.
        for ref, item in list(self.pending.items()):
            if item.scope is not scope or self.active is item:
                continue
            if any(row["reference_id"] in retained for row in item.references):
                continue
            self.pending.pop(ref, None)
            if item.plan:
                self.executions.pop(item.plan["execution_id"], None)

    def _drop(self, scope):
        # 진행 중인 실행은 네이티브 중지·종료 영수증을 처리할 수 있을 때까지 남겨 둔다.
        if self._running(scope):
            self.stop(self.active.plan["execution_id"])
        else:
            self._invalidate(scope)
        self.scopes.pop(scope.id, None)
        self._discard(scope)

    def _test_scope(self, project):
        self.db.read(lambda con: _project(con, project))
        if self.active:
            raise busy()
        for key, old in list(self.scopes.items()):
            if old.test_only:
                self._drop(old)
        scope = Scope(project, test_only=True)
        self.scopes[scope.id] = scope
        return scope

    def create(self, project):
        with self.lock:
            self.db.read(lambda con: _project(con, project))
            if self.active and self.active.consumed or len(self.scopes) >= 256:
                raise busy()
            if self.active:
                self._release(self.active, "invalidated")
            scope = Scope(project)
            self.scopes[scope.id] = scope
            return scope.public()

    def close(self, cid, generation):
        with self.lock:
            scope = self._get(cid, generation)
            if self._running(scope):
                raise busy()
            self._drop(scope)

    def revoke(self, project):
        with self.lock:
            for scope in list(self.scopes.values()):
                if scope.project == project:
                    if self._running(scope):
                        raise busy()
                    self._drop(scope)

    def revoke_document(self, document_id):
        # 문서 변경은 그 문서를 참조한 대화만 무효화한다.
        with self.lock:
            for scope in list(self.scopes.values()):
                if any(item.get("document_id") == document_id for item in scope.items.values()):
                    self._drop(scope)

    def _source_hash(self, project, target):
        # 승인 범위에는 실행 대상 밖의 원본도 포함한다. 정렬된 목록과 NTFS 지문만 읽는다.
        checksum = sha256()
        try:
            for item in self.profiler._items(project, [target["path"]]):
                checksum.update(encode([item.path, item.stamp.size, item.stamp.version]))
        except OSError:
            raise stale() from None
        return checksum.hexdigest()

    def _target(self, scope, target):
        if target["kind"] == "table":
            result, name = self.table(scope, target)
            return dict(kind="table", table_id=result["table_id"], document_id=result["document_id"],
                        version=result["version"], label=name + " · " + result["name"], sha256=digest(encode(result)))
        if target["kind"] == "memo":
            doc = TreeStore(self.db).get_document(target["document_id"])
            if (doc["project_id"] != scope.project or doc["kind"] != "memo"
                    or doc["version"] != target["version"]):
                raise stale()
            return dict(target, label=doc["name"], sha256=digest(doc["body"]["text"].encode()))
        if target["kind"] == "result":
            # 직전 세대에서 생성한 결과 또는 현재 범위에 계속 남겨 둔 결과만 이어 간다.
            retained = any(info.get("reference_id") == target["reference_id"] for info in scope.items.values())
            for item in self.executions.values():
                if (item.scope is scope and item.state == "success"
                        and (retained or item.plan["generation"] == scope.generation)):
                    for ref in item.references:
                        if ref["reference_id"] == target["reference_id"]:
                            if ref["kind"] != "result":
                                raise stale()
                            if item.views:
                                view = item.views[ref["label"]]
                                verify_view(self.storage, scope.project, view)
                                return dict(kind="result", reference_id=target["reference_id"], **view)
                            path = "output/" + item.plan["execution_id"]
                            entry = self.storage.entry(scope.project, path)
                            if digest(encode(self.storage.outputs(item.journal.output))) != ref["manifest_sha256"]:
                                raise stale()
                            return dict(target, path=path, label=ref["label"], entry_version=entry["entry_version"],
                                        sha256=ref["manifest_sha256"])
            raise stale()
        entry = self.storage.entry(scope.project, target["path"])
        if entry["kind"] != target["kind"] or entry["entry_version"] != target["entry_version"]:
            raise stale()
        if target["path"].split("/")[0].casefold() == "output":
            raise DomainError("SCOPE_DENIED", "확정된 결과 참조를 선택해 주세요.")
        return dict(target, label=entry["name"] or "Data_Folder", sha256=self._source_hash(scope.project, target))

    def _selected_target(self, scope, target):
        # 제거된 폴더는 다시 읽지 않는다. 유지하는 대상은 요청의 새 버전으로
        # 바꿔치기할 수 없도록 기존 지문을 서버의 확정 원본과 먼저 대조한다.
        field = {"table": "table_id", "memo": "document_id", "result": "reference_id"}.get(
            target["kind"], "path")
        old = next((item for item in scope.items.values() if item["kind"] == target["kind"]
                    and item[field].casefold() == target[field].casefold()), None)
        if old is None:
            return self._target(scope, target)
        try:
            if self._target(scope, old) != old:
                raise stale()
        except (OSError, DomainError) as exc:
            self._drop(scope)
            raise stale() from exc
        if any(old.get(k) != v for k, v in target.items()):
            raise stale()
        return old

    def set_scope(self, cid, generation, targets, skill_id=None):
        with self.lock:
            scope = self._get(cid, generation)
            if self._running(scope):
                raise busy()
            if len(targets) > 20:
                raise DomainError("TOO_LARGE", "첨부는 20개까지 가능합니다.")
            skill = self.skills.get(skill_id) if skill_id else None
            if skill and scope.skill_id == skill_id and scope.skill_sha256 != skill["sha256"]:
                self._drop(scope)
                raise stale()
            counters = scope.counters.copy()
            items = {}
            seen = []
            for target in targets:
                info = self._selected_target(scope, target)
                if info["kind"] == "memo":
                    if any(t.get("document_id") == info["document_id"] for t in items.values()):
                        raise stale()
                    prefix = "memo"
                elif info["kind"] == "table":
                    if any(t.get("table_id") == info["table_id"] for t in items.values()):
                        raise stale()
                    prefix = "tbl"
                else:
                    path = _attachment_key(info)
                    if any(path[:len(other)] == other or other[:len(path)] == path for other in seen):
                        raise DomainError("STALE_SCOPE", "같은 파일 또는 상위 폴더가 이미 선택되었습니다.",
                                          conflict=info["label"])
                    seen.append(path)
                    prefix = "src"
                alias = next((key for key, old in scope.items.items() if old == info), None)
                if not alias:
                    counters[prefix] = counters.get(prefix, 0) + 1
                    alias = f"{prefix}_{counters[prefix]:02}"
                items[alias] = info
            views = [info["view_id"] for info in items.values() if "view_id" in info]
            if views and (len(views) != 2 or views[0] != views[1]):
                raise DomainError("SCOPE_DENIED", "같은 배치의 원본과 변환 결과를 함께 선택해 주세요.")
            self._invalidate(scope)
            self._discard(scope, {item["reference_id"] for item in items.values() if item["kind"] == "result"})
            skill_hash = skill["sha256"] if skill else None
            if (not scope.items.keys() <= items.keys() or
                    scope.skill_id and (scope.skill_id, scope.skill_sha256) != (skill_id, skill_hash)):
                scope.question = ""
                scope.history.clear()
            scope.counters = counters
            scope.skill_id, scope.skill_sha256 = skill_id, skill_hash
            scope.turn_id, scope.awaiting = None, False
            scope.pending_prompt, scope.rebuild, scope.direct_response = None, None, None
            scope.items = items
            scope.generation += 1
            return scope.public()

    def _manifest(self, scope, inputs):
        if not inputs or len(inputs) > 20 or len(inputs) != len(set(inputs)):
            raise stale()
        self.check_inputs(scope)
        snapshots = []
        count = total = 0
        for alias in inputs:
            item = scope.items.get(alias)
            if not item or item["kind"] == "memo":
                raise DomainError("SCOPE_DENIED", "허가된 입력만 지정해 주세요.")
            if "view_id" in item:
                files = item["files"]
            elif item["kind"] == "table":
                raw = self.table_bytes(scope, alias)
                item = dict(item, path=alias + ".json", entry_version=str(item["version"]))
                files = [dict(relative_path=item["path"], size_bytes=len(raw), sha256=digest(raw))]
            else:
                files = self.storage.snapshot(scope.project, item["path"], item["entry_version"],
                                              result=item["kind"] == "result")
            count += len(files)
            total += sum(record["size_bytes"] for record in files)
            if count > 500 or total > 4 << 30:
                raise DomainError("TOO_LARGE", "500개 파일 또는 4 GiB를 초과합니다.")
            kind = "folder" if item["kind"] == "result" else item["kind"]
            checksum = files[0]["sha256"] if kind in ("file", "table") else digest(encode(files))
            snapshots.append(dict(id=alias, kind=kind, label=item["label"], path=item["path"],
                                  entry_version=item["entry_version"], sha256=checksum, files=files))
            if "view_id" in item:
                snapshots[-1]["view_id"] = item["view_id"]
        return encode(snapshots)

    def _register(self, scope, manifest, *, tool=None, extra=None, batch_reservation=None, resuming=False, **fields):
        ref = str(uuid4())
        proposal = dict(proposal_id=ref, conversation_id=scope.id, generation=scope.generation, **fields,
                        expires_at=now() + 300000, state="pending_approval")
        self.pending[ref] = Pending(scope, proposal, manifest, tool=tool, extra=extra or {},
                                    batch_reservation=batch_reservation, resuming=resuming)
        scope.proposal_id = ref
        return proposal.copy()

    def propose(self, cid, generation, inputs, code, explanation, limits=None):
        """검토할 원문을 고정한다. 이 호출에는 실행 권한이 없다."""
        with self.lock:
            scope = self._get(cid, generation)
            self._invalidate(scope)
            if not 1 <= len(explanation) <= 2000:
                raise DomainError("VALIDATION_ERROR", "실행 제안의 길이가 올바르지 않습니다.")
            verify_python(code)
            actual = limits or LIMITS
            if actual.keys() != LIMITS.keys() or any(type(actual[k]) is not int or not 0 < actual[k] <= v
                                                      for k, v in LIMITS.items()):
                raise DomainError("VALIDATION_ERROR", "실행 한도가 올바르지 않습니다.")
            manifest = self._manifest(scope, inputs)
            return self._register(scope, manifest, kind="run_python", inputs=inputs, explanation=explanation,
                                  limits=actual, code=code, code_sha256=digest(code.encode()))

    def _item(self, ref):
        item = self.pending.get(ref)
        if not item:
            raise stale()
        return item

    def proposal(self, ref):
        with self.lock:
            item = self._item(ref)
            self._get(item.scope.id, item.proposal["generation"], native=True)
            if item.state in ("pending_approval", "prepared"):
                self._verify(item, item.proposal["generation"])
            else:
                self.check_inputs(item.scope)
            return item.proposal.copy()

    def reject(self, ref, generation):
        with self.lock:
            item = self._item(ref)
            self._get(item.scope.id, generation, native=True)
            if item.state not in ("prepared", "pending_approval") or generation != item.proposal["generation"]:
                raise stale()
            self._release(item, "rejected")

    def _verify(self, item, generation):
        if item.proposal["expires_at"] <= now():
            self._release(item, "expired")
            raise DomainError("EXPIRED", "실행 제안이 만료되었습니다.")
        scope = self._get(item.scope.id, generation, native=True)
        if scope.proposal_id != item.proposal["proposal_id"]:
            raise stale()
        try:
            self.check_inputs(scope)
            self._check_tool(item)
        except (OSError, DomainError) as exc:
            self._drop(scope)
            raise stale() from exc

    def prepare(self, ref, generation, environment_sha256=_MISSING):
        with self.lock:
            item = self._item(ref)
            if self._retiring:
                self._retire()
                if self._retiring:
                    raise busy()
            if self.blocked:
                raise DomainError("NOT_READY", "미완료 실행 복구를 확인해 주세요.")
            if (item.state not in ("pending_approval", "prepared")
                    or item.proposal["generation"] != generation):
                raise stale()
            if self.active and self.active is not item:
                raise busy()
            python = item.proposal["kind"] == "run_python"
            expected = json.loads(ENV_LOCK.read_bytes())["environment_sha256"] if python else _MISSING
            if environment_sha256 != expected:
                self._release(item, "invalidated")
                raise stale()
            self._verify(item, generation)
            if item.envelope:
                return item.envelope
            project = item.scope.project
            eid = str(uuid4())
            sizes = sum(f["size_bytes"] for src in json.loads(item.manifest) for f in src["files"])
            maximum = sum(f["size_bytes"] for src in json.loads(item.manifest)
                          if src["kind"] == "table" for f in src["files"])
            # LOG-02. Python 출력 로그는 표준 출력 16 MiB와 표준 오류 4 MiB를 함께 예약한다.
            maximum += sizes + item.proposal["limits"]["output_bytes"] + ((20 if python else 16) << 20)
            maximum += len(item.proposal.get("code", "").encode()) + len(item.manifest) + (4 << 20)
            if item.batch_reservation is not None:
                maximum = item.batch_reservation
            journal = Journal(self.storage, project, eid)
            prior = sum(result["size_bytes"] for result in item.extra.get("completed", ()))
            reservation = self.storage.reserve(project, eid, maximum, batch_id=item.proposal.get("batch_id"),
                                               prior_bytes=prior)
            try:
                plan = dict(item.proposal, state="prepared", project_id=project, execution_id=eid,
                            reservation_id=reservation, **item.extra,
                            manifest_sha256=digest(item.manifest),
                            manifest_bytes_base64=base64.b64encode(item.manifest).decode())
                if python:
                    plan["environment_sha256"] = expected
                if item.scope.skill_sha256:
                    plan["skill_sha256"] = item.scope.skill_sha256
                encoded = encode(plan)
                envelope = dict(plan_bytes_base64=base64.b64encode(encoded).decode(),
                                plan_sha256=digest(encoded))
                journal.begin(plan, envelope["plan_sha256"], item.manifest)
                for src in json.loads(item.manifest):
                    if src["kind"] == "table":
                        raw = self.table_bytes(item.scope, src["id"])
                        if digest(raw) != src["sha256"]:
                            raise stale()
                        journal.write_table(src["id"], raw)
            except BaseException:
                if hasattr(journal, "info"):
                    try:
                        journal.write("invalidated")
                        journal.cleanup()
                    except (OSError, DomainError):
                        self.blocked = True
                self.storage.release(reservation)
                raise
            item.plan, item.envelope, item.journal = plan, envelope, journal
            self.active = item
            item.proposal["state"] = "prepared"
            self.storage.diagnostic("prepared")
            return envelope

    def consume(self, ref, generation, plan_sha256, execution_id):
        with self.lock:
            item = self._item(ref)
            if (not item.plan or item.envelope["plan_sha256"] != plan_sha256
                    or item.plan["execution_id"] != execution_id or item.plan["generation"] != generation):
                raise stale()
            if item.consumed:
                scope = self._get(item.scope.id, generation, native=True)
                self.check_inputs(scope)
                return dict(execution_id=execution_id, first_consume=False, state=item.state)
            if item is not self.active or item.state != "prepared" or self.blocked:
                raise stale()
            self._verify(item, generation)
            if ("environment_sha256" in item.plan and
                    item.plan["environment_sha256"] != json.loads(ENV_LOCK.read_bytes())["environment_sha256"]):
                self._release(item, "invalidated")
                raise stale()
            if "batch_id" in item.plan and not item.resuming:
                BatchRecord(self.storage, item.scope.project, item.plan["batch_id"]).remember(item.plan)
            item.journal.write("running", consumed_at=now())
            item.proposal["state"] = "running"
            item.started = time.monotonic()
            item.consumed = True
            self.executions[execution_id] = item
            self.storage.diagnostic("consumed")
            return dict(execution_id=execution_id, first_consume=True, state=item.state)

    def _run(self, eid):
        if eid not in self.executions:
            raise DomainError("NOT_FOUND", "실행 기록을 찾을 수 없습니다.")
        return self.executions[eid]

    def observe(self, eid, elapsed, cpu, peak):
        with self.lock:
            item = self._run(eid)
            if not item.report and elapsed >= item.elapsed:
                item.elapsed = elapsed
                item.cpu_percent = cpu
                item.peak_memory_bytes = max(item.peak_memory_bytes, peak)

    def execution(self, eid):
        with self.lock:
            return self._run(eid).execution()

    def stop(self, eid):
        with self.lock:
            item = self._run(eid)
            if item.state == "running":
                item.journal.write("stopping")
                item.proposal["state"] = "stopping"
            return dict(state=item.state)

    def finish(self, eid, payload):
        with self.lock:
            item = self._run(eid)
            fingerprint = digest(encode(payload))
            if item.report_hash:
                if item.report_hash != fingerprint:
                    raise stale()
                return item.execution()
            if item.state not in ("running", "stopping"):
                raise stale()
            report = payload.copy()
            excerpt = report.pop("relay_excerpt")
            text = escaped(excerpt)
            if len(text.encode("utf-16-le")) > 32000:
                raise DomainError("TOO_LARGE", "실행 로그 발췌 한도를 초과했습니다.")
            outputs = sorted(report["outputs"], key=lambda row: row["path"])
            limits = item.plan["limits"]
            batch = "batch_id" in item.plan
            if item.plan.get("batch_id") != report.get("batch_id"):
                raise stale()
            if item.state == "stopping":
                report.update(state="stopped", error_code="STOPPED", outputs=outputs if batch else [])
            if report["state"] == "success":
                if (report["exit_code"] != 0 or report.get("error_code") or
                        any(channel["drain_incomplete"] for channel in report["log_stats"].values()) or
                        len(outputs) > limits["max_files"] or
                        sum(f["size_bytes"] for f in outputs) > limits["output_bytes"]):
                    raise DomainError("VALIDATION_ERROR", "종료 상태와 결과가 일치하지 않습니다.")
            if batch:
                self._finish_batch(item, report, outputs)
            elif item.proposal["kind"] == "tool_test":
                if report["outputs"]:
                    raise DomainError("VALIDATION_ERROR", "합성 표본 테스트의 결과는 게시할 수 없습니다.")
            elif report["state"] == "success" and (outputs or item.tool):
                self._finish_outputs(item, outputs)
            elif report["outputs"]:
                raise DomainError("VALIDATION_ERROR", "실패한 실행의 결과는 게시할 수 없습니다.")
            item.journal.write(report["state"], log_stats=report["log_stats"],
                               exit_code=report["exit_code"], error_code=report.get("error_code"),
                               report_sha256=fingerprint)
            item.elapsed = item.elapsed or int((time.monotonic() - item.started) * 1000)
            item.report = report
            item.report_hash = fingerprint
            item.relay_excerpt = excerpt.copy()
            item.proposal["state"] = report["state"]
            self.storage.release(item.plan["reservation_id"])
            self.active = None
            try:
                if not item.journal.cleanup():
                    self.blocked = True
            except (OSError, DomainError):
                self.blocked = True
            self.storage.diagnostic(item.state)
            if item.scope.id not in self.scopes:
                item.references.clear()
                self._discard(item.scope)
            # 소비된 실행의 참조·영수증은 유지하고 대용량 사본과 중복 직렬화본은 제거한다.
            item.envelope = {"plan_sha256": item.envelope["plan_sha256"]}
            item.plan = {k: item.plan[k] for k in ("execution_id", "generation", "batch_id", "pairs")
                         if k in item.plan}
            item.extra.clear()
            if not item.selection_sha256:
                item.manifest = b""
            return item.execution()
