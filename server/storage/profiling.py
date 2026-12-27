"""DAT-04. 인벤토리에는 파일 본문이 없고 표본 및 열 조회는 발급 범위 안에서만 수행한다."""

from collections import defaultdict
import csv
from dataclasses import dataclass
from hashlib import sha256
import json
from pathlib import PurePosixPath
import time

from server.domain.errors import DomainError
from server.domain.profiling import TABLES, parse, read_limit
from server.domain.tabular import ScanLimit, TabularDetector
from server.domain.tree import name_key
from .files import _entry, _temporary, _walk, check_id, synchronized
from .journal import Journal, digest, encode
from .ntfs import Stamp, components, conflict, denied, inspect, names, pin


@dataclass
class Budget:
    deadline: float
    remaining: int = 64 << 20

    def check(self):
        if time.monotonic() >= self.deadline:
            raise TimeoutError

    def read(self, stream, limit):
        chunks = bytearray()
        while len(chunks) < limit:
            self.check()
            data = stream.read(min(256 << 10, limit - len(chunks)))
            if not data:
                raise conflict()
            chunks.extend(data)
            self.remaining -= len(data)
        self.check()
        return bytes(chunks)


@dataclass(frozen=True)
class Item:
    path: str
    stamp: Stamp
    file_ref: str
    result_hash: str | None

    @property
    def extension(self):
        return PurePosixPath(self.path).suffix.casefold()

    @property
    def group(self):
        return self.path.rpartition("/")[0], self.extension

    def public(self):
        return dict(path=self.path, file_ref=self.file_ref, size_bytes=self.stamp.size,
                    modified_at=_entry(self.path, self.stamp)["modified_at"])


def _validate(paths):
    if not 1 <= len(paths) <= 20:
        raise DomainError("VALIDATION_ERROR", "경로를 1~20개 선택해 주세요.")
    seen = []
    for path in paths:
        parts = components(path, empty=True)
        if any(_temporary(part) for part in parts):
            raise denied()
        key = tuple(map(name_key, parts))
        if key and key[0] == "output":
            if len(parts) != 2 or parts[0] != "output":
                raise denied()
            check_id(parts[1])
        else:
            key = ("source", *key)
        if any(key[:len(item)] == item or item[:len(key)] == key for item in seen):
            raise DomainError("VALIDATION_ERROR", "상위 폴더와 중복되는 경로를 제거해 주세요.")
        seen.append(key)


def _children(directory, path):
    for name in names(directory):
        if _temporary(name) or not path and name_key(name) == "output":
            continue
        child = directory / name
        with pin(child) as (_, stamp):
            if stamp.flags & 6:
                continue
            if stamp.folder:
                yield from _walk(child, name + "/", inputs=True, depth=1)
            else:
                yield name, stamp


def _result_hashes(storage, project_id, path):
    """게시 원장과 목록부터 대조한다. 결과 본문은 선택됐을 때만 읽고 검증한다."""
    journal = Journal(storage, project_id, path.split("/")[1])
    with storage.guard(journal.stage.parent):
        if journal.stage.exists() or not journal.detached():
            raise denied()
    with storage.reader(journal.record / "state.json") as source:
        state = source.read(65537)
    with storage.reader(journal.record / "outputs.json") as source:
        manifest = source.read((4 << 20) + 1)
    try:
        status = json.loads(state)
        if (len(state) > 65536 or len(manifest) > 4 << 20
                or status["project_id"] != project_id or status["execution_id"] != journal.execution_id
                or status["state"] != "success" or status["outputs_sha256"] != digest(manifest)):
            raise denied()
        rows = json.loads(manifest)
        checked = {(row["path"], row["size_bytes"]): row["sha256"] for row in rows}
        if not checked or len(checked) != len(rows) or not all(checked.values()):
            raise denied()
        return checked
    except (KeyError, TypeError, ValueError, RecursionError):
        raise denied() from None


def _group(items):
    groups = defaultdict(list)
    for item in items:
        groups[item.group].append(item)
    return groups


