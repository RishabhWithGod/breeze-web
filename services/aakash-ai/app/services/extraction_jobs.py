"""Create extraction jobs and run them outside the upload request."""

from __future__ import annotations

import logging
from datetime import datetime, timezone
from uuid import UUID

from app.core.config import settings
from app.core.errors import dual_error_from_exception
from app.core.file_storage import resolve_storage_path, storage_root
from app.db.session import SessionLocal
from app.models.extraction import ElectricalExtractionJob
from app.schemas.extraction import ExtractionResponse
from app.services.accuracy_learner import learn_from_extraction
from app.services.annotated_pdf import (
    AnnotationNotGenerated,
    annotated_pdf_download_url,
    generate_annotated_pdf,
)
from app.services.document_cache import (
    build_cached_response,
    cache_fingerprint,
    find_exact_cached_job,
    find_in_flight_same_pdf,
    pdf_page_count,
    stamp_fresh_metadata,
    wait_for_in_flight_completion,
)
from app.services.electrical_pipeline import build_default_pipeline
from app.services.embeddings import build_embedder
from app.services.enhancement_query import normalize_enhancement_query
from app.services.extraction_persistence import persist_extraction_details
from app.services.knowledge_store import SqlKnowledgeStore
from app.services.openai_usage import track_job_usage
from app.services.placement_validation import revalidate_response
from app.services.response_finalizer import finalize_response
from app.services.same_pdf_refinement import load_prior_same_pdf_result, refine_with_prior_same_pdf
from app.services.targeted_enhancement import enhance_prior_extraction
from app.services.token_management import (
    attach_limit_evaluation,
    cache_hit_usage,
    list_token_limits,
    strip_usage_from_result_payload,
)

logger = logging.getLogger(__name__)


