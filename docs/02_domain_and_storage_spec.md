# 02 · 도메인 규칙과 저장소 명세

ArkFlow v1.2.2 · [아키텍처](01_architecture_v1.md) · [API 계약](03_api_and_harness_spec.md) · [인수 계획](05_ui_design_and_milestone_plan.md)

각 규칙은 독립적인 검증 단위다. 예를 들어 `TBL-03`의 실패 경로는 `test_tbl_03_preserves_last_good`로 작성한다. 아래 수치의 단위는 명시된 바이트 또는 개수이며, GiB·MiB·KiB는 2진 단위다.

## 1. 소유권과 식별자

### PRJ-01 프로젝트 경계
- 프로젝트는 문서 트리 하나와 `Data_Folder` 하나를 소유한다. 자유 폴더는 `documents.kind=folder`, 물리 하위 폴더는 파일 시스템에서 관리한다. 두 트리 간 이름이 같아도 연결하지 않는다.
- 영속 ID는 서버 생성 UUID 소문자 표준형이다. 시간은 UTC 밀리초 정수, 화면은 현지 24시간제다. 표시명 변경으로 ID·물리 경로가 바뀌지 않는다. 상대 경로의 첫 기준은 항상 서버가 확인한 프로젝트 ID다.
- 이름은 NFC 정규화 후 앞뒤 공백을 제거하고 1~120자, `name_key=NFC(name.casefold())`로 비교한다. 제어문자·경로 구분자·끝점·예약 이름은 DAT-01에 따라 거절한다. 최상단 문서 이름 `Data_Folder`는 예약한다. 프로젝트 이름은 보관 중에도 재사용하지 않는다.
- 보관은 `archived_at` 갱신과 버전 증가로 끝낸다. 실행·반입 중이면 거절한다. 목록·내보내기·복원 외 작업을 닫고 대화 권한을 폐기한다. 보관은 용량을 반환하지 않는다.

### PRJ-02 트리 변경
부모는 같은 프로젝트의 활성 폴더 또는 `null`이다. 루트 바로 아래를 깊이 1로 두고 이동할 하위 트리까지 최대 32단계다. 이동·이름 변경·삭제는 해당 문서의 `expected_version`을 비교한다. 자기 자신·자손으로 이동, 동명, 타 프로젝트, 비어 있지 않은 폴더 삭제는 409다. 동일 대상을 재지정하면 버전을 올리지 않는다. 삭제는 `deleted_at`을 기록하고 활성 탐색·첨부에서 제외한다. 자동 물리 삭제는 없다.

## 2. SQLite 저장 계약

### DB-01 연결과 초기화
`Workspace/arkflow.sqlite3`를 사용한다. 실제 로딩된 `sqlite3.sqlite_version_info >= (3,51,3)`, JSON 함수, STRICT, 외래 키를 검사한 뒤에만 쓰기를 연다. 단일 서버, 연결별 `foreign_keys=ON`, `busy_timeout=5000`, `synchronous=FULL`, 파일 DB `journal_mode=WAL` 확인이 필수다. 쓰기는 한 큐에서 `BEGIN IMMEDIATE`로 직렬화하고 실패는 전부 롤백한다. 읽기 트랜잭션을 열어 둔 채 스트리밍하지 않는다.

### DB-02 스키마 2
사용자 테이블은 아래 5개뿐이다. 이름 정규화·UUID·버전 증가·자식 깊이·JSON 내부 구조는 서비스가 추가 검증한다. `attachments`는 문서에 삽입한 이진 자료다. 대화별 첨부 권한은 별도의 메모리 데이터다.

