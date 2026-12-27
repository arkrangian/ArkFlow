"""DAT-04. 프로파일러와 미리보기, 범위 조회에 같은 행·열 기준을 적용한다."""

import codecs
import csv
import io
from pathlib import Path
import unittest

from server.api.data import Preview
from server.api.profiling import ProfileSample
from server.domain.profiling import parse
from server.domain.tabular import ScanLimit, TabularDetector
from server.storage.files import _preview


def detect(raw, cut=False):
    return TabularDetector(".csv", raw, cut, lambda: None)


class TabularTests(unittest.TestCase):
    def test_dat_04_encodings_and_separators_same_preview_profile_and_slice(self):
        for encoding, bom in (("utf-8", b""), ("utf-8", codecs.BOM_UTF8), ("cp949", b""),
                              ("utf-16-le", codecs.BOM_UTF16_LE), ("utf-16-be", codecs.BOM_UTF16_BE),
                              ("utf-16-le", b""), ("utf-16-be", b"")):
            for sep in (",", "\t", ";", "|"):
                with self.subTest(encoding=encoding, bom=bom, sep=sep):
                    text = "\r\n  \n이름: 표본,하나\n값=2\n\n" + sep.join(["#순번", "이름", "값"])
                    text += "\r\n\n" + sep.join(["1", '"가,나"', "3"]) + "\n" + sep.join(["2", "다", "4"])
                    raw = bom + text.encode(encoding)
                    detector = detect(raw)
                    self.assertEqual(detector.header, ["#순번", "이름", "값"])
                    self.assertEqual(detector.header_row_index, 5)
                    self.assertEqual(detector.data_start_row, 7)
                    self.assertEqual(detector.preamble_lines, 5)
                    self.assertEqual(detector.delimiter, sep)
                    self.assertEqual(detector.confidence, "high")
                    self.assertNotIn("original_top", detector.metadata())
                    self.assertEqual(list(detector.rows()), [["1", "가,나", "3"], ["2", "다", "4"]])
                    preview = _preview(Path("sample.csv"), io.BytesIO(raw))
                    sample, header = parse(".csv", raw, False, lambda: None)
                    self.assertEqual(header, detector.header)
                    self.assertEqual(preview["rows"], sample["rows"])
                    for key, value in detector.metadata().items():
                        self.assertEqual(preview[key], value)
                        self.assertEqual(sample[key], value)
                    Preview(**preview)
                    ProfileSample(**sample, extension=".csv", path="sample.csv", size_bytes=len(raw),
                                  modified_at=0, file_ref="a" * 64)

    def test_dat_04_key_value_block_with_same_width_and_blank_separator(self):
        detector = detect(b"name,sample\nversion,1\n\nkey,value\n1,11\n2,22\n")
        self.assertEqual(detector.header_row_index, 3)
        self.assertEqual(detector.header, ["key", "value"])
        self.assertEqual(list(detector.rows()), [["1", "11"], ["2", "22"]])

    def test_dat_04_wide_columns_are_aligned_even_if_blank_or_duplicate(self):
        for width in (300, 301, 2001):
            with self.subTest(width=width):
                columns = ["id", "", "dup", "dup"] + [str(i) for i in range(4, width)]
                row = [f"v{i}" for i in range(width)]
                body = ("\n" + ",".join(columns) + "\n" + ",".join(row)).encode()
                profile, header = parse(".csv", body, False, lambda: None)
                self.assertEqual(header, columns)
                self.assertEqual(profile["column_count"], width)
                expected = width if width <= 300 else 30
                self.assertEqual(profile["column_indices"], list(range(expected)))
                self.assertEqual(profile["columns"], columns[:expected])
                self.assertEqual(profile["rows"], [row[:expected]])
                if width > 300:
                    self.assertEqual(profile["tail_indices"], list(range(width - 10, width)))
                    self.assertEqual(profile["tail_columns"], columns[-10:])
                    self.assertEqual(sum(band["count"] for band in profile["ranges"]), width)
                else:
                    self.assertNotIn("tail_columns", profile)

    def test_dat_04_ambiguous_top_sample_is_bounded(self):
        for body in (b"item\n1\n2", b"1,2\n3,4", b"col1,col2\n1,2\n3,4,5", b"x,y"):
            with self.subTest(body=body):
                detector = detect(body)
                meta = detector.metadata()
                self.assertEqual(meta["confidence"], "ambiguous")
                self.assertTrue(meta["warnings"])
                self.assertEqual(meta["original_top"], body.decode().splitlines())
        self.assertLessEqual(len(detect(b"x" * 9000).metadata()["original_top"][0]), 256)

    def test_dat_04_physical_rows_and_quoted_newlines(self):
        data = detect(b'\n"first\ncolumn",second\n\n1,"line\nbreak"\n2,value\n')
        self.assertEqual(data.header_row_index, 1)
        self.assertEqual(data.data_start_row, 4)
        self.assertEqual(data.header, ["first\ncolumn", "second"])
        self.assertEqual(list(data.rows()), [["1", "line\nbreak"], ["2", "value"]])

    def test_dat_04_partial_header_and_data_are_not_records(self):
        self.assertIsNone(detect(b"key,val", cut=True).header)
        for data in (b"key,val\n1,2\n3,pa", b'key,val\n1,2\n3,"part\n'):
            records = detect(data, cut=True).rows()
            self.assertEqual(next(records), ["1", "2"])
            with self.assertRaises(ScanLimit):
                next(records)
        with self.assertRaises(csv.Error):
            list(detect(b'key,val\n1,2\n3,"part\n').rows())
        with self.assertRaises(ValueError):
            detect(b"PK\x03\x04,test")
