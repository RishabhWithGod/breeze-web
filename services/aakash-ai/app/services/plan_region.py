"""Dynamic plan-region detection — the second, REGION-level gate inside a page.

Why this exists
---------------
``Page.is_template_candidate`` decides whether a SHEET is a drawing. That is a
page-level gate, and it is not enough: inside an accepted plan sheet the matcher
correlates its templates over the whole raster, so a title block, a panel
schedule, a general-notes column or a detail callout can all produce candidates
that are counted as installed devices.

This module answers the narrower question — *which parts of this sheet are actual
electrical plan?* — and does it from the CURRENT PDF's own evidence.

Nothing here is hardcoded to a drawing, a consultant, a page size or a fixed
percentage of the sheet. Every region is derived from measured density of the
page's own vector geometry and word boxes, and everything is expressed in page
fractions as well as points so it is independent of DPI, rotation and sheet size.

It deliberately reuses ``document_analyzer``'s existing primitives
(``_glyph_candidates``, ``_ruling_lines``, ``_grid_cluster``, ``Region``) rather
than introducing a second PDF parser.

Uncertainty is a first-class outcome
------------------------------------
When the page's evidence does not support a confident plan region, this does NOT
invent one. It reports ``uncertain`` and the gate then applies exclusions ONLY —
candidates are kept but flagged for review rather than silently accepted or
silently dropped. Precision without invention.
"""
from __future__ import annotations

import logging
from dataclasses import dataclass, field
from typing import Any

from app.services.document_analyzer import (
    Region,
    _glyph_candidates,
    _grid_cluster,
    _ruling_lines,
    _to_region,
)

logger = logging.getLogger(__name__)

# --- tuning, all in PDF points or dimensionless ratios --------------------- #
# Cell size for the density grids, at LETTER scale. 36 pt is half an inch — the
# scale at which device glyphs on a plan and text lines in a notes column separate
# cleanly on a small sheet.
_GLYPH_CELL = 36.0
_TEXT_CELL = 36.0
_RULE_CELL = 48.0
# ...but a fixed cell does not generalise. On a large sheet the same drawing is
# plotted at a bigger scale, so devices sit further apart IN POINTS and a 36 pt cell
# under-clusters them: measured on a 2592x1728 sheet the glyph clusters vanished
# entirely while the exclusions still formed, leaving no plan region at all — the
# same failure mode as the sheet-border exclusion, at a different geometry. The cell
# therefore scales with the page's own smaller dimension, normalised so a letter
# sheet is unchanged.
#
# Expressed as a FRACTION of the page's own short side rather than against a
# reference sheet size, so no page dimension appears in the code at all. The
# fraction is chosen so a small sheet still gets the historical half-inch cell.
_CELL_FRACTION_OF_SHORT_SIDE = 0.0588
_CELL_SCALE_MIN, _CELL_SCALE_MAX = 1.0, 4.0


def _cell_scale(page_w: float, page_h: float) -> float:
    """Grid-cell multiplier derived from the page's own short side.

    Returns 1.0 for a small sheet (leaving the base cells unchanged) and grows with
    the sheet, capped so a very large plot cannot smear everything into one cell."""
    short = max(1.0, min(page_w, page_h))
    return max(_CELL_SCALE_MIN,
               min(_CELL_SCALE_MAX,
                   (short * _CELL_FRACTION_OF_SHORT_SIDE) / _GLYPH_CELL))

# A text cell is "text dense" at this many words; a notes/specification column
# reaches it easily while scattered plan labels do not.
_TEXT_WORDS_PER_CELL = 6
# ...and the region is only excluded as text when it holds essentially no glyphs.
_TEXT_MAX_GLYPH_RATIO = 0.25

