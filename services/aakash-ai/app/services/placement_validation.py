"""Settle every component placement before the extraction JSON is saved.

Runs once, after vision and local takeoff are merged. The JSON it produces is the
single source of truth: the annotated PDF draws these placements as they are and
never re-reads the drawing.

Rules
-----
- Legend, schedule, notes, index, architectural and non-electrical sheets describe
  devices; they are not installed instances. Coordinates there are removed (the
  page reference stays so the source is not lost).
- Positions backed by a printed tag or a legend glyph match are kept.
- A model-only position is kept only if the rendered page has ink under it.
  Points on blank paper are removed instead of being shown in the wrong place.
- Boxes much larger than a symbol are dropped (the center point is kept).
- Duplicate points for one component (same page, overlapping) collapse into one.
  Distinct nearby devices stay separate.
- Quantities, names and every other extracted field are left unchanged.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from pathlib import Path

import fitz

from app.core.config import settings
from app.schemas.extraction import BoundingBox, Component, Coordinates, ExtractionResponse, Placement
from app.services.page_classifier import PLACEMENT_PAGE_TYPES
from app.services.page_geometry import normalized_to_display_rect

logger = logging.getLogger(__name__)

TRUSTED_EVIDENCE = frozenset({"printed_label", "legend_glyph_match", "vision_near_printed_label"})
VISION_INK_VERIFIED = "vision_ink_verified"
VISION_TILE_DETECTION = "vision_tile_detection"
VISION_INK_POSITION_CONFIDENCE = 0.7
VISION_TILE_MAX_POSITION_CONFIDENCE = 0.9
# Sheet types where coordinates may be kept. "unknown" covers scans the text could not type.
_POSITION_PAGE_TYPES = PLACEMENT_PAGE_TYPES | {"unknown"}
_EVIDENCE_RANK = {
    "printed_label": 4,
    "legend_glyph_match": 3,
    "vision_near_printed_label": 3,
    VISION_TILE_DETECTION: 3,
    VISION_INK_VERIFIED: 2,
}
# Point probe used when the model gave no usable box (fraction of page width/height).
_PROBE_W = 0.008
_PROBE_H = 0.010
_PROBE_SCALE = 3.0
_DARK_PIXEL = 160
_MIN_DEDUPE_RADIUS = 0.004


@dataclass
class ValidationStats:
    reference_page_positions_removed: int = 0
    blank_positions_removed: int = 0
    oversized_boxes_dropped: int = 0
    duplicate_positions_merged: int = 0
    vision_positions_verified: int = 0

    def notes(self) -> list[str]:
        notes: list[str] = []
        if self.reference_page_positions_removed:
            notes.append(
                f"Removed {self.reference_page_positions_removed} position(s) found on legend, schedule or notes "
                "sheets; those sheets describe devices and are not counted as installed instances."
            )
        if self.blank_positions_removed:
            notes.append(
                f"Removed {self.blank_positions_removed} model position(s) that pointed at blank paper; "
                "the component and its quantity were kept without a location."
            )
        if self.oversized_boxes_dropped:
            notes.append(
                f"Dropped {self.oversized_boxes_dropped} bounding box(es) far larger than a symbol; "
                "their center points were kept."
            )
        if self.duplicate_positions_merged:
            notes.append(f"Merged {self.duplicate_positions_merged} duplicate position(s) for the same device.")
        return notes


def validate_placements(
    pdf_path: Path,
    components: list[Component],
    page_types: dict[int, str],
    *,
    min_ink_ratio: float,
    max_box_frac: float,
) -> tuple[list[Component], ValidationStats]:
    stats = ValidationStats()
    if not components:
        return components, stats
    try:
        document = fitz.open(pdf_path)
    except Exception as exc:
        logger.warning("Placement validation could not open the PDF (%s); positions left as extracted.", exc)
        return components, stats
    ink_cache: dict[tuple[int, float, float, float, float], bool] = {}
    try:
        validated = [
            _validate_component(
                document,
                component,
                page_types,
                stats,
                ink_cache,
                min_ink_ratio=min_ink_ratio,
                max_box_frac=max_box_frac,
            )
            for component in components
        ]
    finally:
        document.close()
    return validated, stats


def revalidate_response(
    pdf_path: Path,
    response: ExtractionResponse,
    *,
    min_ink_ratio: float,
    max_box_frac: float,
) -> ExtractionResponse:
    """Re-run the checks on a finished result, e.g. after placements were merged in from a prior job."""
    page_types = {
        item.page: item.page_type or "unknown"
        for item in response.processing_metadata.page_classifications or []
    }
    components, stats = validate_placements(
        pdf_path,
        response.components,
        page_types,
        min_ink_ratio=min_ink_ratio,
        max_box_frac=max_box_frac,
    )
    from app.services.quantity_placement import reconcile_quantity_placements

    components, qty_stats = reconcile_quantity_placements(components, page_types=page_types)
    notes = [
        note
        for note in stats.notes() + qty_stats.notes()
        if note not in response.assumptions_and_limitations
    ]
    return response.model_copy(
        update={
            "components": components,
            "assumptions_and_limitations": list(response.assumptions_and_limitations) + notes,
        }
    )


def _validate_component(
    document: fitz.Document,
    component: Component,
    page_types: dict[int, str],
    stats: ValidationStats,
    ink_cache: dict[tuple[int, float, float, float, float], bool],
    *,
    min_ink_ratio: float,
    max_box_frac: float,
) -> Component:
    checked: list[Placement] = []
    for placement in component.placement:
        if not has_position(placement):
            checked.append(placement)
            continue
        page_type = page_types.get(placement.page, "unknown")
        if page_type not in _POSITION_PAGE_TYPES or not 1 <= placement.page <= document.page_count:
            stats.reference_page_positions_removed += 1
            checked.append(_without_position(placement))
            continue
        placement = _drop_oversized_box(placement, max_box_frac, stats)
        if placement.evidence in TRUSTED_EVIDENCE:
            checked.append(placement)
            continue
        page = document[placement.page - 1]
        required_ink = _ink_ratio_for_component(component, min_ink_ratio)
        if _has_ink(page, placement, required_ink, ink_cache):
            stats.vision_positions_verified += 1
            if placement.evidence == VISION_TILE_DETECTION:
                checked.append(
                    placement.model_copy(
                        update={
                            "position_confidence": round(
                                min(placement.position_confidence or 0.0, VISION_TILE_MAX_POSITION_CONFIDENCE), 4
                            )
                        }
                    )
                )
                continue
            checked.append(
                placement.model_copy(
                    update={
                        "evidence": VISION_INK_VERIFIED,
                        "position_confidence": round(
                            min(max(placement.position_confidence or 0.0, VISION_INK_POSITION_CONFIDENCE), 0.8), 4
                        ),
                    }
                )
            )
            continue
        stats.blank_positions_removed += 1
        checked.append(_without_position(placement))
    merged, merged_count = dedupe_placements(checked)
    stats.duplicate_positions_merged += merged_count
    return component.model_copy(update={"placement": merged})


def has_position(placement: Placement) -> bool:
    return placement_center(placement) is not None


def placement_center(placement: Placement) -> tuple[float, float] | None:
    box = placement.bounding_box
    if box is not None and box.width > 0 and box.height > 0:
        return (float(box.x) + float(box.width) / 2.0, float(box.y) + float(box.height) / 2.0)
    coordinates = placement.coordinates
    if coordinates is None or coordinates.x is None or coordinates.y is None:
        return None
    return (float(coordinates.x), float(coordinates.y))


def _without_position(placement: Placement) -> Placement:
    return placement.model_copy(
        update={"coordinates": None, "bounding_box": None, "position_confidence": None, "evidence": None}
    )


def _drop_oversized_box(placement: Placement, max_box_frac: float, stats: ValidationStats) -> Placement:
    box = placement.bounding_box
    if box is None or (box.width <= max_box_frac and box.height <= max_box_frac):
        return placement
    stats.oversized_boxes_dropped += 1
    center_x, center_y = box.x + box.width / 2.0, box.y + box.height / 2.0
    coordinates = placement.coordinates
    if coordinates is None or coordinates.x is None or coordinates.y is None:
        coordinates = Coordinates(x=round(center_x, 4), y=round(center_y, 4), coordinate_system="normalized_page")
    return placement.model_copy(update={"bounding_box": None, "coordinates": coordinates})


def probe_box(placement: Placement) -> BoundingBox | None:
    """The small region a placement claims: its own box, or a symbol-sized probe at its point."""
    box = placement.bounding_box
    if box is not None and box.width > 0 and box.height > 0:
        return box
    center = placement_center(placement)
    if center is None:
        return None
    x, y = center
    return BoundingBox(
        x=max(0.0, x - _PROBE_W / 2),
        y=max(0.0, y - _PROBE_H / 2),
        width=_PROBE_W,
        height=_PROBE_H,
        coordinate_system="normalized_page",
    )


def _ink_ratio_for_component(component: Component, min_ink_ratio: float) -> float:
    """Small receptacle glyphs often fail the general ink floor; use a softer gate."""
    text = " ".join(
        part
        for part in (
            component.name,
            component.type,
            component.symbol,
            component.category,
            str((component.specifications or {}).get("description") or ""),
        )
        if part
    ).casefold()
    if any(
        token in text
        for token in ("receptacle", "duplex", "gfci", "gfi", "floor outlet", "convenience outlet")
    ):
        return min(min_ink_ratio, float(settings.receptacle_min_ink_ratio))
    return min_ink_ratio


def _has_ink(
    page: fitz.Page,
    placement: Placement,
    min_ink_ratio: float,
    cache: dict[tuple[int, float, float, float, float], bool],
) -> bool:
    box = probe_box(placement)
    if box is None:
        return False
    key = (page.number, round(box.x, 4), round(box.y, 4), round(box.width, 4), round(box.height, 4))
    if key in cache:
        return cache[key]
    result = ink_ratio(page, box) >= min_ink_ratio
    cache[key] = result
    return result


def ink_ratio(page: fitz.Page, box: BoundingBox) -> float:
    """Share of dark pixels in a display-space normalized box of the rendered page."""
    clip = normalized_to_display_rect(page, box) & page.rect
    if clip.is_empty or clip.width < 0.5 or clip.height < 0.5:
        return 0.0
    try:
        pixmap = page.get_pixmap(
            matrix=fitz.Matrix(_PROBE_SCALE, _PROBE_SCALE),
            clip=clip,
            colorspace=fitz.csGRAY,
            alpha=False,
        )
    except Exception:
        return 0.0
    samples = pixmap.samples
    if not samples:
        return 0.0
    dark = sum(1 for value in samples if value < _DARK_PIXEL)
    return dark / len(samples)


def dedupe_placements(placements: list[Placement]) -> tuple[list[Placement], int]:
    """Collapse overlapping points for one component; keep distinct devices.

    Two positions are the same device when their centers are closer than half
    the larger symbol box (or a small floor for point-only positions). The
    stronger evidence wins. Page-only entries are dropped when the same page
    already has a position.
    """
    positioned: list[Placement] = []
    page_only: list[Placement] = []
    for placement in placements:
        (positioned if has_position(placement) else page_only).append(placement)
    ordered = sorted(
        positioned,
        key=lambda item: (
            -_EVIDENCE_RANK.get(item.evidence or "", 0),
            -(item.position_confidence or 0.0),
        ),
    )
    kept: list[Placement] = []
    merged = 0
    for candidate in ordered:
        if any(_same_device(candidate, existing) for existing in kept):
            merged += 1
            continue
        kept.append(candidate)
    order = {id(item): index for index, item in enumerate(placements)}
    kept.sort(key=lambda item: order[id(item)])
    pages_with_positions = {item.page for item in kept}
    seen_pages: set[int] = set()
    for placement in page_only:
        if placement.page in pages_with_positions or placement.page in seen_pages:
            continue
        seen_pages.add(placement.page)
        kept.append(placement)
    return kept, merged


def _same_device(a: Placement, b: Placement) -> bool:
    if a.page != b.page:
        return False
    center_a, center_b = placement_center(a), placement_center(b)
    if center_a is None or center_b is None:
        return False
    radius = max(_MIN_DEDUPE_RADIUS, _half_extent(a), _half_extent(b))
    return ((center_a[0] - center_b[0]) ** 2 + (center_a[1] - center_b[1]) ** 2) ** 0.5 < radius


def _half_extent(placement: Placement) -> float:
    box = placement.bounding_box
    if box is None:
        return 0.0
    return max(box.width, box.height) / 2.0