```sql
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 120),
  name_key TEXT NOT NULL UNIQUE,
  version INTEGER NOT NULL DEFAULT 1 CHECK(version >= 1),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  archived_at INTEGER
) STRICT;

CREATE TABLE documents (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  parent_id TEXT,
  kind TEXT NOT NULL CHECK(kind IN ('folder','sheet','memo')),
  name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 120),
  name_key TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK(version >= 1),
  body_json TEXT NOT NULL CHECK(json_valid(body_json) AND json_type(body_json)='object'),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  UNIQUE(project_id,id),
  FOREIGN KEY(project_id,parent_id) REFERENCES documents(project_id,id) ON DELETE RESTRICT,
  CHECK(parent_id IS NULL OR parent_id<>id),
  CHECK(kind<>'folder' OR body_json='{}')
) STRICT;
CREATE UNIQUE INDEX doc_siblings ON documents(project_id,coalesce(parent_id,''),name_key)
  WHERE deleted_at IS NULL;
CREATE INDEX doc_children ON documents(project_id,parent_id,deleted_at);

CREATE TABLE ai_tables (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE RESTRICT,
  sheet_id TEXT NOT NULL,
  name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 120),
  name_key TEXT NOT NULL,
  range_a1 TEXT NOT NULL,
  layout_type TEXT NOT NULL CHECK(layout_type IN ('raw_grid','column_header','row_header','key_value')),
  spec_json TEXT NOT NULL CHECK(json_valid(spec_json) AND json_type(spec_json)='object'),
  attempted_version INTEGER NOT NULL CHECK(attempted_version >= 1),
  good_version INTEGER,
  result_json TEXT CHECK(result_json IS NULL OR
    (json_valid(result_json) AND json_type(result_json)='object')),
  error_code TEXT,
  updated_at INTEGER NOT NULL,
  UNIQUE(document_id,name_key),
  CHECK((good_version IS NULL AND result_json IS NULL) OR
    (good_version IS NOT NULL AND good_version BETWEEN 1 AND attempted_version
      AND result_json IS NOT NULL)),
  CHECK((error_code IS NULL AND good_version IS NOT NULL AND good_version=attempted_version)
     OR (error_code IS NOT NULL AND (good_version IS NULL OR good_version<attempted_version)))
) STRICT;
CREATE INDEX tbl_sheet ON ai_tables(document_id,sheet_id);

CREATE TABLE attachments (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  media_type TEXT NOT NULL CHECK(media_type IN ('image/png','image/jpeg')),
  size_bytes INTEGER NOT NULL CHECK(size_bytes>0),
  sha256 TEXT NOT NULL CHECK(length(sha256)=64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
  created_at INTEGER NOT NULL,
  UNIQUE(document_id,sha256)
) STRICT;

CREATE TABLE revisions (
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE RESTRICT,
  version INTEGER NOT NULL CHECK(version>=1),
  snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json)
    AND json_type(snapshot_json)='object'),
  created_at INTEGER NOT NULL,
  PRIMARY KEY(document_id,version)
) STRICT;
CREATE INDEX rev_time ON revisions(created_at);

CREATE TRIGGER doc_insert_parent BEFORE INSERT ON documents
WHEN NEW.parent_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT,'INVALID_PARENT') WHERE NOT EXISTS (
    SELECT 1 FROM documents WHERE id=NEW.parent_id AND project_id=NEW.project_id
      AND kind='folder' AND deleted_at IS NULL);
END;
CREATE TRIGGER doc_move BEFORE UPDATE ON documents
BEGIN
  SELECT RAISE(ABORT,'IMMUTABLE') WHERE NEW.id<>OLD.id
    OR NEW.kind<>OLD.kind OR NEW.project_id<>OLD.project_id;
  SELECT RAISE(ABORT,'INVALID_PARENT') WHERE NEW.parent_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM documents WHERE id=NEW.parent_id AND project_id=NEW.project_id
      AND kind='folder' AND deleted_at IS NULL);
  SELECT RAISE(ABORT,'CYCLE') WHERE EXISTS (
    WITH RECURSIVE chain(id) AS (
      SELECT NEW.parent_id
      UNION
      SELECT d.parent_id FROM documents d JOIN chain c ON d.id=c.id
    ) SELECT 1 FROM chain WHERE id=NEW.id);
  SELECT RAISE(ABORT,'NOT_EMPTY') WHERE NEW.deleted_at IS NOT NULL AND EXISTS (
    SELECT 1 FROM documents WHERE parent_id=NEW.id AND deleted_at IS NULL);
END;
CREATE TRIGGER tbl_owner BEFORE INSERT ON ai_tables
BEGIN
  SELECT RAISE(ABORT,'INVALID_SHEET') WHERE NOT EXISTS (
    SELECT 1 FROM documents WHERE id=NEW.document_id AND kind='sheet' AND deleted_at IS NULL);
END;
CREATE TRIGGER tbl_owner_fixed BEFORE UPDATE OF document_id ON ai_tables
WHEN NEW.document_id<>OLD.document_id
BEGIN
  SELECT RAISE(ABORT,'IMMUTABLE');
END;
```

