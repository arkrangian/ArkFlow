"""DAT-04. 프로파일, 원자료 미리보기, 범위 조회가 같은 물리행과 열을 사용한다."""

import codecs
import csv
import io
from itertools import islice
import re

MAX_RECORD = 1 << 20
MAX_COLUMNS = 65536
_PROBE = 2 * MAX_RECORD
_SEPARATOR = (",", "\t", ";", "|")
_KEY_VALUE = re.compile(r"^[^\d\s:=,;|\t][^:=,;|\t]{0,79}[:=]")


class ScanLimit(ValueError):
    """바이트 경계에서 끝나지 않은 레코드는 부분 행으로 반환하지 않는다."""


def decode_text(raw, cut):
    if raw.startswith((b"MZ", b"PK\x03\x04")):
        raise ValueError
    if raw.startswith(codecs.BOM_UTF16_LE):
        candidates, raw = ("utf-16-le",), raw[2:]
    elif raw.startswith(codecs.BOM_UTF16_BE):
        candidates, raw = ("utf-16-be",), raw[2:]
    elif raw.startswith(codecs.BOM_UTF8):
        candidates = ("utf-8-sig",)
    elif b"\0" in raw:
        # BOM이 없으면 2바이트 경계의 구분자와 개행 방향을 함께 확인한다.
        head = raw[:8192]
        left, right = head[::2], head[1::2]

        def markers(a, b):
            return sum(x in b",;\t|\r\n" and y == 0 for x, y in zip(a, b))

        le, be = markers(left, right), markers(right, left)
        if max(le, be) < 2 or min(le, be):
            raise ValueError
        candidates = ("utf-16-le" if le else "utf-16-be",)
    else:
        candidates = ("utf-8", "cp949")
    for encoding in candidates:
        try:
            text = codecs.getincrementaldecoder(encoding)().decode(raw, final=not cut)
        except UnicodeDecodeError:
            continue
        if "\0" in text:
            raise ValueError
        return encoding, text
    raise ValueError


def _records(text, cut, separator, check):
    stream = io.StringIO(text, newline="")
    size = 0

    def lines():
        nonlocal size
        while line := stream.readline(MAX_RECORD + 1):
            size += len(line)
            if size > MAX_RECORD:
                raise ValueError
            if cut and not line.endswith(("\r", "\n")):
                raise ScanLimit
            yield line
        if cut and size:
            # 따옴표 안의 줄바꿈 뒤에서 잘린 경우에도 완전한 레코드가 아니다.
            raise ScanLimit

    reader = csv.reader(lines(), delimiter=separator, strict=True)
    start = 0
    for row in reader:
        size = 0
        if reader.line_num % 128 == 0:
            check()
        if len(row) > MAX_COLUMNS:
            raise ValueError
        if row and (len(row) > 1 or row[0].strip()):
            yield start, reader.line_num, row
        start = reader.line_num


def _numeric(row):
    values = [value.strip() for value in row[:32] if value.strip()]
    if not values:
        return False
    try:
        for value in values:
            float(value)
    except ValueError:
        return False
    return True


def _candidate(text, cut, separator, check):
    # 필드 안의 구분자와 개행은 실제 CSV 파서가 처리한다. 후보마다 짧은 구조 정보만 유지한다.
    records = []
    try:
        for start, end, row in islice(_records(text, cut, separator, check), 64):
            first = row[0].lstrip()
            meta = bool(_KEY_VALUE.match(first.removeprefix("#").lstrip()))
            if len(row) >= 3 and first.startswith("#"):
                meta = False
            records.append((start, end, len(row), meta, _numeric(row)))
    except (csv.Error, ValueError):
        pass
    if not records:
        return None
    best = None
    for index, (start, _, width, meta, numeric) in enumerate(records):
        if index:
            _, end, previous, note, _ = records[index - 1]
            if previous == width and not note and start == end:
                continue
        if width == 1 and index:
            continue
        # 본문 시작 후보에서 연속으로 일치하는 레코드 수와 헤더의 이름 유무를 비교한다.
        adjacent = 0
        for item in records[index + 1:index + 9]:
            if item[2] != width:
                break
            adjacent += 1
        # 같은 폭의 두 열짜리 서문 뒤에 빈 줄로 분리된 본문이 올 수 있다.
        separate = index >= 2 and width == 2 and records[index - 1][1] < start and adjacent > 0
        score = (width >= 2, not meta, not numeric, adjacent > 0, min(width, 4), separate, adjacent, width)
        if best is None or score > best[0]:
            best = score, start, width, meta, numeric, adjacent, index
    return best, records


class TabularDetector:
    def __init__(self, extension, raw, cut, check):
        check()
        self.encoding, self._text = decode_text(raw, cut)
        self._cut = cut
        self._check = check
        self.warnings = []
        self.header = []
        self.header_row_index = self.data_start_row = None
        self.delimiter = "\t" if extension == ".tsv" else ","
        prefix = self._text[:_PROBE]
        candidates = []
        for separator in dict.fromkeys((self.delimiter, *_SEPARATOR)):
            check()
            if separator != self.delimiter and separator not in prefix:
                continue
            result = _candidate(prefix, cut or len(prefix) < len(self._text), separator, check)
            if result:
                candidates.append((separator, *result))
        start = 0
        if candidates:
            self.delimiter, best, records = max(candidates, key=lambda candidate: candidate[1][0])
            score, start, width, meta, numeric, adjacent, index = best
            if not adjacent or width < 2 or meta or numeric:
                self.warnings.append("헤더와 데이터 시작 위치를 확인해 주세요.")
            if any(item[2] != width for item in records[index + 1:]):
                self.warnings.append("행마다 열 개수가 다릅니다.")
            if sum(item[1][0] == score for item in candidates) > 1:
                self.warnings.append("구분자 후보가 여러 개입니다.")
        else:
            self.warnings.append("완전한 헤더를 찾지 못했습니다.")
        try:
            records = self._records()
            for line, _, row in records:
                if line == start:
                    self.header_row_index = line
                    self.header = row
                    break
            following = next(records, None)
            if following:
                self.data_start_row = following[0]
        except (ValueError, csv.Error):
            if self.header_row_index is None:
                self.header = None
            self.warnings.append("표본에 불완전한 행이 있습니다.")
        self.preamble_lines = self.header_row_index or 0
        self.confidence = "ambiguous" if self.warnings else "high"

    def _records(self):
        return _records(self._text, self._cut, self.delimiter, self._check)

    def rows(self):
        if self.header is None:
            raise ValueError
        for start, _, row in self._records():
            if self.header_row_index is not None and start > self.header_row_index:
                self._check()
                yield row

    def metadata(self):
        result = dict(encoding=self.encoding, delimiter=self.delimiter, header_row_index=self.header_row_index,
                      data_start_row=self.data_start_row, preamble_lines=self.preamble_lines,
                      confidence=self.confidence, warnings=list(self.warnings))
        if self.confidence == "ambiguous":
            result["original_top"] = [line[:256] for line in self._text[:4096].splitlines()[:8]]
        return result
