from uuid import UUID

from fastapi import APIRouter, BackgroundTasks, Depends, File, Form, Query, UploadFile, status
from fastapi.responses import FileResponse
from sqlalchemy.orm import Session

from app.api.errors import raise_bad_request, raise_conflict, raise_dual_http_error, raise_not_found
from app.core.errors import USER_CONFLICT, dual_error_from_message
from app.core.file_storage import save_pdf_upload
from app.db.dependencies import get_db
from app.models.extraction import REVIEW_STATUSES, ElectricalExtractionJob
from app.schemas.extraction import (
    AnnotatedPdfDeleteRequest,
    AnnotatedPdfDeleteResponse,
    AnnotatedPdfItem,
    AnnotatedPdfListResponse,
    ExtractionResponse,
    JobAccepted,
    JobStatusResponse,
    JobTokenUsageResponse,
    KnowledgeFeedbackRequest,
    KnowledgeFeedbackResult,
    KnowledgeReviewItem,
    SymbolCreate,
    SymbolListResponse,
    SymbolRecord,
    SymbolUpdate,
    TokenLimitItem,
    TokenLimitListResponse,
    TokenLimitUpdateRequest,
)
from app.services.annotated_pdf import annotated_pdf_path, delete_annotated_pdfs, list_annotated_pdfs
from app.services.drawing_pipeline import inspect_pdf
from app.services.extraction_jobs import process_extraction_job
from app.services.knowledge_feedback import list_review_items, submit_knowledge_feedback
from app.services.symbol_admin import create_symbol, get_symbol, list_symbols, symbol_image_file, update_symbol
from app.services.enhancement_query import normalize_enhancement_query
from app.services.token_management import (
    TOKEN_CATEGORIES,
    job_token_usage,
    list_token_limits,
    strip_usage_from_result_payload,
    update_token_limits,
)

router = APIRouter(prefix="/electrical", tags=["Electrical extraction"])


@router.get("/knowledge/review", response_model=list[KnowledgeReviewItem])
def knowledge_review(
    status: str = "needs_review",
    limit: int = 50,
    db: Session = Depends(get_db),
) -> list[KnowledgeReviewItem]:
    if status not in REVIEW_STATUSES:
        raise_dual_http_error(
            status.HTTP_400_BAD_REQUEST,
            error_code="breeze_ai_validation_failed",
            error_message="Breeze AI does not support that review status.",
            developer_error_message=f"Unsupported review status: {status!r}",
        )
    return list_review_items(db, status, max(1, min(limit, 100)))


@router.post("/knowledge/feedback", response_model=KnowledgeFeedbackResult, status_code=status.HTTP_201_CREATED)
def knowledge_feedback(payload: KnowledgeFeedbackRequest, db: Session = Depends(get_db)) -> KnowledgeFeedbackResult:
    try:
        row = submit_knowledge_feedback(db, payload)
        db.commit()
    except LookupError as exc:
        db.rollback()
        raise_not_found(exc=exc)
    except ValueError as exc:
        db.rollback()
        raise_bad_request(exc)
    return KnowledgeFeedbackResult(
        feedback_id=str(row.id),
        review_status=row.review_status,
        verification_status=payload.review_status,
        symbol_variant_id=str(row.symbol_variant_id) if row.symbol_variant_id else None,
    )


@router.get("/symbols", response_model=SymbolListResponse)
def symbols_list(
    status: str | None = None,
    category: str | None = None,
    q: str | None = None,
    has_image: bool | None = None,
    limit: int = 50,
    offset: int = 0,
    db: Session = Depends(get_db),
) -> SymbolListResponse:
    try:
        items, total = list_symbols(
            db,
            status=status,
            category=category,
            q=q,
            has_image=has_image,
            limit=limit,
            offset=offset,
        )
    except ValueError as exc:
        raise_bad_request(exc)
    return SymbolListResponse(items=items, total=total, limit=max(1, min(limit, 200)), offset=max(0, offset))


@router.get("/symbols/{symbol_id}", response_model=SymbolRecord)
def symbols_get(symbol_id: UUID, db: Session = Depends(get_db)) -> SymbolRecord:
    try:
        return get_symbol(db, symbol_id)
    except LookupError as exc:
        raise_not_found(exc=exc)


@router.get("/symbols/{symbol_id}/image")
def symbols_image(symbol_id: UUID, db: Session = Depends(get_db)) -> FileResponse:
    try:
        path = symbol_image_file(db, symbol_id)
    except LookupError as exc:
        raise_not_found(exc=exc)
    media = "image/png"
    suffix = path.suffix.lower()
    if suffix == ".svg":
        media = "image/svg+xml"
    elif suffix in {".jpg", ".jpeg"}:
        media = "image/jpeg"
    elif suffix == ".webp":
        media = "image/webp"
    return FileResponse(path, media_type=media, filename=path.name)


