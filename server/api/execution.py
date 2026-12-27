"""INP-01 · ISO-01. 첨부와 실행 API의 웹/호스트 권한 구분."""
import re
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Request, Response
from pydantic import Field

from server.api.tree import Contract, Identifier, Version
from server.storage.execution import ExecutionService

router = APIRouter()
WEB = {"x-boundary": "W"}
HOST = {"x-boundary": "N"}
BOTH = {"x-boundary": "B"}
Sha = Annotated[str, Field(pattern="^[0-9a-f]{64}$")]
Count = Annotated[int, Field(ge=0)]


class Source(Contract):
    kind: Literal["folder", "file"]
    path: str
    entry_version: str


class Memo(Contract):
    kind: Literal["memo"]
    document_id: Identifier
    version: Version


class TableTarget(Contract):
    kind: Literal["table"]
    table_id: Identifier
    version: Version


class Result(Contract):
    kind: Literal["result"]
    reference_id: Identifier


class SetScope(Contract):
    expected_generation: Version
    targets: list[Source | Memo | TableTarget | Result] = Field(max_length=20)
    skill_id: Identifier | None


class Generation(Contract):
    generation: Version


class Attachment(Contract):
    id: str
    kind: Literal["file", "folder", "memo", "result", "table"]
    label: str


class Scope(Generation):
    conversation_id: Identifier
    project_id: Identifier
    attachments: list[Attachment]
    skill_id: Identifier | None
    expires_at: int | None


class Limits(Contract):
    memory_bytes: int
    cpu_ms: int
    wall_ms: int
    output_bytes: int
    max_files: int


class Proposal(Generation):
    proposal_id: Identifier
    conversation_id: Identifier
    kind: Literal["run_python", "run_local_tool", "tool_test"]
    explanation: str
    inputs: list[str]
    code: str | None = None
    code_sha256: Sha | None = None
    tool_id: str | None = None
    config_sha256: Sha | None = None
    selection_ref: Identifier | None = None
    batch_id: Identifier | None = None
    completed_count: Count | None = None
    total_count: Count | None = None
    limits: Limits
    expires_at: int
    state: str


class Prepare(Generation):
    environment_sha256: Sha | None = None


class ToolHead(Contract):
    tool_id: str = Field(pattern="^[A-Za-z0-9_-]{1,64}$")
    label: str = Field(min_length=1, max_length=80)
    extensions: list[Annotated[str, Field(pattern=r"^\.[A-Za-z0-9]{1,16}$")]] = Field(min_length=1, max_length=32)
    config_sha256: Sha


class Catalog(Contract):
    tools: list[ToolHead] = Field(max_length=100)


class CatalogSize(Contract):
    count: Count


class TestRequest(Contract):
    tool: ToolHead
    fixture_id: Literal["sample"]


class ResumeRequest(Generation):
    conversation_id: Identifier


class Envelope(Contract):
    plan_bytes_base64: str
    plan_sha256: Sha


class Consume(Generation):
    execution_id: Identifier
    plan_sha256: Sha


class Receipt(Contract):
    execution_id: Identifier
    first_consume: bool
    state: str


class Output(Contract):
    path: str = Field(min_length=1, max_length=4096)
    size_bytes: Count
    sha256: Sha


class StreamStats(Contract):
    total_bytes: Count
    head_bytes: Count
    tail_bytes: Count
    stored_bytes: Count
    disk_error: bool
    drain_incomplete: bool


class Statistics(Contract):
    stdout: StreamStats
    stderr: StreamStats


class Excerpt(Contract):
    stdout: str = Field(max_length=16000)
    stderr: str = Field(max_length=16000)
    stdout_omitted_bytes: Count
    stderr_omitted_bytes: Count


class Report(Contract):
    batch_id: Identifier | None = None
    state: Literal["success", "stopped", "failed"]
    exit_code: int | None
    outputs: list[Output] = Field(max_length=200)
    log_stats: Statistics
    error_code: str | None = Field(None, pattern="^[A-Z_]{1,64}$")


class PublishReport(Report):
    relay_excerpt: Excerpt


class Reference(Contract):
    reference_id: Identifier
    label: str
    kind: Literal["result", "selection"]
    manifest_sha256: Sha
    expires_at: int | None


