"""Geometry helpers for de-duplicating overlapping detections."""
from __future__ import annotations

from app.models.schemas import SymbolDetection


def iou(a: dict, b: dict) -> float:
    ax0, ay0, ax1, ay1 = a["x"], a["y"], a["x"] + a["w"], a["y"] + a["h"]
    bx0, by0, bx1, by1 = b["x"], b["y"], b["x"] + b["w"], b["y"] + b["h"]
    ix0, iy0 = max(ax0, bx0), max(ay0, by0)
    ix1, iy1 = min(ax1, bx1), min(ay1, by1)
    iw, ih = max(0.0, ix1 - ix0), max(0.0, iy1 - iy0)
    inter = iw * ih
    if inter <= 0:
        return 0.0
    area_a = (ax1 - ax0) * (ay1 - ay0)
    area_b = (bx1 - bx0) * (by1 - by0)
    union = area_a + area_b - inter
    return inter / union if union > 0 else 0.0


def dedupe_detections(
    detections: list[SymbolDetection], iou_thresh: float = 0.45
) -> list[SymbolDetection]:
    """Non-max-suppression across detection sources.

    Detections are grouped by (page, name); within a group, boxes that overlap
    more than ``iou_thresh`` are merged keeping the highest-confidence one.
    Source priority (vector > template > vision) breaks confidence ties.
    """
    priority = {"vector": 3, "template": 2, "vision": 1}
    kept: list[SymbolDetection] = []
    ordered = sorted(
        detections,
        key=lambda d: (d.confidence, priority.get(d.source, 0)),
        reverse=True,
    )
    for det in ordered:
        box = det.bbox.model_dump()
        duplicate = False
        for k in kept:
            if k.page == det.page and k.name == det.name:
                if iou(box, k.bbox.model_dump()) > iou_thresh:
                    duplicate = True
                    break
        if not duplicate:
            kept.append(det)
    return kept


# --- Cross-identity duplicate resolution ---------------------------------- #
# ``dedupe_detections`` above groups by ``(page, name)``, which is correct while a
# symbol class has exactly one template. Once each LEGEND ROW gets its own template
# that assumption breaks: "3 WAY SWITCH", "4 WAY SWITCH" and "DIMMER" are drawn from
# the same base glyph, so one physical symbol on the sheet matches all three and
# would be counted three times. Name-grouped NMS cannot see that, because the three
# candidates have different names.
#
# This stage suppresses across identity. The dedupe key is purely SPATIAL — one
# place on one page is one physical device, whatever it was matched as — and the
# survivor is chosen on evidence, never on name order.

# Two boxes are the same physical symbol when they overlap this much...
_XI_IOU = 0.55
# ...or when their centres are this close, as a fraction of the smaller box's mean
# side. Templates of the same glyph differ in size (17x22 vs 14x15), which caps the
# achievable IoU well below 1.0, so centre distance is the more reliable signal for
# concentric matches of different template sizes.
_XI_CENTRE = 0.45
# Source trust, used only to break a near-tie in score. Vector geometry is derived
# from the PDF's own drawing operators, so it is better evidence of a real device
# than a raster correlation peak.
_XI_SOURCE_RANK = {"vector": 3, "template": 2, "vision": 1}


def _centre(b: dict) -> tuple[float, float]:
    return b["x"] + b["w"] / 2.0, b["y"] + b["h"] / 2.0


def _same_physical_symbol(a: dict, b: dict) -> bool:
    """Whether two boxes describe ONE physical symbol on the sheet."""
    if iou(a, b) >= _XI_IOU:
        return True
    (ax, ay), (bx, by) = _centre(a), _centre(b)
    dist = ((ax - bx) ** 2 + (ay - by) ** 2) ** 0.5
    scale = min((a["w"] + a["h"]) / 2.0, (b["w"] + b["h"]) / 2.0)
    if scale <= 0:
        return False
    # Concentric-and-similar-size only: a small box sitting inside a much larger
    # one is a detail inside a device, not the same device.
    bigger = max((a["w"] + a["h"]), (b["w"] + b["h"]))
    smaller = min((a["w"] + a["h"]), (b["w"] + b["h"]))
    if smaller / max(1e-6, bigger) < 0.5:
        return False
    return dist <= _XI_CENTRE * scale


def resolve_cross_identity(detections: list, *, iou_thresh: float = _XI_IOU) -> tuple:
    """Collapse candidates that describe the SAME physical symbol under different
    legend identities. Returns ``(kept, suppressed)``.

    Selection order for the survivor, most significant first:

    1. **confidence** — the template that actually fits the drawn glyph best;
    2. **legend identity present** — a candidate tied to a legend row is better
       evidence than one that is not, so identity is never lost to an anonymous
       duplicate;
    3. **source rank** — vector over template over vision;
    4. **box area**, then **name**, purely so the result is deterministic.

    Note what this does NOT do: it never groups by name and never groups by
    ``legend_symbol_id``. Two detections of the SAME legend symbol in two different
    places must both survive, and two detections of DIFFERENT legend symbols in one
    place must not. Only geometry decides whether they are the same thing.
    """
    def rank(d):
        b = d.bbox.model_dump()
        return (
            round(float(d.confidence), 6),
            1 if getattr(d, "legend_symbol_id", "") else 0,
            _XI_SOURCE_RANK.get(d.source, 0),
            b["w"] * b["h"],
            d.name,
        )

    by_page: dict[int, list] = {}
    for d in detections:
        by_page.setdefault(d.page, []).append(d)

    keep_ids: set[int] = set()
    suppressed: list[tuple] = []
    for _page, group in by_page.items():
        ordered = sorted(group, key=rank, reverse=True)
        winners: list = []
        for det in ordered:
            box = det.bbox.model_dump()
            hit = next((w for w in winners
                        if _same_physical_symbol(box, w.bbox.model_dump())), None)
            if hit is None:
                winners.append(det)
                keep_ids.add(id(det))
            else:
                suppressed.append((det, hit))
        # (winners are already recorded in keep_ids)
    kept = [d for d in detections if id(d) in keep_ids]
    return kept, suppressed
