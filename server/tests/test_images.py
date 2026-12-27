"""DOC-03. 최소 합성 이미지를 실제 HTTP 세션으로 전송한다."""

from base64 import b64decode
import hashlib
import http.client
import json
from pathlib import Path
import struct
import unittest
from uuid import uuid4
import zlib

from server.api.boundary import ORIGIN
from server.domain.errors import DomainError
from server.domain.images import MAX_BYTES, verify
from .test_protocol import Engine


def png(width=1, height=1, data=b"\x00\xff\xff\xff"):
    def chunk(tag, value):
        return (struct.pack(">I", len(value)) + tag + value
                + struct.pack(">I", zlib.crc32(tag + value)))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(data)) + chunk(b"IEND", b""))


# 2×1 검은색 비트맵을 JPEG로 인코딩한 합성 시험 자료.
JPEG = b64decode(
    "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLE"
    "BYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQU"
    "FBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAABAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcI"
    "CQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRol"
    "JicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ip"
    "qrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAA"
    "AAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLR"
    "ChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaX"
    "mJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEA"
    "PwD8qqKKKAP/2Q=="
)


class ImageTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.engine = Engine()
        cls.addClassCleanup(cls.engine.close)
        project = cls.engine.call("/projects", "POST", {"name": "그림"}, status=201)
        cls.path = "/projects/" + project["id"] + "/documents"

    def document(self, kind="memo"):
        return self.engine.call(self.path, "POST", {"kind": kind, "name": str(uuid4())}, status=201)["id"]

    def transmit(self, path, filename=None, raw=None, status=201, key=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.engine.port, timeout=6)
        try:
            headers = {"Authorization": "Bearer " + self.engine.web, "Origin": ORIGIN}
            if filename is not None:
                boundary = "----ArkFlow-" + str(uuid4())
                headers.update({"Idempotency-Key": key or str(uuid4()),
                                "Content-Type": "multipart/form-data; boundary=" + boundary})
                pre = (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{filename}"'
                       '\r\nContent-Type: application/octet-stream\r\n\r\n').encode()
                stream = pre + raw + f"\r\n--{boundary}--\r\n".encode()
                conn.request("POST", f"/api/v1/documents/{path}/attachments",
                             (stream[i:i+13] for i in range(0, len(stream), 13)), headers, encode_chunked=True)
            else:
                conn.request("GET", f"/api/v1/attachments/{path}", headers=headers)
            response = conn.getresponse()
            data = response.read()
            self.assertEqual(response.status, status, data[:240])
            self.assertEqual(response.getheader("Cache-Control"), "no-store")
            return data if status == 200 else json.loads(data)
        finally:
            conn.close()

    def test_doc_03_real_decode_both_formats(self):
        self.assertEqual(verify("가.JPEG", JPEG), "image/jpeg")
        self.assertEqual(verify("나.png", png()), "image/png")
        for name, body in [("가.jpg", png()), ("나.gif", JPEG), ("다.png", png()[:-3]),
                           ("라.png", png(5001, 4000)), ("마.png", png(data=b"")),
                           ("바.png", b"\0" * (MAX_BYTES + 1))]:
            with self.subTest(name), self.assertRaises(DomainError):
                verify(name, body)

    def test_api_03_roundtrip_and_duplicate_key(self):
        d, key = self.document(), str(uuid4())
        image = self.transmit(d, "한글.png", png(), key=key)
        self.assertEqual(image, self.transmit(d, "한글.png", png(), key=key))
        self.assertEqual(image, self.transmit(d, "이름.png", png()))
        self.transmit(d, "가.jpg", JPEG, 409, key)
        self.transmit(d, "나.png", JPEG, 422)
        self.transmit(self.document("folder"), "다.png", png(), 422)
        path = Path(self.engine.profile.name) / "Workspace" / "objects" / d / hashlib.sha256(png()).hexdigest()
        self.assertEqual(path.read_bytes(), png())
        self.assertEqual(self.transmit(image["id"], status=200), png())
        self.assertEqual(self.transmit(d, "가.jpg", JPEG)["media_type"], "image/jpeg")

    def test_doc_03_sheet_anchor_and_tamper_detection(self):
        d = self.document("sheet")
        image = self.transmit(d, "그림.png", png())
        picture = dict(sheet_id="s1", attachment_id=image["id"],
                       anchor=dict(row=0.5, col=1, width=40, height=25))
        book = dict(sheetOrder=["s1"], sheets={"s1": {"name": "시트"}}, images=[picture])
        body = dict(workbook=book, attachment_ids=[])
        payload = dict(expected_version=1, body=body, tables=[], removed_table_ids=[])
        self.engine.call(f"/documents/{d}/content", "PUT", payload, status=422)
        body["attachment_ids"].append(image["id"])
        saved = self.engine.call(f"/documents/{d}/content", "PUT", payload)
        self.assertEqual(saved["body"], body)
        obj = Path(self.engine.profile.name) / "Workspace" / "objects" / d / image["sha256"]
        obj.write_bytes(b"test")
        self.transmit(image["id"], status=503)
        self.engine.call(f"/documents/{d}/content", "PUT", {**payload, "expected_version": 2}, status=503)
        self.assertEqual(self.engine.call(f"/documents/{d}")["version"], 2)

    def test_doc_03_owner_restore_and_soft_delete(self):
        d, other = self.document(), self.document()
        image = self.transmit(d, "그림.png", png())["id"]
        text = f"![그림](attachment:{image})"
        save = dict(expected_version=1, body={"text": text}, tables=[], removed_table_ids=[])
        self.engine.call(f"/documents/{other}/content", "PUT", save, status=422)
        doc = self.engine.call(f"/documents/{d}/content", "PUT", save)
        self.assertEqual(doc["attachment_ids"], [image])
        self.engine.call(f"/documents/{d}/content", "PUT", {**save, "expected_version": 2, "body": {"text": ""}})
        restored = self.engine.call(f"/documents/{d}/restore", "POST", {"version": 2, "expected_version": 3})
        self.assertEqual(restored["attachment_ids"], [image])
        self.engine.call(f"/documents/{d}", "DELETE", {"expected_version": 4}, status=204)
        self.transmit(image, status=404)
