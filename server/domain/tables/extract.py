"""표별로 확정 가능한 값만 추출하며, 데이터 문제와 내부 오류를 구별한다."""

from hashlib import sha256
import json

from server.domain.errors import DomainError
from .geometry import Grid, TableProblem, address, column_name
from . import layout, units


_MAX_BYTES = 64 << 20


def _raw_grid(grid, table, document_id, version):
    box = grid.box
    columns = range(box.left, box.right + 1)
    rows = []
    for r in range(box.top, box.bottom + 1):
        values = []
        formats = {}
        for c in columns:
            pos = (r, c)
            if grid.anchor(pos) != pos:
                values.append(None)
                continue
            value, pattern = units.raw_cell(grid, pos)
            if pattern:
                formats[str(c - box.left)] = pattern
            values.append(value)
        if any(v is not None for v in values):
            row = {"r": r + 1, "v": values}
            if formats:
                row["fmt"] = formats
            rows.append(row)
    result = {
        "schema": 2, "table_id": table["id"], "document_id": document_id,
        "version": version, "sheet_name": grid.name, "note": table["spec"].get("note"),
        **{key: table[key] for key in ("sheet_id", "range_a1", "layout_type", "name")},
        "cols": [column_name(c) for c in columns],
        "merges": sorted(address(m.top, m.left) + ":" + address(m.bottom, m.right)
                         for m in set(grid.merges.values())),
        "rows": rows,
    }
    # 같은 서식을 반복 참조할 수 있으므로 메모·표시 형식·이스케이프를 포함한 UTF-8 크기를 센다.
    remaining = _MAX_BYTES
    for chunk in json.JSONEncoder(ensure_ascii=False, separators=(",", ":"), allow_nan=False).iterencode(result):
        remaining -= len(chunk.encode())
        if remaining < 0:
            raise DomainError("TOO_LARGE", "자유 영역의 값·메모·표시 형식이 64 MiB를 넘습니다.")
    return result


def extract(workbook, table, box, document_id, version):
    spec = table["spec"]
    layout.validate(table, box)
    if spec.get("needs_review"):
        raise TableProblem()
    grid = Grid(workbook, table["sheet_id"], box)
    if table["layout_type"] == "raw_grid":
        return _raw_grid(grid, table, document_id, version)
    fields = spec.get("fields", [])
    mapping = {}
    if table["layout_type"] == "key_value":
        counts = {}
        for field in fields:
            label = field["label"]
            i = counts.get(label, 0)
            mapping[label, i] = field
            counts[label] = i + 1
        rows = layout.cards(grid, spec)
    else:
        mapping = dict(enumerate(fields))
        rows = layout.matrix(grid, spec, transpose=table["layout_type"] == "row_header")
    records = []
    # 병합 셀의 큰 텍스트가 반복되면서 입력 크기의 수천 배로 증폭되지 않게 제한한다.
    remaining = _MAX_BYTES
    for group, origin, series in rows:
        cells, keys = [], set()
        for pos, title, label, identity in series:
            if len(label) > 1024:
                raise TableProblem()
            field = mapping.get(identity, {})
            if field:
                key = field["key"]
            elif isinstance(identity, int):
                key = f"field_{identity + 1:02d}"
            else:
                key = f"item_{sha256(label.encode()).hexdigest()[:24]}_{identity[1]}"
            if key in keys:
                raise TableProblem()
            keys.add(key)
            value, unit, scale = units.interpret(grid, pos, label, field)
            caption = label or field.get("label") or key
            remaining -= len(caption.encode()) + (len(value.encode()) if isinstance(value, str) else 0)
            if remaining < 0:
                raise DomainError("TOO_LARGE", "반복된 제목 또는 병합 텍스트가 너무 큽니다.")
            cells.append({
                "key": key, "label": caption,
                "value": value, "unit": unit, "scale": scale,
                "source_cell": grid.source(pos), "label_cell": grid.source(title),
            })
        if any(cell["value"] is not None for cell in cells):
            records.append({"record_index": len(records), "group": group,
                            "group_cell": origin, "cells": cells})
    return {
        "schema": 1, "table_id": table["id"], "document_id": document_id,
        "version": version, "sheet_name": grid.name, "records": records,
        **{key: table[key] for key in ("sheet_id", "range_a1", "layout_type", "name")},
    }
