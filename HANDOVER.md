# ArkFlow v1.2.2 유지보수 인수인계

[README](README.md)의 개발 환경과 [작업 규칙](AGENTS.md)을 먼저 확인합니다. 이 문서는 현재 동작, 장애 확인 순서, 다음 버전의 설계를 구분합니다. 실행한 시험의 판정과 설치기 해시는 해당 빌드의 `sandbox/v122/QA.md`에서 확인합니다. 시험용 프로필과 증빙은 소스 배포에 포함하지 않습니다.

## 현재 지원 범위

Windows x64 개인용 작업공간입니다. 한 프로젝트에 시트, 마크다운 메모, 원본 파일을 두고 AI 표와 폴더를 함께 첨부할 수 있습니다. 표는 열 머리글, 행 머리글, 항목·값, 자유 영역의 네 형식입니다. 스프레드시트 가져오기·내보내기, CSV 변환, 도구를 이용한 순차 배치와 중단 후 재승인을 지원합니다.

사용자가 AI 대화에 전달할 원문을 확인한 뒤 직접 복사합니다. 붙여넣은 답변에서 읽기 요청과 실행 제안을 구분합니다. 앱은 외부 AI 서비스에 자동 접속하지 않습니다. 설정의 정보 화면도 저장소 주소를 텍스트로 표시하며 고지는 설치한 파일에서 읽습니다. 팀 계정, 원격 동기화, 범용 터미널은 지원 범위 밖입니다.

### 변경 시 함께 확인할 파일

| 변경 대상 | 출발점과 검증 경계 |
|---|---|
| 기동 및 저장 위치 | [Bootstrap.cs](desktop/src/ArkFlow.Desktop/Bootstrap.cs)에서 저장 위치를 정하고 [LocalEngine.cs](desktop/src/ArkFlow.Desktop/LocalEngine.cs)와 [WindowsJob.cs](desktop/src/ArkFlow.Desktop/WindowsJob.cs)가 로컬 서버 수명을 관리합니다. |
| 프로젝트와 문서 | [database.py](server/storage/database.py), [schema.sql](server/storage/schema.sql), [documents.py](server/storage/documents.py)에서 버전 충돌, 저장과 추출, 이력 및 백업을 확인합니다. |
| 시트와 AI 표 | [SheetEditor.tsx](client/src/sheet/SheetEditor.tsx), [tables.ts](client/src/sheet/tables.ts), [extract.py](server/domain/tables/extract.py)를 함께 확인합니다. 병합, 단위, 배율, 원본 셀 이동과 저장 후 재열기를 시험합니다. |
| 대화와 첨부 | [Assistant.tsx](client/src/Assistant.tsx), [protocol.py](server/domain/harness/protocol.py), [budget.py](server/domain/harness/budget.py), [relay.py](server/storage/relay.py)에서 단일 프레임, Python 원문, 240,000 UTF-16 단위 예산과 대화 세대를 확인합니다. |
| 승인과 실행 | [execution.py](server/storage/execution.py), [ExecutionCoordinator.cs](desktop/src/ArkFlow.Desktop/Execution/ExecutionCoordinator.cs), [AnalysisRunner.cs](desktop/src/ArkFlow.Desktop/Isolation/AnalysisRunner.cs), [arkflow.py](desktop/analysis/arkflow.py)를 대조합니다. 이벤트는 표시용이며 최종 성공은 호스트가 판정합니다. |
| 배치와 복구 | [batches.py](server/storage/batches.py), [BatchJournal.cs](desktop/src/ArkFlow.Desktop/Execution/BatchJournal.cs), [AnalysisIsolation.cs](desktop/src/ArkFlow.Desktop/Isolation/AnalysisIsolation.cs)에서 확정한 항목의 보존과 미확정 항목의 복구를 확인합니다. |
| 버전과 배포 | [version.json](version.json), [version.py](version.py), [verify.py](desktop/qa/verify.py), [release.py](desktop/packaging/release.py)에서 제품 버전, 파일 허용 목록, 원문 고지 및 해시를 대조합니다. |

## 유지해야 할 계약