### DB-03 기동·이관·복구
1. 앱 전용 단일 실행권 확보 후 `PRAGMA user_version`을 읽는다. 0이면서 사용자 객체가 전혀 없는 새 DB만 초기화한다. 미식별 DB, 더 높은 버전, 잘못된 5테이블 구조는 쓰지 않고 복구 안내로 전환한다.
2. 프로그램 교체 전과 기존 DB 버전 상승 직전에 쓰기를 정지한다. 교체 도우미는 정확한 v1·v2 카탈로그만 읽으며 이관하지 않는다. 기동 이관은 교체 전 백업과 별개로 v1 원본을 다시 백업한다. 사이드카에는 실제 원본 버전을 기록한다. SQLite 온라인 백업 API로 `Workspace/backups/<utc>-<uuid>.sqlite3.partial`에 복제한다. WAL 파일 일부만 복사하지 않는다.
3. 복제본의 `integrity_check=ok`, `foreign_key_check` 0행, 원본과 버전·행 수 일치, SHA-256 기록 후 원자적으로 확정한다. 백업 공간 부족·잠금·검사 실패 시 교체/이관을 중단한다. 첨부 객체는 별도 보존하며 백업 참조도 회수 금지다.
4. 자유 영역을 수용하려고 DB-02의 AI 표 종류 제약만 확장한다. 빈 DB는 v2로 생성한다. v1은 `BEGIN IMMEDIATE` 안에서 카탈로그와 무결성을 재확인한다. `ai_tables`를 `ai_tables_v1`으로 바꾸고 소유권 트리거 2개와 `tbl_sheet`를 내린다. 새 표를 원문 DDL로 만들고 삭제된 시트 소속까지 13열 전부를 rowid 순으로 복사한다. 임시 표를 제거한 다음 인덱스와 트리거를 복원한다. 이 순서는 이름 인용 차이와 삭제된 시트의 복사 거절을 방지한다. v2 카탈로그 일치와 무결성을 확인한 뒤 `PRAGMA user_version=2`를 마지막으로 커밋한다. v1 백업은 복원 후 다음 기동에서 이관한다. 중간 자동 커밋을 허용하지 않는다. 중단 후 재기동은 원본 버전을 재판정한다. 손상 시 원본을 격리 보존하고 사용자 확인 후 검증된 사본으로 복구한다.

## 3. 문서와 AI 표

### DOC-01 편집 단위와 충돌
`folder={}`, `memo={text}`, `sheet={workbook,attachment_ids}`로 저장한다. 워크북에는 시트 순서와 안정된 시트 ID, 셀 값·수식·계산 결과·서식·병합·행열 크기·이미지 앵커를 둔다. 실행 상태와 파일 경로는 제외한다. 본문 JSON은 UTF-8 최대 32 MiB, 메모 본문은 2 MiB다. 생성 시 버전 1과 첫 이력, 이후 실질 변경당 정확히 +1이다.

- 새 본문과 전체 표 정의 집합을 함께 보낸다. 기존 표 누락은 명시적 `removed_table_ids`와 정확히 일치해야 한다. 문서 생성 시 표 목록은 빈 배열이다. 신규 표는 요청 안의 고유한 `client_key`로 결과 ID와 매칭한다.
- 쓰기 큐 안에서 활성 프로젝트·문서와 `expected_version`을 재확인하고 `UPDATE ... WHERE id=? AND version=?`의 영향 행 수 1을 요구한다. 충돌은 409와 현재 버전, 초안은 유지한다. 무변경 저장도 버전 비교가 먼저다.
- `revisions.snapshot_json`은 확정 시점의 이름·부모·종류·삭제 표시·본문·전체 표 정의와 추출 상태/결과·첨부 ID를 담는다. 문서당 최신 25개만 같은 커밋에서 보존한다. 되돌리기는 활성 문서의 과거 본문과 정의를 현재 이름·위치로 새로 저장하고 재추출한다.