# A title block is a ruling-line cluster that TOUCHES a page edge (every sheet
# border puts it there) and is text-heavy. Edge proximity is measured as a
# fraction of the page's own dimension, so it scales with any sheet size.
_EDGE_TOUCH_FRAC = 0.04
# A title block occupies a modest share of the sheet; anything larger is the
# drawing border itself and must not be excluded.
_TITLE_MAX_AREA_FRAC = 0.30
# HARD CEILING on any exclusion, whatever its label. A sheet border's ruling lines
# cluster into one box covering most of the page, and an electrical plan is full of
# words like "panel", "circuit" and "wire" — so without this the whole drawing was
# labelled "schedule" and excluded (measured: one 83.7%-of-page exclusion swallowed
# all four glyph clusters on the reference drawing). An exclusion must be a BLOCK on
# the sheet, never the sheet.
_MAX_EXCLUDE_AREA_FRAC = 0.35
# ...and it must not contain the devices. A candidate exclusion holding a large
# share of the page's glyph candidates is plan, whatever its text says.
_MAX_EXCLUDE_GLYPH_FRAC = 0.25

# Words that identify a block as non-plan. Used ONLY as corroboration of a region
# already found by geometry — never as the sole evidence (requirement 5).
_TITLE_WORDS = frozenset({
    "sheet", "drawn", "checked", "scale", "date", "project", "revision", "rev",
    "title", "job", "no", "number", "approved", "designed", "seal", "of",
})
_NOTE_WORDS = frozenset({
    "note", "notes", "general", "specification", "specifications", "typical",
    "contractor", "shall", "provide", "install", "refer", "per", "code",
    "requirements", "verify", "field",
})
_LEGEND_WORDS = frozenset({
    "legend", "symbol", "symbols", "description", "abbreviation", "abbreviations",
})
_SCHEDULE_WORDS = frozenset({
    "schedule", "panel", "circuit", "ckt", "breaker", "load", "volt", "volts",
    "phase", "amp", "amps", "kva", "wire", "mark", "type", "qty", "quantity",
    "manufacturer", "catalog", "lamp", "watt", "watts", "mounting",
})


@dataclass
class PlanRegions:
    """The region verdict for ONE page. Computed once per page and cached."""

    page_number: int
    page_width: float                       # PDF points
    page_height: float
    plan_regions: list[Region] = field(default_factory=list)
    excluded_regions: list[Region] = field(default_factory=list)
    # True when the page's evidence did not support a confident plan region. The
    # gate then applies exclusions only, and keeps survivors flagged for review.
    uncertain: bool = True
    reason: str = ""
    signals: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict:
        return {
            "page": self.page_number,
            "page_size_pt": [round(self.page_width, 1), round(self.page_height, 1)],
            "uncertain": self.uncertain,
            "reason": self.reason,
            "plan_regions": [
                {"bbox": list(r.bbox_pt), "bbox_norm": list(r.bbox_norm),
                 "confidence": r.confidence, "detail": r.detail}
                for r in self.plan_regions],
            "excluded_regions": [
                {"bbox": list(r.bbox_pt), "bbox_norm": list(r.bbox_norm),
                 "reason": r.detail, "confidence": r.confidence}
                for r in self.excluded_regions],
            "signals": self.signals,
        }


def _words_in(page, box: tuple[float, float, float, float]) -> list[str]:
    """Lower-cased words whose box centre falls inside ``box`` (PDF points)."""
    x0, y0, x1, y1 = box
    out = []
    for (wx0, wy0, wx1, wy1, text) in (getattr(page, "words", None) or []):
        cx, cy = (wx0 + wx1) / 2.0, (wy0 + wy1) / 2.0
        if x0 <= cx <= x1 and y0 <= cy <= y1:
            t = "".join(ch for ch in str(text or "").lower() if ch.isalpha())
            if t:
                out.append(t)
    return out


def _touches_edge(box, page_w: float, page_h: float) -> bool:
    x0, y0, x1, y1 = box[0], box[1], box[2], box[3]
    mx, my = _EDGE_TOUCH_FRAC * page_w, _EDGE_TOUCH_FRAC * page_h
    return (x0 <= mx or y0 <= my or x1 >= page_w - mx or y1 >= page_h - my)


