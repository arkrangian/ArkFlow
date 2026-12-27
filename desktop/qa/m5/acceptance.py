"""QA-01. 설치, 분석, 셸과 브라우저 증빙을 같은 RC 및 API에 묶는다."""
from collections import Counter
from hashlib import sha256
import json
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[3]
SITE = ROOT / "sandbox/v122"
VERSION = json.loads((ROOT / "version.json").read_bytes())["version"]
QA = SITE / "evidence"


def read(name):
    return json.loads((QA / (name + ".json")).read_text(encoding="utf-8-sig"))


def digest(file):
    return sha256(file.read_bytes()).hexdigest()


def contract():
    doc = read("../openapi")
    # 두 제품의 API는 info.version 외 모든 항목이 동일해야 한다.
    previous = read("../../v120/openapi")
    assert previous["info"]["version"] == "1.2.0" and VERSION == "1.2.2"
    previous["info"]["version"] = VERSION
    assert doc == previous
    rows = {}
    for path, routes in doc["paths"].items():
        for method, op in routes.items():
            key = op["operationId"]
            assert key not in rows
            errors = sorted(s for s in op["responses"] if s[0] != "2")
            assert errors == "400 401 403 404 409 410 413 422 503 507".split()
            success, = [s for s in op["responses"] if s[0] == "2"]
            body = op.get("requestBody", {})
            ref = body.get("content", {}).get("application/json", {}).get("schema", {}).get("$ref")
            required = sorted(doc["components"]["schemas"][ref.split("/")[-1]].get("required", [])) if ref else []
            rows[key] = dict(path=path, method=method, access=op["x-boundary"], success=success,
                             errors=errors, body_required=bool(body.get("required")), fields=required)
    access = dict(Counter(item["access"] for item in rows.values()))
    assert access == dict(W=36, B=9, N=7) and doc["info"]["version"] == VERSION
    assert len(rows) == 52 and len(doc["components"]["schemas"]) == 97
    assert "52 operations" in (QA / "client-build.txt").read_text(encoding="utf8")
    return dict(version=VERSION, access=access, operations=rows, types_sha256=digest(ROOT / "client/src/schema.ts"))


def license_files():
    notices = read("web-notices")
    assert notices["version"] == VERSION
    hashes = {**notices["files"], "THIRD-PARTY-NOTICES.txt": read("client-licenses")["summary"]["notices_sha256"]}
    assert len(hashes) == 6
    for name, sha in hashes.items():
        assert name == Path(name).name and sha == digest(ROOT / "client/dist" / name)
        assert sha == digest(SITE / "publish/wwwroot" / name)
    for name in ("LICENSE", "NOTICE"):
        assert digest(ROOT / name) == hashes[name + ".txt"] == digest(SITE / "publish/notices/arkflow" / name)
    return hashes


def about_exe(report, kind):
    data = report["about"]
    assert data["kind"] == kind and data["version"] == VERSION
    assert data["url"] == "https://github.com/arkrangian/ArkFlow" and data["toast"] and data["manual"]
    assert data["copy"]["match"] and data["copy"]["restored"] and data["external_navigations"] == 0
    assert data["files"] == license_files()
    for suffix in ("", "-license", "-manual"):
        assert (QA / f"assistant-about-{kind}{suffix}.png").stat().st_size > 2000


