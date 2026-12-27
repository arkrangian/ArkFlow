"""빌드 전용 분석팩 조립과 원본 감사. 실제 설치 시에는 인터넷을 사용하지 않는다."""
import argparse
from email.parser import BytesParser
from hashlib import sha256
import json
from pathlib import Path
import sys
import tarfile
import urllib.parse
import urllib.request
import zipfile

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from supplier_evidence import reviews

ROOT = HERE.parents[1]
QA = ROOT / "sandbox/v122"
CACHE = ROOT / "sandbox/m1b/analysis-pack"
PACK = QA / "analysis-pack"
EVIDENCE = QA / "evidence"
RELEASE = "https://github.com/astral-sh/python-build-standalone/releases/download/20261215/"
SITE = "Lib/site-packages/"


def digest(data):
    return sha256(data).hexdigest()


def serialized(data):
    return (json.dumps(data, ensure_ascii=False, sort_keys=True, separators=(",", ":")) + "\n").encode()


def acquire(name, expected, fetch):
    path = PACK / name
    # 기존 공급물은 고정 해시가 일치할 때만 복사한다. SDK와 원장은 새로 생성한다.
    source_path = CACHE / name
    if not path.exists() and source_path.is_file():
        payload = source_path.read_bytes()
        if digest(payload) != expected:
            raise ValueError("기존 공급물 해시 불일치 " + name)
        with path.open("xb") as target:
            target.write(payload)
    wheel = name.endswith(".whl")
    if wheel:
        project, version = name.split("-")[:2]
        project = project.replace("_", "-")
        url = f"https://pypi.org/pypi/{project}/{version}/json"
    else:
        url = RELEASE + urllib.parse.quote(name)
    if fetch and not path.exists():
        source = url
        if wheel:
            with urllib.request.urlopen(url, timeout=60) as response:
                source, = [i["url"] for i in json.load(response)["urls"]
                           if i["filename"] == name and i["digests"]["sha256"] == expected]
            if urllib.parse.urlsplit(source).netloc != "files.pythonhosted.org":
                raise ValueError("허용되지 않은 공급처")
        with urllib.request.urlopen(source, timeout=90) as response:
            payload = response.read()
            if digest(payload) != expected:
                raise ValueError(name)
            path.write_bytes(payload)
    if digest(path.read_bytes()) != expected:
        raise ValueError(name)
    return path, url


def contents(path, summary):
    if path.suffix == ".whl":
        with zipfile.ZipFile(path) as z:
            info = BytesParser().parsebytes(z.read(next(n for n in z.namelist() if n.endswith("/METADATA"))))
            summary.update(name=info["Name"], version=info["Version"],
                           license=info["License-Expression"] or info["License"])
            for entry in z.infolist():
                if entry.is_dir():
                    continue
                if ".data/" in entry.filename or (entry.external_attr >> 16) & 0o170000 == 0o120000:
                    raise ValueError(entry.filename)
                yield SITE + entry.filename, z.read(entry)
    else:
        summary.update(name="CPython", version="3.14.11+20261215", license="PSF-2.0")
        with tarfile.open(path, "r:gz") as t:
            for member in t:
                if not member.isreg() or not member.name.startswith("python/"):
                    raise ValueError(member.name)
                yield member.name.removeprefix("python/"), t.extractfile(member).read()


def write_pin(path, data, update):
    if update:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    elif not path.exists() or path.read_bytes().replace(b"\r\n", b"\n") != data:
        raise ValueError("고정 환경과 불일치합니다. 원본과 SDK를 검토하세요.")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--fetch", action="store_true")
    parser.add_argument("--update", action="store_true", help="검토 완료 후 서버와 호스트 고정값을 함께 갱신")
    args = parser.parse_args()
    PACK.mkdir(parents=True, exist_ok=True)
    EVIDENCE.mkdir(parents=True, exist_ok=True)
    sources, files, notices, native = {}, {}, {}, {}
    aliases = set()
    for line in (HERE / "suppliers.lock").read_text(encoding="ascii").splitlines():
        name, expected = line.split()
        path, url = acquire(name, expected, args.fetch)
        summary = {"sha256": expected, "url": url, "bytes": path.stat().st_size, "notices": []}
        sources[name] = summary
        for relative, data in contents(path, summary):
            key = relative.casefold()
            if (key in aliases or "\\" in key or ":" in key or
                    any(part in ("", ".", "..") for part in key.split("/"))):
                raise ValueError(relative)
            aliases.add(key)
            files[relative] = digest(data)
            if key.endswith((".dll", ".pyd", ".exe")):
                native[relative] = {"source": name, "sha256": files[relative]}
            if any(term in key.split("/")[-1] for term in ("license", "licence", "copying", "notice")):
                notices[relative] = files[relative]
                summary["notices"].append(relative)
        if not summary["notices"]:
            raise ValueError("원문 고지 누락 " + name)
    sdk = (HERE / "arkflow.py").read_bytes().replace(b"\r\n", b"\n")
    files[SITE + "arkflow.py"] = digest(sdk)
    manifest = serialized({"schema": 1, "sources": sources, "files": files})
    stamp = digest(manifest)
    write_pin(ROOT / "server/analysis.lock.json", serialized({"environment_sha256": stamp}), args.update)
    pin = (f'namespace ArkFlow.Desktop;\n\ninternal sealed partial class AnalysisEnvironment\n{{\n'
           f'    public const string ExpectedHash = "{stamp}";\n}}\n')
    write_pin(HERE.parent / "src/ArkFlow.Desktop/EnvironmentPack/PackIdentity.cs", pin.encode(), args.update)
    (PACK / "arkflow.py").write_bytes(sdk)
    (PACK / "manifest.json").write_bytes(manifest)
    audit = {"environment_sha256": stamp, "sources": sources, "native": native, "notices": notices,
             "sdk_sha256": digest(sdk), "file_count": len(files),
             "reviews": reviews(PACK, sources, files, native)}
    (EVIDENCE / "analysis-suppliers.json").write_text(
        json.dumps(audit, ensure_ascii=False, indent=2) + "\n", encoding="utf8")
    print(stamp, len(files), len(sources), len(native), len(notices))


if __name__ == "__main__":
    main()
