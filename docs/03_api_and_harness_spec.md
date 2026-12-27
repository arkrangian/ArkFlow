# 03 · 로컬 API와 수동 중계 하네스

ArkFlow v1.2.2 · [저장소](02_domain_and_storage_spec.md) · [Desktop](04_desktop_security_and_packaging_spec.md) · [인수 계획](05_ui_design_and_milestone_plan.md)

## 1. 기동과 통신 경계

### BOOT-01 한 번의 기동
1. Desktop은 익명 파이프 3개를 만들고 WindowsJob에 서버를 배정한다. stdin으로 UTF-8 JSON 한 줄 `{v:1,nonce,host_token}`을 1회 전달하고 쓰기 끝을 유지한다. 두 값은 서로 독립인 32바이트 난수의 패딩 없는 base64url이다. 인자·환경 변수·디스크·로그에 두지 않는다.
2. 서버는 5초 안에 최대 4 KiB 한 줄을 읽고 스키마를 검증한다. 첫 줄 이후 추가 데이터·EOF·부모 종료는 종료 신호다. DB-01~03 검사 중에도 신호를 감시한다. `AF_INET/SOCK_STREAM` 소켓의 독점 주소 사용을 설정하고 `127.0.0.1:0`에 직접 bind/listen한다. `getsockname`으로 얻은 포트를 유지한 같은 소켓을 Uvicorn `serve(sockets=[sock])`에 전달한다. 포트 선점 후 닫기·재바인딩은 금지한다.
3. FastAPI·Starlette·Pydantic·pydantic-core·Uvicorn을 고정한다. `asyncio`, `h11`, worker 1, reload·proxy headers·외부 접근 로그 비활성이다. lifespan 준비와 소켓 수신 가능을 모두 확인한 뒤 stdout에 `{v:1,ready:true,port,session_token,proof}` 한 줄만 flush한다. `session_token`은 서버가 독립 생성한 32바이트 난수다.
4. `proof`는 nonce 원본을 키로 `v1|<10진 포트>|<session_token>`의 ASCII 바이트에 계산한 HMAC-SHA256의 소문자 hex다. Desktop은 일치·포트·형식·단일 응답을 검증한 뒤 양쪽 nonce를 폐기한다. 실패는 `{v:1,ready:false,code}`만 허용한다. 60초 안에 준비되지 않으면 Job을 종료하고 재시도 시 모두 새로 발급한다.
5. WebView2 최상위 신뢰 문서에만 port와 session_token을 메모리로 전달한다. host_token은 Desktop과 서버만 가진다. 서버 진단은 비밀값을 제거한 stderr에 쓴다. EOF 시 바로 신규 요청·토큰·미승인 제안을 폐기하고 활성 쓰기를 정리한다. 정상 종료 유예 2초 뒤 호스트가 강제 종료한다. 호스트 소실은 Job 핸들 종료로 보장한다.

### BOOT-02 HTTP 검사
- Base URL은 `http://127.0.0.1:<port>/api/v1`이다. 실제 peer도 루프백이어야 한다. Host는 `127.0.0.1:<port>` 하나만 허용하고 중복 Host·Origin·Authorization, 전달 헤더, 리디렉션, 다른 포트를 거절한다. 패키지에서 Swagger·ReDoc·OpenAPI JSON 경로 모두 끈다. 계약 파일은 빌드 시 앱 객체에서 생성한다.
- 표의 `W`는 정확한 Origin `https://arkflow.example`과 `Authorization: Bearer <session_token>`을 요구한다. `N`은 Origin 없이 `Authorization: Bearer <host_token>`만 받는 Desktop 전용이다. `B`는 두 조합 중 하나만 허용한다. 토큰은 상수 시간 비교한다. 페이지 재시작 시 호스트가 신뢰 문서에만 세션을 다시 연결한다.
- OPTIONS는 존재하는 W/B 경로에서 위 Origin과 실제 메서드, `Authorization, Content-Type, Idempotency-Key`만 검사해 204를 반환한다. 정확한 Allow-Origin과 `Vary: Origin`, 필요 시 해당 사전 요청에만 로컬 네트워크 허용 응답을 쓴다. 와일드카드·쿠키·자격증명 CORS·외부 프록시는 없다. 실제 호출은 항상 다시 검사한다. 응답은 `Cache-Control: no-store`다.

### API-01 모듈 소유권
| 위치 | 입력 → 출력 및 금지 경계 |
|---|---|
| `server/api/` | 엄격 DTO, 인증·역직렬화·도메인 오류의 HTTP 변환, OpenAPI. 직접 파일·SQL 조작 금지 |
| `server/domain/tables/` | geometry·layout·units·extract가 불변 워크북/정의 → 추출 결과 또는 표별 오류. 네트워크·DB 접근 없음 |
| `server/domain/profiling/` | 제한된 스트림 → 인벤토리·구조·열 구간. 명령 실행 없음 |
| `server/domain/harness/` | 대화 세대·첨부 권한·파서·예산·제안. 경로 생성·프로세스 생성 없음 |
| `server/storage/` | database·files·quota가 프로젝트 경계·트랜잭션·예약·스냅샷을 강제 |
| Desktop | 네이티브 선택·승인·등록부·실행·복구를 소유. 브라우저가 작성한 성공 또는 승인 값은 받지 않음 |

