"""PKG-02. 합성 RC 설치본의 논리 행·디스크 파일·검증된 백업을 각각 대조한다."""
import argparse
from contextlib import closing
import ctypes
import base64
import hmac
import http.client
import secrets
import subprocess
import threading
from functools import cache
import hashlib
from io import BytesIO
import json
from pathlib import Path
import re
import stat
import sqlite3
import struct
import sys
import zlib


REPO = Path(__file__).resolve().parents[3]
QA = REPO / "sandbox/v122"
PREVIOUS = REPO / "sandbox/v120"
PREVIOUS_LEDGER = "91c42fbe335dfb68db349a0635c61696f3d952f3a7c0643e9200333c470a0e6c"
PINNED_ENVIRONMENT = "091c833348c6a9c05b0809ba7e96ea90eb98fa7454ea84c934a536e6911d2075"
CURRENT = json.loads((REPO / "server/analysis.lock.json").read_bytes())["environment_sha256"]
TABLES = ("projects", "documents", "ai_tables", "attachments", "revisions")


def require(condition, message):
    if not condition:
        raise ValueError(message)


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def paths(args):
    buf = ctypes.create_unicode_buffer(32768)
    length = ctypes.windll.kernel32.GetTempPathW(len(buf), buf)
    require(0 < length < len(buf), "시험 폴더 확인 실패")
    temp = Path(buf.value)
    require(re.fullmatch(r"[0-9a-f]{32}", args.profile_id), "격리 ID가 필요합니다.")
    profile = temp / ("ArkFlow-M1C-" + args.profile_id)
    exe = temp / ("ArkFlow-Install-" + profile.name) / "ArkFlowApp/current/runtime/python.exe"
    other = QA / ("profiles" if args.fresh else "legacy/sandbox/m1c/profiles") / args.profile_id
    root = profile if args.scenario == "default" else other
    for place in (profile, root):
        require(place.is_absolute() and place.is_dir() and place.resolve(strict=True) == place,
                "격리 경로가 일치하지 않습니다.")
        for path in (*place.parents, place):
            require(not path.is_symlink() and not path.is_junction(), "연결 경로는 허용하지 않습니다.")
    if args.mode == "previous":
        return exe.parents[2], root
    pointer = profile / "bootstrap.json"
    require(pointer.is_file() and pointer.resolve(strict=True) == pointer, "설치 설정 누락")
    require(json.loads(pointer.read_bytes()) == {"data_root": str(root)}, "시험 설정이 다릅니다.")
    require((root / "Workspace/arkflow.sqlite3").is_file(), "시험 DB 누락")
    if args.mode in ("seed", "expired"):
        require(Path(sys.executable) == exe and exe.resolve(strict=True) == exe, "설치된 Python이 아닙니다.")
    return pointer, root


def png():
    def chunk(label, value):
        return (struct.pack(">I", len(value)) + label + value
                + struct.pack(">I", zlib.crc32(label + value)))

    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(b"\x00\x21\x78\xaa")) + chunk(b"IEND", b""))


def seed(root):
    # 별도의 설치본으로 실행한 분석 결과에 정상 저장 경로로 이미지를 한 장 첨부한다.
    from server.storage.database import Database
    from server.storage.files import Storage
    from server.storage.images import put_image
    from server.storage.skills import Skills
    from server.storage.tree import TreeStore

    with Database(root) as db:
        tree = TreeStore(db)
        tree.storage = storage = Storage(db)
        project, = tree.list_projects()["items"]
        require(project["name"] == "Sample", "설치본 분석 프로젝트 확인 실패")
        results = list((storage.base(project["id"]) / "Data_Folder/output").glob("*/verified.json"))
        require(len(results) == 1, "설치본 실행 결과 누락")
        sheet = tree.create_document(project["id"], "sheet", "Image")["id"]
        blob = png()
        image = put_image(tree, sheet, ("sample.png", hashlib.sha256(blob).hexdigest(), BytesIO(blob)))
        anchor = dict(sheet_id="s1", attachment_id=image["id"], anchor=dict(row=1, col=2, width=40, height=25))
        book = dict(sheetOrder=["s1"], sheets={"s1": {"name": "Sheet1"}}, images=[anchor])
        saved = tree.save_document(sheet, 1, dict(workbook=book, attachment_ids=[image["id"]]), [], [])
        require(saved["version"] == 2 and saved["attachment_ids"] == [image["id"]], "이미지 저장 실패")
        skill = Skills(storage, lambda _: None).create("표본 규칙", "원본 값과 단위를 확인합니다.")
        require(skill["body"], "스킬 저장 실패")
        version, limit = storage.quota.info()
        require(storage.quota.update(limit - 1_000_000, version)["version"] == version + 1, "설정 저장 실패")


