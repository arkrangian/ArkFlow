# ArkFlow v1.2.2 — 아키텍처와 수동 중계 하네스

> **제품 정체성**: **ArkFlow — Personal AI Data Workspace**
> 사용자가 평가표·메모·원시 데이터를 한 프로젝트에 모아 웹 AI와 직접 대화를 중계하고, 승인한 Python과 로컬 도구를 격리 실행하는 **개인용 데이터 워크스페이스**입니다.

- **저장소**: `ArkFlow` (독립 클린룸 저장소)
- [화면 규격 및 인수 기준](05_ui_design_and_milestone_plan.md)

---

## 1. 제품 범위 및 프로젝트 계층 (Personal-First · 안 A)

### 1-1. 큰 주제 단위 프로젝트 계층
```text
프로젝트 (큰 주제, 예: 성능 개선 평가)
├── 📁 Group_A/              ← 워크스페이스 자유 폴더 (시트·메모 중첩 구성)
│   ├── 평가표_A.xlsx        (AI 표 등록 가능)
│   └── 노트_A.md
├── 📁 Group_B/
│   └── 평가표_B.xlsx
├── 📊 종합비교.xlsx
└── 📁 Data_Folder/          ← 프로젝트당 1개 (내부 자유 하위 폴더로 교차 분석 지원)
    ├── Group_A/             (Source Data)
    ├── Group_B/             (Source Data)
    └── output/              (전처리·변환 결과)
```
- 같은 큰 주제 안의 하위 평가 데이터를 한 `Data_Folder` 아래 하위 폴더로 관리해, **개별 분석(`@Data_Folder/Group_A`)**과 **복수 그룹 교차 분석(`@Data_Folder/Group_A` + `@Data_Folder/Group_B` + `@AI표`)**을 하나의 AI 대화에서 수행합니다.

### 1-2. 범용 용어 표준 & 범위 경계
- **범용 용어**: `Source Data`, `Record / Sample`, `Condition`, `Stage`, `Skill`, `Local Tool`, `Dataset Reference`.
- 도메인별 열 이름과 해석 규칙은 사용자가 작성하는 `Skill`에, 변환기는 개인 등록 `Local Tool`에 둡니다.
- **포함**: 프로젝트·자유 폴더 트리, Univer 시트(AI 표 4종(열 제목·행 제목·항목/값·자유 영역), 셀 좌표 출처), 마크다운 메모, `Data_Folder`(하위 폴더·드래그 앤 드롭), 통합 AI 어시스턴트, `Skill`, `<arkflow_tool>` v2 하네스, 격리 Python(AI 표 정규화 JSON 입력 지원), 로컬 도구(단일·배치·CMD 명령어 붙여넣기), 사용자 지정 데이터 드라이브(`bootstrap.json`), **Velopack (MIT) `.exe` 설치파일**.
- **제외**: 팀 서버·다중 사용자 인증/권한/잠금/CSRF, 자동 외부 LLM 호출, 온톨로지 그래프 스튜디오, 코드 IDE 탭 및 `.run.json` 재현 UI, 내보낸 `.xlsx`의 숨김 시트·비표준 서명.

---

## 2. 3계층 시스템 아키텍처

```mermaid
flowchart LR
    subgraph Desktop["Desktop Host (C# .NET 10 WPF)"]
        UI["WebView2 (AppUserModelID 고정)"]
        DROP["WebView2 AdditionalObjects 드롭 + 네이티브 피커"]
        APPROVE["WPF 네이티브 승인 창 (전체 코드 열람 · ShowInTaskbar=False)"]
        SJOB["WindowsJob (로컬 서버 수명 관리)"]
        RUNNER["AnalysisRunner + BatchRunner / BatchJournal"]
        ISOL["AppContainer + AnalysisJob (네트워크 차단 · CPU/RAM/시간 상한)"]
        TOOLS["LocalToolRegistry (DPAPI 봉인 · EXE + 동반 DLL 해시)"]
    end

    subgraph Server["Local Engine (Python 3.14 · FastAPI + SQLite3 >= 3.51.3)"]
        API["127.0.0.1:0 직접 바인딩 소켓 · stdin nonce + 세션 토큰"]
        DB["SQLite 5테이블 (user_version=2 · 업그레이드 전 백업 · 버전 충돌 방지)"]
        DOMAIN["domain/tables (geometry·layout·units·extract) · profiling · harness"]
        STORE["storage (database · files · quota)"]
    end

    subgraph Client["Quiet Workbench UI (React 18 · TS · Tailwind · Radix)"]
        SHELL["Resizable 3단 워크벤치 (탐색기 | 문서·Data_Folder | 통합 AI)"]
        UNIVER["Univer Sheets + AI 표 + Markdown 메모"]
        SETTINGS["Settings 모달 (스킬 · 로컬 도구 · 분석 환경 · 저장소 · 정보)"]
    end

    Client <-->|"HTTP Loopback (OpenAPI)"| API
    Client <-->|"WebView2 PostMessage"| Desktop
    Desktop -->|"stdin 256bit nonce"| Server
    Desktop --> SJOB
    APPROVE --> RUNNER --> ISOL
    TOOLS --> RUNNER
```

