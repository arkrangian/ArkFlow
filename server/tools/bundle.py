"""공식 x64 배포본과 잠근 wheel만 사용해 오프라인 서버를 준비한다."""
import argparse
from email.parser import BytesParser
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parents[2]
QA = ROOT / "sandbox/m1a"
CACHE = QA / "cache"
SERVER = ROOT / "server"
PYTHON = "https://www.python.org/ftp/python/3.14.11/python-3.14.11-embed-amd64.zip"
SQLITE = "https://www.sqlite.org/2026/sqlite-dll-win-x64-3550000.zip"
PY_HASH = "52b9775fe08eb7344068fb2ea161482cd78fdccbbe921603271cd60aaaec5964"
SQL_HASH = "7a33322371a02704554eace07eeb93d05f424533bd58ca4208c982d944e5e046"
SQL_SHA3 = "5f7a30b2c16df8173222e9f2d32713ee894c0b8bc71e378d5880043ed3820a14"
DLL_HASH = "1f6993a4eb45403b6bf7145a1f08193634aea21b69b84ee8ce5ce2861e7ac94d"


def verify(path, expected):
    if hashlib.sha256(path.read_bytes()).hexdigest() != expected:
        raise ValueError(f"해시 불일치: {path.name}")


def archive(url, digest, fetch):
    path = CACHE / url.rsplit("/", 1)[-1]
    if fetch and not path.is_file():
        urllib.request.urlretrieve(url, path)
    verify(path, digest)
    return path


def dependencies(fetch):
    requirements = SERVER / "requirements.txt"
    wheels = CACHE / "wheels"
    if fetch:
        subprocess.run([sys.executable, "-m", "pip", "--disable-pip-version-check",
                        "download", "--only-binary=:all:", "--require-hashes",
                        "-r", str(requirements), "-d", str(wheels)], check=True)
    by_hash = {hashlib.sha256(p.read_bytes()).hexdigest(): p for p in wheels.glob("*.whl")}
    for line in requirements.read_text(encoding="utf8").splitlines():
        pin, digest = line.split(" --hash=sha256:")
        path = by_hash[digest]
        verify(path, digest)
        with zipfile.ZipFile(path) as z:
            meta = BytesParser().parsebytes(z.read(next(k for k in z.namelist() if k.endswith("/METADATA"))))
            if f"{meta['Name']}=={meta['Version']}" != pin:
                raise ValueError("의존성 버전 불일치")
            license_files = [n for n in z.namelist() if ".dist-info/licenses/" in n and not n.endswith("/")]
            if not license_files or any(".data/" in n for n in z.namelist()):
                raise ValueError("wheel 구조 확인 필요")
            yield z, {"name": meta["Name"], "version": meta["Version"],
                      "license": meta["License-Expression"] or meta["License"],
                      "file": path.name, "sha256": digest, "notices": license_files}


def copy_server(target):
    for source in SERVER.rglob("*"):
        relative = source.relative_to(SERVER)
        if relative.parts[0] == "tools" and relative.as_posix() not in {"tools/__init__.py", "tools/csv_export.py"}:
            continue
        if relative.parts[0] == "tests" or source.suffix not in {".py", ".sql"}:
            continue
        dest = target / "server" / relative
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, dest)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--fetch", action="store_true")
    parser.add_argument("--publish", action="store_true")
    parser.add_argument("--m1b", action="store_true", help="기존 캐시를 사용해 M1-B QA 게시물을 준비")
    parser.add_argument("--refresh-server", action="store_true", help="M1-B의 서버 사본만 갱신")
    parser.add_argument("--m1c", action="store_true", help="시험 입력 생성기가 없는 설치 게시물")
    args = parser.parse_args()
    if args.m1c and args.m1b:
        parser.error("게시 대상은 한 개만 선택하세요.")
    if args.refresh_server and not args.m1b:
        parser.error("서버 갱신은 M1-B QA 전용입니다.")
    if args.m1b or args.m1c:
        args.publish = True
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        import analysis_audit
        if args.m1b and not analysis_audit.GENERATOR.is_file():
            raise FileNotFoundError("M1-B QA 입력 생성기가 없습니다.")
    CACHE.mkdir(parents=True, exist_ok=True)
    py = archive(PYTHON, PY_HASH, args.fetch)
    sqlite = archive(SQLITE, SQL_HASH, args.fetch)
    if hashlib.sha3_256(sqlite.read_bytes()).hexdigest() != SQL_SHA3:
        raise ValueError("공식 SQLite 배포 검증값 불일치")
    qa = ROOT / "sandbox/m1b" if args.m1b else (ROOT / "sandbox/m1c" if args.m1c else QA)
    target = qa / "publish" if args.publish else qa
    if args.refresh_server:
        if not (target / "runtime/components.json").is_file():
            raise FileNotFoundError("먼저 M1-B 초기 게시물을 준비하세요.")
        copy_server(target)
        analysis_audit.publish_pack(target)
        return
    runtime = target / "runtime"
    if runtime.exists():
        raise FileExistsError("깨끗한 runtime 경로가 필요합니다.")
    runtime.mkdir(parents=True)
    with zipfile.ZipFile(py) as z:
        for name in z.namelist():
            if name not in ("sqlite3.dll", "python.cat", "python314._pth"):
                z.extract(name, runtime)
    with zipfile.ZipFile(sqlite) as z:
        z.extract("sqlite3.dll", runtime)
    verify(runtime / "sqlite3.dll", DLL_HASH)
    records = []
    for package, record in dependencies(args.fetch):
        package.extractall(runtime / "site-packages")
        records.append(record)
    base = ".." if args.publish else r"..\..\.."
    (runtime / "python314._pth").write_text(f"python314.zip\n.\nsite-packages\n{base}\n", encoding="ascii")
    if args.publish:
        copy_server(target)
        if args.m1b or args.m1c:
            analysis_audit.publish_pack(target, trial=args.m1b)
    inventory = {"python": {"version": "3.14.11", "url": PYTHON, "sha256": PY_HASH,
                            "license": "PSF-2.0", "notices": ["LICENSE.txt"]},
                 "sqlite": {"version": "3.55.0", "url": SQLITE, "sha256": SQL_HASH,
                            "sha3_256": SQL_SHA3, "dll_sha256": DLL_HASH,
                            "license": "Public Domain", "notice": "https://www.sqlite.org/copyright.html"},
                 "wheels": records}
    if inventory != json.loads((SERVER / "components.lock.json").read_text(encoding="utf8")):
        raise ValueError("배포 구성과 라이선스 고정 목록이 다릅니다.")
    (runtime / "components.json").write_text(json.dumps(inventory, ensure_ascii=False, indent=2) + "\n", encoding="utf8")
    subprocess.run([runtime / "python.exe", "-I", "-B", "-c",
                    "import sys, sqlite3, fastapi, uvicorn, pydantic_core, h11; "
                    "assert sqlite3.sqlite_version_info == (3,55,0); "
                    "print(sys.version.split()[0], sqlite3.sqlite_version, fastapi.__version__, uvicorn.__version__)"],
                   cwd=target, check=True)


if __name__ == "__main__":
    main()
