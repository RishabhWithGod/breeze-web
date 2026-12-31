"""Text-first electrical legend extraction.

1. Find each symbol name / description from embedded PDF text.
2. Crop only the glyph column to the left of that name.
3. Include small annotations that belong to the glyph (GFI, R, S, 3, D).
4. Save SVG when vectors exist, plus a high-resolution PNG for hashing / RAG.
5. Drop exact duplicate name + image pairs before they are stored.
"""

from __future__ import annotations

import logging
import re
from dataclasses import dataclass
from pathlib import Path

import fitz

from app.schemas.extraction import BoundingBox, LegendSymbol
from app.services.legend_classifier import is_electrical_legend_entry
from app.services.symbol_identity import canonical_label, fingerprint_image
from app.services.symbol_images import absolute_image_path, storage_key_for

logger = logging.getLogger(__name__)

_SKIP_LINE = re.compile(
    r"^(electrical\s+symbol\s+legend|symbol\s+legend|legend|general\s+notes?|"
    r"sheet\s+notes?|north|scale)\s*$",
    re.IGNORECASE,
)
_SECTION_HEADERS = {
    "lighting": "lighting",
    "power": "power",
    "switches": "switches",
    "switch": "switches",
    "fire alarm": "fire_alarm",
    "fire-alarm": "fire_alarm",
    "communications": "communications",
    "grounding": "grounding",
    "distribution": "distribution",
    "devices": "power",
    "receptacles": "power",
    "outlets": "power",
}
_ROW_START = re.compile(
    r'^(?:\d+"|\d+\s*inch|floor\s+outlet|wall\s+outlet|wall\s+gfci|range\s+outlet|'
    r"switch\s*-|keyless|ceiling\s+mounted|can\s*/\s*fan|can/fan|recessed|"
    r"wall\s+mount|duplex|single\s+pole|three-way|dimmer)",
    re.IGNORECASE,
)
_ANNOTATION_TEXT = re.compile(r"^(?:GFI|GFCI|R|S|3|D|WP|WP\/GFI|T|X)$", re.IGNORECASE)
# Compact legend rows sometimes land on one text line: "S Single pole switch R Duplex receptacle".
_COMPACT_LEGEND_ENTRY = re.compile(
    r"([A-Z]{1,4}\d{0,3}[A-Z]?)\s+([A-Za-z][A-Za-z0-9 ./#,&'()-]*?)"
    r"(?=\s+[A-Z]{1,4}\d{0,3}[A-Z]?\s+[A-Za-z]|$)"
)
_CODE_LED_ROW = re.compile(r"^[A-Z]{1,4}\d{0,3}[A-Z]?\s+[A-Za-z]")
# Instruction / schedule / mounting tails that should not remain in the device label.
_LEGEND_NOTE_SPLIT = re.compile(
    r"(?:,|\s[-–—]\s*|\s+)"
    r"(?="
    r"SEE\b|"
    r"PROVIDE\b|"
    r"REFER\b|"
    r"AND\s+ARCHITECTS?\s+RCP\b|"
    r"AS\s+REQUIRED\b|"
    r"FOR\s+LOCATIONS\b|"
    r"FOR\s+FIXTURE\s+INFORMATION\b|"
    r"MOUNT(?:ING)?\s+HEIGHT\b|"
    r"AFF\b|"
    r"A\.F\.F"
    r")",
    re.IGNORECASE,
)
_LEGEND_INSTRUCTION_LINE = re.compile(
    r"^(?:"
    r"SEE\b|PROVIDE\b|REFER\b|AS\s+REQUIRED\b|FOR\s+LOCATIONS\b|"
    r"AND\s+ARCHITECTS?\b|MOUNT(?:ING)?\s+HEIGHT\b|AFF\b|A\.F\.F"
    r")",
    re.IGNORECASE,
)
_PNG_MATRIX = fitz.Matrix(8, 8)
_MAX_SYMBOL_EDGE = 110.0
_MIN_DESCRIPTION_LEN = 8
# Hard cap so a misclassified notes sheet cannot explode into hundreds of crops.
_MAX_LEGEND_ROWS_PER_PAGE = 80
_NON_LEGEND_PAGE_MARKERS = (
    "responsibility matrix",
    "contractor furnished",
    "owner furnished",
)


