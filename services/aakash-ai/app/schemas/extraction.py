"""Structured electrical extraction response models."""

from datetime import datetime
from typing import Any, Literal
from uuid import UUID

from pydantic import BaseModel, Field

MeasurementMethod = Literal["extracted", "calculated", "estimated", "unknown"]
CoordinateSystem = Literal["normalized_page"]


class Quantity(BaseModel):
    value: float | None = None
    unit: str | None = None
    method: MeasurementMethod = "unknown"
    detail: str | None = None
    note: str | None = None


class Coordinates(BaseModel):
    x: float | None = None
    y: float | None = None
    coordinate_system: CoordinateSystem | None = "normalized_page"


class BoundingBox(BaseModel):
    x: float
    y: float
    width: float
    height: float
    coordinate_system: CoordinateSystem = "normalized_page"


class SourceRef(BaseModel):
    page: int | None = None
    sheet_number: str | None = None
    reference: str | None = None


class Placement(BaseModel):
    page: int
    sheet_number: str | None = None
    drawing_name: str | None = None
    floor: str | None = None
    room: str | None = None
    coordinates: Coordinates | None = None
    bounding_box: BoundingBox | None = None
    position_confidence: float | None = None
    scale: str | None = None
    # How the position was confirmed: printed_label, legend_glyph_match,
    # snapped_to_printed_label, vision_ink_verified or vision_unverified.
    evidence: str | None = None


class RoutePoint(BaseModel):
    page: int | None = None
    x: float | None = None
    y: float | None = None
    coordinate_system: CoordinateSystem | None = "normalized_page"


class Component(BaseModel):
    component_id: str
    name: str
    category: str
    type: str | None = None
    symbol: str | None = None
    specifications: dict[str, Any] = Field(default_factory=dict)
    manufacturer: str | None = None
    model: str | None = None
    quantity: Quantity
    associated_circuit: str | None = None
    associated_panel: str | None = None
    placement: list[Placement] = Field(default_factory=list)
    source: SourceRef
    sources: list[SourceRef] = Field(default_factory=list)
    confidence: float | None = None
    review_status: Literal["pending", "confirmed", "rejected", "needs_review"] = "pending"


class CableRun(BaseModel):
    cable_id: str
    name: str
    category: str = "wiring"
    type: str | None = None
    symbol: str | None = None
    specifications: dict[str, Any] = Field(default_factory=dict)
    quantity: Quantity | None = None
    length: Quantity
    associated_circuit: str | None = None
    associated_panel: str | None = None
    route: list[RoutePoint] = Field(default_factory=list)
    source: SourceRef
    confidence: float | None = None
    review_status: Literal["pending", "confirmed", "rejected", "needs_review"] = "pending"


class UnidentifiedSymbol(BaseModel):
    page: int | None = None
    sheet_number: str | None = None
    description: str | None = None
    coordinates: Coordinates | None = None
    reason: str | None = None
    confidence: float | None = None


class LegendSymbol(BaseModel):
    symbol: str | None = None
    description: str
    category: str
    component_type: str | None = None
    specifications: dict[str, Any] = Field(default_factory=dict)
    page: int
    sheet_number: str | None = None
    bounding_box: BoundingBox | None = None
    confidence: float | None = None
    # Filled by the layout legend extractor before DB storage.
    image_path: str | None = None
    svg_path: str | None = None


class ExtractionLegendSymbol(BaseModel):
    """Legend row included in the extraction result for the uploaded PDF."""

    symbol: str | None = None
    description: str
    category: str
    component_type: str | None = None
    specifications: dict[str, Any] = Field(default_factory=dict)
    page: int
    sheet_number: str | None = None
    bounding_box: BoundingBox | None = None
    confidence: float | None = None
    observation_id: str | None = None
    symbol_variant_id: str | None = None
    verification_status: str | None = None
    has_image: bool = False
    image_url: str | None = None


class DocumentInfo(BaseModel):
    filename: str
    total_pages: int
    electrical_pages: list[int] = Field(default_factory=list)


class BuildingInfo(BaseModel):
    name: str | None = None
    floors: list[str] = Field(default_factory=list)


class Board(BaseModel):
    board_id: str
    name: str
    kind: str = "panelboard"
    page: int | None = None
    sheet_number: str | None = None
    circuit_numbers: list[str] = Field(default_factory=list)