def process_extraction_job(
    job_id: str,
    generate_pdf: bool = False,
    enhancement_query: str | None = None,
    force_refresh: bool = False,
) -> None:
    db = SessionLocal()
    try:
        job = db.get(ElectricalExtractionJob, UUID(job_id))
        if job is None or job.processing_status in {"completed", "failed"}:
            return
        query = normalize_enhancement_query(enhancement_query or job.enhancement_query)
        if query and not job.enhancement_query:
            job.enhancement_query = query
        job.processing_status = "processing"
        job.started_at = datetime.now(timezone.utc)
        db.commit()

        pdf_path = resolve_storage_path(job.file_path)
        page_count = pdf_page_count(pdf_path)
        fingerprint = cache_fingerprint(
            file_hash=job.file_hash,
            file_size=job.file_size,
            page_count=page_count,
        )

        # Exact-match: reuse or targeted enhance from the prior validated JSON.
        # force_refresh skips reuse for this job only; the new result can cache afterward.
        cached_job = None
        if not force_refresh:
            cached_job = find_exact_cached_job(
                db,
                file_hash=job.file_hash,
                file_size=job.file_size,
                page_count=page_count,
                exclude_job_id=job.id,
            )
        if (
            not force_refresh
            and cached_job is None
            and find_in_flight_same_pdf(
                db, file_hash=job.file_hash, file_size=job.file_size, exclude_job_id=job.id
            )
        ):
            cached_job = wait_for_in_flight_completion(
                db,
                file_hash=job.file_hash,
                file_size=job.file_size,
                page_count=page_count,
                exclude_job_id=job.id,
            )
        if force_refresh:
            logger.info("Force refresh for job %s: skipping exact PDF cache lookup.", job_id)
        if cached_job is not None and isinstance(cached_job.result_json, dict):
            try:
                prior = ExtractionResponse.model_validate(cached_job.result_json)
                if query:
                    with track_job_usage(job_id) as usage:
                        outcome = enhance_prior_extraction(
                            pdf_path=pdf_path,
                            prior=prior,
                            job_id=job_id,
                            enhancement_query=query,
                            filename=job.original_filename,
                        )
                        response = stamp_fresh_metadata(
                            outcome.response,
                            fingerprint=fingerprint,
                            cache_hit=False,
                        )
                        usage_payload = attach_limit_evaluation(usage.summary(), list_token_limits(db))
                    _persist_completed(
                        db,
                        job_id,
                        response,
                        pdf_path=pdf_path,
                        generate_pdf=generate_pdf,
                        token_usage=usage_payload,
                        parent_job_id=cached_job.id,
                        enhancement_query=query,
                        enhancement_status=outcome.status,
                        enhancement_metadata=outcome.metadata(),
                    )
                    logger.info(
                        "Enhancement job %s from prior %s query=%r status=%s ai_used=%s",
                        job_id,
                        cached_job.id,
                        query,
                        outcome.status,
                        outcome.ai_used,
                    )
                    return

                response = build_cached_response(
                    job_id=job_id,
                    filename=job.original_filename,
                    prior=prior,
                    prior_job_id=str(cached_job.id),
                    fingerprint=fingerprint,
                )
                usage_payload = attach_limit_evaluation(
                    cache_hit_usage(job_id, prior_job_id=str(cached_job.id)),
                    list_token_limits(db),
                )
                _persist_completed(
                    db,
                    job_id,
                    response,
                    pdf_path=pdf_path,
                    generate_pdf=generate_pdf,
                    token_usage=usage_payload,
                    parent_job_id=cached_job.id,
                    enhancement_status="no_enhancement_needed",
                    enhancement_metadata={
                        "cache_hit": True,
                        "cached_from_job_id": str(cached_job.id),
                        "enhancement_query": None,
                        "ai_used": False,
                    },
                )
                logger.info(
                    "Exact PDF cache hit for %s from prior %s (hash=%s); skipped OpenAI extraction.",
                    job_id,
                    cached_job.id,
                    job.file_hash[:12],
                )
                return
            except Exception as exc:
                logger.warning(
                    "Exact PDF cache/enhancement soft-failed for %s (%s): %s; running full extract.",
                    job_id,
                    type(exc).__name__,
                    exc,
                )

        output_dir = storage_root() / "processed" / job_id
        pipeline = build_default_pipeline()
        with track_job_usage(job_id) as usage:
            try:
                outcome = pipeline.run(
                    pdf_path=pdf_path,
                    output_dir=output_dir,
                    job_id=job_id,
                    filename=job.original_filename,
                    knowledge=SqlKnowledgeStore(db, embedder=build_embedder()),
                    enhancement_query=query,
                )
            except Exception as exc:
                db.rollback()
                failed = db.get(ElectricalExtractionJob, UUID(job_id))
                if failed is None:
                    return
                dual = dual_error_from_exception(exc, default_code="extraction_failed")
                failed.processing_status = "failed"
                failed.error_code = dual.error_code
                failed.error_message = dual.error_message
                failed.developer_error_message = dual.developer_error_message
                failed.completed_at = datetime.now(timezone.utc)
                db.commit()
                logger.warning(
                    "Extraction job %s failed: %s | %s",
                    job_id,
                    dual.error_code,
                    dual.developer_error_message,
                )
                return

            job = db.get(ElectricalExtractionJob, UUID(job_id))
            if job is None:
                return
            response = outcome.response
            # force_refresh must not re-merge the bypassed prior result back in.
            if not force_refresh:
                try:
                    prior, prior_job_id = load_prior_same_pdf_result(
                        db,
                        file_hash=job.file_hash,
                        exclude_job_id=job.id,
                    )
                    response, refine_notes = refine_with_prior_same_pdf(
                        response,
                        prior,
                        prior_job_id=prior_job_id,
                    )
                    if refine_notes:
                        logger.info(
                            "Same-PDF refinement applied for %s using prior %s (%s change(s))",
                            job_id,
                            prior_job_id,
                            len(refine_notes),
                        )
                        response = revalidate_response(
                            pdf_path,
                            response,
                            min_ink_ratio=settings.placement_min_ink_ratio,
                            max_box_frac=settings.placement_max_box_frac,
                        )
                        response, _ = finalize_response(
                            response,
                            min_confidence=float(settings.extraction_min_confidence),
                            low_confidence_action=settings.extraction_low_confidence_action,
                        )
                except Exception as exc:
                    logger.warning(
                        "Same-PDF refinement soft-failed for %s (%s): %s",
                        job_id,
                        type(exc).__name__,
                        exc,
                    )
                    response = outcome.response

            response = stamp_fresh_metadata(
                response,
                fingerprint=fingerprint,
                cache_hit=False,
            )
            usage_payload = attach_limit_evaluation(usage.summary(), list_token_limits(db))

        _persist_completed(
            db,
            job_id,
            response,
            pdf_path=pdf_path,
            generate_pdf=generate_pdf,
            token_usage=usage_payload,
            enhancement_query=query,
            enhancement_status=(
                "query_guided_extraction"
                if query
                else None
            ),
            enhancement_metadata=(
                {
                    "enhancement_query": query,
                    "mode": "initial_full_extraction",
                    "full_coverage": True,
                    "ai_used": True,
                }
                if query
                else None
            ),
        )
    finally:
        db.close()


