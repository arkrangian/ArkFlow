"""API-03. 실제 서버 경계에서 문서·표·세대·이력을 검증한다."""

from concurrent.futures import ThreadPoolExecutor
import unittest
from uuid import uuid4

from .test_documents import body
from .test_protocol import Engine
from .test_tables import definition


class DocumentContractTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.engine = Engine()
        cls.addClassCleanup(cls.engine.close)

    def setUp(self):
        self.call = self.engine.call
        self.base = "/projects/" + self.call("/projects", "POST", {"name": str(uuid4())}, status=201)["id"]
        doc = self.call(self.base + "/documents", "POST", {"kind": "sheet", "name": "자료"}, status=201)
        self.d = "/documents/" + doc["id"]
        self.request = dict(body=body(), tables=[definition("A1:A2")], expected_version=1, removed_table_ids=[])

    def test_api_03_create_lookup_move_and_paginated_history(self):
        payload = self.request
        payload["tables"].append({**definition("B1:B2"), "client_key": "second", "name": "별도"})
        saved = self.call(self.d + "/content", "PUT", payload)
        self.assertEqual([t["client_key"] for t in saved["tables"]], ["draft", "second"])
        table = self.call(self.d)["tables"][0]
        self.assertNotIn("client_key", table)
        self.assertEqual(table["spec"], {})
        value = self.call("/tables/" + table["id"])
        self.assertEqual(value["table"], table)
        self.assertEqual(value["result"]["records"][0]["cells"][0]["value"], 3)
        path = self.base + "/tables?limit=1&document_id=" + saved["id"]
        cursor = self.call(path)["next_cursor"]
        self.assertEqual(len(self.call(path + "&cursor=" + cursor)["items"]), 1)
        self.call(self.d, "PATCH", {"expected_version": 2, "name": "수정"})
        self.call(path + "&cursor=" + cursor, status=409)
        page = self.call(self.d + "/revisions?limit=1")
        self.assertEqual(page["items"][0]["version"], 3)
        rest = self.call(self.d + "/revisions?cursor=" + page["next_cursor"])
        self.assertEqual([item["version"] for item in rest["items"]], [2, 1])
        self.assertEqual(self.call(self.d + "/restore", "POST", {"version": 1, "expected_version": 3})["tables"], [])
        self.call("/tables/" + table["id"], status=404)

    def test_api_03_concurrent_put_conflict_and_idempotency(self):
        def save(v):
            try:
                return self.call(self.d + "/content", "PUT", {**self.request, "body": body(v)})["version"]
            except AssertionError as error:
                self.assertIn("got 409", str(error))
                self.assertIn("VERSION_CONFLICT", str(error))
                return 409

        with ThreadPoolExecutor(2) as pool:
            self.assertCountEqual(list(pool.map(save, [1, 2])), [2, 409])
        self.assertEqual(len(self.call(self.d + "/revisions")["items"]), 2)
        key = str(uuid4())
        change = {"name": "새 시트", "expected_version": 2}
        first = self.call(self.d, "PATCH", change, key=key)
        self.assertEqual(self.call(self.d, "PATCH", change, key=key), first)

    def test_api_03_invalid_spec_and_keys_rollback(self):
        table = self.request["tables"][0]
        for patch in ({"id": str(uuid4())}, {"spec": {"fields": [{"key": "k", "label": "", "scale": 0}]}},
                      {"spec": {"header_depth": 4}}, {"sheet_id": ""}, {"range_a1": "B2:A3"}):
            payload = {**self.request, "tables": [{**table, **patch}]}
            self.call(self.d + "/content", "PUT", payload, status=422)
        self.assertEqual(self.call(self.d)["version"], 1)

    def test_doc_02_memo_scope_invalidated_on_change(self):
        memo = self.call(self.base + "/documents", "POST", {"kind": "memo", "name": "메모"}, status=201)
        cid = self.call(self.base + "/conversations", "POST", status=201)["conversation_id"]
        target = {"kind": "memo", "document_id": memo["id"], "version": 1}
        scope = {"expected_generation": 1, "targets": [target], "skill_id": None}
        path = "/conversations/" + cid + "/scope"
        self.call(path, "PUT", scope)
        self.call("/documents/" + memo["id"] + "/content", "PUT",
                  {"expected_version": 1, "body": {"text": "내용"}, "tables": [], "removed_table_ids": []})
        self.call(path, "PUT", {**scope, "expected_generation": 2}, status=409)
