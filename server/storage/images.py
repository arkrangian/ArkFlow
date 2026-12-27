"""DOC-03. 해시 검증을 마친 객체만 등록하고 본문·버전이 참조할 때까지 보존한다."""

from contextlib import contextmanager
import hashlib
from tempfile import TemporaryFile
from uuid import uuid4

from server.domain.errors import DomainError
from server.domain.images import verify, MAX_BYTES
from .document_queries import node
from .ntfs import atomic_write
from .tree_rules import _now


def _owner(conn, doc_id):
    doc = node(conn, doc_id)
    if doc["kind"] == "folder":
        raise DomainError("VALIDATION_ERROR", "폴더에는 이미지를 첨부할 수 없습니다.")
    return doc["project_id"]


@contextmanager
def temporary_upload(storage, doc_id, limit):
    project_id = storage.db.read(lambda con: _owner(con, doc_id))
    reservation = storage.quota.reserve(project_id, str(uuid4()), limit, ())
    try:
        # 저장소의 공유 용량 집계와 중복되지 않는 임시 사본. 닫을 때 운영체제가 삭제한다.
        with storage.guard(storage.root), TemporaryFile(dir=storage.root) as stream:
            yield stream
    finally:
        storage.release(reservation)


def _directory(storage, doc_id):
    return storage.root / "Workspace" / "objects" / doc_id


def read_object(storage, doc_id, image):
    path = _directory(storage, doc_id) / image["sha256"]
    try:
        with storage.reader(path) as stream:
            raw = stream.read(MAX_BYTES + 1)
    except OSError as exc:
        raise DomainError("NOT_READY", "첨부 파일을 읽을 수 없습니다.") from exc
    if len(raw) != image["size_bytes"] or hashlib.sha256(raw).hexdigest() != image["sha256"]:
        raise DomainError("NOT_READY", "첨부 파일 무결성 검사가 실패했습니다.")
    return raw


def put_image(store, doc_id, upload):
    filename, digest, stream = upload
    raw = stream.read(MAX_BYTES + 1)
    if hashlib.sha256(raw).hexdigest() != digest:
        raise DomainError("VALIDATION_ERROR", "전송 중 이미지가 변경되었습니다.")
    mime = verify(filename, raw)
    image = dict(id=str(uuid4()), media_type=mime, size_bytes=len(raw), sha256=digest)
    storage = store.storage

    def register(conn):
        _owner(conn, doc_id)
        conn.execute(
            """INSERT INTO attachments(id,document_id,name,media_type,size_bytes,sha256,created_at)
               VALUES(?,?,?,?,?,?,?) ON CONFLICT(document_id,sha256) DO NOTHING""",
            (image["id"], doc_id, filename, mime, len(raw), digest, _now()),
        )
        return dict(conn.execute(
            "SELECT id,media_type,size_bytes,sha256 FROM attachments WHERE document_id=? AND sha256=?",
            (doc_id, digest),
        ).fetchone())

    with storage.lock:
        store.db.read(lambda c: _owner(c, doc_id))
        folder = _directory(storage, doc_id)
        with storage.guard(folder, create=True):
            target = folder / digest
            if target.exists():
                read_object(storage, doc_id, image)
            else:
                storage.require(len(raw) + 65536)
                atomic_write(target, raw)
                read_object(storage, doc_id, image)
        return store.db.write(register)


def get_image(store, image_id):
    def read(conn):
        row = conn.execute("SELECT * FROM attachments WHERE id=?", (image_id,)).fetchone()
        if row is None:
            raise DomainError("NOT_FOUND", "이미지를 찾을 수 없습니다.")
        _owner(conn, row["document_id"])
        return dict(row)
    image = store.db.read(read)
    return read_object(store.storage, image["document_id"], image), image["media_type"]