def chrome():
    counts = {}
    for name in ("../regression/m1a/evidence/chrome", "../regression/m1b/evidence/chrome",
                 "../regression/m1c/evidence/chrome", "browser", "data-browser", "visual", "sheet-browser",
                 "sheet-toolbar", "sheet-history", "assistant", "batch", "environment",
                 "sheet-layout", "assistant-panel", "recovery-chrome", "about"):
        data = read(name)
        signals = data.get("stats", data)
        counts[name] = {item: signals[item] for item in
                        ("externalHTTP", "websockets", "consoleErrors", "exceptions", "unexpectedLogs")}
        assert not any(counts[name].values())
    about = read("about")
    assert about["version"] == VERSION and about["build"] == digest(ROOT / "client/dist/index.html")
    assert about["sha256"] == digest(QA / "about.png") and about["notices"] == license_files()
    assert about["repository"] == "https://github.com/arkrangian/ArkFlow"
    assert all(about[k] for k in ("copied", "toast", "manualFallback", "noNavigation"))
    assert read("assistant")["neutralPreview"]
    visual = read("visual")
    assert visual["version"] == VERSION and visual["build"] == digest(ROOT / "client/dist/index.html")
    for row, check, (w, h, stage) in zip(visual["sizes"], read("browser")["layout"],
            ((1024, 768, 344), (1279, 800, 599), (1280, 800, 600), (1440, 900, 760)), strict=True):
        assert (row["w"], row["h"]) == (check["w"], check["h"]) == (w, h)
        assert row["reference"] == row["standard"] == check["standard"] == [
            [w, 38], [238, h-38], [stage, h-38], [440, h-38], [stage, 38], [stage, 36], [280, 26]]
        assert row["sha256"] == digest(QA / f"reference-{w}.png")
    assistant = read("assistant")
    assert all(assistant[k] for k in ("oneClick", "manualFallback", "directRetry", "removalIsolated", "defaultSkill"))
    assert all(assistant[k] for k in ("saveAndAttach", "singleReattached", "mixedRechecked"))
    data = read("data-browser")
    assert data["multi"] == dict(selected=3, scopePuts=1, generationChange=1, blankOrReplaced=0)
    assert data["overlapRejectedBeforeSend"] and data["bridgePayloads"]
    assert assistant["deltaUnits"] < assistant["promptUnits"] < assistant["restoredUnits"] <= 240000
    assert read("batch")["resultLabels"]["uuidNavigation"]
    environment = read("environment")
    assert all(environment[k] for k in ("explicitOnly", "diagnosticCopy", "blockedWhileBusy", "cardStable"))
    assert environment["probeCopies"] == [
        "output_probe_write_failed", "output_probe_read_failed", "output_probe_cleanup_failed"
    ]
    assert read("recovery-chrome")["injected"] == ["sheet", "app"]
    assert read("recovery-chrome")["expectedErrors"] == 2
    assert all(read("assistant-panel")[k] for k in ("sheetOnly", "drafts", "attachments", "messages", "manualChoice"))
    layout = read("sheet-layout")["checks"]
    assert len(layout) == 12 and all(c["format"] <= 1 and c["aux"] <= 1 and c["min"] >= 28 for c in layout)
    return counts


def tests():
    result = {}
    for name, pattern in (("server", r"Ran (\d+) tests"), ("desktop", r"통과:\s*(\d+)"),
                          ("client", r"pass (\d+)"), ("packaging", r"Ran (\d+) tests")):
        report = (QA / (name + "-tests.txt")).read_text(encoding="utf8")
        result[name] = int(re.search(pattern, report)[1])
        if name in ("packaging", "server"):
            assert report.strip().endswith("OK")
        elif name == "client":
            assert "fail 0" in report and "skipped 0" in report
        else:
            assert re.search(r"실패:\s*0,", report) and re.search(r"건너뜀:\s*0,", report)
    sdk = (QA / "sdk-python.txt").read_text(encoding="utf8")
    assert sdk.strip().endswith("OK")
    result["sdk"] = int(re.search(r"Ran (\d+) tests", sdk)[1])
    trial = read("sdk-container")
    assert trial["columns"] > 2000 and trial["rows"] == 5000 and trial["chunks"] > 1
    assert trial["progress_percent"] == 100 and not trial["RemainingProcesses"]
    assert 0 < trial["Sample"]["PeakMemoryBytes"] <= (2 << 30)
    return result


