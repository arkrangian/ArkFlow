"""DAT-04. 제한된 바이트를 데이터로만 읽는다. 텍스트를 명령이나 수식으로 해석하지 않는다."""

import csv
from decimal import Decimal, InvalidOperation

from server.domain.images import verify
from server.domain.tabular import TabularDetector, decode_text
from server.domain.workbook_sample import workbook_sample

TABLES = {".csv", ".tsv"}
TEXT = {".txt", ".json", ".md", ".py"}
IMAGES = {".jpg", ".jpeg", ".png"}
BLOCK = 16 << 20
TEXT_BLOCK = 64 << 10
PREVIEW_ROWS = 10
WIDE_THRESHOLD = 300


def read_limit(extension):
    if extension in TEXT:
        return TEXT_BLOCK
    if extension in TABLES or extension in IMAGES or extension == ".xlsx":
        return BLOCK
    return 0


def _ranges(header):
    result = []
    if len(header) <= WIDE_THRESHOLD:
        return result
    # 구간은 0부터 세며 첫 열과 끝 열의 원래 이름은 read_columns에서 확인한다.
    for start in range(0, len(header), 200):
        values = header[start:start + 200]
        band = dict(offset=start, count=len(values), first=values[0][:120], last=values[-1][:120])
        try:
            numbers = [Decimal(value) for value in values if len(value) <= 48]
            if len(numbers) == len(values) and all(number.is_finite() for number in numbers):
                band.update(minimum=str(min(numbers)), maximum=str(max(numbers)))
        except InvalidOperation:
            pass
        result.append(band)
    return result


def _table(extension, raw, cut, check):
    detector = TabularDetector(extension, raw, cut, check)
    header = detector.header
    columns = header or []
    wide = len(columns) > WIDE_THRESHOLD
    count = 30 if wide else len(columns)
    rows = []
    truncated = cut or wide or header is None
    try:
        for row in detector.rows():
            if len(rows) >= PREVIEW_ROWS:
                truncated = True
                break
            values = row[:count]
            truncated |= len(row) != len(columns) or any(len(value) > 256 for value in values)
            rows.append([value[:256] for value in values])
    except (csv.Error, ValueError):
        truncated = True
    check()
    sample = dict(kind="table", column_count=len(columns) if header is not None else None,
                  columns=columns[:count], column_indices=list(range(count)),
                  rows=rows, ranges=_ranges(columns), truncated=truncated, **detector.metadata())
    if wide:
        sample.update(tail_columns=columns[-10:], tail_indices=list(range(len(columns) - 10, len(columns))))
    return sample, header


def parse(extension, raw, cut, check):
    check()
    if extension in TABLES:
        return _table(extension, raw, cut, check)
    if extension in TEXT:
        encoding, text = decode_text(raw, cut)
        return dict(kind="text", encoding=encoding, text=text, truncated=cut), None
    if extension in IMAGES:
        if cut:
            raise ValueError
        return dict(kind="image", media_type=verify(extension, raw), truncated=False), None
    if extension == ".xlsx":
        if cut:
            raise ValueError
        return workbook_sample(raw, check), None
    return dict(kind="binary", truncated=False), None
