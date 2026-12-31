"""Fill placement coordinates from text that is actually printed on the PDF page."""

from __future__ import annotations

import re
from pathlib import Path

import fitz

from app.schemas.extraction import BoundingBox, Component, Coordinates, Placement
from app.services.page_geometry import display_size, display_words

_TOKEN = re.compile(r"[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*")
_GENERIC = {
    "alarm",
    "cable",
    "conduit",
    "control",
    "convenience",
    "device",
    "electric",
    "electrical",
    "emergency",
    "exit",
    "feeder",
    "fire",
    "fixture",
    "floor",
    "generator",
    "light",
    "lighting",
    "linear",
    "load",
    "motor",
    "mounted",
    "notification",
    "panel",
    "panelboard",
    "pendant",
    "plan",
    "pole",
    "power",
    "receptacle",
    "relay",
    "route",
    "sign",
    "single",
    "switch",
    "wall",
    "wire",
}


def locate_component_placements(pdf_path: Path, components: list[Component]) -> list[Component]:
    """Add a placement box wherever the component tag is printed. Leave unknown positions empty."""
    if not components:
        return components
    try:
        document = fitz.open(pdf_path)
    except Exception:
        return components
    try:
        return [_locate_component(document, component) for component in components]
    finally:
        document.close()


def find_printed_boxes(
    document: fitz.Document,
    component: Component,
    page_number: int,
) -> list[BoundingBox]:
    """Return normalized display-space boxes (origin top-left) for printed tags of this component."""
    terms = _identifier_terms(component)
    phrase = _name_tokens(component.name)
    return [
        BoundingBox(x=x, y=y, width=width, height=height, coordinate_system="normalized_page")
        for x, y, width, height in _boxes_on_page(document, page_number, terms, phrase)
    ]


_SNAP_DIAGONAL_FRACTION = 0.08


def _locate_component(document: fitz.Document, component: Component) -> Component:
    """Prefer printed tag geometry over far LLM guesses; leave blanks empty."""
    terms = _identifier_terms(component)
    phrase = _name_tokens(component.name)
    placements: list[Placement] = []
    located_pages: set[int] = set()
    for placement in component.placement:
        boxes = _boxes_on_page(document, placement.page, terms, phrase)
        if not boxes:
            placements.append(placement)
            continue

        if _has_position(placement):
            if _near_any_printed(placement, boxes):
                # The model point sits by a printed tag; it may be on the glyph itself, so keep it.
                placements.append(
                    placement.model_copy(
                        update={
                            "position_confidence": max(placement.position_confidence or 0.0, 0.85),
                            "evidence": placement.evidence or "vision_near_printed_label",
                        }
                    )
                )
                located_pages.add(placement.page)
                continue
            # Far from every printed tag: replace with ground-truth printed boxes.
            if placement.page in located_pages:
                continue
            located_pages.add(placement.page)
            placements.extend(_placements_at(placement, boxes, position_confidence=0.9))
            continue

        if placement.page in located_pages:
            continue
        located_pages.add(placement.page)
        placements.extend(_placements_at(placement, boxes, position_confidence=0.9))
    return component.model_copy(update={"placement": placements})


def _has_position(placement: Placement) -> bool:
    coordinates = placement.coordinates
    if placement.bounding_box is not None:
        return True
    return coordinates is not None and (coordinates.x is not None or coordinates.y is not None)


def _placement_center(placement: Placement) -> tuple[float, float] | None:
    box = placement.bounding_box
    if box is not None and box.width > 0 and box.height > 0:
        return (float(box.x) + float(box.width) / 2.0, float(box.y) + float(box.height) / 2.0)
    coordinates = placement.coordinates
    if coordinates is None or coordinates.x is None or coordinates.y is None:
        return None
    return (float(coordinates.x), float(coordinates.y))