def native_evidence(setup, proof, assistant):
    """설치본의 실제 창 DPI별로 분리한다. 웹 배율 모의 시험은 등록할 수 없다."""
    dpi = assistant["approval"]["main_dpi"]
    assert dpi == assistant["approval"]["dialog_dpi"] and dpi > 0
    split = assistant["native_split"]
    assert all(m["hit"] and abs(m["dpr"] * 96 - dpi) < 0.01 for m in split.values())
    assert abs(split["after"]["pane"] - split["before"]["pane"] - 24) < 2
    assert assistant["approval"]["full_code_utf16"] > 0
    folder = QA / "windows-dpi" / str(dpi)
    assert not folder.parent.is_symlink() and not folder.parent.is_junction()
    assert not folder.is_symlink() and not folder.is_junction()
    folder.mkdir(parents=True, exist_ok=True)
    files = ("assistant-native-layout.png", "assistant-approval.png", "assistant-approval-end.png",
             "batch-approval.png", "installed-core.json", "installed-core-proof.json")
    def approved(name):
        return (QA / "installed-controls" if name.endswith(".png") else QA) / name
    hashes = {name: digest(approved(name)) for name in files}
    for name in files:
        dest = folder / name
        if dest.exists() or dest.is_symlink():
            assert dest.is_file() and not dest.is_symlink() and dest.stat().st_nlink == 1
        dest.write_bytes(approved(name).read_bytes())
        assert digest(dest) == hashes[name]
    assert proof["setup_sha256"] == setup["sha256"]
    assert hashes["installed-core.json"] == proof["receipt_sha256"].lower()
    return {"dpi": dpi, "sha256": hashes}


def published(name):
    trial = read(name)
    assert not trial.get("candidate", False) and not trial.get("remaining_processes", 0)
    assert trial["network"] == dict(external=0, ws=0, errors=0, exceptions=0)
    for key, file in (("host_sha256", "ArkFlow.dll"), ("exe_sha256", "ArkFlow.exe")):
        assert trial[key] == digest(SITE / "publish" / file)
    return trial


def sheet_gate():
    sheet = published("sheet-ux")["checks"]
    assert sheet["persisted"] and all(sheet["assistant"].values())
    assert sheet["format"]["visible"] == 19 and sheet["format"]["minHeight"] >= 28
    assert sheet["immediate"]["intermediate"] == 0
    assert set(sheet["externalInputs"]) == {"sheet-address", "sheet-value", "ai-input", "search-input", "name-input"}
    for label in ["first", "second"]:
        typed = sheet[label]
        assert typed["pre"]["grid"] and typed["pre"]["headers"] and typed["painted"] > typed["pre"]["value"]
        assert all(typed[k] for k in ("direct", "ime", "overwrite", "escape"))
    assert sheet["reopen"]["value"] > 0
    for cell, added in (("CV1", "CW1"), ("F1000", "A1001")):
        edge = sheet[cell]
        assert edge["arrow"] == cell and edge["added"] == added and edge["value"] == 9
        assert edge["filledUndoRedo"] == edge["emptyUndoRedo"] == 2
    growth = sheet["expansion"]
    assert growth["undoRedo"] and growth["reopened"] and (growth["rows"], growth["columns"]) == (1500, 126)
    assert growth["verified"] == {"DK1200": 21, "DL1200": 42, "DP1200": 84}
    recovery = published("recovery-exe")
    assert recovery["expectedErrors"] == 2 and recovery["injected"] == ["sheet", "app"]
    assert recovery["checks"] == read("recovery-chrome")["checks"]
    assert recovery["checks"]["diagnosticAllowlist"] and recovery["checks"]["appRetry"]
    large = published("large-xlsx")["checks"]
    for asset in (growth, large["input"], large["output"]):
        assert Path(asset["file"]).name == asset["file"] and digest(QA / asset["file"]) == asset["sha256"]
    grid = large["integrity"]
    assert (grid["rows"], grid["columns"], grid["positions"]) == (2000, 120, 240000)
    assert grid["source_values"] == grid["saved_values"] == grid["exported_values"] == 239999
    assert grid["formula_cells"] == 1999 and grid["merged"] == "A1:B1" and grid["styled_headers"] == 119
    assert grid["edited"] == 7 and grid["cached"] == 4800477 and grid["changed_cell"] == "DK1200"
    assert large["memory"]["samples"] > 0 and large["memory"]["peak_private_bytes"] > 0
    assert all(m > 0 for m in large["ms"].values())
    return dict(layout=sheet["format"], expansion=growth, large=large)