- [API 및 하네스 규격](docs/03_api_and_harness_spec.md)의 52연산과 97스키마를 유지합니다. W 36개는 신뢰 Origin과 웹 세션, N 7개는 Origin 없는 네이티브 호스트 인증, B 9개는 둘 중 하나만 허용합니다. 호스트 토큰을 웹에 전달하지 않습니다. v1.2.0과 비교할 때 OpenAPI의 `info.version`만 달라야 합니다.
- [저장소 규격](docs/02_domain_and_storage_spec.md)의 SQLite 사용자 테이블은 5개이며 `user_version=2`입니다. 이전 버전에서 올라올 때 앱의 백업 검증이 실패하면 교체를 중단합니다. 데이터가 있는 경로를 새 프로필로 덮어쓰지 않습니다.
- 파일 내용, 메모, Skill, 도구 출력은 신뢰하지 않습니다. 다른 프로젝트·대화·세대의 첨부 ID를 거절합니다. Python 입력은 1~20개, 펼친 파일은 최대 500개·4 GiB입니다. 메모는 읽기 전용입니다. 승인된 표 ID마다 정규화 JSON 한 개만 전달하며 워크북 전체를 제공하지 않습니다.
- 일반 파일의 변경 감지는 메타데이터 지문을 이용합니다. 같은 메타데이터로 재현한 본문 변경까지 보장하지 않습니다. 폴더 지문은 매니페스트를 기준으로 합니다. 승인한 표 JSON과 코드에는 본문 해시를 적용합니다. Local Tool은 입력 사본의 본문 해시를 성공 후 다시 확인합니다.
- 서버가 발급한 일회성 제안과 네이티브 승인이 모두 필요합니다. [격리 규격](docs/04_desktop_security_and_packaging_spec.md)에 따라 AppContainer와 Job을 구성하지 못하면 실행을 중단합니다. Python은 RAM 2 GiB, CPU·경과 각각 600초, 단일 프로세스입니다. 실패·취소·재기동 후 실행을 자동 재시도하지 않습니다.

## 장애 확인 순서

1. 합성 파일로만 재현합니다. 게시본이 준비된 개발 환경에서는 `sandbox/v122/Try-V122.cmd`로 별도 프로필을 엽니다. 요청 본문, 원본 파일, 절대경로, 토큰, 도구 인자를 이슈나 캡처에 남기지 않습니다.
2. 기동 문제는 저장 위치의 로컬 고정 NTFS 여부, 쓰기 권한, 재분석 지점, 설치 영역·동기화 폴더 중첩, 디스크 여유를 확인합니다. 저장소 한도 초과 시 설정에서 사용량과 예약량을 함께 확인합니다. 원본과 성공한 결과를 자동 삭제하지 않습니다.
3. 분석 문제는 설정의 분석 환경 상태 및 진단 단계·코드를 확인합니다. 배포된 분석팩의 해시를 먼저 확인하고 앱의 복구 절차를 사용합니다. 완료 표식을 수동으로 만들거나 격리 권한을 확대하지 않습니다.
4. 승인이 만료되거나 원본이 변경되면 첨부를 다시 확인하고 새 제안을 받습니다. 배치는 등록 도구·동반 파일·입력·완료 결과를 재검증한 뒤 남은 항목만 승인합니다. 실행 중인 작업의 임시 폴더와 저널은 수동 삭제하지 않습니다.
5. 로그를 확인할 때 `stdout` 16 MiB와 `stderr` 4 MiB의 보관 상한을 구분합니다. AI로 복사할 내용은 다시 검토합니다. 민감한 자료가 포함된 실행 로그는 공개하지 않습니다.

## 공급물과 인수 기준

[분석팩 고정 목록](desktop/analysis/suppliers.lock)은 CPython 3.14.11 독립 배포본과 wheel 7개입니다. NumPy 2.5.5, pandas 3.1.2, openpyxl 3.1.5, et_xmlfile, python-dateutil, six, tzdata를 제공합니다. SciPy와 matplotlib 패키지는 포함하지 않습니다. NumPy가 동봉한 수치 연산 DLL의 이름만으로 설치 패키지를 추론하지 않습니다.

v1.2.0과 공유하는 환경 SHA-256은 `091c833348c6a9c05b0809ba7e96ea90eb98fa7454ea84c934a536e6911d2075`입니다. [서버 고정값](server/analysis.lock.json)과 [호스트 고정값](desktop/src/ArkFlow.Desktop/EnvironmentPack/PackIdentity.cs)을 함께 대조합니다. 고지 변경만으로 분석팩 매니페스트·SDK를 바꾸거나 고정값을 재발급하지 않습니다.

