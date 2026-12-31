"""Refine a re-upload of the same PDF bytes against the prior completed run.

Every upload still re-extracts. When the file hash matches an earlier completed
job, keep or improve quantities using the stronger evidence from either run so
the second result is the same or more accurate—not randomly worse.
"""

from __future__ import annotations

from uuid import UUID

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import settings
from app.models.extraction import ElectricalExtractionJob
from app.schemas.extraction import (
    Board,
    CableRun,
    Circuit,
    Component,
    ExtractionResponse,
    Quantity,
)
from app.services.normalize import METHOD_PRIORITY, summarize
from app.services.takeoff_reader import build_bill_of_quantities


def load_prior_same_pdf_result(
    db: Session,
    *,
    file_hash: str,
    exclude_job_id: str | UUID,
) -> tuple[ExtractionResponse | None, str | None]:
    """Return the latest completed result for the same PDF bytes, if any.

    Priors from an outdated pipeline fingerprint are skipped so refinement cannot
    reintroduce stale false positives into a fresh extract.
    """
    if not settings.same_pdf_refinement_enabled or not file_hash:
        return None, None
    from app.services.document_cache import result_is_cacheable, versions_compatible

    try:
        current_id = UUID(str(exclude_job_id))
    except (TypeError, ValueError):
        current_id = None
    query = (
        select(ElectricalExtractionJob)
        .where(
            ElectricalExtractionJob.file_hash == file_hash,
            ElectricalExtractionJob.processing_status == "completed",
            ElectricalExtractionJob.result_json.is_not(None),
        )
        .order_by(ElectricalExtractionJob.completed_at.desc(), ElectricalExtractionJob.created_at.desc())
        .limit(5)
    )
    for row in db.scalars(query):
        if current_id is not None and row.id == current_id:
            continue
        raw = row.result_json
        if not isinstance(raw, dict) or not result_is_cacheable(raw):
            continue
        if not versions_compatible(
            raw,
            file_size=int(row.file_size),
            page_count=int(row.total_pages) if row.total_pages is not None else None,
        ):
            continue
        try:
            return ExtractionResponse.model_validate(raw), str(row.id)
        except Exception:
            continue
    return None, None


def refine_with_prior_same_pdf(
    current: ExtractionResponse,
    prior: ExtractionResponse | None,
    *,
    prior_job_id: str | None = None,
) -> tuple[ExtractionResponse, list[str]]:
    """Merge prior same-PDF evidence so reprocess is stable or improved."""
    if prior is None:
        return current, []
    notes: list[str] = []
    components, component_notes = _merge_components(current.components, prior.components)
    notes.extend(component_notes)
    cables, cable_notes = _merge_cables(current.cables_and_wires, prior.cables_and_wires)
    notes.extend(cable_notes)
    boards, board_notes = _merge_boards(current.boards, prior.boards)
    notes.extend(board_notes)
    circuits, circuit_notes = _merge_circuits(current.circuits, prior.circuits)
    notes.extend(circuit_notes)

    assumptions = list(current.assumptions_and_limitations)
    if notes:
        assumptions.append(
            "This PDF was reprocessed against a prior run of the same file. "
            "Stable printed/local counts were kept or improved; the drawing was still fully re-extracted."
        )
        assumptions.extend(notes[:12])

    # Rebuild summary/BOQ after merges so totals match the refined component list.
    try:
        bill, estimate = build_bill_of_quantities(components, cables, [])
        if current.bill_of_quantities and not any(item.unit_rate is not None for item in bill):
            bill = current.bill_of_quantities
            estimate = current.estimate
    except Exception:
        bill, estimate = current.bill_of_quantities, current.estimate
    summary, summary_notes = summarize(components, cables, boards, circuits, bill)
    assumptions.extend(summary_notes)

    metadata = current.processing_metadata.model_copy(
        update={
            "same_pdf_prior_job_id": prior_job_id,
            "same_pdf_refinements": len(notes),
        }
    )
    refined = current.model_copy(
        update={
            "components": components,
            "cables_and_wires": cables,
            "boards": boards,
            "circuits": circuits,
            "bill_of_quantities": bill,
            "estimate": estimate,
            "electrical_summary": summary,
            "assumptions_and_limitations": _unique(assumptions),
            "processing_metadata": metadata,
        }
    )
    return refined, notes


def _merge_components(
    current: list[Component],
    prior: list[Component],
) -> tuple[list[Component], list[str]]:
    # Only components found on this pass are refined. Prior-only components are not
    # carried over: prior results can themselves be merges, and re-adding them
    # compounds duplicates, stale IDs and items that this run's checks rejected.
    notes: list[str] = []
    merged = list(current)
    index_by_key = {_component_key(item): index for index, item in enumerate(merged)}
    prior_only = 0
    for previous in prior:
        key = _component_key(previous)
        if not key:
            continue
        if key not in index_by_key:
            prior_only += 1
            continue
        index = index_by_key[key]
        latest = merged[index]
        chosen, note = _choose_quantity(latest, previous)
        if note:
            notes.append(note)
            merged[index] = latest.model_copy(
                update={
                    "quantity": chosen,
                    "placement": latest.placement or previous.placement,
                }
            )
    if prior_only and notes:
        notes.append(
            f"{prior_only} component(s) from the prior run of this file were not found on this pass and were not carried over."
        )
    return merged, notes