### DOC-02 저장 경계
1. 짧게 읽은 버전과 불변 입력으로 트랜잭션 밖에서 첨부 검증, 본문 직렬화, 모든 표 추출 후보, 이력, 용량 예약을 준비한다. 계산 완료 전의 수식 캐시는 유효값으로 보지 않는다.
2. 최종 쓰기에서 버전과 첨부 소유권을 재검사하고 문서·표·이력을 함께 확정한다. 이름/위치 변경도 표의 시점이 같은 문서 버전을 가리키도록 같은 절차를 따른다. 삭제 시 표와 첨부는 보존하되 읽기 범위에서 제외한다.
3. 예상 가능한 표별 데이터 오류만 TBL-03으로 저장한다. 스키마 위반, 임의 ID 교체, 추출기 내부 장애, 이력 삽입 실패, 디스크 부족은 전체 롤백한다. DB 자체 작업을 제외한 파일 읽기·쓰기·해시·복사·압축·외부 호출은 쓰기 트랜잭션 안에서 금지한다.
4. 커밋 후 캐시와 대화 참조를 무효화한다. 응답 유실 시 재조회하여 버전과 내용이 일치할 때만 저장 완료 처리한다.

### DOC-03 삽입 이미지
활성 문서만 업로드를 받는다. 1개 16 MiB·디코딩 2천만 픽셀 이하 PNG/JPEG로 확장자·시그니처·실제 디코딩을 대조한다. 임시 파일에 스트리밍 후 검증하고 `Workspace/objects/<document_id>/<sha256>`에 덮어쓰기 없이 확정한 다음 짧은 DB 작업으로 등록한다. 동일 문서·동일 해시는 기존 ID를 반환한다. 다음 본문 저장이 참조를 확정한다. 취소·실패한 미참조 객체는 현재 본문·이력·백업·진행 중 업로드까지 확인하기 전에는 삭제하지 않는다.

### TBL-01 범위와 구조
`geometry`는 단일 시트의 닫힌 직사각형 `A1:E6`과 병합 앵커, `layout`은 구조, `units`는 값 해석, `extract`는 Record / Sample 및 출처를 담당한다. 범위는 좌상단에서 우하단 순, 시트 ID 별도, 절대 기호·다중 영역·행/열 전체 금지다. 같은 시트 내 표끼리 겹치거나 경계가 병합을 자르면 확정을 거절한다.

| layout_type | 입력 규칙 | Record / Sample과 예외 |
|---|---|---|
| `raw_grid` 자유 영역 | 단일 셀부터 허용. `note`와 `needs_review` 외 구조 설정 금지 | 헤더를 추정하지 않고 원본 행·열 좌표와 병합을 유지한다. |
| `column_header` A | 위쪽 `header_depth` 1~3행, 나머지 1행 이상 | 아래로 한 행씩, 헤더 병합은 앵커를 공유한다. |
| `row_header` B | 왼쪽 `header_depth` 1~3열, 나머지 1열 이상 | 오른쪽으로 한 열씩, A의 축을 교환한다. |
| `key_value` C | 선택 `group_col`과 1개 이상 `pairs:[{key_col,value_col}]`, 범위 내 0부터 시작하는 서로 다른 열 | 위에서 아래, 같은 행은 왼쪽부터 읽는다. 그룹 열이 없으면 카드 1개다. 병합 블록 또는 매번 새 그룹명으로 구분하며 빈칸 상속은 `fill_down=true`인 경우에만 허용한다. |