class Circuit(BaseModel):
    circuit_id: str
    circuit_number: str
    board_name: str | None = None
    description: str | None = None
    breaker: str | None = None
    wire: str | None = None
    page: int | None = None
    sheet_number: str | None = None


class BillOfQuantityItem(BaseModel):
    item_id: str
    description: str
    category: str
    quantity: Quantity
    source: SourceRef
    unit_rate: float | None = None
    rate_unit: str | None = None


class EstimateSummary(BaseModel):
    currency: str | None = None
    total: float | None = None
    note: str | None = None


class ElectricalSummary(BaseModel):
    total_component_types: int = 0
    total_components: float | None = None
    total_cable_types: int = 0
    total_boards: int = 0
    total_circuits: int = 0
    total_boq_items: int = 0


class PageClassificationOut(BaseModel):
    page: int
    relevance: Literal["electrical", "non_electrical", "uncertain"]
    confidence: float
    legend_hint: bool = False
    page_type: str | None = None
    # Clockwise degrees that turn sideways sheet content upright (0 when it already reads upright).
    content_rotation: int | None = None


class ProcessingMetadata(BaseModel):
    legend_found: bool = False
    historical_knowledge_used: bool = False
    model: str | None = None
    pages_sent_to_model: list[int] = Field(default_factory=list)
    pages_with_images: list[int] = Field(default_factory=list)
    page_classifications: list[PageClassificationOut] = Field(default_factory=list)
    rag_status: Literal["disabled", "used", "lexical_only", "failed", "partial"] = "disabled"
    retrieved_knowledge_count: int = 0
    embedding_cache_hits: int = 0
    embedding_cache_misses: int = 0
    local_pages_read: list[int] = Field(default_factory=list)
    local_symbol_counts: int = 0
    local_measured_cables: int = 0
    unit_rates_found: int = 0
    auto_learned_symbols: int = 0
    same_pdf_prior_job_id: str | None = None
    same_pdf_refinements: int = 0
    # Exact document cache / cost instrumentation (optional; Laravel ignores unknown keys).
    pipeline_version: str | None = None
    schema_version: str | None = None
    cache_hit: bool = False
    cached_from_job_id: str | None = None
    document_fingerprint: dict[str, Any] | None = None
    # openai_usage is intentionally NOT on the extraction result; see JobTokenUsageResponse.
    # Smart enhancement (optional; Laravel ignores unknown keys).
    enhancement_query: str | None = None
    enhancement_status: str | None = None
    enhancement_categories: list[str] = Field(default_factory=list)
    enhancement_ai_used: bool = False
    enhancement_changed_fields: list[str] = Field(default_factory=list)
    parent_job_id: str | None = None


class ExtractionResponse(BaseModel):
    job_id: str
    status: Literal["completed"] = "completed"
    document: DocumentInfo
    building: BuildingInfo
    electrical_summary: ElectricalSummary
    components: list[Component] = Field(default_factory=list)
    # Items shown only on legend/schedule/notes pages; reference data, not installed counts.
    schedule_records: list[Component] = Field(default_factory=list)
    cables_and_wires: list[CableRun] = Field(default_factory=list)
    boards: list[Board] = Field(default_factory=list)
    circuits: list[Circuit] = Field(default_factory=list)
    bill_of_quantities: list[BillOfQuantityItem] = Field(default_factory=list)
    estimate: EstimateSummary = Field(default_factory=EstimateSummary)
    legend_symbols: list[ExtractionLegendSymbol] = Field(default_factory=list)
    unidentified_symbols: list[UnidentifiedSymbol] = Field(default_factory=list)
    assumptions_and_limitations: list[str] = Field(default_factory=list)
    processing_metadata: ProcessingMetadata
    # Present when the upload set isGeneratePdf=true and annotation succeeded.
    annotated_pdf_url: str | None = None


class JobAccepted(BaseModel):
    job_id: str
    status: Literal["queued"] = "queued"
    filename: str
    status_url: str
    result_url: str
    # Optional enhancement echo (ignored by clients that do not use it).
    enhancement_query: str | None = None
    parent_job_id: str | None = None


class JobStatusResponse(BaseModel):
    job_id: str
    status: Literal["queued", "processing", "completed", "failed"]
    filename: str
    page_count: int | None = None
    error_code: str | None = None
    # User-facing: Breeze AI only (never names third-party model providers).
    error_message: str | None = None
    # Developer-facing: exact failure text for inspection.
    developer_error_message: str | None = None
    created_at: datetime
    started_at: datetime | None = None
    completed_at: datetime | None = None
    # Smart enhancement lineage (optional; Laravel ignores unknown keys).
    enhancement_query: str | None = None
    enhancement_status: str | None = None
    parent_job_id: str | None = None