def upgrade_trial(item, name, result):
    file = QA / result["file"]
    assert file.name == f"life-v122-{item['scenario']}-{name}.json"
    assert result["sha256"].lower() == digest(file)
    trial = published(file.stem)
    assert trial["phase"] == {"after_upgrade":"first", "cleanup":"cleanup", "after_reinstall":"repeat"}[name]
    assert trial["remaining_processes"] == 0
    current = item["environments"]["current"]["environment_sha256"]
    assert current == json.loads((ROOT / "server/analysis.lock.json").read_bytes())["environment_sha256"]
    assert trial["pre_launch_present"] and trial["reused"]
    assert not trial.get("pre_launch_absent") and not trial.get("prewarmed")
    assert trial["before"] == trial["after"] == [current]
    if name == "cleanup":
        assert trial["cleanup_disabled"]
        assert (QA / f"life-v111-{item['scenario']}-cleanup/assistant-clean.png").stat().st_size > 2000
        return
    assert any(r["manual"] for r in trial["clipboard_probe"])
    assert trial["approval"]["approved"] and trial["approval"]["before_runs"] == 0
    run = trial["sdk"]
    assert run["columns"] == 2001 and run["rows"] == 512 and run["subtotal"] == sum(range(512))
    assert run["chunks"] > 1 and run["progress"] == 100 and 0 < run["peak"] <= 2 << 30
    assert run["outputs"] == 5 and run["large"] > 16 << 20
    assert trial["large_result"] == dict(columns=["left", "right", "value"], scan_limit=True, rows=2)


def preservation(item, steps):
    old, new = item["snapshot"], item["after_upgrade"]
    assert old["user_version"] == 2 and old == new and len(old["tables"]) == 5
    assert set(old["hashes"]) == {"bootstrap", "database", "attachment", "source_a", "source_b", "result", "skill", "storage", "legacy_stdout"}
    assert item["expired"] == dict(stdout=404, stderr=404)
    assert item["profile_volume"] != item["data_volume"] if item["scenario"] == "custom" else item["profile_volume"] == item["data_volume"]
    assert item["backups"] == 2 and set(item["backup_steps"]) == set(steps)
    prior = []
    for phase, count in zip(steps, (0, 0, 1, 1, 1, 1, 1, 2, 2, 2, 2), strict=True):
        entry = item["backup_steps"][phase]
        assert entry["count"] == len(entry["files"]) == count
        assert entry["versions"] == [2, 2][:count]
        assert all(file in entry["files"] for file in prior)
        prior = entry["files"]
        assert sorted(f["schema_version"] for f in prior) == entry["versions"]
        for file in prior:
            assert file["rows"] == {k: v["rows"] for k, v in old["tables"].items()}
            assert all(re.fullmatch("[a-f0-9]{64}", file[k]) for k in ("sha256", "metadata_sha256", "name_sha256"))
    return dict(steps=len(steps), backups=[2, 2], database_unchanged=True, unchanged_files=len(new["hashes"]),
                expired=item["expired"], legacy_log=old["hashes"]["legacy_stdout"], cleanup_disabled=True,
                environment_reused=True, environment_files=item["environments"]["current"]["files"],
                identity_sha256=item["environments"]["current"]["identity_sha256"],
                rows={k: v["rows"] for k, v in new["tables"].items()})


def conversions():
    raw = published("raw-grid")
    assert raw["database"] == dict(before=1, after=2, legacy=3, raw=2, backup=True)
    assert raw["checks"]["revoked_and_reattached"] and raw["range_history"] == ["A1:F13","A1:F12","A1:G12","A1:F12"]
    assert raw["approval"]["input_count"] == 5 and raw["approval"]["before_runs"] == 0
    assert raw["python"]["schema"] == [2,2,1,1,1] and raw["python"]["value"] == 31.5
    assert raw["jumps"] == {"Before!A2":17, "Before!D1":19, "Before!G1":23, "'Data Sheet'!B2":41, "Sheet1!E4":31.5}
    assert len(raw["pages"]) > 1 and all(page["utf16"] <= 240000 for page in raw["pages"])
    assert raw["first_prompt"]["units"] <= 240000 and raw["pages"][-1]["next"] is None
    csv = published("csv-sheet")
    multi = csv["multi"]
    assert multi["count"] == 3 and multi["generation"] == multi["previous"] + 1
    assert multi["scope_puts"] == 1 and multi["overlap_blocked"]
    assert csv["tamper"] == dict(single="INVALID_OUTPUT", batch="INVALID_OUTPUT")
    assert csv["documents"] == 6 and csv["source_hashes_preserved"]
    assert set(csv["conversions"]) == {"single","batch","plain"}
    for export in csv["conversions"].values():
        assert re.fullmatch(r"export-[a-f0-9]{32}\.xlsx", export["file"])
        assert digest(SITE/"exports"/export["file"]) == export["sha256"]
        assert export["xml"] == dict(entries=5,cells=27,numbers=4,formulas=0,external=0,hidden=0)
        assert export["preamble"] == 3 and export["reopened"] == 2
    return dict(raw=raw["database"], pages=raw["pages"], jumps=raw["jumps"], csv=csv["conversions"], multi=multi)


