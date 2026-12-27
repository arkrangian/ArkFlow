"""TBL-02. 원시 숫자와 의미를 분리한다. 표시용 반올림이나 배율 적용은 하지 않는다."""

from datetime import datetime, timedelta
import math
import re

from .geometry import TableProblem


def _date(value, fmt, system):
    has_day = bool(re.search(r"[yd]", fmt))
    has_time = bool(re.search(r"[hs]", fmt))
    if not has_day and not has_time:
        return None
    if value < 0 or re.search(r"\[(?:h+|m+|s+)]", fmt):
        raise TableProblem()
    # 1900 기준의 가상 윤일은 유효한 ISO 날짜로 내보낼 수 없다.
    if has_day and not system and int(value) == 60:
        raise TableProblem()
    epoch = datetime(1904, 1, 1) if system else datetime(1899, 12, 31)
    days = value - (not system and value >= 60)
    try:
        result = epoch + timedelta(milliseconds=round(days * 86400000))
    except (OverflowError, ValueError):
        raise TableProblem() from None
    if not has_day:
        return result.time().isoformat()
    return result.isoformat() if has_time else result.date().isoformat()


_MULTIPLIER = re.compile(r"(?:[×xX*]|scale\s*=)\s*(10\s*\^\s*[+-]?\d+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)")
_UNIT = re.compile(r"[\w%°µμΩ²³./·^−\-]+")
_LITERAL = re.compile(r'"([^"]*)"')


def _metadata(text):
    scale = None
    found = _MULTIPLIER.findall(text)
    if len(found) > 1:
        raise TableProblem()
    if found:
        try:
            n = found[0].replace(" ", "")
            scale = 10.0 ** int(n.split("^")[1]) if "^" in n else float(n)
        except (ValueError, OverflowError):
            raise TableProblem() from None
        if not math.isfinite(scale) or scale <= 0:
            raise TableProblem()
        text = _MULTIPLIER.sub("", text)
    text = text.strip(" ,")
    return (text if _UNIT.fullmatch(text) else None), scale


def _header(label):
    found = re.search(r"[\[(]([^()\[\]]+)[\])]\s*$", label)
    return _metadata(found[1]) if found else (None, None)


def number_pattern(grid, pos):
    style = grid.cell(pos).get("s")
    if isinstance(style, str):
        style = grid.book.get("styles", {}).get(style)
        if style is None:
            raise TableProblem("SOURCE_UNKNOWN")
    if not isinstance(style, dict):
        return ""
    number = style.get("n")
    if not isinstance(number, dict):
        return ""
    pattern = number.get("pattern", "")
    if not isinstance(pattern, str) or len(pattern) > 4096:
        raise TableProblem()
    return pattern


def _format_tokens(pattern):
    return re.sub(r'\\.|"[^"]*"|\[(?![hms]+\])[^]]*]', "", pattern.lower())


def raw_cell(grid, pos):
    """자유 영역은 날짜만 ISO로 바꾸고, 숫자와 표시 형식을 분리해 보존한다."""
    value = grid.value(pos)
    if type(value) not in (int, float):
        return value, None
    pattern = number_pattern(grid, pos)
    if pattern.strip().casefold() in ("", "general"):
        return value, None
    fmt = _format_tokens(pattern.split(";", 1)[0])
    date = _date(value, fmt, grid.book.get("date1904", False))
    return date if date is not None else value, pattern


def interpret(grid, pos, label, field):
    value = grid.value(pos)
    unit, scale = _header(label)
    if type(value) in (int, float):
        pattern = number_pattern(grid, pos).split(";", 1)[0]
        fmt = _format_tokens(pattern)
        date = _date(value, fmt, grid.book.get("date1904", False))
        if date is not None:
            return date, None, 1
        explicit, factor = _metadata(" ".join(_LITERAL.findall(pattern)))
        if "%" in fmt:
            explicit, factor = "%", 100
        if explicit and unit and explicit != unit and "unit" not in field:
            raise TableProblem()
        if factor and scale and factor != scale and "scale" not in field:
            raise TableProblem()
        unit, scale = explicit or unit, factor or scale
    return value, field.get("unit", unit), field.get("scale", scale or 1)