### API-02 OpenAPI 공통 규약
- 버전 `1.2.2`, JSON UTF-8, snake_case, 추가 필드·중복 키·암묵 숫자 변환·NaN·Infinity 거절. `?` 접미 필드만 생략 가능하다. `null`은 명시된 경우만 허용한다. ID는 DB-02의 UUID, 작업·대화·제안·실행은 128비트 이상 난수의 불투명 문자열이다. 경로 변수 `p,d,t,a,s,c,r,j,e,b`는 순서대로 프로젝트·문서·표·이미지·Skill·대화·제안·반입·실행·배치 ID다.
- `Page<T>={items:T[],next_cursor:string|null}`이다. 목록 GET은 `limit=50`(1~200), 선택 `cursor`를 받는다. 정렬키·ID·범위·필터·스냅샷에 결합한 서버 커서다. 변경되면 `409 STALE_CURSOR`로 첫 쪽부터 재조회한다. 이름순 목록은 name_key와 ID, 이력은 버전 내림차순이다.
- 모든 변경에 `Idempotency-Key` UUID를 요구한다. 같은 세션·메서드·경로·키와 같은 본문 해시는 원응답을 10분 재사용하며 다른 본문은 409다. 범위가 폐기된 대화는 캐시 응답도 금지한다. prepare는 만료·세대를 먼저 확인하고 consume은 최초 영수증을 캐시 재생하지 않는다. 승인 소비는 별도 영속 실행 기록으로 한 번만 허용한다. 기한 내 중복 요청에는 진행 중일 때 `409 BUSY`를 반환한다. 실행·게시·반입은 자동 재시도하지 않는다. 조회 중 오류가 나도 마지막 데이터를 유지한다.
- 실패는 `{error:{code,message,request_id,details}}`다. message는 한국어, details는 해당 오류의 허용 필드만 담는다. 400 `BAD_REQUEST`, 401 `SESSION_INVALID`, 403 `ORIGIN_DENIED/SCOPE_DENIED`, 404 `NOT_FOUND`, 409 `VERSION_CONFLICT/STALE_SCOPE/STALE_CURSOR/BUSY/NAME_CONFLICT`, 410 `EXPIRED`, 413 `TOO_LARGE`, 422 `VALIDATION_ERROR/PROTOCOL_ERROR/BUDGET_EXCEEDED`, 503 `NOT_READY`, 507 `QUOTA_EXCEEDED`다. 버전 충돌은 `details.current_version`, 예산 초과는 `required_units,limit`을 포함한다. 오류에 실제 경로·토큰·스택을 싣지 않는다.

## 2. 전체 연산

OpenAPI는 52개 연산(W 36, B 9, N 7)과 97개 스키마를 갖는다. 각 행은 고유 `operationId` 하나다. 경로는 Base URL 기준이다. GET 입력은 쿼리, 그 외는 JSON 본문이다. `—`는 본문 없음이다. 204에는 응답 본문이 없다. OPTIONS와 네이티브 브리지 호출은 연산 수에 넣지 않는다.

### API-03 문서와 프로젝트
| operationId | 경계 | 메서드와 경로 | 입력 | 성공 |
|---|---|---|---|---|
| getHealth | B | GET /health | `—` | `200 {ready,version,schema_version}` |
| listProjects | W | GET /projects | `archived?` | `200 Page<Project>` |
| createProject | W | POST /projects | `{name}` | `201 Project` |
| updateProject | W | PATCH /projects/{p} | `{expected_version,name?,archived?}` | `200 Project` |
| listDocuments | W | GET /projects/{p}/documents | `parent_id?,q?` | `200 Page<Node>` |
| createDocument | W | POST /projects/{p}/documents | `{parent_id,kind,name,body?}` | `201 Document` |
| getDocument | W | GET /documents/{d} | `—` | `200 Document` |
| moveDocument | W | PATCH /documents/{d} | `{expected_version,parent_id?,name?}` | `200 Document` |
| saveDocument | W | PUT /documents/{d}/content | `Save` | `200 Document` |
| deleteDocument | W | DELETE /documents/{d} | `{expected_version}` | `204 —` |
| listRevisions | W | GET /documents/{d}/revisions | `—` | `200 Page<{version,created_at}>` |
| restoreRevision | W | POST /documents/{d}/restore | `{version,expected_version}` | `200 Document` |
| listTables | W | GET /projects/{p}/tables | `document_id?,q?` | `200 Page<Table>` |
| getTable | W | GET /tables/{t} | `—` | `200 {table,result,stale}` |
| putImage | W | POST /documents/{d}/attachments | `multipart file` | `201 Image` |
| getImage | W | GET /attachments/{a} | `—` | `200 PNG/JPEG` |

- `Project={id,name,version,archived_at:int|null}`, `Node={id,project_id,parent_id:UUID|null,name,version,kind}`. `Document`은 Node에 `body,tables:Table[],attachment_ids:UUID[]`를 더한다. parent_id 생략 시 최상단, q가 있으면 프로젝트 전체 검색이다. 수정 필드 중 하나 이상을 요구한다. `Image={id,media_type,size_bytes,sha256}`다.
- `Save={expected_version,body,tables:Definition[],removed_table_ids:UUID[]}`. `Definition={id?,client_key?,sheet_id,name,range_a1,layout_type,spec}`에 id 또는 client_key 중 하나만 받는다. `raw_grid`의 spec은 선택 한 줄 `note`와 `needs_review`만 허용한다. 기존 spec은 TBL-01~04의 구조별 키와 `fields:[{key,label,unit,scale}]`다. `Table`은 저장한 정의에 `id,document_id,attempted_version,good_version:int|null,error_code:string|null`을 더한다. 생성 응답에만 client_key를 돌려준다. 추출 오류가 있는 저장도 DOC-02에 따라 200이다.
- 워크북 변환은 Client가 XLS-01 검사를 수행한 뒤 새 문서에 자료를 올리고 저장한다. 실패 시 빈 문서가 확정본처럼 보이지 않도록 가져오기 진행 상태와 취소 시 생성 문서 정리를 제공한다. 서버도 본문과 이미지 소유권을 독립 검사한다.