@dataclass
class _TextLine:
    rect: fitz.Rect
    text: str


@dataclass
class _NameRow:
    name: str
    category: str
    first_line: fitz.Rect
    full_rect: fitz.Rect


@dataclass
class LegendRowCrop:
    symbol: LegendSymbol
    svg_path: str | None
    png_path: str | None
    method: str
    image_hash: str | None


def extract_legend_entries(
    pdf_path: Path,
    page_numbers: list[int],
    output_dir: Path,
) -> list[LegendSymbol]:
    """Find names first, then crop the matching glyph for each name."""
    if not page_numbers:
        return []
    output_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    document = fitz.open(pdf_path)
    results: list[LegendSymbol] = []
    try:
        for page_number in sorted(set(page_numbers)):
            if page_number < 1 or page_number > document.page_count:
                continue
            page = document[page_number - 1]
            page_text = (page.get_text("text") or "").casefold()
            if any(marker in page_text for marker in _NON_LEGEND_PAGE_MARKERS) and not any(
                marker in page_text
                for marker in (
                    "electrical legend",
                    "electrical symbols",
                    "lighting legend",
                    "power legend",
                    "device legend",
                )
            ):
                logger.info("legend page=%s skipped non-legend notes/matrix sheet", page_number)
                continue
            rows = _extract_page_rows(document, page, page_number, output_dir)
            if len(rows) > _MAX_LEGEND_ROWS_PER_PAGE:
                logger.warning(
                    "legend page=%s truncated from %s to %s rows",
                    page_number,
                    len(rows),
                    _MAX_LEGEND_ROWS_PER_PAGE,
                )
                rows = rows[:_MAX_LEGEND_ROWS_PER_PAGE]
            results.extend(row.symbol for row in rows)
            logger.info(
                "legend page=%s names=%s methods=%s",
                page_number,
                len(rows),
                sorted({row.method for row in rows}),
            )
    finally:
        document.close()
    return _dedupe_name_and_image(results)


def _extract_page_rows(
    document: fitz.Document,
    page: fitz.Page,
    page_number: int,
    output_dir: Path,
) -> list[LegendRowCrop]:
    lines = _page_lines(page)
    names = _name_rows(lines)
    if not names:
        return []

    text_column_x = _text_column_x(names)
    drawings = page.get_drawings()
    annotations = _symbol_column_annotations(lines, text_column_x)
    sheet_number = _sheet_number(page)
    crops: list[LegendRowCrop] = []

    for index, row in enumerate(names, start=1):
        if not _keep_row(row):
            continue
        clip = _glyph_clip_for_name(page, row, text_column_x, drawings, annotations)
        if clip is None:
            continue
        clip = _pad_clip(clip, page.rect, pad=3.0)
        svg_key = _save_svg(document, page_number, clip, output_dir / f"p{page_number:04d}-{index:03d}.svg")
        png_key = _save_png(page, clip, output_dir / f"p{page_number:04d}-{index:03d}.png")
        if svg_key is None and png_key is None:
            continue
        image_hash = None
        if png_key:
            absolute = absolute_image_path(png_key)
            fingerprints = fingerprint_image(absolute) if absolute else None
            image_hash = fingerprints[0] if fingerprints else None
        method = "vector_layout" if drawings and _vector_hits(row.first_line, text_column_x, drawings) else "ink_layout"
        box = BoundingBox(
            x=clip.x0 / page.rect.width,
            y=clip.y0 / page.rect.height,
            width=clip.width / page.rect.width,
            height=clip.height / page.rect.height,
        )
        description, legend_note = clean_legend_description(row.name)
        if not description:
            continue
        specs: dict = {}
        if legend_note:
            specs["legend_notes"] = legend_note
        symbol = LegendSymbol(
            symbol=_symbol_code(description) or _symbol_code(row.name),
            description=description,
            category=row.category,
            component_type=_component_type(description, row.category),
            specifications=specs,
            page=page_number,
            sheet_number=sheet_number,
            bounding_box=box,
            confidence=0.96 if method == "vector_layout" else 0.88,
            image_path=png_key or svg_key,
            svg_path=svg_key,
        )
        crops.append(
            LegendRowCrop(
                symbol=symbol,
                svg_path=svg_key,
                png_path=png_key,
                method=method,
                image_hash=image_hash,
            )
        )
    return crops


