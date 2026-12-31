"""Legend Structure Analyzer — standalone, debug-only.

Given a legend page, detect its table structure:

    * outer table boundary
    * rows (with the header row flagged)
    * columns
    * symbol column
    * description column

and emit it as structured JSON plus an optional debug overlay image. This is an
analysis/instrumentation tool only:

    * It does NOT modify — and is NOT imported by — the pipeline, the template
      builder, the geometry builder, or the template matcher.
    * It generates NO templates and integrates with NO production stage.
    * It only *reads*: it reuses a few pure helpers from ``template_matcher``
      (grayscale, ink mask, rotation-corrected word boxes, row clustering) by
      import, read-only, and never calls a mutator on them.

Two detection paths, geometry-first:
    1. **Ruling-line grid** (primary) — horizontal/vertical rules are recovered
       by morphology on the ink mask; their positions define the outer boundary,
       row separators and column separators. Works with no text layer at all.
    2. **Word-box fallback** — when a legend has too few rules (a whitespace
       legend), rows are clustered from word boxes and columns from the
       left-edge histogram.

Symbol vs description columns are resolved from ``SYMBOL`` / ``DESCRIPTION``
header words when a text layer exists, else geometrically (leftmost narrow
column = symbols; widest column to its right = descriptions).

Entry points:
    * :func:`analyze_structure` — a :class:`Page` → :class:`TableStructure`.
    * :func:`run` — ingest a PDF read-only, analyze its legend, write overlay.
    * ``python -m app.services.legend_structure_analyzer <file.pdf> [out_dir]``
"""
from __future__ import annotations

import json
import logging
from dataclasses import asdict, dataclass, field
from typing import Any

import numpy as np

from app.services import template_matcher as tm  # read-only helper reuse
from app.services.pdf_ingestion import Document, Page, ingest_pdf

try:
    import cv2
except Exception:  # pragma: no cover - import guard
    cv2 = None

logger = logging.getLogger(__name__)

# Column-header vocabulary used to name columns / find the header row.
_SYMBOL_HEADERS = ("SYMBOL", "SYMBOLS", "MARK", "TYPE", "TAG", "SYM")
_DESC_HEADERS = ("DESCRIPTION", "DESC", "DESCRIPTIONS", "ITEM", "DEVICE", "FIXTURE")
_ANY_HEADER = _SYMBOL_HEADERS + _DESC_HEADERS + (
    "QTY", "QUANTITY", "MANUFACTURER", "CATALOG", "MODEL", "MOUNTING", "REMARKS", "NOTES",
)

_MIN_ROWS = 2
_MIN_COLS = 2


# --------------------------------------------------------------------------- #
# Output model (JSON-serialisable via dataclasses.asdict).                     #
# --------------------------------------------------------------------------- #
@dataclass
class Row:
    index: int
    bbox: tuple[int, int, int, int]  # x, y, w, h (px)
    is_header: bool = False


@dataclass
class Column:
    index: int
    bbox: tuple[int, int, int, int]
    role: str = "unknown"            # "symbol" | "description" | "other"


@dataclass
class TableStructure:
    table_bbox: tuple[int, int, int, int] | None = None
    rows: list[Row] = field(default_factory=list)
    columns: list[Column] = field(default_factory=list)
    symbol_column: Column | None = None
    description_column: Column | None = None
    header_row: Row | None = None
    method: str = "none"             # "ruling_lines" | "word_boxes" | "none"
    page_number: int = 0

    def to_output(self) -> dict[str, Any]:
        """The exact requested JSON shape (plus header_row and audit fields)."""
        return {
            "table_bbox": list(self.table_bbox) if self.table_bbox else None,
            "rows": [asdict(r) for r in self.rows],
            "columns": [asdict(c) for c in self.columns],
            "symbol_column": asdict(self.symbol_column) if self.symbol_column else None,
            "description_column": asdict(self.description_column)
            if self.description_column else None,
            "header_row": asdict(self.header_row) if self.header_row else None,
            "method": self.method,
            "page_number": self.page_number,
        }


