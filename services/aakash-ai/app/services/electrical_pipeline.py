"""Turn a drawing PDF into a validated electrical extraction result."""

from __future__ import annotations

import ast
import logging
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Protocol

from app.core.config import settings
from app.core.errors import sanitize_user_text
from app.schemas.extraction import (
    BuildingInfo,
    DocumentInfo,
    ExtractionResponse,
    PageClassificationOut,
    ProcessingMetadata,
)
from app.services.drawing_pipeline import process_pdf, render_pdf_pages
from app.schemas.extraction import LegendSymbol
from app.services.knowledge_store import KnowledgeStore, extraction_legend_symbol
from app.services.normalize import (
    coerce_cables,
    coerce_components,
    coerce_legend,
    coerce_unidentified,
    dedupe_cables,
    dedupe_components,
    summarize,
)
from app.services.legend_extractor import extract_legend_entries, legend_page_numbers, merge_legend_sources
from app.services.page_classifier import (
    PageClassification,
    classify_page,
    is_reference_page_type,
    normalize_page_type,
    reconcile_page_type,
)
from app.services.placement_locator import locate_component_placements
from app.services.placement_validation import validate_placements
from app.services.response_finalizer import finalize_response
from app.services.symbol_localizer import apply_detections, localize_symbols, recount_located_quantities
from app.services.rag import RetrievalReport, build_retrieval_query
from app.services.takeoff_reader import (
    apply_takeoff,
    assign_board_and_circuit_ids,
    build_bill_of_quantities,
    reconcile_vision_with_local,
    safe_read_drawing_takeoff,
    schedules_from_model,
)

logger = logging.getLogger(__name__)


class VisionExtractor(Protocol):
    model: str

    def extract(
        self,
        *,
        pages: list[dict[str, Any]],
        knowledge: list[dict[str, Any]],
        enhancement_query: str | None = None,
    ) -> dict[str, Any]: ...


@dataclass
class PipelineOutcome:
    response: ExtractionResponse
    legend_symbols: list[Any] = field(default_factory=list)


def _extract_with_guidance(
    extractor: VisionExtractor,
    *,
    pages: list[dict[str, Any]],
    knowledge: list[dict[str, Any]],
    enhancement_query: str | None,
) -> dict[str, Any]:
    """Call extract with optional guidance; tolerate older fakes without the kwarg."""
    try:
        return extractor.extract(
            pages=pages,
            knowledge=knowledge,
            enhancement_query=enhancement_query,
        )
    except TypeError:
        return extractor.extract(pages=pages, knowledge=knowledge)


