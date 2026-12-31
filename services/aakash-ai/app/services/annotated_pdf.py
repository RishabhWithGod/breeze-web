"""Draw the validated extraction JSON onto a copy of the source PDF.

The JSON is the single source of truth. This module never re-reads text, never
snaps, and never re-checks pixels: placement checks happen once, during
extraction (``placement_validation``). What is stamped is exactly what the JSON
says, with the same component IDs.

What is stamped
---------------
- Components at or above ``EXTRACTION_MIN_CONFIDENCE``, not wires/cables, not
  rejected or ``needs_review``.
- Placements with coordinates and ``position_confidence`` at or above
  ``ANNOTATED_PDF_MIN_POSITION_CONFIDENCE``.
- Only on pages whose ``page_type`` (in ``processing_metadata``) is a plan or
  diagram, or ``unknown`` (e.g. scans).

Coordinates
-----------
JSON boxes are ``normalized_page`` (display space, origin top-left). They are
converted with ``page_geometry`` via ``display_rect_to_pdf`` / ``display_point_to_pdf``
into real PDF annotation objects (Circle, Square, Line, FreeText). Markers are
editable and removable in PDF viewers; they are never baked into the page content
stream. Mapping is exact on rotated and offset-CropBox pages. Pages without markers
are left untouched. Original pages are never replaced; with the numbered style a
component index is appended after them unless ``ANNOTATED_PDF_INDEX_PAGE=false``.
"""

from __future__ import annotations

import colorsys
import hashlib
import json
import logging
import re
import shutil
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from uuid import UUID

import fitz

from app.core.config import settings
from app.schemas.extraction import BoundingBox, Component, ExtractionResponse, Placement
from app.services.page_classifier import PLACEMENT_PAGE_TYPES
from app.services.page_geometry import (
    display_point_to_pdf,
    display_rect_to_pdf,
    display_size,
    normalized_to_display_rect,
)

logger = logging.getLogger(__name__)

# Point-only placements get a symbol-sized pad (fraction of page width/height).
_POINT_BOX_W = 0.008
_POINT_BOX_H = 0.010
_MIN_RECT_PT = 2.0
_LABEL_FONT_SIZE = 6.5

_WIRE_CATEGORY_TOKENS = (
    "wiring",
    "wire",
    "cable",
    "conduit",
    "raceway",
    "feeder",
    "homerun",
    "home run",
)
_WIRE_NAME_RE = re.compile(
    r"\b(wire|wires|cable|cables|conduit|emt|pvc|feeder|homerun|home\s*run|thhn|thwn|awg)\b",
    re.IGNORECASE,
)
_STAMPABLE_PAGE_TYPES = PLACEMENT_PAGE_TYPES | {"unknown"}
_UNSTAMPED_REVIEW = {"rejected", "needs_review"}

# Printable, but not locked/read-only — viewers can edit or delete markers.
_ANNOT_FLAGS = fitz.PDF_ANNOT_IS_PRINT

_CIRCLE_FILL = (1.0, 0.9, 0.0)
_CIRCLE_STROKE = (0.86, 0.08, 0.08)

_BADGE_RADIUS = 3.0
_BADGE_FONT_SIZE = 4.2
_RING_MIN = 2.2
_RING_MAX = 6.0
_LEADER_DIRECTIONS = ((0.71, -0.71), (-0.71, -0.71), (0.71, 0.71), (-0.71, 0.71), (0, -1), (0, 1), (1, 0), (-1, 0))
_MIN_VISIBLE_PIXELS = 4


@dataclass(frozen=True)
class _StampCandidate:
    component: Component
    placement: Placement
    page_number: int
    priority: tuple[float, int, float]


def output_root() -> Path:
    root = Path(settings.annotated_pdf_output_dir)
    if not root.is_absolute():
        root = Path.cwd() / root
    root.mkdir(parents=True, exist_ok=True)
    return root


def job_output_dir(job_id: str, *, create: bool = True) -> Path:
    path = output_root() / job_id
    if create:
        path.mkdir(parents=True, exist_ok=True)
    return path


def annotated_pdf_path(job_id: str, *, create_dir: bool = False) -> Path:
    return job_output_dir(job_id, create=create_dir) / "annotated.pdf"


def annotated_pdf_download_url(job_id: str) -> str:
    return f"/api/v1/electrical/extract/{job_id}/annotated-pdf"


def normalize_annotated_job_id(job_id: str) -> str:
    """Accept only a plain UUID so callers cannot escape the output directory."""
    value = (job_id or "").strip()
    if not value or "/" in value or "\\" in value or ".." in value:
        raise ValueError(f"Invalid annotated PDF job id: {job_id!r}")
    try:
        return str(UUID(value))
    except (TypeError, ValueError) as exc:
        raise ValueError(f"Invalid annotated PDF job id: {job_id!r}") from exc