class KnowledgeFeedbackRequest(BaseModel):
    symbol_variant_id: UUID | None = None
    legend_observation_id: UUID | None = None
    review_status: Literal["confirmed", "rejected", "needs_review"]
    verified_symbol: str | None = None
    verified_description: str | None = None
    verified_category: str | None = None
    verified_component_type: str | None = None
    review_notes: str | None = None


class KnowledgeFeedbackResult(BaseModel):
    feedback_id: str
    review_status: str
    verification_status: str
    symbol_variant_id: str | None = None


class KnowledgeReviewItem(BaseModel):
    observation_id: str
    document_id: str
    symbol_variant_id: str | None = None
    page_number: int
    original_label: str
    detected_description: str | None = None
    detected_category: str | None = None
    is_electrical: bool
    verification_status: str


class SymbolCreate(BaseModel):
    symbol_code: str | None = None
    description: str
    category: str = "electrical"
    component_type: str | None = None
    default_unit: str | None = None
    verification_status: Literal["confirmed", "legend_extracted", "pending", "needs_review"] = "confirmed"
    notes: str | None = None


class SymbolUpdate(BaseModel):
    symbol_code: str | None = None
    description: str | None = None
    category: str | None = None
    component_type: str | None = None
    default_unit: str | None = None
    verification_status: Literal["confirmed", "legend_extracted", "pending", "needs_review", "rejected"] | None = None
    notes: str | None = None
    clear_image: bool = False


class SymbolRecord(BaseModel):
    id: str
    concept_id: str
    symbol_code: str | None = None
    description: str
    legend_label: str
    category: str
    component_type: str
    default_unit: str | None = None
    verification_status: str
    trusted: bool
    has_image: bool
    image_url: str | None = None
    image_available: bool = False
    source_document_id: str | None = None
    source_page_number: int | None = None
    source_sheet_number: str | None = None
    recognition_confidence: float | None = None
    notes: str | None = None
    created_at: datetime
    updated_at: datetime


class SymbolListResponse(BaseModel):
    items: list[SymbolRecord]
    total: int
    limit: int
    offset: int


class AnnotatedPdfItem(BaseModel):
    job_id: str
    filename: str | None = None
    annotated_pdf_url: str
    size_bytes: int
    folder_size_bytes: int
    marker_count: int | None = None
    modified_at: datetime
    has_markers_json: bool = False
    has_viewer: bool = False
    job_status: str | None = None


class AnnotatedPdfListResponse(BaseModel):
    items: list[AnnotatedPdfItem]
    total: int
    total_size_bytes: int


class AnnotatedPdfDeleteRequest(BaseModel):
    job_ids: list[str] = Field(..., min_length=1, description="One or more extraction job ids")


class AnnotatedPdfDeleteResponse(BaseModel):
    deleted: list[str]
    missing: list[str]
    freed_bytes: int
    requested: int


class TokenLimitItem(BaseModel):
    category: str
    max_tokens: int = Field(..., ge=0)
    enabled: bool = True
    description: str | None = None
    updated_at: datetime | None = None


class TokenLimitUpdateItem(BaseModel):
    category: str
    max_tokens: int | None = Field(default=None, ge=0)
    enabled: bool | None = None
    description: str | None = None


class TokenLimitUpdateRequest(BaseModel):
    limits: list[TokenLimitUpdateItem] = Field(..., min_length=1)


class TokenLimitListResponse(BaseModel):
    items: list[TokenLimitItem]
    categories: list[str]


class JobTokenUsageResponse(BaseModel):
    job_id: str
    status: str
    filename: str | None = None
    model_name: str | None = None
    completed_at: str | None = None
    available: bool = True
    api_calls: int = 0
    input_tokens: int = 0
    output_tokens: int = 0
    cached_input_tokens: int = 0
    estimated_cost_usd: float = 0.0
    by_stage: list[dict[str, Any]] = Field(default_factory=list)
    events: list[dict[str, Any]] = Field(default_factory=list)
    limits_snapshot: list[dict[str, Any]] | None = None
    within_limits: bool | None = None
    limit_warnings: list[str] = Field(default_factory=list)
    note: str | None = None
