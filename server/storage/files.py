"""DAT-01~03. 같은 프로젝트의 저장소 변경과 스냅샷을 직렬화한다."""

from contextlib import ExitStack
import csv
from functools import wraps
import hashlib
import json
from pathlib import Path
from threading import RLock
from uuid import NAMESPACE_URL, UUID, uuid5

from server.domain.errors import DomainError
from server.domain.paging import page
from server.domain.profiling import BLOCK, TABLES, TEXT_BLOCK
from server.domain.tabular import TabularDetector, decode_text
from server.domain.tree import name_key
from .ntfs import (
    components, conflict, denied, guard, inspect, move, names, pin, reader, remove, unused,
    validate_name, validate_root,
)
from .quota import Quota, TERMINAL
from .output_labels import display_name

CHUNK = 8 * 1024 * 1024
MAX_INPUT = 4 * 1024**3
MAX_FILES = 500


def synchronized(method):
    @wraps(method)
    def run(self, *args, **kwargs):
        with self.lock:
            try:
                return method(self, *args, **kwargs)
            except FileNotFoundError as error:
                raise DomainError("NOT_FOUND", "해당 항목이 없습니다.") from error
            except FileExistsError as error:
                raise DomainError("NAME_CONFLICT", "이미 사용 중인 이름입니다.") from error
            except OSError as error:
                if error.winerror in (39, 112):
                    raise DomainError("QUOTA_EXCEEDED", "저장 공간이 부족합니다.") from error
                raise denied() from error
    return run


def check_id(value):
    try:
        if str(UUID(value)) != value:
            raise ValueError
    except ValueError:
        raise denied() from None


def _entry(relative, stamp):
    return dict(path=relative, name=relative.rsplit("/", 1)[-1] or "Data_Folder",
                kind="folder" if stamp.folder else "file", size_bytes=stamp.size,
                modified_at=(stamp.modified - 116444736000000000) // 10_000,
                entry_version=stamp.version)


def _temporary(name):
    return name.startswith((".", "~$")) or name.lower().endswith((".tmp", ".part"))


def _walk(path, prefix="", *, inputs=False, depth=0):
    """호출자와 각 재귀 프레임이 부모 핸들을 보유한다."""
    if depth >= 64:
        raise denied()
    for name in names(path):
        if inputs and _temporary(name):
            continue
        child = path / name
        relative = prefix + name
        with pin(child) as (_, stamp):
            if inputs and stamp.flags & 6:
                continue
            yield relative, stamp
            if stamp.folder:
                yield from _walk(child, relative + "/", inputs=inputs, depth=depth + 1)


def _remove_tree(target, expected, reviewed=None):
    """재귀 삭제 전수 확인 후 각 항목을 검증한 핸들로만 지운다."""
    with pin(target, mutation=True) as (handle, stamp):
        if stamp != expected:
            raise conflict()
        if stamp.folder:
            snapshot = dict(_walk(target))
            if reviewed is not None and snapshot != reviewed:
                raise conflict()
            for name in names(target):
                if name not in snapshot:
                    raise conflict()
                _remove_tree(target / name, snapshot[name])
        remove(handle)


def _source_row(relative, stamp):
    # INP-01. 실행 계획의 일반 파일은 본문을 열지 않는다. 지문 종류는 entry_version으로 구별한다.
    version = stamp.version
    return dict(relative_path=relative, size_bytes=stamp.size, entry_version=version, sha256=version)


def _hashed(path, relative, expected):
    with pin(path, folder=False, freeze=True) as (handle, stamp):
        if stamp != expected:
            raise conflict()
        with path.open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest()
            if inspect(handle) != stamp:
                raise conflict()
        return {"relative_path": relative, "size_bytes": stamp.size, "sha256": digest}


