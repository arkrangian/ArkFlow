"""DAT-01. NTFS 경로의 각 요소를 재분석하지 않고 열어 삭제·교체를 방지한다."""

from contextlib import contextmanager, ExitStack
import ctypes as ct
from ctypes import wintypes as win
from dataclasses import dataclass
import hashlib
import msvcrt
import os
from pathlib import Path
import re
import sys
import time
import unicodedata

from server.domain.errors import DomainError
from server.domain.tree import name_key

_kernel = ct.WinDLL("kernel32", use_last_error=True)


def _win(name, result, *params):
    method = getattr(_kernel, name)
    method.argtypes = params
    method.restype = result
    return method


class _Info(ct.Structure):
    _fields_ = [("flags", win.DWORD), ("created", win.FILETIME), ("access", win.FILETIME),
                ("modified", win.FILETIME), ("volume", win.DWORD), ("high", win.DWORD),
                ("low", win.DWORD), ("links", win.DWORD), ("index_high", win.DWORD),
                ("index_low", win.DWORD)]


class _Basic(ct.Structure):
    _fields_ = [(name, ct.c_longlong) for name in ("created", "access", "modified", "changed")]
    _fields_.append(("flags", win.DWORD))


class _Rename(ct.Structure):
    _fields_ = [("replace", win.BOOL), ("root", win.HANDLE), ("length", win.DWORD),
                ("name", ct.c_wchar * 1)]


_create = _win("CreateFileW", win.HANDLE, win.LPCWSTR, win.DWORD, win.DWORD, win.LPVOID,
               win.DWORD, win.DWORD, win.HANDLE)
_close = _win("CloseHandle", win.BOOL, win.HANDLE)
_info = _win("GetFileInformationByHandle", win.BOOL, win.HANDLE, ct.POINTER(_Info))
_basic = _win("GetFileInformationByHandleEx", win.BOOL, win.HANDLE, ct.c_int, win.LPVOID, win.DWORD)
_final = _win("GetFinalPathNameByHandleW", win.DWORD, win.HANDLE, win.LPWSTR, win.DWORD, win.DWORD)
_set = _win("SetFileInformationByHandle", win.BOOL, win.HANDLE, ct.c_int, win.LPVOID, win.DWORD)
_type = _win("GetDriveTypeW", win.UINT, win.LPCWSTR)
_volume = _win("GetVolumeInformationW", win.BOOL, win.LPCWSTR, win.LPWSTR, win.DWORD,
               win.LPVOID, win.LPVOID, win.LPVOID, win.LPWSTR, win.DWORD)
_device = _win("QueryDosDeviceW", win.DWORD, win.LPCWSTR, win.LPWSTR, win.DWORD)

_READ_ATTRIBUTES = 0x80
_LIST_OR_READ = 1
_ADD_FILE_AND_SUBDIRECTORY = 6
_DELETE = 0x10000
_SHARE_READ = 1
_SHARE_WRITE = 2
_BACKUP_SEMANTICS = 0x02000000
_OPEN_REPARSE_POINT = 0x00200000
_RESERVED = re.compile(r"(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])")
_BAD = frozenset('<>:"/\\|?*')


def denied():
    return DomainError("SCOPE_DENIED", "연결된 경로나 안전을 확인할 수 없는 항목입니다.")


def conflict():
    return DomainError("VERSION_CONFLICT", "대상이 바뀌었습니다. 목록을 다시 확인해 주세요.")


def validate_name(value: str) -> str:
    if (not value or value[-1] in ". " or unicodedata.normalize("NFC", value) != value
            or any(c in _BAD or unicodedata.category(c) in {"Cc", "Cs"} for c in value)
            or len(value.encode("utf-16-le")) > 510
            or _RESERVED.fullmatch(value.partition(".")[0].rstrip().casefold())):
        raise DomainError("VALIDATION_ERROR", "폴더 또는 파일 이름을 확인해 주세요.")
    return value