### 2-1. 초경량 개인 백엔드 (`server/`)
- **최소 의존성 구성**: `fastapi` · `starlette` · `pydantic` · `pydantic-core`(cp314 win-x64) · `uvicorn`(`asyncio` + `h11`) + 표준 라이브러리 `sqlite3`. (`[standard]` 추가 패키지 배제, 빌드 PC에서 `site-packages` 완성 배포)
- **SQLite 안정성**: WAL-reset 데이터 손상 이슈가 수정된 **SQLite `>= 3.51.3`** 런타임/DLL을 고정하고 기동 시 `sqlite3.sqlite_version_info`를 자가 검증합니다.
- **기동 및 보안 계약**:
  - `127.0.0.1:0` 소켓을 직접 바인딩해 닫지 않고 Uvicorn(`workers=1`, `reload=False`)에 전달(포트 레이스 차단).
  - 제어용 `stdout`(ready·port·session_token)과 서버 로그 `stderr` 분리.
  - 256-bit 기동 `nonce`와 API 세션 토큰 분리(메모리 전용), 정확한 `Host` 및 WebView2 `Origin` 검증, 패키징 환경에서 Swagger/ReDoc 비활성화, 부모 종료·파이프 EOF 시 즉시 종료.
- **SQLite 5테이블 및 무결성**:
  - `projects`, `documents`(폴더·시트·메모 + `parent_id` 및 순환 방지), `ai_tables`(범위·구조·단위·추출 결과·버전), `attachments`, `revisions`.
  - 문서 버전 기반 덮어쓰기 충돌 방지, 문서 저장·AI 표 추출·이력 생성의 원자성, 추출 실패 시 마지막 정상 결과와 현재 문서 버전 분리 보존, 기존 v1에서 `PRAGMA user_version=2`로 이관, 업그레이드 전 자동 DB 백업, 쓰기 트랜잭션 밖 대용량 파일 처리.
- 클라이언트의 `client/src/schema.ts`는 OpenAPI에서 생성합니다. 네이티브 실행과 승인에는 별도의 WebView2 브리지를 사용합니다.

### 2-2. Desktop 호스트 (`desktop/`)
- **수명·격리 이중 Job 구조 유지**: `WindowsJob`(내장 서버 프로세스 수명)과 `AnalysisJob`(분석·도구 자원 제한)을 모두 분리 유지합니다.
- **모듈 경계**: `AnalysisIsolation`(AppContainer·ACL·네트워크 차단), `AnalysisRecovery`(비정상 종료 복구), `AnalysisRunner`(스트리밍 로그), `AnalysisEnvironment`, `BatchRunner`, `BatchJournal`, `SelectionViews`(다중 폴더), 경로·해시·직렬화 공용 모듈, `arkflow.py` SDK(`inputs()` 유지 + `input_meta()` 표시명 조회 추가).
- **개인용 편집 세션 (Client)**: `loading → ready → dirty → saving → ready / save_error`로 단순화하되, Enter 없이 입력 후 종료·이미지 업로드 직후 종료·숨겨진 탭 미저장 내용 보호를 유지합니다.

---

## 3. 수동 중계 하네스 프로토콜 (`<arkflow_tool>` v2) & 스트리밍 로그

