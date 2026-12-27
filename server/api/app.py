"""연산 선언과 런타임 검사를 한 곳에서 결합한다."""
from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from starlette.routing import compile_path

from server import VERSION
from server.api.boundary import ErrorResponse, LocalBoundary, PREFIX, Session, problem
from server.api.tree import router
from server.api.harness import router as harness_router
from server.api.profiling import router as profiling_router
from server.api.data import router as data_router
from server.api.documents import router as documents_router
from server.api.execution import router as execution_router
from server.storage.files import Storage
from server.storage.execution import ExecutionService
from server.domain.errors import DomainError


def create_app(db, session: Session, extra=None):
    api = FastAPI(title="ArkFlow", version=VERSION, docs_url=None, redoc_url=None,
                  openapi_url=None, redirect_slashes=False)
    api.state.db = db
    if db is not None:
        store = api.state.storage = Storage(db)
        service = api.state.executions = ExecutionService(store, db)
        api.state.project_in_use = store.in_use
        api.state.revoke_project = service.revoke
        service.recover()
        store.diagnostic("startup")
    routes = []
    modules = [router, data_router, execution_router, documents_router, profiling_router, harness_router]
    if extra is not None:
        modules.append(extra)
    for route in (entry for module in modules for entry in module.routes):
        boundary = route.openapi_extra["x-boundary"]
        if boundary not in ("W", "N", "B"):
            raise ValueError("알 수 없는 권한 경계입니다.")
        regex, _, _ = compile_path(PREFIX + route.path)
        routes.append((regex, route.methods, boundary, bool(route.dependant.query_params),
                       bool(route.dependant.body_params), route.operation_id))
    for module in modules:
        api.include_router(module, prefix=PREFIX, responses={
            code: {"model": ErrorResponse} for code in (400, 401, 403, 404, 409, 410, 413, 422, 503, 507)
        })
    api.add_middleware(LocalBoundary, session=session, routes=routes)

    @api.exception_handler(RequestValidationError)
    async def invalid(request: Request, exc: RequestValidationError):
        return problem(request.scope, DomainError("VALIDATION_ERROR", "요청 형식과 필수 항목을 확인해 주세요."))

    @api.exception_handler(DomainError)
    async def domain_failure(request: Request, exc: DomainError):
        return problem(request.scope, exc)

    @api.exception_handler(Exception)
    async def internal(request: Request, exc: Exception):
        return problem(request.scope, DomainError("NOT_READY", "작업공간 상태를 확인해 주세요."))

    return api
