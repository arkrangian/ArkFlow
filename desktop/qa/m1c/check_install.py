"""PKG-01. 설치된 프로그램만 읽고 게시본·Velopack 관리 파일을 각각 대조한다."""
import argparse
import json
from pathlib import Path
import sys
from zipfile import BadZipFile

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "packaging"))
import pack


def inspect_install(root):
    pack.check(root.is_absolute() and not root.drive.startswith("\\") and ".." not in root.parts,
               "설치 루트는 로컬 절대 경로여야 합니다.")
    for path in (*reversed(root.parents), root, root / "current"):
        pack.check(not path.is_symlink() and not path.is_junction(), "설치 경로에 링크가 있습니다.")
        pack.check(path.is_dir(), "설치 루트 또는 current 폴더가 없습니다.")

    report = json.loads((pack.EVIDENCE / "velopack.json").read_text(encoding="utf8"))
    full = pack.PAYLOAD / pack.FULL
    setup = pack.PAYLOAD / pack.SETUP
    pack.check(report["supply"] == pack.LOCK, "빌드 당시 공급물 고정값과 다릅니다.")
    pack.check(pack.digest(pack.EVIDENCE / "SHA256SUMS.txt") == report["publish_list_sha256"],
               "SHA256SUMS.txt가 빌드 후 바뀌었습니다.")
    for path in (full, setup):
        pack.check(pack.digest(path) == report["sha256"][path.name], f"{path.name} 원본 SHA-256 불일치")
    pack.verify_bundle(setup, full)
    expected = pack.publish_files()
    managed = pack.archive_files(full, expected)
    pack.compare(managed, report["managed"], "설치 원장")
    for name in ("ArkFlow.exe", "Update.exe"):
        path = root / name
        pack.check(path.is_file() and not path.is_symlink(), f"{name} 누락 또는 링크")
        pack.check(pack.digest(path) == managed[name], f"{name} SHA-256 불일치")
    expected["sq.version"] = managed["current/sq.version"]
    pack.compare(expected, pack.files_at(root / "current"), "current")
    return dict(status="PASS", current_files=len(expected), managed=managed,
                publish_list_sha256=report["publish_list_sha256"], sha256=report["sha256"])


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("install_root", type=Path, help="격리된 일반 사용자로 설치한 프로그램 루트")
    args = parser.parse_args()
    try:
        result = inspect_install(args.install_root)
    except (ValueError, OSError, KeyError, BadZipFile) as exc:
        # 설치 루트와 사용자 프로필 절대 경로를 증빙에 남기지 않는다.
        if isinstance(exc, OSError):
            reason = f"{Path(exc.filename).name if exc.filename else '파일'} 읽기 실패 (오류 {exc.errno})"
        else:
            reason = str(exc)
        result = dict(status="FAIL", reason=reason)
    pack.EVIDENCE.mkdir(parents=True, exist_ok=True)
    (pack.EVIDENCE / "installed.json").write_text(
        json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf8")
    if result["status"] != "PASS":
        raise SystemExit(result["reason"])
    print(f"current 파일 {result['current_files']}개, 시작 스텁과 Update.exe 대조 완료")


if __name__ == "__main__":
    main()