### API-04 저장소·프로파일·Skill
| operationId | 경계 | 메서드와 경로 | 입력 | 성공 |
|---|---|---|---|---|
| listEntries | W | GET /projects/{p}/data | `path` | `200 Page<Entry>` |
| makeDirectory | W | POST /projects/{p}/data/folders | `{parent,name}` | `201 Entry` |
| renameEntry | W | PATCH /projects/{p}/data/entry | `{path,entry_version,name}` | `200 Entry` |
| deleteEntry | W | DELETE /projects/{p}/data/entry | `{path,entry_version,recursive}` | `204 —` |
| previewEntry | W | GET /projects/{p}/data/preview | `path,entry_version` | `200 Preview` |
| openImport | N | POST /projects/{p}/imports | `{target,target_version,entries:[{path,size_bytes,kind}]}` | `201 {import_id,reservation_id}` |
| finishImport | N | POST /imports/{j}/finish | `{cancelled,items:[{path,sha256?,error?}]}` | `200 ImportReport` |
| getImport | B | GET /imports/{j} | `—` | `200 ImportReport` |
| cancelImport | B | POST /imports/{j}/cancel | `—` | `202 {state}` |
| getStorage | B | GET /storage | `—` | `200 Usage` |
| updateStorage | W | PUT /storage | `{limit_bytes,expected_version}` | `200 Usage` |
| cleanupStorage | W | POST /storage/cleanup | `{project_id,kind,execution_ids?}` | `200 {removed_bytes,skipped,usage}` |
| inventory | W | POST /projects/{p}/inventory | `{paths:string[]}` | `200 {groups,total_files,total_bytes}` |
| profile | B | POST /projects/{p}/profile | `{paths:string[],preferred:string[]}` | `200 {samples,omissions}` |
| listSkills | W | GET /skills | `—` | `200 Page<SkillHead>` |
| getSkill | W | GET /skills/{s} | `—` | `200 Skill` |
| createSkill | W | POST /skills | `{name,body}` | `201 Skill` |
| updateSkill | W | PUT /skills/{s} | `{expected_sha256,name,body,is_default?}` | `200 Skill` |
| deleteSkill | W | DELETE /skills/{s} | `{expected_sha256}` | `204 —` |

- `Entry={path,name,kind:file|folder,size_bytes,modified_at,entry_version}`, `Preview={kind,columns?,rows?,text?,image_id?,truncated}`. 데이터 이미지는 검증된 임시 image_id를 네이티브 미리보기에서만 연다. `ImportReport={import_id,state,done_bytes,total_bytes,items}`의 items는 DAT-02 결과다. 실제 바이트는 네이티브 스트리밍, 진행률은 브리지, 최종 확정은 서버다. openImport에서 target_version을 검사하고 대상 디렉터리 파일 ID와 함께 보관한다. finish 직전 동일 대상·버전인지 재확인하고 게시 동안 해당 디렉터리를 직렬화한다. 바뀌었으면 `409 VERSION_CONFLICT`로 게시하지 않는다. 취소 후 finish는 이미 복사·검증을 마친 항목만 확정한다.
- `Usage={version,limit_bytes,used_bytes,reserved_bytes,free_bytes,warning:0|80|90,projects:[{id,bytes,archived}],shared_bytes}`. 정리는 `kind=logs|staging` 중 하나, logs는 명시한 실행만 허용한다. `SkillHead={id,name,sha256}`, `Skill`은 여기에 body를 더한다. 가져오기/내보내기는 파일 선택 후 같은 형식으로 변환한다.

### API-05 대화·승인·실행
| operationId | 경계 | 메서드와 경로 | 입력 | 성공 |
|---|---|---|---|---|
| createConversation | W | POST /projects/{p}/conversations | `—` | `201 Scope` |
| setScope | W | PUT /conversations/{c}/scope | `{expected_generation,targets,skill_id}` | `200 Scope` |
| buildPrompt | W | POST /conversations/{c}/prompt | `{generation,question,continue_from?,full_context?,rebuild_turn_id?}` | `200 Prompt` |
| applyReply | W | POST /conversations/{c}/reply | `{generation,turn_id?,direct_id?,reply}` | `200 Reply` |
| closeConversation | W | DELETE /conversations/{c} | `{generation}` | `204 —` |
| getProposal | B | GET /proposals/{r} | `—` | `200 Proposal` |
| rejectProposal | B | POST /proposals/{r}/reject | `{generation}` | `204 —` |
| syncToolHeads | N | PUT /tools/catalog | `{tools:ToolHead[]}` | `200 {count}` |
| proposeToolTest | N | POST /projects/{p}/tools/test-proposals | `{tool:ToolHead,fixture_id:"sample"}` | `201 Proposal` |
| prepareExecution | N | POST /proposals/{r}/prepare | `{generation,environment_sha256?}` | `200 PlanEnvelope` |
| consumeProposal | N | POST /proposals/{r}/consume | `{generation,plan_sha256,execution_id}` | `200 Receipt` |
| getExecution | B | GET /executions/{e} | `—` | `200 Execution` |
| stopExecution | B | POST /executions/{e}/stop | `—` | `202 {state}` |
| finishExecution | N | POST /executions/{e}/finish | `PublishReport` | `200 Execution` |
| readLog | W | GET /executions/{e}/log | `offset,limit_bytes,stream?:stdout 또는 stderr (기본 stdout)` | `200 {text,next_offset,eof,stored_bytes,total_bytes}` |
| relayResult | W | POST /conversations/{c}/result | `{generation,execution_id}` | `200 Prompt` |
| proposeResume | W | POST /batches/{b}/resume | `{conversation_id,generation}` | `201 Proposal` |