def _overlap_frac(inner: tuple, outer: tuple) -> float:
    """Fraction of ``inner``'s area covered by ``outer`` (both ``x,y,w,h``)."""
    ax, ay, aw, ah = inner
    bx, by, bw, bh = outer
    ix0, iy0 = max(ax, bx), max(ay, by)
    ix1, iy1 = min(ax + aw, bx + bw), min(ay + ah, by + bh)
    iw, ih = max(0.0, ix1 - ix0), max(0.0, iy1 - iy0)
    area = aw * ah
    return (iw * ih) / area if area > 0 else 0.0


def _label(words: list[str], vocab: frozenset) -> int:
    return sum(1 for w in words if w in vocab)


def detect(page, *, legend_page: bool = False) -> PlanRegions:
    """Compute the plan / excluded regions for one page.

    Called ONCE per page by the pipeline and cached (requirement 15) — no template
    ever triggers region analysis.
    """
    pw, ph = float(getattr(page, "width", 0.0)), float(getattr(page, "height", 0.0))
    out = PlanRegions(page_number=getattr(page, "number", 0),
                      page_width=pw, page_height=ph)
    if pw <= 0 or ph <= 0:
        out.reason = "page has no usable dimensions"
        return out

    if legend_page:
        # The legend defines templates; it is never a source of counted detections.
        out.uncertain = False
        out.reason = "legend page — excluded from symbol detection entirely"
        out.excluded_regions = [_to_region(
            "excluded", (0.0, 0.0, pw, ph, 0), pw, ph, 1.0, "legend_page")]
        return out

    try:
        glyphs = _glyph_candidates(page)
        rules = _ruling_lines(page)
    except Exception as exc:
        out.reason = f"vector geometry unavailable: {exc}"
        return out

    words = getattr(page, "words", None) or []
    cs = _cell_scale(pw, ph)
    out.signals = {"glyph_candidates": len(glyphs), "ruling_segments": len(rules),
                   "words": len(words), "cell_scale": round(cs, 2)}

    # --- excluded: tabular blocks (schedules / title blocks) --------------- #
    excluded: list[Region] = []
    total_glyphs = max(1, len(glyphs))

    def _admit(box, reason: str, conf: float) -> bool:
        """Every exclusion passes these two guards, regardless of its label.

        They encode what an excluded block IS: a bounded region of the sheet that
        does not contain the devices. Without them a single mislabelled cluster can
        silently delete an entire plan."""
        x0, y0, x1, y1, _n = box
        area_frac = ((x1 - x0) * (y1 - y0)) / max(1e-6, pw * ph)
        if area_frac > _MAX_EXCLUDE_AREA_FRAC:
            logger.info("plan region | p%s refused a %r exclusion covering %.1f%% of "
                        "the sheet — that is the drawing, not a block",
                        out.page_number, reason, area_frac * 100)
            return False
        g_in = sum(1 for (gx, gy) in glyphs if x0 <= gx <= x1 and y0 <= gy <= y1)
        if g_in / total_glyphs > _MAX_EXCLUDE_GLYPH_FRAC:
            logger.info("plan region | p%s refused a %r exclusion holding %d/%d of "
                        "the page's glyphs — it contains the devices",
                        out.page_number, reason, g_in, total_glyphs)
            return False
        excluded.append(_to_region("excluded", box, pw, ph, conf, reason))
        return True
    if len(rules) >= 8:
        mids = [((x0 + x1) / 2.0, (y0 + y1) / 2.0) for x0, y0, x1, y1 in rules]
        for box in _grid_cluster(mids, pw, ph, cell_pt=_RULE_CELL * cs,
                                 min_per_cell=4, min_cells=4)[:8]:
            x0, y0, x1, y1, n = box
            area_frac = ((x1 - x0) * (y1 - y0)) / max(1e-6, pw * ph)
            blk = _words_in(page, (x0, y0, x1, y1))
            g_in = sum(1 for (gx, gy) in glyphs if x0 <= gx <= x1 and y0 <= gy <= y1)
            # Which KIND of tabular block is this? Geometry found it; the words
            # only choose the label, and a geometric block with no recognisable
            # wording is still excluded as a generic table.
            title_hits = _label(blk, _TITLE_WORDS)
            sched_hits = _label(blk, _SCHEDULE_WORDS)
            legend_hits = _label(blk, _LEGEND_WORDS)
            if legend_hits >= 2:
                reason = "legend_block"
            elif title_hits >= 3 and _touches_edge(box, pw, ph) \
                    and area_frac <= _TITLE_MAX_AREA_FRAC:
                reason = "title_block"
            elif sched_hits >= 3:
                reason = "schedule"
            elif area_frac <= _TITLE_MAX_AREA_FRAC and g_in <= 2:
                reason = "table"
            else:
                # A large ruled area holding real glyphs is the drawing border or
                # the plan itself — never excluded.
                continue
            _admit(box, reason, min(1.0, 0.4 + n / 60.0))

    # --- excluded: dense text blocks (notes / specifications) ------------- #
    if words:
        centres = [((wx0 + wx1) / 2.0, (wy0 + wy1) / 2.0)
                   for (wx0, wy0, wx1, wy1, _t) in words]
        for box in _grid_cluster(centres, pw, ph, cell_pt=_TEXT_CELL * cs,
                                 min_per_cell=_TEXT_WORDS_PER_CELL, min_cells=3)[:10]:
            x0, y0, x1, y1, n = box
            g_in = sum(1 for (gx, gy) in glyphs if x0 <= gx <= x1 and y0 <= gy <= y1)
            # Text-dominant only: a plan area with labels AND glyphs is still plan.
            if g_in and g_in / max(1, n) > _TEXT_MAX_GLYPH_RATIO:
                continue
            blk = _words_in(page, (x0, y0, x1, y1))
            if _label(blk, _LEGEND_WORDS) >= 2:
                reason = "legend_block"
            elif _label(blk, _NOTE_WORDS) >= 2:
                reason = "notes"
            elif _label(blk, _TITLE_WORDS) >= 3 and _touches_edge(box, pw, ph):
                reason = "title_block"
            elif _label(blk, _SCHEDULE_WORDS) >= 3:
                reason = "schedule"
            else:
                reason = "text_block"
            _admit(box, reason, min(1.0, 0.35 + n / 80.0))

    out.excluded_regions = excluded

    # --- plan regions: where device glyphs actually cluster ---------------- #
    if len(glyphs) < 4:
        out.reason = ("too few glyph candidates to locate a plan area "
                      f"({len(glyphs)})")
        return out
    boxes = _grid_cluster(glyphs, pw, ph, cell_pt=_GLYPH_CELL * cs,
                          min_per_cell=2, min_cells=2)
    plan: list[Region] = []
    for box in boxes[:8]:
        x0, y0, x1, y1, n = box
        # A glyph cluster that is mostly inside an excluded block is that block's
        # own graphics (legend rows, schedule marks), not plan.
        cand = (x0, y0, x1 - x0, y1 - y0)
        if any(_overlap_frac(cand, r.bbox_pt) > 0.6 for r in excluded):
            continue
        plan.append(_to_region("plan", box, pw, ph, min(1.0, 0.3 + n / 40.0),
                               f"{n} glyph candidate(s)"))
    out.plan_regions = plan
    if not plan:
        out.reason = "no glyph cluster survived region exclusion"
        return out
    covered = sum(r.bbox_pt[2] * r.bbox_pt[3] for r in plan) / max(1e-6, pw * ph)
    out.signals["plan_area_fraction"] = round(covered, 4)
    # Confident when a real cluster was found. The plan does not have to cover much
    # of the sheet — a small electrical room plan is still a plan.
    out.uncertain = max((r.confidence for r in plan), default=0.0) < 0.4
    out.reason = ("plan located from glyph density"
                  if not out.uncertain else "glyph clusters too weak to be confident")
    return out