- 신규 지정은 자유 영역이 기본이다. 한 줄 메모는 제어 문자 없이 500자까지 허용하고 앞뒤 공백을 정리한다. 빈 메모는 키를 생략한다. 기존 A/B/C는 사용자가 전환할 때까지 정의를 유지하고 전환 시 구조 설정을 모두 지운다.
- A/B의 병합된 제목 경로는 중복 앵커를 한 번만 사용해 ` / `로 잇는다. 값 병합은 같은 필드 안에서만 상속하고 실제 앵커를 기록한다. 빈 헤더·같은 표시명은 상대 위치로 구별한다. C의 양쪽이 빈 쌍은 건너뛰며 값만 있거나 그룹이 불명확하면 검토 대상으로 둔다. 반복 항목을 덮어쓰지 않는다.
- A/B 필드 키는 정의에 저장한 불변 ID, C는 사용자 확인된 항목명과 동일 그룹 내 출현 순번에 연결한 키다. 키·단위·배율 재정의는 `spec_json`에 둔다. 한 Record 안에 순서 있는 `cells[]`를 둔다. 전체 공백 Record는 제외하고 0과 false는 보존한다.

### TBL-02 값과 출처
- 자유 영역은 한 문서 합산 25만 셀과 표별 64 MiB 한도를 적용한다. 메모·표시 형식·이스케이프를 포함한다. 병합 앵커만 값을 보유하고 나머지 위치는 null이다. 공백 행을 생략해도 원래 행 번호를 보존한다. 숫자 0과 false는 값이다. 날짜는 ISO로 변환하며 수식은 계산된 값만 허용한다. 아래 필드별 해석은 A/B/C 전용이다.
`value`는 배율을 적용하기 전 유한 숫자·문자열·불리언·null이다. `unit`은 명시적 단위 또는 null, `scale`은 유한 양수(기본 1)다. 연산 시 숫자에만 `value × scale`을 한 번 적용한다. 빈칸을 0으로 대체하지 않는다. 표시 문자열을 그대로 다시 곱하지 않는다. 날짜·시간은 원래 스타일과 날짜 기준을 확인해 ISO 문자열로 보낸다.
- 값별 수동 확정 → 해당 셀의 명시 형식 → 해당 항목/헤더 순으로 적용한다. C는 같은 열에서도 항목마다 다르게 계산한다. 모순·모호한 숫자 변환·계산 오류는 검토 사유로 남긴다. 숫자가 아닌 텍스트의 단위를 임의 추정하지 않는다.
- `source_cell`은 실제 값의 앵커다. 예를 들어 `Sheet1!E4`가 31.5이면 출처도 E4다. 제목과 그룹 위치는 `label_cell`과 `group_cell`로 분리한다. 시트명 공백·따옴표는 Excel 주소 문법으로 인용한다. 점프는 문서 ID·시트 ID·버전·좌표를 다시 검증한다. 정규화 JSON은 03의 INP-02가 기준이다.

### TBL-03 마지막 정상 결과
자유 영역과 기존 세 구조 모두 저장한 결과의 schema를 기준으로 열람한다. 전환 도중 오류가 발생해도 이전 결과를 새 구조로 재해석하지 않는다.

현재 문서 버전 = `attempted_version`이다. 정상 시 `good_version`도 같고 `error_code=null`이다. 데이터 구조 훼손·재계산 미완료·출처 불명은 각각 `STRUCTURE`, `CALC_PENDING`, `SOURCE_UNKNOWN`으로 남긴다. 실패한 표는 현재 정의와 오류만 갱신하고 기존 `good_version/result_json`은 바이트 그대로 보존한다. 첫 실패는 둘 다 null이다. 다른 정상 표는 갱신한다. 이전 결과는 시점 표기와 함께 열람만 허용하고 AI·Python·현재 셀 점프에서 제외한다. 재시도 성공 시 새 버전으로 교체한다.

### TBL-04 구조 편집
자유 영역은 제목이나 쌍에 의존하지 않는다. 행·열 일부 삭제는 남은 범위만 보정한다. 해당 시트나 대상 행·열이 전부 사라진 경우만 재검토로 전환한다.

