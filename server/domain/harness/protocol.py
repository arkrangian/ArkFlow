"""PAR-01/02 · 응답 원문 한 건에서 구조적 행의 경계만 해석한다."""
from dataclasses import dataclass
import json
import math
import re

from server.domain.errors import DomainError

_HEADER = re.compile(r'<arkflow_tool name="([a-z_]+)">')
_TOOL = re.compile(r"<\s*(/\s*)?arkflow_tool", re.I)
_FENCE = re.compile(r"[ \t]*(`{3,}|~{3,})[ \t]*([^\s`~]*)")
_FENCE_START = re.compile(r"[ \t]*(?:```|~~~)")
_META_ERROR = "도구 메타데이터(<meta> JSON) 형식이나 허용 항목을 확인해 주세요."
_CODE_ERROR = "Python 코드 영역(<code>...</code>) 형식을 확인해 주세요."
_ONE_ERROR = "한 번에 하나의 도구 요청만 처리할 수 있습니다."
_JOINED_ERROR = ("응답의 줄바꿈이 사라져 한 줄로 합쳐졌습니다. "
                 "AI에게 ```text 코드 블록으로 감싸 다시 출력해 달라고 요청해 주세요.")
_DIRECTIVE = re.compile(r"^[ \t\f]*#.*?coding[:=][ \t]*[-\w.]+", re.ASCII)
# 조회와 승인 대상의 목록을 모두 명시한다. 이름의 접두어로 권한을 정하지 않는다.
_LIMITS = {"list_files": 2000, "read_columns": 2000, "read_csv_slice": 50,
           "read_table": 100, "read_memo": 8000}
READ_TOOLS = frozenset(_LIMITS)
EXECUTION_TOOLS = frozenset({"run_python", "run_local_tool"})
_MAX_INTEGER = 2**53 - 1


def invalid(line=1, column=1, message="응답의 도구 형식과 입력 항목을 확인해 주세요."):
    raise DomainError("VALIDATION_ERROR", message, line=line, column=column)


@dataclass(frozen=True)
class Frame:
    name: str
    meta: dict
    code: str | None = None


def _unique(entries):
    obj = dict(entries)
    if len(obj) != len(entries):
        raise ValueError
    return obj


def _check(value, depth=0):
    if isinstance(value, (list, dict)):
        if depth >= 8:
            raise ValueError
        for item in value.values() if isinstance(value, dict) else value:
            _check(item, depth + 1)
    if isinstance(value, float) and not math.isfinite(value):
        raise ValueError


def _index(value):
    return type(value) is int and 0 <= value <= _MAX_INTEGER


def _label(value):
    return isinstance(value, str) and bool(value) and not value.isspace() and not any(c in value for c in "\0\r\n")


def _read_meta(name, meta):
    slicing = name == "read_csv_slice"
    offset, limit = ("row_offset", "row_limit") if slicing else ("offset", "limit")
    required = {"input_id", offset, limit}
    optional = set()
    if name in {"read_columns", "read_csv_slice"}:
        optional.add("file_ref")
    if name in {"list_files", "read_columns"}:
        optional.add("pattern")
    if slicing:
        optional.add("columns")
    if not required <= meta.keys() <= required | optional:
        return False
    if (not _label(meta["input_id"]) or not _index(meta[offset]) or
            type(meta[limit]) is not int or not 1 <= meta[limit] <= _LIMITS[name]):
        return False
    if "file_ref" in meta and not _label(meta["file_ref"]):
        return False
    if "pattern" in meta and (not _label(meta["pattern"]) or len(meta["pattern"]) > 128):
        return False
    if "columns" in meta:
        values = meta["columns"]
        # 문자열 "0"은 열 이름이며 정수 0과 구분한다. 중복·빈 헤더는 인덱스로 지정한다.
        if (not isinstance(values, list) or not 1 <= len(values) <= 20
                or not all(_index(item) or _label(item) for item in values)
                or len(set(values)) != len(values)):
            return False
    return True


def _info(name, raw, line):
    if len(raw.encode()) > 16384:
        invalid(line, message=_META_ERROR)
    try:
        meta = json.loads(raw, object_pairs_hook=_unique)
        _check(meta)
        json.dumps(meta, ensure_ascii=False).encode()
    except json.JSONDecodeError as exc:
        invalid(line + exc.lineno - 1, exc.colno, _META_ERROR)
    except (ValueError, RecursionError, OverflowError):
        invalid(line, message=_META_ERROR)
    if not isinstance(meta, dict):
        invalid(line, message=_META_ERROR)
    keys = set(meta)
    if name in READ_TOOLS:
        if not _read_meta(name, meta):
            invalid(line, message=_META_ERROR)
        return meta
    if name not in EXECUTION_TOOLS:
        invalid(line, message=_META_ERROR)
    explanation = meta.get("explanation")
    if not isinstance(explanation, str) or not 1 <= len(explanation) <= 2000 or explanation.isspace():
        invalid(line, message=_META_ERROR)
    if name == "run_python":
        inputs = meta.get("inputs")
        if (keys != {"inputs", "explanation"} or not isinstance(inputs, list) or not 1 <= len(inputs) <= 20
                or any(not isinstance(i, str) or not i for i in inputs) or len(set(inputs)) != len(inputs)):
            invalid(line, message=_META_ERROR)
    elif name == "run_local_tool":
        if (keys not in ({"tool_id", "explanation", "input_id"}, {"tool_id", "explanation", "selection_ref"})
                or any(not isinstance(v, str) or not v for v in meta.values())):
            invalid(line, message=_META_ERROR)
    else:
        invalid(line, message=_META_ERROR)
    return meta


