"""DAT-03, LOG-01. 논리 길이 합산, 미기록 바이트의 직렬 예약과 제한된 진단 로그."""

from dataclasses import dataclass
import json
from pathlib import Path
import shutil
import time
from uuid import uuid4

from server.domain.errors import DomainError
from .ntfs import atomic_write, denied, guard, move, names, pin, reader, remove, validate_name

DEFAULT_LIMIT = 30_000_000_000
MIN_FREE = 5_000_000_000
MAX_LOG = 2 * 1024 * 1024
TERMINAL = frozenset(("success", "failed", "stopped", "rejected", "invalidated", "expired"))
_EVENTS = frozenset(("startup", "shutdown", "recovery", "prepared", "consumed", "success",
                     "stopped", "failed", "import", "cleanup"))


@dataclass(frozen=True)
class Reservation:
    project_id: str
    owner: str
    size: int
    paths: tuple[Path, ...]


def warning(total, limit):
    return 90 if total * 10 >= limit * 9 else 80 if total * 10 >= limit * 8 else 0


def check_capacity(usage, growth):
    if (growth < 0 or usage["used_bytes"] + usage["reserved_bytes"] + growth > usage["limit_bytes"]
            or usage["free_bytes"] - usage["reserved_bytes"] - growth < MIN_FREE):
        raise DomainError("QUOTA_EXCEEDED", "저장 한도 또는 디스크 최소 여유 공간을 확인해 주세요.")


def _settings(version, limit):
    # 한도 변경에 따라 설정 파일 자체의 점유량이 달라지지 않게 한다.
    return json.dumps({"version": version, "limit_bytes": limit}).encode("ascii").ljust(128)


def _read_settings(root, settings) -> tuple[int, int]:
    try:
        with reader(root, settings) as source:
            payload = source.read(129)
        data = json.loads(payload)
        version, limit = data["version"], data["limit_bytes"]
        if (type(version) is int and type(limit) is int and 0 < version < 2**63
                and 0 < limit < 2**63 and payload == _settings(version, limit)):
            return version, limit
    except (OSError, KeyError, ValueError, TypeError):
        pass
    raise DomainError("NOT_READY", "저장소 한도 설정을 확인해 주세요.")


def _measure(path, watched, depth=0):
    if depth > 128:
        raise denied()
    with pin(path) as (_, stamp):
        if stamp.folder:
            size = sum(_measure(path / name, watched, depth + 1) for name in names(path))
        else:
            size = stamp.size
        if path in watched:
            watched[path] = size
        return size


def _present(path):
    # Python 3.14의 exists()는 접근 거부도 False로 돌려준다. 누락과 조회 실패를 구분한다.
    try:
        path.lstat()
    except FileNotFoundError:
        return False
    return True


def _used_bytes(root, watched):
    return sum(_measure(root / name, watched)
               for name in ("Workspace", "Settings", "Skills", "Logs")
               if _present(root / name))


def check_backup_capacity(root: Path, growth: int):
    """설치 전 단독 실행 상태에서 설정·DB를 새로 생성하지 않고 여유를 검사한다."""
    with guard(root, root):
        settings = root / "Settings" / "storage.json"
        limit = DEFAULT_LIMIT
        if _present(settings.parent):
            with guard(root, settings.parent):
                if _present(settings):
                    limit = _read_settings(root, settings)[1]
        check_capacity(dict(used_bytes=_used_bytes(root, {}), reserved_bytes=0,
                            limit_bytes=limit, free_bytes=shutil.disk_usage(root).free), growth)


