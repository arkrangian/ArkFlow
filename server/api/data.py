"""API-04. 브라우저 목록·관리와 네이티브 반입 요청의 경계를 구분한다."""

from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Query, Request, Response
from pydantic import Field, model_validator

from server.api.tree import Contract, Identifier, Page, PageQuery, Version
from server.storage.files import Storage

router = APIRouter()
_WEB = {"x-boundary": "W"}
_HOST = {"x-boundary": "N"}
_BOTH = {"x-boundary": "B"}
VersionHash = Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")]
Size = Annotated[int, Field(ge=0, le=9223372036854775807)]
Kind = Literal["file", "folder"]


def _storage(request: Request):
    return request.app.state.storage


Service = Annotated[Storage, Depends(_storage)]


class Entry(Contract):
    path: str
    name: str
    display_name: str | None = None
    kind: Kind
    size_bytes: Size
    modified_at: int
    entry_version: VersionHash


class Directory(Page[Entry]):
    entry_version: VersionHash


class Listing(PageQuery):
    path: str


class Folder(Contract):
    parent: str
    name: str


class Target(Contract):
    path: str
    entry_version: VersionHash


class Rename(Target):
    name: str


class Delete(Target):
    recursive: bool


class TabularMetadata(Contract):
    encoding: str | None = None
    delimiter: str | None = None
    header_row_index: Size | None = None
    data_start_row: Size | None = None
    preamble_lines: Size | None = None
    confidence: Literal["high", "ambiguous"] | None = None
    warnings: list[str] | None = None
    original_top: list[str] | None = None


class Preview(TabularMetadata):
    kind: Literal["table", "text", "binary"]
    columns: list[str] | None = None
    rows: list[list[str]] | None = None
    text: str | None = None
    truncated: bool


class Incoming(Contract):
    path: str
    size_bytes: Size
    kind: Kind


class Start(Contract):
    target: str
    target_version: VersionHash
    entries: list[Incoming] = Field(min_length=1, max_length=20000)


class Reservation(Contract):
    import_id: Identifier
    reservation_id: Identifier


class Copied(Contract):
    path: str
    sha256: VersionHash = Field(default_factory=str)
    error: str = Field(default_factory=str, min_length=1, max_length=80)

    @model_validator(mode="after")
    def exclusive(self):
        if self.sha256 and self.error:
            raise ValueError("성공과 실패는 함께 반환할 수 없습니다.")
        return self


class Finish(Contract):
    cancelled: bool
    items: list[Copied] = Field(max_length=20000)


class Imported(Contract):
    path: str
    status: Literal["imported", "skipped", "failed", "cancelled"]
    size_bytes: Size
    error: str | None


class ImportReport(Contract):
    import_id: Identifier
    state: str
    done_bytes: Size
    total_bytes: Size
    items: list[Imported]


class Cancel(Contract):
    state: str


class UsageItem(Contract):
    id: Identifier
    bytes: Size
    archived: bool


class Usage(Contract):
    version: Version
    limit_bytes: Version
    used_bytes: Size
    reserved_bytes: Size
    free_bytes: Size
    warning: Literal[0, 80, 90]
    projects: list[UsageItem]
    shared_bytes: Size


class Update(Contract):
    limit_bytes: Version
    expected_version: Version


class Cleanup(Contract):
    project_id: Identifier
    kind: Literal["logs", "staging"]
    execution_ids: list[Identifier] = Field(default_factory=list, max_length=1000)

    @model_validator(mode="after")
    def validate_targets(self):
        if bool(self.execution_ids) != (self.kind == "logs"):
            raise ValueError("실행 로그를 정리할 때는 대상을 직접 선택해 주세요.")
        return self


class Cleaned(Contract):
    removed_bytes: Size
    skipped: list[str]
    usage: Usage


@router.get("/projects/{p}/data", operation_id="listEntries", openapi_extra=_WEB)
def list_entries(store: Service, p: Identifier, query: Annotated[Listing, Query()]) -> Directory:
    return store.list_entries(p, **query.model_dump())


@router.post("/projects/{p}/data/folders", operation_id="makeDirectory", status_code=201,
             openapi_extra=_WEB)
def make_directory(store: Service, p: Identifier, body: Folder) -> Entry:
    return store.make_directory(p, **body.model_dump())


@router.patch("/projects/{p}/data/entry", operation_id="renameEntry", openapi_extra=_WEB)
def rename_entry(store: Service, p: Identifier, body: Rename) -> Entry:
    return store.rename(p, **body.model_dump())


@router.delete("/projects/{p}/data/entry", operation_id="deleteEntry", status_code=204,
               openapi_extra=_WEB)
def delete_entry(store: Service, p: Identifier, body: Delete) -> Response:
    store.delete(p, **body.model_dump())
    return Response(status_code=204)


@router.get("/projects/{p}/data/preview", operation_id="previewEntry", openapi_extra=_WEB,
            response_model_exclude_none=True)
def preview_entry(store: Service, p: Identifier, query: Annotated[Target, Query()]) -> Preview:
    return store.preview(p, **query.model_dump())


@router.post("/projects/{p}/imports", operation_id="openImport", status_code=201, openapi_extra=_HOST)
def open_import(store: Service, p: Identifier, body: Start) -> Reservation:
    return store.imports.open(p, **body.model_dump())


@router.post("/imports/{j}/finish", operation_id="finishImport", openapi_extra=_HOST)
def finish_import(store: Service, j: Identifier, body: Finish) -> ImportReport:
    return store.imports.finish(j, **body.model_dump(exclude_unset=True))


@router.get("/imports/{j}", operation_id="getImport", openapi_extra=_BOTH)
def get_import(store: Service, j: Identifier) -> ImportReport:
    return store.imports.report(j)


@router.post("/imports/{j}/cancel", operation_id="cancelImport", status_code=202, openapi_extra=_BOTH)
def cancel_import(store: Service, j: Identifier) -> Cancel:
    return store.imports.cancel(j)


@router.get("/storage", operation_id="getStorage", openapi_extra=_BOTH)
def get_storage(store: Service) -> Usage:
    return store.usage()


@router.put("/storage", operation_id="updateStorage", openapi_extra=_WEB)
def update_storage(store: Service, body: Update) -> Usage:
    return store.quota.update(**body.model_dump())


@router.post("/storage/cleanup", operation_id="cleanupStorage", openapi_extra=_WEB)
def cleanup_storage(store: Service, body: Cleanup) -> Cleaned:
    return store.cleanup(**body.model_dump())
