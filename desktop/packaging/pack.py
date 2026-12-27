"""PKG-01. 고정 공급물로 Windows x64 내부 설치 파일을 만든다. 설치는 실행하지 않는다."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import urllib.request
import xml.etree.ElementTree as ET
from zipfile import ZipFile

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from product import PRODUCT_VERSION, RELEASE_ROOT, ROOT

QA = RELEASE_ROOT
CACHE = QA / "supply"
PINNED = ROOT / "sandbox/m1c/supply"
PUBLISH = QA / "publish"
EVIDENCE = QA / "evidence"
PAYLOAD = QA / "payload"
LOCK = json.loads((HERE / "velopack.lock.json").read_text(encoding="utf8"))
SDK, VPK = LOCK["packages"]["Velopack"], LOCK["packages"]["vpk"]
NOTICE = LOCK["notice"]
VERSION = LOCK["version"]
SDK_DLL = "lib/net10.0/Velopack.dll"
CLI = "tools/net10.0/any/vpk.dll"
FULL = f"ArkFlow-{PRODUCT_VERSION}-full.nupkg"
SETUP = "ArkFlow-Setup.bin"
PRODUCT_NOTICES = ("LICENSE", "NOTICE")
WEB_NOTICES = {"LICENSE.txt", "NOTICE.txt", "SERVER-NOTICES.txt",
               "ANALYSIS-NOTICES.txt", "DESKTOP-NOTICES.txt"}
NPM_NOTICE = "THIRD-PARTY-NOTICES.txt"


def release_paths():
    """새 RC 이외의 게시물에 덮어쓰거나 링크를 따라가지 않는다."""
    for path in (QA, PUBLISH, EVIDENCE, PAYLOAD, QA / "dist"):
        check(path.resolve() == path and path.is_relative_to(RELEASE_ROOT), "격리된 게시 경로")


def check(ok, name):
    if not ok:
        raise ValueError(f"설치본 검증 실패 항목 {name}")


def digest(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def acquire(item, fetch=False):
    path = CACHE / item["url"].rsplit("/", 1)[1]
    if not path.exists() and (PINNED / path.name).is_file():
        path = PINNED / path.name
    if fetch and not path.exists():
        with urllib.request.urlopen(item["url"], timeout=120) as response:
            raw = response.read()
        check(hashlib.sha256(raw).hexdigest() == item["sha256"], path.name)
        with path.open("xb") as target:
            target.write(raw)
    check(path.is_file() and digest(path) == item["sha256"], path.name)
    return path


def metadata(xml):
    node = ET.fromstring(xml).find("{*}metadata")
    values = {entry.tag.split("}")[-1]: entry.text for entry in node}
    check(len(node) == len(values), "중복 메타데이터")
    return node, values


def package(name, fetch=False):
    item = LOCK["packages"][name]
    path = acquire(item, fetch)
    with ZipFile(path) as archive:
        node, values = metadata(archive.read(f"{name}.nuspec"))
        check(values["id"] == name and values["version"] == VERSION and
              values["license"] == LOCK["license"] and
              node.find("{*}repository").attrib["commit"] == LOCK["commit"], name)
        for member, expected in item["members"].items():
            check(hashlib.sha256(archive.read(member)).hexdigest() == expected, member)
    return path


def fetch_supplies():
    """인터넷 사용은 개발 PC에서 요청한 최초 준비와 NuGet 서명 검증으로 한정한다."""
    CACHE.mkdir(parents=True, exist_ok=True)
    acquire(NOTICE, True)
    packages = [package(name, True) for name in LOCK["packages"]]
    subprocess.run(["dotnet", "nuget", "verify", *packages, "--all",
                    "--certificate-fingerprint", LOCK["nuget_repository_sha256"]], check=True)


def verify_supply(publish):
    """QA 게시본의 .NET 10 DLL을 확인하고 원문 그대로 고지한다."""
    package("Velopack")
    check(digest(publish / "Velopack.dll") == SDK["members"][SDK_DLL], "Velopack.dll")
    source = acquire(NOTICE)
    target = publish / "notices/velopack/LICENSE"
    target.parent.mkdir(parents=True, exist_ok=True)
    if not target.exists():
        with target.open("xb") as notice:
            notice.write(source.read_bytes())
    check(digest(target) == NOTICE["sha256"], "Velopack MIT 원문")
    return dict(name="velopack", version=VERSION, sha256=SDK["sha256"],
                notices={"LICENSE": NOTICE["sha256"]})


def notice_digest(path):
    check(path.resolve() == path and path.is_file() and not path.is_symlink() and
          path.stat().st_nlink == 1 and path.stat().st_size > 0, f"고지 원문 {path.name}")
    return digest(path)


def product_notices(publish, evidence, *, install=False):
    """원본 공급물부터 웹 배포본과 게시본까지 대조한다. 자체 고지 복사는 최초 게시에서만 허용한다."""
    subprocess.run([sys.executable, "-I", "-B", ROOT / "desktop/analysis/notices.py", "--check"],
                   cwd=ROOT, check=True)
    hashes = json.loads((evidence / "web-notices.json").read_bytes())["files"]
    check(hashes.keys() == WEB_NOTICES, "웹 고지 목록")
    summary = json.loads((evidence / "client-licenses.json").read_bytes())["summary"]
    check(summary["forbidden"] == summary["unknown"] == summary["mismatches"] == 0, "작업대 고지")
    hashes[NPM_NOTICE] = summary["notices_sha256"]
    required = {}
    for name in PRODUCT_NOTICES:
        original = ROOT / name
        checksum = notice_digest(original)
        check(hashes[name + ".txt"] == checksum, f"웹 고지 원본 {name}")
        target = publish / "notices/arkflow" / name
        if install and not target.exists():
            check(target.parent.resolve() == target.parent, "자체 고지 경로")
            target.parent.mkdir(exist_ok=True)
            with target.open("xb") as output:
                output.write(original.read_bytes())
        check(notice_digest(target) == checksum, f"자체 고지 원본 {name}")
        required[f"notices/arkflow/{name}"] = checksum
    for folder in (ROOT / "client/public", ROOT / "client/dist", publish / "wwwroot"):
        compare(hashes, {name: notice_digest(folder / name) for name in hashes}, f"웹 고지 {folder.name}")
    required.update({f"wwwroot/{name}": checksum for name, checksum in hashes.items()})
    return required


def publish_files():
    """이미 QA를 마친 바이트만 허용한다. 다시 게시했으면 QA 검사도 반복한다."""
    rows = (EVIDENCE / "SHA256SUMS.txt").read_text(encoding="utf8").splitlines()
    expected = {name: checksum for checksum, name in (row.split("  ", 1) for row in rows)}
    check(len(rows) == len(expected), "중복 파일")
    check({"ArkFlow.exe", "ArkFlow.dll", "Velopack.dll", "runtime/python.exe", "server/__init__.py",
           "wwwroot/index.html", "analysis-pack/manifest.json", "notices/velopack/LICENSE"} <= expected.keys(),
          "필수 게시 파일 누락")
    check("server/acceptance.py" not in expected, "합성 시험 도구 혼입")
    return expected


def compare(expected, actual, label):
    for name in sorted(expected.keys() | actual.keys()):
        check(name in actual, f"{label} 파일 누락 {name}")
        check(name in expected, f"{label} 미등록 파일 {name}")
        check(expected[name] == actual[name], f"{label} SHA-256 불일치 {name}")


def files_at(root):
    result = {}
    check(root.is_dir() and not root.is_symlink() and not root.is_junction(), "루트 폴더")
    # 접근할 수 없는 하위 폴더를 무시하지 않고, 링크를 따라가기 전에 거절한다.
    pending = [root]
    while pending:
        for path in pending.pop().iterdir():
            name = path.relative_to(root).as_posix()
            check(not path.is_junction() and not path.is_symlink(), f"링크 {name}")
            if path.is_dir():
                pending.append(path)
            else:
                check(path.is_file() and path.stat().st_nlink == 1, f"일반 파일 필요 {name}")
                result[name] = digest(path)
    return result


def archive_files(full, expected):
    """CLI가 추가한 세 파일은 게시본과 구별해 설치 후에도 대조한다."""
    with ZipFile(full) as archive:
        members = {}
        for info in archive.infolist():
            if info.is_dir():
                continue
            name = info.filename
            check(name not in members, f"패키지 중복 파일 {name}")
            with archive.open(info) as source:
                members[name] = hashlib.file_digest(source, "sha256").hexdigest()
        _, values = metadata(archive.read("ArkFlow.nuspec"))
        for key, value in {"id": "ArkFlow", "version": PRODUCT_VERSION, "mainExe": "ArkFlow.exe",
                           "rid": "win-x64", "shortcutLocations": "None",
                           "shortcutAumid": "ArkFlow.Desktop"}.items():
            check(values.get(key) == value, key)
        check(not values.get("runtimeDependencies"), "런타임 다운로드 설정")
        managed = {
            "ArkFlow.exe": members.pop("lib/app/ArkFlow_ExecutionStub.exe"),
            "Update.exe": members.pop("lib/app/Squirrel.exe"),
            "current/sq.version": members.pop("lib/app/sq.version"),
        }
        check(managed["Update.exe"] == VPK["members"]["vendor/update_x64.exe"], "Update.exe")
        check(managed["current/sq.version"] == members.pop("ArkFlow.nuspec"), "sq.version")
        for name in ("[Content_Types].xml", "_rels/.rels"):
            members.pop(name)
        compare({"lib/app/" + name: value for name, value in expected.items()}, members, "패키지")
        return managed


def verify_bundle(setup, full):
    """고정 버전 SetupBundle의 오프셋·길이를 읽고 내장 패키지를 끝까지 검증한다."""
    length = full.stat().st_size
    offset = setup.stat().st_size - length
    check(0 < offset < 16 * 1024 * 1024, "설치기 크기")
    with setup.open("rb") as source:
        header = source.read(offset)
        marker = hashlib.sha256(b"squirrel bundle").digest()
        record = offset.to_bytes(8, "little") + length.to_bytes(8, "little") + marker
        check(header.startswith(b"MZ") and header.count(record) == 1, "설치기 패키지 위치")
        check(hashlib.file_digest(source, "sha256").hexdigest() == digest(full), "내장 패키지")
    return offset


def build():
    release_paths()
    expected = publish_files()
    compare(expected, files_at(PUBLISH), "게시본")
    required = product_notices(PUBLISH, EVIDENCE)
    compare(required, {name: expected[name] for name in required if name in expected}, "필수 고지")
    verify_supply(PUBLISH)
    compare(expected, files_at(PUBLISH), "게시본")
    cli = package("vpk")
    PAYLOAD.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=QA, prefix="vpk-") as scratch:
        work = Path(scratch)
        with ZipFile(cli) as archive:
            for name in archive.namelist():
                if (name.startswith("tools/net10.0/any/") or
                        (name in VPK["members"] and name.endswith("_x64.exe"))):
                    archive.extract(name, work)
            notice = archive.read("vendor/THIRD_PARTY_NOTICES.md")

        # 외부 VPK_SIGN_TEMPLATE 등의 옵션 유입과 온라인 업데이트 확인을 막는다.
        env = {k: v for k, v in os.environ.items() if not k.upper().startswith("VPK_")}
        env.update(TEMP=scratch, TMP=scratch, DOTNET_CLI_TELEMETRY_OPTOUT="1")
        out = work / "out"
        subprocess.run(["dotnet", work / CLI, "--skip-updates", "--legacyConsole", "pack",
                        "--packId", "ArkFlow", "--packVersion", PRODUCT_VERSION, "--packTitle", "ArkFlow",
                        "--runtime", "win-x64", "--mainExe", "ArkFlow.exe", "--shortcuts", "None",
                        "--aumid", "ArkFlow.Desktop", "--noPortable", "--delta", "None",
                        "--noDefaultExclude", "--packDir", PUBLISH, "--outputDir", out],
                       cwd=work, env=env, check=True)
        setup, full = out / "ArkFlow-win-Setup.exe", out / FULL
        check(list(out.glob("*.nupkg")) == [full] and not list(out.glob("*.zip")), "추가 배포 파일")
        managed = archive_files(full, expected)
        offset = verify_bundle(setup, full)
        report = dict(supply=LOCK, package_version=PRODUCT_VERSION, files=len(expected), managed=managed, embedded_offset=offset,
                      sha256={FULL: digest(full), SETUP: digest(setup)},
                      publish_list_sha256=digest(EVIDENCE / "SHA256SUMS.txt"))
        # 내부 설치기의 우발적인 실행을 줄이기 위해 .bin으로만 보관한다.
        full.replace(PAYLOAD / FULL)
        setup.replace(PAYLOAD / SETUP)
        (EVIDENCE / "vpk-THIRD_PARTY_NOTICES.md").write_bytes(notice)
        (EVIDENCE / "velopack.json").write_text(
            json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf8")
        print(f"게시 파일 {len(expected)}개와 내장 패키지 대조 완료")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--fetch", action="store_true", help="빌드 PC에서 고정 공급물 준비와 서명 검증만 수행")
    if parser.parse_args().fetch:
        fetch_supplies()
    else:
        build()