@router.post("/symbols", response_model=SymbolRecord, status_code=status.HTTP_201_CREATED)
def symbols_create(
    description: str = Form(...),
    category: str = Form("electrical"),
    symbol_code: str | None = Form(None),
    component_type: str | None = Form(None),
    default_unit: str | None = Form(None),
    verification_status: str = Form("confirmed"),
    notes: str | None = Form(None),
    image: UploadFile | None = File(None),
    db: Session = Depends(get_db),
) -> SymbolRecord:
    payload = SymbolCreate(
        description=description,
        category=category,
        symbol_code=symbol_code,
        component_type=component_type,
        default_unit=default_unit,
        verification_status=verification_status,  # type: ignore[arg-type]
        notes=notes,
    )
    try:
        record = create_symbol(db, payload, image=image)
        db.commit()
        return record
    except ValueError as exc:
        db.rollback()
        raise_bad_request(exc)


@router.patch("/symbols/{symbol_id}", response_model=SymbolRecord)
def symbols_update(
    symbol_id: UUID,
    symbol_code: str | None = Form(None),
    description: str | None = Form(None),
    category: str | None = Form(None),
    component_type: str | None = Form(None),
    default_unit: str | None = Form(None),
    verification_status: str | None = Form(None),
    notes: str | None = Form(None),
    clear_image: bool = Form(False),
    image: UploadFile | None = File(None),
    db: Session = Depends(get_db),
) -> SymbolRecord:
    payload = SymbolUpdate(
        symbol_code=symbol_code,
        description=description,
        category=category,
        component_type=component_type,
        default_unit=default_unit,
        verification_status=verification_status,  # type: ignore[arg-type]
        notes=notes,
        clear_image=clear_image,
    )
    try:
        record = update_symbol(db, symbol_id, payload, image=image)
        db.commit()
        return record
    except LookupError as exc:
        db.rollback()
        raise_not_found(exc=exc)
    except ValueError as exc:
        db.rollback()
        raise_bad_request(exc)


@router.post("/extract", response_model=JobAccepted, status_code=status.HTTP_202_ACCEPTED)
def start_extraction(
    background_tasks: BackgroundTasks,
    file: UploadFile = File(...),
    isGeneratePdf: bool = Form(False),
    forceRefresh: bool = Form(
        False,
        description=(
            "When true, bypass exact PDF cache for this job and run a fresh extraction. "
            "The new result is still stored and can be reused by later uploads."
        ),
    ),
    enhancement_query: str | None = Query(
        default=None,
        description="Optional natural-language request to improve a prior extraction of the same PDF.",
    ),
    db: Session = Depends(get_db),
) -> JobAccepted:
    destination = None
    try:
        storage_key, size, checksum, destination = save_pdf_upload(file)
        inspect_pdf(destination)
    except ValueError as exc:
        if destination is not None:
            destination.unlink(missing_ok=True)
        raise_bad_request(exc)

    query = normalize_enhancement_query(enhancement_query)
    job = ElectricalExtractionJob(
        original_filename=file.filename or "drawing.pdf",
        file_path=storage_key,
        file_hash=checksum,
        file_size=size,
        processing_status="queued",
        enhancement_query=query,
    )
    db.add(job)
    db.commit()
    db.refresh(job)
    background_tasks.add_task(
        process_extraction_job,
        str(job.id),
        bool(isGeneratePdf),
        query,
        bool(forceRefresh),
    )
    return JobAccepted(
        job_id=str(job.id),
        status="queued",
        filename=job.original_filename,
        status_url=f"/api/v1/electrical/extract/{job.id}/status",
        result_url=f"/api/v1/electrical/extract/{job.id}/result",
        enhancement_query=query,
    )


@router.get("/extract/{job_id}/status", response_model=JobStatusResponse)
def extraction_status(job_id: UUID, db: Session = Depends(get_db)) -> JobStatusResponse:
    job = db.get(ElectricalExtractionJob, job_id)
    if job is None:
        raise_not_found("Breeze AI could not find that extraction job.")
    return _status(job)


@router.get("/extract/{job_id}/result", response_model=ExtractionResponse)
def extraction_result(job_id: UUID, db: Session = Depends(get_db)) -> ExtractionResponse:
    job = db.get(ElectricalExtractionJob, job_id)
    if job is None:
        raise_not_found("Breeze AI could not find that extraction job.")
    if job.processing_status != "completed":
        dual = dual_error_from_message(
            error_code=job.error_code or "breeze_ai_conflict",
            error_message=job.error_message or USER_CONFLICT,
            developer_error_message=job.developer_error_message
            or job.error_message
            or f"Job status is {job.processing_status}",
        )
        raise_conflict(
            error_message=dual.error_message,
            developer_error_message=dual.developer_error_message,
            job_id=str(job.id),
            status=job.processing_status,
            error_code=dual.error_code,
        )
    if job.result_json is None:
        raise_conflict(
            error_message=USER_CONFLICT,
            developer_error_message="Extraction completed without result_json.",
            job_id=str(job.id),
            status=job.processing_status,
        )
    # Token usage lives on the job row / token-usage API — never in the takeoff result.
    payload = strip_usage_from_result_payload(dict(job.result_json))
    return ExtractionResponse.model_validate(payload)


