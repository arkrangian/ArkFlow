"""첨부한 원본의 확정 버전만 읽어 검토 가능한 문맥을 만든다."""
import codecs
from hashlib import sha256
import json
import re
from uuid import uuid4

from server.domain.errors import DomainError
from server.domain.harness.budget import MAX_UNITS, compose, execution_log, fit_page, section, units
from server.domain.harness.protocol import READ_TOOLS, parse
from server.domain.tables.geometry import sheet_prefix
from .batch_journal import verify_view
from .journal import encode
from .tree import TreeStore


TOOL_GUIDE = """로컬 도구는 네이티브에서 검증된 tools의 tool_id만 사용하고 입력·실행 승인 없이는 실행되지 않습니다.
명령줄이나 경로를 제안하지 마세요. 단일 파일은 input_id, 배치는 실제 selection_ref 중 하나만 씁니다.
```text
<arkflow_tool name="run_local_tool">
<meta>{"tool_id":"등록된 ID","selection_ref":"받은 별칭","explanation":"선별한 파일을 변환합니다."}</meta>
</arkflow_tool>
```
배치가 필요하면 먼저 승인 대상 Python으로 UTF-8 selection.json을 출력 폴더에 만드세요. 형식은 아래와 같습니다.
{"schema":2,"pairs":[{"pair_id":"P001","source":{"input_id":"src_01","path":"one.csv"},"tool_input":{"input_id":"src_02","path":"one.bin"}}]}
두 역할 모두 원본 폴더 ID와 해당 폴더 안의 상대경로입니다. 파일 중복 없이 1~200쌍, 최대 1 MiB입니다.
pair_id는 대소문자 무시 고유한 영숫자·밑줄·하이픈 1~48자로 지정하세요. 선정 기준이 불명확하면 먼저 물어보세요."""


def _stale():
    return DomainError("STALE_SCOPE", "대화 범위나 순서가 바뀌었습니다. 선택한 자료를 다시 확인해 주세요.")


def _memo_page(text, offset, limit):
    raw = text.encode("utf-16-le")
    if offset * 2 > len(raw):
        raise _stale()
    try:
        raw[:offset * 2].decode("utf-16-le")
    except UnicodeError:
        raise _stale() from None
    piece = raw[offset * 2:(offset + limit) * 2].decode("utf-16-le", "ignore")
    end = offset + units(piece)
    if end == offset and end * 2 < len(raw):
        raise DomainError("VALIDATION_ERROR", "한 문자를 온전히 읽도록 길이를 늘려 주세요.")
    return dict(text=piece, next_offset=end if end * 2 < len(raw) else None)


def _alias(items, path):
    for key, item in items.items():
        if "view_id" in item:
            continue
        root = item.get("path")
        if root is not None and (path == root or path.startswith(root + "/")
                                 or not root and not path.startswith("output/")):
            return key
    raise _stale()


