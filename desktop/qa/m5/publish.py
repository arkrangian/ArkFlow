"""PKG-01. 빈 임시 경로에서 설치용 작업대와 오프라인 고지를 조립한다."""
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from m2.publish import build


if __name__ == "__main__":
    build("workbench", release=True)
