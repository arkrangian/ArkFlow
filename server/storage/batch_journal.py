"""BAT-02 · 호스트가 확정한 배치 상태와 서버의 별도 승인 기록을 대조한다."""
from hashlib import file_digest
import json
import re

from server.domain.errors import DomainError
from server.domain.harness.selection import decode_pairs, strict_object, verify_csv
from .journal import Journal, digest, encode, valid_id
from .ntfs import atomic_write, components, inspect, pin, validate_name


def stale():
    return DomainError("STALE_SCOPE", "선별 원본, 도구 설정 또는 변환 결과가 변경되었습니다. 다시 확인해 주세요.")


def bounded(storage, path, size=1 << 20):
    try:
        with storage.reader(path) as source:
            data = source.read(size + 1)
        if len(data) > size:
            raise DomainError("TOO_LARGE", "검증 파일의 크기 한도를 초과했습니다.")
        return data
    except OSError:
        raise stale() from None


def selection(data, manifest):
    pairs = decode_pairs(data)
    members = {}
    for entry in manifest:
        path = entry["path"]
        if (entry["kind"] != "folder" or "view_id" in entry
                or path.split("/")[0].casefold() == "output"):
            continue
        for row in entry["files"]:
            rel = row["relative_path"]
            full = f"{path}/{rel}" if path else rel
            members[entry["id"], rel] = dict(row, source_path=full)
    seen, chosen = set(), []
    for pair in pairs:
        validate_name(pair["pair_id"])
        record = dict(pair_id=pair["pair_id"])
        for role in ("source", "tool_input"):
            part = pair[role]
            components(part["path"])
            found = members.get((part["input_id"], part["path"]))
            if found is None or found["source_path"].casefold() in seen:
                raise DomainError("SCOPE_DENIED", "승인된 원본 폴더의 파일을 한 번씩만 지정해 주세요.")
            seen.add(found["source_path"].casefold())
            record[role] = found
        chosen.append(record)
    return pairs, chosen


def read_selection(storage, project, eid, expected, manifest):
    origin = Journal(storage, project, eid)
    status = strict_object(bounded(storage, origin.record / "state.json", 65536))
    outputs = bounded(storage, origin.record / "outputs.json", 4 << 20)
    raw = bounded(storage, origin.output / "selection.json")
    if (status.get("project_id") != project or status.get("execution_id") != eid
            or status.get("state") != "success" or not status.get("code_sha256")
            or status.get("outputs_sha256") != digest(outputs) or digest(raw) != expected):
        raise stale()
    if dict(path="selection.json", size_bytes=len(raw), sha256=expected) not in json.loads(outputs):
        raise stale()
    return selection(raw, manifest)


def views(rows, batch_id, hashes=None):
    """매니페스트의 길이는 변환 전에도 계산 가능하다. 해시는 항상 64자리다."""
    originals, converted = [], []
    for row in rows:
        name, src = row["pair_id"], row["source"]
        ext = src["relative_path"].rpartition("/")[2].rpartition(".")
        suffix = "." + ext[2] if ext[1] else ""
        originals.append(dict(pair_id=name, source_path=src["source_path"], source_sha256=src["sha256"],
                              staged_name=validate_name(name + suffix)))
        converted.append(dict(pair_id=name, source_path=f"output/{batch_id}/{name}/result.csv",
                              source_sha256=hashes[name] if hashes else "0" * 64,
                              staged_name=name + ".csv"))
    for records in (originals, converted):
        if any(record["staged_name"].casefold() == "manifest.json" for record in records):
            raise DomainError("VALIDATION_ERROR", "매니페스트와 중복되는 이름을 사용할 수 없습니다.")
    return {"selected_source": originals, "converted_results": converted}


def manifest_bytes(records):
    raw = encode(dict(schema=2, files=records))
    if len(raw) > 1 << 20:
        raise DomainError("TOO_LARGE", "선별 결과의 매니페스트가 1 MiB를 넘습니다.")
    return raw


def _selected_source(storage, path, row, *, publish=False):
    # 선택한 원본의 실제 본문 해시는 최종 매니페스트 작성 시 한 번만 계산한다.
    with storage.guard(path.parent), pin(path, folder=False, freeze=publish) as (handle, stamp):
        if stamp.version != row["entry_version"] or stamp.size != row["size_bytes"]:
            raise stale()
        if publish:
            with path.open("rb") as stream:
                checksum = file_digest(stream, "sha256").hexdigest()
            if inspect(handle) != stamp:
                raise stale()
            return checksum


def make_views(storage, project, bid, rows, outputs):
    folder = Journal(storage, project, bid).record / "views"
    data = storage.base(project) / "Data_Folder"
    originals = {row["source"]["source_path"]: row["source"] for row in rows}
    lengths = {row["source"]["source_path"]: row["source"]["size_bytes"] for row in rows}
    lengths.update({f"output/{bid}/" + o["path"]: o["size_bytes"] for o in outputs})
    hashes = {o["path"].split("/")[0]: o["sha256"] for o in outputs}
    targets = {}
    for view, records in views(rows, bid, hashes).items():
        if view == "selected_source":
            for entry in records:
                path = entry["source_path"]
                entry["source_sha256"] = _selected_source(storage, data / path, originals[path], publish=True)
        raw = manifest_bytes(records)
        with storage.guard(folder / view, create=True):
            atomic_write(folder / view / "manifest.json", raw, replace=True)
        files = [dict(relative_path=entry["staged_name"], source_path=entry["source_path"],
                      size_bytes=lengths[entry["source_path"]], sha256=entry["source_sha256"])
                 for entry in records]
        if view == "selected_source":
            for file in files:
                file["entry_version"] = originals[file["source_path"]]["entry_version"]
        files.append(dict(relative_path="manifest.json", source_path="manifest.json",
                          size_bytes=len(raw), sha256=digest(raw)))
        targets[view] = dict(view_id=bid, path=view, label=view, files=files,
                             entry_version=digest(raw), pairs=[entry["pair_id"] for entry in records])
    return targets


