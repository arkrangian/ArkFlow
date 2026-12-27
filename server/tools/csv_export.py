"""DAT-01/04 · XLS-01. 고정한 CSV/TSV 한 개를 호스트 전용 이진 파이프로 변환한다."""

import codecs
from contextlib import contextmanager, ExitStack
import csv
from hashlib import file_digest
import io
import math
from pathlib import Path
import re
import sys
from xml.sax.saxutils import escape, quoteattr
from zipfile import ZIP_DEFLATED, ZipFile

from server.domain.errors import DomainError
from server.domain.harness.selection import strict_object
from server.domain.tables.geometry import column_name
from server.domain.tabular import MAX_RECORD, TabularDetector
from server.storage import ntfs
from server.storage.batch_journal import BatchRecord
from server.storage.journal import digest, encode, valid_id


class ConversionError(Exception):
    """호스트에는 네 가지 고정 코드만 전달하고 원문과 경로는 반환하지 않는다."""


def _require(ok, code="INVALID_OUTPUT"):
    if not ok:
        raise ConversionError(code)


class _Ledger:
    """출력 한 건에 필요한 원장과 승인 기록을 해시 대조가 끝날 때까지 고정한다."""

    def __init__(self, stack, root, project, base):
        self.stack, self.root, self.project = stack, root, project
        self.records = base / ".internal/executions"
        self.approvals = {}

    def read(self, eid, name, limit=65536):
        _require(valid_id(eid))
        source = self.stack.enter_context(ntfs.reader(self.root, self.records / eid / name))
        raw = source.read(limit + 1)
        _require(len(raw) <= limit)
        return raw

    def approved(self, eid):
        if eid not in self.approvals:
            state = strict_object(self.read(eid, "state.json"))
            _require(state.get("project_id") == self.project and state.get("execution_id") == eid
                     and valid_id(state.get("proposal_id")) and type(state.get("consumed_at")) is int
                     and state["consumed_at"] > 0)
            self.approvals[eid] = state
        return self.approvals[eid]

    def single(self, eid, relative):
        state = self.approved(eid)
        raw = self.read(eid, "outputs.json", 4 << 20)
        _require(state["state"] == "success" and "batch_id" not in state
                 and digest(raw) == state["outputs_sha256"])
        wrapper = strict_object(b'{"outputs":' + raw + b'}')
        outputs = wrapper["outputs"]
        _require(len(wrapper) == 1 and isinstance(outputs, list) and 1 <= len(outputs) <= 200)
        found = None
        seen = set()
        for item in outputs:
            path = item["path"]
            ntfs.components(path)
            _require(path.casefold() not in seen)
            seen.add(path.casefold())
            if path == relative:
                found = item
        _require(found is not None)
        return found

    def batch(self, bid, relative):
        request = strict_object(self.read(bid, "request.json"))
        batch = strict_object(self.read(bid, "batch.json", 2 << 20))
        rows = batch["items"]
        _require(request["batch_id"] == bid and request["project_id"] == self.project
                 and valid_id(request["source_execution_id"]) and isinstance(rows, list)
                 and 1 <= len(rows) <= 200)
        for key in ("config_sha256", "manifest_sha256", "selection_sha256"):
            _require(re.fullmatch("[0-9a-f]{64}", request[key]))

        def approved(eid):
            state = self.approved(eid)
            _require(request.get("skill_sha256") == state.get("skill_sha256")
                     and all(request[key] == batch[key] == state[key] for key in BatchRecord.KEYS))
            return state

        approved(request["first_execution_id"])
        found = None
        pairs, children = set(), set()
        for index, row in enumerate(rows):
            pair = row["pair_id"]
            _require(re.fullmatch("[A-Za-z0-9_-]{1,48}", pair) and pair.casefold() not in pairs)
            pairs.add(pair.casefold())
            if row["state"] != "success":
                _require(row["state"] in ("pending", "running", "publishing", "failed", "stopped"))
                continue
            # 실패·중지된 배치의 확정된 앞부분도 유효하다. 재개분은 새 승인을 확인한다.
            child = row["child_execution_id"]
            _require(index == len(children) and valid_id(child) and child not in children
                     and len({bid, child, row["execution_id"], row["proposal_id"]}) == 4
                     and approved(row["execution_id"])["proposal_id"] == row["proposal_id"])
            children.add(child)
            if relative == pair + "/result.csv":
                found = row
        _require(found is not None)
        return found

    def check(self, parts, source, size):
        _require(len(parts) >= 3 and parts[0] == "output" and valid_id(parts[1]))
        eid, relative = parts[1], "/".join(parts[2:])
        self.stack.enter_context(ntfs.guard(self.root, self.records / eid))
        names = ntfs.names(self.records / eid)
        if "request.json" in names or "batch.json" in names:
            item = self.batch(eid, relative)
        else:
            item = self.single(eid, relative)
        _require(type(item["size_bytes"]) is int and item["size_bytes"] == size
                 and file_digest(source, "sha256").hexdigest() == item["sha256"])
        source.seek(0)