class Relay:
    def invalidate_skill(self, skill_id):
        with self.lock:
            for cid, scope in list(self.scopes.items()):
                if scope.skill_id == skill_id:
                    self._drop(scope)

    def table(self, scope, target):
        def read(conn):
            return conn.execute(
                """SELECT t.result_json,d.name FROM ai_tables t JOIN documents d ON d.id=t.document_id
                   WHERE t.id=? AND d.project_id=? AND d.deleted_at IS NULL AND d.kind='sheet'
                     AND d.version=? AND t.good_version=d.version AND t.attempted_version=d.version
                     AND t.error_code IS NULL""",
                (target["table_id"], scope.project, target["version"])).fetchone()
        row = self.db.read(read)
        if not row or not row[0]:
            raise _stale()
        result = json.loads(row[0])
        if result["table_id"] != target["table_id"] or result["version"] != target["version"]:
            raise _stale()
        return result, row[1]

    def table_bytes(self, scope, alias):
        result, _ = self.table(scope, scope.items[alias])
        return encode(dict(result, input_id=alias))

    def _memo(self, scope, target):
        doc = TreeStore(self.db).get_document(target["document_id"])
        if doc["project_id"] != scope.project or doc["kind"] != "memo" or doc["version"] != target["version"]:
            raise _stale()
        return doc["body"]["text"]

    def check_inputs(self, scope):
        try:
            return self._checked_inputs(scope)
        except (DomainError, OSError) as exc:
            if isinstance(exc, DomainError) and exc.code in ("BUSY", "NOT_READY"):
                raise
            self._drop(scope)
            raise _stale() from exc

    def _checked_inputs(self, scope):
        for target in scope.items.values():
            if self._target(scope, target) != target:
                raise _stale()
        if scope.skill_id:
            skill = self.skills.get(scope.skill_id)
            if skill["sha256"] != scope.skill_sha256:
                raise _stale()
            return {k: v for k, v in skill.items() if k != "is_default"}
        return None

    def check_replay(self, cid, request, response):
        with self.lock:
            self._replay(cid, request, response)

    def _replay(self, cid, request, response):
        # 중복 요청은 상태를 진행시키지 않지만 오래된 권한도 복원하면 안 된다.
        scope = self._get(cid, request["generation"])
        self.check_inputs(scope)
        turn = response.get("prompt", response).get("turn_id", request.get("turn_id") or request.get("direct_id"))
        proposal = response.get("proposal")
        if scope.turn_id != turn or proposal and (scope.proposal_id != proposal["proposal_id"]
                or self.proposal(proposal["proposal_id"])["state"] != "pending_approval"):
            raise _stale()

    def _samples(self, scope, items):
        # 모든 표의 열·병합 정보를 큰 표본 행보다 먼저 예약한다. 원본 JSON은 자르지 않는다.
        examples = []
        for alias, info in items.items():
            if info["kind"] != "table":
                continue
            result, _ = self.table(scope, info)
            if result["schema"] == 2:
                rows = result["rows"]
                meta = {k: v for k, v in result.items() if k not in ("rows", "merges")}
                yield "table", dict(meta, input_id=alias, total=len(rows), merges=result["merges"][:100],
                                    merges_truncated=len(result["merges"]) > 100)
                examples.extend(("row", dict(input_id=alias, row=row)) for row in rows[:30])
            else:
                records = result["records"]
                meta = {k: v for k, v in result.items() if k != "records"}
                yield "table", dict(meta, input_id=alias, total=len(records))
                examples.extend(("record", dict(input_id=alias, record=record)) for record in records[:20])
        paths = [info["path"] for info in items.values() if "path" in info and "view_id" not in info]
        if paths:
            inventory = self.profiler.inventory(scope.project, paths)
            profile = self.profiler.profile(scope.project, paths)
            groups = inventory.pop("groups")
            yield "inventory", dict(inventory, inputs=[_alias(scope.items, path) for path in paths], groups=len(groups), omitted_samples=len(profile["omissions"]))
            for sample in profile["samples"]:
                yield "sample", dict(sample, input_id=_alias(scope.items, sample["path"]))
            for group in groups[:30]:
                entries = group.pop("files")
                yield "group", dict(group, examples=[dict(entry, input_id=_alias(scope.items, entry["path"]))
                                                     for entry in entries[:3]])
        yield from examples
        for alias, info in items.items():
            if info["kind"] == "memo":
                yield "memo", dict(input_id=alias, **_memo_page(self._memo(scope, info), 0, 8000))

    def _examples(self, scope, target, alias=None):
        # 매니페스트·열 정보는 필수로 보존하고, 긴 샘플은 일반 표본과 함께 예산에 맞춰 싣는다.
        samples = self.profiler.view_profile(scope.project, target)
        keys = ("path", "file_ref", "column_count", "omitted", "kind", "truncated")
        summary = [{key: item[key] for key in keys if key in item} for item in samples]
        for head, sample in zip(summary, samples, strict=True):
            columns = sample.get("columns", [])
            head["columns"] = [col[:128] for col in columns[:20]]
            if len(columns) > 20 or any(len(col) > 128 for col in columns):
                head["truncated"] = True
        result = section("representative", dict(label=target["label"], input_id=alias, samples=summary))
        return result, [("sample", dict(sample, input_id=alias)) for sample in samples]

    def _prompt(self, scope, question, required=(), history=(), examples=(), *, read=None,
                full=False, confirming=None, code=None, failed=False):
        """완성한 문자열과 전송 후보를 함께 반환한다. 응답 검증이 끝나야 후보가 확정된다."""
        skill = self.check_inputs(scope)
        attachments = scope.public()["attachments"]
        confirmed = confirming or dict(rules=scope.delivered_rules, items=scope.delivered_items,
                                       skill=scope.delivered_skill_sha256)
        delta = not full and confirmed["rules"]
        mode = "delta" if delta else "full"
        spec = dict(question=question, required=required, history=history, examples=examples,
                    read=read, code=code, failed=failed)
        added = [key for key in scope.items if key not in confirmed["items"]]
        removed = [key for key in confirmed["items"] if key not in scope.items]
        changed_skill = scope.skill_sha256 != confirmed["skill"]
        changed = {key: item for key, item in scope.items.items() if not delta or not confirmed["items"].get(key)}
        parts = []
        if delta and (added or removed or changed_skill):
            parts.append(section("scope_changed", dict(added=added, removed=removed, skill_changed=changed_skill,
                         rule="제거 또는 교체된 자료·스킬과 그에 근거한 과거 결과를 사용하지 마세요.")))
        if delta and not changed_skill:
            skill = None
        followup = read is not None or bool(required)
        if code is not None and (failed or not delta):
            parts.append(section("current_code", code))
        parts.extend(required)
        samples = list(examples)
        virtual = {alias: target for alias, target in changed.items() if "view_id" in target}
        raw = [alias for alias, target in scope.items.items() if target["kind"] in ("folder", "file")]
        if self.tools and raw and (not delta or any(alias in added for alias in raw)):
            if not delta:
                parts.append(TOOL_GUIDE.replace("src_02", raw[min(1, len(raw) - 1)]).replace("src_01", raw[0]))
            parts.append(section("tools", [
                dict(tool_id=head["tool_id"], label=head["label"], extensions=head["extensions"])
                for head in self.tools.values()]))
        if virtual:
            parts.append("연결된 가상 폴더는 집계 Python 입력 전용입니다. 다시 선별하거나 로컬 도구에 넘기지 마세요.")
            parts.append(section("views", dict(
                inputs={alias: target["label"] for alias, target in virtual.items()},
                pair_ids=next(iter(virtual.values()))["pairs"], missing=0,
                manifest="각 폴더 manifest.json의 files에서 pair_id로 짝을 찾아 staged_name을 읽으세요.")))
            for alias, target in virtual.items():
                header, subset = self._examples(scope, target, alias)
                parts.append(header)
                samples.extend(subset)
        ask = "" if delta and followup else question
        if read is not None:
            if read["tool"] in ("list_files", "read_columns", "read_csv_slice", "read_table"):
                base = compose(attachments, ask, skill, parts, mode=mode)
                spec["read"] = fit_page(read, MAX_UNITS - base["utf16_units"] - 1)
            parts.append(section("read_result", spec["read"]))
        samples.extend(self._samples(scope, changed))
        if not delta:
            samples.extend(("previous", text) for text in reversed(history))
        sent = set(virtual)
        response = compose(attachments, ask, skill, parts, samples, mode=mode, sent=sent)
        if not any(o["section"] in ("inventory", "sample") for o in response["omissions"]):
            sent.update(key for key, target in changed.items() if "path" in target)
        receipt = dict(rules=True, skill=scope.skill_sha256, items={
            alias: bool(alias in sent or confirmed["items"].get(alias)) for alias in scope.items})
        self.check_inputs(scope)
        self._get(scope.id, scope.generation)
        return dict(response, turn_id=str(uuid4())), receipt, spec

    @staticmethod
    def _advance(scope, prepared, history):
        prompt, scope.pending_prompt, scope.rebuild = prepared
        scope.turn_id = prompt["turn_id"]
        scope.question = scope.rebuild["question"]
        scope.history = history[-4:]
        scope.awaiting = True
        return prompt

    def prompt(self, cid, generation, question, continue_from=None, full_context=False, rebuild_turn_id=None):
        with self.lock:
            scope = self._get(cid, generation)
            if rebuild_turn_id:
                if (not full_context or question or continue_from or not scope.awaiting
                        or scope.turn_id != rebuild_turn_id or not scope.rebuild):
                    raise _stale()
                prepared = self._prompt(scope, **scope.rebuild, full=True)
                return self._advance(scope, prepared, scope.history)
            if not question or question.isspace():
                raise DomainError("VALIDATION_ERROR", "질문을 입력해 주세요.")
            if continue_from is not None and continue_from != scope.turn_id:
                raise _stale()
            history = scope.history
            prepared = self._prompt(scope, question, history=history, full=full_context)
            self._invalidate(scope)
            return self._advance(scope, prepared, history)

    def _read(self, scope, frame):
        meta = frame.meta
        target = scope.items.get(meta["input_id"])
        kind = target and target["kind"]
        if frame.name in ("list_files", "read_columns", "read_csv_slice"):
            if kind not in ("folder", "file", "result") or frame.name == "list_files" and kind == "file":
                raise DomainError("SCOPE_DENIED", "조회할 파일 또는 폴더의 첨부 ID를 확인해 주세요.")
            page = self.profiler.query(scope.project, target, frame.name, meta)
            return dict(page, input_id=meta["input_id"], tool=frame.name)
        offset, limit = meta["offset"], meta["limit"]
        if frame.name == "read_table" and kind == "table":
            table = self.table(scope, target)[0]
            key = "rows" if table["schema"] == 2 else "records"
            items = table[key]
            end = offset + limit
            more = end < len(items)
            # offset은 빈 줄 생략 후 배열에서의 위치다. rows[].r은 1부터 센 원래 시트 행이다.
            result = {key: items[offset:end], "schema": table["schema"], "has_more": more,
                      "next_offset": end if more else None, "truncated_reason": None}
        elif frame.name == "read_memo" and kind == "memo":
            result = _memo_page(self._memo(scope, target), offset, limit)
        else:
            raise DomainError("SCOPE_DENIED", "첨부 ID와 조회 종류를 확인해 주세요.")
        return dict(result, input_id=meta["input_id"], offset=offset, tool=frame.name)

    def _citations(self, scope, answer):
        cells = {}
        for alias, target in scope.items.items():
            if target["kind"] != "table":
                continue
            result = self.table(scope, target)[0]
            name = result["sheet_name"]
            prefix = sheet_prefix(name)
            quoted = "'" + name.replace("'", "''") + "'"
            # 시트명은 사용자 입력이다. 인용 여부와 무관하게 리터럴로만 매칭한다.
            pattern = (r"(?<![\w.])(?:" + re.escape(quoted) + "|" + re.escape(name)
                       + r")!([A-Za-z]{1,3})([1-9][0-9]{0,6})(?![A-Za-z0-9_])")
            addresses = {}
            for hit in re.finditer(pattern, answer):
                col, row = hit[1].upper(), hit[2]
                addresses[prefix + col + row] = (col, int(row))
            if not addresses:
                continue
            if result["schema"] == 2:
                cols = set(result["cols"])
                rows = {row["r"] for row in result["rows"]}
                matches = (addr for addr, (col, row) in addresses.items() if col in cols and row in rows)
            else:
                # 레코드형은 병합 앵커·값 상속에 의해 비직사각형일 수 있다.
                sources = {cell["source_cell"] for record in result["records"] for cell in record["cells"]}
                matches = (addr for addr in addresses if addr in sources)
            for addr in matches:
                cells.setdefault(addr, {})[alias] = dict(
                    attachment_id=alias, document_id=result["document_id"], sheet_id=result["sheet_id"],
                    version=result["version"], source_cell=addr)
        found = []
        for matches in cells.values():
            if len(matches) == 1:
                found.extend(matches.values())
                if len(found) >= 100:
                    break
        return found

    def reply(self, cid, generation, turn_id, reply, direct_id=None):
        with self.lock:
            if bool(turn_id) == bool(direct_id):
                raise DomainError("VALIDATION_ERROR", "대기 중인 응답 또는 직접 입력 중 하나를 선택해 주세요.")
            scope = self._get(cid, generation)
            self.check_inputs(scope)
            if direct_id:
                fingerprint = sha256(reply.encode()).hexdigest()
                if direct_id in scope.directs:
                    if scope.directs[direct_id] != (generation, fingerprint):
                        raise DomainError("VERSION_CONFLICT", "직접 입력 식별자의 내용이 달라졌습니다.")
                    if not scope.direct_response:
                        raise _stale()
                    latest, result = scope.direct_response
                    if latest != direct_id:
                        raise _stale()
                    self._replay(cid, dict(generation=generation, direct_id=direct_id), result)
                    return result
                if scope.awaiting or len(scope.directs) >= 4096:
                    raise _stale()
                current = self.pending.get(scope.proposal_id)
                if current and current.state in ("pending_approval", "prepared", "running", "publishing"):
                    raise DomainError("BUSY", "이전 제안을 먼저 검토해 주세요.")
            elif scope.turn_id != turn_id or not scope.awaiting:
                raise _stale()
            frame = parse(reply)
            confirming = None if direct_id else scope.pending_prompt
            question = "직접 붙여넣은 응답" if direct_id else scope.question
            prepared = None
            if not frame:
                result = dict(status="final", answer=reply, citations=self._citations(scope, reply))
                history = [*scope.history, dict(question=question, answer=reply)]
            elif frame.name in READ_TOOLS:
                read = self._read(scope, frame)
                prepared = self._prompt(scope, question, history=scope.history, read=read, confirming=confirming)
                history = [*scope.history, prepared[2]["read"]]
                result = dict(status="read_result", prompt=prepared[0])
            else:
                if frame.name == "run_local_tool":
                    proposal = self.propose_tool(scope, frame.meta)
                else:
                    proposal = self.propose(cid, generation, frame.meta["inputs"], frame.code, frame.meta["explanation"])
                result = dict(status="pending_approval", proposal=proposal)
                history = scope.history
            if confirming:
                scope.delivered_rules = True
                scope.delivered_items = confirming["items"]
                scope.delivered_skill_sha256 = confirming["skill"]
            if prepared:
                self._advance(scope, prepared, history)
            else:
                scope.rebuild = scope.pending_prompt = None
                scope.awaiting = False
                scope.turn_id = turn_id or direct_id
                scope.question = question
                scope.history = history[-4:]
            if direct_id:
                scope.directs[direct_id] = generation, fingerprint
                scope.direct_response = direct_id, result
            return result

    def relay_result(self, cid, generation, execution_id):
        with self.lock:
            scope = self._get(cid, generation)
            item = self._run(execution_id)
            if (item.scope is not scope or item.plan["generation"] != generation or not item.report
                    or scope.proposal_id != item.proposal["proposal_id"] or scope.awaiting):
                raise _stale()
            log = execution_log(item.report, item.relay_excerpt)
            execution = dict(execution_id=execution_id, references=item.references)
            if item.selection_sha256:
                execution.update(selection_ref=item.references[0]["reference_id"])
            if "batch_id" in item.plan:
                execution.update(batch_id=item.plan["batch_id"], completed_count=len(item.report["outputs"]),
                                 total_count=len(item.plan["pairs"]))
            required = [log, section("execution", execution)]
            examples = []
            if item.views:
                view = item.views["converted_results"]
                verify_view(self.storage, scope.project, view)
                header, examples = self._examples(scope, view)
                verify_view(self.storage, scope.project, view)
                required.append(header)
            prepared = self._prompt(scope, scope.question, required, scope.history, examples,
                                    code=item.proposal.get("code"), failed=item.state != "success")
            history = [*scope.history, dict(code=item.proposal.get("code"), log=log)]
            scope.proposal_id = None
            return self._advance(scope, prepared, history)

    def read_log(self, eid, offset, limit_bytes, stream="stdout"):
        with self.lock:
            item = self._run(eid)
            if not item.report:
                raise DomainError("BUSY", "실행 종료 후 로그를 읽을 수 있습니다.")
            if stream not in ("stdout", "stderr"):
                raise DomainError("VALIDATION_ERROR", "로그 종류를 확인해 주세요.")
            stats = item.report["log_stats"][stream]
            stored = min(stats["stored_bytes"], (4 if stream == "stderr" else 16) * 1024**2)
            if not 0 <= offset <= stored or not 4 <= limit_bytes <= 65536:
                raise DomainError("VALIDATION_ERROR", "로그 범위를 확인해 주세요.")
            raw = b""
            if stored:
                try:
                    with self.storage.reader(item.journal.record / f"{stream}.log") as source:
                        source.seek(offset)
                        raw = source.read(min(limit_bytes, stored - offset))
                except FileNotFoundError:
                    # 이전 기록이나 정리된 로그여도 원래 수집량은 보존한다.
                    return dict(text="", next_offset=0, eof=True, stored_bytes=0, total_bytes=stats["total_bytes"])
                if offset < stored and not raw:
                    raise _stale()
            end = offset + len(raw)
            decoder = codecs.getincrementaldecoder("utf-8")("replace")
            text = decoder.decode(raw, final=end == stored == stats["total_bytes"])
            # 중간 페이지의 미완성 문자는 다음 요청에 넘기고, 보관 상한에서 잘린 끝부분은 버린다.
            if end < stored:
                end -= len(decoder.getstate()[0])
            return dict(text=text, next_offset=end, eof=end == stored,
                        stored_bytes=stored, total_bytes=stats["total_bytes"])