def catalog(db):
    return db.execute(
        "SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY type,name"
    ).fetchall()


@cache
def expected_catalog():
    ddl = Path("publish/server/storage/schema.sql")
    require(digest(QA / ddl) == digest(PREVIOUS / ddl), "두 게시본의 저장소 DDL 불일치")
    with closing(sqlite3.connect(":memory:")) as probe:
        probe.executescript((QA / ddl).read_text(encoding="utf8"))
        return catalog(probe)


def snapshot_db(path):
    # 종료 후 디스크에 확정된 스냅샷만 검사하며 조회가 WAL을 만들지 않도록 한다.
    sidecar = path.with_name(path.name + "-wal")
    require(not sidecar.exists() or not sidecar.stat().st_size, "미확정 WAL 발견")
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro&immutable=1", uri=True)) as db:
        version, = db.execute("PRAGMA user_version").fetchone()
        require(version == 2 and catalog(db) == expected_catalog(), "DB 버전 또는 카탈로그 불일치")
        require(db.execute("PRAGMA integrity_check").fetchall() == [("ok",)] and
                not db.execute("PRAGMA foreign_key_check").fetchone(), "DB 무결성 오류")
        tables = {row[0] for row in db.execute(
            "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'")}
        require(tables == set(TABLES), "사용자 테이블 불일치")
        rows = {}
        for name in TABLES:
            data = db.execute(f"SELECT * FROM {name} ORDER BY 1,2").fetchall()
            require(data, "저장 자료 누락")
            raw = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            rows[name] = {"rows": len(data), "sha256": hashlib.sha256(raw).hexdigest()}
        require(rows["ai_tables"]["rows"] == 2 and db.execute(
            "SELECT COUNT(*) FROM ai_tables WHERE result_json IS NOT NULL AND error_code IS NULL"
        ).fetchone() == (2,), "표 추출값 누락")
        return version, rows


def backup_receipts(backups, rows, expected):
    copies = sorted(backups.glob("*.sqlite3"))
    entries = set(backups.iterdir()) if backups.exists() else set()
    require(len(copies) == len(expected) and
            entries == set(copies) | {copy.with_suffix(".sqlite3.json") for copy in copies},
            "백업 수 또는 원장 수 불일치, 미확정 파일 잔존")
    files = []
    for copy in copies:
        sidecar = copy.with_suffix(".sqlite3.json")
        for path in (copy, sidecar):
            require(path.is_file() and path.resolve(strict=True) == path and path.stat().st_nlink == 1,
                    "백업 또는 원장 경로 불일치")
        version, actual = snapshot_db(copy)
        meta = json.loads(sidecar.read_bytes())
        require(actual == rows and meta == {
            "schema_version": version, "sha256": digest(copy),
            "rows": {name: item["rows"] for name, item in rows.items()},
        }, "백업 버전·행·해시 대조 실패")
        files.append(dict(meta, metadata_sha256=digest(sidecar), name_sha256=hashlib.sha256(copy.name.encode()).hexdigest()))
    versions = sorted(item["schema_version"] for item in files)
    require(versions == expected, "백업 스키마 전이 불일치")
    return dict(count=len(copies), versions=versions, files=files)


