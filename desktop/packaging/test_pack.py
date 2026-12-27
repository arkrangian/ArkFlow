"""설치 없이 M1-C 게시본의 임시 복사본으로 설치 대조기를 시험한다."""
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
from unittest.mock import patch
from zipfile import ZipFile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "qa/m1c"))
from check_install import inspect_install, pack


class PayloadTests(unittest.TestCase):
    def setUp(self):
        # 읽기 전용 기준 패키지 회귀를 유지한다. 복사본은 새 시험 폴더 안에서만 만든다.
        fixture = pack.ROOT / "sandbox/m1c"
        pack.QA.mkdir(parents=True, exist_ok=True)
        self.enterContext(patch.multiple(pack, PUBLISH=fixture / "publish", EVIDENCE=fixture / "evidence",
                                         PAYLOAD=fixture / "payload", PRODUCT_VERSION="1.0.0",
                                         FULL="ArkFlow-1.0.0-full.nupkg"))

    def test_install_comparison(self):
        pack.compare(pack.publish_files(), pack.files_at(pack.PUBLISH), "게시본")
        with tempfile.TemporaryDirectory(dir=pack.QA) as scratch:
            root = Path(scratch)
            shutil.copytree(pack.PUBLISH, root / "current")
            with ZipFile(pack.PAYLOAD / pack.FULL) as archive:
                for name, member in (("ArkFlow.exe", "ArkFlow_ExecutionStub.exe"),
                                     ("Update.exe", "Squirrel.exe"),
                                     ("current/sq.version", "sq.version")):
                    (root / name).write_bytes(archive.read("lib/app/" + member))

            self.assertEqual(inspect_install(root)["status"], "PASS")
            for name in ("ArkFlow.exe", "Update.exe", "current/sq.version",
                         "current/ArkFlow.exe", "current/notices/velopack/LICENSE"):
                with self.subTest(file=name):
                    path = root / name
                    original = path.read_bytes()
                    path.write_bytes(b"x")
                    with self.assertRaisesRegex(ValueError, "SHA-256"):
                        inspect_install(root)
                    path.write_bytes(original)

            extra = root / "current/extra.txt"
            extra.touch()
            with self.assertRaisesRegex(ValueError, "미등록"):
                inspect_install(root)
            extra.unlink()
            (root / "current/runtime/python.exe").unlink()
            with self.assertRaisesRegex(ValueError, "누락"):
                inspect_install(root)

    def test_embedded_package(self):
        with tempfile.TemporaryDirectory(dir=pack.QA) as scratch:
            sample = Path(scratch) / "sample.bin"
            shutil.copyfile(pack.PAYLOAD / pack.SETUP, sample)
            with sample.open("r+b") as stream:
                stream.seek(-1, 2)
                value = stream.read(1)[0]
                stream.seek(-1, 2)
                stream.write(bytes([value ^ 1]))
            with self.assertRaisesRegex(ValueError, "내장 패키지"):
                pack.verify_bundle(sample, pack.PAYLOAD / pack.FULL)


if __name__ == "__main__":
    unittest.main()