def _page_lines(page: fitz.Page) -> list[_TextLine]:
    lines: list[_TextLine] = []
    for block in page.get_text("dict").get("blocks", []):
        if block.get("type") != 0:
            continue
        for line in block.get("lines", []):
            text = "".join(span.get("text", "") for span in line.get("spans", [])).strip()
            text = re.sub(r"\s+", " ", text)
            if not text:
                continue
            lines.append(_TextLine(rect=fitz.Rect(line["bbox"]), text=text))
    lines.sort(key=lambda item: (round(item.rect.y0, 1), item.rect.x0))
    return lines


def clean_legend_description(raw: str) -> tuple[str, str | None]:
    """Split a legend row into a short device label and optional mounting/schedule notes.

    Keeps legitimate product wording such as ``WALL MOUNT LIGHT FIXTURE`` while
    removing tails like ``SEE … SCHEDULE`` / ``PROVIDE ALL MOUNTING HARDWARE``.
    """
    text = " ".join((raw or "").split()).strip(" ,;-–—")
    if not text:
        return "", None
    match = _LEGEND_NOTE_SPLIT.search(text)
    if match is None or match.start() < 6:
        return text, None
    head = text[: match.start()].strip(" ,;-–—")
    note = text[match.start() :].strip(" ,;-–—")
    if len(head) < 3:
        return text, None
    return head, note or None


def _name_rows(lines: list[_TextLine]) -> list[_NameRow]:
    """Build symbol names first. Instruction wrap lines are not glued into the label."""
    # Stay neutral until a real legend section header is seen. Defaulting to
    # "electrical" previously kept every notes-page prose row via category match.
    category = "general"
    rows: list[_NameRow] = []
    current: _NameRow | None = None

    for line in lines:
        header = _section_header(line.text)
        if header:
            if current is not None:
                rows.append(current)
                current = None
            category = header
            continue
        if _SKIP_LINE.match(line.text):
            continue
        if _ANNOTATION_TEXT.match(line.text):
            # Glyph annotations are handled while cropping, not as names.
            continue
        if "legend" in line.text.casefold() and len(line.text) < 40:
            continue

        split_names = _split_compact_legend_names(line.text)
        if len(split_names) > 1:
            if current is not None:
                rows.append(current)
                current = None
            for name in split_names:
                rows.append(
                    _NameRow(
                        name=name,
                        category=category,
                        first_line=fitz.Rect(line.rect),
                        full_rect=fitz.Rect(line.rect),
                    )
                )
            continue
        starts_row = bool(_ROW_START.match(line.text)) or _starts_symbol_code_row(line.text) or (
            current is None and len(line.text) >= _MIN_DESCRIPTION_LEN
        )
        if current is not None and not starts_row and _is_continuation(current, line):
            # Do not glue schedule/mounting wrap lines into the device label; notes
            # that already sit on the same PDF line are split later by clean_legend_description.
            if not _LEGEND_INSTRUCTION_LINE.match(line.text):
                current.name = f"{current.name} {line.text}".strip()
                current.full_rect |= line.rect
            continue
        if current is not None:
            rows.append(current)
        if len(line.text) < _MIN_DESCRIPTION_LEN and not starts_row:
            current = None
            continue
        if _LEGEND_INSTRUCTION_LINE.match(line.text) and current is None:
            continue
        current = _NameRow(
            name=line.text,
            category=category,
            first_line=fitz.Rect(line.rect),
            full_rect=fitz.Rect(line.rect),
        )
    if current is not None:
        rows.append(current)
    return rows


def _starts_symbol_code_row(text: str) -> bool:
    match = _CODE_LED_ROW.match(text or "")
    if match is None:
        return False
    code = (text or "").split(None, 1)[0]
    return _looks_like_symbol_code(code)


# English / note fragments that OCR often lifts as fake legend codes.
_PROSE_SYMBOL_CODES = frozenset(
    {
        "SEE",
        "AND",
        "FOR",
        "THE",
        "ALL",
        "WITH",
        "FROM",
        "RCP",
        "PDF",
        "OF",
        "TO",
        "NO",
        "PE",
        "OR",
        "ON",
        "IN",
        "AT",
        "BY",
        "BE",
        "AS",
        "IF",
        "IS",
        "IT",
        "AN",
        "AM",
        "WE",
        "US",
        "UP",
        "DO",
        "SO",
        "THRU",
        "THUS",
        "NOTE",
        "NOT",
        "PER",
        "VIA",
    }
)