def list_annotated_pdfs() -> list[dict[str, Any]]:
    """Return every job folder under the output root that still has ``annotated.pdf``."""
    root = output_root()
    items: list[dict[str, Any]] = []
    if not root.is_dir():
        return items
    for path in sorted(root.iterdir(), key=lambda item: item.stat().st_mtime, reverse=True):
        if not path.is_dir():
            continue
        try:
            job_id = normalize_annotated_job_id(path.name)
        except ValueError:
            continue
        pdf = path / "annotated.pdf"
        if not pdf.is_file():
            continue
        markers_path = path / "markers.json"
        marker_count = None
        if markers_path.is_file():
            try:
                payload = json.loads(markers_path.read_text(encoding="utf-8"))
                marker_count = int(payload.get("marker_count") or len(payload.get("markers") or []))
            except (OSError, TypeError, ValueError, json.JSONDecodeError):
                marker_count = None
        stat = pdf.stat()
        folder_bytes = sum(file.stat().st_size for file in path.rglob("*") if file.is_file())
        items.append(
            {
                "job_id": job_id,
                "annotated_pdf_url": annotated_pdf_download_url(job_id),
                "size_bytes": stat.st_size,
                "folder_size_bytes": folder_bytes,
                "marker_count": marker_count,
                "modified_at": datetime.fromtimestamp(stat.st_mtime, tz=timezone.utc),
                "has_markers_json": markers_path.is_file(),
                "has_viewer": (path / "viewer.html").is_file(),
            }
        )
    return items


def delete_annotated_pdfs(job_ids: list[str]) -> dict[str, Any]:
    """Remove annotated PDF output folders for the given job ids.

    Deletes ``annotated.pdf`` plus companion ``markers.json`` / ``viewer.html`` for
    each job. Missing ids are reported; invalid ids raise ``ValueError``.
    """
    if not job_ids:
        raise ValueError("Provide at least one job_id to delete.")
    normalized: list[str] = []
    seen: set[str] = set()
    for raw in job_ids:
        job_id = normalize_annotated_job_id(raw)
        if job_id in seen:
            continue
        seen.add(job_id)
        normalized.append(job_id)

    deleted: list[str] = []
    missing: list[str] = []
    freed_bytes = 0
    root = output_root()
    for job_id in normalized:
        folder = root / job_id
        pdf = folder / "annotated.pdf"
        if not pdf.is_file():
            missing.append(job_id)
            continue
        freed_bytes += sum(file.stat().st_size for file in folder.rglob("*") if file.is_file())
        shutil.rmtree(folder)
        deleted.append(job_id)
    return {
        "deleted": deleted,
        "missing": missing,
        "freed_bytes": freed_bytes,
        "requested": len(normalized),
    }


