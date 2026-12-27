"""기본 이미지 코덱으로 픽셀까지 디코딩한다. 선언 크기는 디코딩 전에 제한한다."""

import atexit
import ctypes as ct
from functools import lru_cache
import struct
import zlib

from server.domain.errors import DomainError

MAX_BYTES = 16 << 20
MAX_PIXELS = 20_000_000


def invalid():
    return DomainError("VALIDATION_ERROR", "PNG 또는 JPEG 이미지의 확장자와 내용을 확인해 주세요.")


def _check_size(width, height):
    if min(width, height) < 1 or width * height > MAX_PIXELS:
        raise DomainError("TOO_LARGE", "이미지 크기는 2천만 픽셀까지입니다.")


def _scan_size(raw, width, height):
    depth, color, compression, filtering, interlaced = raw[24:29]
    count = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}.get(color)
    if (not count or depth not in (1, 2, 4, 8, 16) or compression or filtering or interlaced > 1):
        raise invalid()
    passes = [(0, 0, 1, 1)]
    if interlaced:
        passes = [(0, 0, 8, 8), (4, 0, 8, 8), (0, 4, 4, 8), (2, 0, 4, 4),
                  (0, 2, 2, 4), (1, 0, 2, 2), (0, 1, 1, 2)]
    size = 0
    for x, y, dx, dy in passes:
        cols, rows = len(range(x, width, dx)), len(range(y, height, dy))
        if cols:
            size += rows * (1 + (cols * count * depth + 7) // 8)
    return size


def _png(raw):
    if not raw.startswith(b"\x89PNG\r\n\x1a\n") or raw[8:16] != b"\0\0\0\rIHDR":
        raise invalid()
    if len(raw) < 33:
        raise invalid()
    size_hint = struct.unpack_from(">II", raw, 16)
    _check_size(*size_hint)
    expected = _scan_size(raw, *size_hint)
    decoder = zlib.decompressobj()
    pos = 8
    while pos + 12 <= len(raw):
        size, = struct.unpack_from(">I", raw, pos)
        end = pos + 8 + size
        if end + 4 > len(raw) or zlib.crc32(raw[pos + 4:end]) != struct.unpack_from(">I", raw, end)[0]:
            raise invalid()
        if raw[pos + 4:pos + 8] == b"IDAT":
            data = raw[pos + 8:end]
            while data:
                try:
                    expected -= len(decoder.decompress(data, 65536))
                except zlib.error:
                    raise invalid() from None
                if expected < 0 or decoder.unused_data:
                    raise invalid()
                data = decoder.unconsumed_tail
        if raw[pos + 4:pos + 8] == b"IEND":
            if expected or not decoder.eof:
                raise invalid()
            if size or end + 4 != len(raw):
                raise invalid()
            return size_hint
        pos = end + 4
    raise invalid()


def _jpeg(raw):
    if not raw.startswith(b"\xff\xd8") or not raw.endswith(b"\xff\xd9"):
        raise invalid()
    pos = 2
    while pos + 9 < len(raw) and raw[pos] == 255:
        mode = raw[pos + 1]
        if mode == 255:
            pos += 1
            continue
        size, = struct.unpack_from(">H", raw, pos + 2)
        if size < 2 or pos + size + 2 > len(raw):
            raise invalid()
        if mode in (192, 193, 194):
            height, width = struct.unpack_from(">HH", raw, pos + 5)
            return width, height
        pos += 2 + size
    raise invalid()


_PTR = ct.c_void_p
_UINT = ct.c_uint


class _Startup(ct.Structure):
    _fields_ = [("version", _UINT), ("debug", _PTR), ("thread", ct.c_int), ("codecs", ct.c_int)]


@lru_cache(maxsize=1)
def _codec():
    api = ct.WinDLL("gdiplus")
    token = ct.c_size_t()
    if api.GdiplusStartup(ct.byref(token), ct.byref(_Startup(1, None, 0, 1)), None):
        raise DomainError("NOT_READY", "이미지 코덱을 사용할 수 없습니다.")
    atexit.register(api.GdiplusShutdown, token)
    sh = ct.WinDLL("shlwapi")
    sh.SHCreateMemStream.restype = _PTR
    sh.SHCreateMemStream.argtypes = (ct.c_char_p, _UINT)
    return api, sh, token


def _decode(raw, width, height):
    api, sh, _ = _codec()
    stream = _PTR(sh.SHCreateMemStream(raw, len(raw)))
    if not stream.value:
        raise invalid()
    image = _PTR()
    try:
        if api.GdipLoadImageFromStream(stream, ct.byref(image)):
            raise invalid()
        x, y = _UINT(), _UINT()
        if (api.GdipGetImageWidth(image, ct.byref(x)) or api.GdipGetImageHeight(image, ct.byref(y))
                or (x.value, y.value) != (width, height)):
            raise invalid()
        rect = (ct.c_int * 4)(0, 0, width, height)
        # 읽기 잠금으로 전체 픽셀을 ARGB 형식으로 요청해 지연 디코딩을 끝낸다.
        pixels = ct.create_string_buffer(64)
        if api.GdipBitmapLockBits(image, rect, 1, 0x26200A, pixels):
            raise invalid()
        if api.GdipBitmapUnlockBits(image, pixels):
            raise invalid()
    finally:
        if image.value:
            api.GdipDisposeImage(image)
        vtable = ct.cast(stream, ct.POINTER(ct.POINTER(_PTR))).contents
        release = ct.WINFUNCTYPE(_UINT, _PTR)(vtable[2])
        release(stream)


def verify(filename, raw):
    if len(raw) > MAX_BYTES:
        raise DomainError("TOO_LARGE", "이미지는 16 MiB까지 첨부할 수 있습니다.")
    if filename.casefold().endswith(".png"):
        mime, size = "image/png", _png(raw)
    elif filename.casefold().endswith((".jpeg", ".jpg")):
        mime, size = "image/jpeg", _jpeg(raw)
    else:
        raise invalid()
    _check_size(*size)
    _decode(raw, *size)
    return mime