def _looks_like_symbol_code(code: str) -> bool:
    """Accept compact legend marks (S, R, L1, S3). Reject prose tokens (SEE, OF, NO)."""
    token = (code or "").strip().upper()
    if not token or token in _PROSE_SYMBOL_CODES:
        return False
    if len(token) <= 2:
        return True
    return len(token) <= 4 and any(ch.isdigit() for ch in token)


def _split_compact_legend_names(text: str) -> list[str]:
    """Split one PDF text line that contains multiple CODE + description pairs."""
    matches = list(_COMPACT_LEGEND_ENTRY.finditer(text or ""))
    if len(matches) < 2:
        return []
    if matches[0].start() > 2:
        return []
    if any(not _looks_like_symbol_code(match.group(1)) for match in matches):
        return []
    names: list[str] = []
    for match in matches:
        code = match.group(1).strip()
        description = match.group(2).strip(" -")
        if not description or len(description) < 3:
            continue
        # Keep description as the legend name; code is recovered later by _symbol_code.
        if description.casefold().startswith(code.casefold()):
            names.append(description)
        else:
            names.append(f"{code} {description}".strip())
    return names if len(names) > 1 else []


def _is_continuation(current: _NameRow, line: _TextLine) -> bool:
    if (
        _section_header(line.text)
        or _SKIP_LINE.match(line.text)
        or _ROW_START.match(line.text)
        or _starts_symbol_code_row(line.text)
        or _LEGEND_INSTRUCTION_LINE.match(line.text)
    ):
        return False
    if _split_compact_legend_names(line.text):
        return False
    # If the next line is clearly schedule/mounting prose, do not extend the device label.
    cleaned, note = clean_legend_description(line.text)
    if note and cleaned and len(cleaned) < 8:
        return False
    if abs(line.rect.x0 - current.first_line.x0) > 22:
        return False
    if line.rect.y0 - current.full_rect.y1 > 12:
        return False
    return True


