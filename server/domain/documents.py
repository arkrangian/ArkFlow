"""DOC-01/02. 저장할 본문과 전체 표 정의를 쓰기 트랜잭션 밖에서 검증한다."""

import json
import re
from uuid import uuid4

from .tables.geometry import Box, TableProblem, invalid, validate_ranges
from .tables.extract import extract
from .tables.layout import valid_note
from .tree import initial_body, normalized_name

_ATTACHMENT = re.compile(r"!\[[^\]\n]*\]\(attachment:([^)]+)\)")


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def references(kind, content):
    if kind == "sheet":
        return content["attachment_ids"]
    if kind == "memo":
        return list(dict.fromkeys(_ATTACHMENT.findall(content["text"])))
    return []


def _index(raw, limit):
    if not re.fullmatch(r"0|[1-9][0-9]{0,6}", raw) or int(raw) >= limit:
        invalid("셀 좌표를 확인해 주세요.")


def _sheet(sheet_id, sheet):
    if (not isinstance(sheet, dict) or sheet.get("id", sheet_id) != sheet_id
            or not isinstance(sheet.get("name"), str) or not sheet["name"].strip()
            or len(sheet["name"]) > 256 or sheet.get("hidden")
            or not isinstance(sheet.get("cellData", {}), dict)
            or not isinstance(sheet.get("mergeData", []), list)):
        invalid("시트 이름, 표시 여부와 구조를 확인해 주세요.")
    for merge in sheet.get("mergeData", []):
        Box.merged(merge)
    for r, row in sheet.get("cellData", {}).items():
        _index(r, 1048576)
        if not isinstance(row, dict):
            invalid("시트 행 구조를 확인해 주세요.")
        for c, cell in row.items():
            _index(c, 16384)
            if (not isinstance(cell, dict) or isinstance(cell.get("v"), (dict, list))
                    or cell.get("f") is not None and not isinstance(cell["f"], str)):
                invalid("셀 값과 수식을 확인해 주세요.")


def _workbook(book, attachments):
    if not book:
        if attachments:
            invalid("빈 통합 문서에는 이미지가 없습니다.")
        return
    sheets, order = book.get("sheets"), book.get("sheetOrder")
    if (not isinstance(sheets, dict) or not sheets or not isinstance(order, list)
            or any(not isinstance(i, str) or not i for i in order)
            or len(sheets) != len(order) or set(order) != sheets.keys()
            or not isinstance(book.get("styles", {}), dict)
            or type(book.get("date1904", False)) is not bool
            or type(book.get("calc_pending", False)) is not bool
            or not isinstance(book.get("images", []), list)):
        invalid("통합 문서의 시트 목록과 순서를 확인해 주세요.")
    for key, sheet in sheets.items():
        _sheet(key, sheet)
    names = {sheet["name"].casefold() for sheet in sheets.values()}
    if len(names) != len(order):
        invalid("시트 이름은 중복될 수 없습니다.")
    seen = set()
    for picture in book.get("images", []):
        if (not isinstance(picture, dict) or set(picture) != {"attachment_id", "sheet_id", "anchor"}
                or not isinstance(picture["attachment_id"], str)
                or not isinstance(picture["sheet_id"], str) or picture["sheet_id"] not in sheets):
            invalid("시트의 이미지 참조를 확인해 주세요.")
        anchor = picture["anchor"]
        if (not isinstance(anchor, dict) or set(anchor) != {"row", "col", "width", "height"}
                or any(type(n) not in (int, float) for n in anchor.values())
                or not 0 <= anchor["row"] < 1048576 or not 0 <= anchor["col"] < 16384
                or min(anchor["width"], anchor["height"]) <= 0):
            invalid("이미지 위치와 크기를 확인해 주세요.")
        seen.add(picture["attachment_id"])
    if seen != set(attachments) or len(seen) != len(attachments):
        invalid("이미지 참조가 첨부 목록과 다릅니다.")


def body_json(kind, body):
    encoded = initial_body(kind, body, saving=True)
    if kind == "sheet":
        _workbook(body["workbook"], body["attachment_ids"])
    return encoded


def definition(table):
    return {key: table[key] for key in ("id", "sheet_id", "name", "range_a1", "layout_type", "spec")}


def identify(requested, existing, removed):
    pending, active, client_keys = [], set(), {}
    for raw in requested:
        item = dict(raw)
        if "id" in item:
            if item["id"] not in existing or item["id"] in active:
                invalid("표 소유 문서와 중복 ID를 확인해 주세요.")
            active.add(item["id"])
        else:
            key = item.pop("client_key")
            if key in client_keys:
                invalid("신규 표 키가 중복됩니다.")
            item["id"] = client_keys[key] = str(uuid4())
        item["name"] = normalized_name(item["name"])[0]
        item["range_a1"] = item["range_a1"].upper()
        # 공백·null·생략은 같은 정의다. 요청과 기존 정의를 직접 수정하지 않는다.
        spec = item["spec"] = dict(item["spec"])
        note = spec.pop("note", None)
        if not valid_note(note):
            invalid("표 메모는 제어 문자가 없는 500자 이내의 한 줄이어야 합니다.")
        if note and note.strip():
            spec["note"] = note.strip()
        pending.append(item)
    if len(set(removed)) != len(removed) or set(removed) != existing - active:
        invalid("제거 목록과 빠진 표가 일치하지 않습니다.")
    return pending, {v: k for k, v in client_keys.items()}


def evaluate(document, pending, history):
    workbook = document["body"].get("workbook", {})
    areas = validate_ranges(pending)
    version, owner = document["version"], document["id"]
    for item in pending:
        error = None
        try:
            result = encode(extract(workbook, item, areas[item["id"]], owner, version))
            good = version
        except TableProblem as problem:
            error = problem.code
            good, result = history.get(item["id"], (None, None))
        yield {**item, "document_id": owner, "attempted_version": version,
               "good_version": good, "error_code": error}, result
