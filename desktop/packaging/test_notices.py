"""PKG-01 / AUD-01. 격리한 합성 원장으로 게시와 패키징의 고지 경계를 검증한다."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from zipfile import ZipFile

sys.path.insert(0, str(Path(__file__).resolve().parent))
import release
from release import pack, verify


class NoticeTests(unittest.TestCase):
    def setUp(self):
        pack.RELEASE_ROOT.mkdir(parents=True, exist_ok=True)
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory(dir=pack.RELEASE_ROOT)))
        self.out = self.root / "publish"
        self.evidence = self.root / "evidence"
        self.web = self.out / "wwwroot"
        self.native = self.out / "notices/arkflow"
        self.ledger = self.out / "notices/components.json"
        self.enterContext(patch.multiple(pack, ROOT=self.root, PUBLISH=self.out, EVIDENCE=self.evidence))
        self.enterContext(patch.multiple(verify, OUT=self.out, RUNTIME=self.out / "runtime", EVIDENCE=self.evidence))
        self.audit = self.enterContext(patch.object(pack.subprocess, "run"))
        # 실제 공급물은 별도 감사한다. 합성 고지의 줄바꿈까지 일치해야 한다.
        sources = {name: (name + "\r\n합성 고지\n").encode() for name in pack.WEB_NOTICES}
        for name in pack.PRODUCT_NOTICES:
            (self.root / name).write_bytes(sources[name + ".txt"])
        for folder in (self.root / "client/public", self.root / "client/dist", self.web):
            folder.mkdir(parents=True)
            for name, data in sources.items():
                (folder / name).write_bytes(data)
            (folder / pack.NPM_NOTICE).write_bytes(b"npm\n")
        self.evidence.mkdir()
        self.web_hashes = {name: pack.digest(self.web / name) for name in sources}
        (self.evidence / "web-notices.json").write_text(json.dumps({"files": self.web_hashes}))
        summary = {"forbidden": 0, "unknown": 0, "mismatches": 0, "notices_sha256": pack.digest(self.web / pack.NPM_NOTICE)}
        (self.evidence / "client-licenses.json").write_text(json.dumps({"summary": summary}))
        cli = self.root / "fixture.zip"
        member = "vendor/THIRD_PARTY_NOTICES.md"
        with ZipFile(cli, "w") as archive:
            archive.writestr(member, b"fixture")
        source = self.root / "fixture.txt"
        source.write_bytes(b"fixture")
        self.enterContext(patch.object(pack, "package", return_value=cli))
        self.enterContext(patch.dict(pack.VPK, {"sha256": pack.digest(cli), "members": {member: pack.digest(source)}}))
        (self.out / "notices/velopack").mkdir(parents=True)
        for name in ("runtime/components.json", "analysis-pack/manifest.json",
                     "notices/analysis/analysis-suppliers.json"):
            (self.out / name).parent.mkdir(parents=True)
            (self.out / name).write_text("{}")
        self.bundle = {"host": [], "analysis": {
            "ledger_sha256": pack.digest(self.out / "notices/analysis/analysis-suppliers.json"),
            "environment_sha256": pack.digest(self.out / "analysis-pack/manifest.json"),
        }}
        verify.release_notices(pack, self.bundle)

    def verify_release(self):
        return release.check_notices(self.bundle, pack.files_at(self.out))

    def test_PKG_01_native_and_web_sources_and_ledger(self):
        required = self.verify_release()
        self.audit.assert_called_with([sys.executable, "-I", "-B", self.root / "desktop/analysis/notices.py",
                                       "--check"], cwd=self.root, check=True)
        names = {"notices/arkflow/LICENSE", "notices/arkflow/NOTICE",
                 "wwwroot/LICENSE.txt", "wwwroot/NOTICE.txt", "wwwroot/SERVER-NOTICES.txt",
                 "wwwroot/ANALYSIS-NOTICES.txt", "wwwroot/DESKTOP-NOTICES.txt", "wwwroot/THIRD-PARTY-NOTICES.txt"}
        self.assertTrue(names <= required)
        self.assertTrue(names <= release.REQUIRED)
        for name in pack.PRODUCT_NOTICES:
            self.assertEqual((self.native / name).read_bytes(), (self.root / name).read_bytes())
        ledger = json.loads(self.ledger.read_bytes())
        ledger["files"].pop("notices/arkflow/LICENSE")
        self.ledger.write_text(json.dumps(ledger))
        with self.assertRaisesRegex(ValueError, "고지 원장"):
            self.verify_release()

    def test_AUD_01_body_mismatch_prevents_packaging(self):
        ledger = self.evidence / "client-licenses.json"
        data = json.loads(ledger.read_bytes())
        data["summary"]["mismatches"] = 1
        ledger.write_text(json.dumps(data))
        with self.assertRaisesRegex(ValueError, "작업대 고지"):
            pack.product_notices(self.out, self.evidence)

    def test_AUD_01_modified_web_assets_even_when_published_together(self):
        layers = (self.root / "client/public", self.root / "client/dist", self.web)
        for name in pack.WEB_NOTICES | {pack.NPM_NOTICE}:
            for folder in layers:
                with self.subTest(file=name, folder=folder.name):
                    original = (folder / name).read_bytes()
                    (folder / name).write_bytes(b"changed")
                    with self.assertRaisesRegex(ValueError, "SHA-256"):
                        self.verify_release()
                    (folder / name).write_bytes(original)
        for folder in layers:
            (folder / "SERVER-NOTICES.txt").write_bytes(b"same")
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            self.verify_release()

    def test_AUD_01_modified_product_notice_never_replaced(self):
        path = self.native / "NOTICE"
        path.write_bytes(b"stale")
        with self.assertRaisesRegex(ValueError, "자체 고지"):
            verify.release_notices(pack, self.bundle)
        self.assertEqual(path.read_bytes(), b"stale")
        path.unlink()
        with self.assertRaisesRegex(ValueError, "고지 원문"):
            self.verify_release()

    def test_AUD_01_source_change_or_incomplete_inventory(self):
        source = self.root / "LICENSE"
        source.write_bytes(source.read_bytes().replace(b"\r\n", b"\n"))
        with self.assertRaisesRegex(ValueError, "웹 고지 원본"):
            self.verify_release()
        self.web_hashes.pop("DESKTOP-NOTICES.txt")
        (self.evidence / "web-notices.json").write_text(json.dumps({"files": self.web_hashes}))
        with self.assertRaisesRegex(ValueError, "웹 고지 목록"):
            self.verify_release()

    def test_AUD_01_supplier_check_must_succeed(self):
        self.audit.side_effect = subprocess.CalledProcessError(1, ["--check"])
        with self.assertRaises(subprocess.CalledProcessError):
            self.verify_release()


if __name__ == "__main__":
    unittest.main()
