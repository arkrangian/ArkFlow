"""DAT-02. 네이티브 복사가 끝난 항목만 재검증하고 같은 볼륨에서 확정한다."""

from contextlib import contextmanager, nullcontext
from dataclasses import dataclass, field
import json
from pathlib import Path
from uuid import uuid4

from server.domain.errors import DomainError
from server.domain.tree import name_key
from .files import check_id, synchronized, _hashed, _remove_tree, _walk
from .ntfs import atomic_write, components, conflict, denied, move, names, pin, remove


@dataclass
class Transfer:
    id: str
    project: str
    reservation: str
    target: Path
    version: str
    entries: dict
    stage: Path
    identity: tuple
    total: int
    state: str = "copying"
    done: int = 0
    reports: list = field(default_factory=list)


def _layout(target, entries):
    index = {}
    claimed = {}
    count = 0
    for item in entries:
        path = item["path"]
        if path in index:
            raise conflict()
        parts = components(path)
        components("/".join((*target, *parts)), write=True)
        for depth, part in enumerate(parts, start=1):
            key = name_key("/".join(parts[:depth]))
            required = ("folder" if depth < len(parts) else item["kind"], part)
            if claimed.setdefault(key, required) != required:
                raise conflict()
        if item["kind"] == "file":
            count += 1
        elif item["size_bytes"] != 0:
            raise DomainError("VALIDATION_ERROR", "폴더 길이는 0이어야 합니다.")
        index[path] = item
    if count > 10000:
        raise DomainError("TOO_LARGE", "일반 파일은 10,000개까지 반입할 수 있습니다.")
    return index


def _encode(data):
    return json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def _marker(import_id, project, stamp):
    return dict(import_id=import_id, project_id=project, identity=list(stamp.identity),
                created=stamp.created, kind="import")