### 3-1. 비-JSON 코드 블록 프로토콜 (`<arkflow_tool>` v2)
- ArkFlow의 자체 수동 중계 프로토콜로, 메타데이터만 JSON(`<meta>`)에 담고 Python 코드는 이스케이프 없는 원문 UTF-8(`<code>`)로 분리해 들여쓰기·`\n` 리터럴 오류를 구조적으로 줄이고 검출합니다.
```text
<arkflow_tool name="run_python">
<meta>{"inputs":["src_01","src_02","tbl_01"],"explanation":"두 그룹 시계열 병합 및 평가표 대조"}</meta>
<code>
import arkflow
import pandas as pd

for meta, path in zip(arkflow.input_meta(), arkflow.inputs()):
    print(meta["label"], path)
</code>
</arkflow_tool>
```
- **엄격 파서 규칙**:
  1. 허용 도구: 조회 전용5종(`list_files`, `read_columns`, `read_csv_slice`, `read_table`, `read_memo`)과 **승인 필수 실행 도구(`run_python`, `run_local_tool`)**를 엄격히 분리(`run_local_tool`은 절대 조회 도구로 분류하지 않음).
  2. 응답당 도구 요청 **최대 1개**만 허용. 모호하거나 복수 요청이 섞이면 즉시 거절.
  3. `<arkflow_tool ...>`, `<meta>`, `<code>`, `</code>`, `</arkflow_tool>`은 **독립된 줄**에서만 구조적 구분자로 인정하고, 종료는 **마지막 `</code>` + `</arkflow_tool>`** 조합으로 판별해 Python 문자열 내부의 `</code>` 충돌을 방지.
  4. 모델에는 전체 프레임을 `text` 코드 블록 한 겹으로 감싸도록 지시합니다. 수신 시 프레임 밖의 일반 설명과 바깥 펜스 한 겹을 허용합니다. `<code>` 내부의 펜스는 거절하고 Python 원문에 `strip()`·`dedent()`·개행 변환을 적용하지 않습니다.
  5. `<meta>`는 중복 키·미등록 키·비정상 숫자·과도한 중첩 거절.
  6. 분석용 Python과 동일 버전으로 **AST 구문 사전 검증** 수행, WPF 승인창의 전체 코드와 실제 실행 코드의 **SHA-256 일치** 검증.
- **비신뢰 입력 원칙**: 파일명, CSV 헤더·표본, 메모, AI 표, 스킬 본문, 도구 출력·로그에 실행 태그가 포함돼도 절대 명령으로 파싱하지 않으며, 실행 요청은 사용자가 직접 붙여넣은 응답에서만 파싱합니다.

### 3-2. 스트리밍 `stdout` / `stderr` 보존 구조
| 계층 | 정책 |
|---|---|
| **프로세스 파이프** | 종료(EOF)까지 중단 없이 끝까지 드레인 |
| **Desktop 메모리** | `stdout` **256 KiB**(앞 128 KiB 고정 버퍼 + 뒤 128 KiB 순환 버퍼), `stderr` **64 KiB** |
| **디스크 로그 파일** | Python은 `stdout.log` 16 MiB와 `stderr.log` 4 MiB를 따로 기록하고 20 MiB를 예약한다. RAM 2 GiB, 누적 CPU와 경과시간은 각각 600초다. Local Tool의 제한과 비공개 출력 정책은 유지한다. |
| **AI 릴레이 복사** | 중략 안내 문구 포함 **총 `<= 16,000자`** (앞 60% · 뒤 40% 보존). 보관 상한 초과 시 실제 보관 범위를 정확히 표기 |

---

## 4. 통합 AI 어시스턴트, 첨부 ID 계약 & AI 표 → Python 연동

### 4-1. 경로 대신 서버 발급 첨부 ID 계약
- 사용자가 채팅창 `[+ 첨부]` / `@` 팝오버 또는 우클릭 `AI 대화에 첨부`로 항목을 선택하면 서버가 대화·세대에 고정된 첨부 ID를 발급합니다.
```json
{
  "conversation_id": "conv_01",
  "generation": 1,
  "attachments": [
    {"id": "src_01", "kind": "folder", "label": "Group_A"},
    {"id": "src_02", "kind": "folder", "label": "Group_B"},
    {"id": "tbl_01", "kind": "table", "label": "평가표_A · 결과표"},
    {"id": "memo_01", "kind": "memo", "label": "노트_A.md"}
  ]
}
```
- LLM은 경로가 아니라 `{"inputs": ["src_01", "src_02", "tbl_01"]}`처럼 **첨부 ID**로만 요청하고, 서버와 Desktop이 실제 경로와 승인 스냅샷을 대조합니다.
- 이로써 복수 하위 폴더 교차 분석, 한글·공백 경로 오타, 동명 파일 충돌, 표시명(`Group_A`) 보존을 한 번에 해결합니다.

