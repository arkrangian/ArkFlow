"""DOC-03 전용 단일 multipart 파일. 경계와 콘텐츠 크기를 확인하며 디스크로 전송한다."""

import hashlib
import re

from server.domain.errors import DomainError
from server.domain.tree import normalized_name
from server.domain.images import MAX_BYTES

_BOUNDARY = re.compile(rb'multipart/form-data\s*;\s*boundary=("?)([\w.+\-]{1,70})\1', re.I)
_FILE = re.compile(rb'form-data;\s*name="file";\s*filename="([^"\r\n]+)"', re.I)
_MAX_HEADER = 4096


def _invalid():
    return DomainError("VALIDATION_ERROR", "이미지 파일 하나만 첨부해 주세요.")


def _filename(raw):
    headers = {}
    for line in raw.split(b"\r\n"):
        name, colon, value = line.partition(b":")
        name = name.lower()
        if not colon or name in headers or name not in (b"content-disposition", b"content-type"):
            raise _invalid()
        headers[name] = value.strip()
    match = _FILE.fullmatch(headers.get(b"content-disposition", b""))
    if not match:
        raise _invalid()
    try:
        return normalized_name(match[1].decode("utf-8"))[0]
    except UnicodeError:
        raise _invalid() from None


async def capture(request, stream):
    mime = request.headers.get("content-type", "").encode("latin1")
    match = _BOUNDARY.fullmatch(mime)
    if not match:
        raise _invalid()
    marker = b"--" + match[2]
    end = b"\r\n" + marker + b"--"
    pending = bytearray()
    filename = None
    digest = hashlib.sha256()

    def emit(chunk):
        if stream.tell() + len(chunk) > MAX_BYTES:
            raise DomainError("TOO_LARGE", "이미지는 16 MiB까지 첨부할 수 있습니다.")
        digest.update(chunk)
        stream.write(chunk)

    async for chunk in request.stream():
        pending.extend(chunk)
        if filename is None:
            prefix, sep, tail = pending.partition(b"\r\n\r\n")
            if len(prefix) > _MAX_HEADER:
                raise _invalid()
            if not sep:
                continue
            if not prefix.startswith(marker + b"\r\n"):
                raise _invalid()
            filename = _filename(bytes(prefix[len(marker) + 2:]))
            pending = tail
        if len(pending) > len(end) + 2:
            count = len(pending) - len(end) - 2
            if 0 <= pending.find(b"\r\n" + marker) < count:
                raise _invalid()
            emit(pending[:count])
            del pending[:count]
    if not filename:
        raise _invalid()
    for suffix in (end + b"\r\n", end):
        if pending.endswith(suffix):
            emit(pending[:-len(suffix)])
            break
    else:
        raise _invalid()
    if stream.tell() == 0:
        raise _invalid()
    stream.seek(0)
    request.scope["upload"] = (filename, digest.hexdigest(), stream)
    return filename.encode("utf-8") + b"\0" + digest.digest()
