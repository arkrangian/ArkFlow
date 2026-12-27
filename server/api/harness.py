"""API-05 · 사용자 응답에 한해 수동 중계 프레임을 해석한다."""
from typing import Literal

from fastapi import APIRouter, Query
from pydantic import Field

from server.api.execution import Attachment, Generation, Proposal, Service, WEB
from server.api.tree import Contract, Identifier, Version

router = APIRouter()


class Question(Generation):
    question: str = Field(max_length=240000)
    full_context: bool = False
    rebuild_turn_id: Identifier | None = None
    continue_from: Identifier | None = None


class Omission(Contract):
    section: str
    reason: str
    removed_units: int


class Prompt(Contract):
    mode: Literal["full", "delta"]
    turn_id: Identifier
    text: str
    utf16_units: int
    omissions: list[Omission]
    attachments: list[Attachment]


class Answer(Generation):
    turn_id: Identifier | None = None
    direct_id: Identifier | None = None
    reply: str = Field(min_length=1, max_length=240000)


class Citation(Contract):
    attachment_id: str
    document_id: Identifier
    sheet_id: str
    version: Version
    source_cell: str


class Final(Contract):
    status: Literal["final"]
    answer: str
    citations: list[Citation]


class ReadResult(Contract):
    status: Literal["read_result"]
    prompt: Prompt


class Approval(Contract):
    status: Literal["pending_approval"]
    proposal: Proposal


class ResultRequest(Generation):
    execution_id: Identifier


class LogPage(Contract):
    text: str
    next_offset: int
    eof: bool
    stored_bytes: int
    total_bytes: int


@router.post("/conversations/{c}/prompt", operation_id="buildPrompt", openapi_extra=WEB)
def build_prompt(service: Service, c: Identifier, payload: Question) -> Prompt:
    return service.prompt(c, **payload.model_dump())


@router.post("/conversations/{c}/reply", operation_id="applyReply", response_model_exclude_unset=True, openapi_extra=WEB)
def apply_reply(service: Service, c: Identifier, payload: Answer) -> Final | ReadResult | Approval:
    return service.reply(c, **payload.model_dump())


@router.post("/conversations/{c}/result", operation_id="relayResult", openapi_extra=WEB)
def relay_result(service: Service, c: Identifier, payload: ResultRequest) -> Prompt:
    return service.relay_result(c, **payload.model_dump())


@router.get("/executions/{e}/log", operation_id="readLog", openapi_extra=WEB)
def read_log(service: Service, e: Identifier, offset: int = Query(0, ge=0),
             limit_bytes: int = Query(65536, ge=4, le=65536),
             stream: Literal["stdout", "stderr"] = Query("stdout")) -> LogPage:
    return service.read_log(e, offset, limit_bytes, stream)