def _bounds(lines):
    # 깨진 시작·종료 표지도 감지한다. 임의의 한 프레임을 골라 실행하지 않는다.
    start = end = None
    for i, line in enumerate(lines):
        for marker in _TOOL.finditer(line):
            if marker[1]:
                if end is not None:
                    invalid(i + 1, message=_ONE_ERROR)
                end = i
            else:
                if start is not None:
                    invalid(i + 1, message=_ONE_ERROR)
                start = i
    if start is None:
        invalid(1 if end is None else end + 1)
    if re.search(r"<(?:meta|code)\b", lines[start], re.I):
        invalid(start + 1, message=_JOINED_ERROR)
    if end is None:
        invalid(start + 1, message="도구 요청의 닫는 태그 </arkflow_tool>을 확인해 주세요.")
    if end <= start or lines[end] != "</arkflow_tool>":
        invalid(end + 1)
    return start, end


def _outer_fence(lines, start, end):
    # 설명은 펜스 바깥에서만 허용한다. 펜스와 프레임 사이는 빈 줄만 가능하다.
    before = [i for i in range(start) if lines[i]]
    after = [i for i in range(end + 1, len(lines)) if lines[i]]
    marker = None
    if before and _FENCE_START.match(lines[before[-1]]):
        opening = before.pop()
        fence = _FENCE.fullmatch(lines[opening])
        if not fence or not fence[2].isascii() or not after or lines[after[0]].lstrip(" \t") != fence[1]:
            invalid(opening + 1, message="도구 요청을 감싼 코드 블록의 시작과 끝을 확인해 주세요.")
        marker = fence[1]
        after = after[1:]
    for i in before + after:
        if _FENCE_START.match(lines[i]):
            invalid(i + 1, message="도구 요청 바깥에는 코드 블록을 한 겹만 사용해 주세요.")
        if re.match(r"[ \t]*</?(?:meta|code)\b", lines[i], re.I):
            invalid(i + 1, message=_META_ERROR if "meta" in lines[i].lower() else _CODE_ERROR)
    return marker is not None


def _skip_blank(lines, pos, stop):
    while pos < stop and not lines[pos]:
        pos += 1
    return pos


def parse(raw):
    try:
        size = len(raw.encode("utf-16-le")) // 2
    except UnicodeEncodeError as exc:
        invalid(raw.count("\n", 0, exc.start) + 1)
    raw = raw.removeprefix("\ufeff")
    if not raw or raw.isspace() or size > 240000:
        invalid()
    bad = re.search(r"\x00|\r(?!\n)", raw)
    if bad:
        invalid(raw.count("\n", 0, bad.start()) + 1)
    if not _TOOL.search(raw):
        return None

    # LF만 구분한다. 구조 비교용 줄과 실제 바이트를 복원하는 원문 조각은 분리한다.
    chunks = raw.split("\n")
    lines = [s.removesuffix("\r").rstrip(" \t") for s in chunks]
    start, end = _bounds(lines)
    match = _HEADER.fullmatch(lines[start])
    if not match:
        invalid(start + 1)
    outer = _outer_fence(lines, start, end)
    name = match[1]
    pos = _skip_blank(lines, start + 1, end)
    if lines[pos] == "<meta>":
        try:
            stop = lines.index("</meta>", pos + 1, end)
        except ValueError:
            invalid(pos + 1, message=_META_ERROR)
        meta = _info(name, "\n".join(chunks[pos + 1:stop]), pos + 2)
        pos = stop + 1
    else:
        single = re.fullmatch(r"<meta>(.*)</meta>", lines[pos])
        if not single:
            invalid(pos + 1, message=_META_ERROR)
        meta = _info(name, single[1], pos + 1)
        pos += 1
    pos = _skip_blank(lines, pos, end)
    if name != "run_python":
        if pos != end:
            invalid(pos + 1, message=_META_ERROR)
        return Frame(name, meta)

    if lines[pos] != "<code>":
        invalid(pos + 1, message=_CODE_ERROR)
    # 문자열 안의 독립 </code>를 끝으로 오인하지 않도록 뒤에서 확인한다.
    right = end - 1
    while right > pos and not lines[right]:
        right -= 1
    if lines[right] != "</code>":
        invalid(right + 1, message=_CODE_ERROR)
    left = pos + 1
    # 기존 응답의 본문 전용 Python 펜스 한 겹만 하위 호환한다.
    if lines[left] in ("```", "```python", "```py"):
        if outer or right - left < 2 or lines[right - 1] != "```":
            invalid(left + 1, message=_CODE_ERROR)
        left += 1
        right -= 1
    for i in range(left, right):
        if _FENCE_START.match(lines[i]) or lines[i] == "<code>":
            invalid(i + 1, message=_CODE_ERROR)
    code = "".join(c + "\n" for c in chunks[left:right])
    if not code or code.isspace():
        invalid(left + 1, message=_CODE_ERROR)
    return Frame(name, meta, code)


def validate_source(code):
    if (not code or code.isspace() or len(code.encode()) > 1 << 20
            or re.search(r"[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]", code)
            or any(_DIRECTIVE.match(s) for s in code.split("\n", 2)[:2])):
        invalid(message="빈 코드, 인코딩 변경 또는 방향 제어 문자를 확인해 주세요.")
