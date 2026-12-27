# M1-C 설치와 재검증

작업 디렉터리는 저장소 루트입니다. 사전 준비물은 M1-A Python·SQLite·wheel 캐시와 M1-B 분석팩, .NET 10 SDK, .NET Framework 4.x 기본 컴파일러, WebView2 Runtime, PowerShell, Chrome, Node.js입니다. 빌드 PC에서 고정한 공급물을 준비합니다. 일반 사용자로 설치합니다.

## 클린 게시

기존 증빙이 있는 경우 별도 깨끗한 작업공간에서 수행합니다. 서버 번들러는 기존 runtime을 덮어쓰지 않습니다.

```powershell
python -I -B desktop/packaging/pack.py --fetch
dotnet restore desktop/src/ArkFlow.Desktop/ArkFlow.Desktop.csproj --locked-mode
dotnet publish desktop/src/ArkFlow.Desktop/ArkFlow.Desktop.csproj -c Release -r win-x64 --self-contained true -p:DiagnosticAcceptance=true -p:DebugType=None -p:DebugSymbols=false -o sandbox/m1c/publish
python -I -B server/tools/bundle.py --m1c
python -I -B desktop/qa/verify.py --m1c
python -I -B desktop/packaging/pack.py
python -I -B desktop/installer/build.py
python -I -B desktop/packaging/test_pack.py -v
Copy-Item -LiteralPath desktop/qa/m1c/Try-DropInstall.cmd -Destination sandbox/m1c/
```

내장 설치기는 직접 실행하지 않습니다. 사용자용 단일 EXE가 설치 경로를 고정하고 기존 프로세스에 정상 종료를 요청합니다. 설치 전 백업 도우미가 별도로 실행되며 실패하면 교체하지 않습니다. 공급물 원장은 `desktop/packaging/velopack.lock.json`과 `sandbox/m1c/evidence/`에서 확인합니다.

## 합성 프로필

- `sandbox\m1c\Try-DropInstall.cmd`로 임시 설치 후 열어 봅니다. 기본값은 임시 경로입니다. 시험 창을 닫으면 시험 데이터도 제거됩니다. 원본으로 합성 파일만 사용하세요.
- `sandbox\m1c\Try-DropInstall.cmd --verify`는 실제 탐색기와 WPF 창을 조작하므로 실행 중에는 마우스·키보드 입력을 멈춥니다. 설치기와 게시 파일을 대조하고, 두 볼륨 지정, 직접 드롭 3종·선택기, 실행 중 교체, 백업 실패, 제거 후 재설치를 확인합니다.
- `node desktop/qa/chrome.mjs --m1c`는 실제 루프백 서버와 Chrome으로 UI 상태를 관측합니다. 브리지 객체 수신과 파일 사본 검사는 실제 설치본의 별도 시험으로 판정합니다.
- M1-A·B 누적 회귀 명령은 `desktop/qa/accept.ps1 -M1C` 및 `desktop/qa/m1b/accept.ps1 -M1C`입니다. 격리 시험은 `sandbox/m1c/regression/publish`에 `-p:IsolationAcceptance=true`로 따로 게시하고 시험용 입력 생성기 및 런타임을 준비합니다. 설치기에 이 시험본이 들어가서는 안 됩니다.
- 기존 ArkFlow 설치가 등록되어 있으면 합성 설치가 중단됩니다. 시험은 설치·고정 항목이 없는 일반 사용자 환경에서 실행합니다. 바탕화면과 시작 메뉴 링크는 기본 시험에서 임시 폴더에만 생성합니다.
- `powershell.exe -NoProfile -File desktop/qa/m1c/trial.ps1 -ShellCheck`는 Windows 셸 인수를 별도로 실행합니다. 기존 앱과 고정 항목이 없는지 확인한 뒤 임시 시작 메뉴 링크를 등록하고, 시험용 인자가 있는 항목만 고정해 재실행합니다. 고정이 해제되고 임시 등록과 링크가 제거되었는지 확인합니다. 실제 바탕화면에 링크를 추가하지 않습니다.
