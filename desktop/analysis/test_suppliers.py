"""AUD-01. 공급물 8개 조립 후 별도 실행하는 분석팩 원장 통합 시험."""
from copy import deepcopy
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "server/tools"))
import analysis_audit as audit
import supplier_evidence


class EvidenceTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.inventory = json.loads((audit.PACK / "manifest.json").read_bytes())
        cls.ledger = json.loads(audit.AUDIT.read_bytes())
        cls.args = (audit.PACK, cls.inventory["sources"], cls.inventory["files"], cls.ledger["native"])
        cls.originals = supplier_evidence.read_evidence(*cls.args)
        with patch.object(supplier_evidence, "read_evidence", return_value=cls.originals):
            cls.expected = supplier_evidence.reviews(*cls.args)

    def test_aud01_match_pins_and_raw_notices(self):
        result = audit.verify_pack(audit.PACK)
        self.assertEqual(result["environment_sha256"], "091c833348c6a9c05b0809ba7e96ea90eb98fa7454ea84c934a536e6911d2075")
        self.assertEqual((result["native"], result["notices"], result["suppliers"]), (127, 88, 8))
        self.assertEqual((result["external_review"], result["documented"]), (3, 3))
        self.assertEqual(len(self.inventory["files"]), 5690)
        by_id = {r["id"]: r for r in self.ledger["reviews"]}
        self.assertEqual(by_id["certifi"]["compared_files"], 8)
        self.assertEqual(by_id["certifi"]["version"], "2026.10.23")
        self.assertEqual(by_id["openblas"]["winpthreads"], "REVIEW")
        self.assertEqual(len(by_id["msvc"]["runtime_files"]), 4)

    def test_aud01_review_missing_or_forged(self):
        for pos, review in enumerate(self.ledger["reviews"]):
            for field in review:
                with self.subTest(item=review["id"], field=field):
                    tampered = deepcopy(self.ledger["reviews"])
                    del tampered[pos][field]
                    with self.assertRaises(ValueError):
                        audit.verify_reviews(tampered, self.expected)
            for field, value in (("status", "PASS"), ("sources", ["https://invalid.example/"]),
                                 ("summary_sha256", "0" * 64), ("notices", {"LICENSE": "0" * 64})):
                tampered = deepcopy(self.ledger["reviews"])
                tampered[pos][field] = value
                with self.assertRaises(ValueError):
                    audit.verify_reviews(tampered, self.expected)

    def test_aud01_content_changed(self):
        for target, changed in (("certifi/LICENSE", b"MIT"), ("certifi/core.py", b""),
                                ("vendor.txt", b"certifi==0.0"), ("numpy/__config__.py", b""),
                                ("vcruntime140.dll", b"")):
            key, = (k for k in self.originals if k.endswith(target) and ".dist-info/" not in k)
            with self.subTest(target=target), patch.object(supplier_evidence, "read_evidence",
                                                         return_value={**self.originals, key: changed}):
                with self.assertRaises(ValueError):
                    supplier_evidence.reviews(*self.args)
        license_path, = (p for p in self.originals if "numpy-" in p and p.endswith(".dist-info/licenses/LICENSE.txt"))
        broken = self.originals[license_path].replace(b"GCC-exception-3.1", b"")
        with patch.object(supplier_evidence, "read_evidence", return_value={**self.originals, license_path: broken}):
            with self.assertRaises(ValueError):
                supplier_evidence.reviews(*self.args)

    def test_aud01_dll_wrong_supplier(self):
        altered = deepcopy(self.ledger["native"])
        altered["vcruntime140.dll"]["source"] = "other.whl"
        with self.assertRaises(ValueError):
            supplier_evidence.read_evidence(*self.args[:3], altered)


if __name__ == "__main__":
    unittest.main()