def _near_any_printed(
    placement: Placement,
    boxes: list[tuple[float, float, float, float]],
    *,
    threshold: float | None = None,
) -> bool:
    center = _placement_center(placement)
    if center is None:
        return False
    limit = _SNAP_DIAGONAL_FRACTION * (2**0.5) if threshold is None else threshold
    mx, my = center
    for x, y, width, height in boxes:
        cx = x + width / 2.0
        cy = y + height / 2.0
        if ((cx - mx) ** 2 + (cy - my) ** 2) ** 0.5 <= limit:
            return True
    return False


def _identifier_terms(component: Component) -> list[str]:
    values: list[str] = []
    symbol = (component.symbol or "").strip()
    if len(symbol) >= 2 and symbol.casefold() not in _GENERIC:
        values.append(symbol)
    for token in _TOKEN.findall(component.name or ""):
        if token.casefold() in _GENERIC:
            continue
        if any(character.isdigit() for character in token) or (token.isupper() and 2 <= len(token) <= 8):
            values.append(token)
    unique: list[str] = []
    seen: set[str] = set()
    for value in values:
        key = value.casefold()
        if key not in seen:
            seen.add(key)
            unique.append(value)
    return unique


def _name_tokens(name: str) -> list[str]:
    return [token.casefold() for token in _TOKEN.findall(name or "")]


_TAG_LINE_MAX_WORDS = 3
_TITLE_BLOCK_X = 0.93


def printed_tag_words(
    page: fitz.Page,
    words: list[tuple] | None = None,
) -> list[tuple[float, float, float, float, str]]:
    """Display-space words that stand alone like plan tags, not words inside sentences.

    A device tag on a plan sits on its own text line (or with one or two other
    short tokens). The same token inside a note or schedule sentence is not an
    installed instance.
    """
    width, height = display_size(page)
    if width <= 0 or height <= 0:
        return []
    raw = list(page.get_text("words") or []) if words is None else list(words)
    line_sizes: dict[tuple[int, int], int] = {}
    for word in raw:
        if len(word) >= 7:
            key = (int(word[5]), int(word[6]))
            line_sizes[key] = line_sizes.get(key, 0) + 1
    converted = display_words(page, raw)
    tags: list[tuple[float, float, float, float, str]] = []
    for original, word in zip(raw, converted):
        if not word[4]:
            continue
        if len(original) >= 7 and line_sizes.get((int(original[5]), int(original[6])), 1) > _TAG_LINE_MAX_WORDS:
            continue
        if word[0] / width > _TITLE_BLOCK_X:
            continue
        tags.append(word)
    return tags


def _boxes_on_page(
    document: fitz.Document,
    page_number: int,
    terms: list[str],
    phrase: list[str],
) -> list[tuple[float, float, float, float]]:
    if page_number < 1 or page_number > document.page_count:
        return []
    wanted = {term.casefold() for term in terms}
    if not wanted:
        return []
    page = document[page_number - 1]
    width, height = display_size(page)
    if width <= 0 or height <= 0:
        return []
    boxes: list[tuple[float, float, float, float]] = []
    for x0, y0, x1, y1, text in printed_tag_words(page):
        if text.casefold() not in wanted:
            continue
        box_width = max((x1 - x0) / width, 0.0001)
        box_height = max((y1 - y0) / height, 0.0001)
        boxes.append((round(x0 / width, 4), round(y0 / height, 4), round(box_width, 4), round(box_height, 4)))
    return boxes


def _placements_at(
    template: Placement,
    boxes: list[tuple[float, float, float, float]],
    *,
    position_confidence: float = 0.9,
) -> list[Placement]:
    located: list[Placement] = []
    for x, y, width, height in boxes:
        center_x = round(min(max(x + width / 2, 0), 1), 4)
        center_y = round(min(max(y + height / 2, 0), 1), 4)
        located.append(
            template.model_copy(
                update={
                    "coordinates": Coordinates(x=center_x, y=center_y, coordinate_system="normalized_page"),
                    "bounding_box": BoundingBox(
                        x=x,
                        y=y,
                        width=width,
                        height=height,
                        coordinate_system="normalized_page",
                    ),
                    "position_confidence": position_confidence,
                    "evidence": "printed_label",
                }
            )
        )
    return located
