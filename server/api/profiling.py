"""API-04. 파일 표본 응답과 개인 스킬 요청의 경계를 정의한다."""

from typing import Annotated, Literal

from fastapi import APIRouter, Query, Request, Response
from pydantic import Field, JsonValue

from server.api.data import Size, TabularMetadata, VersionHash
from server.api.tree import Contract, Identifier, Page, PageQuery

router = APIRouter()
_WEB = {"x-boundary": "W"}
_BOTH = {"x-boundary": "B"}


class InventoryRequest(Contract):
    paths: list[str] = Field(min_length=1, max_length=20)


class InventoryEntry(Contract):
    path: str
    file_ref: VersionHash
    size_bytes: Size
    modified_at: int


class InventoryGroup(Contract):
    folder: str
    extension: str
    count: Size
    total_bytes: Size
    files: list[InventoryEntry]


class Inventory(Contract):
    groups: list[InventoryGroup]
    total_files: Size
    total_bytes: Size


class ProfileRequest(InventoryRequest):
    preferred: list[str] = Field(max_length=20)


class ProfileSample(InventoryEntry, TabularMetadata):
    extension: str
    kind: Literal["table", "text", "binary", "image", "workbook"]
    truncated: bool
    column_indices: list[Size] | None = None
    tail_columns: list[str] | None = None
    tail_indices: list[Size] | None = None
    column_count: Size | None = None
    columns: list[str] | None = None
    rows: list[list[str]] | None = None
    ranges: list[dict[str, JsonValue]] | None = None
    text: str | None = None
    media_type: str | None = None
    sheets: list[dict[str, JsonValue]] | None = None


class ProfileOmission(Contract):
    path: str
    reason: str


class Profile(Contract):
    samples: list[ProfileSample]
    omissions: list[ProfileOmission]


class SkillHead(Contract):
    id: Identifier
    name: str
    sha256: VersionHash
    is_default: bool


class Skill(SkillHead):
    body: str


class CreateSkill(Contract):
    name: str
    body: str


class UpdateSkill(CreateSkill):
    expected_sha256: VersionHash
    is_default: bool = Field(default_factory=bool)


class DeleteSkill(Contract):
    expected_sha256: VersionHash


@router.post("/projects/{p}/inventory", operation_id="inventory", openapi_extra=_WEB)
def inventory(request: Request, p: Identifier, payload: InventoryRequest) -> Inventory:
    return request.app.state.executions.profiler.inventory(p, payload.paths)


@router.post("/projects/{p}/profile", operation_id="profile", openapi_extra=_BOTH,
             response_model_exclude_unset=True)
def profile(request: Request, p: Identifier, payload: ProfileRequest) -> Profile:
    return request.app.state.executions.profiler.profile(p, payload.paths, payload.preferred)


@router.get("/skills", operation_id="listSkills", openapi_extra=_WEB)
def list_skills(request: Request, query: Annotated[PageQuery, Query()]) -> Page[SkillHead]:
    return request.app.state.executions.skills.list(**query.model_dump())


@router.get("/skills/{s}", operation_id="getSkill", openapi_extra=_WEB)
def get_skill(request: Request, s: Identifier) -> Skill:
    return request.app.state.executions.skills.get(s)


@router.post("/skills", operation_id="createSkill", status_code=201, openapi_extra=_WEB)
def create_skill(request: Request, payload: CreateSkill) -> Skill:
    return request.app.state.executions.skills.create(payload.name, payload.body)


@router.put("/skills/{s}", operation_id="updateSkill", openapi_extra=_WEB)
def update_skill(request: Request, s: Identifier, payload: UpdateSkill) -> Skill:
    return request.app.state.executions.skills.update(s, **payload.model_dump(exclude_unset=True))


@router.delete("/skills/{s}", operation_id="deleteSkill", status_code=204, openapi_extra=_WEB)
def delete_skill(request: Request, s: Identifier, payload: DeleteSkill) -> Response:
    request.app.state.executions.skills.delete(s, payload.expected_sha256)
    return Response(status_code=204)
