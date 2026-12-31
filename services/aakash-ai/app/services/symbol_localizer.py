"""High-resolution symbol localization on plan pages.

The whole-page model pass sees each sheet at roughly page-size resolution, which
is too coarse to place individual symbols on dense plans (and sideways sheets are
harder still). This pass renders each plan page as overlapping tiles at the full
image budget, turned upright using the content rotation the model reported, and
asks the vision model for every installed symbol instance in each tile.

Tile coordinates are mapped back to normalized page coordinates through the exact
render transform (``RegionFrame``); the model never has to reason about page
coordinates. Every detection is later checked against page ink by
``validate_placements`` like any other model coordinate.
"""

from __future__ import annotations

import logging
import math
import re
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

import fitz

from app.schemas.extraction import (
    BoundingBox,
    Component,
    Coordinates,
    Placement,
    Quantity,
    SourceRef,
    UnidentifiedSymbol,
)
from app.services.page_classifier import is_placement_page_type
from app.services.page_geometry import RegionFrame, render_region
from app.services.placement_validation import VISION_TILE_DETECTION, dedupe_placements

logger = logging.getLogger(__name__)

TILE_COUNT_DETAIL = "Counted from symbol instances located on high-resolution plan tiles."
_INK_THRESHOLD = 235
_LOCAL_DETAIL_TOKENS = ("printed", "glyph")
_SAME_SPOT_RADIUS = 0.012
_GRID_DIVISIONS = 10
_GRID_COLOR = (0.1, 0.45, 0.95)


@dataclass
class TileDetection:
    page: int
    ref: str | None
    symbol: str | None
    name: str | None
    category: str | None
    center: tuple[float, float]
    box: tuple[float, float, float, float] | None
    confidence: float


@dataclass
class LocalizationReport:
    pages: list[int] = field(default_factory=list)
    tiles: int = 0
    failed_tiles: int = 0
    detections: int = 0
    matched_components: int = 0
    new_components: int = 0
    unmatched: int = 0

    def notes(self) -> list[str]:
        if not self.pages:
            return []
        notes = [
            f"Located symbol instances on {len(self.pages)} plan page(s) using {self.tiles} high-resolution "
            f"tile(s): {self.detections} instance(s), {self.matched_components} component(s) placed."
        ]
        if self.new_components:
            notes.append(
                f"{self.new_components} component type(s) were found only by the tile pass; review them before pricing."
            )
        if self.unmatched:
            notes.append(f"{self.unmatched} located symbol(s) could not be identified and are listed as unidentified.")
        if self.failed_tiles:
            notes.append(f"{self.failed_tiles} plan tile(s) could not be read; their symbols keep whole-page results.")
        return notes


Locator = Callable[..., dict[str, Any]]


def plan_tiles(
    page: fitz.Page,
    grid: int,
    overlap: float,
    *,
    tile_points: float | None = None,
    max_tiles: int | None = None,
) -> list[fitz.Rect]:
    """Overlapping display-space tiles covering the inked area of the page.

    At least ``grid`` x ``grid`` tiles; with ``tile_points`` the grid grows so no tile
    spans more than that many points, capped at ``max_tiles`` per page.
    """
    area = _ink_bounds(page) or fitz.Rect(page.rect)
    cols = rows = max(1, int(grid))
    if tile_points and tile_points > 0:
        cols = max(cols, math.ceil(area.width / tile_points))
        rows = max(rows, math.ceil(area.height / tile_points))
    if max_tiles and max_tiles > 0:
        while cols * rows > max_tiles and (cols > 1 or rows > 1):
            if cols >= rows:
                cols -= 1
            else:
                rows -= 1
    step_w = area.width / cols
    step_h = area.height / rows
    pad_w = step_w * overlap
    pad_h = step_h * overlap
    tiles: list[fitz.Rect] = []
    for row in range(rows):
        for col in range(cols):
            tile = fitz.Rect(
                area.x0 + col * step_w - pad_w,
                area.y0 + row * step_h - pad_h,
                area.x0 + (col + 1) * step_w + pad_w,
                area.y0 + (row + 1) * step_h + pad_h,
            ) & page.rect
            if not tile.is_empty:
                tiles.append(tile)
    return tiles