class AnnotationNotGenerated(Exception):
    """No annotated PDF was produced; ``reason`` is safe to show to users."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


def generate_annotated_pdf(
    *,
    source_pdf: Path,
    response: ExtractionResponse,
    job_id: str,
) -> Path:
    """Copy the source PDF and stamp one marker + clickable popup per validated placement.

    The saved file is reopened and checked (page count, every marker inside its
    page and visibly rendered, every marker mapped to a JSON component, none on a
    legend/schedule page). Raises ``AnnotationNotGenerated`` when nothing could be
    stamped or the check fails; no file is left behind in that case.
    Does not mutate ``response``. Soft-fail is the caller's job.
    """
    destination = annotated_pdf_path(job_id, create_dir=True)
    markers_path = job_output_dir(job_id, create=True) / "markers.json"
    destination.unlink(missing_ok=True)
    max_per_page = max(1, settings.annotated_pdf_max_markers_per_page)
    max_total = max(1, settings.annotated_pdf_max_markers_total)
    page_types = stampable_page_types(response)
    rotations = {
        item.page: int(item.content_rotation or 0) % 360
        for item in response.processing_metadata.page_classifications or []
        if int(item.content_rotation or 0) % 90 == 0
    }
    numbered = settings.annotated_pdf_marker_style == "numbered"

    document = fitz.open(source_pdf)
    try:
        source_pages = document.page_count
        candidates = _prioritized_candidates(
            response.components,
            min_confidence=float(settings.extraction_min_confidence),
            min_position_confidence=float(settings.annotated_pdf_min_position_confidence),
        )
        markers: list[dict[str, Any]] = []
        per_page: dict[int, int] = {}
        occupied: dict[int, list[fitz.Rect]] = {}
        index_numbers: dict[str, int] = {}
        instance_counts: dict[str, int] = {}
        skipped = 0

        for candidate in candidates:
            page_number = candidate.page_number
            if (
                len(markers) >= max_total
                or not 1 <= page_number <= document.page_count
                or not page_types.get(page_number, False)
                or per_page.get(page_number, 0) >= max_per_page
            ):
                skipped += 1
                continue
            box = normalized_box_from_placement(candidate.placement)
            if box is None:
                skipped += 1
                continue
            page = document[page_number - 1]
            display_rect = _clamp_rect(normalized_to_display_rect(page, box), page.rect)
            if display_rect is None:
                skipped += 1
                continue

            component = candidate.component
            color = color_for_component_type(component)
            detail = _component_detail_text(component, candidate.placement)
            title = (component.name or component.component_id or "Component")[:120]
            number = index_numbers.setdefault(component.component_id, len(index_numbers) + 1)
            instance_counts[component.component_id] = instance_counts.get(component.component_id, 0) + 1
            marker_id = f"M{number}.{instance_counts[component.component_id]}"
            if numbered:
                badge, leader = _stamp_numbered_marker(
                    page,
                    display_rect,
                    number=number,
                    color=color,
                    occupied=occupied.setdefault(page_number, []),
                    title=f"{marker_id} {title}"[:120],
                    content=detail,
                    content_rotation=rotations.get(page_number, 0),
                )
            else:
                _stamp_marker(
                    page,
                    display_rect,
                    color=color,
                    label=marker_label(component),
                    title=title,
                    content=detail,
                )
                badge, leader = display_rect, False
            record = _marker_record(component, candidate.placement, page, display_rect, color, detail)
            record.update(
                {
                    "marker_id": marker_id,
                    "index_number": number,
                    "marker_rect": _normalized_rect(page, badge),
                    "leader_line": leader,
                }
            )
            markers.append(record)
            per_page[page_number] = per_page.get(page_number, 0) + 1

        if not markers:
            raise AnnotationNotGenerated(_no_marker_reason(response, skipped))
        index_pages = 0
        if numbered and settings.annotated_pdf_index_page:
            index_pages = _append_index_pages(document, response, index_numbers, instance_counts)
        document.save(destination, deflate=True)
    finally:
        document.close()

    verification = verify_annotated_pdf(
        destination,
        response=response,
        markers=markers,
        expected_pages=source_pages + index_pages,
        stampable=page_types,
    )
    if not verification["passed"]:
        destination.unlink(missing_ok=True)
        raise AnnotationNotGenerated(
            "The annotated PDF failed its visual check (" + "; ".join(verification["problems"][:3]) + ")."
        )

    markers_path.write_text(
        json.dumps(
            {
                "job_id": job_id,
                "marker_count": len(markers),
                "skipped": skipped,
                "marker_style": settings.annotated_pdf_marker_style,
                "coordinate_system": "normalized_page",
                "origin": "top-left",
                "page_space": "display",
                "index_pages": index_pages,
                "verification": verification,
                "markers": markers,
            },
            indent=2,
        ),
        encoding="utf-8",
    )
    _write_viewer_html(job_id, markers)
    logger.info("Annotated PDF for %s: %s marker(s), %s skipped, saved %s", job_id, len(markers), skipped, destination)
    return destination


def _no_marker_reason(response: ExtractionResponse, skipped: int) -> str:
    located = sum(
        1
        for component in response.components
        for placement in component.placement
        if placement.coordinates is not None or placement.bounding_box is not None
    )
    if not located:
        return (
            "No annotated PDF was generated: no component in this result has a verified position on a plan page."
        )
    return (
        "No annotated PDF was generated: none of the located components met the confidence thresholds "
        f"for marking ({located} position(s) found, {skipped} skipped)."
    )


def _normalized_rect(page: fitz.Page, rect: fitz.Rect) -> dict[str, float]:
    width, height = display_size(page)
    return {
        "x": round(rect.x0 / width, 5),
        "y": round(rect.y0 / height, 5),
        "width": round(rect.width / width, 5),
        "height": round(rect.height / height, 5),
    }


def stampable_page_types(response: ExtractionResponse) -> dict[int, bool]:
    """Which pages may carry markers, from the JSON's page classification only."""
    allowed: dict[int, bool] = {}
    for item in response.processing_metadata.page_classifications or []:
        if item.page_type:
            allowed[item.page] = item.page_type in _STAMPABLE_PAGE_TYPES
        else:
            allowed[item.page] = not item.legend_hint and item.relevance != "non_electrical"
    if not response.processing_metadata.page_classifications:
        return _AllPages()
    return allowed


class _AllPages(dict):
    """Results without page classifications: every page is eligible."""

    def get(self, key: Any, default: Any = None) -> bool:  # type: ignore[override]
        return True


def normalized_box_from_placement(placement: Placement) -> BoundingBox | None:
    """The placement's own box (capped to symbol size), or a symbol-sized pad at its point."""
    max_frac = max(0.008, float(settings.annotated_pdf_max_box_frac))
    box = placement.bounding_box
    if box is not None and box.width > 0 and box.height > 0:
        if not _unit_box_ok(box.x, box.y, box.width, box.height):
            return None
        if box.width <= max_frac * 1.5 and box.height <= max_frac * 1.5:
            return box
        cx = box.x + box.width / 2.0
        cy = box.y + box.height / 2.0
        width = min(box.width, max_frac)
        height = min(box.height, max_frac)
        return BoundingBox(
            x=max(0.0, cx - width / 2.0),
            y=max(0.0, cy - height / 2.0),
            width=width,
            height=height,
            coordinate_system="normalized_page",
        )
    coordinates = placement.coordinates
    if coordinates is None or coordinates.x is None or coordinates.y is None:
        return None
    if not (0.0 <= coordinates.x <= 1.0 and 0.0 <= coordinates.y <= 1.0):
        return None
    width = min(_POINT_BOX_W, max_frac)
    height = min(_POINT_BOX_H, max_frac)
    return BoundingBox(
        x=max(0.0, float(coordinates.x) - width / 2.0),
        y=max(0.0, float(coordinates.y) - height / 2.0),
        width=width,
        height=height,
        coordinate_system="normalized_page",
    )


