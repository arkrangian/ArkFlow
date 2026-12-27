"""API-03. 본문, 버전 이력, 확정 표와 이미지에 대한 개인 세션 경계."""

from typing import Annotated

from fastapi import APIRouter, Query, Request, Response
from pydantic import Field, JsonValue

from server.storage.images import put_image as register, get_image as retrieve
from server.api.tree import (
    _WEB, Definition, Document, Expected, Identifier, Image, Page, PageQuery,
    Revision, Store, Table, TableResult, Version,
)

router = APIRouter()


class Save(Expected):
    body: dict[str, JsonValue]
    tables: list[Definition]
    removed_table_ids: list[Identifier]


class Restore(Expected):
    version: Version


class TableQuery(PageQuery):
    document_id: Identifier | None = None
    q: str | None = Field(None, max_length=120)


@router.put("/documents/{d}/content", operation_id="saveDocument", response_model_exclude_unset=True, openapi_extra=_WEB)
def save_document(store: Store, d: Identifier, payload: Save) -> Document:
    return store.save_document(d, **payload.model_dump(exclude_unset=True))


@router.get("/documents/{d}/revisions", operation_id="listRevisions", response_model_exclude_unset=True, openapi_extra=_WEB)
def list_revisions(store: Store, d: Identifier, query: Annotated[PageQuery, Query()]) -> Page[Revision]:
    return store.list_revisions(d, **query.model_dump())


@router.post("/documents/{d}/restore", operation_id="restoreRevision", response_model_exclude_unset=True, openapi_extra=_WEB)
def restore_revision(store: Store, d: Identifier, payload: Restore) -> Document:
    return store.restore_revision(d, **payload.model_dump())


@router.get("/projects/{p}/tables", operation_id="listTables", response_model_exclude_unset=True, openapi_extra=_WEB)
def list_tables(store: Store, p: Identifier, query: Annotated[TableQuery, Query()]) -> Page[Table]:
    return store.list_tables(p, **query.model_dump())


@router.get("/tables/{t}", operation_id="getTable", response_model_exclude_unset=True, openapi_extra=_WEB)
def get_table(store: Store, t: Identifier) -> TableResult:
    return store.get_table(t)


_MULTIPART = {
    **_WEB,
    "requestBody": {"required": True, "content": {"multipart/form-data": {"schema": {
        "type": "object", "required": ["file"], "additionalProperties": False,
        "properties": {"file": {"type": "string", "format": "binary"}},
    }}}},
}
_MEDIA = {mime: {"schema": {"type": "string", "format": "binary"}} for mime in ("image/png", "image/jpeg")}


@router.post("/documents/{d}/attachments", operation_id="putImage", status_code=201, openapi_extra=_MULTIPART)
def put_image(store: Store, d: Identifier, request: Request) -> Image:
    return register(store, d, request.scope["upload"])


@router.get("/attachments/{a}", operation_id="getImage", response_class=Response,
            responses={200: {"content": _MEDIA}}, response_model_exclude_unset=True, openapi_extra=_WEB)
def get_image(store: Store, a: Identifier) -> Response:
    body, media = retrieve(store, a)
    return Response(body, media_type=media, headers={"X-Content-Type-Options": "nosniff"})
