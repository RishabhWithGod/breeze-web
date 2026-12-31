"""Stage 3 (primary) — vector symbol extraction.

Electrical symbols in CAD-exported PDFs are usually vector primitives (small
circles, arcs, rectangles, line groups). PyMuPDF, however, also returns a flood
of *non-symbol* vector paths: dimension dots, CAD anchor/grip points, leader and
witness lines, arrowheads, and hatch / poché fill patterns. Counting those
naively massively over-reports devices (we have seen 5,000+ "symbols" on a
3-sheet plan).

This stage therefore does five things, in order:

1. **Page filter** — skip sheets that carry no installed devices (legend,
   specifications, schedules, riser, forms, …) using the *same* classification
   template matching uses (``Page.is_template_candidate``). Only drawing/plan
   sheets are searched.
2. **Extract** a glyph candidate (bbox + shape signature) from every path.
3. **Filter** out everything that cannot be a discrete device symbol:
     * objects smaller than a configurable threshold  -> CAD anchors / dim dots
     * tiny circles / tiny filled polygons             -> dim markers / stipple
     * extreme aspect ratios                           -> leader / dimension lines
     * dense clusters of tiny fills in one cell         -> hatch / poché patterns
4. **Cluster** the surviving fragments (deterministic, union-find on centre
   proximity) so the several paths making up one device collapse into a single
   detection, and near-duplicates are removed.
5. **Classify** each glyph into a real electrical class, constrained to the
   classes the **legend page is the source of truth for**. A nearby text label
   is preferred but is now *validated* against the glyph's geometry, and every
   detection carries a confidence derived from geometry quality, the
   classification path, and label proximity.

All size thresholds live in :class:`app.config.Settings` and are expressed in
PDF points so they are DPI-independent. Coordinates are returned in the rendered
raster space (points x page scale) so they line up with template / vision
detections.

The public API (``extract_vector_symbols``) and its return type
(``list[SymbolDetection]``) are unchanged; only classification quality and which
pages are searched differ.
"""
from __future__ import annotations

import logging
from dataclasses import dataclass, replace

from app.config import get_settings
from app.models.schemas import BoundingBox, SymbolDetection
from app.services.legend_detector import (
    DEFAULT_CLASSES,
    LegendResult,
    classify_label,
)
from app.services.pdf_ingestion import Document, Page

logger = logging.getLogger(__name__)

# --- classification tuning (all geometry-only, DPI-independent) ------------ #
_NEAR_SQUARE = 1.7          # aspect at/below which a glyph is "near square"
_CIRCLE_MIN_CURVES = 2      # a circular device is drawn from >= this many curves
_CIRCLE_MAX_LINE_RATIO = 4.0  # reject a "circle" swamped by line segments
_CIRCLE_MAX_SIZE_PT = 28.0  # a receptacle/luminaire glyph is compact
_PANEL_BIG_PT = 24.0        # rect at/above this (or non-square) reads as a panel
_LABEL_MIN_PROX = 0.0       # keep any in-radius label; proximity feeds confidence
# Per-page, per-class SHAPE-ONLY sanity cap. A discrete-device plan emits at most
# a few dozen shape-only (label-less) glyphs of one class per page; a page that
# emits more than this of a single class is a repeating pattern field — a ceiling
# grid, architectural/structural grid, square-tile pattern or hatch — not real
# devices. Its shape-only detections are dropped (requirement: do not classify
# generic grids). Label-corroborated detections are NEVER capped, so genuine
# labelled fixtures are always kept.
_SHAPE_ONLY_PAGE_CAP = 40


# --------------------------------------------------------------------------- #
# Candidate glyph (geometry in PDF points)
# --------------------------------------------------------------------------- #
@dataclass
class _Candidate:
    x0: float
    y0: float
    x1: float
    y1: float
    n_curves: int = 0
    n_lines: int = 0
    n_rects: int = 0
    filled: bool = False

    @property
    def w(self) -> float:
        return self.x1 - self.x0

    @property
    def h(self) -> float:
        return self.y1 - self.y0

    @property
    def cx(self) -> float:
        return (self.x0 + self.x1) / 2.0

    @property
    def cy(self) -> float:
        return (self.y0 + self.y1) / 2.0

    @property
    def area(self) -> float:
        return self.w * self.h

    @property
    def aspect(self) -> float:
        lo, hi = sorted((abs(self.w), abs(self.h)))
        return (hi / lo) if lo > 0 else 999.0

    @property
    def n_strokes(self) -> int:
        return self.n_curves + self.n_lines + self.n_rects

    @property
    def curve_ratio(self) -> float:
        """Fraction of drawing items that are curves (0 = all lines/rects)."""
        denom = self.n_curves + self.n_lines
        return (self.n_curves / denom) if denom > 0 else 0.0


