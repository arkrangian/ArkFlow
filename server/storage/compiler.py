"""ISO-01 · 제한된 구문 검사 프로세스만 시작하는 서버 어댑터."""
import re
import subprocess
import sys

from server.domain.harness.protocol import invalid, validate_source


def verify_python(code):
    validate_source(code)
    try:
        check = subprocess.run([sys.executable, "-I", "-B", "-m", "server.domain.harness.syntax"],
                               input=code.encode(), capture_output=True, timeout=4,
                               creationflags=subprocess.CREATE_NO_WINDOW)
        if check.returncode == 0 and check.stdout == b"ok":
            return
        if check.returncode == 2:
            row, col = map(int, check.stdout.split())
            message = "Python 구문과 들여쓰기를 확인해 주세요."
            lines = code.splitlines()
            if 1 <= row <= len(lines) and re.search(r"#[^\s#]{1,32}#|\ufffd", lines[row-1]):
                message += " 일부 문자가 치환되었을 수 있습니다. 원문과 붙여넣은 내용을 대조해 주세요."
            invalid(row, col, message)
    except (OSError, ValueError, subprocess.TimeoutExpired):
        pass
    invalid(message="제한된 Python 구문 검사를 완료하지 못했습니다.")