def _is_wire_like_component(component: Component) -> bool:
    category = (component.category or "").casefold()
    if any(token in category for token in _WIRE_CATEGORY_TOKENS):
        return True
    blob = f"{component.name or ''} {component.type or ''} {component.symbol or ''}"
    return bool(_WIRE_NAME_RE.search(blob))


def component_type_key(component: Component) -> str:
    """Stable identity for color: same switch/fixture type → same key."""
    symbol = (component.symbol or "").strip().casefold()
    if symbol:
        return f"symbol:{symbol}"
    kind = (component.type or component.name or component.component_id or "component").strip().casefold()
    category = (component.category or "").strip().casefold()
    return f"{category}|{kind}"


def color_for_component_type(component: Component) -> tuple[float, float, float]:
    """Distinct hue per component type; identical types share the same color."""
    digest = hashlib.md5(component_type_key(component).encode("utf-8")).hexdigest()
    hue = int(digest[:8], 16) / 0xFFFFFFFF
    red, green, blue = colorsys.hsv_to_rgb(hue, 0.78, 0.92)
    return (red, green, blue)


def marker_label(component: Component) -> str:
    mode = settings.annotated_pdf_label
    if mode == "none":
        return ""
    if mode == "symbol":
        text = component.symbol or component.component_id or component.name or ""
    else:
        text = component.component_id or component.symbol or component.name or ""
    return " ".join(str(text).split())[:28]


def _prioritized_candidates(
    components: list[Component],
    *,
    min_confidence: float,
    min_position_confidence: float,
) -> list[_StampCandidate]:
    """Stampable placements only; marker caps drop lowest-priority last."""
    items: list[_StampCandidate] = []
    for component in components:
        if _is_wire_like_component(component) or component.review_status in _UNSTAMPED_REVIEW:
            continue
        if component.confidence is None or float(component.confidence) < min_confidence:
            continue
        known = 1 if (component.symbol or "").strip() else 0
        for placement in component.placement:
            position_confidence = float(placement.position_confidence or 0.0)
            if position_confidence < min_position_confidence:
                continue
            items.append(
                _StampCandidate(
                    component=component,
                    placement=placement,
                    page_number=int(placement.page),
                    priority=(-float(component.confidence), -known, -position_confidence),
                )
            )
    items.sort(key=lambda item: item.priority)
    return items


def _unit_box_ok(x: float, y: float, width: float, height: float) -> bool:
    if width <= 0 or height <= 0:
        return False
    if not (0.0 <= x <= 1.0 and 0.0 <= y <= 1.0):
        return False
    return x + width <= 1.001 and y + height <= 1.001


def _clamp_rect(rect: fitz.Rect, page_rect: fitz.Rect) -> fitz.Rect | None:
    clipped = fitz.Rect(rect) & page_rect
    if clipped.is_empty or clipped.width < _MIN_RECT_PT or clipped.height < _MIN_RECT_PT:
        return None
    return clipped


def _stamp_marker(
    page: fitz.Page,
    rect: fitz.Rect,
    *,
    color: tuple[float, float, float],
    label: str,
    title: str,
    content: str,
) -> None:
    """Editable/removable marker, label chip, and popup on the same display rect."""
    if settings.annotated_pdf_marker_style == "circle":
        stroke, fill = _CIRCLE_STROKE, _CIRCLE_FILL
        radius = max(rect.width, rect.height) / 2.0 + 1.0
        center = fitz.Point((rect.x0 + rect.x1) / 2.0, (rect.y0 + rect.y1) / 2.0)
        circle = fitz.Rect(center.x - radius, center.y - radius, center.x + radius, center.y + radius)
        fill_annot = page.add_circle_annot(display_rect_to_pdf(page, circle))
        fill_annot.set_colors(stroke=fill, fill=fill)
        fill_annot.set_border(width=0)
        fill_annot.set_opacity(0.35)
        _finish_annot(fill_annot, title=title, content=content)
        stroke_annot = page.add_circle_annot(display_rect_to_pdf(page, circle))
        stroke_annot.set_colors(stroke=stroke, fill=None)
        stroke_annot.set_border(width=1.2)
        stroke_annot.set_opacity(0.95)
        _finish_annot(stroke_annot, title=title, content=content, popup_anchor=circle, page=page)
        chip_color = stroke
        anchor = circle
    else:
        fill_annot = page.add_rect_annot(display_rect_to_pdf(page, rect))
        fill_annot.set_colors(stroke=color, fill=color)
        fill_annot.set_border(width=0)
        fill_annot.set_opacity(0.12)
        _finish_annot(fill_annot, title=title, content=content)
        stroke_annot = page.add_rect_annot(display_rect_to_pdf(page, rect))
        stroke_annot.set_colors(stroke=color, fill=None)
        stroke_annot.set_border(width=1.2)
        stroke_annot.set_opacity(0.95)
        _finish_annot(stroke_annot, title=title, content=content, popup_anchor=rect, page=page)
        chip_color = color
        anchor = rect

    if label:
        _stamp_label(page, anchor, label, chip_color, title=title, details=content)