def _persist_completed(
    db,
    job_id: str,
    response: ExtractionResponse,
    *,
    pdf_path,
    generate_pdf: bool,
    token_usage: dict | None = None,
    parent_job_id: UUID | None = None,
    enhancement_query: str | None = None,
    enhancement_status: str | None = None,
    enhancement_metadata: dict | None = None,
) -> None:
    job = db.get(ElectricalExtractionJob, UUID(job_id))
    if job is None:
        return
    payload = strip_usage_from_result_payload(response.model_dump(mode="json"))
    meta = response.processing_metadata
    job.result_json = payload
    if token_usage is not None:
        job.token_usage = token_usage
    if parent_job_id is not None:
        job.parent_job_id = parent_job_id
    if enhancement_query is not None:
        job.enhancement_query = enhancement_query
    if enhancement_status is not None:
        job.enhancement_status = enhancement_status
    if enhancement_metadata is not None:
        job.enhancement_metadata = enhancement_metadata
    job.legend_found = meta.legend_found
    job.historical_knowledge_used = meta.historical_knowledge_used
    job.total_pages = response.document.total_pages
    job.model_name = meta.model
    job.processing_status = "completed"
    job.completed_at = datetime.now(timezone.utc)
    job.error_code = None
    job.error_message = None
    job.developer_error_message = None
    db.commit()
    try:
        persist_extraction_details(db, job, response)
        db.commit()
    except Exception as exc:
        db.rollback()
        logger.warning(
            "Extraction detail persistence soft-failed for %s (%s): %s",
            job_id,
            type(exc).__name__,
            exc,
        )
    try:
        report = learn_from_extraction(db, response)
        if report.promoted or report.notes:
            job = db.get(ElectricalExtractionJob, UUID(job_id))
            if job is not None and isinstance(job.result_json, dict):
                updated = strip_usage_from_result_payload(dict(job.result_json))
                metadata = dict(updated.get("processing_metadata") or {})
                metadata["auto_learned_symbols"] = report.promoted
                updated["processing_metadata"] = metadata
                assumptions = list(updated.get("assumptions_and_limitations") or [])
                if report.promoted:
                    assumptions.append(
                        f"Auto-learned {report.promoted} symbol(s) from this drawing for future takeoffs."
                    )
                updated["assumptions_and_limitations"] = assumptions
                job.result_json = updated
                job.historical_knowledge_used = bool(
                    metadata.get("historical_knowledge_used") or report.promoted
                )
            db.commit()
    except Exception as exc:
        db.rollback()
        logger.warning(
            "Accuracy learning soft-failed for %s (%s): %s",
            job_id,
            type(exc).__name__,
            exc,
        )

    if generate_pdf:
        try:
            job = db.get(ElectricalExtractionJob, UUID(job_id))
            if job is None or not isinstance(job.result_json, dict):
                return
            latest = ExtractionResponse.model_validate(job.result_json)
            updated = dict(job.result_json)
            try:
                generate_annotated_pdf(source_pdf=pdf_path, response=latest, job_id=job_id)
                updated["annotated_pdf_url"] = annotated_pdf_download_url(job_id)
            except AnnotationNotGenerated as not_generated:
                updated["annotated_pdf_url"] = None
                updated["assumptions_and_limitations"] = list(
                    updated.get("assumptions_and_limitations") or []
                ) + [not_generated.reason]
                logger.info("Annotated PDF not generated for %s: %s", job_id, not_generated.reason)
            job.result_json = updated
            db.commit()
        except Exception as exc:
            db.rollback()
            logger.warning(
                "Annotated PDF soft-failed for %s (%s): %s",
                job_id,
                type(exc).__name__,
                exc,
            )
