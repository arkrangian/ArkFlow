"""DAT-04, XLS-01. 통합 문서를 풀어 쓰거나 수식을 계산하지 않는 제한 표본 판독기."""

import io
import re
import unicodedata
import xml.etree.ElementTree as ET
from zipfile import BadZipFile, ZIP_DEFLATED, ZIP_STORED, ZipFile
from zlib import error as CompressionError

from server.domain.images import verify

UNSUPPORTED = re.compile(
    r"vbaproject|vbadata|^xl/(externallinks|connections|querytables|embeddings|activex|macrosheets|dialogsheets)"
)
FUNCTIONS = frozenset((
    "SUM MIN MAX AVERAGE MEDIAN COUNT COUNTA COUNTBLANK SUMIF SUMIFS COUNTIF COUNTIFS AVERAGEIF AVERAGEIFS "
    "ROUND ROUNDUP ROUNDDOWN INT ABS MOD POWER SQRT EXP LOG LN AND OR NOT TRUE FALSE IF IFS IFERROR IFNA "
    "ISNUMBER ISTEXT ISBLANK STDEV STDEV.S STDEV.P VAR VAR.S VAR.P RANK SMALL LARGE SUMPRODUCT INDEX MATCH "
    "VLOOKUP HLOOKUP CONCATENATE LEFT RIGHT MID LEN TRIM UPPER LOWER SUBSTITUTE VALUE TEXT DATE TIME DAY "
    "MONTH YEAR HOUR MINUTE SECOND TODAY NOW ROW COLUMN ROWS COLUMNS"
).split())


def _members(package):
    entries = package.infolist()
    if len(entries) > 10000 or sum(entry.file_size for entry in entries) > 256 << 20:
        raise ValueError
    members = {}
    seen = set()
    for entry in entries:
        key = unicodedata.normalize("NFC", entry.orig_filename).casefold()
        if (key in seen or not key or any(c in key for c in "\\:%") or any(ord(c) < 32 for c in key)
                or any(part in ("", ".", "..") for part in key.removesuffix("/").split("/"))
                or entry.flag_bits & 0x41 or entry.external_attr >> 28 == 10
                or entry.compress_type not in (ZIP_STORED, ZIP_DEFLATED) or UNSUPPORTED.search(key)):
            raise ValueError
        seen.add(key)
        if not entry.is_dir():
            if not key.endswith((".xml", ".rels", ".png", ".jpg", ".jpeg")):
                raise ValueError
            members[key] = entry
    if not {"xl/workbook.xml", "xl/_rels/workbook.xml.rels", "[content_types].xml"} <= members.keys():
        raise ValueError
    return members


def _xml(package, entry, check):
    # 문서 선언 외의 개체·외부 참조와 임의 문자 인코딩을 배제한다.
    if entry.file_size > 16 << 20:
        raise ValueError
    text = package.read(entry).decode("utf-8-sig")
    if "\0" in text or re.search(r"<!DOCTYPE|<!ENTITY|macroenabled|vbaproject", text, re.I):
        raise ValueError
    parser = ET.XMLPullParser(("start", "end"))
    root = None
    count = depth = 0
    for start in range(0, len(text), 32768):
        check()
        parser.feed(text[start:start + 32768])
        for event, element in parser.read_events():
            if event == "end":
                depth -= 1
                continue
            count += 1
            depth += 1
            if depth > 128 or count > 250000:
                raise ValueError
            if root is None:
                root = element
            element.tag = element.tag.rsplit("}", 1)[-1]
            if element.tag in {"oleObject", "externalReference", "externalLink", "control"}:
                raise ValueError
            if element.tag == "sheet" and element.get("state", "visible") != "visible":
                raise ValueError
            if element.tag == "Relationship":
                target = element.get("Target", "")
                if (element.get("TargetMode", "Internal") != "Internal" or target.startswith("//")
                        or ":" in target or "\\" in target or "%" in target):
                    raise ValueError
    parser.close()
    if root is None:
        raise ValueError
    for formula in root.iter("f"):
        value = formula.text or ""
        if (len(value) > 8192 or any(c in value for c in "[]\\|")
                or any(word.upper() not in FUNCTIONS for word in re.findall(r"\b([\w.]+)\s*\(", value))):
            raise ValueError
    return root