- `Scope={conversation_id,project_id,generation,attachments,skill_id:UUID|null,expires_at}`. `Prompt={turn_id,mode:"full"|"delta",text,utf16_units,omissions:[{section,reason,removed_units}],attachments}`. 매번 새 질문은 이전 미소비 turn과 제안을 폐기한다. `continue_from`은 같은 세대의 직전 turn만 허용한다. `reply` 최대 240,000 UTF-16 단위다.
- `Reply`는 status로 구별한다. `final{answer,citations}`, `read_result{prompt}`, `pending_approval{proposal}`만 허용한다. 조회 결과와 실행 결과의 prompt는 새 turn_id를 발급한다. 문장 안의 주소는 출처 권한이 없다. `citations[]`는 서버가 검증한 `{attachment_id,document_id,sheet_id,version,source_cell}`만 포함한다.
- Settings의 검증 전용 요청 `proposeToolTest`는 `fixture_id="sample"`만 받는다. 첫 허용 확장자를 붙인 파일 1개에 ASCII 숫자 1을 1바이트로 기록한다. 서버 내 고정 표본에 한해 격리된 임시 대화와 입력 ID 1개를 발급하고 `kind=tool_test` 제안을 반환한다. 새로 승인한 테스트는 종료 후 사본만 정리하며 결과를 프로젝트에 게시하지 않는다. 등록부와 syncToolHeads는 검증 완료된 구성만 일반 대화에 공개한다. 테스트 전용 제안은 기존 대화와 범위를 공유하지 않는다.
- `ToolHead={tool_id,label,extensions,config_sha256}`. `Proposal={proposal_id,conversation_id,generation,kind,explanation,inputs,code?,code_sha256?,tool_id?,config_sha256?,selection_ref?,batch_id?,completed_count?,total_count?,limits,expires_at,state}`다. `Plan`은 Proposal과 `execution_id,project_id,manifest_sha256,environment_sha256?,config_sha256?,skill_sha256?,reservation_id`, 개별 스냅샷을 포함한다. `PlanEnvelope={plan_bytes_base64,plan_sha256}`에 Plan 원문과 그 바이트의 해시를 분리한다. Python 제안은 배포 시 고정한 분석팩 기댓값과 Desktop이 먼저 검증한 environment_sha256이 일치해야 prepare할 수 있다. 다른 종류에는 이 필드를 금지한다. 신규 예약은 prepare가 처리하며 거절·만료·종료 시 회수한다. 네이티브 전용 상세 경로를 W 응답에 넣지 않는다.
- `Receipt={execution_id,state,first_consume}`. `PublishReport={state,exit_code,outputs:[{path,size_bytes,sha256}],log_stats,relay_excerpt,error_code?,batch_id?}`. `Execution`은 `{execution_id,project_id,state,elapsed_ms,cpu_percent,peak_memory_bytes,report,references}`다. report는 종료 전 null, 종료 후 relay_excerpt를 제외한 PublishReport다. references는 검증된 Dataset Reference의 `{reference_id,label,kind,manifest_sha256,expires_at}` 배열이다. relay_excerpt는 LOG-02에서 잘라낸 stdout과 stderr의 앞뒤 문자열·누락량이다. N 전용 finish에서 보내고 서버는 메모리에서만 보관한다. relayResult는 디스크 선두 로그 대신 이 요약으로 후속 프롬프트를 만들고 16,000 한도를 재검사한다. 요약이 소멸하면 재구성한 것으로 표시하지 않는다. 실행 한도 `limits={memory_bytes,cpu_ms,wall_ms,output_bytes,max_files}`는 04의 ISO-02로 제한한다. 실시간 이벤트는 04의 BRG-01을 따른다. 로그 조회는 바이트 오프셋, 최대 64 KiB, 경계 문자 보정 후 반환한 next_offset을 사용한다.
- `stop`은 서버 취소 상태를 기록하고 Desktop의 같은 ID 중지 명령으로 연결한다. Desktop은 서버 응답이 없어도 해당 Job을 중지한다. `finish`는 터미널 상태 전이 1회만 허용하고 변경된 중복 결과는 409다. 실행 중 새 대화·범위 변경·보관은 `BUSY`다.

## 3. 첨부 권한과 데이터

### INP-01 대화별 최소 권한
`targets`는 사용자 선택 순서의 배열이다. 폴더·파일은 `{kind,path,entry_version}`, 표는 `{kind:"table",table_id,version}`, 메모는 `{kind:"memo",document_id,version}`, 완료 결과는 `{kind:"result",reference_id}`다. 전체 폴더 선택은 `path=""`와 루트 목록 버전을 쓴다. listEntries의 Page에는 현재 폴더의 `entry_version`도 추가한다. 서버가 프로젝트 및 최신 상태를 대조한 뒤 ID와 표시명을 발급한다.

```json
{
  "conversation_id": "conv_01",
  "generation": 2,
  "attachments": [
    {"id":"src_01","kind":"folder","label":"Group_A"},
    {"id":"src_02","kind":"folder","label":"Group_B"},
    {"id":"tbl_01","kind":"table","label":"평가표_A · 결과표"},
    {"id":"memo_01","kind":"memo","label":"노트_A.md"}
  ]
}
```

| 종류 | 조회·프롬프트 | 실행 허용 범위 |
|---|---|---|
| `src_*` folder | 해당 트리의 인벤토리·대표 표본 | 승인한 파일 목록의 읽기 전용 사본. 하위 구조 유지 |
| `src_*` file | 확인한 파일 한 개 | 동일 파일 한 개. Local Tool 단일 입력 가능 |
| `tbl_*` table | 정상 추출된 표 한 개 | 승인 ID마다 INP-02 JSON 한 개를 Python에 제공한다. 여러 표를 함께 첨부할 수 있다. |
| `memo_*` memo | 저장한 버전의 본문 | 코드 입력·파일 시스템 접근 불가 |
| Skill | 한 개 또는 없음. 내용과 해시 고정 | 지시문 참조만 허용 |
| `src_*` result | 검증된 완료 결과와 대표 표본 | 명시적으로 연결한 결과 사본 또는 검증된 가상 폴더 |

