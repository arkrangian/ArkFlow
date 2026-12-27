"""루프백 HTTP 경계와 세션별 중복 쓰기 방지."""
from dataclasses import dataclass
import hashlib
import hmac
import json
import math
import threading
import time
from uuid import UUID, uuid4

from pydantic import BaseModel, ConfigDict
from starlette.requests import Request
from starlette.responses import JSONResponse, Response

from server.domain.errors import DomainError
from server.domain.images import MAX_BYTES
from server.storage.images import temporary_upload
from .multipart import capture

ORIGIN = "https://arkflow.example"
PREFIX = "/api/v1"
ALLOW_HEADERS = {"authorization", "content-type", "idempotency-key"}
MAX_BODY = 32 * 1024 * 1024
STATUS = {
    "BAD_REQUEST": 400, "SESSION_INVALID": 401, "ORIGIN_DENIED": 403,
    "SCOPE_DENIED": 403, "NOT_FOUND": 404, "VERSION_CONFLICT": 409,
    "STALE_SCOPE": 409, "STALE_CURSOR": 409, "BUSY": 409, "NAME_CONFLICT": 409,
    "EXPIRED": 410, "TOO_LARGE": 413, "VALIDATION_ERROR": 422, "NOT_READY": 503,
    "QUOTA_EXCEEDED": 507,
}


class ErrorInfo(BaseModel):
    model_config = ConfigDict(extra="forbid")
    code: str
    message: str
    request_id: str
    details: dict[str, object]


class ErrorResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")
    error: ErrorInfo


def problem(scope, exc):
    return JSONResponse(
        {"error": {"code": exc.code, "message": exc.message,
                   "request_id": scope["request_id"], "details": exc.details}},
        status_code=STATUS[exc.code],
    )


def unique_object(pairs):
    result = {}
    for name, value in pairs:
        if name in result:
            raise ValueError("중복 키")
        result[name] = value
    return result


def finite(raw):
    value = float(raw)
    if not math.isfinite(value):
        raise ValueError("유한하지 않은 숫자")
    return value


def strict_json(body):
    result = json.loads(body.decode("utf-8"), object_pairs_hook=unique_object,
                        parse_float=finite, parse_constant=finite)
    # 서로게이트가 짝을 이루지 못하면 응답 직렬화 전에 차단한다.
    json.dumps(result, ensure_ascii=False).encode("utf-8")
    return result


@dataclass
class Session:
    port: int
    web: str
    host: str
    closed: threading.Event

    def revoke(self):
        self.closed.set()
        self.web = self.host = ""

    def authorize(self, boundary, origin, auth):
        if self.closed.is_set():
            raise DomainError("NOT_READY", "서버가 종료 중입니다.")
        if origin is not None and origin != ORIGIN:
            raise DomainError("ORIGIN_DENIED", "허용되지 않은 요청 출처입니다.")
        channel = "W" if origin is not None else "N"
        if boundary not in (channel, "B"):
            raise DomainError("SCOPE_DENIED", "이 경로를 요청할 수 없습니다.")
        secret = self.web if channel == "W" else self.host
        if not secret or not hmac.compare_digest(auth, b"Bearer " + secret.encode("ascii")):
            raise DomainError("SESSION_INVALID", "세션을 확인할 수 없습니다.")
        return channel


@dataclass
class Entry:
    digest: bytes
    response: Response | None = None
    until: float = 0