def _stamp_numbered_marker(
    page: fitz.Page,
    symbol_rect: fitz.Rect,
    *,
    number: int,
    color: tuple[float, float, float],
    occupied: list[fitz.Rect],
    title: str,
    content: str,
    content_rotation: int = 0,
) -> tuple[fitz.Rect, bool]:
    """Thin ring on the symbol plus a small numbered badge beside it, joined by a leader line.

    Drawn as editable PDF annotations so a reviewer can move or delete them. The
    symbol stays visible under the ring. The badge avoids earlier badges and stays
    inside the page; its number reads upright once the sheet content is turned
    upright (``content_rotation``).
    """
    text = str(number)
    font_size = _BADGE_FONT_SIZE
    text_width = fitz.get_text_length(text, fontname="hebo", fontsize=font_size)
    radius = max(_BADGE_RADIUS, text_width / 2.0 + 1.1)
    anchor = fitz.Point((symbol_rect.x0 + symbol_rect.x1) / 2.0, (symbol_rect.y0 + symbol_rect.y1) / 2.0)
    ring = min(_RING_MAX, max(_RING_MIN, max(symbol_rect.width, symbol_rect.height) / 2.0 + 0.8))
    bounds = fitz.Rect(page.rect.x0 + 1, page.rect.y0 + 1, page.rect.x1 - 1, page.rect.y1 - 1)
    center = _badge_position(anchor, radius, ring, bounds, occupied)
    badge = fitz.Rect(center.x - radius, center.y - radius, center.x + radius, center.y + radius)
    outline = tuple(channel * 0.55 for channel in color)

    ring_rect = fitz.Rect(anchor.x - ring, anchor.y - ring, anchor.x + ring, anchor.y + ring)
    ring_annot = page.add_circle_annot(display_rect_to_pdf(page, ring_rect))
    ring_annot.set_colors(stroke=color, fill=None)
    ring_annot.set_border(width=0.7)
    ring_annot.set_opacity(0.95)
    _finish_annot(ring_annot, title=title, content=content, popup_anchor=badge, page=page)

    start = _edge_point(anchor, center, ring)
    end = _edge_point(center, anchor, radius)
    leader = abs(start - end) > 0.3
    if leader:
        line = page.add_line_annot(display_point_to_pdf(page, start), display_point_to_pdf(page, end))
        line.set_colors(stroke=outline)
        line.set_border(width=0.45)
        _finish_annot(line, title=title, content=content)

    badge_annot = page.add_freetext_annot(
        display_rect_to_pdf(page, badge),
        text,
        fontsize=font_size,
        fontname="hebo",
        text_color=(1, 1, 1),
        fill_color=color,
        align=fitz.TEXT_ALIGN_CENTER,
    )
    # Match former insert_text(rotate=page.rotation + content_rotation).
    rotation = (page.rotation + content_rotation) % 360
    if rotation:
        badge_annot.set_rotation(rotation)
    # FreeText "content" is the visible label; keep details in subject so the number stays.
    _finish_annot(
        badge_annot,
        title=title,
        content=text,
        subject=content,
        text_color=(1, 1, 1),
        fill_color=color,
    )
    occupied.append(badge)
    occupied.append(ring_rect)
    return badge, leader


def _finish_annot(
    annot: fitz.Annot,
    *,
    title: str,
    content: str,
    subject: str | None = None,
    popup_anchor: fitz.Rect | None = None,
    page: fitz.Page | None = None,
    text_color: tuple[float, float, float] | None = None,
    fill_color: tuple[float, float, float] | None = None,
) -> None:
    """Shared editable annot metadata; optional popup beside the marker."""
    info = {"title": title, "content": content[:1800]}
    if subject is not None:
        info["subject"] = subject[:1800]
    annot.set_info(**info)
    if popup_anchor is not None and page is not None:
        width, height = display_size(page)
        popup = fitz.Rect(
            min(width - 20, popup_anchor.x1 + 8),
            max(0.0, popup_anchor.y0 - 8),
            min(width, popup_anchor.x1 + 260),
            min(height, popup_anchor.y0 + 140),
        )
        if not popup.is_empty:
            annot.set_popup(display_rect_to_pdf(page, popup))
    annot.set_flags(_ANNOT_FLAGS)
    if text_color is not None or fill_color is not None:
        kwargs: dict[str, Any] = {}
        if text_color is not None:
            kwargs["text_color"] = text_color
        if fill_color is not None:
            kwargs["fill_color"] = fill_color
        annot.update(**kwargs)
    else:
        annot.update()