# --------------------------------------------------------------------------- #
# Ruling-line detection.                                                       #
# --------------------------------------------------------------------------- #
def _line_centers(ink: np.ndarray, axis: str) -> list[int]:
    """Positions (px) of ruling lines along ``axis`` ('h' → horizontal rules at
    y positions; 'v' → vertical rules at x positions).

    Morphological opening with a long thin kernel isolates rules; projecting the
    result and grouping contiguous high-response bands gives one position per
    rule.
    """
    H, W = ink.shape[:2]
    if axis == "h":
        klen = max(15, W // 25)
        kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (klen, 1))
        lines = cv2.morphologyEx(ink, cv2.MORPH_OPEN, kernel)
        proj = lines.sum(axis=1)                 # per-y ink of horizontal rules
        span = W
    else:
        klen = max(15, H // 25)
        kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (1, klen))
        lines = cv2.morphologyEx(ink, cv2.MORPH_OPEN, kernel)
        proj = lines.sum(axis=0)                 # per-x ink of vertical rules
        span = H

    if proj.max() <= 0:
        return []
    # A real rule spans a good fraction of the table; threshold on absolute span.
    thr = max(0.30 * float(proj.max()), 0.25 * span)
    hot = np.where(proj >= thr)[0]
    if hot.size == 0:
        return []
    centers: list[int] = []
    start = prev = int(hot[0])
    for v in hot[1:]:
        v = int(v)
        if v - prev <= 3:                        # same rule (thick line)
            prev = v
        else:
            centers.append((start + prev) // 2)
            start = prev = v
    centers.append((start + prev) // 2)
    return centers


def _bands(separators: list[int], lo: int, hi: int, min_gap: int) -> list[tuple[int, int]]:
    """Bands between consecutive separators, clipped to ``[lo, hi]``; tiny gaps
    (below ``min_gap``) are dropped."""
    seps = sorted(set([lo] + [s for s in separators if lo < s < hi] + [hi]))
    out: list[tuple[int, int]] = []
    for a, b in zip(seps, seps[1:]):
        if b - a >= min_gap:
            out.append((a, b))
    return out


def _dense_cluster(
    centers: list[int], min_count: int = 5, gap_factor: float = 2.5
) -> tuple[int, int, list[int]] | None:
    """Longest run of *closely-spaced* rule positions — the table body.

    A schedule/legend table is many parallel rules packed close together, whereas
    a sheet border / title-block frame is a few rules far apart. Returning the
    densest run localises the actual table instead of the whole sheet."""
    cs = sorted(set(centers))
    if len(cs) < min_count:
        return None
    gaps = [b - a for a, b in zip(cs, cs[1:])]
    med = sorted(gaps)[len(gaps) // 2] if gaps else 0
    thr = max(2.0, gap_factor * med)
    best = (0, 0)
    start = 0
    for i in range(1, len(cs)):
        if cs[i] - cs[i - 1] > thr:
            if i - start > best[1] - best[0]:
                best = (start, i)
            start = i
    if len(cs) - start > best[1] - best[0]:
        best = (start, len(cs))
    s, e = best
    if e - s < min_count:
        return None
    return cs[s], cs[e - 1], cs[s:e]


def _columns_from_words(
    words: list, x0: int, x1: int, med_h: float
) -> list[tuple[int, int]]:
    """Column bands from vertical whitespace gaps in the word x-occupancy.

    Robust for whitespace legends (no vertical rules): a column boundary is a
    vertical strip that no word crosses, wider than a token gap."""
    if x1 <= x0:
        return []
    occ = np.zeros(x1 - x0 + 1, dtype=np.int32)
    for wx0, _wy0, wx1, _wy1, _t in words:
        a, b = int(max(x0, wx0)) - x0, int(min(x1, wx1)) - x0
        if b > a:
            occ[a:b] += 1
    gap_min = max(6, int(1.2 * med_h))
    seps: list[int] = []
    run = 0
    for i, v in enumerate(occ):
        if v == 0:
            run += 1
        else:
            if run >= gap_min:
                seps.append(x0 + i - run // 2)
            run = 0
    return _bands(seps, x0, x1, max(8, int(med_h)))


# --------------------------------------------------------------------------- #
# Column role + header resolution.                                             #
# --------------------------------------------------------------------------- #
def _words_in(words: list, x0, y0, x1, y1) -> list[str]:
    out = []
    for wx0, wy0, wx1, wy1, t in words:
        if wx0 >= x0 - 2 and wx1 <= x1 + 2 and (wy0 + wy1) / 2.0 >= y0 - 2 and (wy0 + wy1) / 2.0 <= y1 + 2:
            out.append(str(t))
    return out


def _assign_roles(
    columns: list[Column], rows: list[Row], words: list
) -> tuple[Column | None, Column | None, Row | None]:
    """Resolve symbol/description columns and the header row.

    Prefers header words (``SYMBOL`` / ``DESCRIPTION`` …). Falls back to geometry:
    header row = topmost row; symbol column = leftmost; description column = the
    widest column to the right of it.
    """
    sym = desc = None
    header = None

    # Header row: the row with the most header-vocabulary words (else topmost).
    if words and rows:
        best_hits = 0
        for r in rows:
            rx, ry, rw, rh = r.bbox
            texts = [t.upper() for t in _words_in(words, rx, ry, rx + rw, ry + rh)]
            hits = sum(1 for t in texts if any(h in t for h in _ANY_HEADER))
            if hits > best_hits:
                best_hits, header = hits, r
    if header is None and rows:
        header = rows[0]
    if header is not None:
        header.is_header = True

    # Column roles from header words inside each column ∩ header row.
    if words and header is not None:
        hx, hy, hw, hh = header.bbox
        for c in columns:
            cx, cy, cw, ch = c.bbox
            texts = [t.upper() for t in _words_in(words, cx, hy, cx + cw, hy + hh)]
            if any(any(h in t for h in _SYMBOL_HEADERS) for t in texts):
                c.role = "symbol"
                sym = c
            elif any(any(h in t for h in _DESC_HEADERS) for t in texts):
                c.role = "description"
                desc = c

    # Geometric fallback when headers did not name the columns.
    if sym is None and columns:
        sym = min(columns, key=lambda c: c.bbox[0])   # leftmost column
        sym.role = "symbol"
    if desc is None and columns:
        right = [c for c in columns if c is not sym and c.bbox[0] > sym.bbox[0]]
        if right:
            desc = max(right, key=lambda c: c.bbox[2])  # widest to the right
            desc.role = "description"
    for c in columns:
        if c.role == "unknown":
            c.role = "other"
    return sym, desc, header


# --------------------------------------------------------------------------- #
# Analysis entry point.                                                        #
# --------------------------------------------------------------------------- #
def analyze_structure(page: Page) -> TableStructure:
    """Detect the legend table structure on ``page`` (read-only)."""
    struct = TableStructure(page_number=page.number)
    if cv2 is None or page.image is None:
        return struct

    gray = tm._to_gray(page.image)
    ink = tm._binary_ink(gray)
    H, W = gray.shape[:2]
    words = tm._words_px(page, gray)  # [] on raster legends → geometry-only path

    # --- Path 1 (primary when text exists): header-anchored word boxes ---- #
    # Locate the actual legend table via its SYMBOL/DESCRIPTION headers (reusing
    # the proven anchor), then build rows/columns from the words inside that
    # band. This targets the legend panel itself rather than the sheet frame,
    # and the word boxes are already rotation-corrected by _words_px.
    if words:
        region = tm._legend_table_region(words)
        if region is not None:
            sym_left, desc_x, y_top = region
            band = [w for w in words
                    if w[2] >= sym_left - 2 and (w[1] + w[3]) / 2.0 >= y_top - 5]
            if len(band) >= _MIN_ROWS:
                heights = sorted(w[3] - w[1] for w in band if w[3] > w[1])
                med_h = heights[len(heights) // 2] if heights else 10.0
                band = [w for w in band if (w[3] - w[1]) <= 2.5 * med_h]  # drop title text
                x0 = int(sym_left)
                x1 = int(max(w[2] for w in band))
                wrows = tm._cluster_rows(band, med_h)
                y0 = int(min(r["y0"] for r in wrows))
                y1 = int(max(r["y1"] for r in wrows))
                struct.method = "word_boxes"
                struct.table_bbox = (x0, y0, x1 - x0, y1 - y0)
                struct.rows = [
                    Row(i, (x0, int(r["y0"]), x1 - x0, int(r["y1"] - r["y0"])))
                    for i, r in enumerate(wrows)
                ]
                col_bands = _columns_from_words(band, x0, x1, med_h)
                # Guarantee the symbol|description split at the header anchor.
                if not any(c0 <= int(desc_x) <= c1 for c0, c1 in col_bands):
                    col_bands = _bands([int(desc_x)], x0, x1, max(8, int(med_h)))
                struct.columns = [Column(i, (cx0, y0, cx1 - cx0, y1 - y0))
                                  for i, (cx0, cx1) in enumerate(col_bands)]

    # --- Path 2 (no usable word anchor): densest ruling-line grid --------- #
    if not struct.rows:
        hsep = _line_centers(ink, "h")
        vsep = _line_centers(ink, "v")
        hc = _dense_cluster(hsep, min_count=_MIN_ROWS + 1)
        vc = _dense_cluster(vsep, min_count=_MIN_COLS + 1)
        if hc and vc:
            hy0, hy1, hstack = hc
            vx0, vx1, vstack = vc
            struct.method = "ruling_lines"
            struct.table_bbox = (vx0, hy0, vx1 - vx0, hy1 - hy0)
            min_row_h = max(6, (hy1 - hy0) // 80)
            min_col_w = max(10, (vx1 - vx0) // 50)
            row_bands = _bands(hstack, hy0, hy1, min_row_h)
            col_bands = _bands(vstack, vx0, vx1, min_col_w)
            struct.rows = [Row(i, (vx0, ry0, vx1 - vx0, ry1 - ry0))
                           for i, (ry0, ry1) in enumerate(row_bands)]
            struct.columns = [Column(i, (cx0, hy0, cx1 - cx0, hy1 - hy0))
                              for i, (cx0, cx1) in enumerate(col_bands)]

    if not struct.rows or not struct.columns:
        logger.info(
            "legend structure: page %d — no table resolved (words=%d, "
            "rows=%d, cols=%d)",
            page.number, len(words), len(struct.rows), len(struct.columns),
        )
        return struct

    struct.symbol_column, struct.description_column, struct.header_row = _assign_roles(
        struct.columns, struct.rows, words
    )
    logger.info(
        "legend structure: page %d via %s — table=%s rows=%d cols=%d "
        "symbol_col=%s desc_col=%s header_row=%s",
        page.number, struct.method, struct.table_bbox, len(struct.rows),
        len(struct.columns),
        struct.symbol_column.index if struct.symbol_column else None,
        struct.description_column.index if struct.description_column else None,
        struct.header_row.index if struct.header_row else None,
    )
    return struct


# --------------------------------------------------------------------------- #
# Debug overlay.                                                               #
# --------------------------------------------------------------------------- #
def render_overlay(page: Page, struct: TableStructure) -> np.ndarray | None:
    """Return an RGB overlay of the detected structure (debug only)."""
    if cv2 is None or page.image is None:
        return None
    img = page.image.copy()
    if img.ndim == 2:
        img = cv2.cvtColor(img, cv2.COLOR_GRAY2RGB)

    def rect(bbox, color, thick):
        x, y, w, h = bbox
        cv2.rectangle(img, (x, y), (x + w, y + h), color, thick)

    # columns (thin red), rows (thin blue) first so role/table draw on top.
    for c in struct.columns:
        rect(c.bbox, (255, 80, 80), 1)
    for r in struct.rows:
        rect(r.bbox, (80, 80, 255), 1)
    if struct.description_column:
        rect(struct.description_column.bbox, (0, 200, 200), 3)   # cyan
    if struct.symbol_column:
        rect(struct.symbol_column.bbox, (255, 210, 0), 3)        # yellow
    if struct.header_row:
        rect(struct.header_row.bbox, (255, 0, 255), 3)           # magenta
    if struct.table_bbox:
        rect(struct.table_bbox, (0, 220, 0), 3)                  # green outer
    return img


def run(pdf_path: str, out_dir: str | None = None,
        original_name: str = "drawing.pdf") -> dict[str, Any]:
    """Ingest a PDF read-only, analyze its legend, optionally write an overlay.

    Returns the structure JSON; writes ``<out_dir>/legend_structure.png`` and
    ``…/legend_structure.json`` when ``out_dir`` is given. Production untouched.
    """
    from app.services.legend_detector import detect_legend

    document = ingest_pdf(pdf_path, fallback_name=original_name)
    legend = detect_legend(document)
    if legend.page_index is None:
        return {"error": "no legend page"}
    page = document.pages[legend.page_index]
    struct = analyze_structure(page)
    out = struct.to_output()

    if out_dir:
        from pathlib import Path
        from PIL import Image

        d = Path(out_dir)
        d.mkdir(parents=True, exist_ok=True)
        overlay = render_overlay(page, struct)
        if overlay is not None:
            Image.fromarray(overlay).save(d / "legend_structure.png")
        (d / "legend_structure.json").write_text(json.dumps(out, indent=2, default=str))
    return out


if __name__ == "__main__":  # pragma: no cover
    import sys

    logging.basicConfig(level=logging.INFO)
    if len(sys.argv) < 2:
        print("usage: python -m app.services.legend_structure_analyzer <file.pdf> [out_dir]")
        raise SystemExit(2)
    from pathlib import Path

    out = run(sys.argv[1], sys.argv[2] if len(sys.argv) >= 3 else None,
              original_name=Path(sys.argv[1]).name)
    print(json.dumps(out, indent=2, default=str))
