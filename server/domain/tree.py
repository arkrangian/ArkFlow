"""PRJ-01, PRJ-02. 이름, 깊이, 버전 및 최초 문서의 불변 조건."""

import json
import re
import unicodedata

from .errors import DomainError

MAX_DEPTH = 32
_FORBIDDEN = frozenset('<>:"/\\|?*')
_DEVICE = re.compile(r"(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])")


def name_key(text: str) -> str:
    return unicodedata.normalize("NFC", text.casefold())


def normalized_name(raw: str, *, top_document: bool = False) -> tuple[str, str]:
    name = unicodedata.normalize("NFC", raw).strip()
    key = name_key(name)
    if (
        not 1 <= len(name) <= 120
        or name.endswith(".")
        or any(char in _FORBIDDEN or unicodedata.category(char) in ("Cc", "Cs") for char in raw)
        or _DEVICE.fullmatch(key.split(".", 1)[0].rstrip())
        or (top_document and key == "data_folder")
    ):
        raise DomainError("VALIDATION_ERROR", "사용할 수 없는 이름입니다.", field="name")
    return name, key


def check_version(current: int, expected: int) -> None:
    if current != expected:
        raise DomainError(
            "VERSION_CONFLICT",
            "다른 변경이 먼저 저장됐습니다. 새로 고친 뒤 다시 시도해 주세요.",
            current_version=current,
        )


def check_depth(parent_depth: int, subtree_height: int) -> None:
    if parent_depth + subtree_height > MAX_DEPTH:
        raise DomainError(
            "STALE_SCOPE", "하위 문서를 포함해 최대 32단계까지 배치할 수 있습니다.",
            reason="DEPTH_LIMIT",
        )


def initial_body(kind: str, body: dict | None, *, saving=False) -> str:
    """빈 문서의 기본값을 적용하고 초기 본문 이외의 데이터 연결은 받지 않는다."""
    if kind == "folder":
        if body is not None and body != {}:
            raise DomainError("VALIDATION_ERROR", "폴더에는 본문을 넣을 수 없습니다.")
        return "{}"
    if kind == "memo":
        if body is None:
            body = {"text": ""}
        if set(body) != {"text"} or not isinstance(body["text"], str):
            raise DomainError("VALIDATION_ERROR", "메모에는 텍스트만 지정해 주세요.")
        if len(body["text"].encode("utf-8")) > 2 * 1024 * 1024:
            raise DomainError("TOO_LARGE", "메모는 2 MiB까지 저장할 수 있습니다.")
    elif kind == "sheet":
        if body is None:
            body = {"workbook": {}, "attachment_ids": []}
        if (
            set(body) != {"workbook", "attachment_ids"}
            or not isinstance(body["workbook"], dict)
            or not isinstance(body["attachment_ids"], list)
            or any(not isinstance(i, str) for i in body["attachment_ids"])
            or (not saving and body["attachment_ids"] != [])
        ):
            raise DomainError("VALIDATION_ERROR", "새 시트 형식 또는 첨부 목록을 확인해 주세요.")
    else:
        raise DomainError("VALIDATION_ERROR", "문서 종류를 확인해 주세요.")

    encoded = json.dumps(body, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    if len(encoded.encode("utf-8")) > 32 * 1024 * 1024:
        raise DomainError("TOO_LARGE", "문서는 32 MiB까지 저장할 수 있습니다.")
    return encoded