def _badge_position(
    anchor: fitz.Point,
    radius: float,
    ring: float,
    bounds: fitz.Rect,
    occupied: list[fitz.Rect],
) -> fitz.Point:
    def fits(point: fitz.Point) -> bool:
        rect = fitz.Rect(point.x - radius, point.y - radius, point.x + radius, point.y + radius)
        if not bounds.contains(rect):
            return False
        return not any((rect & other).get_area() > 0.2 for other in occupied)

    base = ring + radius + 1.2
    for distance in (base, base + 2.5 * radius, base + 5.0 * radius):
        for dx, dy in _LEADER_DIRECTIONS:
            point = fitz.Point(anchor.x + dx * distance, anchor.y + dy * distance)
            if fits(point):
                return point
    return fitz.Point(
        min(max(anchor.x + base * 0.71, bounds.x0 + radius), bounds.x1 - radius),
        min(max(anchor.y - base * 0.71, bounds.y0 + radius), bounds.y1 - radius),
    )


def _edge_point(center: fitz.Point, toward: fitz.Point, radius: float) -> fitz.Point:
    dx, dy = toward.x - center.x, toward.y - center.y
    length = (dx * dx + dy * dy) ** 0.5 or 1.0
    return fitz.Point(center.x + dx / length * radius, center.y + dy / length * radius)


