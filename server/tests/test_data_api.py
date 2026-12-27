"""API-04. 합성 프로필의 실제 기동·웹/호스트 요청으로 저장소 수명주기를 점검한다."""

import hashlib
from pathlib import Path
import unittest
from uuid import uuid4

from server.tests.test_protocol import Engine


NATIVE = {"origin": None, "auth": "host"}


class StorageApiTests(unittest.TestCase):
    def test_api_04_directory_import_preview_cancel_and_cleanup(self):
        server = Engine()
        self.addCleanup(server.close)
        call = server.call
        project = call("/projects", "POST", {"name": "Sample"}, status=201)["id"]
        base = f"/projects/{project}"
        entries = base + "/data"
        data = b"a,b\n1,2\n"
        version = call(entries + "?path=")["entry_version"]
        payload = {"target": "", "target_version": version,
                   "entries": [{"path": "sample.csv", "kind": "file", "size_bytes": len(data)}]}
        call(base + "/imports", "POST", payload, status=403)
        job = call(base + "/imports", "POST", payload, status=201, **NATIVE)["import_id"]
        path = f"/imports/{job}"
        stage = Path(server.profile.name) / "Workspace" / "projects" / project / ".internal" / "staging"
        (stage / job / "sample.csv").write_bytes(data)
        self.assertEqual(call(path)["done_bytes"], len(data))
        result = {"cancelled": False, "items": [{"path": "sample.csv", "sha256": hashlib.sha256(data).hexdigest()}]}
        call(path + "/finish", "POST", result, status=403)
        key = str(uuid4())
        accepted = call(path + "/finish", "POST", result, key=key, **NATIVE)
        self.assertEqual(accepted["state"], "completed")
        self.assertEqual(call(path + "/finish", "POST", result, key=key, **NATIVE), accepted)
        listing = call(entries + "?path=")
        item = next(item for item in listing["items"] if item["kind"] == "file")
        preview = call(entries + "/preview?path=sample.csv&entry_version=" + item["entry_version"])
        self.assertEqual(preview["rows"], [["1", "2"]])
        call(base + "/imports", "POST", payload, status=409, **NATIVE)
        payload["target_version"] = listing["entry_version"]
        key = call(base + "/imports", "POST", payload, status=201, **NATIVE)["import_id"]
        path = f"/imports/{key}"
        self.assertEqual(call(path + "/cancel", "POST", status=202)["state"], "cancelling")
        self.assertEqual(call(path, **NATIVE)["state"], "cancelling")
        self.assertEqual(call(path + "/finish", "POST", {"cancelled": True, "items": []},
                              **NATIVE)["state"], "cancelled")
        cleanup = call("/storage/cleanup", "POST", {"project_id": project, "kind": "staging"})
        self.assertEqual(cleanup["usage"]["reserved_bytes"], 0)
        self.assertEqual(cleanup["skipped"], [])
        created = call(entries + "/folders", "POST", {"parent": "", "name": "A"}, status=201)
        renamed = call(entries + "/entry", "PATCH",
                       {"path": "A", "entry_version": created["entry_version"], "name": "B"})
        self.assertEqual(renamed["path"], "B")
        call(entries + "/entry", "DELETE",
             {"path": "B", "entry_version": renamed["entry_version"], "recursive": False}, status=204)
        call(entries + "/folders", "POST", {"parent": "..", "name": "A"}, status=422)

    def test_api_04_quota_boundaries_and_access(self):
        server = Engine()
        self.addCleanup(server.close)
        call = server.call
        project = call("/projects", "POST", {"name": "Sample"}, status=201)["id"]
        base = f"/projects/{project}"
        version = call(base + "/data?path=")["entry_version"]
        usage = call("/storage", **NATIVE)
        lower = {"expected_version": usage["version"], "limit_bytes": usage["used_bytes"] - 1}
        call("/storage", "PUT", lower, status=403, **NATIVE)
        call("/storage", "PUT", lower, status=409)
        for warning in (80, 90):
            usage = call("/storage", "PUT", {"expected_version": usage["version"],
                                             "limit_bytes": usage["used_bytes"] * 100 // warning})
            self.assertEqual(usage["warning"], warning)
        payload = {"target": "", "target_version": version,
                   "entries": [{"path": "sample.csv", "kind": "file", "size_bytes": usage["limit_bytes"]}]}
        blocked = call(base + "/imports", "POST", payload, status=507, **NATIVE)
        self.assertEqual(blocked["error"]["code"], "QUOTA_EXCEEDED")
        self.assertEqual(call("/storage")["reserved_bytes"], 0)
        self.assertEqual(call(base + "/data?path=")["entry_version"], version)