def components(path: str, *, empty=False, write=False) -> tuple[str, ...]:
    if empty and path == "":
        return ()
    parts = tuple(validate_name(name) for name in path.split("/"))
    if len(parts) > 32:
        raise DomainError("VALIDATION_ERROR", "최대 32단계까지 사용할 수 있습니다.")
    if write and name_key(parts[0]) == "output":
        raise DomainError("SCOPE_DENIED", "실행 결과 영역은 변경할 수 없습니다.")
    return parts


def names(path: Path):
    result = []
    seen = set()
    for name in os.listdir(path):
        key = name_key(validate_name(name))
        if key in seen:
            raise denied()
        seen.add(key)
        result.append(name)
    return sorted(result, key=name_key)


def unused(parent: Path, name: str):
    if any(name_key(item) == name_key(name) for item in names(parent)):
        raise DomainError("NAME_CONFLICT", "이미 사용 중인 이름입니다.")


def _check(value):
    if not value:
        raise ct.WinError(ct.get_last_error())
    return value


@dataclass(frozen=True)
class Stamp:
    identity: tuple[int, int]
    folder: bool
    size: int
    modified: int
    changed: int
    created: int
    flags: int

    @property
    def version(self):
        # 네이티브 반출 측에서도 같은 순서의 10진수와 원본 FILETIME을 사용한다.
        values = (*self.identity, "D" if self.folder else "F", self.size, self.modified,
                  self.changed, self.created, self.flags)
        return hashlib.sha256("|".join(map(str, values)).encode("ascii")).hexdigest()


def inspect(handle: int) -> Stamp:
    info = _Info()
    basic = _Basic()
    _check(_info(handle, ct.byref(info)))
    _check(_basic(handle, 0, ct.byref(basic), ct.sizeof(basic)))
    folder = bool(info.flags & 0x10)
    # 재분석 지점·오프라인 자리 표시자·장치를 전부 차단한다.
    if info.flags & (0x400 | 0x1000 | 0x40) or (not folder and info.links != 1):
        raise denied()
    return Stamp((info.volume, (info.index_high << 32) | info.index_low), folder,
                 (info.high << 32) | info.low, basic.modified, basic.changed,
                 basic.created, info.flags)


@contextmanager
def pin(path: Path, *, folder: bool | None = None, mutation=False, freeze=False,
        writable=False):
    """부모가 이미 고정된 대상 하나를 연다. 내용을 읽을 때 쓰기도 차단한다."""
    # FILE_READ_ATTRIBUTES만 요청한 핸들은 네이티브 공유 검사를 생략한다.
    access = _READ_ATTRIBUTES | _LIST_OR_READ | (_DELETE if mutation else 0)
    if writable:
        access |= _ADD_FILE_AND_SUBDIRECTORY
    share = _SHARE_READ if freeze else _SHARE_READ | _SHARE_WRITE
    handle = _create(str(path), access, share, None, 3, _BACKUP_SEMANTICS | _OPEN_REPARSE_POINT, None)
    if handle == win.HANDLE(-1).value:
        raise ct.WinError(ct.get_last_error())
    try:
        stamp = inspect(handle)
        if folder is not None and stamp.folder != folder:
            raise denied()
        final = ct.create_unicode_buffer(32768)
        count = _check(_final(handle, final, len(final), 0))
        if count >= len(final) or final.value.removeprefix("\\\\?\\").lower() != str(path).lower():
            raise denied()
        yield handle, stamp
    finally:
        _close(handle)


def move(handle: int, target: Path, *, replace=False):
    """현재 소유한 원본 핸들을 통해 같은 볼륨 안에서 원자적으로 이름을 바꾼다."""
    raw = str(target).encode("utf-16-le")
    memory = ct.create_string_buffer(ct.sizeof(_Rename) + len(raw))
    header = _Rename.from_buffer(memory)
    header.replace = replace
    header.length = len(raw)
    ct.memmove(ct.addressof(memory) + _Rename.name.offset, raw, len(raw))
    _check(_set(handle, 3, memory, len(memory)))