@dataclass
class VectorStats:
    """Per-run telemetry, surfaced in logs and ``vector_debug.json``."""

    raw: int = 0
    dropped_size: int = 0
    dropped_aspect: int = 0
    dropped_hatch: int = 0
    dropped_no_geometry: int = 0
    dropped_unclassified: int = 0
    dropped_grid: int = 0
    clusters: int = 0
    final: int = 0
    pages_searched: int = 0
    pages_skipped: int = 0
    per_class: dict[str, int] | None = None

    def as_dict(self) -> dict:
        return {
            "raw_vectors_detected": self.raw,
            "filtered_too_small": self.dropped_size,
            "filtered_bad_aspect": self.dropped_aspect,
            "filtered_hatch_pattern": self.dropped_hatch,
            "filtered_no_geometry": self.dropped_no_geometry,
            "filtered_unclassified": self.dropped_unclassified,
            "filtered_grid_explosion": self.dropped_grid,
            "glyph_clusters": self.clusters,
            "final_symbols_counted": self.final,
            "pages_searched": self.pages_searched,
            "pages_skipped": self.pages_skipped,
            "per_class": self.per_class or {},
        }


# --------------------------------------------------------------------------- #
# Geometry extraction
# --------------------------------------------------------------------------- #
def _bbox_of_items(items) -> tuple[float, float, float, float] | None:
    xs: list[float] = []
    ys: list[float] = []
    for it in items:
        for pt in it[1:]:
            if hasattr(pt, "x") and hasattr(pt, "y"):  # a Point
                xs.append(pt.x)
                ys.append(pt.y)
            elif hasattr(pt, "x0"):  # a Rect
                xs.extend([pt.x0, pt.x1])
                ys.extend([pt.y0, pt.y1])
            elif hasattr(pt, "ul"):  # a Quad -> use its bounding Rect
                r = pt.rect
                xs.extend([r.x0, r.x1])
                ys.extend([r.y0, r.y1])
            elif isinstance(pt, (tuple, list)) and len(pt) >= 2:
                try:
                    xs.append(float(pt[0]))
                    ys.append(float(pt[1]))
                except (TypeError, ValueError):
                    pass
    if not xs or not ys:
        return None
    return min(xs), min(ys), max(xs), max(ys)


def _candidate(drawing: dict) -> _Candidate | None:
    items = drawing.get("items", [])
    bbox = _bbox_of_items(items)
    if bbox is None:
        rect = drawing.get("rect")
        if rect is None:
            return None
        if not hasattr(rect, "x0") and hasattr(rect, "rect"):
            rect = rect.rect
        bbox = (rect.x0, rect.y0, rect.x1, rect.y1)
    x0, y0, x1, y1 = bbox
    return _Candidate(
        x0=x0,
        y0=y0,
        x1=x1,
        y1=y1,
        n_curves=sum(1 for it in items if it[0] == "c"),
        n_lines=sum(1 for it in items if it[0] == "l"),
        n_rects=sum(1 for it in items if it[0] == "re"),
        filled=bool(drawing.get("fill")),
    )


# --------------------------------------------------------------------------- #
# Page filtering (same classification template matching uses)
# --------------------------------------------------------------------------- #
def _skip_reason(page: Page, legend: LegendResult | None) -> str | None:
    """Return why ``page`` should be skipped for vector search, or ``None``.

    Mirrors the template-matching page filter: the legend page and any sheet
    whose classified type is not a drawing/plan (specification, schedule, riser,
    forms, cover, index, …) is skipped. Pages that were never classified (older
    documents or hand-built test fixtures) are searched, preserving behaviour.
    """
    if (
        legend is not None
        and getattr(legend, "page_index", None) is not None
        and page.index == legend.page_index
    ):
        return "legend"
    ptype = getattr(page, "page_type", "") or ""
    if ptype and not page.is_template_candidate:
        return ptype
    return None