class ElectricalPipeline:
    def __init__(
        self,
        extractor: VisionExtractor,
        *,
        max_pages: int | None = None,
        max_text_pages: int | None = None,
        batch_pages: int | None = None,
        rag_enabled: bool | None = None,
    ) -> None:
        self.extractor = extractor
        self.max_pages = settings.openai_max_pages if max_pages is None else max_pages
        self.max_text_pages = settings.openai_max_text_pages if max_text_pages is None else max_text_pages
        self.batch_pages = max(1, settings.openai_batch_pages if batch_pages is None else batch_pages)
        self.rag_enabled = settings.rag_enabled if rag_enabled is None else rag_enabled

    def run(
        self,
        *,
        pdf_path: Path,
        output_dir: Path,
        job_id: str,
        filename: str,
        knowledge: KnowledgeStore,
        enhancement_query: str | None = None,
    ) -> PipelineOutcome:
        drawing = process_pdf(
            pdf_path,
            output_dir,
            render_page_numbers=set(),
            max_pdf_bytes=settings.max_upload_bytes,
            max_pages=settings.max_pdf_pages,
        )
        classifications = [classify_page(page.page_number, page.text) for page in drawing.pages]
        selected = [item for item in classifications if _needs_model(item)]
        limitations = list(drawing.warnings)
        if pdf_path.stat().st_size > 200 * 1024 * 1024:
            limitations.append(
                "This drawing package is larger than 200 MB. Every page is classified from its text, "
                "and images are rendered only for the pages sent to the model."
            )
        if any(item.relevance == "uncertain" and "little_or_no_embedded_text" in item.reasons for item in classifications):
            limitations.append("One or more pages have little or no embedded text and need visual analysis.")

        model_name = None
        pages_sent: list[int] = []
        pages_with_images: list[int] = []
        raw: dict[str, Any] = {}
        legend_symbols = []
        # Vector legend rows depend only on the PDF, so read them first and give them to the model.
        legend_pages = legend_page_numbers(classifications, drawing.pages)
        layout_legend = extract_legend_entries(pdf_path, legend_pages, output_dir / "symbols")
        legend_context = _legend_context(layout_legend)
        report = _retrieve_knowledge(
            knowledge,
            drawing.pages,
            classifications,
            enabled=self.rag_enabled and bool(selected),
        )
        retrieved = report.records
        if report.status == "failed":
            limitations.append(
                "Historical knowledge could not be retrieved. This drawing was extracted without it."
            )
        elif report.status == "partial":
            limitations.append(
                "Symbol embeddings were unavailable, so only text matches from earlier drawings were used."
            )

        if not selected:
            limitations.append("No electrical pages were identified in this PDF.")
        else:
            ranked = sorted(selected, key=_image_priority)
            image_pages = {item.page_number for item in ranked[: self.max_pages]}
            chosen = _pages_for_model(selected, image_pages, self.max_text_pages)
            electrical_without_image = [
                item.page_number
                for item in selected
                if item.relevance == "electrical" and item.page_number not in image_pages
            ]
            if electrical_without_image:
                limitations.append(
                    f"Images were reserved for electrical sheets. {len(electrical_without_image)} "
                    "electrical sheets were read from text only."
                )
            if len(chosen) < len(selected):
                limitations.append(
                    f"Model input was limited to {len(chosen)} of {len(selected)} electrical or uncertain pages. "
                    "Pages that were not sent to the model are still read locally for symbol counts, "
                    "panel schedules, wire sizes, and lengths."
                )
            rendered = render_pdf_pages(
                pdf_path,
                output_dir,
                image_pages,
                max_edge_pixels=settings.openai_image_max_edge,
            )
            page_by_number = {page.page_number: page for page in drawing.pages}
            model_pages = []
            for item in sorted(chosen, key=lambda entry: entry.page_number):
                page = page_by_number[item.page_number]
                image_path = rendered.get(item.page_number)
                model_pages.append(
                    {
                        "page_number": item.page_number,
                        "text": page.text,
                        "relevance": item.relevance,
                        "page_type": item.page_type,
                        "image_path": image_path,
                        "include_image": image_path is not None,
                        "drawing_legend": legend_context,
                        # Guidance for initial extraction — does not narrow coverage.
                        "enhancement_query": enhancement_query,
                        "enhancement_mode": "initial",
                    }
                )
            pages_sent = [item["page_number"] for item in model_pages]
            pages_with_images = [item["page_number"] for item in model_pages if item["include_image"]]
            ordered = sorted(model_pages, key=lambda item: item["page_number"])
            parts = [
                _extract_with_guidance(
                    self.extractor,
                    pages=ordered[start : start + self.batch_pages],
                    knowledge=retrieved,
                    enhancement_query=enhancement_query,
                )
                for start in range(0, len(ordered), self.batch_pages)
            ]
            raw = _merge_model_results(parts)
            if len(parts) > 1:
                limitations.append(
                    f"Electrical sheets were read in {len(parts)} focused requests "
                    "so devices, quantities, and page locations could be extracted."
                )
            model_name = getattr(self.extractor, "model", None)

        components, component_notes = coerce_components(_model_list(raw, "components", "electrical_components", "devices"))
        cables, cable_notes = coerce_cables(_model_list(raw, "cables_and_wires", "cables", "wires"))
        components, component_dupes = dedupe_components(components)
        components = locate_component_placements(pdf_path, components)
        cables, cable_dupes = dedupe_cables(cables)
        model_legend = coerce_legend(_model_list(raw, "legend_symbols", "legend"))
        page_types = _final_page_types(classifications, raw.get("page_types"))
        rotations = _content_rotations(raw.get("page_types"))
        vision_pages = _pages_for_legend_vision(
            classifications,
            legend_pages,
            selected,
            model_legend,
            layout_count=len(layout_legend),
        )
        vision_legend: list[Any] = []
        if vision_pages and len(layout_legend) < 2:
            vision_legend = _vision_legend_fallback(self.extractor, pdf_path, vision_pages, output_dir / "symbols")
            if vision_legend:
                # Screenshot/scanned legends have no text layer; trust vision crops over empty layout.
                layout_legend = vision_legend if not layout_legend else merge_legend_sources(layout_legend, vision_legend)
                limitations.append(
                    "Legend symbols were captured with a focused Breeze AI vision pass because the page is a "
                    "scan/screenshot or vector layout alone was incomplete."
                )
        # Detected in THIS PDF only: layout/vision crops. Do not invent rows from model text alone.
        # Model legend may seed vision pages and may supply boxes when no layout rows exist yet.
        detected_legend = layout_legend
        if not detected_legend and model_legend and _legend_detection_signal(legend_pages, classifications, model_legend):
            detected_legend = [item for item in model_legend if item.bounding_box is not None]
        legend_symbols = detected_legend
        unidentified = coerce_unidentified(_model_list(raw, "unidentified_symbols"))
        # Job result + shared DB catalog both use only symbols detected in this drawing.
        # Catalog write failures must not drop the takeoff JSON for this job.
        result_legend: list[Any] = [
            extraction_legend_symbol(symbol) if isinstance(symbol, LegendSymbol) else symbol
            for symbol in legend_symbols
        ]
        if legend_symbols:
            try:
                stored = knowledge.remember_legend(
                    job_id=job_id,
                    filename=filename,
                    symbols=legend_symbols,
                    pdf_path=pdf_path,
                    crop_dir=output_dir / "symbols",
                )
                if stored:
                    result_legend = stored
                else:
                    limitations.append(
                        "Legend-like rows were proposed, but none could be stored from this drawing."
                    )
                if stored and (layout_legend or vision_legend):
                    limitations.append(
                        f"Captured {len(stored)} legend symbol(s) from this drawing "
                        "(vector layout and/or Breeze AI vision with glyph-column crops)."
                    )
            except Exception as exc:
                logger.warning(
                    "Legend catalog soft-failed for job %s (%s): %s",
                    job_id,
                    type(exc).__name__,
                    exc,
                )
                limitations.append(
                    "Legend symbols were kept in the takeoff JSON, but catalog storage soft-failed."
                )

        electrical_pages = _electrical_pages(classifications, raw.get("electrical_pages"), selected)
        building = _building(raw.get("building"), components)
        assumptions = _strings(raw.get("assumptions_and_limitations"))
        assumptions.extend(component_notes + cable_notes + component_dupes + cable_dupes + limitations)
        if _legend_page_exists(classifications) and not legend_symbols and selected:
            assumptions.append("A legend-like page was found, but no symbol definitions were extracted from it.")
        if retrieved and not legend_symbols:
            assumptions.append(
                "No electrical legend was extracted. Symbols from earlier drawings were hints, not definitions for this drawing."
            )
        elif retrieved and legend_symbols:
            assumptions.append("The legend in this drawing takes priority over historical symbols.")

        scan_pages = {item.page_number for item in selected}
        local = safe_read_drawing_takeoff(
            pdf_path,
            page_numbers=scan_pages,
            legend_symbols=legend_symbols,
            legend_pages=set(legend_pages),
            reference_pages={page for page, kind in page_types.items() if is_reference_page_type(kind)},
        )
        try:
            components, cables, local_notes = apply_takeoff(components, cables, local)
        except Exception as exc:
            local_notes = [
                f"Local takeoff merge was skipped because of an unexpected error ({type(exc).__name__})."
            ]
        try:
            model_boards, model_circuits = schedules_from_model(raw)
            boards, circuits = assign_board_and_circuit_ids(
                model_boards + local.boards,
                model_circuits + local.circuits,
            )
        except Exception as exc:
            boards, circuits = [], []
            local_notes = list(local_notes) + [
                f"Board and circuit lists were skipped because of an unexpected error ({type(exc).__name__})."
            ]
        try:
            components, cables, reconcile_notes = reconcile_vision_with_local(
                components, cables, boards, circuits
            )
            local_notes = list(local_notes) + reconcile_notes
        except Exception as exc:
            local_notes = list(local_notes) + [
                f"Vision/local reconciliation was skipped ({type(exc).__name__})."
            ]
        locator = getattr(self.extractor, "locate_symbols", None)
        if settings.symbol_localization_enabled and callable(locator) and selected:
            try:
                detections, located = localize_symbols(
                    pdf_path,
                    locator=locator,
                    page_types=page_types,
                    content_rotations=rotations,
                    components=components,
                    legend=_legend_context(legend_symbols),
                    output_dir=output_dir / "tiles",
                    grid=settings.symbol_localization_grid,
                    overlap=settings.symbol_localization_overlap,
                    max_pages=settings.symbol_localization_max_pages,
                    max_edge_pixels=settings.openai_image_max_edge,
                    concurrency=settings.symbol_localization_concurrency,
                    tile_points=settings.symbol_localization_tile_points,
                    max_tiles_per_page=settings.symbol_localization_max_tiles_per_page,
                )
                components, tile_unidentified = apply_detections(
                    components,
                    detections,
                    located,
                    min_confidence=float(settings.extraction_min_confidence),
                )
                unidentified = list(unidentified) + tile_unidentified
                local_notes = list(local_notes) + located.notes()
            except Exception as exc:
                logger.warning("Symbol localization soft-failed (%s): %s", type(exc).__name__, exc)
                local_notes = list(local_notes) + [
                    f"High-resolution symbol localization was skipped ({type(exc).__name__})."
                ]
        try:
            components, placement_stats = validate_placements(
                pdf_path,
                components,
                page_types,
                min_ink_ratio=settings.placement_min_ink_ratio,
                max_box_frac=settings.placement_max_box_frac,
            )
            components = recount_located_quantities(components)
            from app.services.quantity_placement import reconcile_quantity_placements

            components, qty_stats = reconcile_quantity_placements(components, page_types=page_types)
            local_notes = list(local_notes) + placement_stats.notes() + qty_stats.notes()
        except Exception as exc:
            logger.warning("Placement validation soft-failed (%s): %s", type(exc).__name__, exc)
            local_notes = list(local_notes) + [
                f"Placement checks were skipped because of an unexpected error ({type(exc).__name__})."
            ]
        try:
            bill, estimate = build_bill_of_quantities(components, cables, local.unit_rates)
        except Exception as exc:
            from app.schemas.extraction import EstimateSummary

            bill, estimate = [], EstimateSummary(
                note=f"Bill of quantities was skipped because of an unexpected error ({type(exc).__name__})."
            )
        summary, summary_notes = summarize(components, cables, boards, circuits, bill)
        assumptions.extend(summary_notes + local_notes)
        skipped_by_model = sorted(scan_pages.difference(pages_sent))
        if skipped_by_model and local.pages_read:
            assumptions.append(
                "Local reading covered electrical pages the model did not receive: "
                + ", ".join(str(page) for page in skipped_by_model)
                + "."
            )
        if enhancement_query:
            assumptions.append(
                "Caller guidance applied during full extraction (does not replace drawing evidence): "
                f"{enhancement_query}"
            )

        response = ExtractionResponse(
            job_id=job_id,
            status="completed",
            document=DocumentInfo(
                filename=filename,
                total_pages=drawing.page_count,
                electrical_pages=electrical_pages,
            ),
            building=building,
            electrical_summary=summary,
            components=components,
            cables_and_wires=cables,
            boards=boards,
            circuits=circuits,
            bill_of_quantities=bill,
            estimate=estimate,
            legend_symbols=result_legend,
            unidentified_symbols=unidentified,
            assumptions_and_limitations=[sanitize_user_text(note) for note in _unique(assumptions)],
            processing_metadata=ProcessingMetadata(
                legend_found=bool(result_legend),
                historical_knowledge_used=bool(retrieved) and bool(selected),
                model=model_name,
                pages_sent_to_model=pages_sent,
                pages_with_images=pages_with_images,
                rag_status=report.status,  # type: ignore[arg-type]
                retrieved_knowledge_count=len(retrieved),
                embedding_cache_hits=report.cache_hits,
                embedding_cache_misses=report.cache_misses,
                local_pages_read=sorted(local.pages_read),
                local_symbol_counts=sum(int(item.quantity.value or 0) for item in local.components),
                local_measured_cables=sum(
                    1 for item in local.cables if item.length.method in {"extracted", "calculated"} and item.length.value is not None
                ),
                unit_rates_found=len(local.unit_rates),
                page_classifications=[
                    PageClassificationOut(
                        page=item.page_number,
                        relevance=item.relevance,
                        confidence=item.confidence,
                        legend_hint=item.legend_hint,
                        page_type=page_types.get(item.page_number, item.page_type),
                        content_rotation=rotations.get(item.page_number),
                    )
                    for item in classifications
                ],
                enhancement_query=enhancement_query,
                enhancement_status="query_guided_extraction" if enhancement_query else None,
                enhancement_ai_used=bool(enhancement_query and pages_sent),
            ),
        )
        response, _ = finalize_response(
            response,
            min_confidence=float(settings.extraction_min_confidence),
            low_confidence_action=settings.extraction_low_confidence_action,
            unit_rates=local.unit_rates,
        )
        return PipelineOutcome(response=response, legend_symbols=legend_symbols)


