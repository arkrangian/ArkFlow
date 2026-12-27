# ArkFlow v1.2.2 · Desktop 게시와 인수

[신규 PC 개발 가이드](../../README.md)의 핵심 시험을 먼저 확인합니다. 아래는 고정 공급물과 Chrome·WebView2가 준비된 Windows x64 개발 PC의 제품 검증 경로입니다. PowerShell 7에서 저장소 루트를 기준으로 실행합니다. 실패하면 중단하고 원인을 확인합니다. 출하 조건은 [AUD-01](../../docs/04_desktop_security_and_packaging_spec.md)과 [QA-01](../../docs/05_ui_design_and_milestone_plan.md)을 따릅니다.

## 1. 공급물과 테스트 입력

- Python 3.14 x64와 pip, .NET 10 SDK, Node.js 24.11+, Windows용 C# 빌드 도구가 필요합니다. 서버 [구성 목록](../../server/components.lock.json)과 [요구사항](../../server/requirements.txt), [설치 도구 목록](../packaging/velopack.lock.json), NuGet 잠금 파일에서 버전과 해시를 확인합니다.
- 새 개발 PC에서 공급물을 온라인으로 최초 준비할 때는 아래 명령을 사용합니다. 오프라인 빌드 시에는 기존 검증 캐시를 준비합니다. 서버와 분석팩은 `--fetch` 없이 조립하고, NuGet은 잠금 파일과 대조한 캐시를 사용합니다. `pack.py --fetch`는 공급물 확보·검증용입니다. 일반 `pack.py` 호출은 내부 패키지를 만드는 동작이므로 아래 RC 조립 절차를 따릅니다.

```powershell
# 핵심 시험에서 서버 런타임을 이미 조립했다면 다음 한 줄은 생략합니다.
python -I -B server/tools/bundle.py --fetch
python -I -B desktop/analysis/build_pack.py --fetch
python -I -B desktop/packaging/pack.py --fetch
dotnet restore desktop/src/ArkFlow.Desktop/ArkFlow.Desktop.csproj --locked-mode -r win-x64
```

- 서버 기본 캐시는 `sandbox/m1a/cache/`, 시험 해석기는 `sandbox/m1a/runtime/python.exe`입니다. 이미 완성된 runtime에 새로 조립하지 않습니다. 서버 게시용 사본은 제품 게시 과정이 빈 임시 경로에 구성합니다.
- [분석팩 안내](../analysis/README.md)에 따라 환경과 원장을 준비한 뒤 [작업대 안내](../../client/README.md)에 따라 OpenAPI 추출·고지·웹 빌드·Chrome 시험을 수행합니다. 전용 프로필과 자료는 합성 데이터만 사용합니다.

## 2. 진단 화면과 RC 게시

작업대 빌드 후 아래 명령으로 진단 회귀 3종의 증빙을 `sandbox/v122/regression/`에 모읍니다. 게시 명령은 서버·호스트·분석팩·웹 자산을 복사하고 `desktop/qa/verify.py --m5`를 내부에서 호출합니다. 제품 경로에 진단 화면이나 M1-B 시험용 입력 생성기를 포함하지 않습니다.

```powershell
python -I -B version.py
node desktop/qa/chrome.mjs --evidence-m5
node desktop/qa/chrome.mjs --evidence-m5 --m1b
node desktop/qa/chrome.mjs --evidence-m5 --m1c
python -I -B desktop/qa/m5/publish.py
```

게시 출력은 `sandbox/v122/publish/`, 시험 진입점은 `sandbox/v122/Try-V122.cmd`입니다. 실제 사용자 프로필을 열지 않도록 시험은 이 진입점이나 지정된 격리 하네스를 사용합니다. `AGENTS.md`와 진입점은 시험 루트 확인에 필요합니다. 출력 파일의 SHA-256 및 고지 원장은 `sandbox/v122/evidence/`에 보존합니다.

## 3. 패키징과 인수

```powershell
python -I -B desktop/qa/m5/package.py
python -I -B desktop/qa/m5/package.py --verify
```

- 설치본과 체크섬은 `sandbox/v122/dist/`에 생성됩니다. `--verify`는 새로 빌드하지 않고 현재 RC를 검사합니다. 게시 파일, 내부 패키지, 설치 프로그램과 설치 후 파일을 각각 대조합니다.
- 현재 버전 시험은 게시·설치본의 실제 실행을 구분합니다. 이전 버전과의 업그레이드·성능 비교는 `sandbox/v120/`의 검증된 OpenAPI, 기존 설치기와 체크섬, 증빙 및 게시본이 추가로 필요합니다. 기본 데이터 경로와 별도 로컬 고정 NTFS 볼륨을 각각 시험합니다.
- 전체 자동 시험에는 과거 단계의 별도 시험 입력이 있습니다. 예를 들어 `NativeImportTests`는 `sandbox/m1b/publish/`, 패키징 회귀는 `sandbox/m1c/`의 게시본·내부 패키지·증빙이 필요합니다. 공개 소스의 핵심 시험과 이들 이력 기반 시험은 별도로 보고합니다.
- `desktop/qa/m5/acceptance.py`는 생성된 최신 증빙을 종합 판정합니다. 과거 시험 결과를 복사하여 통과 근거로 사용하지 않습니다. 웹 모의 배율과 실제 Windows 배율, 실행 중 차단과 별도 오프라인 계정에서의 설치 시험을 각각 구분합니다.

## 격리 설치 시험 준비

기준판 게시물과 설치기에 더해 이전 호스트가 인식하는 시험 표식 `sandbox/m1c/Try-DropInstall.cmd`가 필요합니다. 이 파일은 [원본 표식](m1c/Try-DropInstall.cmd)과 동일해야 합니다. 분석 환경을 직접 실행하는 시험은 [합성 도구](m4/fixtures/build.ps1)를 먼저 빌드합니다. 게시 EXE와 설치 EXE의 입력 및 캡처는 한 번에 한 시험만 사용합니다.

기존 설치 등록이 없는 일반 사용자, 시스템 임시 디렉터리와 다른 고정 NTFS 볼륨의 작업 사본에서만 `pwsh -NoProfile -File desktop/qa/m5/lifecycle.ps1`을 실행합니다. 임시 프로필과 시험용 등록의 생성 및 정리를 수반합니다. 기존 사용자 등록이 있다면 다른 시험 계정을 사용하세요. 새 설치 옵션을 사용하면 업그레이드 근거가 되지 않습니다. 두 볼륨에서 전 단계의 5,690개 파일 지문과 완료 표식, 파일 ID 및 시각까지 일치해야 합니다.

## 데이터 보존 경계

현재 서버 계약은 52개 연산(W 36, B 9, N 7)과 97개 스키마입니다. DB는 사용자 테이블 5개, `user_version=2`이며 백업과 복구는 브라우저에 공개하지 않습니다. 단일 실행권을 확보하고 교체 전 검증된 백업을 만듭니다. 손상 원본은 격리 보존하고 사용자 확인 후 복구합니다. 미식별 DB를 자동으로 덮어쓰지 않습니다.