class Imports:
    def __init__(self, storage):
        self.store = storage
        self.lock = storage.lock
        self.jobs = {}

    def _get(self, key):
        if key not in self.jobs:
            raise DomainError("NOT_FOUND", "반입 요청이 없습니다.")
        return self.jobs[key]

    @synchronized
    def open(self, project_id, target, target_version, entries):
        self.store._idle(project_id)
        base = self.store.base(project_id)
        parts = components(target, empty=True, write=True)
        directory = (base / "Data_Folder").joinpath(*parts)
        index = _layout(parts, entries)
        total = sum(item["size_bytes"] for item in entries)
        owner = str(uuid4())
        internal = base / ".internal"
        stage = internal / "staging" / owner
        marker = internal / "imports" / f"{owner}.json"
        # 완료 후 기록할 경로와 체크섬도 예약에 포함한다.
        metadata = 1024 + len(_encode(target)) + sum(len(_encode(p)) + 128 for p in index)
        with self.store.guard(directory) as (_, stamp):
            if stamp.version != target_version:
                raise conflict()
            reservation = self.store.quota.reserve(project_id, owner, total + metadata, (stage, marker))
            try:
                self.store.base(project_id)
                with self.store.guard(stage.parent), self.store.guard(marker.parent, create=True):
                    stage.mkdir()
                    with pin(stage, folder=True) as (_, opened):
                        atomic_write(marker, _encode(_marker(owner, project_id, opened)))
                self.jobs[owner] = Transfer(owner, project_id, reservation, directory, target_version,
                                            index, stage, opened.identity, total)
                return dict(import_id=owner, reservation_id=reservation)
            except Exception:
                self.store.release(reservation)
                raise

    @synchronized
    def report(self, key):
        job = self._get(key)
        progress = job.done
        if job.state in {"copying", "cancelling"}:
            with self.store.guard(job.stage):
                progress = min(job.total, sum(s.size for _, s in _walk(job.stage)))
        return dict(import_id=key, state=job.state, done_bytes=progress,
                    total_bytes=job.total, items=job.reports)

    @synchronized
    def cancel(self, key):
        job = self._get(key)
        if job.state == "copying":
            job.state = "cancelling"
        return {"state": job.state}

    @contextmanager
    def _parents(self, target, created):
        with self.store.guard(target.parent, create=True):
            for part in target.parents:
                if part in created:
                    with pin(part, folder=True) as (_, current):
                        if current.identity != created[part]:
                            raise conflict()
            yield

    def _accept(self, job, item, reported, created, occupied):
        path = item["path"]
        if reported is None or reported.get("error"):
            if (reported or {}).get("error") == "CANCELLED" or job.state == "cancelling":
                return "cancelled", "CANCELLED"
            if (reported or {}).get("error") in {"NO_SPACE", "QUOTA_EXCEEDED"}:
                return "failed", "QUOTA_EXCEEDED"
            return "failed", "COPY_FAILED"
        target = job.target / path
        source = job.stage / path
        # 한 폴더에 많은 파일을 넣어도 매번 전체 이름 목록을 재조회하지 않는다.
        # 실제 확정은 캐시와 무관하게 덮어쓰기 없는 네이티브 연산으로 수행한다.
        flat = target.parent == job.target
        parents = nullcontext() if flat else self._parents(target, created)
        staged = nullcontext() if flat else self.store.guard(source.parent)
        with parents, staged:
            if target.parent not in occupied:
                occupied[target.parent] = {name_key(n) for n in names(target.parent)}
            if name_key(target.name) in occupied[target.parent]:
                return "skipped", "NAME_CONFLICT"
            folder = item["kind"] == "folder"
            with pin(source, folder=folder, freeze=True) as (_, before):
                if folder:
                    target.mkdir()
                    with pin(target, folder=True) as (_, actual):
                        created[target] = actual.identity
                    return "imported", None
                if before.size != item["size_bytes"]:
                    return "failed", "SIZE_MISMATCH"
                digest = _hashed(source, path, before)["sha256"]
                if reported.get("sha256") != digest:
                    return "failed", "HASH_MISMATCH"
            with pin(source, folder=False, mutation=True, freeze=True) as (handle, current):
                if before != current:
                    raise conflict()
                move(handle, target)
            return "imported", None

    def _publish(self, job, copied):
        blocked = set()
        created = {}
        occupied = {}
        inventory = []
        # 하위 파일을 먼저 복사한 뒤 별도 최상위 파일에서 공간이 부족해져도
        # 폴더 우선 확정 순서 때문에 먼저 복사한 파일이 취소되지 않도록 한다.
        disk_errors = {"NO_SPACE", "QUOTA_EXCEEDED"}
        remaining = set()
        for index, result in enumerate(copied.values()):
            if result.get("error") in disk_errors:
                remaining = set(job.entries).difference(list(copied)[:index + 1])
                break
        no_space = False
        for path in sorted(job.entries, key=lambda key: key.count("/")):
            item = job.entries[path]
            if no_space or path in remaining:
                status, error = "cancelled", "QUOTA_EXCEEDED"
            elif any(parent.as_posix() in blocked for parent in Path(path).parents):
                status, error = "skipped", "PARENT_SKIPPED"
            else:
                try:
                    status, error = self._accept(job, item, copied.get(path), created, occupied)
                except DomainError as exc:
                    status = "skipped" if exc.code == "NAME_CONFLICT" else "failed"
                    error = exc.code
                except FileExistsError:
                    status, error = "skipped", "NAME_CONFLICT"
                except OSError as exc:
                    status = "failed"
                    error = "QUOTA_EXCEEDED" if exc.winerror in (39, 112) else "COPY_FAILED"
            if (status == "failed" and error == "QUOTA_EXCEEDED"
                    and copied.get(path, {}).get("error") not in disk_errors):
                no_space = True
            job.reports.append(dict(path=path, size_bytes=item["size_bytes"], status=status, error=error))
            if status == "imported":
                job.done += item["size_bytes"]
                if item["kind"] == "file":
                    inventory.append({"path": path, "sha256": copied[path]["sha256"]})
            elif item["kind"] == "folder":
                blocked.add(path)
        if inventory:
            internal = job.stage.parent.parent
            folder = internal / "inventory"
            original = job.target.relative_to(internal.parent / "Data_Folder")
            with self.store.guard(folder, create=True):
                atomic_write(folder / f"{job.id}.json",
                             _encode({"target": "/".join(original.parts), "files": inventory}))

    @synchronized
    def finish(self, key, cancelled, items):
        job = self._get(key)
        if job.state not in {"copying", "cancelling"}:
            raise conflict()
        copied = {item["path"]: item for item in items}
        if len(copied) != len(items) or copied.keys() - job.entries.keys():
            raise denied()
        if cancelled:
            job.state = "cancelling"
        try:
            with self.store.guard(job.stage) as (_, stage):
                if stage.identity != job.identity:
                    raise conflict()
                try:
                    with self.store.guard(job.target) as (_, target):
                        if target.version != job.version:
                            raise conflict()
                        self._publish(job, copied)
                except FileNotFoundError as exc:
                    raise conflict() from exc
            if job.state == "cancelling":
                job.state = "cancelled"
            elif any(item["status"] != "imported" for item in job.reports):
                job.state = "partial"
            else:
                job.state = "completed"
        except Exception:
            job.state = "failed"
            raise
        finally:
            job.entries.clear()
            self.store.release(job.reservation)
            try:
                self._clean_one(job.stage.parent.parent, job.project, job.id)
            except (OSError, DomainError, ValueError):
                # 미확인 항목은 다음 명시적 정리 전까지 격리 보존한다.
                pass
        return self.report(key)

    def _clean_one(self, internal, project, owner):
        check_id(owner)
        if any(r.owner == owner for r in self.store.quota.pending.values()):
            raise denied()
        stage = internal / "staging" / owner
        marker = internal / "imports" / f"{owner}.json"
        with self.store.guard(marker.parent), self.store.guard(stage.parent):
            with self.store.reader(marker) as src, pin(marker, folder=False) as (_, previous):
                info = json.loads(src.read(1025))
            with pin(stage, folder=True) as (_, current):
                if info != _marker(owner, project, current):
                    raise denied()
                size = sum(s.size for _, s in _walk(stage))
            _remove_tree(stage, current)
            with pin(marker, folder=False, mutation=True) as (handle, checked):
                if checked != previous:
                    raise conflict()
                remove(handle)
        return size + previous.size

    @synchronized
    def cleanup(self, project):
        internal = self.store.base(project, archived=True) / ".internal"
        removed = 0
        skipped = []
        with self.store.guard(internal / "staging"):
            for owner in names(internal / "staging"):
                try:
                    removed += self._clean_one(internal, project, owner)
                except (OSError, DomainError, ValueError):
                    skipped.append(owner)
        return removed, skipped