def snapshot(pointer, root, count):
    workspace = root / "Workspace"
    db = workspace / "arkflow.sqlite3"
    version, rows = snapshot_db(db)
    # 업그레이드와 재설치 전 백업은 모두 동일한 버전이다. 최초 기동 시 추가 이관은 없어야 한다.
    expected = [2, 2]
    require(0 <= count <= len(expected) and version == 2, "단계별 저장소 버전 불일치")
    receipts = backup_receipts(workspace / "backups", rows, expected[:count])
    project, = (workspace / "projects").iterdir()
    data = project / "Data_Folder"
    sources = [data / group / "sample.csv" for group in ("Group_A", "Group_B")]
    require([path.read_text().splitlines()[1] for path in sources] == ["17", "29"], "원본 불일치")
    output, = (data / "output").glob("*/verified.json")
    proof = json.loads(output.read_bytes())
    require(proof["values"] == [17, 29] and proof["cell"]["source_cell"] == "Sheet1!E4", "분석 결과 불일치")
    attachment, = (workspace / "objects").glob("*/*")
    require(attachment.read_bytes() == png() and digest(attachment) == attachment.name, "첨부 바이트 불일치")
    skill, = (root / "Skills").glob("*.md")
    settings = root / "Settings/storage.json"
    require(json.loads(settings.read_bytes())["version"] >= 2, "설정 변경 누락")
    logfile = project / ".internal/executions" / output.parent.name / "stdout.log"
    require(logfile.is_file() and logfile.stat().st_nlink == 1 and logfile.resolve() == logfile and
            b"Verified Sheet1!E4 31.5 mm 10" in logfile.read_bytes(), "기존 실행 로그 누락")
    properties = {
        "legacy_stdout": logfile, "bootstrap": pointer, "database": db, "attachment": attachment, "source_a": sources[0],
        "source_b": sources[1], "result": output, "skill": skill, "storage": settings,
    }
    state = dict(user_version=version, tables=rows, hashes={key: digest(path) for key, path in properties.items()})
    return dict(snapshot=state, backups=receipts)


def tree_hashes(root, identities=None):
    require(root.is_absolute() and root.resolve(strict=True) == root and root.is_dir(), "격리 루트 확인 실패")
    entries = {}
    pending = [root]
    while pending:
        for path in pending.pop().iterdir():
            info = path.lstat()
            require(not info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT, "연결된 설치 경로")
            if stat.S_ISDIR(info.st_mode):
                pending.append(path)
                continue
            require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, "설치 트리 일반 파일 확인 실패")
            name = path.relative_to(root).as_posix()
            entries[name] = digest(path)
            if identities is not None:
                identities[name] = (info.st_dev, info.st_ino, info.st_birthtime_ns, info.st_mtime_ns)
    return entries


def previous(path):
    proof = PREVIOUS / "evidence"
    record = proof / "velopack.json"
    require(digest(record) == PREVIOUS_LEDGER, "기준판 원장 불일치")
    manifest = json.loads(record.read_bytes())
    hashes = proof / "SHA256SUMS.txt"
    require(digest(hashes) == manifest["publish_list_sha256"], "기준판 게시 해시 불일치")
    expected = {item: value for value, item in (line.split("  ", 1)
                                               for line in hashes.read_text(encoding="utf8").splitlines())}
    require(path.resolve(strict=True) == path, "기준판 설치 경로 불일치")
    for launcher in ("ArkFlow.exe", "Update.exe"):
        file = path / launcher
        require(file.is_file() and not file.is_symlink() and file.stat().st_nlink == 1 and
                digest(file) == manifest["managed"][launcher], "설치 관리 파일 불일치")
    expected["sq.version"] = manifest["managed"]["current/sq.version"]
    require(tree_hashes(path / "current") == expected, "이전 설치 내용이 기준판과 다릅니다.")
    return dict(files=len(expected), installer_sha256=manifest["installer"]["sha256"],
                exe_sha256=expected["ArkFlow.exe"], host_sha256=expected["ArkFlow.dll"])


def environments(root):
    """동일 환경의 두 게시 원장과 파일 5,690개 및 완료 표식의 식별자를 매 단계 대조한다."""
    directory = root / "Analysis/environments"
    require(directory.resolve(strict=True) == directory and directory.is_dir(), "분석 위치 불일치")
    require({p.name for p in directory.iterdir()} == {PINNED_ENVIRONMENT}, "추가 설치 또는 환경 누락")
    manifest = Path("publish/analysis-pack/manifest.json")
    require(digest(PREVIOUS / manifest) == PINNED_ENVIRONMENT == CURRENT, "이전 환경 고정값 불일치")
    return {"current": environment(directory / CURRENT, QA / manifest, CURRENT)}