def performance():
    results = {}
    for version in ("v120", "v122"):
        data = read("perf-" + version)
        target = SITE.parent / version / "publish"
        assert data["version"] == version and data["remaining"] == 0
        assert data["network"] == dict(external=0, ws=0, errors=0, exceptions=0)
        assert data["exe"] == digest(target / "ArkFlow.exe") and data["host"] == digest(target / "ArkFlow.dll")
        assert len(data["samples"]) == 3 and data["csv"] >= 100 and data["bytes"] >= 100 << 20
        assert set(data["median"]) == {"approval_wait_ms", "after_approve_ms", "review_ms", "total_ms", "net_ms"}
        for sample in [data["warmup"], *data["samples"]]:
            assert all(sample[k] >= 0 for k in data["median"])
            assert sample["net_ms"] == sample["approval_wait_ms"] + sample["after_approve_ms"]
            assert sample["total_ms"] == sample["net_ms"] + sample["review_ms"]
        for key, value in data["median"].items():
            assert value == sorted(sample[key] for sample in data["samples"])[1]
        results[version] = data
    for field in ("codeHash", "csv", "bytes"):
        assert results["v120"][field] == results["v122"][field]
    return {v: data["median"] for v, data in results.items()}


def timeline(setup):
    proof = read("installed-timeline-proof")
    assert proof["setup_sha256"] == setup["sha256"]
    assert proof["receipt_sha256"].lower() == digest(QA / "timeline-installed/assistant-accept.json")
    results = {}
    for folder in ("timeline", "timeline-installed"):
        trial = published(folder + "/assistant-accept")
        item = trial["timeline"]
        assert item["track"]["total"] == item["track"]["completed"] == 200
        assert {"env_check", "staging", "awaiting_approval", "running"} <= set(item["track"]["phases"])
        assert item["one_click"] and item["row"] and item["chip"]
        assert len(item["history"]) == 3 and all(27 <= row["height"] <= 29 for row in item["history"])
        assert item["stderr"]["raw"] and item["stderr"]["bytes"] > 0
        assert all(item["picker"][key] for key in ("empty", "focus", "no_match"))
        for name in ("track", "result", "output-row", "output-chip", "history", "stderr",
                     "empty-picker", "search", "approval", "failure-approval"):
            assert (QA / folder / ("assistant-" + name + ".png")).stat().st_size > 2000
        if folder == "timeline-installed":
            assert (QA / folder / "assistant-approval-end.png").stat().st_size > 2000
        results[folder] = item
    return results