표 앞 삽입은 양 끝을 이동하고 내부 삽입은 끝을 늘린다. 바로 뒤 입력은 범위를 바꾸지 않는다. 삭제는 남은 구간의 새 좌표를 계산한다. 제목·필수 쌍·시트 전체 소실 시 마지막 유효 범위를 보존하고 `spec_json.needs_review=true`로 잠정 무효화한다. 같은 편집 명령의 실행 취소·다시 실행은 셀과 정의를 함께 복원한다. 사용자가 재지정하거나 제거할 때까지 무효 정의는 겹침 계산과 실행에서 제외한다.

### XLS-01 순수 통합 문서
- ExcelJS로 선택한 `.xlsx`의 가시 시트 순서, 값·지원 수식과 확인된 결과·기본 서식·병합·열 너비·행 높이·검증 이미지 앵커를 변환한다. 확장자·ZIP 멤버 경로·암호화·중복·총 전개량(256 MiB)·항목 수(10,000)를 먼저 검사한다.
- 숨김/매우 숨김 시트, 매크로, 외부 연결, 실행 객체, 미지원 필수 수식은 가져오기 전에 사유를 표시하고 거절한다. 무해한 미지원 장식은 손실 목록 확인 후만 진행한다. 계산 결과가 불확실하면 재계산까지 표를 보류한다.
- 내보내기는 새 표준 워크북에 허용 요소만 쓴다. 값 문자열은 수식으로 승격하지 않는다. 숨김 시트·사용자 정의 XML·앱 전용 이름/서명·표 ID·대화·절대경로를 추가하지 않는다. 해제한 패키지의 관계와 전체 XML을 검사하고 재열어 값·수식·병합·이미지 좌표를 대조한다. 재가져오기 시 AI 표는 자동 복구하지 않는다.

## 4. 물리 저장소와 용량

### DAT-01 경로 경계
선택된 사용자 데이터 루트(`<data_root>`, 기본값 `%LOCALAPPDATA%\ArkFlow`, `bootstrap.json`으로 D드라이브 등 로컬 고정 NTFS 볼륨 지정 가능) 아래 `Workspace/projects/<project_id>/`의 `Data_Folder/`, `Data_Folder/output/`, `.internal/staging/`, `.internal/executions/`을 최초 접근 시 만든다. 표시명으로 폴더를 만들지 않는다. DB 커밋 후 지연 생성하며 생성 실패는 재시도 가능하다. `<data_root>` 자체는 로컬 고정 NTFS 볼륨(`DRIVE_FIXED` + NTFS)이어야 하며 네트워크/매핑 드라이브·이동식 드라이브·심볼릭 링크·정션·프로그램 설치 폴더와의 중첩을 거절한다.

- 논리 경로는 Data_Folder 기준 UTF-8 NFC, 구분자는 `/`, 루트는 빈 문자열 하나만 허용한다. 본문 JSON 경로는 URL 디코딩하지 않는다. 쿼리 경로는 프레임워크에서 한 번만 디코딩한다. 비어 있는 중간 요소, `.`·`..`, 역슬래시, 드라이브·네트워크·장치 경로, 콜론, 제어문자, `< > " | ? *`, 끝 공백·점, 확장자를 붙인 장치 예약명도 거절한다.
- 프로젝트 경계부터 모든 조상과 대상을 재분석 지점을 따라가지 않는 핸들로 연다. 최종 볼륨·경로 요소 경계·파일 ID와 일반 파일 링크 수 1을 확인한다. 정션·심볼릭 링크·하드링크·대소문자/정규화 충돌·검사 불가능한 객체는 거절한다. 생성·확정·삭제 직전에도 부모 핸들을 고정하고 바뀌면 중단한다.
- `Data_Folder` 및 최상단 `output` 자체의 덮어쓰기·삭제·이름 변경을 금지한다. 결과는 검증된 실행만 새 하위 경로에 게시한다. 기본 탐색용 인벤토리에서 `output/`은 제외한다. 사용자가 명시적으로 선택한 완료 결과만 다음 입력이 된다.