| 검증 단계 | 통과 조건 |
|---|---|
| 신규 개발 환경 | 기존 `sandbox/`가 없는 소스 사본에서 README의 핵심 빌드·시험을 실행합니다. 로컬 캐시나 과거 설치본이 필요한 단계는 별도로 기록합니다. |
| 공급물 준비 후 | 서버·클라이언트·데스크톱·패키징·SDK의 이전 535개와 신규 시험을 모두 확인합니다. [패키징 회귀](desktop/packaging/test_pack.py)에 필요한 과거 기준 패키지를 누락한 경우 해당 검증은 미완료입니다. |
| 실제 화면 | [시각 시험](client/tests/visual.mjs)의 네 폭과 [인수 종합](desktop/qa/m5/acceptance.py)의 Chrome·게시 EXE·설치 EXE를 새 증빙으로 확인합니다. 주소 복사 실패 시 수동 선택, 라이선스 전문, 네 계층 고지, 승인 전 실행 0건, 외부 통신 0건을 확인합니다. |
| 설치와 업그레이드 | 기본 경로와 별도 데이터 루트에서 v1.2.0 설치본으로 시작합니다. DB·문서·첨부·원본·결과·설정의 보존 지문을 확인합니다. 분석 환경 5,690개 파일은 해시와 파일 식별 정보 또는 설치 동작 기록을 함께 비교해 재설치 여부를 구분합니다. |
| RC 전달 | 빈 게시 폴더에서 구성하고 웹 배포물과 게시본의 모든 경로·해시를 대조합니다. 설치기, `SHA256SUMS.txt`, 고지 원장, 시험한 소스 버전 및 QA 판정을 연결합니다. 이전 증빙을 새 판정에 사용하지 않습니다. |

자체 코드의 [LICENSE](LICENSE)와 [NOTICE](NOTICE)를 제3자 고지와 구분합니다. [웹 고지 생성기](client/scripts/licenses.mjs)는 패키지별 선언, 원문 출처와 해시를 검증해야 합니다. [분석팩 구성](desktop/analysis/build_pack.py) 및 [감사](server/tools/analysis_audit.py)에서는 다음 세 가지 증거를 각각 확인합니다.

- 인증서 묶음의 실제 포함 버전, 수정 여부, MPL-2.0 고지와 해당 소스 입수 경로
- NumPy wheel 및 동봉 DLL의 해시, OpenBLAS·LAPACK·winpthreads 고지와 GCC 런타임 예외의 적용 근거
- Microsoft VC++ 런타임의 공급 경로별 파일명·해시 및 별도 재배포 약관

`DOCUMENTED`는 기술 증빙을 확인했다는 뜻입니다. 원문이나 재배포 근거가 불분명한 항목은 `REVIEW`로 기록합니다. 최종 권리 귀속과 재배포 가능 여부는 배포자가 판단합니다. 현재 잠금 기준으로 웹 런타임 15건(전문 부족 14건과 상류 선언 충돌 1건), 개발 도구 1건 및 분석팩 3건은 별도 검토가 남았습니다. [출처 잠금](client/scripts/notice-sources.lock.json)과 생성한 원장을 함께 확인하세요. 다른 패키지의 고지로 대체하지 않습니다. 공개 후보에는 사용자 자료, 시험 프로필, 로컬 설정, 개인 도구, 과거 이력과 미검증 바이너리를 넣지 않습니다.

## 후속 개발 백로그

아래 항목은 v1.2.2의 지원 범위에서 제외합니다.

### 1. 다중 볼륨 저장소 분리 및 원자적 결과 게시

별도 볼륨의 보안·DRM 정책이 격리 프로세스의 쓰기를 제한하는 환경에서 먼저 합성 파일로 원인을 확인합니다. 현재는 `<data_root>` 아래에 분석 환경과 작업공간을 함께 둡니다. 목표는 `%LOCALAPPDATA%\ArkFlow`에 `Analysis/`, `ExecutionStaging/`, `Settings/`, `Skills/`, `Logs/`를 고정하고 `Workspace/`만 선택한 로컬 고정 NTFS 볼륨에 두는 것입니다.

