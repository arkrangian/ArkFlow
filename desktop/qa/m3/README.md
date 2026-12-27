# M3 · 통합 수동 중계 시험

루트에서 고정 런타임과 분석팩 캐시를 사용한다. 다음 절차를 순차로 수행하며 한 단계에서 실패하면 중단한다. 실제 화면을 조작하는 동안 다른 창으로 전환하지 않는다.

```powershell
dotnet test desktop/tests/ArkFlow.Desktop.Tests -c Release -p:NuGetAudit=false -p:RestoreLockedMode=true
python -I -B desktop/packaging/test_pack.py -v
python -I -B desktop/qa/m3/publish.py --regression
node desktop/qa/chrome.mjs --into-m3
node desktop/qa/chrome.mjs --m1b --into-m3
node desktop/qa/chrome.mjs --m1c --into-m3
powershell.exe -NoProfile -File desktop/qa/accept.ps1 -M3
powershell.exe -NoProfile -File desktop/qa/m1b/accept.ps1 -M3
powershell.exe -NoProfile -File desktop/qa/m1b/accept.ps1 -M3 -EntryPoint
powershell.exe -NoProfile -File desktop/qa/m1c/trial.ps1 -M3 -DropOnly
python -I -B desktop/qa/m3/publish.py
node desktop/qa/m2/accept.mjs --into-m3
```

- 시험 게시 전 서버와 클라이언트 빌드를 완료한다. M1 진단·격리 실행기는 각각 `sandbox/m3/diagnostic`과 `sandbox/m3/isolation`에, 작업대는 `sandbox/m3/publish`에 분리한다. 진단 화면의 드롭 시험은 기존 두 볼륨 검증에 지정된 합성 프로필 쌍만 만들고 정리한다.
- `sandbox/m3/Try-Assistant.cmd`는 매번 독립 프로필을 생성한다. 실제 데이터를 열지 않으려면 시험 도구를 통해서만 시작한다.
- 작업대 인수의 해시·고지·네트워크 및 화면 기록은 `sandbox/m3/evidence`, 진단용 Chrome 회귀는 `sandbox/m3/regression/<단계>/evidence`에 보존한다.