def _merge_cables(
    current: list[CableRun],
    prior: list[CableRun],
) -> tuple[list[CableRun], list[str]]:
    notes: list[str] = []
    merged = list(current)
    index_by_key = {_cable_key(item): index for index, item in enumerate(merged)}
    for previous in prior:
        key = _cable_key(previous)
        index = index_by_key.get(key)
        if index is None:
            continue
        latest = merged[index]
        chosen, note = _choose_quantity(latest, previous, kind="length")
        if note:
            notes.append(note)
            merged[index] = latest.model_copy(update={"length": chosen, "route": latest.route or previous.route})
    return merged, notes


def _merge_boards(current: list[Board], prior: list[Board]) -> tuple[list[Board], list[str]]:
    if current:
        return current, []
    if not prior:
        return current, []
    return list(prior), [f"Restored {len(prior)} board(s) from the prior same-PDF run."]


def _merge_circuits(current: list[Circuit], prior: list[Circuit]) -> tuple[list[Circuit], list[str]]:
    if current:
        return current, []
    if not prior:
        return current, []
    return list(prior), [f"Restored {len(prior)} circuit(s) from the prior same-PDF run."]


def _choose_quantity(
    latest: Component | CableRun,
    previous: Component | CableRun,
    *,
    kind: str = "quantity",
) -> tuple[Quantity, str | None]:
    latest_qty = latest.quantity if kind == "quantity" else latest.length  # type: ignore[attr-defined]
    previous_qty = previous.quantity if kind == "quantity" else previous.length  # type: ignore[attr-defined]
    latest_rank = _quantity_rank(latest_qty)
    previous_rank = _quantity_rank(previous_qty)
    label = getattr(latest, "symbol", None) or latest.name

    # New run improved evidence: keep new.
    if latest_rank > previous_rank:
        return latest_qty, (
            f"Improved {label} {kind} to {_qty_label(latest_qty)} on reprocess "
            f"(was {_qty_label(previous_qty)})."
        )

    # Prior had stronger or equal extracted evidence and new is weaker/unknown.
    if previous_rank > latest_rank:
        return previous_qty, (
            f"Kept {label} {kind} {_qty_label(previous_qty)} from the prior same-PDF run "
            f"(this pass had {_qty_label(latest_qty)})."
        )

    # Both extracted: prefer local-style detail, else keep identical values, else prefer prior for stability.
    if latest_rank >= 2 and previous_rank >= 2:
        if latest_qty.value == previous_qty.value:
            return latest_qty, None
        if _looks_local(latest_qty) and not _looks_local(previous_qty):
            return latest_qty, (
                f"Improved {label} {kind} to local count {_qty_label(latest_qty)} on reprocess."
            )
        if _looks_local(previous_qty) and not _looks_local(latest_qty):
            return previous_qty, (
                f"Kept prior local {label} {kind} {_qty_label(previous_qty)} over a weaker reprocess value."
            )
        # Same strength, different values: keep prior for same-PDF stability.
        return previous_qty, (
            f"Kept stable {label} {kind} {_qty_label(previous_qty)} from the prior same-PDF run."
        )
    return latest_qty, None


def _quantity_rank(quantity: Quantity | None) -> int:
    if quantity is None:
        return 0
    method_score = METHOD_PRIORITY.get(quantity.method, 0)
    has_value = 1 if quantity.value is not None and quantity.method != "unknown" else 0
    local_bonus = 1 if _looks_local(quantity) else 0
    return method_score * 10 + has_value * 2 + local_bonus


def _looks_local(quantity: Quantity | None) -> bool:
    if quantity is None:
        return False
    detail = (quantity.detail or "").casefold()
    return any(token in detail for token in ("printed", "glyph", "label", "legend", "drawing"))


def _qty_label(quantity: Quantity | None) -> str:
    if quantity is None:
        return "unknown"
    if quantity.value is None:
        return f"null/{quantity.method}"
    unit = f" {quantity.unit}" if quantity.unit else ""
    return f"{quantity.value:g}{unit} ({quantity.method})"


def _component_key(component: Component) -> str:
    symbol = (component.symbol or "").strip().casefold()
    if symbol:
        return f"symbol:{symbol}"
    return f"name:{(component.name or '').strip().casefold()}"


def _cable_key(cable: CableRun) -> str:
    size = str((cable.specifications or {}).get("size") or "").casefold()
    return f"{(cable.name or '').casefold()}|{(cable.type or '').casefold()}|{size}"


def _unique(values: list[str]) -> list[str]:
    seen: set[str] = set()
    ordered: list[str] = []
    for value in values:
        text = (value or "").strip()
        if not text or text in seen:
            continue
        seen.add(text)
        ordered.append(text)
    return ordered
