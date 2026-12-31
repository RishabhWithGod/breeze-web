"""Exact PDF identity lookup and safe extraction-result reuse.

SHA-256 of the uploaded bytes is the primary key. File size and page count are
verified as well. Filename is never used for matching. A result is reused only
when the stored pipeline/schema versions are compatible.
"""

from __future__ import annotations

import logging
from copy import deepcopy
from datetime import datetime, timezone
from typing import Any
from uuid import UUID

import fitz
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import settings
from app.models.extraction import ElectricalExtractionJob
from app.schemas.extraction import ExtractionResponse

logger = logging.getLogger(__name__)

# Bump when extraction logic/prompts/settings change in ways that alter results.
# Day 18–19 accuracy fixes + Phase 5 BOQ guards invalidate prior cached JSON.
PIPELINE_VERSION = "2026.12.02.1"
SCHEMA_VERSION = "extraction_response.v1"


def pdf_page_count(pdf_path) -> int | None:
    try:
        document = fitz.open(pdf_path)
        try:
            return int(document.page_count)
        finally:
            document.close()
    except Exception:
        return None


def cache_fingerprint(
    *,
    file_hash: str,
    file_size: int,
    page_count: int | None,
) -> dict[str, Any]:
    return {
        "file_hash": file_hash,
        "file_size": int(file_size),
        "page_count": page_count,
        "pipeline_version": settings.extraction_pipeline_version or PIPELINE_VERSION,
        "schema_version": SCHEMA_VERSION,
        "vision_model": settings.effective_vision_model,
        "embedding_model": settings.rag_embedding_model if settings.rag_embeddings_enabled else None,
    }


def _meta(raw: dict[str, Any]) -> dict[str, Any]:
    meta = raw.get("processing_metadata")
    return meta if isinstance(meta, dict) else {}


def result_is_cacheable(raw: dict[str, Any] | None) -> bool:
    if not isinstance(raw, dict):
        return False
    if raw.get("status") not in {None, "completed"}:
        return False
    if not isinstance(raw.get("document"), dict):
        return False
    if not isinstance(raw.get("components"), list):
        return False
    meta = _meta(raw)
    # Explicitly invalidated or incomplete prior runs are skipped.
    if meta.get("cache_invalid"):
        return False
    return True


def versions_compatible(raw: dict[str, Any], *, file_size: int, page_count: int | None) -> bool:
    """True only when the prior result was produced by the current extraction fingerprint.

    Missing ``pipeline_version`` is intentionally incompatible so pre-versioning
    (or pre-accuracy-fix) cache rows are never served as current results.
    """
    meta = _meta(raw)
    expected_pipeline = settings.extraction_pipeline_version or PIPELINE_VERSION
    stored_pipeline = meta.get("pipeline_version") or meta.get("extraction_pipeline_version")
    if not stored_pipeline or stored_pipeline != expected_pipeline:
        return False
    stored_schema = meta.get("schema_version")
    if not stored_schema or stored_schema != SCHEMA_VERSION:
        return False
    document = raw.get("document") if isinstance(raw.get("document"), dict) else {}
    stored_pages = document.get("total_pages")
    if page_count is not None and stored_pages is not None and int(stored_pages) != int(page_count):
        return False
    fingerprint = meta.get("document_fingerprint")
    if isinstance(fingerprint, dict):
        if fingerprint.get("file_size") is not None and int(fingerprint["file_size"]) != int(file_size):
            return False
        if (
            page_count is not None
            and fingerprint.get("page_count") is not None
            and int(fingerprint["page_count"]) != int(page_count)
        ):
            return False
        expected_vision = settings.effective_vision_model
        stored_vision = fingerprint.get("vision_model")
        if stored_vision and expected_vision and stored_vision != expected_vision:
            return False
        if settings.rag_embeddings_enabled:
            expected_embed = settings.rag_embedding_model
            stored_embed = fingerprint.get("embedding_model")
            if stored_embed and expected_embed and stored_embed != expected_embed:
                return False
    return True


def find_exact_cached_job(
    db: Session,
    *,
    file_hash: str,
    file_size: int,
    page_count: int | None,
    exclude_job_id: str | UUID | None = None,
) -> ElectricalExtractionJob | None:
    """Return the newest compatible completed job for the same PDF bytes."""
    if not settings.exact_pdf_cache_enabled or not file_hash:
        return None
    try:
        exclude = UUID(str(exclude_job_id)) if exclude_job_id is not None else None
    except (TypeError, ValueError):
        exclude = None
    query = (
        select(ElectricalExtractionJob)
        .where(
            ElectricalExtractionJob.file_hash == file_hash,
            ElectricalExtractionJob.file_size == int(file_size),
            ElectricalExtractionJob.processing_status == "completed",
            ElectricalExtractionJob.result_json.is_not(None),
        )
        .order_by(ElectricalExtractionJob.completed_at.desc(), ElectricalExtractionJob.created_at.desc())
        .limit(10)
    )
    for row in db.scalars(query):
        if exclude is not None and row.id == exclude:
            continue
        raw = row.result_json
        if not result_is_cacheable(raw):
            continue
        if page_count is not None and row.total_pages is not None and int(row.total_pages) != int(page_count):
            continue
        if not versions_compatible(raw, file_size=file_size, page_count=page_count):
            continue
        try:
            ExtractionResponse.model_validate(raw)
        except Exception:
            continue
        return row
    return None


