"""M1-B. 실제 임시 볼륨과 합성 프로젝트로 저장소 경계를 검증한다."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from uuid import uuid4
import _winapi

from server.domain.errors import DomainError
from server.storage import ntfs, quota
from server.storage.database import Database
from server.storage.files import Storage
from server.storage.tree import TreeStore


def sha(content):
    return hashlib.sha256(content).hexdigest()


def file(path, size=1):
    return {"path": path, "size_bytes": size, "kind": "file"}


def folder(path):
    return {"path": path, "size_bytes": 0, "kind": "folder"}


class DataTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(TemporaryDirectory(prefix="ArkFlow-Data-")))
        self.db = self.enterContext(Database(self.root))
        self.store = Storage(self.db)
        self.tree = TreeStore(self.db, self.store.in_use)
        self.project = self.tree.create_project("품질")["id"]
        self.base = self.store.base(self.project)
        self.data = self.base / "Data_Folder"
        self.internal = self.base / ".internal"
        self.stage = self.internal / "staging"

    @contextmanager
    def error(self, code):
        with self.assertRaises(DomainError) as raised:
            yield
        self.assertEqual(raised.exception.code, code)

    def version(self, path):
        return self.store.entry(self.project, path)["entry_version"]

    def start(self, *entries, target=""):
        return self.store.imports.open(self.project, target, self.version(target), entries)["import_id"]

    def test_dat_01_fixed_volume_and_program_boundary(self):
        self.assertEqual(ntfs.validate_root(self.root), self.root)
        for forbidden in (self.root.parent, self.root, self.root / "program"):
            with self.error("SCOPE_DENIED"):
                ntfs.validate_root(self.root, forbidden)
        for kind in (0, 2, 4, 5):
            with patch.object(ntfs, "_type", return_value=kind), self.error("SCOPE_DENIED"):
                ntfs.validate_root(self.root)
        # 볼륨 조회 성공이어도 NTFS 이름 또는 실제 하드디스크 매핑이 없으면 거절한다.
        for check in ("_volume", "_device"):
            with patch.object(ntfs, check, return_value=1), self.error("SCOPE_DENIED"):
                ntfs.validate_root(self.root)
        with patch.dict(os.environ, OneDrive=str(self.root.parent)), self.error("SCOPE_DENIED"):
            ntfs.validate_root(self.root)
        with self.error("SCOPE_DENIED"):
            ntfs.validate_root(Path("relative"))

    def test_dat_01_invalid_paths_and_reserved_output(self):
        for path in ("..", "../a", "a/../b", "a//b", "/a", "a/", "a:b", "NUL.txt",
                     "CON .x", "lpt¹", "a.", "a ", "a\x01", "e\u0301", "a/b?", "a\\b",
                     "./a", "x/" * 32 + "file", "//server/share"):
            with self.subTest(path=path), self.error("VALIDATION_ERROR"):
                self.store.entry(self.project, path)
        with self.error("SCOPE_DENIED"):
            self.store.delete(self.project, "output", self.version("output"), True)
        with self.error("SCOPE_DENIED"):
            self.store.make_directory(self.project, "OUTPUT", "x")
        with self.error("SCOPE_DENIED"):
            self.start(folder("OUTPUT"))
        self.store.make_directory(self.project, "", "Folder")
        with self.error("NAME_CONFLICT"):
            self.store.make_directory(self.project, "", "folder")
        with self.error("VERSION_CONFLICT"):
            self.start(file("a/file.csv"), file("A/b.txt"))

    def test_dat_01_junction_and_hardlink_never_followed(self):
        outside = self.root / "other"
        outside.mkdir()
        original = outside / "source.txt"
        original.write_bytes(b"private")
        junction = self.data / "joined"
        _winapi.CreateJunction(str(outside), str(junction))
        try:
            with self.error("SCOPE_DENIED"):
                self.store.entry(self.project, "joined/source.txt")
            with self.error("SCOPE_DENIED"):
                ntfs.validate_root(junction)
            with self.error("SCOPE_DENIED"):
                self.store.delete(self.project, "joined", "0" * 64, True)
            with self.error("QUOTA_EXCEEDED"):
                self.store.require(0)
            self.assertTrue(junction.is_junction())
        finally:
            junction.rmdir()
        os.link(original, self.data / "linked.txt")
        with self.error("SCOPE_DENIED"):
            self.store.entry(self.project, "linked.txt")
        with self.error("SCOPE_DENIED"):
            self.store.preview(self.project, "linked.txt", "0" * 64)
        self.assertEqual(original.read_bytes(), b"private")

    def test_dat_01_anchored_parent_and_stale_directory(self):
        parent = self.data / "before"
        parent.mkdir()
        other = self.data / "after"
        with self.store.guard(parent), self.assertRaises(OSError):
            parent.rename(other)
        key = self.start(file("a.csv"), target="before")
        (self.stage / key / "a.csv").write_bytes(b"A")
        parent.rename(other)
        parent.mkdir()
        with self.error("VERSION_CONFLICT"):
            self.store.imports.finish(key, False, [dict(path="a.csv", sha256=sha(b"A"))])
        self.assertEqual(list(parent.iterdir()), [])
        self.assertFalse(self.store.in_use(self.project))
        self.assertEqual(self.store.imports.report(key)["state"], "failed")

    def test_dat_02_partial_collision_hash_and_preserved_empty_folder(self):
        (self.data / "existing").write_bytes(b"old")
        key = self.start(file("EXISTING"), folder("Empty"), file("bad"), file("missing"),
                         folder("Nested"), file("Nested/data.csv"))
        root = self.stage / key
        for name in ("Nested", "Empty"):
            (root / name).mkdir()
        copied = [{"path": "Nested"}, {"path": "Empty"}, {"path": "missing", "error": "UNREADABLE"}]
        for name in ("EXISTING", "bad", "Nested/data.csv"):
            (root / name).write_bytes(b"x")
            copied.append({"path": name, "sha256": sha(b"y" if name == "bad" else b"x")})
        report = self.store.imports.finish(key, False, copied)
        self.assertEqual(report["state"], "partial")
        self.assertEqual({item["path"]: (item["status"], item["error"]) for item in report["items"]},
                         {"EXISTING": ("skipped", "NAME_CONFLICT"), "Empty": ("imported", None),
                          "bad": ("failed", "HASH_MISMATCH"), "missing": ("failed", "COPY_FAILED"),
                          "Nested": ("imported", None), "Nested/data.csv": ("imported", None)})
        self.assertFalse(root.exists())
        self.assertEqual((self.data / "existing").read_bytes(), b"old")
        self.assertTrue((self.data / "Empty").is_dir())
        self.assertFalse((self.data / "bad").exists())
        self.assertIn(sha(b"x"), (self.internal / "inventory" / f"{key}.json").read_text())
        with self.error("VERSION_CONFLICT"):
            self.store.imports.finish(key, False, copied)
        with self.error("TOO_LARGE"):
            self.start(*(file(str(i)) for i in range(10001)))

    def test_dat_02_chunk_cancel_preserves_validated_copies(self):
        key = self.start(file("done"), file("large", 10 << 20), file("next"))
        self.assertTrue(self.store.in_use(self.project))
        with self.error("BUSY"):
            self.tree.update_project(self.project, 1, archived=True)
        with self.error("BUSY"):
            self.store.make_directory(self.project, "", "busy")
        stage = self.stage / key
        (stage / "done").write_bytes(b"a")
        with (stage / "large").open("xb") as stream:
            stream.write(b"\0" * (8 << 20))
            stream.flush()
            self.assertEqual(self.store.imports.report(key)["done_bytes"], (8 << 20) + 1)
            self.assertEqual(self.store.imports.cancel(key), {"state": "cancelling"})
        final = self.store.imports.finish(key, True, [{"path": "done", "sha256": sha(b"a")}])
        self.assertEqual(final["state"], "cancelled")
        self.assertEqual([item["status"] for item in final["items"]],
                         ["imported", "cancelled", "cancelled"])
        self.assertEqual(final["done_bytes"], 1)
        self.assertEqual((self.data / "done").read_bytes(), b"a")
        self.assertFalse((self.data / "large").exists())
        self.assertFalse(stage.exists())
        self.assertEqual(self.store.usage()["reserved_bytes"], 0)

    def test_dat_02_recursive_confirm_and_no_overwrite(self):
        root = self.data / "Parent"
        root.mkdir()
        (root / "a.txt").write_bytes(b"data")
        (root / "b.txt").write_bytes(b"ok")
        old = self.version("Parent/a.txt")
        with self.error("NAME_CONFLICT"):
            self.store.rename(self.project, "Parent/a.txt", old, "B.txt")
        (root / "a.txt").write_bytes(b"more data")
        with self.error("VERSION_CONFLICT"):
            self.store.delete(self.project, "Parent/a.txt", old, False)
        current = self.version("Parent")
        with self.assertRaises(DomainError) as raised:
            self.store.delete(self.project, "Parent", current, False)
        self.assertEqual(raised.exception.details, {"size_bytes": 11, "count": 2})
        self.store.delete(self.project, "Parent", current, True)
        self.assertFalse(root.exists())

    def test_dat_03_capacity_boundaries_and_actual_volume(self):
        budget = dict(used_bytes=11, reserved_bytes=6, limit_bytes=20, free_bytes=quota.MIN_FREE + 9)
        quota.check_capacity(budget, 3)
        for limits in ({"limit_bytes": 19}, {"free_bytes": quota.MIN_FREE + 8}):
            with self.error("QUOTA_EXCEEDED"):
                quota.check_capacity({**budget, **limits}, 3)
        self.assertEqual([quota.warning(n, 100) for n in (79, 80, 89, 90, 99)], [0, 80, 80, 90, 90])
        with patch.object(quota.shutil, "disk_usage") as probe, self.error("QUOTA_EXCEEDED"):
            probe.return_value.free = quota.MIN_FREE - 1
            self.store.require(0)
        probe.assert_called_once_with(self.root)
        self.assertEqual(self.store.usage()["limit_bytes"], 30_000_000_000)

    def test_dat_03_concurrent_reservation_and_settings_persistence(self):
        used = self.store.usage()["used_bytes"]
        updated = self.store.quota.update(used + 100, 1)
        self.assertEqual(updated["version"], 2)

        def reserve(eid):
            try:
                return self.store.reserve(self.project, eid, 60)
            except DomainError as failed:
                return failed.code

        ids = [str(uuid4()) for _ in range(2)]
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(reserve, ids))
        self.assertEqual(results.count("QUOTA_EXCEEDED"), 1)
        key = next(r for r in results if r != "QUOTA_EXCEEDED")
        path = self.stage / ids[results.index(key)]
        path.mkdir()
        (path / "chunk").write_bytes(b"x" * 25)
        current = self.store.usage()
        self.assertEqual(current["reserved_bytes"], 35)
        self.assertEqual(current["used_bytes"], used + 25)
        with self.error("VERSION_CONFLICT"):
            self.store.quota.update(used + 59, 2)
        with self.error("VERSION_CONFLICT"):
            self.store.quota.update(used + 200, 1)
        self.store.release(key)
        self.assertEqual(Storage(self.db).quota.info(), (2, used + 100))

    def test_dat_03_archived_project_counted_runtime_excluded(self):
        (self.data / "sample").write_bytes(b"x" * 37)
        self.tree.update_project(self.project, 1, archived=True)
        before = self.store.usage()
        self.assertEqual(before["projects"], [{"id": self.project, "archived": True, "bytes": 37}])
        self.assertIn("sample", [item["name"] for item in self.store.list_entries(self.project, "")["items"]])
        with self.error("STALE_SCOPE"):
            self.store.make_directory(self.project, "", "new")
        for name in ("Analysis", "WebView2", "Skills", "Logs"):
            (self.root / name).mkdir(exist_ok=True)
            (self.root / name / "sample").write_bytes(b"x" * 41)
        after = self.store.usage()
        self.assertEqual(after["used_bytes"] - before["used_bytes"], 82)
        self.assertEqual(after["used_bytes"], after["shared_bytes"] + 37)

    def test_log_01_rotating_allowlisted_events(self):
        with patch.object(quota, "MAX_LOG", 60):
            for _ in range(7):
                self.assertTrue(self.store.diagnostic("startup"))
        with self.assertRaises(ValueError):
            self.store.diagnostic("private")
        paths = list((self.root / "Logs").glob("*.log"))
        self.assertEqual(len(paths), 5)
        for path in paths:
            value = json.loads(path.read_bytes())
            self.assertEqual(set(value), {"utc_ms", "event"})
            self.assertEqual(value["event"], "startup")

    def test_log_01_only_selected_finished_logs_and_verified_staging(self):
        chosen, running, intact = [str(uuid4()) for _ in range(3)]
        records = self.internal / "executions"
        for key in (chosen, running, intact):
            folder = records / key
            folder.mkdir()
            info = {"project_id": self.project, "execution_id": key,
                    "state": "running" if key == running else "success"}
            (folder / "state.json").write_text(json.dumps(info))
            (folder / "stdout.log").write_bytes(b"log")
        result = self.store.cleanup(self.project, "logs", [chosen, running])
        self.assertEqual(result["removed_bytes"], 3)
        self.assertEqual(result["skipped"], [running])
        self.assertTrue((records / chosen / "state.json").exists())
        self.assertFalse((records / chosen / "stdout.log").exists())
        for key in (running, intact):
            self.assertTrue((records / key / "stdout.log").exists())
        key = self.start(file("partial"))
        (self.stage / key / "partial").write_bytes(b"x")
        unknown = self.stage / str(uuid4())
        unknown.mkdir()
        self.assertIn(key, self.store.cleanup(self.project, "staging")["skipped"])
        recovered = Storage(self.db)
        report = recovered.cleanup(self.project, "staging")
        self.assertEqual(report["skipped"], [unknown.name])
        self.assertGreater(report["removed_bytes"], 1)
        self.assertTrue(unknown.exists())
        self.assertFalse((self.stage / key).exists())

    def test_inp_01_snapshot_excludes_hidden_temp_and_output(self):
        for name in ("sample.csv", ".state", "~$sample", "incomplete.part", "output/old"):
            (self.data / name).write_bytes(b"ok")
        files = self.store.snapshot(self.project, "", self.version(""))
        version = self.version("sample.csv")
        self.assertEqual(files, [dict(relative_path="sample.csv", size_bytes=2,
                                      sha256=version, entry_version=version)])
        for name in (".state", "output", "output/old"):
            with self.error("SCOPE_DENIED"):
                self.store.snapshot(self.project, name, self.version(name))

    def test_iso_04_verified_atomic_output_publication(self):
        key = str(uuid4())
        source = self.stage / key / "output"
        source.mkdir(parents=True)
        result = source / "sample.csv"
        result.write_bytes(b"1")
        entries = self.store.outputs(source)
        result.write_bytes(b"2")
        with self.error("VERSION_CONFLICT"):
            self.store.publish(self.project, key, entries)
        result.write_bytes(b"1")
        self.store.publish(self.project, key, entries)
        self.store.remove_stage(self.project, key)
        relative = "output/" + key
        verified = self.store.snapshot(self.project, relative, self.version(relative), result=True)
        self.assertEqual(verified[0]["sha256"], sha(b"1"))
        source.mkdir(parents=True)
        with self.assertRaises(DomainError):
            self.store.publish(self.project, key, [])
        self.assertEqual((self.data / relative / "sample.csv").read_bytes(), b"1")

    def test_api_04_safe_limited_preview(self):
        (self.data / "wide.csv").write_text(("a," * 50 + "\n") * 130)
        (self.data / "archive.bin").write_bytes(b"private")
        view = self.store.preview(self.project, "wide.csv", self.version("wide.csv"))
        self.assertTrue(view["truncated"])
        self.assertEqual(len(view["rows"]), 100)
        self.assertEqual(len(view["columns"]), 50)
        self.assertEqual(self.store.preview(self.project, "archive.bin", self.version("archive.bin")),
                         {"kind": "binary", "truncated": True})

    def test_iso_04_cleanup_rechecks_staging_identity(self):
        key = str(uuid4())
        current = self.stage / key
        current.mkdir()
        with self.store.guard(current) as (_, stamp):
            original = stamp.identity
        current.rename(self.stage / "quarantined")
        current.mkdir()
        (current / "preserve").write_bytes(b"ok")
        with self.error("VERSION_CONFLICT"):
            self.store.remove_stage(self.project, key, expected_identity=original)
        self.assertEqual((current / "preserve").read_bytes(), b"ok")

    def test_dat_01_explicit_deletion_of_verified_complete_output_only(self):
        identifier = str(uuid4())
        relative = "output/" + identifier
        target = self.data / relative
        target.mkdir()
        file = target / "sample.csv"
        file.write_bytes(b"h")
        record = self.internal / "executions" / identifier
        record.mkdir()
        outputs = json.dumps(self.store.outputs(target)).encode()
        (record / "outputs.json").write_bytes(outputs)
        state = {"state": "running", "project_id": self.project, "execution_id": identifier,
                 "outputs_sha256": sha(outputs)}
        (record / "state.json").write_text(json.dumps(state))

        def delete(recursive=True):
            self.store.delete(self.project, relative, self.version(relative), recursive)

        with self.error("SCOPE_DENIED"):
            delete()
        state["state"] = "success"
        (record / "state.json").write_text(json.dumps(state))
        with self.error("SCOPE_DENIED"):
            child = relative + "/sample.csv"
            self.store.delete(self.project, child, self.version(child), True)
        with self.error("BUSY"):
            delete(False)
        file.write_bytes(b"i")
        with self.error("VERSION_CONFLICT"):
            delete()
        file.write_bytes(b"h")
        delete()
        self.assertFalse(target.exists())
        self.assertTrue((self.data / "output").is_dir())
        self.assertTrue((record / "outputs.json").is_file())

    def test_dat_02_disk_full_after_nested_success(self):
        key = self.start(folder("Batch"), file("Batch/a"), file("b"), file("c"))
        nested = self.stage / key / "Batch"
        nested.mkdir()
        (nested / "a").write_bytes(b"h")
        items = [{"path": "Batch"}, {"path": "Batch/a", "sha256": sha(b"h")},
                 {"path": "b", "error": "NO_SPACE"}]
        report = self.store.imports.finish(key, False, items)
        self.assertEqual(report["state"], "partial")
        self.assertEqual({item["path"]: item["status"] for item in report["items"]},
                         {"Batch": "imported", "Batch/a": "imported", "b": "failed", "c": "cancelled"})
        self.assertEqual((self.data / "Batch/a").read_bytes(), b"h")
        self.assertEqual(self.store.usage()["reserved_bytes"], 0)