# --------------------------------------------------------------------------- #
# Filters
# --------------------------------------------------------------------------- #
def _passes_size(c: _Candidate, s) -> bool:
    return (
        c.w >= s.vector_min_dim_pt
        and c.h >= s.vector_min_dim_pt
        and max(c.w, c.h) <= s.vector_max_dim_pt
        and s.vector_min_area_pt <= c.area <= s.vector_max_area_pt
    )


def _drop_hatch(cands: list[_Candidate], s) -> tuple[list[_Candidate], int]:
    """Drop candidates sitting in over-dense grid cells (hatch / stipple).

    Discrete devices are spatially sparse; hatch and poché fills pack many tiny
    identical paths into a small area. Any cell holding more than
    ``vector_hatch_cell_max`` candidates is treated as a fill pattern.
    """
    cell = s.vector_hatch_cell_pt
    buckets: dict[tuple[int, int], list[int]] = {}
    for i, c in enumerate(cands):
        key = (int(c.cx // cell), int(c.cy // cell))
        buckets.setdefault(key, []).append(i)
    drop: set[int] = set()
    for idxs in buckets.values():
        if len(idxs) > s.vector_hatch_cell_max:
            drop.update(idxs)
    kept = [c for i, c in enumerate(cands) if i not in drop]
    return kept, len(drop)


# --------------------------------------------------------------------------- #
# Clustering (deterministic, union-find on centre proximity)
# --------------------------------------------------------------------------- #
def _cluster(cands: list[_Candidate], merge_pt: float) -> list[_Candidate]:
    """Merge fragments of one glyph (and de-duplicate overlaps) into single
    glyphs. Deterministic: candidates are processed in a stable spatial order and
    grouped by transitive centre proximity via union-find, so the result does not
    depend on the order PyMuPDF happened to emit paths in (unlike the previous
    greedy first-match merge). Runs after filtering, so the input is small."""
    n = len(cands)
    if n == 0:
        return []

    order = sorted(
        range(n),
        key=lambda i: (cands[i].cx, cands[i].cy, cands[i].x0, cands[i].y0),
    )
    parent = list(range(n))

    def find(i: int) -> int:
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    def union(a: int, b: int) -> None:
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[max(ra, rb)] = min(ra, rb)

    # transitive proximity grouping (Chebyshev distance on centres)
    for a in range(n):
        i = order[a]
        for b in range(a + 1, n):
            j = order[b]
            if cands[j].cx - cands[i].cx > merge_pt:
                break  # sorted by cx: no further j can be within merge_pt in x
            if abs(cands[i].cy - cands[j].cy) <= merge_pt:
                union(i, j)

    groups: dict[int, list[int]] = {}
    for i in order:
        groups.setdefault(find(i), []).append(i)

    clusters: list[_Candidate] = []
    for root in sorted(groups, key=lambda r: (cands[r].cx, cands[r].cy)):
        members = groups[root]
        g = replace(cands[members[0]])
        for k in members[1:]:
            c = cands[k]
            g.x0, g.y0 = min(g.x0, c.x0), min(g.y0, c.y0)
            g.x1, g.y1 = max(g.x1, c.x1), max(g.y1, c.y1)
            g.n_curves += c.n_curves
            g.n_lines += c.n_lines
            g.n_rects += c.n_rects
            g.filled = g.filled or c.filled
        clusters.append(g)
    return clusters


# --------------------------------------------------------------------------- #
# Classification
# --------------------------------------------------------------------------- #
def _nearest_label(glyph: _Candidate, words) -> tuple[float, str, float] | None:
    """Nearest in-radius text label mapping to a canonical class.

    Returns ``(distance, class, radius)`` for the closest qualifying label, or
    ``None``. Distance is Manhattan; radius scales with glyph size.
    """
    radius = max(14.0, max(glyph.w, glyph.h) * 1.6)
    best: tuple[float, str, float] | None = None
    for (wx0, wy0, wx1, wy1, word) in words:
        wcx, wcy = (wx0 + wx1) / 2.0, (wy0 + wy1) / 2.0
        dist = abs(wcx - glyph.cx) + abs(wcy - glyph.cy)
        if dist > radius:
            continue
        cls = classify_label(word)
        if cls and (best is None or dist < best[0]):
            best = (dist, cls, radius)
    return best


def _shape_class(glyph: _Candidate) -> str | None:
    """Best-effort canonical class from the glyph's vector signature alone.

    The circular-device branch (duplex outlet / light fixture) is now strict: a
    glyph is treated as a circular device only when it is genuinely curve-based
    (``curve_ratio`` high enough that line segments do not swamp it), compact,
    and near-square. This replaces the old ``filled + curves>=2`` catch-all that
    mislabelled every filled, line-dense blob (e.g. a filled disc drawn from 4
    curves + 228 line segments) as a duplex outlet.
    """
    near_square = glyph.aspect <= _NEAR_SQUARE
    size = max(glyph.w, glyph.h)

    # rectangles -> panel (big / non-square) or junction box (small square)
    if glyph.n_rects >= 1 and glyph.n_curves == 0:
        big = size >= _PANEL_BIG_PT
        return "panel" if (big or not near_square) else "junction box"

    # circular device: curve-based, not line-swamped, compact, near-square
    curve_based = (
        glyph.n_curves >= _CIRCLE_MIN_CURVES
        and glyph.n_lines <= _CIRCLE_MAX_LINE_RATIO * glyph.n_curves
    )
    compact = size <= _CIRCLE_MAX_SIZE_PT
    if curve_based and near_square and compact:
        # filled disc -> receptacle; open ring -> luminaire
        return "duplex outlet" if glyph.filled else "light fixture"

    # open line grid (no curves, not filled) -> a luminaire symbol
    if (
        glyph.n_curves == 0
        and glyph.n_lines >= 4
        and near_square
        and compact
        and not glyph.filled
    ):
        return "light fixture"
    return None


def _geom_quality(glyph: _Candidate) -> float:
    """Geometry-quality score in [0, 1]: how symbol-like the glyph is.

    Rewards near-square proportions, a device-plausible size, and having real
    drawing strokes. Used to weight confidence, not to accept/reject.
    """
    squareness = max(0.0, 1.0 - (glyph.aspect - 1.0) / 2.0)  # 1 at square → 0 at 3:1
    size = max(glyph.w, glyph.h)
    if 8.0 <= size <= 24.0:
        size_q = 1.0
    elif size <= 36.0:
        size_q = 0.6
    else:
        size_q = 0.3
    stroke_q = 1.0 if glyph.n_strokes >= 2 else 0.5
    q = 0.45 * squareness + 0.35 * size_q + 0.20 * stroke_q
    return max(0.0, min(1.0, q))


def _classify(
    glyph: _Candidate, vocab: set[str], words
) -> tuple[str, float] | None:
    """Resolve a glyph to ``(class, confidence)`` within the legend vocabulary.

    Order of evidence:
      1. Reject glyphs with no meaningful vector geometry (bbox-only artefacts
         that merely sit near a label).
      2. A nearby text label is preferred, but only when it maps into the legend
         vocabulary; its confidence is distance-weighted and boosted when the
         glyph's own shape agrees.
      3. Otherwise fall back to the (now strict) shape signature.

    Confidence combines geometry quality, the classification path, and — for
    label matches — label proximity. Classes the legend does not define are
    dropped: the legend page is the source of truth.
    """
    # (1) geometry gate — a real vector symbol has at least one drawn stroke.
    if glyph.n_strokes == 0:
        return None

    geom_q = _geom_quality(glyph)
    shape_cls = _shape_class(glyph)

    # (2) label-driven classification with geometry validation + distance weight.
    label = _nearest_label(glyph, words)
    if label is not None:
        dist, label_cls, radius = label
        if label_cls in vocab:
            prox = max(0.0, 1.0 - dist / max(1.0, radius))  # 1 at label centre
            agrees = shape_cls == label_cls
            conf = 0.55 + 0.25 * prox + 0.20 * geom_q
            if agrees:
                conf += 0.05
            return label_cls, round(min(0.97, conf), 3)

    # (3) shape-only classification.
    if shape_cls and shape_cls in vocab:
        conf = 0.40 + 0.50 * geom_q
        return shape_cls, round(min(0.90, conf), 3)
    return None


# --------------------------------------------------------------------------- #
# Entry point
# --------------------------------------------------------------------------- #
def extract_vector_symbols(
    document: Document,
    legend: LegendResult | None = None,
    debug=None, scope=None,
) -> list[SymbolDetection]:
    settings = get_settings()
    # Sprint 2.6 — ``canonical_vocabulary()`` includes a hardcoded six-class
    # electrical floor (DEFAULT_CLASSES) that is present on EVERY document. On a
    # non-electrical drawing that floor is what let vector glyphs be labelled
    # "light fixture" (measured: 134 false positives on a plumbing set). When the
    # document does not establish electrical scope, the vocabulary is restricted to
    # what THIS drawing's legend actually defines — which on such a document is
    # correctly nothing electrical.
    _scope_pages_allowed = (
        [pg.number for pg in document.unique_pages
         if scope.page_allows_electrical(pg.number)]
        if (scope is not None and settings.electrical_scope_guard) else None)
    if (scope is not None and settings.electrical_scope_guard
            and not (getattr(scope, "fallback_allowed", True)
                     and _scope_pages_allowed)):
        vocab = {c for c in (legend.canonical_vocabulary() if legend else [])
                 if c not in DEFAULT_CLASSES}
        logger.warning(
            "vector matcher | default electrical vocabulary REFUSED (%s) — "
            "vocabulary restricted to this drawing's own legend classes: %s",
            getattr(scope, "block_reason", "") or "scope not electrical",
            sorted(vocab) or "none")
    else:
        vocab = set((legend.canonical_vocabulary() if legend else
                     LegendResult().canonical_vocabulary()))

    stats = VectorStats(per_class={})
    detections: list[SymbolDetection] = []
    overlay_page: Page | None = None
    overlay_boxes: list[tuple[int, int, int, int]] = []

    # CHANGE 3 — no-candidate fallback (mirrors the Vision fallback in the
    # pipeline). If NO page survives the normal drawing-sheet filter — a
    # misclassified consultant set — search every non-legend page that is not a
    # schedule / form / specification / notes / cover / index instead of skipping
    # the whole drawing. Activates ONLY when the normal filter yields zero pages;
    # when any page qualifies normally this stays ``None`` and behaviour is
    # completely unchanged.
    _searchable = [p for p in document.unique_pages
                   if p.drawings and _skip_reason(p, legend) is None]
    _fallback_idx: set[int] | None = None
    if not _searchable:
        from app.services.page_classifier import is_probable_device_page

        _fb = [
            p for p in document.unique_pages
            if p.drawings
            and not (
                legend is not None
                and getattr(legend, "page_index", None) is not None
                and p.index == legend.page_index
            )
            and is_probable_device_page(getattr(p, "page_type", ""))
        ]
        if _fb:
            _fallback_idx = {p.index for p in _fb}
            logger.warning(
                "vector matcher: no drawing page passed the classifier — "
                "page-type fallback active on %d page(s)", len(_fb),
            )

    for page in document.unique_pages:
        # Per-page discipline scope (requirement 10). In a MIXED document only the
        # pages with positive electrical evidence are searched, so a plumbing sheet
        # inside a multi-discipline set is never given electrical symbols.
        if (_scope_pages_allowed is not None
                and page.number not in _scope_pages_allowed):
            logger.info("vector matcher | page %d SKIPPED — page scope is not "
                        "electrical", page.number)
            continue
        if not page.drawings:
            continue

        # 0. page filtering — search only drawing/plan sheets (same rule as
        #    template matching). Legend / specs / schedules / riser / forms are
        #    skipped so their non-device vectors can never be counted.
        if _fallback_idx is not None:
            if page.index not in _fallback_idx:
                stats.pages_skipped += 1
                continue
        else:
            reason = _skip_reason(page, legend)
            if reason is not None:
                stats.pages_skipped += 1
                logger.info(
                    "vector matcher: skip page %d (type=%s) — not a drawing sheet",
                    page.number, reason,
                )
                continue
        stats.pages_searched += 1

        # 1. raw candidates
        raw = [c for c in (_candidate(d) for d in page.drawings) if c is not None]
        stats.raw += len(raw)

        # 2. size / aspect filtering
        sized: list[_Candidate] = []
        for c in raw:
            if c.w <= 0 or c.h <= 0 or not _passes_size(c, settings):
                stats.dropped_size += 1
                continue
            if c.aspect > settings.vector_aspect_max:
                stats.dropped_aspect += 1
                continue
            sized.append(c)

        # 3. hatch / stipple suppression
        sized, hatched = _drop_hatch(sized, settings)
        stats.dropped_hatch += hatched

        # 4. cluster fragments into glyphs (deterministic, per page)
        glyphs = _cluster(sized, settings.vector_cluster_pt)
        stats.clusters += len(glyphs)

        # 5. classify (legend-constrained, label-aware, geometry-validated).
        #    Buffer this page's detections so the per-page grid-explosion cap can
        #    be applied before anything is emitted.
        page_dets: list[tuple[SymbolDetection, str, bool, _Candidate]] = []
        for g in glyphs:
            if g.n_strokes == 0:
                stats.dropped_no_geometry += 1
                continue
            classified = _classify(g, vocab, page.words)
            if not classified:
                stats.dropped_unclassified += 1
                continue
            name, conf = classified
            lab = _nearest_label(g, page.words)
            is_label = lab is not None and lab[1] in vocab
            det = SymbolDetection(
                name=name,
                page=page.number,
                bbox=BoundingBox(
                    x=g.x0 * page.scale,
                    y=g.y0 * page.scale,
                    w=g.w * page.scale,
                    h=g.h * page.scale,
                ),
                confidence=conf,
                source="vector",
            )
            page_dets.append((det, name, is_label, g))

        # 5b. per-page grid-explosion cap (Bug-1 fix). Count SHAPE-ONLY (label-
        #     less) detections per class; a class exceeding the cap is a repeating
        #     pattern field, so its shape-only detections are dropped. Labelled
        #     detections are always kept.
        shape_counts: dict[str, int] = {}
        for _det, name, is_label, _g in page_dets:
            if not is_label:
                shape_counts[name] = shape_counts.get(name, 0) + 1
        exploded = {n for n, c in shape_counts.items() if c > _SHAPE_ONLY_PAGE_CAP}
        if exploded:
            logger.info(
                "vector matcher: page %d — dropping shape-only pattern field(s) "
                "%s (> cap %d; ceiling/architectural/tile/hatch grid)",
                page.number,
                {n: shape_counts[n] for n in exploded},
                _SHAPE_ONLY_PAGE_CAP,
            )
        for det, name, is_label, g in page_dets:
            if not is_label and name in exploded:
                stats.dropped_grid += 1
                continue
            stats.per_class[name] = stats.per_class.get(name, 0) + 1
            detections.append(det)
            if overlay_page is None:
                overlay_page = page
            if page is overlay_page:
                overlay_boxes.append(
                    (
                        int(g.x0 * page.scale),
                        int(g.y0 * page.scale),
                        int(g.w * page.scale),
                        int(g.h * page.scale),
                    )
                )

    stats.final = len(detections)

    logger.info(
        "vector matcher: pages searched=%d skipped=%d | raw vectors detected=%d "
        "| filtered (size=%d, aspect=%d, hatch=%d, no_geometry=%d, "
        "unclassified=%d, grid=%d) | clusters=%d | final symbols counted=%d %s",
        stats.pages_searched,
        stats.pages_skipped,
        stats.raw,
        stats.dropped_size,
        stats.dropped_aspect,
        stats.dropped_hatch,
        stats.dropped_no_geometry,
        stats.dropped_unclassified,
        stats.dropped_grid,
        stats.clusters,
        stats.final,
        stats.per_class,
    )

    if debug is not None:
        debug.json("vector_debug.json", stats.as_dict())
        if overlay_page is not None:
            _save_overlay(debug, overlay_page, overlay_boxes)

    return detections


def _save_overlay(debug, page: Page, boxes) -> None:
    try:
        import cv2

        img = page.image.copy()
        for (x, y, w, h) in boxes:
            cv2.rectangle(img, (x, y), (x + w, y + h), (255, 0, 0), 2)
        debug.image("vector_matches.png", img)
    except Exception:
        debug.image("vector_matches.png", page.image)
