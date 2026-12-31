"""Targeted enhancement of a prior extraction without a full re-run.

Workflow: interpret query → evaluate need → local takeoff for targets → optional
focused AI → controlled merge → new job result. Unrelated categories stay intact.
"""

from __future__ import annotations

import logging
from copy import deepcopy
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

from app.core.config import settings
from app.schemas.extraction import (
    CableRun,
    Component,
    ExtractionResponse,
    PageClassificationOut,
    Quantity,
)
from app.services.enhancement_query import (
    CATEGORY_CONDUIT,
    CATEGORY_GENERAL,
    CATEGORY_LIGHTING,
    CATEGORY_MISSING,
    CATEGORY_PANELS,
    CATEGORY_PLACEMENTS,
    CATEGORY_QUANTITIES,
    CATEGORY_RECEPTACLES,
    CATEGORY_WIRES,
    EnhancementPlan,
    interpret_enhancement_query,
)
from app.services.normalize import METHOD_PRIORITY, coerce_cables, dedupe_cables, summarize
from app.services.openai_extractor import OpenAIVisionExtractor
from app.services.page_classifier import PLACEMENT_PAGE_TYPES, REFERENCE_PAGE_TYPES
from app.services.response_finalizer import finalize_response
from app.services.takeoff_reader import (
    apply_takeoff,
    build_bill_of_quantities,
    safe_read_drawing_takeoff,
)

logger = logging.getLogger(__name__)

EnhancementStatus = Literal[
    "no_enhancement_needed",
    "local_processing_only",
    "ai_enhancement_required",
    "enhancement_completed",
    "enhancement_partial",
    "enhancement_failed",
    "recheck_completed_unchanged",
    "query_guided_extraction",
]


@dataclass
class EnhancementOutcome:
    response: ExtractionResponse
    status: EnhancementStatus
    plan: EnhancementPlan
    ai_used: bool = False
    changed_fields: list[str] = field(default_factory=list)
    notes: list[str] = field(default_factory=list)
    pages_touched: list[int] = field(default_factory=list)

    def metadata(self) -> dict[str, Any]:
        return {
            "enhancement_query": self.plan.query,
            "enhancement_status": self.status,
            "categories": list(self.plan.categories),
            "ai_used": self.ai_used,
            "changed_fields": list(self.changed_fields),
            "notes": list(self.notes) + list(self.plan.focus_notes),
            "pages_touched": list(self.pages_touched),
            "wants_ai": self.plan.wants_ai,
        }


