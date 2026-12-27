# ArkFlow v1.2.2 — 작업 및 설계 규칙

이 저장소(`ArkFlow`)에서 일하는 모든 AI 에이전트와 사람이 따르는 기준 규칙입니다.

## 1. 제품 정체성과 범위

**ArkFlow — Personal AI Data Workspace**
평가표, 메모, 원시 데이터를 한 프로젝트에 연결하고 웹 AI 대화와의 수동 중계, 격리된 Python·로컬 도구로 분석하는 **개인 전용 데이터 워크스페이스**입니다.

### 저장소 구조
| 폴더 | 역할 | 스택 |
|---|---|---|
| `server/` | 개인용 초경량 로컬 엔진 (프로젝트·문서·AI표·프로파일러·스킬·`<arkflow_tool>` v2 하네스) | Python 3.14 · FastAPI · Uvicorn · SQLite3 (`>= 3.51.3`) |
| `client/` | Quiet Workbench UI (시트·AI표·메모·`Data_Folder`·통합 AI 어시스턴트·Settings) | React 18 · TypeScript · Tailwind CSS (Preflight 비활성) · Radix UI · `lucide-react` · `react-resizable-panels` · Univer |
| `desktop/` | Windows 데스크톱 호스트 (WebView2 · AppContainer/WindowsJob 격리 실행 · 배치 러너 · 로컬 도구 · Velopack(MIT) 설치파일) | C# .NET 10 WPF · WebView2 |
| `docs/` | 아키텍처, UI 규격, 하네스 계약, 단계별 검증 계획 | Markdown |
| `sandbox/` | *(Git 제외)* 격리 실행용 `Try-*.cmd`, 합성 테스트 데이터, QA 캡처 | — |
| `sandbox/v122/dist/` | *(Git 제외)* 사용자별 RC 설치파일과 SHA-256 | Velopack |

### 명시적 제외 범위 (Scope Guard)
- 팀 서버, 다중 사용자 인증·권한·그룹·파일 잠금·CSRF
- 특정 도메인에 종속된 코드·정규식·문서·표본 데이터 *(전용 규칙은 사용자의 `Skill`과 개인 등록 `Local Tool`에서 관리)*
- 외부 LLM API 자동 호출 *(사용자가 프롬프트를 확인하고 직접 복사·붙여넣기)*
- 별도 그래프/온톨로지 스튜디오, 코드 IDE 탭 및 `.run.json` 재현 UI *(실행 코드는 접힌 뷰어 확인 및 `.py` 내보내기만 제공)*
- 내보낸 `.xlsx` 내부의 숨김 시트·비표준 서명·레거시 메타데이터

## 2. 디자인 시스템 가드레일 (Quiet Workbench)

- **침묵과 여백**: 기본 화면은 조용하고 여백이 충분해야 하며, 스펙에 없는 경고 배너·설명 문단·개발자 내부 식별자(해시·티켓·staging 경로)를 임의로 노출하지 않습니다.
- **Progressive Disclosure**: 실행 코드, 상세 로그, 용량 상세는 기본 접힘(accordion / Settings 모달)으로 두고 사용자가 열 때만 표시합니다.
- **시각·상태 규칙**:
  - Tailwind CSS(Preflight 비활성화로 Univer 격리) + Radix UI + `lucide-react` + `react-resizable-panels` + 로컬 번들 `Pretendard`/`JetBrains Mono` (외부 CDN 금지)
  - 단일 라이트 테마 집중, 타이틀바 우측은 OS 창 제어(`—`, `□`, `×`)만 유지, 좌하단 `⚙ Settings` 모달 단일 진입점
  - 알림은 `sonner` 토스트, 단축 이동은 `cmdk`(`Ctrl+K`), 서버 상태는 `@tanstack/react-query`로 통일(깜빡임·DOM 언마운트 0건)
  - React 텍스트 렌더링 원칙(`innerHTML` 삽입 금지), 키보드 접근용 `focus-visible` 유지

## 3. 보안 및 격리 불변식

- **로컬 루프백 전용**: `server/`는 `127.0.0.1:0`에 직접 바인딩한 소켓을 유지 전달하며, `desktop/`이 stdin 파이프로 전달한 256-bit 일회성 기동 nonce와 별도 API 세션 토큰(메모리 전용)으로만 인증합니다. 외부 네트워크 통신은 0건입니다.
- **비신뢰 입력 분리**: 파일명, CSV 헤더·표본, 메모, AI 표 내용, 스킬 본문, 도구 출력, 로그는 모두 비신뢰 데이터이며, 실행 요청은 사용자가 직접 붙여넣은 응답에서만 파싱합니다.
- **권한과 승인**: 모든 Python 분석과 로컬 도구 실행(`run_local_tool` 포함)은 서버 발급 첨부 ID 범위 검증과 네이티브 WPF 승인 창(전체 코드 열람 + SHA-256 일치)을 거칩니다.
- **프로세스 격리**: 모든 분석·도구 실행은 `AppContainer` + `WindowsJob`(네트워크 차단·CPU/RAM/시간 상한·강제 종료) 안에서 수행합니다.
- **로컬 도구**: CMD 명령어 붙여넣기 입력을 지원하되 `CreateProcessW` 직접 실행(`cmd /c` 셸 보류)과 실행 파일·동반 DLL SHA-256 검증을 강제하며, 배치 기록에 도구 경로·인자 평문을 남기지 않습니다.

## 4. 용어·라이선스·Git 규칙

- 문서·주석·UI·오류 메시지는 **한국어**, 코드 식별자는 **영어**를 사용합니다.
- 범용 용어 표준: `Source Data`, `Record / Sample`, `Condition`, `Stage`, `Skill`, `Local Tool`, `Dataset Reference`.
- 자체 작성물은 Apache-2.0을 적용합니다. 의존성은 MIT · BSD · Apache-2.0 · ISC · SIL OFL 우선입니다. 제품 전체에 GPL 적용을 요구하는 패키지를 추가하지 않습니다. 제3자 고지 원문을 수정하지 않으며 원본 해시·구성요소별 조건과 별도 검토 사항은 AUD-01에 따라 구분합니다.
- 커밋 메시지는 영어 명령형으로 작성하며 `git add`는 경로를 명시합니다. **push와 merge는 사용자 승인 없이 하지 않습니다.**
