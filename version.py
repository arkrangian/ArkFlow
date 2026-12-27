"""version.json을 기준으로 제품 버전 표기를 검사하거나 동기화한다."""
import argparse
import json
from pathlib import Path
import re
import sys

for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, "reconfigure"):
        _stream.reconfigure(encoding="utf-8", errors="replace")

ROOT = Path(__file__).resolve().parent


def sync(write=False):
    version = json.loads((ROOT / "version.json").read_bytes())["version"]
    if not re.fullmatch(r"(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)", version):
        raise SystemExit("제품 버전 형식을 확인하세요.")
    desktop = "desktop/src/ArkFlow.Desktop/"
    targets = {"server/_version.py": f'# version.py가 version.json에서 생성함\nVERSION = "{version}"\n',
               "client/src/version.ts": f"// version.py가 version.json에서 생성함\nexport const productVersion = '{version}'\n"}
    for path, pattern, count in [
        ("client/package.json", r'(?<="version": ")[0-9.]+', 1),
        ("client/package-lock.json", r'(?<="version": ")[0-9.]+', 2),
        (desktop + "ArkFlow.Desktop.csproj", r"(?<=<Version>)[0-9.]+", 1),
        (desktop + "app.manifest", r'(?<=assemblyIdentity version=")\d+\.\d+\.\d+', 1),
        (desktop + "wwwroot/diagnostic.js", r'(?<=status.version !== ")[0-9.]+', 1),
        ("desktop/qa/m5/Try-V122.cmd", r'\d+\.\d+\.\d+', 2),
    ]:
        targets[path], n = re.subn(pattern, version, (ROOT / path).read_text(encoding="utf8"), count=count)
        if n != count:
            raise SystemExit("버전 표기 누락 " + path)
    for path, expected in targets.items():
        file = ROOT / path
        if not file.exists() or file.read_text(encoding="utf8") != expected:
            if not write:
                raise SystemExit("제품 버전 불일치 " + path + " (python version.py --sync 실행 필요)")
            file.write_text(expected, encoding="utf8", newline="\r\n" if path.endswith(".cmd") else "\n")
    print(f"ArkFlow {version} (버전 표기 {len(targets)}개)")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--sync", action="store_true")
    sync(parser.parse_args().sync)
