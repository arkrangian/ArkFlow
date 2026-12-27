"""QA-01. 게시본과 고정 공급물, 보관된 원문 고지와 체크섬을 대조한다."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import sys
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "desktop/packaging"))
from product import PRODUCT_VERSION, RELEASE_ROOT, verify_file_version

QA = RELEASE_ROOT / "m1a"
CACHE = ROOT / "sandbox/m1a/cache"
OUT = QA / "publish"
RUNTIME = OUT / "runtime"
EVIDENCE = QA / "evidence"


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def check(ok, name):
    if not ok:
        raise ValueError(f"검증 실패 항목 {name}")


def package_notices():
    packages = Path(os.environ.get("NUGET_PACKAGES", Path.home() / ".nuget/packages"))
    components = [
        ("microsoft.web.webview2", "1.0.4370.26", ["LICENSE.txt", "NOTICE.txt"]),
        ("microsoft.windowsdesktop.app.runtime.win-x64", "10.0.15", ["LICENSE"]),
        ("microsoft.netcore.app.runtime.win-x64", "10.0.15", ["LICENSE.TXT", "THIRD-PARTY-NOTICES.TXT"]),
    ]
    for name, version, notices in components:
        source = packages / name / version
        target = OUT / "notices" / name
        target.mkdir(parents=True, exist_ok=True)
        archive = source / f"{name}.{version}.nupkg"
        original = {}
        with ZipFile(archive) as package:
            for notice in notices:
                shutil.copyfile(source / notice, target / notice)
                check(package.read(notice) == (target / notice).read_bytes(), notice)
                original[notice] = digest(target / notice)
        yield dict(name=name, version=version, sha256=digest(archive), notices=original)


def verify_host(packages):
    """AUD-01. 고지 원문과 별도로 실제 게시 DLL·EXE의 바이트를 공급물에 대조한다."""
    base = Path(os.environ.get("NUGET_PACKAGES", Path.home() / ".nuget/packages"))
    supplied = {}
    for package in packages:
        name, version = package["name"], package["version"]
        file = base / name / version / f"{name}.{version}.nupkg"
        check(digest(file) == package["sha256"], name)
        with ZipFile(file) as archive:
            for member in archive.namelist():
                if member.lower().endswith((".exe", ".dll")):
                    checksum = hashlib.sha256(archive.read(member)).hexdigest()
                    supplied[checksum] = [name, version, member]
    checked = {}
    for path in sorted(OUT.rglob("*")):
        key = path.relative_to(OUT)
        if (not path.is_file() or key.parts[0] in ("runtime", "analysis-pack")
                or path.name in ("ArkFlow.exe", "ArkFlow.dll") or path.suffix.lower() not in (".dll", ".exe")):
            continue
        checksum = digest(path)
        check(checksum in supplied, key.as_posix())
        checked[key.as_posix()] = {"sha256": checksum, "supply": supplied[checksum]}
    (EVIDENCE / "host-suppliers.json").write_text(json.dumps(checked, indent=2) + "\n", encoding="utf8")
    return len(checked)


def verify_server(m1b=False, m1c=False, m2=False):
    lock = json.loads((ROOT / "server/components.lock.json").read_text(encoding="utf8"))
    check(lock == json.loads((RUNTIME / "components.json").read_text(encoding="utf8")), "구성 목록")
    sqlite = lock["sqlite"]
    check(sqlite["dll_sha256"] == digest(RUNTIME / "sqlite3.dll"), "SQLite DLL")
    sources = (lock["python"], sqlite, *lock["wheels"])
    original = {}
    runtime_files = {"components.json", "python314._pth"}
    for item in sources:
        wheel = "file" in item
        path = CACHE / "wheels" / item["file"] if wheel else CACHE / item["url"].split("/")[-1]
        check(digest(path) == item["sha256"], path.name)
        if item is sqlite:
            check(hashlib.sha3_256(path.read_bytes()).hexdigest() == item["sha3_256"], "SQLite SHA3")
            continue
        with ZipFile(path) as archive:
            for file in archive.namelist():
                if file.endswith("/") or file in {"python.cat", "python314._pth", "sqlite3.dll"}:
                    continue
                relative = "site-packages/" + file if wheel else file
                check(archive.read(file) == (RUNTIME / relative).read_bytes(), file)
                runtime_files.add(relative)
            for notice in item["notices"]:
                relative = "site-packages/" + notice if wheel else notice
                original[relative] = digest(RUNTIME / relative)
    runtime_files.add("sqlite3.dll")
    check({p.relative_to(RUNTIME).as_posix() for p in RUNTIME.rglob("*") if p.is_file()}
          == runtime_files, "런타임 파일 목록")
    check((RUNTIME / "python314._pth").read_text(encoding="ascii").splitlines()
          == ["python314.zip", ".", "site-packages", ".."], "검색 경로")
    for base, dest in ((ROOT / "server", OUT / "server"),
                       (ROOT / ("client/dist" if m2 else "desktop/src/ArkFlow.Desktop/wwwroot"), OUT / "wwwroot")):
        expected = {p.relative_to(base): digest(p) for p in base.rglob("*") if p.is_file()
                    and (dest.name == "wwwroot" or (p.suffix in {".py", ".sql"}
                         and p.relative_to(base).parts[0] not in ("tests", "tools")))}
        if dest.name == "server":
            for name in ("tools/__init__.py", "tools/csv_export.py"):
                expected[Path(name)] = digest(base / name)
        if (m1b or m1c or m2) and dest.name == "server":
            expected[Path("analysis.lock.json")] = digest(ROOT / "server/analysis.lock.json")
            if m1b:
                expected[Path("acceptance.py")] = digest(ROOT / "desktop/qa/m1b/acceptance.py")
        actual = {p.relative_to(dest): digest(p) for p in dest.rglob("*") if p.is_file()}
        check(actual == expected, dest.name)
    return {"wheels": len(lock["wheels"]), "sqlite_sha256": sqlite["dll_sha256"],
            "runtime_files": len(runtime_files), "notices": original}


def release_notices(pack, result):
    base = OUT / "notices"
    required = pack.product_notices(OUT, EVIDENCE, install=True)
    with ZipFile(pack.package("vpk")) as cli:
        (base / "velopack/THIRD_PARTY_NOTICES.md").write_bytes(cli.read("vendor/THIRD_PARTY_NOTICES.md"))
    ui = base / "workbench"
    ui.mkdir(exist_ok=True)
    workbench = EVIDENCE / "client-licenses.json"
    notice = OUT / "wwwroot" / pack.NPM_NOTICE
    shutil.copyfile(workbench, ui / workbench.name)
    shutil.copyfile(notice, ui / notice.name)
    ledger = {"product": "ArkFlow", "version": PRODUCT_VERSION, "architecture": "win-x64",
              "host": result["host"], "packager": {"version": pack.VERSION, "sha256": digest(pack.package("vpk"))},
              "files": {p.relative_to(OUT).as_posix(): digest(p)
                        for p in [RUNTIME / "components.json", OUT / "analysis-pack/manifest.json",
                                  *sorted(base.rglob("*"))] if p.is_file() and p != base / "components.json"}}
    ledger["files"].update(required)
    (base / "components.json").write_text(json.dumps(ledger, indent=2) + "\n", encoding="utf8")


def main():
    global QA, OUT, RUNTIME, EVIDENCE
    parser = argparse.ArgumentParser()
    parser.add_argument("--m1b", action="store_true")
    parser.add_argument("--m1c", action="store_true")
    parser.add_argument("--m2", action="store_true")
    parser.add_argument("--m3", action="store_true")
    parser.add_argument("--m4", action="store_true")
    parser.add_argument("--m5", "--v122", action="store_true")
    args = parser.parse_args()
    if sum((args.m1b, args.m1c, args.m2, args.m3, args.m4, args.m5)) > 1:
        parser.error("게시 대상은 한 개만 선택하세요.")
    workbench = args.m2 or args.m3 or args.m4 or args.m5
    if args.m1b or args.m1c or workbench:
        milestone = next(name for name, selected in vars(args).items() if selected)
        QA = RELEASE_ROOT if args.m5 else RELEASE_ROOT / milestone
        OUT = QA / "publish"
        RUNTIME = OUT / "runtime"
        EVIDENCE = QA / "evidence"
    for path in (QA, EVIDENCE, OUT):
        check(path.resolve() == path and path.is_relative_to(RELEASE_ROOT), "게시 경로")
    EVIDENCE.mkdir(exist_ok=True)
    result = {"server": verify_server(args.m1b, args.m1c, workbench), "host": list(package_notices())}
    if (OUT / "Velopack.dll").exists():
        sys.path.insert(0, str(ROOT / "desktop/packaging"))
        import pack
        result["host"].append(pack.verify_supply(OUT))
    if args.m1b or args.m1c or workbench:
        sys.path.insert(0, str(ROOT / "server/tools"))
        import analysis_audit
        result["host_binaries"] = verify_host(result["host"])
        result["analysis"] = analysis_audit.verify_pack(OUT / "analysis-pack")
        check(digest(OUT / "notices/analysis/analysis-suppliers.json") ==
              result["analysis"]["ledger_sha256"], "분석팩 고지")
        sample = {"m1b": "Try-Isolation.cmd", "m1c": "Try-DropInstall.cmd", "m2": "Try-Workbench.cmd",
                  "m3": "Try-Assistant.cmd", "m4": "Try-Batch.cmd", "m5": "Try-V122.cmd"}[milestone]
        check(digest(QA / sample) == digest(ROOT / "desktop/qa" / milestone / sample),
              "실행 진입점")
    else:
        check(digest(QA / "Try-Boot.cmd") == digest(Path(__file__).with_name("Try-Boot.cmd")), "실행 진입점")
    if args.m5:
        for name in ("ArkFlow.dll", "ArkFlow.exe"):
            verify_file_version(OUT / name)
        result["version"] = PRODUCT_VERSION
        release_notices(pack, result)
    files = [p for p in sorted(OUT.rglob("*")) if p.is_file()]
    for p in files:
        check(p.suffix.lower() not in {".db", ".sqlite3", ".pdb", ".log", ".pyc"}
              and p.name.lower() not in {"config.json", "tokens.dat", ".env"}, p.name)
    rows = [f"{digest(p)}  {p.relative_to(OUT).as_posix()}" for p in files]
    (EVIDENCE / "SHA256SUMS.txt").write_text("\n".join(rows) + "\n", encoding="utf8")
    result.update(files=len(files), exe_sha256=digest(OUT / "ArkFlow.exe"),
                  bytes=sum(p.stat().st_size for p in files))
    (EVIDENCE / "bundle.json").write_text(json.dumps(result, indent=2) + "\n", encoding="utf8")
    print(len(files), "개 파일, 서버 원본 및 고지 대조 완료")


if __name__ == "__main__":
    main()