### DAT-02 반입·취소·반출
1. 네이티브 드롭/선택기의 원본은 읽기 전용이다. Desktop이 대상 프로젝트·경로·파일 수·총 바이트를 확인하고 예약한다. 재귀 깊이는 32, 요청당 일반 파일 10,000개까지다. 빈 폴더는 보존한다. 이름 충돌 시 해당 항목을 건너뛰고 보고한다.
2. 요청별 staging에 최대 8 MiB 단위로 복사하며 SHA-256을 계산한다. 취소는 청크마다 확인한다. 원본의 파일 ID·크기·수정 시각, 읽은 길이와 대상 검증을 대조한다. 변경·읽기 실패는 해당 사본만 폐기한다. 확정 전 flush 후 동일 볼륨에서 덮어쓰기 없는 원자적 이름 변경을 사용한다.
3. 항목별 `imported/skipped/failed/cancelled`, 상대경로·바이트·오류 코드를 반환한다. 실패 후 독립 항목은 계속하고 취소·공간 부족 시 새 복사를 중단한다. 이미 확정된 파일은 유지한다. 중단된 임시는 소유 요청 확인 후 정리한다. 반입 해시는 내부 인벤토리에 기록하되 일반 입력 승인 시에는 목록·크기·수정 시각으로 대조한다. 같은 크기·시각을 보존한 변경은 검출이 보장되지 않는다.
4. 이름 변경·삭제는 명시한 상대경로와 직전 목록의 `entry_version`을 재검증한다. 폴더 삭제는 재귀 합계와 별도 확인이 필요하다. 사용 중인 대상은 거절한다. 반출은 네이티브 저장 위치 선택 후 복사한다. 앱 내부·원본으로의 역덮어쓰기는 금지한다.

### DAT-03 용량
- 첫 한도 30,000,000,000 B, 최소 여유 5,000,000,000 B다. `used`는 `<data_root>` 아래 Workspace 전체(보관·DB와 WAL·백업·이미지·결과·staging·실행 기록 포함), Skills, Settings, Logs의 일반 파일 길이 합이다. 프로그램·Analysis 환경·WebView2 캐시는 한도 밖이며, 최소 여유 5 GB 검사는 `<data_root>`가 위치한 실제 볼륨의 여유 공간으로 계산한다. 중복 경로를 두 번 세지 않는다.
- `reserved`는 아직 쓰지 않은 예약량만 합산한다. 신규 예약 `n`은 `used + reserved + n ≤ limit`이고 해당 볼륨에서 `free − reserved − n ≥ 5,000,000,000`일 때만 허용한다. 쓰기마다 남은 예약량을 줄인다. 같은 볼륨에서 이름만 변경할 때는 추가 예약하지 않는다. 단일 서버가 예약을 직렬화하며 Desktop도 같은 예약을 사용한다.
- 실제 사용량과 예약의 합을 기준으로 80%·90% 이상에서 단계별 표시한다. 이 합 미만으로 한도를 낮추면 409다. 초과·공간 부족 시 신규 반입·실행·증가 쓰기는 507로 거절하고 조회·정리·반출은 허용한다. 계산 불능이면 신규 예약을 중지한다. 시작·정리·예약 만료 후 재집계한다.
- 저장소 화면은 프로젝트별 물리 사용량과 공용 DB·백업 등 공통분을 구분한다. 예약분은 별도다. 신규 실행 전 입력 사본·산출물·로그의 최대 점유량을 확보한다. 비정상 종료 후 실행 소유자가 없는 임시 영역만 회수한다. Source Data와 완료 결과를 자동 제거하지 않는다.