def enhance_prior_extraction(
    *,
    pdf_path: Path,
    prior: ExtractionResponse,
    job_id: str,
    enhancement_query: str,
    filename: str | None = None,
    extractor: OpenAIVisionExtractor | None = None,
) -> EnhancementOutcome:
    """Improve only the categories requested by ``enhancement_query``."""
    plan = interpret_enhancement_query(enhancement_query)
    decision = _evaluate_need(prior, plan)
    # Explicit user queries always re-evaluate — never soft-skip because prior methods look complete.
    if decision == "no_enhancement_needed" and not plan.force_recheck:
        response = _clone_for_job(prior, job_id=job_id, filename=filename, plan=plan, status=decision)
        return EnhancementOutcome(
            response=response,
            status=decision,
            plan=plan,
            notes=["Existing extraction already looks complete for the requested focus."],
        )
    if plan.force_recheck and decision == "no_enhancement_needed":
        decision = "ai_enhancement_required" if plan.wants_ai else "local_processing_only"
        notes_seed = [
            "Caller requested an explicit recheck; prior completeness heuristics were not used to skip analysis."
        ]
    else:
        notes_seed = []

    working = _clone_for_job(prior, job_id=job_id, filename=filename, plan=plan, status=decision)
    pages = _target_pages(prior, plan)
    notes: list[str] = notes_seed + [
        f"Enhancement focus: {', '.join(plan.categories)}.",
        f"Original caller query: {plan.query}",
    ]
    if plan.focus_terms:
        notes.append(f"Focus terms from query: {', '.join(plan.focus_terms)}.")
    changed: list[str] = []
    ai_used = False

    # Stage 1 — local deterministic takeoff for the PDF (cheap, accurate when printed).
    local = safe_read_drawing_takeoff(
        pdf_path,
        page_numbers=set(pages) or set(range(1, (prior.document.total_pages or 0) + 1)),
        legend_symbols=list(prior.legend_symbols or []),
        legend_pages=_legend_pages(prior),
        reference_pages=_reference_pages(prior),
    )
    components = list(working.components)
    cables = list(working.cables_and_wires)
    if _targets_devices(plan) or _targets_wires(plan) or CATEGORY_GENERAL in plan.categories or CATEGORY_MISSING in plan.categories:
        components, cables, local_notes = apply_takeoff(components, cables, local)
        notes.extend(local_notes)
        if local_notes:
            changed.append("local_takeoff")

    # Stage 2 — focused AI for explicit rechecks or when local work is insufficient.
    needs_ai = (
        plan.force_recheck
        or decision == "ai_enhancement_required"
        or (plan.wants_ai and _still_weak(working=working, components=components, cables=cables, plan=plan))
    )
    if needs_ai:
        try:
            ai_cables, ai_components, ai_notes = _focused_ai_pass(
                pdf_path=pdf_path,
                prior=prior,
                plan=plan,
                pages=pages,
                extractor=extractor,
            )
            notes.extend(ai_notes)
            if ai_cables or ai_components:
                ai_used = True
                changed.append("focused_ai")
            if _targets_wires(plan) and ai_cables:
                cables, cable_merge_notes = _merge_cables(cables, ai_cables)
                notes.extend(cable_merge_notes)
            if _targets_devices(plan) and ai_components:
                components, component_merge_notes = _merge_target_components(
                    components, ai_components, plan=plan
                )
                notes.extend(component_merge_notes)
        except Exception as exc:
            logger.warning("Focused AI enhancement soft-failed (%s): %s", type(exc).__name__, exc)
            notes.append(f"Focused AI enhancement was skipped ({type(exc).__name__}).")
            needs_ai = False

    # Controlled merge into a new response: unrelated categories stay from prior.
    boards = list(working.boards)
    circuits = list(working.circuits)
    if CATEGORY_PANELS in plan.categories or CATEGORY_GENERAL in plan.categories:
        if local.boards:
            boards = list(local.boards)
            changed.append("boards")
        if local.circuits:
            circuits = list(local.circuits)
            changed.append("circuits")

    cables, _ = dedupe_cables(cables)
    bill, estimate = build_bill_of_quantities(components, cables, local.unit_rates)
    summary, summary_notes = summarize(components, cables, boards, circuits, bill)
    notes.extend(summary_notes)
    response = working.model_copy(
        update={
            "components": components,
            "cables_and_wires": cables,
            "boards": boards,
            "circuits": circuits,
            "bill_of_quantities": bill,
            "estimate": estimate,
            "assumptions_and_limitations": list(working.assumptions_and_limitations) + notes,
            "electrical_summary": summary,
        }
    )
    response, finalize_stats = finalize_response(
        response,
        min_confidence=float(settings.extraction_min_confidence),
        low_confidence_action=settings.extraction_low_confidence_action,
    )
    if finalize_stats.duplicates_merged or finalize_stats.duplicate_ids_fixed:
        notes.append(
            f"Finalize pass merged {finalize_stats.duplicates_merged} duplicate(s) "
            f"and fixed {finalize_stats.duplicate_ids_fixed} id collision(s)."
        )

    status: EnhancementStatus
    if changed and ai_used:
        status = "enhancement_completed"
    elif changed and not ai_used:
        status = "local_processing_only"
    elif ai_used and not changed:
        # Recheck ran; values did not improve — still report that the recheck completed.
        status = "recheck_completed_unchanged"
        notes.append(
            "Recheck completed for the requested focus; no evidence-backed change was applied."
        )
    elif plan.force_recheck:
        status = "recheck_completed_unchanged"
        notes.append(
            "Recheck completed for the requested focus; no evidence-backed change was applied."
        )
    else:
        status = "no_enhancement_needed"

    meta = response.processing_metadata.model_dump(mode="json")
    meta.update(
        {
            "cache_hit": False,
            "enhancement_query": plan.query,
            "enhancement_status": status,
            "enhancement_categories": list(plan.categories),
            "enhancement_ai_used": ai_used,
            "enhancement_changed_fields": changed,
            "parent_job_id": prior.job_id,
        }
    )
    response = response.model_copy(
        update={
            "processing_metadata": response.processing_metadata.model_validate(meta),
            "assumptions_and_limitations": list(dict.fromkeys(response.assumptions_and_limitations)),
        }
    )
    return EnhancementOutcome(
        response=response,
        status=status,
        plan=plan,
        ai_used=ai_used,
        changed_fields=changed,
        notes=notes,
        pages_touched=sorted(pages),
    )


