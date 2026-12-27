"""API-05와 BUD-01의 이전 릴리스 대비 허용 변경만 검사한다."""
from collections import Counter
import hashlib
import json
import unittest

from server.domain.harness.budget import RULES
from server.tools.openapi import contract


class RelayContractTests(unittest.TestCase):
    def test_bud_01_output_types_and_tracking_are_explicit(self):
        for sentence in (".csv/.tsv는 DataFrame·str·bytes", ".xlsx는 DataFrame·Workbook",
                         ".json은 dict·list·str·bytes", "list/dict를 .csv에 직접 전달 금지",
                         "저장 후 자동 등록", 'for item in arkflow.track(items, desc="작업명"):'):
            self.assertIn(sentence, RULES)

    def test_api_05_only_optional_stream_and_version_changed(self):
        doc = contract()
        self.assertEqual(doc["info"].pop("version"), "1.2.2")
        self.assertEqual(len(doc["components"]["schemas"]), 97)
        self.assertEqual(Counter(op["x-boundary"] for path in doc["paths"].values()
                                 for op in path.values()), dict(W=36, B=9, N=7))
        params = doc["paths"]["/api/v1/executions/{e}/log"]["get"]["parameters"]
        stream, = [param for param in params if param["name"] == "stream"]
        self.assertEqual(stream, dict(name="stream", **{"in": "query"}, required=False,
                                      schema=dict(type="string", enum=["stdout", "stderr"],
                                                  default="stdout", title="Stream")))
        # v1.2.0 전체 계약도 버전 외에는 바뀌지 않는다.
        current = json.dumps(doc, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode()
        self.assertEqual(hashlib.sha256(current).hexdigest(),
                         "6ab719d52c46b59ea79daecc85403569ce9bccf47d5ddc29c6fff2a3c96b81fc")
        params.remove(stream)
        # v1.1.4 원본에서 info.version만 뺀 정규 JSON의 고정값이다.
        encoded = json.dumps(doc, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode()
        self.assertEqual(hashlib.sha256(encoded).hexdigest(),
                         "1cda319676420a230a0339a00aca4342bfbff3fae3eca24532cc02fff422b1ff")