def find_in_flight_same_pdf(
    db: Session,
    *,
    file_hash: str,
    file_size: int,
    exclude_job_id: str | UUID | None = None,
) -> ElectricalExtractionJob | None:
    """Another job already extracting the same bytes (concurrency guard)."""
    if not settings.exact_pdf_cache_enabled or not file_hash:
        return None
    try:
        exclude = UUID(str(exclude_job_id)) if exclude_job_id is not None else None
    except (TypeError, ValueError):
        exclude = None
    query = (
        select(ElectricalExtractionJob)
        .where(
            ElectricalExtractionJob.file_hash == file_hash,
            ElectricalExtractionJob.file_size == int(file_size),
            ElectricalExtractionJob.processing_status == "processing",
        )
        .order_by(ElectricalExtractionJob.started_at.desc())
        .limit(5)
    )
    for row in db.scalars(query):
        if exclude is not None and row.id == exclude:
            continue
        return row
    return None


def build_cached_response(
    *,
    job_id: str,
    filename: str,
    prior: ExtractionResponse,
    prior_job_id: str,
    fingerprint: dict[str, Any],
) -> ExtractionResponse:
    """Clone a prior validated result for a new job id without OpenAI calls."""
    payload = deepcopy(prior.model_dump(mode="json"))
    payload["job_id"] = job_id
    payload["status"] = "completed"
    document = dict(payload.get("document") or {})
    document["filename"] = filename
    payload["document"] = document
    meta = dict(payload.get("processing_metadata") or {})
    meta["cache_hit"] = True
    meta["cached_from_job_id"] = prior_job_id
    meta["pipeline_version"] = fingerprint["pipeline_version"]
    meta["schema_version"] = fingerprint["schema_version"]
    meta["document_fingerprint"] = fingerprint
    meta.pop("openai_usage", None)
    # Cache hits are not enhancements; clear any prior enhancement lineage from the clone.
    meta["enhancement_query"] = None
    meta["enhancement_status"] = "no_enhancement_needed"
    meta["enhancement_categories"] = []
    meta["enhancement_ai_used"] = False
    meta["enhancement_changed_fields"] = []
    meta["parent_job_id"] = prior_job_id
    # Fresh annotation URL must be regenerated for this job when requested.
    payload["annotated_pdf_url"] = None
    payload["processing_metadata"] = meta
    assumptions = list(payload.get("assumptions_and_limitations") or [])
    note = (
        f"Exact PDF cache hit: reused validated extraction from job {prior_job_id} "
        f"(SHA-256 match; filename ignored)."
    )
    if note not in assumptions:
        assumptions.append(note)
    payload["assumptions_and_limitations"] = assumptions
    return ExtractionResponse.model_validate(payload)


def stamp_fresh_metadata(
    response: ExtractionResponse,
    *,
    fingerprint: dict[str, Any],
    cache_hit: bool = False,
) -> ExtractionResponse:
    payload = response.model_dump(mode="json")
    meta = dict(payload.get("processing_metadata") or {})
    meta["pipeline_version"] = fingerprint["pipeline_version"]
    meta["schema_version"] = fingerprint["schema_version"]
    meta["document_fingerprint"] = fingerprint
    meta["cache_hit"] = cache_hit
    meta.pop("openai_usage", None)
    payload["processing_metadata"] = meta
    return ExtractionResponse.model_validate(payload)


def wait_for_in_flight_completion(
    db: Session,
    *,
    file_hash: str,
    file_size: int,
    page_count: int | None,
    exclude_job_id: str | UUID,
    timeout_seconds: float = 120.0,
    poll_seconds: float = 2.0,
) -> ElectricalExtractionJob | None:
    """If another worker is extracting the same PDF, wait briefly for its result."""
    import time

    deadline = time.perf_counter() + max(0.0, timeout_seconds)
    while time.perf_counter() < deadline:
        cached = find_exact_cached_job(
            db,
            file_hash=file_hash,
            file_size=file_size,
            page_count=page_count,
            exclude_job_id=exclude_job_id,
        )
        if cached is not None:
            return cached
        inflight = find_in_flight_same_pdf(
            db,
            file_hash=file_hash,
            file_size=file_size,
            exclude_job_id=exclude_job_id,
        )
        if inflight is None:
            return None
        db.expire_all()
        time.sleep(max(0.2, poll_seconds))
    return find_exact_cached_job(
        db,
        file_hash=file_hash,
        file_size=file_size,
        page_count=page_count,
        exclude_job_id=exclude_job_id,
    )
