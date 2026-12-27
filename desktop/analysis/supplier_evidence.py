"""AUD-01. 고정 아카이브를 실행하지 않고 고지와 네이티브 파일의 근거를 재구성한다."""
from hashlib import sha256
from io import BytesIO
from pathlib import PurePosixPath
import re
import tarfile
import zipfile

SITE = "Lib/site-packages/"
VENDOR = SITE + "pip/_vendor/"
CERT = VENDOR + "certifi/"
VC = re.compile(r"(?:vcruntime|msvcp)[^/]*\.dll$", re.I)


def require(condition, description):
    if not condition:
        raise ValueError("공급물 근거 불일치 " + description)


def one(items):
    item, = items
    return item


def read_evidence(folder, sources, files, native):
    # 원문 고지 88개는 공급물에서 직접 확인한다. 나머지 네이티브 파일은
    # 호출자가 확인한 원본 아카이브 해시와 매니페스트에 결합한다.
    receipts = {}
    binaries = {}

    def collect(archive, key, read):
        if key.lower().endswith((".exe", ".dll", ".pyd")):
            require(key not in binaries, key)
            binaries[key] = dict(sha256=files[key], source=archive)
        if (key in sources[archive]["notices"] or
                key in {VENDOR + "vendor.txt", SITE + "numpy/__config__.py"} or
                key.startswith("Lib/ensurepip/_bundled/pip-") and key.endswith(".whl") or
                key.startswith(CERT) and not key.endswith(".pyc") or
                VC.fullmatch(PurePosixPath(key).name) or "openblas" in key.lower() and key.endswith(".dll")):
            data = read()
            require(key not in receipts and sha256(data).hexdigest() == files[key], key)
            receipts[key] = data

    for archive, supplier in sources.items():
        path = folder / archive
        if path.suffix == ".whl":
            with zipfile.ZipFile(path) as package:
                for name in package.namelist():
                    if not name.endswith("/"):
                        collect(archive, SITE + name, lambda: package.read(name))
        else:
            with tarfile.open(path, "r:gz") as package:
                for member in package:
                    if member.isreg():
                        collect(archive, member.name.removeprefix("python/"), lambda: package.extractfile(member).read())
        require(supplier["notices"] and all(n in receipts for n in supplier["notices"]), archive)
    require(binaries == native, "네이티브 파일과 공급처")
    return receipts


