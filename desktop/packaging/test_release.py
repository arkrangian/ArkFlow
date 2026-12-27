"""PKG-01. 설치기를 실행하지 않고 RC 허용 목록과 바이너리 자원 검사를 시험한다."""
from pathlib import Path
import runpy
import struct
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import release
import product


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        self.suppliers = {"Velopack.dll", "notices/velopack/LICENSE"}
        self.names = release.APPLICATION | release.REQUIRED | self.suppliers | {
            "runtime/python.exe", "server/api/routes.py", "server/analysis.lock.json",
            "wwwroot/assets/workbench.js", "wwwroot/assets/font.woff2",
        }

    def test_PKG_01_release_stamp(self):
        version = product.PRODUCT_VERSION
        self.assertEqual(release.pack.FULL, f"ArkFlow-{version}-full.nupkg")
        self.assertEqual(release.SETUP_NAME, f"ArkFlow-Setup-v{version}-win-x64.exe")
        self.assertEqual(release.pack.QA, product.RELEASE_ROOT)
        release.pack.release_paths()
        for item in ["1.0", "v1.0.0", "1.0.0-rc", "1.0.00", "1.0.65535", "1.0.0/../", "", 1]:
            with self.subTest(value=item), self.assertRaises(ValueError):
                product.product_version({"version": item})

    def test_PKG_01_allowlist_rejects_unknown_and_private_files(self):
        release.check_names(self.names, self.suppliers)
        for path in ("extra.txt", "workspace/project.db", "runtime/config.pfx", "server/acceptance.py",
                     "server/tests/fixture.py", "server/tools/report.py", "server/db.sqlite3",
                     "runtime/bootstrap.json", "ArkFlow.pdb", "wwwroot/diagnostic.js",
                     "wwwroot/assets/source.js.map", "wwwroot/assets/bad.exe", "runtime/tools.dat"):
            with self.subTest(path=path), self.assertRaises(ValueError):
                release.check_names(self.names | {path}, self.suppliers)

    def test_PKG_01_mandatory_notices_and_host(self):
        for path in self.suppliers | release.REQUIRED | release.APPLICATION:
            with self.subTest(path=path), self.assertRaisesRegex(ValueError, "누락"):
                release.check_names(self.names - {path}, self.suppliers)

    def test_PKG_01_duplicates_and_unsafe_paths(self):
        for path in ("ARKFLOW.EXE", "runtime/./x", "runtime/../x", "runtime/dir /file",
                     "runtime//file", "runtime/x:stream", "runtime/a\\b"):
            with self.subTest(path=path), self.assertRaises(ValueError):
                release.check_names(self.names | {path}, self.suppliers)

    def test_PKG_02_detects_identical_bytes_reinstalled(self):
        script = product.ROOT / "desktop/qa/m5/check_install.py"
        inspect = runpy.run_path(str(script))["tree_hashes"]
        with tempfile.TemporaryDirectory(dir=product.RELEASE_ROOT) as folder:
            base = Path(folder)
            original, other = base / "sample.bin", base / "other.bin"
            original.write_bytes(b"sample")
            initial, reused, replaced = {}, {}, {}
            before = inspect(base, initial)
            self.assertEqual(inspect(base, reused), before)
            self.assertEqual(initial, reused)
            other.write_bytes(original.read_bytes())
            other.replace(original)
            self.assertEqual(inspect(base, replaced), before)
            self.assertNotEqual(initial[original.name][1], replaced[original.name][1])

    def test_PKG_01_embedded_resource_integrity(self):
        product.RELEASE_ROOT.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=product.RELEASE_ROOT) as folder:
            path = Path(folder) / "image.png"
            raw = b"PNG" + bytes(5000) + b"x"
            path.write_bytes(raw)
            packed = struct.pack("<I", len(raw)) + raw
            release.check_resource(packed, path)
            for data in (packed[:-1], packed[:-1] + b"y", packed + packed, raw, bytes(4) + raw):
                with self.assertRaises(ValueError):
                    release.check_resource(data, path)


if __name__ == "__main__":
    unittest.main()
