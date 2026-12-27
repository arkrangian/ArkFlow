"""QA-01. 이전 시험물과 섞이지 않도록 진단·격리·작업대를 별도의 빈 폴더에 게시한다."""
import argparse
import json
from pathlib import Path
import shutil
import subprocess
import sys
import time
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[3]
sys.path[:0] = [str(ROOT / "desktop/qa"), str(ROOT / "server/tools")]
import analysis_audit
import bundle
import verify


def move_ready(source, destination):
    """Windows에서 새 바이너리를 잠시 읽는 동안만 최종 폴더 교체를 재시도한다."""
    for retry in range(9):
        try:
            return source.rename(destination)
        except OSError as error:
            if (getattr(error, "winerror", None) not in (5, 32, 33) or retry == 8
                    or destination.exists() or destination.is_symlink() or destination.is_junction()):
                raise
            time.sleep(0.05 * (retry + 1))


def build(kind, *, assistant=False, batch=False, release=False):
    subprocess.run([sys.executable, "-I", "-B", "version.py"], cwd=ROOT, check=True)
    workbench = kind == "workbench"
    isolated = kind == "isolation"
    milestone = "m5" if release else "m4" if batch else "m3" if assistant else "m2"
    qa = verify.RELEASE_ROOT if release else verify.RELEASE_ROOT / milestone
    base = qa if workbench else qa / kind
    if base.resolve() != base:
        raise ValueError("게시 위치 확인 필요")
    base.mkdir(parents=True, exist_ok=True)
    evidence = base / "evidence"
    evidence.mkdir(exist_ok=True)
    if isolated:
        shutil.copyfile(ROOT / "desktop/qa/m1b/Try-Isolation.cmd", base / "Try-Isolation.cmd")
    if workbench:
        entry = {"m2": "Try-Workbench.cmd", "m3": "Try-Assistant.cmd", "m4": "Try-Batch.cmd", "m5": "Try-V122.cmd"}
        script = ROOT / "desktop/qa" / milestone / entry[milestone]
        shutil.copyfile(script, base / script.name)
    target = base / "publish"
    if target.exists() and (not (target / "ArkFlow.exe").is_file() or target.is_junction() or target.is_symlink()):
        raise ValueError("게시 공간 확인 필요")
    with TemporaryDirectory(dir=base, prefix="build-") as temp:
        stage = Path(temp)
        out = stage / "publish"
        subprocess.run(["dotnet", "publish", "desktop/src/ArkFlow.Desktop/ArkFlow.Desktop.csproj", "-c", "Release",
                        "-r", "win-x64", "--self-contained", "true", "-p:DebugType=None", "-p:DebugSymbols=false",
                        "-p:NuGetAudit=false", "-p:RestoreLockedMode=true", f"-p:DiagnosticAcceptance={not workbench}",
                        f"-p:IsolationAcceptance={isolated}", "-o", out], cwd=ROOT, check=True)
        bundle.QA = stage
        sys.argv = ["bundle.py", "--publish"]
        bundle.main()
        analysis_audit.publish_pack(out, trial=isolated)
        if workbench:
            verify.check((out / "wwwroot/index.html").is_file() and
                         not (out / "wwwroot/diagnostic.js").exists(), "작업대")
        else:
            verify.check((out / "wwwroot/diagnostic.js").is_file(), "진단 화면")
        previous = stage / "previous"
        if target.exists():
            move_ready(target, previous)
        try:
            move_ready(out, target)
        except Exception:
            if previous.is_dir():
                move_ready(previous, target)
            raise
    if workbench:
        sys.argv = ["verify.py", "--" + milestone]
        verify.main()
        paths = {p.relative_to(target / "wwwroot").as_posix(): verify.digest(p)
                 for p in sorted((target / "wwwroot").rglob("*")) if p.is_file()}
        (evidence / "web-sha256.json").write_text(json.dumps(paths, indent=2) + "\n", encoding="utf8")
        print(f"dist와 wwwroot {len(paths)}개 SHA-256 일치")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--regression", action="store_true")
    if parser.parse_args().regression:
        build("diagnostic")
        build("isolation")
    else:
        build("workbench")