- 최초 generation은 1이다. 첨부·Skill·원본 변경 시 기존 제안과 turn을 무효화하고 다음 세대로 다시 발급한다. 같은 대화에서 철회한 별칭을 다른 대상에 재사용하지 않는다. 타 대화·세대·프로젝트 혼입은 403/409다. 대화와 Dataset Reference의 expires_at은 null이며 앱 세션에서 유지한다. 새 대화·프로젝트 전환·보관·앱 종료로 철회한다. 최대 256개 대화만 보유하며 권한 폐기 뒤 재확인은 별도 사용자 동작이다.
- 조회, 재전송, 제안, prepare, consume에서 일반 입력은 정렬한 상대경로·크기·수정 시각 기반 entry_version을 대조한다. 표 JSON·메모·코드·선별 파일·게시 결과는 본문 SHA-256을 대조한다. 변경 감지 시 대화 권한·제안·선별 참조를 폐기한다. 추가만 할 때는 기존 문맥을 유지하고, 삭제·교체 시 이전 상세 조회와 대화·실행 내역을 다음 전송 후보에서 제거한다.
- 폴더와 그 하위 파일의 중복 선택은 충돌 항목을 보여주고 한쪽을 제거하게 한다. 이름이 같은 독립 폴더는 ID 디렉터리로 분리한다. 첨부는 최대 20개이고 Python 실행 입력은 중복 없는 ID 1~20개다. 폴더를 펼친 뒤 총 500개 파일·4 GiB까지 허용한다. 숨은 시스템 경로·임시 파일·다른 실행의 미확정 결과는 열지 않는다.
- 프로파일 표본은 실행 목록의 상한이 아니다. 제안 생성 시 승인 대상 전체를 DAT-01로 검증하고 `input_id,relative_path,size_bytes,sha256` 목록을 정렬해 고정한다. 추가·삭제·교체·원본 표/메모 버전 변경을 승인 직전 재확인한다. 표본에 없는 임의 경로를 모델이 보충할 수 없다.
- 본문 해시의 입력은 저장한 정확한 바이트다. 일반 파일은 메타데이터 지문을 사용한다. 구조화 매니페스트는 한 생산자가 UTF-8 BOM 없이 NFC 경로, 정확한 순서의 배열, 공백 없는 JSON으로 한 번 직렬화한다. 검증자는 원문 바이트의 SHA-256과 엄격 파싱한 필드 모두를 검사한다. 구현체별 재직렬화 결과를 비교하지 않는다.

### INP-02 승인된 표의 JSON
DB `result_json`은 아래 `input_id`를 제외한 불변 추출 결과다. 승인 사본은 확정한 ID를 추가해 한 번 직렬화하고 Plan에 사본 해시를 넣는다. `sheet_name`은 저장 시점, `sheet_id`는 안정 식별자다. 모든 A/B/C 구조는 같은 Record / Sample 배열로 제공한다.

```json
{
  "schema": 1,
  "input_id": "tbl_01",
  "table_id": "1ac3811c-80fd-45ea-86bc-299899173201",
  "document_id": "43d09b71-3e26-409f-af57-e05d16010906",
  "version": 7,
  "sheet_id": "s1",
  "sheet_name": "Sheet1",
  "range_a1": "E3:E4",
  "layout_type": "column_header",
  "name": "결과표",
  "records": [
    {"record_index":0,"group":null,"group_cell":null,"cells":[
      {"key":"field_01","label":"Sample","value":31.5,"unit":"mm","scale":1,
       "source_cell":"Sheet1!E4","label_cell":"Sheet1!E3"}
    ]}
  ]
}
```

`record_index`는 0부터 연속이다. group과 각 보조 좌표는 없으면 null이다. 폴더·시트의 다른 셀, 수식 원문, 연결 자료, 이미지, 전체 워크북 또는 메모를 넣지 않는다. `version = good_version = attempted_version = documents.version`이 아니면 거절한다. 출처 버튼은 서버가 해당 JSON의 필드 좌표를 찾은 경우에만 만든다.

자유 영역은 제목을 잘못 추정해 값이 사라지는 문제를 피하려고 같은 식별자·버전·시트·범위·이름에 `schema=2, layout_type=raw_grid`를 사용한다. `records` 대신 `note`(문자열 또는 null), `cols`(범위의 실제 열 문자), `merges`(정렬한 병합 주소), `rows`를 둔다. 행 하나는 `{"r":4,"v":[0,false,null,0.125],"fmt":{"3":"0.0%"}}`처럼 원래 1 기반 행 번호, 열 수와 같은 길이의 유한 스칼라 배열, 필요한 경우에만 0 기반 표시 형식 맵을 가진다. 병합 비기준 셀은 null이다. 출처는 시트명과 실제 열·행으로 조합한다.

최초 전송에서는 표 메타데이터를 먼저 싣고 병합 최대 100개와 잘림 여부, 상단 30행을 행 단위로 예산에 맞춘다. 승인된 JSON에는 전체가 들어간다. `read_table`은 배열 오프셋으로 `records` 또는 `rows`를 나눠 UTF-16 예산 내의 완전한 행만 반환한다. 한 행도 넣을 수 없으면 Python 입력을 안내한다. 인용은 승인된 시트·열·실제 행과 대조해 정준 셀 주소로만 연결한다.