def _evaluate_need(prior: ExtractionResponse, plan: EnhancementPlan) -> EnhancementStatus:
    if _targets_wires(plan):
        cables = prior.cables_and_wires or []
        if not cables:
            return "ai_enhancement_required"
        unknown = [
            cable
            for cable in cables
            if cable.length is None
            or cable.length.value is None
            or cable.length.method in {None, "unknown"}
        ]
        if unknown or plan.wants_ai:
            return "ai_enhancement_required" if plan.wants_ai else "local_processing_only"
        return "no_enhancement_needed"
    if _targets_devices(plan):
        if not prior.components:
            return "ai_enhancement_required"
        return "local_processing_only" if not plan.wants_ai else "ai_enhancement_required"
    if CATEGORY_PLACEMENTS in plan.categories:
        return "ai_enhancement_required"
    return "local_processing_only"


def _still_weak(
    *,
    working: ExtractionResponse,
    components: list[Component],
    cables: list[CableRun],
    plan: EnhancementPlan,
) -> bool:
    if _targets_wires(plan):
        return any(
            cable.length is None or cable.length.value is None or cable.length.method == "unknown"
            for cable in cables
        )
    if CATEGORY_RECEPTACLES in plan.categories:
        receptacles = [item for item in components if _is_receptacle(item)]
        return not receptacles
    if CATEGORY_LIGHTING in plan.categories:
        lights = [item for item in components if _is_lighting(item)]
        return not lights
    return False


def _targets_wires(plan: EnhancementPlan) -> bool:
    return bool({CATEGORY_WIRES, CATEGORY_CONDUIT} & set(plan.categories)) or CATEGORY_GENERAL in plan.categories


def _targets_devices(plan: EnhancementPlan) -> bool:
    return bool(
        {
            CATEGORY_RECEPTACLES,
            CATEGORY_LIGHTING,
            CATEGORY_QUANTITIES,
            CATEGORY_GENERAL,
            CATEGORY_MISSING,
        }
        & set(plan.categories)
    )


def _clone_for_job(
    prior: ExtractionResponse,
    *,
    job_id: str,
    filename: str | None,
    plan: EnhancementPlan,
    status: str,
) -> ExtractionResponse:
    payload = deepcopy(prior.model_dump(mode="json"))
    payload["job_id"] = job_id
    payload["status"] = "completed"
    payload["annotated_pdf_url"] = None
    document = dict(payload.get("document") or {})
    if filename:
        document["filename"] = filename
    payload["document"] = document
    meta = dict(payload.get("processing_metadata") or {})
    meta["cache_hit"] = False
    meta["enhancement_query"] = plan.query
    meta["enhancement_status"] = status
    meta["enhancement_categories"] = list(plan.categories)
    meta["parent_job_id"] = prior.job_id
    meta.pop("openai_usage", None)
    payload["processing_metadata"] = meta
    assumptions = list(payload.get("assumptions_and_limitations") or [])
    note = f"Enhancement from prior job {prior.job_id}: {plan.query}"
    if note not in assumptions:
        assumptions.append(note)
    payload["assumptions_and_limitations"] = assumptions
    return ExtractionResponse.model_validate(payload)


def _page_types(prior: ExtractionResponse) -> dict[int, str]:
    return {
        int(item.page): str(item.page_type or "unknown")
        for item in prior.processing_metadata.page_classifications or []
        if isinstance(item, PageClassificationOut) or hasattr(item, "page")
    }


def _target_pages(prior: ExtractionResponse, plan: EnhancementPlan) -> list[int]:
    types = _page_types(prior)
    total = int(prior.document.total_pages or 0)
    if not types and total:
        return list(range(1, total + 1))
    wanted: set[int] = set()
    for page, page_type in types.items():
        kind = (page_type or "").casefold()
        if CATEGORY_WIRES in plan.categories or CATEGORY_CONDUIT in plan.categories:
            if kind in PLACEMENT_PAGE_TYPES or "plan" in kind or kind == "unknown":
                wanted.add(page)
        if CATEGORY_RECEPTACLES in plan.categories or CATEGORY_LIGHTING in plan.categories:
            if kind in PLACEMENT_PAGE_TYPES or "plan" in kind or kind == "unknown":
                wanted.add(page)
        if CATEGORY_PANELS in plan.categories:
            if "schedule" in kind or "panel" in kind or kind in PLACEMENT_PAGE_TYPES:
                wanted.add(page)
        if CATEGORY_PLACEMENTS in plan.categories or CATEGORY_QUANTITIES in plan.categories:
            if kind in PLACEMENT_PAGE_TYPES or kind == "unknown":
                wanted.add(page)
        if CATEGORY_GENERAL in plan.categories:
            if kind in PLACEMENT_PAGE_TYPES or kind == "unknown" or "plan" in kind:
                wanted.add(page)
    if not wanted and total:
        return list(range(1, min(total, settings.openai_max_pages) + 1))
    return sorted(wanted)[: max(1, settings.openai_max_pages)]


