# ArkFlow — Personal AI Data Workspace

Windows에서 표, 메모, 원본 파일과 분석 결과를 프로젝트 단위로 관리하는 개인용 작업공간입니다. v1.2.2은 공개 준비용 RC입니다. [이관 가이드](HANDOVER.md)에서 재배포 전 확인 항목과 후속 작업을 확인하세요.

## 사용 흐름

1. 새 프로젝트를 만들고 시트 또는 메모를 작성합니다. 기존 XLSX를 가져오거나 `Data_Folder`에 파일과 폴더를 복사할 수도 있습니다.
2. 시트 범위를 AI 표로 지정합니다. 자유 영역, 열 제목, 행 제목, 항목·값 구조를 지원합니다.
3. AI 패널에서 자료를 선택하고 전송할 원문을 확인합니다. 원하는 대화 서비스에 직접 복사하고 응답을 붙여넣습니다. 외부 AI 호출이나 자동 전송은 없습니다.
4. 실행 제안의 코드·입력·제한을 Windows 승인 창에서 확인합니다. 승인한 Python 또는 등록된 로컬 도구만 격리 실행합니다. 결과는 검증 후 프로젝트에 게시합니다.

## 구조와 신뢰 경계

| 위치 | 역할 |
|---|---|
| [server](server/) | 내장 Python, FastAPI, SQLite. 프로젝트, 문서, 입력 범위, 수동 중계와 실행 기록을 담당합니다. |
| [client](client/) | React, TypeScript, Vite, Univer 기반 작업대입니다. 자산과 글꼴을 로컬에서 읽습니다. |
| [desktop](desktop/) | .NET 10 WPF와 WebView2 호스트입니다. 승인 창과 AppContainer, Job, 설치 및 복구를 관리합니다. |
| [docs](docs/01_architecture_v1.md) | 데이터 모델, API, 실행 격리 및 인수 기준을 설명합니다. |

루프백 포트와 메모리 세션으로 로컬 서버에 연결합니다. 입력은 읽기 전용 사본으로 제공하며 격리 실패 시 실행하지 않습니다. 일반 파일의 변경 감지는 메타데이터 지문을 사용합니다. 코드와 승인한 표 JSON 및 게시 결과의 본문 해시와 구분하세요. 복사한 자료의 공유 여부는 사용자가 결정합니다.

## 개발 환경과 핵심 시험

Windows x64, PowerShell 7, Python 3.14 x64와 pip, Node.js 24.11+ 및 npm을 사용합니다. 호스트 개발에는 .NET 10 SDK, WebView2 Runtime, 브라우저 시험에는 Chrome이 필요합니다. 모든 명령은 새 작업 사본의 저장소 루트에서 시작합니다. 아래 블록은 오류가 발생하면 그 지점에서 중단하세요.

빈 PC에서는 먼저 공식 공급물을 확보합니다. 네트워크 사용이 허용된 개발 PC에서 `python -I -B server/tools/bundle.py --fetch`를 실행하면 해시로 고정한 Python, SQLite, wheel 캐시와 런타임이 만들어집니다. 이 경우 아래 첫 줄의 런타임 조립은 생략합니다. npm 캐시가 없다면 첫 설치만 `client/`에서 `npm ci --include=dev --include=optional --ignore-scripts --no-audit --no-fund`를 사용합니다. 제품 실행 시에는 이 다운로드가 필요하지 않습니다.

오프라인 개발자는 [구성 잠금](server/components.lock.json)에 대응하는 ZIP 2개와 [고정 wheel](server/requirements.txt)을 각각 `sandbox/m1a/cache/` 및 그 하위 `wheels/`에 준비하고 Windows x64용 esbuild와 Rollup 선택 패키지가 포함된 npm 캐시를 확보하세요. 설치 스크립트를 끄면 캐시 누락 시 외부 다운로드를 시도하지 않습니다. 이전 빌드, 설치본, 시험 결과는 필요하지 않습니다.