# =========================================================================== #
# The gate
# =========================================================================== #
# Repeated sheet furniture. A border logo, a header glyph or a title-block mark is
# drawn at the SAME place on every sheet, so a candidate whose class, size and
# position repeat across pages near a page EDGE is sheet metadata rather than a
# device. Measured on the reference drawing: three such groups (data outlet at
# ~35pt from the top, duplex outlet at ~49pt, daylight sensor at the bottom edge),
# six detections, every one at a page margin — while no mid-plan position repeated.
#
# Restricted to page margins on purpose: a real device CAN sit at the same
# coordinates on a power plan and a lighting plan of the same building, and inside
# the drawing area that is legitimate. Furniture lives in the border.
_REPEAT_MIN_PAGES = 2
_REPEAT_GRID = 8.0          # quantisation for "same position", page-raster px

_STATUS_IN = "in_plan_region"
_STATUS_EXCLUDED = "excluded_region"
_STATUS_OUTSIDE = "outside_plan_region"
_STATUS_UNCERTAIN = "region_uncertain"
_STATUS_FURNITURE = "repeated_sheet_furniture"


def repeated_sheet_positions(detections: list, regions_by_page: dict,
                             scales: dict) -> set:
    """Detection ids whose class+size+position repeat across pages at a margin.

    Returns the set of ``id(detection)`` to reject. Computed once per run from the
    candidate set itself — no coordinate, margin or page number is hardcoded; the
    margin is a fraction of each page's own dimensions."""
    from collections import defaultdict

    groups: dict[tuple, list] = defaultdict(list)
    for d in detections:
        b = d.bbox
        key = (" ".join(d.name.split()).lower(),
               int((b.x + b.w / 2) // _REPEAT_GRID),
               int((b.y + b.h / 2) // _REPEAT_GRID),
               int(b.w // _REPEAT_GRID), int(b.h // _REPEAT_GRID))
        groups[key].append(d)

    drop: set = set()
    for _key, members in groups.items():
        if len({m.page for m in members}) < _REPEAT_MIN_PAGES:
            continue
        # Every member must sit at a page margin for the group to be furniture.
        at_edge = True
        for m in members:
            regions = regions_by_page.get(m.page)
            scale = scales.get(m.page, 0.0)
            if regions is None or scale <= 0:
                at_edge = False
                break
            pw, ph = regions.page_width, regions.page_height
            cx = (m.bbox.x + m.bbox.w / 2) / scale
            cy = (m.bbox.y + m.bbox.h / 2) / scale
            mx, my = _EDGE_TOUCH_FRAC * pw * 2.0, _EDGE_TOUCH_FRAC * ph * 2.0
            if not (cx <= mx or cy <= my or cx >= pw - mx or cy >= ph - my):
                at_edge = False
                break
        if at_edge:
            drop.update(id(m) for m in members)
            logger.info(
                "plan region | repeated sheet furniture: %r at the same margin "
                "position on pages %s — %d candidate(s) rejected",
                members[0].name, sorted({m.page for m in members}), len(members))
    return drop


def classify_detection(det, regions: PlanRegions, *, scale: float) -> tuple[str, str]:
    """Where a detection sits relative to the page's regions.

    ``det.bbox`` is page-raster PIXELS at the render DPI; regions are PDF POINTS.
    ``scale`` is the page's pixels-per-point, so the conversion is exact and needs
    no assumption about DPI or sheet size.

    Returns ``(status, detail)``.
    """
    if scale <= 0:
        return _STATUS_UNCERTAIN, "page scale unknown"
    b = det.bbox
    cand = (b.x / scale, b.y / scale, b.w / scale, b.h / scale)

    for r in regions.excluded_regions:
        if _overlap_frac(cand, r.bbox_pt) > 0.5:
            return _STATUS_EXCLUDED, r.detail
    if regions.uncertain:
        return _STATUS_UNCERTAIN, regions.reason
    for r in regions.plan_regions:
        if _overlap_frac(cand, r.bbox_pt) > 0.5:
            return _STATUS_IN, r.detail
    return _STATUS_OUTSIDE, "not inside any located plan region"


def apply_gate(detections: list, regions_by_page: dict, scales: dict,
               *, require_inclusion: bool = False) -> dict:
    """Split candidates into region-validated / rejected / uncertain.

    Returns ``{"validated", "rejected", "uncertain", "report"}``. Nothing is
    counted here — the caller decides what reaches the final list. An UNCERTAIN
    page's candidates are returned in ``uncertain`` so they can be routed to review
    instead of being silently accepted or silently dropped (requirement 3).

    ``require_inclusion`` controls the second, much stronger rule:

    * **False (default) — exclusion only.** A candidate is rejected when it sits in
      a region positively identified as non-plan (title block, schedule, notes,
      legend block). This is evidence of a false positive.
    * **True — inclusion also required.** A candidate must additionally fall inside
      a located plan region.

    Inclusion is off by default because it is not the same claim. Plan regions are
    found from glyph DENSITY, and density is not validity: a device in a sparse
    corridor or a small back-of-house room is real but sits outside every dense
    cluster. Measured on the reference drawing, exclusion-only removed a handful of
    genuine false positives while requiring inclusion removed 45 of 104 candidates
    (43%) and zeroed five classes — it was rejecting real devices for being alone.
    Candidates outside every plan region are therefore reported as ``uncertain``
    (kept, flagged for review) rather than silently dropped.
    """
    validated, rejected, uncertain = [], [], []
    by_reason: dict[str, int] = {}
    samples: list[dict] = []
    furniture = repeated_sheet_positions(detections, regions_by_page, scales)
    for d in detections:
        if id(d) in furniture:
            rejected.append((d, f"{_STATUS_FURNITURE}: same class, size and margin "
                                "position on more than one sheet"))
            by_reason[f"{_STATUS_FURNITURE}:repeated across sheets"] = by_reason.get(
                f"{_STATUS_FURNITURE}:repeated across sheets", 0) + 1
            if len(samples) < 40:
                samples.append({
                    "name": d.name, "page": d.page,
                    "bbox": [round(v, 1) for v in
                             (d.bbox.x, d.bbox.y, d.bbox.w, d.bbox.h)],
                    "confidence": round(float(d.confidence), 3),
                    "source": d.source, "reason": _STATUS_FURNITURE})
            continue
        regions = regions_by_page.get(d.page)
        if regions is None:
            uncertain.append((d, "no region analysis for this page"))
            continue
        status, detail = classify_detection(d, regions, scale=scales.get(d.page, 0.0))
        if status == _STATUS_IN:
            validated.append(d)
        elif status == _STATUS_UNCERTAIN:
            uncertain.append((d, detail))
        elif status == _STATUS_OUTSIDE and not require_inclusion:
            # Outside every dense cluster is not evidence of a false positive —
            # only evidence of being alone. Kept, and surfaced for review.
            uncertain.append((d, f"{status}: {detail}"))
        else:
            rejected.append((d, f"{status}: {detail}"))
            key = f"{status}:{detail}"
            by_reason[key] = by_reason.get(key, 0) + 1
            if len(samples) < 40:
                samples.append({
                    "name": d.name, "page": d.page,
                    "bbox": [round(v, 1) for v in
                             (d.bbox.x, d.bbox.y, d.bbox.w, d.bbox.h)],
                    "confidence": round(float(d.confidence), 3),
                    "source": d.source, "reason": f"{status}: {detail}"})
    report = {
        "require_inclusion": bool(require_inclusion),
        "candidates": len(detections),
        "validated": len(validated),
        "rejected": len(rejected),
        "uncertain": len(uncertain),
        "rejected_by_reason": dict(sorted(by_reason.items())),
        "rejected_samples": samples,
    }
    if rejected or uncertain:
        logger.info(
            "plan-region gate | candidates=%d validated=%d rejected=%d uncertain=%d "
            "| reasons=%s", len(detections), len(validated), len(rejected),
            len(uncertain), report["rejected_by_reason"])
    return {"validated": validated, "rejected": rejected,
            "uncertain": uncertain, "report": report}
