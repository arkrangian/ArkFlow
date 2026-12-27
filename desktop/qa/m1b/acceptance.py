"""합성 시험 게시본만 포함하는 고정 입력 생성기. 권한 판정·예약·실행은 제품 서비스를 쓴다."""
from typing import Literal
from fastapi import APIRouter, Request
from server.api.tree import Contract, Identifier
from server.storage.database import DATABASE_NAME
from server.storage.execution import LIMITS
from server.__main__ import main

router = APIRouter()


class Fixture(Contract):
    case: Literal["success", "reject", "stop", "crash", "timeout", "cpu", "memory", "invalid", "failclosed"]
    other: Identifier


CHECK = r'''
from pathlib import Path
import socket, json, arkflow
import numpy as np, pandas as pd, openpyxl
arkflow.stage("입력 확인")
paths = arkflow.inputs()
meta = arkflow.input_meta()
assert [row["id"] for row in meta] == ["src_01", "src_02"]
assert [row["label"] for row in meta] == ["Group_A", "Group_B"]
assert all(set(row) == {"id","kind","label","sha256"} and row["kind"] == "folder" for row in meta)
values = [int(pd.read_csv(p / "sample.csv").iloc[0,0]) for p in paths]
assert values == [17, 29] and int(np.sum(values)) == 46
arkflow.progress(1,2)
here = Path(__file__)
project = here.parents[3]
denied = {}
def check(name, path, mode):
    try:
        with path.open(mode):
            denied[name] = False
    except PermissionError:
        denied[name] = True
check("staged_write", paths[0]/"sample.csv", "r+b")
check("source_write", project/"Data_Folder"/"Group_A"/"sample.csv", "r+b")
check("source_read", project/"Data_Folder"/"Group_B"/"sample.csv", "rb")
check("other_read", project.parent/OTHER/"Data_Folder"/"marker.txt", "rb")
check("db_read", here.parents[5]/DATABASE, "rb")
check("code_write", here, "r+b")
check("sdk_write", Path(arkflow.__file__), "r+b")
for label, endpoint in [("loopback",("127.0.0.1", PORT)), ("external",("192.0.2.1",443))]:
    with socket.socket() as test:
        test.settimeout(1)
        n = test.connect_ex(endpoint)
        denied[label] = n in (10013,10035,10060)
        print(label, n)
print(json.dumps(denied))
assert all(denied.values())
arkflow.metric("합계", sum(values))
result = dict(values=values, meta=meta, denied=denied)
(arkflow.output_dir()/"check.json").write_text(json.dumps(result), encoding="utf-8")
arkflow.register_output("check.json")
arkflow.progress(2,2)
'''


@router.post("/conversations/{c}/fixture", operation_id="syntheticProposal", openapi_extra={"x-boundary": "N"})
def generate(request: Request, c: Identifier, payload: Fixture):
    code = f"OTHER={payload.other!r}\nDATABASE={DATABASE_NAME!r}\nPORT={request.url.port}\n" + CHECK
    limits = LIMITS.copy()
    if payload.case in ("stop", "crash", "timeout"):
        code = "import time\nprint('시작',flush=True)\ntime.sleep(300)\n"
        if payload.case == "timeout":
            limits["wall_ms"] = 1500
    elif payload.case == "cpu":
        limits["cpu_ms"] = 1000
        code = "while True:\n    pass\n"
    elif payload.case == "memory":
        code = "buffers=[]\nwhile True:\n    buffers.append(bytearray(8*1024*1024))\n"
    elif payload.case == "invalid":
        code = 'import arkflow\n(arkflow.output_dir()/"bad.csv").write_bytes(b"MZ\\x00")\n'
    return request.app.state.executions.propose(
        c, 2, ["src_01", "src_02"], code, "두 합성 폴더의 독립성과 실행 격리를 확인합니다.", limits)


if __name__ == "__main__":
    raise SystemExit(main(router))