### DAT-04 프로파일과 미리보기
1차 탐색은 상대경로·크기·수정 시각·확장자의 목록과 그룹별 수만 계산한다. 탐색 때문에 모든 본문을 읽지 않는다. 2차는 명시한 파일 우선, 그 뒤 그룹별 정렬된 대표 파일을 최대 3개씩, 전체 20개까지 선택한다. 명시 선택이 20개를 넘으면 다시 선택한다. 파일당 16 MiB, 요청당 64 MiB·10초에서 멈추고 불완전 범위를 표시한다.
- CSV/TSV의 미리보기, 프로파일과 열·행 조회는 같은 `TabularDetector`로 판독한다. UTF-16 LE/BE, UTF-8 BOM, UTF-8, CP949를 지원한다. 빈 줄·키와 값으로 된 서문 뒤에서 쉼표, 탭, 세미콜론, 세로줄의 본문 열 수 일치도를 비교한다. 구분자가 둘 이상이고 다음 데이터와 폭이 맞는 # 행을 헤더 후보로 남긴다.
- 물리 행 `header_row_index`, `data_start_row` 및 열 인덱스는 0부터 센다. `preamble_lines`, `confidence`, `warnings`를 보내며 모호할 때만 원문 상단 표본을 첨부하고 확인 질문을 요구한다. 300열까지 전 헤더, 301열 이상은 헤더·표본 모두 원본 앞 30열과 인덱스를 맞추고 끝 10열·구간을 별도 요약한다. 빈 이름과 동명 열은 위치로 구별한다. 헤더가 잘렸으면 열 수를 추정값으로 확정하지 않는다. JSON·텍스트는 64 KiB, 표 미리보기는 100행 × 50열 이하다. XLS-01 검사 후 제한된 시트 값만 읽는다.
- 이미지에는 DOC-03 검증을 적용한다. 기타 바이너리는 크기·확장자만 제공한다. HTML/SVG는 실행·탐색하지 않는다. 캐시는 프로젝트·상대경로·파일 식별자·크기·수정 시각·확인된 해시·판독 버전으로 분리하며 변경 시 무효화한다.

### SKL-01 Skill
- 기본 선택은 `Settings/skill.json`의 `default_skill_id` 하나로 관리한다. 선택만 바꾸면 Markdown 파일과 SHA-256, 이미 열린 대화의 권한은 그대로 유지한다. 잘못된 설정·삭제된 대상은 선택하지 않는다.
`Skills/<id>.md`에 UTF-8, 최대 64 KiB로 저장한다. 첫 줄 `# 표시명`과 본문을 한 파일로 유지한다. 가져올 때 제목이 없으면 검증한 파일명으로 제안하고 사용자 확인 후 저장한다. 버전은 저장 바이트의 SHA-256이다. 변경·삭제는 기대 해시 일치 후 원자 교체한다. 현재 선택된 Skill 내용이 바뀌면 대화 세대와 실행 제안이 무효가 된다. 본문은 설명용 데이터이며 파일 범위·도구 등록·승인을 변경하지 못한다.

### LOG-01 보존과 회수
`.internal/executions/<execution_id>/`는 입력·결과 매니페스트, 상태 기록, 승인 대상 해시, Python 실행당 합계 20 MiB를 예약하는 `stdout.log`(16 MiB)와 `stderr.log`(4 MiB)를 가진다. 스트림 정책은 03의 LOG-02를 따른다. 진단 로그는 `Logs/`에 별도 순환 보관한다(파일당 2 MiB, 최신 5개). 질문·원문·토큰·네이티브 절대경로·도구 인자는 진단 로그에 기록하지 않는다. 사용자 코드 출력에는 민감한 내용이 있을 수 있어 자동 전송하지 않는다.
- 정리는 끝난 실행의 지정 로그 두 종류와 소유자가 없는 임시 파일만 대상으로 한다. 실행 중·복구 대기·재개에 필요한 매니페스트는 보존한다. 삭제 직전 대상·예상량을 확인하고 실제 삭제량·건너뛴 항목을 반환한다. 로그가 없으면 '정리됨'과 원래 수집량을 표시한다.

### DAT-01 · XLS-01 표 파일 변환

CSV/TSV는 공용 판독기의 헤더부터 읽고 서문 등 판독 경고를 사용자에게 전달한다. 유한 십진수만 숫자로 취급한다. 선행 0 식별자, 수식처럼 보이는 값, 경로 등은 수식이나 링크가 생기지 않는 문자열이다. 시트는 16 MiB·20만 셀·요청 32 MiB, XLSX는 64 MiB·100만 셀을 상한으로 두고 초과 시 일부만 저장하지 않고 거절한다.
