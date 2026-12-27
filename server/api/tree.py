"""로컬 프로젝트 및 문서 트리의 REST 경계."""

from contextlib import contextmanager
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field, JsonValue, field_validator, model_validator

from server import VERSION
from server.domain.tables.layout import valid_note
from server.storage.tree import TreeStore

router = APIRouter()
_WEB = {"x-boundary": "W"}
_BOTH = {"x-boundary": "B"}
Identifier = Annotated[
    str, Field(pattern=r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
]
Version = Annotated[int, Field(ge=1, le=9223372036854775807)]
Kind = Literal["folder", "sheet", "memo"]


class Contract(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)


class Health(Contract):
    ready: bool
    version: str
    schema_version: int


class Project(Contract):
    id: Identifier
    name: str
    version: Version
    archived_at: int | None


class Node(Contract):
    id: Identifier
    project_id: Identifier
    parent_id: Identifier | None
    name: str
    version: Version
    kind: Kind


class FieldOverride(Contract):
    key: str = Field(min_length=1, max_length=128)
    label: str = Field(max_length=1024)
    unit: str | None = Field(None, max_length=128)
    scale: float = Field(1, gt=0)


class Pair(Contract):
    key_col: int = Field(ge=0)
    value_col: int = Field(ge=0)


class TableSpec(Contract):
    header_depth: int = Field(1, ge=1, le=3)
    group_col: int | None = Field(None, ge=0)
    pairs: list[Pair] = Field(default_factory=list)
    fill_down: bool = False
    fields: list[FieldOverride] = Field(default_factory=list)
    needs_review: bool = False
    note: str | None = Field(None, max_length=500)

    @field_validator("note")
    @classmethod
    def single_line(cls, value):
        if not valid_note(value):
            raise ValueError("표 메모는 제어 문자가 없는 한 줄로 작성해 주세요.")
        return value


class TableBase(Contract):
    sheet_id: str = Field(min_length=1, max_length=256)
    name: str = Field(min_length=1, max_length=120)
    range_a1: str = Field(min_length=3, max_length=24)
    layout_type: Literal["column_header", "row_header", "key_value", "raw_grid"]
    spec: TableSpec


class Definition(TableBase):
    id: Identifier = Field(default_factory=str)
    client_key: str = Field(default_factory=str, min_length=1, max_length=256)

    @model_validator(mode="after")
    def check_identifier(self):
        if bool(self.id) == bool(self.client_key):
            raise ValueError("표 ID와 임시 키 중 하나만 지정해 주세요.")
        return self


class Table(TableBase):
    id: Identifier
    client_key: str = Field(default_factory=str, exclude_if=lambda key: not key)
    document_id: Identifier
    attempted_version: Version
    good_version: Version | None
    error_code: Literal["STRUCTURE", "CALC_PENDING", "SOURCE_UNKNOWN"] | None


class TableResult(Contract):
    table: Table
    result: dict[str, JsonValue] | None
    stale: bool


class Image(Contract):
    id: Identifier
    media_type: Literal["image/png", "image/jpeg"]
    size_bytes: int
    sha256: str


class Revision(Contract):
    version: Version
    created_at: int


class Document(Node):
    body: dict[str, JsonValue]
    tables: list[Table]
    attachment_ids: list[Identifier]


class Page[Item](Contract):
    items: list[Item]
    next_cursor: str | None


class PageQuery(Contract):
    limit: int = Field(50, ge=1, le=200)
    cursor: str | None = Field(None, max_length=256)

    @field_validator("limit", mode="before")
    @classmethod
    def decimal_limit(cls, value):
        if isinstance(value, str) and value.isascii() and value.isdecimal() and len(value) <= 3:
            return int(value)
        return value


class ProjectQuery(PageQuery):
    archived: bool = False

    @field_validator("archived", mode="before")
    @classmethod
    def boolean_literal(cls, value):
        if value in ("true", "false"):
            return value == "true"
        return value


class DocumentQuery(PageQuery):
    parent_id: Identifier | None = None
    q: str | None = Field(None, max_length=120)


class CreateProject(Contract):
    name: str


class Expected(Contract):
    expected_version: Version


class Patch(Expected):
    # 생략은 허용하지만 null은 거절한다. 명시된 필드만 도메인에 전달한다.
    name: str = Field(default_factory=str)

    @model_validator(mode="after")
    def require_change(self):
        if not self.model_fields_set - {"expected_version"}:
            raise ValueError("수정할 항목을 선택해 주세요.")
        return self


class UpdateProject(Patch):
    archived: bool = Field(default_factory=bool)


class CreateDocument(Contract):
    parent_id: Identifier | None = None
    name: str
    kind: Kind
    body: dict[str, JsonValue] = Field(default_factory=dict)


class MoveDocument(Patch):
    parent_id: Identifier | None = None


def _store(request: Request) -> TreeStore:
    state = request.app.state
    store = TreeStore(
        state.db,
        getattr(state, "project_in_use", None),
        getattr(state, "revoke_project", None),
    )
    store.storage = state.storage
    store.revoke_document = state.executions.revoke_document
    return store


@contextmanager
def _growth(store, estimate=0):
    # DB 큐 진입 전 여유량을 확인하고 전체 쓰기 동안 예약을 직렬화한다.
    with store.storage.lock:
        store.storage.require(65536 + estimate)
        yield


Store = Annotated[TreeStore, Depends(_store)]


@router.get("/health", operation_id="getHealth", openapi_extra=_BOTH)
def get_health() -> Health:
    return Health(ready=True, version=VERSION, schema_version=TreeStore.schema_version)


@router.get("/projects", operation_id="listProjects", openapi_extra=_WEB)
def list_projects(store: Store, query: Annotated[ProjectQuery, Query()]) -> Page[Project]:
    return store.list_projects(**query.model_dump())


@router.post("/projects", operation_id="createProject", status_code=201, openapi_extra=_WEB)
def create_project(store: Store, payload: CreateProject) -> Project:
    with _growth(store):
        return store.create_project(payload.name)


@router.patch("/projects/{p}", operation_id="updateProject", openapi_extra=_WEB)
def update_project(store: Store, p: Identifier, payload: UpdateProject) -> Project:
    with _growth(store):
        return store.update_project(p, **payload.model_dump(exclude_unset=True))


@router.get("/projects/{p}/documents", operation_id="listDocuments", openapi_extra=_WEB)
def list_documents(
    store: Store, p: Identifier, query: Annotated[DocumentQuery, Query()]
) -> Page[Node]:
    return store.list_documents(p, **query.model_dump())


@router.post(
    "/projects/{p}/documents", operation_id="createDocument", status_code=201, openapi_extra=_WEB
)
def create_document(store: Store, p: Identifier, payload: CreateDocument) -> Document:
    with _growth(store, len(payload.model_dump_json().encode()) * 4):
        return store.create_document(p, **payload.model_dump(exclude_unset=True))


@router.get("/documents/{d}", operation_id="getDocument", response_model_exclude_unset=True, openapi_extra=_WEB)
def get_document(store: Store, d: Identifier) -> Document:
    return store.get_document(d)


@router.patch("/documents/{d}", operation_id="moveDocument", response_model_exclude_unset=True, openapi_extra=_WEB)
def move_document(store: Store, d: Identifier, payload: MoveDocument) -> Document:
    return store.move_document(d, **payload.model_dump(exclude_unset=True))


@router.delete(
    "/documents/{d}", operation_id="deleteDocument", status_code=204, openapi_extra=_WEB
)
def delete_document(store: Store, d: Identifier, payload: Expected) -> Response:
    store.delete_document(d, payload.expected_version)
    return Response(status_code=204)