class WriteCache:
    """한 이벤트 루프 안에서 조회와 예약 사이에 제어를 넘기지 않는다."""

    def __init__(self):
        self.entries = {}
        self.retained = 0

    def claim(self, key, body):
        now = time.monotonic()
        for name, entry in list(self.entries.items()):
            if entry.response is not None and entry.until <= now:
                self.retained -= len(entry.response.body)
                del self.entries[name]
        digest = hashlib.sha256(body).digest()
        entry = self.entries.get(key)
        if entry is not None:
            if not hmac.compare_digest(entry.digest, digest):
                raise DomainError("VERSION_CONFLICT", "같은 요청 키로 다른 본문을 보냈습니다.")
            if entry.response is None:
                raise DomainError("BUSY", "동일한 요청을 처리 중입니다.")
            return entry.response
        if len(self.entries) >= 4096 or self.retained >= 64 * 1024 * 1024:
            raise DomainError("BUSY", "요청 보관 한도에 도달했습니다. 잠시 후 다시 시도하세요.")
        self.entries[key] = Entry(digest)
        return None

    def complete(self, key, response):
        entry = self.entries[key]
        entry.response = response
        entry.until = time.monotonic() + 600
        self.retained += len(response.body)


def headers_for(scope, port):
    if not scope.get("client") or scope["client"][0] != "127.0.0.1":
        raise DomainError("SCOPE_DENIED", "로컬 요청만 허용합니다.")
    headers = {}
    for name, value in scope["headers"]:
        name = name.lower()
        if (name in headers or name in (b"forwarded", b"x-real-ip", b"cookie")
                or name.startswith(b"x-forwarded-")):
            raise DomainError("BAD_REQUEST", "잘못된 요청 헤더입니다.")
        headers[name] = value
    if headers.get(b"host") != f"127.0.0.1:{port}".encode():
        raise DomainError("BAD_REQUEST", "대상 주소가 일치하지 않습니다.")
    return headers


def preflight(headers, boundary, method):
    if boundary not in ("B", "W"):
        raise DomainError("SCOPE_DENIED", "브라우저에서 접근할 수 없습니다.")
    requested = headers.get(b"access-control-request-headers", b"").decode("latin1")
    if any(k.strip().lower() not in ALLOW_HEADERS for k in requested.split(",") if k):
        raise DomainError("SCOPE_DENIED", "허용되지 않은 요청 헤더입니다.")
    allow = {"Access-Control-Allow-Methods": method,
             "Access-Control-Allow-Headers": "Authorization, Content-Type, Idempotency-Key"}
    if headers.get(b"access-control-request-private-network") == b"true":
        allow["Access-Control-Allow-Private-Network"] = "true"
    return Response(status_code=204, headers=allow)


