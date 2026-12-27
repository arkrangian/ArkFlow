"""DAT-01 · 실행 원장의 확인된 메타데이터만 목록 표시명으로 사용한다."""

from datetime import datetime
import json
import re

from server.domain.errors import DomainError
from server.domain.harness.selection import strict_object
from .batch_journal import BatchRecord, bounded
from .journal import digest, valid_id
from .ntfs import names


def _approval(storage, records, project, eid):
    if not valid_id(eid):
        raise ValueError
    state = strict_object(bounded(storage, records / eid / "state.json", 65536))
    if (state.get("project_id") != project or state.get("execution_id") != eid
            or not valid_id(state.get("proposal_id"))
            or type(state.get("consumed_at")) is not int or state["consumed_at"] <= 0):
        raise ValueError
    return state


def _batch(storage, records, project, bid, request):
    if request.get("project_id") != project or request.get("batch_id") != bid:
        raise ValueError
    batch = strict_object(bounded(storage, records / bid / "batch.json", 2 << 20))
    rows = batch.get("items")
    if not isinstance(rows, list) or not 1 <= len(rows) <= 200:
        raise ValueError
    approvals = {}

    def approved(eid):
        if eid not in approvals:
            state = _approval(storage, records, project, eid)
            if any(request[key] != state.get(key) or request[key] != batch.get(key)
                   for key in BatchRecord.KEYS):
                raise ValueError
            approvals[eid] = state
        return approvals[eid]

    # 재개해도 표시 시각은 최초 실행 시각이다. 재승인한 항목도 해당 실행의 승인을 대조한다.
    started = approved(request["first_execution_id"])["consumed_at"]
    pairs, children = set(), set()
    for index, row in enumerate(rows):
        if not isinstance(row, dict) or row.get("state") not in (
                "success", "pending", "running", "publishing", "stopped", "failed"):
            raise ValueError
        if row.get("state") != "success":
            continue
        pair, child = row["pair_id"], row["child_execution_id"]
        if (index != len(pairs) or not re.fullmatch(r"[A-Za-z0-9_-]{1,48}", pair)
                or pair.casefold() in pairs or not valid_id(child) or child in children
                or not re.fullmatch("[a-f0-9]{64}", row["sha256"])
                or type(row.get("size_bytes")) is not int or not 0 < row["size_bytes"] <= 1 << 30
                or row.get("proposal_id") != approved(row["execution_id"])["proposal_id"]):
            raise ValueError
        pairs.add(pair.casefold())
        children.add(child)
    return started, f"일괄 변환 · {len(pairs)}개 완료"


def _single(storage, records, project, eid):
    state = _approval(storage, records, project, eid)
    if state.get("state") != "success" or "batch_id" in state:
        raise ValueError
    raw = bounded(storage, records / eid / "outputs.json", 4 << 20)
    if digest(raw) != state.get("outputs_sha256"):
        raise ValueError
    rows = json.loads(raw)
    if not isinstance(rows, list) or not 1 <= len(rows) <= 200:
        raise ValueError
    if "tool_id" in state and "code_sha256" not in state:
        kind = "로컬 도구"
    elif "tool_id" not in state and re.fullmatch("[a-f0-9]{64}", state["code_sha256"]):
        kind = "Python 분석"
    else:
        raise ValueError
    return state["consumed_at"], f"{kind} · 결과 {len(rows)}개"


def display_name(storage, records, project, eid):
    """파일 본문은 읽지 않는다. 원장이 없거나 손상된 경우 실제 폴더명으로 돌아간다."""
    if not valid_id(eid):
        return None
    try:
        with storage.guard(records / eid):
            if "request.json" in names(records / eid):
                request = strict_object(bounded(storage, records / eid / "request.json", 65536))
                started, summary = _batch(storage, records, project, eid, request)
            else:
                started, summary = _single(storage, records, project, eid)
        local = datetime.fromtimestamp(started // 1000)
        return f"{local:%m-%d %H:%M} · {summary}"
    except (DomainError, OSError, KeyError, TypeError, ValueError, OverflowError, RecursionError):
        return None