def with_reference_grid(pixmap: fitz.Pixmap, divisions: int = _GRID_DIVISIONS) -> fitz.Pixmap:
    """Same-size copy of a tile with a faint labelled 0-1 grid the model can read coordinates against."""
    width, height = pixmap.width, pixmap.height
    canvas = fitz.open()
    try:
        page = canvas.new_page(width=width, height=height)
        page.insert_image(page.rect, pixmap=pixmap)
        font_size = max(8.0, min(width, height) * 0.014)
        for step in range(1, divisions):
            fraction = step / divisions
            x, y = width * fraction, height * fraction
            page.draw_line((x, 0), (x, height), color=_GRID_COLOR, width=0.8, stroke_opacity=0.45)
            page.draw_line((0, y), (width, y), color=_GRID_COLOR, width=0.8, stroke_opacity=0.45)
            label = f"{fraction:.1f}"
            page.insert_text((x + 2, font_size + 1), label, fontsize=font_size, color=_GRID_COLOR)
            page.insert_text((2, y - 2), label, fontsize=font_size, color=_GRID_COLOR)
        return page.get_pixmap(matrix=fitz.Matrix(1, 1), alpha=False)
    finally:
        canvas.close()


def _ink_bounds(page: fitz.Page) -> fitz.Rect | None:
    scale = 0.5
    pixmap = page.get_pixmap(matrix=fitz.Matrix(scale, scale), colorspace=fitz.csGRAY, alpha=False)
    samples = pixmap.samples
    width, height = pixmap.width, pixmap.height
    rows = [y for y in range(height) if min(samples[y * width : (y + 1) * width]) < _INK_THRESHOLD]
    if not rows:
        return None
    cols = [x for x in range(width) if min(samples[x::width]) < _INK_THRESHOLD]
    if not cols:
        return None
    return fitz.Rect(
        cols[0] / scale,
        rows[0] / scale,
        (cols[-1] + 1) / scale,
        (rows[-1] + 1) / scale,
    ) & page.rect


def localize_symbols(
    pdf_path: Path,
    *,
    locator: Locator,
    page_types: dict[int, str],
    content_rotations: dict[int, int],
    components: list[Component],
    legend: list[dict[str, Any]],
    output_dir: Path,
    grid: int,
    overlap: float,
    max_pages: int,
    max_edge_pixels: int,
    concurrency: int,
    tile_points: float | None = None,
    max_tiles_per_page: int | None = None,
) -> tuple[list[TileDetection], LocalizationReport]:
    report = LocalizationReport()
    pages = sorted(page for page, kind in page_types.items() if is_placement_page_type(kind))[: max(0, max_pages)]
    if not pages:
        return [], report
    output_dir.mkdir(parents=True, exist_ok=True)
    vocabulary = _vocabulary(components)
    jobs: list[_TileJob] = []
    document = fitz.open(pdf_path)
    try:
        for page_number in pages:
            if not 1 <= page_number <= document.page_count:
                continue
            page = document[page_number - 1]
            rotation = content_rotations.get(page_number, 0)
            size = (float(page.rect.width), float(page.rect.height))
            tiles = plan_tiles(page, grid, overlap, tile_points=tile_points, max_tiles=max_tiles_per_page)
            for index, tile in enumerate(tiles, start=1):
                pixmap, frame = render_region(page, tile, max_edge_pixels=max_edge_pixels, rotation=rotation)
                path = output_dir / f"page_{page_number:03d}_tile_{index:02d}.png"
                with_reference_grid(pixmap).save(path)
                jobs.append(_TileJob(page_number, path, frame, page_types.get(page_number, "unknown"), size))
            report.pages.append(page_number)
    finally:
        document.close()
    report.tiles = len(jobs)

    def run(job: _TileJob) -> tuple[_TileJob, dict[str, Any] | None]:
        page_number, path, page_type = job.page, job.path, job.page_type
        try:
            return job, locator(
                page_number=page_number,
                image_path=str(path),
                page_type=page_type,
                vocabulary=vocabulary,
                legend=legend,
            )
        except Exception as exc:
            logger.warning("Tile localization failed for page %s (%s): %s", page_number, type(exc).__name__, exc)
            return job, None

    detections: list[TileDetection] = []
    with ThreadPoolExecutor(max_workers=max(1, concurrency)) as pool:
        for job, raw in pool.map(run, jobs):
            if raw is None:
                report.failed_tiles += 1
                continue
            detections.extend(_tile_detections(raw, job.page, job.frame, document_size=job.page_size))
    report.detections = len(detections)
    return detections, report