class LocalBoundary:
    def __init__(self, app, session, routes):
        self.app = app
        self.session = session
        self.routes = routes
        self.cache = WriteCache()

    def lookup(self, path, method):
        for regex, methods, boundary, has_query, has_body, operation in self.routes:
            if method in methods and regex.fullmatch(path):
                return boundary, has_query, has_body, operation
        raise DomainError("NOT_FOUND", "요청 경로 또는 메서드가 없습니다.")

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        scope["request_id"] = str(uuid4())
        cors = False

        async def respond(message):
            if message["type"] == "http.response.start":
                extra = [(b"cache-control", b"no-store"), (b"vary", b"Origin")]
                if cors:
                    extra.append((b"access-control-allow-origin", ORIGIN.encode()))
                message = {**message, "headers": [*message.get("headers", ()), *extra]}
            await send(message)

        try:
            headers = headers_for(scope, self.session.port)
            path = scope["path"]
            method = scope["method"]
            origin = headers.get(b"origin")
            origin = None if origin is None else origin.decode("latin1")
            is_options = method == "OPTIONS"
            if is_options:
                method = headers.get(b"access-control-request-method", b"").decode("latin1")
            boundary, has_query, has_body, operation = self.lookup(path, method)
            cors = origin == ORIGIN and boundary in ("W", "B")
            if is_options:
                if origin != ORIGIN:
                    raise DomainError("ORIGIN_DENIED", "허용되지 않은 요청 출처입니다.")
                result = preflight(headers, boundary, method)
            else:
                channel = self.session.authorize(boundary, origin, headers.get(b"authorization", b""))
                query = Request(scope).query_params
                if len(query.multi_items()) != len(query) or any(
                    "\ufffd" in k or "\ufffd" in v for k, v in query.items()
                ):
                    raise DomainError("BAD_REQUEST", "조회 조건이 올바르지 않습니다.")
                if query and not has_query:
                    raise DomainError("VALIDATION_ERROR", "이 요청에는 조회 조건을 사용할 수 없습니다.")
                if method == "GET":
                    return await self.app(scope, receive, respond)
                result = await self.write(scope, receive, headers, channel, has_body, operation)
        except DomainError as exc:
            result = problem(scope, exc)
        return await result(scope, receive, respond)

    async def write(self, scope, receive, headers, channel, has_body, operation):
        key_text = headers.get(b"idempotency-key", b"").decode("latin1")
        try:
            if str(UUID(key_text)) != key_text:
                raise ValueError
        except ValueError:
            raise DomainError("BAD_REQUEST", "요청 키는 소문자 표준 UUID여야 합니다.") from None
        if operation == "putImage":
            length = headers.get(b"content-length", b"")
            if length and (not length.isdigit() or len(length) > 9 or int(length) > MAX_BYTES + 8192):
                raise DomainError("TOO_LARGE", "이미지 전송 크기를 초과했습니다.")
            limit = min(int(length), MAX_BYTES) if length else MAX_BYTES
            doc_id = scope["path"].split("/")[-2]
            with temporary_upload(scope["app"].state.storage, doc_id, limit) as stream:
                fingerprint = await capture(Request(scope, receive), stream)
                return await self.dispatch(scope, channel, key_text, operation, fingerprint)
        if has_body and headers.get(b"content-type", b"").split(b";")[0].strip().lower() != b"application/json":
            raise DomainError("BAD_REQUEST", "JSON 본문만 허용합니다.")
        body = bytearray()
        async for part in Request(scope, receive).stream():
            if len(body) + len(part) > MAX_BODY:
                raise DomainError("TOO_LARGE", "요청 크기 한도를 초과했습니다.")
            body.extend(part)
        try:
            if (has_body and not isinstance(strict_json(body), dict)) or (not has_body and body):
                raise ValueError
        except (ValueError, RecursionError):
            raise DomainError("VALIDATION_ERROR", "중복 키 또는 잘못된 JSON 본문입니다.") from None
        return await self.dispatch(scope, channel, key_text, operation, body)

    async def dispatch(self, scope, channel, key_text, operation, body):
        if self.session.closed.is_set():
            raise DomainError("NOT_READY", "서버가 종료 중입니다.")
        key = (channel, scope["method"], scope["path"], key_text)
        cached = self.cache.claim(key, body)
        if cached is not None:
            # 소비 영수증은 캐시가 아닌 영속 상태를 대조한다.
            if operation not in {"prepareExecution", "consumeProposal"} or cached.status_code >= 400:
                if operation in {"createConversation", "setScope"} and cached.status_code < 300:
                    scope["app"].state.executions.check_cached(json.loads(cached.body))
                if operation in {"proposeResume", "proposeToolTest"} and cached.status_code < 300:
                    response = json.loads(cached.body)
                    current = scope["app"].state.executions.proposal(response["proposal_id"])
                    if current["state"] != "pending_approval":
                        raise DomainError("STALE_SCOPE", "이미 검토했거나 취소된 제안입니다.")
                if operation in {"buildPrompt", "applyReply", "relayResult"} and cached.status_code < 300:
                    scope["app"].state.executions.check_replay(
                        scope["path"].split("/")[-2], json.loads(body), json.loads(cached.body))
                return cached
        events = []

        async def replay():
            return {"type": "http.request", "body": bytes(body), "more_body": False}

        async def collect(message):
            events.append(message)

        try:
            await self.app(scope, replay, collect)
            response = Response(b"".join(m["body"] for m in events[1:]), events[0]["status"])
            response.raw_headers = events[0]["headers"]
        except Exception:
            response = problem(scope, DomainError("NOT_READY", "처리 결과를 확인해 주세요."))
        if cached is None:
            self.cache.complete(key, response)
        return response