def _vision_legend_fallback(extractor: VisionExtractor, pdf_path: Path, pages: list[int], output_dir: Path) -> list[Any]:
    helper = getattr(extractor, "extract_legend_page", None)
    if not callable(helper):
        return []
    try:
        from app.services.drawing_pipeline import render_pdf_pages
        from app.services.legend_extractor import merge_legend_sources
        from app.services.normalize import coerce_legend
        from app.services.symbol_images import (
            crop_legend_clip,
            crop_legend_from_image,
            crop_legend_symbol,
            detect_legend_glyph_clips,
        )

        rendered = render_pdf_pages(pdf_path, output_dir / "legend-pages", set(pages), max_edge_pixels=2048)
        collected: list[Any] = []
        for page_number in pages:
            image_path = rendered.get(page_number)
            if not image_path:
                continue
            raw = helper(page_number=page_number, image_path=image_path)
            symbols = coerce_legend(_model_list(raw if isinstance(raw, dict) else {}, "legend_symbols", "legend"))
            glyphs = detect_legend_glyph_clips(image_path)
            # Sort both streams top-to-bottom. Prefer index pairing when counts match
            # (including duplicate pendant rows); otherwise nearest unused Y.
            ordered = sorted(
                symbols,
                key=lambda item: (
                    item.bounding_box.y if item.bounding_box is not None else 1.0,
                    item.description or "",
                ),
            )
            used_clips: set[int] = set()
            pair_by_index = abs(len(ordered) - len(glyphs)) <= 1 and len(ordered) >= 3
            for index, symbol in enumerate(ordered, start=1):
                if symbol.page != page_number:
                    symbol = symbol.model_copy(update={"page": page_number})
                dest = output_dir / f"vision-p{page_number:04d}-{index:03d}.png"
                png = None
                clip_index = None
                if pair_by_index and (index - 1) < len(glyphs):
                    clip_index = index - 1
                else:
                    target_y = (
                        symbol.bounding_box.y + symbol.bounding_box.height * 0.5
                        if symbol.bounding_box
                        else None
                    )
                    clip_index = _nearest_unused_glyph(glyphs, target_y, used_clips)
                if clip_index is not None and clip_index not in used_clips:
                    used_clips.add(clip_index)
                    _cy, clip = glyphs[clip_index]
                    png = crop_legend_clip(image_path, clip, dest)
                if not png:
                    png = crop_legend_from_image(image_path, symbol, dest)
                if not png:
                    png = crop_legend_symbol(pdf_path, symbol, dest)
                if png:
                    symbol = symbol.model_copy(update={"image_path": png})
                collected.append(symbol)
        return merge_legend_sources([], collected)
    except Exception:
        logger.warning("vision legend fallback failed", exc_info=True)
        return []