def reviews(folder, sources, files, native):
    data = read_evidence(folder, sources, files, native)

    def entry(key, title, summary, license_id, version, urls, vendors, paths, notices, **extras):
        origin = {name: {k: info[k] for k in ("name", "version", "sha256", "url")}
                  for name, info in sources.items() if info["name"] in vendors}
        require(len(origin) == len(vendors) and sites_valid(origin, urls), key)
        return dict(id=key, topic=title, version=version, license=license_id,
                    evidence_status="DOCUMENTED", status="REVIEW",
                    review_scope="배포자가 최종 재배포 권한과 고지 의무를 확인해야 합니다.",
                    summary=summary, summary_sha256=sha256(summary.encode("utf8")).hexdigest(),
                    sources=urls, suppliers=origin, evidence={p: files[p] for p in sorted(paths)},
                    notices={p: files[p] for p in sorted(notices)}, **extras)

    # certifi 원본과 pip의 벤더링 결과를 동일하다고 가정하지 않는다.
    pip = one(k for k in data if k.endswith(".whl"))
    pip_version = PurePosixPath(pip).name.split("-")[1]
    cert_version = one(re.findall(r"(?m)^\s*certifi==([\d.]+)\s*$", data[VENDOR + "vendor.txt"].decode()))
    require(f'__version__ = "{cert_version}"' in data[CERT + "__init__.py"].decode(), "certifi 버전")
    cert_notice = CERT + "LICENSE"
    require(b"Mozilla Public License" in data[cert_notice] and b"v. 2.0" in data[cert_notice], "MPL-2.0")
    copies = {p for p in data if p.startswith(CERT)}
    with zipfile.ZipFile(BytesIO(data[pip])) as wheel:
        originals = {SITE + n for n in wheel.namelist() if n.startswith("pip/_vendor/certifi/") and not n.endswith("/")}
        require(len(copies) == 8 and copies == originals and
                all(data[p] == wheel.read(p.removeprefix(SITE)) for p in copies), "pip 내장 certifi 원문")
    cert = entry("certifi", "인증서 묶음 원문 및 소스 제공",
                 f"CPython에 동봉된 pip {pip_version}의 certifi {cert_version}입니다. "
                 "ArkFlow는 해당 pip wheel의 파일 8개를 수정하지 않았습니다. "
                 "설치한 분석 환경의 Lib/site-packages/pip/_vendor/certifi/에서 실제 소스, cacert.pem과 "
                 "MPL-2.0 고지 LICENSE를 열 수 있습니다. upstream과 pip 사이의 변경 여부는 이 비교에 포함하지 않습니다.",
                 "MPL-2.0", cert_version,
                 ["https://github.com/certifi/python-certifi", "https://pypi.org/project/certifi/",
                  f"https://pypi.org/project/certifi/{cert_version}/", f"https://pypi.org/project/pip/{pip_version}/",
                  "https://www.mozilla.org/en-US/MPL/2.0/"],
                 {"CPython"}, copies | {pip, VENDOR + "vendor.txt"}, [cert_notice],
                 unmodified=True, compared_to=pip, compared_files=len(copies), pip_version=pip_version)

    # OpenBLAS의 실제 공급처는 NumPy wheel이다. DLL 이름에서 별도 패키지를 추정하지 않는다.
    dll = one(k for k in data if "openblas" in k.lower() and k.endswith(".dll"))
    numpy = sources[native[dll]["source"]]
    require(numpy["name"] == "numpy", dll)
    license_path = one(p for p in numpy["notices"] if p.endswith(".dist-info/licenses/LICENSE.txt"))
    terms = data[license_path].decode()
    for marker in ("Name: OpenBLAS", "License: BSD-3-Clause", "Name: LAPACK",
                   "License: BSD-3-Clause-Open-MPI", "Name: GCC runtime library",
                   "License: GPL-3.0-or-later WITH GCC-exception-3.1", "GCC RUNTIME LIBRARY EXCEPTION"):
        require(marker in terms.splitlines(), marker)
    config = SITE + "numpy/__config__.py"
    blas_version = one(set(re.findall(r"OpenBLAS ([\d.]+)", data[config].decode())))
    require(b"winpthreads/src/" in data[dll] and "winpthreads" not in terms.lower(), "winpthreads 개별 확인")
    blas = entry("openblas", "수치 연산 DLL 하위 라이선스와 GCC 예외",
                 f"NumPy {numpy['version']} wheel의 OpenBLAS {blas_version} 구성입니다. 포함된 LICENSE.txt에 "
                 "OpenBLAS(BSD-3-Clause), LAPACK(BSD-3-Clause-Open-MPI), GCC 런타임과 예외 3.1의 원문이 있습니다. "
                 "DLL 내부에 winpthreads 관련 문자열이 있으나 해당 고지에서 별도 조건을 확인할 수 없습니다. "
                 "배포자는 해당 구성의 귀속·고지 조건과 컴파일러 런타임 예외의 실제 적용 여부를 확인해야 합니다.",
                 "BSD-3-Clause AND BSD-3-Clause-Open-MPI AND (GPL-3.0-or-later WITH GCC-exception-3.1)",
                 blas_version, [numpy["url"], f"https://pypi.org/project/numpy/{numpy['version']}/",
                                "https://github.com/OpenMathLib/OpenBLAS/", "https://www.gnu.org/licenses/gcc-exception-3.1.html"],
                 {"numpy"}, [license_path, config, dll], [license_path], winpthreads="REVIEW")

    runtimes = {}
    for path in sorted(k for k in data if VC.fullmatch(PurePosixPath(k).name)):
        # 공급된 PE 버전 리소스의 FileVersion 문자열만 읽는다. DLL 로딩 금지.
        version = one(set(re.findall(r"FileVersion\0+(\d+\.\d+\.\d+\.\d+)\0", data[path].decode("utf-16-le", "ignore"))))
        runtimes[path] = dict(version=version, **native[path])
    require(len(runtimes) == 4 and {sources[item["source"]]["name"] for item in runtimes.values()} ==
            {"CPython", "numpy", "pandas"}, "VC++ 런타임")
    vc = entry("msvc", "Microsoft Visual C++ Runtime 별도 재배포 조건",
               "Python과 수치·표 처리 라이브러리에 동봉된 VC++ DLL에는 Microsoft의 별도 재배포 조건이 적용됩니다. "
               "ArkFlow의 Apache License 2.0 적용 범위에서 제외합니다. 아래 링크는 재배포 지침이며 "
               "이 안내 자체가 재배포 권한을 부여하지 않습니다. 배포자는 사용 약관과 허용 파일 목록을 확인해야 합니다.",
               "LicenseRef-Microsoft-Visual-Cpp-Runtime", ", ".join(sorted({d["version"] for d in runtimes.values()})),
               ["https://learn.microsoft.com/en-us/cpp/windows/redistributing-visual-cpp-files?view=msvc-170",
                "https://learn.microsoft.com/en-us/visualstudio/releases/2022/redistribution"],
               {"CPython", "numpy", "pandas"}, runtimes, [], runtime_files=runtimes,
               notice_type="redistribution_advisory")
    return [vc, cert, blas]


def sites_valid(origin, urls):
    return all(s["version"] and s["url"].startswith("https://") for s in origin.values()) and all(
        u.startswith("https://") for u in urls)
