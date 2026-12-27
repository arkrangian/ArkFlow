# M2 작업대 게시·데스크톱 인수

저장소 루트에서 실행한다. 분석팩과 런타임은 M1에서 검증한 고정 캐시를 재사용한다. 배포 도구와 청크 검사는 `client/`의 검증 절차를 따른다. 이 단계에서는 설치기를 만들지 않는다.

```powershell
dotnet test desktop/tests/ArkFlow.Desktop.Tests -c Release -p:RestoreLockedMode=true
python -I -B desktop/packaging/test_pack.py -v
python -I -B desktop/qa/m2/publish.py --regression
powershell.exe -NoProfile -File desktop/qa/accept.ps1 -M2
powershell.exe -NoProfile -File desktop/qa/m1b/accept.ps1 -M2
powershell.exe -NoProfile -File desktop/qa/m1b/accept.ps1 -M2 -EntryPoint
powershell.exe -NoProfile -File desktop/qa/m1c/trial.ps1 -M2 -DropOnly
python -I -B desktop/qa/m2/publish.py
node desktop/qa/m2/accept.mjs
```

- 이전 단계의 실제 WPF 진단 UI와 격리 입력 생성기는 각각 `sandbox/m2/diagnostic`, `sandbox/m2/isolation`에 별도로 게시한다. 격리 검증은 승인 창의 초기 포커스를 확인한다. 드롭은 시험 중 연 탐색기 창만 대상으로 실제 마우스를 이동한다. 이 두 검증 중에는 다른 앱의 입력이나 포커스 이동을 피한다.
- 일반 빌드의 `wwwroot`는 `client/dist` 전용이다. `sandbox/m2/publish` 게시 전 현재 프로필의 시험 창은 닫는다. `evidence/web-sha256.json`에 웹 파일별 SHA-256, `bundle.json`에 호스트 및 공급물 정보와 전체 파일 수를 남긴다.
- `sandbox/m2/Try-Workbench.cmd`를 실행하면 매번 새 시험 프로필이 생성된다. 합성 자료만 사용한다. 닫은 뒤 같은 프로필을 다시 확인하려면 시험 EXE에 `--sandbox`와 해당 시험 프로필의 경로를 인자로 준다. 인자 없는 EXE는 시험에 사용하지 않는다.
- 자동 인수는 WebView2에 시험 프로세스 전용 디버그 인자를 전달한다. 앱 본체는 디버그 포트를 열지 않는다. 실제 저장·창 닫기·재기동·이미지 바이트 확인은 게시한 작업대와 해당 서버를 사용한다. 실패 재현에는 한 건씩 지연한 이미지 업로드, 실패시킨 업로드, 15초를 넘겨 보류한 종료 응답을 사용한다. 정상 시나리오와 오류 주입 시나리오 모두 미처리 예외를 허용하지 않는다.
- `evidence/desktop-accept.json`과 `desktop-*.png`가 M2 인수 증빙이다. 전체 통과 시에만 실행 결과를 기록한다. 실패 시 마지막 화면의 진단 캡처와 프로세스 상태를 확인한 뒤 재게시·재검증한다.