### 4-2. 첨부 종류별 최소 권한 & AI 표 → Python 정규화 JSON 연동
| 첨부 종류 | 허용 범위 |
|---|---|
| **폴더 (`folder`)** | 해당 하위 폴더의 승인된 파일 사본만 읽기 전용 제공 |
| **개별 파일 (`file`)** | 지정 파일 1개 사본만 제공 |
| **AI 표 (`table`)** | 승인된 `tbl_*` ID당 UTF-8 JSON 사본 1개. A/B/C는 값·단위·배율과 셀 출처(`Sheet1!E4` 등), 자유 영역은 실제 행·열과 표시 형식으로 출처를 재구성합니다. 원본 워크북은 제공하지 않습니다. |
| **메모 (`memo`)** | 저장한 버전의 본문만 조회합니다. Python 파일 입력에 포함하지 않습니다. |
| **스킬 (`skill`)** | 분석 지침·용어사전 참조 (1클릭 드롭다운 선택) |
| **이전 실행 결과** | 검증된 완료 결과만 연결 |

한 번에 1~20개의 중복 없는 입력 ID를 승인할 수 있습니다. 여러 표를 함께 선택할 수 있으며 폴더를 펼친 뒤 총 500파일·4 GiB까지 허용합니다. 일반 파일의 `sha256` 필드는 메타데이터 지문입니다. 표 사본과 실행 코드에는 본문 SHA-256을 사용합니다.

### 4-3. 다중 폴더 배치 선별(`selection.json` Schema 2) & 240,000자 예산
- 다중 폴더 선별 매니페스트 규격:
  ```json
  {
    "schema": 2,
    "pairs": [
      {"pair_id": "P001", "source": {"input_id": "src_01", "path": "sensor/001.csv"}, "tool_input": {"input_id": "src_02", "path": "raw/001.bin"}}
    ]
  }
  ```
- **240,000 UTF-16 문자 예산 우선순위** (최종 이스케이프 문자열 기준 재검증):
  1. 시스템 규칙 및 현재 권한 범위
  2. **사용자 질문과 선택한 스킬** *(임의 생략 금지 — 필수 항목만으로 한도 초과 시 사용자에게 첨부 축소 안내)*
  3. 현재 실행 코드 및 최신 오류
  4. 현재 분석 단계 및 검증된 참조
  5. 첨부별 헤더·표본·메모
  6. 과거 대화 및 실행 로그
- `Code` 폴더와 재현 UI는 제거하되, 실행 기록과 감사용 매니페스트는 내부적으로 보존하고 채팅 카드의 접힌 코드 뷰어 + `[.py 내보내기]`만 제공합니다.

---

## 5. 로컬 도구 — CMD 명령어 붙여넣기 & 격리 보안

- **UX**: `⚙ Settings → 로컬 도구`에서 익숙한 CMD 명령줄을 그대로 붙여넣어 등록할 수 있습니다.
  - 명령 형태는 `"<선택한 실행 파일>" --input "{input}" --out-dir "{output_dir}"`입니다. 첫 항목에는 네이티브 선택기로 지정한 실행 파일 경로를 사용합니다.
- **보안 실행 모델 (`CreateProcessW` 직접 실행, `cmd /c` 셸 보류)**:
  1. 등록 시 명령 문자열을 구조화 파싱(`executable`, `fixed_args`, 자리표시자 `{input}`·`{output}`·`{output_dir}`, `exe_sha256`)해 DPAPI로 봉인 저장.
  2. 실행은 셸 인터프리터 없이 **`CreateProcessW` 직접 실행** + `AppContainer` + `AnalysisJob` (Fail-Closed 유지). AI는 명령어·인자를 절대 변경할 수 없고 등록된 `tool_id`와 승인된 입력만 전달.
  3. **비대화형 GUI EXE 및 동반 DLL 지원**: 콘솔(`WindowsCui`)뿐 아니라 비대화형 명령행 동작이 격리 합성 테스트로 검증된 GUI(`WindowsGui`) EXE도 허용하며, 필요한 동반 DLL은 명시적 목록 + 개별 SHA-256 고정 후 **읽기 전용 도구 폴더**에 분리 스테이징(출력 폴더와 분리).
  4. **배치 기록 평문 제거**: `BatchJournal`에는 `tool_id`와 `config_sha256`만 저장하고, 재개 시 DPAPI 등록부에서 설정을 다시 읽어 모든 해시·인자를 대조한 뒤 재승인합니다.

---

## 6. Quiet Workbench UI & WebView2 드래그 앤 드롭

