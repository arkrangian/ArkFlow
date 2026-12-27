"""ISO-04 · 승인된 원문 해시와 게시 결정만 내부 실행 폴더에 기록한다."""
from hashlib import sha256
import json
import re
from pathlib import Path
from uuid import UUID

from server.domain.errors import DomainError
from . import ntfs


def encode(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()


def digest(raw):
    return sha256(raw).hexdigest()


def valid_id(value):
    try:
        return str(UUID(value)) == value
    except (ValueError, TypeError, AttributeError):
        return False


def _check_format(path, stream, size):
    """데스크톱의 실제 디코더 검사 이후에도 게시 직전 파일 종류를 대조한다."""
    from zipfile import ZipFile, BadZipFile
    import codecs

    def invalid_constant(_):
        raise ValueError

    ext = Path(path).suffix.lower()
    head = stream.read(16)
    stream.seek(0)
    if ext in (".csv", ".tsv", ".txt", ".json"):
        if head.startswith((b"MZ", b"PK\x03\x04")):
            return False
        try:
            if ext == ".json":
                if size > 16 * 1024 * 1024:
                    return False
                json.loads(stream.read().decode("utf8"), parse_constant=invalid_constant)
                return True
            decoder = codecs.getincrementaldecoder("utf8")()
            while block := stream.read(1024 * 1024):
                if "\0" in decoder.decode(block):
                    return False
            decoder.decode(b"", final=True)
            return True
        except (ValueError, RecursionError):
            return False
    if ext == ".png":
        return size <= 16 << 20 and head.startswith(b"\x89PNG\r\n\x1a\n")
    if ext in (".jpg", ".jpeg"):
        return size <= 16 << 20 and head.startswith(b"\xff\xd8\xff")
    if ext == ".xlsx" and head.startswith(b"PK\x03\x04"):
        try:
            with ZipFile(stream) as package:
                entries = package.infolist()
                return (len(entries) <= 10000 and sum(x.file_size for x in entries) <= 256 << 20
                        and "xl/workbook.xml" in package.namelist()
                        and all(not x.flag_bits & 1 for x in entries))
        except BadZipFile:
            return False
    return False


class Journal:
    def __init__(self, storage, project_id, execution_id):
        if not valid_id(project_id) or not valid_id(execution_id):
            raise DomainError("SCOPE_DENIED", "실행 기록 위치를 확인해 주세요.")
        self.storage = storage
        self.project_id = project_id
        self.execution_id = execution_id
        base = storage.base(project_id)
        self.record = base / ".internal/executions" / execution_id
        self.stage = base / ".internal/staging" / execution_id
        self.output = base / "Data_Folder/output" / execution_id

    def begin(self, plan, plan_sha256, manifest):
        for path in (self.record, self.stage):
            with self.storage.guard(path.parent):
                path.mkdir()
        with self.storage.guard(self.record), self.storage.guard(self.stage) as (_, stamp):
            self.info = dict(project_id=self.project_id, execution_id=self.execution_id,
                             proposal_id=plan["proposal_id"], plan_sha256=plan_sha256,
                             manifest_sha256=digest(manifest), stage_id=list(stamp.identity))
            for key in ("code_sha256", "environment_sha256", "tool_id", "config_sha256",
                        "batch_id", "selection_sha256", "source_execution_id", "skill_sha256"):
                if key in plan:
                    self.info[key] = plan[key]
            ntfs.atomic_write(self.record / "inputs.json", manifest)
            if plan.get("kind") == "tool_test":
                row, = json.loads(manifest)
                ntfs.atomic_write(self.record / row["path"], b"1")
            self.write("prepared")

    def write_table(self, alias, raw):
        if not re.fullmatch(r"tbl_[0-9]+", alias):
            raise DomainError("SCOPE_DENIED", "표 식별자를 확인해 주세요.")
        with self.storage.guard(self.record):
            ntfs.atomic_write(self.record / (alias + ".json"), raw)

    def write(self, state, **fields):
        updated = dict(self.info, state=state, **fields)
        with self.storage.guard(self.record):
            ntfs.atomic_write(self.record / "state.json", encode(updated), replace=True)
        self.info = updated

    def detached(self):
        with self.storage.guard(self.record):
            entries = ntfs.names(self.record)
            if "isolation.json" in entries:
                return False
            if "children" in entries:
                children = self.record / "children"
                with self.storage.guard(children):
                    for name in ntfs.names(children):
                        if not valid_id(name):
                            return False
                        with self.storage.guard(children / name):
                            if "isolation.json" in ntfs.names(children / name):
                                return False
            return True

    def cleanup(self):
        if not self.detached():
            return False
        with self.storage.guard(self.record):
            for name in ntfs.names(self.record):
                if re.fullmatch(r"(?:tbl_[0-9]+\.json|sample\.[a-zA-Z0-9]{1,16})", name):
                    with ntfs.pin(self.record / name, folder=False, mutation=True) as (handle, _):
                        ntfs.remove(handle)
        with self.storage.guard(self.stage.parent):
            if not self.stage.exists():
                return True
            with self.storage.guard(self.stage) as (_, stamp):
                if self.info["stage_id"] != list(stamp.identity):
                    return False
            self.storage.remove_stage(self.project_id, self.execution_id,
                                      expected_identity=tuple(self.info["stage_id"]))
        return True

    def publish(self, outputs):
        source = self.stage / "output"
        with self.storage.guard(self.stage) as (_, stamp):
            if (self.info["stage_id"] != list(stamp.identity) or not self.detached()
                    or self.storage.outputs(source) != outputs):
                raise DomainError("STALE_SCOPE", "게시 대상이 변경되었습니다.")
            for item in outputs:
                with self.storage.reader(source / item["path"]) as stream:
                    if not _check_format(item["path"], stream, item["size_bytes"]):
                        raise DomainError("VALIDATION_ERROR", "실제 결과 형식을 확인해 주세요.")
            with self.storage.guard(self.record):
                ntfs.atomic_write(self.record / "outputs.json", encode(outputs))
            self.write("publishing", outputs_sha256=digest(encode(outputs)))
            self.storage.publish(self.project_id, self.execution_id, outputs)

    def recover(self):
        with self.storage.guard(self.record):
            names = set(ntfs.names(self.record))
            if "state.json" not in names and names & {"batch.json", "request.json"}:
                # 항목별 publishing 판정은 데스크톱의 복구기가 담당한다. 실행 권한은 복구하지 않는다.
                return self.detached() and not self.stage.exists()
        with self.storage.reader(self.record / "state.json") as stream:
            raw = stream.read(65537)
            if len(raw) > 65536:
                return False
            self.info = json.loads(raw)
        if (self.info["project_id"] != self.project_id or self.info["execution_id"] != self.execution_id
                or not self.detached()):
            return False
        with self.storage.guard(self.stage.parent):
            if self.stage.exists():
                with self.storage.guard(self.stage) as (_, stamp):
                    if list(stamp.identity) != self.info["stage_id"]:
                        return False
        state = self.info["state"]
        if state == "publishing":
            with self.storage.reader(self.record / "outputs.json") as stream:
                raw = stream.read((4 << 20) + 1)
            if len(raw) > 4 << 20 or digest(raw) != self.info["outputs_sha256"]:
                return False
            with self.storage.guard(self.output.parent):
                if self.output.exists():
                    if self.storage.outputs(self.output) != json.loads(raw):
                        return False
                    state = "success"
                else:
                    state = "failed"
            self.write(state, recovered=True)
        elif state in ("running", "prepared", "stopping"):
            self.write("failed", error_code="INTERRUPTED", recovered=True)
        elif state not in ("success", "failed", "stopped", "expired", "invalidated", "rejected"):
            return False
        return self.cleanup()
