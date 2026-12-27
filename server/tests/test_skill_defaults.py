"""SKL-01. 기본 선택은 스킬의 버전이나 이미 승인한 범위를 변경하지 않는다."""

import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from server.domain.errors import DomainError
from server.storage.database import Database
from server.storage.files import Storage
from server.storage.ntfs import atomic_write
from server.storage.skills import Skills
from server.tests.test_protocol import Engine


class DefaultSkillTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(TemporaryDirectory(prefix="ArkFlow-Skill-")))
        self.storage = Storage(self.enterContext(Database(self.root)))
        self.invalidated = []
        self.skills = Skills(self.storage, self.invalidated.append)
        self.first = self.skills.create("A", "본문 A")
        self.second = self.skills.create("B", "본문 B")

    def choose(self, item, selected=True):
        return self.skills.update(item["id"], item["sha256"], item["name"], item["body"], selected)

    def test_skl_01_only_settings_written_switch_and_delete(self):
        original = self.root / "Skills" / (self.first["id"] + ".md")
        before = original.read_bytes(), original.stat().st_ino
        cursor = self.skills.list(limit=1)["next_cursor"]
        self.assertFalse(self.first["is_default"])
        selected = self.choose(self.first)
        self.assertEqual(selected, dict(self.first, is_default=True))
        self.assertEqual(before, (original.read_bytes(), original.stat().st_ino))
        self.assertEqual(json.loads(self.skills.settings.read_bytes()), {"default_skill_id": self.first["id"]})
        self.assertEqual(Skills(self.storage, self.invalidated.append).get(self.first["id"]), selected)
        with self.assertRaises(DomainError) as stale:
            self.skills.list(limit=1, cursor=cursor)
        self.assertEqual(stale.exception.code, "STALE_CURSOR")
        self.choose(self.second)
        self.choose(self.first, False)
        self.assertEqual([item["is_default"] for item in self.skills.list()["items"]], [False, True])
        self.assertFalse(self.invalidated)
        self.skills.delete(self.first["id"], self.first["sha256"])
        self.assertTrue(self.skills.get(self.second["id"])["is_default"])
        self.skills.delete(self.second["id"], self.second["sha256"])
        self.assertFalse(self.skills.settings.exists())
        self.assertEqual(self.invalidated, [self.first["id"], self.second["id"]])

    def test_skl_01_bad_pointer_and_failed_replacement_do_not_select_a_new_skill(self):
        self.skills.settings.write_bytes(b'{"default_skill_id":"../sample"}')
        self.assertFalse(any(item["is_default"] for item in self.skills.list()["items"]))
        self.choose(self.first)
        with self.assertRaises(DomainError):
            self.choose(dict(self.second, sha256="0" * 64))

        def write(path, data, **kwargs):
            if path.suffix == ".md":
                raise PermissionError
            atomic_write(path, data, **kwargs)

        with patch("server.storage.skills.atomic_write", side_effect=write), self.assertRaises(DomainError):
            self.choose(dict(self.second, body="다른 본문"))
        self.assertTrue(self.skills.get(self.first["id"])["is_default"])
        self.assertEqual(self.skills.get(self.second["id"]), self.second)
        self.assertFalse(self.invalidated)


class DefaultSkillApi(unittest.TestCase):
    def test_api_04_skl_01_optional_boolean_only_on_update(self):
        engine = Engine()
        self.addCleanup(engine.close)
        call = engine.call
        body = dict(name="설정", body="본문")
        call("/skills", "POST", dict(body, is_default=True), status=422)
        skill = call("/skills", "POST", body, status=201)
        self.assertFalse(skill["is_default"])
        url = "/skills/" + skill["id"]
        update = dict(body, expected_sha256=skill["sha256"])
        for invalid in (1, "true", None):
            call(url, "PUT", dict(update, is_default=invalid), status=422)
        selected = call(url, "PUT", dict(update, is_default=True))
        self.assertEqual(selected, dict(skill, is_default=True))
        self.assertTrue(call("/skills")["items"][0]["is_default"])
        current = call(url, "PUT", dict(update, body="변경"))
        self.assertTrue(current["is_default"])
        self.assertNotEqual(current["sha256"], selected["sha256"])
        disabled = call(url, "PUT", dict(body, body="변경", expected_sha256=current["sha256"], is_default=False))
        self.assertEqual(disabled, dict(current, is_default=False))
        self.assertEqual(call(url), disabled)