### 6-1. 검증된 프론트엔드 스택 및 라이선스
| 라이브러리 | 라이선스 | 역할 |
|---|---|---|
| Tailwind CSS (Preflight 비활성) | MIT | 디자인 토큰·간격·색상 통일 |
| Radix UI (Dialog·Popover·ContextMenu·Tabs·Tooltip) | MIT | 접근성·키보드 완성 UI 프리미티브 |
| `lucide-react` | ISC / MIT | 통일 아이콘 세트 (16px) |
| `react-resizable-panels` | MIT | 3단 부드러운 경계선 드래그 |
| `Pretendard` · `JetBrains Mono` | SIL OFL 1.1 | 로컬 WOFF2 번들 폰트 (외부 CDN 0건) |
| `sonner` · `cmdk` · `@tanstack/react-query` | MIT | 토스트 · `Ctrl+K` · 무깜빡임 서버 캐시 |
| Univer OSS · ExcelJS | Apache-2.0 · MIT | 스프레드시트 · `.xlsx` 순수 왕복 입출력 |

### 6-2. Tailwind ↔ Univer 충돌 방지 & UX 가드레일
- **Tailwind Preflight 비활성화**: `@import "tailwindcss/theme.css"` + `@import "tailwindcss/utilities.css"`만 로드하고 reset은 Workbench 영역에만 한정(Univer 컨테이너 내부 범용 스타일 금지). Radix Portal ↔ Univer 팝업 `z-index` 통합, Radix Dialog 개방 시 시트 단축키 차단 연동.
- [레이아웃·접근성 기준](05_ui_design_and_milestone_plan.md)
  - 단일 라이트 테마, 타이틀바 우측은 OS 창 제어(`—`, `□`, `×`)만 유지.
  - 좌하단 **`⚙ Settings`** 클릭 시 중앙 설정 모달(`스킬 · 로컬 도구 · 분석 환경 · 저장소 · 정보`)로 열려 문서 탭을 순수하게 유지.
  - AI 어시스턴트 헤더 `넓게 · 새 대화 · ×(닫기)` 제공(닫으면 탭 바 우측 `✦ AI 열기`), `< 1280px` 화면에서 AI 확장 시 좌측 탐색기 자동 접기.
  - 첨부 칩 2행 초과 시 `+N개` 접기, 한글 IME 조합 중(`isComposing`) `@` 팝오버 트리거 방지, React 텍스트 렌더링 원칙(`innerHTML` 금지), `focus-visible` 복원, WPF 승인창 전체 코드 스크롤 열람.
- **Windows 탐색기 드래그 앤 드롭**: WebView2 `postMessageWithAdditionalObjects`(`CoreWebView2File` / `CoreWebView2FileSystemHandle`)로 네이티브 경로를 받아 Base64 변환 없이 스트리밍 복사 + SHA-256 + 취소·부분 실패 보고를 지원합니다. 폴더 드롭은 **M1-C**에서 실증하며 실패 환경에서는 네이티브 폴더 선택기를 폴백으로 유지합니다.

---

## 7. 작업 표시줄 단일화, 사용자 지정 데이터 드라이브 & Velopack (MIT) `.exe` 설치파일

- **작업 표시줄 단일 아이콘**:
  - 최상위 UI 생성 전 `SetCurrentProcessExplicitAppUserModelID("ArkFlow.Desktop")` 호출.
  - 시작 메뉴·바탕화면 바로가기(`.lnk`)에 동일 AUMID 지정, 보조 승인창 `Owner` 설정 및 `ShowInTaskbar=False`.
  - 시작 메뉴 실행 · 직접 EXE 실행 · 작업 표시줄 고정 후 재실행 3종 검증.
- **사용자 지정 데이터 드라이브 (`data_root` — 로컬 고정 NTFS 볼륨)**:
  - 고정 포인터: `%LOCALAPPDATA%\ArkFlow\bootstrap.json` (`{"data_root": "..."}`, 미지정 시 기본 `%LOCALAPPDATA%\ArkFlow`) + `WebView2/` 캐시.
  - 무거운 사용자 데이터(`Workspace/`, `Analysis/`, `Skills/`, `Settings/`, `Logs/`)는 사용자가 선택한 `data_root`에서 관리하며, 용량·최소 여유(5 GB) 검사는 `data_root`의 실제 볼륨 기준으로 수행.
  - 보안 검증: **로컬 고정 NTFS 드라이브(`DRIVE_FIXED` + NTFS)**만 허용하고, 네트워크/매핑 드라이브·이동식 USB·심볼릭/정션·프로그램 설치 경로 중첩은 거절.
  - 선택 진입점: 첫 실행 환영 화면(M1-C/M2) 및 `Settings → 저장소`(M2).