@dataclass(frozen=True)
class _TileJob:
    page: int
    path: Path
    frame: RegionFrame
    page_type: str
    page_size: tuple[float, float]


def _vocabulary(components: list[Component]) -> list[dict[str, Any]]:
    return [
        {
            "ref": f"c{index}",
            "symbol": component.symbol,
            "name": component.name,
            "category": component.category,
        }
        for index, component in enumerate(components)
    ]


def _tile_detections(
    raw: dict[str, Any],
    page_number: int,
    frame: RegionFrame,
    *,
    document_size: tuple[float, float],
) -> list[TileDetection]:
    width, height = document_size
    found: list[TileDetection] = []
    for item in raw.get("instances") or []:
        if not isinstance(item, dict):
            continue
        x = _unit(item.get("x"))
        y = _unit(item.get("y"))
        confidence = _unit(item.get("confidence"))
        if x is None or y is None or confidence is None:
            continue
        point = frame.image_normalized_to_display(x, y)
        if not (0 <= point.x <= width and 0 <= point.y <= height):
            continue
        box = None
        box_w = _unit(item.get("width"))
        box_h = _unit(item.get("height"))
        if box_w and box_h:
            rect = frame.image_normalized_rect_to_display(x - box_w / 2, y - box_h / 2, box_w, box_h)
            rect &= fitz.Rect(0, 0, width, height)
            if not rect.is_empty:
                box = (rect.x0 / width, rect.y0 / height, rect.width / width, rect.height / height)
        found.append(
            TileDetection(
                page=page_number,
                ref=_text(item.get("ref")),
                symbol=_text(item.get("symbol")),
                name=_text(item.get("name")),
                category=_text(item.get("category")),
                center=(point.x / width, point.y / height),
                box=box,
                confidence=confidence,
            )
        )
    return found


def apply_detections(
    components: list[Component],
    detections: list[TileDetection],
    report: LocalizationReport,
    *,
    min_confidence: float,
) -> tuple[list[Component], list[UnidentifiedSymbol]]:
    """Attach located instances to components; unknown symbols become unidentified entries."""
    by_component: dict[int, list[TileDetection]] = {}
    leftovers: list[TileDetection] = []
    keys = [_keys(component.symbol, component.name) for component in components]
    for detection in detections:
        index = _match(detection, components, keys)
        if index is None:
            leftovers.append(detection)
        else:
            by_component.setdefault(index, []).append(detection)

    updated = list(components)
    for index, found in by_component.items():
        updated[index] = _with_detections(updated[index], found)
        report.matched_components += 1

    groups: dict[str, list[TileDetection]] = {}
    unidentified: list[UnidentifiedSymbol] = []
    for detection in leftovers:
        key = _group_key(detection)
        if key and (detection.name or detection.symbol) and detection.confidence >= min_confidence:
            groups.setdefault(key, []).append(detection)
            continue
        report.unmatched += 1
        unidentified.append(
            UnidentifiedSymbol(
                page=detection.page,
                description=detection.name or detection.symbol,
                coordinates=Coordinates(x=round(detection.center[0], 5), y=round(detection.center[1], 5)),
                reason="Located on a plan tile but not matched to a legend entry or component.",
                confidence=round(detection.confidence, 4),
            )
        )
    for found in groups.values():
        index = _component_at_same_spots(updated, found)
        if index is not None:
            # Same instances under another name (e.g. schedule type vs plan tag): one component, not two.
            updated[index] = _with_detections(updated[index], found)
            report.matched_components += 1
            continue
        first = found[0]
        base = Component(
            component_id="",
            name=first.name or first.symbol or "Electrical device",
            category=first.category or "electrical",
            symbol=first.symbol,
            quantity=Quantity(value=None, unit="pcs", method="unknown"),
            source=SourceRef(page=first.page),
            confidence=None,
        )
        updated.append(_with_detections(base, found))
        report.new_components += 1
    return updated, unidentified


def _component_at_same_spots(components: list[Component], found: list[TileDetection]) -> int | None:
    """Index of the component whose existing positions cover at least half of these detections."""
    best: tuple[float, int] | None = None
    for index, component in enumerate(components):
        points = [
            (placement.page, placement.coordinates.x, placement.coordinates.y)
            for placement in component.placement
            if placement.coordinates is not None
            and placement.coordinates.x is not None
            and placement.coordinates.y is not None
        ]
        if not points:
            continue
        hits = sum(
            1
            for item in found
            if any(
                page == item.page
                and abs(x - item.center[0]) <= _SAME_SPOT_RADIUS
                and abs(y - item.center[1]) <= _SAME_SPOT_RADIUS
                for page, x, y in points
            )
        )
        share = hits / len(found)
        if share >= 0.5 and (best is None or share > best[0]):
            best = (share, index)
    return best[1] if best else None


