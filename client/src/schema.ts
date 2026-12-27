// API-03 · 계약 생성물. server.tools.openapi 실행 후 npm run check:contract -- --write 로 갱신.
// SHA-256 27b7fea611ca2c71765ddf07b48f1ce175e8e249faf4f00b089597e2d9adade2
export type Answer = { "generation": number, "turn_id"?: string | null, "direct_id"?: string | null, "reply": string }
export type Approval = { "status": "pending_approval", "proposal": Proposal }
export type Attachment = { "id": string, "kind": "file" | "folder" | "memo" | "result" | "table", "label": string }
export type Cancel = { "state": string }
export type Catalog = { "tools": Array<ToolHead> }
export type CatalogSize = { "count": number }
export type Citation = { "attachment_id": string, "document_id": string, "sheet_id": string, "version": number, "source_cell": string }
export type Cleaned = { "removed_bytes": number, "skipped": Array<string>, "usage": Usage }
export type Cleanup = { "project_id": string, "kind": "logs" | "staging", "execution_ids"?: Array<string> }
export type Consume = { "generation": number, "execution_id": string, "plan_sha256": string }
export type Copied = { "path": string, "sha256"?: string, "error"?: string }
export type CreateDocument = { "parent_id"?: string | null, "name": string, "kind": "folder" | "sheet" | "memo", "body"?: Record<string, JsonValue> }
export type CreateProject = { "name": string }
export type CreateSkill = { "name": string, "body": string }
export type Definition = { "sheet_id": string, "name": string, "range_a1": string, "layout_type": "column_header" | "row_header" | "key_value" | "raw_grid", "spec": TableSpec, "id"?: string, "client_key"?: string }
export type Delete = { "path": string, "entry_version": string, "recursive": boolean }
export type DeleteSkill = { "expected_sha256": string }
export type Directory = { "items": Array<Entry>, "next_cursor": string | null, "entry_version": string }
export type Document = { "id": string, "project_id": string, "parent_id": string | null, "name": string, "version": number, "kind": "folder" | "sheet" | "memo", "body": Record<string, JsonValue>, "tables": Array<Table>, "attachment_ids": Array<string> }
export type Entry = { "path": string, "name": string, "display_name"?: string | null, "kind": "file" | "folder", "size_bytes": number, "modified_at": number, "entry_version": string }
export type Envelope = { "plan_bytes_base64": string, "plan_sha256": string }
export type ErrorInfo = { "code": string, "message": string, "request_id": string, "details": Record<string, unknown> }
export type ErrorResponse = { "error": ErrorInfo }
export type Excerpt = { "stdout": string, "stderr": string, "stdout_omitted_bytes": number, "stderr_omitted_bytes": number }
export type Execution = { "execution_id": string, "project_id": string, "state": string, "elapsed_ms": number, "cpu_percent": number, "peak_memory_bytes": number, "report": Report | null, "references": Array<Reference> }
export type Expected = { "expected_version": number }
export type FieldOverride = { "key": string, "label": string, "unit"?: string | null, "scale"?: number }
export type Final = { "status": "final", "answer": string, "citations": Array<Citation> }
export type Finish = { "cancelled": boolean, "items": Array<Copied> }
export type Folder = { "parent": string, "name": string }
export type Generation = { "generation": number }
export type Health = { "ready": boolean, "version": string, "schema_version": number }
export type Image = { "id": string, "media_type": "image/png" | "image/jpeg", "size_bytes": number, "sha256": string }
export type ImportReport = { "import_id": string, "state": string, "done_bytes": number, "total_bytes": number, "items": Array<Imported> }
export type Imported = { "path": string, "status": "imported" | "skipped" | "failed" | "cancelled", "size_bytes": number, "error": string | null }
export type Incoming = { "path": string, "size_bytes": number, "kind": "file" | "folder" }
export type Inventory = { "groups": Array<InventoryGroup>, "total_files": number, "total_bytes": number }
export type InventoryEntry = { "path": string, "file_ref": string, "size_bytes": number, "modified_at": number }
export type InventoryGroup = { "folder": string, "extension": string, "count": number, "total_bytes": number, "files": Array<InventoryEntry> }
export type InventoryRequest = { "paths": Array<string> }
export type JsonValue = unknown
export type Limits = { "memory_bytes": number, "cpu_ms": number, "wall_ms": number, "output_bytes": number, "max_files": number }
export type LogPage = { "text": string, "next_offset": number, "eof": boolean, "stored_bytes": number, "total_bytes": number }
export type Memo = { "kind": "memo", "document_id": string, "version": number }
export type MoveDocument = { "expected_version": number, "name"?: string, "parent_id"?: string | null }
export type Node = { "id": string, "project_id": string, "parent_id": string | null, "name": string, "version": number, "kind": "folder" | "sheet" | "memo" }
export type Omission = { "section": string, "reason": string, "removed_units": number }
export type Output = { "path": string, "size_bytes": number, "sha256": string }
export type Page_Node_ = { "items": Array<Node>, "next_cursor": string | null }
export type Page_Project_ = { "items": Array<Project>, "next_cursor": string | null }
export type Page_Revision_ = { "items": Array<Revision>, "next_cursor": string | null }
export type Page_SkillHead_ = { "items": Array<SkillHead>, "next_cursor": string | null }
export type Page_Table_ = { "items": Array<Table>, "next_cursor": string | null }
export type Pair = { "key_col": number, "value_col": number }
export type Prepare = { "generation": number, "environment_sha256"?: string | null }
export type Preview = { "encoding"?: string | null, "delimiter"?: string | null, "header_row_index"?: number | null, "data_start_row"?: number | null, "preamble_lines"?: number | null, "confidence"?: "high" | "ambiguous" | null, "warnings"?: Array<string> | null, "original_top"?: Array<string> | null, "kind": "table" | "text" | "binary", "columns"?: Array<string> | null, "rows"?: Array<Array<string>> | null, "text"?: string | null, "truncated": boolean }
export type Profile = { "samples": Array<ProfileSample>, "omissions": Array<ProfileOmission> }
export type ProfileOmission = { "path": string, "reason": string }
export type ProfileRequest = { "paths": Array<string>, "preferred": Array<string> }
export type ProfileSample = { "encoding"?: string | null, "delimiter"?: string | null, "header_row_index"?: number | null, "data_start_row"?: number | null, "preamble_lines"?: number | null, "confidence"?: "high" | "ambiguous" | null, "warnings"?: Array<string> | null, "original_top"?: Array<string> | null, "path": string, "file_ref": string, "size_bytes": number, "modified_at": number, "extension": string, "kind": "table" | "text" | "binary" | "image" | "workbook", "truncated": boolean, "column_indices"?: Array<number> | null, "tail_columns"?: Array<string> | null, "tail_indices"?: Array<number> | null, "column_count"?: number | null, "columns"?: Array<string> | null, "rows"?: Array<Array<string>> | null, "ranges"?: Array<Record<string, JsonValue>> | null, "text"?: string | null, "media_type"?: string | null, "sheets"?: Array<Record<string, JsonValue>> | null }
export type Project = { "id": string, "name": string, "version": number, "archived_at": number | null }
export type Prompt = { "mode": "full" | "delta", "turn_id": string, "text": string, "utf16_units": number, "omissions": Array<Omission>, "attachments": Array<Attachment> }
export type Proposal = { "generation": number, "proposal_id": string, "conversation_id": string, "kind": "run_python" | "run_local_tool" | "tool_test", "explanation": string, "inputs": Array<string>, "code"?: string | null, "code_sha256"?: string | null, "tool_id"?: string | null, "config_sha256"?: string | null, "selection_ref"?: string | null, "batch_id"?: string | null, "completed_count"?: number | null, "total_count"?: number | null, "limits": Limits, "expires_at": number, "state": string }
export type PublishReport = { "batch_id"?: string | null, "state": "success" | "stopped" | "failed", "exit_code": number | null, "outputs": Array<Output>, "log_stats": Statistics, "error_code"?: string | null, "relay_excerpt": Excerpt }
export type Question = { "generation": number, "question": string, "full_context"?: boolean, "rebuild_turn_id"?: string | null, "continue_from"?: string | null }
export type ReadResult = { "status": "read_result", "prompt": Prompt }
export type Receipt = { "execution_id": string, "first_consume": boolean, "state": string }
export type Reference = { "reference_id": string, "label": string, "kind": "result" | "selection", "manifest_sha256": string, "expires_at": number | null }
export type Rename = { "path": string, "entry_version": string, "name": string }
export type Report = { "batch_id"?: string | null, "state": "success" | "stopped" | "failed", "exit_code": number | null, "outputs": Array<Output>, "log_stats": Statistics, "error_code"?: string | null }
export type Reservation = { "import_id": string, "reservation_id": string }
export type Restore = { "expected_version": number, "version": number }
export type Result = { "kind": "result", "reference_id": string }
export type ResultRequest = { "generation": number, "execution_id": string }
export type ResumeRequest = { "generation": number, "conversation_id": string }
export type Revision = { "version": number, "created_at": number }
export type Save = { "expected_version": number, "body": Record<string, JsonValue>, "tables": Array<Definition>, "removed_table_ids": Array<string> }
export type Scope = { "generation": number, "conversation_id": string, "project_id": string, "attachments": Array<Attachment>, "skill_id": string | null, "expires_at": number | null }
export type SetScope = { "expected_generation": number, "targets": Array<Source | Memo | TableTarget | Result>, "skill_id": string | null }
export type Skill = { "id": string, "name": string, "sha256": string, "is_default": boolean, "body": string }
export type SkillHead = { "id": string, "name": string, "sha256": string, "is_default": boolean }
export type Source = { "kind": "folder" | "file", "path": string, "entry_version": string }
export type Start = { "target": string, "target_version": string, "entries": Array<Incoming> }
export type Statistics = { "stdout": StreamStats, "stderr": StreamStats }
export type StopState = { "state": string }
export type StreamStats = { "total_bytes": number, "head_bytes": number, "tail_bytes": number, "stored_bytes": number, "disk_error": boolean, "drain_incomplete": boolean }
export type Table = { "sheet_id": string, "name": string, "range_a1": string, "layout_type": "column_header" | "row_header" | "key_value" | "raw_grid", "spec": TableSpec, "id": string, "client_key"?: string, "document_id": string, "attempted_version": number, "good_version": number | null, "error_code": "STRUCTURE" | "CALC_PENDING" | "SOURCE_UNKNOWN" | null }
export type TableResult = { "table": Table, "result": Record<string, JsonValue> | null, "stale": boolean }
export type TableSpec = { "header_depth"?: number, "group_col"?: number | null, "pairs"?: Array<Pair>, "fill_down"?: boolean, "fields"?: Array<FieldOverride>, "needs_review"?: boolean, "note"?: string | null }
export type TableTarget = { "kind": "table", "table_id": string, "version": number }
export type TestRequest = { "tool": ToolHead, "fixture_id": "sample" }
export type ToolHead = { "tool_id": string, "label": string, "extensions": Array<string>, "config_sha256": string }
export type Update = { "limit_bytes": number, "expected_version": number }
export type UpdateProject = { "expected_version": number, "name"?: string, "archived"?: boolean }
export type UpdateSkill = { "name": string, "body": string, "expected_sha256": string, "is_default"?: boolean }
export type Usage = { "version": number, "limit_bytes": number, "used_bytes": number, "reserved_bytes": number, "free_bytes": number, "warning": 0 | 80 | 90, "projects": Array<UsageItem>, "shared_bytes": number }
export type UsageItem = { "id": string, "bytes": number, "archived": boolean }
export type Reply = Final | ReadResult | Approval
export interface Operations {
  getHealth: { method: "get", path: "/api/v1/health", request: void, status: 200, result: Health }
  listProjects: { method: "get", path: "/api/v1/projects", request: void, status: 200, result: Page_Project_ }
  createProject: { method: "post", path: "/api/v1/projects", request: CreateProject, status: 201, result: Project }
  updateProject: { method: "patch", path: "/api/v1/projects/{p}", request: UpdateProject, status: 200, result: Project }
  listDocuments: { method: "get", path: "/api/v1/projects/{p}/documents", request: void, status: 200, result: Page_Node_ }
  createDocument: { method: "post", path: "/api/v1/projects/{p}/documents", request: CreateDocument, status: 201, result: Document }
  getDocument: { method: "get", path: "/api/v1/documents/{d}", request: void, status: 200, result: Document }
  moveDocument: { method: "patch", path: "/api/v1/documents/{d}", request: MoveDocument, status: 200, result: Document }
  deleteDocument: { method: "delete", path: "/api/v1/documents/{d}", request: Expected, status: 204, result: void }
  listEntries: { method: "get", path: "/api/v1/projects/{p}/data", request: void, status: 200, result: Directory }
  makeDirectory: { method: "post", path: "/api/v1/projects/{p}/data/folders", request: Folder, status: 201, result: Entry }
  renameEntry: { method: "patch", path: "/api/v1/projects/{p}/data/entry", request: Rename, status: 200, result: Entry }
  deleteEntry: { method: "delete", path: "/api/v1/projects/{p}/data/entry", request: Delete, status: 204, result: void }
  previewEntry: { method: "get", path: "/api/v1/projects/{p}/data/preview", request: void, status: 200, result: Preview }
  openImport: { method: "post", path: "/api/v1/projects/{p}/imports", request: Start, status: 201, result: Reservation }
  finishImport: { method: "post", path: "/api/v1/imports/{j}/finish", request: Finish, status: 200, result: ImportReport }
  getImport: { method: "get", path: "/api/v1/imports/{j}", request: void, status: 200, result: ImportReport }
  cancelImport: { method: "post", path: "/api/v1/imports/{j}/cancel", request: void, status: 202, result: Cancel }
  getStorage: { method: "get", path: "/api/v1/storage", request: void, status: 200, result: Usage }
  updateStorage: { method: "put", path: "/api/v1/storage", request: Update, status: 200, result: Usage }
  cleanupStorage: { method: "post", path: "/api/v1/storage/cleanup", request: Cleanup, status: 200, result: Cleaned }
  createConversation: { method: "post", path: "/api/v1/projects/{p}/conversations", request: void, status: 201, result: Scope }
  setScope: { method: "put", path: "/api/v1/conversations/{c}/scope", request: SetScope, status: 200, result: Scope }
  closeConversation: { method: "delete", path: "/api/v1/conversations/{c}", request: Generation, status: 204, result: void }
  getProposal: { method: "get", path: "/api/v1/proposals/{r}", request: void, status: 200, result: Proposal }
  rejectProposal: { method: "post", path: "/api/v1/proposals/{r}/reject", request: Generation, status: 204, result: void }
  prepareExecution: { method: "post", path: "/api/v1/proposals/{r}/prepare", request: Prepare, status: 200, result: Envelope }
  consumeProposal: { method: "post", path: "/api/v1/proposals/{r}/consume", request: Consume, status: 200, result: Receipt }
  getExecution: { method: "get", path: "/api/v1/executions/{e}", request: void, status: 200, result: Execution }
  stopExecution: { method: "post", path: "/api/v1/executions/{e}/stop", request: void, status: 202, result: StopState }
  finishExecution: { method: "post", path: "/api/v1/executions/{e}/finish", request: PublishReport, status: 200, result: Execution }
  syncToolHeads: { method: "put", path: "/api/v1/tools/catalog", request: Catalog, status: 200, result: CatalogSize }
  proposeToolTest: { method: "post", path: "/api/v1/projects/{p}/tools/test-proposals", request: TestRequest, status: 201, result: Proposal }
  proposeResume: { method: "post", path: "/api/v1/batches/{b}/resume", request: ResumeRequest, status: 201, result: Proposal }
  saveDocument: { method: "put", path: "/api/v1/documents/{d}/content", request: Save, status: 200, result: Document }
  listRevisions: { method: "get", path: "/api/v1/documents/{d}/revisions", request: void, status: 200, result: Page_Revision_ }
  restoreRevision: { method: "post", path: "/api/v1/documents/{d}/restore", request: Restore, status: 200, result: Document }
  listTables: { method: "get", path: "/api/v1/projects/{p}/tables", request: void, status: 200, result: Page_Table_ }
  getTable: { method: "get", path: "/api/v1/tables/{t}", request: void, status: 200, result: TableResult }
  putImage: { method: "post", path: "/api/v1/documents/{d}/attachments", request: { "file": string }, status: 201, result: Image }
  getImage: { method: "get", path: "/api/v1/attachments/{a}", request: void, status: 200, result: Blob }
  inventory: { method: "post", path: "/api/v1/projects/{p}/inventory", request: InventoryRequest, status: 200, result: Inventory }
  profile: { method: "post", path: "/api/v1/projects/{p}/profile", request: ProfileRequest, status: 200, result: Profile }
  listSkills: { method: "get", path: "/api/v1/skills", request: void, status: 200, result: Page_SkillHead_ }
  createSkill: { method: "post", path: "/api/v1/skills", request: CreateSkill, status: 201, result: Skill }
  getSkill: { method: "get", path: "/api/v1/skills/{s}", request: void, status: 200, result: Skill }
  updateSkill: { method: "put", path: "/api/v1/skills/{s}", request: UpdateSkill, status: 200, result: Skill }
  deleteSkill: { method: "delete", path: "/api/v1/skills/{s}", request: DeleteSkill, status: 204, result: void }
  buildPrompt: { method: "post", path: "/api/v1/conversations/{c}/prompt", request: Question, status: 200, result: Prompt }
  applyReply: { method: "post", path: "/api/v1/conversations/{c}/reply", request: Answer, status: 200, result: Final | ReadResult | Approval }
  relayResult: { method: "post", path: "/api/v1/conversations/{c}/result", request: ResultRequest, status: 200, result: Prompt }
  readLog: { method: "get", path: "/api/v1/executions/{e}/log", request: void, status: 200, result: LogPage }
}
