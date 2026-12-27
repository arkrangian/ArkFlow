"""TBL-01. 표 레이아웃을 공통 그룹·제목·값 위치 열거자로 변환한다."""

import unicodedata

from .geometry import TableProblem, invalid


def valid_note(value):
    return value is None or (isinstance(value, str) and len(value) <= 500 and
                             all(unicodedata.category(c) not in {"Cc", "Cs", "Zl", "Zp"} for c in value))


def validate(table, area):
    spec = table["spec"]
    if table["layout_type"] == "raw_grid":
        if spec.keys() - {"note", "needs_review"}:
            invalid("자유 영역은 제목이나 열 배치를 지정하지 않습니다.")
        return
    keys = [f["key"] for f in spec.get("fields", [])]
    if len(set(keys)) != len(keys) or any(not k.strip() for k in keys):
        invalid("표 안에서 각 필드 키는 고유해야 합니다.")
    if spec.get("needs_review"):
        return
    if table["layout_type"] == "key_value":
        if "header_depth" in spec or not spec.get("pairs"):
            invalid("항목과 값 열을 지정해 주세요.")
        indices = [i for p in spec["pairs"] for i in (p["key_col"], p["value_col"])]
        if spec.get("group_col") is not None:
            indices.append(spec["group_col"])
        if len(indices) != len(set(indices)) or min(indices) < 0 or max(indices) > area.right - area.left:
            invalid("그룹, 항목, 값 열은 서로 다르고 표 안에 있어야 합니다.")
    elif spec.get("pairs") or spec.get("group_col") is not None or spec.get("fill_down"):
        invalid("열 쌍과 그룹 지정은 항목·값 표에서만 사용할 수 있습니다.")


def matrix(grid, spec, *, transpose):
    b = grid.box
    depth = spec.get("header_depth", 1)
    n, m = b.bottom - b.top + 1, b.right - b.left + 1
    if transpose:
        n, m = m, n
    if n <= depth:
        raise TableProblem()

    def at(i, j):
        x, y = (j, i) if transpose else (i, j)
        return b.top + x, b.left + y

    fields = []
    for j in range(m):
        path = {}
        for i in range(depth):
            pos = at(i, j)
            value = grid.value(pos)
            if value is not None:
                path[grid.anchor(pos)] = str(value).strip()
        label = " / ".join(path.values())
        fields.append((label, next(reversed(path), at(depth - 1, j)), j))
    for i in range(depth, n):
        cells = []
        for label, title, j in fields:
            pos = at(i, j)
            anchor = grid.anchor(pos)
            if (transpose and (anchor[0] != pos[0] or anchor[1] < b.left + depth)
                    or not transpose and (anchor[1] != pos[1] or anchor[0] < b.top + depth)):
                raise TableProblem()
            cells.append((pos, title, label, j))
        yield None, None, cells


def cards(grid, spec):
    b = grid.box
    group_col = spec.get("group_col")
    group = origin = None
    cells = []
    counts = {}
    pairs = sorted(spec["pairs"], key=lambda p: p["key_col"])
    for row in range(b.top, b.bottom + 1):
        if group_col is not None:
            pos = (row, b.left + group_col)
            name = grid.value(pos)
            if grid.anchor(pos)[1] != pos[1]:
                raise TableProblem()
            if ((name is None and not spec.get("fill_down"))
                    or (name is not None and pos == grid.anchor(pos))):
                if cells:
                    yield group, origin, cells
                group = name
                origin = grid.source(pos) if name is not None else None
                cells, counts = [], {}
        for pair in pairs:
            title = (row, b.left + pair["key_col"])
            value = (row, b.left + pair["value_col"])
            if grid.anchor(title) != title or grid.anchor(value) != value:
                raise TableProblem()
            label = grid.value(title)
            if label is None and grid.value(value) is None:
                continue
            if label is None or group_col is not None and group is None:
                raise TableProblem()
            label = str(label).strip()
            count = counts.get(label, 0)
            counts[label] = count + 1
            cells.append((value, title, label, (label, count)))
    if cells:
        yield group, origin, cells