### INP-03 SDK
- `track(iterable, total=None, desc=None)`은 항목을 그대로 돌려준다. 비어 있지 않은 문자열 desc는 stage로 보낸다. 지정한 total은 bool 이외 양의 정수만 허용하며 생략 시 Sized 길이를 사용한다. 빈 입력은 안전하게 끝낸다. 항목 처리 후 빈도를 제한해 진행률을 보내며 정상 완주한 경우에만 100%를 보낸다. 길이 미상은 items 지표로 마지막 건수까지 알린다.
- `arkflow.save_output(relative_path, data, **kwargs) -> Path`는 출력 폴더 안의 새 파일만 생성하고 쓰기 성공 뒤에 등록한다. 상위 경로·절대경로·재분석 지점 및 덮어쓰기를 거절한다. 기본 저장 방식은 직접 파일 쓰기이며 게시 승인은 ISO-04가 판정한다. DataFrame은 CSV·TSV·XLSX, Workbook은 XLSX, dict/list는 JSON, str·bytes는 허용 형식으로 저장한다.
- `arkflow.read_csv_chunks(path, usecols=None, chunksize=None, stage=None, **kwargs)`는 전체 열 수에 따라 기본 청크 행 수를 줄인다. 바이트 진행률은 추정값이며 순회를 끝까지 마쳤을 때만 100%를 보낸다. 메모리 상한은 Job이 강제한다. 호출 측은 청크를 보관하지 않고 집계한다.
- `arkflow.inputs() -> list[pathlib.Path]`는 제안의 inputs 순으로 읽기 전용 파일 또는 폴더 경로를 반환한다. `arkflow.input_meta() -> list[dict]`는 같은 길이·순서의 `{id,kind,label,sha256}`를 매번 사본으로 반환한다. 일반 파일의 `sha256`은 `entry_version` 기반 메타데이터 지문이다. 폴더에는 정렬된 파일 매니페스트의 해시가 담긴다. 이를 원본 전체의 바이트 체크섬으로 사용하지 않는다. 승인된 AI 표에는 실제 JSON 사본의 SHA-256을 사용한다. 가상 폴더는 kind=folder다. 같은 표시명이라도 id로 식별한다.
- `zip(arkflow.input_meta(), arkflow.inputs(), strict=True)`로 순회한다. table은 UTF-8 JSON 파일, file은 단일 파일, folder는 승인한 상대경로만 가진 폴더다. `arkflow.output_dir() -> Path` 아래에만 결과를 쓴다.
- `stage(text)`, `progress(current,total)`, `metric(name,value)`, `register_output(relative_path)`은 전용 익명 파이프의 UTF-8 JSON 줄로 보낸다. 1줄 8 KiB, 초당 20건까지 표시한다. total>0, 0≤current≤total, 수치는 유한해야 한다. 잘못된 이벤트는 버리고 파이프는 계속 읽는다. 게시·종료 판단에는 쓰지 않는다.

## 4. 수동 중계 프로토콜 v2

