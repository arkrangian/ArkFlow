"""AUD-01. 오프라인 분석팩 원장과 게시물의 전체 해시·고지 대조."""
from hashlib import file_digest
import json
from pathlib import Path
import shutil
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "desktop/analysis"))
from supplier_evidence import reviews

QA = ROOT / "sandbox/v122"
PACK = QA / "analysis-pack"
LOCK = ROOT / "server/analysis.lock.json"
GENERATOR = ROOT / "desktop/qa/m1b/acceptance.py"
AUDIT = QA / "evidence/analysis-suppliers.json"


def digest(path):
    with path.open("rb") as stream:
        return file_digest(stream, "sha256").hexdigest()


def check(condition, label):
    if not condition:
        raise ValueError("분석팩 검증 실패 " + label)


def verify_reviews(actual, expected):
    # 누락·변조 및 실제 재검토 증빙 없이 미결 상태만 해제한 경우를 모두 거절한다.
    check(actual == expected and len(actual) == 3 and
          {r["id"] for r in actual} == {"certifi", "openblas", "msvc"}, "공급물별 검토 근거")
    check(all(r["evidence_status"] == "DOCUMENTED" and r["status"] == "REVIEW" and
              r["evidence"] and r["version"] and r["sources"] and r["suppliers"] and
              r["summary"] and r["summary_sha256"] and
              (r["notices"] or r["id"] == "msvc" and r["notice_type"] == "redistribution_advisory")
              for r in actual), "고지와 재배포 권한 검토")


def verify_pack(folder):
    lock = json.loads(LOCK.read_bytes())["environment_sha256"]
    manifest = folder / "manifest.json"
    check(digest(manifest) == lock, "환경 목록")
    inventory = json.loads(manifest.read_bytes())
    suppliers = inventory["sources"]
    files = inventory["files"]
    pins = dict(line.split() for line in
                (ROOT / "desktop/analysis/suppliers.lock").read_text("ascii").splitlines())
    check(len(pins) == 8 and pins == {k: v["sha256"] for k, v in suppliers.items()}, "공급물")
    check(set(p.name for p in folder.iterdir()) == set(pins) | {"arkflow.py", "manifest.json"}, "구성")
    for name, sha in pins.items():
        check(digest(folder / name) == sha, name)
    sdk = digest(folder / "arkflow.py")
    check(files["Lib/site-packages/arkflow.py"] == sdk, "SDK")

    ledger = json.loads(AUDIT.read_bytes())
    check(ledger["sources"] == suppliers and ledger["environment_sha256"] == lock
          and ledger["file_count"] == len(files) and ledger["sdk_sha256"] == sdk, "원장")
    native = {name: sha for name, sha in files.items() if name.lower().endswith((".dll", ".exe", ".pyd"))}
    check({k: v["sha256"] for k, v in ledger["native"].items()} == native, "네이티브")
    check(all(info["notices"] for info in suppliers.values()), "공급물별 고지")
    notices = {key: files[key] for item in suppliers.values() for key in item["notices"]}
    check(ledger["notices"] == notices, "라이선스 원문")
    review = ledger["reviews"]
    verify_reviews(review, reviews(folder, suppliers, files, ledger["native"]))
    return {"environment_sha256": lock, "sdk_sha256": sdk, "suppliers": len(suppliers),
            "native": len(native), "notices": len(notices), "external_review": len(review),
            "documented": len(review),
            "ledger_sha256": digest(AUDIT)}


def publish_pack(target, *, trial=True):
    verify_pack(PACK)
    destination = target / "analysis-pack"
    if not destination.exists():
        shutil.copytree(PACK, destination)
    verify_pack(destination)
    shutil.copyfile(LOCK, target / "server/analysis.lock.json")
    if trial:
        shutil.copyfile(GENERATOR, target / "server/acceptance.py")
    notices = target / "notices/analysis"
    notices.mkdir(exist_ok=True, parents=True)
    shutil.copyfile(AUDIT, notices / AUDIT.name)