def _append_index_pages(
    document: fitz.Document,
    response: ExtractionResponse,
    index_numbers: dict[str, int],
    instance_counts: dict[str, int],
) -> int:
    """Component index after the original pages: marker number → component."""
    if not index_numbers:
        return 0
    by_id = {component.component_id: component for component in response.components}
    rows = sorted(index_numbers.items(), key=lambda item: item[1])
    first = document[0].rect if document.page_count else fitz.Rect(0, 0, 612, 792)
    width, height = max(first.width, first.height), min(first.width, first.height)
    margin, row_height, font = 36.0, 13.0, 7.0
    columns = [("No.", 0), ("Component ID", 34), ("Name", 100), ("Symbol", 330), ("Page / Sheet", 400), ("Qty", 500), ("Marked", 560)]
    scale = (width - 2 * margin) / 620.0
    per_page = max(1, int((height - 2 * margin - 40) // row_height))
    pages = 0
    for start in range(0, len(rows), per_page):
        page = document.new_page(width=width, height=height)
        pages += 1
        page.insert_text(
            fitz.Point(margin, margin),
            "Component index" + (f" (continued {pages})" if pages > 1 else ""),
            fontsize=11,
            fontname="hebo",
        )
        page.insert_text(
            fitz.Point(margin, margin + 13),
            "Marker numbers on the drawing pages refer to the rows below. Marked = instances stamped on plan pages.",
            fontsize=6.5,
            fontname="helv",
            color=(0.35, 0.35, 0.35),
        )
        y = margin + 32
        for label, offset in columns:
            page.insert_text(fitz.Point(margin + offset * scale, y), label, fontsize=font, fontname="hebo")
        for component_id, number in rows[start : start + per_page]:
            y += row_height
            component = by_id.get(component_id)
            if component is None:
                continue
            color = color_for_component_type(component)
            page.draw_circle(fitz.Point(margin + 6, y - 2.4), 4.6, color=None, fill=color)
            label = str(number)
            text_width = fitz.get_text_length(label, fontname="hebo", fontsize=5.5)
            page.insert_text(fitz.Point(margin + 6 - text_width / 2, y - 0.5), label, fontsize=5.5, fontname="hebo", color=(1, 1, 1))
            pages_sheets = sorted(
                {
                    f"{placement.page}" + (f" / {placement.sheet_number}" if placement.sheet_number else "")
                    for placement in component.placement
                    if placement.coordinates is not None or placement.bounding_box is not None
                }
            )
            quantity = component.quantity
            qty = f"{quantity.value:g} {quantity.unit or ''}".strip() if quantity.value is not None else "unknown"
            values = [
                (component_id, 34, 64),
                (component.name, 100, 225),
                (component.symbol or "", 330, 66),
                (", ".join(pages_sheets), 400, 96),
                (qty, 500, 56),
                (str(instance_counts.get(component_id, 0)), 560, 50),
            ]
            for text, offset, max_width in values:
                page.insert_text(
                    fitz.Point(margin + offset * scale, y),
                    _fit_text(str(text), max_width * scale, font),
                    fontsize=font,
                    fontname="helv",
                )
    return pages


def _fit_text(text: str, max_width: float, font_size: float) -> str:
    text = " ".join(text.split())
    if fitz.get_text_length(text, fontname="helv", fontsize=font_size) <= max_width:
        return text
    while text and fitz.get_text_length(text + "…", fontname="helv", fontsize=font_size) > max_width:
        text = text[:-1]
    return text + "…"


def verify_annotated_pdf(
    path: Path,
    *,
    response: ExtractionResponse,
    markers: list[dict[str, Any]],
    expected_pages: int,
    stampable: dict[int, bool],
) -> dict[str, Any]:
    """Reopen the saved file and check what a reviewer would actually see."""
    problems: list[str] = []
    visible = 0
    component_ids = {component.component_id for component in response.components}
    marker_ids: set[str] = set()
    document = fitz.open(path)
    try:
        if document.page_count != expected_pages:
            problems.append(f"expected {expected_pages} page(s), found {document.page_count}")
        for marker in markers:
            label = marker.get("marker_id") or marker.get("component_id")
            if marker.get("marker_id") in marker_ids:
                problems.append(f"duplicate marker id {label}")
            marker_ids.add(marker.get("marker_id"))
            if marker.get("component_id") not in component_ids:
                problems.append(f"marker {label} has no matching JSON component")
            page_number = int(marker.get("page") or 0)
            if not 1 <= page_number <= document.page_count or not stampable.get(page_number, False):
                problems.append(f"marker {label} is on page {page_number}, which is not a plan page")
                continue
            page = document[page_number - 1]
            box = marker.get("marker_rect") or marker.get("bounding_box")
            width, height = display_size(page)
            rect = fitz.Rect(
                box["x"] * width,
                box["y"] * height,
                (box["x"] + box["width"]) * width,
                (box["y"] + box["height"]) * height,
            )
            if not (page.rect + (-0.5, -0.5, 0.5, 0.5)).contains(rect):
                problems.append(f"marker {label} is outside the page")
                continue
            if _colored_pixels(page, rect) >= _MIN_VISIBLE_PIXELS:
                visible += 1
            else:
                problems.append(f"marker {label} is not visible when rendered")
    finally:
        document.close()
    return {
        "passed": not problems,
        "pages": expected_pages,
        "markers_checked": len(markers),
        "markers_visible": visible,
        "problems": problems[:20],
    }


def _colored_pixels(page: fitz.Page, rect: fitz.Rect) -> int:
    pixmap = page.get_pixmap(matrix=fitz.Matrix(3, 3), clip=rect + (-0.5, -0.5, 0.5, 0.5), alpha=False)
    samples = pixmap.samples
    count = 0
    for offset in range(0, len(samples) - 2, pixmap.n):
        red, green, blue = samples[offset], samples[offset + 1], samples[offset + 2]
        if max(red, green, blue) - min(red, green, blue) > 60:
            count += 1
    return count


def _stamp_label(
    page: fitz.Page,
    anchor: fitz.Rect,
    label: str,
    color: tuple[float, float, float],
    *,
    title: str,
    details: str,
) -> None:
    """Editable FreeText chip above the marker, upright in display space on rotated pages too."""
    width, _height = display_size(page)
    chip_height = 9.0
    text_width = fitz.get_text_length(label, fontname="helv", fontsize=_LABEL_FONT_SIZE)
    chip_width = min(width * 0.35, max(12.0, text_width + 6.0))
    top = max(0.0, anchor.y0 - chip_height - 1.0)
    left = min(max(0.0, anchor.x0), width - chip_width)
    chip = fitz.Rect(left, top, left + chip_width, top + chip_height)
    chip_annot = page.add_freetext_annot(
        display_rect_to_pdf(page, chip),
        label,
        fontsize=_LABEL_FONT_SIZE,
        fontname="helv",
        text_color=(1, 1, 1),
        fill_color=color,
        align=fitz.TEXT_ALIGN_LEFT,
    )
    # Match insert_text(rotate=page.rotation): keep the chip readable in display space.
    rotation = page.rotation % 360
    if rotation:
        chip_annot.set_rotation(rotation)
    _finish_annot(
        chip_annot,
        title=title,
        content=label,
        subject=details,
        text_color=(1, 1, 1),
        fill_color=color,
    )


def _marker_record(
    component: Component,
    placement: Placement,
    page: fitz.Page,
    display_rect: fitz.Rect,
    color: tuple[float, float, float],
    detail: str,
) -> dict[str, Any]:
    width, height = display_size(page)
    return {
        "component_id": component.component_id,
        "name": component.name,
        "category": component.category,
        "type": component.type,
        "symbol": component.symbol,
        "quantity": component.quantity.model_dump(mode="json") if component.quantity else None,
        "associated_circuit": component.associated_circuit,
        "associated_panel": component.associated_panel,
        "manufacturer": component.manufacturer,
        "model": component.model,
        "specifications": component.specifications,
        "confidence": component.confidence,
        "review_status": component.review_status,
        "page": placement.page,
        "sheet_number": placement.sheet_number,
        "floor": placement.floor,
        "room": placement.room,
        "evidence": placement.evidence,
        "position_confidence": placement.position_confidence,
        "color": [round(channel, 4) for channel in color],
        "coordinates": placement.coordinates.model_dump(mode="json") if placement.coordinates else None,
        "bounding_box": {
            "x": round(display_rect.x0 / width, 4),
            "y": round(display_rect.y0 / height, 4),
            "width": round(display_rect.width / width, 4),
            "height": round(display_rect.height / height, 4),
            "coordinate_system": "normalized_page",
        },
        "detail": detail,
        "component": component.model_dump(mode="json"),
        "placement": placement.model_dump(mode="json"),
    }


def _component_detail_text(component: Component, placement: Placement) -> str:
    quantity = component.quantity
    qty_bits: list[str] = []
    if quantity is not None:
        if quantity.value is not None:
            qty_bits.append(str(quantity.value))
        if quantity.unit:
            qty_bits.append(quantity.unit)
    lines = [
        f"Name: {component.name}",
        f"ID: {component.component_id}",
        f"Category: {component.category}",
    ]
    if component.type:
        lines.append(f"Type: {component.type}")
    if component.symbol:
        lines.append(f"Symbol: {component.symbol}")
    if qty_bits:
        lines.append(f"Quantity: {' '.join(qty_bits)}")
    if component.associated_panel:
        lines.append(f"Panel: {component.associated_panel}")
    if component.associated_circuit:
        lines.append(f"Circuit: {component.associated_circuit}")
    if component.manufacturer:
        lines.append(f"Manufacturer: {component.manufacturer}")
    if component.model:
        lines.append(f"Model: {component.model}")
    if placement.sheet_number:
        lines.append(f"Sheet: {placement.sheet_number}")
    if placement.floor:
        lines.append(f"Floor: {placement.floor}")
    if placement.room:
        lines.append(f"Room: {placement.room}")
    if placement.page:
        lines.append(f"Page: {placement.page}")
    if component.confidence is not None:
        lines.append(f"Confidence: {component.confidence:.2f}")
    if component.specifications:
        for key, value in list(component.specifications.items())[:8]:
            lines.append(f"{key}: {value}")
    return "\n".join(lines)


def _write_viewer_html(job_id: str, markers: list[dict[str, Any]]) -> None:
    """Companion details panel for the same marker payload as the PDF popups."""
    rows = []
    for index, marker in enumerate(markers, start=1):
        name = _html_escape(str(marker.get("name") or "Component"))
        page = marker.get("page")
        category = _html_escape(str(marker.get("category") or ""))
        symbol = _html_escape(str(marker.get("symbol") or ""))
        detail = _html_escape(str(marker.get("detail") or "")).replace("\n", "<br>")
        rows.append(
            f'<button type="button" class="row" data-index="{index}" '
            f'data-page="{page}">'
            f"<strong>{name}</strong>"
            f'<span class="meta">p.{page} · {category} · {symbol}</span>'
            f'<div class="detail" hidden>{detail}</div>'
            f"</button>"
        )
    html = f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Annotated takeoff {_html_escape(job_id)}</title>
  <style>
    :root {{ color-scheme: light; --ink:#15202b; --muted:#5b6b7a; --line:#d7dee5; --panel:#f7f9fb; --accent:#0b6bcb; }}
    body {{ margin:0; font:14px/1.45 system-ui,sans-serif; color:var(--ink); background:#fff; }}
    header {{ padding:16px 20px; border-bottom:1px solid var(--line); }}
    h1 {{ margin:0 0 6px; font-size:18px; }}
    p {{ margin:0; color:var(--muted); }}
    main {{ display:grid; grid-template-columns:minmax(260px,360px) 1fr; min-height:calc(100vh - 74px); }}
    .list {{ border-right:1px solid var(--line); overflow:auto; max-height:calc(100vh - 74px); }}
    .row {{ display:block; width:100%; text-align:left; border:0; border-bottom:1px solid var(--line);
           background:#fff; padding:12px 14px; cursor:pointer; }}
    .row:hover, .row.active {{ background:var(--panel); }}
    .meta {{ display:block; color:var(--muted); font-size:12px; margin-top:2px; }}
    .panel {{ padding:20px; background:var(--panel); }}
    .panel h2 {{ margin:0 0 10px; font-size:16px; }}
    .empty {{ color:var(--muted); }}
    a {{ color:var(--accent); }}
    @media (max-width: 800px) {{ main {{ grid-template-columns:1fr; }} .list {{ max-height:40vh; }} }}
  </style>
</head>
<body>
  <header>
    <h1>Marked components</h1>
    <p>Click a row for details. In the PDF, click an outline box for the same popup:
      <a href="annotated.pdf" target="_blank" rel="noopener">annotated.pdf</a>
      ({len(markers)} mark(s))</p>
  </header>
  <main>
    <div class="list">{"".join(rows) or '<p class="empty" style="padding:14px">No located placements.</p>'}</div>
    <section class="panel">
      <h2 id="title">Component details</h2>
      <div id="body" class="empty">Select a marked item.</div>
    </section>
  </main>
  <script>
    const title = document.getElementById('title');
    const body = document.getElementById('body');
    document.querySelectorAll('.row').forEach((row) => {{
      row.addEventListener('click', () => {{
        document.querySelectorAll('.row').forEach((r) => r.classList.remove('active'));
        row.classList.add('active');
        title.textContent = row.querySelector('strong')?.textContent || 'Component details';
        body.className = '';
        body.innerHTML = row.querySelector('.detail')?.innerHTML || '';
      }});
    }});
  </script>
</body>
</html>
"""
    (job_output_dir(job_id) / "viewer.html").write_text(html, encoding="utf-8")


def _html_escape(value: str) -> str:
    return (
        value.replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
        .replace("'", "&#39;")
    )