def verify_view(storage, project, view):
    base = storage.base(project)
    for row in view["files"]:
        if row["source_path"] == "manifest.json" and row["relative_path"] == "manifest.json":
            file = base / ".internal/executions" / view["view_id"] / "views" / view["path"] / "manifest.json"
        else:
            file = base / "Data_Folder" / row["source_path"]
        try:
            if view["path"] == "selected_source" and "entry_version" in row:
                _selected_source(storage, file, row)
                continue
            with storage.reader(file) as stream:
                if file_digest(stream, "sha256").hexdigest() != row["sha256"]:
                    raise stale()
        except OSError:
            raise stale() from None


class BatchRecord:
    KEYS = ("batch_id", "project_id", "tool_id", "config_sha256", "manifest_sha256",
            "selection_sha256", "source_execution_id")

    def __init__(self, storage, project, batch_id):
        self.storage = storage
        self.journal = Journal(storage, project, batch_id)

    def remember(self, plan):
        """경로나 인자·승인권을 보관하지 않는다. 원래 스냅샷은 첫 실행 기록으로 다시 찾는다."""
        payload = {key: plan[key] for key in self.KEYS}
        payload.update(first_execution_id=plan["execution_id"], skill_sha256=plan.get("skill_sha256"))
        with self.storage.guard(self.journal.record, create=True):
            atomic_write(self.journal.record / "request.json", encode(payload))

    def original(self):
        owner = strict_object(bounded(self.storage, self.journal.record / "request.json", 65536))
        if (owner.keys() != {*self.KEYS, "first_execution_id", "skill_sha256"}
                or owner["project_id"] != self.journal.project_id
                or owner["batch_id"] != self.journal.execution_id
                or not all(valid_id(owner[key]) for key in ("first_execution_id", "source_execution_id"))
                or not isinstance(owner["tool_id"], str)):
            raise stale()
        journal = Journal(self.storage, owner["project_id"], owner["first_execution_id"])
        state = strict_object(bounded(self.storage, journal.record / "state.json", 65536))
        raw = bounded(self.storage, journal.record / "inputs.json", 8 << 20)
        if (state.get("execution_id") != owner["first_execution_id"]
                or any(state.get(key) != owner[key] for key in self.KEYS)
                or state.get("skill_sha256") != owner["skill_sha256"]
                or not state.get("consumed_at") or digest(raw) != owner["manifest_sha256"]):
            raise stale()
        return owner, raw

    def completed(self, plan, *, starting=None):
        raw = bounded(self.storage, self.journal.record / "batch.json", 2 << 20)
        data = strict_object(raw)
        items = data.get("items")
        if (data.keys() != {*self.KEYS, "items"} or not all(data[key] == plan[key] for key in self.KEYS)
                or not isinstance(items, list) or len(items) != len(plan["pairs"])):
            raise stale()
        completed, children, approved = [], set(), {}
        allowed = {"pair_id", "state", "proposal_id", "execution_id", "child_execution_id",
                   "sha256", "size_bytes", "error_code", "updated_at"}
        for index, (row, pair) in enumerate(zip(items, plan["pairs"], strict=True)):
            if (not isinstance(row, dict) or row.keys() - allowed or row.get("pair_id") != pair["pair_id"]
                    or row.get("state") not in ("success", "pending", "failed", "stopped", "running")):
                raise stale()
            if row["state"] == "running":
                # 재개 첫 자식의 생성과 소비 사이에는 별도 WPF 승인으로 확정된 현재 행만 허용한다.
                if (not starting or index != len(completed) or index != starting["completed_count"]
                        or row.get("execution_id") != starting["execution_id"]
                        or row.get("proposal_id") != starting["proposal_id"]
                        or not valid_id(row.get("child_execution_id"))
                        or row["child_execution_id"] in children):
                    raise stale()
                continue
            if row["state"] != "success":
                continue
            if (index != len(completed) or type(row.get("size_bytes")) is not int
                    or not 0 < row["size_bytes"] <= 1 << 30
                    or not isinstance(row.get("sha256"), str)
                    or not re.fullmatch("[0-9a-f]{64}", row["sha256"])
                    or not all(valid_id(row.get(key)) for key in
                               ("child_execution_id", "execution_id", "proposal_id"))
                    or row["child_execution_id"] in children):
                raise stale()
            ids = {plan["batch_id"], row["proposal_id"], row["execution_id"], row["child_execution_id"]}
            if len(ids) != 4:
                raise stale()
            eid = row["execution_id"]
            if eid not in approved:
                attempt = Journal(self.storage, self.journal.project_id, eid)
                approval = strict_object(bounded(self.storage, attempt.record / "state.json", 65536))
                if (not approval.get("consumed_at") or approval.get("execution_id") != eid
                        or any(approval.get(key) != plan[key] for key in self.KEYS)):
                    raise stale()
                approved[eid] = approval["proposal_id"]
            if approved[eid] != row["proposal_id"]:
                raise stale()
            children.add(row["child_execution_id"])
            completed.append(dict(path=pair["pair_id"] + "/result.csv", size_bytes=row["size_bytes"],
                                  sha256=row["sha256"]))
        with self.storage.guard(self.journal.output.parent):
            found = self.storage.outputs(self.journal.output) if self.journal.output.is_dir() else []
        if found != sorted(completed, key=lambda o: o["path"]):
            raise stale()
        for output in completed:
            with self.storage.reader(self.journal.output / output["path"]) as stream:
                verify_csv(stream)
        return completed
