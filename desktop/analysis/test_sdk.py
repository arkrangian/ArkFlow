"""INP-03 SDK 단위 검사. 실제 분석팩 실행은 별도의 격리 인수시험에서 검증한다."""
import _winapi
from contextlib import nullcontext
import importlib.util
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch


class SdkTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.output = self.root / "output"
        self.output.mkdir()
        self.source = self.root / "input"
        self.source.mkdir()
        self.file = self.source / "표.csv"
        self.file.write_bytes(b"1,2\n3,4\n")
        self.events = self.enterContext(tempfile.TemporaryFile("w+b"))
        config = dict(ARKFLOW_INPUTS_JSON=json.dumps([{"path": str(self.source)}]),
                      ARKFLOW_OUTPUT_DIR=str(self.output), ARKFLOW_EVENT_HANDLE="1")
        spec = importlib.util.spec_from_file_location("arkflow", Path(__file__).with_name("arkflow.py"))
        self.sdk = importlib.util.module_from_spec(spec)
        with patch.dict(os.environ, config), patch("msvcrt.open_osfhandle", return_value=self.events.fileno()):
            spec.loader.exec_module(self.sdk)

    def messages(self):
        self.events.seek(0)
        return [json.loads(line) for line in self.events]

    def test_inp_03_track_sized_and_throttled(self):
        self.assertIn("track", self.sdk.__all__)
        self.assertEqual(list(self.sdk.track([])), [])
        self.assertFalse(self.messages())
        with patch.object(self.sdk.time, "monotonic", return_value=1):
            self.assertEqual(list(self.sdk.track(range(10000), desc="변환")), list(range(10000)))
        self.assertEqual(self.messages(), [dict(type="stage", text="변환"),
                         dict(type="progress", current=1, total=10000),
                         dict(type="progress", current=10000, total=10000)])
        self.assertEqual(list(self.sdk.track(["표"])), ["표"])
        self.assertEqual(self.messages()[-1]["current"], 1)

    def test_inp_03_track_unsized_and_explicit(self):
        self.assertEqual(list(self.sdk.track(iter(range(10)))), list(range(10)))
        self.assertEqual(self.messages()[-1], dict(type="metric", name="items", value=10))
        list(self.sdk.track(iter(range(3)), total=3))
        self.assertEqual(self.messages()[-1], dict(type="progress", current=3, total=3))
        for invalid in (0, -1, True, 1.0, "3"):
            with self.assertRaises(ValueError):
                list(self.sdk.track([1], invalid))

    def test_inp_03_track_no_false_completion(self):
        for item in self.sdk.track([1, 2], total=1):
            if item == 2:
                break
        def broken():
            yield 1
            raise RuntimeError()
        with self.assertRaises(RuntimeError):
            list(self.sdk.track(broken(), total=1))
        with self.assertRaises(RuntimeError):
            for _ in self.sdk.track([1]):
                raise RuntimeError()
        self.assertFalse(self.messages())

    def test_inp_03_save_output_success_and_rollback(self):
        data = {"수치": [1, 2]}
        for name, content in (("가/나/원본.txt", "한글"), ("가/표.csv", b"1,2\n"), ("목록.json", data)):
            path = self.sdk.save_output(name, content)
            self.assertEqual(path, self.output / name)
            if isinstance(content, dict):
                self.assertEqual(json.loads(path.read_bytes()), data)
            else:
                self.assertEqual(path.read_bytes(), content.encode() if isinstance(content, str) else content)
            self.assertEqual(self.messages()[-1], {"type": "register_output", "path": name})
        with self.assertRaises(ValueError):
            self.sdk.save_output("실패.json", [float("nan")])
        self.assertFalse((self.output / "실패.json").exists())
        self.assertEqual(len(self.messages()), 3)

    def test_inp_03_save_output_rejects_invalid_paths_and_links(self):
        for name in ["", "/test.txt", "../escape.txt", "x\\..\\escape.txt", "file:stream.txt",
                     self.file, "nested/d:escape.txt", "con.txt", "bad /a.txt", "dir//file.txt", "unknown.bin"]:
            with self.subTest(name=name), self.assertRaises(ValueError):
                self.sdk.save_output(name, "test")
        hardlink = self.output / "copy.csv"
        hardlink.hardlink_to(self.file)
        with self.assertRaises(FileExistsError):
            self.sdk.save_output("copy.csv", "test")
        hardlink.unlink()
        junction = self.output / "junction"
        _winapi.CreateJunction(str(self.source), str(junction))
        try:
            with self.assertRaises(ValueError):
                self.sdk.save_output("junction/blocked.txt", "test")
            self.assertFalse((self.source / "blocked.txt").exists())
        finally:
            junction.rmdir()
        self.assertEqual(self.file.read_bytes(), b"1,2\n3,4\n")
        self.assertEqual(self.messages(), [])

    def reader(self, width, calls):
        def read_csv(source, **options):
            calls.append(options)
            if options.get("nrows") == 0:
                return SimpleNamespace(columns=range(width))
            return nullcontext(iter(source))
        return patch.dict("sys.modules", pandas=SimpleNamespace(read_csv=read_csv))

    def test_inp_03_chunks_consider_full_width_and_complete_after_last_yield(self):
        calls = []
        with self.reader(2001, calls):
            chunks = self.sdk.read_csv_chunks(self.file, usecols=[0], stage="읽기", chunksize=5000)
            self.assertEqual(next(chunks), b"1,2\n")
            self.assertEqual(next(chunks), b"3,4\n")
            self.assertEqual(self.messages(), [
                {"type": "stage", "text": "읽기"}, {"type": "progress", "current": 50, "total": 100}])
            self.assertRaises(StopIteration, next, chunks)
            self.assertEqual(self.messages()[-1], {"type": "progress", "current": 100, "total": 100})
        self.assertNotIn("usecols", calls[0])
        self.assertEqual(calls[1], {"usecols": [0], "chunksize": 99})

    def test_inp_03_interruption_does_not_report_completion(self):
        calls = []
        with self.reader(2, calls):
            chunks = self.sdk.read_csv_chunks(self.file, chunksize=1)
            next(chunks)
            chunks.close()
            self.assertEqual(calls[1]["chunksize"], 1)
            for path, size in ((self.output / "a.csv", 1), (self.file, 0), (self.file, True)):
                with self.assertRaises(ValueError):
                    next(self.sdk.read_csv_chunks(path, chunksize=size))
        self.assertEqual(self.messages(), [])

    def test_inp_03_rate_limit_reserves_completion_and_output(self):
        with self.reader(2, []), patch("time.monotonic", return_value=1):
            for i in range(200):
                self.sdk.metric("수치", i)
            list(self.sdk.read_csv_chunks(self.file))
            self.sdk.save_output("결과.txt", "완료")
        self.assertEqual(len(self.messages()), 20)
        self.assertEqual(self.messages()[-2:], [
            {"type": "progress", "current": 100, "total": 100},
            {"type": "register_output", "path": "결과.txt"}])


if __name__ == "__main__":
    unittest.main()
