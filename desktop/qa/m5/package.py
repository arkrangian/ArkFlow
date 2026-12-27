"""PKG-01 / PKG-02. RC 설치본 생성, 독립 검증, 설치된 프로그램 파일 대조."""
import argparse
import json
from pathlib import Path
import sys
from zipfile import BadZipFile

DESKTOP = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(DESKTOP / part) for part in ("packaging", "installer", "qa", "qa/m1c")]
import pack
import build
import check_install
from product import PRODUCT_VERSION, verify_file_version


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--verify-install", type=Path, help="격리된 시험 설치 폴더의 현재 파일을 대조합니다.")
    mode.add_argument("--verify", action="store_true", help="RC를 다시 빌드하지 않고 내용만 검증합니다.")
    args = parser.parse_args()
    pack.release_paths()
    if args.verify_install:
        try:
            result = check_install.inspect_install(args.verify_install)
            outer = json.loads((pack.EVIDENCE / "velopack.json").read_bytes())["installer"]
            pack.check(outer["file"] == build.NAME and
                       outer["sha256"] == pack.digest(pack.QA / "dist" / build.NAME), "최종 설치 파일")
            for name in ("ArkFlow.dll", "ArkFlow.exe"):
                verify_file_version(args.verify_install / "current" / name)
            result["version"] = PRODUCT_VERSION
            result["installer"] = outer
        except (KeyError, OSError, ValueError, BadZipFile) as exc:
            result = dict(status="FAIL", reason=type(exc).__name__)
        (pack.EVIDENCE / "installed.json").write_text(
            json.dumps(result, indent=2) + "\n", encoding="utf8")
        pack.check(result["status"] == "PASS", "설치 후 파일 불일치")
        print("PASS", result["current_files"], "current + stub + updater")
        return
    import release
    release.check_publish()
    if not args.verify:
        pack.build()
        build.main(pack.QA, brand=True)
    release.check_release(build.NAME)


if __name__ == "__main__":
    main()
