"""승인한 분석 입력과 표시용 진행 이벤트만 노출한다."""
from collections.abc import Sized
from contextlib import contextmanager, ExitStack
import ctypes
import json
import math
import msvcrt
import os
from pathlib import Path
import stat
import threading
import time

__all__ = ["inputs", "input_meta", "output_dir", "stage", "progress", "metric", "register_output",
           "save_output", "read_csv_chunks", "track"]

_inputs = tuple(json.loads(os.environ["ARKFLOW_INPUTS_JSON"]))
_output = Path(os.environ["ARKFLOW_OUTPUT_DIR"])
_pipe = msvcrt.open_osfhandle(int(os.environ["ARKFLOW_EVENT_HANDLE"]), os.O_WRONLY | os.O_BINARY)
_lock = threading.Lock()
_times = []


def inputs() -> list[Path]:
    return [Path(entry["path"]) for entry in _inputs]


def input_meta() -> list[dict]:
    return [{key: entry[key] for key in ("id", "kind", "label", "sha256")} for entry in _inputs]


def output_dir() -> Path:
    return _output


def _send(kind, *, final=False, **fields):
    try:
        body = json.dumps(dict(type=kind, **fields), ensure_ascii=False,
                          allow_nan=False, separators=(",", ":")).encode("utf8") + b"\n"
        if len(body) > 8192:
            return
        with _lock:
            now = time.monotonic()
            _times[:] = [at for at in _times if at > now - 1]
            # 초당 20개 중 완료와 출력 통지를 위한 두 자리를 남긴다.
            priority = final or kind == "register_output" or (kind == "progress" and fields["current"] == fields["total"])
            if len(_times) >= 18 and not priority:
                return
            while len(_times) >= 20:
                time.sleep(max(0, _times[0] + 1 - now))
                now = time.monotonic()
                _times[:] = [at for at in _times if at > now - 1]
            _times.append(now)
            os.write(_pipe, body)
    except (OSError, ValueError, OverflowError):
        # 표시용 파이프가 끊겨도 분석의 종료 상태를 바꾸지 않는다.
        pass


def _number(value):
    return (type(value) is int and value.bit_length() < 1024) or (type(value) is float and math.isfinite(value))


def stage(text):
    if isinstance(text, str) and 0 < len(text) <= 8192:
        _send("stage", text=text)


def progress(current, total):
    if _number(current) and _number(total) and total > 0 and 0 <= current <= total:
        _send("progress", current=current, total=total)


def metric(name, value):
    if isinstance(name, str) and 0 < len(name) <= 8192 and _number(value):
        _send("metric", name=name, value=value)


def track(iterable, total=None, desc=None):
    """처리가 끝난 항목만 세고, 정상 종료할 때 마지막 상태를 알린다."""
    if total is None:
        if isinstance(iterable, Sized):
            total = len(iterable)
    elif isinstance(total, bool) or not isinstance(total, int) or total <= 0:
        raise ValueError("total은 양의 정수여야 합니다.")
    if isinstance(desc, str) and desc.strip():
        stage(desc)
    done = 0
    next_update = 0
    for item in iterable:
        yield item
        done += 1
        now = time.monotonic()
        if now >= next_update:
            next_update = now + 0.1
            if total is None:
                metric("items", done)
            elif done < total:
                progress(done, total)
    if total is None:
        _send("metric", final=True, name="items", value=done)
    elif total and done:
        progress(total, total)


def register_output(relative_path):
    value = str(relative_path).replace("\\", "/")
    if (0 < len(value) <= 8192 and not any(v in ("", ".", "..") for v in value.split("/"))
            and ":" not in value and not any(ord(c) < 32 for c in value)):
        _send("register_output", path=value)