@contextmanager
def _verified(root, request):
    _require(request.keys() == {"project_id", "path", "entry_version", "format"}
             and request["format"] in ("xlsx", "sheet") and valid_id(request["project_id"]))
    root = ntfs.validate_root(root)
    project, parts = request["project_id"], ntfs.components(request["path"])
    base = root / "Workspace/projects" / project
    path = base.joinpath("Data_Folder", *parts)
    _require(path.suffix.lower() in (".csv", ".tsv"), "INVALID_CSV")
    with ntfs.guard(root, path.parent), ntfs.pin(path, folder=False, freeze=True) as (handle, stamp):
        _require(stamp.version == request["entry_version"], "VERSION_CONFLICT")
        _require(stamp.size <= (16 << 20 if request["format"] == "sheet" else 64 << 20), "TOO_LARGE")
        with path.open("rb") as source:
            if parts[0].casefold() == "output":
                with ExitStack() as stack:
                    _Ledger(stack, root, project, base).check(parts, source, stamp.size)
            yield source, path, stamp.size
        _require(ntfs.inspect(handle) == stamp, "VERSION_CONFLICT")


_NUMBER = re.compile(r"-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[Ee][+-]?\d+)?", re.ASCII)
_BAD_XML = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]")


def _scalar(value):
    if _NUMBER.fullmatch(value):
        number = float(value)
        if math.isfinite(number):
            return number
    _require(not _BAD_XML.search(value), "INVALID_CSV")
    return value


def _probe(source, size, suffix):
    # 감지 표본만 메모리에 유지한다. 긴 ASCII 서문 뒤에 첫 한글이 올 수도 있다.
    probe = source.read(2 * MAX_RECORD)
    detector = TabularDetector(suffix, probe, size > len(probe), lambda: None)
    if detector.encoding == "utf-8" and size > len(probe):
        decoder = codecs.getincrementaldecoder("utf-8")()
        try:
            decoder.decode(probe, final=False)
            while block := source.read(1 << 16):
                decoder.decode(block, final=False)
            decoder.decode(b"", final=True)
        except UnicodeDecodeError:
            detector.encoding = "cp949"
    _require(detector.header_row_index is not None and detector.header, "INVALID_CSV")
    if detector.preamble_lines:
        detector.warnings.append(f"머리말 {detector.preamble_lines}줄을 제외하고 표의 첫 행부터 읽었습니다.")
    return detector


def _rows(source, detector, remaining):
    source.seek(0)
    if detector.encoding.startswith("utf-16"):
        if source.read(2) not in (codecs.BOM_UTF16_LE, codecs.BOM_UTF16_BE):
            source.seek(0)
    reader = io.TextIOWrapper(source, encoding=detector.encoding, newline="")
    try:
        for _ in range(detector.preamble_lines):
            _require(len(reader.readline(MAX_RECORD + 1)) <= MAX_RECORD, "TOO_LARGE")
        size = 0

        def lines():
            nonlocal size
            while line := reader.readline(MAX_RECORD + 1):
                size += len(line)
                _require(size <= MAX_RECORD, "TOO_LARGE")
                yield line

        for row in csv.reader(lines(), delimiter=detector.delimiter, strict=True):
            size = 0
            if not row or len(row) == 1 and not row[0].strip():
                continue
            remaining -= len(row)
            _require(remaining >= 0 and len(row) <= 16384, "TOO_LARGE")
            yield [_scalar(cell) for cell in row]
    finally:
        reader.detach()


def _title(stem):
    name = re.sub(r"[\[\]:*?/\\\ufffe\uffff]", "", stem).strip(" '")
    # 31 UTF-16 단위에서 서로게이트 쌍이 잘리는 경우 마지막 문자 전체를 제외한다.
    name = name.encode("utf-16-le")[:62].decode("utf-16-le", errors="ignore").rstrip(" '")
    return name if name and name.casefold() != "history" else "Sheet1"