<!-- core-start -->
```powershell
python -I -B server/tools/bundle.py
python -I -B version.py
$python = '.\sandbox\m1a\runtime\python.exe'
& $python -I -B -m unittest discover -s server/tests -t .
& $python -I -B -m server.tools.openapi --out sandbox/v122/openapi.json
Push-Location client
npm ci --offline --include=dev --include=optional --ignore-scripts --no-audit --no-fund
npm test
npm run build:core
Pop-Location
```
<!-- core-end -->

이 빌드는 서버와 웹 개발용입니다. 개발 자산은 `sandbox/v122/dev-web/`에 생성합니다. 설치기 입력으로 사용할 수 없습니다. API 버전은 [version.json](version.json)으로 관리하고 변경 후 `python version.py --sync`로 동기화합니다.

## 배포 빌드 및 인수

[분석팩](desktop/analysis/README.md), [Desktop 시험](desktop/qa/README.md), [웹 시험](client/README.md)을 먼저 확인하세요. 고정 분석팩 8개 원본, .NET 런타임·WebView2·Velopack NuGet 캐시, 설치 도구 및 고지 원문이 필요합니다. SDK와 분석팩 매니페스트는 임의로 갱신하지 마세요. 공급물은 원본 해시와 대조합니다.

```powershell
python -I -B desktop/analysis/build_pack.py
python -I -B desktop/analysis/notices.py
Push-Location client
npm run build
node tests/browser.mjs
node tests/visual.mjs
Pop-Location
pwsh -NoProfile -File desktop/qa/m4/fixtures/build.ps1
dotnet test desktop/tests/ArkFlow.Desktop.Tests -c Release -p:NuGetAudit=false
python -I -B desktop/qa/m5/publish.py
python -I -B desktop/qa/m5/package.py
python -I -B desktop/qa/m5/package.py --verify
```

전체 Desktop 시험에는 이전 단계에서 준비한 진단 호스트와 격리 시험용 게시본도 필요합니다. [이관 가이드](HANDOVER.md)의 준비 목록을 먼저 확인하세요. 새 RC를 시험할 때는 생성된 `sandbox/v122/Try-V122.cmd`로 격리 프로필을 엽니다. RC 실행과 Windows 설치 시험은 서로 다른 검증입니다.

## 과거 버전 비교

설치 변경·복구·성능 비교에는 별도의 검증된 v1.2.0 설치기, 게시 파일 원장, API 스냅샷과 기준 실행 파일이 필요합니다. 구 패키징 회귀에는 이전 합성 시험용 패키지도 필요합니다. 해당 자료는 소스에 포함되지 않으며 누락될 경우 전체 인수 통과를 선언하지 않습니다. Windows 설치 시험은 기존 등록이 없는 시험 환경에서만 실행하세요.

## 라이선스

ArkFlow 자체 저작물에는 [Apache License 2.0](LICENSE)을 적용합니다. [NOTICE](NOTICE)를 함께 확인하세요. 의존성, 글꼴, 런타임은 별도 약관을 따릅니다. 설치본의 `notices/`와 설정 → 정보에 공급물별 고지를 제공합니다. 원문 상충·미확인 항목과 런타임 재배포 권리는 배포자가 별도로 확인해야 합니다.

## 면책 및 사용자 책임

본 소프트웨어는 Apache License 2.0에 따라 보증 없이 "있는 그대로(AS IS)" 제공됩니다. 외부 AI에 자료를 전달하기 전에 사용자가 기밀 정보 포함 여부를 검토하고 해당 보안 정책을 준수해야 합니다.

AI가 생성한 답변과 코드를 검토한 뒤 실행을 승인하고, 실행 결과를 사용하기 전에 정확성을 확인할 책임은 사용자에게 있습니다. 관련 법령이 허용하는 범위에서 소프트웨어 제공자는 사용자의 부주의 또는 외부 AI의 오류로 발생한 손해에 대해 책임지지 않습니다.
