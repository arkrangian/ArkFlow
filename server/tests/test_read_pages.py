"""PAR-02 · BUD-01. 실제 API의 범위·열 식별자·페이지 경계를 확인한다."""
import json
from pathlib import Path
import unittest

from server.domain.harness.budget import units
from .test_harness import frame
from .test_protocol import Engine


class ReadPages(unittest.TestCase):
    def test_par_02_bud_01_real_multibyte_header_and_slice(self):
        engine = Engine()
        self.addCleanup(engine.close)
        call = engine.call
        pid = call("/projects", "POST", {"name": "목록"}, status=201)["id"]
        base = "/projects/" + pid
        c = "/conversations/" + call(base + "/conversations", "POST", status=201)["conversation_id"]
        call(base + "/data?path=")
        source = Path(engine.profile.name) / "Workspace/projects" / pid / "Data_Folder"
        folder = source / "Group"
        folder.mkdir()
        (source / "private.csv").write_bytes(b"private,value\n1,2")
        names = ["#key", "중복", "중복", ""] + [f"{i:04}" + "🍀<&" * 19 for i in range(4, 2000)]
        data = "\nowner=test\n" + ",".join(names) + "\n" + ",".join(map(str, range(2000))) + "\n"
        (folder / "wide.csv").write_text(data, encoding="utf-8-sig")
        entry, = [item for item in call(base + "/data?path=")["items"] if item["name"] == "Group"]
        target = {k: entry[k] for k in ("kind", "path", "entry_version")}
        call(c + "/scope", "PUT", dict(expected_generation=1, targets=[target], skill_id=None))
        prompt = call(c + "/prompt", "POST", dict(generation=2, question="표본 확인"))

        def query(tool, **args):
            nonlocal prompt
            raw = frame(tool, dict(input_id="src_01", **args))
            result = call(c + "/reply", "POST", dict(generation=2, turn_id=prompt["turn_id"], reply=raw))
            prompt = result["prompt"]
            self.assertEqual(result["status"], "read_result")
            self.assertEqual(units(prompt["text"]), prompt["utf16_units"])
            self.assertLessEqual(prompt["utf16_units"], 240000)
            self.assertNotIn("private.csv", prompt["text"])
            self.assertIn("```text", prompt["text"].splitlines()[-1])
            return json.loads(prompt["text"].split("<read_result>")[1].split("</read_result>")[0])

        files = query("list_files", pattern="*.CSV", offset=0, limit=5)
        item, = files["files"]
        ref = item["file_ref"]
        self.assertEqual(item["path"], "wide.csv")
        page = query("read_columns", file_ref=ref, offset=0, limit=2000)
        self.assertTrue(page["has_more"])
        self.assertEqual(page["truncated_reason"], "budget")
        seen = []
        while True:
            self.assertTrue(page["columns"])
            seen.extend(page["columns"])
            if not page["has_more"]:
                break
            self.assertEqual(page["next_offset"], len(seen))
            page = query("read_columns", file_ref=ref, offset=len(seen), limit=2000)
        self.assertEqual(seen, names)
        part = query("read_csv_slice", file_ref=ref, columns=[2, "#key", 3, 1999], row_offset=0, row_limit=1)
        self.assertEqual(part["rows"], [["2", "0", "3", "1999"]])
        self.assertEqual(part["column_indices"], [2, 0, 3, 1999])
