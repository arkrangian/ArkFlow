"""PKG-02. 동일한 게시 파일과 별도 패키지 버전으로 업그레이드 경계만 검증한다."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from zipfile import ZipFile

DESKTOP = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(DESKTOP / part) for part in ("packaging", "installer")]
import build
import pack
import release

VERSION = "1.0.0-rc.1"
FULL = f"ArkFlow-{VERSION}-full.nupkg"
NAME = f"ArkFlow-Setup-v{VERSION}-win-x64.exe"
BASE = DESKTOP.parent / "sandbox/m5/upgrade-fixture"
LEDGER = BASE / "evidence/velopack.json"
INNER = BASE / "payload" / pack.SETUP
ARCHIVE = BASE / "payload" / FULL
SETUP = BASE / "dist" / NAME


def archive_files(path):
    with ZipFile(path) as archive:
        members = {}
        for info in archive.infolist():
            if info.is_dir():
                continue
            pack.check(info.filename not in members, "패키지 중복 파일")
            with archive.open(info) as content:
                members[info.filename] = hashlib.file_digest(content, "sha256").hexdigest()
        _, metadata = pack.metadata(archive.read("ArkFlow.nuspec"))
        for key, value in {"id": "ArkFlow", "version": VERSION, "mainExe": "ArkFlow.exe",
                           "rid": "win-x64", "shortcutLocations": "None",
                           "shortcutAumid": "ArkFlow.Desktop"}.items():
            pack.check(metadata.get(key) == value, key)
        pack.check(not metadata.get("runtimeDependencies"), "온라인 설치 의존성")
        managed = {"ArkFlow.exe": members.pop("lib/app/ArkFlow_ExecutionStub.exe"),
                   "Update.exe": members.pop("lib/app/Squirrel.exe"),
                   "current/sq.version": members.pop("lib/app/sq.version")}
        pack.check(managed["Update.exe"] == pack.VPK["members"]["vendor/update_x64.exe"], "업데이터")
        pack.check(managed["current/sq.version"] == members.pop("ArkFlow.nuspec"), "버전 정보")
        parent = json.loads((pack.EVIDENCE / "velopack.json").read_bytes())
        pack.check(managed["current/sq.version"] != parent["managed"]["current/sq.version"], "동일 버전")
        for key in ("[Content_Types].xml", "_rels/.rels"):
            members.pop(key)
        pack.compare({"lib/app/" + k: v for k, v in pack.publish_files().items()}, members, "동일 게시본")
        return managed


def assemble():
    release.check_publish()
    cli = pack.package("vpk")
    for folder in (BASE, LEDGER.parent, INNER.parent, SETUP.parent):
        folder.mkdir(exist_ok=True)
        pack.check(folder.resolve() == folder and not folder.is_junction(), "시험 경로")
    with tempfile.TemporaryDirectory(dir=BASE) as tmp:
        work = Path(tmp)
        with ZipFile(cli) as archive:
            for name in archive.namelist():
                if name.startswith("tools/net10.0/any/") or (
                        name in pack.VPK["members"] and name.endswith("_x64.exe")):
                    archive.extract(name, work)
        env = {k: v for k, v in os.environ.items() if not k.upper().startswith("VPK_")}
        env.update(TEMP=tmp, TMP=tmp, DOTNET_CLI_TELEMETRY_OPTOUT="1")
        out = work / "out"
        subprocess.run(["dotnet", work / pack.CLI, "--skip-updates", "--legacyConsole", "pack",
                        "--packId", "ArkFlow", "--packVersion", VERSION, "--packTitle", "ArkFlow",
                        "--runtime", "win-x64", "--mainExe", "ArkFlow.exe", "--shortcuts", "None",
                        "--aumid", "ArkFlow.Desktop", "--noPortable", "--delta", "None",
                        "--noDefaultExclude", "--packDir", pack.PUBLISH, "--outputDir", out],
                       cwd=work, env=env, check=True)
        full, inner = out / FULL, out / "ArkFlow-win-Setup.exe"
        report = dict(supply=pack.LOCK, fixture=True, package_version=VERSION, content_version="1.0.0",
                      files=len(pack.publish_files()), managed=archive_files(full),
                      embedded_offset=pack.verify_bundle(inner, full),
                      sha256={FULL: pack.digest(full), pack.SETUP: pack.digest(inner)},
                      publish_list_sha256=pack.digest(pack.EVIDENCE / "SHA256SUMS.txt"))
        full.replace(ARCHIVE)
        inner.replace(INNER)
        LEDGER.write_text(json.dumps(report, indent=2) + "\n", encoding="utf8")
        build.NAME = NAME
        build.main(BASE, brand=True)


def validate(root=None):
    meta = json.loads(LEDGER.read_bytes())
    pack.check(meta["supply"] == pack.LOCK and meta["package_version"] == VERSION and
               pack.digest(pack.EVIDENCE / "SHA256SUMS.txt") == meta["publish_list_sha256"], "게시 목록")
    pack.compare(meta["sha256"], pack.files_at(INNER.parent), "내부 설치 파일")
    pack.check(pack.verify_bundle(INNER, ARCHIVE) == meta["embedded_offset"], "패키지 위치")
    managed = archive_files(ARCHIVE)
    pack.compare(meta["managed"], managed, "관리 파일")
    sha = pack.digest(SETUP)
    pack.check(sha == meta["installer"]["sha256"] and
               (SETUP.parent / "SHA256SUMS.txt").read_text("ascii") == f"{sha}  {NAME}\n", "설치기")
    if root is not None:
        pack.check(root.is_absolute() and not root.drive.startswith("\\") and root.resolve() == root,
                   "시험 설치 경로")
        for name in ("ArkFlow.exe", "Update.exe"):
            pack.check(pack.digest(root / name) == managed[name], name)
        expected = pack.publish_files()
        expected["sq.version"] = managed["current/sq.version"]
        pack.compare(expected, pack.files_at(root / "current"), "이전 버전 설치 확인")
        (LEDGER.parent / "installed.json").write_text(
            json.dumps(dict(status="PASS", package_version=VERSION, current_files=len(expected),
                            managed=managed, sha256=sha), indent=2) + "\n", encoding="utf8")
    print("PASS", VERSION, sha, "sq.version", managed["current/sq.version"])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--verify-install", type=Path)
    mode.add_argument("--verify", action="store_true")
    args = parser.parse_args()
    pack.release_paths()
    if not (args.verify_install or args.verify):
        assemble()
    validate(args.verify_install)
