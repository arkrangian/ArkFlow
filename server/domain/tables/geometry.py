"""TBL-01. 확정된 표와 병합의 닫힌 직사각형을 0 기반으로 다룬다."""

from dataclasses import dataclass
import re

from server.domain.errors import DomainError


def invalid(message):
    raise DomainError("VALIDATION_ERROR", message)


class TableProblem(Exception):
    """표 하나의 결과만 보류할 수 있는 데이터 오류."""

    def __init__(self, code="STRUCTURE"):
        self.code = code


def column_name(col):
    letters = ""
    col += 1
    while col:
        col, digit = divmod(col - 1, 26)
        letters = chr(65 + digit) + letters
    return letters


def address(row, col):
    return column_name(col) + str(row + 1)


def sheet_prefix(name):
    prefix = name if re.fullmatch(r"[\w.]+", name) else "'" + name.replace("'", "''") + "'"
    return prefix + "!"


def point(text):
    match = re.fullmatch(r"([A-Za-z]{1,3})([1-9]\d{0,6})", text, re.ASCII)
    if not match:
        invalid("시작 셀과 끝 셀을 확인해 주세요.")
    col = 0
    for letter in match[1].upper():
        col = col * 26 + ord(letter) - 64
    return int(match[2]) - 1, col - 1


@dataclass(frozen=True)
class Box:
    top: int
    left: int
    bottom: int
    right: int

    def __post_init__(self):
        if not (0 <= self.top <= self.bottom < 1048576 and 0 <= self.left <= self.right < 16384):
            invalid("표 또는 병합 범위의 행과 열을 확인해 주세요.")

    @classmethod
    def parse(cls, text):
        cells = text.split(":")
        if len(cells) != 2:
            invalid("표 범위는 A1:B2처럼 입력해 주세요.")
        return cls(*point(cells[0]), *point(cells[1]))

    @classmethod
    def merged(cls, value):
        keys = ("startRow", "startColumn", "endRow", "endColumn")
        if not isinstance(value, dict) or any(type(value.get(k)) is not int for k in keys):
            invalid("올바르지 않은 병합 정보입니다.")
        return cls(*(value[k] for k in keys))

    @property
    def area(self):
        return (self.bottom - self.top + 1) * (self.right - self.left + 1)

    def intersects(self, other):
        return (self.top <= other.bottom and self.bottom >= other.top
                and self.left <= other.right and self.right >= other.left)

    def contains(self, other):
        return (self.top <= other.top <= other.bottom <= self.bottom
                and self.left <= other.left <= other.right <= self.right)


def validate_ranges(tables):
    groups = {}
    boxes = {}
    cells = 0
    for table in tables:
        box = Box.parse(table["range_a1"])
        boxes[table["id"]] = box
        if table["spec"].get("needs_review"):
            continue
        cells += box.area
        if cells > 250_000:
            raise DomainError("TOO_LARGE", "한 문서의 표 추출 범위는 25만 셀까지입니다.")
        peers = groups.setdefault(table["sheet_id"], [])
        if any(peer.intersects(box) for peer in peers):
            invalid("같은 시트의 표 범위가 겹칩니다.")
        peers.append(box)
    return boxes


class Grid:
    def __init__(self, workbook, sheet_id, box):
        sheet = workbook.get("sheets", {}).get(sheet_id)
        if not sheet:
            raise TableProblem("SOURCE_UNKNOWN")
        self.box = box
        self.data = sheet.get("cellData", {})
        self.book = workbook
        self.name = sheet["name"]
        self.prefix = sheet_prefix(self.name)
        self.merges = {}
        for raw in sheet.get("mergeData", []):
            block = Box.merged(raw)
            if not box.intersects(block):
                continue
            if not box.contains(block):
                invalid("표 경계에 걸친 병합을 해제하거나 범위를 조정해 주세요.")
            for r in range(block.top, block.bottom + 1):
                for c in range(block.left, block.right + 1):
                    if (r, c) in self.merges:
                        invalid("병합 범위가 겹칩니다.")
                    self.merges[r, c] = block

    def anchor(self, pos):
        block = self.merges.get(pos)
        return (block.top, block.left) if block else pos

    def source(self, pos):
        return self.prefix + address(*self.anchor(pos))

    def cell(self, pos):
        row, col = self.anchor(pos)
        return self.data.get(str(row), {}).get(str(col), {})

    def value(self, pos):
        cell = self.cell(pos)
        value = cell.get("v")
        if (cell.get("f") or cell.get("si")) and (value is None or self.book.get("calc_pending")):
            raise TableProblem("CALC_PENDING")
        if (cell.get("f") or cell.get("si")) and value in (
            "#REF!", "#VALUE!", "#N/A", "#DIV/0!", "#NUM!", "#NAME?", "#NULL!", "#SPILL!", "#CALC!"
        ):
            raise TableProblem()
        if cell.get("t") == 3 and value in (0, 1):
            return bool(value)
        if cell.get("p") and value is None:
            raise TableProblem("SOURCE_UNKNOWN")
        return None if isinstance(value, str) and not value.strip() else value
