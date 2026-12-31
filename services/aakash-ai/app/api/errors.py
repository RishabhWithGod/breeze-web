"""HTTP helpers that always return dual Breeze AI / developer error payloads."""

from __future__ import annotations

from typing import Any

from fastapi import HTTPException, status

from app.core.errors import (
    USER_CONFLICT,
    USER_NOT_FOUND,
    USER_SYSTEM_FAILURE,
    USER_VALIDATION_FAILURE,
    DualError,
    dual_error_from_exception,
    dual_error_from_message,
)


def raise_dual_http_error(
    status_code: int,
    *,
    exc: BaseException | None = None,
    error_code: str | None = None,
    error_message: str | None = None,
    developer_error_message: str | None = None,
    **extra: Any,
) -> None:
    if exc is not None:
        dual = dual_error_from_exception(exc, default_code=error_code)
        if error_message:
            dual = DualError(
                error_code=dual.error_code,
                error_message=error_message,
                developer_error_message=dual.developer_error_message,
            )
    elif error_message:
        dual = dual_error_from_message(
            error_code=error_code or "breeze_ai_system_failed",
            error_message=error_message,
            developer_error_message=developer_error_message,
        )
    else:
        dual = dual_error_from_message(
            error_code=error_code or "breeze_ai_system_failed",
            error_message=USER_SYSTEM_FAILURE,
            developer_error_message=developer_error_message or USER_SYSTEM_FAILURE,
        )
    raise HTTPException(status_code=status_code, detail=dual.as_detail(**extra)) from exc


def raise_not_found(message: str = USER_NOT_FOUND, *, exc: BaseException | None = None) -> None:
    raise_dual_http_error(
        status.HTTP_404_NOT_FOUND,
        exc=exc,
        error_code="breeze_ai_not_found",
        error_message=message,
        developer_error_message=str(exc) if exc else message,
    )


def raise_bad_request(exc: BaseException) -> None:
    raise_dual_http_error(
        status.HTTP_400_BAD_REQUEST,
        exc=exc,
        error_code="breeze_ai_validation_failed",
        error_message=USER_VALIDATION_FAILURE,
    )


def raise_conflict(
    *,
    error_code: str = "breeze_ai_conflict",
    error_message: str = USER_CONFLICT,
    developer_error_message: str | None = None,
    **extra: Any,
) -> None:
    raise_dual_http_error(
        status.HTTP_409_CONFLICT,
        error_code=error_code,
        error_message=error_message,
        developer_error_message=developer_error_message or error_message,
        **extra,
    )
