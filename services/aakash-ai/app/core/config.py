from typing import Literal

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    app_env: str = "development"
    database_url: str
    openai_api_key: str = ""
    # Default model when OPENAI_VISION_MODEL is unset.
    openai_model: str = "gpt-5.4"
    # Dedicated vision model for page-image takeoff. Prefer the strongest vision-capable model.
    # Empty means fall back to OPENAI_MODEL.
    openai_vision_model: str = ""
    # Focused legend-page pass. Empty means use the effective vision model.
    openai_legend_model: str = ""
    # After each successful job, promote high-confidence local+legend agreements into RAG.
    accuracy_learning_enabled: bool = True
    # On re-upload of the same PDF bytes, refine the new extract against the prior run.
    same_pdf_refinement_enabled: bool = True
    # Exact SHA-256 match returns the prior validated JSON without OpenAI calls.
    exact_pdf_cache_enabled: bool = True
    # Bump when cached JSON is incompatible with the current extractor (see document_cache.PIPELINE_VERSION).
    extraction_pipeline_version: str = "2026.12.02.1"
    openai_max_retries: int = 3
    # Full-page images sent to the model. Electrical sheets are imaged before other pages.
    openai_max_pages: int = 16
    openai_max_text_pages: int = 64
    # Pages per model request. Smaller batches leave room to list devices, quantities, and locations.
    openai_batch_pages: int = 3
    # Longest edge of a page image sent to the model. Full-size sheets at 150 DPI are too large to read reliably.
    openai_image_max_edge: int = 2048
    # high preserves small legend glyphs and sheet annotations for the vision API.
    openai_image_detail: str = "high"
    private_storage_dir: str = ".private_storage"
    # Reuse rasterized pages for identical PDF bytes. Does not change model inputs.
    render_cache_enabled: bool = True
    # 1 GiB. Construction drawing packages are often larger than 200 MB.
    max_upload_bytes: int = 1024 * 1024 * 1024
    max_pdf_pages: int = 2000
    # Retrieval uses saved legends and confirmed corrections. Embeddings are optional.
    rag_enabled: bool = True
    rag_embeddings_enabled: bool = True
    # Larger embeddings improve symbol matching accuracy for RAG; results are SQL-cached.
    rag_embedding_model: str = "text-embedding-3-large"
    rag_max_results: int = 12
    rag_min_score: float = 0.45
    rag_semantic_threshold: float = 0.72
    rag_candidate_limit: int = 400
    rag_embed_batch_size: int = 32
    # Optional OCR for scanned pages with little embedded text (needs Tesseract).
    ocr_enabled: bool = True
    ocr_min_chars: int = 40
    ocr_dpi: int = 150
    # Match legend glyph crops on plan pages when marks have no OCR/text labels.
    visual_symbol_count_enabled: bool = True
    visual_symbol_count_dpi: int = 100
    visual_symbol_max_distance: int = 8
    # Cap work so a misclassified notes sheet cannot spend hours sliding crops.
    visual_symbol_max_templates: int = 40
    visual_symbol_max_seconds_per_page: float = 45.0
    # Optional annotated takeoff PDF (POST extract isGeneratePdf=true). Root-relative /output by default.
    annotated_pdf_output_dir: str = "output"
    annotated_pdf_max_markers_per_page: int = 300
    annotated_pdf_max_markers_total: int = 5000
    # Components with a stated confidence below this are handled by extraction_low_confidence_action
    # and never stamped. A component without a stated confidence is kept for review, not dropped.
    extraction_min_confidence: float = 0.8
    # "drop" removes low-confidence components from the JSON; "flag" keeps them as needs_review.
    extraction_low_confidence_action: Literal["drop", "flag"] = "drop"
    # Max stamp box size as a fraction of min(page width, height) — keeps marks small on plans.
    annotated_pdf_max_box_frac: float = 0.018
    # Only placements at or above this position confidence are stamped.
    annotated_pdf_min_position_confidence: float = 0.7
    # "numbered": small numbered circle per instance, number = component index entry, one color per type.
    # "type_color": outlined box, one stable color per component type.
    # "circle": yellow circle with red outline.
    annotated_pdf_marker_style: Literal["numbered", "type_color", "circle"] = "numbered"
    # Text on the marker chip (type_color/circle styles): component_id, symbol, or none.
    annotated_pdf_label: Literal["component_id", "symbol", "none"] = "component_id"
    # Append component index page(s) after the original pages (originals are never replaced).
    annotated_pdf_index_page: bool = True
    # Extraction-stage placement checks (see app/services/placement_validation.py).
    placement_min_ink_ratio: float = 0.04
    placement_max_box_frac: float = 0.05
    # High-resolution tile pass that locates individual symbols on plan pages.
    symbol_localization_enabled: bool = True
    # Minimum grid per page; the grid grows so a tile spans at most tile_points (capped per page).
    symbol_localization_grid: int = 2
    symbol_localization_tile_points: float = 260.0
    symbol_localization_max_tiles_per_page: int = 9
    symbol_localization_overlap: float = 0.12
    symbol_localization_max_pages: int = 6
    symbol_localization_concurrency: int = 6
    # Slightly looser ink gate for small power-device glyphs (receptacles).
    receptacle_min_ink_ratio: float = 0.025

    model_config = SettingsConfigDict(
        env_file=".env",
        extra="ignore",
    )

    @property
    def effective_vision_model(self) -> str:
        """Model used for electrical page-image extraction."""
        return (self.openai_vision_model or self.openai_model or "gpt-5.4").strip()

    @property
    def effective_legend_model(self) -> str:
        """Model used for focused legend glyph capture."""
        return (self.openai_legend_model or self.effective_vision_model).strip()


settings = Settings()
