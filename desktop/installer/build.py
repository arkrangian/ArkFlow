"""고정된 Velopack 패키지를 사용자 데이터와 분리해 실행하는 x64 설치 진입점."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
HOST = HERE.parent / "src/ArkFlow.Desktop"
sys.path.insert(0, str(HERE.parent / "packaging"))
from product import PRODUCT_VERSION, RELEASE_ROOT, SETUP_NAME, verify_file_version

BASE = RELEASE_ROOT
NAME = SETUP_NAME


def checksum(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def draw_brand(path):
    renderer = Path(os.environ["WINDIR"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"
    subprocess.run([renderer, "-NoProfile", "-STA", "-File", HERE / "brand.ps1", "-Target", path],
                   check=True, cwd=HERE)
    data = path.read_bytes()
    if (data[:8] != b"\x89PNG\r\n\x1a\n" or int.from_bytes(data[16:20], "big") != 1016
            or int.from_bytes(data[20:24], "big") != 284):
        raise ValueError("설치 스플래시 이미지가 올바르지 않습니다.")


def main(base=BASE, *, brand=False):
    if not base.resolve().is_relative_to(RELEASE_ROOT) or base.resolve() != base:
        raise ValueError("설치기 게시 위치를 확인하세요.")
    out = base / "dist"
    payload = base / "payload/ArkFlow-Setup.bin"
    setup = out / NAME
    report = base / "evidence/velopack.json"
    ledger = json.loads(report.read_bytes())
    expected = checksum(payload)
    if expected != ledger["sha256"][payload.name]:
        raise ValueError("설치기 해시가 다릅니다.")
    compiler = Path(os.environ["WINDIR"]) / "Microsoft.NET/Framework64/v4.0.30319/csc.exe"
    out.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=base) as temp:
        stamp = Path(temp) / "Stamp.cs"
        stamp.write_text('internal static class Stamp { public const string Version = "' +
                         PRODUCT_VERSION + '"; public const string Hash = "' +
                         expected.upper() + '"; public const long Offset = ' +
                         str(ledger["embedded_offset"]) + '; }', encoding="ascii")
        extras = []
        if brand:
            image = base / "evidence/installer-brand.png"
            draw_brand(image)
            wpf = compiler.parent / "WPF"
            extras = ["/define:BRAND_SPLASH", "/resource:" + str(image) + ",Brand",
                      "/r:" + str(wpf / "WindowsBase.dll"), "/r:" + str(wpf / "PresentationCore.dll"),
                      "/r:" + str(wpf / "PresentationFramework.dll"), "/r:System.Xaml.dll",
                      HERE / "ReleaseSplash.cs"]
            ledger["brand"] = dict(file=image.name, sha256=checksum(image), pixels=[1016, 284])
        compiled = Path(temp) / NAME
        subprocess.run([compiler, "/nologo", "/target:winexe", "/platform:x64", "/codepage:65001",
                        "/optimize+", "/debug-", "/r:System.IO.Compression.dll",
                        "/r:System.Windows.Forms.dll", "/r:System.Drawing.dll",
                        "/win32manifest:" + str(HOST / "app.manifest"),
                        "/resource:" + str(payload) + ",Payload", "/out:" + str(compiled),
                        *extras, HERE / "Launcher.cs", HERE / "ShellLinks.cs", HOST / "Deployment.cs", stamp],
                       check=True)
        verify_file_version(compiled)
        compiled.replace(setup)
    digest = checksum(setup)
    if brand:
        ledger["installer"] = dict(file=NAME, bytes=setup.stat().st_size, sha256=digest,
                                   code_signing="REVIEW")
        report.write_text(json.dumps(ledger, ensure_ascii=False, indent=2) + "\n", encoding="utf8")
    (out / "SHA256SUMS.txt").write_text(f"{digest}  {NAME}\n", encoding="ascii")
    print(NAME, setup.stat().st_size, digest)


if __name__ == "__main__":
    main()