def verify():
    if not __debug__:
        raise RuntimeError("Assertions must be enabled")
    setup = read("package-audit")["installer"]
    assert digest(SITE / "dist" / setup["file"]) == setup["sha256"]
    installed = read("installed")
    assert installed["installer"] == setup and installed["status"] == "PASS"
    assert installed["current_files"] == read("bundle")["files"] + 1
    assert installed["publish_list_sha256"] == digest(QA / "SHA256SUMS.txt")
    lifecycle = read("install")
    assert lifecycle["status"] == "PASS" and lifecycle["setup_sha256"] == setup["sha256"]
    assert {item["scenario"] for item in lifecycle["profiles"]} == {"default", "custom"}
    upgrades = {}
    for item in lifecycle["profiles"]:
        snap = item["snapshot"]
        assert snap["user_version"] == 2 and len(snap["tables"]) == 5
        assert item["cleaned"] and item["backup_failure_aborted"] and item["project_reopened"]
        assert item["installation_count"] == 3 and item["removal_count"] == 2
        assert item["status"] == "PASS" and item["isolated"] and not item["admin"] and not item["cleanup_issues"]
        assert item["from_version"] == "1.2.0" and item["to_version"] == VERSION
        assert item["previous_backup_failure_aborted"]
        assert item["previous_sha256"] == item["previous"]["installer_sha256"]
        assert item["previous_sha256"].lower() == "4560b0641c89d9a3be71997235dd205a0e6bf1c6941aaadbcbcb9b11627feba0"
        steps = "seed previous_blocked upgrade after_upgrade cleanup blocked uninstall reinstall reopen after_reinstall final_uninstall".split()
        upgrades[item["scenario"]] = preservation(item, steps)
        assert item["environment_steps"] == dict.fromkeys(steps, "current")
        assert item["preserved"] == steps[1:] and snap["hashes"]
        assert set(item["environments"]) == {"current"}
        current = item["environments"]["current"]
        assert current["environment_sha256"] == "091c833348c6a9c05b0809ba7e96ea90eb98fa7454ea84c934a536e6911d2075"
        assert current["files"] == 5690 and current["sdk_sha256"] == digest(ROOT / "desktop/analysis/arkflow.py")
        for version in ("v120", "v122"):
            pack = SITE.parent / version / "publish/analysis-pack"
            assert current["sdk_sha256"] == digest(pack / "arkflow.py")
            assert current["environment_sha256"] == digest(pack / "manifest.json")
        for key in ("identity_sha256", "owner_sha256"):
            assert re.fullmatch("[a-f0-9]{64}", current[key])
        assert [row[0] for row in current["identity"]] == ["marker", "engine", "sdk"]
        # 5,690개 파일과 .complete의 파일 ID, 생성·수정 시각 전체가 동일해야 한다.
        assert item["environment_identity"] == dict.fromkeys(steps, item["environments"])
        assert set(item["trials"]) == {"after_upgrade", "cleanup", "after_reinstall"}
        for name, result in item["trials"].items():
            upgrade_trial(item, name, result)
    native = {name: published("published-" + name) for name in ("m2", "m3", "m4", "v111", "tabular")}
    about_exe(native["m3"], "published")
    assert native["m2"]["launches"] == 4 and native["m2"]["checks"]["timeout"]["stale_reply_rejected"]
    assert native["m3"]["approval"]["before_runs"] == 0 and not native["m3"]["jump_errors"]
    assert native["m3"]["jump"] == {"address": "E4", "value": "31.5"}
    assert native["m4"]["resumed"]["preserved"] == 14 and native["m4"]["resumed"]["reapproved"] == 16
    assert native["v111"]["native_copy"]["restored"] and native["v111"]["native_copy"]["match"]
    assert native["v111"]["sdk"]["subtotal"] == sum(range(512))
    trial = native["v111"]
    expected = json.loads((ROOT / "server/analysis.lock.json").read_bytes())["environment_sha256"]
    assert trial["phase"] == "probe" and trial["pre_launch_absent"] and trial["prewarmed"] and trial["reused"]
    assert trial["before"] == trial["after"] == [expected]
    assert trial["repaired"] and trial["native_diagnostic"]["restored"] and trial["native_diagnostic"]["match"]
    assert trial["probe"] == dict(installed=True, repaired=True, checks_empty=True, marker_replaced=True)
    assert native["tabular"] == read("tabular-accept")
    assert read("bundle")["version"] == VERSION
    assert read("web-sha256") == {p.relative_to(ROOT/"client/dist").as_posix(): digest(p)
                                 for p in (ROOT/"client/dist").rglob("*") if p.is_file()}
    assert read("web-sha256") == {p.relative_to(SITE/"publish/wwwroot").as_posix(): digest(p)
                                 for p in (SITE/"publish/wwwroot").rglob("*") if p.is_file()}
    tabular = read("tabular-accept")
    assert not any(tabular["network"].values()) and tabular["cp949Preview"]
    assert tabular["host_sha256"] == digest(SITE / "publish/ArkFlow.dll")
    assert tabular["directRetry"] and tabular["drafts"] and tabular["ambiguous"]
    assert tabular["scopeChanged"]["leak"] == 0 and tabular["remaining_processes"] == 0
    assert tabular["completePages"] == dict(columns=2000, rows=50)
    assert all(page["units"] <= 240000 for page in tabular["pages"])
    assert tabular["widths"] == [300, 301, 2000]
    assert set(tabular["encodings"]) == {"cp949", "utf-16-le", "utf-16-be"}
    # 작업 표시줄 고정은 사용자 환경이 바뀌므로 별도 선택 시험으로만 판정한다.
    if (QA / "shell.json").exists():
        shell = read("shell")
        assert shell["status"] == "PASS" and shell["remaining_pins"] == 0
        assert shell["direct_icons"] == shell["start_menu_icons"] == shell["pin_icons"] == 1
        assert shell["auxiliary_icons"] == 0 and shell["temporary_link_removed"]
    proof = read("installed-core-proof")
    assert proof["setup_sha256"] == setup["sha256"]
    assert proof["receipt_sha256"].lower() == digest(QA / "installed-core.json")
    reports = {item["stage"]: item["report"] for item in read("installed-core")}
    for report in reports.values():
        assert report["exe_sha256"] == digest(SITE / "publish/ArkFlow.exe")
        assert report["host_sha256"] == digest(SITE / "publish/ArkFlow.dll")
        assert not any(report["network"].values()) and not report["remaining_processes"]
    assistant, batch = reports["m3"], reports["m4"]
    about_exe(assistant, "installed")
    assert assistant["approval"]["before_runs"] == 0 and not assistant["jump_errors"]
    assert batch["resumed"]["preserved"] == 14 and batch["resumed"]["reapproved"] == 16
    flows = {flow["kind"]: flow for flow in batch["flows"]}
    assert [flows[k]["approvals"] for k in ("normal", "resume")] == [3, 4]
    assert all(flows[k]["independent_total"] == 1395 for k in ("normal", "resume"))
    assert flows["normal"]["summary_sha256"] == flows["resume"]["summary_sha256"]
    # 게시 EXE와 설치 EXE는 같은 파일명으로 화면을 남기므로 설치 직후의 사본만 대조한다.
    controls = QA / "installed-controls"
    for receipt in ("installed-core.json", "installed-core-proof.json"):
        assert digest(controls / receipt) == digest(QA / receipt)
    for shot in ("assistant-approval", "assistant-approval-end", "batch-approval",
                 "assistant-native-layout", "assistant-web-scale-125", "assistant-web-scale-150"):
        assert (controls / (shot + ".png")).stat().st_size > 24000, shot
    assert digest(controls / "assistant-approval.png") != digest(controls / "assistant-approval-end.png")
    assert assistant == read("installed-controls/assistant-accept")
    assert batch == read("installed-controls/batch-accept")
    assert len(batch["registrations"]) == 9
    variable, = (case for case in batch["registrations"] if case["kind"] == "ragged")
    assert variable["state"] == "failed" and variable["error"] == "INVALID_OUTPUT"
    assert {p["after"]["dpr"] for p in assistant["emulated_web_only"]} == {1.25, 1.5}
    result = dict(setup=setup, upgrades=upgrades, timeline=timeline(setup), performance=performance(),
                  conversions=conversions(), sheets=sheet_gate(), chrome=chrome(), tests=tests(), contract=contract(),
                  native=native_evidence(setup, proof, assistant),
                  windows_dpi=[assistant["approval"]["main_dpi"],assistant["approval"]["dialog_dpi"]],
                  web_only_dpr=[p["after"]["dpr"] for p in assistant["emulated_web_only"]],
                  pending=["other Windows DPI settings", "separate offline OS account",
                           "analysis license reviews (3)", "code signing"])
    (QA / "rc-check.json").write_text(json.dumps(result, indent=2) + "\n", encoding="utf8")
    print(result["tests"], result["contract"]["access"], "Chrome", len(result["chrome"]), "DPI", result["windows_dpi"])


if __name__ == "__main__":
    verify()
