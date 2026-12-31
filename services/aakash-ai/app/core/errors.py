"""Dual API errors: user-facing Breeze AI messages + exact developer diagnostics.

User-visible text never names third-party model providers.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any

_PROVIDER_PATTERN = re.compile(
    r"\b("
    r"open[\s\-]?ai|chatgpt|gpt-?\d+(?:\.\d+)?(?:[a-z0-9_.-]+)?|"
    r"claude|anthropic|gemini|ollama|langchain"
    r")\b",
    re.IGNORECASE,
)
_API_KEY_PATTERN = re.compile(r"\b(api[_-]?key|sk-[A-Za-z0-9_\-]{8,})\b", re.IGNORECASE)

USER_SYSTEM_FAILURE = (
    "Breeze AI could not complete this request because of a temporary system problem. Please try again."
)
USER_PROCESSING_FAILURE = (
    "Breeze AI could not process this drawing right now. Please try again later or contact support."
)
USER_NOT_CONFIGURED = (
    "Breeze AI is not fully configured for drawing analysis. Please contact your administrator."
)
USER_VALIDATION_FAILURE = (
    "Breeze AI could not use this file. Check that it is a valid drawing PDF and try again."
)
USER_NOT_FOUND = "The requested Breeze AI resource was not found."
USER_CONFLICT = "Breeze AI cannot return this result yet. Check the job status and try again."


@dataclass(frozen=True)
class DualError:
    error_code: str
    error_message: str
    developer_error_message: str

    def as_detail(self, **extra: Any) -> dict[str, Any]:
        payload = {
            "error_code": self.error_code,
            "error_message": self.error_message,
            "developer_error_message": self.developer_error_message,
        }
        payload.update(extra)
        return payload


def sanitize_user_text(text: str | None, *, fallback: str = USER_SYSTEM_FAILURE) -> str:
    """Normalize text for end users: no provider names, keys, or raw stack noise."""
    raw = " ".join((text or "").split()).strip()
    if not raw:
        return fallback
    cleaned = _PROVIDER_PATTERN.sub("Breeze AI", raw)
    cleaned = _API_KEY_PATTERN.sub("[redacted]", cleaned)
    cleaned = re.sub(r"\s{2,}", " ", cleaned).strip()
    if not cleaned or _PROVIDER_PATTERN.search(cleaned):
        return fallback
    # Prefer a Breeze AI framing when the sentence still looks provider-centric.
    if cleaned.lower().startswith("the model ") or cleaned.lower().startswith("model "):
        cleaned = "Breeze AI " + cleaned.split(" ", 1)[-1]
    if "breeze ai" not in cleaned.casefold() and cleaned == raw:
        # Keep clear product messages; otherwise wrap generic failures.
        if not cleaned.endswith("."):
            cleaned = f"{cleaned}."
        return cleaned
    if not cleaned.endswith("."):
        cleaned = f"{cleaned}."
    return cleaned


def developer_text(exc: BaseException | str | None, *, limit: int = 4000) -> str:
    """Exact failure text for developers (may include provider names)."""
    if exc is None:
        return "Unknown error."
    if isinstance(exc, str):
        message = exc.strip() or "Unknown error."
        return message[:limit]
    parts: list[str] = [f"{type(exc).__name__}: {exc}"]
    cause = exc.__cause__ or exc.__context__
    depth = 0
    while cause is not None and depth < 5:
        parts.append(f"caused by {type(cause).__name__}: {cause}")
        cause = cause.__cause__ or cause.__context__
        depth += 1
    code = getattr(exc, "code", None)
    if code:
        parts.insert(0, f"code={code}")
    message = " | ".join(parts)
    return message[:limit]


def _public_code(code: str | None) -> str:
    mapping = {
        "openai_not_configured": "breeze_ai_not_configured",
        "openai_request_failed": "breeze_ai_processing_failed",
        "extraction_failed": "breeze_ai_processing_failed",
        "validation_failed": "breeze_ai_validation_failed",
        "database_error": "breeze_ai_system_failed",
        "system_error": "breeze_ai_system_failed",
    }
    if not code:
        return "breeze_ai_system_failed"
    return mapping.get(code, code if code.startswith("breeze_ai_") else f"breeze_ai_{code}")


def dual_error_from_exception(exc: BaseException, *, default_code: str | None = None) -> DualError:
    """Build user + developer error payloads from any exception."""
    raw_code = getattr(exc, "code", None) or default_code
    name = type(exc).__name__
    text = str(exc)
    lower = f"{name} {text}".casefold()

    if isinstance(exc, LookupError) or "not found" in lower:
        user = USER_NOT_FOUND
        code = "breeze_ai_not_found"
    elif raw_code in {"openai_not_configured"} or "not configured" in lower or "api_key" in lower:
        user = USER_NOT_CONFIGURED
        code = "breeze_ai_not_configured"
    elif raw_code in {"validation_failed"} or name in {"ValueError", "ExtractionValidationError"}:
        user = sanitize_user_text(text, fallback=USER_VALIDATION_FAILURE)
        if "openai" in text.casefold() or "model" in text.casefold():
            user = USER_VALIDATION_FAILURE
        code = "breeze_ai_validation_failed"
    elif any(
        token in lower
        for token in (
            "rate limit",
            "quota",
            "billing",
            "subscription",
            "insufficient_quota",
            "401",
            "403",
            "429",
            "openai",
            "timeout",
            "connection",
        )
    ) or raw_code in {"openai_request_failed", "extraction_failed"}:
        user = USER_PROCESSING_FAILURE
        code = "breeze_ai_processing_failed"
    elif any(token in lower for token in ("sqlalchemy", "psycopg", "database", "operationalerror", "integrityerror")):
        user = USER_SYSTEM_FAILURE
        code = "breeze_ai_system_failed"
    else:
        user = USER_SYSTEM_FAILURE
        code = _public_code(raw_code)

    return DualError(
        error_code=code,
        error_message=sanitize_user_text(user, fallback=USER_SYSTEM_FAILURE),
        developer_error_message=developer_text(exc),
    )


def dual_error_from_message(
    *,
    error_code: str,
    error_message: str,
    developer_error_message: str | None = None,
) -> DualError:
    return DualError(
        error_code=_public_code(error_code),
        error_message=sanitize_user_text(error_message, fallback=USER_SYSTEM_FAILURE),
        developer_error_message=(developer_error_message or error_message).strip()[:4000],
    )