def _legend_pages(prior: ExtractionResponse) -> set[int]:
    pages = {
        int(item.page)
        for item in prior.processing_metadata.page_classifications or []
        if (item.page_type or "").casefold() == "legend"
    }
    pages.update(int(symbol.page) for symbol in prior.legend_symbols or [] if symbol.page)
    return pages


def _reference_pages(prior: ExtractionResponse) -> set[int]:
    return {
        int(item.page)
        for item in prior.processing_metadata.page_classifications or []
        if (item.page_type or "").casefold() in REFERENCE_PAGE_TYPES
    }


def _merge_cables(
    existing: list[CableRun], incoming: list[CableRun]
) -> tuple[list[CableRun], list[str]]:
    notes: list[str] = []
    merged = list(existing)
    for cable in incoming:
        match = _match_cable(merged, cable)
        if match is None:
            merged.append(cable)
            notes.append(f"Added enhanced cable/conduit record: {cable.name}.")
            continue
        better = _prefer_quantity(match.length, cable.length)
        if better is not match.length:
            idx = merged.index(match)
            merged[idx] = match.model_copy(
                update={
                    "length": better,
                    "type": cable.type or match.type,
                    "specifications": {**(match.specifications or {}), **(cable.specifications or {})},
                    "confidence": max(match.confidence or 0.0, cable.confidence or 0.0) or match.confidence,
                }
            )
            notes.append(f"Updated length/evidence for {match.name} from enhancement.")
        elif cable.type and not match.type:
            idx = merged.index(match)
            merged[idx] = match.model_copy(update={"type": cable.type})
            notes.append(f"Updated wire/conduit type for {match.name}.")
    return merged, notes


def _merge_target_components(
    existing: list[Component],
    incoming: list[Component],
    *,
    plan: EnhancementPlan,
) -> tuple[list[Component], list[str]]:
    notes: list[str] = []
    merged = list(existing)
    for component in incoming:
        if not _component_in_scope(component, plan):
            continue
        match = _match_component(merged, component)
        if match is None:
            merged.append(component)
            notes.append(f"Added enhanced component: {component.name}.")
            continue
        updates: dict[str, Any] = {}
        if (
            component.quantity.value is not None
            and METHOD_PRIORITY.get(component.quantity.method or "unknown", 0)
            >= METHOD_PRIORITY.get(match.quantity.method or "unknown", 0)
            and component.quantity.value != match.quantity.value
        ):
            updates["quantity"] = component.quantity
            notes.append(
                f"Updated quantity for {match.symbol or match.name} "
                f"from {match.quantity.value} to {component.quantity.value}."
            )
        if CATEGORY_PLACEMENTS in plan.categories and component.placement:
            updates["placement"] = component.placement
            notes.append(f"Updated placements for {match.symbol or match.name}.")
        if updates:
            merged[merged.index(match)] = match.model_copy(update=updates)
    return merged, notes


def _component_in_scope(component: Component, plan: EnhancementPlan) -> bool:
    if CATEGORY_GENERAL in plan.categories or CATEGORY_QUANTITIES in plan.categories or CATEGORY_MISSING in plan.categories:
        return True
    # Soft match against free-text focus terms from the caller query.
    if plan.focus_terms:
        blob = f"{component.name} {component.type or ''} {component.symbol or ''}".casefold()
        if any(term.casefold() in blob for term in plan.focus_terms):
            return True
    if CATEGORY_RECEPTACLES in plan.categories and _is_receptacle(component):
        return True
    if CATEGORY_LIGHTING in plan.categories and _is_lighting(component):
        return True
    if CATEGORY_PANELS in plan.categories:
        text = f"{component.name} {component.type} {component.category}".casefold()
        return any(token in text for token in ("panel", "switchboard", "board", "timeclock"))
    if CATEGORY_PLACEMENTS in plan.categories:
        return True
    return False


def _is_receptacle(component: Component) -> bool:
    text = f"{component.name} {component.type} {component.symbol} {component.category}".casefold()
    return any(token in text for token in ("receptacle", "duplex", "gfci", "gfi", "outlet"))


def _is_lighting(component: Component) -> bool:
    text = f"{component.name} {component.type} {component.symbol} {component.category}".casefold()
    return any(token in text for token in ("light", "fixture", "luminaire", "lighting", "exit"))


