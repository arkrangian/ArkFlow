"""M1-B. 별도 프로세스에서 인증·중복 소비·승인 대기까지 실제 HTTP로 검증한다."""
import base64
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import patch
from uuid import uuid4

from server.tests.test_protocol import Engine


def fixture_server(root):
    return subprocess.Popen([sys.executable, "-I", "-B", "-m", "server.tests.test_gates",
                             "--data-root", str(root)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE)


class ExecutionApi(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with patch("server.tests.test_protocol.launch", fixture_server):
            cls.engine = Engine()
        cls.addClassCleanup(cls.engine.close)

    def setUp(self):
        self.call = self.engine.call
        p = self.call("/projects", "POST", {"name": str(uuid4())}, status=201)["id"]
        self.project = p
        self.c = self.call(f"/projects/{p}/conversations", "POST", status=201)["conversation_id"]
        version = self.call(f"/projects/{p}/data?path=")["entry_version"]
        self.scope = f"/conversations/{self.c}/scope"
        self.body = dict(expected_generation=1, skill_id=None, targets=[
            dict(kind="folder", path="", entry_version=version)])
        self.key = str(uuid4())
        self.call(self.scope, "PUT", self.body, key=self.key)
        self.path = f"/conversations/{self.c}/fixture"
        self.r = "/proposals/" + self.host(self.path)["proposal_id"]
        self.epoch = dict(generation=2)
        pack = Path(__file__).parents[1] / "analysis.lock.json"
        self.prepare = dict(self.epoch, environment_sha256=json.loads(pack.read_bytes())["environment_sha256"])

    def host(self, path, body=None, **kw):
        return self.call(path, "POST", body, auth="host", origin=None, **kw)

    def test_iso_01_web_rejects_native_operations(self):
        self.assertEqual("pending_approval", self.call(self.r)["state"])
        for path in (self.path, self.r + "/prepare", self.r + "/consume", f"/executions/{uuid4()}/finish"):
            self.call(path, "POST", {}, status=403)
            self.call(path, "POST", {}, origin=None, status=401)
        self.call(self.r + "/reject", "POST", self.epoch, status=204)
        self.host(self.r + "/prepare", self.prepare, status=409)

    def test_inp_01_revoked_scope_invalidates_idempotency_cache(self):
        key = str(uuid4())
        self.host(self.r + "/prepare", self.prepare, key=key)
        self.call(self.scope, "PUT", dict(self.body, expected_generation=2, targets=[]))
        self.host(self.r + "/prepare", self.prepare, key=key, status=409)
        self.call(self.scope, "PUT", self.body, key=self.key, status=409)
        self.assertEqual(0, self.call("/storage")["reserved_bytes"])
        self.call("/conversations/" + self.c, "DELETE", dict(generation=3), status=204)

    def test_iso_01_consume_never_replays_first_receipt(self):
        reply = self.host(self.r + "/prepare", self.prepare)
        raw = base64.b64decode(reply["plan_bytes_base64"], validate=True)
        self.assertEqual(reply["plan_sha256"], hashlib.sha256(raw).hexdigest())
        plan = json.loads(raw)
        eid = plan["execution_id"]
        payload = dict(self.epoch, execution_id=eid, plan_sha256=reply["plan_sha256"])
        path = f"/executions/{eid}"
        self.host(self.r + "/consume", dict(payload, plan_sha256="a" * 64), status=409)
        key = str(uuid4())
        self.assertTrue(self.host(self.r + "/consume", payload, key=key)["first_consume"])
        self.assertFalse(self.host(self.r + "/consume", payload, key=key)["first_consume"])
        self.assertFalse(self.host(self.r + "/consume", payload)["first_consume"])
        self.assertEqual("running", self.call(path)["state"])
        sample = (("X-ArkFlow-Job", "900,12.3456,4194304"),)
        self.assertEqual(0, self.call(path, more=sample)["peak_memory_bytes"])
        self.call(path, auth="host", origin=None, more=sample)
        self.assertEqual(4194304, self.call(path)["peak_memory_bytes"])
        self.call(path + "/stop", "POST", status=202)
        stat = dict(total_bytes=0, head_bytes=0, tail_bytes=0, stored_bytes=0,
                    disk_error=False, drain_incomplete=False)
        finish = dict(state="stopped", exit_code=None, outputs=[],
                      log_stats={"stdout": stat, "stderr": stat},
                      relay_excerpt=dict(stdout="", stderr="", stdout_omitted_bytes=0, stderr_omitted_bytes=0))
        result = self.host(path + "/finish", finish)
        self.assertEqual("stopped", result["state"])
        self.assertNotIn("relay_excerpt", result["report"])
        self.assertEqual(result, self.host(path + "/finish", finish))
        self.assertEqual(0, self.call("/storage")["reserved_bytes"])


if __name__ == "__main__":
    from fastapi import APIRouter, Request
    from server.__main__ import main

    router = APIRouter()

    @router.post("/conversations/{c}/fixture", operation_id="fixtureProposal", openapi_extra={"x-boundary": "N"})
    def create(c: str, request: Request):
        return request.app.state.executions.propose(c, 2, ["src_01"], "print(1)\n", "합성 입력 확인")

    raise SystemExit(main(router))
