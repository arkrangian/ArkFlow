# ArkFlow v1.2.2 · 작업대 빌드와 Chrome 회귀

신규 PC의 핵심 개발 시험은 [루트 개발 가이드](../README.md)를 따릅니다. 아래 절차는 **고정 공급물을 준비한 전체 제품 빌드**입니다. Windows x64, PowerShell 7, Node.js 24.11+, Chrome, [서버 및 Desktop 빌드 환경](../desktop/qa/README.md), [분석팩](../desktop/analysis/README.md)이 필요합니다. 모든 명령은 저장소 루트에서 시작합니다. 명령이 실패하면 다음 단계로 넘어가지 않습니다.

## 계약과 브라우저 자산

`sandbox/m1a/runtime/`의 전용 Python은 서버 모듈과 고정 버전 SQLite를 로드합니다. 고지 생성 전에는 서버·분석팩·호스트·설치기 공급물을 준비합니다. 오프라인 개발 환경에서는 npm 캐시까지 준비한 뒤 `npm ci` 대신 `npm ci --offline --include=dev --include=optional --ignore-scripts --no-audit --no-fund`을 사용합니다.

```powershell
New-Item -ItemType Directory -Force sandbox/v122/evidence | Out-Null
$python = '.\sandbox\m1a\runtime\python.exe'
& $python -I -B -m server.tools.openapi --out sandbox/v122/openapi.json
python -I -B desktop/analysis/notices.py
Push-Location client
npm ci --include=dev --include=optional --ignore-scripts --no-audit --no-fund
npm test
npm run build
Pop-Location
```

- `npm run check:contract`의 기본 입력은 `sandbox/v122/openapi.json`입니다. 별도 개발 사본은 `ARKFLOW_OPENAPI`로 지정할 수 있습니다. 계약을 의도적으로 변경했을 때만 `client/`에서 `npm run check:contract -- --write`로 타입을 재생성합니다.
- `npm run build`는 계약, 의존성 고지, 타입 검사, Vite 빌드와 배포 검사를 포함합니다. 시트와 통합 문서 변환은 지연 로드합니다. 폰트·자체 라이선스·4개 계층의 고지는 로컬에서 읽습니다. 저장소 주소는 복사만 제공합니다.

## Chrome 시험

진단 호스트의 네이티브 메시지 채널만 시험 대역을 사용하며 API는 실제 동적 루프백 포트에서 실행합니다. 기본 증빙 폴더는 `sandbox/v122/evidence/`입니다. 시험별 임시 프로필을 분리하고 같은 파일명을 사용하는 시험은 순차 실행합니다.

```powershell
Push-Location client
foreach ($name in 'browser','visual','sheet-browser','sheet-history','sheet-toolbar','data-browser','assistant','about','batch','environment','sheet-layout','assistant-panel','recovery') {
    node "tests/$name.mjs"
    if ($LASTEXITCODE -ne 0) { throw "Chrome 시험 실패 $name" }
}
Pop-Location
```

`browser.mjs` 다음에 `visual.mjs`를 실행합니다. [UI-01](../docs/05_ui_design_and_milestone_plan.md)의 1024·1279·1280·1440px 화면에서 7개 영역의 치수를 공개된 고정 기준과 비교합니다. 타이틀바·탭 높이 38px, 탐색기 238px, 기본 AI 패널 440px, 시트 보조 줄 36px, 검색 280px와 중앙 작업 영역이 모두 일치해야 합니다. 과거 `visual.json`을 재사용하지 않습니다. 진단 화면 3종과 게시·설치본 인수는 [Desktop 시험](../desktop/qa/README.md)에서 별도로 진행합니다.
