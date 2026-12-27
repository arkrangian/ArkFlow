"""API-02. 목록의 범위와 버전이 바뀌면 기존 위치에서 더 읽지 않는다."""

import hashlib
import hmac
import json
import secrets
from collections.abc import Iterable

from .errors import DomainError

# 토큰은 서버가 재시작하면 함께 만료된다.
_SESSION_KEY = secrets.token_bytes(32)


def stale_cursor() -> DomainError:
    return DomainError("STALE_CURSOR", "목록이 변경됐습니다. 처음부터 다시 조회해 주세요.")


def page(rows: Iterable[dict], scope: tuple, limit: int, cursor: str | None) -> dict:
    """정렬된 메타데이터만 순회하고 실제 반환할 한 쪽만 메모리에 둔다."""
    digest = hmac.new(_SESSION_KEY, json.dumps(scope).encode(), hashlib.sha256)
    previous_id = None
    if cursor is not None:
        previous_id, separator, signature = cursor.partition(".")
        if not separator or len(previous_id) != 36 or len(signature) != 64 or not cursor.isascii():
            raise stale_cursor()

    items = []
    started = previous_id is None
    for row in rows:
        # 버전은 메타데이터 변경마다 증가한다. 삭제된 항목은 목록에서 빠진다.
        digest.update(f"{row['id']}:{row['version']}\n".encode())
        if not started:
            started = row["id"] == previous_id
        elif len(items) <= limit:
            items.append(row)

    def token(item_id: str) -> str:
        value = digest.copy()
        value.update(item_id.encode())
        return f"{item_id}.{value.hexdigest()}"

    if previous_id is not None and (
        not started or not hmac.compare_digest(cursor, token(previous_id))
    ):
        raise stale_cursor()
    next_cursor = token(items[limit - 1]["id"]) if len(items) > limit else None
    return {"items": items[:limit], "next_cursor": next_cursor}