def environment(path, manifest, fingerprint):
    require(digest(manifest) == fingerprint, "분석팩 고정값 불일치")
    expected_files = json.loads(manifest.read_bytes())["files"]
    identities = {}
    hashes = tree_hashes(path, identities)
    stamp = hashes.pop(".complete", None)
    marker = path / ".complete"
    require(stamp and re.fullmatch(r"S-\d+(?:-\d+)+:" + fingerprint, marker.read_text(encoding="ascii")),
            "환경 소유권 표식 불일치")
    require(len(hashes) == 5690 and hashes == expected_files, "분석 파일 누락·변조 또는 미등록 파일")
    identity = json.dumps(identities, sort_keys=True, separators=(",", ":")).encode()
    return dict(
        environment_sha256=fingerprint, files=len(hashes), owner_sha256=stamp,
        sdk_sha256=hashes["Lib/site-packages/arkflow.py"],
        identity_sha256=hashlib.sha256(identity).hexdigest(),
        identity=[(label, str(identities[name][1]), str(identities[name][3]))
                  for label, name in [("marker", ".complete"), ("engine", "python.exe"),
                                      ("sdk", "Lib/site-packages/arkflow.py")]])


def expired(root):
    """설치본 서버를 새 합성 세션으로 기동해 지난 실행의 두 로그 API가 모두 404인지 확인한다."""
    output, = (root / "Workspace/projects").glob("*/Data_Folder/output/*/verified.json")
    execution = output.parent.name
    require(re.fullmatch("[a-f0-9-]{36}", execution), "이전 실행 ID 불일치")
    nonce = secrets.token_bytes(32)
    handshake = dict(v=1, nonce=base64.urlsafe_b64encode(nonce).decode().rstrip("="), host_token=secrets.token_urlsafe(32))
    with subprocess.Popen([sys.executable, "-I", "-B", "-m", "server", "--data-root", str(root)],
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          creationflags=subprocess.CREATE_NO_WINDOW) as child:
        timer = threading.Timer(30, child.kill)
        timer.start()
        try:
            child.stdin.write(json.dumps(handshake).encode() + b"\n")
            child.stdin.flush()
            reply = json.loads(child.stdout.readline())
            port, session = reply["port"], reply["session_token"]
            proof = hmac.digest(nonce, f"v1|{port}|{session}".encode(), "sha256").hex()
            require(reply["ready"] and hmac.compare_digest(proof, reply["proof"]), "기동 인증 실패")

            def get(path):
                with closing(http.client.HTTPConnection("127.0.0.1", port, timeout=5)) as conn:
                    conn.request("GET", "/api/v1" + path, headers={
                        "Origin": "https://arkflow.example", "Authorization": "Bearer " + session})
                    response = conn.getresponse()
                    return response.status, json.loads(response.read())

            status, health = get("/health")
            require(status == 200 and health["version"] == "1.2.2" and health["schema_version"] == 2,
                    "설치된 서버 버전 또는 DB 확인 실패")
            result = {}
            for kind in ("stdout", "stderr"):
                status, data = get(f"/executions/{execution}/log?stream={kind}")
                require(status == 404 and data["error"]["code"] == "NOT_FOUND", "지난 실행 로그 조회가 거절되지 않았습니다.")
                result[kind] = status
            child.stdin.close()
            require(child.wait(timeout=8) == 0, "설치 서버 종료 실패")
            return result
        finally:
            timer.cancel()
            if child.poll() is None:
                child.kill()
                child.wait()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=("seed", "snapshot", "previous", "environments", "expired"))
    parser.add_argument("profile_id")
    parser.add_argument("scenario", choices=("default", "custom"))
    parser.add_argument("backups", type=int, choices=(0, 1, 2))
    parser.add_argument("--fresh", action="store_true")
    options = parser.parse_args()
    config, location = paths(options)
    if options.mode == "previous":
        result = previous(config)
    elif options.mode == "expired":
        result = expired(location)
    elif options.mode == "environments":
        result = environments(location)
    else:
        if options.mode == "seed":
            seed(location)
        result = snapshot(config, location, options.backups)
    print(json.dumps(result, sort_keys=True))