def _text(item):
    return "".join(node.text or "" for node in item.iter("t"))


def _rows(sheet, shared):
    preview = []
    clipped = False
    for row in sheet.iter("row"):
        if len(preview) >= 10:
            clipped = True
            break
        values = []
        for cell in row.findall("c"):
            match = re.fullmatch(r"([A-Z]{1,3})[1-9][0-9]{0,6}", cell.get("r", ""))
            if not match:
                raise ValueError
            col = 0
            for letter in match[1]:
                col = col * 26 + ord(letter) - 64
            if col > 50:
                clipped = True
                continue
            if col <= len(values):
                raise ValueError
            values.extend([""] * (col - len(values) - 1))
            value = cell.findtext("v", "")
            if cell.find("f") is not None or cell.get("t") == "e":
                # 재계산 여부를 확인할 수 없는 셀은 빈칸으로 남긴다.
                value = ""
                clipped = True
            elif cell.get("t") == "s":
                if not value.isascii() or not value.isdigit():
                    raise ValueError
                value = shared[int(value)]
            elif cell.get("t") == "inlineStr":
                value = _text(cell)
            clipped |= len(value) > 256
            values.append(value[:256])
        preview.append(values)
    return preview, clipped


def _sample(package, check):
    members = _members(package)
    book = _xml(package, members["xl/workbook.xml"], check)
    links = _xml(package, members["xl/_rels/workbook.xml.rels"], check)
    targets = {}
    for link in links.iter("Relationship"):
        if link.get("Type", "").endswith("/worksheet"):
            path = link.attrib["Target"]
            key = link.attrib["Id"]
            if key in targets:
                raise ValueError
            targets[key] = (path[1:] if path.startswith("/") else "xl/" + path).casefold()
    sheets = {}
    for sheet in book.findall("./sheets/sheet"):
        rid = next((value for key, value in sheet.attrib.items() if key.endswith("}id")), None)
        target = targets[rid]
        if target in sheets or not target.startswith("xl/worksheets/") or target not in members:
            raise ValueError
        sheets[target] = sheet.attrib["name"]
    if not sheets:
        raise ValueError
    special = {"xl/workbook.xml", "xl/_rels/workbook.xml.rels", "xl/sharedstrings.xml"}
    shared = []
    if "xl/sharedstrings.xml" in members:
        strings = _xml(package, members["xl/sharedstrings.xml"], check)
        shared = [_text(item) for item in strings.iter("si")]
    for key, entry in members.items():
        check()
        if key in special or key in sheets:
            continue
        if key.endswith((".png", ".jpg", ".jpeg")):
            if entry.file_size > 16 << 20:
                raise ValueError
            verify(key, package.read(entry))
        else:
            _xml(package, entry, check)

    preview = []
    truncated = False
    for key, name in sheets.items():
        sheet = _xml(package, members[key], check)
        if len(preview) >= 3:
            truncated = True
            continue
        rows, clipped = _rows(sheet, shared)
        dimension = sheet.find("dimension")
        merges = [cell.get("ref", "") for cell in sheet.iter("mergeCell")]
        preview.append(dict(name=name[:120], rows=rows, merges=merges[:50],
                            range_a1=dimension.get("ref", "") if dimension is not None else ""))
        truncated |= clipped or len(merges) > 50
    return dict(kind="workbook", sheets=preview, truncated=truncated)


def workbook_sample(raw, check):
    if not raw.startswith(b"PK\x03\x04"):
        raise ValueError
    try:
        with ZipFile(io.BytesIO(raw)) as package:
            return _sample(package, check)
    except (BadZipFile, ET.ParseError, CompressionError, KeyError, IndexError, OverflowError,
            EOFError, NotImplementedError, RuntimeError) as error:
        raise ValueError from error
