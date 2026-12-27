"""SEL-01 · 선택 목록의 경로는 승인한 스냅샷의 키로만 사용한다."""
import csv
import io
import json
import re

from server.domain.errors import DomainError


def _invalid():
    return DomainError("VALIDATION_ERROR", "선별 파일의 형식과 일대일 짝을 확인해 주세요.")


def _object(items):
    if len(dict(items)) != len(items):
        raise _invalid()
    return dict(items)


def _constant(_):
    raise _invalid()


def strict_object(data):
    try:
        result = json.loads(data.decode("utf-8"), object_pairs_hook=_object,
                            parse_constant=_constant)
        if not isinstance(result, dict):
            raise _invalid()
        return result
    except (ValueError, RecursionError):
        raise _invalid() from None


def decode_pairs(data):
    if len(data) > 1 << 20:
        raise DomainError("TOO_LARGE", "선별 파일은 1 MiB까지 허용합니다.")
    body = strict_object(data)
    if (body.keys() != {"schema", "pairs"} or type(body["schema"]) is not int or body["schema"] != 2
            or not isinstance(body["pairs"], list) or not 1 <= len(body["pairs"]) <= 200):
        raise _invalid()
    seen = set()
    for pair in body["pairs"]:
        if (not isinstance(pair, dict) or pair.keys() != {"pair_id", "source", "tool_input"}
                or not isinstance(pair["pair_id"], str)
                or not re.fullmatch("[A-Za-z0-9_-]{1,48}", pair["pair_id"])
                or pair["pair_id"].casefold() in seen):
            raise _invalid()
        seen.add(pair["pair_id"].casefold())
        for role in ("source", "tool_input"):
            part = pair[role]
            if (not isinstance(part, dict) or part.keys() != {"input_id", "path"}
                    or not all(isinstance(v, str) and v for v in part.values())):
                raise _invalid()
    return body["pairs"]


def verify_csv(stream):
    """호스트와 별개로 형식·열 수·내용을 줄 단위로 검사한다."""
    text = io.TextIOWrapper(stream, encoding="utf-8-sig", newline="")
    try:
        def lines():
            while line := text.readline((1 << 20) + 1):
                if len(line) > 1 << 20 or "\x00" in line:
                    raise ValueError
                yield line

        reader = csv.reader(lines(), strict=True)
        header = next(reader, None)
        if not header or not any(cell.strip() for cell in header):
            raise ValueError
        nonempty = False
        for row in reader:
            if len(row) != len(header):
                raise ValueError
            nonempty |= any(cell.strip() for cell in row)
        if not nonempty:
            raise ValueError
    except (csv.Error, ValueError):
        raise DomainError("VALIDATION_ERROR", "CSV 헤더와 본문 행의 열 수 및 값을 확인해 주세요.") from None
    finally:
        text.detach()