def _matches(value, pattern):
    """정규식이나 재귀 없이 마지막 * 한 곳만 확장한다. ?는 한 글자, 나머지는 리터럴이다."""
    if pattern is None:
        return True
    text, pattern = value.casefold(), pattern.casefold()
    i = j = 0
    star = -1
    while i < len(text):
        if j < len(pattern) and pattern[j] == "*":
            star, start = j, i
            j += 1
        elif j < len(pattern) and pattern[j] in ("?", text[i]):
            i += 1
            j += 1
        elif star != -1:
            start += 1
            i, j = start, star + 1
        else:
            return False
    return not pattern[j:].strip("*")


def _indices(header, columns):
    if columns is None:
        return list(range(min(20, len(header))))
    if not isinstance(columns, list) or not 1 <= len(columns) <= 20:
        raise DomainError("VALIDATION_ERROR", "원본 열을 1~20개 지정해 주세요.")
    result = []
    for column in columns:
        if isinstance(column, str):
            if not column or header.count(column) != 1:
                raise DomainError("VALIDATION_ERROR", "열 이름이 없거나 중복됩니다. 0부터 시작하는 원본 열 번호를 지정해 주세요.")
            column = header.index(column)
        if type(column) is not int or not 0 <= column < len(header) or column in result:
            raise DomainError("VALIDATION_ERROR", "열 번호의 범위와 중복을 확인해 주세요.")
        result.append(column)
    return result


def _page(offset, count, more, *, exhausted=False):
    # 판독 한도 밖의 행은 확인할 수 없다. 같은 범위를 반복 요청하지 않게 다음 위치는 비워 둔다.
    return dict(offset=offset, next_offset=offset + count if more else None,
                has_more=more or exhausted, truncated_reason="scan_limit" if exhausted else None)


def _slice(detector, columns, offset, limit, cut, check):
    indices = _indices(detector.header, columns)
    rows = []
    more = False
    try:
        for index, row in enumerate(detector.rows()):
            check()
            if index < offset:
                continue
            if len(rows) == limit:
                more = True
                break
            # 열 수가 다른 행에서도 누락과 빈 문자열을 구분하고 원본 인덱스를 유지한다.
            rows.append([row[i] if i < len(row) else None for i in indices])
    except ScanLimit:
        if not cut:
            raise
    return dict(rows=rows, columns=[detector.header[i] for i in indices], column_indices=indices,
                **_page(offset, len(rows), more, exhausted=cut and not more))