def _body(source, detector, name):
    # 행 수와 열 수는 마지막에 기록한다. 전체 시트 객체를 만들지 않는다.
    yield b'{"workbook":{"sheetOrder":["s1"],"sheets":{"s1":{"id":"s1","name":' + encode(name) + b',"cellData":{'
    height = width = 0
    for r, row in enumerate(_rows(source, detector, 200_000)):
        cells = {str(c): {"t": 1 if isinstance(v, str) else 2, "v": v} for c, v in enumerate(row) if v != ""}
        yield (b"," if r else b"") + f'"{r}":'.encode() + encode(cells)
        height, width = r + 1, max(width, len(row))
    _require(height, "INVALID_CSV")
    yield b'},"rowCount":%d,"columnCount":%d,' % (max(1000, height), max(100, width))
    yield b'"defaultColumnWidth":104,"defaultRowHeight":30}}},"attachment_ids":[]}'


def _sheet(source, detector, name, target):
    # 첫 순회에서 실제 저장되는 UTF-8 본문 길이를 확정한 뒤 같은 고정 핸들을 다시 읽는다.
    total = 0
    for chunk in _body(source, detector, name):
        total += len(chunk)
        _require(total <= 32 << 20, "TOO_LARGE")
    target.write(b'{"body":')
    for chunk in _body(source, detector, name):
        target.write(chunk)
    target.write(b',"warnings":' + encode(detector.warnings) + b'}')


_MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
_PKG = "http://schemas.openxmlformats.org/package/2006"
_TYPES = "application/vnd.openxmlformats-officedocument.spreadsheetml"


def _package(name):
    return {
        "[Content_Types].xml": f'<Types xmlns="{_PKG}/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>'
        f'<Override PartName="/xl/workbook.xml" ContentType="{_TYPES}.sheet.main+xml"/>'
        f'<Override PartName="/xl/worksheets/sheet1.xml" ContentType="{_TYPES}.worksheet+xml"/></Types>',
        "_rels/.rels": f'<Relationships xmlns="{_PKG}/relationships">'
        f'<Relationship Id="rId1" Type="{_REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>',
        "xl/workbook.xml": f'<workbook xmlns="{_MAIN}" xmlns:r="{_REL}"><sheets>'
        f'<sheet name={quoteattr(name)} sheetId="1" r:id="rId1"/></sheets></workbook>',
        "xl/_rels/workbook.xml.rels": f'<Relationships xmlns="{_PKG}/relationships">'
        f'<Relationship Id="rId1" Type="{_REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
    }


def _xml_row(r, values):
    cells = [f'<row r="{r}">']
    for c, v in enumerate(values):
        if v == "":
            continue
        address = column_name(c) + str(r)
        if isinstance(v, str):
            _require(len(v.encode("utf-16-le")) <= 65534, "TOO_LARGE")
            text = escape(v, {"\r": "&#13;", "\\": "&#92;"})
            cells.append(f'<c r="{address}" t="inlineStr"><is><t xml:space="preserve">{text}</t></is></c>')
        else:
            cells.append(f'<c r="{address}"><v>{v}</v></c>')
    cells.append("</row>")
    return "".join(cells).encode()


class _Pipe:
    # Windows의 stdout은 seek가 성공한 것처럼 보이기도 한다. 항상 ZIP 데이터 서술자를 쓴다.
    def __init__(self, target):
        self.write = target.write
        self.flush = target.flush


def _xlsx(source, detector, name, target):
    with ZipFile(_Pipe(target), "w", ZIP_DEFLATED, allowZip64=False) as archive:
        for member, text in _package(name).items():
            archive.writestr(member, text)
        with archive.open("xl/worksheets/sheet1.xml", "w") as sheet:
            sheet.write(f'<worksheet xmlns="{_MAIN}"><sheetData>'.encode())
            for r, values in enumerate(_rows(source, detector, 1_000_000), 1):
                sheet.write(_xml_row(r, values))
            sheet.write(b"</sheetData></worksheet>")
        _require(sum(item.file_size for item in archive.infolist()) <= 256 << 20, "TOO_LARGE")


def convert(root, request, target):
    with _verified(root, request) as (source, path, size):
        try:
            detector = _probe(source, size, path.suffix.lower())
            write = _sheet if request["format"] == "sheet" else _xlsx
            write(source, detector, _title(path.stem), target)
        except (ValueError, csv.Error) as error:
            raise ConversionError("INVALID_CSV") from error


def main():
    try:
        _require(len(sys.argv) == 3 and sys.argv[1] == "--data-root")
        raw = sys.stdin.buffer.read(65537)
        _require(len(raw) <= 65536)
        convert(Path(sys.argv[2]), strict_object(raw), sys.stdout.buffer)
        sys.stdout.buffer.flush()
        return 0
    except ConversionError as error:
        code = str(error)
    except (DomainError, LookupError, TypeError, AttributeError, ValueError, RecursionError, OSError):
        code = "INVALID_OUTPUT"
    sys.stderr.buffer.write(code.encode("ascii") + b"\n")
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
