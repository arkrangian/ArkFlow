"""SKL-01. 제목과 본문을 한 파일로 저장하며 버전은 원문 바이트에 묶는다."""

import hashlib
import json
import msvcrt
from uuid import uuid4

from server.domain.errors import DomainError
from server.domain.paging import page
from server.domain.tree import name_key, normalized_name
from .files import check_id, synchronized
from .journal import encode, valid_id
from .ntfs import atomic_write, conflict, inspect, names, pin, remove

MAX_BYTES = 64 * 1024


def _bounded(raw):
    if len(raw) > MAX_BYTES:
        raise DomainError("TOO_LARGE", "스킬은 제목을 포함해 64 KiB까지 저장할 수 있습니다.")
    return raw


def _encode(name, body):
    name, _ = normalized_name(name)
    if "\0" in body or "\u2028" in name or "\u2029" in name:
        raise DomainError("VALIDATION_ERROR", "스킬의 제목과 본문을 확인해 주세요.")
    return _bounded(f"# {name}\n{body}".encode())


def _skill(skill_id, raw):
    try:
        title, separator, body = raw.decode().partition("\n")
    except UnicodeDecodeError:
        raise DomainError("VALIDATION_ERROR", "UTF-8 스킬만 사용할 수 있습니다.") from None
    name = title.removeprefix("# ")
    if not separator or raw != _encode(name, body):
        raise DomainError("VALIDATION_ERROR", "스킬 제목이 올바르지 않습니다.")
    return dict(id=skill_id, name=name, body=body, sha256=hashlib.sha256(raw).hexdigest())


class Skills:
    def __init__(self, storage, invalidate):
        self.storage = storage
        self.lock = storage.lock
        self.directory = storage.root / "Skills"
        self.settings = storage.root / "Settings" / "skill.json"
        self.invalidate = invalidate

    def _default(self):
        # 오래된 설정이나 잘못된 본문은 어떤 스킬에도 자동으로 권한을 주지 않는다.
        try:
            with self.storage.reader(self.settings) as source:
                raw = source.read(129)
            data = json.loads(raw)
            if isinstance(data, dict) and valid_id(data.get("default_skill_id")) and raw == encode(data):
                if set(data) == {"default_skill_id"}:
                    return data["default_skill_id"]
        except (FileNotFoundError, ValueError, RecursionError):
            pass
        return None

    def _set_default(self, skill_id):
        with self.storage.guard(self.settings.parent):
            if skill_id is None:
                with pin(self.settings, folder=False, mutation=True, freeze=True) as (handle, _):
                    remove(handle)
            else:
                atomic_write(self.settings, encode({"default_skill_id": skill_id}), replace=True)

    def _file(self, skill_id):
        check_id(skill_id)
        return self.directory / f"{skill_id}.md"

    def _read(self, skill_id):
        with self.storage.reader(self._file(skill_id)) as source:
            raw = _bounded(source.read(MAX_BYTES + 1))
            stamp = inspect(msvcrt.get_osfhandle(source.fileno()))
        return _skill(skill_id, raw), stamp

    @synchronized
    def get(self, skill_id):
        return dict(self._read(skill_id)[0], is_default=skill_id == self._default())

    @synchronized
    def list(self, limit=50, cursor=None):
        rows = []
        default = self._default()
        with self.storage.guard(self.directory, create=True):
            for filename in names(self.directory):
                skill_id = filename.removesuffix(".md")
                if not filename.endswith(".md") or not valid_id(skill_id):
                    continue
                head = self._read(skill_id)[0]
                head["is_default"] = skill_id == default
                del head["body"]
                rows.append(dict(**head, version=head["sha256"]))
        rows.sort(key=lambda row: (name_key(row["name"]), row["id"]))
        result = page(rows, ("skills", default), limit, cursor)
        for item in result["items"]:
            del item["version"]
        return result

    @synchronized
    def create(self, name, body):
        skill_id = str(uuid4())
        raw = _encode(name, body)
        self.storage.require(len(raw))
        with self.storage.guard(self.directory, create=True):
            atomic_write(self._file(skill_id), raw)
        return dict(_skill(skill_id, raw), is_default=False)

    @synchronized
    def update(self, skill_id, expected_sha256, name, body, is_default=None):
        raw = _encode(name, body)
        new = _skill(skill_id, raw)
        with self.storage.guard(self.directory):
            current, stamp = self._read(skill_id)
            if current["sha256"] != expected_sha256:
                raise conflict()
            previous = default = self._default()
            if is_default is True:
                default = skill_id
            elif is_default is False and previous == skill_id:
                default = None
            changed = current["sha256"] != new["sha256"]
            setting_changed = default != previous
            # 본문과 별도 설정의 임시 파일을 모두 고려한다. 기본 해제는 추가 공간이 들지 않는다.
            growth = len(raw) if changed else 0
            if setting_changed and default:
                growth += len(encode({"default_skill_id": default}))
            if growth:
                self.storage.require(growth)
            path = self._file(skill_id)
            with pin(path, folder=False, freeze=True) as (_, before):
                if before != stamp:
                    raise conflict()
                if setting_changed:
                    self._set_default(default)
            if changed:
                try:
                    atomic_write(path, raw, replace=True)
                except Exception:
                    if setting_changed:
                        self._set_default(previous)
                    raise
                self.invalidate(skill_id)
        return dict(new, is_default=skill_id == default)

    @synchronized
    def delete(self, skill_id, expected_sha256):
        with self.storage.guard(self.directory):
            current, stamp = self._read(skill_id)
            if current["sha256"] != expected_sha256:
                raise conflict()
            with pin(self._file(skill_id), folder=False, mutation=True, freeze=True) as (handle, before):
                if before != stamp:
                    raise conflict()
                selected = self._default() == skill_id
                if selected:
                    self._set_default(None)
                try:
                    remove(handle)
                except Exception:
                    if selected:
                        self._set_default(skill_id)
                    raise
            self.invalidate(skill_id)