def _text_column_x(rows: list[_NameRow]) -> float:
    xs = sorted(row.first_line.x0 for row in rows)
    return xs[len(xs) // 2]


def _symbol_column_annotations(lines: list[_TextLine], text_column_x: float) -> list[_TextLine]:
    return [line for line in lines if line.rect.x1 <= text_column_x - 2 and _ANNOTATION_TEXT.match(line.text)]


def _keep_row(row: _NameRow) -> bool:
    if row.category in {"lighting", "power", "switches", "fire_alarm", "distribution", "grounding"}:
        return True
    # Outside a known electrical section, require electrical wording in the label.
    return is_electrical_legend_entry(row.name, None)


def _glyph_clip_for_name(
    page: fitz.Page,
    row: _NameRow,
    text_column_x: float,
    drawings: list[dict],
    annotations: list[_TextLine],
) -> fitz.Rect | None:
    """Crop by the first name line only, so wrapped text does not swallow neighboring glyphs."""
    band = row.first_line
    vector = _vector_hits(band, text_column_x, drawings)
    ink = _ink_symbol_rect(page, band, text_column_x)
    clip: fitz.Rect | None = None
    if vector:
        clip = vector[0]
        for rect in vector[1:]:
            clip |= rect
    if ink is not None:
        clip = ink if clip is None else (clip | ink)
    for note in annotations:
        if note.rect.y1 < band.y0 - 8 or note.rect.y0 > band.y1 + 8:
            continue
        if note.rect.x0 < text_column_x - 140:
            continue
        clip = note.rect if clip is None else (clip | note.rect)
    if clip is None:
        # Last resort: fixed slot immediately left of the name.
        height = max(band.height, 14)
        clip = fitz.Rect(
            max(page.rect.x0, text_column_x - height * 2.2),
            band.y0 - height * 0.35,
            text_column_x - 4,
            band.y1 + height * 0.35,
        )
    # Never include the description text column.
    clip.x1 = min(clip.x1, text_column_x - 2)
    if clip.width < 4 or clip.height < 4:
        return None
    if clip.width > _MAX_SYMBOL_EDGE:
        clip.x0 = clip.x1 - _MAX_SYMBOL_EDGE
    if clip.height > _MAX_SYMBOL_EDGE:
        mid = (clip.y0 + clip.y1) / 2
        clip.y0 = mid - _MAX_SYMBOL_EDGE / 2
        clip.y1 = mid + _MAX_SYMBOL_EDGE / 2
    return clip & page.rect


def _vector_hits(band: fitz.Rect, text_column_x: float, drawings: list[dict]) -> list[fitz.Rect]:
    band_top = band.y0 - 10
    band_bot = band.y1 + 10
    hits: list[fitz.Rect] = []
    for drawing in drawings:
        rect = fitz.Rect(drawing.get("rect"))
        if rect.is_empty or rect.x1 >= text_column_x - 1:
            continue
        if rect.y1 < band_top or rect.y0 > band_bot:
            continue
        if rect.width > _MAX_SYMBOL_EDGE or rect.height > _MAX_SYMBOL_EDGE:
            continue
        if rect.x0 < text_column_x - 150:
            continue
        hits.append(rect)
    return hits


def _ink_symbol_rect(page: fitz.Page, band: fitz.Rect, text_column_x: float) -> fitz.Rect | None:
    left = max(page.rect.x0, text_column_x - 100)
    top = max(page.rect.y0, band.y0 - 12)
    bottom = min(page.rect.y1, band.y1 + 12)
    right = max(left + 8, text_column_x - 3)
    probe = fitz.Rect(left, top, right, bottom)
    if probe.width < 4 or probe.height < 4:
        return None
    pixmap = page.get_pixmap(matrix=_PNG_MATRIX, clip=probe, alpha=False)
    samples = pixmap.samples
    width, height, n = pixmap.width, pixmap.height, pixmap.n
    min_x, min_y, max_x, max_y = width, height, -1, -1
    threshold = 248
    for y in range(height):
        row = y * width * n
        for x in range(width):
            i = row + x * n
            if samples[i] < threshold or samples[i + 1] < threshold or samples[i + 2] < threshold:
                min_x = min(min_x, x)
                min_y = min(min_y, y)
                max_x = max(max_x, x)
                max_y = max(max_y, y)
    if max_x < min_x:
        return None
    # Ignore sparse noise (a few dirty pixels).
    if (max_x - min_x) * (max_y - min_y) < 20:
        return None
    scale_x = probe.width / width
    scale_y = probe.height / height
    return fitz.Rect(
        probe.x0 + min_x * scale_x,
        probe.y0 + min_y * scale_y,
        probe.x0 + (max_x + 1) * scale_x,
        probe.y0 + (max_y + 1) * scale_y,
    )


def _pad_clip(clip: fitz.Rect, page_rect: fitz.Rect, pad: float = 2.0) -> fitz.Rect:
    return fitz.Rect(
        max(page_rect.x0, clip.x0 - pad),
        max(page_rect.y0, clip.y0 - pad),
        min(page_rect.x1, clip.x1 + pad),
        min(page_rect.y1, clip.y1 + pad),
    )


def _save_svg(document: fitz.Document, page_number: int, clip: fitz.Rect, destination: Path) -> str | None:
    try:
        destination.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        tiny = fitz.open()
        try:
            page = tiny.new_page(width=max(clip.width, 1), height=max(clip.height, 1))
            page.show_pdf_page(page.rect, document, page_number - 1, clip=clip)
            svg = page.get_svg_image(text_as_path=True)
        finally:
            tiny.close()
        if not svg or "<svg" not in svg:
            return None
        destination.write_text(svg, encoding="utf-8")
    except Exception:
        logger.warning("svg legend crop failed for page %s", page_number)
        return None
    return storage_key_for(destination)


def _save_png(page: fitz.Page, clip: fitz.Rect, destination: Path) -> str | None:
    try:
        destination.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        page.get_pixmap(matrix=_PNG_MATRIX, clip=clip, alpha=False).save(destination)
    except Exception:
        return None
    if not destination.is_file() or destination.stat().st_size == 0:
        destination.unlink(missing_ok=True)
        return None
    return storage_key_for(destination)


def _sheet_number(page: fitz.Page) -> str | None:
    text = page.get_text("text")[:2000]
    match = re.search(r"\b([A-Z]?\d{0,2}E\d{2,3}[A-Z]?)\b", text)
    return match.group(1) if match else None


def _section_header(text: str) -> str | None:
    folded = re.sub(r"[^a-z0-9\s-]+", "", text.casefold()).strip()
    return _SECTION_HEADERS.get(folded)


def _symbol_code(description: str) -> str | None:
    match = re.match(r'^(\d+")', description.strip())
    if match:
        return match.group(1)
    match = re.match(r"^([A-Z]{1,4}\d{0,3})\b", description.strip())
    if match is None:
        return None
    code = match.group(1)
    return code if _looks_like_symbol_code(code) else None


def _component_type(description: str, category: str) -> str:
    folded = description.casefold()
    if "recessed" in folded:
        return "Recessed light fixture"
    if "wall mount" in folded:
        return "Wall mount light fixture"
    if "pendant" in folded:
        return "Pendant light"
    if "keyless" in folded:
        return "Keyless light fixture"
    if "can/fan" in folded or "can / fan" in folded:
        return "Can/fan light fixture"
    if "gfci" in folded or "gfi" in folded:
        return "GFCI outlet"
    if "range outlet" in folded:
        return "Range outlet"
    if "floor outlet" in folded:
        return "Floor outlet"
    if "wall outlet" in folded or "outlet" in folded:
        return "Wall outlet"
    if "three-way" in folded or "three way" in folded:
        return "Three-way switch"
    if "dimmer" in folded:
        return "Dimmer switch"
    if "switch" in folded:
        return "Switch"
    return category.replace("_", " ").title()


def _dedupe_name_and_image(symbols: list[LegendSymbol]) -> list[LegendSymbol]:
    """One stored row per legend name. Exact same name+image never repeats.

    Legend sheets often list the same pendant/outlet name more than once. Keep the
    first cropped glyph. A truly different drawing for the same name can be added
    later from the admin panel as another variant.
    """
    ordered: list[LegendSymbol] = []
    seen_names: set[str] = set()
    seen_name_image: set[tuple[str, str]] = set()
    for symbol in symbols:
        name = canonical_label(symbol.description)
        if not name:
            continue
        absolute = absolute_image_path(symbol.image_path) or absolute_image_path(symbol.svg_path)
        image_hash = ""
        if absolute is not None:
            fingerprints = fingerprint_image(absolute)
            image_hash = fingerprints[0] if fingerprints else ""
        if image_hash and (name, image_hash) in seen_name_image:
            continue
        if name in seen_names:
            continue
        seen_names.add(name)
        if image_hash:
            seen_name_image.add((name, image_hash))
        ordered.append(symbol)
    return ordered


def merge_legend_sources(layout: list[LegendSymbol], model: list[LegendSymbol]) -> list[LegendSymbol]:
    """Prefer layout crops; keep model rows only when layout missed the name."""
    merged = list(layout)
    seen = {canonical_label(item.description) for item in layout}
    for item in model:
        name = canonical_label(item.description)
        if not name or name in seen:
            continue
        seen.add(name)
        merged.append(item)
    return _dedupe_name_and_image(merged)


def legend_page_numbers(classifications: list, pages: list) -> list[int]:
    selected = {item.page_number for item in classifications if getattr(item, "legend_hint", False)}
    page_text = {page.page_number: page.text or "" for page in pages}
    for item in classifications:
        if item.page_number in selected:
            continue
        text = page_text.get(item.page_number, "").casefold()
        strong = any(
            marker in text
            for marker in (
                "electrical legend",
                "electrical symbols",
                "lighting symbols",
                "power symbols",
                "lighting legend",
                "power legend",
                "device legend",
                "fire alarm legend",
            )
        )
        weak = (
            ("symbol legend" in text or "symbol schedule" in text or "symbol list" in text)
            and any(hint in text for hint in ("lighting", "electrical", "power", "switch", "fire alarm"))
            and not any(marker in text for marker in _NON_LEGEND_PAGE_MARKERS)
        )
        generic = (
            "legend" in text
            and any(hint in text for hint in ("lighting", "electrical", "power", "switch"))
            and not any(marker in text for marker in _NON_LEGEND_PAGE_MARKERS)
        )
        if (strong or weak or generic) and getattr(item, "relevance", None) in {"electrical", "uncertain"}:
            selected.add(item.page_number)
    return sorted(selected)