def _nearest_unused_glyph(
    glyphs: list[tuple[float, Any]],
    target_y: float | None,
    used: set[int],
) -> int | None:
    """Match a vision label to a detected glyph row by Y.

    Do not consume leftover rows in reading order when counts differ (e.g. vision
    deduped identical pendant rows). A bad sequential fallback swaps later labels
    onto the wrong glyphs.
    """
    if target_y is None:
        for index, _item in enumerate(glyphs):
            if index not in used:
                return index
        return None
    best_index = None
    best_distance = 1.0
    for index, (cy, _clip) in enumerate(glyphs):
        if index in used:
            continue
        distance = abs(cy - target_y)
        if distance < best_distance:
            best_distance = distance
            best_index = index
    if best_index is not None and best_distance <= 0.08:
        return best_index
    return None


def _legend_detection_signal(
    legend_pages: list[int],
    classifications: list[Any],
    model_legend: list[Any],
) -> bool:
    """True when this drawing shows evidence of a legend worth capturing."""
    if legend_pages:
        return True
    if any(getattr(item, "legend_hint", False) for item in classifications or []):
        return True
    return any(getattr(item, "bounding_box", None) is not None for item in model_legend or [])


def _pages_for_legend_vision(
    classifications: list[Any],
    legend_pages: list[int],
    selected: list[Any],
    model_legend: list[Any],
    *,
    layout_count: int,
) -> list[int]:
    """Pages to send to the focused legend vision pass.

    Only runs when there is a legend signal for this PDF (keyword legend page,
    legend_hint, or the main model already returned boxed legend rows). Does not
    scan every blank floor-plan page.
    """
    if layout_count >= 2:
        return sorted(set(legend_pages))
    pages = set(legend_pages)
    for item in model_legend or []:
        page = getattr(item, "page", None)
        if isinstance(page, int) and page > 0 and getattr(item, "bounding_box", None) is not None:
            pages.add(page)
    if not _legend_detection_signal(legend_pages, classifications, model_legend):
        return sorted(pages)
    selected_nums = {getattr(item, "page_number", None) for item in selected or []}
    selected_nums.discard(None)
    for item in classifications or []:
        page_number = getattr(item, "page_number", None)
        if page_number not in selected_nums:
            continue
        reasons = getattr(item, "reasons", ()) or ()
        if getattr(item, "legend_hint", False) or (
            "little_or_no_embedded_text" in reasons and (model_legend or legend_pages)
        ):
            pages.add(page_number)
    return sorted(pages)