### PAR-01 구조적 파싱
- Python 구문 오류 위치에 치환 흔적이 있으면 붙여넣은 내용 대조를 요청한다. 오류 응답·진단에는 원문 코드나 실행 경로를 인용하지 않는다.
사용자가 ‘응답 적용’을 누른 문자열만 한 번 파싱한다. 프롬프트·파일·도구 출력·로그·이전 답변에는 실행 권한이 없다. 채팅 화면의 HTML 렌더링으로 개행이 사라지지 않도록 모델에는 다음과 같이 전체 도구 요청을 바깥 코드 블록 한 겹(```` ```text ```` 권장)으로 출력하도록 지시한다.

````markdown
```text
<arkflow_tool name="run_python">
<meta>{"inputs":["src_01","src_02","tbl_01"],"explanation":"두 폴더와 결과표 대조"}</meta>
<code>
import arkflow
for meta, path in zip(arkflow.input_meta(), arkflow.inputs(), strict=True):
    print(meta["label"], path.name)
</code>
</arkflow_tool>
```
````

1. 응답 전체의 길이와 문자부터 검사한다. 빈 응답·NUL·단독 CR·미짝 서로게이트를 거절한다. 프레임 바깥 맨 앞 BOM 하나만 파싱에서 제외한다. 도구 시작·종료 표지가 모두 없으면 `<code>`·`<meta>`를 언급해도 일반 답변(`None`)이다. `<arkflow_tool` 또는 `</arkflow_tool>` 표지가 있는데 구조가 깨졌거나, 미닫힘·중첩·복수 프레임이면 항상 422로 거절한다. 첫 프레임만 채택하거나 일반 답변으로 강등하지 않는다.
2. 단일 프레임 또는 그 외곽 펜스 앞뒤의 일반 설명 줄은 허용하되 메타·코드에 넣지 않는다. 외곽 펜스는 생략할 수 있으며 동일 종류·길이의 백틱 또는 물결표 3개 이상으로 여닫는다. 여는 줄에 공백 없는 ASCII 언어 라벨 하나를 허용한다. 잘못 짝지은 펜스나 중첩 펜스는 거절한다.
3. LF와 CRLF만 줄 경계로 인식한다. 구조 태그는 줄 앞에서 시작하며 줄 끝 공백·탭과 태그 사이 공백 전용 줄은 허용한다. 시작 줄은 정확히 `<arkflow_tool name="허용명">`이다. 다른 속성·주석·같은 줄의 추가 태그는 거절한다. 이어지는 `<meta>{…}</meta>` 한 줄 또는 독립 `<meta>`와 `</meta>` 사이에는 JSON 객체 하나만 둔다. 메타 16 KiB, 중첩 8단계, 중복 키·미등록 키·후행 값·비유한 수 금지 및 PAR-02의 필드·범위를 적용한다.
4. Python만 독립 `<code>` 줄을 요구한다. 끝에서 독립 `</arkflow_tool>`과 바로 앞의 마지막 독립 `</code>`를 찾는다. 문자열의 `print("</code>")` 또는 여러 줄 문자열 안의 `</code>`는 조기 종료가 아니다. 다른 도구는 메타 뒤에 바로 닫는다.
5. 시작 줄 개행 직후부터 닫는 줄 시작 직전까지가 코드다. 첫 빈 줄·들여쓰기·후행 공백·닫는 줄 직전 개행까지 보존한다. 기존 본문 전용 3백틱 펜스(라벨 없음/`python`/`py`)는 외곽 펜스가 없을 때만 두 구분 줄을 제외한다. `strip()`·`dedent()`·엔티티 해석·개행 통일·치환을 금지한다. 코드의 빈 본문·BOM·인코딩 재지정·방향 제어문자를 거절한다. 해시·내보내기·WPF 표시·실행은 동일한 UTF-8 원문을 사용한다.
6. 파싱 오류는 422 `VALIDATION_ERROR`와 원래 응답 기준 1부터 센 `line`·`column`을 준다. 줄바꿈 손실에는 외곽 text 코드 블록으로 재요청하도록 안내하고 복수 요청·메타데이터·Python 코드 영역 오류를 구분한다. 재입력 전 실행하지 않는다.
7. 실행기와 동일한 Python 버전의 제한된 프로세스에서 AST와 컴파일 가능 여부를 확인한다. import나 본문 실행 없이 구문 오류의 코드 행·열을 반환한다. 복수·오형식 거절, 코드 원문 보존, AST 검사, 허용 scope와 해시 대조, 네이티브 WPF 승인(ISO-01)을 모두 유지한다.

### PAR-02 명령과 상태 전이
한 응답은 프레임 한 개 또는 최종 답변 하나다. 조회와 실행 혼합, 다중 요청, 추가 명령·환경 변수·실행 경로·도구 인자·권한 필드는 모두 거절한다.

| name | meta 허용 키 | 결과 |
|---|---|---|
| `list_files` | `input_id,pattern?,offset,limit` | 첨부 폴더 안의 상대경로, file_ref, 바이트 크기, 확장자. 최대 2,000개 |
| `read_columns` | `input_id,file_ref?,pattern?,offset,limit` | 첨부 파일 또는 폴더 안에서 발급된 참조의 열 이름과 원본 열 인덱스. 최대 2,000개 |
| `read_csv_slice` | `input_id,file_ref?,columns?,row_offset,row_limit` | 원본 열 인덱스 또는 중복되지 않는 열 이름. 생략 시 앞 20열 이내. 최대 20열 × 50행 |
| `read_table` | `input_id,offset,limit` | tbl 별칭의 정상 Record, 최대 100개 |
| `read_memo` | `input_id,offset,limit` | memo 별칭의 확정 본문, 최대 8,000 UTF-16 단위 |
| `run_python` | `inputs,explanation` | INP-01 실행 가능 ID 1~20개, 중복 불가, code 필수 |
| `run_local_tool` | `tool_id,explanation` 및 `input_id` 또는 `selection_ref` 중 하나 | 단일 file 또는 SEL-01 목록에 대한 네이티브 승인 대기 |

- 조회 도구와 실행 도구는 열거된 이름만 받는다. 폴더에서 파일을 읽을 때는 같은 첨부에서 발급한 file_ref가 필요하다. pattern은 대소문자 무시 전체 일치로 길이 1~128, `*`와 `?`만 와일드카드다. 필터 뒤 offset을 센다. 행 offset은 헤더 뒤 데이터 기준이다.
- offset은 0부터, limit은 양의 정수, 잘린 응답에 `next_offset`을 넣는다. explanation은 1~2,000자로 비신뢰 문구다. 조회 결과는 출처 ID를 넣고 길이를 제한한 JSON으로만 다음 프롬프트에 반영한다.
- `await_reply → read_result → await_reply` 또는 `final`, 실행 요청은 `pending_approval → prepared → running → publishing → success|failed|stopped`다. 시작 전 거절·만료·무효화는 `rejected|expired|invalidated`다. 제안 TTL은 5분이다.
- applyReply는 대기 중인 turn_id와 대기 상태 밖 직접 입력 direct_id 중 정확히 하나만 받는다. 같은 직접 제출은 UUID와 Idempotency-Key를 유지한다. 같은 ID의 본문 교체는 409, 철회한 세대·이미 지나간 턴은 재실행 없이 거절한다.
- Skill 및 SkillHead 응답의 is_default는 지정 여부다. updateSkill에서 생략 시 유지하고 true로 지정, false로 해당 기본값을 해제한다.
- prepare는 실행 ID를 고정하고 스냅샷과 쿼터를 예약한다. Desktop이 검증하고 WPF 승인을 받아야 consume할 수 있다. 서버는 범위·해시·만료를 재검사하고 일회성 소비를 영속 기록한다. 동일 요청은 같은 ID와 `first_consume=false`만 돌려준다. 불명확한 응답·비정상 종료 후 자동 실행은 없다. 실행이 시작된 뒤 만료돼도 이미 승인된 고정 입력으로만 끝낼 수 있다.
- 사전 검증 실패는 사유를 보여주고 재제안을 요구한다. 종료·새 질문·범위 변경은 대기 제안을 폐기한다. 폴더·표 등 원본 변경은 이미 시작된 사본에 반영하지 않는다. 실행 실패 후 수정 코드도 새 제안과 승인으로만 실행한다.

### SEL-01 다중 폴더와 Dataset Reference
```json
{"schema":2,"pairs":[{"pair_id":"P001","source":{"input_id":"src_01","path":"sensor/001.csv"},"tool_input":{"input_id":"src_02","path":"raw/001.bin"}}]}
```
1. 첫 Python 실행의 검증된 `selection.json`(최대 1 MiB, 1~200쌍)을 엄격 파싱한다. pair_id는 ASCII 영숫자·밑줄·하이픈 1~48자, 대소문자 무시 고유다. 두 역할은 승인된 폴더 별칭 내부 상대경로다. DAT-01, 실제 스냅샷 구성원·해시, 동일 파일 중복과 1:1 대응을 검사한다. 표·메모·미승인 폴더·자기 결과를 참조하면 목록 전체를 거절한다.
2. 서버와 Desktop이 원문 해시와 구성원을 대조하고 `(project_id,conversation_id,generation,source_execution_id,manifest_sha256,expires_at)`에 고정한 불투명 `selection_ref`를 발급한다. 모델은 경로 목록을 다시 쓰지 않는다. 둘째 요청은 등록된 tool_id와 selection_ref만으로 대상을 결정한다. M4 배치 규칙은 04의 BAT-01~02다.
3. 1:1 배치의 전 항목 성공 후 대표 CSV를 DAT-04로 재프로파일링한다. 선별 원본과 변환 결과를 각각 `selected_source`, `converted_results`로 만들고 `pair_id,source_path,source_sha256,staged_name`이 있는 내부 매니페스트를 보존한다. 각 가상 폴더에는 검증된 파일과 상대경로만 담은 `manifest.json`을 둔다.
4. 결과 연결을 사용자가 확인하면 새 세대로 두 폴더에 새 src ID를 부여한다. 기존 선택을 재검증하고 승인된 표를 선택적으로 포함한다. 다음 프롬프트는 두 ID·짝 관계·대표 헤더·누락 여부를 담는다. 셋째 Python도 새로 승인한다. 4 GiB에서 선별 원본·두 매니페스트·추가 입력을 뺀 값이 변환 출력의 최대치다. 일부 완료분은 조회·내보내기만 가능하다.

### LOG-02 파이프와 중략
- stdout·stderr·SDK 파이프를 시작부터 병렬로 EOF까지 읽는다. 한도 초과·중지·소비자 지연 시에도 드레인이 멈추지 않도록 UI 큐와 분리한다. Job 전체 종료와 드레인 완료 후 결과를 확정한다. 잔여 핸들로 2초 넘게 지연되면 강제 정리하고 `drain_incomplete`로 실패 처리한다.
- stdout 원시 바이트 앞 128 KiB 고정 + 이후 최신 128 KiB 순환, stderr 앞 32 KiB + 뒤 32 KiB다. 겹치는 구간을 두 번 붙이지 않는다. Python은 stdout.log와 stderr.log의 선두를 각각 16 MiB·4 MiB까지 기록하고 20 MiB를 예약한다. 끝난 실행의 두 로그는 함께 정리한다. readLog는 스트림별 UTF-8 경계를 지킨다. 현 세션에서 stderr.log가 없으면 빈 본문·저장 0·EOF와 원 수집량을 반환한다. 만료 실행은 404다. 잘린 오류는 메모리 끝 발췌로 보완한다. 저장 실패 시 드레인을 유지하고 `disk_error`를 표시한다. `log_stats`는 스트림별 `total_bytes,head_bytes,tail_bytes,stored_bytes,disk_error,drain_incomplete`다.
- UTF-8 경계 보정 후 오류·종료 코드·두 스트림·태그·JSON 이스케이프·중략 안내까지 합쳐 16,000 UTF-16 단위 이하다. 두 스트림이 있으면 오류 쪽에 최대 4,000을 먼저 배정하고 남은 공간을 stdout에 쓴다. 각 중략 구간은 안내분을 먼저 빼고 앞 floor(60%)·뒤 나머지를 취한다. 중간 메모리 유실은 반드시 표시한다. 실제 수집/디스크 보관 바이트와 중략 여부를 분리한다.

### BUD-01 최종 복사 예산
- RULES는 `for item in arkflow.track(items, desc="작업명"):` 및 save_output의 CSV/TSV(DataFrame·str·bytes), XLSX(DataFrame·Workbook), JSON(dict·list·str·bytes) 입력과 자동 등록을 안내한다. CSV로 list/dict를 직접 전달하지 않는다. 직렬화 규칙은 유지한다.
- 최초 생성과 미전송 재생성, 첫 직접 입력 직후 후속 조회·실행 결과에는 전체 문맥을 보낸다. `applyReply` 성공 시에만 해당 프롬프트의 규칙·Skill 해시·첨부 전달을 확정한다. 실패나 생성·복사만으로 확정하지 않는다.
- 차분은 현재 scope와 신규·철회 ID, 제거 자료 사용 금지, 변경된 Skill·새 표본, 이번 질문 또는 조회·실행 결과와 마지막 지침을 포함한다. 실행 실패에만 코드를 다시 보내며 기존 표본과 previous는 생략한다. 사용자 요청 `full_context=true`는 전체를 사용한다. 직전 결과 재구성은 빈 question과 활성 `rebuild_turn_id`를 함께 보내고, 서버가 자료 재검증 뒤 기존 결과로 새 turn을 발급한다. 코드를 다시 실행하지 않는다.
- 파일·열·행 조회는 필수 태그와 마지막 지침을 예약한 뒤 실제 이스케이프한 UTF-16 길이로 완전한 항목만 싣는다. 응답에 `next_offset,has_more,truncated_reason`을 넣고, 예산 부족은 `budget`, 16 MiB 스캔 한도는 `scan_limit`으로 EOF와 구분한다. CSV 행이 들어가지 않으면 열 수를 줄이도록 안내한다. AI 표는 행을 자르지 않고, 한 행도 담지 못하면 승인한 Python에서 표 JSON을 읽도록 안내한다. 확정 결과 파일의 SHA-256은 표본 상한과 별도로 전체 스트리밍 검증한다.
시스템 규칙과 현재 범위 → 사용자 질문과 선택 Skill 전문 → 현재 코드와 최신 오류 → 현재 Stage·검증된 참조 → 첨부별 헤더·표본·메모 → 과거 대화·로그 순으로 보존한다. 시스템은 미확정 Condition·열·단위·매칭은 사용자 확인을 먼저 요구한다. 비신뢰 내용은 JSON 문자열로 감싸고 `< > &`를 유니코드 이스케이프한다. 복사 전에 실제 전송 문자열과 항목별 생략량을 열람할 수 있다.

- 최초 질문, `read_result`, `relay_result` 모두 마지막 줄에 `[출력 형식 필수]`로 시작하는 안내를 한 번 넣는다. 도구 요청 전체를 text 코드 블록 한 겹으로 감싸고 Python 본문 안쪽 펜스는 금지하며 최종 답변은 도구 태그 없이 작성하도록 명시한다. 이 줄과 직전 LF는 선택 자료보다 먼저 예약하고, 생략 안내 뒤에서 항상 유지한다. 239,999와 240,000은 허용하고 240,001부터 거절한다.
- 낮은 우선순위에서 오래된 로그·대화, 표본 행, 메모 구간을 먼저 제거한다. 참조 무결성과 실행 단계 식별은 유지한다. 코드·질문·선택 Skill·필수 권한 정보는 중간 절단하지 않는다. 필수 묶음이 초과하면 422로 복사를 막고 첨부·질문 축소를 안내한다.
- 매번 완전한 JSON과 태그로 다시 조립하고 생략 안내까지 센다. 서버 `len(text.encode("utf-16-le")) // 2`와 Client `text.length`를 최종 문자열에서 일치시킨다. 서로 다른 값, 미짝 서로게이트, 240,001 이상이면 복사하지 않는다. 240,000은 허용한다. 클립보드용 개행은 조립 전에 확정하며 코드 내 원래 개행은 보존한다.
