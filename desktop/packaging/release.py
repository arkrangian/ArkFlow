"""PKG-01 / AUD-01. RC 게시물, 고지, 내부 패키지와 외부 설치기를 재검증한다."""
import hashlib
import json
import mmap
from pathlib import Path
import struct
import sys

import pack
from product import PRODUCT_VERSION, SETUP_NAME, verify_file_version

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / x) for x in ("desktop/qa", "server/tools")]
import verify
import analysis_audit

APPLICATION = {
    "ArkFlow.exe", "ArkFlow.dll", "ArkFlow.runtimeconfig.json", "ArkFlow.deps.json",
    "Microsoft.Web.WebView2.Core.xml", "Microsoft.Web.WebView2.WinForms.xml",
    "Microsoft.Web.WebView2.Wpf.xml", "notices/components.json",
}
REQUIRED = {"wwwroot/index.html", "wwwroot/.vite/manifest.json", f"wwwroot/{pack.NPM_NOTICE}"}
REQUIRED.update(f"wwwroot/{name}" for name in pack.WEB_NOTICES)
REQUIRED.update(f"notices/arkflow/{name}" for name in pack.PRODUCT_NOTICES)


def check_names(names, extra):
    """공급물과 서버는 별도 원본 대조가 필요하다. 정해진 폴더 이외의 호스트 파일을 금지한다."""
    pack.check(len({key.casefold() for key in names}) == len(names), "대소문자 중복")
    allowed = APPLICATION | REQUIRED | extra
    for name in names:
        parts = name.split("/")
        pack.check(all(x not in ("", ".", "..") and "\\" not in x and ":" not in x
                       and x == x.rstrip(" .") for x in parts), "상대 경로")
        lower = name.lower()
        pack.check(not lower.endswith((".pdb", ".map", ".log", ".pyc", ".sqlite", ".sqlite3",
                                      ".db", ".db-shm", ".db-wal", ".pem", ".pfx", ".key"))
                   and parts[-1].lower() not in {"bootstrap.json", "tokens.dat", "tools.dat",
                                                 ".env", "acceptance.py"}, "개인 자료 또는 시험 자료")
        if name in allowed or parts[0] in ("runtime", "analysis-pack"):
            continue
        if name in {"server/tools/__init__.py", "server/tools/csv_export.py"}:
            continue
        if parts[0] == "server" and len(parts) > 1 and parts[1] not in ("tools", "tests"):
            if name.endswith((".sql", ".py")) or name == "server/analysis.lock.json":
                continue
        if len(parts) == 3 and parts[:2] == ["wwwroot", "assets"] and name.endswith((".js", ".css", ".woff2")):
            continue
        raise ValueError("등록되지 않은 게시 파일")
    pack.check(allowed <= names, "필수 게시 파일 누락")


def check_notices(bundle, files):
    summary = json.loads((pack.PUBLISH / "notices/components.json").read_bytes())
    pack.check((summary["product"], summary["version"], summary["architecture"]) ==
               ("ArkFlow", PRODUCT_VERSION, "win-x64") and summary["host"] == bundle["host"] and
               summary["packager"] == {"version": pack.VERSION, "sha256": pack.VPK["sha256"]}, "버전별 고지")
    required = {
        **pack.product_notices(pack.PUBLISH, pack.EVIDENCE),
        "runtime/components.json": files["runtime/components.json"],
        "analysis-pack/manifest.json": bundle["analysis"]["environment_sha256"],
        "notices/analysis/analysis-suppliers.json": bundle["analysis"]["ledger_sha256"],
        "notices/workbench/THIRD-PARTY-NOTICES.txt": files["wwwroot/THIRD-PARTY-NOTICES.txt"],
        "notices/workbench/client-licenses.json": pack.digest(pack.EVIDENCE / "client-licenses.json"),
        "notices/velopack/THIRD_PARTY_NOTICES.md": pack.VPK["members"]["vendor/THIRD_PARTY_NOTICES.md"],
    }
    for item in bundle["host"]:
        pack.check(item["notices"], "구성요소 고지 누락")
        for name, sha in item["notices"].items():
            required[f"notices/{item['name']}/{name}"] = sha
    pack.compare(required, summary["files"], "고지 원장")
    pack.compare(required, {name: files[name] for name in required if name in files}, "고지 본문")
    return set(required)