def _retrieve_knowledge(knowledge: KnowledgeStore, pages: list[Any], classifications: list[Any], *, enabled: bool) -> RetrievalReport:
    if not enabled:
        return RetrievalReport.empty("disabled")
    try:
        report = knowledge.retrieve_report(
            query=build_retrieval_query(pages, classifications),
            limit=settings.rag_max_results,
        )
    except Exception:
        logger.warning("RAG retrieval failed; extraction will continue without historical knowledge")
        return RetrievalReport.empty("failed")
    if report.status not in {"disabled", "used", "lexical_only", "failed", "partial"}:
        report.status = "partial"
    return report


def _needs_model(item: PageClassification) -> bool:
    """Electrical sheets, legend pages, and scanned pages that may be electrical drawings.

    Blank/sparse pages without a legend hint still go to vision (OCR/sheet numbers may
    be missing), but annotation refuses blank-space marks. Pure non-electrical pages
    are never sent.
    """
    if item.relevance == "electrical":
        return True
    if item.relevance != "uncertain":
        return False
    if item.legend_hint:
        return True
    # Sparse scanned drawings: keep for vision, but require no strong non-electrical signal.
    return "little_or_no_embedded_text" in item.reasons and "drawing_index" not in item.reasons


def _image_priority(item: PageClassification) -> tuple:
    """Electrical legends and plans are imaged before scanned or uncertain pages."""
    if item.relevance == "electrical" and item.legend_hint:
        group = 0
    elif item.relevance == "electrical":
        group = 1
    elif "little_or_no_embedded_text" in item.reasons:
        group = 2
    else:
        group = 3
    return (group, -item.confidence, item.page_number)


