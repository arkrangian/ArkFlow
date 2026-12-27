"""PKG-01. 설치기·패키지·검사기가 공통으로 사용하는 제품 버전과 격리된 게시 위치."""
import json
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[2]
RELEASE_ROOT = ROOT / "sandbox/v122"


def product_version(document):
    # 설치 파일명, C# 상수와 네 자리 Windows 파일 버전으로도 사용한다.
    value = document.get("version") if isinstance(document, dict) else None
    if (not isinstance(value, str) or set(document) != {"version"} or
            not re.fullmatch(r"(?:0|[1-9][0-9]{0,4})(?:\.(?:0|[1-9][0-9]{0,4})){2}", value) or
            any(int(part) >= 65535 for part in value.split("."))):
        raise ValueError("제품 버전 형식을 확인하세요.")
    return value


PRODUCT_VERSION = product_version(json.loads((ROOT / "version.json").read_bytes()))
SETUP_NAME = f"ArkFlow-Setup-v{PRODUCT_VERSION}-win-x64.exe"


def verify_file_version(path):
    """설치기와 게시 호스트의 Windows 파일 버전 리소스를 실행 없이 읽는다."""
    import ctypes
    dll = ctypes.WinDLL("version.dll", use_last_error=True)
    size = dll.GetFileVersionInfoSizeW(str(path), None)
    if size <= 0:
        raise ValueError("Windows 버전 정보 누락")
    data = ctypes.create_string_buffer(size)
    address = ctypes.c_void_p()
    length = ctypes.c_uint()
    if (not dll.GetFileVersionInfoW(str(path), 0, size, data) or
            not dll.VerQueryValueW(data, "\\", ctypes.byref(address), ctypes.byref(length)) or
            length.value < 16):
        raise ValueError("Windows 버전 정보 오류")
    signature, _, major_minor, patch_build = (ctypes.c_uint32 * 4).from_address(address.value)
    actual = (major_minor >> 16, major_minor & 65535, patch_build >> 16, patch_build & 65535)
    if signature != 0xFEEF04BD or actual != tuple(map(int, PRODUCT_VERSION.split("."))) + (0,):
        raise ValueError("제품 버전과 파일 버전 불일치 " + path.name)
