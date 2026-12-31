import copy
import logging

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.openapi.utils import get_openapi
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from app.api.v1.electrical import router as electrical_router
from app.core.errors import (
    USER_SYSTEM_FAILURE,
    USER_VALIDATION_FAILURE,
    dual_error_from_exception,
    dual_error_from_message,
)

logger = logging.getLogger(__name__)

app = FastAPI(
    title="Breeze AI Electrical Extraction API",
    description=(
        "Upload an electrical or construction drawing PDF and receive structured JSON "
        "for electrical components, quantities, lengths, and positions."
    ),
    version="0.2.0",
)


def _dual_http_response(status_code: int, detail: object) -> JSONResponse:
    if isinstance(detail, dict) and {"error_message", "developer_error_message"} <= set(detail):
        return JSONResponse(status_code=status_code, content={"detail": detail})
    if isinstance(detail, dict):
        message = str(detail.get("error_message") or detail.get("message") or detail)
        developer = str(detail.get("developer_error_message") or detail)
        dual = dual_error_from_message(
            error_code=str(detail.get("error_code") or "breeze_ai_system_failed"),
            error_message=message if status_code < 500 else USER_SYSTEM_FAILURE,
            developer_error_message=developer,
        )
        payload = dual.as_detail(**{key: value for key, value in detail.items() if key not in dual.as_detail()})
        return JSONResponse(status_code=status_code, content={"detail": payload})
    text = str(detail)
    dual = dual_error_from_message(
        error_code="breeze_ai_validation_failed" if status_code < 500 else "breeze_ai_system_failed",
        error_message=USER_VALIDATION_FAILURE if status_code == 422 else text,
        developer_error_message=text,
    )
    if status_code >= 500:
        dual = dual_error_from_message(
            error_code="breeze_ai_system_failed",
            error_message=USER_SYSTEM_FAILURE,
            developer_error_message=text,
        )
    return JSONResponse(status_code=status_code, content={"detail": dual.as_detail()})


@app.exception_handler(StarletteHTTPException)
async def http_exception_handler(_request: Request, exc: StarletteHTTPException) -> JSONResponse:
    return _dual_http_response(exc.status_code, exc.detail)


@app.exception_handler(RequestValidationError)
async def validation_exception_handler(_request: Request, exc: RequestValidationError) -> JSONResponse:
    dual = dual_error_from_message(
        error_code="breeze_ai_validation_failed",
        error_message=USER_VALIDATION_FAILURE,
        developer_error_message=str(exc.errors()),
    )
    return JSONResponse(status_code=422, content={"detail": dual.as_detail()})


@app.exception_handler(Exception)
async def unhandled_exception_handler(_request: Request, exc: Exception) -> JSONResponse:
    dual = dual_error_from_exception(exc, default_code="system_error")
    logger.exception("Unhandled Breeze AI API failure: %s", dual.developer_error_message)
    return JSONResponse(status_code=500, content={"detail": dual.as_detail()})


@app.get("/", tags=["System"])
def root():
    return {
        "message": "Breeze AI electrical extraction service is running",
        "docs": "/docs",
    }


@app.get("/health", tags=["System"])
def health_check():
    return {
        "status": "healthy",
        "service": "breeze-ai-electrical-extraction",
    }


app.include_router(electrical_router, prefix="/api/v1")


def _schema_refs(node: object) -> set[str]:
    found: set[str] = set()
    if isinstance(node, dict):
        ref = node.get("$ref")
        if isinstance(ref, str) and ref.startswith("#/components/schemas/"):
            found.add(ref.rsplit("/", 1)[-1])
        for value in node.values():
            found.update(_schema_refs(value))
    elif isinstance(node, list):
        for value in node:
            found.update(_schema_refs(value))
    return found


def _inline_nested_schemas(node: object, components: dict, keep: set[str], stack: tuple[str, ...] = ()) -> object:
    """Keep endpoint models as named schemas and expand the pieces they contain."""
    if isinstance(node, list):
        return [_inline_nested_schemas(item, components, keep, stack) for item in node]
    if not isinstance(node, dict):
        return node
    ref = node.get("$ref")
    if isinstance(ref, str) and ref.startswith("#/components/schemas/"):
        name = ref.rsplit("/", 1)[-1]
        if name not in keep and name in components and name not in stack:
            merged = _inline_nested_schemas(copy.deepcopy(components[name]), components, keep, stack + (name,))
            extras = {
                key: _inline_nested_schemas(value, components, keep, stack)
                for key, value in node.items()
                if key != "$ref"
            }
            if not extras:
                return merged
            if isinstance(merged, dict):
                return {**merged, **extras}
            return {"allOf": [merged, extras]}
    return {key: _inline_nested_schemas(value, components, keep, stack) for key, value in node.items()}


def _openapi() -> dict:
    if app.openapi_schema:
        return app.openapi_schema
    schema = get_openapi(
        title=app.title,
        version=app.version,
        description=app.description,
        routes=app.routes,
    )
    components = schema.get("components", {}).get("schemas", {})
    keep = _schema_refs(schema.get("paths", {}))
    schema["paths"] = _inline_nested_schemas(schema.get("paths", {}), components, keep)
    schema.setdefault("components", {})["schemas"] = {
        name: _inline_nested_schemas(body, components, keep)
        for name, body in components.items()
        if name in keep
    }
    app.openapi_schema = schema
    return schema


app.openapi = _openapi