def _model_list(raw: dict[str, Any], *keys: str) -> list[Any]:
    for key in keys:
        value = raw.get(key)
        if isinstance(value, list):
            return value
    return []


def _legend_context(entries: list[Any], limit: int = 80) -> list[dict[str, Any]]:
    """Compact legend rows from this drawing for the model prompt."""
    context: list[dict[str, Any]] = []
    seen: set[tuple[str, str]] = set()
    for entry in entries or []:
        symbol = str(getattr(entry, "symbol", None) or "").strip()
        description = str(getattr(entry, "description", None) or "").strip()
        if not description:
            continue
        key = (symbol.casefold(), description.casefold())
        if key in seen:
            continue
        seen.add(key)
        context.append(
            {
                "symbol": symbol or None,
                "description": description[:160],
                "category": getattr(entry, "category", None),
                "page": getattr(entry, "page", None),
            }
        )
        if len(context) >= limit:
            break
    return context


def _final_page_types(classifications: list[PageClassification], vision_types: Any) -> dict[int, str]:
    """Text page types, with the model's view settling pages the text could not decide."""
    seen_by_model: dict[int, str] = {}
    for item in vision_types if isinstance(vision_types, list) else []:
        if not isinstance(item, dict):
            continue
        try:
            page = int(item.get("page"))
        except (TypeError, ValueError):
            continue
        page_type = normalize_page_type(item.get("page_type"))
        if page_type:
            seen_by_model.setdefault(page, page_type)
    return {
        item.page_number: reconcile_page_type(item.page_type, seen_by_model.get(item.page_number))
        for item in classifications
    }