def check_publish():
    files = pack.publish_files()
    pack.compare(files, pack.files_at(pack.PUBLISH), "게시본")
    bundle = json.loads((pack.EVIDENCE / "bundle.json").read_bytes())
    host = json.loads((pack.EVIDENCE / "host-suppliers.json").read_bytes())
    pack.check(len(files) == bundle["files"] and files["ArkFlow.exe"] == bundle["exe_sha256"] and
               len(host) == bundle["host_binaries"], "게시 원장")
    hosts = {p: data["sha256"] for p, data in host.items()}
    pack.compare(hosts, {p: files[p] for p in hosts if p in files}, "호스트 공급물")
    check_names(files.keys(), check_notices(bundle, files) | hosts.keys())
    for name in ("ArkFlow.dll", "ArkFlow.exe"):
        verify_file_version(pack.PUBLISH / name)
    binary = (pack.PUBLISH / "ArkFlow.dll").read_bytes()
    for marker in ("server.acceptance", "ArkFlow · 연결 완료"):
        pack.check(marker.encode("utf-16le") not in binary, "진단 빌드")
    verify.QA, verify.OUT = pack.QA, pack.PUBLISH
    verify.RUNTIME, verify.EVIDENCE = pack.PUBLISH / "runtime", pack.EVIDENCE
    pack.check(verify.verify_server(m2=True) == bundle["server"], "서버·웹 원본 대조")
    pack.check(analysis_audit.verify_pack(pack.PUBLISH / "analysis-pack") == bundle["analysis"], "분석팩")
    pack.check(pack.digest(pack.PUBLISH / "notices/velopack/LICENSE") == pack.NOTICE["sha256"] and
               files["Velopack.dll"] == pack.SDK["members"][pack.SDK_DLL], "패키저 구성요소")
    pack.package("Velopack")
    pack.package("vpk")


def check_resource(data, resource):
    """CLR ManifestResource의 길이와 본문을 원본에 대조한다. 파일 전체를 RAM에 복제하지 않는다."""
    size = resource.stat().st_size
    with resource.open("rb") as source:
        prefix = source.read(4096)
    start = data.find(prefix)
    pack.check(size > 0 and start >= 4 and start + size <= len(data) and
               struct.unpack_from("<I", data, start - 4)[0] == size and data.find(prefix, start + 1) < 0,
               "설치기 내장 리소스 길이")
    with memoryview(data)[start:start+size] as view:
        pack.check(hashlib.sha256(view).hexdigest() == pack.digest(resource), "설치기 내장 리소스 SHA-256")


def check_release(name):
    ledger = json.loads((pack.EVIDENCE / "velopack.json").read_bytes())
    dist = pack.QA / "dist"
    pack.check(name == SETUP_NAME and ledger["package_version"] == PRODUCT_VERSION, "제품 버전")
    setup = dist / name
    verify_file_version(setup)
    image = pack.EVIDENCE / "installer-brand.png"
    files = pack.publish_files()
    pack.check(ledger["supply"] == pack.LOCK and ledger["files"] == len(files)
               and ledger["publish_list_sha256"] == pack.digest(pack.EVIDENCE / "SHA256SUMS.txt"), "공급물 원장")
    pack.compare(ledger["sha256"], pack.files_at(pack.PAYLOAD), "내부 설치기")
    inner, full = pack.PAYLOAD / pack.SETUP, pack.PAYLOAD / pack.FULL
    pack.check(ledger["embedded_offset"] == pack.verify_bundle(inner, full), "내장 위치")
    pack.compare(ledger["managed"], pack.archive_files(full, files), "관리 파일")
    hashes = pack.files_at(dist)
    pack.check(hashes.keys() == {name, "SHA256SUMS.txt"} and
               (dist / "SHA256SUMS.txt").read_text("ascii") == f"{hashes[name]}  {name}\n", "배포 체크섬")
    pack.check(ledger["installer"] == dict(file=name, bytes=setup.stat().st_size,
                                          sha256=hashes[name], code_signing="REVIEW"), "최종 설치기")
    pack.check(ledger["brand"] == dict(file=image.name, pixels=[1016, 284], sha256=pack.digest(image)),
               "브랜드 스플래시")
    with setup.open("rb") as source, mmap.mmap(source.fileno(), 0, access=mmap.ACCESS_READ) as data:
        for item in (inner, image):
            check_resource(data, item)
    result = dict(status="PASS", version=PRODUCT_VERSION, files=len(files), notices=sum(n.startswith("notices/") for n in files),
                  inner=ledger["sha256"], installer=ledger["installer"], brand=ledger["brand"],
                  publish_list_sha256=ledger["publish_list_sha256"], analysis_external_review=3)
    (pack.EVIDENCE / "package-audit.json").write_text(json.dumps(result, indent=2) + "\n", encoding="utf8")
    print("PASS", name, setup.stat().st_size, hashes[name])