def recount_located_quantities(components: list[Component]) -> list[Component]:
    """After placement checks, a tile-derived count equals the instances that survived them."""
    result: list[Component] = []
    for component in components:
        quantity = component.quantity
        if quantity.detail != TILE_COUNT_DETAIL:
            result.append(component)
            continue
        located = sum(1 for placement in component.placement if placement.coordinates is not None)
        if located and located != quantity.value:
            quantity = quantity.model_copy(update={"value": float(located)})
            component = component.model_copy(update={"quantity": quantity})
        result.append(component)
    return result


def _with_detections(component: Component, found: list[TileDetection]) -> Component:
    pages = {item.page for item in found}
    kept = [placement for placement in component.placement if placement.page not in pages or _trusted(placement)]
    located = [_placement(item, component) for item in found]
    placements, _ = dedupe_placements(kept + located)
    instances = sum(1 for placement in placements if placement.page in pages and placement.coordinates)
    mean_confidence = round(sum(item.confidence for item in found) / len(found), 4)

    quantity = component.quantity
    local_detail = any(token in (quantity.detail or "").casefold() for token in _LOCAL_DETAIL_TOKENS)
    if quantity.value is None or quantity.method == "unknown":
        quantity = Quantity(value=float(instances), unit=quantity.unit or "pcs", method="extracted", detail=TILE_COUNT_DETAIL)
    elif not local_detail and float(quantity.value) != float(instances):
        quantity = Quantity(
            value=float(instances),
            unit=quantity.unit or "pcs",
            method="extracted",
            detail=TILE_COUNT_DETAIL,
            note=f"Whole-page reading gave {quantity.value:g}; {instances} instance(s) were located individually.",
        )
    elif float(quantity.value) != float(instances):
        quantity = quantity.model_copy(
            update={"note": f"{instances} instance(s) were also located individually on high-resolution tiles."}
        )
    # A second, independent high-resolution reading corroborates the identification.
    confidence = max(component.confidence or 0.0, mean_confidence)
    source = component.source if component.source.page in pages else SourceRef(page=min(pages))
    return component.model_copy(
        update={"placement": placements, "quantity": quantity, "confidence": round(confidence, 4), "source": source}
    )


def _placement(detection: TileDetection, component: Component) -> Placement:
    box = None
    if detection.box is not None:
        x, y, w, h = detection.box
        box = BoundingBox(x=round(x, 5), y=round(y, 5), width=round(w, 5), height=round(h, 5))
    return Placement(
        page=detection.page,
        coordinates=Coordinates(x=round(detection.center[0], 5), y=round(detection.center[1], 5)),
        bounding_box=box,
        position_confidence=round(detection.confidence, 4),
        evidence=VISION_TILE_DETECTION,
    )


def _trusted(placement: Placement) -> bool:
    return placement.evidence in {"printed_label", "legend_glyph_match", "vision_near_printed_label"}


def _match(detection: TileDetection, components: list[Component], keys: list[set[str]]) -> int | None:
    if detection.ref and re.fullmatch(r"c\d+", detection.ref):
        index = int(detection.ref[1:])
        if 0 <= index < len(components):
            return index
    wanted = _keys(detection.symbol, detection.name)
    if not wanted:
        return None
    for index, candidate in enumerate(keys):
        if wanted & candidate:
            return index
    return None


def _keys(symbol: str | None, name: str | None) -> set[str]:
    keys: set[str] = set()
    if symbol and _norm(symbol):
        keys.add(f"s:{_norm(symbol)}")
    if name and _norm(name):
        keys.add(f"n:{_norm(name)}")
    return keys


def _group_key(detection: TileDetection) -> str:
    return _norm(detection.symbol or "") or _norm(detection.name or "")


def _norm(value: str) -> str:
    return re.sub(r"[^a-z0-9]", "", value.casefold())


def _unit(value: Any) -> float | None:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if number != number or not 0.0 <= number <= 1.0:
        return None
    return number


def _text(value: Any) -> str | None:
    text = str(value).strip() if value is not None else ""
    return text or None