def _content_rotations(vision_types: Any) -> dict[int, int]:
    """Clockwise turn per page that makes sideways sheet content read upright, as the model reported it."""
    rotations: dict[int, int] = {}
    for item in vision_types if isinstance(vision_types, list) else []:
        if not isinstance(item, dict):
            continue
        try:
            page = int(item.get("page"))
            rotation = int(item.get("content_rotation") or 0) % 360
        except (TypeError, ValueError):
            continue
        if rotation in (0, 90, 180, 270):
            rotations.setdefault(page, rotation)
    return rotations


def _merge_model_results(parts: list[dict[str, Any]]) -> dict[str, Any]:
    merged: dict[str, Any] = {
        "components": [],
        "cables_and_wires": [],
        "legend_symbols": [],
        "unidentified_symbols": [],
        "assumptions_and_limitations": [],
        "electrical_pages": [],
        "boards": [],
        "circuits": [],
        "page_types": [],
        "building": {"name": None, "floors": []},
    }
    floors: list[Any] = []
    name = None
    seen_pages: set[int] = set()
    for part in parts:
        if not isinstance(part, dict):
            continue
        for key in (
            "components",
            "cables_and_wires",
            "legend_symbols",
            "unidentified_symbols",
            "boards",
            "circuits",
            "page_types",
        ):
            value = part.get(key)
            if isinstance(value, list):
                merged[key].extend(value)
        notes = part.get("assumptions_and_limitations")
        if isinstance(notes, list):
            merged["assumptions_and_limitations"].extend(notes)
        for page in part.get("electrical_pages") or []:
            try:
                number = int(page)
            except (TypeError, ValueError):
                continue
            if number not in seen_pages:
                seen_pages.add(number)
                merged["electrical_pages"].append(number)
        building = part.get("building")
        if isinstance(building, dict):
            if name is None and isinstance(building.get("name"), str) and building["name"].strip():
                name = building["name"].strip()
            if isinstance(building.get("floors"), list):
                floors.extend(building["floors"])
    merged["building"] = {"name": name, "floors": floors}
    return merged


