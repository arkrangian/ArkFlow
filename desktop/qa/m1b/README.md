# M1-B 합성 인수 절차

모든 명령은 저장소 루트에서 실행합니다. [기동 준비](../README.md)에서 서버 시험용 런타임과 원본 캐시를 먼저 준비합니다. [분석팩](../../analysis/README.md)의 공급물 8개와 .NET 패키지 캐시도 필요합니다. 인터넷이 없는 PC에서는 검증된 파일을 그대로 사용합니다.

## 시험 게시본

```powershell
python -I -B desktop/analysis/build_pack.py
dotnet publish desktop/src/ArkFlow.Desktop/ArkFlow.Desktop.csproj -c Release -r win-x64 --self-contained true -p:IsolationAcceptance=true -p:DebugType=None -p:DebugSymbols=false -p:NuGetAudit=false -o sandbox/m1b/publish
python -I -B server/tools/bundle.py --m1b
Copy-Item -LiteralPath desktop/qa/m1b/Try-Isolation.cmd -Destination sandbox/m1b/
python -I -B desktop/qa/verify.py --m1b
```

- 최초 게시 때만 빈 게시 경로에서 `--m1b`를 사용합니다. 런타임·분석팩을 유지한 채 서버만 갱신할 때는 `--m1b --refresh-server`를 씁니다.
- 인수용 빌드에는 `Trial.cs`와 네이티브 전용 고정 합성 제안 생성기가 들어갑니다. 인수용 EXE는 합성 경로 인자 없이 열리지 않습니다. 일반 빌드에서 시험 모듈은 연결되지 않습니다. 이 폴더를 배포하지 마세요.
- 직접 시험할 때는 `sandbox/m1b/Try-Isolation.cmd`를 실행합니다. 새 임시 경로를 사용합니다. 최초 설치 점검 뒤 검토 창에서 두 폴더와 코드를 검토하고 **검토한 코드 실행**을 누릅니다. 완료 후 기대값은 17과 29입니다. 취소하면 제안을 소비하지 않습니다. 닫은 뒤에도 임시 자료는 검토할 수 있습니다.

## 누적 검증

```powershell
$python = '.\sandbox\m1a\runtime\python.exe'
& $python -I -B -m server.tools.openapi --out sandbox/m1b/openapi.json
& $python -I -B -m unittest discover -s server/tests -t . -v
dotnet test desktop/tests/ArkFlow.Desktop.Tests -c Release -p:NuGetAudit=false
node desktop/qa/chrome.mjs --m1b
powershell.exe -NoProfile -File desktop/qa/accept.ps1 -M1B
powershell.exe -NoProfile -File desktop/qa/m1b/accept.ps1
powershell.exe -NoProfile -File desktop/qa/m1b/accept.ps1 -EntryPoint
```

연속 실행 시 앞 명령의 종료 코드가 0인지 확인합니다. 게시된 서버와 분석팩을 실제로 실행하는 시험이 있어 번들을 먼저 구성해야 합니다. UI 자동화는 현재 시험 프로세스의 창만 대상으로 합니다. 다른 입력 없이 창이 표시되는 Windows 세션에서 진행합니다. 종료 중단과 복구는 동일한 합성 루트에서 순서대로 검증합니다. 산출물은 `sandbox/m1b/evidence`에 기록합니다. 금지 용어 대조는 저장소 밖에서 진행합니다.