def _match_component(items: list[Component], found: Component) -> Component | None:
    symbol = (found.symbol or "").casefold()
    name = (found.name or "").casefold()
    for item in items:
        if symbol and (item.symbol or "").casefold() == symbol:
            return item
        if name and (item.name or "").casefold() == name:
            return item
    return None


def _match_cable(items: list[CableRun], found: CableRun) -> CableRun | None:
    key = (
        (found.type or "").casefold(),
        str((found.specifications or {}).get("size") or "").casefold(),
        (found.name or "").casefold(),
    )
    for item in items:
        item_key = (
            (item.type or "").casefold(),
            str((item.specifications or {}).get("size") or "").casefold(),
            (item.name or "").casefold(),
        )
        if key[0] and key[0] == item_key[0] and (not key[1] or key[1] == item_key[1]):
            return item
        if key[2] and key[2] == item_key[2]:
            return item
    return None


def _prefer_quantity(current: Quantity | None, incoming: Quantity | None) -> Quantity | None:
    if incoming is None:
        return current
    if current is None:
        return incoming
    current_score = METHOD_PRIORITY.get(current.method or "unknown", 0)
    incoming_score = METHOD_PRIORITY.get(incoming.method or "unknown", 0)
    if incoming.value is None:
        return current
    if current.value is None:
        return incoming
    if incoming_score > current_score:
        return incoming
    if incoming_score == current_score and incoming.value != current.value:
        # Prefer non-zero / measured evidence when methods tie.
        if (current.method or "") == "unknown":
            return incoming
    return current


def _focused_ai_pass(
    *,
    pdf_path: Path,
    prior: ExtractionResponse,
    plan: EnhancementPlan,
    pages: list[int],
    extractor: OpenAIVisionExtractor | None,
) -> tuple[list[CableRun], list[Component], list[str]]:
    """Narrow OpenAI call: only requested categories, only relevant pages."""
    from app.services.drawing_pipeline import process_pdf, render_pdf_pages
    from app.services.normalize import coerce_components

    notes: list[str] = []
    if not pages:
        return [], [], ["No target pages available for focused AI enhancement."]
    vision = extractor or OpenAIVisionExtractor()
    page_set = set(pages[: settings.openai_max_pages])
    output_dir = pdf_path.parent / f".enhance_{str(prior.job_id).replace('-', '')[:8]}"
    drawing = process_pdf(
        pdf_path,
        output_dir,
        render_page_numbers=set(),
        max_pdf_bytes=settings.max_upload_bytes,
        max_pages=settings.max_pdf_pages,
    )
    rendered = render_pdf_pages(
        pdf_path,
        output_dir,
        page_set,
        max_edge_pixels=settings.openai_image_max_edge,
    )
    types = _page_types(prior)
    model_pages: list[dict[str, Any]] = []
    for page in drawing.pages:
        if page.page_number not in page_set:
            continue
        image_path = rendered.get(page.page_number)
        model_pages.append(
            {
                "page_number": page.page_number,
                "text": page.text,
                "relevance": "electrical",
                "page_type": types.get(page.page_number) or "unknown",
                "image_path": image_path,
                "include_image": image_path is not None,
                "drawing_legend": [
                    {
                        "symbol": item.symbol,
                        "description": item.description,
                        "category": item.category,
                    }
                    for item in (prior.legend_symbols or [])[:40]
                ],
            }
        )
    if not model_pages:
        return [], [], ["Focused AI had no readable target pages."]
    for page in model_pages:
        page["enhancement_query"] = plan.query
        page["enhancement_mode"] = "enhancement"
    try:
        raw = vision.extract(pages=model_pages, knowledge=[], enhancement_query=plan.query)
    except TypeError:
        raw = vision.extract(pages=model_pages, knowledge=[])
    focus = set(plan.categories)
    cables: list[CableRun] = []
    components: list[Component] = []
    if _targets_wires(plan) or CATEGORY_GENERAL in focus:
        cables, cable_notes = coerce_cables(raw.get("cables_and_wires") or raw.get("cables") or [])
        notes.extend(cable_notes)
        notes.append(
            f"Focused AI reviewed wire/conduit evidence on page(s) {', '.join(map(str, sorted(page_set)[:12]))}."
        )
    if _targets_devices(plan):
        components, component_notes = coerce_components(raw.get("components") or [])
        components = [item for item in components if _component_in_scope(item, plan)]
        notes.extend(component_notes)
        notes.append("Focused AI reviewed targeted device counts/placements.")
    return cables, components, notes