def _pages_for_model(
    selected: list[PageClassification],
    image_pages: set[int],
    max_text_pages: int,
) -> list[PageClassification]:
    """Keep legend and electrical text, and only the scanned pages that will be viewed."""
    ranked = sorted(selected, key=lambda item: (not item.legend_hint, item.relevance != "electrical", item.page_number))
    chosen: list[PageClassification] = []
    seen: set[int] = set()
    for item in ranked:
        if item.page_number in seen:
            continue
        if item.relevance == "uncertain" and item.page_number not in image_pages:
            continue
        if item.page_number not in image_pages and len(chosen) >= max_text_pages:
            continue
        chosen.append(item)
        seen.add(item.page_number)
    for item in selected:
        if item.page_number in image_pages and item.page_number not in seen:
            chosen.append(item)
            seen.add(item.page_number)
    return chosen


def build_default_pipeline() -> ElectricalPipeline:
    from app.services.openai_extractor import OpenAIVisionExtractor

    return ElectricalPipeline(extractor=OpenAIVisionExtractor())


def _strings(value: Any) -> list[str]:
    if not isinstance(value, list):
        return []
    notes = []
    for item in value:
        if isinstance(item, str) and item.strip():
            notes.append(item.strip())
    return notes


def _unique(items: list[str]) -> list[str]:
    seen: set[str] = set()
    ordered: list[str] = []
    for item in items:
        if item not in seen:
            seen.add(item)
            ordered.append(item)
    return ordered


def _legend_page_exists(classifications: list[PageClassification]) -> bool:
    return any(item.legend_hint for item in classifications)


def _electrical_pages(
    classifications: list[PageClassification],
    model_pages: Any,
    selected: list[PageClassification],
) -> list[int]:
    valid = {item.page_number for item in selected}
    confirmed: list[int] = []
    if isinstance(model_pages, list):
        for page in model_pages:
            try:
                number = int(page)
            except (TypeError, ValueError):
                continue
            if number in valid and number not in confirmed:
                confirmed.append(number)
    if confirmed:
        return confirmed
    return [item.page_number for item in selected if item.relevance == "electrical"]


def _floor_label(item: Any) -> str | None:
    if isinstance(item, dict):
        value = item.get("name") or item.get("floor")
        text = str(value).strip() if value is not None else ""
        return text or None
    if isinstance(item, str):
        text = item.strip()
        if text.startswith("{") and text.endswith("}"):
            try:
                parsed = ast.literal_eval(text)
            except (ValueError, SyntaxError):
                return None
            return _floor_label(parsed) if isinstance(parsed, dict) else None
        return text or None
    return None


def _building(raw: Any, components: list[Any]) -> BuildingInfo:
    name = None
    floors: list[str] = []
    if isinstance(raw, dict):
        if isinstance(raw.get("name"), str) and raw["name"].strip():
            name = raw["name"].strip()
        if isinstance(raw.get("floors"), list):
            for item in raw["floors"]:
                label = _floor_label(item)
                if label and label not in floors:
                    floors.append(label)
    if not floors:
        for component in components:
            for placement in component.placement:
                if placement.floor and placement.floor not in floors:
                    floors.append(placement.floor)
    return BuildingInfo(name=name, floors=floors)