class Quota:
    def __init__(self, root: Path, db, lock):
        self.root = root
        self.db = db
        self.lock = lock
        self.pending: dict[str, Reservation] = {}
        self.settings = root / "Settings" / "storage.json"
        with guard(root, self.settings.parent, create=True):
            if not self.settings.exists():
                atomic_write(self.settings, _settings(1, DEFAULT_LIMIT))
        self.info()

    def info(self) -> tuple[int, int]:
        return _read_settings(self.root, self.settings)

    def usage(self):
        with self.lock:
            version, limit = self.info()
            projects = self.db.read(lambda db: [
                {"id": row[0], "archived": row[1] is not None}
                for row in db.execute("SELECT id,archived_at FROM projects ORDER BY id")])
            bases = self.root / "Workspace" / "projects"
            watched = {bases / project["id"]: 0 for project in projects}
            watched.update({path: 0 for entry in self.pending.values() for path in entry.paths})
            try:
                with guard(self.root, self.root):
                    used = _used_bytes(self.root, watched)
                    free = shutil.disk_usage(self.root).free
            except (OSError, DomainError) as exc:
                raise DomainError("QUOTA_EXCEEDED", "사용량을 안전하게 확인할 수 없습니다.") from exc

            reserved = sum(max(0, entry.size - sum(watched[p] for p in entry.paths))
                           for entry in self.pending.values())
            for project in projects:
                project["bytes"] = watched[bases / project["id"]]
            return dict(version=version, limit_bytes=limit, used_bytes=used, reserved_bytes=reserved,
                        free_bytes=free, warning=warning(used + reserved, limit), projects=projects,
                        shared_bytes=used - sum(p["bytes"] for p in projects))

    def update(self, limit_bytes, expected_version):
        with self.lock, guard(self.root, self.settings.parent):
            usage = self.usage()
            if (usage["version"] != expected_version
                    or usage["used_bytes"] + usage["reserved_bytes"] > limit_bytes):
                raise DomainError("VERSION_CONFLICT", "현재 용량과 한도를 확인해 주세요.",
                                  current_version=usage["version"])
            if limit_bytes != usage["limit_bytes"]:
                atomic_write(self.settings, _settings(expected_version + 1, limit_bytes), replace=True)
            return self.usage()

    def require(self, size):
        with self.lock:
            check_capacity(self.usage(), size)

    def reserve(self, project_id, owner, size, paths, *, prior_bytes=0):
        with self.lock:
            validate_name(owner)
            if any(entry.owner == owner for entry in self.pending.values()):
                raise DomainError("BUSY", "이미 사용 중인 예약입니다.")
            self.require(size)
            key = str(uuid4())
            # 재개 전 게시분은 이미 used_bytes로 과금됐다. 이번 예약에서 새로 쓴 양만 차감한다.
            self.pending[key] = Reservation(project_id, owner, size + prior_bytes, paths)
            return key

    def release(self, key):
        with self.lock:
            self.pending.pop(key, None)

    def in_use(self, project_id):
        # DB 쓰기 큐가 이 함수를 호출해도 잠금 순서가 역전되지 않도록 한다.
        return any(item.project_id == project_id for item in tuple(self.pending.values()))

    def diagnostic(self, event):
        if event not in _EVENTS:
            raise ValueError("알 수 없는 진단 항목입니다.")
        payload = json.dumps({"utc_ms": time.time_ns() // 1_000_000, "event": event}).encode() + b"\n"
        with self.lock:
            try:
                self.require(len(payload))
                folder = self.root / "Logs"
                with guard(self.root, folder, create=True):
                    chain = [folder / f"diagnostic-{n}.log" for n in range(5)]
                    if chain[0].exists():
                        with pin(chain[0], folder=False) as (_, stamp):
                            rotate = stamp.size + len(payload) > MAX_LOG
                        if rotate:
                            for index in reversed(range(5)):
                                if chain[index].exists():
                                    with pin(chain[index], folder=False, mutation=True) as (handle, _):
                                        if index == 4:
                                            remove(handle)
                                        else:
                                            move(handle, chain[index + 1])
                    if not chain[0].exists():
                        atomic_write(chain[0], payload)
                    else:
                        with pin(chain[0], folder=False), chain[0].open("ab") as stream:
                            stream.write(payload)
                return True
            except (OSError, DomainError):
                # 진단 실패로 업무 결과를 뒤집거나 비밀값이 포함된 예외를 기록하지 않는다.
                return False