1. `Bootstrap.cs`, `EnvironmentPack/AnalysisEnvironment.cs`, `EnvironmentMaintenance.cs`에서 두 루트의 소유권·독점권·경로 검증과 기존 데이터 이관 순서를 정의합니다. 기존 저장소 백업과 복사 검증을 마친 뒤에만 포인터를 전환합니다.
2. `Snapshot.cs`, `ToolSnapshot.cs`, `AnalysisIsolation.cs`, [journal.py](server/storage/journal.py)의 실행별 사본과 복구 위치를 일치시킵니다. [반입용 임시 폴더](server/storage/imports.py)는 대상 볼륨에 유지합니다.
3. [files.py](server/storage/files.py)와 `BatchJournal.cs`의 디렉터리 이동은 동일 볼륨을 전제로 합니다. 격리 실행 종료 후 호스트가 대상 볼륨의 별도 임시 폴더에 복사하고 파일 목록·크기·해시·링크·출력 형식을 재검증합니다. 저널에 게시 경로와 지문을 기록하고 같은 볼륨에서 이름을 원자적으로 변경한 뒤 성공을 확정합니다. 완료 후에만 실행 사본을 정리합니다.
4. [quota.py](server/storage/quota.py)에서 양쪽 볼륨의 최소 여유 5 GB와 복사 중 이중 점유를 예약합니다. 같은 볼륨이면 예약량을 합산합니다. 분석 환경은 기존 전역 한도 밖이지만 설치에 필요한 물리 여유를 확인합니다. 복사 중단, 게시 직전·직후 종료, 디스크 부족, 볼륨 미연결, 재기동 시 중복 게시 방지를 시험합니다.

### 2. Local Tool의 옵션 및 표본 선택

- [ToolCommand.cs](desktop/src/ArkFlow.Desktop/Tools/ToolCommand.cs)의 고정 인자 검사에서 허용한 옵션 키와 값 사이에만 콜론 한 개를 허용합니다. 값 문자는 별도로 제한합니다. 드라이브 상대경로, 대체 데이터 스트림(ADS), 경로 구분자, 셸 연산자, 응답 파일, 미등록 자리표시자는 계속 거절합니다. 실행 파일과 인자는 분리하고 `CreateProcessW` 직접 실행을 유지합니다.
- 현재 [ToolSettingsDialog.cs](desktop/src/ArkFlow.Desktop/Tools/ToolSettingsDialog.cs)와 [TrustedPage.Tools.cs](desktop/src/ArkFlow.Desktop/TrustedPage.Tools.cs)는 첫 확장자에 숫자 1 한 바이트를 담은 합성 표본만 허용합니다. 이 방식을 기본값으로 유지하고 프로젝트 안에서 사용자가 지정한 파일 한 개를 추가 선택할 수 있게 합니다.
- [실행 API](server/api/execution.py)의 `fixture_id` 제한, `batches.py`의 테스트 제안과 `journal.py`의 정리 규칙을 함께 변경합니다. 향후 계약 변경 시 생성 타입과 시험도 동기화합니다. 선택 표본은 프로젝트·유효시간·크기·확장자·해시에 묶인 불투명 참조로만 전달합니다.
- [ToolApprovalDialog.cs](desktop/src/ArkFlow.Desktop/Execution/ToolApprovalDialog.cs)에 실제 표본 정보를 표시하고 [ToolSnapshot.cs](desktop/src/ArkFlow.Desktop/Execution/ToolSnapshot.cs)에서 승인 직후 재검증합니다. 읽기 전용 사본으로 비대화형 검증을 실행하고 결과를 게시하지 않습니다. 실패·거절·중단에도 사본을 정리합니다. 원본 변경, 타 프로젝트 표본, 승인 재사용, 실행 파일·동반 DLL 변경을 거절하는 시험을 추가합니다.

### 3. 정식 배포 전 확인

- [ ] 설치기를 코드 서명하고 서명 검증 후 배포 체크섬을 다시 생성합니다.
- [ ] 별도 오프라인 일반 사용자 계정에서 설치·최초 분석·업그레이드·제거·재설치를 검증합니다.
- [ ] Windows 물리 배율 125%와 150%에서 창, 분할선, 네이티브 승인창의 전체 코드 열람을 확인합니다. 웹 배율 모의 시험과 구분합니다.
- [ ] 실제 조직 보안 정책이 적용된 PC에서 반입·격리·출력·복구를 확인합니다. 정책 차단 시 일반 실행으로 전환하지 않습니다.
- [ ] 배포자가 자체 저작권·제3자 재배포 조건과 미결 항목을 최종 확인하고 승인 근거를 남깁니다.