@router.get("/extract/{job_id}/token-usage", response_model=JobTokenUsageResponse)
def extraction_token_usage(job_id: UUID, db: Session = Depends(get_db)) -> JobTokenUsageResponse:
    """Return OpenAI token usage for one extraction job (separate from the takeoff result)."""
    try:
        return JobTokenUsageResponse.model_validate(job_token_usage(db, job_id))
    except LookupError as exc:
        raise_not_found(exc=exc)


@router.get("/token-limits", response_model=TokenLimitListResponse)
def token_limits_list(db: Session = Depends(get_db)) -> TokenLimitListResponse:
    """List soft OpenAI token budgets by engine stage (advisory; does not abort extraction)."""
    items = [TokenLimitItem.model_validate(item) for item in list_token_limits(db)]
    return TokenLimitListResponse(items=items, categories=list(TOKEN_CATEGORIES.keys()))


@router.put("/token-limits", response_model=TokenLimitListResponse)
def token_limits_update(
    payload: TokenLimitUpdateRequest,
    db: Session = Depends(get_db),
) -> TokenLimitListResponse:
    """Update one or more stage token limits (category-wise)."""
    try:
        items = [
            TokenLimitItem.model_validate(item)
            for item in update_token_limits(db, [entry.model_dump(exclude_unset=True) for entry in payload.limits])
        ]
    except ValueError as exc:
        raise_bad_request(exc)
    return TokenLimitListResponse(items=items, categories=list(TOKEN_CATEGORIES.keys()))


@router.get("/extract/{job_id}/annotated-pdf", response_model=None)
def extraction_annotated_pdf(
    job_id: UUID, db: Session = Depends(get_db)
) -> FileResponse | JobStatusResponse:
    job = db.get(ElectricalExtractionJob, job_id)
    if job is None:
        raise_not_found("Breeze AI could not find that extraction job.")
    path = annotated_pdf_path(str(job_id), create_dir=False)
    if path.is_file():
        return FileResponse(
            path,
            media_type="application/pdf",
            filename=f"{job.original_filename.rsplit('.', 1)[0]}-annotated.pdf",
        )
    # PDF is written only after a successful extract. Until then (or on failure),
    # return the job status payload instead of an error body.
    return _status(job)


@router.get("/annotated-pdfs", response_model=AnnotatedPdfListResponse)
def annotated_pdfs_list(db: Session = Depends(get_db)) -> AnnotatedPdfListResponse:
    """List every annotated PDF still on disk from ``isGeneratePdf=true`` exports."""
    stored = list_annotated_pdfs()
    job_ids = []
    for item in stored:
        try:
            job_ids.append(UUID(item["job_id"]))
        except ValueError:
            continue
    jobs: dict[str, ElectricalExtractionJob] = {}
    if job_ids:
        for job in db.query(ElectricalExtractionJob).filter(ElectricalExtractionJob.id.in_(job_ids)).all():
            jobs[str(job.id)] = job

    items: list[AnnotatedPdfItem] = []
    for item in stored:
        job = jobs.get(item["job_id"])
        items.append(
            AnnotatedPdfItem(
                job_id=item["job_id"],
                filename=job.original_filename if job is not None else None,
                annotated_pdf_url=item["annotated_pdf_url"],
                size_bytes=item["size_bytes"],
                folder_size_bytes=item["folder_size_bytes"],
                marker_count=item["marker_count"],
                modified_at=item["modified_at"],
                has_markers_json=item["has_markers_json"],
                has_viewer=item["has_viewer"],
                job_status=job.processing_status if job is not None else None,
            )
        )
    return AnnotatedPdfListResponse(
        items=items,
        total=len(items),
        total_size_bytes=sum(item.folder_size_bytes for item in items),
    )


@router.delete("/annotated-pdfs", response_model=AnnotatedPdfDeleteResponse)
def annotated_pdfs_delete(
    payload: AnnotatedPdfDeleteRequest,
    db: Session = Depends(get_db),
) -> AnnotatedPdfDeleteResponse:
    """Delete one or more annotated PDF folders to free disk space."""
    try:
        result = delete_annotated_pdfs(payload.job_ids)
    except ValueError as exc:
        raise_bad_request(exc)

    for job_id in result["deleted"]:
        job = db.get(ElectricalExtractionJob, UUID(job_id))
        if job is None or not isinstance(job.result_json, dict):
            continue
        if job.result_json.get("annotated_pdf_url") is None:
            continue
        updated = dict(job.result_json)
        updated["annotated_pdf_url"] = None
        job.result_json = updated
    db.commit()
    return AnnotatedPdfDeleteResponse.model_validate(result)


def _status(job: ElectricalExtractionJob) -> JobStatusResponse:
    return JobStatusResponse(
        job_id=str(job.id),
        status=job.processing_status,  # type: ignore[arg-type]
        filename=job.original_filename,
        page_count=job.total_pages,
        error_code=job.error_code,
        error_message=job.error_message,
        developer_error_message=job.developer_error_message,
        created_at=job.created_at,
        started_at=job.started_at,
        completed_at=job.completed_at,
        enhancement_query=job.enhancement_query,
        enhancement_status=job.enhancement_status,
        parent_job_id=str(job.parent_job_id) if job.parent_job_id else None,
    )
