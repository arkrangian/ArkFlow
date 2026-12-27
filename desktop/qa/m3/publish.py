"""QA-01. 검증된 작업대 게시 절차를 사용해 통합 분석 단계의 별도 시험본을 구성한다."""
from argparse import ArgumentParser
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from m2.publish import build


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("--regression", action="store_true")
    if parser.parse_args().regression:
        build("diagnostic", assistant=True)
        build("isolation", assistant=True)
    else:
        build("workbench", assistant=True)