def remove(handle: int):
    flag = win.BOOLEAN(1)
    _check(_set(handle, 4, ct.byref(flag), ct.sizeof(flag)))


def _local(volume: str):
    fs = ct.create_unicode_buffer(64)
    mapped = ct.create_unicode_buffer(32768)
    if (_type(volume) != 3 or not _volume(volume, None, 0, None, None, None, fs, len(fs))
            or fs.value.upper() != "NTFS" or not _device(volume[:2], mapped, len(mapped))
            or not mapped.value.startswith("\\Device\\HarddiskVolume")):
        raise DomainError("SCOPE_DENIED", "내부 고정 NTFS 볼륨만 사용할 수 있습니다.")


def validate_root(root: Path, program: Path | None = None) -> Path:
    path = Path(root)
    if (not path.is_absolute() or not re.fullmatch(r"[A-Za-z]:", path.drive)
            or not path.name or ".." in path.parts):
        raise denied()
    location = Path(sys.executable).parent if program is None else Path(program)
    if location.name.lower() == "runtime" and (location.parent / "ArkFlow.exe").is_file():
        location = location.parent
    if path.is_relative_to(location) or location.is_relative_to(path):
        raise DomainError("SCOPE_DENIED", "프로그램 영역과 겹치지 않는 위치를 선택해 주세요.")
    for env in ("OneDrive", "OneDriveCommercial", "OneDriveConsumer"):
        home = os.environ.get(env)
        if home and Path(home).is_absolute() and path.is_relative_to(Path(home)):
            raise denied()
    _local(path.anchor)
    try:
        with guard(path, path), pin(path, folder=True, writable=True):
            pass
    except OSError as exc:
        raise denied() from exc
    return path


@contextmanager
def guard(root: Path, directory: Path, *, create=False):
    """루트의 조상부터 마지막 부모까지 고정한다. 의심스러운 요소를 통과하지 않는다."""
    if not directory.is_relative_to(root) or ".." in directory.parts:
        raise denied()
    target = Path(root.anchor)
    with ExitStack() as stack:
        volume = None
        for part in directory.parts[1:]:
            target = target / validate_name(part)
            if create and target.is_relative_to(root) and target != root:
                try:
                    target.mkdir()
                except FileExistsError:
                    pass
            handle, stamp = stack.enter_context(pin(target, folder=True))
            if volume is not None and volume != stamp.identity[0]:
                raise denied()
            volume = stamp.identity[0]
        yield handle, stamp


@contextmanager
def reader(root: Path, path: Path):
    with guard(root, path.parent), pin(path, folder=False, freeze=True) as (handle, before):
        with path.open("rb") as stream:
            yield stream
        if inspect(handle) != before:
            raise conflict()


@contextmanager
def _publish_handle(temporary: Path, original: Stamp):
    # 다른 읽기 핸들이 아직 열려 있으면 첫 독점 재개방이 실패할 수 있다.
    # 공유 위반(32)만 최대 465ms 기다린다. 확정 작업 자체는 반복하지 않는다.
    with ExitStack() as handles:
        for delay in (0, 0.015, 0.030, 0.060, 0.120, 0.240):
            if delay:
                time.sleep(delay)
            try:
                handle, current = handles.enter_context(
                    pin(temporary, folder=False, mutation=True, freeze=True)
                )
                break
            except OSError as error:
                if error.winerror != 32 or delay == 0.240:
                    raise
        if current.identity != original.identity or current.size != original.size:
            raise conflict()
        yield handle


def atomic_write(path: Path, data: bytes, *, replace=False):
    """호출자가 부모를 고정한 상태에서 원문을 저장한다."""
    from uuid import uuid4

    temporary = path.with_name(f".{uuid4()}.part")
    with temporary.open("xb") as stream:
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())
        original = inspect(msvcrt.get_osfhandle(stream.fileno()))
    with _publish_handle(temporary, original) as handle:
        try:
            if replace and path.exists():
                with pin(path, folder=False):
                    pass
            move(handle, path, replace=replace)
        except Exception:
            remove(handle)
            raise