- **Velopack(MIT)을 이용하는 사용자별 설치**
  - 관리자 권한 없이 설치하며, 설치기 이름은 `version.json`에 따라 `sandbox/v122/dist/ArkFlow-Setup-v{version}-win-x64.exe`로 정합니다. 배포본에 포함된 개별 런타임과 라이브러리에는 각각의 약관을 적용합니다.
  - 프로그램 경로(`%LOCALAPPDATA%\ArkFlowApp\` 등 사용자 프로그램 영역)와 사용자 데이터(`data_root`)를 엄격히 분리.
  - 업그레이드·제거 보장: 실행 중 프로세스 안전 종료, 교체 전 DB 백업, 분석 환경 버전 분리, 제거 시 사용자 데이터 기본 보존, 재설치 시 `bootstrap.json` 및 기존 데이터 재인식, 오프라인 WebView2 Evergreen Standalone 안내.
  - 자체 작성물의 Apache-2.0 적용 범위와 제3자 고지를 분리합니다. 기술적 고지 검증과 최종 재배포 권리 확인은 별도 판정합니다. [출하 체크리스트](04_desktop_security_and_packaging_spec.md)를 따릅니다.

---

## 8. 단계별 개발 이력과 회귀 검증 기준

| 단계 | 핵심 작업 | 다음 단계 진입 기준 (Gate) |
|---|---|---|
| **M1-A** | 신규 클린룸 골격, FastAPI + SQLite(`>= 3.51.3`) 5테이블, `127.0.0.1:0` 소켓·stdin nonce 기동, Desktop `WindowsJob`·`AppUserModelID` | 오프라인 기동·정상/비정상 종료·사용자 데이터 격리·SQLite 버전 검증 PASS |
| **M1-B** | `AppContainer` + `AnalysisJob` + `AnalysisRecovery`, 오프라인 분석팩, `Data_Folder` 저장소·쿼터(`data_root` NTFS 검증 포함), **첨부 ID 기반 복수 폴더 Python 실행 계약** | 폴더 2개 동시 Python 실행·`arkflow.input_meta()`·네트워크 차단·강제 종료 PASS |
| **M1-C** | WebView2 `AdditionalObjects` 파일/폴더 드롭 실증, `bootstrap.json` 사용자 지정 로컬 고정 NTFS 볼륨 선택, **Velopack (MIT)** 최소 Per-User 설치파일 실증 | 실제 파일·폴더 스트리밍 반입·작업 표시줄 단일 아이콘·설치/제거·별도 드라이브 데이터 보존 PASS |
| **M2** | Quiet Workbench UI(Tailwind 무-Preflight·Radix·Resizable Panels·로컬 폰트·Settings 모달·저장 위치 변경), 자유 폴더 트리, Univer 시트(AI 표 4종(열 제목·행 제목·항목/값·자유 영역), 순수 `.xlsx` 왕복), 메모, `Ctrl+K` | OpenAPI 계약 일치, 깜빡임 `0` Chrome E2E, UI-01 수치 및 화면 비교, 내보낸 `.xlsx` 메타데이터 클린 확인 |
| **M3** | 통합 AI 어시스턴트(`+ 첨부`/`@`·우클릭 첨부·스킬 칩), **AI 표 정규화 JSON → Python 입력**, `<arkflow_tool>` v2 엄격 파서 + AST 사전 검증, 스트리밍 `stdout`(256KiB 메모리·디스크 로그·16K 앞60%/뒤40%) | 복수 폴더+AI 표+메모 통합 분석 E2E, `</code>` 포함 코드·들여쓰기·승인 해시 검증 PASS |
| **M4** | 로컬 도구 CMD 붙여넣기 파싱 + `CreateProcessW` 직접 실행 + 비대화형 GUI EXE·동반 DLL 해시, `BatchRunner`/`BatchJournal`(평문 제거), 다중 폴더 3턴 파이프라인 | 합성 60세트 선별→변환→분석 완주, 중단·재개·재승인, 셸 인젝션 차단 PASS |
| **M5** | Velopack 브랜드 스플래시 설치파일 완성, 전체 회귀·라이선스 감사(외부 3건 `REVIEW` 정리 포함)·클린룸 명칭 감사(자체 산출물 0건·공식 제3자 해시 분리 검증) | 오프라인 신규 설치 → 업그레이드 → 제거 → 재설치 데이터 보존 + 전체 인수 PASS |