class Profiler:
    def __init__(self, storage):
        self.storage = storage
        self.lock = storage.lock

    def _items(self, project_id, paths, budget=None):
        _validate(paths)
        data = self.storage.base(project_id) / "Data_Folder"
        for path in paths:
            target = data / path
            with self.storage.guard(target.parent), pin(target) as (handle, stamp):
                if stamp.flags & 6:
                    raise denied()
                for index in range(path.count("/")):
                    with pin(target.parents[index], folder=True) as (_, parent):
                        if parent.flags & 6:
                            raise denied()
                results = None
                if path.startswith("output/"):
                    if not stamp.folder:
                        raise denied()
                    results = _result_hashes(self.storage, project_id, path)
                rows = _children(target, path) if stamp.folder else [("", stamp)]
                for relative, child in rows:
                    if budget:
                        budget.check()
                    if child.folder:
                        continue
                    source = f"{path}/{relative}" if path and relative else path or relative
                    components(source)
                    expected = None
                    if results is not None:
                        expected = results.pop((relative, child.size), None)
                        if not expected:
                            raise conflict()
                    # 참조는 프로젝트·경로·파일 ID·수정 정보를 함께 고정한다.
                    ref = digest(encode([project_id, source, child.version, expected]))
                    yield Item(source, child, ref, expected)
                if results or inspect(handle) != stamp:
                    raise conflict()

    @synchronized
    def inventory(self, project_id, paths):
        groups = []
        total_files = total_bytes = 0
        for (folder, extension), items in _group(self._items(project_id, paths)).items():
            size = sum(item.stamp.size for item in items)
            groups.append(dict(folder=folder, extension=extension, count=len(items),
                               total_bytes=size, files=[item.public() for item in items]))
            total_files += len(items)
            total_bytes += size
        return dict(groups=groups, total_files=total_files, total_bytes=total_bytes)

    def _prefix(self, data, item, budget):
        limit = read_limit(item.extension)
        size = item.stamp.size
        if limit and size and not budget.remaining:
            raise ValueError("budget")
        target = data / item.path
        with self.storage.guard(target.parent), pin(target, folder=False, freeze=True) as (handle, stamp):
            if stamp != item.stamp:
                raise conflict()
            raw = b""
            if limit:
                with target.open("rb", buffering=0) as stream:
                    raw = budget.read(stream, min(budget.remaining, size, limit))
                    if item.result_hash:
                        # 본문 판독 예산은 앞부분에만 쓰고, 같은 핸들의 나머지는 무결성 검증에만 쓴다.
                        checksum = sha256(raw)
                        while block := stream.read(1 << 20):
                            budget.check()
                            checksum.update(block)
                        if checksum.hexdigest() != item.result_hash:
                            raise conflict()
            if inspect(handle) != item.stamp:
                raise conflict()
        return raw, len(raw) < size

    def _read(self, data, item, budget):
        raw, cut = self._prefix(data, item, budget)
        return parse(item.extension, raw, cut, budget.check)

    @synchronized
    def profile(self, project_id, paths, preferred=()):
        if len(preferred) > 20 or len(set(preferred)) != len(preferred):
            raise DomainError("VALIDATION_ERROR", "우선 파일을 중복 없이 20개 이내로 선택해 주세요.")
        budget = Budget(time.monotonic() + 10)
        data = self.storage.base(project_id) / "Data_Folder"
        try:
            items = {item.path: item for item in self._items(project_id, paths, budget)}
        except TimeoutError:
            return dict(samples=[], omissions=[dict(path=path, reason="time_limit") for path in paths])
        if not set(preferred) <= items.keys():
            raise denied()
        chosen = [items[path] for path in preferred]
        chosen.extend(items[path] for path in paths if path in items and path not in preferred)
        if len(chosen) > 20:
            raise DomainError("VALIDATION_ERROR", "지정한 파일이 20개를 초과합니다.")
        selected = _group(chosen)
        rest = []
        for key, group in _group(items.values()).items():
            count = len(selected[key])
            rest.append([item for item in group if item not in selected[key]][:max(0, 3 - count)])
        # 한 폴더의 대표 파일이 다른 폴더의 첫 표본을 밀어내지 않게 순환한다.
        for index in range(3):
            for group in rest:
                if index < len(group) and len(chosen) < 20:
                    chosen.append(group[index])

        samples = []
        omitted = [dict(path=item.path, reason="sample_limit") for item in items.values() if item not in chosen]
        for item in chosen:
            try:
                parsed, _ = self._read(data, item, budget)
                budget.check()
            except TimeoutError:
                reason = "time_limit"
            except DomainError as error:
                if error.code not in ("VALIDATION_ERROR", "TOO_LARGE"):
                    raise
                reason = "invalid_format"
            except ValueError as error:
                reason = "byte_limit" if error.args == ("budget",) else "invalid_format"
            else:
                samples.append(dict(**item.public(), extension=item.extension, **parsed))
                if not parsed["truncated"]:
                    continue
                reason = "truncated"
            omitted.append(dict(path=item.path, reason=reason))
        return dict(samples=samples, omissions=omitted)

    def columns(self, project_id, path, file_ref, offset, limit):
        target = dict(path=path, kind="file" if file_ref is None else "folder")
        return self.query(project_id, target, "read_columns", dict(file_ref=file_ref, offset=offset, limit=limit))

    def _members(self, project, target, budget):
        if "view_id" in target:
            data = self.storage.base(project) / "Data_Folder"
            for name, item in self._view_items(project, data, target):
                budget.check()
                yield name, item
            return
        path = target["path"]
        for item in self._items(project, [path], budget):
            if target["kind"] == "file":
                if item.path != path:
                    raise denied()
                yield PurePosixPath(path).name, item
            else:
                # selection.json과 같은 첨부 폴더 기준 상대경로다.
                yield item.path.removeprefix(path + "/"), item

    @synchronized
    def query(self, project, target, name, meta):
        """첨부 범위의 파일 참조만 해석하고 완전한 항목으로만 페이지를 만든다."""
        if target["kind"] not in {"file", "folder", "result"} or name not in {
                "list_files", "read_columns", "read_csv_slice"}:
            raise denied()
        rows = name == "read_csv_slice"
        offset = meta["row_offset" if rows else "offset"]
        limit = meta["row_limit" if rows else "limit"]
        pattern = meta.get("pattern")
        if (type(offset) is not int or not 0 <= offset <= 2**53 - 1 or type(limit) is not int
                or not 1 <= limit <= (50 if rows else 2000)
                or pattern is not None and (not isinstance(pattern, str) or not 1 <= len(pattern) <= 128)):
            raise DomainError("VALIDATION_ERROR", "조회 시작 번호와 개수, 검색 패턴을 확인해 주세요.")
        budget = Budget(time.monotonic() + 10)
        try:
            members = self._members(project, target, budget)
            if name == "list_files":
                if target["kind"] == "file":
                    raise denied()
                files = []
                count = 0
                for path, item in members:
                    if not _matches(path, pattern):
                        continue
                    if offset <= count < offset + limit:
                        files.append(dict(path=path, file_ref=item.file_ref, size_bytes=item.stamp.size,
                                          extension=item.extension))
                    count += 1
                return dict(files=files, matched_count=count, **_page(offset, len(files), offset + limit < count))
            ref = meta.get("file_ref")
            matches = [(path, item) for path, item in members
                       if item.file_ref == ref or ref is None and target["kind"] == "file"]
            if len(matches) != 1 or matches[0][1].extension not in TABLES:
                raise denied()
            path, item = matches[0]
            data = self.storage.base(project) / "Data_Folder"
            raw, cut = self._prefix(data, item, budget)
            detector = TabularDetector(item.extension, raw, cut, budget.check)
            header = detector.header
            if not header:
                raise DomainError("VALIDATION_ERROR", "판독 범위 안에서 완전한 헤더를 찾을 수 없습니다.")
            if rows:
                page = _slice(detector, meta.get("columns"), offset, limit, cut, budget.check)
            else:
                indices = [i for i, column in enumerate(header) if _matches(column, pattern)]
                page_indices = indices[offset:offset + limit]
                page = dict(columns=[header[i] for i in page_indices], column_indices=page_indices,
                            matched_count=len(indices), **_page(offset, len(page_indices), offset + limit < len(indices)))
            budget.check()
            return dict(path=path, file_ref=item.file_ref, column_count=len(header), scan_limit_reached=cut,
                        **detector.metadata(), **page)
        except TimeoutError:
            raise DomainError("VALIDATION_ERROR", "조회 시간 한도에 도달했습니다. 범위를 줄여 주세요.") from None
        except (ValueError, csv.Error):
            raise DomainError("VALIDATION_ERROR", "표의 헤더와 데이터 형식을 확인해 주세요.") from None

    def _view_items(self, project, data, view):
        """선별된 구성원만 확인한다. 같은 디렉터리의 다른 파일을 열거하지 않는다."""
        for row in view["files"]:
            if row["relative_path"] == "manifest.json":
                continue
            target = data / row["source_path"]
            components(row["source_path"])
            key = digest(encode([project, view["view_id"], view["path"], row]))
            with self.storage.guard(target.parent), pin(target, folder=False) as (_, stamp):
                if stamp.size != row["size_bytes"] or stamp.flags & 6:
                    raise conflict()
            yield row["relative_path"], Item(row["source_path"], stamp, key, row["sha256"])

    @synchronized
    def view_profile(self, project, view, *, file_ref=None, offset=0, limit=0):
        """DAT-04. 해시 검증을 마친 매니페스트에서만 읽고 대표 파일 3개에 예산을 적용한다."""
        if limit:
            return self.query(project, dict(view, kind="result"), "read_columns",
                              dict(file_ref=file_ref, offset=offset, limit=limit))
        budget = Budget(time.monotonic() + 10)
        data = self.storage.base(project) / "Data_Folder"
        samples = []
        for name, item in self._view_items(project, data, view):
            display = view["label"] + "/" + name
            try:
                parsed, _ = self._read(data, item, budget)
                budget.check()
            except (TimeoutError, ValueError):
                samples.append(dict(path=display, omitted=True))
            else:
                samples.append(dict(path=display, extension=item.extension, file_ref=item.file_ref,
                                    size_bytes=item.stamp.size, **parsed))
            if len(samples) == 3:
                break
        return samples
