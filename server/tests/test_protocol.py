"""실제 파이프와 HTTP 소켓을 사용하는 기동·권한·계약 검증."""
import ast
import base64
import hmac
import http.client
import json
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch
from uuid import uuid4

from server.api.boundary import ORIGIN, Session, WriteCache, headers_for
from server.domain.errors import DomainError
from server.tools.openapi import contract


def launch(root):
    return subprocess.Popen([sys.executable, "-I", "-B", "-m", "server", "--data-root", str(root)],
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)


class Engine:
    def __init__(self):
        self.profile = tempfile.TemporaryDirectory(prefix="ArkFlow-M1A-")
        self.child = launch(self.profile.name)
        self.host = secrets.token_urlsafe(32)
        nonce = secrets.token_bytes(32)
        data = {"v": 1, "nonce": base64.urlsafe_b64encode(nonce).decode().rstrip("="),
                "host_token": self.host}
        self.child.stdin.write(json.dumps(data).encode() + b"\n")
        self.child.stdin.flush()
        timer = threading.Timer(12, self.child.kill)
        timer.start()
        try:
            raw = self.child.stdout.readline()
            if not raw:
                raise RuntimeError("기동 실패")
            reply = json.loads(raw)
            if set(reply) != {"v", "ready", "port", "session_token", "proof"} or not reply["ready"]:
                raise RuntimeError("기동 응답 불일치")
            self.port = reply["port"]
            self.web = reply["session_token"]
            proof = hmac.digest(nonce, f"v1|{self.port}|{self.web}".encode(), "sha256").hex()
            if not hmac.compare_digest(proof, reply["proof"]) or self.web == self.host:
                raise RuntimeError("기동 인증 실패")
        except BaseException:
            self.close()
            raise
        finally:
            timer.cancel()

    def close(self, extra=b""):
        try:
            if extra:
                self.child.stdin.write(extra)
            self.child.stdin.close()
            rc = self.child.wait(4)
            if self.child.stdout.read() or self.child.stderr.read():
                raise AssertionError("예상하지 않은 출력")
            return rc
        finally:
            if self.child.poll() is None:
                self.child.kill()
                self.child.wait()
            self.child.stdout.close()
            self.child.stderr.close()
            self.profile.cleanup()

    def call(self, path="/health", method="GET", body=None, key=None, origin=ORIGIN,
             auth="web", more=(), status=200):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            conn.putrequest(method, "/api/v1" + path)
            if origin is not None:
                conn.putheader("Origin", origin)
            if auth:
                value = {"host": self.host, "web": self.web}.get(auth, auth)
                conn.putheader("Authorization", "Bearer " + value)
            for name, value in more:
                conn.putheader(name, value)
            if body is not None:
                if not isinstance(body, bytes):
                    body = json.dumps(body).encode()
                conn.putheader("Content-Type", "application/json")
                conn.putheader("Content-Length", str(len(body)))
                if key is not False:
                    conn.putheader("Idempotency-Key", key or str(uuid4()))
            if method not in {"GET", "OPTIONS"} and body is None:
                conn.putheader("Idempotency-Key", key or str(uuid4()))
            conn.endheaders(body)
            response = conn.getresponse()
            raw = response.read()
            if response.status != status:
                raise AssertionError(f"{path} {method} expected {status}, got {response.status} {raw[:250]!r}")
            if response.getheader("Cache-Control") != "no-store":
                raise AssertionError("캐시 차단 누락")
            allow = response.getheader("Access-Control-Allow-Origin")
            if allow and (allow != ORIGIN or origin != ORIGIN):
                raise AssertionError("출처 경계 오류")
            if response.getheader("Access-Control-Allow-Credentials"):
                raise AssertionError("자격증명 CORS 금지")
            doc = json.loads(raw) if raw else None
            if status >= 400 and set(doc["error"]) != {"code", "request_id", "message", "details"}:
                raise AssertionError("오류 형식 불일치")
            return doc
        finally:
            conn.close()


class ProtocolTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.engine = Engine()
        cls.addClassCleanup(cls.engine.close)

    def test_boot_01_exclusive_port_and_shutdown(self):
        other = Engine()
        try:
            self.assertNotEqual(other.port, self.engine.port)
            with socket.socket() as sock, self.assertRaises(OSError):
                sock.bind(("127.0.0.1", self.engine.port))
            self.assertTrue(other.call()["ready"])
        finally:
            self.assertEqual(other.close(), 0)
        with socket.socket() as sock:
            sock.settimeout(.3)
            self.assertNotEqual(sock.connect_ex(("127.0.0.1", other.port)), 0)

    def test_boot_01_second_line_revokes(self):
        self.assertEqual(Engine().close(b"x\n"), 0)

    def test_boot_01_bad_hello_never_opens_database(self):
        for line in (b"{}\n", b'{"v":1,"v":2}\n', b"x" * 4097, b'{"v":1,"nonce":"a","host_token":"a"}\n'):
            with tempfile.TemporaryDirectory() as root, launch(root) as child:
                out, err = child.communicate(line, timeout=8)
                self.assertNotEqual(child.returncode, 0)
                self.assertEqual(json.loads(out), {"v": 1, "ready": False, "code": "INVALID_HANDSHAKE"})
                self.assertNotIn(b"nonce", err)
                self.assertEqual(list(Path(root).iterdir()), [])

    def test_boot_02_origin_and_cross_token(self):
        call = self.engine.call
        self.assertTrue(call(auth="host", origin=None)["ready"])
        call(auth="web", origin=None, status=401)
        call(auth="host", status=401)
        call("/projects", auth="host", origin=None, status=403)
        call(origin=ORIGIN + ".invalid", status=403)
        call(origin="null", status=403)
        call(auth=None, status=401)
        native = Session(123, "w", "n", threading.Event())
        self.assertEqual(native.authorize("N", None, b"Bearer n"), "N")
        for origin, header in ((ORIGIN, b"Bearer n"), (None, b"Bearer w")):
            with self.assertRaises(DomainError):
                native.authorize("N", origin, header)
        native.revoke()
        with self.assertRaises(DomainError):
            native.authorize("N", None, b"Bearer n")

    def test_boot_02_peer_duplicate_headers_and_redirects(self):
        host = (b"host", b"127.0.0.1:123")
        for peer, pairs in (("127.0.0.2", [host]), ("127.0.0.1", [host, host]),
                            ("127.0.0.1", [(b"host", b"localhost:123")])):
            with self.assertRaises(DomainError):
                headers_for({"client": (peer, 1024), "headers": pairs}, 123)
        for name in ("Origin", "Authorization", "Forwarded", "X-Forwarded-For"):
            self.engine.call(more=[(name, "other")], status=400)
        self.engine.call("/health/", status=404)
        for suffix in ("/docs", "/openapi.json", "/redoc"):
            self.engine.call(suffix, status=404)
            conn = http.client.HTTPConnection("127.0.0.1", self.engine.port, timeout=3)
            conn.request("GET", suffix)
            self.assertEqual(conn.getresponse().status, 404)
            conn.close()

    def test_boot_02_preflight_methods_and_headers(self):
        for path, method, header, status in (
            ("/health", "GET", "Authorization", 204),
            ("/health", "POST", "Authorization", 404),
            ("/projects", "POST", "Content-Type, Idempotency-Key", 204),
            ("/projects", "GET", "X-Other", 403),
            ("/missing", "GET", "Authorization", 404),
        ):
            self.engine.call(path, "OPTIONS", auth=None, status=status,
                             more=[("Access-Control-Request-Method", method),
                                   ("Access-Control-Request-Headers", header)])
        self.engine.call("/health", "OPTIONS", auth=None, origin="https://invalid.example",
                         more=[("Access-Control-Request-Method", "GET")], status=403)

    def test_api_01_contract_and_import_boundaries(self):
        spec = contract()
        from pathlib import Path
        version = json.loads((Path(__file__).resolve().parents[2] / "version.json").read_bytes())["version"]
        self.assertEqual(spec["info"]["version"], version)
        self.assertEqual(self.engine.call()["version"], version)
        self.assertEqual(sum(map(len, spec["paths"].values())), 52)
        boundaries = [op["x-boundary"] for methods in spec["paths"].values() for op in methods.values()]
        self.assertEqual([boundaries.count(role) for role in "WBN"], [36, 9, 7])
        for operations in spec["paths"].values():
            for method, op in operations.items():
                if method != "get":
                    self.assertTrue(any(p["name"] == "Idempotency-Key" and p["required"] for p in op["parameters"]))
                self.assertIn("ErrorResponse", str(op["responses"]["422"]))
        for area, denied in (("api", ("sqlite3",)), ("domain", ("fastapi", "starlette", "sqlite3")),
                             ("storage", ("fastapi", "starlette"))):
            for path in (Path(__file__).parents[1] / area).rglob("*.py"):
                for item in ast.walk(ast.parse(path.read_text(encoding="utf8"))):
                    if isinstance(item, ast.ImportFrom):
                        self.assertNotIn((item.module or "").split(".")[0], denied)
                    if isinstance(item, ast.Import):
                        for alias in item.names:
                            self.assertNotIn(alias.name.split(".")[0], denied)

    def test_api_02_strict_body_and_query(self):
        call = self.engine.call
        for data in (b'{"name":"a","name":"b"}', b'{"name":1}', b'{"name":"a","bad":1}',
                     b'{"name":NaN}', b'{"name":1e400}', br'{"name":"\ud800"}'):
            call("/projects", "POST", data, status=422)
        call("/projects", "POST", {"name": "A"}, key=False, status=400)
        for query in ("limit=1&limit=2", "limit=0", "extra=1", "archived=1"):
            call("/projects?" + query, status=400 if "&" in query else 422)

    def test_api_02_reject_undeclared_query_fields(self):
        self.engine.call("/health?unexpected=1", status=422)
        self.engine.call("/projects?q=1", "POST", {"name": "Test"}, status=422)

    def test_boot_02_preflight_all_operations(self):
        for path, methods in contract()["paths"].items():
            route = path.removeprefix("/api/v1").replace("{p}", str(uuid4())).replace("{d}", str(uuid4()))
            for verb, op in methods.items():
                expected = 403 if op["x-boundary"] == "N" else 204
                self.engine.call(route, "OPTIONS", auth=None, status=expected, more=[
                    ("Access-Control-Request-Method", verb.upper()),
                    ("Access-Control-Request-Headers", "authorization, content-type, idempotency-key")])

    def test_api_02_idempotency_and_cursor(self):
        call = self.engine.call
        key = str(uuid4())
        item = call("/projects", "POST", {"name": "One"}, key, status=201)
        self.assertEqual(item, call("/projects", "POST", {"name": "One"}, key, status=201))
        call("/projects", "POST", {"name": "Two"}, key, status=409)
        call("/projects", "POST", {"name": "Two"}, status=201)
        cursor = call("/projects?limit=1")["next_cursor"]
        call("/projects?limit=1&cursor=" + cursor)
        call("/projects", "POST", {"name": "Three"}, status=201)
        result = call("/projects?limit=1&cursor=" + cursor, status=409)
        self.assertEqual(result["error"]["code"], "STALE_CURSOR")

    def test_api_02_busy_and_expiry(self):
        cache = WriteCache()
        with patch("server.api.boundary.time.monotonic", return_value=10):
            cache.claim("a", b"data")
            with self.assertRaises(DomainError) as failed:
                cache.claim("a", b"data")
            self.assertEqual(failed.exception.code, "BUSY")
            from starlette.responses import Response
            cache.complete("a", Response(status_code=204))
        with patch("server.api.boundary.time.monotonic", return_value=609.99):
            self.assertEqual(cache.claim("a", b"data").status_code, 204)
        with patch("server.api.boundary.time.monotonic", return_value=610):
            self.assertIsNone(cache.claim("a", b"data"))

    def test_prj_02_http_document_lifecycle(self):
        call = self.engine.call
        project = call("/projects", "POST", {"name": "Group"}, status=201)
        path = "/projects/" + project["id"]
        folder = call(path + "/documents", "POST", {"name":"A", "kind":"folder"}, status=201)
        memo = call(path + "/documents", "POST",
                    {"name":"memo","kind":"memo","parent_id":folder["id"]}, status=201)
        target = "/documents/" + memo["id"]
        self.assertEqual(call(target), memo)
        self.assertEqual(call(path + "/documents?q=memo")["items"][0]["id"], memo["id"])
        call("/documents/" + folder["id"], "DELETE", {"expected_version":1}, status=409)
        call(target, "PATCH", {"expected_version":True,"name":"B"}, status=422)
        moved = call(target, "PATCH", {"expected_version":1,"name":"B","parent_id":None})
        self.assertEqual(moved["version"], 2)
        call(target, "DELETE", {"expected_version":1}, status=409)
        key = str(uuid4())
        for _ in range(2):
            call(target, "DELETE", {"expected_version":2}, key, status=204)
        call(target, status=404)
        call(path, "PATCH", {"expected_version":1,"archived":True})
        call(path + "/documents", "POST", {"name":"B","kind":"memo"}, status=409)

    def test_qa_01_synthetic_root(self):
        root = Path(self.engine.profile.name)
        self.assertTrue(root.name.startswith("ArkFlow-M1A-"))
        self.assertTrue((root / "Workspace/arkflow.sqlite3").is_file())