@contextmanager
def _pin_directory(path):
    # 재분석 지점 자체를 열고, 사용 중 이름 변경·삭제 공유를 허용하지 않는다.
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    open_dir = kernel.CreateFileW
    open_dir.restype = ctypes.c_void_p
    handle = open_dir(str(path), 0x80, 3, None, 3, 0x02200000, None)
    if handle == ctypes.c_void_p(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        info = path.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            raise ValueError("실제 출력 폴더만 사용할 수 있습니다.")
        yield
    finally:
        kernel.CloseHandle(ctypes.c_void_p(handle))


@contextmanager
def _direct_writer(path):
    # 기존 파일과 링크를 따라가거나 덮어쓰지 않는다.
    with path.open("xb") as stream:
        try:
            yield stream
            stream.flush()
        except BaseException:
            stream.close()
            path.unlink(missing_ok=True)
            raise


def _serialize(stream, extension, data, options):
    if isinstance(data, bytes) and not options:
        stream.write(data)
    elif isinstance(data, str):
        stream.write(data.encode(**options))
    elif isinstance(data, (dict, list)) and extension == ".json":
        options.setdefault("ensure_ascii", False)
        options.setdefault("allow_nan", False)
        stream.write(json.dumps(data, **options).encode())
    elif extension in {".xlsx", ".csv", ".tsv"}:
        from pandas import DataFrame
        if isinstance(data, DataFrame):
            options.setdefault("index", False)
            if extension == ".xlsx":
                options.setdefault("engine", "openpyxl")
                data.to_excel(stream, **options)
            else:
                options.setdefault("sep", "\t" if extension == ".tsv" else ",")
                data.to_csv(stream, **options)
            return
        from openpyxl import Workbook
        if isinstance(data, Workbook) and extension == ".xlsx" and not options:
            data.save(stream)
            return
        raise TypeError("파일 형식에 맞는 데이터프레임 또는 통합 문서가 필요합니다.")
    else:
        raise TypeError("출력 데이터 형식과 저장 옵션을 확인하세요.")


def save_output(relative_path, data, **kwargs) -> Path:
    """출력 폴더의 새 파일에 저장한 뒤에만 상대 경로를 알린다."""
    relative = os.fspath(relative_path).replace("\\", "/")
    parts = relative.split("/")
    if ":" in relative or any(part in ("", ".", "..") or os.path.isreserved(part) for part in parts):
        raise ValueError("출력 폴더 내부의 안전한 상대 경로를 지정하세요.")
    extension = Path(parts[-1]).suffix.lower()
    if extension not in {".txt", ".json", ".csv", ".tsv", ".xlsx", ".jpg", ".jpeg", ".png"}:
        raise ValueError("지원하지 않는 출력 파일 확장자입니다.")
    directory = output_dir()
    with ExitStack() as stack:
        stack.enter_context(_pin_directory(directory))
        for part in parts[:-1]:
            directory /= part
            directory.mkdir(exist_ok=True)
            stack.enter_context(_pin_directory(directory))
        path = directory / parts[-1]
        with _direct_writer(path) as stream:
            _serialize(stream, extension, data, kwargs)
    register_output(relative)
    return path


def read_csv_chunks(path, usecols=None, chunksize=None, stage=None, **kwargs):
    """전체 열 수로 묶음 크기를 제한하고, 정상 순회 완료 시에만 100%를 보고한다."""
    import pandas as pd
    path = Path(path)
    if ".." in path.parts or not any(path == item or path.is_relative_to(item) for item in inputs()):
        raise ValueError("승인된 입력 파일 또는 입력 폴더의 하위 파일을 지정하세요.")
    if chunksize is not None and (type(chunksize) is not int or chunksize < 1):
        raise ValueError("청크 크기는 양의 정수여야 합니다.")
    if kwargs.get("iterator") or kwargs.get("memory_map"):
        raise ValueError("청크 판독에서는 별도 반복자와 메모리 매핑을 지원하지 않습니다.")
    if isinstance(stage, str) and 0 < len(stage) <= 8192:
        _send("stage", text=stage)
    # 선택 열만 세면 넓은 원본을 토큰화할 때 필요한 공간이 과소평가된다.
    header = pd.read_csv(path, **{**kwargs, "nrows": 0, "index_col": None})
    size = max(1, min(10_000, 200_000 // max(1, len(header.columns))))
    with path.open("rb") as stream:
        total = max(1, os.fstat(stream.fileno()).st_size)
        previous = 0
        with pd.read_csv(stream, usecols=usecols, chunksize=min(size, chunksize or size), **kwargs) as reader:
            for frame in reader:
                yield frame
                # 파서의 선행 읽기가 있어도 마지막 묶음 처리 전에는 완료로 표시하지 않는다.
                current = min(99, stream.tell() * 100 // total)
                if current > previous:
                    progress(current, 100)
                    previous = current
    progress(100, 100)