def _preview(path, source):
    suffix = path.suffix.casefold()
    if suffix not in {".txt", ".md", ".py", ".csv", ".tsv", ".json"}:
        return {"kind": "binary", "truncated": True}
    limit = BLOCK if suffix in TABLES else TEXT_BLOCK
    raw = source.read(limit + 1)
    truncated = len(raw) > limit
    try:
        if suffix not in TABLES:
            encoding, text = decode_text(raw[:limit], truncated)
            return dict(kind="text", encoding=encoding, text=text, truncated=truncated)
        detector = TabularDetector(suffix, raw[:limit], truncated, lambda: None)
    except ValueError:
        return {"kind": "binary", "truncated": True}
    columns = detector.header or []
    truncated |= detector.header is None or len(columns) > 50
    rows = []
    try:
        for row in detector.rows():
            if len(rows) == 100:
                truncated = True
                break
            truncated |= len(row) > 50
            rows.append(row[:50])
    except (ValueError, csv.Error):
        truncated = True
    return dict(kind="table", columns=columns[:50], rows=rows, truncated=truncated, **detector.metadata())


class Storage:
    def __init__(self, db):
        from .imports import Imports

        self.root = validate_root(db.path.parent.parent)
        self.db = db
        self.lock = RLock()
        self.quota = Quota(self.root, db, self.lock)
        self.imports = Imports(self)

    def guard(self, directory, *, create=False):
        return guard(self.root, directory, create=create)

    def reader(self, path):
        return reader(self.root, path)

    @synchronized
    def base(self, project_id, *, archived=False):
        check_id(project_id)
        row = self.db.read(lambda db: db.execute(
            "SELECT archived_at FROM projects WHERE id=?", (project_id,)).fetchone())
        if row is None:
            raise DomainError("NOT_FOUND", "프로젝트가 없습니다.")
        if row[0] is not None and not archived:
            raise DomainError("STALE_SCOPE", "먼저 프로젝트를 복원해 주세요.")
        result = self.root / "Workspace" / "projects" / project_id
        for folder in ("Data_Folder/output", ".internal/staging", ".internal/executions"):
            with self.guard(result / folder, create=True):
                pass
        return result

    def _path(self, project_id, path, *, write=False, empty=False, archived=False):
        parts = components(path, empty=empty, write=write)
        return self.base(project_id, archived=archived).joinpath("Data_Folder", *parts)

    def _idle(self, project_id):
        if self.in_use(project_id):
            raise DomainError("BUSY", "프로젝트가 사용 중입니다.")

    @synchronized
    def entry(self, project_id, path):
        target = self._path(project_id, path, empty=True)
        with self.guard(target.parent), pin(target) as (_, stamp):
            return _entry(path, stamp)

    @synchronized
    def list_entries(self, project_id, path, limit=50, cursor=None):
        directory = self._path(project_id, path, empty=True, archived=True)
        with self.guard(directory) as (handle, stamp):
            def rows():
                for name in names(directory):
                    relative = path + "/" + name if path else name
                    with pin(directory / name) as (_, child):
                        yield dict(**_entry(relative, child), id=str(uuid5(NAMESPACE_URL, relative)),
                                   version=child.version)
            result = page(rows(), ("data", project_id, path, stamp.version), limit, cursor)
            for item in result["items"]:
                del item["id"], item["version"]
                if path == "output" and item["kind"] == "folder":
                    records = directory.parents[1] / ".internal/executions"
                    item["display_name"] = display_name(self, records, project_id, item["name"])
            if inspect(handle) != stamp:
                raise conflict()
            return {**result, "entry_version": stamp.version}

    @synchronized
    def make_directory(self, project_id, parent, name):
        self._idle(project_id)
        relative = parent + "/" + name if parent else name
        validate_name(name)
        target = self._path(project_id, relative, write=True)
        self.require(0)
        with self.guard(target.parent):
            unused(target.parent, name)
            target.mkdir()
            with pin(target, folder=True) as (_, stamp):
                return _entry(relative, stamp)

    @synchronized
    def rename(self, project_id, path, entry_version, name):
        self._idle(project_id)
        validate_name(name)
        target = self._path(project_id, path, write=True)
        relative = path.rpartition("/")[0] + path.rpartition("/")[1] + name
        components(relative, write=True)
        with self.guard(target.parent):
            with pin(target, mutation=True) as (handle, stamp):
                if stamp.version != entry_version:
                    raise conflict()
                if target.name == name:
                    return _entry(path, stamp)
                if name_key(target.name) != name_key(name):
                    unused(target.parent, name)
                move(handle, target.with_name(name))
            return self.entry(project_id, relative)

    def _check_result(self, project_id, target):
        """사용자가 명시한 완료 실행의 디렉터리 전체만 일치하는 원장으로 확인한다."""
        internal = target.parents[2] / ".internal"
        record = internal / "executions" / target.name
        with self.guard(record), self.guard(internal / "staging"):
            if (record / "isolation.json").exists() or (internal / "staging" / target.name).exists():
                raise denied()
            with self.reader(record / "state.json") as stream:
                state = json.loads(stream.read(65537))
            with self.reader(record / "outputs.json") as stream:
                raw = stream.read(4 << 20)
            if (not isinstance(state, dict) or state.get("project_id") != project_id
                    or state.get("execution_id") != target.name or state.get("state") != "success"
                    or state.get("outputs_sha256") != hashlib.sha256(raw).hexdigest()):
                raise denied()
            actual = self._outputs(target)
            if not actual or actual != json.loads(raw):
                raise conflict()

    @synchronized
    def delete(self, project_id, path, entry_version, recursive):
        self._idle(project_id)
        parts = components(path)
        result = name_key(parts[0]) == "output"
        if result:
            if len(parts) != 2 or parts[0] != "output":
                raise denied()
            check_id(parts[1])
        target = self._path(project_id, path, write=not result)
        with self.guard(target.parent):
            reviewed = None
            with pin(target, folder=True if result else None) as (_, stamp):
                if stamp.version != entry_version:
                    raise conflict()
                if stamp.folder:
                    reviewed = dict(_walk(target))
                    if result:
                        try:
                            self._check_result(project_id, target)
                        except (FileNotFoundError, ValueError, RecursionError) as exc:
                            raise denied() from exc
                    if reviewed and not recursive:
                        raise DomainError("BUSY", "하위 항목 삭제 확인이 필요합니다.",
                                          size_bytes=sum(s.size for s in reviewed.values()),
                                          count=len(reviewed))
            _remove_tree(target, stamp, reviewed)

    @synchronized
    def preview(self, project_id, path, entry_version):
        target = self._path(project_id, path)
        with self.reader(target) as source, pin(target) as (_, stamp):
            if stamp.version != entry_version:
                raise conflict()
            return _preview(target, source)

    @synchronized
    def snapshot(self, project_id, path, entry_version, *, result=False):
        target = self._path(project_id, path, empty=True)
        if result:
            if not path.startswith("output/") or path.count("/") != 1:
                raise denied()
            check_id(path.split("/")[1])
        elif path and name_key(path.split("/")[0]) == "output":
            raise denied()
        if any(_temporary(s) for s in path.split("/")):
            raise denied()
        with self.guard(target.parent), pin(target) as (handle, stamp):
            if stamp.version != entry_version:
                raise conflict()
            if stamp.flags & 6:
                raise denied()
            for index in range(1, len(path.split("/"))):
                with pin(target.parents[index - 1], folder=True) as (_, ancestor):
                    if ancestor.flags & 6:
                        raise denied()
            files = []
            total = 0
            if not stamp.folder:
                if stamp.size > MAX_INPUT:
                    raise DomainError("TOO_LARGE", "입력은 4 GiB까지 허용합니다.")
                return [_source_row(target.name, stamp)]
            for name in names(target):
                if not path and name_key(name) == "output":
                    continue
                if _temporary(name):
                    continue
                with pin(target / name) as (_, child):
                    if child.flags & 6:
                        continue
                    rows = (_walk(target / name, name + "/", inputs=True) if child.folder
                            else [(name, child)])
                    for relative, info in rows:
                        if info.folder:
                            continue
                        total += info.size
                        if total > MAX_INPUT or len(files) >= MAX_FILES:
                            raise DomainError("TOO_LARGE", "입력은 500개 파일과 4 GiB까지 허용합니다.")
                        files.append(_hashed(target / relative, relative, info) if result
                                     else _source_row(relative, info))
            if inspect(handle) != stamp:
                raise conflict()
            return sorted(files, key=lambda item: item["relative_path"])

    def _outputs(self, folder):
        files = []
        total = 0
        for relative, stamp in _walk(folder):
            components(relative)
            if stamp.folder:
                continue
            total += stamp.size
            if len(files) >= 200 or total > MAX_INPUT:
                raise DomainError("TOO_LARGE", "결과물의 크기 또는 개수 한도를 초과했습니다.")
            item = _hashed(folder / relative, relative, stamp)
            files.append(dict(path=relative, size_bytes=stamp.size, sha256=item["sha256"]))
        return sorted(files, key=lambda item: item["path"])

    @synchronized
    def outputs(self, path):
        with self.guard(path):
            return self._outputs(path)

    @synchronized
    def publish(self, project_id, execution_id, outputs):
        check_id(execution_id)
        base = self.base(project_id)
        source = base / ".internal" / "staging" / execution_id / "output"
        parent = base / "Data_Folder" / "output"
        with self.guard(source.parent), self.guard(parent):
            with pin(source, folder=True, mutation=True) as (handle, stamp):
                if self._outputs(source) != sorted(outputs, key=lambda item: item["path"]):
                    raise conflict()
                if inspect(handle) != stamp:
                    raise conflict()
                move(handle, parent / execution_id)

    @synchronized
    def remove_stage(self, project_id, execution_id, *, expected_identity=None):
        check_id(execution_id)
        path = self.base(project_id, archived=True) / ".internal" / "staging" / execution_id
        with self.guard(path.parent):
            if path.exists():
                with pin(path, folder=True) as (_, stamp):
                    if expected_identity is not None and stamp.identity != expected_identity:
                        raise conflict()
                _remove_tree(path, stamp)

    @synchronized
    def reserve(self, project_id, execution_id, n, *, batch_id=None, prior_bytes=0):
        check_id(execution_id)
        internal = self.base(project_id) / ".internal"
        owned = (internal / "staging" / execution_id, internal / "executions" / execution_id)
        if any(path.exists() for path in owned):
            raise conflict()
        if batch_id is not None:
            check_id(batch_id)
            owned += (internal.parent / "Data_Folder/output" / batch_id,)
        result = self.quota.reserve(project_id, execution_id, n, owned, prior_bytes=prior_bytes)
        try:
            # 예약 직전 보관과 경합한 경우에도 새 작업은 시작하지 않는다.
            self.base(project_id)
            return result
        except Exception:
            self.release(result)
            raise

    def in_use(self, project_id):
        return self.quota.in_use(project_id)

    def release(self, reservation_id):
        self.quota.release(reservation_id)

    def require(self, n):
        self.quota.require(n)

    def usage(self):
        return self.quota.usage()

    def diagnostic(self, event):
        return self.quota.diagnostic(event)

    @synchronized
    def cleanup(self, project_id, kind, execution_ids=None):
        internal = self.base(project_id, archived=True) / ".internal"
        skipped = []
        removed = 0
        if kind == "logs":
            for execution_id in dict.fromkeys(execution_ids or []):
                check_id(execution_id)
                directory = internal / "executions" / execution_id
                try:
                    if any(item.owner == execution_id for item in self.quota.pending.values()):
                        raise denied()
                    with self.guard(directory), self.reader(directory / "state.json") as stream:
                        record = json.loads(stream.read(65537))
                        if ((directory / "isolation.json").exists()
                                or record.get("state") not in TERMINAL
                                or record.get("execution_id") != execution_id
                                or record.get("project_id") != project_id):
                            raise denied()
                        # 구버전은 한 파일만 있을 수 있다. 링크가 있으면 삭제를 시작하기 전에 중단한다.
                        with ExitStack() as pins:
                            logs = []
                            for name in ("stdout.log", "stderr.log"):
                                try:
                                    logs.append(pins.enter_context(pin(directory / name, folder=False, mutation=True)))
                                except FileNotFoundError:
                                    continue
                            for handle, stamp in logs:
                                remove(handle)
                                removed += stamp.size
                except (DomainError, OSError, ValueError, AttributeError):
                    skipped.append(execution_id)
        elif kind == "staging":
            removed, skipped = self.imports.cleanup(project_id)
        else:
            raise DomainError("VALIDATION_ERROR", "정리 대상을 확인해 주세요.")
        return dict(removed_bytes=removed, skipped=skipped, usage=self.usage())