class Execution(Contract):
    execution_id: Identifier
    project_id: Identifier
    state: str
    elapsed_ms: Count
    cpu_percent: float
    peak_memory_bytes: Count
    report: Report | None
    references: list[Reference]


class StopState(Contract):
    state: str


def _service(request: Request) -> ExecutionService:
    return request.app.state.executions


Service = Annotated[ExecutionService, Depends(_service)]


@router.post("/projects/{p}/conversations", operation_id="createConversation", status_code=201, openapi_extra=WEB)
def create_conversation(service: Service, p: Identifier) -> Scope:
    return service.create(p)


@router.put("/conversations/{c}/scope", operation_id="setScope", openapi_extra=WEB)
def set_scope(service: Service, c: Identifier, payload: SetScope) -> Scope:
    return service.set_scope(c, payload.expected_generation, [item.model_dump() for item in payload.targets], payload.skill_id)


@router.delete("/conversations/{c}", operation_id="closeConversation", status_code=204, openapi_extra=WEB)
def close_conversation(service: Service, c: Identifier, payload: Generation) -> Response:
    service.close(c, payload.generation)
    return Response(status_code=204)


@router.get("/proposals/{r}", operation_id="getProposal", response_model_exclude_unset=True, openapi_extra=BOTH)
def get_proposal(service: Service, r: Identifier) -> Proposal:
    return service.proposal(r)


@router.post("/proposals/{r}/reject", operation_id="rejectProposal", status_code=204, openapi_extra=BOTH)
def reject_proposal(service: Service, r: Identifier, payload: Generation) -> Response:
    service.reject(r, payload.generation)
    return Response(status_code=204)


@router.post("/proposals/{r}/prepare", operation_id="prepareExecution", openapi_extra=HOST)
def prepare_execution(service: Service, r: Identifier, payload: Prepare) -> Envelope:
    return service.prepare(r, **payload.model_dump(exclude_unset=True))


@router.post("/proposals/{r}/consume", operation_id="consumeProposal", openapi_extra=HOST)
def consume_proposal(service: Service, r: Identifier, payload: Consume) -> Receipt:
    return service.consume(r, **payload.model_dump())


@router.get("/executions/{e}", operation_id="getExecution", response_model_exclude_unset=True, openapi_extra=BOTH)
def get_execution(service: Service, e: Identifier, request: Request) -> Execution:
    _observe(request, service, e)
    return service.execution(e)


def _observe(request, service, eid):
    # 수명·상한 판정은 데스크톱이 담당한다. 네이티브 관측값만 표시용으로 사용한다.
    values = request.headers.getlist("x-arkflow-job")
    if "origin" in request.headers or len(values) != 1:
        return
    if re.fullmatch(r"[0-9]{1,10},[0-9]{1,3}\.[0-9]{4},[0-9]{1,13}", values[0]):
        elapsed, cpu, peak = values[0].split(",")
        if float(cpu) <= 100:
            service.observe(eid, int(elapsed), float(cpu), int(peak))


@router.post("/executions/{e}/stop", operation_id="stopExecution", openapi_extra=BOTH, status_code=202)
def stop_execution(service: Service, e: Identifier) -> StopState:
    return service.stop(e)


@router.post("/executions/{e}/finish", operation_id="finishExecution", response_model_exclude_unset=True, openapi_extra=HOST)
def finish_execution(service: Service, e: Identifier, payload: PublishReport, request: Request) -> Execution:
    _observe(request, service, e)
    return service.finish(e, payload.model_dump(exclude_unset=True))


@router.put("/tools/catalog", operation_id="syncToolHeads", openapi_extra=HOST)
def sync_tools(service: Service, payload: Catalog) -> CatalogSize:
    return service.sync_tools([item.model_dump() for item in payload.tools])


@router.post("/projects/{p}/tools/test-proposals", operation_id="proposeToolTest", status_code=201,
             response_model_exclude_unset=True, openapi_extra=HOST)
def propose_tool_test(service: Service, p: Identifier, payload: TestRequest) -> Proposal:
    return service.propose_test(p, payload.tool.model_dump(), payload.fixture_id)


@router.post("/batches/{b}/resume", operation_id="proposeResume", status_code=201,
             response_model_exclude_unset=True, openapi_extra=WEB)
def propose_resume(service: Service, b: Identifier, payload: ResumeRequest) -> Proposal:
    return service.resume(b, payload.conversation_id, payload.generation)
