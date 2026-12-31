"""Token usage storage and soft category budgets (operator tooling only).

Does not change extraction accuracy: limits are advisory budgets for monitoring
and planning. Extraction always completes; usage is stored on the job row and
exposed only through dedicated token APIs.
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from app.models.extraction import ElectricalExtractionJob, OpenAITokenLimit

# Engine stages that can consume OpenAI tokens (plus aggregate + cache).
TOKEN_CATEGORIES: dict[str, str] = {
    "vision_extract": "Main page-image takeoff batches",
    "legend_vision": "Focused legend glyph vision pass",
    "symbol_localize": "High-resolution plan tile localization",
    "embeddings": "RAG text-embedding-3-large calls",
    "exact_pdf_cache": "Exact PDF cache hits (no OpenAI calls)",
    "total_per_job": "Soft budget for all stages combined in one job",
}

DEFAULT_TOKEN_LIMITS: dict[str, int] = {
    "vision_extract": 600_000,
    "legend_vision": 120_000,
    "symbol_localize": 900_000,
    "embeddings": 250_000,
    "exact_pdf_cache": 0,
    "total_per_job": 1_500_000,
}


def cache_hit_usage(job_id: str, *, prior_job_id: str) -> dict[str, Any]:
    return {
        "job_id": job_id,
        "api_calls": 0,
        "input_tokens": 0,
        "output_tokens": 0,
        "cached_input_tokens": 0,
        "estimated_cost_usd": 0.0,
        "by_stage": [
            {
                "stage": "exact_pdf_cache",
                "api_calls": 0,
                "input_tokens": 0,
                "output_tokens": 0,
                "cached_input_tokens": 0,
                "estimated_cost_usd": 0.0,
            }
        ],
        "events": [
            {
                "stage": "exact_pdf_cache",
                "model": None,
                "kind": "cache",
                "input_tokens": 0,
                "output_tokens": 0,
                "cached_input_tokens": 0,
                "api_calls": 0,
                "duration_ms": 0.0,
                "page": None,
                "cache_hit": True,
                "necessary": False,
                "estimated_cost_usd": 0.0,
                "note": f"Reused validated JSON from job {prior_job_id}; no OpenAI inference.",
            }
        ],
        "limits_snapshot": None,
        "within_limits": True,
        "limit_warnings": [],
    }


def attach_limit_evaluation(usage: dict[str, Any], limits: list[dict[str, Any]]) -> dict[str, Any]:
    """Annotate a usage summary with soft budget comparisons (never blocks extraction)."""
    payload = dict(usage)
    by_stage = {
        str(item.get("stage")): item
        for item in (usage.get("by_stage") or [])
        if isinstance(item, dict) and item.get("stage")
    }
    warnings: list[str] = []
    snapshot: list[dict[str, Any]] = []
    for limit in limits:
        category = str(limit["category"])
        max_tokens = int(limit["max_tokens"])
        enabled = bool(limit.get("enabled", True))
        if category == "total_per_job":
            used = int(usage.get("input_tokens") or 0) + int(usage.get("output_tokens") or 0)
        else:
            stage = by_stage.get(category) or {}
            used = int(stage.get("input_tokens") or 0) + int(stage.get("output_tokens") or 0)
        over = enabled and max_tokens >= 0 and used > max_tokens
        if over:
            warnings.append(f"{category}: used {used} tokens exceeds soft limit {max_tokens}")
        snapshot.append(
            {
                "category": category,
                "max_tokens": max_tokens,
                "enabled": enabled,
                "tokens_used": used,
                "within_limit": not over,
            }
        )
    payload["limits_snapshot"] = snapshot
    payload["within_limits"] = not warnings
    payload["limit_warnings"] = warnings
    return payload


def _default_limit_rows() -> list[dict[str, Any]]:
    return [
        {
            "category": category,
            "max_tokens": max_tokens,
            "enabled": True,
            "description": TOKEN_CATEGORIES.get(category),
            "updated_at": None,
        }
        for category, max_tokens in DEFAULT_TOKEN_LIMITS.items()
    ]


def ensure_default_limits(db: Session) -> list[OpenAITokenLimit]:
    """Insert missing default categories; leave existing operator edits intact."""
    existing = {row.category: row for row in db.scalars(select(OpenAITokenLimit)).all()}
    changed = False
    for category, max_tokens in DEFAULT_TOKEN_LIMITS.items():
        if category in existing:
            continue
        db.add(
            OpenAITokenLimit(
                category=category,
                max_tokens=max_tokens,
                enabled=True,
                description=TOKEN_CATEGORIES.get(category),
                updated_at=datetime.now(timezone.utc),
            )
        )
        changed = True
    if changed:
        db.commit()
        existing = {row.category: row for row in db.scalars(select(OpenAITokenLimit)).all()}
    return [existing[key] for key in TOKEN_CATEGORIES if key in existing] or list(existing.values())


def list_token_limits(db: Session) -> list[dict[str, Any]]:
    try:
        rows = ensure_default_limits(db)
    except SQLAlchemyError:
        # Migration not applied yet — fall back to in-code defaults without failing extraction.
        return _default_limit_rows()
    return [
        {
            "category": row.category,
            "max_tokens": int(row.max_tokens),
            "enabled": bool(row.enabled),
            "description": row.description or TOKEN_CATEGORIES.get(row.category),
            "updated_at": row.updated_at,
        }
        for row in rows
    ]


def update_token_limits(db: Session, updates: list[dict[str, Any]]) -> list[dict[str, Any]]:
    if not updates:
        raise ValueError("Provide at least one token limit update.")
    ensure_default_limits(db)
    known = set(TOKEN_CATEGORIES)
    for item in updates:
        category = str(item.get("category") or "").strip()
        if category not in known:
            raise ValueError(
                f"Unknown token category {category!r}. Expected one of: {', '.join(sorted(known))}."
            )
        if "max_tokens" not in item and "enabled" not in item and "description" not in item:
            raise ValueError(f"No fields to update for category {category!r}.")
        row = db.get(OpenAITokenLimit, category)
        if row is None:
            row = OpenAITokenLimit(
                category=category,
                max_tokens=int(DEFAULT_TOKEN_LIMITS.get(category, 0)),
                enabled=True,
                description=TOKEN_CATEGORIES.get(category),
            )
            db.add(row)
        if "max_tokens" in item and item["max_tokens"] is not None:
            max_tokens = int(item["max_tokens"])
            if max_tokens < 0:
                raise ValueError("max_tokens must be >= 0.")
            row.max_tokens = max_tokens
        if "enabled" in item and item["enabled"] is not None:
            row.enabled = bool(item["enabled"])
        if "description" in item and item["description"] is not None:
            row.description = str(item["description"]).strip() or row.description
        row.updated_at = datetime.now(timezone.utc)
    db.commit()
    return list_token_limits(db)


def job_token_usage(db: Session, job_id: UUID) -> dict[str, Any]:
    job = db.get(ElectricalExtractionJob, job_id)
    if job is None:
        raise LookupError("Breeze AI could not find that extraction job.")
    usage = job.token_usage if isinstance(job.token_usage, dict) else None
    if usage is None and isinstance(job.result_json, dict):
        # Backward-compatible read if an older run stored usage inside metadata.
        meta = job.result_json.get("processing_metadata")
        if isinstance(meta, dict) and isinstance(meta.get("openai_usage"), dict):
            usage = dict(meta["openai_usage"])
    if usage is None:
        usage = {
            "job_id": str(job.id),
            "api_calls": 0,
            "input_tokens": 0,
            "output_tokens": 0,
            "cached_input_tokens": 0,
            "estimated_cost_usd": 0.0,
            "by_stage": [],
            "events": [],
            "status": job.processing_status,
            "available": False,
            "note": "No token usage recorded for this job yet.",
        }
    else:
        usage = dict(usage)
        usage["available"] = True
    usage["job_id"] = str(job.id)
    usage["status"] = job.processing_status
    usage["filename"] = job.original_filename
    usage["model_name"] = job.model_name
    usage["completed_at"] = job.completed_at.isoformat() if job.completed_at else None
    return usage


def strip_usage_from_result_payload(payload: dict[str, Any]) -> dict[str, Any]:
    """Ensure extraction result JSON never carries openai_usage."""
    cleaned = dict(payload)
    meta = cleaned.get("processing_metadata")
    if isinstance(meta, dict) and "openai_usage" in meta:
        meta = dict(meta)
        meta.pop("openai_usage", None)
        cleaned["processing_metadata"] = meta
    return cleaned
